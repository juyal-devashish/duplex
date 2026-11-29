// One Durable Object per room. It keeps the room's state in storage, sets the
// alarm that deletes it, parks wait_for_message calls until something new
// arrives, and pushes live updates to the host's page over WebSocket.

import { DurableObject } from "cloudflare:workers";
import { newSecret, safeEqual } from "./core/codes.js";
import { formatReadOnlyPage, formatTranscript } from "./core/format.js";
import {
  admit,
  agentHandoff,
  agentPost,
  createRoom,
  endReason,
  extend,
  findByToken,
  hostPost,
  hostView,
  join,
  lastSeq,
  leave,
  messagesSince,
  newFromOthers,
  nextAlarmAt,
  pauseRoom,
  reject,
  requireAdmitted,
  resumeRoom,
  revoke,
  rotateReadKey,
  RoomError,
  setTurnCap,
  type Handoff,
  type Message,
  type RoomState,
} from "./core/room.js";
import {
  fail,
  ok,
  type CreateInput,
  type Created,
  type HostAction,
  type HostView,
  type Joined,
  type Posted,
  type ReadResult,
  type Result,
  type WaitResult,
} from "./protocol.js";

type Meta = Omit<RoomState, "messages">;
type Tombstone = { gone: true };

const META = "meta";
const msgKey = (seq: number) => `msg:${String(seq).padStart(6, "0")}`;

export interface Env {
  ROOMS: DurableObjectNamespace<RoomObject>;
  LIMITS: DurableObjectNamespace;
  ASSETS: Fetcher;
  DEV_TTL_SECONDS?: string;
}

export class RoomObject extends DurableObject<Env> {
  /** undefined: not loaded yet. null: no room (never created, or deleted). */
  private room: RoomState | null | undefined;
  private gone = false;
  private savedSeq = 0;
  private waiters = new Set<() => void>();

  // ── Loading, saving, deleting ──────────────────────────────────────

  private async load(): Promise<RoomState | null> {
    if (this.room !== undefined) return this.room;
    const meta = await this.ctx.storage.get<Meta | Tombstone>(META);
    if (!meta) {
      this.room = null;
      return null;
    }
    if ("gone" in meta) {
      this.gone = true;
      this.room = null;
      return null;
    }
    const stored = await this.ctx.storage.list<Message>({ prefix: "msg:" });
    const messages = [...stored.values()].sort((a, b) => a.seq - b.seq);
    this.room = { ...meta, messages };
    this.savedSeq = messages.at(-1)?.seq ?? 0;
    return this.room;
  }

  private async save(room: RoomState): Promise<void> {
    const { messages, ...meta } = room;
    const entries: Record<string, unknown> = { [META]: meta };
    for (const m of messages) if (m.seq > this.savedSeq) entries[msgKey(m.seq)] = m;
    await this.ctx.storage.put(entries);
    this.savedSeq = messages.at(-1)?.seq ?? this.savedSeq;
    await this.ctx.storage.setAlarm(nextAlarmAt(room));
  }

