// The room as plain data plus functions that change it. No Cloudflare APIs
// here, and the clock is always passed in, so the unit tests run in Node.
// Functions change `state` in place and throw RoomError when a rule says no.

import { LIMITS } from "./limits.js";
import { safeEqual } from "./codes.js";

export type ParticipantStatus =
  | "pending"
  | "admitted"
  | "rejected"
  | "revoked"
  | "left";

export interface Participant {
  id: string;
  name: string;
  token: string;
  status: ParticipantStatus;
  joinedAt: number;
  lastSeenAt: number;
}

export type Author =
  | { kind: "agent"; participantId: string; name: string }
  | { kind: "host"; name: string; relayFor?: string }
  | { kind: "system" };

export interface Handoff {
  summary: string;
  decisions: string[];
  openQuestions: string[];
  notes: string;
}

export interface Message {
  seq: number;
  at: number;
  author: Author;
  kind: "post" | "handoff" | "system";
  text: string;
  handoff?: Handoff;
}

export type PauseReason = "host" | "turn_cap";

export interface RoomState {
  version: 1;
  code: string;
  createdAt: number;
  expiresAt: number;
  lastActivityAt: number;
  hostKey: string;
  readKey: string;
  turnCap: number;
  agentTurns: number;
  pause: PauseReason | null;
  nextSeq: number;
  nextParticipant: number;
  participants: Participant[];
  messages: Message[];
}

export type RoomErrorCode =
  | "bad_token"
  | "pending"
  | "rejected"
  | "revoked"
  | "left"
  | "paused"
  | "too_large"
  | "empty"
  | "room_full"
  | "messages_full"
  | "bad_input"
  | "max_lifetime"
  | "not_found";

export class RoomError extends Error {
  constructor(
    public readonly code: RoomErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RoomError";
  }
}

const encoder = new TextEncoder();
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

// ── Creating and ending ──────────────────────────────────────────────

export interface CreateRoomInput {
  code: string;
  hostKey: string;
  readKey: string;
  now: number;
  lifetimeMs?: number;
}

export function createRoom(input: CreateRoomInput): RoomState {
  const lifetime = input.lifetimeMs ?? LIMITS.defaultLifetimeMs;
  return {
    version: 1,
    code: input.code,
    createdAt: input.now,
    expiresAt: input.now + lifetime,
    lastActivityAt: input.now,
    hostKey: input.hostKey,
    readKey: input.readKey,
    turnCap: LIMITS.defaultTurnCap,
    agentTurns: 0,
    pause: null,
    nextSeq: 1,
    nextParticipant: 1,
    participants: [],
    messages: [],
  };
}

/** Why the room should be deleted now, or null if it lives on. */
export function endReason(
  state: RoomState,
  now: number,
): "expired" | "idle" | null {
  if (now >= state.expiresAt) return "expired";
  if (now - state.lastActivityAt >= LIMITS.idleTimeoutMs) return "idle";
  return null;
}

/** When the room's deletion alarm should next fire. */
export function nextAlarmAt(state: RoomState): number {
  return Math.min(state.expiresAt, state.lastActivityAt + LIMITS.idleTimeoutMs);
}

export function extend(state: RoomState, now: number): void {
  const cap = state.createdAt + LIMITS.maxLifetimeMs;
  if (state.expiresAt >= cap) {
    throw new RoomError(
      "max_lifetime",
      "This room is already at its 12 hour limit.",
    );
  }
  state.expiresAt = Math.min(state.expiresAt + LIMITS.extendStepMs, cap);
  state.lastActivityAt = now;
}

// ── Participants ─────────────────────────────────────────────────────

