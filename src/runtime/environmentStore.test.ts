import { expect, test } from "nsh/test";
import { computed, effect, Storage } from "nsh";
import {
  EMPTY_TERMINAL_WRITE_CURSOR,
  planTerminalWrite,
  type TerminalWriteCursor,
} from "../ui/terminalBufferSync";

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

test("unread follows server activity and visits, except for the open thread", async () => {
  const store = new EnvironmentStore("env-1");
  const reported: string[] = [];
  store.onActiveThreadActivity = (threadId) => reported.push(threadId);
  const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const open = { ...makeThread("t1"), lastActivityAt: at(1) };
  const unseen = { ...makeThread("t2"), lastActivityAt: at(5), lastVisitedAt: at(4) };
  const seen = { ...makeThread("t3"), lastActivityAt: at(5), lastVisitedAt: at(5) };
  const quiet = { ...makeThread("t4"), lastVisitedAt: at(5) };
  const marked = { ...seen, id: "t5", unreadOverride: true };
  const threads = [open, unseen, seen, quiet, marked];
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads });

  // A fresh snapshot (refresh, restart, reconnect) restores unread from the server.
  expect(threads.map((thread) => store.isThreadUnread(thread.id))).toEqual([
    true,
    true,
    false,
    false,
    true,
  ]);
  expect(reported).toEqual([]);

  // The open thread never shows auto-unread and asks for a visit report instead.
  store.setActiveThread("t1");
  expect(store.isThreadUnread("t1")).toBe(false);
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 2,
    thread: { ...open, itemCount: 1, lastActivityAt: at(6) },
  });
  expect(reported).toEqual(["t1"]);

  // Background activity is not reported; a visit from another device clears it.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: { ...unseen, lastActivityAt: at(7) },
  });
  expect(store.isThreadUnread("t2")).toBe(true);
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 4,
    thread: { ...unseen, lastActivityAt: at(7), lastVisitedAt: at(8) },
  });
  expect(store.isThreadUnread("t2")).toBe(false);
  expect(reported).toEqual(["t1"]);

  // Manual unread wins over the open thread and is never reported as visited.
  store.setActiveThread("t5");
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 5,
    thread: { ...marked, lastActivityAt: at(9) },
  });
  expect(store.isThreadUnread("t5")).toBe(true);
  expect(reported).toEqual(["t1"]);

  store.applyShellMessage({ type: "threadRemoved", seq: 6, threadId: "t2" });
  expect(store.isThreadUnread("t2")).toBe(false);

  // Opening an unread thread reports one visit at once; activity in the open
  // thread shares one delayed report; opening a read thread reports nothing.
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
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
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = JSON.parse(String(init?.body)) as Record<string, string>;
      if (command.type === "threadVisit") visits.push(command.threadId ?? "");
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: command.threadId,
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
    const registryStore = registry.getStore("env-1");
    if (registryStore === null) throw new Error("missing store");
    const r1 = { ...makeThread("r1"), lastActivityAt: at(1), lastVisitedAt: at(2) };
    const r2 = { ...makeThread("r2"), lastActivityAt: at(3), lastVisitedAt: at(2) };
    registryStore.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [r1, r2],
    });
    expect(registry.isThreadUnread("env-1", "r2")).toBe(true);
    expect(registry.isThreadUnread("missing-env", "r2")).toBe(false);

    registry.selectEnvironmentProjectThread("env-1", "p1", "r1");
    registry.selectThread("r2");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(visits).toEqual(["r2"]);
    expect(registry.isThreadUnread("env-1", "r2")).toBe(false);

    registry.selectThread("r1");
    for (let seq = 2; seq < 6; seq += 1) {
      registryStore.applyShellMessage({
        type: "threadUpserted",
        seq,
        thread: { ...r1, itemCount: seq, lastActivityAt: at(10 + seq) },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(visits).toEqual(["r2", "r1"]);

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

test("queued user messages move after in-flight assistant replies when promoted live", () => {
  const store = new EnvironmentStore("env-1");
  const makeRun = (
    id: string,
    ordinal: number,
    status: "queued" | "running" | "completed",
    overrides: Partial<ThreadDetail["runs"][number]> = {},
  ): ThreadDetail["runs"][number] => ({
    id,
    threadId: "t1",
    ordinal,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: `2026-01-01T00:00:0${ordinal}Z`,
    startedAt: status === "queued" ? null : `2026-01-01T00:00:0${ordinal}Z`,
    completedAt: status === "completed" ? `2026-01-01T00:00:0${ordinal}Z` : null,
    error: null,
    attachments: [],
    followsThreadSelection: true,
    ...overrides,
  });
  const userItem = (id: string, runId: string, text: string): TurnItem => ({
    type: "user_message",
    id,
    threadId: "t1",
    runId,
    createdBy: "user",
    creationSource: "client",
    text,
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  });
  const assistantItem = (id: string, runId: string, text: string): TurnItem => ({
    type: "assistant_message",
    id,
    threadId: "t1",
    runId,
    text,
    streaming: false,
    createdAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  });
  const toolItem = (id: string, runId: string, toolName: string): TurnItem => ({
    type: "tool_call",
    id,
    threadId: "t1",
    runId,
    toolName,
    input: {},
    status: "completed",
    startedAt: "2026-01-01T00:00:01Z",
    completedAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  });

  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", { type: "snapshot", seq: 2, detail: makeDetail(t1) });

  // Run A starts and calls tool_A1.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 3,
    run: makeRun("run-a", 1, "running"),
  });
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 4,
    thread: { ...t1, status: "running", activeRunId: "run-a", updatedAt: "2026-01-01T00:00:01Z" },
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 5,
    item: userItem("user-a", "run-a", "User A"),
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 6,
    item: toolItem("tool-a1", "run-a", "read_file"),
  });

  // User queues B and C while Run A is still running.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 7,
    run: makeRun("run-b", 2, "queued", { queueOrder: 1 }),
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 8,
    item: userItem("user-b", "run-b", "User B"),
  });
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 9,
    run: makeRun("run-c", 3, "queued", { queueOrder: 2 }),
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 10,
    item: userItem("user-c", "run-c", "User C"),
  });

  // Run A continues with tool_A2 and its final assistant reply.
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 11,
    item: toolItem("tool-a2", "run-a", "edit_file"),
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 12,
    item: assistantItem("asst-a", "run-a", "Assistant A"),
  });

  // Run A finishes and promotes Run B via runUpdated + threadUpdated.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 13,
    run: makeRun("run-a", 1, "completed"),
  });
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 14,
    run: makeRun("run-b", 2, "queued"),
  });
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 15,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:03Z" },
  });

  // Immediately upon promotion, User B is positioned after Assistant A (before Assistant B arrives).
  // Still-queued User C remains at its enqueue slot (hidden in Timeline until promoted).
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "user-a",
    "tool-a1",
    "user-c",
    "tool-a2",
    "asst-a",
    "user-b",
  ]);

  // Run B starts and finishes, promoting Run C.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 16,
    run: makeRun("run-b", 2, "running"),
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 17,
    item: assistantItem("asst-b", "run-b", "Assistant B"),
  });
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 18,
    run: makeRun("run-b", 2, "completed"),
  });
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 19,
    run: makeRun("run-c", 3, "queued"),
  });
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 20,
    thread: { ...t1, status: "running", activeRunId: "run-c", updatedAt: "2026-01-01T00:00:04Z" },
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 21,
    item: assistantItem("asst-c", "run-c", "Assistant C"),
  });

  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "user-a",
    "tool-a1",
    "tool-a2",
    "asst-a",
    "user-b",
    "asst-b",
    "user-c",
    "asst-c",
  ]);
});

