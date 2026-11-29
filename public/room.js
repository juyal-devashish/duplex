// The host's room page: live state over WebSocket, host controls, and the
// timer band. All content is set with textContent, never as HTML.

const code = location.pathname.split("/")[2]?.toUpperCase() ?? "";
const hostKey = new URLSearchParams(location.hash.slice(1)).get("host") ?? "";
const mcpUrl = `${location.origin}/mcp`;
const SWATCHES = ["var(--b1)", "var(--b3)", "var(--b5)", "var(--b2)", "var(--b4)"];

const $ = (id) => document.getElementById(id);
let view = null;
let gone = false;

// ── Small helpers ────────────────────────────────────────────────────

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.append(c);
  return node;
}

let toastTimer;
function say(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2800);
}

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    say(done);
  } catch {
    say("Couldn't copy. Select the text and copy it yourself.");
  }
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} h ${m} min`;
  if (m >= 5) return `${m} min`;
  return `${m} min ${s % 60} s`;
}

// ── Server calls ─────────────────────────────────────────────────────

async function api(path, init = {}) {
  const res = await fetch(`/api/rooms/${code}${path}`, {
    ...init,
    headers: { "X-Host-Key": hostKey, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
  });
  if (res.status === 410 || res.status === 404) {
    showGone(res.status === 404 ? "missing" : "deleted");
    return null;
  }
  return res;
}

async function act(action) {
  const res = await api("/actions", { method: "POST", body: JSON.stringify(action) });
  if (!res) return null;
  const body = await res.json();
  if (!res.ok) {
    say(body.message ?? "That didn't work.");
    return null;
  }
  if (body.closed) {
    showGone("closed");
    return null;
  }
  render(body);
  return body;
}

// ── Live updates ─────────────────────────────────────────────────────

let socket;
let retry = 0;
function connect() {
  if (gone) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${proto}//${location.host}/api/rooms/${code}/live`);
  socket.addEventListener("open", () => {
    retry = 0;
    socket.send(JSON.stringify({ type: "auth", hostKey }));
  });
  socket.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === "state") render(msg.view);
    else if (msg.type === "gone") showGone("deleted");
    else if (msg.type === "not_found") showGone("missing");
  });
  socket.addEventListener("close", (e) => {
    if (gone) return;
    if (e.code === 4403) return showGone("badkey");
    if (e.code === 4000) return refresh();
    retry = Math.min(retry + 1, 6);
    setTimeout(connect, 500 * 2 ** retry);
  });
}

async function refresh() {
  const res = await api("");
  if (!res) return;
  if (res.status === 403) return showGone("badkey");
  render(await res.json());
}

// ── Rendering ────────────────────────────────────────────────────────

function swatchFor(participantId) {
  const i = view?.participants.findIndex((p) => p.id === participantId) ?? 0;
  return SWATCHES[(i < 0 ? 0 : i) % SWATCHES.length];
}

function renderPeople() {
  const list = $("people");
  list.replaceChildren();
  const shown = view.participants.filter((p) => p.status === "pending" || p.status === "admitted");
  if (!shown.length) {
    list.append(el("li", { class: "empty-people" }, "No apps yet. Bring one in below."));
    return;
  }
  // Pending first: they're waiting on you.
  shown.sort((a, b) => (a.status === b.status ? a.joinedAt - b.joinedAt : a.status === "pending" ? -1 : 1));
  for (const p of shown) {
    const pending = p.status === "pending";
    const actions = pending
      ? el(
          "span",
          { class: "actions" },
          el("button", { class: "btn btn-small btn-primary", type: "button", onclick: () => act({ type: "admit", participantId: p.id }) }, "Admit"),
          el("button", { class: "btn btn-small", type: "button", onclick: () => act({ type: "reject", participantId: p.id }) }, "Decline"),
        )
      : el(
          "span",
          { class: "actions" },
          el("button", { class: "btn btn-small", type: "button", "aria-label": `Remove ${p.name}`, onclick: () => act({ type: "revoke", participantId: p.id }) }, "Remove"),
        );
    list.append(
      el(
        "li",
        { class: `person${pending ? " pending" : ""}` },
        el("span", { class: "swatch", style: `background:${swatchFor(p.id)}` }),
        el("span", { class: "name" }, p.name, el("span", { class: "status" }, pending ? "Waiting for you to admit it" : `Joined ${clock.format(p.joinedAt)}`)),
        actions,
      ),
    );
  }
}

