# Known issues

Open findings from the 2026-11-30 source audit. No sabotage or backdoor was found.
Items are ordered by severity; none of them is fixed yet.

Most of this code is upstream's; these apply to the fork as deployed.

## Security
- **Image description runs `agy` with all tools auto-approved** (`src/media-understanding.ts`, `--dangerously-skip-permissions`), ignoring `permissionMode`. Text inside an inbound image could drive shell and file tools as the gateway user.
- **The loopback bearer is written to `~/.gemini/config/mcp_config.json` for each turn** when `exposeOpenClawTools` is true. Any other `agy` started by the same user in that window gets OpenClaw's tools.
- **A malformed `mcp_config.json` is overwritten.** `readJson` returns `{}` on parse errors and the result is written back, wiping the user's own MCP servers.
- **Tool-cap enforcement depends on one environment variable** reaching the wrapper; if it is ever filtered, the run is unrestricted.
- **`antigravity_conversations_list` and `antigravity_conversation_read` are open to every agent and sender.**
- **The prompt stripper can be steered by message content** (`src/prompt-strip.ts`): `Active goal: ` lines are deleted without a marker, and an unclosed code fence truncates the rest of the prompt.
- `src/exact-tools.ts` hard-codes "You are Morrow" (upstream author's persona) in the restricted-run prompt.

## Bugs
- **Workspace instructions are tracked per agent+workspace, not per session** (`src/workspace-bootstrap.ts`). A second session in the same workspace can start with no `AGENTS.md`/`SOUL.md`.
- **The 2 MB resume guard silently discards all context** (`src/backend.ts`). The log says recent turns are re-seeded; they are not.
- **`captureSessionId` appears to be dead code**; the core has no such field, so restricted-run conversations can be bound as the session.
- `userDataDir` config is honoured only by the session catalog.
- `describeImage` has no abort signal and unbounded output buffers.

## Efficiency
- Transcript reads load the whole `history.jsonl` and every step row synchronously.
- `which agy` runs on every auth resolution; `agy --version` on every restricted turn.

## Dependencies
- Remaining advisories are inside the dev-only `openclaw` package (types for the build); nothing from it is loaded at runtime.
