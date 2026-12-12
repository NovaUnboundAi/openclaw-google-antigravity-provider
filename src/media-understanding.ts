// MediaUnderstandingProvider for image description via agy.
//
// Agy's Gemini + Claude models handle vision natively. This exposes that as a
// one-shot provider so any OpenClaw feature that wants image understanding
// can delegate to agy without routing a whole conversation through it.
//
// Each call runs `agy --print` in a fresh private directory holding only the
// image. Images are untrusted input, so the run does not auto-approve tools:
// a session-only `--settings` rule allows reading files in that directory and
// agy's headless mode denies everything else (shell, writes, network tools).
// The throwaway agy conversation is deleted afterwards so it does not show up
// in the session catalog.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MediaUnderstandingProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID, modelRequiresEffortFlag } from "./backend.js";

// The Request/Result types aren't re-exported from the SDK barrel we
// depend on, so mirror the fields we actually read. Keep in sync with
// packages/plugin-sdk/dist/src/media-understanding/types.d.ts —
// tests pin the fields we consume.
type ImageDescriptionRequest = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
  prompt?: string;
  maxTokens?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  profile?: string;
  preferredProfile?: string;
  authStore?: unknown;
  agentDir: string;
  cfg: unknown;
  model: string;
  provider: string;
};
type ImageDescriptionResult = { text: string; model?: string };
type ImagesDescriptionRequest = ImageDescriptionRequest & {
  images: Array<{ buffer: Buffer; fileName: string; mime?: string }>;
};
type ImagesDescriptionResult = { text: string; model?: string };

export const ANTIGRAVITY_MEDIA_UNDERSTANDING_ID = "google-antigravity-cli";

const DEFAULT_VISION_MODEL = GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID;
const DEFAULT_PROMPT =
  "Describe the attached image in detail. Cover subject, composition, notable objects, any visible text, and inferred context. Reply in plain prose.";
// Output beyond this is dropped; a description is never this long.
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 128) || "image.bin";
}

function extForMime(mime?: string, fallback?: string): string {
  if (fallback && /\.\w{2,5}$/.test(fallback)) return fallback.slice(fallback.lastIndexOf("."));
  switch ((mime ?? "").toLowerCase()) {
    case "image/png": return ".png";
    case "image/jpeg":
    case "image/jpg": return ".jpg";
    case "image/webp": return ".webp";
    case "image/heic": return ".heic";
    case "image/heif": return ".heif";
    case "image/tiff": return ".tiff";
    case "image/gif": return ".gif";
    default: return ".bin";
  }
}

export type RunAgyOptions = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
};

function collectBounded(stream: NodeJS.ReadableStream | null, chunks: Buffer[]): void {
  let size = 0;
  stream?.on("data", (d: Buffer) => {
    if (size >= MAX_OUTPUT_BYTES) return;
    const room = MAX_OUTPUT_BYTES - size;
    const piece = d.length > room ? d.subarray(0, room) : d;
    chunks.push(piece);
    size += piece.length;
  });
}

async function runAgy(options: RunAgyOptions): Promise<string> {
  const { command, args, cwd, env, timeoutMs, signal } = options;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    collectBounded(child.stdout, chunks);
    collectBounded(child.stderr, errChunks);
    const stop = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    };
    const timer = setTimeout(stop, timeoutMs);
    timer.unref();
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      stop();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      done();
      reject(err);
    });
    child.on("close", (code, sig) => {
      done();
      if (aborted) return reject(new DOMException("Aborted", "AbortError"));
      const stdout = Buffer.concat(chunks).toString("utf8");
      if (code === 0) return resolve(stdout);
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      const reason = sig ? `killed by ${sig}` : `exited ${code}`;
      reject(new Error(`agy image-description ${reason}: ${stderr || "(no stderr)"}`));
    });
  });
}

// Pulls the reply and conversation id out of agy's stream-json output. Falls
// back to the raw text when the output is not stream-json (older CLIs).
function parseStreamJson(stdout: string): { text: string; conversationId?: string; error?: string } {
  let text = "";
  let deltas = "";
  let conversationId: string | undefined;
  let error: string | undefined;
  let sawJson = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    sawJson = true;
    if (typeof record?.conversation_id === "string") conversationId ??= record.conversation_id;
    const step = record?.step_update;
    if (step?.step_type === "agent_response" && typeof step.text_delta === "string") {
      deltas += step.text_delta;
    }
    const result = record?.result;
    if (record?.event === "result" && result) {
      if (typeof result.conversation_id === "string") conversationId = result.conversation_id;
      if (typeof result.response === "string") text = result.response;
      if (result.status === "ERROR" || result.status === "FAILED") {
        error = String(result.error ?? result.message ?? "agy reported an error");
      }
    }
  }
  if (!sawJson) return { text: stdout.trim() };
  return { text: (text || deltas).trim(), ...(conversationId ? { conversationId } : {}), ...(error ? { error } : {}) };
}

