import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildAntigravityMediaUnderstandingProvider,
  _test,
} from "./media-understanding.js";

describe("media-understanding helpers", () => {
  it("sanitises filenames to a safe basename", () => {
    expect(_test.safeFileName("normal.png")).toBe("normal.png");
    expect(_test.safeFileName("/etc/passwd")).toBe("_etc_passwd");
    expect(_test.safeFileName("weird name (1).jpg")).toBe("weird_name_1_.jpg");
    expect(_test.safeFileName("")).toBe("image.bin");
  });

  it("maps common image mimes to extensions and prefers an explicit filename ext", () => {
    expect(_test.extForMime("image/png")).toBe(".png");
    expect(_test.extForMime("image/jpeg")).toBe(".jpg");
    expect(_test.extForMime("image/heic")).toBe(".heic");
    expect(_test.extForMime(undefined, "cover.webp")).toBe(".webp");
    expect(_test.extForMime()).toBe(".bin");
  });

  it("reads the reply and conversation id from agy 1.5 stream-json output", () => {
    // Shape captured from agy 1.5.30.
    const stdout = [
      '{"event":"init","conversation_id":"e2849b9e-688b-4597-be9a-50c21c9462c9","init":{"model":"gemini-4-hydrogen"}}',
      '{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"A red "}}',
      '{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"apple.\\n"}}',
      '{"event":"result","result":{"conversation_id":"e2849b9e-688b-4597-be9a-50c21c9462c9","status":"SUCCESS","response":"A red apple.\\n"}}',
    ].join("\n");
    expect(_test.parseStreamJson(stdout)).toEqual({
      text: "A red apple.",
      conversationId: "e2849b9e-688b-4597-be9a-50c21c9462c9",
    });
    expect(_test.extractProse(stdout)).toBe("A red apple.");
  });

  it("extractProse falls through to plain-text stdout when agy runs in text mode", () => {
    const stdout = "A cat sits on a green couch.\nThe lighting is soft.";
    expect(_test.extractProse(stdout)).toBe(
      "A cat sits on a green couch.\nThe lighting is soft.",
    );
  });
});

describe("buildAntigravityMediaUnderstandingProvider", () => {
  it("advertises image capability with an agy-supported default vision model", () => {
    const provider = buildAntigravityMediaUnderstandingProvider();
    expect(provider.id).toBe("google-antigravity-cli");
    expect(provider.capabilities).toEqual(["image"]);
    expect(provider.defaultModels?.image).toBe("gemini-4-hydrogen");
    expect(typeof provider.describeImage).toBe("function");
    expect(typeof provider.describeImages).toBe("function");
  });

  it("runs the image provider with a readable staged file and required Gemini effort", async () => {
    const run = vi.fn(async (options: {
      args: readonly string[];
      cwd: string;
    }) => {
      const prompt = options.args[options.args.indexOf("--print") + 1] ?? "";
      const imagePath = prompt.match(/Image file: (.+)$/m)?.[1];
      expect(imagePath).toBeTruthy();
      await expect(fs.readFile(imagePath!)).resolves.toEqual(Buffer.from("fake-png"));
      expect(options.args).toContain("--effort");
      expect(options.args[options.args.indexOf("--effort") + 1]).toBe("low");
      // Untrusted image: no auto-approval, only reads inside the staged dir.
      expect(options.args).not.toContain("--dangerously-skip-permissions");
      const settings = JSON.parse(options.args[options.args.indexOf("--settings") + 1]!);
      expect(settings).toEqual({
        permissions: { allow: [`read_file(${path.dirname(imagePath!)}/*)`] },
      });
      return '{"event":"result","result":{"conversation_id":"11111111-2222-3333-4444-555555555555","status":"SUCCESS","response":"A test image."}}';
    });
    const provider = buildAntigravityMediaUnderstandingProvider({ run: run as any });
    expect(provider.describeImage).toBeDefined();
    if (!provider.describeImage) throw new Error("expected describeImage");

    const result = await provider.describeImage({
      buffer: Buffer.from("fake-png"),
      fileName: "test.png",
      mime: "image/png",
      timeoutMs: 5_000,
      agentDir: "/tmp",
      cfg: {},
      model: "gemini-3.7-flash",
      provider: "google-antigravity-cli",
    } as any);

    expect(result).toEqual({ text: "A test image.", model: "gemini-3.7-flash" });
    // The throwaway conversation is deleted afterwards.
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].args).toEqual([
      "conversations", "clean", "--yes", "11111111-2222-3333-4444-555555555555",
    ]);
  });
});
