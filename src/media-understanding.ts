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

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ImageDescriptionRequest,
  ImageDescriptionResult,
  ImagesDescriptionRequest,
  ImagesDescriptionResult,
  MediaUnderstandingProvider,
} from "openclaw/plugin-sdk/media-understanding";
import { runAgy, type AgyRunner } from "./agy-exec.ts";
import {
  GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID,
  modelRequiresEffortFlag,
  parseGoogleAntigravityJsonlEvent,
} from "./backend.ts";
import { isConversationId } from "./session-catalog-sources.ts";

export const ANTIGRAVITY_MEDIA_UNDERSTANDING_ID = "google-antigravity-cli";

const DEFAULT_VISION_MODEL = GOOGLE_ANTIGRAVITY_DEFAULT_MODEL_ID;
const DEFAULT_PROMPT =
  "Describe the attached image in detail. Cover subject, composition, notable objects, any visible text, and inferred context. Reply in plain prose.";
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

// Pulls the reply and conversation id out of agy's stream-json output, using
// the same parser as agent turns. Output that is not stream-json at all is
// taken as the reply text.
function readReply(stdout: string): { text: string; conversationId?: string; error?: string } {
  let text = "";
  let deltas = "";
  let conversationId: string | undefined;
  let error: string | undefined;
  let sawEvent = false;
  for (const line of stdout.split(/\r?\n/)) {
    const parsed = parseGoogleAntigravityJsonlEvent(line);
    if (parsed == null) continue;
    sawEvent = true;
    for (const event of Array.isArray(parsed) ? parsed : [parsed]) {
      if (event.kind === "sessionId") conversationId ??= event.sessionId;
      else if (event.kind === "text") deltas += event.text;
      else if (event.kind === "result") {
        conversationId = event.sessionId ?? conversationId;
        text = event.text ?? text;
        error = event.errorText ?? error;
      }
    }
  }
  if (!sawEvent) return { text: stdout.trim() };
  return {
    text: (text || deltas).trim(),
    ...(conversationId ? { conversationId } : {}),
    ...(error ? { error } : {}),
  };
}

export function buildAntigravityMediaUnderstandingProvider(options: {
  readonly resolveCommand?: () => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: AgyRunner;
} = {}): MediaUnderstandingProvider {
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

      const result = await execute({
        command,
        args,
        cwd: workspace,
        env: childEnv,
        timeoutMs,
        ...(req.signal ? { signal: req.signal } : {}),
      });
      const reply = readReply(result.stdout);
      conversationId = reply.conversationId;
      const failure =
        reply.error ??
        (result.exitCode === 0
          ? undefined
          : `agy exited ${result.exitCode ?? "on a signal"}: ${result.stderr.trim() || "(no stderr)"}`);
      if (failure) throw new Error(`agy image-description failed: ${failure}`);
      return { text: reply.text || "(agy returned no describable text)", model };
    } finally {
      if (conversationId && isConversationId(conversationId)) {
        await execute({
          command,
          args: ["conversations", "clean", "--yes", conversationId],
          cwd: os.tmpdir(),
          env,
          timeoutMs: 30_000,
        }).catch(() => undefined);
      }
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

  // agy has no batch image input, so images are described one after another.
  const describeImages = async (
    req: ImagesDescriptionRequest,
  ): Promise<ImagesDescriptionResult> => {
    const { images, ...shared } = req;
    const parts: string[] = [];
    let model: string | undefined;
    for (const [index, image] of images.entries()) {
      const one = await describeImage({ ...shared, ...image });
      parts.push(`Image ${index + 1}: ${one.text}`);
      model ??= one.model;
    }
    return { text: parts.join("\n\n"), ...(model ? { model } : {}) };
  };

  return {
    id: ANTIGRAVITY_MEDIA_UNDERSTANDING_ID,
    capabilities: ["image"],
    defaultModels: { image: DEFAULT_VISION_MODEL },
    describeImage,
    describeImages,
  };
}

// Exported for tests.
export const _test = { readReply, safeFileName, extForMime };
