// Owner-only agent tools over agy's on-disk conversation store.
//
// Registered via `api.registerTool(factory, { names })` from index.ts: list
// agy's conversations, read one transcript, and move a conversation's state
// aside so the next turn starts a fresh agy conversation.

import type {
  AnyAgentTool,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  conversationSummaryLabel,
  isConversationId,
  matchesSummarySearch,
  readAntigravityConversationSummaries,
  readAntigravityConversationTranscript,
  resetConversation,
  summaryPrimaryCwd,
} from "./session-catalog-sources.ts";

export const ANTIGRAVITY_TOOL_NAMES = [
  "antigravity_conversations_list",
  "antigravity_conversation_read",
  "antigravity_reset_binding",
];

// Plain JSON-schema literals rather than a typebox import. The plugin
// runtime loader doesn't hoist arbitrary transitive deps out of
// openclaw's node_modules, so importing `typebox` here throws
// `Cannot find module 'typebox'` at plugin load time and takes the
// whole plugin down with it (provider, session catalog, everything).
const conversationIdSchema = { type: "string", minLength: 8, maxLength: 64 };
const ListParams = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    search: { type: "string", maxLength: 200 },
  },
};
const ReadParams = {
  type: "object",
  additionalProperties: false,
  required: ["conversationId"],
  properties: {
    conversationId: conversationIdSchema,
    limit: { type: "integer", minimum: 1, maximum: 500 },
  },
};
const ResetParams = {
  type: "object",
  additionalProperties: false,
  required: ["conversationId"],
  properties: { conversationId: conversationIdSchema },
};

function jsonResult<T>(details: T): {
  content: Array<{ type: "text"; text: string }>;
  details: T;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

// Joined into a filesystem path: reject separators and dot-segments.
function requireConversationId(rawParams: unknown): string {
  const conversationId = (rawParams as { conversationId?: unknown } | undefined)?.conversationId;
  const trimmed = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!trimmed) throw new Error("conversationId is required");
  if (!isConversationId(trimmed)) throw new Error("invalid conversationId");
  return trimmed;
}

// All three are owner-only. agy's store holds every conversation of the
// local user, including ones started outside OpenClaw, so listing or reading
// it is as sensitive as `reset_binding`'s write. Returning [] hides the tools
// from other senders entirely.
export function createAntigravityTools(
  ctx: OpenClawPluginToolContext,
  dataDir: string,
): AnyAgentTool[] {
  if (ctx.senderIsOwner !== true) return [];

  const listTool: AnyAgentTool = {
    name: "antigravity_conversations_list",
    label: "Antigravity Conversations",
    description:
      "List agy conversations from ~/.gemini/antigravity-cli/conversation_summaries.db. Newest first. Optional `search` matches title, preview, id or workspace path.",
    parameters: ListParams,
    execute: async (_id, rawParams) => {
      const params = (rawParams ?? {}) as { limit?: number; search?: string };
      const all = readAntigravityConversationSummaries(dataDir);
      const conversations = all
        .filter((row) => matchesSummarySearch(row, params.search))
        .slice(0, params.limit ?? 20)
        .map((row) => ({
          conversationId: row.conversationId,
          label: conversationSummaryLabel(row),
          cwd: summaryPrimaryCwd(row),
          stepCount: row.stepCount,
          status: row.status,
          lastModifiedMs: row.lastModifiedMs,
          lastUserInputMs: row.lastUserInputMs,
          killed: row.killed,
        }));
      return jsonResult({
        summary: `agy conversations: ${conversations.length} of ${all.length}`,
        conversations,
      });
    },
  };

  const readTool: AnyAgentTool = {
    name: "antigravity_conversation_read",
    label: "Antigravity Conversation Read",
    description:
      "Read one agy conversation's transcript, newest item first. Returns typed items (userMessage, agentMessage, toolCall, toolResult, other), the same shape openclaw's sidebar renders, decoded from agy's SQLite step_payload protobuf.",
    parameters: ReadParams,
    execute: async (_id, rawParams) => {
      const conversationId = requireConversationId(rawParams);
      const { items } = await readAntigravityConversationTranscript({
        dataDir,
        conversationId,
        limit: (rawParams as { limit?: number }).limit ?? 200,
      });
      return jsonResult({
        summary: `agy transcript: ${items.length} items from ${conversationId}`,
        conversationId,
        items,
      });
    },
  };

  const resetTool: AnyAgentTool = {
    name: "antigravity_reset_binding",
    label: "Antigravity Reset Binding",
    description:
      "Force agy to start a fresh conversation on its next turn by backing up (renaming) the on-disk SQLite for the named conversation. agy loses its own history of that chat; OpenClaw's transcript is unaffected and seeds the new conversation. The backup keeps the old state recoverable.",
    parameters: ResetParams,
    execute: async (_id, rawParams) => {
      const conversationId = requireConversationId(rawParams);
      const outcome = await resetConversation(dataDir, conversationId);
      return jsonResult(
        outcome.reset
          ? {
              summary: `agy state for ${conversationId} moved to ${outcome.backupPath}; next turn will start a fresh conversation`,
              conversationId,
              reset: true,
              backupPath: outcome.backupPath,
            }
          : {
              summary: `no agy state for ${conversationId} — already fresh`,
              conversationId,
              reset: false,
            },
      );
    },
  };

  return [listTool, readTool, resetTool];
}

// Exported factory suitable for `api.registerTool(...)`.
export function antigravityToolsFactory(dataDir: string): OpenClawPluginToolFactory {
  return (ctx) => createAntigravityTools(ctx, dataDir);
}
