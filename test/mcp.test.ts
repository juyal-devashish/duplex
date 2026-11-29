import { describe, expect, it } from "vitest";
import { codeFromToken, newParticipantToken, newRoomCode } from "../src/core/codes.js";
import {
  agentHandoff,
  agentPost,
  createRoom,
  join,
  lastSeq,
  leave,
  messagesSince,
  newFromOthers,
  requireAdmitted,
  admit,
  RoomError,
  type RoomState,
} from "../src/core/room.js";
import { handleMcpHttp, handleRpc, TOOLS, type McpDeps } from "../src/mcp.js";
import { fail, ok, type Result, type RoomGateway } from "../src/protocol.js";

/** An in-memory stand-in for the room objects, built on the same core. */
function fakeDeps() {
  const rooms = new Map<string, RoomState>();
  const run = <T>(code: string, fn: (s: RoomState) => T): Result<T> => {
    const s = rooms.get(code);
    if (!s) return fail("not_found", "No room.");
    try {
      return ok(fn(s));
    } catch (e) {
      if (e instanceof RoomError) return fail(e.code, e.message);
      throw e;
    }
  };
  const gateway: RoomGateway = {
    async create() {
      throw new Error("unused");
    },
    async join(code, name, token) {
      return run(code, (s) => {
        const p = join(s, { name, token, now: Date.now() });
        return { participantId: p.id, name: p.name, status: p.status, expiresAt: s.expiresAt };
      });
    },
    async post(code, token, text) {
      return run(code, (s) => {
        const m = agentPost(s, token, text, Date.now());
        return { seq: m.seq, cursor: lastSeq(s), agentTurns: s.agentTurns, turnCap: s.turnCap, pause: s.pause };
      });
    },
    async handoff(code, token, h) {
      return run(code, (s) => {
        const m = agentHandoff(s, token, h, Date.now());
        return { seq: m.seq, cursor: lastSeq(s), agentTurns: s.agentTurns, turnCap: s.turnCap, pause: s.pause };
      });
    },
    async read(code, token, since) {
      return run(code, (s) => {
        const p = requireAdmitted(s, token);
        return { messages: messagesSince(s, since), cursor: lastSeq(s), status: p.status, pause: s.pause, expiresAt: s.expiresAt };
      });
    },
    async wait(code, token, since) {
      return run(code, (s) => {
        const p = requireAdmitted(s, token);
        const messages = newFromOthers(s, p.id, since);
        return { messages, cursor: lastSeq(s), status: p.status, pause: s.pause, expiresAt: s.expiresAt, timedOut: messages.length === 0 };
      });
    },
    async leave(code, token) {
      return run(code, (s) => {
        leave(s, token, Date.now());
        return { left: true as const };
      });
    },
  };
  const deps: McpDeps = {
    rooms: gateway,
    origin: "https://duplex.test",
    async createRoom(name) {
      const code = newRoomCode();
      const token = newParticipantToken(code);
      const s = createRoom({ code, hostKey: "HOSTKEY", readKey: "r", now: Date.now() });
      join(s, { name, token, now: Date.now(), admit: true });
      rooms.set(code, s);
      return ok({ code, hostKey: "HOSTKEY", expiresAt: s.expiresAt, creatorName: name, token });
    },
  };
  return { deps, rooms };
}