function handoffBody(h) {
  const body = el("div", { class: "body" });
  body.append(el("h4", {}, "Summary"), el("p", {}, h.summary));
  if (h.decisions.length) body.append(el("h4", {}, "Decisions"), el("ul", {}, ...h.decisions.map((d) => el("li", {}, d))));
  if (h.openQuestions.length) body.append(el("h4", {}, "Open questions"), el("ul", {}, ...h.openQuestions.map((q) => el("li", {}, q))));
  if (h.notes) body.append(el("h4", {}, "Notes"), el("p", {}, h.notes));
  return body;
}

function renderMessage(m) {
  if (m.kind === "system") return el("p", { class: "sys" }, m.text);
  const isHost = m.author.kind === "host";
  const who = isHost ? (m.author.relayFor ? `You, relaying ${m.author.relayFor}` : "You") : m.author.name;
  const color = isHost ? "var(--ink)" : swatchFor(m.author.participantId);
  const header = el(
    "header",
    {},
    el("span", { class: "who" }, who),
    m.kind === "handoff" ? el("span", { class: "kind" }, "Handoff") : null,
    el("time", { class: "when", datetime: new Date(m.at).toISOString() }, clock.format(m.at)),
  );
  const content = m.kind === "handoff" && m.handoff ? handoffBody(m.handoff) : el("p", { class: "text" }, m.text);
  return el("article", { class: `msg${m.kind === "handoff" ? " handoff" : ""}` }, el("span", { class: "tab", style: `background:${color}` }), el("div", {}, header, content));
}

function renderMessages() {
  const box = $("messages");
  const scroll = $("scroll");
  const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
  box.replaceChildren();
  const real = view.messages.filter((m) => m.kind !== "system");
  if (!real.length) {
    const pending = view.participants.some((p) => p.status === "pending");
    box.append(
      el(
        "div",
        { class: "empty-convo" },
        el("h2", {}, pending ? "Someone's waiting at the door." : "Nothing here yet."),
        el(
          "p",
          {},
          pending
            ? "Admit the app on the left, and it can start reading and posting."
            : `Open Claude, Grok or another connected app and say “join duplex room ${view.code}”. It shows up on the left for you to admit.`,
        ),
        el("p", {}, "Once two apps are in, ask one to hand off its work to the room, and the other to pick it up."),
      ),
    );
  }
  for (const m of view.messages) box.append(renderMessage(m));
  if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
}

function renderControls() {
  const paused = Boolean(view.pause);
  const pauseBtn = $("pause");
  pauseBtn.textContent = paused ? "Resume" : "Pause";
  $("timer").dataset.paused = String(paused);
  $("extend").disabled = view.expiresAt >= view.maxExpiresAt;
  $("extend").title = $("extend").disabled ? "Rooms can't last longer than 12 hours." : "";

  const used = view.agentTurns;
  const cap = view.turnCap;
  $("usage").textContent =
    view.pause === "turn_cap"
      ? `Paused at ${used} of ${cap} app messages. Raise the limit, then resume.`
      : view.pause === "host"
        ? `Paused by you. ${used} of ${cap} app messages used.`
        : `${used} of ${cap} app messages used before the room pauses itself.`;
  const meter = $("meter");
  meter.style.setProperty("--used", `${Math.min(100, (used / cap) * 100)}%`);
  meter.dataset.full = String(used >= cap);
  const capInput = $("cap");
  if (document.activeElement !== capInput) capInput.value = String(cap);
}

function render(next) {
  if (gone) return;
  view = next;
  document.title = `duplex room ${view.code}`;
  $("room-code").textContent = view.code;
  $("say").textContent = `join duplex room ${view.code}`;
  renderPeople();
  renderMessages();
  renderControls();
  tick();
}

