import { expect, test } from "nsh/test";

import type { ProviderModelInfo, ThreadShell } from "../contracts";
import type { SavedEnvironment } from "../runtime";
import { EnvironmentStore, RpcHttpError } from "../runtime";
import {
  MAX_HANDOFF_BUNDLE_BYTES,
  buildThreadTreeRows,
  checkpointStatusMeta,
  classifyDiffLines,
  decodeModelValue,
  describeError,
  describePairingError,
  effectiveRuntimeModeCeiling,
  encodeModelValue,
  findModelInfo,
  modelsForInstance,
  formatBytes,
  formatPayload,
  handoffModeLabel,
  handoffStatusMeta,
  isQuestionRequest,
  modelSelectItems,
  parsePairingPayload,
  runtimeModeAllowed,
  shortCommit,
  stripAnsi,
  thinkingLevelsForModel,
  vcsChangeStatusLabel,
  vcsChangeStatusTone,
  vcsEntryRows,
  withThinkingLevel,
  defaultThinkingForModel,
  currentThinkingLevel,
} from "./logic";

const iso = "2026-01-01T10:00:00Z";

function thread(overrides: Partial<ThreadShell> & { id: string; title: string }): ThreadShell {
  return {
    projectId: "p1",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: iso,
    updatedAt: iso,
    archivedAt: null,
    ...overrides,
  };
}

test("thread tree rows nest child delegations and filter search/archived", () => {
  const parent = thread({ id: "t1", title: "Parent" });
  const child = thread({
    id: "t2",
    title: "Child",
    updatedAt: "2026-01-01T10:05:00Z",
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
  });
  const archived = thread({ id: "t3", title: "Archived", archivedAt: iso });
  const other = thread({ id: "t4", title: "Other" });

  const all = buildThreadTreeRows([parent, child, archived, other], "", false);
  expect(all.map((row) => [row.thread.id, row.depth])).toEqual([
    ["t1", 0],
    ["t2", 1],
    ["t4", 0],
  ]);

  const withArchived = buildThreadTreeRows([parent, child, archived, other], "", true);
  expect(withArchived.some((row) => row.thread.id === "t3")).toBe(true);

  const search = buildThreadTreeRows([parent, child, other], "child", false);
  expect(search.map((row) => [row.thread.id, row.depth])).toEqual([
    ["t1", 0],
    ["t2", 1],
  ]);
});

test("model and thinking helpers preserve selections safely", () => {
  const encoded = encodeModelValue("pi", "acme/model-a");
  expect(decodeModelValue(encoded)).toEqual({ instanceId: "pi", model: "acme/model-a" });
  expect(decodeModelValue("not-json")).toBeNull();

  const model: ProviderModelInfo = {
    id: "acme/model-a",
    label: "Model A",
    options: [
      {
        id: "thinking",
        values: ["off", "high", "xhigh"],
        default: "high",
      },
    ],
  };
  expect(thinkingLevelsForModel(model)).toEqual(["off", "high", "xhigh"]);
  expect(defaultThinkingForModel(model)).toBe("high");
  expect(thinkingLevelsForModel({ id: "plain", options: [] })).toEqual([]);
  expect(thinkingLevelsForModel(null)).toBeNull();

  const base = { instanceId: "pi", model: "acme/model-a" };
  expect(currentThinkingLevel(base)).toBe("off");
  const updated = withThinkingLevel(base, "xhigh");
  expect(currentThinkingLevel(updated)).toBe("xhigh");
  expect(
    withThinkingLevel(updated, "high").options?.filter((entry) => entry.id === "thinking").length,
  ).toBe(1);

  const items = modelSelectItems(null, base);
  expect(items.length).toBe(1);
  expect(decodeModelValue(items[0]?.value ?? "")).toEqual(base);
});

test("runtime mode ceiling and status helpers", () => {
  const saved = {
    environmentId: "env-1",
    displayName: "Host",
    host: "127.0.0.1",
    port: 7319,
    useTls: false,
    sessionId: "s1",
    token: "t",
    maxRuntimeMode: "auto",
  } satisfies SavedEnvironment;
  const parent = thread({ id: "t1", title: "Parent", runtimeMode: "auto-accept-edits" });
  const child = thread({
    id: "t2",
    title: "Child",
    runtimeMode: "full-access",
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
  });
  expect(effectiveRuntimeModeCeiling(saved, child, [parent, child])).toBe("auto-accept-edits");
  expect(effectiveRuntimeModeCeiling(saved, parent, [parent])).toBe("auto");
  expect(runtimeModeAllowed("approval-required", "auto")).toBe(true);
  expect(runtimeModeAllowed("full-access", "auto")).toBe(false);
});

