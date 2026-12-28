import { expect, test } from "nsh/test";

import type { ProjectShell, ThreadDetail, ThreadShell, TurnItem } from "../contracts";
import { EnvironmentStore } from "./environmentStore";

const project: ProjectShell = {
  id: "proj-1",
  title: "Demo",
  workspaceRoot: "/tmp/demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, overrides?: Partial<ThreadShell>): ThreadShell {
  return {
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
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
    ...overrides,
  };
}

function makeDetail(thread: ThreadShell, overrides?: Partial<ThreadDetail>): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 0,
    ...overrides,
  };
}

function makeAssistantItem(
  threadId: string,
  id: string,
  text: string,
  streaming: boolean,
): TurnItem {
  return {
    type: "assistant_message",
    id,
    threadId,
    runId: "r1",
    text,
    streaming,
    createdAt: "2026-01-01T00:00:01Z",
    updatedAt: "2026-01-01T00:00:01Z",
  };
}

function makeNoteItem(threadId: string, id: string, message: string): TurnItem {
  return {
    type: "system_note",
    id,
    threadId,
    runId: null,
    message,
    level: "info",
    createdAt: "2026-01-01T00:00:01Z",
  };
}

test("same-seq duplicate shell snapshot does not regress active thread takeover or resurrect removed thread", () => {
  const store = new EnvironmentStore("env-1");
  const fenced = makeThread("t1", {
    updatedAt: "2026-01-01T00:01:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: true },
  });
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [fenced] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(fenced, { seq: 5 }),
  });

  // A22 HTTP takeover updates thread shell without bumping stream sequences.
  const unfenced = makeThread("t1", {
    updatedAt: "2026-01-01T00:02:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: false },
  });
  store.reconcileThreadShell(unfenced);
  expect(store.shellSeq()).toBe(10);
  expect(store.getThreadSeq("t1")).toBe(5);
  expect(store.threads()[0]?.linkOrigin?.fenced).toBe(false);
  expect(store.activeThreadDetail()?.thread.linkOrigin?.fenced).toBe(false);

  // Duplicate reconnect snapshot at seq 10 must not revert the takeover.
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [fenced] });
  expect(store.threads()[0]?.linkOrigin?.fenced).toBe(false);
  expect(store.activeThreadDetail()?.thread.linkOrigin?.fenced).toBe(false);

  // Deleting t1 at seq 12 and receiving a duplicate snapshot at seq 12 must not resurrect t1.
  store.applyShellMessage({ type: "threadRemoved", seq: 12, threadId: "t1" });
  expect(store.threads()).toEqual([]);
  expect(store.activeThreadId()).toBeNull();
  store.applyShellMessage({ type: "snapshot", seq: 12, projects: [project], threads: [fenced] });
  expect(store.threads()).toEqual([]);
  expect(store.getThreadDetail("t1")).toBeNull();

  // Even without a prior snapshot, a snapshot at the same seq as threadRemoved must not resurrect t1.
  const store2 = new EnvironmentStore("env-2");
  store2.applyShellMessage({ type: "threadRemoved", seq: 12, threadId: "t1" });
  store2.applyShellMessage({ type: "snapshot", seq: 12, projects: [project], threads: [fenced] });
  expect(store2.threads()).toEqual([]);
  expect(store2.projects()).toEqual([project]);
});

