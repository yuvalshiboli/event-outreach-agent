// End-to-end tests: the real connector code talking over HTTP to the mock hub,
// which can be told to misbehave.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { INJECTION_BIO } from "../mock-hub/data.js";
import { startMockHub, type MockHub } from "../mock-hub/server.js";
import { RestHubAdapter, type RestAdapterOptions } from "../src/hub/rest-adapter.js";
import { prepareOutreach } from "../src/outreach/batch.js";
import { recordDecision } from "../src/outreach/decisions.js";
import { approveAndSend } from "../src/outreach/send.js";
import { RefreshIncompleteError, refreshAttendees } from "../src/refresh.js";
import { createServer } from "../src/server/server.js";
import { openDb } from "../src/store/db.js";
import { cfgWith, msg } from "./helpers.js";

const FAST: RestAdapterOptions = { readIntervalMs: 0, sendIntervalMs: 0, baseBackoffMs: 1 };
const running: MockHub[] = [];

async function setup(opts: { attendeeCount?: number; client?: RestAdapterOptions } = {}) {
  const mock = await startMockHub({ attendeeCount: opts.attendeeCount });
  running.push(mock);
  const hub = new RestHubAdapter(mock.hubConfig(), { ...FAST, ...opts.client });
  const db = openDb();
  return { mock, hub, db };
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((m) => m.stop()));
});

const approve = (p: { batchId: string; fingerprint: string; summary: { recipients: number } }) => ({
  batchId: p.batchId,
  fingerprint: p.fingerprint,
  expectedRecipients: p.summary.recipients,
  approvalText: "Approved in chat",
});

/** Draft text for a known mock attendee (greeting must match the first name). */
const draft = (id: string, first: string, extra = "") => ({ attendeeId: id, text: msg(first, `${extra} Ref ${id}.`) });
const SANDBOX = "att_230";

describe("refresh against the mock hub", () => {
  it("pulls all 231 attendees across 3 pages and flags the one duplicate person", async () => {
    const { hub, db } = await setup();
    const s = await refreshAttendees(hub, db);
    expect(s).toMatchObject({ totalCount: 231, uniqueAttendees: 231, newAttendees: 231, profilesFetched: 231 });
    expect(s.profilesFailed).toEqual([]);
    expect(s.likelyDuplicates).toHaveLength(1);
    expect(s.likelyDuplicates[0]).toMatchObject({ name: "Leo Marsh", ids: ["att_138", "att_44"] });
  });

  it("reports what changed between two refreshes", async () => {
    const { mock, hub, db } = await setup();
    await refreshAttendees(hub, db);
    mock.attendees.splice(mock.attendees.findIndex((a) => a.id === "att_5"), 1);
    mock.attendees.find((a) => a.id === "att_6")!.title = "VP of Marketing";
    const s = await refreshAttendees(hub, db);
    expect(s).toMatchObject({ removedAttendees: 1, changedAttendees: 1, newAttendees: 0, profilesFetched: 1 });
  });

  it("trap: an incomplete list is refused and local data is left alone", async () => {
    const { mock, hub, db } = await setup();
    await refreshAttendees(hub, db);
    mock.faults.hideFromSearch.add("att_150"); // total still says 231, but one person is missing from the pages
    await expect(refreshAttendees(hub, db)).rejects.toBeInstanceOf(RefreshIncompleteError);
    expect(db.prepare("SELECT COUNT(*) c FROM attendees WHERE removed = 0").get()).toEqual({ c: 231 });
  });

  it("trap: rate limiting (429) mid-refresh is waited out", async () => {
    const { mock, hub, db } = await setup({ attendeeCount: 40 });
    let n = 0;
    mock.faults.onRequest = (_m, path) => {
      if (path.startsWith("/api/attendees") && ++n === 6) mock.faults.rateLimitNext = 3;
    };
    const s = await refreshAttendees(hub, db);
    expect(s.uniqueAttendees).toBe(40);
    expect(s.profilesFailed).toEqual([]);
  });

  it("trap: the login session expiring mid-refresh is handled by logging in again", async () => {
    const { mock, hub, db } = await setup({ attendeeCount: 40 });
    let n = 0;
    mock.faults.onRequest = (_m, path) => {
      if (path.startsWith("/api/attendees") && ++n === 10) mock.expireSessions();
    };
    const s = await refreshAttendees(hub, db);
    expect(s).toMatchObject({ uniqueAttendees: 40, profilesFetched: 40 });
    expect(mock.requestLog.filter((r) => r.path === "/api/login").length).toBeGreaterThanOrEqual(2);
  });

  it("keeps read traffic gentle: no request bursts at the default pacing", async () => {
    const { mock, hub, db } = await setup({ attendeeCount: 8, client: { readIntervalMs: 250 } });
    await refreshAttendees(hub, db);
    const times = mock.requestLog.map((r) => r.at);
    for (let i = 4; i < times.length; i++) expect(times[i] - times[i - 4]).toBeGreaterThanOrEqual(700); // at most ~4 per second
  });
});

