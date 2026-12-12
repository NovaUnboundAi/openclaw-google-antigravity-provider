import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgyRunner } from "./agy-exec.ts";
import { buildAntigravityMediaUnderstandingProvider, _test } from "./media-understanding.ts";

const CONVERSATION = "e2849b9e-688b-4597-be9a-50c21c9462c9";
// Shape captured from agy 1.5.30.
const reply = (text: string) =>
  [
    JSON.stringify({ event: "init", conversation_id: CONVERSATION, init: { model: "gemini-4-hydrogen" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: text } }),
    JSON.stringify({ event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS", response: `${text}\n` } }),
  ].join("\n");

const request = (overrides: Record<string, unknown> = {}) =>
  ({
    buffer: Buffer.from("fake-png"),
    fileName: "test.png",
    mime: "image/png",
    timeoutMs: 5_000,
    agentDir: "/tmp",
    cfg: {},
    model: "gemini-4-hydrogen",
    provider: "google-antigravity-cli",
    ...overrides,
  }) as never;

describe("image description through agy", () => {
  it("advertises image understanding with agy's default model", () => {
    expect(buildAntigravityMediaUnderstandingProvider()).toMatchObject({
      id: "google-antigravity-cli",
      capabilities: ["image"],
      defaultModels: { image: "gemini-4-hydrogen" },
    });
  });

  it("shows agy only the staged image, without auto-approval, and deletes the throwaway conversation", async () => {
    let stagedDir = "";
    const run = vi.fn<AgyRunner>(async (options) => {
      if (options.args[0] === "conversations") return { stdout: "", stderr: "", exitCode: 0 };
      const prompt = options.args[options.args.indexOf("--print") + 1] ?? "";
      const imagePath = /Image file: (.+)$/m.exec(prompt)![1]!;
      stagedDir = path.dirname(imagePath);
      expect(await fs.readFile(imagePath)).toEqual(Buffer.from("fake-png"));
      expect(options.cwd).toBe(stagedDir);
      // Untrusted image: no auto-approval, only reads inside the staged dir.
      expect(options.args).not.toContain("--dangerously-skip-permissions");
      expect(JSON.parse(options.args[options.args.indexOf("--settings") + 1]!)).toEqual({
        permissions: { allow: [`read_file(${stagedDir}/*)`] },
      });
      expect(options.args.slice(options.args.indexOf("--effort"))).toEqual(["--effort", "low"]);
      expect(options.env?.GEMINI_API_KEY).toBeUndefined();
      return { stdout: reply("A red apple."), stderr: "", exitCode: 0 };
    });
    const provider = buildAntigravityMediaUnderstandingProvider({ run, env: { GEMINI_API_KEY: "secret" } });

    expect(await provider.describeImage!(request())).toEqual({ text: "A red apple.", model: "gemini-4-hydrogen" });
    expect(run.mock.calls[1]![0].args).toEqual(["conversations", "clean", "--yes", CONVERSATION]);
    await expect(fs.stat(stagedDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("describes several images one after another", async () => {
    const run = vi.fn<AgyRunner>(async (options) => ({
      stdout: options.args[0] === "conversations" ? "" : reply(`Picture in ${path.basename(options.cwd!)}.`),
      stderr: "",
      exitCode: 0,
    }));
    const provider = buildAntigravityMediaUnderstandingProvider({ run });
    const result = await provider.describeImages!(
      request({ images: [{ buffer: Buffer.from("a"), fileName: "a.png" }, { buffer: Buffer.from("b"), fileName: "b.png" }] }),
    );
    expect(result.text).toMatch(/^Image 1: Picture in .+\.\n\nImage 2: Picture in .+\.$/);
    expect(result.model).toBe("gemini-4-hydrogen");
  });

  it("fails with agy's reason, and still cleans up", async () => {
    const failing = (stdout: string, exitCode: number, stderr = ""): AgyRunner =>
      vi.fn(async (options) => (options.args[0] === "conversations" ? { stdout: "", stderr: "", exitCode: 0 } : { stdout, stderr, exitCode }));
    const describe = (run: AgyRunner) => buildAntigravityMediaUnderstandingProvider({ run }).describeImage!(request());

    const denied = failing(
      [
        JSON.stringify({ event: "init", conversation_id: CONVERSATION }),
        JSON.stringify({ event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] } }),
      ].join("\n"),
      0,
    );
    await expect(describe(denied)).rejects.toThrow(/image-description failed: Antigravity needed permission for Bash \(command\)/);
    expect(vi.mocked(denied).mock.calls[1]![0].args).toEqual(["conversations", "clean", "--yes", CONVERSATION]);

    await expect(describe(failing("", 1, "error: not signed in"))).rejects.toThrow(
      "agy image-description failed: agy exited 1: error: not signed in",
    );
  });

  it("stages files under safe names and takes plain-text output as the reply", () => {
    expect(_test.safeFileName("/etc/passwd")).toBe("_etc_passwd");
    expect(_test.safeFileName("weird name (1).jpg")).toBe("weird_name_1_.jpg");
    expect(_test.safeFileName("")).toBe("image.bin");
    expect(_test.extForMime("image/jpeg")).toBe(".jpg");
    expect(_test.extForMime(undefined, "cover.webp")).toBe(".webp");
    expect(_test.extForMime()).toBe(".bin");
    expect(_test.readReply("A cat on a couch.\nSoft light.")).toEqual({ text: "A cat on a couch.\nSoft light." });
  });
});
