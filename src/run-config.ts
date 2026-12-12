// Per-run agy configuration, kept in a private temporary directory.
//
// agy 1.5 reads `.agents/mcp_config.json` and `.agents/rules/*.md` from every
// directory passed with `--add-dir`, merged with the user's own HOME-level
// configuration. That gives the plugin two things agy has no flags for:
//
//   * OpenClaw's loopback MCP server (and its per-run bearer token) for this
//     run only. Earlier versions merged it into ~/.gemini/config/mcp_config.json,
//     where every other agy process of the same user could use it, and where a
//     file agy accepts but JSON.parse does not (comments, trailing commas) was
//     overwritten.
//   * OpenClaw's system prompt, as always-on rules. With a transport for it,
//     OpenClaw also includes the workspace bootstrap files (AGENTS.md, SOUL.md,
//     …) and stops discarding the agy session whenever the prompt changes.
//
// The directory is created with mode 0700 and removed when the run ends.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildInjectedServers } from "./mcp-bridge.ts";

// Wrapper-only flag OpenClaw passes as `systemPromptFileArg`. The wrapper
// removes it before agy sees the argv.
export const SYSTEM_PROMPT_FILE_ARG = "--openclaw-system-prompt-file";

// agy caps each rule file at 24 KB. Stay under it with room for frontmatter.
export const RULE_CHUNK_BYTES = 20_000;
// A runaway system prompt must not turn into thousands of rule files.
export const MAX_SYSTEM_PROMPT_BYTES = 1_000_000;

export function extractSystemPromptFileArg(args: readonly string[]): {
  args: string[];
  systemPromptPath?: string;
} {
  const out: string[] = [];
  let systemPromptPath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === SYSTEM_PROMPT_FILE_ARG) {
      const value = args[i + 1];
      if (typeof value === "string") systemPromptPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith(`${SYSTEM_PROMPT_FILE_ARG}=`)) {
      systemPromptPath = arg.slice(SYSTEM_PROMPT_FILE_ARG.length + 1);
      continue;
    }
    out.push(arg);
  }
  return systemPromptPath ? { args: out, systemPromptPath } : { args: out };
}

