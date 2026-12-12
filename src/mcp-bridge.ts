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

// Prefix of the entries plugin versions up to 0.3.x wrote into the user's
// file. Only the legacy cleanup still looks for it.
export const LEGACY_MCP_SERVER_PREFIX = "openclaw__";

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

// Reads openclaw's materialised settings and returns the agy-shaped servers
// under their own names, for the private per-run config.
export function buildInjectedServers(settings: unknown): Record<string, Record<string, unknown>> {
  const servers = isPlainObject(settings) ? settings.mcpServers : undefined;
  if (!isPlainObject(servers)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers)) {
    const translated = translateServerToAgy(server);
    if (translated) out[name] = translated;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Replaces the file atomically; 0o600 because agy's config can hold tokens.
async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const tmp = `${filePath}.openclaw-${process.pid}.tmp`;
  await fsp.writeFile(tmp, data, { encoding: "utf8", mode: 0o600 });
  try {
    await fsp.rename(tmp, filePath);
  } catch (error) {
    // Do not let failed renames (EACCES / EXDEV / EPERM) pile up temp files
    // under the user's HOME.
    await fsp.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

// Removes `openclaw__*` entries an older plugin version left in the user's
// HOME-level agy config. Returns the number removed. A file that is missing,
// unreadable, or not strict JSON (agy itself accepts comments and trailing
// commas) is left exactly as it is, and so is one without leftovers.
export async function removeLegacyBridgeEntries(agyConfigPath: string): Promise<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(agyConfigPath, "utf8"));
  } catch {
    return 0;
  }
  const servers = isPlainObject(parsed) ? parsed.mcpServers : undefined;
  if (!isPlainObject(parsed) || !isPlainObject(servers)) return 0;
  const kept = Object.entries(servers).filter(([name]) => !name.startsWith(LEGACY_MCP_SERVER_PREFIX));
  const removed = Object.keys(servers).length - kept.length;
  if (removed === 0) return 0;
  await writeFileAtomic(
    agyConfigPath,
    `${JSON.stringify({ ...parsed, mcpServers: Object.fromEntries(kept) }, null, 2)}\n`,
  );
  return removed;
}
