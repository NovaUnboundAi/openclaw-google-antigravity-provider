import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { iterProtobufTextFields } from "./session-catalog-protobuf.ts";
import { decodeStepPayload } from "./session-catalog-decoder.ts";

export type AntigravityConversationSummary = {
  readonly conversationId: string;
  readonly title: string;
  readonly preview: string;
  readonly stepCount: number;
  readonly lastModifiedMs?: number;
  readonly lastUserInputMs?: number;
  readonly workspaceUris: readonly string[];
  readonly status: string;
  readonly appDataDir: string;
  readonly killed: boolean;
};

// Matches openclaw's SessionCatalogTranscriptItem.type union so the mapper
// in session-catalog.ts can pass `kind` straight through as `type`.
export type AntigravityTranscriptItem = {
  readonly kind: "userMessage" | "agentMessage" | "reasoning" | "toolCall" | "toolResult" | "other";
  readonly text: string;
  readonly timestampMs?: number;
  readonly stepIndex?: number;
};

// Conversation ids end up in file paths and on agy's command line, so only
// plain ids are accepted anywhere in the plugin.
export function isConversationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function conversationDbPath(dataDir: string, conversationId: string): string {
  return path.join(dataDir, "conversations", `${conversationId}.db`);
}

// Case-insensitive substring match over what a user would search by.
export function matchesSummarySearch(
  summary: AntigravityConversationSummary,
  search: string | undefined,
): boolean {
  const needle = search?.trim().toLowerCase();
  if (!needle) return true;
  return [summary.title, summary.preview, summary.conversationId, ...summary.workspaceUris]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

// Moves a conversation's SQLite aside. agy then reports the conversation as
// missing on the next resume, which OpenClaw treats as an expired session and
// answers by starting a fresh one. The backup keeps the old state recoverable.
export async function resetConversation(
  dataDir: string,
  conversationId: string,
  now: () => number = Date.now,
): Promise<{ reset: false } | { reset: true; backupPath: string }> {
  if (!isConversationId(conversationId)) throw new Error("invalid conversationId");
  const dbPath = conversationDbPath(dataDir, conversationId);
  const backupPath = `${dbPath}.reset-${now()}.bak`;
  try {
    await fsp.rename(dbPath, backupPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { reset: false };
    throw error;
  }
  return { reset: true, backupPath };
}

// Rows agy has never touched for a given field carry Go's zero-value time
// (`0001-01-01T00:00:00Z`). Its epoch offset is ~-62 trillion ms; the
// openclaw session-catalog UI runs `now - createdAt` and renders the delta
// as "X ago", so anything from year 1 AD blows the display up to "30965y
// ago". Reject anything older than a plausible cutoff so the caller can
// fall back or omit the field.
const MIN_VALID_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
// agy writes Go's zero-value time as `0001-01-01 00:00:00+00:00`. Node's
// Date.parse silently reinterprets that non-ISO-strict form as `2001-01-01`
// (a legacy 2-digit-year quirk), so an epoch-only guard sails past. Match
// the raw string too.
const GO_ZERO_TIME_RE = /^000\d-01-01[ T]00:00:00/;

function parseSqliteDatetime(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  if (GO_ZERO_TIME_RE.test(raw)) return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return undefined;
  if (ms < MIN_VALID_TIMESTAMP_MS) return undefined;
  return ms;
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const trimmed = raw.trim();
  // The column is a JSON array most of the time, occasionally a bare string.
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
    }
    if (typeof parsed === "string" && parsed.length > 0) return [parsed];
  } catch {
    if (trimmed.startsWith("file://")) return [trimmed];
  }
  return [];
}

