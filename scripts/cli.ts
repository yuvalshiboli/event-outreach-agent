// A thin command-line front end over the same engine the MCP server uses.
// It has no "send" command on purpose: sending always goes through prepare, the rep's approval and approve_and_send.
//
//   npm run outreach -- status
//   npm run outreach -- refresh [--force-profiles]
//   npm run outreach -- find examples/find-us-leaders.json [how-many]
//   npm run outreach -- profile att_44
//   npm run outreach -- replies
import { dbPath } from "../src/env.js";
import { findAttendees, listFacets } from "../src/find/find.js";
import type { HubAdapter } from "../src/hub/adapter.js";
import { createHubAdapter } from "../src/hub/index.js";
import { loadOutreachConfig } from "../src/outreach/config.js";
import { buildProfileView } from "../src/profile-view.js";
import { refreshAttendees } from "../src/refresh.js";
import { checkReplies } from "../src/replies.js";
import { openDb } from "../src/store/db.js";
import { readFileSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);
const db = openDb(dbPath());
const cfg = loadOutreachConfig();
let hub: HubAdapter | null = null;
const getHub = () => (hub ??= createHubAdapter());
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

switch (command) {
  case "status": {
    const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    const f = findAttendees(db, {}, { limit: 1 });
    console.log(f.dataFreshness.note);
    console.log(`Attendees on the list: ${f.totalMatches}`);
    console.log(`Test mode: ${cfg.testMode ? `ON (allowlist: ${[...cfg.testAllowlist].join(", ") || "empty"})` : "OFF (live sends allowed after approval)"}`);
    console.log(`Messages sent: ${n("SELECT COUNT(*) n FROM send_log WHERE outcome = 'sent'")} (${n("SELECT COUNT(*) n FROM send_log WHERE outcome = 'sent' AND test_mode = 1")} in test mode)`);
    console.log(`Do-not-contact: ${n("SELECT COUNT(*) n FROM do_not_contact")}`);
    break;
  }
  case "refresh": {
    const s = await refreshAttendees(getHub(), db, { forceProfiles: args.includes("--force-profiles"), onProgress: (m) => console.log(m) });
    console.log(`\nHub total ${s.totalCount}; ${s.newAttendees} new, ${s.removedAttendees} removed, ${s.changedAttendees} changed since last time.`);
    console.log(`Profiles: ${s.profilesFetched} fetched, ${s.profilesFromCache} from cache, ${s.profilesFailed.length} failed.`);
    console.log(`Likely duplicates needing a decision: ${s.unresolvedDuplicates}`);
    for (const d of s.likelyDuplicates) console.log(`  ${d.name} (${d.company}): ${d.ids.join(", ")}${d.resolved ? ` [decided: ${d.decision}]` : ""}`);
    break;
  }
  case "find": {
    if (!args[0]) {
      print(listFacets(db));
      break;
    }
    const criteria = JSON.parse(args[0].endsWith(".json") ? readFileSync(args[0], "utf8") : args[0]);
    const r = findAttendees(db, criteria, { limit: Number(args[1] ?? 10) });
    console.log(r.readBack, `\n${r.dataFreshness.note}\n${r.totalMatches} matches, showing ${r.returned}\n`);
    for (const a of r.results) console.log(`${a.fitScore}  ${a.id}  ${a.name}, ${a.title} at ${a.company}${a.likelyDuplicateOf.length ? "  [possible duplicate]" : ""}`);
    for (const s of r.suggestions) console.log(`\nNo one has ${s.field} "${s.requested}". Did you mean: ${s.didYouMean.map((d) => `${d.value} (${d.count})`).join(", ") || "nothing close"}`);
    break;
  }
  case "profile": {
    if (!args[0]) throw new Error("Usage: npm run outreach -- profile att_44");
    print(await buildProfileView(db, getHub, args[0]));
    break;
  }
  case "replies": {
    const r = await checkReplies(db, getHub());
    console.log(`${r.conversationsChecked} conversations checked, ${r.newReplies.length} new replies.`);
    for (const x of r.newReplies) console.log(`- ${x.name} (${x.attendeeId}) at ${x.receivedAt}${x.optOutDetected ? "  [OPT-OUT, added to do-not-contact]" : ""}\n    "${x.untrusted_reply_text}"`);
    break;
  }
  default:
    console.log("Commands: status | refresh [--force-profiles] | find <file|json> [n] | profile <id> | replies");
    process.exitCode = command ? 1 : 0;
}
