// One place that runs short agy subcommands (`agy models`, `agy usage`,
// `agy conversations clean`, one-shot `--print` runs) for the gateway process.
//
// Every caller needs the same things: no shell, a hard timeout, cancellation
// through an AbortSignal, and output that cannot grow without bound. Agent
// turns do not come through here; OpenClaw spawns those itself through
// src/agy-strip-wrapper.ts.

import { spawn } from "node:child_process";

export type AgyRunOptions = {
  readonly command?: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Per stream; output beyond it is dropped. */
  readonly maxOutputBytes?: number;
};

export type AgyRunResult = {
  readonly stdout: string;
  readonly stderr: string;
  /** null when a signal ended the process. */
  readonly exitCode: number | null;
};

export type AgyRunner = (options: AgyRunOptions) => Promise<AgyRunResult>;

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

export function abortError(): Error {
  return new DOMException("Aborted", "AbortError");
}

function collectBounded(stream: NodeJS.ReadableStream | null, limit: number): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    if (size >= limit) return;
    const piece = chunk.length > limit - size ? chunk.subarray(0, limit - size) : chunk;
    chunks.push(piece);
    size += piece.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

// Resolves with whatever agy printed, whatever its exit code. Rejects when the
// process cannot start, the timeout expires, or the signal aborts; in the last
// two cases the child is terminated first.
export const runAgy: AgyRunner = (options) =>
  new Promise((resolve, reject) => {
    const { signal, timeoutMs } = options;
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(options.command ?? "agy", [...options.args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout = collectBounded(child.stdout, limit);
    const stderr = collectBounded(child.stderr, limit);

    let failure: Error | undefined;
    const stop = (reason: Error) => {
      if (failure) return;
      failure = reason;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(
      () => stop(new Error(`agy ${options.args[0] ?? ""} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref();
    const onAbort = () => stop(abortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (error) => {
      settle();
      reject(failure ?? error);
    });
    child.on("close", (code) => {
      settle();
      if (failure) reject(failure);
      else resolve({ stdout: stdout(), stderr: stderr(), exitCode: code });
    });
  });

// Lets one caller stop waiting for shared work without cancelling it for the
// others. The work itself stays bounded by its own timeout.
export function waitUnlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
