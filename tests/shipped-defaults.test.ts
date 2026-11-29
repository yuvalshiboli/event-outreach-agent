import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadOutreachConfig } from "../src/outreach/config.js";

describe("shipped defaults", () => {
  it("the .env template ships with test mode ON, so a fresh install cannot message anyone off the allowlist", () => {
    const template = readFileSync(".env.example", "utf8");
    expect(template).toMatch(/^TEST_MODE=true$/m);
    expect(loadOutreachConfig({ TEST_MODE: "false" }).testMode).toBe(false);
  });
  it("but if the setting is missing, empty or misspelled the code still fails safe: test mode ON", () => {
    expect(loadOutreachConfig({}).testMode).toBe(true);
    expect(loadOutreachConfig({ TEST_MODE: "" }).testMode).toBe(true);
    expect(loadOutreachConfig({ TEST_MODE: "flase" }).testMode).toBe(true);
  });
});
