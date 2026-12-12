import path from "node:path";
import { fileURLToPath } from "node:url";
import fsSync from "node:fs";
import os from "node:os";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { DEFAULT_PRINT_TIMEOUT, formatGoDuration } from "./config.js";
import { EXACT_CAP_ARG, EXACT_CAP_ENV, restrictExecutionArgs, validateExactCap } from "./exact-tools.ts";
import {
  AGY_EFFORT_LEVELS,
  GEMINI_EFFORT_SUFFIX,
  knownEffortsForModel,
  type AgyEffort,
} from "./models.js";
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

export type { AgyEffort } from "./models.js";

// Effort used when a model needs `--effort` but openclaw gave us no usable
// thinking level: the cheapest level the family offers.
export const DEFAULT_AGY_EFFORT: AgyEffort = "low";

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

// Effort-baked model IDs (e.g. `gemini-4-hydrogen-high`) already carry the
// level via the ID itself; injecting `--effort` on top is redundant.
export function modelIdHasBakedEffort(modelId: string): boolean {
  return modelId.startsWith("gemini-") && GEMINI_EFFORT_SUFFIX.test(modelId);
}

// Only the Gemini families take `--effort`. agy rejects the flag outright for
// the others:
//   --effort is not supported for model "claude-sonnet-4-6"
export function modelSupportsEffortFlag(modelId: string): boolean {
  return modelId.startsWith("gemini-");
}

// Collapsed Gemini base ids do not exist in agy's own catalog — `agy models`
// only lists the effort-baked rows — so agy refuses to run them bare. Any
// Gemini id without a baked suffix therefore *must* carry `--effort`.
export function modelRequiresEffortFlag(modelId: string): boolean {
  return modelSupportsEffortFlag(modelId) && !modelIdHasBakedEffort(modelId);
}

// Families agy is known to publish with a reduced set, for when no live
// catalog has been fetched yet. The live `agy models` list always wins.
const FALLBACK_AVAILABLE_EFFORTS: Record<string, readonly AgyEffort[]> = {
  "gemini-3.1-pro": ["low", "high"],
};
const DEFAULT_AVAILABLE_EFFORTS: readonly AgyEffort[] = ["low", "medium", "high"];

export function availableEffortsForModel(modelId: string): readonly AgyEffort[] {
  return (
    knownEffortsForModel(modelId) ??
    FALLBACK_AVAILABLE_EFFORTS[modelId] ??
    DEFAULT_AVAILABLE_EFFORTS
  );
}

// Snap a requested effort onto what the family actually supports. Ties break
// downward, so a request between two offered levels never silently costs more.
export function clampEffortForModel(modelId: string, effort: AgyEffort): AgyEffort {
  const available = availableEffortsForModel(modelId);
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

export function resolveAntigravityDataDir(env: NodeJS.ProcessEnv): string {
  const homeDir = resolveHomeDir(env);
  const configured = normalizeOptionalString(env.ANTIGRAVITY_USER_DATA_DIR);
  if (!configured) return path.join(homeDir, ".gemini", "antigravity-cli");
  if (configured === "~") return homeDir;
  if (configured.startsWith("~/")) return path.join(homeDir, configured.slice(2));
  return path.resolve(configured);
}

function resolvePluginConfig(
  cfg?: Record<string, any>,
  providerId?: string,
): Record<string, any> | undefined {
  return (
    cfg?.plugins?.entries?.[providerId ?? GOOGLE_ANTIGRAVITY_PROVIDER_ID]?.config ??
    cfg?.plugins?.entries?.[GOOGLE_ANTIGRAVITY_PROVIDER_ID]?.config
  );
}

export type ParsedCliBackendEvent =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "toolStart";
      toolCallId: string;
      name: string;
      args?: Record<string, unknown>;
    }
  | {
      kind: "toolResult";
      toolCallId: string;
      name?: string;
      isError?: boolean;
      result?: unknown;
    }
  | {
      kind: "result";
      text?: string;
      sessionId?: string;
      usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        total?: number;
      };
      errorText?: string;
    }
  | { kind: "sessionId"; sessionId: string };

