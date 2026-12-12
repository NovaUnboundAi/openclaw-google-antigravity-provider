import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgyRunner } from "./agy-exec.ts";
import { clearAgyUsageCache } from "./agy-usage.ts";
import { buildAntigravityCommand } from "./commands.ts";
import { makeAgyStore, seedSteps, seedSummaries, userStep } from "./testing/agy-store.ts";

let dataDir = "";
beforeEach(() => {
  dataDir = makeAgyStore();
  seedSummaries(dataDir, [
    { conversationId: "conv-older", title: "Deploy script", lastModified: "2026-09-01T00:00:00Z" },
    { conversationId: "conv-newer", title: "Refactor plan", stepCount: 7, workspaceUris: ["/srv/app"], lastModified: "2026-09-02T00:00:00Z" },
  ]);
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  clearAgyUsageCache();
});

const agy = (stdout: string, exitCode = 0, stderr = ""): AgyRunner => vi.fn(async () => ({ stdout, stderr, exitCode }));
const invoke = (args: string, run?: AgyRunner) =>
  buildAntigravityCommand({ dataDir, ...(run ? { run } : {}) }).handler({ args } as never) as Promise<{
    text: string;
    isError?: boolean;
  }>;

describe("/antigravity", () => {
  it("is an authenticated command that prints help for no, `help`, or an unknown subcommand", async () => {
    const command = buildAntigravityCommand({ dataDir });
    expect(command).toMatchObject({ name: "antigravity", acceptsArgs: true, requireAuth: true });
    const help = (await invoke("")).text;
    expect(help).toContain("/antigravity reset <id>");
    expect((await invoke("help")).text).toBe(help);
    expect(await invoke("frobnicate")).toEqual({ text: `unknown subcommand: frobnicate\n${help}`, isError: true });
  });

  it("usage shows the remaining quota per bucket", async () => {
    const run = agy(
      JSON.stringify({
        status: "SUCCESS",
        command: { data: { groups: [{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-19T14:34:34Z" }] }] } },
      }),
    );
    expect(await invoke("usage", run)).toEqual({
      text: "Gemini Models (weekly): 50% remaining, resets 2026-12-19T14:34:34.000Z",
    });
    clearAgyUsageCache();
    expect(await invoke("usage", agy("", 1, "Please sign in"))).toEqual({
      text: "/antigravity usage failed: agy usage failed: Please sign in",
      isError: true,
    });
  });

  it("models prints agy's list without its progress line", async () => {
    const run = agy("Fetching available models...\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n");
    expect(await invoke("models", run)).toEqual({ text: "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)" });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ args: ["models"] }));
  });

  it("list shows the most recent conversations", async () => {
    expect((await invoke("list")).text).toBe(
      [
        "agy conversations (2 of 2):",
        "• conv-newer — Refactor plan (7 steps, 2026-09-02T00:00:00.000Z) [/srv/app]",
        "• conv-older — Deploy script (0 steps, 2026-09-01T00:00:00.000Z)",
      ].join("\n"),
    );
    expect((await invoke("list 1")).text).toMatch(/^agy conversations \(1 of 2\):\n• conv-newer/);
  });

  it("status reports a conversation's size and steps", async () => {
    const dbPath = seedSteps(dataDir, "conv-newer", [userStep("hello there friend")]);
    const size = (fs.statSync(dbPath).size / 1_000_000).toFixed(2);
    expect((await invoke("status conv-newer")).text).toBe(
      ["agy conversation conv-newer", "  label: Refactor plan", `  db:    ${dbPath}`, `  size:  ${size} MB`, "  steps: 7"].join("\n"),
    );
    expect((await invoke("status conv-older")).text).toMatch(/^no agy state at .*conv-older\.db$/);
  });

  it("reset backs the conversation up and is a no-op the second time", async () => {
    const dbPath = seedSteps(dataDir, "conv-newer", [userStep("hello there friend")]);
    const text = (await invoke("reset conv-newer")).text;
    expect(text).toContain("Reset agy state for conv-newer.");
    const backup = /Backup: (.+)/.exec(text)![1]!;
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect((await invoke("reset conv-newer")).text).toMatch(/already fresh$/);
  });

  it.each(["status", "reset"])("%s needs one plain conversation id", async (sub) => {
    expect((await invoke(sub)).text).toBe(`usage: /antigravity ${sub} <conversationId>`);
    expect((await invoke(`${sub} ../../etc/passwd`)).text).toBe("invalid conversationId");
    expect((await invoke(`${sub} two words`)).text).toBe("invalid conversationId");
  });
});
