// Recognises agy's own failure messages.
//
// OpenClaw decides what to do after a failed turn (retry in a fresh session,
// fail over to another model, cool an auth profile down) from a failover
// reason it derives from the error text. Its generic rules miss several agy
// messages, so the provider's `classifyFailoverReason` hook and the backend's
// `classifyErrorCode` hook both consult this table.
//
// Every pattern below was taken from a real source:
//   - `conversation "<id>" not found`: agy 1.5.30 resuming a conversation whose
//     SQLite is gone (after `/antigravity reset`, `agy conversations clean`).
//   - `Eligibility check failed …`: seen in a gateway log on 2026-12-12.
//   - `print timeout after …`: agy 1.5.30 result/AGY_ERROR text when
//     `--print-timeout` cuts a turn short.
//   - sign-in and quota wording: message strings in the agy 1.5.30 binary and
//     its changelog.

export type AgyErrorReason = "session_expired" | "auth" | "rate_limit" | "billing" | "timeout";

export type AgyErrorClass = {
  /** Stable diagnostic code, reported through `classifyErrorCode`. */
  readonly code: string;
  readonly reason: AgyErrorReason;
};

const CONVERSATION_NOT_FOUND = /\bconversation "?([A-Za-z0-9_-]{8,})"? not found\b/i;

const RULES: ReadonlyArray<readonly [RegExp, AgyErrorClass]> = [
  [CONVERSATION_NOT_FOUND, { code: "agy_conversation_not_found", reason: "session_expired" }],
  [/\bAntigravity conversation not found\b/i, { code: "agy_conversation_not_found", reason: "session_expired" }],
  [
    /\bEligibility check failed\b|\bnot eligible for Antigravity\b/i,
    { code: "agy_account_ineligible", reason: "auth" },
  ],
  [/\bnot signed in\b|\bplease sign in\b/i, { code: "agy_not_signed_in", reason: "auth" }],
  [/\bprepaid balance is insufficient\b/i, { code: "agy_balance_insufficient", reason: "billing" }],
  [
    /\bRESOURCE_EXHAUSTED\b|\bexhausted your (?:quota|capacity)\b|\busage limit reached\b/i,
    { code: "agy_quota_exhausted", reason: "rate_limit" },
  ],
  [/\bprint timeout after\b/i, { code: "agy_print_timeout", reason: "timeout" }],
];

export function classifyAgyError(message: unknown): AgyErrorClass | undefined {
  if (typeof message !== "string" || !message) return undefined;
  for (const [pattern, result] of RULES) {
    if (pattern.test(message)) return result;
  }
  return undefined;
}

// agy words a missing conversation as `conversation "<id>" not found`. The
// quoted id sits between the two words OpenClaw's session-expired rule looks
// for (`conversation not found`), so the turn would fail as "unknown" on every
// retry instead of starting a fresh conversation. Reword it; everything else
// passes through unchanged.
export function normalizeAgyErrorText(message: string): string {
  const match = CONVERSATION_NOT_FOUND.exec(message);
  if (!match) return message;
  return `Antigravity conversation not found (session expired): agy no longer has conversation ${match[1]}.`;
}
