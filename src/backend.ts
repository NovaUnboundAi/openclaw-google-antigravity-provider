import path from "node:path";
import { fileURLToPath } from "node:url";
import fsSync from "node:fs";
import os from "node:os";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { classifyAgyError, normalizeAgyErrorText } from "./agy-errors.ts";
import { toOpenClawToolCall } from "./agy-tool-calls.ts";
import { DEFAULT_PRINT_TIMEOUT, formatGoDuration } from "./config.ts";
import { EXACT_CAP_ARG, EXACT_CAP_ENV, restrictExecutionArgs, validateExactCap } from "./exact-tools.ts";
import {
  AGY_EFFORT_LEVELS,
  GEMINI_EFFORT_SUFFIX,
  knownEffortsForModel,
  type AgyEffort,
} from "./models.ts";
import { SYSTEM_PROMPT_FILE_ARG } from "./run-config.ts";

type CliBackendPlugin = Parameters<OpenClawPluginApi["registerCliBackend"]>[0];
type CliBackendConfig = CliBackendPlugin["config"];
type CliBackendNormalizeConfigContext = Parameters<
  NonNullable<CliBackendPlugin["normalizeConfig"]>
>[1];
type CliBackendResolveExecutionArgsContext = Parameters<
  NonNullable<CliBackendPlugin["resolveExecutionArgs"]>
>[0];

export const GOOGLE_ANTIGRAVITY_PROVIDER_ID = "google-antigravity-cli";

// How agy is allowed to run tools. agy cannot prompt for a permission in
// headless `--print` mode — it auto-denies and returns
//   "a tool required the \"read_file\" permission that headless mode cannot
//    prompt for, so it was auto-denied"
// so *some* policy has to be chosen up front.
//
//   skip     `--dangerously-skip-permissions`; auto-approves every tool.
//            Default, because it is the only mode that works out of the box.
//   sandbox  `--sandbox`; agy runs with terminal restrictions enabled.
//   settings neither flag; agy falls back to `permissions.allow` in
//            ~/.gemini/antigravity-cli/settings.json, which is the least
//            privileged option but needs rules for the tools you expect.
export type AntigravityPermissionMode = "skip" | "sandbox" | "settings";

export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";
export const SANDBOX_FLAG = "--sandbox";
export const DEFAULT_PERMISSION_MODE: AntigravityPermissionMode = "skip";

export function resolvePermissionMode(
  value: unknown,
): AntigravityPermissionMode {
  return value === "sandbox" || value === "settings" || value === "skip"
    ? value
    : DEFAULT_PERMISSION_MODE;
}

// Rewrites whichever permission flag the base args carry into the configured
// mode, so a user override is honoured without the caller having to know which
// flag the defaults happened to ship with.
export function applyPermissionMode(
  args: readonly string[],
  mode: AntigravityPermissionMode,
): string[] {
  const stripped = args.filter(
    (arg) => arg !== SKIP_PERMISSIONS_FLAG && arg !== SANDBOX_FLAG,
  );
  if (mode === "skip") stripped.push(SKIP_PERMISSIONS_FLAG);
  else if (mode === "sandbox") stripped.push(SANDBOX_FLAG);
  return stripped;
}
export const GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID = "gemini-4-hydrogen";
export const GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_REF =
  `google-antigravity-cli/${GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID}`;

// Short names for `--model`. Which models exist depends on the account's plan
// and changes over time, so these are conveniences only: any id `agy models`
// prints works directly, and effort-baked ids (`gemini-4-hydrogen-high`) pin
// their level instead of following the thinking slider.
export const GOOGLE_ANTIGRAVITY_MODEL_ALIASES: Record<string, string> = {
  hydrogen: "gemini-4-hydrogen",
  neon: "gemini-4-neon",
  carbon: "gemini-4-carbon",
  flash: "gemini-4-hydrogen",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-6-thinking",
  gpt: "gpt-oss-120b-medium",
  // Legacy dotted spellings from earlier README examples.
  "claude-sonnet-4.6": "claude-sonnet-4-6",
  "claude-opus-4.6": "claude-opus-4-6-thinking",
  "gpt-oss-120b": "gpt-oss-120b-medium",
};

