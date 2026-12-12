import type { ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { afterEach, describe, expect, it, vi } from "vitest";
import providerDiscovery from "./provider-discovery.ts";
import type { AgyUsage } from "./agy-usage.ts";
import { GOOGLE_ANTIGRAVITY_PROVIDER_ID as ID } from "./backend.ts";
import { getLiveAntigravityModels, STATIC_MODEL_FALLBACK } from "./models.ts";
import {
  buildGoogleAntigravityProvider,
  GOOGLE_ANTIGRAVITY_AUTH_MARKER,
  listGoogleAntigravityCatalog,
} from "./provider.ts";

vi.mock("./models.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./models.ts")>()),
  getLiveAntigravityModels: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const installed = () => ({ ok: true as const, path: "/usr/local/bin/agy" });
const missing = () => ({ ok: false as const, reason: "agy not found on PATH" });

type CatalogContext = Parameters<NonNullable<ProviderPlugin["catalog"]>["run"]>[0];
const catalogContext = (env: NodeJS.ProcessEnv = { NODE_ENV: "production" }): CatalogContext => ({
  config: {},
  env,
  resolveProviderApiKey: () => ({ apiKey: undefined }),
  resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
});

describe("auth", () => {
  it("offers synthetic auth only while agy is installed", () => {
    expect(buildGoogleAntigravityProvider(ID, { probe: installed }).resolveSyntheticAuth?.({} as never)).toEqual({
      apiKey: GOOGLE_ANTIGRAVITY_AUTH_MARKER,
      source: "local agy runtime",
      mode: "api-key",
    });
    expect(buildGoogleAntigravityProvider(ID, { probe: missing }).resolveSyntheticAuth?.({} as never)).toBeNull();
  });

  it("stores a marker profile, snapshots the models and extends an existing allowlist", async () => {
    const run = (probe: typeof installed | typeof missing, confirmed: boolean) =>
      buildGoogleAntigravityProvider(ID, { probe }).auth?.[0]?.run({
        config: { agents: { defaults: { modelPolicy: { allow: ["openai/*"] } } } },
        prompter: { note: async () => undefined, confirm: async () => confirmed },
      } as never);

    const result = await run(installed, true);
    expect(result?.profiles).toEqual([
      { profileId: `${ID}:local`, credential: { type: "api_key", provider: ID, key: GOOGLE_ANTIGRAVITY_AUTH_MARKER } },
    ]);
    const patch = result?.configPatch as {
      models: { providers: Record<string, { name: string; icon: unknown; models: unknown[] }> };
      agents: { defaults: { models: Record<string, unknown>; modelPolicy: { allow: string[] } } };
    };
    expect(patch.models.providers[ID]).toMatchObject({
      name: "Google Antigravity CLI",
      icon: { source: "builtin", name: "antigravity" },
      models: [{ id: "gemini-4-hydrogen", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
    expect(patch.agents.defaults.models[`${ID}/*`]).toEqual({ agentRuntime: { id: ID } });
    expect(patch.agents.defaults.modelPolicy.allow).toEqual(["openai/*", `${ID}/gemini-4-hydrogen`]);

    expect(await run(installed, false)).toEqual({ profiles: [] });
    await expect(run(missing, true)).rejects.toThrow("agy not found on PATH");
  });
});

describe("model resolution", () => {
  const provider = buildGoogleAntigravityProvider();

  it("resolves any plain model id with capabilities derived from its family", () => {
    expect(provider.resolveDynamicModel?.({ modelId: "gemini-9.0-flash-high" } as never)).toEqual({
      id: "gemini-9.0-flash-high",
      name: "gemini-9.0-flash-high",
      provider: ID,
      api: "google-generative-ai",
      baseUrl: "http://antigravity.local",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 65_536,
    });
    expect(provider.resolveDynamicModel?.({ modelId: "claude-sonnet-4-6" } as never)).toMatchObject({
      contextWindow: 200_000,
    });
  });

  // The picker asks about every `agents.defaults.models` key, including the
  // `google-antigravity-cli/*` routing wildcard, and a model value must never
  // be readable as a CLI option.
  it.each(["", "*", "google-antigravity-cli/*", "--conversation", "gemini model", "Gemini-4-Hydrogen"])(
    "rejects %j as a model id",
    (modelId) => {
      expect(provider.isModernModelRef?.({ modelId } as never)).toBe(false);
      expect(provider.resolveDynamicModel?.({ modelId } as never)).toBeUndefined();
    },
  );
});

describe.each([
  { surface: "full provider", build: () => buildGoogleAntigravityProvider() },
  { surface: "lightweight discovery entry", build: () => providerDiscovery },
])("$surface catalogs", ({ build }) => {
  it("publishes the live account inventory, passing the caller's signal on", async () => {
    const models = [
      { id: "gemini-9.0-flash", name: "Gemini 9.0 Flash", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] as const },
    ];
    vi.mocked(getLiveAntigravityModels).mockResolvedValue({ models, source: "live", fetchedAt: 1_000, expiresAt: 2_000 });
    const controller = new AbortController();
    const result = await build().catalog?.run({ ...catalogContext(), signal: controller.signal });

    expect(getLiveAntigravityModels).toHaveBeenCalledExactlyOnceWith({ signal: controller.signal });
    if (!result || !("provider" in result)) throw new Error("expected live provider catalog");
    expect(result.provider.agentRuntime).toEqual({ id: ID });
    expect(result.provider.models).toEqual([
      expect.objectContaining({ ...models[0], maxTokens: 65_536, agentRuntime: { id: ID } }),
    ]);
  });

  it("falls back to the static catalog, which matches the manifest", async () => {
    vi.mocked(getLiveAntigravityModels).mockResolvedValue(null);
    const provider = build();
    expect(await provider.catalog?.run(catalogContext())).toBeNull();

    const fallback = await provider.staticCatalog?.run(catalogContext());
    if (!fallback || !("provider" in fallback)) throw new Error("expected static provider catalog");
    const { default: manifest } = await import("../openclaw.plugin.json", { with: { type: "json" } });
    expect(fallback.provider.models.map(({ maxTokens: _m, agentRuntime: _a, ...model }) => model)).toEqual(
      manifest.modelCatalog.providers[ID].models,
    );
    expect(fallback.provider.models.map((model) => model.id)).toEqual(STATIC_MODEL_FALLBACK.map((m) => m.id));
  });

  it.each([{ NODE_ENV: "test" }, { VITEST: "true" }])("stays offline in test environments (%j)", async (env) => {
    expect(await build().catalog?.run(catalogContext(env))).toBeNull();
    expect(getLiveAntigravityModels).not.toHaveBeenCalled();
  });
});

describe("unified model catalog", () => {
  it("lists live rows with their freshness, and nothing when agy cannot be reached", async () => {
    vi.mocked(getLiveAntigravityModels).mockResolvedValue({
      models: STATIC_MODEL_FALLBACK,
      source: "cache",
      fetchedAt: 1_000,
      expiresAt: 2_000,
    });
    const ctx = { ...catalogContext(), timeoutMs: 500 };
    expect(await listGoogleAntigravityCatalog(ctx)).toEqual([
      {
        kind: "text",
        provider: ID,
        model: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        source: "cache",
        capabilities: { reasoning: true, input: ["text", "image"], contextWindow: 1_000_000 },
        fetchedAt: 1_000,
        expiresAt: 2_000,
      },
    ]);
    expect(getLiveAntigravityModels).toHaveBeenCalledWith({ timeoutMs: 500, signal: undefined });

    vi.mocked(getLiveAntigravityModels).mockResolvedValue(null);
    expect(await listGoogleAntigravityCatalog(ctx)).toBeNull();
  });
});

describe("quota reporting", () => {
  const usage: AgyUsage = {
    fetchedAt: 0,
    buckets: [{ group: "Gemini Models", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.75, resetAtMs: 1_800_000_000_000 }],
  };
  const fetchContext = { provider: ID, token: GOOGLE_ANTIGRAVITY_AUTH_MARKER, timeoutMs: 5_000 } as never;

  it("answers usage auth with the marker only for this host's agy account", async () => {
    const provider = buildGoogleAntigravityProvider(ID, { probe: installed });
    expect(await provider.resolveUsageAuth?.({ provider: ID } as never)).toEqual({ token: GOOGLE_ANTIGRAVITY_AUTH_MARKER });
    expect(await provider.resolveUsageAuth?.({ provider: ID, requiredAuthProfileId: `${ID}:local` } as never)).toEqual({
      token: GOOGLE_ANTIGRAVITY_AUTH_MARKER,
      authProfileId: `${ID}:local`,
    });
    expect(await provider.resolveUsageAuth?.({ provider: ID, requiredAuthProfileId: "google:work" } as never)).toEqual({ handled: true });
    expect(
      await buildGoogleAntigravityProvider(ID, { probe: missing }).resolveUsageAuth?.({ provider: ID } as never),
    ).toEqual({ handled: true });
  });

  it("reports agy's quota buckets as usage windows", async () => {
    const getUsage = vi.fn(async () => usage);
    const signal = new AbortController().signal;
    const provider = buildGoogleAntigravityProvider(ID, { getUsage });
    expect(await provider.fetchUsageSnapshot?.({ ...(fetchContext as object), signal } as never)).toEqual({
      provider: ID,
      displayName: "Google Antigravity CLI",
      windows: [{ label: "Week", groupLabel: "Gemini Models", usedPercent: 25, resetAt: 1_800_000_000_000 }],
    });
    expect(getUsage).toHaveBeenCalledWith({ signal });
  });

  it("reports a failed lookup as an error snapshot", async () => {
    const provider = buildGoogleAntigravityProvider(ID, {
      getUsage: async () => {
        throw new Error("agy usage failed: Please sign in");
      },
    });
    expect(await provider.fetchUsageSnapshot?.(fetchContext)).toEqual({
      provider: ID,
      displayName: "Google Antigravity CLI",
      windows: [],
      error: "agy usage failed: Please sign in",
    });
  });
});

describe("failover classification", () => {
  it("names the reason for agy failures and stays out of the rest", () => {
    const classify = buildGoogleAntigravityProvider().classifyFailoverReason!;
    expect(classify({ errorMessage: 'error: conversation "5a332399-0c95" not found' })).toBe("session_expired");
    expect(classify({ errorMessage: "error: Eligibility check failed: Your current account is not eligible for Antigravity." })).toBe("auth");
    expect(classify({ errorMessage: "ECONNRESET" })).toBeUndefined();
  });
});
