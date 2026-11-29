export interface OutreachConfig {
  /** Optional override for the rep's name. If empty, the name of the logged-in hub account is used. */
  repName?: string;
  /** When true (the default), sends are only allowed to ids in testAllowlist. */
  testMode: boolean;
  testAllowlist: Set<string>;
  batchCap: number;
  batchTtlMinutes: number;
  allowedLinkDomains: string[];
  blockedPhrases: string[];
  minLength: number;
  maxLength: number;
  /** Two messages this similar (after names are removed) are flagged. 0-1. */
  similarityThreshold: number;
}

/** Phrases that read like spam. Extend with BLOCKED_PHRASES (comma separated) in .env. */
export const DEFAULT_BLOCKED_PHRASES = [
  "act now",
  "limited time",
  "guaranteed",
  "100% free",
  "click here",
  "no obligation",
  "once in a lifetime",
  "urgent response",
  "congratulations you",
  "lorem ipsum",
];

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function loadOutreachConfig(env: NodeJS.ProcessEnv = process.env): OutreachConfig {
  // Only an explicit "false" turns test mode off. Anything else, including a typo, keeps it on.
  const testMode = (env.TEST_MODE ?? "true").trim().toLowerCase() !== "false";
  const cap = Number(env.BATCH_CAP);
  return {
    repName: env.REP_NAME?.trim() || undefined,
    testMode,
    testAllowlist: new Set(list(env.TEST_ALLOWLIST ?? "att_0,att_9")),
    batchCap: Number.isInteger(cap) && cap > 0 ? cap : 25,
    batchTtlMinutes: 30,
    allowedLinkDomains: list(env.ALLOWED_LINK_DOMAINS).map((d) => d.toLowerCase()),
    blockedPhrases: [...DEFAULT_BLOCKED_PHRASES, ...list(env.BLOCKED_PHRASES).map((p) => p.toLowerCase())],
    minLength: 80,
    maxLength: 600,
    similarityThreshold: 0.8,
  };
}
