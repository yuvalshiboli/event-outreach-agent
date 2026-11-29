import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HubError } from "../src/hub/adapter.js";
import { cancelBatch, editBatch, prepareOutreach, previewBatch } from "../src/outreach/batch.js";
import { recordDecision } from "../src/outreach/decisions.js";
import { approveAndSend, SendRefused } from "../src/outreach/send.js";
import { cfgWith, FakeSender, msg, seedDb } from "./helpers.js";

const T0 = new Date("2026-10-17T12:00:00Z");
const at = (mins: number) => () => new Date(T0.getTime() + mins * 60_000);

function ready(env: Record<string, string> = {}, ids: [string, string][] = [["att_1", "Amara"], ["att_2", "Ben"]]) {
  const db = seedDb();
  const cfg = cfgWith(env);
  // Distinct wording so the similarity flag stays quiet.
  const recipients = ids.map(([id, first], i) => ({
    attendeeId: id,
    text: msg(first, ["Your lead scoring work caught my eye.", "Curious how you handle intent signals today.", "Pipeline research is our specialty."][i % 3]),
  }));
  const preview = prepareOutreach(db, cfg, recipients, at(0));
  return { db, cfg, preview, hub: new FakeSender() };
}

const approve = (p: { batchId: string; fingerprint: string; summary: { recipients: number } }, over = {}) => ({
  batchId: p.batchId,
  fingerprint: p.fingerprint,
  expectedRecipients: p.summary.recipients,
  approvalText: "Yes, send it",
  ...over,
});

describe("prepare, edit and preview", () => {
  it("creates a ready batch with a fingerprint, expiry and full preview", () => {
    const { preview } = ready();
    expect(preview.status).toBe("ready");
    expect(preview.canSend).toBe(true);
    expect(preview.fingerprint).toHaveLength(16);
    expect(preview.expiresAt).toBe("2026-10-17T12:30:00.000Z");
    expect(preview.items[0]).toMatchObject({ attendeeId: "att_1", name: "Amara Williams", company: "Tidewell Labs" });
    expect(preview.nextStep).toContain("approve_and_send");
  });
  it("saves a blocked batch with the reasons, and cannot send it", async () => {
    const db = seedDb();
    const cfg = cfgWith();
    const p = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: "too short" }], at(0));
    expect(p.status).toBe("blocked");
    expect(p.items[0].errors.map((e) => e.code)).toContain("too_short");
    await expect(approveAndSend(db, new FakeSender(), cfg, approve(p), at(1))).rejects.toThrow(/blocked/);
  });
  it("an edit re-validates, changes the fingerprint and can unblock a batch", () => {
    const db = seedDb();
    const cfg = cfgWith();
    const p = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: "too short" }], at(0));
    const fixed = editBatch(db, cfg, p.batchId, [{ attendeeId: "att_1", text: msg("Amara") }], at(1));
    expect(fixed.status).toBe("ready");
    expect(fixed.fingerprint).not.toBe(p.fingerprint);
  });
  it("edits can add and remove recipients", () => {
    const { db, cfg, preview } = ready();
    const p = editBatch(db, cfg, preview.batchId, [{ attendeeId: "att_1", remove: true }, { attendeeId: "att_3", text: msg("Elena", "A new angle for you.") }], at(1));
    expect(p.items.map((i) => i.attendeeId)).toEqual(["att_2", "att_3"]);
  });
  it("same content gives the same fingerprint; any wording change gives a new one", () => {
    const a = ready().preview;
    const b = ready().preview;
    expect(a.fingerprint).toBe(b.fingerprint);
    const { db, cfg } = ready();
    const c = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: msg("Amara", "Different.") }], at(0));
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });
  it("expires after 30 minutes, and an edit refreshes it", () => {
    const { db, cfg, preview } = ready();
    expect(previewBatch(db, cfg, preview.batchId, at(29)).canSend).toBe(true);
    const late = previewBatch(db, cfg, preview.batchId, at(31));
    expect(late.status).toBe("expired");
    expect(late.canSend).toBe(false);
    expect(editBatch(db, cfg, preview.batchId, [], at(31)).status).toBe("ready");
  });
  it("cannot edit a batch that was already sent, or cancel it", async () => {
    const { db, cfg, preview, hub } = ready();
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(() => editBatch(db, cfg, preview.batchId, [], at(2))).toThrow(/can no longer be edited/);
    expect(() => cancelBatch(db, preview.batchId)).toThrow();
  });
});

