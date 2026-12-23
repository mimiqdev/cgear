import { expect, test } from "nsh/test";

import type { McpServerConfig } from "../contracts";
import { RpcHttpError } from "../runtime/rpcClient";
import {
  buildMcpCreateRequest,
  buildMcpTransportFromDraft,
  buildMcpUpdateRequest,
  collectSensitiveValuesFromDraft,
  createEmptyMcpDraft,
  createMcpDraftFromServer,
  formatMcpErrorMessage,
  formatMcpTransportMeta,
  formatMcpTransportSummary,
  isMcpDraftDirty,
  isPermissionDeniedError,
  isSensitiveMcpVariableName,
  isValidMcpHttpUrl,
  keepsSavedSecretValue,
  mcpProblemMessage,
  newMcpVariableDraft,
  redactMcpUrlForDisplay,
  redactSensitiveText,
  resetMcpVariableIdCounterForTest,
  shouldApplyMcpAsyncResult,
  takenMcpServerNames,
  validateMcpDraft,
} from "./mcpServerForm";

function makeStdioServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "mcp-stdio-1",
    name: "Local Docs",
    enabled: true,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    transport: {
      type: "stdio",
      command: "npx",
      args: ["--root", "/tmp/my docs", ""],
      env: {
        LOG_LEVEL: "info",
        API_TOKEN: "synth-secret-token-9988",
      },
    },
    ...overrides,
  };
}

function makeHttpServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "mcp-http-1",
    name: "Tracker API",
    enabled: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    transport: {
      type: "http",
      url: "https://tracker.example.test/mcp?api_key=synth-query-secret&mode=read",
      headers: {
        Authorization: "Bearer synth-bearer-secret-42",
        "X-Region": "local",
      },
    },
    ...overrides,
  };
}

test("masks saved secrets on edit load, preserves them when empty, and moves on rename", () => {
  resetMcpVariableIdCounterForTest();
  const server = makeStdioServer();
  const draft = createMcpDraftFromServer(server);

  const apiToken = draft.envVariables.find((item) => item.name === "API_TOKEN")!;
  const logLevel = draft.envVariables.find((item) => item.name === "LOG_LEVEL")!;
  expect(apiToken.sensitive).toBe(true);
  expect(apiToken.value).toBe("");
  expect(apiToken.savedValue).toBe("synth-secret-token-9988");
  expect(keepsSavedSecretValue(apiToken)).toBe(true);

  expect(logLevel.sensitive).toBe(false);
  expect(logLevel.value).toBe("info");
  expect(keepsSavedSecretValue(logLevel)).toBe(false);

  // Unchanged draft preserves saved secret and exact args (including trailing empty arg).
  expect(isMcpDraftDirty(draft, { kind: "edit", server })).toBe(false);
  const unchanged = buildMcpUpdateRequest(draft);
  expect(unchanged.transport).toEqual(server.transport);

  // Renaming a saved secret without retyping moves its value to the new key.
  const renamed = {
    ...draft,
    envVariables: draft.envVariables.map((item) =>
      item.id === apiToken.id ? { ...item, name: "DOCS_API_KEY" } : item,
    ),
  };
  expect(isMcpDraftDirty(renamed, { kind: "edit", server })).toBe(true);
  const movedTransport = buildMcpTransportFromDraft(renamed);
  expect(movedTransport.type).toBe("stdio");
  if (movedTransport.type === "stdio") {
    expect(movedTransport.env["DOCS_API_KEY"]).toBe("synth-secret-token-9988");
    expect(movedTransport.env["API_TOKEN"]).toBeUndefined();
  }

  // Typing a new value replaces the saved secret.
  const replaced = {
    ...draft,
    envVariables: draft.envVariables.map((item) =>
      item.id === apiToken.id ? { ...item, value: "synth-new-token-77" } : item,
    ),
  };
  expect(keepsSavedSecretValue(replaced.envVariables.find((i) => i.id === apiToken.id)!)).toBe(
    false,
  );
  const replacedTransport = buildMcpTransportFromDraft(replaced);
  if (replacedTransport.type === "stdio") {
    expect(replacedTransport.env["API_TOKEN"]).toBe("synth-new-token-77");
  }
});

