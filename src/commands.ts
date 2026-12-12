// /antigravity slash command: check quota and models, and inspect or reset
// agy's on-disk conversation state from any chat surface.

import fs from "node:fs/promises";
import type { OpenClawPluginCommandDefinition } from "openclaw/plugin-sdk/plugin-entry";
import { runAgy, type AgyRunner } from "./agy-exec.ts";
import { formatAgyUsageText, getAgyUsage } from "./agy-usage.ts";
import {
  conversationDbPath,
  conversationSummaryLabel,
  isConversationId,
  readAntigravityConversationSummaries,
  resetConversation,
  summaryPrimaryCwd,
} from "./session-catalog-sources.ts";

const HELP_LINES = [
  "/antigravity usage            — show the signed-in account's remaining agy quota",
  "/antigravity models           — list the models this account can use",
  "/antigravity list [N]         — show the N most-recent agy conversations (default 10)",
  "/antigravity status <id>      — show size + step count for a conversation",
  "/antigravity reset <id>       — back up and drop the on-disk agy state so the next turn starts fresh",
  "/antigravity help             — this text",
];

const AGY_TEXT_TIMEOUT_MS = 45_000;

export function buildAntigravityCommand(options: {
  readonly dataDir: string;
  readonly run?: AgyRunner;
}): OpenClawPluginCommandDefinition {
  const { dataDir } = options;
  const run = options.run ?? runAgy;

  const usage = async () => formatAgyUsageText(await getAgyUsage({ runner: run }));

  const models = async () => {
    const result = await run({
      args: ["models"],
      timeoutMs: AGY_TEXT_TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024,
    });
    const text = `${result.stdout}\n${result.stderr}`
      .split(/\r?\n/)
      .filter((line) => !/^Fetching available models/i.test(line))
      .join("\n")
      .trim();
    if (result.exitCode !== 0 && !text) throw new Error(`agy exited ${result.exitCode}`);
    return text || "agy models returned nothing.";
  };

  const list = (limitArg: string | undefined) => {
    const n = Number.parseInt(limitArg ?? "10", 10);
    const limit = Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 10;
    const all = readAntigravityConversationSummaries(dataDir);
    if (all.length === 0) return "No agy conversations recorded.";
    const rows = all.slice(0, limit);
    const lines = rows.map((row) => {
      const when = row.lastModifiedMs ? new Date(row.lastModifiedMs).toISOString() : "unknown";
      const cwd = summaryPrimaryCwd(row);
      return `• ${row.conversationId} — ${conversationSummaryLabel(row)} (${row.stepCount} steps, ${when})${cwd ? ` [${cwd}]` : ""}`;
    });
    return `agy conversations (${rows.length} of ${all.length}):\n${lines.join("\n")}`;
  };

  const status = async (conversationId: string) => {
    const dbPath = conversationDbPath(dataDir, conversationId);
    let size: number;
    try {
      size = (await fs.stat(dbPath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return `no agy state at ${dbPath}`;
      throw error;
    }
    const summary = readAntigravityConversationSummaries(dataDir).find(
      (row) => row.conversationId === conversationId,
    );
    return [
      `agy conversation ${conversationId}`,
      `  label: ${summary ? conversationSummaryLabel(summary) : "(no summary row)"}`,
      `  db:    ${dbPath}`,
      `  size:  ${(size / 1_000_000).toFixed(2)} MB`,
      `  steps: ${summary?.stepCount ?? 0}`,
    ].join("\n");
  };

  const reset = async (conversationId: string) => {
    const outcome = await resetConversation(dataDir, conversationId);
    if (!outcome.reset) {
      return `no agy state at ${conversationDbPath(dataDir, conversationId)} — already fresh`;
    }
    return [
      `Reset agy state for ${conversationId}.`,
      `Backup: ${outcome.backupPath}`,
      `The next turn will start a fresh agy conversation. The OpenClaw transcript is unchanged.`,
    ].join("\n");
  };

  return {
    name: "antigravity",
    description: "Check agy quota and models, inspect and reset local agy conversation state",
    acceptsArgs: true,
    requireAuth: true,
    agentPromptGuidance: [
      {
        text: "When a google-antigravity-cli chat is stuck on agy's side (agy keeps failing when it resumes, or `/antigravity status` shows a very large conversation), prefer `/antigravity reset <conversationId>` over telling the owner to run `openclaw sessions compact`. It backs up agy's SQLite for that conversation; the next turn starts a fresh agy conversation seeded from the OpenClaw transcript, which stays intact. Use `/antigravity list` to find the id, and `/antigravity usage` when an agy turn fails with a quota error.",
        surfaces: ["openclaw_main"],
      },
    ],
    handler: async (ctx) => {
      const [sub, arg, ...extra] = (ctx.args ?? "").trim().split(/\s+/).filter(Boolean);
      if (!sub || sub === "help") return { text: HELP_LINES.join("\n") };

      try {
        if (sub === "usage") return { text: await usage() };
        if (sub === "models") return { text: await models() };
        if (sub === "list") return { text: list(arg) };
        if (sub === "status" || sub === "reset") {
          if (!arg) return { text: `usage: /antigravity ${sub} <conversationId>` };
          if (extra.length > 0 || !isConversationId(arg)) return { text: "invalid conversationId" };
          return { text: await (sub === "status" ? status(arg) : reset(arg)) };
        }
      } catch (error) {
        return { text: `/antigravity ${sub} failed: ${(error as Error).message}`, isError: true };
      }
      return { text: `unknown subcommand: ${sub}\n${HELP_LINES.join("\n")}`, isError: true };
    },
  };
}
