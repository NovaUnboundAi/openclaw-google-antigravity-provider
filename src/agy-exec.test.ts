import { describe, expect, it } from "vitest";
import { runAgy, waitUnlessAborted } from "./agy-exec.ts";

// `node -e` stands in for agy: these exercise the real spawn path.
const node = (script: string, extra: Partial<Parameters<typeof runAgy>[0]> = {}) =>
  runAgy({ command: process.execPath, args: ["-e", script], timeoutMs: 10_000, ...extra });

describe("runAgy", () => {
  it("returns output and exit code without treating a non-zero exit as a throw", async () => {
    expect(await node('process.stdout.write("out"); process.stderr.write("err"); process.exit(3)')).toEqual({
      stdout: "out",
      stderr: "err",
      exitCode: 3,
    });
  });

  it("caps captured output", async () => {
    const result = await node('process.stdout.write("x".repeat(5000))', { maxOutputBytes: 100 });
    expect(result.stdout).toHaveLength(100);
  });

  it("rejects when the binary is missing", async () => {
    await expect(runAgy({ command: "/nonexistent/agy", args: ["models"], timeoutMs: 1_000 })).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("kills the process and rejects on timeout", async () => {
    const started = Date.now();
    await expect(node("setTimeout(() => {}, 60000)", { timeoutMs: 150 })).rejects.toThrow(/timed out after 150ms/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills the process and rejects with AbortError on abort, before or during the run", async () => {
    const controller = new AbortController();
    const running = node("setTimeout(() => {}, 60000)", { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    await expect(node("0", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("waitUnlessAborted", () => {
  it("releases the waiting caller on abort and leaves the work running", async () => {
    let finish!: (value: string) => void;
    const work = new Promise<string>((resolve) => (finish = resolve));
    const controller = new AbortController();
    const waiting = waitUnlessAborted(work, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    finish("done");
    expect(await waitUnlessAborted(work)).toBe("done");
  });
});
