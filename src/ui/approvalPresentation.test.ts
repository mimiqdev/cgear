import { describe, expect, test } from "nsh/test";

import type { RuntimeRequest } from "../contracts";
import { resolveApprovalPresentation } from "./approvalPresentation";

function makeRequest(overrides: Partial<RuntimeRequest>): RuntimeRequest {
  return {
    id: "req-1",
    threadId: "th-1",
    runId: null,
    kind: "command",
    status: "pending",
    createdAt: "2026-12-29T00:00:00Z",
    resolvedAt: null,
    ...overrides,
  };
}

describe("resolveApprovalPresentation", () => {
  test("deduplicates Antigravity command approval with toolSummary and collapses parameters", () => {
    const cmd = "git status && cargo test --offline -p cgear-server";
    const result = resolveApprovalPresentation(
      makeRequest({
        kind: "command",
        toolName: cmd,
        prompt: cmd,
        input: {
          CommandLine: cmd,
          WaitMsBeforeAsync: 5000,
          toolSummary: "Check git status and run server tests",
        },
      }),
    );

    expect(result.summary).toBe("Check git status and run server tests");
    expect(result.commandText).toBe(cmd);
    expect(result.toolBadge).toBe(null);
    expect(result.contextNote).toBe(null);
    expect(result.reason).toBe(null);
    expect(result.detailsPayload).toContain('"WaitMsBeforeAsync": 5000');
    expect(result.detailsKeyCount).toBe(3);
    expect(result.defaultDetailsOpen).toBe(false);
  });

  test("preserves Codex cwd/network prompt metadata without duplicating the command", () => {
    const result = resolveApprovalPresentation(
      makeRequest({
        kind: "command",
        toolName: "commandExecution",
        prompt: "npm test\ncwd /workspace/app\nnetwork https api.github.com",
        reason: "Verify test suite before creating PR",
        input: {
          command: "npm test",
          cwd: "/workspace/app",
        },
      }),
    );

    expect(result.summary).toBe(null);
    expect(result.commandText).toBe("npm test");
    expect(result.contextNote).toBe("cwd /workspace/app · network https api.github.com");
    expect(result.reason).toBe("Verify test suite before creating PR");
    expect(result.toolBadge).toBe(null);
    expect(result.defaultDetailsOpen).toBe(false);
  });

  test("falls back to prompt when command approval has no input object", () => {
    const result = resolveApprovalPresentation(
      makeRequest({
        kind: "command",
        prompt: "rm -rf dist",
      }),
    );

    expect(result.summary).toBe(null);
    expect(result.commandText).toBe("rm -rf dist");
    expect(result.detailsPayload).toBe(null);
    expect(result.defaultDetailsOpen).toBe(false);
  });

  test("keeps clean MCP tool badge for permission requests while suppressing generic names", () => {
    const mcp = resolveApprovalPresentation(
      makeRequest({
        kind: "permission",
        toolName: "mcp_cgear_delegate_task",
        prompt: "Delegate redesign task to worker",
        input: { role: "UI Engineer", prompt: "Redesign approval card" },
      }),
    );

    expect(mcp.toolBadge).toBe("mcp_cgear_delegate_task");
    expect(mcp.summary).toBe("Delegate redesign task to worker");
    expect(mcp.defaultDetailsOpen).toBe(false);

    const generic = resolveApprovalPresentation(
      makeRequest({
        kind: "file-change",
        toolName: "fileChange",
        prompt: "write /repo/src/ui/ApprovalBar.tsx",
        input: { path: "/repo/src/ui/ApprovalBar.tsx" },
      }),
    );

    expect(generic.toolBadge).toBe(null);
    expect(generic.summary).toBe("write /repo/src/ui/ApprovalBar.tsx");
    expect(generic.commandText).toBe("/repo/src/ui/ApprovalBar.tsx");
    expect(generic.defaultDetailsOpen).toBe(false);
  });

  test("opens parameters by default when raw input is the only available detail", () => {
    const result = resolveApprovalPresentation(
      makeRequest({
        kind: "permission",
        toolName: "custom_tool",
        input: { action: "sync", force: true },
      }),
    );

    expect(result.summary).toBe(null);
    expect(result.commandText).toBe(null);
    expect(result.reason).toBe(null);
    expect(result.toolBadge).toBe("custom_tool");
    expect(result.detailsPayload).toContain('"action": "sync"');
    expect(result.defaultDetailsOpen).toBe(true);
  });

  test("suppresses multiline commands and script paths from toolBadge while keeping full command once", () => {
    const multiline = "set -e\ncargo test --offline -p cgear-core\nnsh check";
    const multiResult = resolveApprovalPresentation(
      makeRequest({
        kind: "command",
        toolName: multiline,
        prompt: multiline,
        input: {
          CommandLine: multiline,
          toolSummary: "Run core tests and NSH type check",
        },
      }),
    );

    expect(multiResult.summary).toBe("Run core tests and NSH type check");
    expect(multiResult.commandText).toBe(multiline);
    expect(multiResult.toolBadge).toBe(null);
    expect(multiResult.defaultDetailsOpen).toBe(false);

    const scriptResult = resolveApprovalPresentation(
      makeRequest({
        kind: "command",
        toolName: "./scripts/restart-server.sh",
        input: {
          CommandLine: "./scripts/restart-server.sh --force",
        },
      }),
    );

    expect(scriptResult.toolBadge).toBe(null);
    expect(scriptResult.commandText).toBe("./scripts/restart-server.sh --force");
  });
});
