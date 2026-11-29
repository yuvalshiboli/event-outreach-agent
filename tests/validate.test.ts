import { describe, expect, it } from "vitest";
import { addDoNotContact, recordDecision } from "../src/outreach/decisions.js";
import { validateBatch } from "../src/outreach/validate.js";
import { cfgWith, msg, seedDb } from "./helpers.js";

const codes = (check: ReturnType<typeof validateBatch>, i = 0) => check.items[i].errors.map((e) => e.code);
const one = (text: string, id = "att_1", env: Record<string, string> = {}, db = seedDb()) =>
  validateBatch(db, cfgWith(env), [{ attendeeId: id, text }]);

describe("message text rules", () => {
  it("accepts a good message", () => {
    expect(codes(one(msg("Amara")))).toEqual([]);
  });
  it("enforces length 80-600", () => {
    expect(codes(one("Hi Amara, quick note."))).toContain("too_short");
    expect(codes(one(msg("Amara", "x".repeat(600))))).toContain("too_long");
  });
  it.each(["{{first_name}}", "[Name]", "<company>", "{company}", "%NAME%"])("rejects the placeholder %s", (p) => {
    expect(codes(one(msg("Amara", `Also ${p}.`)))).toContain("placeholder");
  });
  it("checks the greeting names the right person", () => {
    expect(codes(one(msg("Ben")))).toContain("wrong_greeting"); // sent to Amara, says Ben
    expect(codes(one("Quick question about your pipeline data. ".repeat(3)))).toContain("no_greeting");
    expect(codes(one(msg("amara")))).toEqual([]); // case does not matter
  });
  it("only allows links from allowed domains (and their subdomains)", () => {
    const text = msg("Amara", "Details: https://signalcraft.example/forge");
    expect(codes(one(text))).toContain("link_not_allowed"); // nothing allowed by default
    expect(codes(one(text, "att_1", { ALLOWED_LINK_DOMAINS: "signalcraft.example" }))).toEqual([]);
    expect(codes(one(msg("Amara", "See https://cal.signalcraft.example/x"), "att_1", { ALLOWED_LINK_DOMAINS: "signalcraft.example" }))).toEqual([]);
    expect(codes(one(msg("Amara", "See https://evilsignalcraft.example/x"), "att_1", { ALLOWED_LINK_DOMAINS: "signalcraft.example" }))).toContain("link_not_allowed");
    expect(codes(one(msg("Amara", "See www.example.com"), "att_1", { ALLOWED_LINK_DOMAINS: "signalcraft.example" }))).toContain("link_not_allowed");
  });
  it("blocks spammy phrases, including ones added in .env", () => {
    expect(codes(one(msg("Amara", "This is a limited time offer.")))).toContain("blocked_phrase");
    expect(codes(one(msg("Amara", "Our secret sauce."), "att_1", { BLOCKED_PHRASES: "secret sauce" }))).toContain("blocked_phrase");
  });
  it("rejects hidden characters", () => {
    expect(codes(one(msg("Amara", "hello​world")))).toContain("hidden_characters");
  });
});