test("out-of-order queued-to-running runUpdated moves user message after prior reply", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const userA: TurnItem = {
    type: "user_message",
    id: "user-a",
    threadId: "t1",
    runId: "run-a",
    createdBy: "user",
    creationSource: "client",
    text: "User A",
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  };
  const userB: TurnItem = { ...userA, id: "user-b", runId: "run-b", text: "User B" };
  const asstA: TurnItem = {
    type: "assistant_message",
    id: "asst-a",
    threadId: "t1",
    runId: "run-a",
    text: "Assistant A",
    streaming: false,
    createdAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  };

  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: {
      ...makeDetail(t1),
      thread: { ...t1, status: "running", activeRunId: "run-a", updatedAt: "2026-01-01T00:00:02Z" },
      runs: [
        {
          id: "run-a",
          threadId: "t1",
          ordinal: 1,
          status: "completed",
          providerInstanceId: "pi",
          modelSelection: { instanceId: "pi", model: "test" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "client",
          requestedAt: "2026-01-01T00:00:01Z",
          startedAt: "2026-01-01T00:00:01Z",
          completedAt: "2026-01-01T00:00:02Z",
          error: null,
          attachments: [],
          followsThreadSelection: true,
        },
        {
          id: "run-b",
          threadId: "t1",
          ordinal: 2,
          status: "queued",
          providerInstanceId: "pi",
          modelSelection: { instanceId: "pi", model: "test" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "client",
          requestedAt: "2026-01-01T00:00:01Z",
          startedAt: null,
          completedAt: null,
          error: null,
          attachments: [],
          followsThreadSelection: true,
        },
      ],
      items: [userA, userB, asstA],
    },
  });

  // runUpdated transitions run-b to running before threadUpdated switches activeRunId.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 3,
    run: {
      id: "run-b",
      threadId: "t1",
      ordinal: 2,
      status: "running",
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "test" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "client",
      requestedAt: "2026-01-01T00:00:01Z",
      startedAt: "2026-01-01T00:00:03Z",
      completedAt: null,
      error: null,
      attachments: [],
      followsThreadSelection: true,
    },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["user-a", "asst-a", "user-b"]);

  // A late threadUpdated for a run that already has output must not reorder items.
  const asstB: TurnItem = { ...asstA, id: "asst-b", runId: "run-b", text: "Assistant B" };
  store.applyThreadMessage("t1", { type: "itemUpserted", seq: 4, item: asstB });
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 5,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:04Z" },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "user-a",
    "asst-a",
    "user-b",
    "asst-b",
  ]);
});

