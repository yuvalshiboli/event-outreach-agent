import { createHash } from "node:crypto";
import type { HubAdapter } from "./hub/adapter.js";
import type { AttendeeSummary } from "./hub/types.js";
import type { Db } from "./store/db.js";
import { findLikelyDuplicates, type DuplicateGroup } from "./store/duplicates.js";

type HubReader = Pick<HubAdapter, "searchAttendees" | "getAttendee">;

export interface RefreshOptions {
  /** Profiles older than this are fetched again. Default 7 days. */
  profileTtlDays?: number;
  /** Fetch every profile again, ignoring the cache. */
  forceProfiles?: boolean;
  maxPages?: number;
  now?: () => Date;
  onProgress?: (message: string) => void;
}

export interface RefreshSummary {
  snapshotId: number;
  previousSnapshotId: number | null;
  totalCount: number;
  uniqueAttendees: number;
  duplicateIdsDropped: number;
  newAttendees: number;
  removedAttendees: number;
  changedAttendees: number;
  profilesFetched: number;
  profilesFromCache: number;
  profilesFailed: string[];
  likelyDuplicates: DuplicateGroup[];
  unresolvedDuplicates: number;
}

export class RefreshIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefreshIncompleteError";
  }
}

interface AttendeeRow {
  id: string;
  summary_hash: string;
  removed: number;
  title: string | null;
  company: string | null;
  first_name: string;
  last_name: string;
  profile_fetched_at: string | null;
}

function summaryHash(a: AttendeeSummary): string {
  return createHash("sha1")
    .update(JSON.stringify([a.firstName, a.lastName, a.title, a.company]))
    .digest("hex");
}

