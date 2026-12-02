// The demo app's browser view: what a person watching the demo sees.
import { afterEach, describe, expect, it } from "vitest";
import { startMockHub, type MockHub } from "../mock-hub/server.js";
import { RestHubAdapter } from "../src/hub/rest-adapter.js";
import { prepareOutreach } from "../src/outreach/batch.js";
import { approveAndSend } from "../src/outreach/send.js";
import { refreshAttendees } from "../src/refresh.js";
import { checkReplies } from "../src/replies.js";
import { openDb } from "../src/store/db.js";
import { cfgWith, msg } from "./helpers.js";

const running: MockHub[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((m) => m.stop()));
});

async function setup() {
  const mock = await startMockHub();
  running.push(mock);
  const hub = new RestHubAdapter(mock.hubConfig(), { readIntervalMs: 0, sendIntervalMs: 0, baseBackoffMs: 1 });
  const db = openDb();
  await refreshAttendees(hub, db);
  return { mock, hub, db, cfg: cfgWith({ TEST_MODE: "true", TEST_ALLOWLIST: "att_0" }) };
}
const state = async (mock: MockHub) => (await fetch(`${mock.url}/ui/state`)).json() as Promise<any>;

describe("demo app browser view", () => {
  it("serves the hub page with the event name, and never renders attendee text as HTML", async () => {
    const { mock } = await setup();
    const res = await fetch(mock.url);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("GTM Forge 2026");
    expect(html).not.toContain("innerHTML");
  });

  it("lists every attendee", async () => {
    const { mock } = await setup();
    const s = await state(mock);
    expect(s.attendees).toHaveLength(231);
    expect(s.conversations).toEqual([]);
  });

  it("shows a message in the inbox once the connector sends it", async () => {
    const { mock, hub, db, cfg } = await setup();
    const p = prepareOutreach(db, cfg, [{ attendeeId: "att_0", text: msg("Thomas") }]);
    await approveAndSend(db, hub, cfg, { batchId: p.batchId, fingerprint: p.fingerprint, expectedRecipients: 1, approvalText: "yes" });
    const s = await state(mock);
    expect(s.conversations).toHaveLength(1);
    expect(s.conversations[0].attendee).toMatchObject({ id: "att_0", firstName: "Thomas" });
    expect(s.conversations[0].messages).toEqual([expect.objectContaining({ text: msg("Thomas"), fromMe: true })]);
  });

  it("the demo reply control creates a reply that check_replies picks up", async () => {
    const { mock, hub, db, cfg } = await setup();
    const p = prepareOutreach(db, cfg, [{ attendeeId: "att_0", text: msg("Thomas") }]);
    await approveAndSend(db, hub, cfg, { batchId: p.batchId, fingerprint: p.fingerprint, expectedRecipients: 1, approvalText: "yes" });
    const r = await fetch(`${mock.url}/ui/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attendeeId: "att_0", text: "Sure, Tuesday works" }) });
    expect(r.ok).toBe(true);
    expect((await state(mock)).conversations[0].messages.at(-1)).toMatchObject({ text: "Sure, Tuesday works", fromMe: false });
    const replies = await checkReplies(db, hub);
    expect(replies.newReplies[0]).toMatchObject({ attendeeId: "att_0", untrusted_reply_text: "Sure, Tuesday works" });
  });

  it("refuses a demo reply without an attendee or text", async () => {
    const { mock } = await setup();
    const r = await fetch(`${mock.url}/ui/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attendeeId: "att_0", text: " " }) });
    expect(r.status).toBe(400);
  });
});