test("shell stream arriving before threadUpdated moves promoted queued user message", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const makeRun = (
    id: string,
    ordinal: number,
    status: "running" | "completed" | "queued",
    queueOrder?: number,
  ) => ({
    id,
    threadId: "t1",
    ordinal,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    createdBy: "user" as const,
    creationSource: "client" as const,
    requestedAt: "2026-01-01T00:00:01Z",
    startedAt: status === "queued" ? null : "2026-01-01T00:00:01Z",
    completedAt: status === "completed" ? "2026-01-01T00:00:02Z" : null,
    error: null,
    attachments: [],
    followsThreadSelection: true,
    ...(queueOrder !== undefined ? { queueOrder } : {}),
  });
  const userA: TurnItem = {
    type: "user_message",
    id: "user-a",
    threadId: "t1",
    runId: "run-a",
    createdBy: "user",
    creationSource: "client",
    text: "User A",
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  };
  const userB: TurnItem = { ...userA, id: "user-b", runId: "run-b", text: "User B" };
  const asstA: TurnItem = {
    type: "assistant_message",
    id: "asst-a",
    threadId: "t1",
    runId: "run-a",
    text: "Assistant A",
    streaming: false,
    createdAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  };

  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: {
      ...makeDetail(t1),
      thread: { ...t1, status: "running", activeRunId: "run-a", updatedAt: "2026-01-01T00:00:02Z" },
      runs: [makeRun("run-a", 1, "running"), makeRun("run-b", 2, "queued", 1)],
      items: [userA, userB, asstA],
    },
  });

  // Shell stream arrives first and advances detail.thread.activeRunId before thread stream threadUpdated.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:03Z" },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["user-a", "asst-a", "user-b"]);

  // Subsequent thread stream threadUpdated sees matching activeRunId and keeps order intact.
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 4,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:03Z" },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["user-a", "asst-a", "user-b"]);
});

test("queueOrder cleared while queued moves promoted user message after reply", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const makeRun = (
    id: string,
    ordinal: number,
    status: "running" | "completed" | "queued",
    queueOrder?: number,
  ) => ({
    id,
    threadId: "t1",
    ordinal,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    createdBy: "user" as const,
    creationSource: "client" as const,
    requestedAt: "2026-01-01T00:00:01Z",
    startedAt: status === "queued" ? null : "2026-01-01T00:00:01Z",
    completedAt: status === "completed" ? "2026-01-01T00:00:02Z" : null,
    error: null,
    attachments: [],
    followsThreadSelection: true,
    ...(queueOrder !== undefined ? { queueOrder } : {}),
  });
  const userA: TurnItem = {
    type: "user_message",
    id: "user-a",
    threadId: "t1",
    runId: "run-a",
    createdBy: "user",
    creationSource: "client",
    text: "User A",
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  };
  const userB: TurnItem = { ...userA, id: "user-b", runId: "run-b", text: "User B" };
  const asstA: TurnItem = {
    type: "assistant_message",
    id: "asst-a",
    threadId: "t1",
    runId: "run-a",
    text: "Assistant A",
    streaming: false,
    createdAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  };

  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: {
      ...makeDetail(t1),
      thread: { ...t1, status: "running", activeRunId: "run-a", updatedAt: "2026-01-01T00:00:02Z" },
      runs: [makeRun("run-a", 1, "running"), makeRun("run-b", 2, "queued", 1)],
      items: [userA, userB],
    },
  });

  // Shell stream advances activeRunId before Assistant A arrives on thread stream.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:03Z" },
  });
  store.applyThreadMessage("t1", { type: "itemUpserted", seq: 4, item: asstA });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["user-a", "user-b", "asst-a"]);

  // runUpdated clears queueOrder (undefined on the wire) while status is still "queued".
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 5,
    run: makeRun("run-b", 2, "queued"),
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["user-a", "asst-a", "user-b"]);
});

