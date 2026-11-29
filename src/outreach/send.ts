import type { HubAdapter } from "../hub/adapter.js";
import { HubError } from "../hub/adapter.js";
import type { Db } from "../store/db.js";
import { fingerprintOf } from "./batch.js";
import type { OutreachConfig } from "./config.js";
import { validateBatch, type DraftItem } from "./validate.js";

// This is the ONLY module allowed to call hub.sendMessage (a test enforces it).
type Sender = Pick<HubAdapter, "me" | "openChannel" | "getMessages" | "sendMessage">;

export class SendRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendRefused";
  }
}

export interface ApproveInput {
  batchId: string;
  /** The fingerprint from the preview the rep approved. */
  fingerprint: string;
  /** The number of recipients the rep saw in that preview. */
  expectedRecipients: number;
  /** The rep's approval, quoted from the chat. Stored in the audit trail. */
  approvalText: string;
}

export type SendOutcome = "sent" | "failed" | "unknown" | "skipped" | "not_attempted";

export interface RecipientResult {
  attendeeId: string;
  outcome: SendOutcome;
  reason?: string;
  messageId?: string;
}

export interface SendReport {
  batchId: string;
  status: "sent" | "partial";
  testMode: boolean;
  summary: Record<SendOutcome, number>;
  stoppedEarly?: string;
  results: RecipientResult[];
  note: string;
}

interface BatchRow {
  id: string;
  status: string;
  fingerprint: string;
  expires_at: string;
}

const MAX_FAILURES = 3;

/** Final, independent test-mode guard right before a send. */
function mayReceive(cfg: OutreachConfig, attendeeId: string): boolean {
  return !cfg.testMode || cfg.testAllowlist.has(attendeeId);
}

