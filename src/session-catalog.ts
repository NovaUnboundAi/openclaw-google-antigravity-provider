// Registers a SessionCatalogProvider that surfaces existing agy
// conversations in OpenClaw's sidebar and reads their transcripts.
//
// Read-only integration: we never mutate agy's data directory. `archive`,
// rename, delete are intentionally omitted. Continue is supported by
// binding the openclaw session to the conversation id; the existing CLI
// backend resumes via `agy --conversation <id>`.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type {
  SessionCatalogHost,
  SessionCatalogProvider,
  SessionCatalogSession,
  SessionCatalogTranscriptItem,
} from "openclaw/plugin-sdk/session-catalog";
import { resolveAntigravityDataDir } from "./backend.ts";
import {
  conversationSummaryLabel,
  isConversationId,
  matchesSummarySearch,
  readAntigravityConversationSummaries,
  readAntigravityConversationTranscript,
  summaryPrimaryCwd,
  type AntigravityConversationSummary,
} from "./session-catalog-sources.ts";

// The Control UI picks the sidebar's brand mark by catalog id alone, and it
// ships one named "antigravity". The provider id stays google-antigravity-cli.
export const ANTIGRAVITY_SESSION_CATALOG_ID = "antigravity";
export const ANTIGRAVITY_SESSION_HOST_ID = "google-antigravity-cli-local";
const HOST_LABEL = "Antigravity (local)";
const SESSION_KEY_PREFIX = "harness:google-antigravity-cli:";
const READ_ITEM_TEXT_CAP = 4_000;
const READ_DEFAULT_LIMIT = 200;
const READ_MAX_LIMIT = 1_000;
const LIST_MAX_ROWS = 200;

// OpenClaw's canonical catalog cursor: base64url of `{"offset":N}`.
export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
    };
    if (Number.isSafeInteger(parsed?.offset) && (parsed.offset as number) >= 0) {
      return parsed.offset as number;
    }
  } catch {
    // fall through
  }
  throw new Error("cursor is invalid");
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  return Math.max(1, Math.min(Number.isFinite(value) ? (value as number) : fallback, max));
}

function summaryToSession(summary: AntigravityConversationSummary): SessionCatalogSession {
  const recency = summary.lastUserInputMs ?? summary.lastModifiedMs;
  return {
    threadId: summary.conversationId,
    name: conversationSummaryLabel(summary),
    cwd: summaryPrimaryCwd(summary),
    status: summary.killed ? "archived" : "idle",
    createdAt: recency,
    updatedAt: summary.lastModifiedMs,
    recencyAt: recency,
    source: "agy",
    modelProvider: ANTIGRAVITY_SESSION_CATALOG_ID,
    archived: summary.killed,
    canContinue: !summary.killed,
    canArchive: false,
    canOpenTerminal: false,
    customGroup: summary.appDataDir || undefined,
  };
}

function truncateForItem(text: string): { text: string; truncated?: true } {
  if (text.length <= READ_ITEM_TEXT_CAP) return { text };
  return { text: `${text.slice(0, READ_ITEM_TEXT_CAP)}\n… (truncated)`, truncated: true };
}

export function sessionKeyForConversation(conversationId: string): string {
  return `${SESSION_KEY_PREFIX}${conversationId}`;
}

