import { createHash, randomBytes } from "node:crypto";
import { loadAttendees } from "../find/profile.js";
import type { Db } from "../store/db.js";
import type { OutreachConfig } from "./config.js";
import { validateBatch, type BatchCheck, type DraftItem, type Issue } from "./validate.js";

export type BatchStatus = "ready" | "blocked" | "sending" | "sent" | "partial" | "expired" | "cancelled";

export interface PreviewItem {
  attendeeId: string;
  name: string;
  title: string;
  company: string;
  fitScore: number | null;
  text: string;
  characters: number;
  status: string;
  errors: Issue[];
  warnings: Issue[];
}

export interface BatchPreview {
  batchId: string;
  status: BatchStatus;
  fingerprint: string;
  expiresAt: string;
  testMode: boolean;
  canSend: boolean;
  summary: { recipients: number; withErrors: number; withWarnings: number };
  batchErrors: Issue[];
  items: PreviewItem[];
  nextStep: string;
}

export interface EditInput {
  attendeeId: string;
  /** New text for this recipient. If the recipient is not in the batch yet, they are added. */
  text?: string;
  remove?: boolean;
}

/** A short fingerprint of the exact recipients and wording. Any change gives a new one. */
export function fingerprintOf(items: DraftItem[]): string {
  const canonical = [...items]
    .sort((a, b) => a.attendeeId.localeCompare(b.attendeeId))
    .map((i) => [i.attendeeId, i.text]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

interface BatchRow {
  id: string;
  created_at: string;
  expires_at: string;
  status: BatchStatus;
  fingerprint: string;
  batch_errors: string | null;
  approved_at: string | null;
}
interface ItemRow {
  attendee_id: string;
  position: number;
  text: string;
  status: string;
  issues: string | null;
}

function isReady(check: BatchCheck): boolean {
  return check.batchErrors.length === 0 && check.items.every((i) => i.errors.length === 0);
}

function writeItems(db: Db, batchId: string, items: DraftItem[], check: BatchCheck): void {
  db.prepare("DELETE FROM batch_items WHERE batch_id = ?").run(batchId);
  const ins = db.prepare("INSERT INTO batch_items (batch_id, attendee_id, position, text, issues) VALUES (?, ?, ?, ?, ?)");
  items.forEach((it, i) => {
    const c = check.items[i];
    ins.run(batchId, it.attendeeId, i, it.text, JSON.stringify({ errors: c.errors, warnings: c.warnings }));
  });
}

/** Validate the drafts and save them as a batch for the rep to review. Sends nothing. */
export function prepareOutreach(
  db: Db,
  cfg: OutreachConfig,
  recipients: DraftItem[],
  now: () => Date = () => new Date(),
): BatchPreview {
  const items = recipients.map((r) => ({ attendeeId: r.attendeeId.trim(), text: r.text }));
  const check = validateBatch(db, cfg, items);
  const id = `b_${randomBytes(4).toString("hex")}`;
  const t = now();
  const expires = new Date(t.getTime() + cfg.batchTtlMinutes * 60_000);
  db.transaction(() => {
    db.prepare(
      "INSERT INTO batches (id, created_at, expires_at, status, fingerprint, batch_errors) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, t.toISOString(), expires.toISOString(), isReady(check) ? "ready" : "blocked", fingerprintOf(items), JSON.stringify(check.batchErrors));
    writeItems(db, id, items, check);
  })();
  return previewBatch(db, cfg, id, now);
}

/** Change a batch. It is re-validated, gets a new fingerprint and a fresh expiry, and any approval is void. */
export function editBatch(
  db: Db,
  cfg: OutreachConfig,
  batchId: string,
  edits: EditInput[],
  now: () => Date = () => new Date(),
): BatchPreview {
  const batch = db.prepare("SELECT * FROM batches WHERE id = ?").get(batchId) as BatchRow | undefined;
  if (!batch) throw new Error(`No batch ${batchId}.`);
  if (batch.status !== "ready" && batch.status !== "blocked" && batch.status !== "expired") {
    throw new Error(`Batch ${batchId} is ${batch.status} and can no longer be edited. Prepare a new batch instead.`);
  }
  const rows = db.prepare("SELECT attendee_id, text FROM batch_items WHERE batch_id = ? ORDER BY position").all(batchId) as {
    attendee_id: string;
    text: string;
  }[];
  let items: DraftItem[] = rows.map((r) => ({ attendeeId: r.attendee_id, text: r.text }));
  for (const e of edits) {
    const id = e.attendeeId.trim();
    if (e.remove) {
      items = items.filter((i) => i.attendeeId !== id);
    } else if (e.text !== undefined) {
      const existing = items.find((i) => i.attendeeId === id);
      if (existing) existing.text = e.text;
      else items.push({ attendeeId: id, text: e.text });
    }
  }
  const check = validateBatch(db, cfg, items);
  const t = now();
  db.transaction(() => {
    db.prepare(
      "UPDATE batches SET status = ?, fingerprint = ?, batch_errors = ?, expires_at = ?, approved_at = NULL, approval_text = NULL WHERE id = ?",
    ).run(
      isReady(check) ? "ready" : "blocked",
      fingerprintOf(items),
      JSON.stringify(check.batchErrors),
      new Date(t.getTime() + cfg.batchTtlMinutes * 60_000).toISOString(),
      batchId,
    );
    writeItems(db, batchId, items, check);
  })();
  return previewBatch(db, cfg, batchId, now);
}

export function previewBatch(db: Db, cfg: OutreachConfig, batchId: string, now: () => Date = () => new Date()): BatchPreview {
  const batch = db.prepare("SELECT * FROM batches WHERE id = ?").get(batchId) as BatchRow | undefined;
  if (!batch) throw new Error(`No batch ${batchId}.`);
  const rows = db.prepare("SELECT * FROM batch_items WHERE batch_id = ? ORDER BY position").all(batchId) as ItemRow[];
  const people = new Map(loadAttendees(db).map((a) => [a.id, a]));

  let status = batch.status;
  if ((status === "ready" || status === "blocked") && Date.parse(batch.expires_at) <= now().getTime()) status = "expired";

  const items: PreviewItem[] = rows.map((r) => {
    const p = people.get(r.attendee_id);
    const issues = r.issues ? (JSON.parse(r.issues) as { errors: Issue[]; warnings: Issue[] }) : { errors: [], warnings: [] };
    return {
      attendeeId: r.attendee_id,
      name: p?.name ?? "(unknown)",
      title: p?.title ?? "",
      company: p?.company ?? "",
      fitScore: p?.fit.score ?? null,
      text: r.text,
      characters: r.text.trim().length,
      status: r.status,
      errors: issues.errors,
      warnings: issues.warnings,
    };
  });
  const batchErrors = batch.batch_errors ? (JSON.parse(batch.batch_errors) as Issue[]) : [];
  const canSend = status === "ready";
  return {
    batchId,
    status,
    fingerprint: batch.fingerprint,
    expiresAt: batch.expires_at,
    testMode: cfg.testMode,
    canSend,
    summary: {
      recipients: items.length,
      withErrors: items.filter((i) => i.errors.length).length,
      withWarnings: items.filter((i) => i.warnings.length).length,
    },
    batchErrors,
    items,
    nextStep: canSend
      ? `Show this exact preview to the rep. Only if the rep approves it, call approve_and_send with batch ${batchId}, fingerprint ${batch.fingerprint} and ${items.length} recipients. Any edit changes the fingerprint and voids approval.`
      : status === "expired"
        ? "This batch expired. Re-prepare it (edit it to refresh the expiry), then show the rep the new preview."
        : "This batch cannot be sent yet. Fix the errors (edit the batch, or ask the rep to record a decision) and show the rep the new preview.",
  };
}

export function cancelBatch(db: Db, batchId: string): void {
  const r = db.prepare("UPDATE batches SET status = 'cancelled' WHERE id = ? AND status IN ('ready','blocked','expired')").run(batchId);
  if (r.changes === 0) throw new Error(`Batch ${batchId} does not exist or can no longer be cancelled.`);
}
