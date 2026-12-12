import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export type AgyProbeResult = { ok: true; path: string } | { ok: false; reason: string };

// Checks that an `agy` binary is on PATH. `agy --help` phones home and can
// take 30-45 s on a cold cache, which is impractical inside a synchronous
// auth wizard, so this only asks `which` / `where`. Whether agy is signed in
// shows up on the first turn or `agy models` call.
function findAgyOnPath(command = "agy"): SpawnSyncReturns<string> {
  return spawnSync(process.platform === "win32" ? "where" : "which", [command], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
}

// The probe runs on every synthetic-auth resolution; installing or removing
// agy is rare, so a short cache avoids spawning a process per request.
const PROBE_CACHE_TTL_MS = 60_000;
let cachedProbe: { result: AgyProbeResult; expiresAt: number } | undefined;

export function clearAgyProbeCache(): void {
  cachedProbe = undefined;
}

// Pass `runner` to evaluate a specific lookup result; that path is not cached.
export function probeAgy(
  runner?: () => SpawnSyncReturns<string>,
  now: () => number = Date.now,
): AgyProbeResult {
  if (runner) return evaluateProbe(runner());
  if (cachedProbe && cachedProbe.expiresAt > now()) return cachedProbe.result;
  const result = evaluateProbe(findAgyOnPath());
  cachedProbe = { result, expiresAt: now() + PROBE_CACHE_TTL_MS };
  return result;
}

function evaluateProbe(result: SpawnSyncReturns<string>): AgyProbeResult {
  if (result.error) {
    return { ok: false, reason: `agy CLI not found on PATH: ${result.error.message}` };
  }
  const found = String(result.stdout ?? "").trim().split(/\r?\n/, 1)[0] ?? "";
  if (result.status !== 0 || !found) {
    const stderr = String(result.stderr ?? "").trim();
    return {
      ok: false,
      reason:
        `agy not found on PATH (exit ${String(result.status)})` +
        (stderr
          ? `: ${stderr}`
          : ". Install it from https://antigravity.google/docs/cli/install/ and sign in by running `agy` once."),
    };
  }
  return { ok: true, path: found };
}