// `denied_actions: [{ action: "command", display_name: "Bash" }]` → "Bash (command)".
function describeDeniedActions(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const names = value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return undefined;
      const { action, display_name: display } = entry as { action?: unknown; display_name?: unknown };
      const label = typeof display === "string" && display.trim() ? display.trim() : undefined;
      const kind = typeof action === "string" && action.trim() ? action.trim() : undefined;
      if (label && kind) return `${label} (${kind})`;
      return label ?? kind;
    })
    .filter((name): name is string => Boolean(name));
  return names.length > 0 ? [...new Set(names)].join(", ") : undefined;
}

export function parseGoogleAntigravityJsonlEvent(
  line: string,
  _ctx?: { backendId: string; backend: Readonly<CliBackendConfig> },
): ParsedCliBackendEvent | readonly ParsedCliBackendEvent[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) {
    return null;
  }

  let record: any;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!record || typeof record !== "object") {
    return null;
  }

  const events: ParsedCliBackendEvent[] = [];

  // 1. Session initialization
  if (record.event === "init" && typeof record.conversation_id === "string") {
    events.push({ kind: "sessionId", sessionId: record.conversation_id });
  }

  // 2. Incremental step updates (thinking, text, and tools)
  if (record.event === "step_update" && record.step_update) {
    const step = record.step_update;

    // Reasoning / thinking deltas
    const thoughtDelta =
      step.thought_delta ??
      step.thinking_delta ??
      step.reasoning_delta ??
      (step.step_type === "thinking" ? (step.delta ?? step.text) : undefined);
    if (typeof thoughtDelta === "string" && thoughtDelta.length > 0) {
      events.push({ kind: "thinking", text: thoughtDelta });
    }

    // Response text deltas
    const textDelta =
      step.text_delta ??
      (step.step_type === "agent_response" ? (step.delta ?? step.text_delta) : undefined);
    if (typeof textDelta === "string" && textDelta.length > 0) {
      events.push({ kind: "text", text: textDelta });
    }

    // Tool execution lifecycle
    if (step.step_type === "tool") {
      const toolCallId = `call_${step.step_index ?? Date.now()}`;
      const toolName = step.tool_name ?? step.tool_info?.name ?? "tool";

      if (step.state === "ACTIVE") {
        events.push({
          kind: "toolStart",
          toolCallId,
          name: toolName,
          args: step.tool_info?.parameters,
        });
      } else if (step.state === "DONE" || step.state === "ERROR") {
        events.push({
          kind: "toolResult",
          toolCallId,
          name: toolName,
          isError: step.state === "ERROR",
          result: step.tool_info?.output ?? step.output,
        });
      }
    }
  }

  // 3. Terminal result or execution failure
  if (record.event === "result" && record.result) {
    const res = record.result;
    const usage = res.usage
      ? {
          input: typeof res.usage.input_tokens === "number" ? res.usage.input_tokens : undefined,
          output: typeof res.usage.output_tokens === "number" ? res.usage.output_tokens : undefined,
          cacheRead:
            typeof res.usage.cache_read_tokens === "number"
              ? res.usage.cache_read_tokens
              : undefined,
          total: typeof res.usage.total_tokens === "number" ? res.usage.total_tokens : undefined,
        }
      : undefined;

    if (res.status === "ERROR" || res.status === "FAILED") {
      if (typeof res.response === "string" && res.response.trim().length > 0) {
        events.push({
          kind: "result",
          text: res.response,
          sessionId: typeof res.conversation_id === "string" ? res.conversation_id : undefined,
          usage,
        });
      } else {
        events.push({
          kind: "result",
          errorText: res.error || res.message || "Antigravity CLI execution error",
        });
      }
    } else {
      const response = typeof res.response === "string" ? res.response : "";
      const denied = describeDeniedActions(res.denied_actions);
      if (!response.trim() && denied) {
        // Headless agy cannot ask for a permission; it denies the tool and
        // ends the turn "successfully" with no reply. Surface why.
        events.push({
          kind: "result",
          errorText:
            `Antigravity needed permission for ${denied}, which headless mode cannot ask for, so the turn ended without a reply. ` +
            `Allow it under permissions.allow in ~/.gemini/antigravity-cli/settings.json, or set the plugin's permissionMode to "skip".`,
          sessionId: typeof res.conversation_id === "string" ? res.conversation_id : undefined,
          usage,
        });
      } else {
        events.push({
          kind: "result",
          text: response,
          sessionId: typeof res.conversation_id === "string" ? res.conversation_id : undefined,
          usage,
        });
      }
    }
  }

  if (events.length === 0) {
    return typeof record.event === "string" ? [] : null;
  }
  if (events.length === 1) return events[0];
  return events;
}

