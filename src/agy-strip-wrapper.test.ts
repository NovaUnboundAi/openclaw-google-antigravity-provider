import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseGoogleAntigravityJsonlEvent } from "./backend.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function runWrapper(diagnostic: string, exitCode: number, pauseOutput = false, pauseStderr = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wrapper-test-"));
  roots.push(root);
  const fakeAgy = path.join(root, "agy.mjs");
  await fs.writeFile(fakeAgy, `
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: {
      step_type: "agent_response", text_delta: "partial answer"
    }}) + "\\n");
    process.stderr.write(${JSON.stringify(diagnostic)}, () => { process.exitCode = ${exitCode}; });
  `);
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./agy-strip-wrapper.ts", import.meta.url)), fakeAgy,
    ], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        OPENCLAW_ANTIGRAVITY_REAL_COMMAND: process.execPath,
        OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: "false",
        ANTIGRAVITY_USER_DATA_DIR: path.join(root, "profile"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    if (pauseOutput) {
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 150);
    }
    if (pauseStderr) {
      child.stderr.pause();
      setTimeout(() => child.stderr.resume(), 150);
    }
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("agy wrapper subprocess boundary", () => {
  it.each([
    ['AGY_ERROR: {"message":"quota exceeded","http_code":429}', 3, "quota exceeded"],
    ["[agy] print timeout after 1s; returning partial output", 0, "--print-timeout expired"],
  ])("surfaces a terminal marker after partial stdout: %s", async (diagnostic, code, expected) => {
    const result = await runWrapper(diagnostic, code);
    expect(result.code).toBe(code);
    expect(result.stderr).toBe(diagnostic);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).step_update.text_delta).toBe("partial answer");
    const parsed = parseGoogleAntigravityJsonlEvent(lines[1]!);
    expect(parsed).toEqual({ kind: "result", errorText: expect.stringContaining(expected) });
  });

  it.each([false, true])("flushes diagnostics with a slow stderr reader (terminal error: %s)", async (terminalError) => {
    const prefix = terminalError ? 'AGY_ERROR: {"message":"backend failed"}\n' : "";
    const diagnostic = prefix + "x".repeat(1024 * 1024) + "\n";
    const result = await runWrapper(diagnostic, terminalError ? 3 : 0, false, true);
    expect(result.code).toBe(terminalError ? 3 : 0);
    expect(result.stderr).toBe(diagnostic);
    const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(events).toHaveLength(terminalError ? 2 : 1);
    if (terminalError) expect(events.at(-1)!.result.error).toBe("backend failed");
  });

  it("flushes a large synthetic error before exiting with a slow stdout consumer", async () => {
    const message = "backend failure ".repeat(32768);
    const result = await runWrapper(`AGY_ERROR: ${JSON.stringify({ message })}\n`, 3, true);
    expect(result.code).toBe(3);
    const finalLine = result.stdout.trim().split("\n").at(-1)!;
    expect(JSON.parse(finalLine).result.error).toBe(message.trim());
  });
});

// Fake agy that reports the argv it received and the per-run config it can
// see through --add-dir, then emits agy-shaped stream-json.
async function runWrapperWithArgv(args: string[], env: Record<string, string> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wrapper-argv-"));
  roots.push(root);
  const home = path.join(root, "home");
  await fs.mkdir(path.join(home, ".gemini", "config"), { recursive: true });
  const fakeAgy = path.join(root, "agy.mjs");
  await fs.writeFile(fakeAgy, `
    import fs from "node:fs";
    import path from "node:path";
    const argv = process.argv.slice(2);
    const i = argv.indexOf("--add-dir");
    const dir = i >= 0 ? argv[i + 1] : undefined;
    const seen = { argv, rules: [], mcp: undefined };
    if (dir) {
      const rules = path.join(dir, ".agents", "rules");
      if (fs.existsSync(rules)) seen.rules = fs.readdirSync(rules).sort().map((f) => fs.readFileSync(path.join(rules, f), "utf8"));
      const mcp = path.join(dir, ".agents", "mcp_config.json");
      if (fs.existsSync(mcp)) seen.mcp = JSON.parse(fs.readFileSync(mcp, "utf8"));
    }
    fs.writeFileSync(${JSON.stringify(path.join(root, "seen.json"))}, JSON.stringify(seen));
    process.stdout.write(JSON.stringify({ event: "init", conversation_id: "11111111-2222-3333-4444-555555555555" }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "11111111-2222-3333-4444-555555555555", status: "SUCCESS", response: "ok" } }) + "\\n");
  `);
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./agy-strip-wrapper.ts", import.meta.url)), fakeAgy, ...args,
    ], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: root,
        OPENCLAW_ANTIGRAVITY_REAL_COMMAND: process.execPath,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  let seen: { argv: string[]; rules: string[]; mcp?: any } | undefined;
  try {
    seen = JSON.parse(await fs.readFile(path.join(root, "seen.json"), "utf8"));
  } catch {}
  return { ...result, seen, root, home };
}

