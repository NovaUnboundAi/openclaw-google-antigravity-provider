import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAntigravityDataDir } from "./backend.js";
import { summaryPrimaryCwd } from "./session-catalog-sources.js";

describe("summaryPrimaryCwd across platforms", () => {
  it("keeps POSIX paths unchanged and decodes percent-escapes", () => {
    expect(summaryPrimaryCwd({ workspaceUris: ["file:///home/chris/proj"] } as any)).toBe(
      "/home/chris/proj",
    );
    expect(
      summaryPrimaryCwd({ workspaceUris: ["file:///home/chris/my%20proj"] } as any),
    ).toBe("/home/chris/my proj");
  });

  it("preserves the host for UNC URIs instead of dropping it", () => {
    // Hand-decoding url.pathname yielded "/share/proj" and lost the server.
    const out = summaryPrimaryCwd({ workspaceUris: ["file://server/share/proj"] } as any);
    expect(out).toContain("server");
    expect(out).not.toBe("/share/proj");
  });

  it("passes through bare paths and returns undefined with no workspace", () => {
    expect(summaryPrimaryCwd({ workspaceUris: ["/plain/path"] } as any)).toBe("/plain/path");
    expect(summaryPrimaryCwd({ workspaceUris: [] } as any)).toBeUndefined();
  });

  it("does not leave a leading slash before a Windows drive letter", () => {
    // On win32 fileURLToPath yields `C:\\Users\\chris\\proj`. On POSIX the
    // drive-letter form is not a real local path, so only assert the bug
    // signature we fixed where the platform can produce it.
    const out = summaryPrimaryCwd({ workspaceUris: ["file:///C:/Users/chris/proj"] } as any);
    if (process.platform === "win32") expect(out).toBe("C:\\Users\\chris\\proj");
    else expect(typeof out).toBe("string");
  });
});

describe("resolveAntigravityDataDir", () => {
  it("defaults under the home directory and honours ~ expansion", () => {
    const home = path.join(path.sep, "home", "chris");
    expect(resolveAntigravityDataDir({ HOME: home })).toBe(
      path.join(home, ".gemini", "antigravity-cli"),
    );
    expect(resolveAntigravityDataDir({ HOME: home, ANTIGRAVITY_USER_DATA_DIR: "~" })).toBe(home);
    expect(
      resolveAntigravityDataDir({ HOME: home, ANTIGRAVITY_USER_DATA_DIR: "~/agy" }),
    ).toBe(path.join(home, "agy"));
  });

  it("falls back to os.homedir() when HOME is unset (the Windows case)", () => {
    expect(resolveAntigravityDataDir({})).toBe(
      path.join(os.homedir(), ".gemini", "antigravity-cli"),
    );
  });
});