// Effort used when a model needs `--effort` but openclaw gave us no usable
// thinking level: the cheapest level the family offers.
const DEFAULT_AGY_EFFORT: AgyEffort = "low";

// OpenClaw's thinking levels map one-to-one onto agy 1.5's effort scale,
// except `minimal` and `adaptive`, which agy has no equivalent for. The
// result is then clamped onto what the selected family actually offers.
export function mapThinkingLevelToAgyEffort(level?: string): AgyEffort | undefined {
  switch (level) {
    case "off":
      return "none";
    case "minimal":
    case "low":
      return "low";
    case "medium":
    case "adaptive":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

// Only collapsed Gemini base ids take `--effort`: effort-baked ids
// (`gemini-4-hydrogen-high`) pin their level, and agy rejects the flag
// outright for the other families:
//   --effort is not supported for model "claude-sonnet-4-6"
export function modelRequiresEffortFlag(modelId: string): boolean {
  return modelId.startsWith("gemini-") && !GEMINI_EFFORT_SUFFIX.test(modelId);
}

// What a family offers before any live `agy models` list has been fetched.
const DEFAULT_AVAILABLE_EFFORTS: readonly AgyEffort[] = ["low", "medium", "high"];

// Snap a requested effort onto what the family actually supports. Ties break
// downward, so a request between two offered levels never silently costs more.
export function clampEffortForModel(modelId: string, effort: AgyEffort): AgyEffort {
  const available = knownEffortsForModel(modelId) ?? DEFAULT_AVAILABLE_EFFORTS;
  if (available.length === 0 || available.includes(effort)) return effort;
  const target = AGY_EFFORT_LEVELS.indexOf(effort);
  let best = available[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of available) {
    const distance = Math.abs(AGY_EFFORT_LEVELS.indexOf(candidate) - target);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return normalizeOptionalString(env.HOME) ?? os.homedir();
}

// Where the plugin reads agy's conversation store. agy itself has no setting
// to move it; `ANTIGRAVITY_USER_DATA_DIR`, then the plugin's `userDataDir`,
// only tell the plugin where to look.
export function resolveAntigravityDataDir(env: NodeJS.ProcessEnv, userDataDir?: unknown): string {
  const homeDir = resolveHomeDir(env);
  const configured =
    normalizeOptionalString(env.ANTIGRAVITY_USER_DATA_DIR) ??
    normalizeOptionalString(typeof userDataDir === "string" ? userDataDir : undefined);
  if (!configured) return path.join(homeDir, ".gemini", "antigravity-cli");
  if (configured === "~") return homeDir;
  if (configured.startsWith("~/")) return path.join(homeDir, configured.slice(2));
  return path.resolve(configured);
}

type PluginConfig = Record<string, unknown>;

// Everything this plugin reads from OpenClaw's config for a turn lives under
// `plugins.entries.<id>.config`. (`agents.defaults.cliBackends`, which older
// versions also consulted, was retired in OpenClaw 2026.7: doctor deletes it
// and core never reads it.)
export function readPluginConfig(
  cfg: unknown,
  backendId: string = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
): PluginConfig | undefined {
  const entries = (cfg as { plugins?: { entries?: Record<string, { config?: unknown }> } } | undefined)
    ?.plugins?.entries;
  const config = entries?.[backendId]?.config ?? entries?.[GOOGLE_ANTIGRAVITY_PROVIDER_ID]?.config;
  return config && typeof config === "object" ? (config as PluginConfig) : undefined;
}

// Streaming (`--output-format stream-json`) is on unless explicitly disabled.
// It is also what carries the conversation id and per-step usage.
function streamingEnabled(pluginConfig: PluginConfig | undefined): boolean {
  return pluginConfig?.stream !== false && pluginConfig?.streaming !== false;
}

type ParseJsonlEvent = NonNullable<CliBackendPlugin["parseJsonlEvent"]>;
export type ParsedCliBackendEvent = Exclude<
  NonNullable<ReturnType<ParseJsonlEvent>>,
  readonly unknown[]
>;
type ParsedUsage = NonNullable<Extract<ParsedCliBackendEvent, { kind: "result" }>["usage"]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

// `denied_actions: [{ action: "command", display_name: "Bash" }]` → "Bash (command)".
function describeDeniedActions(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const names = value
    .map((entry) => {
      if (!isRecord(entry)) return undefined;
      const label = nonEmptyString(entry.display_name)?.trim();
      const kind = nonEmptyString(entry.action)?.trim();
      if (label && kind) return `${label} (${kind})`;
      return label ?? kind;
    })
    .filter((name): name is string => Boolean(name));
  return names.length > 0 ? [...new Set(names)].join(", ") : undefined;
}

// agy reports `input_tokens` without cache reads and a `total_tokens` that
// leaves them out too. OpenClaw's total includes them, so it is recomputed.
// `thinking_tokens` are already part of `output_tokens`.
function mapUsage(raw: unknown): ParsedUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const input = count(raw.input_tokens);
  const output = count(raw.output_tokens);
  const cacheRead = count(raw.cache_read_tokens);
  const total = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0);
  // Failures that never reached a model report all zeros.
  if (total === 0) return undefined;
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    total,
  };
}

