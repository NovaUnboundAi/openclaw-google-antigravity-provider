import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentStep, makeAgyStore, seedSteps, seedSummaries, userStep } from "./testing/agy-store.ts";
import { ANTIGRAVITY_TOOL_NAMES, createAntigravityTools } from "./tools.ts";

let dataDir = "";
beforeEach(() => {
  dataDir = makeAgyStore();
  seedSummaries(dataDir, [
    { conversationId: "conv-older", title: "Deploy script", lastModified: "2026-09-01T00:00:00Z" },
    { conversationId: "conv-newer", title: "Refactor plan", stepCount: 2, lastModified: "2026-09-02T00:00:00Z" },
  ]);
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function run(name: string, params: Record<string, unknown> = {}) {
  const tool = createAntigravityTools({ senderIsOwner: true } as never, dataDir).find((t) => t.name === name)!;
  return tool.execute("call-1", params as never).then((result) => result.details as Record<string, any>);
}

describe("antigravity agent tools", () => {
  it("offers the three tools to the owner and none to anyone else", () => {
    expect(createAntigravityTools({ senderIsOwner: true } as never, dataDir).map((t) => t.name)).toEqual(
      ANTIGRAVITY_TOOL_NAMES,
    );
    expect(createAntigravityTools({ senderIsOwner: false } as never, dataDir)).toEqual([]);
    expect(createAntigravityTools({} as never, dataDir)).toEqual([]);
  });

  it("lists conversations newest first, with search and a limit", async () => {
    const all = await run("antigravity_conversations_list");
    expect(all.summary).toBe("agy conversations: 2 of 2");
    expect(all.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual(["conv-newer", "conv-older"]);
    expect(all.conversations[0]).toMatchObject({ label: "Refactor plan", stepCount: 2, killed: false });

    expect((await run("antigravity_conversations_list", { search: "deploy" })).conversations).toHaveLength(1);
    expect((await run("antigravity_conversations_list", { limit: 1 })).summary).toBe("agy conversations: 1 of 2");
  });

  it("reads a transcript newest first", async () => {
    seedSteps(dataDir, "conv-newer", [userStep("What is the plan?"), agentStep("Refactor in two steps.")]);
    expect(await run("antigravity_conversation_read", { conversationId: "conv-newer", limit: 1 })).toEqual({
      summary: "agy transcript: 1 items from conv-newer",
      conversationId: "conv-newer",
      items: [{ kind: "agentMessage", text: "Refactor in two steps.", stepIndex: 1 }],
    });
  });

  it("moves a conversation's state aside so the next turn starts fresh", async () => {
    const dbPath = seedSteps(dataDir, "conv-newer", [userStep("hello there friend")]);
    const outcome = await run("antigravity_reset_binding", { conversationId: "conv-newer" });
    expect(outcome).toMatchObject({ reset: true, conversationId: "conv-newer" });
    expect(outcome.backupPath).toMatch(/conv-newer\.db\.reset-\d+\.bak$/);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(outcome.backupPath)).toBe(true);

    expect(await run("antigravity_reset_binding", { conversationId: "conv-newer" })).toMatchObject({ reset: false });
  });

  it.each(["antigravity_conversation_read", "antigravity_reset_binding"])(
    "%s refuses an id that could leave the conversations directory",
    async (name) => {
      await expect(run(name, { conversationId: "../../etc/passwd" })).rejects.toThrow("invalid conversationId");
      await expect(run(name, { conversationId: "   " })).rejects.toThrow("conversationId is required");
    },
  );
});
