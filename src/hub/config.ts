import "../env.js";
import { z } from "zod";

const schema = z.object({
  HUB_BASE_URL: z.string().url().default("http://127.0.0.1:4010"),
  HUB_EMAIL: z.string().min(1, "HUB_EMAIL is missing in .env"),
  HUB_PASSWORD: z.string().min(1, "HUB_PASSWORD is missing in .env"),
});

export interface HubConfig {
  baseUrl: string;
  email: string;
  password: string;
}

export function loadHubConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => i.message).join("; ");
    throw new Error(`Bad configuration: ${problems}`);
  }
  const e = parsed.data;
  return { baseUrl: e.HUB_BASE_URL.replace(/\/$/, ""), email: e.HUB_EMAIL, password: e.HUB_PASSWORD };
}
