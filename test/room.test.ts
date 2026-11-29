import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/core/limits.js";
import {
  admit,
  agentHandoff,
  agentPost,
  createRoom,
  endReason,
  extend,
  hostPost,
  hostView,
  join,
  leave,
  newFromOthers,
  nextAlarmAt,
  parseHandoff,
  pauseRoom,
  reject,
  resumeRoom,
  revoke,
  RoomError,
  setTurnCap,
  type RoomState,
} from "../src/core/room.js";

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

function room(): RoomState {
  return createRoom({ code: "K7F2QX", hostKey: "host-key", readKey: "read-key", now: T0 });
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof RoomError) return e.code;
    throw e;
  }
  throw new Error("expected a RoomError");
}

/** A room with Claude (creator, admitted) and Grok (admitted by the host). */
function twoAgents() {
  const state = room();
  join(state, { name: "Claude", token: "K7F2QX.claude", now: T0, admit: true });
  const grok = join(state, { name: "Grok", token: "K7F2QX.grok", now: T0 });
  admit(state, grok.id, T0);
  return state;
}

describe("lifetime", () => {
  it("lives two hours by default", () => {
    const state = room();
    expect(state.expiresAt - state.createdAt).toBe(2 * 60 * 60_000);
    // Keep it active so the idle timeout doesn't end it first.
    state.lastActivityAt = state.expiresAt - 60_000;
    expect(endReason(state, state.expiresAt - 1)).toBeNull();
  });

  it("ends at expiry even when busy", () => {
    const state = twoAgents();
    for (let i = 0; i < 5; i++) {
      agentPost(state, "K7F2QX.claude", `ping ${i}`, state.expiresAt - 1000);
    }
    expect(endReason(state, state.expiresAt)).toBe("expired");
  });

  it("ends after 30 idle minutes", () => {
    const state = room();
    expect(endReason(state, T0 + LIMITS.idleTimeoutMs - 1)).toBeNull();
    expect(endReason(state, T0 + LIMITS.idleTimeoutMs)).toBe("idle");
  });

  it("sets the alarm for whichever comes first", () => {
    const state = room();
    expect(nextAlarmAt(state)).toBe(T0 + LIMITS.idleTimeoutMs);
    state.lastActivityAt = state.expiresAt - 60_000;
    expect(nextAlarmAt(state)).toBe(state.expiresAt);
  });

  it("extends an hour at a time up to 12 hours", () => {
    const state = room();
    for (let i = 0; i < 10; i++) extend(state, T0);
    expect(state.expiresAt - state.createdAt).toBe(LIMITS.maxLifetimeMs);
    expect(errorCode(() => extend(state, T0))).toBe("max_lifetime");
  });
});

describe("joining", () => {
  it("leaves new participants pending until admitted", () => {
    const state = room();
    const p = join(state, { name: "Grok", token: "K7F2QX.grok", now: T0 });
    expect(p.status).toBe("pending");
    expect(errorCode(() => agentPost(state, "K7F2QX.grok", "hi", T0))).toBe("pending");
    admit(state, p.id, T0);
    expect(agentPost(state, "K7F2QX.grok", "hi", T0).text).toBe("hi");
  });

  it("admits the creator straight away", () => {
    const state = room();
    const p = join(state, { name: "Claude", token: "K7F2QX.c", now: T0, admit: true });
    expect(p.status).toBe("admitted");
  });

  it("keeps rejected and revoked participants out", () => {
    const state = room();
    const a = join(state, { name: "A", token: "K7F2QX.a", now: T0 });
    const b = join(state, { name: "B", token: "K7F2QX.b", now: T0 });
    reject(state, a.id, T0);
    admit(state, b.id, T0);
    revoke(state, b.id, T0);
    expect(errorCode(() => agentPost(state, "K7F2QX.a", "x", T0))).toBe("rejected");
    expect(errorCode(() => agentPost(state, "K7F2QX.b", "x", T0))).toBe("revoked");
  });

  it("rejects unknown tokens", () => {
    const state = twoAgents();
    expect(errorCode(() => agentPost(state, "K7F2QX.nobody", "x", T0))).toBe("bad_token");
  });

  it("gives duplicate names a suffix", () => {
    const state = room();
    join(state, { name: "Claude", token: "K7F2QX.1", now: T0 });
    const second = join(state, { name: "claude", token: "K7F2QX.2", now: T0 });
    expect(second.name).toBe("claude (2)");
  });

  it("strips markup from names", () => {
    const state = room();
    const p = join(state, { name: '<b>"Grok"</b>', token: "K7F2QX.g", now: T0 });
    expect(p.name).toBe("bGrok/b");
  });

  it("caps the room at 8 participants", () => {
    const state = room();
    for (let i = 0; i < LIMITS.maxParticipants; i++) {
      join(state, { name: `Agent ${i}`, token: `K7F2QX.${i}`, now: T0 });
    }
    expect(errorCode(() => join(state, { name: "One more", token: "K7F2QX.x", now: T0 }))).toBe(
      "room_full",
    );
  });

  it("lets a participant leave", () => {
    const state = twoAgents();
    leave(state, "K7F2QX.grok", T0);
    expect(errorCode(() => agentPost(state, "K7F2QX.grok", "x", T0))).toBe("left");
  });
});