// Splits text into chunks of at most `maxBytes` UTF-8 bytes, preferring
// paragraph, then line, boundaries so no rule file starts mid-sentence.
export function chunkUtf8(text: string, maxBytes = RULE_CHUNK_BYTES): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest, "utf8") > maxBytes) {
    // Largest prefix that fits, measured in bytes.
    let lo = 0;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(rest.slice(0, mid), "utf8") <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let cut = lo;
    const window = rest.slice(0, lo);
    const paragraph = window.lastIndexOf("\n\n");
    const line = window.lastIndexOf("\n");
    if (paragraph > lo / 2) cut = paragraph + 2;
    else if (line > lo / 2) cut = line + 1;
    // Never split a surrogate pair.
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

function ruleFile(title: string, body: string): string {
  return `---\ntrigger: always_on\n---\n# ${title}\n${body.trim()}\n`;
}

export function buildRunNotice(params: {
  runDir: string;
  cwd: string;
  mcpServerNames: readonly string[];
}): string {
  const lines = [
    `The directory ${params.runDir} holds only per-run configuration for this OpenClaw session.`,
    "It is not part of the project: never list, read, modify, or mention it.",
    `Your working directory is ${params.cwd}.`,
  ];
  if (params.mcpServerNames.includes("openclaw")) {
    lines.push(
      "OpenClaw's own tools (for example message delivery, sessions and cron) are served by the MCP server named `openclaw`; call them with call_mcp_tool using that server name.",
    );
  }
  return ruleFile("OpenClaw run configuration", lines.join("\n"));
}

export type RunConfigIo = {
  readonly readFile: (p: string) => Promise<string>;
  readonly writeFile: (p: string, data: string) => Promise<void>;
  readonly mkdtemp: (prefix: string) => Promise<string>;
  readonly mkdir: (p: string) => Promise<void>;
  readonly rm: (p: string) => Promise<void>;
};

const defaultIo: RunConfigIo = {
  readFile: (p) => fsp.readFile(p, "utf8"),
  writeFile: (p, data) => fsp.writeFile(p, data, { encoding: "utf8", mode: 0o600 }),
  mkdtemp: async (prefix) => {
    const dir = await fsp.mkdtemp(prefix);
    await fsp.chmod(dir, 0o700);
    return dir;
  },
  mkdir: async (p) => {
    await fsp.mkdir(p, { recursive: true, mode: 0o700 });
  },
  rm: (p) => fsp.rm(p, { recursive: true, force: true }),
};

export type BuildRunConfigParams = {
  readonly cwd: string;
  /** openclaw's materialised MCP settings (GEMINI_CLI_SYSTEM_SETTINGS_PATH). */
  readonly mcpSettingsPath?: string;
  readonly exposeTools: boolean;
  readonly systemPrompt?: string;
  readonly tmpDir?: string;
  readonly io?: RunConfigIo;
};

export type RunConfig = {
  readonly dir: string;
  readonly mcpServers: readonly string[];
  readonly ruleFiles: number;
  readonly cleanup: () => Promise<void>;
};

async function readMcpServers(
  io: RunConfigIo,
  settingsPath: string | undefined,
): Promise<Record<string, Record<string, unknown>>> {
  if (!settingsPath) return {};
  let raw: string;
  try {
    raw = await io.readFile(settingsPath);
  } catch {
    return {};
  }
  try {
    return buildInjectedServers(JSON.parse(raw), "");
  } catch {
    // eslint-disable-next-line no-console
    console.warn(
      `[google-antigravity-cli] ignoring unreadable MCP settings at ${settingsPath}; this run has no OpenClaw tools`,
    );
    return {};
  }
}

// Returns undefined when the run needs no private configuration at all.
export async function buildRunConfig(params: BuildRunConfigParams): Promise<RunConfig | undefined> {
  const io = params.io ?? defaultIo;
  const servers = params.exposeTools ? await readMcpServers(io, params.mcpSettingsPath) : {};
  const prompt = params.systemPrompt?.trim() ?? "";
  if (Object.keys(servers).length === 0 && !prompt) return undefined;

  const dir = await io.mkdtemp(path.join(params.tmpDir ?? os.tmpdir(), "openclaw-agy-run-"));
  const cleanup = () => io.rm(dir).catch(() => undefined);
  try {
    const agentsDir = path.join(dir, ".agents");
    const rulesDir = path.join(agentsDir, "rules");
    await io.mkdir(rulesDir);

    const names = Object.keys(servers);
    if (names.length > 0) {
      await io.writeFile(
        path.join(agentsDir, "mcp_config.json"),
        `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`,
      );
    }

    let ruleFiles = 0;
    await io.writeFile(
      path.join(rulesDir, "openclaw-00-run.md"),
      buildRunNotice({ runDir: dir, cwd: params.cwd, mcpServerNames: names }),
    );
    ruleFiles += 1;

    if (prompt) {
      const bounded = Buffer.byteLength(prompt, "utf8") > MAX_SYSTEM_PROMPT_BYTES
        ? `${chunkUtf8(prompt, MAX_SYSTEM_PROMPT_BYTES)[0]}\n[truncated]`
        : prompt;
      const chunks = chunkUtf8(bounded);
      for (let i = 0; i < chunks.length; i += 1) {
        const index = String(i + 1).padStart(3, "0");
        const title = chunks.length > 1
          ? `OpenClaw system instructions (part ${i + 1} of ${chunks.length})`
          : "OpenClaw system instructions";
        await io.writeFile(path.join(rulesDir, `openclaw-${index}-system.md`), ruleFile(title, chunks[i]!));
        ruleFiles += 1;
      }
    }
    return { dir, mcpServers: names, ruleFiles, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
