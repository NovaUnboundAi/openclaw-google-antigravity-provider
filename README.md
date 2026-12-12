# Google Antigravity Provider for OpenClaw

An OpenClaw plugin that runs agent turns through a local, signed-in Google
Antigravity CLI (`agy`). It works with any account `agy` can sign in to, with
no Google AI Ultra plan, Gemini API key, or OpenClaw-side credential needed.
Tested against **agy 1.5.30** and **OpenClaw 2026.12.10**.

## How it compares to OpenClaw's built-in Google support

OpenClaw 2026.12 ships two Google paths of its own:

| | Needs | What you get |
| --- | --- | --- |
| `google` provider, "Sign in with Google (AI Ultra)" | A personal Google AI Ultra plan (pilot until 2027-01-09) | Gemini models over the API, from the plan's monthly allowance |
| `acpx` native agent `acp-antigravity/<model>` | `agy` 1.5+ signed in on the gateway host | agy over ACP; some fixed-choice prompts need an interactive client |
| **This plugin**, `google-antigravity-cli/<model>` | `agy` signed in on the gateway host | agy's own agent with your OpenClaw system prompt, OpenClaw tools, session catalog, image understanding, cross-provider catch-up, `/antigravity` command |

Both agy paths use agy's own sign-in and quota, so they work on whatever plan
the agy account has. They can be installed side by side.

## Features

- **Persistent conversations.** Each OpenClaw chat is bound to its own agy
  conversation and resumed with `agy --conversation <id>`, which keeps Google's
  prompt cache warm. When agy no longer has a conversation, OpenClaw starts a
  fresh one seeded with the chat's recent history (see
  [Sessions and recovery](#sessions-and-recovery)).
- **Your agent, not stock Antigravity.** OpenClaw's full system prompt,
  including the workspace bootstrap files (`AGENTS.md`, `SOUL.md`,
  `IDENTITY.md`, `USER.md`, `MEMORY.md`), reaches agy on every turn as
  always-on agy rules.
- **OpenClaw tools inside agy.** OpenClaw's loopback MCP server (message
  delivery, sessions, cron, …) is handed to agy for that run only, in a private
  directory. Your `~/.gemini/config/mcp_config.json` is never modified.
- **Live model catalog.** Models come from `agy models`, so the picker shows
  what your account can actually use. Gemini effort variants collapse to one
  row per family and OpenClaw's thinking slider picks the effort, including
  agy 1.5's `xhigh` and `max` where a family offers them.
- **Image input** for Gemini and Claude models, and a **media-understanding
  provider** that other OpenClaw features can use to describe images.
- **Cross-provider catch-up.** When a chat comes back to agy after turns on
  another provider, the turns agy missed are passed along.
- **Session catalog.** Past agy conversations appear in OpenClaw's sidebar and
  can be continued or copied into a session on any other model.
- **Quota in OpenClaw's usage surfaces.** The account's agy quota (from
  `agy usage`) shows up in `/usage` and status snapshots next to other
  providers.
- **Clear errors.** agy failures, print timeouts, and headless permission
  denials become error results instead of empty replies, and agy's own failure
  messages (missing conversation, account not eligible, not signed in, quota)
  are classified so OpenClaw can retry in a fresh conversation or fail over.
- **`/antigravity` command** to check quota, list models, and inspect or reset
  agy conversations from any chat.

## Setup

### 1. Install and sign in to `agy`

