// Types shared by the Worker, the room object and the MCP layer.

import type { Handoff, HostView, Message, ParticipantStatus, PauseReason } from "./core/room.js";

export type ErrorCode =
  | "not_found"
  | "gone"
  | "forbidden"
  | "taken"
  | "rate_limited"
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
  | "max_lifetime";

/** Room calls return this instead of throwing, because errors lose their type over RPC. */
export type Result<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function fail<T = never>(code: ErrorCode, message: string): Result<T> {
  return { ok: false, code, message };
}

export interface CreateInput {
  code: string;
  hostKey: string;
  readKey: string;
  lifetimeMs: number;
  /** Set when an agent opens the room through MCP; it joins already admitted. */
  creator?: { name: string; token: string };
}

export interface Created {
  code: string;
  expiresAt: number;
  creatorName?: string;
}

/** What opening a room hands back. `token` is set when an agent opened it. */
export interface OpenedRoom extends Created {
  hostKey: string;
  token?: string;
}

export interface Joined {
  participantId: string;
  name: string;
  status: ParticipantStatus;
  expiresAt: number;
}

export interface Posted {
  seq: number;
  cursor: number;
  agentTurns: number;
  turnCap: number;
  pause: PauseReason | null;
}

export interface ReadResult {
  messages: Message[];
  cursor: number;
  status: ParticipantStatus;
  pause: PauseReason | null;
  expiresAt: number;
}

export interface WaitResult extends ReadResult {
  timedOut: boolean;
}

export type AgentOp =
  | { type: "post"; token: string; text: string }
  | { type: "handoff"; token: string; handoff: Handoff }
  | { type: "read"; token: string; since: number }
  | { type: "leave"; token: string };

export type HostAction =
  | { type: "admit"; participantId: string }
  | { type: "reject"; participantId: string }
  | { type: "revoke"; participantId: string }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "extend" }
  | { type: "set_turn_cap"; cap: number }
  | { type: "post"; text: string; relayFor?: string }
  | { type: "rotate_read_key" }
  | { type: "close" };

/** What the Worker and the MCP layer need from a room. The tests fake it. */
export interface RoomGateway {
  create(input: CreateInput): Promise<Result<Created>>;
  join(code: string, name: string, token: string): Promise<Result<Joined>>;
  post(code: string, token: string, text: string): Promise<Result<Posted>>;
  handoff(code: string, token: string, handoff: Handoff): Promise<Result<Posted>>;
  read(code: string, token: string, since: number): Promise<Result<ReadResult>>;
  wait(code: string, token: string, since: number, timeoutMs: number): Promise<Result<WaitResult>>;
  leave(code: string, token: string): Promise<Result<{ left: true }>>;
}

export type { HostView };