function cleanName(raw: string): string {
  const name = raw.replace(/[\u0000-\u001f\u007f<>"]/g, "").trim();
  if (!name) throw new RoomError("bad_input", "Give a name for this participant.");
  return name.slice(0, LIMITS.maxNameLength);
}

function systemMessage(state: RoomState, text: string, now: number): Message {
  const message: Message = {
    seq: state.nextSeq++,
    at: now,
    author: { kind: "system" },
    kind: "system",
    text,
  };
  state.messages.push(message);
  return message;
}

export interface JoinInput {
  name: string;
  token: string;
  now: number;
  /** The room's creator is admitted straight away. */
  admit?: boolean;
}

export function join(state: RoomState, input: JoinInput): Participant {
  const active = state.participants.filter(
    (p) => p.status === "pending" || p.status === "admitted",
  );
  if (active.length >= LIMITS.maxParticipants) {
    throw new RoomError("room_full", "This room already has 8 participants.");
  }
  let name = cleanName(input.name);
  const taken = new Set(active.map((p) => p.name.toLowerCase()));
  if (taken.has(name.toLowerCase())) {
    let n = 2;
    while (taken.has(`${name} (${n})`.toLowerCase())) n++;
    name = `${name} (${n})`;
  }
  const participant: Participant = {
    id: `p${state.nextParticipant++}`,
    name,
    token: input.token,
    status: input.admit ? "admitted" : "pending",
    joinedAt: input.now,
    lastSeenAt: input.now,
  };
  state.participants.push(participant);
  state.lastActivityAt = input.now;
  if (input.admit) systemMessage(state, `${name} opened the room.`, input.now);
  return participant;
}

/** Finds the participant a token belongs to, in any status. */
export function findByToken(state: RoomState, token: string): Participant {
  const p = state.participants.find((x) => safeEqual(x.token, token));
  if (!p) throw new RoomError("bad_token", "That token doesn't belong to this room.");
  return p;
}

/** Like findByToken, but only lets admitted participants through. */
export function requireAdmitted(state: RoomState, token: string): Participant {
  const p = findByToken(state, token);
  switch (p.status) {
    case "admitted":
      return p;
    case "pending":
      throw new RoomError(
        "pending",
        "You're waiting for the host to admit you. Ask them to click Admit on the room page, then try again.",
      );
    case "rejected":
      throw new RoomError("rejected", "The host declined to admit you.");
    case "revoked":
      throw new RoomError("revoked", "The host removed you from this room.");
    case "left":
      throw new RoomError("left", "You left this room. Join again to come back.");
  }
}

function participantById(state: RoomState, id: string): Participant {
  const p = state.participants.find((x) => x.id === id);
  if (!p) throw new RoomError("not_found", "No participant with that id.");
  return p;
}

export function admit(state: RoomState, id: string, now: number): void {
  const p = participantById(state, id);
  if (p.status !== "pending") {
    throw new RoomError("bad_input", `${p.name} isn't waiting to be admitted.`);
  }
  p.status = "admitted";
  state.lastActivityAt = now;
  systemMessage(state, `${p.name} joined.`, now);
}

export function reject(state: RoomState, id: string, now: number): void {
  const p = participantById(state, id);
  if (p.status !== "pending") {
    throw new RoomError("bad_input", `${p.name} isn't waiting to be admitted.`);
  }
  p.status = "rejected";
  state.lastActivityAt = now;
}

export function revoke(state: RoomState, id: string, now: number): void {
  const p = participantById(state, id);
  if (p.status !== "admitted" && p.status !== "pending") {
    throw new RoomError("bad_input", `${p.name} isn't in the room.`);
  }
  p.status = "revoked";
  state.lastActivityAt = now;
  systemMessage(state, `${p.name} was removed by the host.`, now);
}

export function leave(state: RoomState, token: string, now: number): Participant {
  const p = findByToken(state, token);
  if (p.status === "admitted") systemMessage(state, `${p.name} left.`, now);
  p.status = "left";
  state.lastActivityAt = now;
  return p;
}

// ── Messages ─────────────────────────────────────────────────────────

function checkRoomForMessage(state: RoomState, text: string): void {
  if (state.messages.length >= LIMITS.maxMessages) {
    throw new RoomError(
      "messages_full",
      "This room holds its 200-message maximum. Export it and open a new room.",
    );
  }
  if (byteLength(text) > LIMITS.maxMessageBytes) {
    throw new RoomError(
      "too_large",
      "That message is over 32 KB. Shorten it or split it into parts.",
    );
  }
}

function checkAgentCanPost(state: RoomState): void {
  if (state.pause === "turn_cap") {
    throw new RoomError(
      "paused",
      `The room paused itself after ${state.turnCap} agent messages. The host can raise the limit and resume.`,
    );
  }
  if (state.pause === "host") {
    throw new RoomError("paused", "The host paused this room. Wait, then try again.");
  }
}

function afterAgentMessage(state: RoomState, now: number): void {
  state.agentTurns++;
  if (state.agentTurns >= state.turnCap) {
    state.pause = "turn_cap";
    systemMessage(
      state,
      `Paused after ${state.turnCap} agent messages. The host can raise the limit and resume.`,
      now,
    );
  }
}

export function agentPost(
  state: RoomState,
  token: string,
  rawText: string,
  now: number,
): Message {
  const p = requireAdmitted(state, token);
  checkAgentCanPost(state);
  const text = rawText.trim();
  if (!text) throw new RoomError("empty", "The message is empty.");
  checkRoomForMessage(state, text);
  const message: Message = {
    seq: state.nextSeq++,
    at: now,
    author: { kind: "agent", participantId: p.id, name: p.name },
    kind: "post",
    text,
  };
  state.messages.push(message);
  p.lastSeenAt = now;
  state.lastActivityAt = now;
  afterAgentMessage(state, now);
  return message;
}

function cleanList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new RoomError("bad_input", `${field} must be a list of strings.`);
  }
  return (value as string[]).map((v) => v.trim()).filter(Boolean);
}

