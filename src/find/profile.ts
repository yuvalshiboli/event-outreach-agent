import type { Db } from "../store/db.js";
import { FIT_CONFIG, type Seniority } from "./config.js";
import { detectInstructionLikeText } from "../safety.js";
import { scoreFit, type FitResult } from "./score.js";

export interface Enriched {
  id: string;
  firstName: string;
  lastName: string;
  name: string;
  title: string;
  company: string;
  city: string;
  country: string;
  interests: string[];
  roleFamily: string;
  seniority: Seniority;
  painPoint: string | null; // our own label, never the attendee's text
  profileFetched: boolean;
  /** True if their bio, title, company, interests or name contain wording aimed at an AI assistant. */
  instructionLikeText: boolean;
  /** True if we have already sent this person a message. */
  contacted: boolean;
  fit: FitResult;
}

interface Row {
  id: string;
  first_name: string;
  last_name: string;
  title: string | null;
  company: string | null;
  city: string | null;
  country: string | null;
  interests: string | null;
  bio: string | null;
  profile_fetched_at: string | null;
}

export function normCountry(country: string): string {
  const key = country.trim().toLowerCase();
  return FIT_CONFIG.countryAliases[key] ?? country.trim();
}

export function seniorityOf(title: string): Seniority {
  return FIT_CONFIG.seniorityRules.find((r) => r.pattern.test(title))?.level ?? "ic";
}

export function roleFamilyOf(title: string): string {
  return FIT_CONFIG.roleFamilyRules.find((r) => r.pattern.test(title))?.family ?? "Other";
}

/** Match the (untrusted) bio against fixed patterns only. Returns our label, not the bio text. */
export function painPointOf(bio: string | null): { label: string; points: number } | null {
  if (!bio) return null;
  const hit = FIT_CONFIG.painPoints.find((p) => p.pattern.test(bio));
  return hit ? { label: hit.label, points: hit.points } : null;
}

export function enrich(row: Row): Enriched {
  const title = row.title ?? "";
  const interests: string[] = row.interests ? JSON.parse(row.interests) : [];
  const pain = painPointOf(row.bio);
  const base = {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    name: `${row.first_name} ${row.last_name}`.trim(),
    title,
    company: row.company ?? "",
    city: row.city ?? "",
    country: row.country ? normCountry(row.country) : "",
    interests,
    roleFamily: roleFamilyOf(title),
    seniority: seniorityOf(title),
    painPoint: pain?.label ?? null,
    profileFetched: row.profile_fetched_at !== null,
  };
  return { ...base, contacted: false, instructionLikeText: [row.bio, row.title, row.company, row.interests, row.first_name, row.last_name].some((t) => detectInstructionLikeText(t).length > 0), fit: scoreFit({ ...base, painPoints: pain?.points ?? 0, bioPresent: !!row.bio?.trim() }) };
}

/** Every attendee still on the hub list, with derived fields and fit score. */
export function loadAttendees(db: Db): Enriched[] {
  const rows = db
    .prepare(
      `SELECT id, first_name, last_name, title, company, city, country, interests, bio, profile_fetched_at
       FROM attendees WHERE removed = 0`,
    )
    .all() as Row[];
  const contacted = new Set(
    (db.prepare("SELECT DISTINCT attendee_id FROM send_log WHERE outcome = 'sent'").all() as { attendee_id: string }[]).map((r) => r.attendee_id),
  );
  return rows.map((row) => {
    const e = enrich(row);
    return { ...e, contacted: contacted.has(e.id) };
  });
}