export function buildAntigravitySessionCatalog(params?: {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
}): SessionCatalogProvider {
  const dataDir = params?.dataDir ?? resolveAntigravityDataDir(params?.env ?? process.env);
  const host = (fields: Partial<SessionCatalogHost>): SessionCatalogHost => ({
    hostId: ANTIGRAVITY_SESSION_HOST_ID,
    label: HOST_LABEL,
    kind: "gateway",
    connected: true,
    canStartTerminal: false,
    sessions: [],
    ...fields,
  });
  const requireConversationId = (threadId: string | undefined, action: string): string => {
    const id = threadId?.trim();
    // Used in a filesystem path / CLI argument: accept nothing but a plain id.
    if (!isConversationId(id)) {
      throw new Error(`google-antigravity-cli: ${action} requires a conversation id`);
    }
    return id;
  };

  const provider: SessionCatalogProvider = {
    id: ANTIGRAVITY_SESSION_CATALOG_ID,
    label: "Antigravity CLI",

    list: async (listParams) => {
      if (listParams.hostIds && !listParams.hostIds.includes(ANTIGRAVITY_SESSION_HOST_ID)) {
        return [];
      }
      let result: SessionCatalogHost;
      try {
        const offset = decodeOffsetCursor(listParams.cursors?.[ANTIGRAVITY_SESSION_HOST_ID]);
        const limit = clampLimit(listParams.limitPerHost, LIST_MAX_ROWS, LIST_MAX_ROWS);
        const matching = readAntigravityConversationSummaries(dataDir).filter((summary) =>
          matchesSummarySearch(summary, listParams.search),
        );
        result = host({
          sessions: matching.slice(offset, offset + limit).map(summaryToSession),
          ...(offset + limit < matching.length
            ? { nextCursor: encodeOffsetCursor(offset + limit) }
            : {}),
        });
      } catch (error) {
        return [
          host({
            connected: false,
            error: {
              code: "read_failed",
              message: `Cannot read Antigravity conversation summaries: ${(error as Error).message}`,
            },
          }),
        ];
      }
      listParams.onHost?.(result);
      return [result];
    },

    // Items are newest-first; nextCursor continues to older items.
    read: async (readParams) => {
      const conversationId = readParams.threadId?.trim();
      if (!isConversationId(conversationId)) {
        return { hostId: ANTIGRAVITY_SESSION_HOST_ID, threadId: "", items: [] };
      }
      const offset = decodeOffsetCursor(readParams.cursor);
      const limit = clampLimit(readParams.limit, READ_DEFAULT_LIMIT, READ_MAX_LIMIT);
      try {
        const page = await readAntigravityConversationTranscript({
          dataDir,
          conversationId,
          limit,
          offset,
        });
        const items = page.items.map((item): SessionCatalogTranscriptItem => ({
          type: item.kind,
          ...truncateForItem(item.text),
          ...(item.timestampMs !== undefined
            ? { timestamp: new Date(item.timestampMs).toISOString() }
            : {}),
        }));
        return {
          hostId: ANTIGRAVITY_SESSION_HOST_ID,
          label: HOST_LABEL,
          threadId: conversationId,
          items,
          ...(page.nextOffset !== undefined
            ? { nextCursor: encodeOffsetCursor(page.nextOffset) }
            : {}),
        };
      } catch (error) {
        return {
          hostId: ANTIGRAVITY_SESSION_HOST_ID,
          threadId: conversationId,
          items: [
            { type: "other", text: `Failed to read agy transcript: ${(error as Error).message}` },
          ],
        };
      }
    },

    continueSession: async (continueParams) => {
      const conversationId = requireConversationId(continueParams.threadId, "continue");
      return {
        sessionKey: sessionKeyForConversation(conversationId),
        conversationBinding: {
          summary: `Resume Antigravity conversation ${conversationId.slice(0, 8)}…`,
          detachHint:
            `Detaching will leave the agy conversation on disk; use \`agy --conversation ${conversationId}\` ` +
            "to resume from the CLI.",
          data: { antigravity: { conversationId, dataDir } },
        },
      };
    },

    // Cross-runtime import: openclaw seeds a fresh Gateway session with this
    // catalog's transcript (fetched through `read` above), so the user can
    // continue in any model. Our contribution is the display name.
    copyToGatewaySession: async (copyParams) => {
      const conversationId = requireConversationId(copyParams.threadId, "copy");
      try {
        const summary = readAntigravityConversationSummaries(dataDir).find(
          (row) => row.conversationId === conversationId,
        );
        return summary ? { displayName: conversationSummaryLabel(summary) } : {};
      } catch {
        // Unreadable summaries are not fatal; the caller has a generic default.
        return {};
      }
    },
  };
  return provider;
}

export function registerAntigravitySessionCatalog(
  api: OpenClawPluginApi,
  options?: { env?: NodeJS.ProcessEnv; dataDir?: string },
): void {
  // `sessionCatalog.enabled: false` hides the native session list without
  // disabling the provider, CLI backend or slash command.
  const sessionCatalog = api.pluginConfig?.sessionCatalog as { enabled?: boolean } | undefined;
  if (sessionCatalog?.enabled === false) return;
  api.registerSessionCatalog({
    // The catalog reads the user's Antigravity store even when OpenClaw is
    // running with an isolated process HOME. The provider supplies an
    // explicit dataDir when configured; this declaration tells the loader it
    // will not fall back to the isolated process HOME implicitly.
    supportsProcessHomeIsolation: true,
    ...buildAntigravitySessionCatalog(options),
  });
}