// Open the shared conversation_summaries.db read-only and return every row
// as a normalized summary. This is the sidebar's data source.
export function readAntigravityConversationSummaries(
  dataDir: string,
): AntigravityConversationSummary[] {
  const summariesPath = path.join(dataDir, "conversation_summaries.db");
  if (!fs.existsSync(summariesPath)) return [];
  const db = new DatabaseSync(summariesPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `
        SELECT
          conversation_id, title, preview, step_count,
          last_modified_time, last_user_input_time,
          workspace_uris, status, app_data_dir, killed
        FROM conversation_summaries
        ORDER BY last_modified_time DESC
      `,
      )
      .all() as ReadonlyArray<Record<string, unknown>>;
    const out: AntigravityConversationSummary[] = [];
    for (const row of rows) {
      const conversationId =
        typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!conversationId) continue;
      out.push({
        conversationId,
        title: typeof row.title === "string" ? row.title : "",
        preview: typeof row.preview === "string" ? row.preview : "",
        stepCount: typeof row.step_count === "number" ? row.step_count : 0,
        lastModifiedMs: parseSqliteDatetime(row.last_modified_time),
        lastUserInputMs: parseSqliteDatetime(row.last_user_input_time),
        workspaceUris: parseWorkspaceUris(row.workspace_uris),
        status: typeof row.status === "string" ? row.status : "",
        appDataDir: typeof row.app_data_dir === "string" ? row.app_data_dir : "",
        killed: Boolean(row.killed),
      });
    }
    return out;
  } finally {
    db.close();
  }
}

export function conversationSummaryLabel(summary: AntigravityConversationSummary): string {
  const cleanTitle = summary.title.trim();
  if (cleanTitle) return cleanTitle;
  const previewFirstLine = summary.preview.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const stripped = previewFirstLine.replace(/^Conversation Title:\s*/i, "").trim();
  if (stripped) return stripped;
  return summary.conversationId.slice(0, 8);
}

export function summaryPrimaryCwd(
  summary: AntigravityConversationSummary,
): string | undefined {
  const first = summary.workspaceUris[0];
  if (!first) return undefined;
  if (!first.startsWith("file://")) return first;
  // fileURLToPath is platform-native: on Windows it yields `C:\\Users\\...`
  // and `\\\\server\\share`, where hand-decoding `url.pathname` yields
  // `/C:/Users/...` and silently drops the UNC host.
  try {
    return fileURLToPath(first);
  } catch {
    // Rejected as a local path (e.g. a UNC host seen on a POSIX host, which
    // fileURLToPath refuses). Keep the host so the value stays recognizable.
    try {
      const url = new URL(first);
      const decoded = decodeURIComponent(url.pathname);
      return url.hostname ? `//${url.hostname}${decoded}` : decoded || first;
    } catch {
      return first;
    }
  }
}

// history.jsonl carries the clean human-typed prompt for every turn. The
// per-conversation `.db` step blobs only encode assistant/tool activity in
// their opaque protobuf, so the user's original message is best sourced
// from this file. Each JSONL row is
//   {"display": "<text>", "timestamp": <ms>, "workspace": "<path>",
//    "conversationId"?: "<uuid>"}.
// Older rows omit conversationId; those are matched to the "root" of a
// workspace and skipped here.
type HistoryPrompt = { readonly text: string; readonly timestampMs?: number };

async function readHistoryPrompts(
  historyPath: string,
  conversationId: string,
): Promise<HistoryPrompt[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: HistoryPrompt[] = [];
  for (const line of raw.split(/\r?\n/)) {
    // The file holds every conversation's prompts; only parse candidate rows.
    if (!line.includes(conversationId)) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object") continue;
    const row = record as { conversationId?: unknown; display?: unknown; timestamp?: unknown };
    if (row.conversationId !== conversationId || typeof row.display !== "string" || !row.display) {
      continue;
    }
    out.push({
      text: row.display,
      ...(typeof row.timestamp === "number" && Number.isFinite(row.timestamp) && row.timestamp > 0
        ? { timestampMs: row.timestamp }
        : {}),
    });
  }
  return out;
}

