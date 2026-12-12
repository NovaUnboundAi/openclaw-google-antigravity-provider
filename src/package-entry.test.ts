import { describe, expect, it } from "vitest";
import rootPlugin from "../plugin.js";
import rootProviderDiscovery from "../provider-discovery.js";
import plugin from "./index.ts";
import providerDiscovery from "./provider-discovery.ts";

// OpenClaw can load the checkout itself through the root entry files.
describe("root entry files", () => {
  it("re-export the plugin and the provider discovery entry", () => {
    expect(rootPlugin).toBe(plugin);
    expect(rootProviderDiscovery).toBe(providerDiscovery);
  });
});
