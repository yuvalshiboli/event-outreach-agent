// Loads .env from the project folder (not the current folder), so the server works
// no matter where Claude Desktop or Claude Code starts it from.
// "quiet" matters: with stdio the server's stdout is the MCP channel, so nothing may print there.
import dotenv from "dotenv";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

dotenv.config({ path: join(PROJECT_ROOT, ".env"), quiet: true });

export function dbPath(): string {
  return process.env.DB_PATH ?? join(PROJECT_ROOT, "data", "outreach.db");
}