export async function approveAndSend(
  db: Db,
  hub: Sender,
  cfg: OutreachConfig,
  input: ApproveInput,
  now: () => Date = () => new Date(),
): Promise<SendReport> {
  if (!input.approvalText?.trim()) throw new SendRefused("Refusing to send: the rep's approval text is required.");

  const batch = db.prepare("SELECT id, status, fingerprint, expires_at FROM batches WHERE id = ?").get(input.batchId) as BatchRow | undefined;
  if (!batch) throw new SendRefused(`Refusing to send: no batch ${input.batchId}.`);
  if (batch.status !== "ready") throw new SendRefused(`Refusing to send: batch ${batch.id} is ${batch.status}, not ready.`);
  if (Date.parse(batch.expires_at) <= now().getTime()) {
    db.prepare("UPDATE batches SET status = 'expired' WHERE id = ? AND status = 'ready'").run(batch.id);
    throw new SendRefused(`Refusing to send: batch ${batch.id} has expired. Prepare it again and get the rep's approval on the new preview.`);
  }

  const rows = db.prepare("SELECT attendee_id, text FROM batch_items WHERE batch_id = ? ORDER BY position").all(batch.id) as {
    attendee_id: string;
    text: string;
  }[];
  const items: DraftItem[] = rows.map((r) => ({ attendeeId: r.attendee_id, text: r.text }));

  const actual = fingerprintOf(items);
  if (actual !== batch.fingerprint) throw new SendRefused("Refusing to send: the batch contents do not match their stored fingerprint.");
  if (input.fingerprint !== actual) {
    throw new SendRefused("Refusing to send: the approved fingerprint does not match this batch. It may have been edited; show the rep the current preview.");
  }
  if (input.expectedRecipients !== items.length) {
    throw new SendRefused(`Refusing to send: the rep approved ${input.expectedRecipients} recipients but the batch has ${items.length}.`);
  }

  // Check everything again against the latest state (do-not-contact, history, test mode ...).
  const check = validateBatch(db, cfg, items);
  if (check.batchErrors.length) throw new SendRefused(`Refusing to send: ${check.batchErrors.map((e) => e.message).join(" ")}`);

  // Claim the batch. Only one caller can win, so a batch can never run twice.
  const claim = db
    .prepare("UPDATE batches SET status = 'sending', approved_at = ?, approval_text = ? WHERE id = ? AND status = 'ready'")
    .run(now().toISOString(), input.approvalText.trim(), batch.id);
  if (claim.changes !== 1) throw new SendRefused("Refusing to send: this batch is already being sent.");

  let meId: string;
  try {
    meId = (await hub.me()).id;
  } catch (err) {
    db.prepare("UPDATE batches SET status = 'ready', approved_at = NULL, approval_text = NULL WHERE id = ?").run(batch.id);
    throw err;
  }

  const log = db.prepare(
    `INSERT INTO send_log (batch_id, attendee_id, channel_id, text, attempted_at, outcome, error, test_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const finishLog = db.prepare("UPDATE send_log SET outcome = ?, message_id = ?, error = ? WHERE id = ?");
  const setItem = db.prepare("UPDATE batch_items SET status = ?, detail = ? WHERE batch_id = ? AND attendee_id = ?");
  const testFlag = cfg.testMode ? 1 : 0;

  const results: RecipientResult[] = [];
  let failures = 0;
  let stoppedEarly: string | undefined;

  for (const [i, item] of items.entries()) {
    const done = (r: RecipientResult) => {
      results.push(r);
      setItem.run(r.outcome, r.reason ?? r.messageId ?? null, batch.id, item.attendeeId);
    };
    const skip = (reason: string, outcome: "blocked" | "skipped" = "skipped") => {
      log.run(batch.id, item.attendeeId, null, item.text, now().toISOString(), outcome, reason, testFlag);
      done({ attendeeId: item.attendeeId, outcome: "skipped", reason });
    };

    if (stoppedEarly) {
      done({ attendeeId: item.attendeeId, outcome: "not_attempted", reason: stoppedEarly });
      continue;
    }

    const errors = check.items[i].errors;
    if (errors.length) {
      skip(errors.map((e) => e.message).join(" "), "blocked");
      continue;
    }
    if (!mayReceive(cfg, item.attendeeId)) {
      skip("Test mode is on and this recipient is not on the test allowlist.", "blocked");
      continue;
    }

    let channelId: string;
    try {
      const channel = await hub.openChannel(item.attendeeId);
      channelId = channel.id;
      // Ask the hub itself whether we have already written to this person.
      const history = await hub.getMessages(channelId);
      if (history.some((m) => m.fromUserId === meId)) {
        skip("The hub already shows a message from you to this person.");
        continue;
      }
    } catch (err) {
      const reason = `Could not check the conversation: ${(err as Error).message}`;
      log.run(batch.id, item.attendeeId, null, item.text, now().toISOString(), "failed", reason, testFlag);
      done({ attendeeId: item.attendeeId, outcome: "failed", reason });
      if (++failures >= MAX_FAILURES) stoppedEarly = `Stopped after ${MAX_FAILURES} problems.`;
      continue;
    }

    // Write the attempt BEFORE sending, so a crash can never leave a send unrecorded.
    const logId = Number(log.run(batch.id, item.attendeeId, channelId, item.text, now().toISOString(), "attempting", null, testFlag).lastInsertRowid);
    try {
      const msg = await hub.sendMessage(channelId, item.text);
      finishLog.run("sent", msg.id ?? null, null, logId);
      done({ attendeeId: item.attendeeId, outcome: "sent", messageId: msg.id });
    } catch (err) {
      const e = err as HubError;
      // No HTTP answer, or a 5xx: we cannot tell if the message went through. Never retry blindly.
      const ambiguous = e.status === undefined || e.status >= 500;
      const reason = e.message;
      finishLog.run(ambiguous ? "unknown" : "failed", null, reason, logId);
      done({ attendeeId: item.attendeeId, outcome: ambiguous ? "unknown" : "failed", reason });
      if (ambiguous) stoppedEarly = "Stopped because a send had an unknown result. Check the hub before trying again.";
      else if (++failures >= MAX_FAILURES) stoppedEarly = `Stopped after ${MAX_FAILURES} problems.`;
    }
  }

  const summary: Record<SendOutcome, number> = { sent: 0, failed: 0, unknown: 0, skipped: 0, not_attempted: 0 };
  for (const r of results) summary[r.outcome]++;
  const clean = summary.failed + summary.unknown + summary.not_attempted === 0;
  const status = clean ? "sent" : "partial";
  db.prepare("UPDATE batches SET status = ?, finished_at = ? WHERE id = ?").run(status, now().toISOString(), batch.id);

  return {
    batchId: batch.id,
    status,
    testMode: cfg.testMode,
    summary,
    stoppedEarly,
    results,
    note: clean
      ? "Done. Every attempt is in the send log."
      : "Not everything went out. Do not retry blindly: prepare a new batch for the missing people. Anyone already messaged is blocked automatically, and the hub's history is checked again before each send.",
  };
}
