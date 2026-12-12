// Test fixtures: a throwaway agy data directory with the same SQLite layout
// agy 1.5.30 writes, and encoders for the step protobufs the decoder reads
// (field map in docs/AGY_STEP_SCHEMA.md). Not part of the build.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function makeAgyStore(): string {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-test-"));
  fs.mkdirSync(path.join(dataDir, "conversations"));
  return dataDir;
}

export type SummaryRow = {
  conversationId: string;
  title?: string;
  preview?: string;
  stepCount?: number;
  workspaceUris?: string[];
  lastModified?: string;
  lastUserInput?: string;
  killed?: boolean;
};

export function seedSummaries(dataDir: string, rows: readonly SummaryRow[]): void {
  const db = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT "",
      killed NUMERIC NOT NULL DEFAULT false,
      last_user_input_time DATETIME NOT NULL,
      app_data_dir TEXT NOT NULL DEFAULT ""
    )
  `);
  const insert = db.prepare(
    `INSERT INTO conversation_summaries (
       conversation_id, title, preview, step_count, last_modified_time,
       workspace_uris, killed, last_user_input_time, app_data_dir
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'antigravity-cli')`,
  );
  for (const row of rows) {
    const modified = row.lastModified ?? "2026-09-01T00:00:00Z";
    insert.run(
      row.conversationId,
      row.title ?? "",
      row.preview ?? "",
      row.stepCount ?? 0,
      modified,
      JSON.stringify(row.workspaceUris ?? []),
      row.killed ? 1 : 0,
      row.lastUserInput ?? modified,
    );
  }
  db.close();
}

export function seedHistory(
  dataDir: string,
  rows: ReadonlyArray<{ conversationId: string; display: string; timestamp: number }>,
): void {
  fs.writeFileSync(
    path.join(dataDir, "history.jsonl"),
    rows.map((row) => JSON.stringify({ ...row, workspace: "/tmp" })).join("\n") + "\n",
  );
}

export type StepRow = { payload?: Uint8Array; renderInfo?: Uint8Array; metadata?: Uint8Array };

// Writes a conversation db with one `steps` row per entry, in order.
export function seedSteps(dataDir: string, conversationId: string, steps: readonly StepRow[]): string {
  const dbPath = path.join(dataDir, "conversations", `${conversationId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, metadata blob, render_info blob, step_payload blob)",
  );
  const insert = db.prepare("INSERT INTO steps (idx, metadata, render_info, step_payload) VALUES (?, ?, ?, ?)");
  steps.forEach((step, idx) =>
    insert.run(idx, step.metadata ?? null, step.renderInfo ?? null, step.payload ?? null),
  );
  db.close();
  return dbPath;
}

// --- protobuf wire-format encoders -----------------------------------------

export function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const tag = (field: number, wire: number) => varint(field * 8 + wire);
export const bytesField = (field: number, value: Uint8Array | number[]) => [
  ...tag(field, 2),
  ...varint(value.length),
  ...value,
];
export const stringField = (field: number, text: string) =>
  bytesField(field, new TextEncoder().encode(text));
export const varintField = (field: number, n: number) => [...tag(field, 0), ...varint(n)];
export const msg = (field: number, inner: number[]) => bytesField(field, inner);
export const build = (inner: number[]) => new Uint8Array(inner);

// --- the step shapes agy writes ---------------------------------------------

// #5.#1.{#1 seconds} is the step's creation time.
const stepTime = (seconds?: number) =>
  seconds === undefined ? [] : msg(5, msg(1, varintField(1, seconds)));

export const userStep = (text: string, seconds?: number): StepRow => ({
  payload: build([...varintField(1, 14), ...stepTime(seconds), ...msg(19, stringField(2, text))]),
});

export const agentStep = (text: string, seconds?: number): StepRow => ({
  payload: build([...varintField(1, 15), ...stepTime(seconds), ...msg(20, stringField(1, text))]),
});

// A run_command-style tool step (type 5): name and args under #5.#4, output
// under #28.#21.#1.
export const toolStep = (name: string, args: string, output?: string): StepRow => ({
  payload: build([
    ...varintField(1, 5),
    ...msg(5, msg(4, [...stringField(2, name), ...stringField(3, args)])),
    ...(output === undefined ? [] : msg(28, msg(21, stringField(1, output)))),
  ]),
});
