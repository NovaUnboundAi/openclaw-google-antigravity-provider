import {
  definePluginEntry,
  type OpenClawPluginApi,
  type OpenClawPluginDefinition,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  buildGoogleAntigravityCliBackend,
  GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  resolveAntigravityDataDir,
} from "./backend.ts";
import { buildAntigravityCommand } from "./commands.ts";
import { buildAntigravityMediaUnderstandingProvider } from "./media-understanding.ts";
import {
  buildGoogleAntigravityProvider,
  buildModelCatalogRows,
  listGoogleAntigravityCatalog,
} from "./provider.ts";
import { registerAntigravitySessionCatalog } from "./session-catalog.ts";
import { buildCrossProviderCatchUp, defaultCatchUpMaxChars } from "./session-continuity.ts";
import { ANTIGRAVITY_TOOL_NAMES, antigravityToolsFactory } from "./tools.ts";

// A resumed agy conversation only contains turns agy itself ran. When a
// session spends turns on another provider and comes back, openclaw reuses the
// stored binding and sends just the new message, so agy never sees the gap.
// `before_prompt_build` runs on the CLI path with the session transcript, and
// its `prependContext` is folded into the outgoing prompt, which makes it the
// place to hand agy the turns it missed.
//
// The hook reads the conversation, so a plugin loaded from a local path needs
// `plugins.entries.google-antigravity-cli.hooks.allowConversationAccess: true`
// (or an approved install with `contracts.conversationAccess`).
export function registerAntigravityCatchUpHook(
  api: OpenClawPluginApi,
  providerId = GOOGLE_ANTIGRAVITY_PROVIDER_ID,
): void {
  // `before_prompt_build` is a typed plugin hook. The internal
  // `registerHook()` API accepts the name but does not dispatch underscore
  // hooks through the typed runner, so using it silently disables this hook.
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      // Only our own turns: another provider's turn needs no agy catch-up.
      if (ctx.modelProviderId?.trim().toLowerCase() !== providerId) return;
      // A fresh agy conversation that OpenClaw seeds with the transcript
      // already carries these turns.
      const continuity = event.continuity;
      if (continuity && continuity.state !== "resumed" && continuity.history === "included") {
        return;
      }
      const catchUp = buildCrossProviderCatchUp({
        messages: event.messages,
        providerId,
        currentPrompt: event.prompt,
        maxChars: defaultCatchUpMaxChars(),
      });
      return catchUp ? { prependContext: catchUp } : undefined;
    },
    { registrationId: `${providerId}:catch-up` },
  );
}

const plugin: OpenClawPluginDefinition = definePluginEntry({
  id: GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  name: "Google Antigravity CLI Provider",
  description: "Persistent agent turns through a local Google Antigravity agy CLI",
  register(api: OpenClawPluginApi) {
    const id = GOOGLE_ANTIGRAVITY_PROVIDER_ID;
    const dataDir = resolveAntigravityDataDir(process.env, api.pluginConfig?.userDataDir);
    // One failing registration must not take the rest of the plugin down, and
    // a host older than a registration API simply goes without that surface.
    const register = (method: keyof OpenClawPluginApi, run: () => void): void => {
      if (typeof api[method] !== "function") return;
      try {
        run();
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(`[${id}] ${method} failed: ${(error as Error).message}`);
      }
    };

    // Every key under the plugin's config affects a registration, so reload
    // the plugin when any of them changes.
    register("registerReload", () =>
      api.registerReload({ restartPrefixes: [`plugins.entries.${id}.config`] }),
    );
    // Auto-enable when a `google-antigravity-cli` model provider is configured
    // (also declared in the manifest); requiring a populated model list keeps
    // a half-written config from switching the plugin on.
    register("registerAutoEnableProbe", () =>
      api.registerAutoEnableProbe(({ config }) => {
        const models = config.models?.providers?.[id]?.models;
        return Array.isArray(models) && models.length > 0
          ? `${id} provider configured with ${models.length} model(s)`
          : null;
      }),
    );
    register("registerProvider", () => api.registerProvider(buildGoogleAntigravityProvider(id)));
    register("registerCliBackend", () =>
      api.registerCliBackend(buildGoogleAntigravityCliBackend(id)),
    );
    register("registerModelCatalogProvider", () =>
      api.registerModelCatalogProvider({
        provider: id,
        kinds: ["text"],
        staticCatalog: () => buildModelCatalogRows(id),
        liveCatalog: listGoogleAntigravityCatalog,
      }),
    );
    // Existing agy conversations in the sidebar; Continue resumes them with
    // `agy --conversation <id>` through the CLI backend registered above.
    register("registerSessionCatalog", () => registerAntigravitySessionCatalog(api, { dataDir }));
    register("on", () => registerAntigravityCatchUpHook(api));
    register("registerTool", () =>
      api.registerTool(antigravityToolsFactory(dataDir), { names: ANTIGRAVITY_TOOL_NAMES }),
    );
    register("registerCommand", () => api.registerCommand(buildAntigravityCommand({ dataDir })));
    // agy's vision as a one-shot describeImage provider for other features.
    register("registerMediaUnderstandingProvider", () =>
      api.registerMediaUnderstandingProvider(buildAntigravityMediaUnderstandingProvider()),
    );
  },
});

export default plugin;
