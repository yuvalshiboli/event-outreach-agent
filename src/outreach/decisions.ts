import { z } from "zod";
import type { Db } from "../store/db.js";
import { findLikelyDuplicates } from "../store/duplicates.js";

/** What the rep can decide, and the choices allowed for each kind. */
export const decisionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("duplicate"),
    key: z.string().min(1), // the sorted ids joined with "|", as shown in the duplicate flag
    choice: z.enum(["same_person", "different_people"]),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("resend_override"),
    key: z.string().min(1), // the attendee id who may be messaged again
    choice: z.literal("allow"),
    note: z.string().optional(),
  }),
]);

export type DecisionInput = z.input<typeof decisionSchema>;

export function recordDecision(db: Db, input: DecisionInput, now = new Date()): void {
  const d = decisionSchema.parse(input);
  if (d.kind === "duplicate") {
    const known = findLikelyDuplicates(db).some((g) => g.key === d.key);
    if (!known) throw new Error(`"${d.key}" is not a flagged duplicate group. Use the key exactly as shown in the flag.`);
  }
  db.prepare(
    `INSERT INTO decisions (kind, key, choice, note, decided_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(kind, key) DO UPDATE SET choice = excluded.choice, note = excluded.note, decided_at = excluded.decided_at`,
  ).run(d.kind, d.key, d.choice, d.note ?? null, now.toISOString());
}

export function getDecision(db: Db, kind: string, key: string): string | null {
  const row = db.prepare("SELECT choice FROM decisions WHERE kind = ? AND key = ?").get(kind, key) as
    | { choice: string }
    | undefined;
  return row?.choice ?? null;
}

export function addDoNotContact(db: Db, attendeeId: string, reason: string, source: "rep" | "reply", now = new Date()): void {
  db.prepare(
    `INSERT INTO do_not_contact (attendee_id, reason, source, added_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(attendee_id) DO NOTHING`,
  ).run(attendeeId, reason, source, now.toISOString());
}

/** Lets someone back in after a mistaken opt-out. Only the rep should ask for this. */
export function removeDoNotContact(db: Db, attendeeId: string): boolean {
  return db.prepare("DELETE FROM do_not_contact WHERE attendee_id = ?").run(attendeeId).changes > 0;
}

export function isDoNotContact(db: Db, attendeeId: string): { reason: string } | null {
  return (db.prepare("SELECT reason FROM do_not_contact WHERE attendee_id = ?").get(attendeeId) as { reason: string } | undefined) ?? null;
}

/**
 * Other ids the rep has confirmed are the same person as this one.
 * Messaging any of them counts as messaging all of them.
 */
export function sameAsIds(db: Db, attendeeId: string): string[] {
  const out: string[] = [];
  for (const g of findLikelyDuplicates(db)) {
    if (g.ids.includes(attendeeId) && g.decision === "same_person") out.push(...g.ids.filter((i) => i !== attendeeId));
  }
  return out;
}
