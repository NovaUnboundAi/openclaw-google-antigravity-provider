import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyRunner } from "./agy-exec.ts";
import {
  clearAgyUsageCache,
  formatAgyUsageText,
  getAgyUsage,
  parseAgyUsageOutput,
  toUsageWindows,
} from "./agy-usage.ts";

// Verbatim `agy usage --output-format json` from agy 1.5.30, plus a second
// group to cover accounts with more than one, and a bucket without a fraction.
const USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t85%\t2026-12-19T14:34:34Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.8523439764976501,
              reset_time: "2026-12-19T14:34:34Z",
            },
          ],
        },
        {
          name: "Claude Models",
          buckets: [
            { id: "claude-5h", name: "5-Hour Limit Remaining", window: "5h", remaining_fraction: 0 },
            { id: "claude-count", name: "Requests" },
          ],
        },
      ],
    },
  },
});

const ok = (stdout: string): AgyRunner => async () => ({ stdout, stderr: "", exitCode: 0 });

describe("agy usage parsing", () => {
  const usage = parseAgyUsageOutput(USAGE_JSON, 1_000);
  if (!usage || usage instanceof Error) throw new Error("fixture did not parse");

  it("maps each quota bucket to a used-percent window", () => {
    expect(toUsageWindows(usage)).toEqual([
      { label: "Week", groupLabel: "Gemini Models", usedPercent: 14.8, resetAt: Date.parse("2026-12-19T14:34:34Z") },
      { label: "5h", groupLabel: "Claude Models", usedPercent: 100 },
      // The bucket with no fraction cannot be a percentage and is left out.
    ]);
  });

  it("renders every bucket for /antigravity usage", () => {
    expect(formatAgyUsageText(usage)).toBe(
      [
        "Gemini Models (weekly): 85% remaining, resets 2026-12-19T14:34:34.000Z",
        "Claude Models (5h): 0% remaining",
        "Claude Models: quota info unavailable",
      ].join("\n"),
    );
  });

  it("tells a failed answer from output that is not usage JSON", () => {
    expect(parseAgyUsageOutput(JSON.stringify({ status: "ERROR", error: "not signed in" }))).toEqual(
      new Error("not signed in"),
    );
    expect(parseAgyUsageOutput("Please sign in")).toBeUndefined();
    expect(parseAgyUsageOutput('{"status":"SUCCESS"}')).toBeUndefined();
  });
});

describe("getAgyUsage", () => {
  afterEach(() => clearAgyUsageCache());

  it("asks agy for JSON once and caches the answer for a minute", async () => {
    let time = 0;
    const runner = vi.fn(ok(USAGE_JSON));
    const first = await getAgyUsage({ runner, now: () => time });
    expect(first.buckets).toHaveLength(3);
    expect(runner.mock.calls[0]![0].args).toEqual(["usage", "--output-format", "json"]);

    time = 59_000;
    await getAgyUsage({ runner, now: () => time });
    expect(runner).toHaveBeenCalledTimes(1);
    time = 61_000;
    await getAgyUsage({ runner, now: () => time });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("keeps a slow answer for the next caller when the first one's deadline passes", async () => {
    let finish!: (result: { stdout: string; stderr: string; exitCode: number }) => void;
    const runner = vi.fn<AgyRunner>(() => new Promise((resolve) => (finish = resolve)));
    const deadline = new AbortController();
    const first = getAgyUsage({ runner, signal: deadline.signal });
    deadline.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });

    finish({ stdout: USAGE_JSON, stderr: "", exitCode: 0 });
    await vi.waitFor(async () => expect((await getAgyUsage({ runner })).buckets).toHaveLength(3));
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("reports why agy could not answer", async () => {
    const signedOut: AgyRunner = async () => ({ stdout: "", stderr: "Please sign in\n", exitCode: 1 });
    await expect(getAgyUsage({ runner: signedOut })).rejects.toThrow("agy usage failed: Please sign in");
  });
});
