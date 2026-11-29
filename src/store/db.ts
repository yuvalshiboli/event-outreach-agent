import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = Database.Database;

// Each entry is one schema version. Add new entries at the end; never edit old ones.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,              -- running | complete | incomplete | failed
    total_count INTEGER,
    fetched_count INTEGER,
    new_count INTEGER NOT NULL DEFAULT 0,
    removed_count INTEGER NOT NULL DEFAULT 0,
    changed_count INTEGER NOT NULL DEFAULT 0,
    profiles_fetched INTEGER NOT NULL DEFAULT 0,
    profiles_failed INTEGER NOT NULL DEFAULT 0,
    duplicates_flagged INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );

  -- Latest known state of each attendee. All text here is untrusted attendee data.
  CREATE TABLE attendees (
    id TEXT PRIMARY KEY,
    contact_id TEXT,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    title TEXT,
    company TEXT,
    avatar TEXT,
    city TEXT,
    country TEXT,
    interests TEXT,                    -- JSON array
    bio TEXT,
    summary_hash TEXT NOT NULL,        -- hash of name/title/company, to spot changes
    profile_fetched_at TEXT,
    first_seen_snapshot INTEGER NOT NULL REFERENCES snapshots(id),
    last_seen_snapshot INTEGER NOT NULL REFERENCES snapshots(id),
    removed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX attendees_contact ON attendees(contact_id);

  CREATE TABLE snapshot_changes (
    snapshot_id INTEGER NOT NULL REFERENCES snapshots(id),
    attendee_id TEXT NOT NULL,
    kind TEXT NOT NULL,                -- new | removed | changed
    detail TEXT                        -- JSON
  );
  CREATE INDEX snapshot_changes_snap ON snapshot_changes(snapshot_id);

  -- The rep's choices (duplicate resolution and repeat-send overrides).
  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,                -- duplicate | resend_override
    key TEXT NOT NULL,                 -- e.g. sorted attendee ids joined with |
    choice TEXT NOT NULL,
    note TEXT,
    decided_at TEXT NOT NULL,
    UNIQUE(kind, key)
  );
  `,
  `
  -- A batch is a set of drafted messages the rep reviews and approves as one unit.
  CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL,              -- ready | blocked | sending | sent | partial | expired | cancelled
    fingerprint TEXT NOT NULL,         -- hash of the exact recipients and texts
    batch_errors TEXT,                 -- JSON, batch-level problems (e.g. over the size cap)
    approved_at TEXT,
    approval_text TEXT,                -- the rep's approval, as quoted by the assistant
    finished_at TEXT
  );

  CREATE TABLE batch_items (
    batch_id TEXT NOT NULL REFERENCES batches(id),
    attendee_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | sent | failed | skipped | unknown | not_attempted
    issues TEXT,                              -- JSON {errors, warnings} from the last validation
    detail TEXT,
    PRIMARY KEY (batch_id, attendee_id)
  );

  -- Every send attempt, including blocked and skipped ones. Nothing is ever deleted from here.
  CREATE TABLE send_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT,
    attendee_id TEXT NOT NULL,
    channel_id TEXT,
    text TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    outcome TEXT NOT NULL,             -- attempting | sent | failed | unknown | skipped | blocked
    message_id TEXT,
    error TEXT,
    test_mode INTEGER NOT NULL
  );
  CREATE INDEX send_log_attendee ON send_log(attendee_id);

  CREATE TABLE do_not_contact (
    attendee_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    source TEXT NOT NULL,              -- rep | reply
    added_at TEXT NOT NULL
  );
  `,
  `
  -- Replies we have already reported, so check_replies only shows new ones.
  CREATE TABLE seen_replies (
    key TEXT PRIMARY KEY,
    attendee_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL
  );
  `,
];

export function openDb(path = ":memory:"): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
