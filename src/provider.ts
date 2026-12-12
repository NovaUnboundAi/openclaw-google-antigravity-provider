// The model provider: auth wizard, model catalogs, quota reporting and error
// classification. Kept apart from the plugin entry (src/index.ts) so the
// lightweight discovery entry can load it without the session catalog, tools
// and media code.

import type {
  ProviderAuthContext,
  ProviderPlugin,
  ProviderRuntimeModel,
  UnifiedModelCatalogEntry,
  UnifiedModelCatalogProviderContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { classifyAgyError } from "./agy-errors.ts";
import { getAgyUsage, toUsageWindows } from "./agy-usage.ts";
import { GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_REF, GOOGLE_ANTIGRAVITY_PROVIDER_ID } from "./backend.ts";
import {
  DEFAULT_LIVE_TIMEOUT_MS,
  deriveModelMetadata,
  getLiveAntigravityModels,
  STATIC_MODEL_FALLBACK,
  type AntigravityModel,
} from "./models.ts";
import { probeAgy, type AgyProbeResult } from "./probe.ts";

export const GOOGLE_ANTIGRAVITY_AUTH_MARKER = "antigravity-local-session";
const PROVIDER_LABEL = "Google Antigravity CLI";
const BASE_URL = "http://antigravity.local";
const API = "google-generative-ai" as const;
const MAX_OUTPUT_TOKENS = 65_536;
// agy runs on the account's own plan; OpenClaw is never billed per token.
const zeroCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// True when `modelId` is something agy could actually accept as `--model`.
// Openclaw's picker enumerates `agents.defaults.models` keys and asks the
// provider to resolve each one; without this guard the wildcard routing key
// `google-antigravity-cli/*` gets materialised into a synthetic "*" model
// row. Requiring an alphanumeric first character also keeps a model value
// from being read as another CLI option after `--model`.
export function isRoutableAgyModelId(modelId: unknown): boolean {
  return typeof modelId === "string" && /^[a-z0-9][a-z0-9._-]*$/.test(modelId.trim());
}

function modelRow(model: AntigravityModel) {
  return {
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    input: [...model.input],
    cost: zeroCost(),
    contextWindow: model.contextWindow,
  };
}

function shouldSkipLiveFetch(env: NodeJS.ProcessEnv): boolean {
  // Match bundled plugins (deepinfra, openrouter): keep tests offline so
  // catalog tests don't shell out to a real `agy` binary.
  return env.NODE_ENV === "test" || Boolean(env.VITEST);
}

async function buildAntigravityConfigPatch(
  providerId: string,
  existingAllow?: readonly string[],
): Promise<Record<string, unknown>> {
  // OpenClaw's `/models` picker ignores plugin-declared synthetic auth and
  // only lists a provider whose `models.providers.<id>.models` is non-empty,
  // so snapshot the current live catalog (or the fallback) into the config.
  const live = shouldSkipLiveFetch(process.env) ? null : await getLiveAntigravityModels();
  const models = live?.models ?? STATIC_MODEL_FALLBACK;
  return {
    models: {
      providers: {
        [providerId]: {
          // Display only: the Control UI ships an Antigravity brand mark.
          name: PROVIDER_LABEL,
          icon: { source: "builtin", name: "antigravity" },
          baseUrl: BASE_URL,
          api: API,
          models: models.map(modelRow),
        },
      },
    },
    agents: {
      defaults: {
        models: {
          // Wildcard mapping routes every Antigravity model ID through the
          // CLI backend, so new models Google ships without a plugin release
          // pick up the same routing automatically.
          [`${providerId}/*`]: { agentRuntime: { id: providerId } },
        },
        ...(existingAllow
          ? {
              modelPolicy: {
                allow: [
                  ...new Set([...existingAllow, ...models.map((m) => `${providerId}/${m.id}`)]),
                ],
              },
            }
          : {}),
      },
    },
  };
}

export function buildAntigravityProviderCatalog(
  providerId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  models: readonly AntigravityModel[] = STATIC_MODEL_FALLBACK,
) {
  return {
    baseUrl: BASE_URL,
    apiKey: GOOGLE_ANTIGRAVITY_AUTH_MARKER,
    api: API,
    agentRuntime: { id: providerId },
    models: models.map((model) => ({
      ...modelRow(model),
      maxTokens: MAX_OUTPUT_TOKENS,
      agentRuntime: { id: providerId },
    })),
  };
}

// The unified catalog powers control-plane surfaces, but OpenClaw's text
// runtime still discovers models through ProviderPlugin.catalog.
export function buildAntigravityRuntimeCatalog(
  providerId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
): NonNullable<ProviderPlugin["catalog"]> {
  return {
    order: "simple",
    run: async (ctx) => {
      if (shouldSkipLiveFetch(ctx.env ?? process.env)) return null;
      // Older supported SDKs omit this optional cancellation field.
      const context: typeof ctx & { signal?: AbortSignal } = ctx;
      const live = await getLiveAntigravityModels({ signal: context.signal });
      // OpenClaw falls back to staticCatalog when no live/cache list exists.
      return live ? { provider: buildAntigravityProviderCatalog(providerId, live.models) } : null;
    },
  };
}

export function buildModelCatalogRows(
  providerId: string,
  source: UnifiedModelCatalogEntry["source"] = "static",
  models: readonly AntigravityModel[] = STATIC_MODEL_FALLBACK,
  timestamps?: { fetchedAt: number; expiresAt: number },
): UnifiedModelCatalogEntry[] {
  return models.map((model) => ({
    kind: "text",
    provider: providerId,
    model: model.id,
    label: model.name,
    source,
    capabilities: {
      reasoning: model.reasoning,
      input: [...model.input],
      contextWindow: model.contextWindow,
    },
    ...(timestamps ?? {}),
  }));
}

export async function listGoogleAntigravityCatalog(
  ctx: UnifiedModelCatalogProviderContext,
): Promise<readonly UnifiedModelCatalogEntry[] | null> {
  if (shouldSkipLiveFetch(ctx.env ?? process.env)) return null;
  const live = await getLiveAntigravityModels({
    timeoutMs: ctx.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS,
    signal: ctx.signal,
  });
  if (!live) return null;
  return buildModelCatalogRows(GOOGLE_ANTIGRAVITY_PROVIDER_ID, live.source, live.models, {
    fetchedAt: live.fetchedAt,
    expiresAt: live.expiresAt,
  });
}

export type BuildGoogleAntigravityProviderOptions = {
  probe?: () => AgyProbeResult;
  getUsage?: typeof getAgyUsage;
};

export function buildGoogleAntigravityProvider(
  providerId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  options: BuildGoogleAntigravityProviderOptions = {},
): ProviderPlugin {
  const runProbe = options.probe ?? probeAgy;
  const getUsage = options.getUsage ?? getAgyUsage;
  const localProfileId = `${providerId}:local`;
  return {
    id: providerId,
    label: PROVIDER_LABEL,
    docsPath: "/gateway/cli-backends",
    envVars: ["ANTIGRAVITY_USER_DATA_DIR"],
    auth: [
      {
        id: "custom",
        label: PROVIDER_LABEL,
        hint: "Delegate text inference to a local signed-in agy CLI",
        kind: "custom",
        run: async (ctx: ProviderAuthContext) => {
          await ctx.prompter.note(
            [
              "OpenClaw delegates agent turns to the local agy --print harness.",
              "OpenClaw binds each chat to its own persistent Antigravity conversation and resumes it by id.",
              "The harness supports process cancellation and Antigravity's native tools.",
              "Antigravity owns Google authentication and session state.",
            ].join("\n"),
            PROVIDER_LABEL,
          );

          if (
            !(await ctx.prompter.confirm({
              message: "Configure the local Antigravity agy runtime?",
              initialValue: false,
            }))
          ) {
            return { profiles: [] };
          }

          const result = runProbe();
          if (!result.ok) throw new Error(result.reason);

          return {
            profiles: [
              {
                profileId: localProfileId,
                credential: {
                  type: "api_key",
                  provider: providerId,
                  key: GOOGLE_ANTIGRAVITY_AUTH_MARKER,
                },
              },
            ],
            defaultModel: GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_REF,
            configPatch: await buildAntigravityConfigPatch(
              providerId,
              ctx.config.agents?.defaults?.modelPolicy?.allow,
            ),
            notes: [
              "Uses the local signed-in agy runtime. OpenClaw does not import or persist Antigravity OAuth tokens.",
              "Prompts are passed through agy --print as command-line arguments.",
              "Persistent Antigravity conversation ids are stored in the normal OpenClaw CLI session binding.",
            ],
          };
        },
      },
    ],
    wizard: {
      setup: {
        choiceId: providerId,
        choiceLabel: PROVIDER_LABEL,
        choiceHint: "Delegate text inference to a local signed-in agy CLI",
        groupId: providerId,
        groupLabel: PROVIDER_LABEL,
        groupHint: "Local CLI runtime",
        methodId: "custom",
      },
    },
    resolveSyntheticAuth: () =>
      runProbe().ok
        ? { apiKey: GOOGLE_ANTIGRAVITY_AUTH_MARKER, source: "local agy runtime", mode: "api-key" }
        : null,
    catalog: buildAntigravityRuntimeCatalog(providerId),
    staticCatalog: {
      order: "simple",
      run: async () => ({ provider: buildAntigravityProviderCatalog(providerId) }),
    },
    // Any well-formed model id is routable: the plugin forwards it verbatim
    // to `agy --model`.
    resolveDynamicModel: ({ modelId }): ProviderRuntimeModel | undefined => {
      if (!isRoutableAgyModelId(modelId)) return undefined;
      return {
        ...modelRow({ id: modelId, ...deriveModelMetadata(modelId) }),
        provider: providerId,
        api: API,
        baseUrl: BASE_URL,
        maxTokens: MAX_OUTPUT_TOKENS,
      };
    },
    isModernModelRef: ({ modelId }) => isRoutableAgyModelId(modelId),

    // agy owns the Google login, so there is no token to hand OpenClaw: the
    // marker only says "ask agy". A request for another saved account's quota
    // is declined rather than answered with this host's.
    resolveUsageAuth: (ctx) => {
      if (ctx.requiredAuthProfileId && ctx.requiredAuthProfileId !== localProfileId) {
        return { handled: true };
      }
      if (!runProbe().ok) return { handled: true };
      return {
        token: GOOGLE_ANTIGRAVITY_AUTH_MARKER,
        ...(ctx.requiredAuthProfileId ? { authProfileId: localProfileId } : {}),
      };
    },
    fetchUsageSnapshot: async (ctx) => {
      const snapshot = { provider: ctx.provider, displayName: PROVIDER_LABEL };
      try {
        const usage = await getUsage({ ...(ctx.signal ? { signal: ctx.signal } : {}) });
        return { ...snapshot, windows: toUsageWindows(usage) };
      } catch (error) {
        return { ...snapshot, windows: [], error: (error as Error).message || "agy usage failed" };
      }
    },

    // Tells OpenClaw what an agy-specific failure means, for the messages its
    // generic rules do not recognise (see src/agy-errors.ts).
    classifyFailoverReason: ({ errorMessage }) => classifyAgyError(errorMessage)?.reason,
  };
}