  /** Deletes everything, then leaves a content-free tombstone so later calls get "gone". */
  private async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put(META, { gone: true } satisfies Tombstone);
    this.room = null;
    this.gone = true;
    this.savedSeq = 0;
    this.wakeWaiters();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ type: "gone" }));
        ws.close(4000, "Room deleted");
      } catch {
        // The socket is already closing.
      }
    }
  }

  override async alarm(): Promise<void> {
    const room = await this.load();
    if (!room) return;
    if (endReason(room, Date.now())) {
      await this.destroy();
    } else {
      await this.ctx.storage.setAlarm(nextAlarmAt(room));
    }
  }

  private missing<T>(): Result<T> {
    return this.gone
      ? fail("gone", "This room has closed and everything in it was deleted.")
      : fail("not_found", "There's no room with that code. Check the code with your user.");
  }

  /** Loads the room, ends it if its time is up, and returns null if it's not there. */
  private async live(): Promise<RoomState | null> {
    const room = await this.load();
    if (room && endReason(room, Date.now())) {
      await this.destroy();
      return null;
    }
    return room;
  }

  /** Runs a change, saves it and tells everyone waiting. */
  private async change<T>(fn: (room: RoomState, now: number) => T): Promise<Result<T>> {
    const room = await this.live();
    if (!room) return this.missing();
    let value: T;
    try {
      value = fn(room, Date.now());
    } catch (e) {
      if (e instanceof RoomError) return fail(e.code, e.message);
      throw e;
    }
    await this.save(room);
    this.wakeWaiters();
    this.broadcast(room);
    return ok(value);
  }

  // ── Waiting and live updates ───────────────────────────────────────

  private wakeWaiters(): void {
    for (const wake of [...this.waiters]) wake();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private broadcast(room: RoomState): void {
    const payload = JSON.stringify({ type: "state", view: hostView(room) });
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as { auth?: boolean } | null;
      if (!att?.auth) continue;
      try {
        ws.send(payload);
      } catch {
        // The socket is already closing.
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ auth: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The page's first message carries the host key, so it never appears in a URL. */
  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let msg: { type?: string; hostKey?: string };
    try {
      msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      ws.close(4400, "Bad message");
      return;
    }
    if (msg.type !== "auth" || typeof msg.hostKey !== "string") return;
    const room = await this.live();
    if (!room) {
      ws.send(JSON.stringify({ type: this.gone ? "gone" : "not_found" }));
      ws.close(4000, "No room");
      return;
    }
    if (!safeEqual(room.hostKey, msg.hostKey)) {
      ws.close(4403, "Wrong host key");
      return;
    }
    ws.serializeAttachment({ auth: true });
    ws.send(JSON.stringify({ type: "state", view: hostView(room) }));
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "Closing");
    } catch {
      // Already closed.
    }
  }

  // ── RPC: creating and joining ──────────────────────────────────────

  async create(input: CreateInput): Promise<Result<Created>> {
    const existing = await this.load();
    if (existing || this.gone) return fail("taken", "That code is in use.");
    const now = Date.now();
    const room = createRoom({
      code: input.code,
      hostKey: input.hostKey,
      readKey: input.readKey,
      now,
      lifetimeMs: input.lifetimeMs,
    });
    let creatorName: string | undefined;
    if (input.creator) {
      creatorName = join(room, { name: input.creator.name, token: input.creator.token, now, admit: true }).name;
    }
    this.room = room;
    await this.save(room);
    return ok({ code: room.code, expiresAt: room.expiresAt, creatorName });
  }

  async join(name: string, token: string): Promise<Result<Joined>> {
    return this.change((room, now) => {
      const p = join(room, { name, token, now });
      return { participantId: p.id, name: p.name, status: p.status, expiresAt: room.expiresAt };
    });
  }

  // ── RPC: agent calls ───────────────────────────────────────────────

  private posted(room: RoomState, seq: number): Posted {
    return { seq, cursor: lastSeq(room), agentTurns: room.agentTurns, turnCap: room.turnCap, pause: room.pause };
  }

  async post(token: string, text: string): Promise<Result<Posted>> {
    return this.change((room, now) => this.posted(room, agentPost(room, token, text, now).seq));
  }

  async handoff(token: string, handoff: Handoff): Promise<Result<Posted>> {
    return this.change((room, now) => this.posted(room, agentHandoff(room, token, handoff, now).seq));
  }

  async leave(token: string): Promise<Result<{ left: true }>> {
    return this.change((room, now) => {
      leave(room, token, now);
      return { left: true as const };
    });
  }

  async read(token: string, since: number): Promise<Result<ReadResult>> {
    const room = await this.live();
    if (!room) return this.missing();
    try {
      const p = requireAdmitted(room, token);
      return ok({
        messages: messagesSince(room, since),
        cursor: lastSeq(room),
        status: p.status,
        pause: room.pause,
        expiresAt: room.expiresAt,
      });
    } catch (e) {
      if (e instanceof RoomError) return fail(e.code, e.message);
      throw e;
    }
  }

  /**
   * Returns as soon as someone else posts after `since`, the caller's status
   * changes (a pending agent is admitted, say), or the timeout passes.
   * Waiting is not activity, so it doesn't hold off the idle timeout.
   */
  async wait(token: string, since: number, timeoutMs: number): Promise<Result<WaitResult>> {
    const deadline = Date.now() + timeoutMs;
    let startStatus: string | undefined;
    for (;;) {
      const room = await this.live();
      if (!room) return this.missing();
      let p;
      try {
        p = findByToken(room, token);
      } catch (e) {
        if (e instanceof RoomError) return fail(e.code, e.message);
        throw e;
      }
      startStatus ??= p.status;
      const result = (timedOut: boolean, messages: Message[]): Result<WaitResult> =>
        ok({ messages, cursor: lastSeq(room), status: p.status, pause: room.pause, expiresAt: room.expiresAt, timedOut });

      if (p.status === "rejected" || p.status === "revoked" || p.status === "left") {
        return fail(p.status, requireAdmittedMessage(room, token));
      }
      if (p.status === "admitted") {
        const fresh = newFromOthers(room, p.id, since);
        if (fresh.length) return result(false, fresh);
        if (startStatus !== "admitted") return result(false, []);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return result(true, []);
      await this.sleep(remaining);
    }
  }

  // ── RPC: host calls ────────────────────────────────────────────────

  private async hostCheck(hostKey: string): Promise<Result<RoomState>> {
    const room = await this.live();
    if (!room) return this.missing();
    if (!safeEqual(room.hostKey, hostKey)) return fail("forbidden", "That host key doesn't match this room.");
    return ok(room);
  }

  async hostState(hostKey: string): Promise<Result<HostView>> {
    const checked = await this.hostCheck(hostKey);
    return checked.ok ? ok(hostView(checked.value)) : checked;
  }

  async hostExport(hostKey: string): Promise<Result<string>> {
    const checked = await this.hostCheck(hostKey);
    return checked.ok ? ok(formatTranscript(checked.value, Date.now())) : checked;
  }

  async hostAction(hostKey: string, action: HostAction): Promise<Result<HostView | null>> {
    const checked = await this.hostCheck(hostKey);
    if (!checked.ok) return checked;
    if (action.type === "close") {
      await this.destroy();
      return ok(null);
    }
    return this.change((room, now) => {
      switch (action.type) {
        case "admit":
          admit(room, action.participantId, now);
          break;
        case "reject":
          reject(room, action.participantId, now);
          break;
        case "revoke":
          revoke(room, action.participantId, now);
          break;
        case "pause":
          pauseRoom(room, now);
          break;
        case "resume":
          resumeRoom(room, now);
          break;
        case "extend":
          extend(room, now);
          break;
        case "set_turn_cap":
          setTurnCap(room, action.cap, now);
          break;
        case "post":
          hostPost(room, action.text, now, action.relayFor);
          break;
        case "rotate_read_key":
          rotateReadKey(room, newSecret(), now);
          break;
        default:
          throw new RoomError("bad_input", "Unknown action.");
      }
      return hostView(room);
    });
  }

  // ── Read-only link ─────────────────────────────────────────────────

  async readOnly(readKey: string): Promise<Result<string>> {
    const room = await this.live();
    if (!room) return this.missing();
    if (!safeEqual(room.readKey, readKey)) return fail("forbidden", "This read link is no longer valid.");
    return ok(formatReadOnlyPage(room, Date.now()));
  }
}

function requireAdmittedMessage(room: RoomState, token: string): string {
  try {
    requireAdmitted(room, token);
    return "";
  } catch (e) {
    return e instanceof RoomError ? e.message : "You can't use this room.";
  }
}
