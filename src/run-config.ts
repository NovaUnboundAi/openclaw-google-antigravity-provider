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
// The directory is private (0700) and reused across runs; see buildRunConfig.

import { createHash } from "node:crypto";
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

export type BuildRunConfigParams = {
  readonly cwd: string;
  /** openclaw's materialised MCP settings (GEMINI_CLI_SYSTEM_SETTINGS_PATH). */
  readonly mcpSettingsPath?: string;
  readonly exposeTools: boolean;
  readonly systemPrompt?: string;
  readonly tmpDir?: string;
};

export type RunConfig = {
  readonly dir: string;
  readonly mcpServers: readonly string[];
  readonly ruleFiles: number;
  /** False when another run held the stable directory and a throwaway one was used. */
  readonly reused: boolean;
  readonly cleanup: () => Promise<void>;
};

// Stable directories unused for this long are removed by later runs.
export const STALE_RUN_DIR_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_FILE = ".lock";

async function readMcpServers(
  settingsPath: string | undefined,
): Promise<Record<string, Record<string, unknown>>> {
  if (!settingsPath) return {};
  let raw: string;
  try {
    raw = await fsp.readFile(settingsPath, "utf8");
  } catch {
    return {};
  }
  try {
    return buildInjectedServers(JSON.parse(raw));
  } catch {
    // eslint-disable-next-line no-console
    console.warn(
      `[google-antigravity-cli] ignoring unreadable MCP settings at ${settingsPath}; this run has no OpenClaw tools`,
    );
    return {};
  }
}

function writePrivate(file: string, data: string): Promise<void> {
  return fsp.writeFile(file, data, { encoding: "utf8", mode: 0o600 });
}

// The per-user parent of the stable directories. Refuses a path another user
// could have planted or can write to.
async function privateBase(tmpDir: string): Promise<string | undefined> {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const base = path.join(tmpDir, `openclaw-agy-${uid ?? "user"}`);
  await fsp.mkdir(base, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(base);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0)) return undefined;
  return base;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Exclusive use of a stable directory for one run. A lock left by a process
// that no longer exists is taken over.
async function acquireLock(dir: string): Promise<boolean> {
  const lock = path.join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fsp.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number.parseInt(await fsp.readFile(lock, "utf8").catch(() => ""), 10);
      if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) return false;
      await fsp.rm(lock, { force: true });
    }
  }
  return false;
}

async function pruneStaleDirs(base: string, keep: string): Promise<void> {
  const now = Date.now();
  for (const name of await fsp.readdir(base).catch(() => [] as string[])) {
    const dir = path.join(base, name);
    if (dir === keep) continue;
    try {
      const stat = await fsp.lstat(dir);
      if (!stat.isDirectory() || now - stat.mtimeMs < STALE_RUN_DIR_MS) continue;
      if (!(await acquireLock(dir))) continue;
      await fsp.rm(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}

async function writeRunFiles(params: {
  dir: string;
  cwd: string;
  servers: Record<string, Record<string, unknown>>;
  prompt: string;
}): Promise<number> {
  const agentsDir = path.join(params.dir, ".agents");
  const rulesDir = path.join(agentsDir, "rules");
  await fsp.mkdir(rulesDir, { recursive: true, mode: 0o700 });

  const names = Object.keys(params.servers);
  const mcpPath = path.join(agentsDir, "mcp_config.json");
  if (names.length > 0) {
    await writePrivate(mcpPath, `${JSON.stringify({ mcpServers: params.servers }, null, 2)}\n`);
  } else {
    await fsp.rm(mcpPath, { force: true });
  }

  const rules = new Map<string, string>();
  rules.set("openclaw-00-run.md", buildRunNotice({ runDir: params.dir, cwd: params.cwd, mcpServerNames: names }));
  if (params.prompt) {
    const bounded = Buffer.byteLength(params.prompt, "utf8") > MAX_SYSTEM_PROMPT_BYTES
      ? `${chunkUtf8(params.prompt, MAX_SYSTEM_PROMPT_BYTES)[0]}\n[truncated]`
      : params.prompt;
    const chunks = chunkUtf8(bounded);
    for (let i = 0; i < chunks.length; i += 1) {
      const index = String(i + 1).padStart(3, "0");
      const title = chunks.length > 1
        ? `OpenClaw system instructions (part ${i + 1} of ${chunks.length})`
        : "OpenClaw system instructions";
      rules.set(`openclaw-${index}-system.md`, ruleFile(title, chunks[i]!));
    }
  }
  for (const name of await fsp.readdir(rulesDir)) {
    if (!rules.has(name)) await fsp.rm(path.join(rulesDir, name), { force: true });
  }
  for (const [name, content] of rules) {
    const file = path.join(rulesDir, name);
    const current = await fsp.readFile(file, "utf8").catch(() => undefined);
    if (current !== content) await writePrivate(file, content);
  }
  return rules.size;
}

// Returns undefined when the run needs no private configuration at all.
//
// agy only reuses its prompt cache from one turn to the next when the
// `--add-dir` path and every rule file are byte-identical; a fresh directory
// per run made every call pay for the whole conversation again. The directory
// is therefore derived from what goes into the rules (working directory, MCP
// server names, system prompt) and reused while that stays the same. Only the
// MCP file, which carries this run's bearer token, changes per run, and it is
// removed when the run ends. A run that finds the directory in use by another
// live run gets a throwaway directory instead.
export async function buildRunConfig(params: BuildRunConfigParams): Promise<RunConfig | undefined> {
  const servers = params.exposeTools ? await readMcpServers(params.mcpSettingsPath) : {};
  const prompt = params.systemPrompt?.trim() ?? "";
  if (Object.keys(servers).length === 0 && !prompt) return undefined;
  const names = Object.keys(servers);
  const tmpDir = params.tmpDir ?? os.tmpdir();

  const key = createHash("sha256")
    .update(JSON.stringify([params.cwd, [...names].sort(), prompt]))
    .digest("hex")
    .slice(0, 24);
  const base = await privateBase(tmpDir).catch(() => undefined);
  let dir: string | undefined;
  if (base) {
    const stable = path.join(base, key);
    await fsp.mkdir(stable, { recursive: true, mode: 0o700 });
    if (await acquireLock(stable)) dir = stable;
  }
  const reused = dir !== undefined;
  if (!dir) {
    dir = await fsp.mkdtemp(path.join(tmpDir, "openclaw-agy-run-"));
    await fsp.chmod(dir, 0o700);
  }
  const runDir = dir;

  const cleanup = async () => {
    if (!reused) {
      await fsp.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await fsp.rm(path.join(runDir, ".agents", "mcp_config.json"), { force: true }).catch(() => undefined);
    const now = new Date();
    await fsp.utimes(runDir, now, now).catch(() => undefined);
    await fsp.rm(path.join(runDir, LOCK_FILE), { force: true }).catch(() => undefined);
    if (base) await pruneStaleDirs(base, runDir);
  };
  try {
    const ruleFiles = await writeRunFiles({ dir: runDir, cwd: params.cwd, servers, prompt });
    return { dir: runDir, mcpServers: names, ruleFiles, reused, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
