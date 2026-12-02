// The demo hub: a small, self-contained event networking app with an attendee directory and
// 1:1 messaging, behind a plain REST API. The demo runs against it, and so do the tests.
// It can be told to misbehave on purpose (rate limits, expired sessions, failed or lost sends)
// so the connector can be tested against the things that go wrong in real life.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { makeAttendees, SANDBOX_ATTENDEE_ID, type MockAttendee } from "./data.js";
import { renderPage } from "./ui.js";

export const MOCK_CREDENTIALS = {
  rep: { email: "rep@example.test", password: "mock-password-rep" },
  sandbox: { email: "sandbox@example.test", password: "mock-password-sandbox" },
};

interface MockUser {
  id: string;
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  attendeeId: string | null; // the directory entry this account is, if any
}

interface Channel {
  id: string;
  members: [string, string]; // [user id, other side: attendee id or user id]
}

interface StoredMessage {
  id: string;
  channelId: string;
  fromUserId: string;
  text: string;
  createdAt: string;
}

export interface SendAttempt {
  channelId: string;
  toAttendeeId: string;
  text: string;
  at: number;
}

/** Things you can switch on to make the hub misbehave. All are off by default. */
export interface Faults {
  /** The next N requests (except login) get 429 with a Retry-After of 0 seconds. */
  rateLimitNext: number;
  /** Message sends to these attendees are rejected with this HTTP status (nothing is stored). */
  rejectSendTo: Map<string, number>;
  /** Message sends to these attendees are stored, but the connection is cut before the reply (result unknown). */
  dropReplyOnSendTo: Set<string>;
  /** Message sends to these attendees get a 503 and nothing is stored. */
  serverErrorOnSendTo: Set<string>;
  /** These attendee ids are left out of directory search pages (the total still counts them). */
  hideFromSearch: Set<string>;
  /** Called with every request before it is handled (for counting or scripted faults). */
  onRequest?: (method: string, path: string) => void;
}

export interface MockHub {
  /** Origin, for example http://127.0.0.1:4010 */
  url: string;
  attendees: MockAttendee[];
  messages: StoredMessage[];
  sendAttempts: SendAttempt[];
  requestLog: { method: string; path: string; at: number }[];
  faults: Faults;
  /** An attendee writes back to the rep (creates the conversation if there is none yet). */
  reply(attendeeId: string, text: string): void;
  /** Every login cookie stops working: the next call gets 401 and the client must log in again. */
  expireSessions(): void;
  /** Settings to put in the connector's config to point it at this mock. */
  hubConfig(who?: "rep" | "sandbox"): { baseUrl: string; email: string; password: string };
  stop(): Promise<void>;
}

export interface MockOptions {
  port?: number;
  attendeeCount?: number;
}