// The `result` event's usage is the sum over every model call of the turn
// (one per tool round-trip). OpenClaw reads a CLI result's usage as the last
// call's, because that is what occupies the context window; handing it the sum
// inflates the context meter by the number of tool calls. Each finished
// `agent_response` step carries its own usage, so the latest one per
// conversation is kept here until its result arrives.
const lastCallUsage = new Map<string, ParsedUsage>();
const MAX_TRACKED_CONVERSATIONS = 64;

function rememberLastCallUsage(conversationId: unknown, usage: ParsedUsage): void {
  const key = typeof conversationId === "string" ? conversationId : "";
  lastCallUsage.delete(key);
  lastCallUsage.set(key, usage);
  // Runs that were killed never send a result; do not let them pile up.
  if (lastCallUsage.size > MAX_TRACKED_CONVERSATIONS) {
    lastCallUsage.delete(lastCallUsage.keys().next().value as string);
  }
}

function takeLastCallUsage(conversationId: unknown): ParsedUsage | undefined {
  const key = typeof conversationId === "string" ? conversationId : "";
  const usage = lastCallUsage.get(key);
  lastCallUsage.delete(key);
  return usage;
}

export function resetJsonlParserState(): void {
  lastCallUsage.clear();
}

// Parses one line of `agy --output-format stream-json` (agy 1.5.30):
//
//   {"event":"init","conversation_id":…}
//   {"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE|DONE|ERROR",
//      "step_type":"user_input|agent_response|tool","text_delta":…,"thought_delta":…,
//      "tool_name":…,"tool_info":{"parameters":{…},"output":…},"usage":{…}}}
//   {"event":"result","result":{"status":"SUCCESS|ERROR","response":…,"error":…,
//      "denied_actions":[…],"usage":{…}}}
export function parseGoogleAntigravityJsonlEvent(line: string): ReturnType<ParseJsonlEvent> {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let record: unknown;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(record)) return null;

  const events: ParsedCliBackendEvent[] = [];

  if (record.event === "init") {
    // A new run: forget usage left over from one that was killed mid-turn.
    takeLastCallUsage(record.conversation_id);
    if (typeof record.conversation_id === "string") {
      events.push({ kind: "sessionId", sessionId: record.conversation_id });
    }
  }

  if (record.event === "step_update" && isRecord(record.step_update)) {
    const step = record.step_update;
    const thought = nonEmptyString(step.thought_delta);
    if (thought) events.push({ kind: "thinking", text: thought });

    if (step.step_type === "agent_response") {
      const text = typeof step.text_delta === "string" ? step.text_delta : "";
      if (text) events.push({ kind: "text", text });
      const usage = mapUsage(step.usage);
      if (usage) rememberLastCallUsage(step.conversation_id, usage);
    }

    if (step.step_type === "tool") {
      const info = isRecord(step.tool_info) ? step.tool_info : {};
      const agyName = nonEmptyString(step.tool_name) ?? nonEmptyString(info.name) ?? "tool";
      // Start and result of one call share the step index.
      const toolCallId = `call_${typeof step.step_index === "number" ? step.step_index : agyName}`;
      const { name, args } = toOpenClawToolCall(agyName, info.parameters);
      if (step.state === "ACTIVE") {
        events.push({ kind: "toolStart", toolCallId, name, ...(args ? { args } : {}) });
      } else if (step.state === "DONE" || step.state === "ERROR") {
        events.push({
          kind: "toolResult",
          toolCallId,
          name,
          isError: step.state === "ERROR",
          // A failed call carries `error: { type, message }` instead of output.
          result: info.output ?? (isRecord(info.error) ? info.error.message : undefined) ?? step.output,
        });
      }
    }
  }

  if (record.event === "result" && isRecord(record.result)) {
    const res = record.result;
    const usage = takeLastCallUsage(res.conversation_id) ?? mapUsage(res.usage);
    const sessionId = nonEmptyString(res.conversation_id);
    const response = typeof res.response === "string" ? res.response : "";

    if (res.status === "ERROR" || res.status === "FAILED") {
      // Also covers a turn that failed after streaming part of a reply: the
      // partial text is not an answer.
      const reason =
        nonEmptyString(res.error) ?? nonEmptyString(res.message) ?? "Antigravity CLI execution error";
      events.push({
        kind: "result",
        errorText: normalizeAgyErrorText(reason),
        ...(usage ? { usage } : {}),
      });
    } else {
      const denied = response.trim() ? undefined : describeDeniedActions(res.denied_actions);
      events.push({
        kind: "result",
        ...(denied
          ? {
              // Headless agy cannot ask for a permission; it denies the tool
              // and ends the turn "successfully" with no reply. Say why.
              errorText:
                `Antigravity needed permission for ${denied}, which headless mode cannot ask for, so the turn ended without a reply. ` +
                `Allow it under permissions.allow in ~/.gemini/antigravity-cli/settings.json, or set the plugin's permissionMode to "skip".`,
            }
          : { text: response }),
        ...(sessionId ? { sessionId } : {}),
        ...(usage ? { usage } : {}),
      });
    }
  }

  if (events.length === 0) {
    // A recognised agy event with nothing to report is consumed; anything
    // else goes to OpenClaw's generic parser.
    return typeof record.event === "string" ? [] : null;
  }
  return events.length === 1 ? events[0]! : events;
}

