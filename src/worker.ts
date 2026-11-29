// The Worker: routes HTTP to the room objects, the MCP endpoint and the
// static UI in public/.

import { newParticipantToken, newRoomCode, newSecret, normalizeCode } from "./core/codes.js";
import { LIMITS } from "./core/limits.js";
import type { Handoff } from "./core/room.js";
import { ipKey, LimiterObject } from "./limiter-object.js";
import { handleMcpHttp } from "./mcp.js";
import type { ErrorCode, HostAction, OpenedRoom, Result, RoomGateway } from "./protocol.js";
import { RoomObject, type Env } from "./room-object.js";

export { RoomObject, LimiterObject };

const STATUS: Partial<Record<ErrorCode, number>> = {
  not_found: 404,
  gone: 410,
  forbidden: 403,
  rate_limited: 429,
  taken: 409,
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SECURITY_HEADERS });
}

function resultResponse<T>(r: Result<T>): Response {
  if (r.ok) return json(r.value);
  return json({ error: r.code, message: r.message }, STATUS[r.code] ?? 400);
}

/**
 * The origin to put in links. Behind a tunnel or proxy that ends HTTPS, the
 * Worker sees plain http, so trust X-Forwarded-Proto for the scheme.
 */
function publicOrigin(request: Request, url: URL): string {
  const proto = request.headers.get("X-Forwarded-Proto");
  return proto === "https" && url.protocol === "http:" ? `https://${url.host}` : url.origin;
}

function room(env: Env, code: string) {
  return env.ROOMS.get(env.ROOMS.idFromName(code));
}

function lifetimeMs(env: Env): number {
  const dev = Number(env.DEV_TTL_SECONDS);
  return Number.isFinite(dev) && dev > 0 ? dev * 1000 : LIMITS.defaultLifetimeMs;
}

async function allowCreate(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const limiter = env.LIMITS.get(env.LIMITS.idFromName(await ipKey(ip))) as unknown as LimiterObject;
  return limiter.hit(LIMITS.roomsPerIpPerWindow, LIMITS.rateWindowMs);
}

/** Opens a room under a fresh code, retrying on the rare collision. */
async function openRoom(env: Env, creatorName?: string): Promise<Result<OpenedRoom>> {
  const hostKey = newSecret(32);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newRoomCode();
    // A token names its room, so the creator's token is made per attempt.
    const token = creatorName ? newParticipantToken(code) : undefined;
    const r = await room(env, code).create({
      code,
      hostKey,
      readKey: newSecret(),
      lifetimeMs: lifetimeMs(env),
      creator: creatorName && token ? { name: creatorName, token } : undefined,
    });
    if (r.ok) return { ok: true, value: { ...r.value, hostKey, token } };
    if (r.code !== "taken") return r;
  }
  return { ok: false, code: "taken", message: "Couldn't find a free room code. Try again." };
}

function gateway(env: Env): RoomGateway {
  return {
    create: (input) => room(env, input.code).create(input),
    join: (code, name, token) => room(env, code).join(name, token),
    post: (code, token, text) => room(env, code).post(token, text),
    handoff: (code, token, h: Handoff) => room(env, code).handoff(token, h),
    read: (code, token, since) => room(env, code).read(token, since),
    wait: (code, token, since, timeoutMs) => room(env, code).wait(token, since, timeoutMs),
    leave: (code, token) => room(env, code).leave(token),
  };
}

const HOST_ACTIONS = new Set<HostAction["type"]>([
  "admit",
  "reject",
  "revoke",
  "pause",
  "resume",
  "extend",
  "set_turn_cap",
  "post",
  "rotate_read_key",
  "close",
]);

function parseHostAction(body: unknown): HostAction | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const type = b.type as HostAction["type"];
  if (!HOST_ACTIONS.has(type)) return null;
  switch (type) {
    case "admit":
    case "reject":
    case "revoke":
      return typeof b.participantId === "string" ? { type, participantId: b.participantId } : null;
    case "set_turn_cap":
      return typeof b.cap === "number" ? { type, cap: b.cap } : null;
    case "post":
      if (typeof b.text !== "string") return null;
      return typeof b.relayFor === "string" && b.relayFor.trim()
        ? { type, text: b.text, relayFor: b.relayFor }
        : { type, text: b.text };
    default:
      return { type } as HostAction;
  }
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "rooms", code?, sub?]
  if (parts[1] !== "rooms") return json({ error: "not_found", message: "No such endpoint." }, 404);

  if (parts.length === 2) {
    if (request.method !== "POST") return json({ error: "method", message: "Use POST." }, 405);
    if (!(await allowCreate(env, request))) {
      return json({ error: "rate_limited", message: "You've opened a lot of rooms this hour. Try again later." }, 429);
    }
    const r = await openRoom(env);
    if (!r.ok) return resultResponse(r);
    return json({ code: r.value.code, hostKey: r.value.hostKey, expiresAt: r.value.expiresAt }, 201);
  }

  const code = normalizeCode(parts[2] ?? "");
  if (!code) return json({ error: "not_found", message: "That isn't a room code." }, 404);
  const stub = room(env, code);
  const sub = parts[3];

  if (sub === "live") {
    return stub.fetch(request);
  }

  const hostKey = request.headers.get("X-Host-Key") ?? "";
  if (!sub && request.method === "GET") return resultResponse(await stub.hostState(hostKey));
  if (sub === "export" && request.method === "GET") {
    const r = await stub.hostExport(hostKey);
    if (!r.ok) return resultResponse(r);
    return new Response(r.value, {
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="duplex-${code}.md"`,
      },
    });
  }
  if (sub === "actions" && request.method === "POST") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_input", message: "Send the action as JSON." }, 400);
    }
    const action = parseHostAction(body);
    if (!action) return json({ error: "bad_input", message: "That isn't a valid action." }, 400);
    const r = await stub.hostAction(hostKey, action);
    if (!r.ok) return resultResponse(r);
    return r.value ? json(r.value) : json({ closed: true });
  }
  return json({ error: "not_found", message: "No such endpoint." }, 404);
}

async function handleReadOnly(env: Env, url: URL): Promise<Response> {
  const [, , rawCode, readKey] = url.pathname.split("/");
  const code = normalizeCode(rawCode ?? "");
  const textHeaders = { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex" };
  if (!code || !readKey) return new Response("Not a duplex read link.\n", { status: 404, headers: textHeaders });
  const r = await room(env, code).readOnly(readKey);
  if (r.ok) return new Response(r.value, { headers: textHeaders });
  return new Response(`${r.message}\n`, { status: STATUS[r.code] ?? 400, headers: textHeaders });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/mcp") {
      return handleMcpHttp(request, {
        rooms: gateway(env),
        origin: publicOrigin(request, url),
        createRoom: async (creatorName) => {
          if (!(await allowCreate(env, request))) {
            return { ok: false, code: "rate_limited", message: "Too many rooms were opened from here this hour. Try again later." };
          }
          return openRoom(env, creatorName);
        },
      });
    }
    if (path.startsWith("/api/")) return handleApi(request, env, url);
    if (path.startsWith("/x/")) return handleReadOnly(env, url);
    if (path.startsWith("/r/")) {
      // Every room page is the same file; the script reads the code from the path.
      // Ask for "/room", not "/room.html": the asset server redirects the latter,
      // and passing that redirect on would drop the room code from the URL.
      return env.ASSETS.fetch(new Request(new URL("/room", url), { headers: request.headers }));
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
