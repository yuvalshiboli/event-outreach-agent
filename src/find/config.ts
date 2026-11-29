// Everything that shapes the fit score and the role/seniority labels lives here.
// The company-specific parts (core topics, pain points, role families, home market) come from
// company.json; the weights and seniority rules are generic and stay in code.
import { loadCompany } from "../company.js";

export type Seniority = "c_level" | "vp" | "director" | "manager" | "lead" | "ic";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const company = loadCompany();

export const FIT_CONFIG = {
  /** The company's core topics (company.json). An attendee interested in these is a closer fit. */
  coreTopics: company.icp.coreTopics,

  weights: {
    /** Max 40. Seniority from the job title. */
    seniority: { c_level: 40, vp: 40, director: 35, manager: 22, lead: 18, ic: 10 } as Record<Seniority, number>,
    seniorityMax: 40,
    /** Max 40. Points per core topic the attendee lists. */
    interestPerMatch: 8,
    interestMax: 40,
    /** Small bonus for attendees based in the company's home market (company.json), if one is set. */
    homeMarket: company.icp.homeMarket ?? null,
  },

  /**
   * The bio is untrusted free text. We never use it as-is: we only check it against these
   * fixed patterns, and everything we return is our own label. It is a bonus (max 15): a missing or generic bio adds nothing and costs nothing.
   */
  painPoints: company.icp.painPoints.map((p) => ({ label: p.label, pattern: new RegExp(escape(p.match), "i"), points: p.points })),
  painPointMax: 15,

  /** First matching rule wins. */
  seniorityRules: [
    { level: "c_level", pattern: /\b(CEO|CRO|CMO|COO|CFO|CTO|CIO|CISO|Chief|Founder|Co-founder)\b/i },
    { level: "vp", pattern: /\bVP\b|\bVice President\b/i },
    { level: "director", pattern: /\bDirector\b|\bHead of\b/i },
    { level: "manager", pattern: /\bManager\b/i },
    { level: "lead", pattern: /\b(Lead|Principal|Staff)\b/i },
  ] as { level: Seniority; pattern: RegExp }[],

  /** First matching rule wins; anything else is "Other". */
  roleFamilyRules: company.icp.roleFamilies.map((r) => ({
    family: r.family,
    pattern: new RegExp(`\\b(${r.keywords.map(escape).join("|")})\\b`, "i"),
  })),

  countryAliases: {
    us: "USA",
    usa: "USA",
    "united states": "USA",
    "united states of america": "USA",
    uk: "UK",
    "united kingdom": "UK",
    england: "UK",
    "great britain": "UK",
  } as Record<string, string>,
};
