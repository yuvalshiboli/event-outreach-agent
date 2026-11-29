// Entry point for local use: runs the server over stdio (Claude Desktop, Claude Code, other MCP clients).
// stdout is the protocol channel, so everything we log goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dbPath } from "../env.js";
import type { HubAdapter } from "../hub/adapter.js";
import { createHubAdapter } from "../hub/index.js";
import { loadOutreachConfig } from "../outreach/config.js";
import { openDb } from "../store/db.js";
import { createServer } from "./server.js";

const cfg = loadOutreachConfig();
let hub: HubAdapter | null = null;

const server = createServer({
  db: openDb(dbPath()),
  cfg,
  hub: () => (hub ??= createHubAdapter()),
});

await server.connect(new StdioServerTransport());
console.error(`event-outreach-agent ready (test mode ${cfg.testMode ? "ON" : "OFF"})`);