export function normalizeGoogleAntigravityBackendConfig(
  config: CliBackendConfig,
  context?: CliBackendNormalizeConfigContext,
): CliBackendConfig {
  const cfg = context?.config as Record<string, any> | undefined;
  const pluginConfig = resolvePluginConfig(cfg, context?.backendId);
  const backendConfig =
    (context?.backendId ? cfg?.agents?.defaults?.cliBackends?.[context.backendId] : undefined) ??
    cfg?.agents?.defaults?.cliBackends?.[GOOGLE_ANTIGRAVITY_PROVIDER_ID] ??
    pluginConfig;

  const streamEnabled =
    backendConfig?.stream === true ||
    backendConfig?.streaming === true ||
    backendConfig?.output === "jsonl" ||
    backendConfig?.outputFormat === "stream-json" ||
    pluginConfig?.stream === true ||
    pluginConfig?.streaming === true;

  const streamDisabled =
    backendConfig?.stream === false ||
    backendConfig?.streaming === false ||
    pluginConfig?.stream === false ||
    pluginConfig?.streaming === false ||
    backendConfig?.output === "text" ||
    backendConfig?.outputFormat === "text";

  if (streamDisabled) {
    return {
      ...config,
      output: "text",
      resumeOutput: "text",
    };
  }

  if (streamEnabled) {
    return {
      ...config,
      output: "jsonl",
      resumeOutput: "jsonl",
    };
  }

  return config;
}

// Optional size cap on resumed conversations. agy 1.0.x replayed a
// conversation's whole history on resume, so a chat with heavy background work
// could overflow the context window; this cap was the workaround. agy 1.5
// compacts its own context, and a brand-new conversation already weighs about
// 0.5 MB on disk, so the cap is now off unless configured. When it fires the
// agy-side history is lost: only turns that ran on *other* providers are
// re-sent by the catch-up hook.
export const DEFAULT_MAX_RESUME_DB_BYTES = 2_000_000;

export function resumeGuardEnabled(
  pluginConfig: Record<string, any> | undefined,
  backendConfig: Record<string, any> | undefined,
): { enabled: boolean; limitBytes: number } {
  const raw =
    backendConfig?.maxResumeDbBytes ??
    pluginConfig?.maxResumeDbBytes;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return { enabled: true, limitBytes: raw };
  }
  if (raw === true) return { enabled: true, limitBytes: DEFAULT_MAX_RESUME_DB_BYTES };
  return { enabled: false, limitBytes: 0 };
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
  if (flagIdx < 0 || flagIdx + 1 >= args.length) return { args: [...args] };
  const conversationId = args[flagIdx + 1]!;
  if (!conversationId || conversationId.startsWith("{")) return { args: [...args] };
  const dbPath = path.join(dataDir, "conversations", `${conversationId}.db`);
  let bytes = 0;
  try {
    bytes = fsSync.statSync(dbPath).size;
  } catch {
    // Missing db: let agy handle it (it'll recreate). Don't strip — the
    // caller may have deliberately named a conversation that will be
    // created on this run.
    return { args: [...args] };
  }
  if (bytes <= limitBytes) return { args: [...args] };
  const next = args.slice(0, flagIdx).concat(args.slice(flagIdx + 2));
  return { args: next, dropped: { conversationId, bytes } };
}

