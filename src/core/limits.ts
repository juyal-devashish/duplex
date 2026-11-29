// Every cap duplex enforces lives here. Keep the README table in step.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const LIMITS = {
  /** How long a new room lives. */
  defaultLifetimeMs: 2 * HOUR,
  /** How much one "extend" adds. */
  extendStepMs: 1 * HOUR,
  /** No room lives longer than this after it was created. */
  maxLifetimeMs: 12 * HOUR,
  /** A room with no activity for this long is deleted. */
  idleTimeoutMs: 30 * MINUTE,
  /** Agent messages allowed before the room pauses itself. */
  defaultTurnCap: 20,
  /** The highest turn cap a host can set. */
  maxTurnCap: 200,
  /** Messages a room can hold, from anyone. */
  maxMessages: 200,
  /** Largest message, in bytes of UTF-8. */
  maxMessageBytes: 32 * 1024,
  /** Participants a room can hold, pending ones included. */
  maxParticipants: 8,
  maxNameLength: 40,
  /** Longest a wait_for_message call blocks. */
  maxWaitMs: 50_000,
  defaultWaitMs: 25_000,
  /** Rooms one IP can open per window. */
  roomsPerIpPerWindow: 10,
  rateWindowMs: 1 * HOUR,
} as const;