test("same-seq duplicate thread snapshot preserves pagination, streaming deltas, and active thread takeover state", () => {
  const store = new EnvironmentStore("env-1");
  const fenced = makeThread("t1", {
    updatedAt: "2026-01-01T00:01:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: true },
  });
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [fenced] });
  store.setActiveThread("t1");

  const item2 = makeNoteItem("t1", "item-2", "two");
  const item1 = makeNoteItem("t1", "item-1", "one");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(fenced, {
      items: [item2],
      hasEarlierItems: true,
      totalItemCount: 2,
      earliestLoadedItemId: "item-2",
      seq: 5,
    }),
  });
  store.prependEarlierItems("t1", {
    items: [item1],
    hasEarlierItems: false,
    totalItemCount: 2,
    earliestLoadedItemId: "item-1",
  });
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "stream-1",
    delta: "partial",
    isReasoning: false,
  });

  const unfenced = makeThread("t1", {
    updatedAt: "2026-01-01T00:02:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: false },
  });
  store.reconcileThreadShell(unfenced);

  // Duplicate snapshot at seq 5 must not drop item-1, reset hasEarlierItems, lose delta text, or re-fence.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(fenced, {
      items: [item2],
      hasEarlierItems: true,
      totalItemCount: 2,
      earliestLoadedItemId: "item-2",
      seq: 5,
    }),
  });
  const detail = store.getThreadDetail("t1")!;
  expect(detail.items.map((item) => item.id)).toEqual(["item-1", "item-2", "stream-1"]);
  expect(detail.hasEarlierItems).toBe(false);
  expect(detail.earliestLoadedItemId).toBe("item-1");
  expect(detail.thread.linkOrigin?.fenced).toBe(false);
  const streamItem = detail.items[2];
  expect(streamItem?.type).toBe("assistant_message");
  if (streamItem?.type === "assistant_message") {
    expect(streamItem.text).toBe("partial");
  }

  // First snapshot at seq 0 is accepted; second snapshot at seq 0 is ignored.
  const fresh = new EnvironmentStore("env-fresh");
  fresh.applyThreadMessage("t0", {
    type: "snapshot",
    seq: 0,
    detail: makeDetail(makeThread("t0", { title: "First" }), { seq: 0 }),
  });
  fresh.applyThreadMessage("t0", {
    type: "snapshot",
    seq: 0,
    detail: makeDetail(makeThread("t0", { title: "Duplicate" }), { seq: 0 }),
  });
  expect(fresh.getThreadDetail("t0")?.thread.title).toBe("First");

  // If a thread was hydrated by threadUpdated before any snapshot, a snapshot at the same seq still fills items.
  const hydrated = new EnvironmentStore("env-hydrated");
  const t2 = makeThread("t2", { updatedAt: "2026-01-01T00:01:00Z" });
  hydrated.applyThreadMessage("t2", { type: "threadUpdated", seq: 5, thread: t2 });
  expect(hydrated.getThreadDetail("t2")?.items).toEqual([]);
  hydrated.applyThreadMessage("t2", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t2, { items: [makeNoteItem("t2", "i-1", "filled")], seq: 5 }),
  });
  expect(hydrated.getThreadDetail("t2")?.items.map((item) => item.id)).toEqual(["i-1"]);
});

test("cross-stream out-of-order updates do not regress thread shell metadata", () => {
  const store = new EnvironmentStore("env-1");
  const v1 = makeThread("t1", { title: "v1", updatedAt: "2026-01-01T00:01:00Z", itemCount: 1 });
  const v2 = makeThread("t1", { title: "v2", updatedAt: "2026-01-01T00:02:00Z", itemCount: 2 });
  const v5 = makeThread("t1", { title: "v5", updatedAt: "2026-01-01T00:05:00Z", itemCount: 5 });

  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [v1] });
  store.setActiveThread("t1");

  // Thread stream jumps ahead first with v5 at thread seq 2 (deliberately lower than later shell seq 9).
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(v5, { seq: 2 }),
  });

  // Delayed shell update carries older v2 at shell seq 9; detail.thread must NOT regress to v2.
  store.applyShellMessage({ type: "threadUpserted", seq: 9, thread: v2 });
  expect(store.shellSeq()).toBe(9);
  expect(store.getThreadSeq("t1")).toBe(2);
  expect(store.activeThreadDetail()?.thread.title).toBe("v5");

  // Delayed shell snapshot carries older v1 at shell seq 10; detail.thread must still stay v5.
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [v1] });
  expect(store.shellSeq()).toBe(10);
  expect(store.activeThreadDetail()?.thread.title).toBe("v5");

  // Conversely, when shell holds v5 and thread stream delivers delayed v2, detail.thread keeps v5.
  const store2 = new EnvironmentStore("env-2");
  store2.applyShellMessage({ type: "snapshot", seq: 3, projects: [project], threads: [v5] });
  store2.applyThreadMessage("t1", { type: "threadUpdated", seq: 1, thread: v2 });
  expect(store2.getThreadSeq("t1")).toBe(1);
  expect(store2.getThreadDetail("t1")?.thread.title).toBe("v5");
});

