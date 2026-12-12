# Handoff — google-antigravity-cli 0.4.0

State: `npm test` (256 tests), `npm run typecheck`, `npm run build` all pass
against the OpenClaw 2026.12.10 SDK. Verified against **agy 1.5.30** on Linux.

## How 0.4.0 was verified

Unit and subprocess tests cover every module. In addition, the built
`dist/` was driven against the real agy 1.5.30 the way OpenClaw drives it:

| Check | Result |
| --- | --- |
| Fresh turn through `dist/agy-strip-wrapper.js` with `--openclaw-system-prompt-file` and an MCP settings file | agy followed the system prompt and called the tool on the `openclaw` MCP server; the private run directory was gone afterwards |
| Resumed turn (`--conversation <id>`) with marked `Conversation info` and `Recent chat history` blocks | History block absent from agy's conversation store, sender kept, earlier turn remembered |
| `describeImage` on a PNG containing text | Correct description with no `--dangerously-skip-permissions`; no conversation left behind |
| Same scoped `--settings` rule, prompt asking for a shell command | agy denied `command` (`denied_actions`), no file created |
| `getLiveAntigravityModels` + effort resolution | `gemini-4-hydrogen` with `low…xhigh`; slider `max` → `xhigh`, `off` → `low` |

**Not yet verified inside a live OpenClaw gateway.** In particular: that
OpenClaw passes `--openclaw-system-prompt-file` with the bootstrap files in it,
and restricted (exact-cap) runs end to end.

## agy facts this code relies on (1.5.30)

Check these first when a new agy release breaks something.

- `--add-dir <dir>` loads `<dir>/.agents/mcp_config.json` and
  `<dir>/.agents/rules/*.md` (`trigger: always_on`) on top of the user's
  config. Rule files are capped at 24 KB each. A session resumed with a
  different `--add-dir` keeps working.
- agy has no system-prompt flag. A custom `--agent` can carry one, but a
  custom main agent without an explicit `tools` list only gets a small
  read-only tool set, which is why unrestricted runs use rules instead.
- `ANTIGRAVITY_USER_DATA_DIR` and `GEMINI_HOME` do not move agy's own store.
- `agy models` prints one tab-separated row per Gemini effort level; levels
  are `none|low|medium|high|xhigh|max`. Collapsed ids need `--effort`;
  Claude and GPT-OSS reject it.
- `--disable-slash-commands` stops a leading `/word` in `--print` from being
  expanded.
- `--settings '<json>'` applies settings for one session only, e.g.
  `{"permissions":{"allow":["read_file(/dir/*)"]}}`.
- Headless permission denials end with `status: SUCCESS`, an empty
  `response`, and `denied_actions: [{action, display_name}]`; stderr gets a
  `jetski: no output produced …` line.
- Hard failures print `AGY_ERROR: {json}` on stderr and exit 3. Print
  timeouts print `[agy] print timeout …` and exit 0 with partial output.
- `agy conversations clean --yes <id>` deletes exactly that conversation.
  `agy conversations compact` skips conversations touched in the last 10
  minutes and only shrinks idle ones.
- A fresh conversation is about 480 KB on disk.
- When signed out (or, on macOS, when the keychain is locked, as in an SSH
  session) `agy --help` shows a reduced flag set and `agy models` says "Please
  sign in". Run `agy --print "say ok"` before concluding a flag is missing.

## OpenClaw facts this code relies on (2026.12.10)

- `canTransportSystemPrompt` is true once `systemPromptFileArg` is set; only
  then does OpenClaw resolve workspace bootstrap files into the system prompt,
  and only then does a changed system prompt keep the session (otherwise
  `reuse-with-drift` becomes `invalidate`). `buildCliArgs` appends
  `<systemPromptFileArg> <path>` after the model flag; the file lives until
  the run ends.
- The `gemini-system-settings` bundle-MCP mode writes the loopback server with
  the token resolved into `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. The capture
  attempt rewrites that file after `prepareExecution`, so the wrapper reads it.
- `CliBackendPreparedExecution` has no `captureSessionId`; the session id
  comes from the `init`/`result` events' `conversation_id`.
- Typed hooks that read the conversation are blocked for non-bundled plugins
  unless `plugins.entries.<id>.hooks.allowConversationAccess` is true or an
  approved install declared `contracts.conversationAccess`.
- OpenClaw already omits `Conversation context …`, `Chat history since last
  reply` and `Recent chat history` for resumable room events
  (`RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES`).

## Deploying to a gateway that loads the plugin from a path

```bash
npm ci --ignore-scripts && npm run build
rsync -a --delete dist openclaw.plugin.json package.json README.md <plugin-dir>/
```

Then set `plugins.entries.google-antigravity-cli.hooks.allowConversationAccess`
to `true`, restart the gateway, and refresh the model snapshot with
`openclaw models auth login --provider google-antigravity-cli`.
