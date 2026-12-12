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
- **Recovery from a missing agy conversation is not verified inside a live
  gateway.** The reworded error matches OpenClaw's session-expired rule (the
  regex is pinned in a test) and `reseedFromRawTranscriptWhenUncompacted` is
  the documented opt-in, but the fresh-session retry itself was only read in
  OpenClaw's source, not observed.
- **`stream: false` most likely loses session continuity.** agy's text output
  carries no conversation id, so OpenClaw has nothing to bind and every turn
  would start a new agy conversation. This follows from the code and was not
  tested; leave streaming on.
- **Turn totals are not reported.** OpenClaw takes one usage per CLI result and
  reads it as the last model call's (context occupancy), so that is what the
  plugin reports. The tokens of a turn's earlier tool round-trips are not
  counted anywhere.
- **`agy usage` is close to OpenClaw's 5 s usage budget.** It took about 3 s
  on a warm Linux laptop. If a call runs past the budget, that `/usage` shows a
  timeout for this provider; the answer is still cached for a minute when it
  arrives, so the next request is served from the cache.
- `userDataDir` only changes where the plugin reads agy's data. agy has no
  setting to move its store.

## Fixed in 0.5.2

- **agy's prompt cache never hit, so every turn paid for the whole
  conversation again.** agy reuses its cache between turns only when the
  `--add-dir` path and every rule file are byte-identical. Each run used a new
  random directory whose path was also written into a rule, so the cached
  share was always 0. Measured on agy 1.5.30 with a 51 KB system prompt:
  about 19,000 uncached input tokens on every turn before, about 2,300
  uncached plus 17,300 cached after. The directory is now derived from the
  working directory, MCP server names and system prompt, reused while they
  stay the same, and locked per run; only the MCP file with the run's bearer
  token changes, and it is removed when the run ends. Unused directories are
  pruned after a week.

## Fixed in 0.5.1

- **Tool lines showed no call.** agy's tool names and arguments (`call_mcp_tool
  { ServerName, ToolName, Arguments }`, `run_command { CommandLine }`,
  `read_file { Path }`, …) were passed through unchanged, so OpenClaw could
  not say what a call did: with verbose tool output only the result was
  visible, and OpenClaw's own tools were counted as unknown native tools
  instead of being matched with their loopback MCP request. They are now
  reported the way the Claude CLI reports them: `mcp__<server>__<tool>` with
  the tool's own arguments, `Bash`, `Read`, `Write`, `Edit`, and generic
  argument keys (`command`, `path`, `url`, `query`) for the rest.

## Fixed in 0.5.0

Found by running the built plugin against agy 1.5.30 and by reading OpenClaw
2026.12 source:

- **The context meter was inflated.** agy's result usage is the sum over every
  model call of the whole conversation; it was reported as the last call's.
  A two-tool turn showed about three times its real context, and the number
  kept growing with each turn. The last call's usage is reported now.
- **A missing agy conversation broke the chat for good.** agy 1.5.30 answers
  `conversation "<id>" not found` instead of starting over, and OpenClaw did
  not recognise that as an expired session. This is what `/antigravity reset`
  and `antigravity_reset_binding` ran into: the next turn failed, and so did
  every one after it.
- **A fresh agy conversation in an existing chat started without history**
  (first switch to agy, or after OpenClaw invalidated the binding), because
  OpenClaw never compacts a chat whose backend owns compaction and the raw
  transcript reseed is opt-in.
- **Restricted (exact-cap) runs could not call their tools.** Headless agy
  auto-denied every MCP call (`denied_actions: mcp`). They now carry a
  session-only allow rule for exactly the capped tools, and their throwaway
  conversation is deleted afterwards instead of piling up in agy's store.
- **Stripping a history block glued its neighbours together.** With sender
  metadata before the block and text after it, the two ended up on one line.
- **An `ERROR` result with a partial reply was parsed as a successful answer.**
  Only the wrapper's stderr check turned it back into an error.
- **Text deltas of any step type were treated as reply text**, and unverified
  field names (`reasoning_delta`, `thinking_delta`, `delta`) were read.
- **One caller's cancellation aborted `agy models` for everyone waiting on
  it**, and later callers' own cancellation was ignored.
- **`userDataDir` was ignored by the agent tools and `/antigravity`**, and
  overrode `ANTIGRAVITY_USER_DATA_DIR` for the session catalog, the opposite of
  what the documentation said.
- **Session catalog reads ignored cursors.** Transcripts longer than one page
  were cut off; lists were capped at 200 rows.
- Transcript reads loaded the whole `history.jsonl` and decoded every step.
  A 6,000-step, 16 MB conversation took about 110 ms per page on the event
  loop; the first page now takes about 2 ms.
- The plugin still read `agents.defaults.cliBackends`, which OpenClaw retired
  in 2026.7. Removed, together with a type shim nothing imported.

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
