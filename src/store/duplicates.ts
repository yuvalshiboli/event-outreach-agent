import type { Db } from "./db.js";

export interface DuplicateGroup {
  key: string; // sorted attendee ids joined with "|" (used to store the rep's decision)
  name: string;
  company: string;
  ids: string[];
  sameContactId: boolean;
  resolved: boolean;
  decision?: string;
}

function norm(s: string | null): string {
  return (s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Active attendees sharing the same name and company. Flagged for the rep, never merged automatically. */
export function findLikelyDuplicates(db: Db): DuplicateGroup[] {
  const rows = db
    .prepare("SELECT id, first_name, last_name, company, contact_id FROM attendees WHERE removed = 0 ORDER BY id")
    .all() as { id: string; first_name: string; last_name: string; company: string | null; contact_id: string | null }[];

  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${norm(r.first_name)} ${norm(r.last_name)}|${norm(r.company)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }

  const decisionFor = db.prepare("SELECT choice FROM decisions WHERE kind = 'duplicate' AND key = ?");
  const out: DuplicateGroup[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const ids = members.map((m) => m.id).sort();
    const key = ids.join("|");
    const d = decisionFor.get(key) as { choice: string } | undefined;
    const contactIds = members.map((m) => m.contact_id).filter(Boolean);
    out.push({
      key,
      name: `${members[0].first_name} ${members[0].last_name}`,
      company: members[0].company ?? "",
      ids,
      sameContactId: contactIds.length === members.length && new Set(contactIds).size === 1,
      resolved: d !== undefined,
      decision: d?.choice,
    });
  }
  return out;
}
