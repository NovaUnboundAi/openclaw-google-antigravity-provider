import { describe, expect, it } from "vitest";
import { classifyAgyError, normalizeAgyErrorText } from "./agy-errors.ts";

describe("classifyAgyError", () => {
  it.each([
    // agy 1.5.30, resuming a conversation whose SQLite is gone.
    ['error: conversation "5a332399-0c95-41b6-a52a-c9d8f42d27df" not found', "agy_conversation_not_found", "session_expired"],
    // Gateway log, 2026-12-12.
    ["error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.", "agy_account_ineligible", "auth"],
    // Message strings in the agy 1.5.30 binary and changelog.
    ["not signed in; run 'agy login' to sign in", "agy_not_signed_in", "auth"],
    ["You have exhausted your quota on this model.", "agy_quota_exhausted", "rate_limit"],
    ["5-hour usage limit reached", "agy_quota_exhausted", "rate_limit"],
    ["model error (status=RESOURCE_EXHAUSTED, http=429)", "agy_quota_exhausted", "rate_limit"],
    ["Your organization's prepaid balance is insufficient. Contact your admin.", "agy_balance_insufficient", "billing"],
    // agy 1.5.30 with --print-timeout 8s.
    ["print timeout after 8s with the turn still in progress; the response is partial", "agy_print_timeout", "timeout"],
  ])("recognises %s", (message, code, reason) => {
    expect(classifyAgyError(message)).toEqual({ code, reason });
  });

  it("leaves everything else to OpenClaw's generic rules", () => {
    expect(classifyAgyError("The file was not found")).toBeUndefined();
    expect(classifyAgyError("")).toBeUndefined();
    expect(classifyAgyError(undefined)).toBeUndefined();
  });
});

describe("normalizeAgyErrorText", () => {
  it("rewords a missing conversation once and keeps its classification", () => {
    const reworded = normalizeAgyErrorText('conversation "abc12345-def" not found');
    expect(reworded).toMatch(/conversation not found/i);
    expect(reworded).toContain("abc12345-def");
    expect(normalizeAgyErrorText(reworded)).toBe(reworded);
    expect(classifyAgyError(reworded)?.reason).toBe("session_expired");
  });

  it("passes other errors through untouched", () => {
    expect(normalizeAgyErrorText("invalid model selection")).toBe("invalid model selection");
  });
});