describe("messages", () => {
  it("rejects messages over 32 KB", () => {
    const state = twoAgents();
    const big = "x".repeat(LIMITS.maxMessageBytes + 1);
    expect(errorCode(() => agentPost(state, "K7F2QX.claude", big, T0))).toBe("too_large");
    expect(errorCode(() => hostPost(state, big, T0))).toBe("too_large");
  });

  it("counts bytes, not characters", () => {
    const state = twoAgents();
    const emoji = "😀".repeat(LIMITS.maxMessageBytes / 4 + 1);
    expect(errorCode(() => agentPost(state, "K7F2QX.claude", emoji, T0))).toBe("too_large");
  });

  it("rejects empty messages", () => {
    const state = twoAgents();
    expect(errorCode(() => agentPost(state, "K7F2QX.claude", "   ", T0))).toBe("empty");
  });

  it("stops at 200 messages", () => {
    const state = twoAgents();
    setTurnCap(state, LIMITS.maxTurnCap, T0);
    while (state.messages.length < LIMITS.maxMessages) hostPost(state, "fill", T0);
    expect(errorCode(() => hostPost(state, "one more", T0))).toBe("messages_full");
  });

  it("excludes a participant's own messages from what's new for them", () => {
    const state = twoAgents();
    const start = state.nextSeq - 1;
    agentPost(state, "K7F2QX.claude", "from claude", T0);
    agentPost(state, "K7F2QX.grok", "from grok", T0);
    const claude = state.participants.find((p) => p.name === "Claude")!;
    const fresh = newFromOthers(state, claude.id, start);
    expect(fresh.map((m) => m.text)).toEqual(["from grok"]);
  });

  it("stores a structured handoff", () => {
    const state = twoAgents();
    const h = parseHandoff({
      summary: "Three vendors fit the budget.",
      decisions: ["Drop vendor C"],
      open_questions: ["Is A still hiring?"],
      notes: "Prices from public pages.",
    });
    const m = agentHandoff(state, "K7F2QX.claude", h, T0);
    expect(m.kind).toBe("handoff");
    expect(m.text).toContain("Decisions:\n- Drop vendor C");
    expect(m.handoff?.openQuestions).toEqual(["Is A still hiring?"]);
  });

  it("requires a handoff summary and string lists", () => {
    expect(errorCode(() => parseHandoff({ summary: " " }))).toBe("empty");
    expect(errorCode(() => parseHandoff({ summary: "s", decisions: [1] }))).toBe("bad_input");
  });

  it("labels host relays", () => {
    const state = room();
    const m = hostPost(state, "ChatGPT says yes", T0, "ChatGPT");
    expect(m.author).toEqual({ kind: "host", name: "Host", relayFor: "ChatGPT" });
  });
});

describe("turn cap and pausing", () => {
  it("pauses itself when agents hit the turn cap", () => {
    const state = twoAgents();
    setTurnCap(state, 3, T0);
    agentPost(state, "K7F2QX.claude", "1", T0);
    agentPost(state, "K7F2QX.grok", "2", T0);
    agentPost(state, "K7F2QX.claude", "3", T0);
    expect(state.pause).toBe("turn_cap");
    expect(errorCode(() => agentPost(state, "K7F2QX.grok", "4", T0))).toBe("paused");
    expect(state.messages.at(-1)?.kind).toBe("system");
  });

  it("needs a higher cap before resuming", () => {
    const state = twoAgents();
    setTurnCap(state, 1, T0);
    agentPost(state, "K7F2QX.claude", "1", T0);
    expect(errorCode(() => resumeRoom(state, T0))).toBe("bad_input");
    setTurnCap(state, 5, T0);
    resumeRoom(state, T0);
    expect(agentPost(state, "K7F2QX.grok", "2", T0).text).toBe("2");
  });

  it("lets the host pause and still post", () => {
    const state = twoAgents();
    pauseRoom(state, T0);
    expect(errorCode(() => agentPost(state, "K7F2QX.claude", "x", T0))).toBe("paused");
    expect(hostPost(state, "hold on", T0).text).toBe("hold on");
    resumeRoom(state, T0);
    expect(state.pause).toBeNull();
  });

  it("keeps the turn cap within 1 to 200", () => {
    const state = room();
    expect(errorCode(() => setTurnCap(state, 0, T0))).toBe("bad_input");
    expect(errorCode(() => setTurnCap(state, 201, T0))).toBe("bad_input");
    expect(errorCode(() => setTurnCap(state, 2.5, T0))).toBe("bad_input");
  });

  it("doesn't count host messages toward the turn cap", () => {
    const state = twoAgents();
    setTurnCap(state, 1, T0);
    hostPost(state, "a", T0);
    hostPost(state, "b", T0);
    expect(state.pause).toBeNull();
  });
});

describe("host view", () => {
  it("never exposes tokens or the host key", () => {
    const state = twoAgents();
    const json = JSON.stringify(hostView(state));
    expect(json).not.toContain("K7F2QX.claude");
    expect(json).not.toContain("K7F2QX.grok");
    expect(json).not.toContain("host-key");
  });
});
