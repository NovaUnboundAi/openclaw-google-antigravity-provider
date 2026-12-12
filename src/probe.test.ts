import type { SpawnSyncReturns } from "node:child_process";
import { describe, expect, it } from "vitest";
import { probeAgy } from "./probe.ts";

const lookup = (fields: Partial<SpawnSyncReturns<string>>) => () =>
  ({ status: 0, stdout: "", stderr: "", output: [], pid: 1, signal: null, ...fields }) as SpawnSyncReturns<string>;

describe("probeAgy", () => {
  it("reports where agy was found", () => {
    expect(probeAgy(lookup({ stdout: "/home/u/.local/bin/agy\n" }))).toEqual({ ok: true, path: "/home/u/.local/bin/agy" });
  });

  it("explains how to install agy when it is not on PATH", () => {
    const notFound = probeAgy(lookup({ status: 1 }));
    expect(notFound).toMatchObject({ ok: false });
    expect(!notFound.ok && notFound.reason).toMatch(/not found on PATH \(exit 1\).*antigravity\.google\/docs\/cli\/install/);
    expect(probeAgy(lookup({ status: 1, stderr: "which: no agy in (/usr/bin)" }))).toEqual({
      ok: false,
      reason: "agy not found on PATH (exit 1): which: no agy in (/usr/bin)",
    });
    expect(probeAgy(lookup({ error: new Error("spawnSync which ENOENT") }))).toEqual({
      ok: false,
      reason: "agy CLI not found on PATH: spawnSync which ENOENT",
    });
  });
});
