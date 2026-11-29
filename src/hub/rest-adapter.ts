// Adapter for the demo hub's REST API (see mock-hub/server.ts). It is also the template for
// a real integration: copy it, change the paths and the response mapping, keep the request core.
import { HubError, type HubAdapter } from "./adapter.js";
import type { HubConfig } from "./config.js";
import type { AttendeeProfile, ChatChannel, ChatMessage, Me, SearchCriteria, SearchPage } from "./types.js";

export { HubError };

export interface RestAdapterOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Minimum gap between any two requests (gentle reads). */
  readIntervalMs?: number;
  /** Minimum gap between two message sends (about 1 per second). */
  sendIntervalMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
}

type Kind = "read" | "send";

interface RequestSpec {
  path: string;
  method: "GET" | "POST";
  body?: unknown;
  auth: boolean;
  kind?: Kind;
}

export class RestHubAdapter implements HubAdapter {
  private readonly cfg: HubConfig;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly readIntervalMs: number;
  private readonly sendIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly timeoutMs: number;

  private cookies = new Map<string, string>();
  private loginInFlight: Promise<void> | null = null;
  private lastRequestAt = 0;
  private lastSendAt = 0;

  constructor(cfg: HubConfig, opts: RestAdapterOptions = {}) {
    this.cfg = cfg;
    this.doFetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.readIntervalMs = opts.readIntervalMs ?? 250;
    this.sendIntervalMs = opts.sendIntervalMs ?? 1000;
    this.maxRetries = opts.maxRetries ?? 4;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1000;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  // ---- Session ----

  /** Logs in and stores the session cookie. Safe to call concurrently. */
  login(): Promise<void> {
    this.loginInFlight ??= this.doLogin().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  private async doLogin(): Promise<void> {
    this.cookies.clear();
    await this.request({
      path: "/api/login",
      method: "POST",
      body: { email: this.cfg.email, password: this.cfg.password },
      auth: false,
    });
    if (this.cookies.size === 0) throw new HubError("Login succeeded but no session cookie was returned");
  }

  // ---- Directory ----

  async me(): Promise<Me> {
    const res = await this.request({ path: "/api/me", method: "GET", auth: true });
    if (!res?.user) throw new HubError("/api/me returned no user");
    return res.user as Me;
  }

  async searchAttendees(criteria: SearchCriteria = {}): Promise<SearchPage> {
    const limit = Math.min(criteria.limit ?? 100, 100);
    const qs = new URLSearchParams({ q: criteria.term ?? "", limit: String(limit) });
    if (criteria.token) qs.set("cursor", criteria.token);
    const res = await this.request({ path: `/api/attendees?${qs}`, method: "GET", auth: true });
    if (!Array.isArray(res?.attendees)) throw new HubError("/api/attendees returned no attendee list");
    return { totalCount: Number(res.total), pagingToken: res.nextCursor ?? null, items: res.attendees };
  }

  async getAttendee(attendeeId: string): Promise<AttendeeProfile | null> {
    try {
      const res = await this.request({ path: `/api/attendees/${encodeURIComponent(attendeeId)}`, method: "GET", auth: true });
      return (res?.attendee as AttendeeProfile) ?? null;
    } catch (err) {
      if (err instanceof HubError && err.status === 404) return null;
      throw err;
    }
  }

  // ---- Messaging ----

  async openChannel(attendeeId: string): Promise<ChatChannel> {
    const res = await this.request({ path: "/api/conversations", method: "POST", body: { attendeeId }, auth: true });
    return res.conversation as ChatChannel;
  }

  async listChannels(): Promise<ChatChannel[]> {
    const res = await this.request({ path: "/api/conversations", method: "GET", auth: true });
    return res.conversations as ChatChannel[];
  }

  async getMessages(channelId: string): Promise<ChatMessage[]> {
    const res = await this.request({ path: `/api/conversations/${encodeURIComponent(channelId)}/messages`, method: "GET", auth: true });
    return res.messages as ChatMessage[];
  }

  /**
   * Low-level send. It does NOT check test mode, allowlists or approvals: only the outreach
   * engine may call it. A failed attempt is retried only on 429, never on 5xx or network
   * errors, so a message that may have gone through is never sent twice.
   */
  async sendMessage(channelId: string, text: string): Promise<ChatMessage> {
    const res = await this.request({
      path: `/api/conversations/${encodeURIComponent(channelId)}/messages`,
      method: "POST",
      body: { text },
      auth: true,
      kind: "send",
    });
    return res.message as ChatMessage;
  }

  // ---- Core request: pacing, auth refresh, retries ----

  private async pace(kind: Kind): Promise<void> {
    const t = this.now();
    let wait = this.lastRequestAt + this.readIntervalMs - t;
    if (kind === "send") wait = Math.max(wait, this.lastSendAt + this.sendIntervalMs - t);
    if (wait > 0) await this.sleep(wait);
    const after = this.now();
    this.lastRequestAt = after;
    if (kind === "send") this.lastSendAt = after;
  }

  private backoff(attempt: number, retryAfter: string | null): number {
    const secs = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
    const exp = this.baseBackoffMs * 2 ** attempt;
    return Math.min(exp + Math.random() * this.baseBackoffMs, 60_000);
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private storeCookies(res: Response): void {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }

  private async request(spec: RequestSpec): Promise<any> {
    const kind = spec.kind ?? "read";
    const url = `${this.cfg.baseUrl}${spec.path}`;
    const pathname = spec.path.split("?")[0];
    let relogged = false;
    let attempt = 0;

    for (;;) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (spec.auth) {
        if (this.cookies.size === 0) await this.login();
        headers.Cookie = this.cookieHeader();
      }
      await this.pace(kind);

      let res: Response;
      try {
        res = await this.doFetch(url, {
          method: spec.method,
          headers,
          body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        // Network error or timeout. For sends we cannot know if it went through.
        if (kind === "send" || attempt >= this.maxRetries) {
          throw new HubError(`Network error calling ${pathname}: ${(err as Error).message}`);
        }
        await this.sleep(this.backoff(attempt++, null));
        continue;
      }

      this.storeCookies(res);

      if (res.status === 401 && spec.auth) {
        if (!relogged) {
          relogged = true;
          await this.login();
          continue;
        }
        throw new HubError("Not authorized (401) after re-login", 401);
      }

      if (res.status === 429 || (res.status >= 500 && kind !== "send")) {
        if (attempt >= this.maxRetries) throw new HubError(`Gave up after ${attempt} retries (HTTP ${res.status})`, res.status);
        await this.sleep(this.backoff(attempt++, res.headers.get("retry-after")));
        continue;
      }

      const text = await res.text();
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* non-JSON body */
      }
      if (!res.ok) {
        const msg = json?.error ?? json?.message ?? `HTTP ${res.status}`;
        throw new HubError(`${pathname} failed: ${msg}`, res.status);
      }
      return json;
    }
  }
}
