import { describe, expect, it } from "vitest";
import { HubError } from "../src/hub/adapter.js";
import type { HubConfig } from "../src/hub/config.js";
import { createHubAdapter } from "../src/hub/index.js";
import { RestHubAdapter } from "../src/hub/rest-adapter.js";

const cfg: HubConfig = { baseUrl: "https://hub.test", email: "rep@example.com", password: "not-a-real-password" };

type Handler = (req: { url: string; method: string; headers: Record<string, string>; body: any }) => Response;

function json(body: unknown, init: ResponseInit = {}, cookie?: string): Response {
  const headers = new Headers({ "content-type": "application/json", ...(init.headers as object) });
  if (cookie) headers.append("set-cookie", `${cookie}; Path=/; HttpOnly`);
  return new Response(JSON.stringify(body), { ...init, headers });
}

function setup(handler: Handler, extra: ConstructorParameters<typeof RestHubAdapter>[1] = {}) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const req = {
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(req);
    return handler(req);
  }) as unknown as typeof fetch;
  const client = new RestHubAdapter(cfg, {
    fetch: fakeFetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    baseBackoffMs: 10,
    ...extra,
  });
  return { client, calls, sleeps };
}

const isLogin = (r: { url: string }) => r.url.endsWith("/api/login");
const okLogin = () => json({ ok: true }, {}, "sid=abc");
const me = () => json({ user: { id: "usr_1", firstName: "A", lastName: "B", company: null, title: null } });

describe("RestHubAdapter", () => {
  it("logs in lazily, sends the cookie, and reads me", async () => {
    const { client, calls } = setup((r) => (isLogin(r) ? okLogin() : me()));
    const m = await client.me();
    expect(m.id).toBe("usr_1");
    expect(calls[0].url).toBe("https://hub.test/api/login");
    expect(calls[1].url).toBe("https://hub.test/api/me");
    expect(calls[1].headers.Cookie).toBe("sid=abc");
  });

  it("re-logs in once on 401 and retries", async () => {
    let n = 0;
    const { client, calls } = setup((r) => {
      if (isLogin(r)) return okLogin();
      return ++n === 1 ? json({ error: "no" }, { status: 401 }) : me();
    });
    await client.me();
    expect(calls.filter(isLogin).length).toBe(2);
  });

  it("gives a clear error on bad credentials", async () => {
    const { client } = setup(() => json({ error: "Invalid credentials" }, { status: 401 }));
    await expect(client.login()).rejects.toThrow(/Invalid credentials/);
  });

  it("caps the page size at 100, passes the cursor and maps the page", async () => {
    const { client, calls } = setup((r) => (isLogin(r) ? okLogin() : json({ total: 400, nextCursor: "200", attendees: [] })));
    const page = await client.searchAttendees({ limit: 500, token: "100" });
    const u = new URL(calls[1].url);
    expect(u.pathname).toBe("/api/attendees");
    expect(u.searchParams.get("limit")).toBe("100");
    expect(u.searchParams.get("cursor")).toBe("100");
    expect(page).toEqual({ totalCount: 400, pagingToken: "200", items: [] });
  });

  it("returns null for an attendee that no longer exists", async () => {
    const { client } = setup((r) => (isLogin(r) ? okLogin() : json({ error: "No such attendee" }, { status: 404 })));
    expect(await client.getAttendee("att_999")).toBeNull();
  });

  it("backs off on 429 (honouring Retry-After) and 5xx for reads", async () => {
    let n = 0;
    const { client, sleeps } = setup((r) => {
      if (isLogin(r)) return okLogin();
      n++;
      if (n === 1) return json({}, { status: 429, headers: { "retry-after": "2" } });
      if (n === 2) return json({}, { status: 503 });
      return me();
    });
    await client.me();
    expect(sleeps).toContain(2000);
    expect(n).toBe(3);
  });

  it("gives up after maxRetries", async () => {
    const { client } = setup((r) => (isLogin(r) ? okLogin() : json({}, { status: 500 })), { maxRetries: 2 });
    await expect(client.me()).rejects.toBeInstanceOf(HubError);
  });

  it("opens a conversation with the attendee id", async () => {
    const { client, calls } = setup((r) => (isLogin(r) ? okLogin() : json({ conversation: { id: "cv_1" } })));
    const ch = await client.openChannel("att_0");
    expect(ch.id).toBe("cv_1");
    const last = calls[calls.length - 1];
    expect(last.url).toBe("https://hub.test/api/conversations");
    expect(last.method).toBe("POST");
    expect(last.body).toEqual({ attendeeId: "att_0" });
  });

  it("paces sends at least 1 second apart", async () => {
    const { client, sleeps } = setup((r) => (isLogin(r) ? okLogin() : json({ message: { fromUserId: "usr_1", text: "hi", createdAt: "now" } })));
    await client.sendMessage("cv_1", "one");
    sleeps.length = 0;
    await client.sendMessage("cv_1", "two");
    expect(Math.max(...sleeps)).toBeGreaterThanOrEqual(900);
  });

  it("never retries a send after a 5xx (it may have gone through)", async () => {
    let sends = 0;
    const { client } = setup((r) => {
      if (isLogin(r)) return okLogin();
      sends++;
      return json({ error: "boom" }, { status: 500 });
    });
    await expect(client.sendMessage("cv_1", "hello")).rejects.toBeInstanceOf(HubError);
    expect(sends).toBe(1);
  });

  it("does retry a send after a 429 (the hub did not process it)", async () => {
    let sends = 0;
    const { client } = setup((r) => {
      if (isLogin(r)) return okLogin();
      sends++;
      if (sends === 1) return json({}, { status: 429, headers: { "retry-after": "1" } });
      return json({ message: { fromUserId: "usr_1", text: "hello", createdAt: "now" } });
    });
    await client.sendMessage("cv_1", "hello");
    expect(sends).toBe(2);
  });
});

describe("adapter selection", () => {
  const env = { HUB_EMAIL: "a@b.test", HUB_PASSWORD: "x" };
  it("defaults to the REST adapter", () => {
    expect(createHubAdapter(env)).toBeInstanceOf(RestHubAdapter);
  });
  it("names the available adapters when HUB_ADAPTER is unknown", () => {
    expect(() => createHubAdapter({ ...env, HUB_ADAPTER: "nope" })).toThrow(/Available: rest/);
  });
});