export async function startMockHub(options: MockOptions = {}): Promise<MockHub> {
  const attendees = makeAttendees(options.attendeeCount ?? 231);
  const users: MockUser[] = [
    { id: "usr_rep", ...MOCK_CREDENTIALS.rep, firstName: "Pat", lastName: "Rep", attendeeId: null },
    { id: "usr_sandbox", ...MOCK_CREDENTIALS.sandbox, firstName: "Sandy", lastName: "Tester", attendeeId: SANDBOX_ATTENDEE_ID },
  ];
  const sessions = new Map<string, string>(); // cookie value -> user id
  const channels: Channel[] = [];
  const messages: StoredMessage[] = [];
  const sendAttempts: SendAttempt[] = [];
  const requestLog: MockHub["requestLog"] = [];
  const faults: Faults = {
    rateLimitNext: 0,
    rejectSendTo: new Map(),
    dropReplyOnSendTo: new Set(),
    serverErrorOnSendTo: new Set(),
    hideFromSearch: new Set(),
  };

  const byId = (id: string) => attendees.find((a) => a.id === id);
  const summary = (a: MockAttendee) => ({ id: a.id, firstName: a.firstName, lastName: a.lastName, title: a.title, company: a.company, avatar: a.avatar });

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: IncomingMessage): Promise<any> =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
    });

  const cookieUser = (req: IncomingMessage): MockUser | null => {
    const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "");
    const uid = m ? sessions.get(m[1]) : undefined;
    return users.find((u) => u.id === uid) ?? null;
  };

  const sideInfo = (ref: string) => {
    const a = byId(ref);
    if (a) return summary(a);
    const u = users.find((x) => x.id === ref);
    return u ? { id: u.id, name: `${u.firstName} ${u.lastName}`, title: "Attendee", company: "", avatar: { initials: u.firstName[0] + u.lastName[0], color: "#3b5bdb" } } : { id: ref };
  };
  const channelView = (c: Channel, viewer: MockUser) => {
    const other = c.members[0] === viewer.id || c.members[0] === viewer.attendeeId ? c.members[1] : c.members[0];
    const info: any = sideInfo(other);
    if (!info.name && info.firstName) info.name = `${info.firstName} ${info.lastName}`;
    const last = [...messages].reverse().find((m) => m.channelId === c.id);
    return { id: c.id, with: info, lastMessage: last ? { fromUserId: last.fromUserId, text: last.text, createdAt: last.createdAt } : null };
  };
  const visibleTo = (c: Channel, u: MockUser) => c.members.includes(u.id) || (u.attendeeId !== null && c.members.includes(u.attendeeId));

  const addReply = (attendeeId: string, text: string) => {
    let ch = channels.find((c) => c.members[0] === "usr_rep" && c.members[1] === attendeeId);
    if (!ch) {
      ch = { id: `cv_${randomBytes(5).toString("hex")}`, members: ["usr_rep", attendeeId] };
      channels.push(ch);
    }
    messages.push({ id: `m_${randomBytes(5).toString("hex")}`, channelId: ch.id, fromUserId: attendeeId, text, createdAt: new Date().toISOString() });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const path = url.pathname;
    const method = req.method ?? "GET";
    requestLog.push({ method, path, at: Date.now() });
    faults.onRequest?.(method, path);
    const body = method === "POST" ? await readBody(req) : {};

    // ---- Browser view (read-only, plus the demo reply control). Local use only. ----
    if (path === "/" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(renderPage());
    }
    if (path === "/ui/state" && method === "GET") {
      const rep = users.find((x) => x.id === "usr_rep")!;
      const conversations = channels
        .filter((c) => c.members[0] === rep.id && byId(c.members[1]))
        .map((c) => {
          const a = byId(c.members[1])!;
          const msgs = messages.filter((m) => m.channelId === c.id);
          return {
            id: c.id,
            attendee: summary(a),
            messages: msgs.map((m) => ({ text: m.text, createdAt: m.createdAt, fromMe: m.fromUserId === rep.id })),
            lastAt: msgs.length ? msgs[msgs.length - 1].createdAt : "",
          };
        })
        .filter((c) => c.messages.length > 0)
        .sort((x, y) => y.lastAt.localeCompare(x.lastAt));
      return json(res, 200, {
        me: { firstName: rep.firstName, lastName: rep.lastName },
        attendees: attendees.map((a) => ({ ...summary(a), city: a.city, country: a.country, interests: a.interests })),
        conversations,
      });
    }
    if (path === "/ui/reply" && method === "POST") {
      const attendeeId = String(body.attendeeId ?? "");
      const text = String(body.text ?? "").trim().slice(0, 1000);
      if (!byId(attendeeId) || !text) return json(res, 400, { error: "attendeeId and text are required" });
      addReply(attendeeId, text);
      return json(res, 200, { ok: true });
    }

    if (path === "/api/login" && method === "POST") {
      const u = users.find((x) => x.email === body.email && x.password === body.password);
      if (!u) return json(res, 401, { error: "Invalid credentials" });
      const sid = randomBytes(12).toString("hex");
      sessions.set(sid, u.id);
      return json(res, 200, { ok: true }, { "Set-Cookie": `sid=${sid}; Path=/; HttpOnly` });
    }

    if (faults.rateLimitNext > 0) {
      faults.rateLimitNext--;
      return json(res, 429, { error: "Too many requests" }, { "Retry-After": "0" });
    }

    if (!path.startsWith("/api/")) return json(res, 404, { error: "Not found" });
    const u = cookieUser(req);
    if (!u) return json(res, 401, { error: "Not logged in" });

    if (path === "/api/me" && method === "GET") {
      return json(res, 200, { user: { id: u.id, firstName: u.firstName, lastName: u.lastName, company: null, title: "Attendee" } });
    }

    if (path === "/api/attendees" && method === "GET") {
      const term = (url.searchParams.get("q") ?? "").toLowerCase();
      const limit = Math.min(Number(url.searchParams.get("limit")) || 20, 100);
      const offset = Number(url.searchParams.get("cursor") ?? 0) || 0;
      const pool = attendees.filter((a) => !term || `${a.firstName} ${a.lastName} ${a.company} ${a.title}`.toLowerCase().includes(term));
      const page = pool.slice(offset, offset + limit).filter((a) => !faults.hideFromSearch.has(a.id));
      return json(res, 200, { total: pool.length, nextCursor: offset + limit < pool.length ? String(offset + limit) : null, attendees: page.map(summary) });
    }
    const one = /^\/api\/attendees\/([^/]+)$/.exec(path);
    if (one && method === "GET") {
      const a = byId(decodeURIComponent(one[1]));
      if (!a) return json(res, 404, { error: "No such attendee" });
      return json(res, 200, { attendee: { id: a.id, contactId: a.contactId, firstName: a.firstName, lastName: a.lastName, title: a.title, company: a.company, city: a.city, country: a.country, interests: a.interests, bio: a.bio } });
    }

    if (path === "/api/conversations" && method === "POST") {
      const target = String(body.attendeeId ?? "");
      if (!byId(target)) return json(res, 404, { error: "No such attendee" });
      let ch = channels.find((c) => c.members[0] === u.id && c.members[1] === target);
      if (!ch) {
        ch = { id: `cv_${randomBytes(5).toString("hex")}`, members: [u.id, target] };
        channels.push(ch);
      }
      return json(res, 200, { conversation: channelView(ch, u) });
    }
    if (path === "/api/conversations" && method === "GET") {
      return json(res, 200, { conversations: channels.filter((c) => visibleTo(c, u)).map((c) => channelView(c, u)) });
    }
    const m = /^\/api\/conversations\/([^/]+)\/messages$/.exec(path);
    if (m) {
      const ch = channels.find((c) => c.id === decodeURIComponent(m[1]));
      if (!ch || !visibleTo(ch, u)) return json(res, 404, { error: "No such conversation" });
      if (method === "GET") {
        return json(res, 200, { messages: messages.filter((x) => x.channelId === ch.id).map(({ fromUserId, text, createdAt, id }) => ({ id, fromUserId, text, createdAt })) });
      }
      if (method === "POST") {
        const to = ch.members[1];
        sendAttempts.push({ channelId: ch.id, toAttendeeId: to, text: String(body.text ?? ""), at: Date.now() });
        if (faults.rejectSendTo.has(to)) return json(res, faults.rejectSendTo.get(to)!, { error: "Message rejected" });
        if (faults.serverErrorOnSendTo.has(to)) return json(res, 503, { error: "Service unavailable" });
        const msg: StoredMessage = { id: `m_${randomBytes(5).toString("hex")}`, channelId: ch.id, fromUserId: u.id, text: String(body.text ?? ""), createdAt: new Date().toISOString() };
        messages.push(msg);
        if (faults.dropReplyOnSendTo.has(to)) {
          req.socket.destroy(); // stored, but the sender never hears back
          return;
        }
        return json(res, 200, { message: { id: msg.id, fromUserId: msg.fromUserId, text: msg.text, createdAt: msg.createdAt } });
      }
    }
    return json(res, 404, { error: "Not found" });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err) => json(res, 500, { error: String(err) }));
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: origin,
    attendees,
    messages,
    sendAttempts,
    requestLog,
    faults,
    reply: addReply,
    expireSessions: () => sessions.clear(),
    hubConfig: (who = "rep") => ({
      baseUrl: origin,
      email: MOCK_CREDENTIALS[who].email,
      password: MOCK_CREDENTIALS[who].password,
    }),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