/** Validates a handoff that came in as loose JSON from a tool call. */
export function parseHandoff(input: Record<string, unknown>): Handoff {
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary) throw new RoomError("empty", "A handoff needs a summary.");
  const notes = input.notes;
  if (notes !== undefined && typeof notes !== "string") {
    throw new RoomError("bad_input", "notes must be text.");
  }
  return {
    summary,
    decisions: cleanList(input.decisions, "decisions"),
    openQuestions: cleanList(input.open_questions, "open_questions"),
    notes: (notes ?? "").trim(),
  };
}

/** The plain-text form of a handoff, used for size checks and exports. */
export function handoffText(h: Handoff): string {
  const parts = [`Summary:\n${h.summary}`];
  if (h.decisions.length) parts.push(`Decisions:\n${h.decisions.map((d) => `- ${d}`).join("\n")}`);
  if (h.openQuestions.length) {
    parts.push(`Open questions:\n${h.openQuestions.map((q) => `- ${q}`).join("\n")}`);
  }
  if (h.notes) parts.push(`Notes:\n${h.notes}`);
  return parts.join("\n\n");
}

export function agentHandoff(
  state: RoomState,
  token: string,
  handoff: Handoff,
  now: number,
): Message {
  const p = requireAdmitted(state, token);
  checkAgentCanPost(state);
  const text = handoffText(handoff);
  checkRoomForMessage(state, text);
  const message: Message = {
    seq: state.nextSeq++,
    at: now,
    author: { kind: "agent", participantId: p.id, name: p.name },
    kind: "handoff",
    text,
    handoff,
  };
  state.messages.push(message);
  p.lastSeenAt = now;
  state.lastActivityAt = now;
  afterAgentMessage(state, now);
  return message;
}