describe("approve_and_send: the approval gate", () => {
  it("sends an approved batch and records everything", async () => {
    const { db, cfg, preview, hub } = ready();
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.status).toBe("sent");
    expect(r.summary.sent).toBe(2);
    expect(hub.sent.map((s) => s.channelId)).toEqual(["ch_att_1", "ch_att_2"]);
    const log = db.prepare("SELECT outcome, test_mode, batch_id FROM send_log ORDER BY id").all();
    expect(log).toEqual([
      { outcome: "sent", test_mode: 0, batch_id: preview.batchId },
      { outcome: "sent", test_mode: 0, batch_id: preview.batchId },
    ]);
    const b = db.prepare("SELECT status, approval_text FROM batches").get();
    expect(b).toEqual({ status: "sent", approval_text: "Yes, send it" });
  });
  it("refuses without the rep's approval text", async () => {
    const { db, cfg, preview, hub } = ready();
    await expect(approveAndSend(db, hub, cfg, approve(preview, { approvalText: "  " }), at(1))).rejects.toBeInstanceOf(SendRefused);
    expect(hub.sent).toEqual([]);
  });
  it("refuses a wrong fingerprint (the rep approved a different preview)", async () => {
    const { db, cfg, preview, hub } = ready();
    await expect(approveAndSend(db, hub, cfg, approve(preview, { fingerprint: "0000000000000000" }), at(1))).rejects.toThrow(/fingerprint/);
    expect(hub.sent).toEqual([]);
  });
  it("refuses if the batch was edited after the rep saw it", async () => {
    const { db, cfg, preview, hub } = ready();
    editBatch(db, cfg, preview.batchId, [{ attendeeId: "att_1", text: msg("Amara", "Sneaky edit.") }], at(1));
    await expect(approveAndSend(db, hub, cfg, approve(preview), at(2))).rejects.toThrow(/fingerprint/);
    expect(hub.sent).toEqual([]);
  });
  it("refuses if the recipient count differs from what the rep saw", async () => {
    const { db, cfg, preview, hub } = ready();
    await expect(approveAndSend(db, hub, cfg, approve(preview, { expectedRecipients: 1 }), at(1))).rejects.toThrow(/approved 1 recipients/);
  });
  it("refuses an expired batch", async () => {
    const { db, cfg, preview, hub } = ready();
    await expect(approveAndSend(db, hub, cfg, approve(preview), at(45))).rejects.toThrow(/expired/);
    expect(hub.sent).toEqual([]);
  });
  it("cannot run the same batch twice", async () => {
    const { db, cfg, preview, hub } = ready();
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    await expect(approveAndSend(db, hub, cfg, approve(preview), at(2))).rejects.toThrow(/is sent, not ready/);
    expect(hub.sent).toHaveLength(2);
  });
  it("refuses a cancelled batch", async () => {
    const { db, cfg, preview, hub } = ready();
    cancelBatch(db, preview.batchId);
    await expect(approveAndSend(db, hub, cfg, approve(preview), at(1))).rejects.toThrow(/cancelled/);
  });
});

describe("approve_and_send: test mode", () => {
  it("only lets allowlisted people through while test mode is on", () => {
    const { preview } = ready({ TEST_MODE: "true", TEST_ALLOWLIST: "att_1" });
    expect(preview.status).toBe("blocked"); // att_2 is not on the allowlist
    expect(preview.items.find((i) => i.attendeeId === "att_2")?.errors.map((e) => e.code)).toContain("test_mode");
  });
  it("sends to an allowlisted person in test mode and tags the log", async () => {
    const { db, cfg, preview, hub } = ready({ TEST_MODE: "true", TEST_ALLOWLIST: "att_1" }, [["att_1", "Amara"]]);
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(hub.sent).toHaveLength(1);
    expect(db.prepare("SELECT test_mode FROM send_log").get()).toEqual({ test_mode: 1 });
  });
  it("re-checks at send time: a batch prepared with test mode off cannot leak if it is on at send", async () => {
    const { db, preview, hub } = ready(); // prepared with TEST_MODE=false
    const strict = cfgWith({ TEST_MODE: "true", TEST_ALLOWLIST: "att_1" });
    const r = await approveAndSend(db, hub, strict, approve(preview), at(1));
    expect(hub.sent.map((s) => s.channelId)).toEqual(["ch_att_1"]);
    expect(r.results.find((x) => x.attendeeId === "att_2")).toMatchObject({ outcome: "skipped" });
    expect(db.prepare("SELECT outcome FROM send_log WHERE attendee_id = 'att_2'").get()).toEqual({ outcome: "blocked" });
  });
});

