import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyRunner } from "./agy-exec.ts";
import {
  clearAntigravityModelsCache,
  deriveModelMetadata,
  getLiveAntigravityModels,
  knownEffortsForModel,
  parseAgyModelsOutput,
  STATIC_MODEL_FALLBACK,
} from "./models.ts";

// Verbatim `agy models` output from agy 1.5.30 (order as printed), plus the
// row shapes other plans get.
const AGY_MODELS = [
  "Fetching available models...",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "",
  "claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
].join("\n");

const ok = (stdout: string): AgyRunner => async () => ({ stdout, stderr: "", exitCode: 0 });

describe("parseAgyModelsOutput", () => {
  it("collapses Gemini effort rows into one family and keeps other rows as printed", () => {
    expect(parseAgyModelsOutput(AGY_MODELS)).toEqual([
      {
        id: "gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        reasoning: true,
        contextWindow: 1_000_000,
        input: ["text", "image"],
        // Ascending, whatever order agy printed them in.
        efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6 (Thinking)",
        reasoning: true,
        contextWindow: 200_000,
        input: ["text", "image"],
      },
      {
        id: "gpt-oss-120b-medium",
        name: "GPT-OSS 120B (Medium)",
        // An effort suffix marks a reasoning model in any family.
        reasoning: true,
        contextWindow: 128_000,
        // GPT-OSS asks for the image back instead of opening the staged file.
        input: ["text"],
      },
    ]);
  });

  it("returns nothing for output without model rows", () => {
    expect(parseAgyModelsOutput("")).toEqual([]);
    expect(parseAgyModelsOutput("Please sign in\nno tabs here")).toEqual([]);
  });
});

describe("model metadata for ids outside the catalog", () => {
  it("derives capabilities from the family prefix", () => {
    expect(deriveModelMetadata("gemini-9-new")).toEqual({
      name: "gemini-9-new",
      reasoning: true,
      contextWindow: 1_000_000,
      input: ["text", "image"],
    });
    expect(deriveModelMetadata("claude-opus-4-6-thinking")).toMatchObject({ reasoning: true, contextWindow: 200_000 });
    expect(deriveModelMetadata("unknown-model")).toMatchObject({ reasoning: false, contextWindow: 200_000, input: ["text"] });
  });

  it("falls back to a collapsed Gemini family with its effort levels", () => {
    expect(STATIC_MODEL_FALLBACK.map((model) => [model.id, model.efforts])).toEqual([
      ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"]],
    ]);
  });
});

describe("getLiveAntigravityModels", () => {
  afterEach(() => clearAntigravityModelsCache());

  it("fetches once, serves the cache within the TTL and refetches after it", async () => {
    let time = 1_000_000;
    const now = () => time;
    const runner = vi.fn(ok(AGY_MODELS));

    const first = await getLiveAntigravityModels({ runner, ttlMs: 1_000, now });
    expect(first?.source).toBe("live");
    expect(first?.models.map((model) => model.id)).toEqual([
      "gemini-4-hydrogen",
      "claude-sonnet-4-6",
      "gpt-oss-120b-medium",
    ]);
    expect(runner.mock.calls[0]![0]).toMatchObject({ args: ["models"] });
    expect((await getLiveAntigravityModels({ runner, ttlMs: 1_000, now }))?.source).toBe("cache");
    expect(runner).toHaveBeenCalledTimes(1);

    time += 5_000;
    await getLiveAntigravityModels({ runner, ttlMs: 1_000, now });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good list when a refresh fails, and reports none before the first success", async () => {
    let time = 1_000_000;
    const now = () => time;
    const failing: AgyRunner = async () => ({ stdout: "", stderr: "Please sign in", exitCode: 1 });
    const throwing: AgyRunner = async () => {
      throw new Error("spawn agy ENOENT");
    };
    expect(await getLiveAntigravityModels({ runner: failing, now })).toBeNull();
    expect(await getLiveAntigravityModels({ runner: throwing, now })).toBeNull();

    await getLiveAntigravityModels({ runner: ok(AGY_MODELS), ttlMs: 1_000, now });
    time += 10_000;
    const stale = await getLiveAntigravityModels({ runner: failing, ttlMs: 1_000, now });
    expect(stale?.source).toBe("cache");
    expect(stale?.models).toHaveLength(3);
  });

  it("shares one fetch between callers, and a caller that aborts does not cancel it", async () => {
    let finish!: (result: { stdout: string; stderr: string; exitCode: number }) => void;
    const runner = vi.fn<AgyRunner>(() => new Promise((resolve) => (finish = resolve)));
    const impatient = new AbortController();

    const first = getLiveAntigravityModels({ runner, signal: impatient.signal });
    const second = getLiveAntigravityModels({ runner });
    expect(runner).toHaveBeenCalledTimes(1);
    // The shared fetch is not handed any caller's signal.
    expect(runner.mock.calls[0]![0].signal).toBeUndefined();

    impatient.abort();
    expect(await first).toBeNull();

    finish({ stdout: AGY_MODELS, stderr: "", exitCode: 0 });
    expect((await second)?.source).toBe("live");
    // The answer the first caller did not wait for is cached for the next one.
    expect((await getLiveAntigravityModels({ runner }))?.source).toBe("cache");
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("makes the fetched family's effort levels available to the effort clamp", async () => {
    await getLiveAntigravityModels({ runner: ok("gemini-9-test-low\tT (Low)\ngemini-9-test-max\tT (Max)") });
    expect(knownEffortsForModel("gemini-9-test")).toEqual(["low", "max"]);
    expect(knownEffortsForModel("claude-sonnet-4-6")).toBeUndefined();
  });
});
