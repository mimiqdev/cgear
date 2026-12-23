import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import type {
  AuthorizedSessionInfo,
  CheckpointRecord,
  CreateInviteResponse,
  EnvironmentDescriptor,
  FileContent,
  FileEntry,
  FileSearchMatch,
  FileWriteResult,
  GitBranchesSnapshot,
  GitCommitResult,
  GitFilePatch,
  GitStatusSnapshot,
  McpServerConfig,
  PeerLinkRecord,
  ProjectShell,
  ProviderInstanceDescriptor,
  ScheduledTaskRecord,
  ServerSettings,
  TerminalSessionInfo,
  ThreadDetail,
  ThreadHandoffRecord,
  ThreadItemsPage,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore, peerThreadKey } from "./environmentStore";
import {
  browseFilesystem,
  checkoutVcsBranch,
  createMcpServer,
  createPairingInvite,
  createProjectFromThread,
  createScheduledTask,
  deleteMcpServer,
  deleteScheduledTask,
  discardVcsFile,
  ensureScratchProject,
  fetchAuthorizedSessions,
  fetchCheckpointTurnDiff,
  fetchMcpServers,
  fetchProjectScripts,
  fetchScheduledTasks,
  fetchServerSettings,
  fetchThreadItemsPage,
  fetchVcsBranches,
  refreshProviderDescriptor,
  revokeAuthorizedSession,
  runScheduledTaskNow,
  searchFileEntries,
  searchRemoteFiles,
  searchThreads,
  updateMcpServer,
  updateScheduledTask,
  updateServerSettings,
} from "./rpcClient";
import { EnvironmentSupervisor, retryDelayMs, RETRY_MAX_DELAY_MS } from "./supervisor";
import {
  clearDraftsForEnvironment,
  clearEnvironmentStorage,
  getDraft,
  loadDrafts,
  loadLastModelForProject,
  loadLastRuntimeMode,
  loadLastSelection,
  loadRecentModels,
  loadSavedEnvironments,
  loadTheme,
  recordRecentModel,
  removeEnvironment,
  saveEnvironment,
  saveLastModelForProject,
  saveLastRuntimeMode,
  saveLastSelection,
  saveTheme,
  setDraft,
  type SavedEnvironment,
} from "./storage";

const project: ProjectShell = {
  id: "p1",
  title: "Project",
  workspaceRoot: "/tmp/p1",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, projectId = "p1"): ThreadShell {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 0,
  };
}

function makeProviderDescriptor(
  instanceId = "pi",
  modelId = "default",
): ProviderInstanceDescriptor {
  return {
    instanceId,
    driver: "pi",
    displayName: "Pi",
    enabled: true,
    status: { type: "ready" },
    capabilities: {
      sessions: {
        supportsModelSwitchInSession: true,
        supportsRuntimeModeSwitchInSession: true,
        canResumeAfterRestart: true,
      },
      turns: {
        supportsInterrupt: true,
        supportsActiveSteering: true,
        supportsQueuedMessages: true,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
      },
      streaming: {
        streamsAssistantText: true,
        streamsReasoning: true,
        streamsToolOutput: true,
      },
      tools: {
        emitsToolStarted: true,
        emitsToolCompleted: true,
        supportsMcpTools: true,
      },
      approvals: {
        supportsCommandApproval: true,
        supportsFileChangeApproval: true,
        supportsStructuredQuestions: true,
      },
      runtimePolicyEnforcement: "native",
    },
    models: [{ id: modelId, label: modelId, isDefault: true }],
  };
}

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-1",
  name: "Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:8080",
  requiresPairing: true,
  providers: [],
};

const savedEnv: SavedEnvironment = {
  environmentId: "env-1",
  displayName: "Host",
  host: "127.0.0.1",
  port: 8080,
  useTls: false,
  sessionId: "sess-1",
  token: "tok-1",
  maxRuntimeMode: "full-access",
};

test("shell snapshot and deltas dedupe by seq", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [t1] });
  expect(store.shellSeq()).toBe(10);
  expect(store.projects().length).toBe(1);
  expect(store.threads().length).toBe(1);

  const t2 = makeThread("t2");
  store.applyShellMessage({ type: "threadUpserted", seq: 11, thread: t2 });
  expect(store.shellSeq()).toBe(11);
  expect(store.threads().length).toBe(2);

  // Duplicate seq is ignored.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 11,
    thread: { ...t2, title: "stale" },
  });
  expect(store.threads()[1]?.title).toBe("Thread t2");

  store.applyShellMessage({ type: "threadRemoved", seq: 12, threadId: "t1" });
  expect(store.threads().length).toBe(1);
  expect(store.shellSeq()).toBe(12);

  // Stale snapshot is ignored.
  store.applyShellMessage({ type: "snapshot", seq: 5, projects: [], threads: [] });
  expect(store.projects().length).toBe(1);
  expect(store.shellSeq()).toBe(12);
});

test("thread stream applies snapshot and streaming text deltas", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t1),
  });
  expect(store.getThreadSeq("t1")).toBe(5);
  expect(store.activeThreadDetail()?.thread.id).toBe("t1");

  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 6,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "Hel",
    isReasoning: false,
  });
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 7,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "lo",
    isReasoning: false,
  });
  const detail = store.activeThreadDetail();
  expect(detail?.items.length).toBe(1);
  const item = detail?.items[0];
  expect(item?.type).toBe("assistant_message");
  if (item?.type === "assistant_message") {
    expect(item.text).toBe("Hello");
    expect(item.streaming).toBe(true);
  }

  // Ephemeral text deltas share the latest persisted seq and must append.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 7,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "!",
    isReasoning: false,
  });
  // Stale delta seq (< currentSeq) is still ignored.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 6,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "stale",
    isReasoning: false,
  });
  if (store.activeThreadDetail()?.items[0]?.type === "assistant_message") {
    expect((store.activeThreadDetail()?.items[0] as { text: string }).text).toBe("Hello!");
  }

  // Stale snapshot for this thread ignored.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 4,
    detail: makeDetail(t1),
  });
  expect(store.getThreadSeq("t1")).toBe(7);
  expect(store.activeThreadDetail()?.items.length).toBe(1);
});

test("late events for an old thread do not overwrite the newly selected thread", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const t2 = makeThread("t2");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1, t2] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", { type: "snapshot", seq: 1, detail: makeDetail(t1) });

  store.setActiveThread("t2");
  store.applyThreadMessage("t2", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(t2),
  });
  expect(store.activeThreadDetail()?.thread.id).toBe("t2");

  // A late snapshot from t1 arrives after t2 was selected.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 9,
    detail: makeDetail({ ...t1, title: "Late t1" }),
  });
  expect(store.activeThreadDetail()?.thread.id).toBe("t2");
  expect(store.getThreadDetail("t1")?.thread.title).toBe("Late t1");
});

test("storage persists environments, selection, and per-environment drafts", async () => {
  await Storage.clear();
  await saveEnvironment(savedEnv);
  expect((await loadSavedEnvironments()).length).toBe(1);

  await saveLastSelection({ environmentId: "env-1", projectId: "p1", threadId: "t1" });
  const selection = await loadLastSelection();
  expect(selection.environmentId).toBe("env-1");
  expect(selection.projectId).toBe("p1");
  expect(selection.threadId).toBe("t1");

  await setDraft("env-1", "t1", "unsent");
  await setDraft("env-1", "t2", "another");
  await setDraft("env-2", "t1", "other env");
  expect(await getDraft("env-1", "t1")).toBe("unsent");
  expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBe("another");

  await clearDraftsForEnvironment("env-1");
  expect(await getDraft("env-1", "t1")).toBe("");
  expect(await getDraft("env-2", "t1")).toBe("other env");

  await removeEnvironment("env-1");
  expect((await loadSavedEnvironments()).length).toBe(0);
  expect((await loadLastSelection()).environmentId).toBeNull();
  expect(await getDraft("env-1", "t2")).toBe("");
});

test("retry delay ladder is jittered and capped", () => {
  expect(retryDelayMs(0, 0)).toBe(500);
  expect(retryDelayMs(0, 1)).toBe(1000);
  expect(retryDelayMs(1, 0)).toBe(1000);
  expect(retryDelayMs(20, 1)).toBe(RETRY_MAX_DELAY_MS);
  expect(retryDelayMs(20, 0)).toBe(RETRY_MAX_DELAY_MS / 2);
  expect(typeof AbortSignal.timeout).toBe("function");
});

