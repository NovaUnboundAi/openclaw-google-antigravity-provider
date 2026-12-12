// Translates OpenClaw's MCP server definitions into agy's schema.
//
// OpenClaw runs a loopback HTTP MCP server exposing its own tools and, in the
// `gemini-system-settings` bundle mode, materialises it into a settings file
// with `${OPENCLAW_MCP_TOKEN}` already resolved to a literal (agy performs no
// placeholder expansion):
//
//   { mcpServers: { openclaw: { type: "http",
//       url: "http://127.0.0.1:<port>/mcp", alwaysLoad: true,
//       headers: { Authorization: "Bearer <token>" } } } }
//
// src/run-config.ts writes the translated servers into a private per-run
// `.agents/mcp_config.json` that agy loads through `--add-dir`.
//
// Plugin versions up to 0.3.x merged these servers into the user's
// HOME-level ~/.gemini/config/mcp_config.json under the `openclaw__` prefix.
// `removeLegacyBridgeEntries` cleans up whatever a crashed run of those
// versions left behind, and never rewrites a file it cannot parse.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Reserved prefix for entries this plugin owns. Anything under it is ours to
// replace or delete; every other key belongs to the user and is preserved.
export const OPENCLAW_MCP_SERVER_PREFIX = "openclaw__";

export function resolveAgyMcpConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, ".gemini", "config", "mcp_config.json");
}

// agy's server schema differs from the one openclaw materialises:
//   url        -> serverUrl   (agy names the remote transport differently)
//   type/trust -> dropped     (agy infers transport from command vs serverUrl)
//   excludeTools -> disabledTools
// `includeTools` has no agy equivalent and is dropped; agy can only deny.
export function translateServerToAgy(
  server: unknown,
): Record<string, unknown> | undefined {
  if (!server || typeof server !== "object" || Array.isArray(server)) return undefined;
  const src = server as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof src.command === "string") out.command = src.command;
  if (Array.isArray(src.args) && src.args.every((a) => typeof a === "string")) {
    out.args = [...(src.args as string[])];
  }
  if (typeof src.cwd === "string") out.cwd = src.cwd;
  if (src.env && typeof src.env === "object" && !Array.isArray(src.env)) out.env = { ...src.env };

  const url = typeof src.url === "string" ? src.url : undefined;
  const serverUrl = typeof src.serverUrl === "string" ? src.serverUrl : url;
  if (serverUrl) out.serverUrl = serverUrl;
  if (src.headers && typeof src.headers === "object" && !Array.isArray(src.headers)) {
    out.headers = { ...src.headers };
  }

  const excluded = Array.isArray(src.excludeTools)
    ? (src.excludeTools as unknown[]).filter((t): t is string => typeof t === "string")
    : [];
  if (excluded.length > 0) out.disabledTools = [...new Set(excluded)].sort();

  // Neither transport present means nothing agy can connect to.
  if (typeof out.command !== "string" && typeof out.serverUrl !== "string") return undefined;
  return out;
}

// Reads openclaw's materialised settings and returns the agy-shaped servers,
// each name prefixed with `prefix` (empty for the private per-run config).
export function buildInjectedServers(
  settings: unknown,
  prefix: string = OPENCLAW_MCP_SERVER_PREFIX,
): Record<string, Record<string, unknown>> {
  if (!settings || typeof settings !== "object") return {};
  const servers = (settings as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers as Record<string, unknown>)) {
    const translated = translateServerToAgy(server);
    if (translated) out[`${prefix}${name}`] = translated;
  }
  return out;
}

function isOwned(key: string): boolean {
  return key.startsWith(OPENCLAW_MCP_SERVER_PREFIX);
}

// Replaces every owned entry with the given set, leaving user entries intact.
// Dropping stale owned entries first is what keeps a crashed run from leaving
// a dead loopback port behind for the next one.
export function mergeAgyMcpServers(
  existing: unknown,
  injected: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const servers =
    base.mcpServers && typeof base.mcpServers === "object" && !Array.isArray(base.mcpServers)
      ? { ...(base.mcpServers as Record<string, unknown>) }
      : {};
  for (const key of Object.keys(servers)) if (isOwned(key)) delete servers[key];
  Object.assign(servers, injected);
  return { ...base, mcpServers: servers };
}

export function stripOwnedServers(existing: unknown): Record<string, unknown> {
  return mergeAgyMcpServers(existing, {});
}

export function countOwnedServers(existing: unknown): number {
  if (!existing || typeof existing !== "object") return 0;
  const servers = (existing as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== "object") return 0;
  return Object.keys(servers as Record<string, unknown>).filter(isOwned).length;
}

export type McpBridgeIo = {
  readonly readFile: (p: string) => Promise<string>;
  readonly writeFile: (p: string, data: string) => Promise<void>;
  readonly mkdir: (p: string) => Promise<void>;
};

const defaultIo: McpBridgeIo = {
  readFile: (p) => fsp.readFile(p, "utf8"),
  // 0o600: the file carries the loopback bearer token.
  writeFile: async (p, data) => {
    const tmp = `${p}.openclaw-${process.pid}.tmp`;
    await fsp.writeFile(tmp, data, { encoding: "utf8", mode: 0o600 });
    try {
      await fsp.rename(tmp, p);
    } catch (error) {
      // Rename can fail for EACCES / EXDEV / EPERM. Clean up the temp so
      // repeated failures don't accumulate under the user's HOME.
      await fsp.unlink(tmp).catch(() => undefined);
      throw error;
    }
  },
  mkdir: async (p) => {
    await fsp.mkdir(p, { recursive: true });
  },
};

// Removes `openclaw__*` entries an older plugin version left in the user's
// HOME-level agy config. Returns the number removed. A file that is missing,
// unreadable, or not strict JSON (agy itself accepts comments and trailing
// commas) is left exactly as it is.
export async function removeLegacyBridgeEntries(
  agyConfigPath: string,
  io: McpBridgeIo = defaultIo,
): Promise<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await io.readFile(agyConfigPath));
  } catch {
    return 0;
  }
  const owned = countOwnedServers(parsed);
  if (owned === 0) return 0;
  await io.writeFile(agyConfigPath, `${JSON.stringify(stripOwnedServers(parsed), null, 2)}\n`);
  return owned;
}
