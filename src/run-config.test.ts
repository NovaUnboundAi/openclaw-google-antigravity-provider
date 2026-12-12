import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildRunConfig,
  chunkUtf8,
  extractSystemPromptFileArg,
  RULE_CHUNK_BYTES,
  SYSTEM_PROMPT_FILE_ARG,
} from "./run-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-run-config-test-"));
  roots.push(dir);
  return dir;
}

const LOOPBACK_SETTINGS = {
  mcpServers: {
    openclaw: {
      type: "http",
      url: "http://127.0.0.1:8931/mcp",
      headers: { Authorization: "Bearer tok-abc123", "x-openclaw-cli-capture-key": "k" },
    },
  },
};

describe("extractSystemPromptFileArg", () => {
  it("removes the wrapper-only flag and its value", () => {
    expect(
      extractSystemPromptFileArg(["--print", "hi", SYSTEM_PROMPT_FILE_ARG, "/tmp/p.md", "--model", "m"]),
    ).toEqual({ args: ["--print", "hi", "--model", "m"], systemPromptPath: "/tmp/p.md" });
    expect(extractSystemPromptFileArg([`${SYSTEM_PROMPT_FILE_ARG}=/x.md`, "-p", "y"])).toEqual({
      args: ["-p", "y"],
      systemPromptPath: "/x.md",
    });
  });

  it("passes argv without the flag through unchanged", () => {
    expect(extractSystemPromptFileArg(["--print", "hi"])).toEqual({ args: ["--print", "hi"] });
  });
});

describe("chunkUtf8", () => {
  it("keeps short text whole", () => {
    expect(chunkUtf8("hello")).toEqual(["hello"]);
  });

  it("splits on paragraph boundaries under the byte cap, losing nothing", () => {
    const paragraph = `${"ü".repeat(3000)}\n\n`;
    const text = paragraph.repeat(10);
    const chunks = chunkUtf8(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(RULE_CHUNK_BYTES);
      expect(chunk.endsWith("\n\n")).toBe(true);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("never splits a surrogate pair", () => {
    const text = "😀".repeat(20_000);
    const chunks = chunkUtf8(text, 1001);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(chunk).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  });
});

describe("buildRunConfig", () => {
  it("returns undefined when there is nothing to configure", async () => {
    await expect(
      buildRunConfig({ cwd: "/w", exposeTools: false, tmpDir: await tmp() }),
    ).resolves.toBeUndefined();
  });

  it("writes OpenClaw's MCP server and system prompt into a private directory", async () => {
    const base = await tmp();
    const settingsPath = path.join(base, "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify(LOOPBACK_SETTINGS));
    const config = await buildRunConfig({
      cwd: "/work/space",
      mcpSettingsPath: settingsPath,
      exposeTools: true,
      systemPrompt: "You are Juno.\n\nBe kind.",
      tmpDir: base,
    });
    expect(config).toBeDefined();
    const dir = config!.dir;
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect(config!.mcpServers).toEqual(["openclaw"]);

    const mcp = JSON.parse(await fs.readFile(path.join(dir, ".agents", "mcp_config.json"), "utf8"));
    expect(mcp).toEqual({
      mcpServers: {
        openclaw: {
          serverUrl: "http://127.0.0.1:8931/mcp",
          headers: { Authorization: "Bearer tok-abc123", "x-openclaw-cli-capture-key": "k" },
        },
      },
    });
    const mcpMode = (await fs.stat(path.join(dir, ".agents", "mcp_config.json"))).mode & 0o777;
    expect(mcpMode).toBe(0o600);

    const rules = (await fs.readdir(path.join(dir, ".agents", "rules"))).sort();
    expect(rules).toEqual(["openclaw-00-run.md", "openclaw-001-system.md"]);
    const notice = await fs.readFile(path.join(dir, ".agents", "rules", "openclaw-00-run.md"), "utf8");
    expect(notice).toMatch(/^---\ntrigger: always_on\n---\n/);
    expect(notice).toContain(dir);
    expect(notice).toContain("Your working directory is /work/space.");
    expect(notice).toContain("MCP server named `openclaw`");
    const system = await fs.readFile(path.join(dir, ".agents", "rules", "openclaw-001-system.md"), "utf8");
    expect(system).toContain("You are Juno.\n\nBe kind.");

    await config!.cleanup();
    await expect(fs.stat(dir)).rejects.toThrow(/ENOENT/);
  });

  it("splits a large system prompt across rule files under agy's 24 KB cap", async () => {
    const base = await tmp();
    const prompt = Array.from({ length: 30 }, (_, i) => `Section ${i}\n${"x".repeat(2000)}`).join("\n\n");
    const config = await buildRunConfig({ cwd: "/w", exposeTools: false, systemPrompt: prompt, tmpDir: base });
    const rulesDir = path.join(config!.dir, ".agents", "rules");
    const files = (await fs.readdir(rulesDir)).filter((name) => name.endsWith("-system.md")).sort();
    expect(files.length).toBeGreaterThan(1);
    let joined = "";
    for (const name of files) {
      const content = await fs.readFile(path.join(rulesDir, name), "utf8");
      expect(Buffer.byteLength(content, "utf8")).toBeLessThan(24 * 1024);
      joined += content;
    }
    for (let i = 0; i < 30; i += 1) expect(joined).toContain(`Section ${i}\n`);
    // No MCP file when tools are not exposed.
    await expect(fs.stat(path.join(config!.dir, ".agents", "mcp_config.json"))).rejects.toThrow(/ENOENT/);
  });

  it("skips OpenClaw's tools when exposure is off, even with settings present", async () => {
    const base = await tmp();
    const settingsPath = path.join(base, "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify(LOOPBACK_SETTINGS));
    await expect(
      buildRunConfig({ cwd: "/w", mcpSettingsPath: settingsPath, exposeTools: false, tmpDir: base }),
    ).resolves.toBeUndefined();
  });

  it("treats unreadable MCP settings as no tools instead of failing the run", async () => {
    const base = await tmp();
    const settingsPath = path.join(base, "settings.json");
    await fs.writeFile(settingsPath, "{ not json");
    const config = await buildRunConfig({
      cwd: "/w",
      mcpSettingsPath: settingsPath,
      exposeTools: true,
      systemPrompt: "hi",
      tmpDir: base,
    });
    expect(config?.mcpServers).toEqual([]);
  });
});