export async function refreshAttendees(hub: HubReader, db: Db, opts: RefreshOptions = {}): Promise<RefreshSummary> {
  const now = opts.now ?? (() => new Date());
  const say = opts.onProgress ?? (() => {});
  const ttlMs = (opts.profileTtlDays ?? 7) * 86_400_000;
  const maxPages = opts.maxPages ?? 50;

  const previous = db.prepare("SELECT id FROM snapshots WHERE status = 'complete' ORDER BY id DESC LIMIT 1").get() as
    | { id: number }
    | undefined;
  // A run that crashed or was stopped leaves a "running" row behind; close it out.
  db.prepare("UPDATE snapshots SET status = 'failed', error = 'interrupted', finished_at = ? WHERE status = 'running'").run(
    now().toISOString(),
  );
  const snapId = Number(
    db.prepare("INSERT INTO snapshots (started_at, status) VALUES (?, 'running')").run(now().toISOString())
      .lastInsertRowid,
  );

  const fail = (status: string, error: string) =>
    db.prepare("UPDATE snapshots SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(
      status,
      error,
      now().toISOString(),
      snapId,
    );

  // 1. Fetch every page of the directory.
  const byId = new Map<string, AttendeeSummary>();
  let totalCount = 0;
  let dropped = 0;
  try {
    let token: string | null = null;
    const seenTokens = new Set<string>();
    let pages = 0;
    do {
      const page = await hub.searchAttendees({ term: "", limit: 100, token });
      pages++;
      totalCount = page.totalCount;
      for (const item of page.items) {
        if (byId.has(item.id)) dropped++;
        else byId.set(item.id, item);
      }
      say(`Page ${pages}: ${byId.size} of ${totalCount} attendees`);
      token = page.pagingToken;
      if (token) {
        if (seenTokens.has(token)) throw new RefreshIncompleteError("The hub repeated a paging token; stopping to avoid a loop");
        seenTokens.add(token);
        if (pages >= maxPages) throw new RefreshIncompleteError(`Stopped after ${maxPages} pages without reaching the end`);
      }
    } while (token);
  } catch (err) {
    fail("failed", (err as Error).message);
    throw err;
  }

  // 2. Verify we got the complete list before touching local data.
  if (byId.size !== totalCount) {
    const msg = `Incomplete list: the hub says ${totalCount} attendees but ${byId.size} unique ones came back`;
    db.prepare("UPDATE snapshots SET total_count = ?, fetched_count = ? WHERE id = ?").run(totalCount, byId.size, snapId);
    fail("incomplete", msg);
    throw new RefreshIncompleteError(`${msg}. Nothing was changed locally.`);
  }

  // 3. Apply to the local store and record the diff.
  const existing = new Map(
    (db.prepare("SELECT id, summary_hash, removed, title, company, first_name, last_name, profile_fetched_at FROM attendees").all() as AttendeeRow[]).map(
      (r) => [r.id, r],
    ),
  );
  const insert = db.prepare(
    `INSERT INTO attendees (id, first_name, last_name, title, company, avatar, summary_hash, first_seen_snapshot, last_seen_snapshot)
     VALUES (@id, @firstName, @lastName, @title, @company, @avatar, @hash, @snap, @snap)`,
  );
  const update = db.prepare(
    `UPDATE attendees SET first_name=@firstName, last_name=@lastName, title=@title, company=@company, avatar=@avatar,
       summary_hash=@hash, last_seen_snapshot=@snap, removed=0 WHERE id=@id`,
  );
  const logChange = db.prepare("INSERT INTO snapshot_changes (snapshot_id, attendee_id, kind, detail) VALUES (?, ?, ?, ?)");
  const markRemoved = db.prepare("UPDATE attendees SET removed = 1 WHERE id = ?");

  let added = 0;
  let removed = 0;
  let changed = 0;
  const changedIds = new Set<string>();

  db.transaction(() => {
    for (const a of byId.values()) {
      const hash = summaryHash(a);
      const params = {
        id: a.id,
        firstName: a.firstName,
        lastName: a.lastName,
        title: a.title ?? null,
        company: a.company ?? null,
        // Hubs often return the avatar as an object, so store it as JSON text.
        avatar: a.avatar == null ? null : typeof a.avatar === "string" ? a.avatar : JSON.stringify(a.avatar),
        hash,
        snap: snapId,
      };
      const old = existing.get(a.id);
      if (!old) {
        insert.run(params);
        logChange.run(snapId, a.id, "new", null);
        added++;
      } else {
        if (old.removed) {
          logChange.run(snapId, a.id, "new", JSON.stringify({ returned: true }));
          added++;
        }
        if (old.summary_hash !== hash) {
          const detail: Record<string, [unknown, unknown]> = {};
          if (old.title !== (a.title ?? null)) detail.title = [old.title, a.title];
          if (old.company !== (a.company ?? null)) detail.company = [old.company, a.company];
          if (old.first_name !== a.firstName) detail.firstName = [old.first_name, a.firstName];
          if (old.last_name !== a.lastName) detail.lastName = [old.last_name, a.lastName];
          logChange.run(snapId, a.id, "changed", JSON.stringify(detail));
          changed++;
          changedIds.add(a.id);
        }
        update.run(params);
      }
    }
    for (const [id, row] of existing) {
      if (!byId.has(id) && !row.removed) {
        markRemoved.run(id);
        logChange.run(snapId, id, "removed", null);
        removed++;
      }
    }
  })();
  say(`Diff: ${added} new, ${removed} removed, ${changed} changed`);

  // 4. Fetch full profiles for new, changed or stale attendees (paced by the client).
  const nowMs = now().getTime();
  const needProfile = [...byId.keys()].filter((id) => {
    if (opts.forceProfiles || changedIds.has(id)) return true;
    const fetchedAt = existing.get(id)?.profile_fetched_at;
    return !fetchedAt || nowMs - Date.parse(fetchedAt) > ttlMs;
  });
  const saveProfile = db.prepare(
    `UPDATE attendees SET contact_id=@contactId, city=@city, country=@country, interests=@interests, bio=@bio,
       profile_fetched_at=@fetchedAt WHERE id=@id`,
  );
  let fetched = 0;
  const failed: string[] = [];
  for (const [i, id] of needProfile.entries()) {
    try {
      const p = await hub.getAttendee(id);
      if (!p) throw new Error("no profile returned");
      saveProfile.run({
        id,
        contactId: p.contactId ?? null,
        city: p.city ?? null,
        country: p.country ?? null,
        interests: p.interests ? JSON.stringify(p.interests) : null,
        bio: p.bio ?? null,
        fetchedAt: now().toISOString(),
      });
      fetched++;
    } catch {
      failed.push(id);
    }
    if ((i + 1) % 25 === 0 || i + 1 === needProfile.length) say(`Profiles: ${i + 1} of ${needProfile.length}`);
  }

  // 5. Flag likely duplicates for the rep.
  const duplicates = findLikelyDuplicates(db);
  const unresolved = duplicates.filter((d) => !d.resolved).length;

  db.prepare(
    `UPDATE snapshots SET status='complete', finished_at=?, total_count=?, fetched_count=?, new_count=?, removed_count=?,
       changed_count=?, profiles_fetched=?, profiles_failed=?, duplicates_flagged=? WHERE id=?`,
  ).run(now().toISOString(), totalCount, byId.size, added, removed, changed, fetched, failed.length, unresolved, snapId);

  return {
    snapshotId: snapId,
    previousSnapshotId: previous?.id ?? null,
    totalCount,
    uniqueAttendees: byId.size,
    duplicateIdsDropped: dropped,
    newAttendees: added,
    removedAttendees: removed,
    changedAttendees: changed,
    profilesFetched: fetched,
    profilesFromCache: byId.size - needProfile.length,
    profilesFailed: failed,
    likelyDuplicates: duplicates,
    unresolvedDuplicates: unresolved,
  };
}