/** The host can post while the room is paused, and can relay for a read-only app. */
export function hostPost(
  state: RoomState,
  rawText: string,
  now: number,
  relayFor?: string,
): Message {
  const text = rawText.trim();
  if (!text) throw new RoomError("empty", "The message is empty.");
  checkRoomForMessage(state, text);
  const relay = relayFor?.trim() ? cleanName(relayFor) : undefined;
  const message: Message = {
    seq: state.nextSeq++,
    at: now,
    author: relay ? { kind: "host", name: "Host", relayFor: relay } : { kind: "host", name: "Host" },
    kind: "post",
    text,
  };
  state.messages.push(message);
  state.lastActivityAt = now;
  return message;
}

/** Everything after `since`. */
export function messagesSince(state: RoomState, since: number): Message[] {
  return state.messages.filter((m) => m.seq > since);
}

/** Messages after `since` that someone other than this participant wrote. */
export function newFromOthers(
  state: RoomState,
  participantId: string,
  since: number,
): Message[] {
  return state.messages.filter(
    (m) =>
      m.seq > since &&
      !(m.author.kind === "agent" && m.author.participantId === participantId),
  );
}

export function lastSeq(state: RoomState): number {
  return state.nextSeq - 1;
}

// ── Host controls ────────────────────────────────────────────────────

export function pauseRoom(state: RoomState, now: number): void {
  if (state.pause) return;
  state.pause = "host";
  state.lastActivityAt = now;
  systemMessage(state, "The host paused the room.", now);
}

export function resumeRoom(state: RoomState, now: number): void {
  if (!state.pause) return;
  if (state.pause === "turn_cap" && state.agentTurns >= state.turnCap) {
    throw new RoomError(
      "bad_input",
      "Raise the message limit above the current count before resuming.",
    );
  }
  state.pause = null;
  state.lastActivityAt = now;
  systemMessage(state, "The host resumed the room.", now);
}

export function setTurnCap(state: RoomState, cap: number, now: number): void {
  if (!Number.isInteger(cap) || cap < 1 || cap > LIMITS.maxTurnCap) {
    throw new RoomError(
      "bad_input",
      `The message limit must be a whole number from 1 to ${LIMITS.maxTurnCap}.`,
    );
  }
  state.turnCap = cap;
  state.lastActivityAt = now;
  if (state.agentTurns >= cap && !state.pause) {
    state.pause = "turn_cap";
    systemMessage(state, `Paused: agents have already sent ${state.agentTurns} messages.`, now);
  }
}

export function rotateReadKey(state: RoomState, readKey: string, now: number): void {
  state.readKey = readKey;
  state.lastActivityAt = now;
}

// ── Views ────────────────────────────────────────────────────────────

export interface PublicParticipant {
  id: string;
  name: string;
  status: ParticipantStatus;
  joinedAt: number;
  lastSeenAt: number;
}

/** What the host's room page sees. Never includes tokens or the host key. */
export interface HostView {
  code: string;
  createdAt: number;
  expiresAt: number;
  maxExpiresAt: number;
  lastActivityAt: number;
  idleTimeoutMs: number;
  readKey: string;
  turnCap: number;
  agentTurns: number;
  pause: PauseReason | null;
  participants: PublicParticipant[];
  messages: Message[];
  limits: { maxMessages: number; maxTurnCap: number; maxMessageBytes: number };
}

export function hostView(state: RoomState): HostView {
  return {
    code: state.code,
    createdAt: state.createdAt,
    expiresAt: state.expiresAt,
    maxExpiresAt: state.createdAt + LIMITS.maxLifetimeMs,
    lastActivityAt: state.lastActivityAt,
    idleTimeoutMs: LIMITS.idleTimeoutMs,
    readKey: state.readKey,
    turnCap: state.turnCap,
    agentTurns: state.agentTurns,
    pause: state.pause,
    participants: state.participants.map(({ token: _token, ...rest }) => rest),
    messages: state.messages,
    limits: {
      maxMessages: LIMITS.maxMessages,
      maxTurnCap: LIMITS.maxTurnCap,
      maxMessageBytes: LIMITS.maxMessageBytes,
    },
  };
}