describe("recipient rules", () => {
  it("rejects unknown and removed recipients", () => {
    expect(codes(one(msg("Nobody"), "att_999"))).toEqual(["unknown_recipient"]);
    expect(codes(one(msg("Gone"), "att_77"))).toContain("not_on_list");
  });
  it("rejects do-not-contact recipients", () => {
    const db = seedDb();
    addDoNotContact(db, "att_1", "replied: stop", "reply");
    expect(codes(one(msg("Amara"), "att_1", {}, db))).toContain("do_not_contact");
  });
  it("rejects someone already messaged, unless the rep records an override", () => {
    const db = seedDb();
    db.prepare("INSERT INTO send_log (attendee_id, text, attempted_at, outcome, test_mode) VALUES ('att_1', 'x', 'now', 'sent', 0)").run();
    expect(codes(one(msg("Amara"), "att_1", {}, db))).toContain("already_messaged");
    recordDecision(db, { kind: "resend_override", key: "att_1", choice: "allow" });
    expect(codes(one(msg("Amara"), "att_1", {}, db))).not.toContain("already_messaged");
  });
  it("only counts successful sends as 'already messaged', and warns about failed ones", () => {
    const db = seedDb();
    db.prepare("INSERT INTO send_log (attendee_id, text, attempted_at, outcome, test_mode) VALUES ('att_1', 'x', 'now', 'failed', 0)").run();
    const c = one(msg("Amara"), "att_1", {}, db);
    expect(codes(c)).toEqual([]);
    expect(c.items[0].warnings.map((w) => w.code)).toContain("earlier_attempt");
  });
  it("blocks unresolved likely duplicates until the rep decides", () => {
    const db = seedDb();
    expect(codes(one(msg("Leo"), "att_44", {}, db))).toContain("likely_duplicate");
    recordDecision(db, { kind: "duplicate", key: "att_138|att_44", choice: "different_people" });
    expect(codes(one(msg("Leo"), "att_44", {}, db))).toEqual([]);
  });
  it("treats confirmed same-person duplicates as one: no second message, no two in a batch", () => {
    const db = seedDb();
    recordDecision(db, { kind: "duplicate", key: "att_138|att_44", choice: "same_person" });
    const both = validateBatch(db, cfgWith(), [
      { attendeeId: "att_44", text: msg("Leo") },
      { attendeeId: "att_138", text: msg("Leo", "Different words here so it is not flagged as a copy.") },
    ]);
    expect(codes(both, 0)).toEqual([]);
    expect(codes(both, 1)).toContain("duplicate_in_batch");
    db.prepare("INSERT INTO send_log (attendee_id, text, attempted_at, outcome, test_mode) VALUES ('att_44', 'x', 'now', 'sent', 0)").run();
    expect(codes(one(msg("Leo"), "att_138", {}, db))).toContain("already_messaged");
  });
  it("rejects a decision key that is not a flagged duplicate", () => {
    expect(() => recordDecision(seedDb(), { kind: "duplicate", key: "att_1|att_2", choice: "same_person" })).toThrow(/not a flagged duplicate/);
  });
});

describe("batch rules", () => {
  it("enforces the batch cap", () => {
    const c = validateBatch(seedDb(), cfgWith({ BATCH_CAP: "2" }), ["att_1", "att_2", "att_3"].map((id) => ({ attendeeId: id, text: msg("X") })));
    expect(c.batchErrors.map((e) => e.code)).toEqual(["batch_too_large"]);
  });
  it("rejects an empty batch and a repeated recipient", () => {
    expect(validateBatch(seedDb(), cfgWith(), []).batchErrors[0].code).toBe("empty_batch");
    const c = validateBatch(seedDb(), cfgWith(), [
      { attendeeId: "att_1", text: msg("Amara") },
      { attendeeId: "att_1", text: msg("Amara", "again") },
    ]);
    expect(codes(c, 1)).toContain("repeated_in_batch");
  });
  it("flags near-identical messages (names ignored) but still allows them", () => {
    const c = validateBatch(seedDb(), cfgWith(), [
      { attendeeId: "att_1", text: msg("Amara") },
      { attendeeId: "att_2", text: msg("Ben") },
    ]);
    expect(c.items[0].warnings.map((w) => w.code)).toContain("near_identical");
    expect(codes(c, 0)).toEqual([]);
  });
  it("does not flag genuinely different messages", () => {
    const c = validateBatch(seedDb(), cfgWith(), [
      { attendeeId: "att_1", text: msg("Amara", "Saw your talk on lead routing at Tidewell and thought of our work on account signals.") },
      { attendeeId: "att_2", text: "Hey Ben, Brandloop's move into enterprise sounds like a big lift. Signalcraft shows which accounts are already in market so your SDRs stop guessing, worth 15 minutes at GTM Forge in Boston?" },
    ]);
    expect(c.items[0].warnings).toEqual([]);
  });
});

describe("test mode", () => {
  it("only allows the allowlist while on, and is on by default", () => {
    const on = { TEST_MODE: "true", TEST_ALLOWLIST: "att_0,att_9" };
    expect(codes(one(msg("Amara"), "att_1", on))).toContain("test_mode");
    expect(codes(one(msg("Thomas"), "att_0", on))).toEqual([]);
    expect(codes(one(msg("Amara"), "att_1", { TEST_MODE: "", TEST_ALLOWLIST: "att_0" }))).toContain("test_mode");
    expect(codes(one(msg("Amara"), "att_1", { TEST_MODE: "flase" }))).toContain("test_mode"); // a typo keeps it ON
  });
});