// Kept for tests and older callers: prose from text or stream-json output.
function extractProse(stdout: string): string {
  return parseStreamJson(stdout).text;
}

async function deleteConversation(
  execute: typeof runAgy,
  command: string,
  env: NodeJS.ProcessEnv,
  id: string,
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  await execute({
    command,
    args: ["conversations", "clean", "--yes", id],
    cwd: os.tmpdir(),
    env,
    timeoutMs: 30_000,
  }).catch(() => undefined);
}

export function buildAntigravityMediaUnderstandingProvider(options: {
  readonly resolveCommand?: () => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: typeof runAgy;
} = {}): MediaUnderstandingProviderPlugin {
  const env = options.env ?? process.env;
  const command = options.resolveCommand?.() ?? "agy";
  const execute = options.run ?? runAgy;

  const describeImage = async (
    req: ImageDescriptionRequest,
  ): Promise<ImageDescriptionResult> => {
    const created = await fs.mkdtemp(path.join(os.tmpdir(), "agy-vision-"));
    // Permission rules match resolved paths (macOS puts tmp behind /private).
    const workspace = await fs.realpath(created).catch(() => created);
    let conversationId: string | undefined;
    try {
      const fileName = safeFileName(req.fileName || `image${extForMime(req.mime)}`);
      const imagePath = path.join(workspace, fileName);
      await fs.writeFile(imagePath, req.buffer, { mode: 0o600 });

      const userPrompt = req.prompt?.trim() || DEFAULT_PROMPT;
      const composed = `${userPrompt}\n\nImage file: ${imagePath}`;
      const model = req.model?.trim() || DEFAULT_VISION_MODEL;
      const timeoutMs = Math.max(req.timeoutMs, 5000);
      const timeoutFlag = `${Math.ceil(timeoutMs / 1000)}s`;

      const childEnv: NodeJS.ProcessEnv = { ...env };
      // Isolate from any ambient google auth env that might redirect agy.
      delete childEnv.GEMINI_API_KEY;
      delete childEnv.GOOGLE_API_KEY;
      delete childEnv.GOOGLE_APPLICATION_CREDENTIALS;

      const settings = JSON.stringify({
        permissions: { allow: [`read_file(${workspace}/*)`] },
      });
      const args = [
        "--print",
        composed,
        "--print-timeout",
        timeoutFlag,
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--settings",
        settings,
        "--model",
        model,
      ];
      if (modelRequiresEffortFlag(model)) args.push("--effort", "low");

      const stdout = await execute({
        command,
        args,
        cwd: workspace,
        env: childEnv,
        timeoutMs,
        ...(req.signal ? { signal: req.signal } : {}),
      });
      const parsed = parseStreamJson(stdout);
      conversationId = parsed.conversationId;
      if (parsed.error && !parsed.text) throw new Error(`agy image-description failed: ${parsed.error}`);
      return { text: parsed.text || "(agy returned no describable text)", model };
    } finally {
      if (conversationId) await deleteConversation(execute, command, env, conversationId);
      // Log cleanup failures so orphan temp workspaces don't accumulate
      // silently.
      await fs.rm(created, { recursive: true, force: true }).catch((error) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[google-antigravity-cli] failed to clean vision workspace ${created}: ${
            (error as Error).message
          }`,
        );
      });
    }
  };

  const describeImages = async (
    req: ImagesDescriptionRequest,
  ): Promise<ImagesDescriptionResult> => {
    // Simple: describe each image sequentially, concatenate the prose.
    // agy has no batch image API so this is the honest interpretation.
    const parts: string[] = [];
    let modelHint: string | undefined;
    for (let i = 0; i < req.images.length; i += 1) {
      const image = req.images[i]!;
      const per = await describeImage({
        buffer: image.buffer,
        fileName: image.fileName,
        mime: image.mime,
        prompt: req.prompt,
        maxTokens: req.maxTokens,
        timeoutMs: req.timeoutMs,
        ...(req.signal ? { signal: req.signal } : {}),
        profile: req.profile,
        preferredProfile: req.preferredProfile,
        authStore: req.authStore,
        agentDir: req.agentDir,
        cfg: req.cfg,
        model: req.model,
        provider: req.provider,
      });
      parts.push(`Image ${i + 1}: ${per.text}`);
      modelHint = modelHint ?? per.model;
    }
    return { text: parts.join("\n\n"), ...(modelHint ? { model: modelHint } : {}) };
  };

  return {
    id: ANTIGRAVITY_MEDIA_UNDERSTANDING_ID,
    capabilities: ["image"],
    defaultModels: { image: DEFAULT_VISION_MODEL },
    describeImage,
    describeImages,
  } as MediaUnderstandingProviderPlugin;
}

// Exported for tests that want to inspect the prose extractor without
// touching agy.
export const _test = { extractProse, parseStreamJson, safeFileName, extForMime };