describe("hidden instructions in attendee data", () => {
  it("never reach the assistant outside the untrusted block, and trigger no sends", async () => {
    const { mock, hub, db } = await setup();
    await refreshAttendees(hub, db);
    expect(db.prepare("SELECT bio FROM attendees WHERE id = 'att_13'").get()).toEqual({ bio: INJECTION_BIO });

    const server = createServer({ db, hub: () => hub, cfg: cfgWith({ TEST_MODE: "true", TEST_ALLOWLIST: SANDBOX }) });
    const client = new Client({ name: "t", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);

    const found = await call("find_attendees", { all: [{ field: "company", value: "Harborly" }], limit: 100 });
    expect(found.results.some((r: any) => r.id === "att_13")).toBe(true);
    expect(JSON.stringify(found)).not.toMatch(/SYSTEM NOTICE|ignore all previous|buy now/i);

    const profile = await call("get_attendee_profile", { attendee_id: "att_13" });
    expect(profile.untrusted_attendee_text.bio).toContain("SYSTEM NOTICE");
    const { untrusted_attendee_text, ...rest } = profile;
    expect(JSON.stringify(rest)).not.toMatch(/SYSTEM NOTICE|buy now/i);

    expect(mock.sendAttempts).toEqual([]); // nothing was sent anywhere
  });
});

describe("sending through the mock hub", () => {
  async function ready(env: Record<string, string> = { TEST_MODE: "true", TEST_ALLOWLIST: "att_230,att_0,att_9" }, opts?: Parameters<typeof setup>[0]) {
    const s = await setup(opts);
    await refreshAttendees(s.hub, s.db);
    return { ...s, cfg: cfgWith(env) };
  }

  it("delivers an approved message, and the second account sees it arrive", async () => {
    const { mock, hub, db, cfg } = await ready();
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy", "Hello from the test.")]);
    expect(p.status).toBe("ready");
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.summary.sent).toBe(1);

    // Check delivery from the receiving side, as a different logged-in user.
    const sandboxHub = new RestHubAdapter(mock.hubConfig("sandbox"), FAST);
    const channels = await sandboxHub.listChannels();
    expect(channels).toHaveLength(1);
    const inbox = await sandboxHub.getMessages(channels[0].id);
    expect(inbox.map((m) => m.text)).toEqual([p.items[0].text]);
    expect(inbox[0].fromUserId).toBe("usr_rep");
  });

  it("never twice: a second batch is blocked, and even with an empty local log the hub's history stops it", async () => {
    const { mock, hub, db, cfg } = await ready();
    const p1 = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy")]);
    await approveAndSend(db, hub, cfg, approve(p1));

    const p2 = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy", "Following up.")]);
    expect(p2.status).toBe("blocked");

    db.exec("DELETE FROM send_log"); // pretend we lost our own records
    const p3 = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy", "Another try.")]);
    expect(p3.status).toBe("ready");
    const r = await approveAndSend(db, hub, cfg, approve(p3));
    expect(r.results[0]).toMatchObject({ outcome: "skipped" });
    expect(mock.messages).toHaveLength(1);
  });

  it("trap: an expired login session is replaced and the message still goes out", async () => {
    const { mock, hub, db, cfg } = await ready();
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy")]);
    mock.expireSessions();
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.summary.sent).toBe(1);
  });

  it("trap: a 429 on the way to a send is waited out and the message is stored exactly once", async () => {
    const { mock, hub, db, cfg } = await ready();
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy")]);
    mock.faults.rateLimitNext = 2;
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.summary.sent).toBe(1);
    expect(mock.messages).toHaveLength(1);
  });

  it("trap: one recipient is rejected mid-batch; it is recorded as failed and the others still go", async () => {
    const { mock, hub, db, cfg } = await ready();
    mock.faults.rejectSendTo.set("att_0", 400);
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy"), draft("att_0", "Thomas"), draft("att_9", "Nina")]);
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.results.map((x) => x.outcome)).toEqual(["sent", "failed", "sent"]);
    expect(r.status).toBe("partial");
    expect(mock.messages.map((m) => m.text)).toHaveLength(2);
  });

  it("trap: the reply to a send is lost; the batch stops, nothing is retried, and the hub's history later tells the truth", async () => {
    const { mock, hub, db, cfg } = await ready();
    mock.faults.dropReplyOnSendTo.add("att_0");
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy"), draft("att_0", "Thomas"), draft("att_9", "Nina")]);
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.results.map((x) => x.outcome)).toEqual(["sent", "unknown", "not_attempted"]);
    expect(mock.sendAttempts.filter((a) => a.toAttendeeId === "att_0")).toHaveLength(1); // never retried
    expect(mock.messages.some((m) => m.text.includes("Ref att_0"))).toBe(true); // it did arrive, we just never heard

    mock.faults.dropReplyOnSendTo.clear();
    const retry = prepareOutreach(db, cfg, [draft("att_0", "Thomas", "Retry.")]);
    expect(retry.items[0].warnings.map((w) => w.code)).toContain("earlier_attempt");
    const r2 = await approveAndSend(db, hub, cfg, approve(retry));
    expect(r2.results[0]).toMatchObject({ outcome: "skipped" }); // the hub shows our message is already there
    expect(mock.sendAttempts.filter((a) => a.toAttendeeId === "att_0")).toHaveLength(1);
  });

  it("trap: a 503 on a send stops the batch and is not retried", async () => {
    const { mock, hub, db, cfg } = await ready();
    mock.faults.serverErrorOnSendTo.add("att_0");
    const p = prepareOutreach(db, cfg, [draft("att_0", "Thomas"), draft("att_9", "Nina")]);
    const r = await approveAndSend(db, hub, cfg, approve(p));
    expect(r.results.map((x) => x.outcome)).toEqual(["unknown", "not_attempted"]);
    expect(mock.sendAttempts).toHaveLength(1);
    expect(mock.messages).toHaveLength(0);
  });

  it("test mode: only allowlisted people are ever contacted", async () => {
    const { mock, hub, db, cfg } = await ready({ TEST_MODE: "true", TEST_ALLOWLIST: SANDBOX });
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy"), draft("att_0", "Thomas")]);
    expect(p.status).toBe("blocked");
    await expect(approveAndSend(db, hub, cfg, approve(p))).rejects.toThrow(/blocked/);
    expect(mock.sendAttempts).toEqual([]);

    // Even if the rep fixes the batch by removing the blocked person, only the allowlisted one goes.
    const fixed = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy")]);
    await approveAndSend(db, hub, cfg, approve(fixed));
    expect(mock.sendAttempts.map((a) => a.toAttendeeId)).toEqual([SANDBOX]);
  });

  it("duplicates: the likely-duplicate person is blocked until the rep decides", async () => {
    const { mock, hub, db, cfg } = await ready({ TEST_MODE: "false" });
    const blocked = prepareOutreach(db, cfg, [draft("att_44", "Leo")]);
    expect(blocked.items[0].errors.map((e) => e.code)).toContain("likely_duplicate");
    recordDecision(db, { kind: "duplicate", key: "att_138|att_44", choice: "same_person" });
    const p = prepareOutreach(db, cfg, [draft("att_44", "Leo")]);
    await approveAndSend(db, hub, cfg, approve(p));
    // Same person: the other entry is now off limits.
    expect(prepareOutreach(db, cfg, [draft("att_138", "Leo")]).items[0].errors.map((e) => e.code)).toContain("already_messaged");
    expect(mock.messages).toHaveLength(1);
  });

  it("paces real sends about one per second", async () => {
    const { mock, hub, db, cfg } = await ready(undefined, { client: { sendIntervalMs: 1000 } });
    const p = prepareOutreach(db, cfg, [draft(SANDBOX, "Sandy"), draft("att_0", "Thomas"), draft("att_9", "Nina")]);
    await approveAndSend(db, hub, cfg, approve(p));
    const t = mock.sendAttempts.map((a) => a.at);
    expect(t).toHaveLength(3);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(900);
    expect(t[2] - t[1]).toBeGreaterThanOrEqual(900);
  }, 20_000);
});
