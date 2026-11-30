#!/usr/bin/env node
// Thin wrapper that OpenClaw spawns instead of raw `agy`.
//
// Three jobs:
//
// (1) Strip the openclaw-injected `⟦openclaw:ctx⟧` channel-context blocks
//     from the `--print` argv value. OpenClaw's cli-runner composes the
//     turn prompt with channel context prepended AFTER every registered
//     before_prompt_build hook, so a plugin hook can't remove those
//     blocks. When the backend has native session persistence
//     (agy `--conversation <id>`) that context is duplicate history and
//     compounds every turn — the fix has to sit at the spawn boundary.
//
// (2) Bridge OpenClaw's loopback MCP server into
//     `~/.gemini/config/mcp_config.json` (agy's HOME-level MCP config).
//     OpenClaw runs the MCP capture attempt AFTER our
//     `prepareExecution` returns — it updates
//     `GEMINI_CLI_SYSTEM_SETTINGS_PATH` to point at settings that carry
//     the resolved `x-openclaw-cli-capture-key`. Writing the bridge
//     inside `prepareExecution` reads the pre-capture settings (empty
//     key → auth fails). Writing here reads the post-capture settings.
//
// (3) Sniff agy's stderr for the two 1.2.6+ terminal markers the stream-json
//     stdout channel doesn't cover (`AGY_ERROR: {json}` and
//     `[agy] print timeout ...`) and, on child exit, append a synthesised
//     `event:"result"` line to our stdout so openclaw's parser classifies
//     these runs as errors instead of accepting whatever partial text made
//     it out. Stderr is still forwarded verbatim so operators see agy's
//     own diagnostics untouched. See src/agy-stderr-sniff.ts.
//
// Signal handling and exit code are inherited so cancellation still works.

import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { applyOpenClawMcpBridge, resolveAgyMcpConfigPath } from "./mcp-bridge.ts";
import { stripArgvChannelContext } from "./prompt-strip.ts";
import { EXACT_CAP_ENV, prepareExactToolExecution } from "./exact-tools.ts";
import { serializeAgyIncidentAsResult, sniffAgyStderr } from "./agy-stderr-sniff.ts";

function resolveRealAgy(env: NodeJS.ProcessEnv): string {
  return env.OPENCLAW_ANTIGRAVITY_REAL_COMMAND?.trim() || "agy";
}

async function applyBridge(env: NodeJS.ProcessEnv): Promise<(() => Promise<void>) | undefined> {
  if (env.OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS === "false") return undefined;
  const settingsPath = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?.trim();
  if (!settingsPath) return undefined;
  try {
    await fsp.access(settingsPath);
  } catch {
    return undefined;
  }
  try {
    const bridged = await applyOpenClawMcpBridge({
      settingsPath,
      agyConfigPath: resolveAgyMcpConfigPath(env),
    });
    return bridged?.cleanup;
  } catch {
    // MCP bridging is an enhancement; a failed write must not stop the
    // turn — agy just runs without OpenClaw tools this time.
    return undefined;
  }
}

// Wait for the write callback even when the chunk fits below the high-water
// mark: returning true only signals buffer capacity, not a completed pipe write.
function writeAndDrain(stream: NodeJS.WritableStream, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function main(): Promise<never> {
  const strippedArgs = stripArgvChannelContext(process.argv.slice(2));
  const command = resolveRealAgy(process.env);
  // Restricted runs never touch the user's shared MCP configuration. Materialize
  // their private agent only now, after core has bound the MCP capture attempt.
  const restricted = process.env[EXACT_CAP_ENV] !== undefined
    ? await prepareExactToolExecution({ args: strippedArgs, env: process.env })
    : undefined;
  const cleanup = restricted?.cleanup ?? await applyBridge(process.env);

  // stdin/stdout stay inherited so agy streams stream-json directly to
  // openclaw with no copy overhead. stderr is piped so the sniffer can watch
  // for terminal markers; every chunk is forwarded to our own stderr byte-for-
  // byte, keeping the operator-visible diagnostics untouched.
  const child = spawn(command, restricted?.args ?? strippedArgs, {
    stdio: ["inherit", "inherit", "pipe"],
    env: process.env,
  });

  const stderrStream = child.stderr;
  const sniffer = stderrStream
    ? sniffAgyStderr(stderrStream, (line) => process.stderr.write(line))
    : undefined;

  const forward = (signal: NodeJS.Signals) => {
    if (!child.killed) child.kill(signal);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => forward(signal));
  }

  return await new Promise<never>((_, reject) => {
    child.on("error", async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `google-antigravity-cli wrapper: failed to spawn "${command}": ${message}\n`,
      );
      await cleanup?.().catch(() => undefined);
      reject(err);
      process.exit(127);
    });
    child.on("exit", async (code, signal) => {
      // Drain the stderr sniffer so late-arriving AGY_ERROR lines (agy prints
      // them right before exit) don't race the exit handler.
      await sniffer?.done().catch(() => undefined);
      // The sniffer ending means all bytes were read, not that our stderr pipe
      // has finished writing them. Flush queued diagnostics before exiting.
      await writeAndDrain(process.stderr, "").catch(() => undefined);
      const incident = sniffer?.latest();
      if (incident) {
        try {
          await writeAndDrain(process.stdout, serializeAgyIncidentAsResult(incident) + "\n");
        } catch {
          // The event is a best-effort classifier; a failed synthesis leaves
          // openclaw's empty-response path to surface the failure instead.
        }
      }
      await cleanup?.().catch(() => undefined);
      if (signal) {
        // Our own handlers for these signals only forward to the (now dead)
        // child, so re-raising without removing them was a no-op and the
        // wrapper then exited 0 — a killed agy looked like a clean run.
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 1);
    });
  });
}

main().catch((err) => {
  process.stderr.write(
    `google-antigravity-cli wrapper: fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

// Silences an unused-import warning that would otherwise flag `path` when
// bundle configuration excludes the fallback branch above.
void path;