describe("approve_and_send: never twice", () => {
  it("blocks a second batch to the same person", async () => {
    const { db, cfg, preview, hub } = ready();
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    const again = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: msg("Amara", "Following up.") }], at(2));
    expect(again.status).toBe("blocked");
    expect(again.items[0].errors.map((e) => e.code)).toContain("already_messaged");
    recordDecision(db, { kind: "resend_override", key: "att_1", choice: "allow", note: "rep said ok" });
    const allowed = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: msg("Amara", "Following up.") }], at(3));
    expect(allowed.status).toBe("ready");
  });
  it("skips someone the hub says we already wrote to (even if our own log is empty)", async () => {
    const { db, cfg, preview, hub } = ready();
    hub.history.set("ch_att_1", [{ fromUserId: "usr_me", text: "earlier hello", createdAt: "x" }]);
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.results[0]).toMatchObject({ attendeeId: "att_1", outcome: "skipped" });
    expect(r.results[1].outcome).toBe("sent");
    expect(hub.sent.map((s) => s.channelId)).toEqual(["ch_att_2"]);
  });
  it("does not skip someone who only received messages from other people", async () => {
    const { db, cfg, preview, hub } = ready();
    hub.history.set("ch_att_1", [{ fromUserId: "usr_other", text: "hi", createdAt: "x" }]);
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.summary.sent).toBe(2);
  });
  it("re-checks do-not-contact right before sending", async () => {
    const { db, cfg, preview, hub } = ready();
    db.prepare("INSERT INTO do_not_contact (attendee_id, reason, source, added_at) VALUES ('att_2', 'stop', 'reply', 'now')").run();
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.results.map((x) => x.outcome)).toEqual(["sent", "skipped"]);
    expect(hub.sent).toHaveLength(1);
  });
});

describe("approve_and_send: failures", () => {
  const three = () => ready({}, [["att_1", "Amara"], ["att_2", "Ben"], ["att_3", "Elena"]]);

  it("a rejected send (4xx) is recorded as failed and the batch continues", async () => {
    const { db, cfg, preview, hub } = three();
    hub.sendErrors = [new HubError("rejected", 400), null, null];
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.results.map((x) => x.outcome)).toEqual(["failed", "sent", "sent"]);
    expect(r.status).toBe("partial");
    expect(db.prepare("SELECT outcome FROM send_log WHERE attendee_id = 'att_1'").get()).toEqual({ outcome: "failed" });
  });
  it("an unclear result (5xx or no answer) stops the batch and is never retried", async () => {
    const { db, cfg, preview, hub } = three();
    hub.sendErrors = [null, new HubError("server error", 503), null];
    const r = await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(r.results.map((x) => x.outcome)).toEqual(["sent", "unknown", "not_attempted"]);
    expect(r.stoppedEarly).toMatch(/unknown result/);
    expect(hub.sent).toHaveLength(1);
    expect(db.prepare("SELECT outcome FROM send_log WHERE attendee_id = 'att_2'").get()).toEqual({ outcome: "unknown" });
  });
  it("after an unclear result, the hub's own history decides on the next try", async () => {
    const { db, cfg, preview, hub } = three();
    hub.sendErrors = [new HubError("network", undefined)];
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    // The hub shows the message did arrive:
    hub.history.set("ch_att_1", [{ fromUserId: "usr_me", text: "x", createdAt: "x" }]);
    const retry = prepareOutreach(db, cfg, [{ attendeeId: "att_1", text: msg("Amara", "Retry.") }], at(2));
    expect(retry.items[0].warnings.map((w) => w.code)).toContain("earlier_attempt");
    const r = await approveAndSend(db, hub, cfg, approve(retry), at(3));
    expect(r.results[0]).toMatchObject({ outcome: "skipped" });
    expect(hub.sent).toHaveLength(0);
  });
  it("stops after three failures", async () => {
    const { db, cfg, hub } = ready({}, [["att_0", "Thomas"], ["att_1", "Amara"], ["att_2", "Ben"], ["att_3", "Elena"], ["att_9", "Maya"]]);
    const p = prepareOutreach(db, cfg, ["att_0", "att_1", "att_2", "att_3", "att_9"].map((id, i) => ({ attendeeId: id, text: msg(["Thomas", "Amara", "Ben", "Elena", "Maya"][i], `Unique line number ${i} about topic ${i * 7}.`) })), at(0));
    hub.sendErrors = [new HubError("no", 400), new HubError("no", 400), new HubError("no", 400)];
    const r = await approveAndSend(db, hub, cfg, approve(p), at(1));
    expect(r.results.map((x) => x.outcome)).toEqual(["failed", "failed", "failed", "not_attempted", "not_attempted"]);
  });
  it("writes the attempt to the log before sending", async () => {
    const { db, cfg, preview } = ready({}, [["att_1", "Amara"]]);
    let seenDuringSend: unknown;
    const hub = new FakeSender();
    const original = hub.sendMessage.bind(hub);
    hub.sendMessage = async (c: string, t: string) => {
      seenDuringSend = db.prepare("SELECT outcome FROM send_log WHERE attendee_id = 'att_1'").get();
      return original(c, t);
    };
    await approveAndSend(db, hub, cfg, approve(preview), at(1));
    expect(seenDuringSend).toEqual({ outcome: "attempting" });
  });
});

describe("structure", () => {
  it("nothing outside the sender module calls the hub's sendMessage", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && readFileSync(p, "utf8").match(/\.sendMessage\(/)) offenders.push(p.replace(/\\/g, "/"));
      }
    };
    walk("src");
    walk("scripts");
    expect(offenders.sort()).toEqual(["src/outreach/send.ts"]);
  });
});
