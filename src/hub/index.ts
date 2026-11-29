// Picks the hub adapter from HUB_ADAPTER in .env. To support a new event app, add an adapter
// that implements HubAdapter (src/hub/adapter.ts) and register it here.
import type { HubAdapter } from "./adapter.js";
import { loadHubConfig } from "./config.js";
import { RestHubAdapter } from "./rest-adapter.js";

const ADAPTERS: Record<string, (env: NodeJS.ProcessEnv) => HubAdapter> = {
  rest: (env) => new RestHubAdapter(loadHubConfig(env)),
};

export function createHubAdapter(env: NodeJS.ProcessEnv = process.env): HubAdapter {
  const name = (env.HUB_ADAPTER ?? "rest").trim().toLowerCase();
  const make = ADAPTERS[name];
  if (!make) throw new Error(`Unknown HUB_ADAPTER "${name}". Available: ${Object.keys(ADAPTERS).join(", ")}`);
  return make(env);
}
