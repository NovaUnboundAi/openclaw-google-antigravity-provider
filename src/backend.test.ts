import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildGoogleAntigravityCliBackend,
  clampEffortForModel,
  GOOGLE_ANTIGRAVITY_MODEL_ALIASES,
  GOOGLE_ANTIGRAVITY_PROVIDER_ID,
  mapThinkingLevelToAgyEffort,
  normalizeGoogleAntigravityBackendConfig,
  parseGoogleAntigravityJsonlEvent,
  resetJsonlParserState,
  resolveAntigravityDataDir,
  resolveGoogleAntigravityExecutionArgs,
} from "./backend.ts";

const ID = GOOGLE_ANTIGRAVITY_PROVIDER_ID;
const pluginConfig = (config: Record<string, unknown>) => ({
  plugins: { entries: { [ID]: { config } } },
});

function resolveArgs(
  overrides: Record<string, unknown> = {},
  options?: { dataDir?: string },
): string[] {
  return resolveGoogleAntigravityExecutionArgs(
    {
      workspaceDir: "/tmp",
      provider: ID,
      modelId: "gemini-4-hydrogen",
      executionMode: "agent",
      useResume: false,
      baseArgs: ["--print", "{prompt}", "--print-timeout", "30m0s"],
      ...overrides,
    } as never,
    options,
  );
}