export function normalizeGoogleAntigravityBackendConfig(
  config: CliBackendConfig,
  context?: CliBackendNormalizeConfigContext,
): CliBackendConfig {
  if (streamingEnabled(readPluginConfig(context?.config, context?.backendId))) return config;
  return { ...config, output: "text", resumeOutput: "text" };
}

// Optional size cap on resumed conversations. agy 1.0.x replayed a
// conversation's whole history on resume, so a chat with heavy background work
// could overflow the context window; this cap was the workaround. agy 1.5
// compacts its own context, and a brand-new conversation already weighs about
// 0.5 MB on disk, so the cap is off unless configured. When it fires, agy
// starts a new conversation without its earlier history.
export const DEFAULT_MAX_RESUME_DB_BYTES = 2_000_000;

function resumeLimitBytes(pluginConfig: PluginConfig | undefined): number | undefined {
  const raw = pluginConfig?.maxResumeDbBytes;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  return raw === true ? DEFAULT_MAX_RESUME_DB_BYTES : undefined;
}

// If `--conversation <id>` is in `args` and its SQLite on disk is over
// `limitBytes`, strip both tokens so agy starts a fresh conversation.
// Returns the resulting args and, on drop, the conversation id + size for
// logging.
export function dropOversizedResume(
  args: readonly string[],
  dataDir: string,
  limitBytes: number,
): { args: string[]; dropped?: { conversationId: string; bytes: number } } {
  const flagIdx = args.indexOf("--conversation");
  const conversationId = flagIdx < 0 ? undefined : args[flagIdx + 1];
  if (!conversationId || conversationId.startsWith("{")) return { args: [...args] };
  let bytes = 0;
  try {
    bytes = fsSync.statSync(path.join(dataDir, "conversations", `${conversationId}.db`)).size;
  } catch {
    // No such conversation: agy reports that itself, and OpenClaw then starts
    // a fresh session with the chat's history.
    return { args: [...args] };
  }
  if (bytes <= limitBytes) return { args: [...args] };
  const next = args.slice(0, flagIdx).concat(args.slice(flagIdx + 2));
  return { args: next, dropped: { conversationId, bytes } };
}