describe("agy wrapper per-run configuration", () => {
  it("turns the system prompt file and OpenClaw's MCP server into private --add-dir config", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wrapper-inputs-"));
    roots.push(dir);
    const promptFile = path.join(dir, "system-prompt.md");
    await fs.writeFile(promptFile, "You are Juno. Follow AGENTS.md.");
    const settings = path.join(dir, "settings.json");
    await fs.writeFile(settings, JSON.stringify({
      mcpServers: { openclaw: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } } },
    }));
    const result = await runWrapperWithArgv(
      ["--print", "hi", "--openclaw-system-prompt-file", promptFile, "--model", "gemini-4-hydrogen"],
      { GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings, OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: "true" },
    );
    expect(result.code).toBe(0);
    const argv = result.seen!.argv;
    expect(argv).not.toContain("--openclaw-system-prompt-file");
    expect(argv.slice(0, 4)).toEqual(["--print", "hi", "--model", "gemini-4-hydrogen"]);
    expect(argv[4]).toBe("--add-dir");
    expect(result.seen!.rules.some((rule) => rule.includes("You are Juno. Follow AGENTS.md."))).toBe(true);
    expect(result.seen!.mcp).toEqual({
      mcpServers: { openclaw: { serverUrl: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } } },
    });
    // The private directory stays for the next turn (agy's prompt cache needs
    // the same path and rules); the bearer token does not.
    expect(argv[5]!.startsWith(result.root)).toBe(true);
    await expect(fs.stat(path.join(argv[5]!, ".agents", "mcp_config.json"))).rejects.toThrow(/ENOENT/);
    // The user's own agy MCP config was never created.
    await expect(fs.stat(path.join(result.home, ".gemini", "config", "mcp_config.json"))).rejects.toThrow(/ENOENT/);
    expect(result.stdout).toContain('"response":"ok"');
  });

  it("runs agy without --add-dir when there is nothing to configure", async () => {
    const result = await runWrapperWithArgv(["--print", "hi"], { OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: "false" });
    expect(result.seen!.argv).toEqual(["--print", "hi"]);
  });

  it("cleans openclaw__ leftovers from older plugin versions out of the user's MCP config", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wrapper-legacy-"));
    roots.push(root);
    // HOME is created by the helper; seed it through a second run's env.
    const home = path.join(root, "home");
    const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, JSON.stringify({
      mcpServers: { mine: { command: "x" }, openclaw__openclaw: { serverUrl: "http://127.0.0.1:1/mcp" } },
    }));
    const fakeAgy = path.join(root, "agy.mjs");
    await fs.writeFile(fakeAgy, "process.exit(0);");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [
        fileURLToPath(new URL("./agy-strip-wrapper.ts", import.meta.url)), fakeAgy, "--print", "hi",
      ], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: home, OPENCLAW_ANTIGRAVITY_REAL_COMMAND: process.execPath },
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual({ mcpServers: { mine: { command: "x" } } });
  });

  it("refuses to run when the exact-cap marker arrives without the cap", async () => {
    const result = await runWrapperWithArgv(["--print", "hi", "--openclaw-exact-tool-cap"]);
    expect(result.code).toBe(1);
    expect(result.seen).toBeUndefined();
    const parsed = parseGoogleAntigravityJsonlEvent(result.stdout.trim().split("\n").at(-1)!);
    expect(parsed).toEqual({ kind: "result", errorText: expect.stringContaining("exact tool cap") });
  });
});