test("pairing errors and payloads are explained clearly", () => {
  const inviteError = new RpcHttpError(401, "invite expired", {
    code: "invalid_invite",
    message: "invite expired",
    retryable: false,
  });
  expect(describePairingError(inviteError, "127.0.0.1", "7319", false)).toContain(
    "Pairing was rejected",
  );
  const notFound = new RpcHttpError(404, "not found", null);
  expect(describePairingError(notFound, "10.0.0.2", "7319", true)).toContain(
    "No pairing endpoint",
  );
  expect(describePairingError(new Error("fetch failed"), "10.0.0.2", "7319", false)).toContain(
    "Cannot reach cgear-server",
  );
  expect(describePairingError(new Error("Pairing code is required."), "127.0.0.1", "7319", false)).toBe(
    "Pairing code is required.",
  );
  expect(describeError(new Error("boom"))).toBe("boom");
  expect(formatPayload({ command: "ls" })).toContain('"command": "ls"');
  expect(formatPayload("x".repeat(20_000))).toContain("truncated");
});

test("question request detection covers user-input and structured questions", () => {
  expect(
    isQuestionRequest({
      id: "r1",
      threadId: "t1",
      runId: null,
      kind: "user-input",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(true);
  expect(
    isQuestionRequest({
      id: "r2",
      threadId: "t1",
      runId: null,
      kind: "mcp-elicitation",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(true);
  expect(
    isQuestionRequest({
      id: "r3",
      threadId: "t1",
      runId: null,
      kind: "command",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(false);
});

test("VCS, diff, checkpoint, bundle, and handoff helpers format workspace state", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1536)).toBe("1.5 KiB");
  expect(formatBytes(MAX_HANDOFF_BUNDLE_BYTES)).toBe("50 MiB");
  expect(shortCommit("abcdef1234567890")).toBe("abcdef12");
  expect(shortCommit(undefined)).toBe("—");

  expect(vcsChangeStatusLabel("modified")).toBe("Modified");
  expect(vcsChangeStatusTone("conflicted")).toBe("danger");
  expect(checkpointStatusMeta("captured")).toEqual({ label: "Captured", tone: "success" });
  expect(checkpointStatusMeta("pending")).toEqual({ label: "Pending", tone: "warning" });
  expect(handoffStatusMeta("released")).toEqual({ label: "Released", tone: "warning" });
  expect(handoffModeLabel("conversation-only")).toBe("Conversation only");

  const rows = vcsEntryRows({
    rootPath: "/tmp/p",
    branch: "main",
    headCommit: "abcdef",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: true, upstreamRef: "origin/main", aheadOfDefaultCount: 0,
    ahead: 1,
    behind: 2,
    entries: [
      { path: "a.ts", staged: true, unstaged: true, status: "modified" },
      { path: "b.ts", staged: false, unstaged: true, status: "untracked" },
      { path: "c.ts", staged: true, unstaged: false, status: "added" },
    ],
  });
  expect(rows.map((row) => [row.key, row.staged])).toEqual([
    ["unstaged:a.ts", false],
    ["staged:a.ts", true],
    ["unstaged:b.ts", false],
    ["staged:c.ts", true],
  ]);

  const lines = classifyDiffLines(
    "diff --git a/a.ts b/a.ts\nindex 1..2\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n same\n",
  );
  expect(lines.map((line) => line.kind)).toEqual([
    "meta",
    "meta",
    "meta",
    "meta",
    "hunk",
    "del",
    "add",
    "context",
  ]);

  expect(stripAnsi("\u001b[31mred\u001b[0m normal")).toBe("red normal");
});

test("composer model lookup is scoped to the selected instance and respects empty catalogs", () => {
  const store = new EnvironmentStore("catalog-test");
  store.setModels("one", [{ id: "shared", label: "One" }]);
  store.setModels("two", [{ id: "shared", label: "Two" }]);
  expect(findModelInfo(store, "two", "shared")?.label).toBe("Two");
  store.setModels("two", []);
  expect(findModelInfo(store, "two", "shared")).toBeNull();
  store.setProviders([]);
  expect(modelsForInstance(store, "one")).toEqual([]);
});

test("parsePairingPayload extracts code, serverPublicKey, and endpoint fields from JSON", () => {
  expect(parsePairingPayload("PLAIN-CODE")).toBeNull();
  expect(parsePairingPayload("{not-json")).toBeNull();
  expect(
    parsePairingPayload(
      JSON.stringify({
        code: " INV-123 ",
        serverPublicKey: " KEY-XYZ ",
        host: "192.168.1.10",
        port: 7319,
        useTls: true,
      }),
    ),
  ).toEqual({
    code: "INV-123",
    serverPublicKey: "KEY-XYZ",
    host: "192.168.1.10",
    port: 7319,
    useTls: true,
  });
});