test("itemUpserted appends missing promoted user message on truncated snapshot and keeps queued edits in place", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const makeRun = (
    id: string,
    ordinal: number,
    status: "running" | "completed" | "queued",
    queueOrder?: number,
  ) => ({
    id,
    threadId: "t1",
    ordinal,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    createdBy: "user" as const,
    creationSource: "client" as const,
    requestedAt: "2026-01-01T00:00:01Z",
    startedAt: status === "queued" ? null : "2026-01-01T00:00:01Z",
    completedAt: status === "completed" ? "2026-01-01T00:00:02Z" : null,
    error: null,
    attachments: [],
    followsThreadSelection: true,
    ...(queueOrder !== undefined ? { queueOrder } : {}),
  });
  const asstA1: TurnItem = {
    type: "assistant_message",
    id: "asst-a1",
    threadId: "t1",
    runId: "run-a",
    text: "Assistant A1",
    streaming: false,
    createdAt: "2026-01-01T00:00:02Z",
    updatedAt: "2026-01-01T00:00:02Z",
  };
  const asstA2: TurnItem = { ...asstA1, id: "asst-a2", text: "Assistant A2" };
  const userB: TurnItem = {
    type: "user_message",
    id: "user-b",
    threadId: "t1",
    runId: "run-b",
    createdBy: "user",
    creationSource: "client",
    text: "User B",
    attachments: [],
    createdAt: "2026-01-01T00:00:01Z",
  };
  const userC: TurnItem = { ...userB, id: "user-c", runId: "run-c", text: "User C" };

  // Reopened paginated snapshot omits User B (earlier than window), keeps Run A's tail and queued User C.
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: {
      ...makeDetail(t1),
      thread: { ...t1, status: "running", activeRunId: "run-a", updatedAt: "2026-01-01T00:00:02Z" },
      runs: [
        makeRun("run-a", 1, "running"),
        makeRun("run-b", 2, "queued", 1),
        makeRun("run-c", 3, "queued", 2),
      ],
      items: [asstA1, userC, asstA2],
      hasEarlierItems: true,
    },
  });

  // Editing still-queued non-active User C must not move it to the tail.
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 3,
    item: { ...userC, text: "User C edited" },
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual(["asst-a1", "user-c", "asst-a2"]);

  // Promotion emits RunUpdated, ThreadUpdated, and ItemUpserted for missing User B.
  store.applyThreadMessage("t1", {
    type: "runUpdated",
    seq: 4,
    run: makeRun("run-b", 2, "queued"),
  });
  store.applyThreadMessage("t1", {
    type: "threadUpdated",
    seq: 5,
    thread: { ...t1, status: "running", activeRunId: "run-b", updatedAt: "2026-01-01T00:00:03Z" },
  });
  store.applyThreadMessage("t1", {
    type: "itemUpserted",
    seq: 6,
    item: userB,
  });
  expect(store.activeThreadDetail()?.items.map((i) => i.id)).toEqual([
    "asst-a1",
    "user-c",
    "asst-a2",
    "user-b",
  ]);
});