Install the CLI from
[antigravity.google/docs/cli/install](https://antigravity.google/docs/cli/install/),
then run `agy` once **as the OS user that runs the OpenClaw gateway** and
complete the Google sign-in. Check it works:

```bash
agy --print "say hello" --print-timeout 2m0s
agy models
```

On macOS agy keeps its sign-in in the login keychain. A plain SSH session
cannot read it and `agy models` reports "Please sign in" there even though the
gateway, running in your GUI session, is signed in.

### 2. Build and register the plugin

```bash
git clone https://github.com/NovaUnboundAi/openclaw-google-antigravity-provider.git
cd openclaw-google-antigravity-provider
npm ci --ignore-scripts && npm run build
```

Point OpenClaw at the checkout (or at a copy of it holding `dist/`,
`openclaw.plugin.json` and `package.json`) in `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "allow": ["google-antigravity-cli"],
    "load": { "paths": ["/absolute/path/to/openclaw-google-antigravity-provider"] },
    "entries": {
      "google-antigravity-cli": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {
          "printTimeout": "30m0s",
          "stream": true,
          "permissionMode": "skip",
          "exposeOpenClawTools": true
        }
      }
    }
  }
}
```

`hooks.allowConversationAccess` lets the cross-provider catch-up hook read the
chat. OpenClaw blocks that hook for plugins loaded from a local path unless
this is set, and logs `typed hook "before_prompt_build" blocked …` at startup.

Restart the gateway.

### 3. Add the provider

```bash
openclaw models auth login --provider google-antigravity-cli --agent main
```

Answer *yes* when asked to configure the local agy runtime. The wizard checks
that `agy` is on `PATH`, snapshots the current `agy models` list into
`models.providers.google-antigravity-cli`, routes
`google-antigravity-cli/*` through the CLI backend, and adds the models to
`agents.defaults.modelPolicy.allow` if you use an allowlist. OpenClaw stores
only a marker; agy keeps its own credentials.

The snapshot is what the `/models` picker lists. When Google changes the models
your account gets, run the wizard again, or edit the snapshot by hand.

### 4. Check it

- `openclaw models list --provider google-antigravity-cli` lists your models.
- In a chat on an agy model, ask "what is your name, and which OpenClaw tools
  can you call?". It should answer as your agent and name tools on the
  `openclaw` MCP server.
- `/antigravity usage` shows the account's remaining quota.

## Configuration reference

Everything lives under `plugins.entries.google-antigravity-cli.config`.
Changes reload the plugin.

| Key | Default | Meaning |
| --- | --- | --- |
| `printTimeout` | `"30m0s"` | Go duration for `agy --print-timeout`. Falls back to the model's `params.timeoutSeconds`, then `agents.defaults.timeoutSeconds`. |
| `stream` | `true` | Stream text, thinking and tool events (`--output-format stream-json`). `streaming` is an alias. |
| `permissionMode` | `"skip"` | How agy may use tools; see below. |
| `exposeOpenClawTools` | `true` | Give agy OpenClaw's tools through a per-run MCP config. |
| `maxResumeDbBytes` | `false` | Optional size cap on resumed conversations; see below. |
| `userDataDir` | `~/.gemini/antigravity-cli` | Where the plugin reads agy's conversation store (session catalog, agent tools, `/antigravity`, resume size cap). agy itself always uses its default location. `ANTIGRAVITY_USER_DATA_DIR` overrides it. |
| `sessionCatalog.enabled` | `true` | List agy conversations in OpenClaw's sidebar. |

### Tool permissions

In headless mode agy cannot ask for permission, so a policy is chosen up front:

| Mode | Flag | Behaviour |
| --- | --- | --- |
| `skip` (default) | `--dangerously-skip-permissions` | Every tool is approved. The only mode that works with no further setup. |
| `sandbox` | `--sandbox` | agy runs terminal commands with restrictions. |
| `settings` | neither | agy follows `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` and denies everything else. |

In `settings` mode a denied tool used to end the turn with an empty reply.
The plugin reports which permission was missing, for example
`Antigravity needed permission for Bash (command) …`.

Rule syntax, as agy documents it: `read_file(/some/dir/*)`,
`command(npm test)`, `command(*)`.

### Resume size cap (`maxResumeDbBytes`)

agy 1.0 replayed a conversation's whole history on every resume, so the plugin
used to start a fresh conversation once its SQLite passed 2 MB. agy 1.5
compacts its own context, and a brand-new conversation already weighs about
0.5 MB on disk, so the cap is now **off**. Set a byte count (or `true` for
2,000,000) to bring it back. When it fires, agy loses its own history of that
chat.

## How a turn runs

OpenClaw spawns `node dist/agy-strip-wrapper.js` instead of `agy`. For each
turn the wrapper:

1. Takes OpenClaw's system prompt from the wrapper-only
   `--openclaw-system-prompt-file` flag (declared as the backend's
   `systemPromptFileArg`).
2. On resumed turns, removes OpenClaw's chat-history blocks (`Conversation
   context …`, `Chat history since last reply`, `Recent chat history`) that
   carry the `⟦openclaw:ctx⟧` marker, because agy already holds that history.
   Sender metadata (`Conversation info`) and `Active goal` are kept. Fresh
   conversations get the whole prompt.
3. Uses a private `0700` temp directory, the same one for as long as the
   working directory, MCP server names and system prompt stay the same, with:
   - `.agents/mcp_config.json`: OpenClaw's loopback MCP server as `openclaw`,
     with this run's bearer token;
   - `.agents/rules/openclaw-*.md`: the system prompt as `trigger: always_on`
     rules, split under agy's 24 KB-per-rule cap, plus a note that tells agy
     the directory is configuration, not project files.
4. Runs `agy … --add-dir <that directory>`, which makes agy load both, then
   removes the MCP file with the bearer token. Keeping the path and rules
   identical is what lets agy reuse its prompt cache on the next turn; a run
   that finds the directory in use gets a throwaway one.
5. Watches agy's stderr for `AGY_ERROR: {…}` and `[agy] print timeout …` and
   appends an error result so OpenClaw does not accept partial output as an
   answer.

Because the backend now has a system-prompt transport, OpenClaw also stops
discarding the agy session whenever its system prompt changes. Without one, a
changed prompt always invalidated the binding.

The wrapper also deletes any `openclaw__*` servers that plugin versions up to
0.3.x left in `~/.gemini/config/mcp_config.json`. It does this only when that
file is strict JSON; a file with comments, which agy accepts, is left alone.

Every run also gets `--disable-slash-commands`, so a chat message starting
with `/` is treated as text and not as an agy command or skill.

### Restricted runs (exact tool caps)

When OpenClaw asks for an exact tool cap, the run uses a fresh, private agy
agent instead: no native tools, a single MCP server limited to the allowed
OpenClaw tools by a generated `PreToolUse` hook, no conversation resume, and
no user MCP servers. Headless agy denies MCP calls it would have to ask about,
so the run carries a session-only `--settings` rule that allows exactly the
capped tools on that server (`mcp(<server>/<tool>)`). OpenClaw's system prompt
goes into that agent's body. The conversation id is removed from the output so
the chat is not bound to the throwaway conversation, and the wrapper deletes
that conversation once the run ends. If the cap is requested but does not
reach the wrapper, the run fails instead of running unrestricted.

## Sessions and recovery

agy refuses to resume a conversation it no longer has
(`conversation "<id>" not found`): after `/antigravity reset`, after
`agy conversations clean`, or when the store was moved. The plugin rewords
that error so OpenClaw recognises an expired session, drops the binding and
starts a fresh agy conversation. The backend also sets
`reseedFromRawTranscriptWhenUncompacted`, so a fresh agy conversation in an
existing chat begins with a bounded tail of the OpenClaw transcript (about
12,000 characters). That covers the first switch to agy, a binding OpenClaw
invalidated itself, and the retry after a missing conversation. OpenClaw's
[history account boundaries](https://docs.openclaw.ai/gateway/cli-backends)
still apply.

## Token usage

agy's `result` event reports usage summed over every model call of the whole
conversation so far. OpenClaw reads a CLI result's usage as the last model
call's, because that is what occupies the context window. The plugin therefore
reports the last `agent_response` step's usage: `input` (uncached prompt
tokens), `cacheRead`, `output` (which includes thinking tokens), and a total
that counts cache reads. Reporting agy's sum made the context meter grow with
every tool call and every turn.

## Models and effort

`agy models` lists Gemini families as one row per effort level
(`gemini-4-hydrogen-low` … `gemini-4-hydrogen-xhigh`). The plugin collapses
them to `gemini-4-hydrogen` and records which levels exist. At run time:

| Model id | `--effort` |
| --- | --- |
| Collapsed Gemini id (`gemini-4-hydrogen`) | Always sent, so the thinking slider decides the level (agy 1.5.30 would otherwise pick its own default). Clamped to the levels agy listed for that family. |
| Effort-baked Gemini id (`gemini-4-hydrogen-high`) | Not sent; the id pins the level. |
| Claude, GPT-OSS | Never sent; agy rejects it for them. |

Slider mapping: `off` → `none`, `minimal`/`low` → `low`, `medium`/`adaptive` →
`medium`, `high` → `high`, `xhigh` → `xhigh`, `max` → `max`. A level the family
does not offer snaps to the nearest one it does, with ties going down so a
request never silently costs more. With no slider value the cheapest level is
used.

Shortcuts for `--model`: `hydrogen`, `neon`, `carbon` (Gemini 4 families),
`flash` (= `gemini-4-hydrogen`), `sonnet`, `opus`, `gpt`. Any id `agy models`
prints works directly. Which ones exist depends on the account.

The live list is cached for five minutes, keeps the last good list when a
refresh fails, and falls back to Gemini 4 Hydrogen when agy cannot be reached.

## Images

Gemini and Claude models accept image attachments. agy has no image flag, so
OpenClaw stages each image into `<workspace>/.openclaw-cli-images/` and appends
its path to the prompt (`imagePathScope: "workspace"`), and agy opens it with
its own file tool.

The media-understanding provider (`describeImage`) treats images as untrusted.
It runs agy in a private directory holding only the image, **without**
auto-approval: a session-only `--settings` rule allows reading that directory,
and agy's headless mode denies everything else. The throwaway conversation is
deleted afterwards. The default model is `gemini-4-hydrogen`.

## Cross-provider catch-up

OpenClaw keeps one agy binding per chat and, when a chat returns to agy after
turns on another provider, resumes it and sends only the new message. A
`before_prompt_build` hook fills the gap: every assistant message records its
provider, so the missed turns are everything after agy's last answer. They are
sent as a `<turns_you_missed>` block, at most 8,000 characters (4,000 on
Windows), oldest turns dropped first, tool traffic left out. When OpenClaw
seeds a fresh agy conversation with the chat's history itself (first switch to
agy, or a binding it invalidated), the hook stays quiet.

This hook needs `hooks.allowConversationAccess: true` (see Setup).

## Session catalog

The sidebar lists agy conversations from
`~/.gemini/antigravity-cli/conversation_summaries.db`, reads transcripts by
decoding agy's step protobufs (`src/session-catalog-decoder.ts`, field map in
[`docs/AGY_STEP_SCHEMA.md`](docs/AGY_STEP_SCHEMA.md)), and supports Continue
(resume via `--conversation`) and Copy to a new session. It is read-only and
uses Node's built-in `node:sqlite`.

Lists and transcripts are paged with OpenClaw's cursors. A transcript page is
read from the newest step backwards and stops when the page is full, so
opening a long conversation costs one page, not the whole history.

## Tools and `/antigravity`

Owner-only agent tools (agy's store holds every conversation of the local
user, not just OpenClaw's):

| Tool | Does |
| --- | --- |
| `antigravity_conversations_list` | List agy conversations, newest first, with optional search. |
| `antigravity_conversation_read` | Read one conversation's transcript, newest item first. |
| `antigravity_reset_binding` | Back up a conversation's SQLite so the next turn starts a fresh agy conversation, seeded from the OpenClaw transcript. |

```
/antigravity usage            — remaining quota per bucket, with reset time
/antigravity models           — models this account can use
/antigravity list [N]         — the N most recent agy conversations
/antigravity status <id>      — size and step count of a conversation
/antigravity reset <id>       — back up a conversation so the next turn starts fresh
```

## Compaction

agy 1.5 compacts a conversation's context on its own. The backend declares
`ownsNativeCompaction` without a manual operation, so OpenClaw's `/compact`
reports that it is not supported instead of pretending. `agy conversations
compact` shrinks idle conversations on disk; run it by hand if storage matters.

## Platform notes

- Prompts reach agy as a command-line argument, so the OS limit applies:
  about 32,767 characters for the whole command line on Windows, 262,144 bytes
  of args plus environment on macOS, 131,072 bytes per argument on Linux. The
  system prompt travels as files and does not count against it. OpenClaw's
  history reseed for this backend is capped at 12,199 characters, so only an
  unusually large single message can hit the Windows limit; it fails with
  `spawn E2BIG`.
- **Do not set `maxPromptArgChars`.** OpenClaw would then send long prompts on
  stdin, leave the `{prompt}` placeholder unsubstituted, and agy's stdin path
  has silently dropped long input in testing.
- Windows and macOS compare workspace paths case-insensitively when matching
  agy's conversation cache. The binary is found with `where` on Windows and
  `which` elsewhere; the result is cached for a minute.

## Development

```bash
npm ci --ignore-scripts
npm audit --omit=dev     # the plugin has no runtime dependencies
npm run typecheck
npm run build
npm test
```

The `openclaw` dev dependency supplies types only. Its bundled npm carries
advisories that never reach the gateway, which is why CI audits runtime
dependencies only. CLI-backend types come from the SDK's
`OpenClawPluginApi["registerCliBackend"]` signature. `src/testing/` holds
shared test fixtures and is not part of the build.

See [KNOWN_ISSUES.md](KNOWN_ISSUES.md) for open findings and
[HANDOFF.md](HANDOFF.md) for verification notes.

## License

MIT
