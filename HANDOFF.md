# Handoff — google-antigravity-cli 0.5.2

State: `npm test` (265 cases in 24 files), `npm run typecheck`,
`npm run build` and `npm audit --omit=dev` all pass against the OpenClaw
2026.12.10 SDK. Verified against **agy 1.5.30** on Linux.

## How 0.5.0 was verified

Unit and subprocess tests cover every module. In addition, the built `dist/`
was driven against the real agy 1.5.30 the way OpenClaw drives it (argv through
`dist/agy-strip-wrapper.js`, output through the backend's `parseJsonlEvent`):

| Check | Result |
| --- | --- |
| Fresh turn with `--openclaw-system-prompt-file` and a stdio MCP server in the settings file | agy followed the system prompt and called the tool on the `openclaw` server; the private run directory was gone afterwards |
| Resumed turn (`--conversation <id>`) with marked `Conversation info` and `Recent chat history` blocks | History block not seen by agy, earlier turn remembered, system prompt still applied |
| Usage of that resumed turn | agy's result said `input 24151 / cache_read 8637` (sum over the conversation); the parser reported the last call, `input 11221 / cacheRead 0 / output 98` |
| `/antigravity reset <id>`, then resume that conversation | agy: `conversation "<id>" not found`, exit 1. Parsed as `Antigravity conversation not found (session expired): …`, `classifyFailoverReason` → `session_expired`, `classifyErrorCode` → `agy_conversation_not_found` |
| Restricted run, cap `openClaw: ["lookup_code"]`, loopback HTTP MCP server with two tools | Allowed tool reached the server with the capture key; the other one failed with `tool call denied by pre-tool hook: OpenClaw exact tool cap`; shell unavailable; no conversation id in the output; throwaway conversation and private directory gone afterwards |
| Provider usage hooks and `/antigravity usage` | `{"label":"Week","groupLabel":"Gemini Models","usedPercent":20.5,"resetAt":…}` in 2.6 s, second call from cache; command printed `Gemini Models (weekly): 79% remaining, resets 2026-12-19T14:34:34.000Z` |
| `describeImage` on a PNG containing text | Correct text, no `--dangerously-skip-permissions`, no conversation left behind |
| `getLiveAntigravityModels` + effort clamp | `gemini-4-hydrogen` with `low…xhigh`; slider `max` → `xhigh`, `off` → `low` |
| Session catalog on a real conversation | List with search, transcript paged 3 items at a time back to the first user turn |

**Not verified inside a live OpenClaw gateway:** that OpenClaw retries a turn
in a fresh conversation after the `session_expired` error and seeds it with
history (`reseedFromRawTranscriptWhenUncompacted`), that `/usage` shows the new
usage provider, the `continuity` check in the catch-up hook, and restricted
runs as OpenClaw itself launches them. All four follow OpenClaw 2026.12 source
and SDK types.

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
  are `none|low|medium|high|xhigh|max`. Claude and GPT-OSS reject `--effort`.
  A collapsed Gemini id runs without `--effort` too (agy picks a default); the
  plugin always sends it so the thinking slider decides.
- stream-json events: `init` (`conversation_id`), `step_update` (`step_index`,
  `state` `ACTIVE|DONE|ERROR`, `step_type` `user_input|agent_response|tool`,
  `text_delta`, `tool_name`, `tool_info.parameters|output|error.message`, and
  per-call `usage` on finished `agent_response` steps), `result` (`status`,
  `response`, `error`, `finished_reason`, `denied_actions`, `usage`). No
  thinking text was emitted, even at `--effort high`; the binary knows a
  `thought_delta` field, which the parser accepts.
- `usage` is `input_tokens` (uncached), `output_tokens` (thinking included),
  `thinking_tokens`, `cache_read_tokens`, `total_tokens` (input + output). In
  the `result` event it is summed over all model calls of the conversation.
- MCP calls appear as tool `call_mcp_tool` with parameters
  `{ ServerName, ToolName, Arguments }` (`Arguments` is an object). Native
  tools seen: `run_command { CommandLine }`, `read_file { Path }`,
  `write_file { Path }`, `edit_file { Path }`. `src/agy-tool-calls.ts` maps
  them to OpenClaw's names (`mcp__<server>__<tool>`, `Bash`, `Read`, …).
- Resuming a conversation whose SQLite is missing fails:
  `{"status":"ERROR","error":"conversation \"<id>\" not found"}`, exit 1.
- `--disable-slash-commands` stops a leading `/word` in `--print` from being
  expanded.
- `--settings '<json>'` applies settings for one session only. Permission
  rules: `read_file(/dir/*)`, `command(npm test)`, `mcp(server/tool)`.
- Headless permission denials end with `status: SUCCESS`, an empty
  `response`, and `denied_actions: [{action, display_name}]`; stderr gets a
  `jetski: no output produced …` line. Without
  `--dangerously-skip-permissions` this includes every MCP call (`action:
  "mcp"`) that no rule allows.
- Hard failures print `AGY_ERROR: {json}` on stderr and exit 3. A print
  timeout exits 3 as well, puts an `ERROR` result with `finished_reason:
  "print_timeout"` on stdout, and prints `[agy] print timeout …` plus
  `AGY_ERROR: {"short_error":…,"status":"DEADLINE_EXCEEDED","reason":"print_timeout"}`.
- `agy usage --output-format json` returns
  `command.data.groups[].buckets[]` with `window`, `remaining_fraction` and
  `reset_time`.
- `agy conversations clean --yes <id>` deletes exactly that conversation.
  `agy conversations compact` skips conversations touched in the last 10
  minutes and only shrinks idle ones.
- A fresh conversation is about 480 KB on disk.
- Prompt caching works across turns of one conversation, but only while the
  `--add-dir` path and the rule files stay byte-identical; a changed path or
  any changed rule byte drops the cached share to 0. A changed MCP config
  (for example a new bearer token) does not. agy's own instructions and tools
  are about 10,800 input tokens per model call.
- When signed out (or, on macOS, when the keychain is locked, as in an SSH
  session) `agy --help` shows a reduced flag set and `agy models` says "Please
  sign in". Run `agy --print "say ok"` before concluding a flag is missing.

## OpenClaw facts this code relies on (2026.12)

- `canTransportSystemPrompt` is true once `systemPromptFileArg` is set; only
  then does OpenClaw resolve workspace bootstrap files into the system prompt,
  and only then does a changed system prompt keep the session (otherwise
  `reuse-with-drift` becomes `invalidate`). `buildCliArgs` appends
  `<systemPromptFileArg> <path>` after the model flag; the file lives until
  the run ends.
- The `gemini-system-settings` bundle-MCP mode writes the loopback server with
  the token resolved into `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. The capture
  attempt rewrites that file after `prepareExecution`, so the wrapper reads it.
- A CLI result's `usage` becomes both `usage` and `lastCallUsage`; context
  occupancy is `input + cacheRead + cacheWrite (+ output)` of that value.
- The failover reason comes from the error text. `isCliSessionExpiredErrorMessage`
  needs `conversation not found` as adjacent words. A `session_expired` error
  clears the binding, and the same turn is retried fresh only when a history
  prompt exists, which on resumed turns requires
  `reseedFromRawTranscriptWhenUncompacted`. The provider's
  `classifyFailoverReason` is consulted for messages the generic rules do not
  classify.
- Without that flag a fresh CLI session only gets history when the chat has a
  compaction summary (or the caller passes an in-memory transcript), and a
  chat whose backend owns compaction is never compacted by OpenClaw.
- Usage discovery reads `contracts.usageProviders` from the manifest and calls
  `resolveUsageAuth` then `fetchUsageSnapshot`, with a 5 s budget per provider.
- CLI tool events are rendered from name and arguments: `mcp__openclaw__<tool>`
  is matched with its loopback request and shown under the tool's name;
  other names are native tools, with display specs for `bash`/`read`/
  `write`/`edit` and generic detail keys (`command`, `path`, `url`, `query`, …)
  for the rest. A native name also runs the `after_tool_call` hook.
- `before_prompt_build` events carry `continuity: { state, history }`.
- Session catalog `read` returns items newest first and continues with
  `nextCursor` (base64url of `{"offset":N}`).
- `agents.defaults.cliBackends` was retired in 2026.7; core applies no user
  overrides to a registered backend's config.
- Typed hooks that read the conversation are blocked for non-bundled plugins
  unless `plugins.entries.<id>.hooks.allowConversationAccess` is true or an
  approved install declared `contracts.conversationAccess`.
- OpenClaw already omits `Conversation context …`, `Chat history since last
  reply` and `Recent chat history` for resumable room events
  (`RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES`).
- `modulePreparationMs` at gateway start (20–45 s) is the host capturing the
  source of every non-bundled plugin at once: on 2026-12-12 six such plugins
  reported 18–22 s each in the same start, and this plugin's own load and
  register step finished within 60 ms of the previous plugin's.

## Deploying to a gateway that loads the plugin from a path

```bash
npm ci --ignore-scripts && npm run build
rsync -a --delete dist openclaw.plugin.json package.json README.md <plugin-dir>/
```

Then set `plugins.entries.google-antigravity-cli.hooks.allowConversationAccess`
to `true`, restart the gateway, and refresh the model snapshot with
`openclaw models auth login --provider google-antigravity-cli`.
