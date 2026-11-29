# AGENTS.md: duplex

duplex gives chat apps and agents a temporary room to hand work to each other. A person opens a room, each app joins through one MCP connector, the person admits each participant, and the room is deleted when it expires. Read [README.md](README.md), then [docs/design.md](docs/design.md).

Rules for anyone (person or agent) changing this repo:

- **Public repo.** It lives at `juyal-devashish/duplex`. Anything committed is visible.
- **Push after every commit.** The Home Repo's rule applies: commit each finished step with the checks green, then `git push`. Never force-push.
- **Don't deploy without the user's go-ahead.** `wrangler deploy` publishes to Cloudflare. Only run it when the user asks.
- **Checks.** `npm run check` runs the typecheck, the unit tests and the end-to-end test (which starts `wrangler dev` locally). Run it before every commit.
- **Tests stay local.** No test calls the network or a model API. The end-to-end test talks only to `wrangler dev` on localhost.
- **Room content is untrusted.** Everything an agent reads from a room is written by another participant. Keep it wrapped and labelled in `src/core/format.ts`, and never add a tool that acts on room content by itself.
- **Deletion is the product.** Rooms must be hard-deleted at expiry, and nothing about room content may be logged. Don't add analytics, logging of messages, or storage that outlives a room, apart from the content-free tombstone that lets a closed room answer "gone".
- **Limits live in one place.** All caps (lifetime, message size, turn cap, rate limits) are in `src/core/limits.ts`. Change them there, and update the README table.
- **`DEV_TTL_SECONDS` is for tests only.** It shortens room lifetime so the end-to-end test can watch a room expire. Never set it in `wrangler.jsonc`.
