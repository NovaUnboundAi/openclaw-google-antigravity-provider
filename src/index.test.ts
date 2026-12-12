import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import plugin from "./plugin.ts";
import { GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_REF, GOOGLE_ANTIGRAVITY_PROVIDER_ID as ID } from "./backend.ts";
import { registerAntigravityCatchUpHook } from "./index.ts";
import { ANTIGRAVITY_TOOL_NAMES } from "./tools.ts";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function fakeApi(overrides: Record<string, unknown> = {}) {
  const api = {
    pluginConfig: {},
    registerReload: vi.fn(),
    registerAutoEnableProbe: vi.fn(),
    registerProvider: vi.fn(),
    registerCliBackend: vi.fn(),
    registerModelCatalogProvider: vi.fn(),
    registerSessionCatalog: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerMediaUnderstandingProvider: vi.fn(),
    on: vi.fn(),
    ...overrides,
  };
  return api;
}

describe("plugin registration", () => {
  it("registers every surface the manifest declares", () => {
    const api = fakeApi();
    plugin.register!(api as never);

    expect(plugin.id).toBe(manifest.id);
    expect(api.registerProvider.mock.calls[0]![0].id).toBe(manifest.providers[0]);
    expect(api.registerCliBackend.mock.calls[0]![0].id).toBe(manifest.cliBackends[0]);
    expect(api.registerModelCatalogProvider.mock.calls[0]![0]).toMatchObject({ provider: ID, kinds: ["text"] });
    expect(api.registerSessionCatalog.mock.calls[0]![0]).toMatchObject({
      id: "antigravity",
      // The catalog reads agy's store even under an isolated process HOME.
      supportsProcessHomeIsolation: true,
    });
    expect(api.registerTool.mock.calls[0]![1]).toEqual({ names: manifest.contracts.tools });
    expect(manifest.contracts.tools).toEqual(ANTIGRAVITY_TOOL_NAMES);
    expect(api.registerCommand.mock.calls[0]![0].name).toBe(manifest.cliCommands[0].name);
    expect(api.registerMediaUnderstandingProvider.mock.calls[0]![0].id).toBe(
      manifest.contracts.mediaUnderstandingProviders[0],
    );
    expect(api.on).toHaveBeenCalledWith("before_prompt_build", expect.any(Function), {
      registrationId: `${ID}:catch-up`,
    });
    expect(api.registerReload).toHaveBeenCalledWith({ restartPrefixes: [`plugins.entries.${ID}.config`] });

    // Usage discovery reads the manifest contract before loading the hooks.
    const provider = api.registerProvider.mock.calls[0]![0];
    expect(manifest.contracts.usageProviders).toEqual([ID]);
    expect(typeof provider.resolveUsageAuth).toBe("function");
    expect(typeof provider.fetchUsageSnapshot).toBe("function");
  });

  it("keeps manifest and package metadata in step with the code", () => {
    expect(`${ID}/${manifest.modelCatalog.providers[ID].defaultModel}`).toBe(GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_REF);
    expect(packageJson.openclaw.extensions).toEqual(["./dist/index.js"]);
    expect(manifest.providerCatalogEntry).toBe("./dist/provider-discovery.js");
  });

  it("auto-enables only for a provider config that lists models", () => {
    const api = fakeApi();
    plugin.register!(api as never);
    const probe = api.registerAutoEnableProbe.mock.calls[0]![0];
    expect(probe({ config: {} })).toBeNull();
    expect(probe({ config: { models: { providers: { [ID]: { models: [] } } } } })).toBeNull();
    expect(probe({ config: { models: { providers: { [ID]: { models: [{ id: "gemini-4-hydrogen" }] } } } } })).toMatch(
      /configured with 1 model/,
    );
  });

  it("skips what the host or the config rules out, and survives a failing registration", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const api = fakeApi({
      pluginConfig: { sessionCatalog: { enabled: false } },
      registerTool: undefined,
      registerProvider: vi.fn(() => {
        throw new Error("boom");
      }),
    });
    plugin.register!(api as never);
    expect(api.registerSessionCatalog).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("registerProvider failed: boom"));
    // Everything after the failure still registered.
    expect(api.registerCliBackend).toHaveBeenCalled();
    expect(api.registerCommand).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("cross-provider catch-up hook", () => {
  const messages = [
    { role: "user", content: "first" },
    { role: "assistant", provider: ID, content: "agy answer" },
    { role: "user", content: "question for claude" },
    { role: "assistant", provider: "anthropic", content: "claude answer" },
  ];
  const run = async (ctx: Record<string, unknown>, event: Record<string, unknown> = {}) => {
    const on = vi.fn();
    registerAntigravityCatchUpHook({ on } as never);
    const handler = on.mock.calls[0]![1];
    return await handler({ prompt: "back to agy", messages, ...event }, ctx);
  };

  it("hands a resumed agy conversation the turns another provider ran", async () => {
    const result = await run({ modelProviderId: ID });
    expect(result.prependContext).toContain("<turns_you_missed>");
    expect(result.prependContext).toContain("Assistant: claude answer");
    expect(result.prependContext).not.toContain("agy answer");
  });

  it("stays quiet for other providers and when OpenClaw seeds a fresh conversation with the history", async () => {
    expect(await run({ modelProviderId: "anthropic" })).toBeUndefined();
    expect(
      await run({ modelProviderId: ID }, { continuity: { state: "invalidated", history: "included" } }),
    ).toBeUndefined();
    expect(await run({ modelProviderId: ID }, { continuity: { state: "fresh", history: "included" } })).toBeUndefined();
    // A resumed conversation, or a fresh one without the history, still needs it.
    expect(await run({ modelProviderId: ID }, { continuity: { state: "resumed", history: "included" } })).toBeDefined();
    expect(await run({ modelProviderId: ID }, { continuity: { state: "fresh", history: "none" } })).toBeDefined();
  });
});
