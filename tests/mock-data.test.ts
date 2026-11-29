import { describe, expect, it } from "vitest";
import { makeAttendees } from "../mock-hub/data.js";

describe("mock hub data", () => {
  it("every bio starts with the person's own title and company, (trap people included)", () => {
    for (const a of makeAttendees()) {
      if (a.id === "att_13") continue; // the hidden-instruction trap has its own bio on purpose
      expect(a.bio.startsWith(`${a.title} at ${a.company}.`), `${a.id}: ${a.bio}`).toBe(true);
    }
  });
  it("contact ids are unique", () => {
    const ids = makeAttendees().map((a) => a.contactId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
