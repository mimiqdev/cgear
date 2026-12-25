import { expect, test } from "nsh/test";

import {
  clearMcpProbeStateForServer,
  formatMcpErrorMessage,
  formatMcpProbeBadgeLabel,
  formatMcpProbeLatency,
  getMcpProbeError,
  type McpProbeUiState,
} from "./mcpServerForm";

test("formats probe badge labels for checking, connected, disabled, and error states", () => {
  expect(formatMcpProbeBadgeLabel(undefined)).toBe(null);
  expect(formatMcpProbeBadgeLabel({ status: "checking" })).toBe("Checking…");
  expect(formatMcpProbeBadgeLabel({ status: "failed", error: "boom" })).toBe("Error");

  const singleTool: McpProbeUiState = {
    status: "done",
    result: {
      serverId: "mcp-1",
      name: "Docs",
      ok: true,
      status: "connected",
      toolCount: 1,
      tools: [{ name: "search", description: "Search docs" }],
      latencyMs: 42,
      error: null,
    },
  };
  expect(formatMcpProbeBadgeLabel(singleTool)).toBe("Connected · 1 tool");
  expect(formatMcpProbeLatency(singleTool)).toBe("42ms");
  expect(getMcpProbeError(singleTool)).toBe(null);

  const multiTool: McpProbeUiState = {
    status: "done",
    result: {
      ...singleTool.result,
      toolCount: 3,
      tools: [{ name: "a" }, { name: "b" }, { name: "c" }],
    },
  };
  expect(formatMcpProbeBadgeLabel(multiTool)).toBe("Connected · 3 tools");

  const disabled: McpProbeUiState = {
    status: "done",
    result: {
      serverId: "mcp-2",
      name: "Off",
      ok: true,
      status: "disabled",
      toolCount: 0,
      tools: [],
      latencyMs: 0,
      error: null,
    },
  };
  expect(formatMcpProbeBadgeLabel(disabled)).toBe("Disabled");
  expect(formatMcpProbeLatency(disabled)).toBe(null);
  expect(getMcpProbeError(disabled)).toBe(null);

  const errored: McpProbeUiState = {
    status: "done",
    result: {
      serverId: "mcp-3",
      name: "Broken",
      ok: false,
      status: "error",
      toolCount: 0,
      tools: [],
      latencyMs: 120,
      error: "connection refused",
    },
  };
  expect(formatMcpProbeBadgeLabel(errored)).toBe("Error");
  expect(formatMcpProbeLatency(errored)).toBe("120ms");
  expect(getMcpProbeError(errored)).toBe("connection refused");
});

test("clears stale probe state for a single server without touching others", () => {
  const initial: Record<string, McpProbeUiState> = {
    "mcp-1": { status: "checking" },
    "mcp-2": { status: "failed", error: "timeout" },
  };
  const cleared = clearMcpProbeStateForServer(initial, "mcp-1");
  expect(cleared["mcp-1"]).toBe(undefined);
  expect(cleared["mcp-2"]).toEqual({ status: "failed", error: "timeout" });
  expect(initial["mcp-1"]).toEqual({ status: "checking" });
});

test("formats permission denied errors for probe action and redacts secrets", () => {
  const formatted = formatMcpErrorMessage(
    { status: 403, message: "Forbidden: token secret-value-9999 rejected" },
    ["secret-value-9999"],
    "probe",
  );
  expect(formatted.permissionDenied).toBe(true);
  expect(formatted.message.includes("access:write")).toBe(true);
  expect(formatted.message.includes("secret-value-9999")).toBe(false);
});
