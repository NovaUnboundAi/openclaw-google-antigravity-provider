import { describe, expect, it } from "vitest";
import { stripArgvChannelContext, stripOpenClawChannelContext } from "./prompt-strip.ts";

const INFO = `Conversation info: ⟦openclaw:ctx⟧
{"chat_id":"telegram:1000","sender":{"id":"1000","name":"Alex"}}`;
const GOAL = "Active goal: Translate the handbook — keep active until fully achieved.";
const QUESTION = "Can you see the openclaw tools now?";
const HISTORY = `Conversation context (chronological, selected for current message): ⟦openclaw:ctx⟧
#session:abc User: Keep going
#session:def OpenClaw: Delivered translations for bg, sk, hr, ca.`;
const prompt = [INFO, HISTORY, GOAL, QUESTION].join("\n\n");

describe("stripOpenClawChannelContext", () => {
  it("removes the history block and keeps sender metadata, the goal and the message", () => {
    const stripped = stripOpenClawChannelContext(prompt);
    expect(stripped).toBe([INFO, GOAL, QUESTION].join("\n\n"));
    expect(stripOpenClawChannelContext(stripped)).toBe(stripped);
  });

  it.each([
    ["Chat history since last reply: ⟦openclaw:ctx⟧\nUser: hi\n\n\n\nHello\n\nworld", "Hello\n\nworld"],
    // An unclosed code fence must not swallow the user's message.
    ["Recent chat history: ⟦openclaw:ctx⟧\n```\nUser: earlier line\n\nWhat does this do?", "What does this do?"],
    // A fenced block inside the history may contain blank lines.
    ["Recent chat history: ⟦openclaw:ctx⟧\n```\nline one\n\nline two\n```\n\nAnd now?", "And now?"],
  ])("strips %j down to the user's text", (raw, expected) => {
    expect(stripOpenClawChannelContext(raw)).toBe(expected);
  });

  it.each([
    "",
    "Hello agy, please summarise this codebase.",
    // The user's own words, without OpenClaw's marker on the header line.
    "Recent chat history: I want to log this in my app.\n\nHere is my draft.",
    `${INFO}\n\nRecent chat history: is what I am asking about.`,
  ])("leaves %j untouched", (raw) => {
    expect(stripOpenClawChannelContext(raw)).toBe(raw);
  });
});

describe("stripArgvChannelContext", () => {
  it.each([["--conversation"], ["--resume"], ["-r"]])("strips the prompt of a resumed turn (%s)", (flag) => {
    for (const print of ["--print", "-p", "--prompt"]) {
      expect(stripArgvChannelContext([flag, "abc", print, prompt, "--print-timeout", "30m0s"])).toEqual([
        flag,
        "abc",
        print,
        [INFO, GOAL, QUESTION].join("\n\n"),
        "--print-timeout",
        "30m0s",
      ]);
    }
  });

  it("leaves a fresh conversation's prompt whole, since agy has no history yet", () => {
    const fresh = ["--print", prompt, "--print-timeout", "30m0s"];
    expect(stripArgvChannelContext(fresh)).toEqual(fresh);
    expect(stripArgvChannelContext(["--conversation", "abc"])).toEqual(["--conversation", "abc"]);
  });
});
