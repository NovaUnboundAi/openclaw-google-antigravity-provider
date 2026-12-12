// Translates agy's tool calls into the names and argument keys OpenClaw
// understands, the way the Claude CLI reports them.
//
// OpenClaw renders a CLI tool call (Telegram's verbose tool lines, the Control
// UI, trajectories) from its name and arguments, and treats names differently:
//
//   * `mcp__openclaw__<tool>` is one of OpenClaw's own tools reached through
//     the loopback MCP server. Core correlates it with the loopback request,
//     shows it under the tool's own name, and does its bookkeeping once.
//   * Anything else is a native CLI tool. `Bash`, `Read`, `Write` and `Edit`
//     have display specs (the command or path becomes the detail line); other
//     names fall back to generic keys such as `command`, `path`, `url`, `query`.
//
// agy reports every MCP call as `call_mcp_tool { ServerName, ToolName,
// Arguments }` and native tools as `run_command { CommandLine }`,
// `read_file { Path }` and so on. Passed through unchanged, OpenClaw sees an
// unknown native tool with no recognisable arguments: the tool line shows no
// detail, and OpenClaw's own tools are counted as native calls.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// agy native tool → the Claude CLI name OpenClaw already knows.
const NATIVE_NAMES: Readonly<Record<string, string>> = {
  run_command: "Bash",
  read_file: "Read",
  view_file: "Read",
  write_file: "Write",
  write_to_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
};

// agy argument key → the generic key OpenClaw's display reads.
const KEY_ALIASES: Readonly<Record<string, string>> = {
  CommandLine: "command",
  Cwd: "cwd",
  Path: "path",
  AbsolutePath: "path",
  TargetFile: "path",
  File: "path",
  FilePath: "path",
  DirectoryPath: "path",
  SearchPath: "path",
  SearchDirectory: "path",
  Url: "url",
  URL: "url",
  Query: "query",
  Pattern: "pattern",
};

function lowerFirst(key: string): string {
  return key.length > 0 ? `${key[0]!.toLowerCase()}${key.slice(1)}` : key;
}

function normalizeNativeArgs(name: string, raw: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const alias = KEY_ALIASES[key] ?? lowerFirst(key);
    if (!(alias in args)) args[alias] = value;
  }
  // The Claude CLI's file tools carry `file_path`; OpenClaw reads it for native
  // file reads (for example to record that a skill's SKILL.md was used).
  if ((name === "Read" || name === "Write" || name === "Edit") && typeof args.path === "string") {
    args.file_path ??= args.path;
  }
  return args;
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Not JSON: fall through.
    }
  }
  return {};
}

export type DisplayToolCall = { name: string; args?: Record<string, unknown> };

export function toOpenClawToolCall(agyName: string, parameters: unknown): DisplayToolCall {
  const params = isRecord(parameters) ? parameters : undefined;
  if (agyName === "call_mcp_tool" && params) {
    const server = typeof params.ServerName === "string" ? params.ServerName.trim() : "";
    const tool = typeof params.ToolName === "string" ? params.ToolName.trim() : "";
    if (server && tool) {
      return { name: `mcp__${server}__${tool}`, args: parseArguments(params.Arguments) };
    }
  }
  const name = NATIVE_NAMES[agyName] ?? agyName;
  return params ? { name, args: normalizeNativeArgs(name, params) } : { name };
}
