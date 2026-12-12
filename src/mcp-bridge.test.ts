import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildInjectedServers,
  removeLegacyBridgeEntries,
  resolveAgyMcpConfigPath,
  translateServerToAgy,
} from "./mcp-bridge.ts";

// The exact shape openclaw materialises for its loopback tool server.
const LOOPBACK = {
  type: "http",
  url: "http://127.0.0.1:8931/mcp",
  alwaysLoad: true,
  headers: { Authorization: "Bearer tok-abc123", "x-openclaw-cli-capture-key": "" },
};

describe("translating OpenClaw's MCP servers into agy's schema", () => {
  it("renames url to serverUrl, keeps headers, and drops what agy does not know", () => {
    expect(translateServerToAgy(LOOPBACK)).toEqual({
      serverUrl: "http://127.0.0.1:8931/mcp",
      headers: LOOPBACK.headers,
    });
  });

  it("passes stdio servers through and maps excludeTools onto disabledTools", () => {
    expect(
      translateServerToAgy({ command: "node", args: ["server.js"], cwd: "/srv", env: { A: "1" }, trust: true, excludeTools: ["b", "a", "b", 7] }),
    ).toEqual({ command: "node", args: ["server.js"], cwd: "/srv", env: { A: "1" }, disabledTools: ["a", "b"] });
  });

  it.each([[null], ["text"], [[]], [{}], [{ type: "http" }]])("drops %j, which has no transport", (server) => {
    expect(translateServerToAgy(server)).toBeUndefined();
  });

  it("keeps server names as they are and skips unusable entries", () => {
    expect(buildInjectedServers({ mcpServers: { openclaw: LOOPBACK, broken: { type: "http" } } })).toEqual({
      openclaw: { serverUrl: LOOPBACK.url, headers: LOOPBACK.headers },
    });
    for (const settings of [undefined, "garbage", {}, { mcpServers: [] }]) {
      expect(buildInjectedServers(settings)).toEqual({});
    }
  });
});

describe("cleaning up after plugin versions that wrote into the user's agy config", () => {
  let home = "";
  let configPath = "";
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mcp-legacy-"));
    configPath = resolveAgyMcpConfigPath({ HOME: home });
    await fs.mkdir(path.dirname(configPath), { recursive: true });
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it("looks at agy's HOME-level config", () => {
    expect(configPath).toBe(path.join(home, ".gemini", "config", "mcp_config.json"));
  });

  it("removes openclaw__ entries and keeps everything else in the file", async () => {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        theme: "dark",
        mcpServers: { mine: { command: "my-server" }, openclaw__openclaw: { serverUrl: "http://127.0.0.1:1/mcp" } },
      }),
    );
    expect(await removeLegacyBridgeEntries(configPath)).toBe(1);
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual({
      theme: "dark",
      mcpServers: { mine: { command: "my-server" } },
    });
    expect(await fs.readdir(path.dirname(configPath))).toEqual(["mcp_config.json"]);
  });

  it.each([
    ["has no leftovers", JSON.stringify({ mcpServers: { mine: { command: "x" } } })],
    // agy accepts comments and trailing commas; JSON.parse does not.
    ["is not strict JSON", '{\n  // my servers\n  "mcpServers": { "openclaw__openclaw": {}, },\n}'],
  ])("leaves a file that %s byte-for-byte alone", async (_case, original) => {
    await fs.writeFile(configPath, original);
    expect(await removeLegacyBridgeEntries(configPath)).toBe(0);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  it("does nothing when there is no file", async () => {
    expect(await removeLegacyBridgeEntries(configPath)).toBe(0);
  });
});
