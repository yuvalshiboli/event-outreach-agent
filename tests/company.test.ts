import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { companyConfigPath, coreMessaging, parseCompany } from "../src/company.js";

const shipped = JSON.parse(readFileSync("company.json", "utf8"));

describe("company profile (company.json)", () => {
  it("the shipped demo profile is valid", () => {
    expect(parseCompany(shipped).company).toBe("Signalcraft");
  });
  it("any company can swap in its own messaging without touching code", () => {
    const acme = parseCompany({
      ...shipped,
      company: "Acme Analytics",
      event: { name: "DataConf 2027", location: "Lisbon" },
      angle: "Acme answers board questions from scattered data in minutes.",
      ask: "a 20-minute coffee",
    });
    const text = coreMessaging(acme);
    expect(text).toContain("Acme Analytics's angle");
    expect(text).toContain("a 20-minute coffee (DataConf 2027, Lisbon)");
    expect(text).toContain("say only what is written here about Acme Analytics");
    expect(text).not.toContain("Signalcraft");
  });
  it("says exactly what is wrong with a broken profile", () => {
    expect(() => parseCompany({ ...shipped, angle: "  " })).toThrow(/angle: angle is empty/);
    expect(() => parseCompany({ ...shipped, icp: { ...shipped.icp, coreTopics: [] } })).toThrow(/icp.coreTopics/);
    expect(() => parseCompany({ ...shipped, icp: { ...shipped.icp, painPoints: [{ label: "x", match: "y", points: 99 }] } })).toThrow(/points/);
  });
  it("the home market bonus is optional", () => {
    const { homeMarket, ...icp } = shipped.icp;
    expect(parseCompany({ ...shipped, icp }).icp.homeMarket).toBeUndefined();
  });
  it("COMPANY_CONFIG can point to another file", () => {
    expect(companyConfigPath({})).toMatch(/company\.json$/);
    expect(companyConfigPath({ COMPANY_CONFIG: "profiles/acme.json" })).toMatch(/profiles[\\/]acme\.json$/);
  });
});
