import type { ChatMessage } from "../src/hub/types.js";
import { loadOutreachConfig, type OutreachConfig } from "../src/outreach/config.js";
import { openDb, type Db } from "../src/store/db.js";

export interface Person {
  id: string;
  first: string;
  last: string;
  company: string;
  title?: string;
  removed?: number;
}

export const PEOPLE: Person[] = [
  { id: "att_0", first: "Thomas", last: "Kaur", company: "Quillstack", title: "Senior Marketing Analyst" },
  { id: "att_9", first: "Nina", last: "Okafor", company: "Harborly", title: "CRO" },
  { id: "att_1", first: "Amara", last: "Williams", company: "Tidewell Labs" },
  { id: "att_2", first: "Ben", last: "Thompson", company: "Brandloop" },
  { id: "att_3", first: "Elena", last: "Davis", company: "Cobaltix" },
  { id: "att_44", first: "Leo", last: "Marsh", company: "Fernpath" },
  { id: "att_138", first: "Leo", last: "Marsh", company: "Fernpath" },
  { id: "att_77", first: "Gone", last: "Person", company: "Nowhere", removed: 1 },
];

export function seedDb(people: Person[] = PEOPLE): Db {
  const db = openDb();
  db.prepare("INSERT INTO snapshots (started_at, status) VALUES ('now', 'complete')").run();
  const ins = db.prepare(
    `INSERT INTO attendees (id, first_name, last_name, title, company, country, interests, bio, summary_hash,
       profile_fetched_at, first_seen_snapshot, last_seen_snapshot, removed)
     VALUES (?, ?, ?, ?, ?, 'USA', '[]', '', 'h', 'now', 1, 1, ?)`,
  );
  for (const p of people) ins.run(p.id, p.first, p.last, p.title ?? "Sales Operations Analyst", p.company, p.removed ?? 0);
  return db;
}

/** A valid message of the right length for a person. */
export function msg(first: string, extra = ""): string {
  return `Hi ${first}, I'm Sam from Signalcraft. We're at GTM Forge 2026 in Boston and I'd love 15 minutes to show how we turn buying signals into a ranked account list. ${extra}`.trim();
}

export function cfgWith(env: Record<string, string> = {}): OutreachConfig {
  return loadOutreachConfig({ TEST_MODE: "false", ...env });
}

/** A stand-in for the hub's messaging side. It records everything and can be told to fail. */
export class FakeSender {
  sent: { channelId: string; text: string }[] = [];
  history = new Map<string, ChatMessage[]>();
  sendErrors: (Error | null)[] = []; // consumed in order, one per sendMessage call
  meId = "usr_me";
  private n = 0;
  async me() {
    return { id: this.meId, firstName: "Sam", lastName: "Rep" } as any;
  }
  async openChannel(attendeeId: string) {
    return { id: `ch_${attendeeId}` };
  }
  async getMessages(channelId: string) {
    return this.history.get(channelId) ?? [];
  }
  async sendMessage(channelId: string, text: string) {
    const err = this.sendErrors.shift();
    if (err) throw err;
    this.sent.push({ channelId, text });
    return { id: `m${++this.n}`, fromUserId: this.meId, text, createdAt: "now" };
  }
}
