import { describe, expect, it } from "vitest";
import { buildCrossProviderCatchUp, defaultCatchUpMaxChars } from "./session-continuity.ts";

const AGY = "google-antigravity-cli";
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (provider: string, text: string) => ({
  role: "assistant",
  provider,
  content: [{ type: "text", text }],
});
const catchUp = (messages: unknown[], extra: { currentPrompt?: string; maxChars?: number } = {}) =>
  buildCrossProviderCatchUp({ messages, providerId: AGY, ...extra });

describe("buildCrossProviderCatchUp", () => {
  it("hands agy the turns other providers ran since its own last answer", () => {
    const block = catchUp([
      user("start"),
      assistant("Google-Antigravity-CLI", "agy replied"),
      user("ask openrouter something"),
      { role: "assistant", provider: "openrouter", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "openrouter replied" }, { type: "toolCall", name: "bash" }] },
      { role: "toolResult", content: "tool output" },
      { role: "compactionSummary", summary: "earlier stuff" },
      { role: "assistant", provider: "openrouter", content: "plain string reply" },
    ]);
    expect(block).toBe(
      [
        "These turns happened in this conversation while a different model or provider was active.",
        "You did not see them. Treat them as prior context for the current turn.",
        "",
        "<turns_you_missed>",
        "User: ask openrouter something",
        "",
        // Text blocks only: no thinking, no tool traffic.
        "Assistant: openrouter replied",
        "",
        "Compaction summary: earlier stuff",
        "",
        "Assistant: plain string reply",
        "</turns_you_missed>",
      ].join("\n"),
    );
  });

  it.each([
    // First switch to agy: OpenClaw reseeds the transcript itself.
    ["agy has not answered in this chat yet", [user("hello"), assistant("openrouter", "hi there"), user("next")]],
    ["agy answered last", [user("a"), assistant(AGY, "answer")]],
    ["only tool traffic or empty messages followed", [assistant(AGY, "earlier"), { role: "toolResult", content: "out" }, user("   ")]],
    ["the transcript is empty or malformed", [null, undefined, 42]],
    ["there is no transcript", []],
  ])("says nothing when %s", (_case, messages) => {
    expect(catchUp(messages)).toBeUndefined();
  });

  it("does not repeat the current prompt, which may already be in the transcript", () => {
    const block = catchUp([assistant(AGY, "earlier"), assistant("openrouter", "interim"), user("what is next?")], {
      currentPrompt: "what is next?",
    });
    expect(block).toContain("Assistant: interim");
    expect(block).not.toContain("what is next?");
  });

  it("skips OpenClaw's own bookkeeping rows, such as the mirror of agy's last reply", () => {
    const mirror = (text: string, model = "delivery-mirror") => ({ ...assistant("openclaw", text), model });
    // Shape seen on a live gateway: agy answers, OpenClaw mirrors the
    // delivered reply, then the next user message arrives as the prompt.
    expect(catchUp([user("hi"), assistant(AGY, "Hello!"), mirror("Hello!"), user("next")], { currentPrompt: "next" })).toBeUndefined();

    const block = catchUp([
      assistant(AGY, "Hello!"),
      mirror("Hello!"),
      user("switching models"),
      assistant("openrouter", "Answer from elsewhere"),
      mirror("Answer from elsewhere", "gateway-injected"),
    ])!;
    expect(block).toContain("User: switching models");
    expect(block.match(/Answer from elsewhere/g)).toHaveLength(1);
    expect(block).not.toContain("Hello!");
  });

  it("drops the oldest turns to fit the budget and says so; a single oversized turn is cut", () => {
    const block = catchUp(
      [
        assistant(AGY, "earlier"),
        assistant("openrouter", `old ${"x".repeat(400)}`),
        assistant("openrouter", `mid ${"y".repeat(400)}`),
        assistant("openrouter", "newest reply"),
      ],
      { maxChars: 500 },
    )!;
    expect(block).toContain("[1 older turn(s) omitted to stay within the catch-up budget.]");
    expect(block).toContain("mid yyy");
    expect(block).toContain("newest reply");
    expect(block).not.toContain("old xxx");

    const cut = catchUp([assistant(AGY, "earlier"), assistant("openrouter", "z".repeat(5_000))], { maxChars: 400 })!;
    expect(cut.match(/z+/)![0]).toHaveLength(400);
  });

  it("leaves more room for the command line on Windows", () => {
    expect(defaultCatchUpMaxChars("linux")).toBe(8_000);
    expect(defaultCatchUpMaxChars("win32")).toBe(4_000);
  });
});