export function resolveGoogleAntigravityExecutionArgs(
  context: CliBackendResolveExecutionArgsContext,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const cfg = context.config as Record<string, any> | undefined;
  const providerId = context.provider || GOOGLE_ANTIGRAVITY_PROVIDER_ID;
  const pluginConfig = resolvePluginConfig(cfg, providerId);
  const backendConfig =
    cfg?.agents?.defaults?.cliBackends?.[providerId] ??
    cfg?.agents?.defaults?.cliBackends?.[GOOGLE_ANTIGRAVITY_PROVIDER_ID] ??
    pluginConfig;

  const configuredTimeout =
    backendConfig?.printTimeout ??
    pluginConfig?.printTimeout ??
    cfg?.agents?.defaults?.models?.[context.modelId]?.params?.timeoutSeconds ??
    cfg?.agents?.defaults?.models?.[`${providerId}/*`]?.params?.timeoutSeconds ??
    cfg?.agents?.defaults?.models?.[`${GOOGLE_ANTIGRAVITY_PROVIDER_ID}/*`]?.params?.timeoutSeconds ??
    cfg?.agents?.defaults?.timeoutSeconds;

  const timeoutStr = formatGoDuration(configuredTimeout, DEFAULT_PRINT_TIMEOUT);
  let args = applyPermissionMode(
    context.baseArgs,
    resolvePermissionMode(
      backendConfig?.permissionMode ?? pluginConfig?.permissionMode,
    ),
  );

  const guard = resumeGuardEnabled(pluginConfig, backendConfig);
  if (guard.enabled) {
    const dataDir = options.dataDir ?? resolveAntigravityDataDir(options.env ?? process.env);
    const guarded = dropOversizedResume(args, dataDir, guard.limitBytes);
    args = guarded.args;
    if (guarded.dropped) {
      // eslint-disable-next-line no-console
      console.warn(
        `[google-antigravity-cli] dropping --conversation ${guarded.dropped.conversationId} ` +
          `(${(guarded.dropped.bytes / 1_000_000).toFixed(1)}MB > ${(guard.limitBytes / 1_000_000).toFixed(1)}MB cap); ` +
          `agy starts a fresh conversation; its earlier history is not carried over.`,
      );
    }
  }
  const timeoutIndex = args.indexOf("--print-timeout");

  if (timeoutIndex !== -1 && timeoutIndex + 1 < args.length) {
    args[timeoutIndex + 1] = timeoutStr;
  } else {
    args.push("--print-timeout", timeoutStr);
  }

  // Streaming/JSONL mode is enabled by default to capture conversation IDs and live deltas
  const streamDisabled =
    backendConfig?.stream === false ||
    backendConfig?.streaming === false ||
    pluginConfig?.stream === false ||
    pluginConfig?.streaming === false ||
    backendConfig?.output === "text" ||
    backendConfig?.outputFormat === "text";

  if (streamDisabled) {
    const outputIndex = args.indexOf("--output-format");
    if (outputIndex !== -1) {
      args.splice(outputIndex, outputIndex + 1 < args.length ? 2 : 1);
    }
  } else if (!args.includes("--output-format")) {
    args.push("--output-format", "stream-json");
  }

  // Wire openclaw's thinking-level slider into agy's `--effort` flag. Only
  // collapsed Gemini base ids take the flag, and for them it is mandatory —
  // agy refuses to run them without it. Every other family either rejects
  // `--effort` outright (Claude) or bakes its level into the id (GPT-OSS,
  // effort-suffixed Gemini rows), so they get nothing injected.
  const rawModelId = context.modelId?.trim() ?? "";
  const modelIdWithoutProvider = rawModelId.includes("/")
    ? rawModelId.slice(rawModelId.lastIndexOf("/") + 1)
    : rawModelId;
  if (
    modelRequiresEffortFlag(modelIdWithoutProvider) &&
    !args.includes("--effort")
  ) {
    // The slider being off or unset resolves to DEFAULT_AGY_EFFORT rather
    // than omitting the flag, which would make agy reject the run.
    const requested =
      mapThinkingLevelToAgyEffort(context.thinkingLevel) ?? DEFAULT_AGY_EFFORT;
    args.push("--effort", clampEffortForModel(modelIdWithoutProvider, requested));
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
      throw new Error(
        "Antigravity exact tool caps require the scoped CLI wrapper",
      );
    }
    // The marker tells the wrapper a cap was requested, so a cap that does not
    // arrive through the environment fails the run instead of running it
    // unrestricted.
    return [...restrictExecutionArgs(args, wrapper.wrapperPath), EXACT_CAP_ARG];
  }
  return args;
}

// Publishing into agy's HOME-level MCP config is a shared-file side effect, so
// it can be turned off without disabling the rest of the backend.
export function exposeOpenClawTools(
  cfg: Record<string, any> | undefined,
  providerId?: string,
): boolean {
  const backendConfig =
    cfg?.agents?.defaults?.cliBackends?.[providerId ?? GOOGLE_ANTIGRAVITY_PROVIDER_ID];
  const pluginConfig = resolvePluginConfig(cfg, providerId);
  const value = backendConfig?.exposeOpenClawTools ?? pluginConfig?.exposeOpenClawTools;
  return value !== false;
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
    // If we can't resolve the wrapper (unlikely — the module has to load
    // from somewhere), fall back to spawning raw agy. That drops the
    // context-strip optimisation but preserves core functionality.
    return { command: "agy", wrapperPath: null };
  }
}