test("per-thread detail signals isolate textDelta from unrelated threads and lifecycle observers", () => {
  const store = new EnvironmentStore("env-1");
  const tA = makeThread("tA");
  const tB = makeThread("tB");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [tA, tB] });
  store.applyThreadMessage("tA", { type: "snapshot", seq: 1, detail: makeDetail(tA) });
  store.applyThreadMessage("tB", { type: "snapshot", seq: 1, detail: makeDetail(tB) });

  let computesA = 0;
  let computesB = 0;
  let computesLifecycle = 0;
  const viewA = computed(() => {
    computesA += 1;
    return store.getThreadDetail("tA");
  });
  const viewB = computed(() => {
    computesB += 1;
    return store.getThreadDetail("tB");
  });
  const viewLife = computed(() => {
    computesLifecycle += 1;
    return store.getThreadDetailForLifecycle("tA");
  });

  viewA();
  viewB();
  viewLife();
  expect(computesA).toBe(1);
  expect(computesB).toBe(1);
  expect(computesLifecycle).toBe(1);

  for (let i = 0; i < 20; i += 1) {
    store.applyThreadMessage("tA", {
      type: "textDelta",
      seq: 1,
      threadId: "tA",
      runId: "r1",
      itemId: "iA",
      delta: `tok-${i} `,
      isReasoning: false,
    });
    viewA();
    viewB();
    viewLife();
  }

  expect(computesA).toBe(21);
  expect(computesB).toBe(1);
  expect(computesLifecycle).toBe(1);

  // Lifecycle updates (runUpdated) still wake the lifecycle observer without waking thread B.
  store.applyThreadMessage("tA", {
    type: "runUpdated",
    seq: 2,
    run: {
      id: "r1",
      threadId: "tA",
      ordinal: 1,
      status: "running",
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "test" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "client",
      requestedAt: "2026-01-01T00:00:00Z",
      startedAt: "2026-01-01T00:00:01Z",
      completedAt: null,
      error: null,
      attachments: [],
      followsThreadSelection: true,
    },
  });
  viewB();
  viewLife();
  expect(computesLifecycle).toBe(2);
  expect(computesB).toBe(1);
});

test("enqueueThreadMessage coalesces textDeltas and flushes in exact order before non-delta events", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.applyThreadMessage("t1", { type: "snapshot", seq: 5, detail: makeDetail(t1) });

  let computes = 0;
  const view = computed(() => {
    computes += 1;
    const detail = store.getThreadDetail("t1");
    const first = detail?.items[0];
    return first?.type === "assistant_message" ? first.text : "";
  });

  expect(view()).toBe("");
  expect(computes).toBe(1);

  // Rapid deltas are coalesced until flushed: view stays untouched with 0 recomputes.
  for (const part of ["He", "ll", "o", " ", "wo", "rld"]) {
    store.enqueueThreadMessage("t1", {
      type: "textDelta",
      seq: 5,
      threadId: "t1",
      runId: "r1",
      itemId: "i1",
      delta: part,
      isReasoning: false,
    });
  }
  expect(view()).toBe("");
  expect(computes).toBe(1);

  store.flushPendingTextDeltas();
  expect(view()).toBe("Hello world");
  expect(computes).toBe(2);

  // Deltas queued immediately before itemUpserted flush in exact order inside one batch.
  store.enqueueThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "!",
    isReasoning: false,
  });
  store.enqueueThreadMessage("t1", {
    type: "itemUpserted",
    seq: 6,
    item: {
      type: "assistant_message",
      id: "i1",
      threadId: "t1",
      runId: "r1",
      text: "Hello world! (final)",
      streaming: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:02Z",
    },
  });
  expect(view()).toBe("Hello world! (final)");
  expect(computes).toBe(3);

  const finalItem = store.getThreadDetail("t1")?.items[0];
  expect(finalItem?.type).toBe("assistant_message");
  if (finalItem?.type === "assistant_message") {
    expect(finalItem.streaming).toBe(false);
  }

  // Stale deltas queued before a flush are ignored, while newer seq applies cleanly.
  store.enqueueThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "i2",
    delta: "stale",
    isReasoning: false,
  });
  store.enqueueThreadMessage("t1", {
    type: "textDelta",
    seq: 6,
    threadId: "t1",
    runId: "r1",
    itemId: "i2",
    delta: "fresh",
    isReasoning: false,
  });
  store.flushPendingTextDeltas();
  const secondItem = store.getThreadDetail("t1")?.items[1];
  expect(secondItem?.type).toBe("assistant_message");
  if (secondItem?.type === "assistant_message") {
    expect(secondItem.text).toBe("fresh");
  }
});

