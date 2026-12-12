import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { serializeAgyIncidentAsResult, sniffAgyStderr } from "./agy-stderr-sniff.ts";
import { parseGoogleAntigravityJsonlEvent } from "./backend.ts";

// Feeds `lines` through the sniffer as if they arrived on agy's stderr.
async function sniff(lines: readonly string[]) {
  const forwarded: (string | Buffer)[] = [];
  const sniffer = sniffAgyStderr(Readable.from(lines.map((line) => `${line}\n`)), (chunk) => forwarded.push(chunk));
  await sniffer.done();
  return { incident: sniffer.latest(), forwarded: forwarded.join("") };
}

const TIMEOUT_LINE = "[agy] print timeout after 8s with turn in progress; returning partial output";

describe("sniffAgyStderr", () => {
  it("forwards stderr byte for byte, across CRLF, split UTF-8 and an unterminated last line", async () => {
    const raw = Buffer.from('warning: café\r\nAGY_ERROR: {"message":"backend down"}');
    const forwarded: Buffer[] = [];
    const stream = Readable.from([raw.subarray(0, 13), raw.subarray(13, 20), raw.subarray(20)]);
    const sniffer = sniffAgyStderr(stream, (chunk) => forwarded.push(Buffer.from(chunk)));
    await sniffer.done();
    expect(Buffer.concat(forwarded)).toEqual(raw);
    expect(sniffer.latest()).toMatchObject({ kind: "error", message: "backend down" });
  });

  it("reports nothing for ordinary diagnostics", async () => {
    expect(await sniff(["some agy warning", "another log line"])).toEqual({
      incident: undefined,
      forwarded: "some agy warning\nanother log line\n",
    });
  });

  it.each([
    [
      "the fields of a model failure",
      '{"message":"quota exceeded for gemini-4-hydrogen","canonical_status":"RESOURCE_EXHAUSTED","http_code":429,"retryable":true,"error_id":"err_abc123"}',
      "quota exceeded for gemini-4-hydrogen (status=RESOURCE_EXHAUSTED, http=429, id=err_abc123, retryable=true)",
    ],
    [
      // Verbatim from agy 1.5.30 with --print-timeout 8s.
      "agy 1.5.30's print-timeout payload",
      '{"short_error":"print timeout after 8s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout","tasks":[]}',
      "print timeout after 8s with the turn still in progress; the response is partial (status=DEADLINE_EXCEEDED, retryable=false)",
    ],
    ["a payload with only status fields", '{"grpc_code":14}', "Antigravity CLI reported a terminal error (grpc=14)"],
    ["an empty payload", "{}", "Antigravity CLI reported a terminal error"],
    ["text that is not JSON", "something exploded", "something exploded"],
  ])("describes an AGY_ERROR from %s", async (_what, payload, message) => {
    expect((await sniff(["starting turn", `AGY_ERROR: ${payload}`])).incident).toMatchObject({ kind: "error", message });
  });

  it("lets a hard error win over a print timeout, whichever comes first, and keeps the latest error", async () => {
    const error = (text: string) => `AGY_ERROR: {"short_error":"${text}"}`;
    expect((await sniff([TIMEOUT_LINE])).incident).toMatchObject({ kind: "print-timeout", message: TIMEOUT_LINE });
    expect((await sniff([TIMEOUT_LINE, error("backend down")])).incident?.message).toBe("backend down");
    expect((await sniff([error("first failure"), TIMEOUT_LINE])).incident?.message).toBe("first failure");
    expect((await sniff([error("first"), error("second")])).incident?.message).toBe("second");
  });
});

describe("serializeAgyIncidentAsResult", () => {
  it("produces a result line the backend parser reads as an error", async () => {
    const { incident: failed } = await sniff(['AGY_ERROR: {"message":"quota exceeded"}']);
    expect(parseGoogleAntigravityJsonlEvent(serializeAgyIncidentAsResult(failed!))).toEqual({
      kind: "result",
      errorText: "quota exceeded",
    });
    const { incident: timedOut } = await sniff([TIMEOUT_LINE]);
    expect(parseGoogleAntigravityJsonlEvent(serializeAgyIncidentAsResult(timedOut!))).toEqual({
      kind: "result",
      errorText: `agy returned partial output because --print-timeout expired mid-turn: ${TIMEOUT_LINE}`,
    });
  });
});