type ExactCapWrapperConfigSnapshot = {
  command: string;
  args: readonly string[];
  resumeArgs: readonly string[];
};

function sameStringArray(left: unknown, right: readonly string[]): boolean {
  return (
    Array.isArray(left) &&
    left.length === right.length &&
    left.every((value, index) => typeof value === "string" && value === right[index])
  );
}

const EXACT_CAP_CONTINUATION_CONFIG_KEYS = [
  "sessionArgs",
  "forkArg",
  "resumeAtArg",
] as const;

function assertNoExactCapContinuationOverrides(
  value: Record<string, unknown>,
): void {
  for (const key of EXACT_CAP_CONTINUATION_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
      throw new Error(
        `Antigravity exact tool caps reject CLI ${key} override`,
      );
    }
  }
}

function assertExactCapBackendConfig(params: {
  backend: CliBackendPlugin;
  backendId: string;
  config: unknown;
  wrapper: { command: string; wrapperPath: string | null };
  snapshot: ExactCapWrapperConfigSnapshot | undefined;
}): void {
  const { backend, backendId, config, wrapper, snapshot } = params;
  const backendConfig = backend.config as {
    command?: unknown;
    args?: unknown;
    resumeArgs?: unknown;
    sessionArgs?: unknown;
    forkArg?: unknown;
    resumeAtArg?: unknown;
  };

  assertNoExactCapContinuationOverrides(backendConfig);

  if (
    !snapshot ||
    !wrapper.wrapperPath ||
    wrapper.command !== process.execPath ||
    snapshot.command !== wrapper.command ||
    snapshot.args[0] !== wrapper.wrapperPath ||
    snapshot.resumeArgs[0] !== wrapper.wrapperPath ||
    backendConfig.command !== snapshot.command ||
    !sameStringArray(backendConfig.args, snapshot.args) ||
    !sameStringArray(backendConfig.resumeArgs, snapshot.resumeArgs)
  ) {
    throw new Error("Antigravity exact tool caps require the scoped CLI wrapper");
  }

  const root = config as {
    agents?: { defaults?: { cliBackends?: unknown } };
  } | undefined;
  const entries = root?.agents?.defaults?.cliBackends;
  if (entries === undefined) return;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("Antigravity exact tool caps reject invalid CLI backend configuration");
  }

  const table = entries as Record<string, unknown>;
  const selected = table[backendId] ?? table[GOOGLE_ANTIGRAVITY_PROVIDER_ID];
  if (selected === undefined) return;
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
    throw new Error("Antigravity exact tool caps reject invalid CLI backend configuration");
  }

  const override = selected as Record<string, unknown>;
  assertNoExactCapContinuationOverrides(override);
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(override, key);
  if (hasOwn("command") && override.command !== snapshot.command) {
    throw new Error("Antigravity exact tool caps reject a CLI command override");
  }
  if (hasOwn("args") && !sameStringArray(override.args, snapshot.args)) {
    throw new Error("Antigravity exact tool caps reject a CLI args override");
  }
  if (hasOwn("resumeArgs") && !sameStringArray(override.resumeArgs, snapshot.resumeArgs)) {
    throw new Error("Antigravity exact tool caps reject CLI resume args override");
  }
}

