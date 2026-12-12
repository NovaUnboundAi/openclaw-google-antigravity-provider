#!/usr/bin/env node
// Thin wrapper that OpenClaw spawns instead of raw `agy`.
//
// Jobs, in order:
//
// (1) Consume the wrapper-only `--openclaw-system-prompt-file <path>` flag
//     (OpenClaw's `systemPromptFileArg`) and the exact-cap marker, which agy
//     itself would reject.
// (2) Remove duplicated chat-history blocks from resumed turns
//     (src/prompt-strip.ts).
// (3) Build the run's private configuration (src/run-config.ts): OpenClaw's
//     loopback MCP server and system prompt, in a 0700 temp directory passed
//     with `--add-dir`. This must happen here rather than in the backend's
//     `prepareExecution`: OpenClaw's MCP capture attempt runs after that hook
//     and rewrites GEMINI_CLI_SYSTEM_SETTINGS_PATH with the bound capture key.
//     Restricted (exact tool cap) runs use their own private agent instead
//     (src/exact-tools.ts) and never see the user's MCP servers; their
//     throwaway conversation is deleted once the run ends.
// (4) Sniff agy's stderr for terminal markers the stream-json stdout channel
//     doesn't cover (`AGY_ERROR: {json}`, `[agy] print timeout …`, and
//     `jetski: no output produced …`) and append a synthesised
//     `event:"result"` line so OpenClaw classifies those runs as errors.
//     Stderr is still forwarded verbatim. See src/agy-stderr-sniff.ts.
//
// Signal handling and exit code are inherited so cancellation still works.

import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import { createInterface } from "node:readline";
import { removeLegacyBridgeEntries, resolveAgyMcpConfigPath } from "./mcp-bridge.ts";
import { stripArgvChannelContext } from "./prompt-strip.ts";
import {
  conversationIdOf,
  EXACT_CAP_ARG,
  EXACT_CAP_ENV,
  prepareExactToolExecution,
  redactConversationIds,
} from "./exact-tools.ts";
import { serializeAgyIncidentAsResult, sniffAgyStderr } from "./agy-stderr-sniff.ts";
import { buildRunConfig, extractSystemPromptFileArg, MAX_SYSTEM_PROMPT_BYTES } from "./run-config.ts";

function resolveRealAgy(env: NodeJS.ProcessEnv): string {
  return env.OPENCLAW_ANTIGRAVITY_REAL_COMMAND?.trim() || "agy";
}

async function readSystemPrompt(filePath: string | undefined): Promise<string | undefined> {
  if (!filePath) return undefined;
  try {
    const handle = await fsp.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(MAX_SYSTEM_PROMPT_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    process.stderr.write(
      `google-antigravity-cli wrapper: cannot read the OpenClaw system prompt at ${filePath}; continuing without it\n`,
    );
    return undefined;
  }
}

function failRun(message: string): never {
  process.stderr.write(`google-antigravity-cli wrapper: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ event: "result", result: { status: "ERROR", error: message } })}\n`,
    () => process.exit(1),
  );
  // process.exit runs from the write callback; keep the type checker happy.
  return undefined as never;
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
  const extracted = extractSystemPromptFileArg(process.argv.slice(2));
  const capRequested = extracted.args.includes(EXACT_CAP_ARG);
  const strippedArgs = stripArgvChannelContext(extracted.args.filter((arg) => arg !== EXACT_CAP_ARG));
  const systemPrompt = await readSystemPrompt(extracted.systemPromptPath);
  const command = resolveRealAgy(process.env);

  const capEnv = process.env[EXACT_CAP_ENV];
  if (capRequested && capEnv === undefined) {
    return failRun("an exact tool cap was requested but did not reach the wrapper; refusing an unrestricted run");
  }
  // Restricted runs never touch the user's MCP configuration. Materialize
  // their private agent only now, after core has bound the MCP capture attempt.
  const restricted = capEnv !== undefined
    ? await prepareExactToolExecution({ args: strippedArgs, env: process.env, systemPrompt })
    : undefined;

  let runConfig: Awaited<ReturnType<typeof buildRunConfig>>;
  if (!restricted) {
    await removeLegacyBridgeEntries(resolveAgyMcpConfigPath(process.env)).catch(() => 0);
    try {
      runConfig = await buildRunConfig({
        cwd: process.cwd(),
        mcpSettingsPath: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?.trim() || undefined,
        exposeTools: process.env.OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS !== "false",
        systemPrompt,
      });
    } catch (error) {
      // The run config is an enhancement; agy still works without it, just
      // without OpenClaw's tools and system prompt for this turn.
      process.stderr.write(
        `google-antigravity-cli wrapper: per-run configuration failed: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }
  const agyArgs = restricted?.args ??
    (runConfig ? [...strippedArgs, "--add-dir", runConfig.dir] : strippedArgs);
  const cleanup = restricted?.cleanup ?? runConfig?.cleanup;

  // stdout stays inherited so agy streams stream-json straight to OpenClaw,
  // except in restricted runs, where conversation ids are removed. stderr is
  // piped so the sniffer can watch for terminal markers; every chunk is
  // forwarded to our own stderr byte-for-byte.
  const child = spawn(command, agyArgs, {
    stdio: ["inherit", restricted ? "pipe" : "inherit", "pipe"],
    env: process.env,
  });

  let stdoutDone: Promise<void> = Promise.resolve();
  let throwawayConversationId: string | undefined;
  if (restricted && child.stdout) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutDone = (async () => {
      for await (const line of lines) {
        throwawayConversationId ??= conversationIdOf(line);
        await writeAndDrain(process.stdout, `${redactConversationIds(line)}\n`);
      }
    })().catch(() => undefined);
  }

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
      await stdoutDone;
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
      if (throwawayConversationId) {
        // Nothing ever resumes a restricted run's conversation. Delete it in
        // the background so it neither piles up in agy's store (about 0.5 MB
        // each) nor shows in the session catalog; the wrapper does not wait.
        spawn(command, ["conversations", "clean", "--yes", throwawayConversationId], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: process.env,
        })
          .on("error", () => undefined)
          .unref();
      }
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