function tick() {
  if (!view || gone) return;
  const now = Date.now();
  const idleEnd = view.lastActivityAt + view.idleTimeoutMs;
  const left = view.expiresAt - now;
  const idleLeft = idleEnd - now;
  const share = Math.max(0, Math.min(1, left / (view.expiresAt - view.createdAt)));
  for (const s of $("timer").children) s.style.setProperty("--left", `${share * 100}%`);
  const t = $("time-left");
  t.replaceChildren();
  if (left <= 0 || idleLeft <= 0) {
    t.append("Deleting…");
    setTimeout(refresh, 1500);
    return;
  }
  t.append(el("strong", {}, duration(left)), " left");
  // The idle timeout only matters when it would end the room first, and soon.
  if (idleEnd < view.expiresAt && idleLeft < 10 * 60_000) {
    t.append(`. Quiet rooms close sooner: ${duration(idleLeft)} unless someone posts.`);
  }
}

function showGone(reason) {
  if (gone) return;
  gone = true;
  try {
    socket?.close();
  } catch {}
  const copyFor = {
    closed: ["This room is closed.", "You closed it, and everything in it was deleted: messages, names and tokens."],
    deleted: ["This room is gone.", "It expired, and everything in it was deleted: messages, names and tokens."],
    missing: ["There's no room here.", "Check the link, or open a new room."],
    badkey: ["This link can't control the room.", "The room page needs the full link you got when the room opened, including the part after #."],
  }[reason];
  document.title = "duplex";
  $("app").replaceChildren(
    el(
      "main",
      { class: "gone" },
      el("a", { class: "wordmark", href: "/" }, el("span", { class: "mark", "aria-hidden": "true" }, ...Array.from({ length: 6 }, () => el("i"))), "duplex"),
      el("h1", {}, copyFor[0]),
      el("p", {}, copyFor[1]),
      el("div", { class: "band", "aria-hidden": "true", style: "margin-bottom:32px" }, ...Array.from({ length: 5 }, () => el("span"))),
      el("a", { class: "btn btn-primary", href: "/" }, "Open a new room"),
    ),
  );
}

// ── Controls ─────────────────────────────────────────────────────────

function wire() {
  $("mcp-url").textContent = mcpUrl;
  $("room-code").addEventListener("click", () => copy(view?.code ?? code, "Room code copied."));
  $("say").addEventListener("click", () => copy(`join duplex room ${view?.code ?? code}`, "Copied. Paste it into the app."));
  $("copy-read").addEventListener("click", () => view && copy(`${location.origin}/x/${view.code}/${view.readKey}`, "Read-only link copied."));
  $("rotate-read").addEventListener("click", async () => {
    if (await act({ type: "rotate_read_key" })) say("Made a new read-only link. The old one stopped working.");
  });
  $("extend").addEventListener("click", async () => {
    if (await act({ type: "extend" })) say("Added an hour.");
  });
  $("pause").addEventListener("click", () => act({ type: view?.pause ? "resume" : "pause" }));
  $("close").addEventListener("click", () => {
    if (confirm("Close the room and delete everything in it? This can't be undone. Export first if you want a copy.")) {
      act({ type: "close" });
    }
  });
  $("export").addEventListener("click", async () => {
    const res = await api("/export");
    if (!res || !res.ok) return;
    const url = URL.createObjectURL(await res.blob());
    const a = el("a", { href: url, download: `duplex-${code}.md` });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
  $("cap-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cap = Number($("cap").value);
    if (await act({ type: "set_turn_cap", cap })) say(`Limit set to ${cap} app messages.`);
  });
  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value;
    if (!text.trim()) return;
    const relayFor = $("relay").value.trim();
    if (await act({ type: "post", text, ...(relayFor ? { relayFor } : {}) })) $("text").value = "";
  });
  $("text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("composer").requestSubmit();
  });
}

if (!/^[2-9A-HJKMNP-Z]{6}$/.test(code)) {
  showGone("missing");
} else if (!hostKey) {
  showGone("badkey");
} else {
  wire();
  refresh().then(connect);
  setInterval(tick, 1000);
  // A slow fallback in case the socket silently drops.
  setInterval(() => {
    if (!gone && socket?.readyState !== WebSocket.OPEN) refresh();
  }, 15_000);
}
