// The browser view of the demo event app: an attendee directory and the rep's inbox, so you can
// watch messages arrive while the assistant works. Read-only, plus one clearly labelled demo
// control that lets you reply as an attendee (to try check_replies).
// All attendee text is inserted with textContent, never as HTML.
export const EVENT = { name: "GTM Forge 2026", location: "Boston" };

export function renderPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${EVENT.name} · Attendee hub (demo)</title>
<style>
  :root { --ink:#1f2733; --muted:#6b7686; --line:#e3e7ee; --bg:#f6f7fa; --brand:#3b5bdb; --brand-soft:#e8edfd; --me:#3b5bdb; --new:#fff6d6; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; color:var(--ink); background:var(--bg); }
  header { background:#fff; border-bottom:1px solid var(--line); padding:14px 24px; display:flex; align-items:center; gap:16px; }
  .logo { width:34px; height:34px; border-radius:8px; background:var(--brand); color:#fff; display:grid; place-items:center; font-weight:700; }
  header h1 { font-size:17px; margin:0; } header .sub { color:var(--muted); font-size:12px; }
  .demo-tag { margin-left:auto; font-size:11px; color:var(--muted); border:1px dashed var(--line); padding:3px 8px; border-radius:999px; }
  nav { display:flex; gap:4px; padding:0 24px; background:#fff; border-bottom:1px solid var(--line); }
  nav button { border:0; background:none; padding:12px 14px; font:inherit; color:var(--muted); cursor:pointer; border-bottom:2px solid transparent; }
  nav button.active { color:var(--brand); border-bottom-color:var(--brand); font-weight:600; }
  .badge { background:var(--brand); color:#fff; border-radius:999px; font-size:11px; padding:1px 7px; margin-left:6px; }
  main { padding:20px 24px; max-width:1200px; margin:0 auto; }
  .toolbar { display:flex; gap:12px; align-items:center; margin-bottom:14px; }
  .toolbar input { flex:0 1 360px; padding:8px 12px; border:1px solid var(--line); border-radius:8px; font:inherit; }
  .count { color:var(--muted); }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:12px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:14px; display:flex; gap:12px; }
  .avatar { flex:none; width:40px; height:40px; border-radius:50%; color:#fff; display:grid; place-items:center; font-weight:600; font-size:13px; }
  .name { font-weight:600; } .meta { color:var(--muted); font-size:12px; }
  .chips { margin-top:6px; display:flex; flex-wrap:wrap; gap:4px; }
  .chip { background:var(--brand-soft); color:var(--brand); font-size:11px; padding:2px 7px; border-radius:999px; }
  .inbox { display:grid; grid-template-columns:300px 1fr; background:#fff; border:1px solid var(--line); border-radius:10px; min-height:520px; overflow:hidden; }
  .threads { border-right:1px solid var(--line); overflow-y:auto; max-height:70vh; }
  .thread { padding:12px 14px; border-bottom:1px solid var(--line); cursor:pointer; display:flex; gap:10px; }
  .thread:hover { background:var(--bg); } .thread.active { background:var(--brand-soft); }
  .thread.fresh { animation: flash 2.5s ease-out; }
  @keyframes flash { from { background:var(--new); } to { background:transparent; } }
  .preview { color:var(--muted); font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:200px; }
  .chat { display:flex; flex-direction:column; }
  .chat-head { padding:14px 18px; border-bottom:1px solid var(--line); }
  .messages { flex:1; padding:18px; display:flex; flex-direction:column; gap:10px; overflow-y:auto; max-height:52vh; }
  .msg { max-width:70%; padding:10px 13px; border-radius:12px; white-space:pre-wrap; }
  .msg.them { background:var(--bg); align-self:flex-start; } .msg.me { background:var(--me); color:#fff; align-self:flex-end; }
  .msg .time { display:block; font-size:10px; opacity:.7; margin-top:4px; }
  .empty { color:var(--muted); padding:40px; text-align:center; }
  .demo-reply { border-top:1px dashed var(--line); padding:12px 18px; background:#fcfcfd; }
  .demo-reply label { font-size:11px; color:var(--muted); display:block; margin-bottom:6px; }
  .demo-reply form { display:flex; gap:8px; }
  .demo-reply input { flex:1; padding:8px 10px; border:1px solid var(--line); border-radius:8px; font:inherit; }
  .demo-reply button { border:0; background:#5b6575; color:#fff; border-radius:8px; padding:8px 12px; font:inherit; cursor:pointer; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<header>
  <div class="logo">GF</div>
  <div><h1>${EVENT.name}</h1><div class="sub">${EVENT.location} · Attendee hub</div></div>
  <div class="demo-tag">Demo event app · fictional data</div>
</header>
<nav>
  <button data-tab="attendees" class="active">Attendees <span class="count" id="attCount"></span></button>
  <button data-tab="messages">Messages <span class="badge" id="msgBadge" hidden></span></button>
</nav>
<main>
  <section id="attendees">
    <div class="toolbar"><input id="search" placeholder="Search name, title or company"><span class="count" id="shown"></span></div>
    <div class="grid" id="grid"></div>
  </section>
  <section id="messages" hidden>
    <div class="inbox">
      <div class="threads" id="threads"></div>
      <div class="chat" id="chat"><div class="empty">Messages the assistant sends will appear here.</div></div>
    </div>
  </section>
</main>
<script>
const COLORS = ["#3b5bdb","#0ca678","#f08c00","#ae3ec9","#1098ad","#e8590c","#5c7cfa","#2f9e44"];
let state = { me:null, attendees:[], conversations:[] };
let activeId = null, seenCounts = {}, firstLoad = true;
const $ = (id) => document.getElementById(id);
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function avatar(p) { const a = el("div","avatar",(p.firstName[0]||"")+(p.lastName[0]||"")); a.style.background = COLORS[(parseInt(String(p.id).replace(/\\D/g,""))||0) % COLORS.length]; return a; }
function time(iso) { const d = new Date(iso); return d.toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"}); }

function renderAttendees() {
  const q = $("search").value.trim().toLowerCase();
  const list = state.attendees.filter(a => !q || (a.firstName+" "+a.lastName+" "+a.title+" "+a.company).toLowerCase().includes(q));
  $("attCount").textContent = state.attendees.length;
  $("shown").textContent = q ? list.length + " shown" : "";
  const grid = $("grid"); grid.replaceChildren();
  for (const a of list.slice(0, 300)) {
    const c = el("div","card"); c.append(avatar(a));
    const b = el("div"); b.append(el("div","name",a.firstName+" "+a.lastName), el("div","meta",a.title+" · "+a.company), el("div","meta",a.city+", "+a.country));
    const chips = el("div","chips"); for (const i of a.interests || []) chips.append(el("span","chip",i)); b.append(chips);
    c.append(b); grid.append(c);
  }
}

function renderInbox() {
  const convs = state.conversations;
  const total = convs.reduce((n,c) => n + c.messages.length, 0);
  $("msgBadge").hidden = total === 0; $("msgBadge").textContent = total;
  const list = $("threads"); list.replaceChildren();
  if (!convs.length) list.append(el("div","empty","No conversations yet."));
  for (const c of convs) {
    const t = el("div","thread"+(c.id===activeId?" active":""));
    if (!firstLoad && (seenCounts[c.id]||0) < c.messages.length) t.classList.add("fresh");
    t.append(avatar(c.attendee));
    const last = c.messages[c.messages.length-1];
    const b = el("div"); b.append(el("div","name",c.attendee.firstName+" "+c.attendee.lastName), el("div","meta",c.attendee.title+" · "+c.attendee.company), el("div","preview",last ? (last.fromMe?"You: ":"")+last.text : ""));
    t.append(b); t.onclick = () => { activeId = c.id; renderInbox(); };
    list.append(t);
  }
  for (const c of convs) seenCounts[c.id] = c.messages.length;
  const chat = $("chat"); chat.replaceChildren();
  const cur = convs.find(c => c.id === activeId) || null;
  if (!cur) { chat.append(el("div","empty", convs.length ? "Pick a conversation." : "Messages the assistant sends will appear here.")); return; }
  const head = el("div","chat-head"); head.append(el("div","name",cur.attendee.firstName+" "+cur.attendee.lastName), el("div","meta",cur.attendee.title+" · "+cur.attendee.company));
  const msgs = el("div","messages");
  for (const m of cur.messages) { const b = el("div","msg "+(m.fromMe?"me":"them"), m.text); b.append(el("span","time",time(m.createdAt))); msgs.append(b); }
  const demo = el("div","demo-reply");
  demo.append(el("label",null,"Demo control: reply as "+cur.attendee.firstName+" (to try \\"Any replies?\\")"));
  const f = el("form"); const inp = el("input"); inp.placeholder = "e.g. Sounds good, let's meet Tuesday"; const btn = el("button",null,"Send as "+cur.attendee.firstName);
  f.append(inp, btn);
  f.onsubmit = async (e) => { e.preventDefault(); const text = inp.value.trim(); if (!text) return;
    await fetch("/ui/reply", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ attendeeId: cur.attendee.id, text }) });
    inp.value = ""; load(); };
  demo.append(f);
  chat.append(head, msgs, demo);
  msgs.scrollTop = msgs.scrollHeight;
}

async function load() {
  try {
    const r = await fetch("/ui/state"); if (!r.ok) return;
    const s = await r.json();
    const changed = JSON.stringify(s.conversations) !== JSON.stringify(state.conversations) || s.attendees.length !== state.attendees.length;
    state = s;
    if (activeId === null && s.conversations.length) activeId = s.conversations[0].id;
    if (changed || firstLoad) { renderAttendees(); renderInbox(); }
    firstLoad = false;
  } catch {}
}
document.querySelectorAll("nav button").forEach(b => b.onclick = () => {
  document.querySelectorAll("nav button").forEach(x => x.classList.toggle("active", x===b));
  for (const id of ["attendees","messages"]) $(id).hidden = id !== b.dataset.tab;
});
$("search").oninput = renderAttendees;
load(); setInterval(load, 2000);
</script>
</body>
</html>`;
}
