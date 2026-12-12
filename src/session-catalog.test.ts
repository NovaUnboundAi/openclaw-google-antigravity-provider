import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_SESSION_HOST_ID as HOST,
  buildAntigravitySessionCatalog,
  decodeOffsetCursor,
  encodeOffsetCursor,
} from "./session-catalog.ts";
import { decodeStepPayload } from "./session-catalog-decoder.ts";
import {
  looksLikeTranscriptNoise,
  readAntigravityConversationTranscript,
  summaryPrimaryCwd,
} from "./session-catalog-sources.ts";
import {
  agentStep,
  build,
  makeAgyStore,
  msg,
  seedHistory,
  seedSteps,
  seedSummaries,
  stringField,
  toolStep,
  userStep,
  varintField,
} from "./testing/agy-store.ts";

// Wrapped so a test can count how many steps a read decoded.
vi.mock("./session-catalog-decoder.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-catalog-decoder.ts")>();
  return { ...actual, decodeStepPayload: vi.fn(actual.decodeStepPayload) };
});

let dataDir = "";
beforeEach(() => {
  dataDir = makeAgyStore();
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const catalog = () => buildAntigravitySessionCatalog({ dataDir });
const ID = "9a1d1b2c-0000-4000-8000-000000000001";

describe("list", () => {
  it("returns a connected, empty host when agy has no conversations yet", async () => {
    expect(await catalog().list({})).toEqual([
      { hostId: HOST, label: "Antigravity (local)", kind: "gateway", connected: true, canStartTerminal: false, sessions: [] },
    ]);
  });

  it("lists conversations newest first as read-only, continuable sessions", async () => {
    seedSummaries(dataDir, [
      { conversationId: "older", title: "Older", lastModified: "2026-09-01T10:00:00Z" },
      {
        conversationId: "newer",
        preview: "Conversation Title: Fix the build\nmore",
        workspaceUris: ["file:///home/user/My%20Project"],
        lastModified: "2026-09-02T10:00:00Z",
        lastUserInput: "2026-09-02T09:00:00Z",
      },
      // Go's zero time must not reach the UI as "30965y ago".
      { conversationId: "killed", title: "Killed", lastModified: "2026-08-01T00:00:00Z", lastUserInput: "0001-01-01 00:00:00+00:00", killed: true },
    ]);
    const onHost = vi.fn();
    const [host] = await catalog().list({ onHost });
    expect(onHost).toHaveBeenCalledWith(host);
    expect(host!.sessions).toEqual([
      {
        threadId: "newer",
        name: "Fix the build",
        cwd: "/home/user/My Project",
        status: "idle",
        createdAt: Date.parse("2026-09-02T09:00:00Z"),
        updatedAt: Date.parse("2026-09-02T10:00:00Z"),
        recencyAt: Date.parse("2026-09-02T09:00:00Z"),
        source: "agy",
        modelProvider: "antigravity",
        archived: false,
        canContinue: true,
        canArchive: false,
        canOpenTerminal: false,
        customGroup: "antigravity-cli",
      },
      expect.objectContaining({ threadId: "older", name: "Older" }),
      expect.objectContaining({
        threadId: "killed",
        status: "archived",
        archived: true,
        canContinue: false,
        recencyAt: Date.parse("2026-08-01T00:00:00Z"),
      }),
    ]);
  });

  it("searches title, preview, id and workspace, and pages with a cursor", async () => {
    seedSummaries(
      dataDir,
      ["a", "b", "c", "d", "e"].map((name, index) => ({
        conversationId: `conv-${name}`,
        title: name === "c" ? "Deploy script" : `Chat ${name}`,
        workspaceUris: name === "d" ? ["file:///srv/deploy-tools"] : [],
        lastModified: `2026-09-0${5 - index}T00:00:00Z`,
      })),
    );
    const ids = async (params: Parameters<ReturnType<typeof catalog>["list"]>[0]) => {
      const [host] = await catalog().list(params);
      return { ids: host?.sessions.map((session) => session.threadId), next: host?.nextCursor };
    };
    expect((await ids({ search: " DEPLOY " })).ids).toEqual(["conv-c", "conv-d"]);
    expect((await ids({ search: "conv-e" })).ids).toEqual(["conv-e"]);

    const first = await ids({ limitPerHost: 2 });
    expect(first.ids).toEqual(["conv-a", "conv-b"]);
    const second = await ids({ limitPerHost: 2, cursors: { [HOST]: first.next! } });
    expect(second.ids).toEqual(["conv-c", "conv-d"]);
    const last = await ids({ limitPerHost: 2, cursors: { [HOST]: second.next! } });
    expect(last).toEqual({ ids: ["conv-e"], next: undefined });

    // A list scoped to other hosts has nothing to do with this one.
    expect(await catalog().list({ hostIds: ["some-node"] })).toEqual([]);
  });

  it("reports an unreadable store as a disconnected host", async () => {
    fs.writeFileSync(`${dataDir}/conversation_summaries.db`, "not a database");
    const [host] = await catalog().list({});
    expect(host).toMatchObject({ connected: false, sessions: [], error: { code: "read_failed" } });
  });
});

describe("read", () => {
  const read = (params: Record<string, unknown> = {}) =>
    catalog().read({ hostId: HOST, threadId: ID, ...params } as never);

  it("decodes a conversation newest first and pages back to its beginning", async () => {
    seedSteps(dataDir, ID, [
      userStep("Please list the files.", 1_797_000_000),
      toolStep("run_command", '{"CommandLine":"ls -la"}', "total 0"),
      agentStep("There are no files."),
      userStep("Thanks!"),
      agentStep("You are welcome."),
    ]);

    const first = await read({ limit: 3 });
    expect(first).toMatchObject({ hostId: HOST, label: "Antigravity (local)", threadId: ID });
    expect(first.items).toEqual([
      { type: "agentMessage", text: "You are welcome." },
      { type: "userMessage", text: "Thanks!" },
      { type: "agentMessage", text: "There are no files." },
    ]);

    const second = await read({ limit: 3, cursor: first.nextCursor });
    expect(second.items).toEqual([
      // A tool step yields its call and its result.
      { type: "toolResult", text: "total 0" },
      { type: "toolCall", text: "run_command(ls -la)" },
      { type: "userMessage", text: "Please list the files.", timestamp: new Date(1_797_000_000_000).toISOString() },
    ]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("decodes only as many steps as the page needs, however long the conversation", async () => {
    seedSteps(dataDir, ID, [
      userStep("oldest"),
      ...Array.from({ length: 500 }, (_, i) => agentStep(`reply ${i}`)),
    ]);
    vi.mocked(decodeStepPayload).mockClear();
    const page = await readAntigravityConversationTranscript({ dataDir, conversationId: ID, limit: 2 });
    expect(page).toEqual({
      items: [
        { kind: "agentMessage", text: "reply 499", stepIndex: 500 },
        { kind: "agentMessage", text: "reply 498", stepIndex: 499 },
      ],
      nextOffset: 2,
    });
    // Two for the page and one more to learn that an older item exists.
    expect(decodeStepPayload).toHaveBeenCalledTimes(3);
  });

  it("falls back to history.jsonl for conversations with no decodable user turn", async () => {
    seedHistory(dataDir, [
      { conversationId: ID, display: "first prompt", timestamp: 1_797_000_000_000 },
      { conversationId: "another-conversation", display: "not mine", timestamp: 1_797_000_001_000 },
      { conversationId: ID, display: "second prompt", timestamp: 1_797_000_002_000 },
    ]);
    // No conversation db at all.
    expect((await read()).items).toEqual([
      { type: "userMessage", text: "second prompt", timestamp: new Date(1_797_000_002_000).toISOString() },
      { type: "userMessage", text: "first prompt", timestamp: new Date(1_797_000_000_000).toISOString() },
    ]);
    // A db whose steps hold no user turn: prompts sit before (older than) them.
    seedSteps(dataDir, ID, [agentStep("an answer")]);
    expect((await read()).items.map((item) => item.text)).toEqual(["an answer", "second prompt", "first prompt"]);
    // Once a user turn decodes, history.jsonl is not consulted.
    fs.rmSync(`${dataDir}/conversations/${ID}.db`);
    seedSteps(dataDir, ID, [userStep("decoded prompt"), agentStep("an answer")]);
    expect((await read()).items.map((item) => item.text)).toEqual(["an answer", "decoded prompt"]);
  });

  it("surfaces prose from step types the decoder does not know, without their internals", async () => {
    seedSteps(dataDir, ID, [
      {
        payload: build([...varintField(1, 999), ...msg(7, stringField(1, "A new kind of step says hello to the user."))]),
        metadata: build([...stringField(2, "idle_subagent_guard"), ...stringField(3, "/home/user/.gemini/antigravity-cli/skills")]),
        renderInfo: build(stringField(1, "Rendered note for this unknown step.")),
      },
    ]);
    // Newest first, so a step's later blobs come before its payload.
    expect((await read()).items).toEqual([
      { type: "other", text: "Rendered note for this unknown step." },
      { type: "other", text: "A new kind of step says hello to the user." },
    ]);
  });

  it("truncates oversized items and marks them", async () => {
    seedSteps(dataDir, ID, [userStep("x".repeat(5_000))]);
    const [item] = (await read()).items;
    expect(item).toMatchObject({ truncated: true });
    expect(item!.text).toHaveLength(4_000 + "\n… (truncated)".length);
  });

  it("returns an empty transcript for a missing conversation or an id that is not a plain id", async () => {
    expect(await read()).toEqual({ hostId: HOST, label: "Antigravity (local)", threadId: ID, items: [] });
    expect(await read({ threadId: "../../etc/passwd" })).toEqual({ hostId: HOST, threadId: "", items: [] });
  });

  it("rejects a cursor it did not issue", async () => {
    await expect(read({ cursor: "not-a-cursor" })).rejects.toThrow("cursor is invalid");
    expect(decodeOffsetCursor(encodeOffsetCursor(40))).toBe(40);
    // OpenClaw's canonical form: base64url of {"offset":N}.
    expect(Buffer.from(encodeOffsetCursor(40), "base64url").toString()).toBe('{"offset":40}');
  });
});

describe("continue and copy", () => {
  it("binds a continued session to the agy conversation", async () => {
    expect(await catalog().continueSession?.({ hostId: HOST, threadId: ` ${ID} ` } as never)).toEqual({
      sessionKey: `harness:google-antigravity-cli:${ID}`,
      conversationBinding: {
        summary: "Resume Antigravity conversation 9a1d1b2c…",
        detachHint: expect.stringContaining(`agy --conversation ${ID}`),
        data: { antigravity: { conversationId: ID, dataDir } },
      },
    });
  });

  it("names a copied session after the conversation when it has a summary", async () => {
    seedSummaries(dataDir, [{ conversationId: ID, title: "Refactor plan" }]);
    const copy = (threadId: string) => catalog().copyToGatewaySession?.({ hostId: HOST, threadId } as never);
    expect(await copy(ID)).toEqual({ displayName: "Refactor plan" });
    expect(await copy("unknown-conversation")).toEqual({});
  });

  it.each(["", "   ", "../escape", "a b"])("refuses %j as a conversation id", async (threadId) => {
    const params = { hostId: HOST, threadId } as never;
    await expect(catalog().continueSession?.(params)).rejects.toThrow("requires a conversation id");
    await expect(catalog().copyToGatewaySession?.(params)).rejects.toThrow("requires a conversation id");
  });
});

describe("looksLikeTranscriptNoise", () => {
  it.each([
    ["an internal control marker", "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>"],
    ["a bare tool-call frame", "execute_url(https://example.com)"],
    ["a hook identifier", "request_artifact_feedback_stop"],
    ["a bot id", "bot-f799263c-26c4-42db-9bef-b0c26389e17f"],
    ["a uuid chain", '$4fade6a6-30b1-4a68-8be2-69c066c80135"$a45ba7aa-a1a4-4c11-9e11-d00fdfd3cb6a'],
    ["an int64 id", "-3750763034362895579"],
    ["a bare path", "/Users/someone/.gemini/antigravity-cli/skills"],
    ["a hex blob", "deadbeefcafebabe0123456789abcdef"],
    ["a token without spaces", "vX-gaof4Icqc3boPnLyXwQo"],
    ["text with a leaked proto tag", "Hello\x12 there friend"],
  ])("drops %s", (_what, text) => {
    expect(looksLikeTranscriptNoise(text)).toBe(true);
  });

  it.each([
    "Hello! How can I help you today?",
    "Here is a code snippet: `foo(bar)`",
    "See conversation 78021a83-6f38-4d2f-9d5c-1a2b3c4d5e6f for details.",
    "[Notice] All your subagents and background tasks have been stopped.",
  ])("keeps prose: %s", (text) => {
    expect(looksLikeTranscriptNoise(text)).toBe(false);
  });
});

describe("summaryPrimaryCwd", () => {
  const cwd = (...workspaceUris: string[]) => summaryPrimaryCwd({ workspaceUris } as never);

  it("turns the first workspace URI into a native path", () => {
    expect(cwd()).toBeUndefined();
    expect(cwd("/already/a/path")).toBe("/already/a/path");
    if (process.platform === "win32") {
      expect(cwd("file:///C:/Users/me/proj")).toBe("C:\\Users\\me\\proj");
    } else {
      expect(cwd("file:///home/me/My%20Project", "file:///second")).toBe("/home/me/My Project");
      // A UNC host cannot be a local POSIX path; keep it recognisable.
      expect(cwd("file://fileserver/share/proj")).toBe("//fileserver/share/proj");
    }
  });
});