test("preserves exact stdio args until edited and splits edited lines one per arg", () => {
  const server = makeStdioServer({
    transport: {
      type: "stdio",
      command: "node",
      args: ["--label", "", "two\nlines"],
      env: {},
    },
  });
  const draft = createMcpDraftFromServer(server);
  const untouched = buildMcpTransportFromDraft(draft);
  if (untouched.type === "stdio") {
    expect(untouched.args).toEqual(["--label", "", "two\nlines"]);
  }

  const edited = buildMcpTransportFromDraft({
    ...draft,
    args: "--root\n/path with spaces\n\n--readonly",
  });
  if (edited.type === "stdio") {
    expect(edited.args).toEqual(["--root", "/path with spaces", "--readonly"]);
  }
});

test("validates name, command, URL, env-var references, duplicate keys and secret values", () => {
  resetMcpVariableIdCounterForTest();
  const existing = [makeStdioServer(), makeHttpServer()];
  const takenForAdd = takenMcpServerNames(existing);
  const takenForEditSelf = takenMcpServerNames(existing, "mcp-stdio-1");

  expect(takenForAdd.has("local docs")).toBe(true);
  expect(takenForEditSelf.has("local docs")).toBe(false);

  // Empty add draft reports name + command.
  const emptyProblems = validateMcpDraft(createEmptyMcpDraft("stdio"), takenForAdd);
  expect(emptyProblems.map((p) => `${p.field}:${p.reason}`)).toEqual([
    "name:missing",
    "command:missing",
  ]);

  // Duplicate server name (case-insensitive).
  const dupProblems = validateMcpDraft(
    { ...createEmptyMcpDraft("stdio"), name: "  LOCAL DOCS  ", command: "npx" },
    takenForAdd,
  );
  expect(dupProblems[0]).toEqual({ field: "name", reason: "taken" });
  expect(mcpProblemMessage(dupProblems[0]!)).toContain("already exists");

  // Control characters rejected.
  const ctrlProblems = validateMcpDraft(
    { ...createEmptyMcpDraft("stdio"), name: "bad\nname", command: "npx\x00" },
    new Set(),
  );
  expect(ctrlProblems.map((p) => `${p.field}:${p.reason}`)).toEqual([
    "name:invalid",
    "command:invalid",
  ]);

  // HTTP URL validation supports ${NAME} references and rejects bad schemes.
  expect(isValidMcpHttpUrl("${MCP_URL:-https://tracker.example.test/mcp}")).toBe(true);
  expect(isValidMcpHttpUrl("https://mcp.${DOMAIN}:${PORT}/mcp")).toBe(true);
  expect(isValidMcpHttpUrl("https://mcp.1${DOMAIN}:8${PORT}/mcp")).toBe(true);
  expect(isValidMcpHttpUrl("ftp://tracker.example.test/mcp")).toBe(false);
  expect(isValidMcpHttpUrl("tracker.example.test/mcp")).toBe(false);

  // Env vars: case-sensitive dedupe, no spaces/=/:/empty secret.
  const envRow1 = { ...newMcpVariableDraft(true), name: "API KEY", value: "x" };
  const envRow2 = { ...newMcpVariableDraft(true), name: "TOKEN", value: "" };
  const envRow3 = { ...newMcpVariableDraft(false), name: "mode", value: "a" };
  const envRow4 = { ...newMcpVariableDraft(false), name: "MODE", value: "b" };
  const envRow5 = { ...newMcpVariableDraft(false), name: "mode", value: "c" };
  const envProblems = validateMcpDraft(
    {
      ...createEmptyMcpDraft("stdio"),
      name: "env-check",
      command: "npx",
      envVariables: [envRow1, envRow2, envRow3, envRow4, envRow5],
    },
    new Set(),
  );
  expect(envProblems).toEqual([
    { field: "variable", kind: "stdio", id: envRow1.id, reason: "name" },
    { field: "variable", kind: "stdio", id: envRow2.id, reason: "value" },
    { field: "variable", kind: "stdio", id: envRow5.id, reason: "duplicate" },
  ]);

  // HTTP headers: case-insensitive dedupe.
  const h1 = { ...newMcpVariableDraft(true), name: "Authorization", value: "Bearer synth-1" };
  const h2 = { ...newMcpVariableDraft(true), name: "authorization", value: "Bearer synth-2" };
  const headerProblems = validateMcpDraft(
    {
      ...createEmptyMcpDraft("http"),
      name: "header-check",
      url: "https://example.test/mcp",
      headerVariables: [h1, h2],
    },
    new Set(),
  );
  expect(headerProblems).toEqual([
    { field: "variable", kind: "http", id: h2.id, reason: "duplicate" },
  ]);
});

