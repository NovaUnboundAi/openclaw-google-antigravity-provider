import type { ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { buildGoogleAntigravityProvider } from "./provider.ts";

// Lightweight provider entry (`providerCatalogEntry` in the manifest): the
// catalogs and synthetic auth of the full provider, without the auth wizard.
const { id, label, docsPath, catalog, staticCatalog, resolveSyntheticAuth } =
  buildGoogleAntigravityProvider();

const providerDiscovery: ProviderPlugin = {
  id,
  label,
  docsPath,
  auth: [],
  catalog,
  staticCatalog,
  resolveSyntheticAuth,
};

export default providerDiscovery;