test("pending shell reconciliation resists older WS threadUpserted without marking unread", () => {
  const store = new EnvironmentStore("env-1");
  const fenced = makeThread("t1", {
    status: "running",
    itemCount: 1,
    updatedAt: "2026-01-01T00:01:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: true },
  });
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [fenced] });

  const unfenced = makeThread("t1", {
    status: "idle",
    itemCount: 2,
    updatedAt: "2026-01-01T00:03:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: false },
  });
  store.reconcileThreadShell(unfenced);

  // Older WS frame at seq 11 arrives after HTTP takeover response.
  const staleWs = makeThread("t1", {
    status: "idle",
    itemCount: 2,
    updatedAt: "2026-01-01T00:02:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: true },
  });
  store.applyShellMessage({ type: "threadUpserted", seq: 11, thread: staleWs });
  expect(store.shellSeq()).toBe(11);
  expect(store.threads()[0]?.linkOrigin?.fenced).toBe(false);
  expect(store.isThreadUnread("t1")).toBe(false);

  // Older WS reconnect snapshot at seq 12 also keeps the reconciled row.
  store.applyShellMessage({ type: "snapshot", seq: 12, projects: [project], threads: [staleWs] });
  expect(store.threads()[0]?.linkOrigin?.fenced).toBe(false);

  // Newer WS frame at seq 13 absorbs cleanly and clears pending reconciliation.
  const newerWs = makeThread("t1", {
    status: "idle",
    itemCount: 3,
    title: "After takeover",
    updatedAt: "2026-01-01T00:04:00Z",
    lastActivityAt: "2026-01-01T00:04:00Z",
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: false },
  });
  store.applyShellMessage({ type: "threadUpserted", seq: 13, thread: newerWs });
  expect(store.threads()[0]?.title).toBe("After takeover");
  expect(store.isThreadUnread("t1")).toBe(true);

  // Without pending HTTP reconciliation, a backward clock adjustment on shell seq still applies.
  const clockBack = makeThread("t1", {
    title: "Clock Adjusted",
    updatedAt: "2026-01-01T00:00:30Z",
    itemCount: 3,
    linkOrigin: { sourceEnvironmentId: "env-remote", linkId: "link-1", fenced: false },
  });
  store.applyShellMessage({ type: "threadUpserted", seq: 14, thread: clockBack });
  expect(store.threads()[0]?.title).toBe("Clock Adjusted");
});