// The schemaless protobuf walker surfaces every text-like field in a
// step blob — including field tags, tool/hook names, bot ids, UUIDs and
// filesystem paths that the sidebar would show as garbage. Real transcript
// text ("Hello! How can I help you today?", "[Notice] All your subagents
// have been stopped …") always contains a space between words; the noise
// almost never does. Use "has a space between letters" as the primary
// positive signal, with pattern-based rejects for the remaining cases.
const CONTROL_MARKER_RE = /<<<[A-Z_]+>>>/;
const TOOL_CALL_FRAME_RE = /^[a-z][a-z0-9_]*\([^)]{0,60}\)$/;
const SNAKE_CASE_IDENT_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const BOT_ID_RE = /^bot-[0-9a-f-]{16,}$/i;
const UUID_CHAIN_RE = /^[$"\s]*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}([$"\s]+[0-9a-fA-F-]{8,})*[$"\s]*$/;

// Strip leading protobuf tag / length bytes that the walker leaked into the
// decoded string — they render as control glyphs in the UI and defeat
// deduplication (`\x12\x0euser_information` ≠ `user_information`).
function stripBinaryPrefix(text: string): string {
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // Keep normal whitespace; drop anything else below the printable range.
    if (code === 0x09 || code === 0x0a || code === 0x0d) break;
    if (code >= 0x20) break;
    i += 1;
  }
  return i > 0 ? text.slice(i) : text;
}

// Reject the specific string shapes the walker surfaces that a reader
// would recognize as agy internals rather than dialog.
export function looksLikeTranscriptNoise(text: string): boolean {
  if (CONTROL_MARKER_RE.test(text)) return true;
  if (TOOL_CALL_FRAME_RE.test(text)) return true;
  if (SNAKE_CASE_IDENT_RE.test(text)) return true;
  if (BOT_ID_RE.test(text)) return true;
  if (UUID_CHAIN_RE.test(text)) return true;
  // Pure hex / base64-ish blobs, negative int64 ids, path-only entries.
  if (/^[0-9a-fA-F-]{32,}$/.test(text)) return true;
  if (/^-?\d{10,}$/.test(text)) return true;
  if (/^\/[A-Za-z_.-][^\s]*$/.test(text)) return true;
  // Any embedded control byte (outside tab/newline/CR) means the walker
  // picked up a proto tag or length prefix inside a real string.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return true;
  // Real dialog always has a space between two letters somewhere. Base64
  // tokens, identifiers, packed proto fields and paths never do.
  if (!/[A-Za-z][^\S\n\r]+[A-Za-z]/.test(text)) return true;
  return false;
}

function walkStepBlob(blob: Uint8Array): string[] {
  const candidates = new Set<string>();
  for (const text of iterProtobufTextFields(blob, { minLength: 16 })) {
    const cleaned = stripBinaryPrefix(text).trim();
    if (!cleaned) continue;
    if (looksLikeTranscriptNoise(cleaned)) continue;
    candidates.add(cleaned);
  }
  // Prefer the shortest clean form: if `X` contains a shorter `Y` we already
  // kept, drop `X` — it's the same content plus a leaked proto tag or id
  // suffix. Iterating shortest-first keeps `Y` and evicts the wrappers.
  const sorted = Array.from(candidates).sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const s of sorted) {
    if (kept.some((k) => s.includes(k))) continue;
    kept.push(s);
  }
  return kept;
}

// Compact display for a decoded tool call. Codex/claude sidebars render
// tool calls as `name(args)` on one line with the human-readable summary
// underneath; keep the same shape so the agy transcript sits next to
// theirs without visual drift.
function formatToolCallText(name: string, args?: string, summary?: string): string {
  const argPreview = summarizeArgs(args);
  const head = argPreview ? `${name}(${argPreview})` : `${name}()`;
  return summary && summary !== name ? `${head}\n${summary}` : head;
}

function summarizeArgs(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // agy's args field is JSON in practice. Prefer the "main" argument
  // (CommandLine / TargetFile / AbsolutePath / DirectoryPath / Query).
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      for (const key of [
        "CommandLine", "TargetFile", "AbsolutePath", "DirectoryPath", "Path",
        "Query", "Url", "url", "path", "file",
      ]) {
        const v = (parsed as Record<string, unknown>)[key];
        if (typeof v === "string" && v.length > 0) {
          return v.length > 80 ? `${v.slice(0, 77)}...` : v;
        }
      }
    }
  } catch {
    // fall through — non-JSON args (a raw shell command, for instance)
  }
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

const asBlob = (value: unknown): Uint8Array | undefined =>
  value instanceof Uint8Array ? value : undefined;