const valueOf = (args: string[], flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

describe("CLI backend registration", () => {
  it("runs agy through the wrapper with a system-prompt transport and native session resume", () => {
    const backend = buildGoogleAntigravityCliBackend();
    const common = [
      "--print",
      "{prompt}",
      "--print-timeout",
      "30m0s",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
    ];

    expect(backend.config.command).toBe(process.execPath);
    expect(backend.config.args?.[0]).toMatch(/agy-strip-wrapper\.(?:js|ts)$/);
    expect(backend.config.args?.slice(1)).toEqual(common);
    expect(backend.config.resumeArgs?.slice(1)).toEqual(["--conversation", "{sessionId}", ...common]);
    expect(backend.config).toMatchObject({
      input: "arg",
      output: "jsonl",
      modelArg: "--model",
      sessionMode: "existing",
      serialize: true,
      systemPromptFileArg: "--openclaw-system-prompt-file",
      systemPromptWhen: "always",
      // Images reach agy as staged paths inside the workspace it may read.
      imagePathScope: "workspace",
      // Fresh agy conversations in an existing chat get the transcript tail.
      reseedFromRawTranscriptWhenUncompacted: true,
    });
    expect(backend.config.imageArg).toBeUndefined();
    expect(backend).toMatchObject({
      id: ID,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "prepare-execution",
      bundleMcp: true,
      bundleMcpMode: "gemini-system-settings",
      // agy compacts itself and has no compaction command to drive.
      ownsNativeCompaction: true,
    });
    expect(backend.manualCompaction).toBeUndefined();
    expect(backend.parseJsonlEvent).toBe(parseGoogleAntigravityJsonlEvent);
  });

  it("maps every alias onto a real model id, never onto another alias", () => {
    for (const target of Object.values(GOOGLE_ANTIGRAVITY_MODEL_ALIASES)) {
      expect(GOOGLE_ANTIGRAVITY_MODEL_ALIASES[target]).toBeUndefined();
    }
    expect(GOOGLE_ANTIGRAVITY_MODEL_ALIASES.flash).toBe("gemini-4-hydrogen");
  });

  it("labels agy failures with diagnostic codes", () => {
    const backend = buildGoogleAntigravityCliBackend();
    expect(backend.classifyErrorCode?.('conversation "5a332399-0c95" not found')).toBe(
      "agy_conversation_not_found",
    );
    expect(backend.classifyErrorCode?.("something else broke")).toBeUndefined();
  });
});

describe("execution args", () => {
  it("builds the full argv for a default turn", () => {
    expect(resolveArgs()).toEqual([
      "--print",
      "{prompt}",
      "--print-timeout",
      "30m0s",
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--effort",
      "low",
      "--disable-slash-commands",
    ]);
  });

  it.each([
    ["the plugin's printTimeout", { ...pluginConfig({ printTimeout: "15m0s" }), agents: { defaults: { timeoutSeconds: 60 } } }, "15m0s"],
    ["the model's params", { agents: { defaults: { timeoutSeconds: 60, models: { [`${ID}/gemini-4-hydrogen`]: { params: { timeoutSeconds: 900 } } } } } }, "900s"],
    ["the provider wildcard", { agents: { defaults: { models: { [`${ID}/*`]: { params: { timeoutSeconds: 300 } } } } } }, "300s"],
    ["agents.defaults.timeoutSeconds", { agents: { defaults: { timeoutSeconds: 60 } } }, "60s"],
    ["the built-in default", {}, "30m0s"],
  ])("takes --print-timeout from %s", (_source, config, expected) => {
    expect(valueOf(resolveArgs({ config }), "--print-timeout")).toBe(expected);
  });

  it.each([["stream"], ["streaming"]])("drops stream-json and parses text when %s is false", (key) => {
    const config = pluginConfig({ [key]: false });
    const backend = buildGoogleAntigravityCliBackend();
    const args = resolveArgs({ config, baseArgs: backend.config.args });
    expect(args).not.toContain("--output-format");
    expect(args).not.toContain("stream-json");
    expect(
      normalizeGoogleAntigravityBackendConfig(backend.config, { config, backendId: ID } as never),
    ).toMatchObject({ output: "text", resumeOutput: "text" });
    // Streaming is the default and leaves the registered config alone.
    expect(normalizeGoogleAntigravityBackendConfig(backend.config, { backendId: ID })).toBe(
      backend.config,
    );
  });

  it("ignores the retired agents.defaults.cliBackends table", () => {
    const args = resolveArgs({
      config: {
        agents: {
          defaults: {
            cliBackends: { [ID]: { stream: false, printTimeout: "1s", permissionMode: "sandbox" } },
          },
        },
      },
    });
    expect(valueOf(args, "--print-timeout")).toBe("30m0s");
    expect(args).toContain("stream-json");
    expect(args).toContain("--dangerously-skip-permissions");
  });

  it.each([
    [undefined, ["--dangerously-skip-permissions"], ["--sandbox"]],
    ["skip", ["--dangerously-skip-permissions"], ["--sandbox"]],
    ["sandbox", ["--sandbox"], ["--dangerously-skip-permissions"]],
    ["settings", [], ["--sandbox", "--dangerously-skip-permissions"]],
    ["bogus", ["--dangerously-skip-permissions"], ["--sandbox"]],
  ])("permissionMode %s sends the matching flag only", (mode, present, absent) => {
    const args = resolveArgs({
      config: pluginConfig({ permissionMode: mode }),
      baseArgs: ["--print", "{prompt}", "--dangerously-skip-permissions"],
    });
    for (const flag of present) expect(args.filter((arg) => arg === flag)).toHaveLength(1);
    for (const flag of absent) expect(args).not.toContain(flag);
  });

  it.each([
    // Collapsed Gemini ids always carry an effort, taken from the slider.
    ["gemini-4-hydrogen", "high", "high"],
    ["gemini-4-hydrogen", "max", "xhigh"],
    ["gemini-4-hydrogen", "off", "low"],
    ["gemini-4-hydrogen", undefined, "low"],
    [`${ID}/gemini-4-hydrogen`, "medium", "medium"],
    // Effort-baked ids pin their level; other families reject the flag.
    ["gemini-4-hydrogen-high", "low", undefined],
    ["claude-sonnet-4-6", "high", undefined],
    ["gpt-oss-120b-medium", "high", undefined],
  ])("model %s at thinking level %s gets --effort %s", (modelId, thinkingLevel, expected) => {
    expect(valueOf(resolveArgs({ modelId, thinkingLevel }), "--effort")).toBe(expected);
  });

  it("keeps an --effort that is already in the base args", () => {
    const args = resolveArgs({ thinkingLevel: "high", baseArgs: ["--print", "x", "--effort", "medium"] });
    expect(args.filter((arg) => arg === "--effort")).toHaveLength(1);
    expect(valueOf(args, "--effort")).toBe("medium");
  });

  it("maps thinking levels onto agy's scale and clamps to what a family offers, ties downward", () => {
    expect(
      ["off", "minimal", "low", "medium", "adaptive", "high", "xhigh", "max", "ultra", undefined].map(
        (level) => mapThinkingLevelToAgyEffort(level),
      ),
    ).toEqual(["none", "low", "low", "medium", "medium", "high", "xhigh", "max", undefined, undefined]);
    // The fallback catalog lists low…xhigh for Hydrogen.
    expect(clampEffortForModel("gemini-4-hydrogen", "none")).toBe("low");
    expect(clampEffortForModel("gemini-4-hydrogen", "max")).toBe("xhigh");
    // Unknown family: low/medium/high until a live list arrives.
    expect(clampEffortForModel("gemini-9-unknown", "xhigh")).toBe("high");
  });
});

describe("stream-json parser", () => {
  beforeEach(() => resetJsonlParserState());
  const parse = (record: unknown) => parseGoogleAntigravityJsonlEvent(JSON.stringify(record));
  const step = (fields: Record<string, unknown>) =>
    parse({ event: "step_update", step_update: { conversation_id: "c1", ...fields } });

  it("reports the conversation id from the init event", () => {
    expect(parse({ event: "init", conversation_id: "c1", init: { model: "m" } })).toEqual({
      kind: "sessionId",
      sessionId: "c1",
    });
  });

  it("streams reply text and thoughts, and consumes steps that carry neither", () => {
    expect(step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "OK" })).toEqual({
      kind: "text",
      text: "OK",
    });
    expect(
      step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", thought_delta: "hm", text_delta: "A" }),
    ).toEqual([
      { kind: "thinking", text: "hm" },
      { kind: "text", text: "A" },
    ]);
    // Text on any other step type is not part of the reply.
    expect(step({ step_index: 0, state: "DONE", step_type: "user_input", text_delta: "hi" })).toEqual([]);
  });

  it("pairs a tool's start and result by step index", () => {
    const tool = { step_index: 4, step_type: "tool", tool_name: "run_command" };
    expect(
      step({ ...tool, state: "ACTIVE", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } } }),
    ).toEqual({ kind: "toolStart", toolCallId: "call_4", name: "run_command", args: { CommandLine: "echo hi" } });
    expect(step({ ...tool, state: "DONE", tool_info: { output: "hi" } })).toEqual({
      kind: "toolResult",
      toolCallId: "call_4",
      name: "run_command",
      isError: false,
      result: "hi",
    });
    // Shape of a call the exact-cap guard refused, from agy 1.5.30.
    expect(
      step({ ...tool, state: "ERROR", tool_info: { error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: OpenClaw exact tool cap" } } }),
    ).toMatchObject({ toolCallId: "call_4", isError: true, result: "tool call denied by pre-tool hook: OpenClaw exact tool cap" });
  });

  it("reports the last model call's usage, not the turn's sum over tool round-trips", () => {
    // Shapes and numbers from a real agy 1.5.30 turn with two tool calls.
    step({ step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 9918, output_tokens: 231, thinking_tokens: 154, cache_read_tokens: 0, total_tokens: 10149 } });
    step({ step_index: 3, state: "DONE", step_type: "agent_response", usage: { input_tokens: 2314, output_tokens: 60, cache_read_tokens: 7869, total_tokens: 2374 } });
    step({ step_index: 5, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 2147, output_tokens: 10, thinking_tokens: 8, cache_read_tokens: 8134, total_tokens: 2157 } });
    const result = {
      event: "result",
      result: {
        conversation_id: "c1",
        status: "SUCCESS",
        response: "OK\n",
        usage: { input_tokens: 14379, output_tokens: 301, thinking_tokens: 175, cache_read_tokens: 16003, total_tokens: 14680 },
      },
    };
    expect(parse(result)).toEqual({
      kind: "result",
      text: "OK\n",
      sessionId: "c1",
      // total counts cache reads, as OpenClaw's does; agy's leaves them out.
      usage: { input: 2147, output: 10, cacheRead: 8134, total: 10291 },
    });
    // With no step usage on record (it was consumed above), the result's own
    // numbers are all there is.
    expect(parse(result)).toMatchObject({ usage: { input: 14379, output: 301, cacheRead: 16003, total: 30683 } });
  });

  it("does not carry a killed run's usage into the conversation's next run", () => {
    step({ step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 500, output_tokens: 5, cache_read_tokens: 0 } });
    // No result arrived; the next run of the same conversation starts with init.
    parse({ event: "init", conversation_id: "c1" });
    expect(parse({ event: "result", result: { conversation_id: "c1", status: "ERROR", error: "boom" } })).toEqual({
      kind: "result",
      errorText: "boom",
    });
  });

  it("keeps concurrent conversations' usage apart", () => {
    const usage = (input: number) => ({ input_tokens: input, output_tokens: 1, cache_read_tokens: 0 });
    parse({ event: "step_update", step_update: { conversation_id: "a", step_type: "agent_response", state: "DONE", usage: usage(100) } });
    parse({ event: "step_update", step_update: { conversation_id: "b", step_type: "agent_response", state: "DONE", usage: usage(200) } });
    const result = (id: string) => parse({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: "x" } });
    expect(result("a")).toMatchObject({ usage: { input: 100 } });
    expect(result("b")).toMatchObject({ usage: { input: 200 } });
  });

  it("turns an ERROR result into an error, including one with a partial reply", () => {
    expect(
      parse({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: 'invalid model selection (--model "x" --effort "")', finished_reason: "error" } }),
    ).toEqual({ kind: "result", errorText: 'invalid model selection (--model "x" --effort "")' });
    expect(
      parse({ event: "result", result: { conversation_id: "c1", status: "ERROR", response: "The answer is", error: "print timeout after 8s with the turn still in progress; the response is partial", finished_reason: "print_timeout" } }),
    ).toEqual({ kind: "result", errorText: "print timeout after 8s with the turn still in progress; the response is partial" });
    expect(parse({ event: "result", result: { status: "FAILED" } })).toEqual({
      kind: "result",
      errorText: "Antigravity CLI execution error",
    });
  });

  it("words a missing conversation so OpenClaw sees an expired session", () => {
    // What agy 1.5.30 prints when --conversation names a conversation it no
    // longer has, e.g. after `/antigravity reset`.
    const parsed = parse({
      event: "result",
      result: { conversation_id: "5a332399-0c95-41b6-a52a-c9d8f42d27df", status: "ERROR", response: "", error: 'conversation "5a332399-0c95-41b6-a52a-c9d8f42d27df" not found' },
    }) as { errorText: string; sessionId?: string };
    // OpenClaw's isCliSessionExpiredErrorMessage (src/agents/failover/classify-core.ts).
    const openClawSessionExpired =
      /\b(?:session (?:not found|does not exist|expired|invalid)|conversation (?:not found|does not exist|expired|invalid)|no conversation found|no such session|invalid session|(?:session|conversation) id not found)\b/;
    expect(openClawSessionExpired.test('conversation "5a332399-0c95-41b6-a52a-c9d8f42d27df" not found')).toBe(false);
    expect(openClawSessionExpired.test(parsed.errorText.toLowerCase())).toBe(true);
    expect(parsed.errorText).toContain("5a332399-0c95-41b6-a52a-c9d8f42d27df");
    expect(parsed.sessionId).toBeUndefined();
  });

  it("explains a headless permission denial instead of returning an empty reply", () => {
    const parsed = parse({
      event: "result",
      result: { conversation_id: "c1", status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }, { action: "command", display_name: "Bash" }] },
    }) as { errorText: string; text?: string };
    expect(parsed.errorText).toContain("Bash (command)");
    expect(parsed.errorText.match(/Bash \(command\)/g)).toHaveLength(1);
    expect(parsed.errorText).toContain("permissionMode");
    expect(parsed.text).toBeUndefined();
  });

  it("leaves lines that are not agy events to OpenClaw's generic parser", () => {
    expect(parseGoogleAntigravityJsonlEvent("plain text")).toBeNull();
    expect(parseGoogleAntigravityJsonlEvent("{not json")).toBeNull();
    expect(parse({ type: "something-else" })).toBeNull();
    expect(parse({ event: "future_event" })).toEqual([]);
  });
});