test("deleted threads ignore late thread stream and HTTP reconcile updates until recreated", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1", { itemCount: 1, updatedAt: "2026-01-01T00:01:00Z" });
  const t2 = makeThread("t2", { itemCount: 1, updatedAt: "2026-01-01T00:01:00Z" });
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1, t2] });
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t1, { seq: 5 }),
  });

  // Mark t1 unread via background update, then remove t1.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 6,
    thread: {
      ...t1,
      itemCount: 2,
      updatedAt: "2026-01-01T00:02:00Z",
      lastActivityAt: "2026-01-01T00:02:00Z",
    },
  });
  expect(store.isThreadUnread("t1")).toBe(true);

  store.applyShellMessage({ type: "threadRemoved", seq: 7, threadId: "t1" });
  expect(store.isThreadUnread("t1")).toBe(false);
  expect(store.getThreadDetail("t1")).toBeNull();

  // Late thread stream frames (even with higher seq numbers) must not resurrect t1.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 99,
    detail: makeDetail(t1, { seq: 99 }),
  });
  store.applyThreadMessage("t1", { type: "threadUpdated", seq: 100, thread: t1 });
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 101,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "ghost",
    isReasoning: false,
  });
  // Late HTTP reconcile must not resurrect t1.
  store.reconcileThreadShell({ ...t1, updatedAt: "2026-01-01T00:09:00Z" });

  expect(store.getThreadDetail("t1")).toBeNull();
  expect(store.threads().map((t) => t.id)).toEqual(["t2"]);

  // projectRemoved cascades tombstones to its threads.
  store.applyShellMessage({ type: "projectRemoved", seq: 8, projectId: "proj-1" });
  store.applyThreadMessage("t2", {
    type: "snapshot",
    seq: 50,
    detail: makeDetail(t2, { seq: 50 }),
  });
  store.reconcileThreadShell({ ...t2, updatedAt: "2026-01-01T00:09:00Z" });
  expect(store.getThreadDetail("t2")).toBeNull();
  expect(store.threads()).toEqual([]);

  // A newer shell threadUpserted clears the tombstone and restores sync for t1.
  const recreated = makeThread("t1", { title: "Recreated", updatedAt: "2026-01-01T00:10:00Z" });
  store.applyShellMessage({ type: "threadUpserted", seq: 9, thread: recreated });
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 9,
    detail: makeDetail(recreated, { seq: 9 }),
  });
  expect(store.threads().map((t) => t.id)).toEqual(["t1"]);
  expect(store.getThreadDetail("t1")?.thread.title).toBe("Recreated");

  // Thread omitted from a newer reconnect shell snapshot is also tombstoned against late thread messages.
  store.applyShellMessage({ type: "snapshot", seq: 15, projects: [project], threads: [] });
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 10,
    detail: makeDetail(recreated, { seq: 10 }),
  });
  expect(store.getThreadDetail("t1")).toBeNull();
});

test("finalized items ignore same-seq textDelta while streaming items continue appending", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t1, {
      items: [makeAssistantItem("t1", "i-done", "Final text", false)],
      seq: 5,
    }),
  });

  // Same-seq duplicate delta must not append or flip streaming back to true.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "i-done",
    delta: " ghost",
    isReasoning: false,
  });
  const doneItem = store.getThreadDetail("t1")?.items[0];
  expect(doneItem?.type).toBe("assistant_message");
  if (doneItem?.type === "assistant_message") {
    expect(doneItem.text).toBe("Final text");
    expect(doneItem.streaming).toBe(false);
  }

  // Live streaming item still accepts same-seq deltas.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "i-live",
    delta: "Hel",
    isReasoning: false,
  });
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 5,
    threadId: "t1",
    runId: "r1",
    itemId: "i-live",
    delta: "lo",
    isReasoning: false,
  });
  const liveItem = store.getThreadDetail("t1")?.items[1];
  if (liveItem?.type === "assistant_message") {
    expect(liveItem.text).toBe("Hello");
    expect(liveItem.streaming).toBe(true);
  }
});