function setFlagValue(args: string[], flag: string, value: string): void {
  const index = args.indexOf(flag);
  if (index !== -1 && index + 1 < args.length) args[index + 1] = value;
  else args.push(flag, value);
}

function configuredTimeout(
  cfg: unknown,
  pluginConfig: PluginConfig | undefined,
  providerId: string,
  modelId: string,
): number | string | undefined {
  const defaults = (cfg as { agents?: { defaults?: Record<string, unknown> } } | undefined)?.agents
    ?.defaults;
  const models = isRecord(defaults?.models) ? defaults.models : {};
  const modelTimeout = (key: string) => {
    const entry = models[key];
    const params = isRecord(entry) && isRecord(entry.params) ? entry.params : undefined;
    return params?.timeoutSeconds;
  };
  const value =
    pluginConfig?.printTimeout ??
    modelTimeout(`${providerId}/${modelId}`) ??
    modelTimeout(modelId) ??
    modelTimeout(`${providerId}/*`) ??
    defaults?.timeoutSeconds;
  return typeof value === "number" || typeof value === "string" ? value : undefined;
}

export function resolveGoogleAntigravityExecutionArgs(
  context: CliBackendResolveExecutionArgsContext,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const providerId = context.provider || GOOGLE_ANTIGRAVITY_PROVIDER_ID;
  const pluginConfig = readPluginConfig(context.config, providerId);
  const rawModelId = context.modelId?.trim() ?? "";
  const modelId = rawModelId.slice(rawModelId.lastIndexOf("/") + 1);

  let args = applyPermissionMode(context.baseArgs, resolvePermissionMode(pluginConfig?.permissionMode));

  const limitBytes = resumeLimitBytes(pluginConfig);
  if (limitBytes !== undefined) {
    const dataDir =
      options.dataDir ??
      resolveAntigravityDataDir(options.env ?? process.env, pluginConfig?.userDataDir);
    const guarded = dropOversizedResume(args, dataDir, limitBytes);
    args = guarded.args;
    if (guarded.dropped) {
      // eslint-disable-next-line no-console
      console.warn(
        `[google-antigravity-cli] dropping --conversation ${guarded.dropped.conversationId} ` +
          `(${(guarded.dropped.bytes / 1_000_000).toFixed(1)}MB > ${(limitBytes / 1_000_000).toFixed(1)}MB cap); ` +
          `agy starts a fresh conversation; its earlier history is not carried over.`,
      );
    }
  }

  setFlagValue(
    args,
    "--print-timeout",
    formatGoDuration(
      configuredTimeout(context.config, pluginConfig, providerId, modelId),
      DEFAULT_PRINT_TIMEOUT,
    ),
  );

  if (!streamingEnabled(pluginConfig)) {
    const outputIndex = args.indexOf("--output-format");
    if (outputIndex !== -1) args.splice(outputIndex, outputIndex + 1 < args.length ? 2 : 1);
  } else if (!args.includes("--output-format")) {
    args.push("--output-format", "stream-json");
  }

  // The thinking slider drives `--effort` for collapsed Gemini ids. An unset
  // or unknown level becomes the cheapest one, so the model always runs at a
  // level the user can predict.
  if (modelRequiresEffortFlag(modelId) && !args.includes("--effort")) {
    const requested = mapThinkingLevelToAgyEffort(context.thinkingLevel) ?? DEFAULT_AGY_EFFORT;
    args.push("--effort", clampEffortForModel(modelId, requested));
  }

  // agy expands a leading `/word` in print mode as one of its own slash
  // commands or skills. OpenClaw prompts are chat text, never agy commands.
  if (!args.includes("--disable-slash-commands")) args.push("--disable-slash-commands");

  if (context.toolAvailability !== undefined) {
    // Exact-cap argv rewriting is only safe when the wrapper that materializes
    // the per-run agent and PreToolUse guard is the configured entrypoint. The
    // wrapper path is an allowed leading token; all other caller-supplied
    // agent/workspace/tool-selection flags remain rejected by the helper.
    const wrapper = resolveAgyWrapperInvocation();
    if (!wrapper.wrapperPath) {
      throw new Error("Antigravity exact tool caps require the scoped CLI wrapper");
    }
    // The marker tells the wrapper a cap was requested, so a cap that does not
    // arrive through the environment fails the run instead of running it
    // unrestricted.
    return [...restrictExecutionArgs(args, wrapper.wrapperPath), EXACT_CAP_ARG];
  }
  return args;
}