export function buildGoogleAntigravityCliBackend(
  backendId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  _env: NodeJS.ProcessEnv = process.env,
): CliBackendPlugin {
  let exactCapWrapperConfigSnapshot: ExactCapWrapperConfigSnapshot | undefined;

  const backend: CliBackendPlugin = {
    id: backendId,
    modelProvider: backendId,
    liveTest: { defaultModelRef: `${backendId}/${GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID}` },
    nativeToolMode: "selectable",
    toolAvailabilityEnforcement: "prepare-execution",
    ownsNativeCompaction: true,
    // Ask openclaw to stand up its loopback MCP server and materialise a
    // config for this run. `gemini-system-settings` is the right mode of the
    // three available: it injects no CLI args (agy would reject claude's
    // `--mcp-config`/`--strict-mcp-config`), delivers the path through
    // GEMINI_CLI_SYSTEM_SETTINGS_PATH in the child env where prepareExecution
    // can read it, and resolves `${OPENCLAW_MCP_TOKEN}` to a literal before
    // writing, which agy needs because it performs no placeholder expansion.
    bundleMcp: true,
    bundleMcpMode: "gemini-system-settings",
    normalizeConfig: normalizeGoogleAntigravityBackendConfig,
    resolveExecutionArgs: resolveGoogleAntigravityExecutionArgs,
    prepareExecution: async (ctx) => {
      const cap = ctx.toolAvailability === undefined ? undefined : validateExactCap(ctx.toolAvailability);

      if (cap) {
        // The exact-cap acknowledgement is meaningful only when the command
        // that core will launch is our wrapper with the matching wrapper
        // prefix. A raw-agy fallback would otherwise receive the positive
        // acknowledgement but run with its ambient native tools.
        assertExactCapBackendConfig({
          backend,
          backendId,
          config: ctx.config,
          wrapper: resolveAgyWrapperInvocation(),
          snapshot: exactCapWrapperConfigSnapshot,
        });
      }

      // The wrapper (src/agy-strip-wrapper.ts) builds the per-run MCP config,
      // because openclaw's MCP capture attempt runs after this hook returns
      // and rewrites GEMINI_CLI_SYSTEM_SETTINGS_PATH with the bound capture
      // key. This hook only tells it whether to.
      const exposeTools = exposeOpenClawTools(
        ctx.config as Record<string, any> | undefined,
        backendId,
      );

      return {
        ...(cap ? { toolAvailabilityEnforced: true } : {}),
        env: {
          OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: String(exposeTools),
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
    config: (() => {
      // Point openclaw at `node <wrapper>` instead of raw agy so the
      // openclaw:ctx channel-context blocks openclaw prepends to every turn
      // are removed before agy sees the prompt. agy has its own conversation
      // SQLite (`--conversation <id>`) so re-sending the channel context
      // every turn is duplicate history — see src/prompt-strip.ts.
      const wrap = resolveAgyWrapperInvocation();
      const wrapperPrefix = wrap.wrapperPath ? [wrap.wrapperPath] : [];
      return {
      command: wrap.command,
      args: [
        ...wrapperPrefix,
        "--print",
        "{prompt}",
        "--print-timeout",
        DEFAULT_PRINT_TIMEOUT,
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--dangerously-skip-permissions",
      ],
      resumeArgs: [
        ...wrapperPrefix,
        "--conversation",
        "{sessionId}",
        "--print",
        "{prompt}",
        "--print-timeout",
        DEFAULT_PRINT_TIMEOUT,
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--dangerously-skip-permissions",
      ],
      output: "jsonl",
      input: "arg",
      // agy exposes no image flag and its stream-json input rejects non-text
      // content blocks, so openclaw stages images and appends their paths to
      // the prompt (the `imageArg`-unset path in its CLI runner). Staging into
      // the workspace keeps them inside the directory agy is allowed to open
      // with `view_file`; the "temp" scope would land outside it.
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
      };
    })(),
  };

  // Keep an immutable copy of the wrapper-owned argv contract. The live
  // backend config can be normalized or replaced by core before preparation;
  // exact-cap validation must compare against this plugin-owned baseline.
  const configured = backend.config as {
    command?: unknown;
    args?: unknown;
    resumeArgs?: unknown;
  };
  if (
    typeof configured.command === "string" &&
    Array.isArray(configured.args) &&
    Array.isArray(configured.resumeArgs) &&
    configured.args.every((value): value is string => typeof value === "string") &&
    configured.resumeArgs.every((value): value is string => typeof value === "string")
  ) {
    exactCapWrapperConfigSnapshot = {
      command: configured.command,
      args: [...configured.args],
      resumeArgs: [...configured.resumeArgs],
    };
  }

  (backend as any).parseJsonlEvent = parseGoogleAntigravityJsonlEvent;
  // No `manualCompaction`: agy exposes no compaction command. Its slash-command
  // surface is /agents /changelog /config /credits /effort /help /hooks /model
  // /permissions /skills /usage, with nothing that compacts, and `/compact` is
  // answered as ordinary chat. A control operation that merely asked the model
  // to "summarise this conversation" would *append* a summary turn rather than
  // shrink anything, while reporting success to openclaw. The bundled
  // google-gemini-cli backend takes the same shape: `ownsNativeCompaction`
  // without a manual control operation, so `/compact` fails loudly instead of
  // silently doing nothing.

  return backend;
}