test("misrouted frames, synchronized-only hydration, peer isolation, and multi-env isolation", () => {
  const envA = new EnvironmentStore("env-a");
  const envB = new EnvironmentStore("env-b");
  const t1 = makeThread("t1", { title: "Local T1" });
  const t2 = makeThread("t2", { title: "Local T2" });

  envA.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1, t2] });
  envB.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });

  // Synchronized alone does not fabricate an empty ThreadDetail.
  envA.applyThreadMessage("t1", { type: "synchronized", seq: 4 });
  expect(envA.getThreadDetail("t1")).toBeNull();
  expect(envA.getThreadSeq("t1")).toBe(0);

  // Misrouted frame for t2 delivered on t1's stream is ignored.
  envA.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t2, { seq: 5 }),
  });
  expect(envA.getThreadDetail("t1")).toBeNull();

  // Peer thread with same ID "t1" is unaffected by local deletion of "t1".
  envA.applyPeerThreadMessage("link-a", "t1", {
    type: "snapshot",
    seq: 3,
    detail: makeDetail(makeThread("t1", { title: "Remote T1" }), { seq: 3 }),
  });
  // Duplicate peer snapshot at seq 3 ignored.
  envA.applyPeerThreadMessage("link-a", "t1", {
    type: "snapshot",
    seq: 3,
    detail: makeDetail(makeThread("t1", { title: "Duplicate Remote" }), { seq: 3 }),
  });
  // Misrouted peer frame ignored.
  envA.applyPeerThreadMessage("link-a", "t1", {
    type: "snapshot",
    seq: 4,
    detail: makeDetail(t2, { seq: 4 }),
  });

  envA.applyShellMessage({ type: "threadRemoved", seq: 6, threadId: "t1" });
  expect(envA.getPeerThreadDetail("link-a", "t1")?.thread.title).toBe("Remote T1");
  expect(envA.getPeerThreadSeq("link-a", "t1")).toBe(3);

  // env-b is completely isolated from env-a's deletion and seq state.
  expect(envB.threads().map((t) => t.id)).toEqual(["t1"]);
  envB.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 1,
    detail: makeDetail(makeThread("t1", { title: "EnvB T1" }), { seq: 1 }),
  });
  expect(envB.getThreadDetail("t1")?.thread.title).toBe("EnvB T1");

  // clearThreadCache, clearPeerThreadCache, and reset clear snapshot tracking so seq 0 works again.
  envB.clearThreadCache("t1");
  envB.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 0,
    detail: makeDetail(makeThread("t1", { title: "Rehydrated 0" }), { seq: 0 }),
  });
  expect(envB.getThreadDetail("t1")?.thread.title).toBe("Rehydrated 0");

  envA.clearPeerThreadCache("link-a", "t1");
  envA.applyPeerThreadMessage("link-a", "t1", {
    type: "snapshot",
    seq: 0,
    detail: makeDetail(makeThread("t1", { title: "Peer 0" }), { seq: 0 }),
  });
  expect(envA.getPeerThreadDetail("link-a", "t1")?.thread.title).toBe("Peer 0");

  envA.reset();
  envA.applyShellMessage({ type: "snapshot", seq: 0, projects: [], threads: [] });
  expect(envA.shellSeq()).toBe(0);
  envA.reconcileThreadShell(makeThread("t1", { title: "After Reset" }));
  expect(envA.threads().map((t) => t.id)).toEqual(["t1"]);
});

test("Git progress is isolated by action, thread and environment and clears on completion", () => {
  const store = new EnvironmentStore("a");
  const other = new EnvironmentStore("b");
  const phases: string[] = [];
  const watch = () => store.watchGitAction("t", "id", (phase, hook) =>
    phases.push(hook?.kind === "hook_output" ? hook.text : phase));
  const stop = watch();
  const frame = { type: "gitActionProgress" as const, threadId: "t", actionId: "id", phase: "commit" };
  other.applyGitProgress(frame);
  store.applyGitProgress({ ...frame, threadId: "other" });
  store.applyGitProgress({ ...frame, actionId: "other" });
  store.applyGitProgress(frame);
  const output = { ...frame, hook: { kind: "hook_output" as const, hookName: "pre-commit",
    stream: "stderr" as const, text: "checking" } };
  store.applyGitProgress({ ...output, actionId: "stale" });
  store.applyGitProgress(output);
  stop();
  store.applyGitProgress(output);
  store.applyGitProgress(frame);
  watch();
  stop();
  store.applyGitProgress({ ...frame, phase: "push" });
  store.reset();
  store.applyGitProgress(frame);
  expect(phases).toEqual(["commit", "checking", "push"]);
});