test("switching transport keeps separate drafts and never leaks stdio env into http headers", () => {
  resetMcpVariableIdCounterForTest();
  const base = createMcpDraftFromServer(makeStdioServer());
  const switched = {
    ...base,
    kind: "http" as const,
    url: "https://switched.example.test/mcp",
    headerVariables: [{ ...newMcpVariableDraft(false), name: "X-Mode", value: "http" }],
  };
  const req = buildMcpCreateRequest(switched);
  expect(req.enabled).toBe(true);
  expect(req.transport).toEqual({
    type: "http",
    url: "https://switched.example.test/mcp",
    headers: { "X-Mode": "http" },
  });
});

test("redacts sensitive URL query parameters, summaries, metadata, and error text", () => {
  const httpServer = makeHttpServer();
  expect(isSensitiveMcpVariableName("http", "Authorization")).toBe(true);
  expect(isSensitiveMcpVariableName("http", "X-Region")).toBe(false);
  expect(isSensitiveMcpVariableName("stdio", "API_TOKEN")).toBe(true);
  expect(isSensitiveMcpVariableName("stdio", "LOG_LEVEL")).toBe(false);

  expect(redactMcpUrlForDisplay("https://example.test/mcp?api_key=synth-123&mode=ro#top")).toBe(
    "https://example.test/mcp?api_key=•••&mode=ro#top",
  );
  expect(formatMcpTransportSummary(httpServer.transport)).toBe(
    "https://tracker.example.test/mcp?api_key=•••&mode=read",
  );
  expect(formatMcpTransportMeta(httpServer.transport)).toBe("2 headers (1 secret)");
  expect(formatMcpTransportMeta(makeStdioServer().transport)).toBe("2 env vars (1 secret)");

  const draft = createMcpDraftFromServer(httpServer);
  const secrets = collectSensitiveValuesFromDraft(draft);
  expect(secrets).toContain("Bearer synth-bearer-secret-42");
  expect(
    redactSensitiveText("rejected Bearer synth-bearer-secret-42 upstream", secrets),
  ).toBe("rejected ••• upstream");
});

test("classifies permission errors and guards stale async results across env switches", () => {
  const http403 = new RpcHttpError(403, "Missing access:write scope", {
    code: "insufficient_scope",
    message: "Missing access:write scope",
    retryable: false,
  });
  expect(isPermissionDeniedError(http403)).toBe(true);
  const formatted = formatMcpErrorMessage(http403, ["synth-secret-abc"], "update");
  expect(formatted.permissionDenied).toBe(true);
  expect(formatted.message).toContain("access:write");

  const leakedErr = new Error("upstream echoed synth-secret-abc");
  const nonAuth = formatMcpErrorMessage(leakedErr, ["synth-secret-abc"], "create");
  expect(nonAuth.permissionDenied).toBe(false);
  expect(nonAuth.message).toBe("upstream echoed •••");

  expect(shouldApplyMcpAsyncResult("env-a", "env-a", 3, 3)).toBe(true);
  expect(shouldApplyMcpAsyncResult("env-a", "env-b", 3, 3)).toBe(false);
  expect(shouldApplyMcpAsyncResult("env-a", "env-a", 2, 3)).toBe(false);
  expect(shouldApplyMcpAsyncResult("env-a", null, 3, 3)).toBe(false);
});