test("getThreadById and isThreadUnread stay consistent across shell updates and direct threads.set", () => {
  const store = new EnvironmentStore("env-1");
  const t1: ThreadShell = { ...makeThread("t1"), lastActivityAt: "2026-01-01T00:00:05Z" };
  const t2: ThreadShell = { ...makeThread("t2") };
  store.threads.set([t1, t2]);
  expect(store.getThreadById("t1")?.id).toBe("t1");
  expect(store.isThreadUnread("t1")).toBe(true);
  expect(store.isThreadUnread("t2")).toBe(false);
  expect(store.isThreadUnread("missing")).toBe(false);

  store.setActiveThread("t1");
  expect(store.isThreadUnread("t1")).toBe(false);
});

test("streaming textDelta isolates per-item signals and skips thread structure wakes", () => {
  const store = new EnvironmentStore("env-1");
  const tA = makeThread("tA");
  const tB = makeThread("tB");
  const history = Array.from({ length: 200 }, (_, i) => ({
    type: "assistant_message" as const,
    id: `hist-${i}`,
    threadId: "tA",
    runId: "r0",
    text: `msg ${i}`,
    streaming: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const liveItem = {
    type: "assistant_message" as const,
    id: "live-1",
    threadId: "tA",
    runId: "r1",
    text: "start:",
    streaming: true,
    createdAt: "2026-01-01T00:00:01Z",
    updatedAt: "2026-01-01T00:00:01Z",
  };
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [tA, tB] });
  store.applyThreadMessage("tA", {
    type: "snapshot",
    seq: 1,
    detail: { ...makeDetail(tA), items: [...history, liveItem] },
  });
  store.applyThreadMessage("tB", { type: "snapshot", seq: 1, detail: makeDetail(tB) });

  let structureRuns = 0;
  let lifecycleRuns = 0;
  let threadBRuns = 0;
  let otherItemRuns = 0;
  let liveItemRuns = 0;

  const structureView = computed(() => {
    structureRuns += 1;
    return store.getThreadDetailForStructure("tA")?.items.length ?? 0;
  });
  const lifecycleView = computed(() => {
    lifecycleRuns += 1;
    return store.getThreadDetailForLifecycle("tA")?.items.length ?? 0;
  });
  const threadBView = computed(() => {
    threadBRuns += 1;
    return store.getThreadDetail("tB")?.items.length ?? 0;
  });
  const otherItemView = computed(() => {
    otherItemRuns += 1;
    return store.getStreamingItemText("tA", "hist-0", "msg 0");
  });
  const liveItemView = computed(() => {
    liveItemRuns += 1;
    return store.getStreamingItemText("tA", "live-1", "start:");
  });

  expect(structureView()).toBe(201);
  expect(lifecycleView()).toBe(201);
  expect(threadBView()).toBe(0);
  expect(otherItemView()).toBe("msg 0");
  expect(liveItemView()).toBe("start:");

  for (let i = 0; i < 1000; i += 1) {
    store.enqueueThreadMessage("tA", {
      type: "textDelta",
      seq: 1,
      threadId: "tA",
      runId: "r1",
      itemId: "live-1",
      delta: "x",
      isReasoning: false,
    });
  }
  store.flushPendingTextDeltas();

  expect(liveItemView()).toBe(`start:${"x".repeat(1000)}`);
  expect(structureView()).toBe(201);
  expect(lifecycleView()).toBe(201);
  expect(threadBView()).toBe(0);
  expect(otherItemView()).toBe("msg 0");
  expect(structureRuns).toBe(1);
  expect(lifecycleRuns).toBe(1);
  expect(threadBRuns).toBe(1);
  expect(otherItemRuns).toBe(1);
  expect(liveItemRuns).toBe(2);

  // Completing the item bumps structure once and delivers final text.
  store.enqueueThreadMessage("tA", {
    type: "itemUpserted",
    seq: 2,
    item: { ...liveItem, text: "done", streaming: false },
  });
  expect(structureView()).toBe(201);
  expect(structureRuns).toBe(2);
  expect(store.getThreadDetailForStructure("tA")?.items[200]?.type).toBe("assistant_message");

  // Clearing a thread detail removes cached streaming item signals too.
  store.enqueueThreadMessage("tA", {
    type: "textDelta",
    seq: 3,
    threadId: "tA",
    runId: "r2",
    itemId: "live-2",
    delta: "cleanup-me",
    isReasoning: false,
  });
  store.flushPendingTextDeltas();
  expect(store.getStreamingItemText("tA", "live-2", "")).toBe("cleanup-me");
  store.setThreadDetail("tA", null);
  expect(store.getStreamingItemText("tA", "live-2", "cleared")).toBe("cleared");
});

test("terminal buffers and peer thread details isolate per-key signals and coalesce PTY bursts", () => {
  const store = new EnvironmentStore("env-1");
  let term1Runs = 0;
  let term2Runs = 0;
  let term1Resets = 0;
  let term1Rendered = "";
  let term1Cursor: TerminalWriteCursor = EMPTY_TERMINAL_WRITE_CURSOR;
  effect(() => {
    const buffer = store.getTerminalBuffer("term-1");
    term1Runs += 1;
    if (buffer === null) return;
    const plan = planTerminalWrite(term1Cursor, buffer);
    if (plan.reset) {
      term1Resets += 1;
      term1Rendered = plan.data;
    } else if (plan.data.length > 0) {
      term1Rendered += plan.data;
    }
    term1Cursor = plan.nextCursor;
  });
  const term2View = computed(() => {
    term2Runs += 1;
    return store.getTerminalBuffer("term-2")?.sequence ?? 0;
  });
  expect(term1Runs).toBe(1);
  expect(term2View()).toBe(0);

  expect(
    store.enqueueTerminalOutput({
      type: "terminalOutput",
      terminalId: "term-1",
      sessionGeneration: "gen-1",
      data: "seed",
      sequence: 4,
      replace: true,
    }),
  ).toBe(true);
  expect(term1Resets).toBe(1);
  expect(term1Rendered).toBe("seed");
  expect(term2View()).toBe(0);
  expect(term1Runs).toBe(2);
  expect(term2Runs).toBe(1);

  // Rapid contiguous PTY chunks spanning 512 KiB auto-flush before evicting
  // unpublished deltas, preserving 0 incremental resets and 100% of output.
  let seq = 4;
  let expected = "seed";
  for (let i = 0; i < 1000; i += 1) {
    const tag = String(i % 10);
    const chunk = tag.repeat(512);
    expected += chunk;
    seq += chunk.length;
    expect(
      store.enqueueTerminalOutput({
        type: "terminalOutput",
        terminalId: "term-1",
        sessionGeneration: "gen-1",
        data: chunk,
        sequence: seq,
        replace: false,
      }),
    ).toBe(true);
  }
  // Auto-flush fired once when the first 256 KiB delta ring filled (not per chunk).
  expect(term1Runs).toBe(3);
  expect(store.terminalReplayOptions("term-1").afterSequence).toBe(seq);

  // Gap detection runs synchronously against the pending buffer before flush.
  expect(
    store.enqueueTerminalOutput({
      type: "terminalOutput",
      terminalId: "term-1",
      sessionGeneration: "gen-1",
      data: "gap",
      sequence: seq + 99,
      replace: false,
    }),
  ).toBe(false);

  store.flushPendingTerminalOutputs();
  expect(term1Cursor.sequence).toBe(seq);
  expect(term1Runs).toBe(4);
  expect(term1Resets).toBe(1); // Only the initial replace: true snapshot reset.
  expect(term1Rendered.length).toBe(expected.length);
  expect(term1Rendered).toBe(expected);
  expect(term2Runs).toBe(1);

  // Peer thread detail signals are isolated per (linkId, remoteThreadId).
  const peerA: ThreadShell = { ...makeThread("rt-1"), title: "Peer A" };
  const peerB: ThreadShell = { ...makeThread("rt-2"), title: "Peer B" };
  store.applyPeerThreadMessage("link-b", "rt-2", { type: "snapshot", seq: 1, detail: makeDetail(peerB) });
  let peerARuns = 0;
  let peerBRuns = 0;
  const peerAView = computed(() => {
    peerARuns += 1;
    return store.getPeerThreadDetail("link-a", "rt-1")?.thread.title ?? null;
  });
  const peerBView = computed(() => {
    peerBRuns += 1;
    return store.getPeerThreadDetail("link-b", "rt-2")?.thread.title ?? null;
  });
  expect(peerAView()).toBeNull();
  expect(peerBView()).toBe("Peer B");
  store.applyPeerThreadMessage("link-a", "rt-1", { type: "snapshot", seq: 1, detail: makeDetail(peerA) });
  expect(peerAView()).toBe("Peer A");
  expect(peerBView()).toBe("Peer B");
  expect(peerARuns).toBe(2);
  expect(peerBRuns).toBe(1);
});
