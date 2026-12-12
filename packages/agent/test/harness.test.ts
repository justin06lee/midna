import { describe, expect, test } from "bun:test";
import { harnessActivity, wrappedMcpCall } from "../src/brain.ts";

// What Google Antigravity (agy acp) streamed in a real midna turn on gemini-4-neon, 2026-12-12.
const antigravityCall = {
  name: "call_mcp_tool",
  title: "MCP Tool goal_save",
  kind: "execute",
  input: { Arguments: { horizon: "quarter", title: "Ship the first version of midna" }, ServerName: "midna", ToolName: "goal_save" },
};
const schemaRead = {
  name: "read_file",
  title: "File ../../.gemini/antigravity-cli/mcp/midna/goal_save.json",
  kind: "read",
  input: { Path: "/Users/someone/.gemini/antigravity-cli/mcp/midna/goal_save.json" },
};

describe("a harness's own tool calls", () => {
  test("an MCP tool behind an ACP agent's wrapper is found by its server and tool", () => {
    expect(wrappedMcpCall(antigravityCall.input)).toEqual({ server: "midna", tool: "goal_save", args: antigravityCall.input.Arguments });
    expect(wrappedMcpCall({ server_name: "kog", tool_name: "get_overview" })).toEqual({ server: "kog", tool: "get_overview" });
    expect(wrappedMcpCall({ command: "ls" })).toBeUndefined();
    expect(wrappedMcpCall({ ServerName: "midna" })).toBeUndefined();
    expect(wrappedMcpCall(undefined)).toBeUndefined();
  });

  test("the working line names midna's tool, not the wrapper, and leaves out Antigravity reading a tool's schema", () => {
    expect(harnessActivity(antigravityCall)).toEqual({ tool: "goal_save" });
    expect(harnessActivity({ ...antigravityCall, input: { ...antigravityCall.input, ServerName: "kog", ToolName: "log_transaction", Arguments: {} } })).toEqual({ tool: "kog log_transaction" });
    expect(harnessActivity(schemaRead)).toBeNull();
    expect(harnessActivity({ name: "read_file", title: "File notes.md", input: { Path: "/home/midna/notes.md" } })).toEqual({ tool: "read_file", detail: "File notes.md" });
    // Claude's and Codex's own names, as before
    expect(harnessActivity({ name: "mcp__midna__remember", input: {} })).toEqual({ tool: "remember" });
    expect(harnessActivity({ name: "kog/get_overview", title: "overview", input: {} })).toEqual({ tool: "kog get_overview", detail: "overview" });
  });
});
