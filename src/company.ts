// The company profile: who is reaching out, at which event, with what angle, and who the ideal
// attendee is. It lives in company.json (or the file COMPANY_CONFIG points to), so any company
// can use the connector by editing one file. No code changes needed.
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { PROJECT_ROOT } from "./env.js";

const text = (what: string) => z.string().trim().min(1, `${what} is empty`);

export const companySchema = z.object({
  company: text("company"),
  event: z.object({ name: text("event.name"), location: text("event.location") }),
  angle: text("angle"),
  ask: text("ask"),
  icp: z.object({
    coreTopics: z.array(text("a core topic")).min(1, "icp.coreTopics needs at least one topic"),
    painPoints: z
      .array(z.object({ label: text("a pain point label"), match: text("a pain point match"), points: z.number().int().min(0).max(15) }))
      .default([]),
    roleFamilies: z.array(z.object({ family: text("a role family name"), keywords: z.array(text("a keyword")).min(1) })).default([]),
    homeMarket: z.object({ country: text("icp.homeMarket.country"), points: z.number().int().min(0).max(10) }).optional(),
  }),
});

export type CompanyProfile = z.infer<typeof companySchema>;

export function companyConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const p = env.COMPANY_CONFIG?.trim();
  if (!p) return join(PROJECT_ROOT, "company.json");
  return isAbsolute(p) ? p : join(PROJECT_ROOT, p);
}

export function parseCompany(raw: unknown, source = "company.json"): CompanyProfile {
  const parsed = companySchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ");
    throw new Error(`${source} has a problem: ${problems}`);
  }
  return parsed.data;
}

let cached: CompanyProfile | null = null;

/** Loads and checks the company profile once per process. */
export function loadCompany(env: NodeJS.ProcessEnv = process.env): CompanyProfile {
  if (cached) return cached;
  const path = companyConfigPath(env);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Could not read the company profile at ${path}: ${(err as Error).message}`);
  }
  cached = parseCompany(raw, path);
  return cached;
}

/** The short core of the messaging. Sent to every assistant on connect and used in the playbook. */
export function coreMessaging(c: CompanyProfile = loadCompany()): string {
  return [
    `- **${c.company}'s angle:** ${c.angle}`,
    `- **The ask:** one clear ask, ${c.ask} (${c.event.name}, ${c.event.location}).`,
    `- **Stay honest:** say only what is written here about ${c.company}, and only facts from the attendee's own profile about them.`,
  ].join("\n");
}
