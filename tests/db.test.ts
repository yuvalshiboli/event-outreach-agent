import { describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.js";

describe("local database", () => {
  it("has every table the connector uses", () => {
    const db = openDb();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of ["attendees", "snapshots", "decisions", "batches", "batch_items", "send_log", "do_not_contact", "seen_replies"]) {
      expect(tables).toContain(t);
    }
  });
});