describe("prepareExecution", () => {
  const ctx = { workspaceDir: "/tmp/workspace", provider: ID, modelId: "gemini-4-hydrogen" };

  it("clears raw Google API credentials and tells the wrapper whether to expose tools", async () => {
    const backend = buildGoogleAntigravityCliBackend();
    expect(await backend.prepareExecution?.(ctx)).toEqual({
      env: { OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS: "true" },
      clearEnv: [
        "OPENCLAW_ANTIGRAVITY_EXACT_TOOL_CAP",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_PROJECT_ID",
      ],
    });
    const off = await backend.prepareExecution?.({
      ...ctx,
      config: pluginConfig({ exposeOpenClawTools: false }) as never,
    });
    expect(off?.env?.OPENCLAW_ANTIGRAVITY_EXPOSE_TOOLS).toBe("false");
  });

  it("acknowledges a cap and hands it to the wrapper, with a marker in the argv", async () => {
    const backend = buildGoogleAntigravityCliBackend();
    const toolAvailability = { native: [], openClaw: ["read"] };
    const prepared = await backend.prepareExecution!({ ...ctx, toolAvailability });
    expect(prepared?.toolAvailabilityEnforced).toBe(true);
    expect(JSON.parse(prepared!.env!.OPENCLAW_ANTIGRAVITY_EXACT_TOOL_CAP!)).toEqual(toolAvailability);
    expect(prepared?.clearEnv).not.toContain("OPENCLAW_ANTIGRAVITY_EXACT_TOOL_CAP");

    const args = resolveArgs({ toolAvailability, baseArgs: backend.config.resumeArgs });
    expect(args.at(-1)).toBe("--openclaw-exact-tool-cap");
    // A capped run never resumes or auto-approves.
    expect(args).not.toContain("--conversation");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it.each([
    ["command", "/bin/false"],
    ["args", ["/bin/false", "--print", "{prompt}"]],
    ["resumeArgs", ["/bin/false", "--conversation", "{sessionId}"]],
    ["sessionArgs", ["--conversation", "ambient"]],
    ["forkArg", "--fork"],
    ["resumeAtArg", "--resume-at"],
  ])("refuses a cap when the registered %s was changed", async (key, value) => {
    const backend = buildGoogleAntigravityCliBackend();
    (backend.config as Record<string, unknown>)[key] = value;
    await expect(
      backend.prepareExecution!({ ...ctx, toolAvailability: { native: [], openClaw: [] } }),
    ).rejects.toThrow(/scoped CLI wrapper|override/);
  });
});

describe("resume size cap", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-resume-guard-"));
    fs.mkdirSync(path.join(dataDir, "conversations"));
    fs.writeFileSync(path.join(dataDir, "conversations", "huge.db"), Buffer.alloc(3_000_000));
  });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const resume = (id: string, maxResumeDbBytes?: unknown) =>
    resolveArgs(
      {
        baseArgs: ["--conversation", id, "--print", "hi"],
        config: maxResumeDbBytes === undefined ? {} : pluginConfig({ maxResumeDbBytes }),
      },
      { dataDir },
    );

  it.each([[undefined], [false], [0], [5_000_000]])("keeps resuming with maxResumeDbBytes=%s", (cap) => {
    expect(valueOf(resume("huge", cap), "--conversation")).toBe("huge");
  });

  it.each([[2_000_000], [true]])("starts fresh above a configured cap (%s)", (cap) => {
    const args = resume("huge", cap);
    expect(args).not.toContain("--conversation");
    expect(args).not.toContain("huge");
    expect(valueOf(args, "--print")).toBe("hi");
  });

  it("leaves an unsubstituted placeholder and a conversation without a db alone", () => {
    expect(valueOf(resume("{sessionId}", true), "--conversation")).toBe("{sessionId}");
    expect(valueOf(resume("not-on-disk", true), "--conversation")).toBe("not-on-disk");
  });
});

describe("resolveAntigravityDataDir", () => {
  it("prefers the environment, then the plugin's userDataDir, then agy's default", () => {
    const env = { HOME: "/home/tester" };
    expect(resolveAntigravityDataDir(env)).toBe(path.join("/home/tester", ".gemini", "antigravity-cli"));
    expect(resolveAntigravityDataDir(env, "~/agy-data")).toBe(path.join("/home/tester", "agy-data"));
    expect(resolveAntigravityDataDir({ ...env, ANTIGRAVITY_USER_DATA_DIR: "/srv/agy" }, "~/agy-data")).toBe(
      path.resolve("/srv/agy"),
    );
    // HOME unset is the Windows case.
    expect(resolveAntigravityDataDir({})).toBe(path.join(os.homedir(), ".gemini", "antigravity-cli"));
  });
});
