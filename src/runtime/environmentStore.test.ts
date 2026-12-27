import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import type {
  EnvironmentDescriptor,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
  TurnItem,
} from "../contracts";
import { EnvironmentStore, peerThreadKey } from "./environmentStore";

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

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-1",
  name: "Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:8080",
  requiresPairing: true,
  providers: [],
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

test("a requested snapshot replaces stale attention at the current sequence", () => {
  const store = new EnvironmentStore("env-1");
  const stale = {
    threadId: "t1",
    requestKind: "summary_interrupted" as const,
    requestId: "task_1",
    title: "Worker",
    createdAt: "2026-12-27T00:00:00Z",
  };
  store.applyShellMessage({ type: "snapshot", seq: 3, projects: [project], threads: [], pendingAttention: [stale] });
  const current = { type: "snapshot" as const, seq: 3, projects: [project], threads: [], pendingAttention: [] };
  store.applyShellMessage(current);
  expect(store.pendingAttention().length).toBe(1);

  store.expectShellSnapshot();
  store.applyShellMessage(current);
  expect(store.pendingAttention().length).toBe(0);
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

test("replaceTurnItem hydrates a truncated tool call in place", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");

  const truncated = {
    type: "tool_call" as const,
    id: "tc-1",
    threadId: "t1",
    runId: "r1",
    toolName: "read_file",
    input: { path: "/src/main.rs" },
    status: "completed" as const,
    detailsTruncated: true,
    startedAt: "2026-12-25T00:00:00Z",
    completedAt: "2026-12-25T00:00:01Z",
    updatedAt: "2026-12-25T00:00:01Z",
  };
  const trailing = {
    type: "assistant_message" as const,
    id: "a-1",
    threadId: "t1",
    runId: "r1",
    text: "Done.",
    streaming: false,
    createdAt: "2026-12-25T00:00:02Z",
    updatedAt: "2026-12-25T00:00:02Z",
  };

  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: { ...makeDetail(t1), items: [truncated, trailing] },
  });

  const hydrated = {
    ...truncated,
    input: { path: "/src/main.rs", offset: 1, limit: 200 },
    output: { text: "fn main() {}\n".repeat(300) },
    detailsTruncated: false,
  };

  expect(store.replaceTurnItem("missing-thread", hydrated)).toBe(false);
  expect(store.replaceTurnItem("t1", { ...hydrated, id: "missing-item" })).toBe(false);
  expect(store.replaceTurnItem("t1", hydrated)).toBe(true);

  const items = store.activeThreadDetail()?.items ?? [];
  expect(items.length).toBe(2);
  expect(items[0]?.id).toBe("tc-1");
  expect(items[1]?.id).toBe("a-1");
  const updated = items[0];
  expect(updated?.type).toBe("tool_call");
  if (updated?.type === "tool_call") {
    expect(updated.detailsTruncated).toBe(false);
    expect(updated.output).toEqual(hydrated.output);
    expect(updated.input).toEqual(hydrated.input);
  }
});

test("optimistic user messages appear immediately, reconcile on server echo/snapshot, and roll back on removal", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(t1),
  });

  // 1. Optimistic insert appears immediately.
  const optimistic = store.addOptimisticUserMessage("t1", "run-1", "hello instant");
  expect(optimistic).not.toBeNull();
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["optimistic:run-1"]);

  // 2. Concurrent snapshot before server commit preserves the in-flight optimistic item.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 3,
    detail: makeDetail(t1),
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["optimistic:run-1"]);

  // 3. Server itemUpserted with matching runId replaces optimistic item in place without duplication.
  const serverUserItem: TurnItem = {
    type: "user_message",
    id: "server-item-1",
    threadId: "t1",
    runId: "run-1",
    createdBy: "user",
    creationSource: "client",
    text: "hello instant",
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  };
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 4,
    item: serverUserItem,
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["server-item-1"]);

  // 4. Failed send rollback removes the optimistic item cleanly.
  store.addOptimisticUserMessage("t1", "run-2", "will fail");
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "server-item-1",
    "optimistic:run-2",
  ]);
  expect(store.removeOptimisticUserMessage("t1", "run-2")).toBe(true);
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["server-item-1"]);

  // 5. Snapshot that already contains the committed run reconciles and drops the optimistic entry.
  store.addOptimisticUserMessage("t1", "run-3", "via snapshot");
  expect(store.activeThreadDetail()?.items.length).toBe(2);
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: {
      ...makeDetail(t1),
      items: [
        serverUserItem,
        {
          ...serverUserItem,
          id: "server-item-3",
          runId: "run-3",
          text: "via snapshot",
        },
      ],
    },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "server-item-1",
    "server-item-3",
  ]);
});