test("supervisor enters auth_error on 401 ticket without retrying", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ code: "unauthorized", message: "Device revoked", retryable: false }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-auth");
    store.sessionScopes.set(["access:write"]);
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-auth",
      target: { host: "127.0.0.1", port: 1, useTls: false },
      token: "bad-token",
      store,
    });
    supervisor.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Device revoked");
    expect(store.sessionScopes()).toEqual([]);
    expect(calls).toBe(1);
    supervisor.retryNow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(1);
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supervisor retries a transient failure then stops on auth failure", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "internal", message: "boom", retryable: true }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ code: "forbidden", message: "Revoked", retryable: false }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-retry");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-retry",
      target: { host: "127.0.0.1", port: 1, useTls: false },
      token: "tok",
      store,
    });
    const startedAt = performance.now();
    supervisor.start();
    expect(store.connectionState()).toBe("connecting");
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const elapsed = performance.now() - startedAt;
    expect(calls).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Revoked");
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry pairs, dispatches with generated commandId, and forgets", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : JSON.parse(rawBody);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    if (url.endsWith("/api/pairing/exchange")) {
      return new Response(
        JSON.stringify({
          sessionId: "sess-1",
          accessToken: "tok-1",
          environment: envDescriptor,
          scopes: ["orchestration:read", "orchestration:operate"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      return new Response(
        JSON.stringify({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: "p1",
          commandType: command.type,
          acceptedAt: "2026-01-01T00:00:00Z",
          resultSequence: 1,
          status: "accepted",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    expect(saved.environmentId).toBe("env-1");
    expect(registry.environments().length).toBe(1);
    expect(registry.activeEnvironmentId()).toBe("env-1");

    const receipt = await registry.dispatchCommand("env-1", {
      type: "projectCreate",
      projectId: "p2",
      title: "New",
      workspaceRoot: "/tmp/p2",
    });
    expect(receipt.status).toBe("accepted");
    const dispatchRequest = requests.find((request) => request.url.endsWith("/api/rpc/dispatch"));
    expect(dispatchRequest?.auth).toBe("Bearer tok-1");
    const dispatchedBody = dispatchRequest?.body as { commandId?: string } | undefined;
    expect(typeof dispatchedBody?.commandId).toBe("string");
    expect((dispatchedBody?.commandId ?? "").length).toBeGreaterThan(10);
    expect(receipt.commandId).toBe(dispatchedBody?.commandId);

    await registry.setDraft("env-1", "t1", "draft text");
    expect(registry.getDraft("env-1", "t1")).toBe("draft text");
    await registry.forgetEnvironment("env-1");
    expect(registry.environments().length).toBe(0);
    expect(registry.activeEnvironmentId()).toBeNull();
    expect(registry.getDraft("env-1", "t1")).toBe("");
    expect((await loadSavedEnvironments()).length).toBe(0);
    expect((await loadDrafts())[JSON.stringify(["env-1", "t1"])]).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("peer thread messages reuse the detail reducer and stay isolated per link", () => {
  const store = new EnvironmentStore("env-1");
  const remote = makeThread("remote-1", "remote-project");

  store.applyPeerThreadMessage("link-a", remote.id, {
    type: "snapshot",
    seq: 4,
    detail: makeDetail(remote),
  });
  store.applyPeerThreadMessage("link-a", remote.id, {
    type: "textDelta",
    seq: 4,
    threadId: remote.id,
    runId: "r1",
    itemId: "i1",
    delta: "Hi ",
    isReasoning: false,
  });
  store.applyPeerThreadMessage("link-a", remote.id, {
    type: "textDelta",
    seq: 5,
    threadId: remote.id,
    runId: "r1",
    itemId: "i1",
    delta: "there",
    isReasoning: false,
  });

  const key = peerThreadKey("link-a", remote.id);
  const detail = store.peerThreadDetails()[key];
  expect(store.getPeerThreadSeq("link-a", remote.id)).toBe(5);
  expect(detail?.items.length).toBe(1);
  const item = detail?.items[0];
  if (item?.type === "assistant_message") {
    expect(item.text).toBe("Hi there");
  }
  // Local thread cache is untouched by remote peer streams.
  expect(store.getThreadDetail(remote.id)).toBeNull();

  // Same remote thread id under another link keeps its own cache entry.
  store.applyPeerThreadMessage("link-b", remote.id, {
    type: "snapshot",
    seq: 1,
    detail: makeDetail({ ...remote, title: "Remote B" }),
  });
  expect(store.getPeerThreadDetail("link-b", remote.id)?.thread.title).toBe("Remote B");
  expect(store.getPeerThreadDetail("link-a", remote.id)?.thread.title).toBe("Thread remote-1");

  // Stale events are ignored, while threadUpdated reuses the same reducer.
  store.applyPeerThreadMessage("link-a", remote.id, {
    type: "textDelta",
    seq: 3,
    threadId: remote.id,
    runId: "r1",
    itemId: "i1",
    delta: "stale",
    isReasoning: false,
  });
  store.applyPeerThreadMessage("link-a", remote.id, {
    type: "threadUpdated",
    seq: 6,
    thread: { ...remote, title: "Updated remote" },
  });
  const updated = store.getPeerThreadDetail("link-a", remote.id);
  expect(updated?.thread.title).toBe("Updated remote");
  expect(store.getPeerThreadSeq("link-a", remote.id)).toBe(6);
  if (updated?.items[0]?.type === "assistant_message") {
    expect(updated.items[0].text).toBe("Hi there");
  }

  // Removing a link prunes its cached remote threads.
  store.upsertPeerLink({
    id: "link-a",
    peerEnvironmentId: "env-remote",
    peerName: "Remote",
    peerBaseUrl: "http://127.0.0.1:9000",
    maxRuntimeMode: "auto",
    accessTokenHint: "abc…",
    createdAt: "2026-01-01T00:00:00Z",
  });
  expect(store.getPeerLink("link-a")?.peerName).toBe("Remote");
  store.removePeerLink("link-a");
  expect(store.getPeerLink("link-a")).toBeNull();
  expect(store.getPeerThreadDetail("link-a", remote.id)).toBeNull();
  expect(store.getPeerThreadDetail("link-b", remote.id)?.thread.title).toBe("Remote B");
});

test("terminal output accumulates into buffers and records exit codes", () => {
  const store = new EnvironmentStore("env-1");
  store.applyTerminalOutput({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", data: "hel", sequence: 3, replace: true });
  store.applyTerminalOutput({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", data: "lo", sequence: 5, replace: false });
  store.applyTerminalOutput({ type: "terminalOutput", terminalId: "term-2", sessionGeneration: "term-2", data: "other", sequence: 5, replace: true });

  const buffers = store.terminalBuffers();
  expect(buffers["term-1"]?.output).toBe("hello");
  expect(buffers["term-1"]?.chunks).toEqual(["hel", "lo"]);
  expect(buffers["term-1"]?.exitCode).toBeNull();
  expect(buffers["term-1"]?.exited).toBe(false);
  expect(store.getTerminalBuffer("term-1")?.output).toBe("hello");

  store.applyTerminalExit("term-1", 0);
  expect(store.getTerminalBuffer("term-1")?.exitCode).toBe(0);
  expect(store.getTerminalBuffer("term-1")?.exited).toBe(true);
  expect(store.getTerminalBuffer("term-1")?.output).toBe("hello");
  expect(store.getTerminalBuffer("term-2")?.output).toBe("other");
  expect(store.getTerminalBuffer("term-2")?.exitCode).toBeNull();

  store.clearTerminalBuffer("term-1");
  expect(store.getTerminalBuffer("term-1")).toBeNull();
  expect(store.getTerminalBuffer("term-2")?.output).toBe("other");
});

test("registry exposes VCS, files, terminals, peers, and handoff endpoints", async () => {
  await Storage.clear();
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const vcsStatus: GitStatusSnapshot = {
    rootPath: "/tmp/p1",
    branch: "main",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
    ahead: 0,
    behind: 0,
    entries: [{ path: "a.ts", staged: false, unstaged: true, status: "modified" }],
  };
  const vcsBranches: GitBranchesSnapshot = {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "main",
    branches: [
      { name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/main", headSha: "abc123" },
      { name: "feature", current: false, isDefault: false, worktreePath: null, upstreamRef: "origin/feature" },
    ],
  };
  const diff: GitFilePatch = {
    path: "a.ts",
    staged: true,
    patch: "@@ -1 +1 @@",
    truncated: false,
    binary: false,
  };
  const commitResult: GitCommitResult = { commitSha: "abc123", summary: "1 file changed" };
  const checkpoints: CheckpointRecord[] = [
    {
      id: "cp1",
      threadId: "t1",
      runId: "run-1",
      gitRef: "refs/mmq/cp1",
      status: "captured",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];
  const fileEntry: FileEntry = { path: "a.ts", name: "a.ts", isDir: false, sizeBytes: 2 };
  const fileContent: FileContent = {
    exists: true,
    path: "a.ts",
    content: "hi",
    sha256: "abc123",
    sizeBytes: 2,
    binary: false,
    truncated: false,
  };
  const writeResult: FileWriteResult = { path: "a.ts", sha256: "def456", missing: false, conflict: false };
  const searchMatch: FileSearchMatch = { path: "a.ts", line: 1, preview: "hi" };
  const terminalInfo: TerminalSessionInfo = {
    id: "term-1",
    threadId: "t1",
    cwd: "/tmp/p1",
    shell: "/bin/sh",
    cols: 80,
    rows: 24,
    running: true,
    createdAt: "2026-01-01T00:00:00Z",
  };
  const peerLink: PeerLinkRecord = {
    id: "link-1",
    peerEnvironmentId: "env-2",
    peerName: "Peer",
    peerBaseUrl: "http://127.0.0.1:9000",
    maxRuntimeMode: "auto",
    accessTokenHint: "tok…",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const preview = {
    source: { rootPath: "/tmp/p1", unpushedCommits: 0, dirtyFiles: ["a.ts"] },
    targetEnvironmentId: "env-2",
    targetProjects: [project],
  };
  const handoff: ThreadHandoffRecord = {
    id: "handoff-1",
    threadId: "t1",
    mode: "with-workspace",
    status: "offered",
    sourceEnvironmentId: "env-1",
    targetEnvironmentId: "env-2",
    targetProjectId: "p1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    requests.push({
      url,
      method,
      auth: headers.Authorization ?? null,
      body: rawBody === "" ? null : JSON.parse(rawBody),
    });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/vcs/status")) return json(vcsStatus);
    if (url.includes("/vcs/diff")) return json(diff);
    if (url.endsWith("/vcs/stage") || url.endsWith("/vcs/unstage")) return json(vcsStatus);
    if (url.endsWith("/vcs/discard")) return json(vcsStatus);
    if (url.endsWith("/vcs/branches")) return json(vcsBranches);
    if (url.endsWith("/vcs/checkout")) return json(vcsStatus);
    if (url.endsWith("/vcs/commit")) return json(commitResult);
    if (url.includes("/checkpoints") && url.endsWith("/rollback")) return json({ ok: true });
    if (url.endsWith("/checkpoints")) return json(checkpoints);
    if (url.includes("/files/read")) return json(fileContent);
    if (url.includes("/files/search")) return json({ matches: [searchMatch], truncated: false });
    if (url.endsWith("/files/write")) return json(writeResult);
    if (url.includes("/files?")) return json([fileEntry]);
    if (url.endsWith("/terminals") && method === "GET") return json([terminalInfo]);
    if (url.endsWith("/terminals") && method === "POST") return json(terminalInfo);
    if (url.includes("/terminals/term-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/peer-links") && method === "GET") return json([peerLink]);
    if (url.endsWith("/api/peer-links/pair")) return json(peerLink);
    if (url.includes("/api/peer-links/link-1") && method === "DELETE") {
      return json({ ok: true, removed: true, endedThere: false, remoteStatus: "unreachable" });
    }
    if (url.endsWith("/handoff/preview")) return json(preview);
    if (url.endsWith("/handoff/start")) return json(handoff);
    if (url.endsWith("/handoff/cancel")) return json(handoff);
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const lastRequest = () => requests[requests.length - 1];

    const status = await registry.fetchVcsStatus("env-1", "t 1");
    expect(status.branch).toBe("main");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t%201/vcs/status");
    expect(lastRequest()?.method).toBe("GET");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");

    const patch = await registry.fetchVcsDiff("env-1", "t1", "src/a b.ts", true);
    expect(patch.path).toBe("a.ts");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?path=src%2Fa%20b.ts&staged=true",
    );

    await registry.stageFile("env-1", "t1", "a.ts");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/stage");
    expect(lastRequest()?.body).toEqual({ path: "a.ts" });

    await registry.unstageFile("env-1", "t1", "a.ts");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/unstage");
    expect(lastRequest()?.body).toEqual({ path: "a.ts" });

    const discarded = await registry.discardVcsFile("env-1", "t 1", "src/a b.ts");
    expect(discarded.rootPath).toBe("/tmp/p1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t%201/vcs/discard");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");
    expect(lastRequest()?.body).toEqual({ path: "src/a b.ts" });

    const branches = await registry.listVcsBranches("env-1", "t1");
    expect(branches.current).toBe("main");
    expect(branches.branches.length).toBe(2);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/branches");
    expect(lastRequest()?.method).toBe("GET");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");

    const checkedOut = await registry.checkoutVcsBranch("env-1", "t1", "feature");
    expect(checkedOut.branch).toBe("main");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/checkout");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ branch: "feature", create: false });

    await registry.checkoutVcsBranch("env-1", "t1", "new-branch", true);
    expect(lastRequest()?.body).toEqual({ branch: "new-branch", create: true });

    const commit = await registry.commitChanges("env-1", "t1", "fix: thing");
    expect(commit.commitSha).toBe("abc123");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/commit");
    expect(lastRequest()?.body).toEqual({ message: "fix: thing" });

    const cpList = await registry.fetchCheckpoints("env-1", "t1");
    expect(cpList.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/checkpoints");

    const rolled = await registry.rollbackCheckpoint("env-1", "t1", "run-1");
    expect(rolled.ok).toBe(true);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/run-1/rollback",
    );
    expect(lastRequest()?.method).toBe("POST");

    const entries = await registry.listFiles("env-1", "t1", "src");
    expect(entries.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/files?dir=src");

    const content = await registry.readFile("env-1", "t1", "src/a.ts");
    expect(content.content).toBe("hi");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/read?path=src%2Fa.ts",
    );

    expect(content.exists).toBe(true);
    await registry.readFile("env-1", "t1", "src/plan.md", undefined, { allowMissing: true });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/read?path=src%2Fplan.md&allowMissing=true",
    );

    const written = await registry.writeFile("env-1", "t1", {
      path: "a.ts",
      content: "hi",
      ifRevisions: ["abc123", "def456"],
    });
    expect(written.sha256).toBe("def456");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/files/write");
    expect(lastRequest()?.body).toEqual({
      path: "a.ts",
      content: "hi",
      ifRevisions: ["abc123", "def456"],
    });

    const searchResult = await registry.searchFiles("env-1", "t1", "needle &");
    expect(searchResult.matches[0]?.line).toBe(1);
    expect(searchResult.truncated).toBe(false);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=needle%20%26",
    );

    const terminal = await registry.createTerminal("env-1", "t1", { cols: 80, rows: 24 });
    expect(terminal.id).toBe("term-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/terminals");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ cols: 80, rows: 24 });

    const terminals = await registry.listTerminals("env-1", "t1");
    expect(terminals.length).toBe(1);
    expect(lastRequest()?.method).toBe("GET");

    const deleted = await registry.deleteTerminal("env-1", "t1", "term-1");
    expect(deleted.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/terminals/term-1?sessionGeneration=term-1");
    expect(lastRequest()?.method).toBe("DELETE");

    const links = await registry.refreshPeerLinks("env-1");
    expect(links.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links");
    expect(registry.getStore("env-1")?.peerLinks().length).toBe(1);

    const paired = await registry.pairPeerLink("env-1", {
      host: "127.0.0.2",
      port: 9000,
      code: "pair-code",
      label: "Peer",
      maxRuntimeMode: "auto",
    });
    expect(paired.id).toBe("link-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links/pair");
    expect(lastRequest()?.body).toEqual({
      host: "127.0.0.2",
      port: 9000,
      code: "pair-code",
      label: "Peer",
      maxRuntimeMode: "auto",
    });
    expect(registry.getStore("env-1")?.getPeerLink("link-1")?.id).toBe("link-1");

    const revoked = await registry.revokePeerLink("env-1", "link-1");
    expect(revoked.ok).toBe(true);
    expect(revoked.endedThere).toBe(false);
    expect(revoked.remoteStatus).toBe("unreachable");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links/link-1");
    expect(lastRequest()?.method).toBe("DELETE");
    expect(registry.getStore("env-1")?.peerLinks().length).toBe(0);

    const handoffPreview = await registry.previewHandoff("env-1", "t1", {
      linkId: "link-1",
      targetProjectId: "p1",
    });
    expect(handoffPreview.targetEnvironmentId).toBe("env-2");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/preview");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ linkId: "link-1", targetProjectId: "p1" });

    const started = await registry.startHandoff("env-1", "t1", {
      linkId: "link-1",
      targetProjectId: "p1",
      mode: "with-workspace",
    });
    expect(started.status).toBe("offered");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/start");
    expect(lastRequest()?.body).toEqual({
      linkId: "link-1",
      targetProjectId: "p1",
      mode: "with-workspace",
    });

    const cancelled = await registry.cancelHandoff("env-1", "t1", "handoff-1");
    expect(cancelled.id).toBe("handoff-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/cancel");
    expect(lastRequest()?.body).toEqual({ handoffId: "handoff-1" });

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Phase 4 VCS RPC helpers target exact routes and bodies", async () => {
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const statusSnapshot: GitStatusSnapshot = {
    rootPath: "/tmp/p1",
    branch: "main",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: true, upstreamRef: "origin/main", aheadOfDefaultCount: 0,
    ahead: 1,
    behind: 0,
    entries: [],
  };
  const branchesSnapshot: GitBranchesSnapshot = {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "main",
    branches: [
      { name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/main", headSha: "abc" },
      { name: "feature", current: false, isDefault: false, worktreePath: null },
    ],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    requests.push({
      url,
      method,
      auth: headers.Authorization ?? null,
      body: rawBody === "" ? null : JSON.parse(rawBody),
    });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/vcs/discard")) return json(statusSnapshot);
    if (url.endsWith("/vcs/branches")) return json(branchesSnapshot);
    if (url.endsWith("/vcs/checkout")) return json({ ...statusSnapshot, branch: "feature" });
    return new Response("not found", { status: 404 });
  };

  try {
    const discarded = await discardVcsFile(
      "http://127.0.0.1:8080/",
      "tok-1",
      "t 1",
      "src/a b.ts",
    );
    expect(discarded.rootPath).toBe("/tmp/p1");
    expect(requests[0]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t%201/vcs/discard",
      method: "POST",
      auth: "Bearer tok-1",
      body: { path: "src/a b.ts" },
    });

    const branches = await fetchVcsBranches("http://127.0.0.1:8080", "tok-1", "t1");
    expect(branches.branches.length).toBe(2);
    expect(requests[1]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t1/vcs/branches",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const checkedOut = await checkoutVcsBranch(
      "http://127.0.0.1:8080",
      "tok-1",
      "t1",
      "feature",
    );
    expect(checkedOut.branch).toBe("feature");
    expect(requests[2]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t1/vcs/checkout",
      method: "POST",
      auth: "Bearer tok-1",
      body: { branch: "feature", create: false },
    });

    await checkoutVcsBranch("http://127.0.0.1:8080", "tok-1", "t1", "new-branch", true);
    expect(requests[3]?.body).toEqual({ branch: "new-branch", create: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preferences persist theme, recent models, and per-environment settings", async () => {
  await Storage.clear();
  expect(await loadTheme()).toBe("system");
  await saveTheme("light");
  expect(await loadTheme()).toBe("light");

  expect(await loadRecentModels("env-1")).toEqual([]);
  expect(await loadLastRuntimeMode("env-1")).toBeNull();
  expect(await loadLastModelForProject("env-1", "p1")).toBeNull();

  for (let i = 0; i < 10; i++) {
    await recordRecentModel("env-1", "pi", `model-${i}`);
  }
  let recent = await loadRecentModels("env-1");
  expect(recent.length).toBe(8);
  expect(recent[0]?.model).toBe("model-9");
  expect(recent[7]?.model).toBe("model-2");
  expect(typeof recent[0]?.usedAt).toBe("string");

  // Duplicate moves to front and does not grow the list.
  recent = await recordRecentModel("env-1", "pi", "model-5");
  expect(recent.length).toBe(8);
  expect(recent[0]?.model).toBe("model-5");
  expect(recent.filter((entry) => entry.model === "model-5").length).toBe(1);
  expect(recent.some((entry) => entry.model === "model-1")).toBe(false);

  // Same model on another provider instance is a distinct entry.
  recent = await recordRecentModel("env-1", "codex", "model-5");
  expect(recent.length).toBe(8);
  expect(recent[0]?.instanceId).toBe("codex");
  expect(recent.some((entry) => entry.instanceId === "pi" && entry.model === "model-5")).toBe(true);

  const selection = {
    instanceId: "pi",
    model: "gpt",
    options: [{ id: "effort", value: "high" }],
  };
  await saveLastModelForProject("env-1", "p1", selection);
  expect(await loadLastModelForProject("env-1", "p1")).toEqual(selection);
  expect(await loadLastModelForProject("env-1", "p2")).toBeNull();

  await saveLastRuntimeMode("env-1", "auto");
  expect(await loadLastRuntimeMode("env-1")).toBe("auto");

  // Safe parse falls back to defaults on corrupt storage.
  await Storage.setItem("cgear.theme", "{not-json");
  expect(await loadTheme()).toBe("system");
  await saveTheme("dark");

  await recordRecentModel("env-2", "pi", "other");
  await saveLastRuntimeMode("env-2", "full-access");
  await clearEnvironmentStorage("env-1");
  expect(await loadRecentModels("env-1")).toEqual([]);
  expect(await loadLastModelForProject("env-1", "p1")).toBeNull();
  expect(await loadLastRuntimeMode("env-1")).toBeNull();
  expect((await loadRecentModels("env-2"))[0]?.model).toBe("other");
  expect(await loadLastRuntimeMode("env-2")).toBe("full-access");
  expect(await loadTheme()).toBe("dark");
});

test("registry loads and updates theme, recent models, project model, and runtime mode", async () => {
  await Storage.clear();
  await saveTheme("light");
  await saveEnvironment(savedEnv);
  await saveEnvironment({
    ...savedEnv,
    environmentId: "env-2",
    displayName: "Host 2",
    port: 8081,
    sessionId: "sess-2",
    token: "tok-2",
    maxRuntimeMode: "auto",
  });
  await saveLastModelForProject("env-1", "p1", { instanceId: "pi", model: "saved-model" });
  await recordRecentModel("env-1", "pi", "saved-recent");
  await saveLastRuntimeMode("env-2", "full-access");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
      { status: 401, headers: { "content-type": "application/json" } },
    );

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();

    expect(registry.theme()).toBe("light");
    expect(registry.getRecentModels("env-1")[0]?.model).toBe("saved-recent");
    expect(registry.getPreferredModelForProject("env-1", "p1")).toEqual({
      instanceId: "pi",
      model: "saved-model",
    });
    expect(registry.getPreferredModelForProject("env-1", "missing")).toBeNull();

    // Default runtime mode tracks the host ceiling; saved modes clamp to it.
    expect(registry.getPreferredRuntimeMode("env-1")).toBe("full-access");
    expect(registry.getPreferredRuntimeMode("env-2")).toBe("auto");

    const write = Storage.setItem.bind(Storage);
    let failed = false;
    try {
      Storage.setItem = async (key, value) => {
        if (key === "cgear.theme") throw new Error("theme write refused");
        await write(key, value);
      };
      await registry.setTheme("dark");
    } catch {
      failed = true;
    } finally {
      Storage.setItem = write;
    }
    expect(failed).toBe(true);
    expect(registry.theme()).toBe("light");
    expect(await loadTheme()).toBe("light");

    await registry.setTheme("dark");
    expect(registry.theme()).toBe("dark");
    expect(await loadTheme()).toBe("dark");

    await registry.recordModelUsage("env-1", "p1", {
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });
    expect(registry.getRecentModels("env-1")[0]?.model).toBe("new-model");
    expect(registry.getPreferredModelForProject("env-1", "p1")).toEqual({
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });
    expect((await loadRecentModels("env-1"))[0]?.model).toBe("new-model");
    expect(await loadLastModelForProject("env-1", "p1")).toEqual({
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });

    await registry.setPreferredRuntimeMode("env-1", "auto");
    expect(registry.getPreferredRuntimeMode("env-1")).toBe("auto");
    expect(await loadLastRuntimeMode("env-1")).toBe("auto");

    await registry.setPreferredRuntimeMode("env-2", "full-access");
    expect(registry.getPreferredRuntimeMode("env-2")).toBe("auto");
    expect(await loadLastRuntimeMode("env-2")).toBe("auto");

    await registry.forgetEnvironment("env-1");
    expect(registry.recentModelsByEnv()["env-1"]).toBeUndefined();
    expect(await loadRecentModels("env-1")).toEqual([]);
    expect(await loadLastModelForProject("env-1", "p1")).toBeNull();
    expect(await loadLastRuntimeMode("env-1")).toBeNull();
    expect(await loadLastRuntimeMode("env-2")).toBe("auto");

    await registry.forgetEnvironment("env-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry dispatches rename, pin, and fork commands", async () => {
  await Storage.clear();
  const dispatchBodies: Array<Record<string, unknown>> = [];
  let rejectNext = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as Record<string, unknown>);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      dispatchBodies.push(command);
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: command.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 1,
        status: rejectNext ? "rejected" : "accepted",
        ...(rejectNext ? { error: "nope" } : {}),
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const store = registry.getStore("env-1");
    if (store === null) throw new Error("missing store");
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [makeThread("t1")],
    });
    registry.selectProject("p1");
    registry.selectThread("t1");

    const renamed = await registry.renameThread("env-1", "t1", "Renamed");
    expect(renamed.status).toBe("accepted");
    expect(dispatchBodies[0]).toMatchObject({
      type: "threadUpdate",
      threadId: "t1",
      title: "Renamed",
    });

    await registry.togglePinThread("env-1", "t1", true);
    expect(dispatchBodies[1]).toMatchObject({
      type: "threadUpdate",
      threadId: "t1",
      pinned: true,
    });

    const forked = await registry.forkThread("env-1", "t1", {
      upToRunId: "run-1",
      title: "Forked",
      workspaceMode: "worktree",
    });
    expect(typeof forked).toBe("string");
    expect(forked).not.toBe("t1");
    expect(dispatchBodies[2]).toMatchObject({
      type: "threadFork",
      sourceThreadId: "t1",
      newThreadId: forked,
      upToRunId: "run-1",
      title: "Forked",
      workspaceMode: "worktree",
    });
    expect(registry.activeEnvironmentId()).toBe("env-1");
    expect(registry.activeProjectId()).toBe("p1");
    expect(registry.activeThreadId()).toBe(forked);

    rejectNext = true;
    let rejected = false;
    try {
      await registry.forkThread("env-1", "t1");
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(registry.activeThreadId()).toBe(forked);

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Phase 5 HTTP helpers target exact routes, methods, and payloads", async () => {
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const settings: ServerSettings = {
    defaultRuntimeMode: "auto",
    defaultWorkspaceMode: "worktree",
    autoTitleEnabled: true,
    automaticGitFetchInterval: 30_000,
    piBin: null,
    codexBin: "/usr/bin/codex",
    agyBin: null,
    agyGeminiDir: null,
    customInstructions: "Be concise.",
  };
  const stdioTransport = {
    type: "stdio" as const,
    command: "mcp-files",
    args: ["--root", "."],
    env: { TOKEN: "x" },
  };
  const httpTransport = {
    type: "http" as const,
    url: "http://127.0.0.1:9001/mcp",
    headers: { Authorization: "Bearer x" },
  };
  const mcpServer: McpServerConfig = {
    id: "mcp 1",
    name: "Files",
    transport: stdioTransport,
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const updatedMcp: McpServerConfig = {
    ...mcpServer,
    name: "Remote Files",
    transport: httpTransport,
    enabled: false,
    updatedAt: "2026-01-02T00:00:00Z",
  };
  const task: ScheduledTaskRecord = {
    id: "sched 1",
    projectId: "p1",
    threadId: null,
    name: "Nightly",
    cronExpression: "0 3 * * *",
    runAt: null,
    prompt: "Summarize the repository",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-01-02T03:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const session: AuthorizedSessionInfo = {
    sessionId: "sess 1",
    label: "Laptop",
    scopes: ["orchestration:read", "access:write"],
    maxRuntimeMode: "auto",
    createdAt: "2026-01-01T00:00:00Z",
    lastSeenAt: null,
    revokedAt: null,
  };
  const invite: CreateInviteResponse = {
    code: "ABCD-1234",
    expiresAt: "2026-01-01T01:00:00Z",
    label: "Guest",
    maxRuntimeMode: "approval-required",
  };
  const provider = makeProviderDescriptor("pi 1", "pi-model");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as unknown);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/settings")) return json(settings);
    if (url.endsWith("/api/mcp-servers") && method === "GET") return json([mcpServer]);
    if (url.endsWith("/api/mcp-servers") && method === "POST") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp%201") && method === "PUT") return json(updatedMcp);
    if (url.endsWith("/api/mcp-servers/mcp%201") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/scheduled-tasks") && method === "GET") return json([task]);
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched%201/run")) {
      return json({ task, threadId: "t1", runId: "run-1" });
    }
    if (url.endsWith("/api/scheduled-tasks/sched%201") && method === "PUT") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched%201") && method === "DELETE") {
      return json({ ok: true });
    }
    if (url.endsWith("/api/sessions") && method === "GET") return json([session]);
    if (url.endsWith("/api/sessions/sess%201") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/invites") && method === "POST") return json(invite);
    if (url.endsWith("/api/providers/pi%201/refresh") && method === "POST") {
      return json(provider);
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const base = "http://127.0.0.1:8080/";
    const token = "tok-1";
    const last = () => requests[requests.length - 1];

    const fetchedSettings = await fetchServerSettings(base, token);
    expect(fetchedSettings).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const savedSettings = await updateServerSettings(base, token, settings);
    expect(savedSettings).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "PUT",
      auth: "Bearer tok-1",
      body: settings,
    });

    const mcpServers = await fetchMcpServers(base, token);
    expect(mcpServers.length).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const createMcpBody = { name: "Files", transport: stdioTransport, enabled: true };
    const createdMcp = await createMcpServer(base, token, createMcpBody);
    expect(createdMcp.id).toBe("mcp 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "POST",
      auth: "Bearer tok-1",
      body: createMcpBody,
    });

    const updateMcpBody = {
      name: "Remote Files",
      transport: httpTransport,
      enabled: false,
    };
    const updated = await updateMcpServer(base, token, "mcp 1", updateMcpBody);
    expect(updated.name).toBe("Remote Files");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp%201",
      method: "PUT",
      auth: "Bearer tok-1",
      body: updateMcpBody,
    });

    const deletedMcp = await deleteMcpServer(base, token, "mcp 1");
    expect(deletedMcp.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const tasks = await fetchScheduledTasks(base, token);
    expect(tasks.length).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const createTaskBody = {
      name: "Nightly",
      prompt: "Summarize the repository",
      projectId: "p1",
      cronExpression: "0 3 * * *",
    };
    const createdTask = await createScheduledTask(base, token, createTaskBody);
    expect(createdTask.id).toBe("sched 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "POST",
      auth: "Bearer tok-1",
      body: createTaskBody,
    });

    const updateTaskBody = { enabled: false, cronExpression: null };
    const updatedTask = await updateScheduledTask(base, token, "sched 1", updateTaskBody);
    expect(updatedTask.id).toBe("sched 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201",
      method: "PUT",
      auth: "Bearer tok-1",
      body: updateTaskBody,
    });

    const deletedTask = await deleteScheduledTask(base, token, "sched 1");
    expect(deletedTask.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const run = await runScheduledTaskNow(base, token, "sched 1");
    expect(run.threadId).toBe("t1");
    expect(run.runId).toBe("run-1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201/run",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    const sessions = await fetchAuthorizedSessions(base, token);
    expect(sessions.length).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const revoked = await revokeAuthorizedSession(base, token, "sess 1");
    expect(revoked.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/sess%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const defaultInvite = await createPairingInvite(base, token);
    expect(defaultInvite.code).toBe("ABCD-1234");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    const inviteBody = { label: "Guest", ttlSecs: 3600, maxRuntimeMode: "auto" as const };
    await createPairingInvite(base, token, inviteBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: inviteBody,
    });

    const refreshed = await refreshProviderDescriptor(base, token, "pi 1");
    expect(refreshed.models[0]?.id).toBe("pi-model");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/providers/pi%201/refresh",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry exposes Phase 5 settings, MCP, scheduler, session, invite, and provider refresh APIs", async () => {
  await Storage.clear();
  let sessionDestination = envDescriptor;
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const settings: ServerSettings = {
    defaultRuntimeMode: "full-access",
    defaultWorkspaceMode: "shared",
    autoTitleEnabled: false,
    automaticGitFetchInterval: 30_000,
    piBin: "/usr/bin/pi",
    codexBin: null,
    agyBin: null,
    agyGeminiDir: null,
    customInstructions: null,
  };
  const mcpServer: McpServerConfig = {
    id: "mcp-1",
    name: "Files",
    transport: { type: "stdio", command: "mcp-files", args: [], env: {} },
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const task: ScheduledTaskRecord = {
    id: "sched-1",
    projectId: "p1",
    threadId: null,
    name: "Nightly",
    cronExpression: "0 3 * * *",
    runAt: null,
    prompt: "Summarize",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-01-02T03:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const session: AuthorizedSessionInfo = {
    sessionId: "sess-1",
    label: "Laptop",
    scopes: ["orchestration:read"],
    maxRuntimeMode: "full-access",
    createdAt: "2026-01-01T00:00:00Z",
    lastSeenAt: null,
    revokedAt: null,
  };
  const invite: CreateInviteResponse = {
    code: "INV-1",
    expiresAt: "2026-01-01T01:00:00Z",
    label: null,
    maxRuntimeMode: "approval-required",
  };
  const provider = makeProviderDescriptor("pi", "pi-refreshed");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as unknown);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) return json(sessionDestination);
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/settings")) return json(settings);
    if (url.endsWith("/api/mcp-servers") && method === "GET") return json([mcpServer]);
    if (url.endsWith("/api/mcp-servers") && method === "POST") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp-1") && method === "PUT") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/scheduled-tasks") && method === "GET") return json([task]);
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched-1/run")) {
      return json({ task, threadId: "t1", runId: "run-1" });
    }
    if (url.endsWith("/api/scheduled-tasks/sched-1") && method === "PUT") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched-1") && method === "DELETE") {
      return json({ ok: true });
    }
    if (url.endsWith("/api/sessions") && method === "GET") return json([session]);
    if (url.endsWith("/api/sessions/sess-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/invites") && method === "POST") return json(invite);
    if (url.endsWith("/api/providers/pi/refresh") && method === "POST") return json(provider);
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    // Settle the background ticket probe before checking individual HTTP calls.
    await registry.getConnection("env-1")!.supervisor.stop();
    const last = () => requests[requests.length - 1];

    expect(await registry.getServerSettings("env-1")).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    await registry.saveServerSettings("env-1", settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "PUT",
      auth: "Bearer tok-1",
      body: settings,
    });

    expect((await registry.listMcpServers("env-1")).length).toBe(1);
    const createMcpBody = {
      name: "Files",
      transport: { type: "stdio" as const, command: "mcp-files", args: [], env: {} },
    };
    await registry.createMcpServer("env-1", createMcpBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "POST",
      auth: "Bearer tok-1",
      body: createMcpBody,
    });
    await registry.updateMcpServer("env-1", "mcp-1", { enabled: false });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp-1",
      method: "PUT",
      auth: "Bearer tok-1",
      body: { enabled: false },
    });
    expect((await registry.deleteMcpServer("env-1", "mcp-1")).ok).toBe(true);
    expect(last().method).toBe("DELETE");

    expect((await registry.listScheduledTasks("env-1")).length).toBe(1);
    const createTaskBody = { name: "Nightly", prompt: "Summarize", projectId: "p1" };
    await registry.createScheduledTask("env-1", createTaskBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "POST",
      auth: "Bearer tok-1",
      body: createTaskBody,
    });
    await registry.updateScheduledTask("env-1", "sched-1", { enabled: false });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched-1",
      method: "PUT",
      auth: "Bearer tok-1",
      body: { enabled: false },
    });
    expect((await registry.deleteScheduledTask("env-1", "sched-1")).ok).toBe(true);
    const run = await registry.runScheduledTaskNow("env-1", "sched-1");
    expect(run.threadId).toBe("t1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched-1/run",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    for (const destination of [
      { ...envDescriptor, environmentId: "different-host" },
      { ...envDescriptor, protocolVersion: envDescriptor.protocolVersion + 1 },
    ]) {
      sessionDestination = destination;
      const before = requests.length;
      const rejected = await registry.listAuthorizedSessions("env-1").then(() => false, () => true);
      expect(rejected).toBe(true);
      expect(requests.slice(before)).toEqual([{
        url: "http://127.0.0.1:8080/api/environment", method: "GET", auth: null, body: null,
      }]);
    }
    sessionDestination = envDescriptor;
    expect((await registry.listAuthorizedSessions("env-1")).length).toBe(1);
    const inviteResult = await registry.createPairingInvite("env-1", {
      label: "Guest",
      maxRuntimeMode: "auto",
    });
    expect(inviteResult.code).toBe("INV-1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: { label: "Guest", maxRuntimeMode: "auto" },
    });

    const refreshed = await registry.refreshProvider("env-1", "pi");
    expect(refreshed.instanceId).toBe("pi");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/providers/pi/refresh",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });
    const store = registry.getStore("env-1");
    expect(store?.providers().map((entry) => entry.instanceId)).toEqual(["pi"]);
    expect(store?.modelsByProvider()["pi"]?.[0]?.id).toBe("pi-refreshed");

    expect((await registry.revokeAuthorizedSession("env-1", "sess-1")).ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/sess-1",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    expect(registry.getConnection("env-1")).toBeNull();
    expect(await loadSavedEnvironments()).toEqual([]);
    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry dispatches thread goal updates and compaction", async () => {
  await Storage.clear();
  const dispatchBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as Record<string, unknown>);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      dispatchBodies.push(command);
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: command.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 1,
        status: "accepted",
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });

    const goalReceipt = await registry.updateThreadGoal("env-1", "t1", {
      type: "set",
      objective: "Ship Phase 5",
    });
    expect(goalReceipt.status).toBe("accepted");
    expect(dispatchBodies[0]).toMatchObject({
      type: "threadGoalUpdate",
      threadId: "t1",
      action: { type: "set", objective: "Ship Phase 5" },
    });
    expect(typeof dispatchBodies[0]?.commandId).toBe("string");

    await registry.updateThreadGoal("env-1", "t1", { type: "pause" });
    expect(dispatchBodies[1]).toMatchObject({
      type: "threadGoalUpdate",
      threadId: "t1",
      action: { type: "pause" },
    });

    const compactReceipt = await registry.compactThread("env-1", "t1", "Short summary");
    expect(compactReceipt.status).toBe("accepted");
    expect(dispatchBodies[2]).toMatchObject({
      type: "threadCompact",
      threadId: "t1",
      summary: "Short summary",
    });

    await registry.compactThread("env-1", "t1");
    expect(dispatchBodies[3]).toMatchObject({
      type: "threadCompact",
      threadId: "t1",
    });
    expect(dispatchBodies[3]?.summary).toBeUndefined();

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("background thread activity marks unread and selection clears it", async () => {
  const store = new EnvironmentStore("env-1");
  const active = { ...makeThread("t1"), status: "running" as const, itemCount: 1 };
  const running = { ...makeThread("t2"), status: "running" as const, itemCount: 1 };
  const waiting = { ...makeThread("t3"), status: "waiting_approval" as const, itemCount: 2 };
  const waiting2 = { ...makeThread("t4"), status: "waiting_approval" as const, itemCount: 2 };
  const idle = { ...makeThread("t5"), status: "idle" as const, itemCount: 1 };
  store.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: [project],
    threads: [active, running, waiting, waiting2, idle],
  });
  store.setActiveThread("t1");

  // Running -> idle for a background thread marks it unread.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 2,
    thread: { ...running, status: "idle" },
  });
  expect(store.isThreadUnread("t2")).toBe(true);
  expect(store.unreadThreadIds()["t2"]).toBe(true);

  // Waiting approval -> error and interrupted both mark unread.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: { ...waiting, status: "error" },
  });
  expect(store.isThreadUnread("t3")).toBe(true);
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 4,
    thread: { ...waiting2, status: "interrupted" },
  });
  expect(store.isThreadUnread("t4")).toBe(true);

  // The active thread never becomes unread, even when it settles or grows.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 5,
    thread: { ...active, status: "idle", itemCount: 3 },
  });
  expect(store.isThreadUnread("t1")).toBe(false);

  // Increasing itemCount on a background thread marks unread.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 6,
    thread: { ...idle, itemCount: 2 },
  });
  expect(store.isThreadUnread("t5")).toBe(true);

  store.markThreadRead("t2");
  expect(store.isThreadUnread("t2")).toBe(false);
  store.markThreadRead("t2");

  // Removing a thread clears its unread flag.
  store.applyShellMessage({ type: "threadRemoved", seq: 7, threadId: "t3" });
  expect(store.isThreadUnread("t3")).toBe(false);

  store.reset();
  expect(store.isThreadUnread("t4")).toBe(false);
  expect(store.unreadThreadIds()).toEqual({});

  // Registry selection clears unread flags via selectThread and
  // selectEnvironmentProjectThread.
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const registryStore = registry.getStore("env-1");
    if (registryStore === null) throw new Error("missing store");
    registryStore.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [
        { ...makeThread("r1"), status: "running", itemCount: 1 },
        { ...makeThread("r2"), status: "running", itemCount: 1 },
      ],
    });
    registry.selectEnvironmentProjectThread("env-1", "p1", "r1");
    registryStore.applyShellMessage({
      type: "threadUpserted",
      seq: 2,
      thread: { ...makeThread("r2"), status: "idle", itemCount: 1 },
    });
    expect(registry.isThreadUnread("env-1", "r2")).toBe(true);
    expect(registry.isThreadUnread("missing-env", "r2")).toBe(false);

    registry.selectThread("r2");
    expect(registry.activeThreadId()).toBe("r2");
    expect(registry.isThreadUnread("env-1", "r2")).toBe(false);

    registry.selectThread("r1");
    registryStore.applyShellMessage({
      type: "threadUpserted",
      seq: 3,
      thread: { ...makeThread("r2"), status: "idle", itemCount: 2 },
    });
    expect(registry.isThreadUnread("env-1", "r2")).toBe(true);
    registry.selectEnvironmentProjectThread("env-1", "p1", "r2");
    expect(registry.activeThreadId()).toBe("r2");
    expect(registry.isThreadUnread("env-1", "r2")).toBe(false);

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("phase 1 git, diff, commits, stacked action, and PR CI runtime helpers", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, auth: headers.get("authorization"), body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/vcs/init") || url.endsWith("/vcs/pull") || url.endsWith("/vcs/push")) {
      return json({
        ok: true,
        summary: "ok",
        stdout: "",
        stderr: "",
        branch: "feat/demo",
      });
    }
    if (url.endsWith("/vcs/stacked-action")) {
      return json({
        ok: true,
        steps: [{ step: "commit", ok: true, summary: "Committed" }],
        commit: "abc123",
        branch: "feat/demo",
      });
    }
    if (url.includes("/vcs/commits")) {
      return json({
        branch: "feat/demo",
        baseRef: "main",
        commits: [
          {
            sha: "abc123",
            shortSha: "abc123",
            subject: "feat: demo",
            author: "Dev",
            committedAt: "2026-12-23T00:00:00Z",
          },
        ],
      });
    }
    if (url.endsWith("/vcs/diff") && method === "POST") {
      return json({ patches: [], truncated: true });
    }
    if (url.includes("/vcs/diff")) {
      return json({
        scope: "branch_base",
        staged: false,
        ignoreWhitespace: true,
        patch: "diff --git a/a.ts b/a.ts\n",
        truncated: false,
        binary: false,
      });
    }
    if (url.includes("/vcs/branches")) {
      return json({
        current: "feat/demo",
        branches: [
          { name: "feat/demo", current: true, isDefault: false, worktreePath: null, isRemote: false },
          {
            name: "origin/feat/demo",
            current: false, isDefault: false, worktreePath: null,
            isRemote: true,
            remoteName: "origin",
          },
        ],
      });
    }
    if (url.endsWith("/pull-request/ci-logs") || url.includes("/pull-request/ci-logs?")) {
      return json({ ok: true, output: "build failed", summary: "ci · run 42" });
    }
    if (url.endsWith("/pull-request/ci-rerun")) {
      return json({ ok: true, summary: "Triggered rerun for run 42." });
    }
    if (url.endsWith("/pull-request")) {
      return json({
        forge: "github",
        repo: "acme/demo",
        number: 9,
        title: "Demo PR",
        url: "https://github.com/acme/demo/pull/9",
        state: "open",
        headBranch: "feat/demo",
        baseBranch: "main",
        reviewState: "none",
        ciStatus: "pending",
        checks: [],
        checksPassed: 0,
        checksFailed: 0,
        checksPending: 0,
      });
    }
    if (url.includes("/pull-request?refresh=true")) {
      return json({
        branch: "feat/demo",
        forge: "github",
        repo: "acme/demo",
        fetchedAt: "2026-12-23T00:00:00Z",
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const lastRequest = () => requests[requests.length - 1];

    const initRes = await registry.gitInit("env-1", "t1");
    expect(initRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/init");
    expect(lastRequest()?.method).toBe("POST");

    const pullRes = await registry.gitPull("env-1", "t1");
    expect(pullRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/pull");

    const pushRes = await registry.gitPush("env-1", "t1", true);
    expect(pushRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/push");
    expect(lastRequest()?.body).toEqual({ setUpstream: true });

    const stacked = await registry.gitStackedAction("env-1", "t1", {
      action: "commit_push_pr",
      message: "feat: ship it",
      stageAll: true,
      prTitle: "Ship it",
    });
    expect(stacked.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/stacked-action");
    expect(lastRequest()?.body).toEqual({
      action: "commit_push_pr",
      message: "feat: ship it",
      stageAll: true,
      prTitle: "Ship it",
    });

    const commits = await registry.listVcsCommits("env-1", "t1", 15);
    expect(commits.commits.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/commits?limit=15");

    await registry.fetchVcsDiff("env-1", "t1", "", false, undefined, {
      scope: "branch_base",
      baseRef: "main",
      ignoreWhitespace: true,
    });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?scope=branch_base&baseRef=main&ignoreWhitespace=true",
    );

    await registry.fetchVcsDiff("env-1", "t1", "", false, undefined, {
      scope: "commit", targetRef: "123abc", metadataOnly: true,
    });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?metadataOnly=true&scope=commit&targetRef=123abc",
    );

    const group = await registry.fetchVcsDiffGroup("env-1", "t1", {
      scope: "commit", targetRef: "123abc", ignoreWhitespace: true,
      files: [{ path: "new name", previousPath: "old name" }],
    });
    expect(group.truncated).toBe(true);
    expect(lastRequest()?.body).toEqual({
      scope: "commit", targetRef: "123abc", ignoreWhitespace: true,
      files: [{ path: "new name", previousPath: "old name" }],
    });

    const branches = await registry.listVcsBranches("env-1", "t1", undefined, {
      includeRemotes: true,
      query: "demo",
    });
    expect(branches.branches[1]?.isRemote).toBe(true);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/branches?includeRemotes=true&query=demo",
    );

    const pr = await registry.createPullRequest("env-1", "t1", {
      title: "Demo PR",
      body: "Summary",
      base: "main",
    });
    expect(pr.number).toBe(9);
    expect(
      requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "http://127.0.0.1:8080/api/threads/t1/pull-request",
      ),
    ).toBe(true);

    const logs = await registry.fetchPullRequestCiLogs("env-1", "t1", { runId: "42" });
    expect(logs.ok).toBe(true);
    expect(logs.output).toBe("build failed");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/pull-request/ci-logs?runId=42",
    );

    const rerun = await registry.rerunPullRequestCi("env-1", "t1", {
      runId: "42",
      failedOnly: true,
    });
    expect(rerun.ok).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "http://127.0.0.1:8080/api/threads/t1/pull-request/ci-rerun",
      ),
    ).toBe(true);

    // A68: an old branch read must never replace a newer PR, even when fetch ignores abort.
    let release!: (value: Response) => void;
    const stalled = new Promise<Response>((resolve) => { release = resolve; });
    const fetchStub = globalThis.fetch;
    globalThis.fetch = async () => stalled;
    const late = registry.fetchThreadPullRequest("env-1", "t1");
    globalThis.fetch = fetchStub;
    await registry.fetchThreadPullRequest("env-1", "t1", true);
    release(new Response(JSON.stringify({ branch: "old" }), { status: 200 }));
    await late;
    expect(registry.getThreadPullRequest("env-1", "t1")?.branch).toBe("feat/demo");
    const newer = { branch: "new", fetchedAt: "2026-12-24T00:00:00Z" };
    registry.applyPullRequestStatus("env-1", "t1", newer);
    registry.applyPullRequestStatus("env-1", "t1", { branch: "late", fetchedAt: "2026-12-23T00:00:00Z" });
    await registry.fetchThreadPullRequest("env-1", "t1", true);
    expect(registry.getThreadPullRequest("env-1", "t1")?.branch).toBe("new");
    await registry.forgetEnvironment("env-1");
    expect(registry.getThreadPullRequest("env-1", "t1")).toBe(null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("phase 2 runtime: paging prepend, queued-run commands, fork merge, and scheduled task strategy", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const store = new EnvironmentStore("env-p2");
  const initialDetail: ThreadDetail = {
    ...makeDetail(makeThread("t1", "p1")),
    items: [
      {
        type: "system_note",
        id: "item-2",
        threadId: "t1",
        runId: null,
        message: "two",
        level: "info",
        createdAt: "2026-01-01T00:00:02Z",
      },
      {
        type: "system_note",
        id: "item-3",
        threadId: "t1",
        runId: null,
        message: "three",
        level: "info",
        createdAt: "2026-01-01T00:00:03Z",
      },
    ],
    hasEarlierItems: true,
    totalItemCount: 3,
    earliestLoadedItemId: "item-2",
    seq: 5,
  };
  store.applyThreadMessage({ type: "snapshot", seq: 5, detail: initialDetail });
  store.prependEarlierItems("t1", {
    items: [
      {
        type: "system_note",
        id: "item-1",
        threadId: "t1",
        runId: null,
        message: "one",
        level: "info",
        createdAt: "2026-01-01T00:00:01Z",
      },
      // Duplicate item-2 must be deduplicated cleanly.
      initialDetail.items[0]!,
    ],
    hasEarlierItems: false,
    totalItemCount: 3,
    earliestLoadedItemId: "item-1",
  });
  const merged = store.getThreadDetail("t1")!;
  expect(merged.items.map((item) => item.id)).toEqual(["item-1", "item-2", "item-3"]);
  expect(merged.hasEarlierItems).toBe(false);
  expect(merged.totalItemCount).toBe(3);
  expect(merged.earliestLoadedItemId).toBe("item-1");

  const pagePayload: ThreadItemsPage = {
    items: [
      {
        type: "system_note",
        id: "item-0",
        threadId: "t1",
        runId: null,
        message: "zero",
        level: "info",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    hasEarlierItems: false,
    totalItemCount: 4,
    earliestLoadedItemId: "item-0",
  };
  const taskPayload: ScheduledTaskRecord = {
    id: "sched-p2",
    projectId: "p1",
    threadId: null,
    name: "Fresh run",
    cronExpression: "0 * * * *",
    runAt: null,
    prompt: "Check status",
    enabled: true,
    threadStrategy: "new_thread",
    modelSelection: { instanceId: "pi", model: "model-x" },
    runtimeMode: "auto",
    workspaceMode: "worktree",
    lastRunAt: null,
    nextRunAt: "2026-01-01T01:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/threads/t1/items")) return json(pagePayload);
    if (url.endsWith("/api/rpc/dispatch")) {
      const cmd = body as { commandId?: string; type?: string };
      return json({
        commandId: cmd.commandId ?? "cmd-1",
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: cmd.type ?? "unknown",
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 10,
        status: "accepted",
      });
    }
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(taskPayload);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const fetchedPage = await fetchThreadItemsPage("http://127.0.0.1:8080", "tok", "t1", {
      beforeItemId: "item-1",
      limit: 50,
      maxRawTurns: 12,
    });
    expect(fetchedPage.items[0]?.id).toBe("item-0");
    expect(requests[0]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/items?beforeItemId=item-1&limit=50&maxRawTurns=12",
    );

    await saveEnvironment({
      environmentId: "env-p2",
      displayName: "Phase 2",
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-p2",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();
    const regStore = registry.getStore("env-p2")!;
    regStore.applyThreadMessage({
      type: "snapshot",
      seq: 5,
      detail: {
        ...initialDetail,
        items: [initialDetail.items[0]!],
        hasEarlierItems: true,
        earliestLoadedItemId: "item-2",
      },
    });

    const loaded = await registry.loadEarlierThreadItems("env-p2", "t1", 25);
    expect(loaded?.items[0]?.id).toBe("item-0");
    expect(regStore.getThreadDetail("t1")?.items.map((i) => i.id)).toEqual(["item-0", "item-2"]);
    expect(regStore.getThreadDetail("t1")?.hasEarlierItems).toBe(false);

    await registry.promoteQueuedRunToSteer("env-p2", "t1", "r2");
    await registry.editQueuedRun("env-p2", "t1", "r2", "edited prompt");
    await registry.reorderQueuedRuns("env-p2", "t1", ["r3", "r2"]);
    await registry.resumeQueue("env-p2", "t1");
    await registry.startQueuedRun("env-p2", "t1", "r3");
    await registry.mergeForkThread("env-p2", "fork-1", "t1", "fork summary");
    const createdTask = await registry.createScheduledTask("env-p2", {
      name: "Fresh run",
      prompt: "Check status",
      projectId: "p1",
      cronExpression: "0 * * * *",
      threadStrategy: "new_thread",
      modelSelection: { instanceId: "pi", model: "model-x" },
      runtimeMode: "auto",
      workspaceMode: "worktree",
    });
    expect(createdTask.threadStrategy).toBe("new_thread");

    const dispatchedTypes = requests
      .filter((r) => r.url.endsWith("/api/rpc/dispatch"))
      .map((r) => (r.body as { type: string }).type);
    expect(dispatchedTypes).toEqual([
      "runPromoteQueuedToSteer",
      "runEditQueued",
      "runReorderQueued",
      "queueResume",
      "runStartQueued",
      "threadMergeFork",
    ]);

    await registry.forgetEnvironment("env-p2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("phase 3 ergonomics HTTP routes and navigation history", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/fs/browse")) {
      return json({
        path: "/home/dev",
        parentPath: "/home",
        entries: [{ name: "repo", path: "/home/dev/repo", isDir: true, isGitRepo: true }],
      });
    }
    if (url.endsWith("/api/projects/scratch") && method === "POST") {
      return json({ project });
    }
    if (url.includes("/api/threads/search")) {
      return json({
        query: "alpha",
        hits: [
          {
            threadId: "t1",
            projectId: "p1",
            threadTitle: "Thread t1",
            itemId: "i1",
            snippet: "alpha hit",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
    }
    if (url.includes("/api/threads/t1/files/entries")) {
      return json({
        query: "side",
        matches: [{ path: "src/ui/Sidebar.tsx", name: "Sidebar.tsx", isDir: false }],
        truncated: false,
      });
    }
    if (url.includes("/api/threads/t1/files/search")) {
      return json({
        matches: [
          { path: "src/main.rs", line: 1, preview: "fn main()", matchRanges: [{ start: 3, end: 7 }] },
        ],
        truncated: false,
      });
    }
    if (url.endsWith("/api/threads/t1/scripts")) {
      return json({
        warnings: [],
        scripts: [{ icon: "play", runOnWorktreeCreate: false, id: "cgear:test", name: "test", command: "cargo test", source: "cgear" }],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const browse = await browseFilesystem("http://127.0.0.1:8080", "tok", "/home/dev");
    expect(browse.entries[0]?.isGitRepo).toBe(true);
    expect(requests[0]?.url).toBe("http://127.0.0.1:8080/api/fs/browse?path=%2Fhome%2Fdev");

    const scratch = await ensureScratchProject("http://127.0.0.1:8080", "tok", { name: "Notes" });
    expect(scratch.project.id).toBe("p1");
    expect(requests[1]?.method).toBe("POST");

    const entries = await searchFileEntries("http://127.0.0.1:8080", "tok", "t1", "side", 20);
    expect(entries.matches[0]?.name).toBe("Sidebar.tsx");
    expect(requests[2]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/entries?query=side&limit=20",
    );

    const fileHits = await searchRemoteFiles("http://127.0.0.1:8080", "tok", "t1", "main", undefined, {
      caseSensitive: true,
      wholeWord: true,
    });
    expect(fileHits.matches.length).toBe(1);
    expect(fileHits.truncated).toBe(false);
    expect(fileHits.matches[0]?.matchRanges).toEqual([{ start: 3, end: 7 }]);
    expect(requests[3]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=main&caseSensitive=true&wholeWord=true",
    );

    const threadHits = await searchThreads("http://127.0.0.1:8080", "tok", "alpha", {
      projectId: "p1",
      limit: 15,
    });
    expect(threadHits.hits[0]?.threadId).toBe("t1");
    expect(requests[4]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/search?q=alpha&projectId=p1&limit=15",
    );

    const scripts = await fetchProjectScripts("http://127.0.0.1:8080", "tok", "t1");
    expect(scripts.scripts[0]?.source).toBe("cgear");

    // Navigation history (A06) on ClientRegistry
    await saveEnvironment({
      environmentId: "env-nav",
      displayName: "Nav",
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-nav",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();
    const store = registry.getStore("env-nav")!;
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [makeThread("t1"), makeThread("t2"), makeThread("t3")],
    });

    expect(registry.canGoBack()).toBe(false);
    expect(registry.canGoForward()).toBe(false);

    registry.selectThread("t1");
    expect(registry.canGoBack()).toBe(true);
    registry.selectThread("t2");
    // Duplicate selection does not push another entry.
    registry.selectThread("t2");
    expect(registry.activeThreadId()).toBe("t2");

    expect(registry.goBack()).toBe(true);
    expect(registry.activeThreadId()).toBe("t1");
    expect(registry.canGoForward()).toBe(true);

    // Navigating to a new thread truncates forward history.
    registry.selectThread("t3");
    expect(registry.activeThreadId()).toBe("t3");
    expect(registry.canGoForward()).toBe(false);
    expect(registry.goBack()).toBe(true);
    expect(registry.activeThreadId()).toBe("t1");
    expect(registry.goForward()).toBe(true);
    expect(registry.activeThreadId()).toBe("t3");

    // Verify bounded 50-entry cap.
    for (let i = 0; i < 60; i += 1) {
      registry.selectThread(i % 2 === 0 ? "t1" : "t2");
    }
    let backSteps = 0;
    while (registry.goBack()) backSteps += 1;
    expect(backSteps).toBe(49);

    // Registry Phase 3 HTTP wrapper smoke check.
    expect((await registry.browseFilesystem("env-nav")).path).toBe("/home/dev");
    expect((await registry.ensureScratchProject("env-nav")).project.id).toBe("p1");
    expect((await registry.searchFileEntries("env-nav", "t1", "side")).matches.length).toBe(1);
    expect((await registry.searchThreads("env-nav", "alpha")).hits.length).toBe(1);
    expect((await registry.listProjectScripts("env-nav", "t1")).scripts.length).toBe(1);

    await registry.forgetEnvironment("env-nav");
    expect(registry.canGoBack()).toBe(false);
    expect(registry.canGoForward()).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("A62 & A64: fetchVcsBranches refKind/cursor/refresh and fetchCheckpointTurnDiff", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET" });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/vcs/branches")) {
      return json({
        current: "main",
        branches: [{ name: "origin/feat", current: false, isDefault: false, worktreePath: null, isRemote: true, remoteName: "origin" }],
        hasMore: true,
        nextCursor: 2,
        totalCount: 5,
      });
    }
    if (url.includes("/checkpoints/diff")) {
      return json({
        threadId: "t1",
        fromTurnCount: 0,
        toTurnCount: 2,
        diff: "diff --git a/a.ts b/a.ts\n+hello\n",
        truncated: false,
        repositories: [
          {
            name: "repo",
            repositoryPath: "/tmp/repo",
            relativePath: ".",
            diff: "diff --git a/a.ts b/a.ts\n+hello\n",
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const branchSnap = await fetchVcsBranches("http://127.0.0.1:8080", "tok", "t1", undefined, {
      refKind: "remote",
      query: "feat",
      cursor: 0,
      limit: 2,
      refresh: true,
      includeMatchingRemoteRefs: true,
    });
    expect(branchSnap.hasMore).toBe(true);
    expect(branchSnap.nextCursor).toBe(2);
    expect(branchSnap.totalCount).toBe(5);
    expect(requests[0]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/branches?refKind=remote&query=feat&cursor=0&limit=2&refresh=true&includeMatchingRemoteRefs=true",
    );

    const fullDiff = await fetchCheckpointTurnDiff("http://127.0.0.1:8080", "tok", "t1", {
      fullThread: true,
      ignoreWhitespace: true,
    });
    expect(fullDiff.fromTurnCount).toBe(0);
    expect(fullDiff.toTurnCount).toBe(2);
    expect(fullDiff.repositories?.length).toBe(1);
    expect(requests[1]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/diff?fullThread=true&ignoreWhitespace=true",
    );

    const rangeDiff = await fetchCheckpointTurnDiff("http://127.0.0.1:8080", "tok", "t1", {
      fromTurnCount: 1,
      toTurnCount: 2,
    });
    expect(rangeDiff.diff.includes("+hello")).toBe(true);
    expect(requests[2]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/diff?fromTurnCount=1&toTurnCount=2",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("A23 & A24: mergeForkThread sourcePoint, updateDelegatedTaskWakePolicy, and disposeDelegatedTaskNotification", async () => {
  await Storage.clear();
  const dispatched: Array<Record<string, unknown>> = [];
  const envDescriptor: EnvironmentDescriptor = {
    environmentId: "env-1",
    name: "Local",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:8080",
    requiresPairing: true,
    providers: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    if (url.endsWith("/api/pairing/exchange")) {
      return new Response(
        JSON.stringify({
          sessionId: "sess-1",
          accessToken: "tok-1",
          environment: envDescriptor,
          scopes: ["orchestration:read", "orchestration:operate"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch") && body !== null) {
      dispatched.push(body);
      return new Response(
        JSON.stringify({
          commandId: body.commandId ?? "cmd-1",
          aggregateKind: "thread",
          aggregateId: "t1",
          commandType: body.type ?? "unknown",
          acceptedAt: "2026-12-23T00:00:00.000Z",
          resultSequence: dispatched.length,
          status: "accepted",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });

    const mergeReceipt = await registry.mergeForkThread("env-1", "fork-1", "parent-1", "summary", {
      sourceRunId: "run-1",
      sourceItemId: "item-1",
    });
    expect(mergeReceipt.status).toBe("accepted");
    expect(dispatched[0]?.type).toBe("threadMergeFork");
    expect(dispatched[0]?.forkThreadId).toBe("fork-1");
    expect(dispatched[0]?.targetThreadId).toBe("parent-1");
    expect(dispatched[0]?.summary).toBe("summary");
    expect(dispatched[0]?.sourceRunId).toBe("run-1");
    expect(dispatched[0]?.sourceItemId).toBe("item-1");

    const wakeReceipt = await registry.updateDelegatedTaskWakePolicy(
      "env-1",
      "parent-1",
      "task-1",
      "settled_only",
    );
    expect(wakeReceipt.status).toBe("accepted");
    expect(dispatched[1]?.type).toBe("delegatedTaskUpdateWakePolicy");
    expect(dispatched[1]?.parentThreadId).toBe("parent-1");
    expect(dispatched[1]?.taskId).toBe("task-1");
    expect(dispatched[1]?.wakePolicy).toBe("settled_only");

    const disposeReceipt = await registry.disposeDelegatedTaskNotification(
      "env-1",
      "parent-1",
      "task-1",
    );
    expect(disposeReceipt.status).toBe("accepted");
    expect(dispatched[2]?.type).toBe("delegatedTaskDisposeNotification");
    expect(dispatched[2]?.parentThreadId).toBe("parent-1");
    expect(dispatched[2]?.taskId).toBe("task-1");

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Slice 4: createProjectFromThread, regex file search param, and draftRevision signal", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const project: ProjectShell = {
    id: "p-from-thread",
    title: "Derived Project",
    workspaceRoot: "/tmp/derived",
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ url, method: init?.method ?? "GET", body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/threads/t1/create-project")) {
      return json({ project });
    }
    if (url.includes("/api/threads/t1/files/search")) {
      return json({
        matches: [
          { path: "src/app.ts", line: 12, preview: "fn main() {}", matchRanges: [{ start: 0, end: 7 }] },
        ],
        truncated: false,
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const created = await createProjectFromThread(
      "http://127.0.0.1:8080",
      "tok",
      "t1",
      "Derived Project",
    );
    expect(created.project.id).toBe("p-from-thread");
    expect(requests[0]?.url).toBe("http://127.0.0.1:8080/api/threads/t1/create-project");
    expect(requests[0]?.method).toBe("POST");
    expect((requests[0]?.body as { title?: string })?.title).toBe("Derived Project");

    const regexHits = await searchRemoteFiles(
      "http://127.0.0.1:8080",
      "tok",
      "t1",
      "fn\\s+main",
      undefined,
      { caseSensitive: true, wholeWord: false, regex: true },
    );
    expect(regexHits.matches.length).toBe(1);
    expect(regexHits.truncated).toBe(false);
    expect(requests[1]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=fn%5Cs%2Bmain&caseSensitive=true&wholeWord=false&regex=true",
    );

    await saveEnvironment({
      environmentId: "env-s4",
      displayName: "Slice4",
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-s4",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();

    const regCreated = await registry.createProjectFromThread("env-s4", "t1");
    expect(regCreated.project.id).toBe("p-from-thread");

    const rev0 = registry.draftRevision();
    await registry.setDraft("env-s4", "t1", "> quoted line\n\n");
    const rev1 = registry.draftRevision();
    expect(rev1).toBe(rev0 + 1);
    expect(registry.getDraft("env-s4", "t1")).toBe("> quoted line\n\n");

    await registry.clearDraft("env-s4", "t1");
    expect(registry.draftRevision()).toBe(rev1 + 1);
    expect(registry.getDraft("env-s4", "t1")).toBe("");

    await registry.forgetEnvironment("env-s4");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("terminal replay replaces snapshots, ignores duplicates and rejects gaps across generations", () => {
  const store = new EnvironmentStore("env-1");
  const apply = (data: string, sequence: number, replace = false, sessionGeneration = "a") =>
    store.applyTerminalOutput({ type: "terminalOutput", terminalId: "t", data, sequence, replace, sessionGeneration });
  expect(apply("中文", 6, true)).toBe(true);
  expect(apply("中文", 6, true)).toBe(true);
  expect(apply("🦀", 10)).toBe(true);
  expect(apply("🦀", 10)).toBe(true);
  expect(apply("!", 13)).toBe(false);
  expect(apply("!", 11, false, "b")).toBe(false);
  expect(store.getTerminalBuffer("t")?.output).toBe("中文🦀");
  expect(store.terminalReplayOptions("t").afterSequence).toBe(10);
  expect(apply("", 0, true, "b")).toBe(true);
  expect(store.getTerminalBuffer("t")?.output).toBe("");
  const text = "x".repeat(262142);
  expect(apply("🦀" + text, 262146, true, "b")).toBe(true);
  expect(store.getTerminalBuffer("t")?.output === text).toBe(true);
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262142);
  store.clearTerminalBuffer("t");
  expect(store.terminalReplayOptions("t").afterSequence).toBeUndefined();
});

test("terminal replay suppresses split control tails without changing the byte cursor", () => {
  const store = new EnvironmentStore("env");
  const base = { type: "terminalOutput" as const, terminalId: "t", sessionGeneration: "t" };
  store.applyTerminalOutput({ ...base, replace: true, data: "title", sequence: 50, continuation: "osc" });
  expect(store.getTerminalBuffer("t")?.output).toBe("");
  expect(store.applyTerminalOutput({ ...base, replace: false, data: "more\x07ok", sequence: 57 })).toBe(true);
  expect(store.getTerminalBuffer("t")?.output).toBe("ok");
  expect(store.terminalReplayOptions("t").afterSequence).toBe(57);
  const text = "\x1b[31m" + "x".repeat(262141);
  store.applyTerminalOutput({ ...base, replace: true, data: text, sequence: text.length });
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262141);
  expect(store.getTerminalBuffer("t")?.output.startsWith("x")).toBe(true);
  store.applyTerminalOutput({ ...base, replace: true, data: "abc\x1b\\🦀", sequence: 19, continuation: "stringControl" });
  expect(store.getTerminalBuffer("t")?.output).toBe("🦀");
  store.applyTerminalOutput({ ...base, replace: true, data: "31\x1b[1mnew", sequence: 19, continuation: "csi" });
  expect(store.getTerminalBuffer("t")?.output).toBe("\x1b[1mnew");
});

test("terminal replay retains the active screen across split server and local cuts", () => {
  const store = new EnvironmentStore("env");
  const base = { type: "terminalOutput" as const, terminalId: "t", sessionGeneration: "t" };
  store.applyTerminalOutput({ ...base, replace: true, data: "4", sequence: 50, continuation: "csi", privateModes: "?10" });
  const blank = store.getTerminalBuffer("t")!;
  expect(blank.output).toBe("");
  store.applyTerminalOutput({ ...base, replace: false, data: "9halt", sequence: 55 });
  const alt = store.getTerminalBuffer("t")!;
  expect(alt.alternateScreen).toBe(1049);
  expect(alt.replay === blank.replay).toBe(false);
  expect(alt.output).toBe("alt");
  const exit = "\x1b[?1049l" + "x".repeat(262141);
  store.applyTerminalOutput({ ...base, replace: false, data: exit, sequence: 55 + exit.length });
  expect(store.getTerminalBuffer("t")?.alternateScreen).toBeUndefined();
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262141);
  const text = "\x1b[?25;47h" + "a".repeat(262144);
  store.applyTerminalOutput({ ...base, replace: true, data: text, sequence: text.length });
  expect(store.getTerminalBuffer("t")?.alternateScreen).toBe(47);
  expect(store.terminalReplayOptions("t").afterSequence).toBe(text.length);
});