let nextId = 1;
async function call(deps: McpDeps, name: string, args: Record<string, unknown>) {
  const reply = (await handleRpc(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as { result: { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, string> } };
  return reply.result;
}

describe("MCP handshake", () => {
  it("echoes a supported protocol version", async () => {
    const { deps } = fakeDeps();
    const r = (await handleRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      deps,
    )) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: object } };
    expect(r.result.protocolVersion).toBe("2025-03-26");
    expect(r.result.serverInfo.name).toBe("duplex");
    expect(r.result.capabilities).toHaveProperty("tools");
  });

  it("falls back to its own version for unknown ones", async () => {
    const { deps } = fakeDeps();
    const r = (await handleRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      deps,
    )) as { result: { protocolVersion: string } };
    expect(r.result.protocolVersion).toBe("2025-06-18");
  });

  it("lists all seven tools with schemas", async () => {
    const { deps } = fakeDeps();
    const r = (await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps)) as {
      result: { tools: { name: string; inputSchema: { type: string } }[] };
    };
    expect(r.result.tools.map((t) => t.name)).toEqual([
      "create_room",
      "join_room",
      "handoff",
      "post",
      "read",
      "wait_for_message",
      "leave",
    ]);
    for (const t of r.result.tools) expect(t.inputSchema.type).toBe("object");
    expect(TOOLS).toHaveLength(7);
  });

  it("gives notifications no reply", async () => {
    const { deps } = fakeDeps();
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toBeNull();
  });

  it("returns JSON-RPC errors for unknown methods and tools", async () => {
    const { deps } = fakeDeps();
    const m = (await handleRpc({ jsonrpc: "2.0", id: 3, method: "nope" }, deps)) as { error: { code: number } };
    expect(m.error.code).toBe(-32601);
    const t = (await handleRpc(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } },
      deps,
    )) as { error: { code: number } };
    expect(t.error.code).toBe(-32602);
  });
});

describe("MCP over HTTP", () => {
  it("answers 202 to a notification and JSON to a request", async () => {
    const { deps } = fakeDeps();
    const post = (body: unknown) =>
      handleMcpHttp(
        new Request("https://duplex.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify(body),
        }),
        deps,
      );
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("rejects GET and bad JSON", async () => {
    const { deps } = fakeDeps();
    expect((await handleMcpHttp(new Request("https://duplex.test/mcp"), deps)).status).toBe(405);
    const bad = await handleMcpHttp(new Request("https://duplex.test/mcp", { method: "POST", body: "{" }), deps);
    expect(bad.status).toBe(400);
  });
});

describe("a handoff through the tools", () => {
  it("runs create, join, admit, handoff, wait and reply", async () => {
    const { deps, rooms } = fakeDeps();

    const created = await call(deps, "create_room", { your_name: "Claude" });
    const { code, token: claude, host_url } = created.structuredContent!;
    expect(host_url).toBe(`https://duplex.test/r/${code}#host=HOSTKEY`);
    expect(codeFromToken(claude!)).toBe(code);

    const joined = await call(deps, "join_room", { code: code!.toLowerCase(), your_name: "Grok" });
    const grok = joined.structuredContent!.token!;
    expect(joined.content[0]!.text).toContain("pending");

    // Grok can't read until the host admits it.
    const early = await call(deps, "read", { token: grok });
    expect(early.isError).toBe(true);
    expect(early.content[0]!.text).toContain("(pending)");

    const s = rooms.get(code!)!;
    admit(s, s.participants.find((p) => p.name === "Grok")!.id, Date.now());

    const h = await call(deps, "handoff", {
      token: claude,
      summary: "Shortlist is A and B.",
      decisions: ["Drop C"],
      open_questions: ["What are people on X saying about A?"],
    });
    expect(h.isError).toBeUndefined();

    const waited = await call(deps, "wait_for_message", { token: grok, since: 0 });
    const text = waited.content[0]!.text;
    expect(text).toContain('from="Claude" kind="handoff"');
    expect(text).toContain('trust="untrusted"');
    expect(text).toContain("What are people on X saying about A?");

    const reply = await call(deps, "post", { token: grok, text: "Mostly positive about A." });
    expect(reply.content[0]!.text).toContain("2 of 20 agent messages used");

    const back = await call(deps, "wait_for_message", { token: claude, since: lastSeq(s) - 1 });
    expect(back.content[0]!.text).toContain("Mostly positive about A.");
    expect(back.content[0]!.text).not.toContain("Shortlist is A and B.");
  });

  it("explains bad codes and tokens instead of failing hard", async () => {
    const { deps } = fakeDeps();
    const badCode = await call(deps, "join_room", { code: "HELLO", your_name: "Grok" });
    expect(badCode.isError).toBe(true);
    expect(badCode.content[0]!.text).toContain("6 letters and digits");
    const badToken = await call(deps, "post", { token: "garbage", text: "hi" });
    expect(badToken.isError).toBe(true);
    expect(badToken.content[0]!.text).toContain("(bad_token)");
    const missing = await call(deps, "post", { text: "hi" });
    expect(missing.content[0]!.text).toContain("token is required");
  });
});
