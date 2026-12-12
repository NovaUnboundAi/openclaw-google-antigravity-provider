import { describe, expect, it } from "vitest";
import { toOpenClawToolCall } from "./agy-tool-calls.js";

// Parameter shapes recorded from agy 1.5.30 stream-json output.
describe("toOpenClawToolCall", () => {
  it.each([
    ["call_mcp_tool", { Arguments: { city: "Paris", count: 2 }, ServerName: "openclaw", ToolName: "lookup_code" }, { name: "mcp__openclaw__lookup_code", args: { city: "Paris", count: 2 } }],
    ["call_mcp_tool", { Arguments: '{"q":"x"}', ServerName: "github", ToolName: "search" }, { name: "mcp__github__search", args: { q: "x" } }],
    ["call_mcp_tool", { ServerName: "openclaw", ToolName: "cron" }, { name: "mcp__openclaw__cron", args: {} }],
    ["run_command", { CommandLine: "ls -la", Cwd: "/w" }, { name: "Bash", args: { command: "ls -la", cwd: "/w" } }],
    ["read_file", { Path: "/w/a.txt" }, { name: "Read", args: { path: "/w/a.txt", file_path: "/w/a.txt" } }],
    ["write_file", { Path: "/w/b.txt" }, { name: "Write", args: { path: "/w/b.txt", file_path: "/w/b.txt" } }],
    ["edit_file", { Path: "/w/b.txt" }, { name: "Edit", args: { path: "/w/b.txt", file_path: "/w/b.txt" } }],
    ["grep_search", { Query: "beta", SearchPath: "/w" }, { name: "grep_search", args: { query: "beta", path: "/w" } }],
    ["read_url_content", { Url: "https://example.com" }, { name: "read_url_content", args: { url: "https://example.com" } }],
    ["something_new", { SomeKey: 1 }, { name: "something_new", args: { someKey: 1 } }],
    // Malformed MCP calls stay visible under agy's own name.
    ["call_mcp_tool", { ToolName: "x" }, { name: "call_mcp_tool", args: { toolName: "x" } }],
    ["run_command", undefined, { name: "Bash" }],
  ])("%s %j", (name, params, expected) => {
    expect(toOpenClawToolCall(name, params)).toEqual(expected);
  });
});