// One step's transcript items, oldest first. `loadExtras` fetches the step's
// other blobs and is only called for step types the decoder does not know.
function itemsForStep(
  idx: number,
  payload: Uint8Array | undefined,
  loadExtras: () => Array<Uint8Array | undefined>,
): AntigravityTranscriptItem[] {
  const decoded = payload ? decodeStepPayload(payload, idx) : undefined;
  if (!decoded) {
    // Unknown step type: surface any prose the schemaless walker finds so
    // exotic step kinds still show something.
    return [payload, ...loadExtras()]
      .flatMap((blob) => (blob ? walkStepBlob(blob) : []))
      .map((text) => ({ kind: "other" as const, text, stepIndex: idx }));
  }
  if (decoded.kind === "empty") return [];
  const base = {
    stepIndex: idx,
    ...(decoded.timestampMs !== undefined ? { timestampMs: decoded.timestampMs } : {}),
  };
  switch (decoded.kind) {
    case "userMessage":
    case "agentMessage":
      return [{ kind: decoded.kind, text: decoded.text, ...base }];
    case "toolCall":
      return [
        {
          kind: "toolCall",
          text: formatToolCallText(decoded.toolName, decoded.args, decoded.summary),
          ...base,
        },
        ...(decoded.output ? [{ kind: "toolResult" as const, text: decoded.output, ...base }] : []),
      ];
    case "systemNotice":
      return [
        {
          kind: "other",
          text: (decoded.summary ? `${decoded.summary}\n\n` : "") + decoded.text,
          ...base,
        },
      ];
  }
}

export type AntigravityTranscriptPage = {
  /** Newest first. */
  readonly items: AntigravityTranscriptItem[];
  /** Offset of the next older item, when there is one. */
  readonly nextOffset?: number;
};

// Reads one page of a conversation's transcript, newest item first, decoding
// agy's step protobufs from the conversation's SQLite.
//
// The steps are walked from the newest backwards and the walk stops as soon as
// the page is full, so opening a long conversation decodes one page of steps
// instead of all of them. The other blob columns are fetched only for steps
// the decoder does not recognise, and history.jsonl only when the whole
// conversation was walked without finding a user turn (conversations written
// by an agy version the decoder predates).
export async function readAntigravityConversationTranscript(params: {
  readonly dataDir: string;
  readonly conversationId: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly signal?: AbortSignal;
}): Promise<AntigravityTranscriptPage> {
  const { dataDir, conversationId, signal } = params;
  const offset = Math.max(0, params.offset ?? 0);
  const end = offset + Math.max(1, params.limit ?? Number.POSITIVE_INFINITY);
  const items: AntigravityTranscriptItem[] = [];
  let position = 0;
  let hasMore = false;
  // Returns false once the page is full and at least one more item exists.
  const offer = (item: AntigravityTranscriptItem): boolean => {
    if (position >= end) {
      hasMore = true;
      return false;
    }
    if (position >= offset) items.push(item);
    position += 1;
    return true;
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };

  let sawUserTurn = false;
  const dbPath = conversationDbPath(dataDir, conversationId);
  if (fs.existsSync(dbPath)) {
    throwIfAborted();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const extras = db.prepare("SELECT render_info, metadata FROM steps WHERE idx = ?");
      const steps = db.prepare("SELECT idx, step_payload FROM steps ORDER BY idx DESC");
      walk: for (const row of steps.iterate() as Iterable<Record<string, unknown>>) {
        throwIfAborted();
        const idx = typeof row.idx === "number" ? row.idx : 0;
        const stepItems = itemsForStep(idx, asBlob(row.step_payload), () => {
          const other = extras.get(idx) as Record<string, unknown> | undefined;
          return [asBlob(other?.render_info), asBlob(other?.metadata)];
        });
        for (let i = stepItems.length - 1; i >= 0; i -= 1) {
          const item = stepItems[i]!;
          sawUserTurn ||= item.kind === "userMessage";
          if (!offer(item)) break walk;
        }
      }
    } finally {
      db.close();
    }
  }

  if (!hasMore && !sawUserTurn) {
    const prompts = await readHistoryPrompts(path.join(dataDir, "history.jsonl"), conversationId);
    prompts.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
    for (const prompt of prompts) {
      if (!offer({ kind: "userMessage", ...prompt })) break;
    }
  }

  return { items, ...(hasMore ? { nextOffset: end } : {}) };
}
