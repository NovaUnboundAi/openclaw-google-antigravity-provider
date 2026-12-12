// Removes duplicated chat-history blocks from resumed agy turns.
//
// OpenClaw prepends channel context to CLI turns. Most of it is per-turn
// metadata the model needs every time (`Conversation info` carries the sender
// in group chats; `Active goal` is a live instruction), so it is left alone.
// The history blocks are different: on a resumed `agy --conversation <id>`
// turn agy already holds the earlier exchange in its own conversation store,
// and re-sending the history compounds every turn (observed 942 % of a 1M
// window in one Telegram session).
//
// OpenClaw 2026.12 omits these same blocks itself for resumable room events
// (RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES); this covers the remaining paths.
// Only blocks whose header line carries OpenClaw's `⟦openclaw:ctx⟧` marker are
// touched, and only when the argv resumes a conversation: a fresh agy
// conversation has no history and keeps the full prompt.

const HISTORY_BLOCK_LABELS: readonly string[] = [
  "Conversation context (chronological, selected for current message):",
  "Chat history since last reply:",
  "Recent chat history:",
];

const CTX_MARKER = "⟦openclaw:ctx⟧";

// Locates the end of a context block by finding the first blank line that is
// not itself part of the block's fenced code payload. Returns the index right
// after the terminator (so the caller can slice `[start, end)`), or the
// text length when no terminator exists (last block in the prompt).
function findBlockEnd(text: string, start: number): number {
  const fenced = findBlockEndRespectingFences(text, start);
  // An unclosed code fence would swallow everything after it, including the
  // user's message. Fall back to the first paragraph break in that case.
  if (fenced === text.length && hasUnclosedFence(text.slice(start))) {
    const plain = /\n[ \t]*\r?\n/.exec(text.slice(start));
    if (plain) {
      let end = start + plain.index + plain[0].length;
      while (end < text.length && (text[end] === "\n" || text[end] === "\r")) end += 1;
      return end;
    }
  }
  return fenced;
}

function hasUnclosedFence(text: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) open = !open;
  }
  return open;
}

function findBlockEndRespectingFences(text: string, start: number): number {
  // Scan line-by-line; a paragraph break (double newline) ends the block.
  let cursor = start;
  let inCodeFence = false;
  while (cursor < text.length) {
    const nextNewline = text.indexOf("\n", cursor);
    if (nextNewline === -1) return text.length;
    const line = text.slice(cursor, nextNewline);
    if (line.trimStart().startsWith("```")) {
      inCodeFence = !inCodeFence;
    }
    // A paragraph break (empty line) outside a fenced block ends the section.
    if (!inCodeFence) {
      const after = text.charCodeAt(nextNewline + 1);
      // Empty line: next char is \n (LF-LF) or \r (LF-CR-LF).
      if (after === 0x0a || after === 0x0d) {
        // Consume the newline group and return the index right after.
        let end = nextNewline + 1;
        while (end < text.length) {
          const code = text.charCodeAt(end);
          if (code === 0x0a || code === 0x0d) end += 1;
          else break;
        }
        return end;
      }
    }
    cursor = nextNewline + 1;
  }
  return text.length;
}

function stripLabelBlocks(text: string): string {
  let result = text;
  for (const label of HISTORY_BLOCK_LABELS) {
    // Only strip when the label is followed by the openclaw ctx marker; any
    // other paragraph starting with the same label (from a user pasting a
    // legitimate reply) stays.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const labelStart = result.indexOf(label);
      if (labelStart === -1) break;
      // Confirm the ctx marker is on this section header.
      const headerEnd = result.indexOf("\n", labelStart);
      const header = result.slice(labelStart, headerEnd === -1 ? result.length : headerEnd);
      if (!header.includes(CTX_MARKER)) break; // no marker → user content, don't touch
      const blockEnd = findBlockEnd(result, labelStart);
      // Trim any leading whitespace before the label so we don't leave a
      // dangling blank line where the block used to be.
      let sliceStart = labelStart;
      while (sliceStart > 0) {
        const code = result.charCodeAt(sliceStart - 1);
        if (code === 0x0a || code === 0x0d || code === 0x20 || code === 0x09) {
          sliceStart -= 1;
        } else {
          break;
        }
      }
      // Both the whitespace before the block and its terminating blank line
      // are consumed, so put one paragraph break back between what remains;
      // otherwise the text before and after the block ends up on one line.
      const before = result.slice(0, sliceStart);
      const after = result.slice(blockEnd);
      result = before && after ? `${before}\n\n${after}` : before + after;
    }
  }
  return result;
}

// Strip OpenClaw's duplicated history blocks from a prompt while leaving the
// user's own text, metadata, and goals intact. Idempotent.
export function stripOpenClawChannelContext(prompt: string): string {
  if (typeof prompt !== "string" || prompt.length === 0) return prompt;
  if (!prompt.includes(CTX_MARKER)) return prompt;
  const out = stripLabelBlocks(prompt).replace(/\n{3,}/g, "\n\n");
  return out === prompt ? prompt : out.trim();
}

// Returns the index and value of the `--print` (or `-p`, `--prompt`) argument
// in an argv-style list, or undefined when the flag isn't present.
function findPrintArg(
  args: readonly string[],
): { index: number; value: string } | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--print" || arg === "-p" || arg === "--prompt") {
      const value = args[i + 1];
      if (typeof value === "string") return { index: i + 1, value };
      return undefined;
    }
  }
  return undefined;
}

// True when the argv resumes an existing agy conversation.
function isResumeArgv(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--conversation" || arg === "--resume" || arg === "-r" ||
      arg.startsWith("--conversation=") || arg.startsWith("--resume="),
  );
}

// Returns a new argv with the `--print` value replaced by its stripped form.
// Fresh conversations and argv without a `--print` value pass unchanged.
export function stripArgvChannelContext(args: readonly string[]): string[] {
  if (!isResumeArgv(args)) return [...args];
  const target = findPrintArg(args);
  if (!target) return [...args];
  const stripped = stripOpenClawChannelContext(target.value);
  if (stripped === target.value) return [...args];
  const out = [...args];
  out[target.index] = stripped;
  return out;
}
