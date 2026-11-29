import { loadAttendees } from "./find/profile.js";
import type { HubAdapter } from "./hub/adapter.js";
import { detectInstructionLikeText, INSTRUCTION_ALERT } from "./safety.js";
import { isDoNotContact } from "./outreach/decisions.js";
import type { Db } from "./store/db.js";
import { findLikelyDuplicates } from "./store/duplicates.js";

type ProfileHub = Pick<HubAdapter, "me" | "listChannels" | "getMessages">;

/** Everything we know about one attendee, with attendee-written text kept inside the untrusted block. */
export async function buildProfileView(db: Db, hub: () => ProfileHub, attendeeId: string) {
  const id = attendeeId.trim();
  const row = db.prepare("SELECT * FROM attendees WHERE id = ?").get(id) as Record<string, string | number | null> | undefined;
  if (!row) throw new Error(`No attendee ${id} in the local list. Run refresh_attendees first, or check the id.`);
  const enriched = loadAttendees(db).find((a) => a.id === id);

  let conversation: unknown = [];
  let conversationNote: string | undefined;
  try {
    const channels = await hub().listChannels();
    const channel = channels.find((c) => (c.with as { id?: string } | undefined)?.id === id);
    if (channel) {
      const me = (await hub().me()).id;
      conversation = (await hub().getMessages(channel.id)).map((m) => ({
        from: m.fromUserId === me ? "me" : "them",
        text: m.text,
        at: m.createdAt,
      }));
    } else conversationNote = "No conversation with this person exists on the hub yet.";
  } catch (err) {
    conversationNote = `Could not read the hub conversation: ${(err as Error).message}`;
  }

  const dupe = findLikelyDuplicates(db).find((g) => g.ids.includes(id));
  const sends = db
    .prepare("SELECT batch_id, attempted_at, outcome, test_mode FROM send_log WHERE attendee_id = ? ORDER BY id")
    .all(id);
  const resend = db.prepare("SELECT choice FROM decisions WHERE kind = 'resend_override' AND key = ?").get(id);

  const textMatches = [
    ...new Set([
      ...[row.bio, row.title, row.company, row.interests, row.first_name, row.last_name].flatMap((t) => detectInstructionLikeText(t as string | null)),
      ...(conversation as { from: string; text: string }[]).filter((m) => m.from === "them").flatMap((m) => detectInstructionLikeText(m.text)),
    ]),
  ];

  return {
    ...(textMatches.length ? { alert: INSTRUCTION_ALERT, alertDetails: textMatches } : {}),
    attendee: {
      id,
      contactId: row.contact_id,
      name: `${row.first_name} ${row.last_name}`,
      title: row.title,
      company: row.company,
      city: row.city,
      country: row.country,
      interests: row.interests ? JSON.parse(row.interests as string) : [],
      roleFamily: enriched?.roleFamily,
      seniority: enriched?.seniority,
      onHubList: !row.removed,
      profileFetchedAt: row.profile_fetched_at,
    },
    fit: enriched?.fit,
    untrusted_attendee_text: { bio: row.bio, conversation, conversationNote },
    outreach: {
      doNotContact: isDoNotContact(db, id),
      sendLog: sends,
      resendOverride: resend ?? null,
      likelyDuplicate: dupe ? { ids: dupe.ids, key: dupe.key, resolved: dupe.resolved, decision: dupe.decision ?? null } : null,
    },
  };
}
