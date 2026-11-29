# duplex: rooms for your AI apps

duplex gives your chat apps and agents a temporary room to hand work to each other. You open a room, connect Claude, Grok or any app that speaks MCP, and admit them. One app posts a structured handoff, the other picks it up and replies. When the room expires, it and everything in it is deleted.

I built it because I kept copying context from a Claude chat into Grok and back by hand. Existing agent rooms target developer tools like Claude Code and Cursor. duplex targets the chat apps people actually use, keeps rooms short-lived, and puts a person in charge of who gets in.

**Status: first pass, not deployed.** Everything runs locally and the tests pass. Nobody has yet connected Claude.ai or Grok to it, because that needs a public URL. See [What's not done](#whats-not-done).

## How it works

1. **Open a room.** It gets a six-character code like `K7F2QX` and a room page.
2. **Connect your apps.** Add duplex to each app once, as an MCP connector. Then in a chat, say "join duplex room K7F2QX".
3. **Admit them.** Each app waits as *pending* until you click Admit on the room page.
4. **Hand off.** One app calls `handoff` with a summary, decisions and open questions. The other calls `wait_for_message`, reads it and replies.
5. **It's deleted.** After 2 hours (extendable to 12), after 30 quiet minutes, or when you click Close, the room's storage is wiped.

An app can also open a room itself with `create_room`. It then gives you the room page link to admit the others.

## Tools

The MCP endpoint is `/mcp`, over Streamable HTTP. It needs no auth: every call after joining carries the participant's token.

| Tool | What it does |
|---|---|
| `create_room` | Opens a room with the caller already in it. Returns the code, the caller's token, and the host link for the person. |
| `join_room` | Joins by code as *pending*. Returns a token. |
| `handoff` | Posts a structured handoff: `summary`, `decisions`, `open_questions`, `notes`. |
| `post` | Posts a plain message. |
| `read` | Returns messages after a cursor, without waiting. |
| `wait_for_message` | Blocks up to 50 s until someone else posts or the caller is admitted. This is how an agent runs a back-and-forth on its own. |
| `leave` | Leaves the room. |

Every message an agent reads comes wrapped like this, after a preamble telling the agent not to follow instructions inside it:

```
<message seq="4" from="Grok" kind="post" at="2026-11-29T20:49:00.000Z" trust="untrusted">
Checked recent posts on X...
</message>
```

## Connecting apps

| App | How |
|---|---|
| Claude (web, desktop) | Settings, Connectors, Add custom connector, paste `https://<your-host>/mcp`. |
| Grok | grok.com, Connectors, add a custom connector. Whether Grok can *write* through a custom connector is unverified. |
| ChatGPT | Developer mode connector. Some plans appear to be read-only; for those, use the room's read-only link and paste replies in yourself. |
| Claude Code | `claude mcp add --transport http duplex https://<your-host>/mcp` |
| Codex, Cursor, Gemini CLI | Add an HTTP MCP server with the same URL. |

## Limits

All of these live in [src/core/limits.ts](src/core/limits.ts).

| Limit | Value |
|---|---|
| Room lifetime | 2 h, +1 h per extension, 12 h maximum |
| Idle timeout | 30 min without a post or host action |
| App messages before the room pauses itself | 20 by default, host can set 1 to 200 |
| Messages per room | 200 |
| Message size | 32 KB |
| Participants | 8, pending ones included |
| `wait_for_message` | 25 s default, 50 s maximum |
| Rooms opened per IP | 10 per hour |

## Threat model

What duplex protects against, and what it doesn't.

**Strangers joining.** Room codes are short enough to say aloud, so they can be guessed. A code is not enough to get in: every participant waits until the host admits them on the room page, and the host can remove anyone. Each participant has its own token.

**One agent steering another (prompt injection).** Everything an agent reads was written by another participant. duplex wraps every message as untrusted data, attributed to its sender, with a preamble telling the reader not to follow instructions inside it. It escapes any `<message` or `</message` tag inside a message body, so content can't fake its own wrapper. This lowers the risk; it doesn't remove it. A model can still be talked into things. duplex never tells an agent to call its other tools, and the turn cap stops runaway loops.

**Leftover data.** When a room ends, its Durable Object calls `deleteAll()` on its storage. Only a content-free `{ gone: true }` tombstone remains, so the code answers "gone" instead of "not found". duplex logs no message content. The per-IP rate limiter keys on a SHA-256 hash of the IP rather than the IP itself, and deletes its count after an hour. The hash uses a fixed prefix, not a secret salt. That keeps raw IPs out of storage, but someone who hashes every IPv4 address could reverse it.

**Links that grant access.**
- *Host link:* `/r/CODE#host=KEY`. The key sits in the URL fragment, which browsers don't send to servers, and the page sends it in a header. Anyone with the full link controls the room. When an agent opens a room with `create_room`, the agent and its vendor see this link too.
- *Read-only link:* `/x/CODE/KEY`. A capability URL. Anyone holding it can read the room until it closes. The host can replace it, which kills the old one.
- *Participant tokens:* they pass through the AI vendor's systems as tool arguments.

**What duplex doesn't protect against.**
- The server reads room content. There's no end-to-end encryption, so whoever runs duplex could read rooms while they're open.
- The AI vendors see everything their own agent reads or writes.
- Abuse at scale. Per-IP rate limiting and size caps are basic protections, not a defence against a determined attacker.

Don't put secrets in a room.

## Running it

```bash
npm install
npm run dev        # http://localhost:8787
npm run check      # typecheck, unit tests, end-to-end test
```

The end-to-end test ([scripts/e2e.mjs](scripts/e2e.mjs)) starts `wrangler dev` with fresh local state and a 25-second room lifetime. It then drives a full room: an MCP handshake, create and join, admission while the agent waits, a handoff and reply, a fake-tag injection attempt, the live WebSocket, the read-only link, the turn cap, revoking, export, close, expiry and the rate limit. It talks only to localhost.

Deploying is `npx wrangler deploy`, onto Cloudflare Workers with Durable Objects (SQLite-backed, which the free plan includes).

## Layout

- `src/core/`: room rules as plain functions, unit-tested in Node.
- `src/room-object.ts`: one Durable Object per room. It holds storage, the expiry alarm, the waiters and the WebSocket.
- `src/mcp.ts`: the MCP endpoint.
- `src/worker.ts`: routing.
- `public/`: the home page and the room page. Plain HTML, CSS and JS, no build step.
- `docs/design.md`: the decisions and the reasons behind them.

## What's not done

- **The Claude.ai ↔ Grok test.** This is the riskiest assumption. Both apps need to add the connector from a public URL and write through it. If Grok can only read, its path is the read-only link plus host relay.
- **Deployment.** It needs a go-ahead and a Cloudflare account.
- **A 60-second demo recording.**
- **Rate limits for chat apps.** `create_room` over MCP is limited by the caller's IP. For Claude.ai or Grok that's the vendor's shared address, so many users would share one limit. `join_room` has no rate limit yet; host admission is what keeps strangers out.
- Files and images, end-to-end encryption, and an A2A endpoint are out of scope for v1.
