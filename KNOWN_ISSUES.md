# Known issues

## Open

- **The `/models` picker lists the config snapshot, not the live catalog.**
  OpenClaw's picker needs `models.providers.google-antigravity-cli.models` to
  be non-empty and lists those rows. The live `agy models` catalog feeds model
  resolution and the unified catalog, but the snapshot only changes when the
  setup wizard runs again (`openclaw models auth login --provider
  google-antigravity-cli`) or the config is edited.
- **The per-run MCP token sits in a file for the duration of a turn.** It is in
  a `0700` directory owned by the gateway user and removed when the turn ends,
  so only that user's processes can read it, the same boundary as the token in
  OpenClaw's own settings file. agy's model can read it too, but it can already
  call those tools.
- **Restricted (exact-cap) runs were not re-verified against a live gateway**
  in the 0.4.0 pass. Their argv, agent file and redaction are covered by unit
  and subprocess tests.
- `userDataDir` only changes where the plugin reads agy's data (session
  catalog, tools, `/antigravity`). agy has no setting to move its store.
- Transcript reads load the whole `history.jsonl` and every step row
  synchronously.

## Fixed in 0.4.0

From the 2026-11-30 source audit:

- Image description ran agy with every tool auto-approved. It now runs with a
  read-only `--settings` rule scoped to the image's private directory, an
  abort signal, and bounded output buffers, and deletes its conversation.
- The loopback bearer was merged into `~/.gemini/config/mcp_config.json` for
  each turn, where any other agy process of the user could use it, and a file
  `JSON.parse` could not read was overwritten. The MCP server now goes into a
  private per-run directory loaded with `--add-dir`; the user's file is only
  touched to remove leftovers from older versions, and only when it is strict
  JSON.
- Tool-cap enforcement depended on one environment variable. The backend now
  also passes an argv marker, and the wrapper refuses to run when the marker
  arrives without the cap.
- `antigravity_conversations_list` and `antigravity_conversation_read` were
  open to every sender. All three tools are now owner-only.
- The prompt stripper deleted any line starting with `Active goal:` and could
  be truncated by an unclosed code fence. It now removes only marked history
  blocks, only on resumed turns, and an unclosed fence ends at the next blank
  line.
- The restricted-run prompt hard-coded the upstream author's persona.
- Workspace instructions were tracked per agent and workspace, not per
  session. They now come from OpenClaw's own system prompt on every turn.
- The 2 MB resume guard discarded context while logging that it was re-seeded.
  It is off by default and its log message is accurate.
- `captureSessionId` was dead code. It is gone; restricted runs remove the
  conversation id from their output instead, so the chat is not bound to their
  throwaway conversation.
- `which agy` ran on every auth resolution; it is cached for a minute.

Found while testing against agy 1.5.30:

- `-xhigh` model rows were listed as separate models and the slider could not
  reach `xhigh`/`max`.
- The fallback catalog, default model and aliases pointed at models agy no
  longer serves (Gemini 3.x).
- OpenClaw's system prompt never reached agy, and OpenClaw dropped the agy
  session whenever that prompt changed.
- A headless permission denial ended the turn with an empty reply.
- A chat message starting with `/` could be expanded as an agy slash command.
- Plugins loaded from a local path need
  `plugins.entries.google-antigravity-cli.hooks.allowConversationAccess: true`
  for the catch-up hook; without it OpenClaw blocks the hook (documented in
  the README; the manifest now declares `contracts.conversationAccess`).