// Whether the wrapper hands OpenClaw's loopback MCP server to agy for a run.
export function exposeOpenClawTools(cfg: unknown, providerId?: string): boolean {
  return readPluginConfig(cfg, providerId)?.exposeOpenClawTools !== false;
}

// Resolves the strip-wrapper's on-disk path. The wrapper lives next to this
// module in dist/. We prepend `node <wrapper>` to the args (instead of
// relying on a `#!/usr/bin/env node` shebang) so exec-bit-less filesystems
// (FAT/exFAT on USB transfers, some Windows shares) don't break spawn.
function resolveAgyWrapperInvocation(): { command: string; wrapperPath: string | null } {
  try {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const wrapper = [
      path.join(here, "agy-strip-wrapper.js"),
      path.join(here, "agy-strip-wrapper.ts"),
    ].find((candidate) => fsSync.existsSync(candidate));
    return wrapper
      ? { command: process.execPath, wrapperPath: wrapper }
      : { command: "agy", wrapperPath: null };
  } catch {
    // Without the wrapper raw agy still runs turns, minus OpenClaw's tools,
    // system prompt and history stripping.
    return { command: "agy", wrapperPath: null };
  }
}

function sameStringArray(left: unknown, right: readonly string[]): boolean {
  return (
    Array.isArray(left) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

type WrapperArgv = { command: string; args: readonly string[]; resumeArgs: readonly string[] };

// The exact-cap acknowledgement is meaningful only when the command core will
// launch is still our wrapper with the argv this plugin registered. A raw-agy
// fallback, or a config object changed after registration, would receive the
// positive acknowledgement but run with agy's ambient native tools.
function assertExactCapWrapper(config: CliBackendConfig, registered: WrapperArgv): void {
  const live = config as Record<string, unknown>;
  for (const key of ["sessionArgs", "forkArg", "resumeAtArg"]) {
    if (live[key] !== undefined) {
      throw new Error(`Antigravity exact tool caps reject CLI ${key} override`);
    }
  }
  const wrapper = resolveAgyWrapperInvocation();
  if (
    !wrapper.wrapperPath ||
    wrapper.command !== process.execPath ||
    registered.command !== wrapper.command ||
    registered.args[0] !== wrapper.wrapperPath ||
    registered.resumeArgs[0] !== wrapper.wrapperPath ||
    live.command !== registered.command ||
    !sameStringArray(live.args, registered.args) ||
    !sameStringArray(live.resumeArgs, registered.resumeArgs)
  ) {
    throw new Error("Antigravity exact tool caps require the scoped CLI wrapper");
  }
}

export function buildGoogleAntigravityCliBackend(
  backendId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
): CliBackendPlugin {
  // OpenClaw runs `node <wrapper>` instead of raw agy; see
  // src/agy-strip-wrapper.ts for what the wrapper does to each turn.
  const wrap = resolveAgyWrapperInvocation();
  const commonArgs = [
    "--print",
    "{prompt}",
    "--print-timeout",
    DEFAULT_PRINT_TIMEOUT,
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    SKIP_PERMISSIONS_FLAG,
  ];
  const wrapperPrefix = wrap.wrapperPath ? [wrap.wrapperPath] : [];
  const registered: WrapperArgv = {
    command: wrap.command,
    args: [...wrapperPrefix, ...commonArgs],
    resumeArgs: [...wrapperPrefix, "--conversation", "{sessionId}", ...commonArgs],
  };

  const backend: CliBackendPlugin = {
    id: backendId,
    modelProvider: backendId,
    liveTest: { defaultModelRef: `${backendId}/${GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID}` },
    nativeToolMode: "selectable",
    toolAvailabilityEnforcement: "prepare-execution",
    // agy 1.5 compacts its own context and has no compaction command, so
    // there is no `manualCompaction`: OpenClaw's `/compact` reports that it is
    // unsupported instead of pretending. The bundled google-gemini-cli backend
    // takes the same shape.
    ownsNativeCompaction: true,
    // Ask openclaw to stand up its loopback MCP server and materialise a
    // config for this run. `gemini-system-settings` is the right mode of the
    // three available: it injects no CLI args (agy would reject claude's
    // `--mcp-config`/`--strict-mcp-config`), delivers the path through
    // GEMINI_CLI_SYSTEM_SETTINGS_PATH in the child env where the wrapper
    // reads it, and resolves `${OPENCLAW_MCP_TOKEN}` to a literal before
    // writing, which agy needs because it performs no placeholder expansion.
    bundleMcp: true,
    bundleMcpMode: "gemini-system-settings",
    normalizeConfig: normalizeGoogleAntigravityBackendConfig,
    resolveExecutionArgs: resolveGoogleAntigravityExecutionArgs,
    parseJsonlEvent: parseGoogleAntigravityJsonlEvent,
    classifyErrorCode: (message) => classifyAgyError(message)?.code,
    prepareExecution: async (ctx) => {
      const cap =
        ctx.toolAvailability === undefined ? undefined : validateExactCap(ctx.toolAvailability);
      if (cap) assertExactCapWrapper(backend.config, registered);

      // The wrapper builds the per-run MCP config, because openclaw's MCP
      // capture attempt runs after this hook returns and rewrites
      // GEMINI_CLI_SYSTEM_SETTINGS_PATH with the bound capture key. This hook
      // only tells it whether to.
      return {
        ...(cap ? { toolAvailabilityEnforced: true as const } : {}),
        env: {
          OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: String(exposeOpenClawTools(ctx.config, backendId)),
          ...(cap ? { [EXACT_CAP_ENV]: JSON.stringify(cap) } : {}),
        },
        clearEnv: [
          ...(cap ? [] : [EXACT_CAP_ENV]),
          "GEMINI_API_KEY",
          "GOOGLE_API_KEY",
          "GOOGLE_APPLICATION_CREDENTIALS",
          "GOOGLE_CLOUD_PROJECT",
          "GOOGLE_CLOUD_PROJECT_ID",
        ],
      };
    },
    config: {
      command: registered.command,
      args: [...registered.args],
      resumeArgs: [...registered.resumeArgs],
      output: "jsonl",
      input: "arg",
      // agy exposes no image flag and its stream-json input rejects non-text
      // content blocks, so openclaw stages images and appends their paths to
      // the prompt (the `imageArg`-unset path in its CLI runner). Staging into
      // the workspace keeps them inside the directory agy is allowed to open
      // with its file tool; the "temp" scope would land outside it.
      imagePathScope: "workspace",
      modelArg: "--model",
      modelAliases: GOOGLE_ANTIGRAVITY_MODEL_ALIASES,
      // agy has no system-prompt flag. The wrapper consumes this one and turns
      // the file into always-on agy rules in the run's private directory, so
      // OpenClaw's system prompt (including the workspace bootstrap files)
      // reaches agy on every turn. Without a transport, OpenClaw also drops
      // the agy session whenever its system prompt changes.
      systemPromptFileArg: SYSTEM_PROMPT_FILE_ARG,
      systemPromptWhen: "always",
      sessionMode: "existing",
      serialize: true,
      // agy keeps OpenClaw from ever compacting this chat, so without this
      // opt-in a fresh agy conversation in an existing chat (first switch to
      // agy, a binding OpenClaw invalidated, a conversation agy no longer has)
      // would start with no history at all. With it OpenClaw seeds the new
      // conversation with a bounded tail of the transcript, and can retry a
      // turn in a fresh conversation when agy reports the old one missing.
      reseedFromRawTranscriptWhenUncompacted: true,
    },
  };
  return backend;
}
