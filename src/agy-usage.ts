// Account quota from `agy usage --output-format json`.
//
// agy 1.5.30 prints one JSON object:
//
//   { "status": "SUCCESS", "response": "<tab-separated text>",
//     "command": { "name": "usage", "data": {
//       "description": "…",
//       "groups": [ { "name": "Gemini Models", "description": "…",
//         "buckets": [ { "id": "gemini-weekly", "name": "Weekly Limit Remaining",
//           "window": "weekly", "remaining_fraction": 0.85,
//           "reset_time": "2026-12-19T14:34:34Z" } ] } ] } } }
//
// Two consumers share it: OpenClaw's provider-usage surfaces (`/usage`, status
// snapshots) through the provider's usage hooks, and `/antigravity usage`.

import { runAgy, waitUnlessAborted, type AgyRunner } from "./agy-exec.ts";

export type AgyQuotaBucket = {
  readonly group: string;
  readonly name: string;
  readonly window?: string;
  /** 0..1; absent when agy has no data or reports a counted balance instead. */
  readonly remainingFraction?: number;
  readonly resetAtMs?: number;
};

export type AgyUsage = {
  readonly buckets: readonly AgyQuotaBucket[];
  readonly fetchedAt: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// Returns undefined when the output is not agy's usage JSON at all, and an
// Error when agy answered but reported a failure.
export function parseAgyUsageOutput(stdout: string, now = Date.now()): AgyUsage | Error | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) return undefined;
  let root: Record<string, unknown> | undefined;
  try {
    root = asRecord(JSON.parse(stdout.slice(start)));
  } catch {
    return undefined;
  }
  if (!root) return undefined;
  if (root.status === "ERROR" || root.status === "FAILED") {
    return new Error(asText(root.error) ?? asText(root.response) ?? "agy usage failed");
  }
  const groups = asRecord(asRecord(root.command)?.data)?.groups;
  if (!Array.isArray(groups)) return undefined;

  const buckets: AgyQuotaBucket[] = [];
  for (const rawGroup of groups) {
    const group = asRecord(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    const groupName = asText(group.name) ?? "Antigravity";
    for (const rawBucket of group.buckets) {
      const bucket = asRecord(rawBucket);
      if (!bucket) continue;
      const fraction = bucket.remaining_fraction;
      const resetAtMs = Date.parse(asText(bucket.reset_time) ?? "");
      const window = asText(bucket.window);
      buckets.push({
        group: groupName,
        name: asText(bucket.name) ?? asText(bucket.id) ?? "Quota",
        ...(window ? { window } : {}),
        ...(typeof fraction === "number" && Number.isFinite(fraction)
          ? { remainingFraction: Math.max(0, Math.min(1, fraction)) }
          : {}),
        ...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
      });
    }
  }
  return { buckets, fetchedAt: now };
}

const WINDOW_LABELS: Record<string, string> = {
  weekly: "Week",
  daily: "Day",
  hourly: "Hour",
  monthly: "Month",
};

export type AgyUsageWindow = {
  label: string;
  groupLabel?: string;
  usedPercent: number;
  resetAt?: number;
};

// OpenClaw's provider-neutral shape: one resettable window per bucket, as a
// used percentage. Buckets without a fraction cannot be expressed and are
// left out.
export function toUsageWindows(usage: AgyUsage): AgyUsageWindow[] {
  const windows: AgyUsageWindow[] = [];
  for (const bucket of usage.buckets) {
    if (bucket.remainingFraction === undefined) continue;
    windows.push({
      label: (bucket.window && WINDOW_LABELS[bucket.window.toLowerCase()]) ?? bucket.window ?? bucket.name,
      groupLabel: bucket.group,
      usedPercent: Math.round((1 - bucket.remainingFraction) * 1000) / 10,
      ...(bucket.resetAtMs !== undefined ? { resetAt: bucket.resetAtMs } : {}),
    });
  }
  return windows;
}

export function formatAgyUsageText(usage: AgyUsage): string {
  if (usage.buckets.length === 0) return "agy reported no quota buckets for this account.";
  return usage.buckets
    .map((bucket) => {
      const remaining =
        bucket.remainingFraction === undefined
          ? "quota info unavailable"
          : `${Math.round(bucket.remainingFraction * 100)}% remaining`;
      const reset =
        bucket.resetAtMs === undefined ? "" : `, resets ${new Date(bucket.resetAtMs).toISOString()}`;
      const window = bucket.window ? ` (${bucket.window})` : "";
      return `${bucket.group}${window}: ${remaining}${reset}`;
    })
    .join("\n");
}

// `agy usage` phones home (about 3 s warm). OpenClaw gives a usage provider
// 5 s, so a slow answer is kept for the next request instead of being thrown
// away with the caller's deadline.
export const USAGE_CACHE_TTL_MS = 60_000;
export const USAGE_FETCH_TIMEOUT_MS = 20_000;

let cached: AgyUsage | undefined;
let inFlight: Promise<AgyUsage> | undefined;
let generation = 0;

export function clearAgyUsageCache(): void {
  cached = undefined;
  inFlight = undefined;
  generation += 1;
}

export type GetAgyUsageOptions = {
  readonly command?: string;
  readonly signal?: AbortSignal;
  readonly runner?: AgyRunner;
  readonly now?: () => number;
  readonly ttlMs?: number;
};

export async function getAgyUsage(options: GetAgyUsageOptions = {}): Promise<AgyUsage> {
  const now = options.now ?? Date.now;
  if (cached && now() - cached.fetchedAt < (options.ttlMs ?? USAGE_CACHE_TTL_MS)) return cached;
  if (!inFlight) {
    const runner = options.runner ?? runAgy;
    const startedIn = generation;
    inFlight = (async () => {
      const result = await runner({
        ...(options.command ? { command: options.command } : {}),
        args: ["usage", "--output-format", "json"],
        timeoutMs: USAGE_FETCH_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
      });
      const parsed = parseAgyUsageOutput(result.stdout, now());
      if (parsed instanceof Error) throw parsed;
      if (!parsed) {
        const detail = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/, 1)[0] ?? "";
        throw new Error(detail ? `agy usage failed: ${detail}` : "agy usage returned no quota data");
      }
      if (startedIn === generation) cached = parsed;
      return parsed;
    })().finally(() => {
      if (startedIn === generation) inFlight = undefined;
    });
    // A caller that stopped waiting must not turn a late failure into an
    // unhandled rejection.
    inFlight.catch(() => undefined);
  }
  return await waitUnlessAborted(inFlight, options.signal);
}
