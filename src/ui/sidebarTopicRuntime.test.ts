import { expect, test } from "nsh/test";
import type {
  EnvironmentId,
  ProjectId,
  RunId,
  RunRecord,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import {
  buildSidebarEnvironmentThreadIndex,
  buildTopicTreeRows,
  resolveTopicLeadStatus,
} from "./sidebarListRows";
import {
  createTopicElapsedTicker,
  formatTopicElapsed,
  hasAnyRunningTopicWithElapsed,
  resolveTopicNeedsYouBadge,
  shouldShowTopicUnreadDot,
} from "./sidebarTopicRuntime";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic-1",
    slug: "runtime-topic",
    title: "Runtime Topic",
    briefMd: "Track runtime state.",
    briefRevision: 1,
    leadThreadId: "lead-1" as ThreadId,
    leadMode: "read_only",
    strictEnforcement: true,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 10,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-31T08:00:00Z",
    updatedAt: "2026-12-31T08:00:00Z",
    ...overrides,
  };
}

function makeThread(
  id: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id: id as ThreadId,
    projectId: "proj-1" as ProjectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id as ThreadId,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-31T08:00:00Z",
    updatedAt: "2026-12-31T08:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeRun(id: string, threadId: string, startedAt: string | null): RunRecord {
  return {
    id: id as RunId,
    threadId: threadId as ThreadId,
    ordinal: 1,
    status: "running",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-12-31T08:00:00Z",
    startedAt,
    completedAt: null,
    error: null,
  };
}

test("formatTopicElapsed formats seconds, minutes, hours, and handles missing or invalid values", () => {
  const base = 1_700_000_000_000;
  expect(formatTopicElapsed(base, base)).toBe("0s");
  expect(formatTopicElapsed(base, base + 45_900)).toBe("45s");
  expect(formatTopicElapsed(base, base + 185_000)).toBe("3m 05s");
  expect(formatTopicElapsed(base, base + 180_000)).toBe("3m 00s");
  expect(formatTopicElapsed(base, base + 4_320_000)).toBe("1h 12m");
  expect(formatTopicElapsed(base, base + 3_600_000)).toBe("1h 00m");
  expect(formatTopicElapsed(base + 10_000, base)).toBe("0s");

  expect(formatTopicElapsed(null, base)).toBeNull();
  expect(formatTopicElapsed(undefined, base)).toBeNull();
  expect(formatTopicElapsed(Number.NaN, base)).toBeNull();
  expect(formatTopicElapsed(Number.POSITIVE_INFINITY, base)).toBeNull();
  expect(formatTopicElapsed(base, Number.NaN)).toBeNull();

  // Never collides with sidebar relative chat timestamp pattern.
  const relativeTimeRe = /^\d+[mhd]$|^now$/;
  for (const offset of [0, 12_000, 60_000, 125_000, 3_600_000, 4_320_000]) {
    const formatted = formatTopicElapsed(base, base + offset);
    expect(formatted !== null && relativeTimeRe.test(formatted)).toBe(false);
  }
});

test("buildTopicTreeRows aggregates running count and earliest start time across Lead and Workers", () => {
  const envId = "env-1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", { status: "idle" });
  const workerA = makeThread("worker-a", {
    status: "running",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const workerB = makeThread("worker-b", {
    status: "running",
    lineage: { parentThreadId: "worker-a", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const archivedWorker = makeThread("worker-arc", {
    status: "running",
    archivedAt: "2026-12-31T08:10:00Z",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const threads = [lead, workerA, workerB, archivedWorker];
  const starts = new Map<string, number>([
    ["lead-1", 5_000],
    ["worker-a", 3_000],
    ["worker-b", 1_500],
    ["worker-arc", 100],
  ]);

  const build = (list: readonly ThreadShell[], map = starts) => {
    const envIndex = buildSidebarEnvironmentThreadIndex(list, [topic]);
    return buildTopicTreeRows({
      entry: {
        environmentId: envId,
        environmentName: "Local",
        connectionState: "connected",
        topic,
        threads: list,
        attentionCount: 0,
      },
      showArchived: false,
      searchQuery: "",
      threadFilter: "all",
      envIndex,
      getRunningStartedAtMs: (thread) => map.get(thread.id) ?? null,
    })[0]?.topicLead;
  };

  // Worker-only running (Lead idle): ignores archived worker's earlier start time.
  const workerOnly = build(threads);
  expect(workerOnly?.isRunning).toBe(true);
  expect(workerOnly?.runningCount).toBe(2);
  expect(workerOnly?.runningStartedAtMs).toBe(1_500);
  expect(resolveTopicLeadStatus(workerOnly!)).toMatchObject({
    kind: "running",
    tooltip: "Running (2 active)",
    accessibilityLabel: "Status: Running (2 active)",
  });

  // Lead running alone.
  const leadOnly = build([makeThread("lead-1", { status: "running" })]);
  expect(leadOnly?.isRunning).toBe(true);
  expect(leadOnly?.runningCount).toBe(1);
  expect(leadOnly?.runningStartedAtMs).toBe(5_000);
  expect(resolveTopicLeadStatus(leadOnly!)).toMatchObject({
    kind: "running",
    tooltip: "Running",
    accessibilityLabel: "Status: Running",
  });

  // Lead + multiple Workers: picks earliest start across all active members.
  const leadAndWorkers = build([
    makeThread("lead-1", { status: "running" }),
    workerA,
    workerB,
  ]);
  expect(leadAndWorkers?.runningCount).toBe(3);
  expect(leadAndWorkers?.runningStartedAtMs).toBe(1_500);

  // Idle Topic has runningCount 0 and null timestamp.
  const idle = build([lead]);
  expect(idle?.isRunning).toBe(false);
  expect(idle?.runningCount).toBe(0);
  expect(idle?.runningStartedAtMs).toBeNull();

  // Running Topic with missing/NaN timestamps falls back gracefully to null.
  const missingTimestamps = build(
    [workerA],
    new Map<string, number>([["worker-a", Number.NaN]]),
  );
  expect(missingTimestamps?.isRunning).toBe(true);
  expect(missingTimestamps?.runningStartedAtMs).toBeNull();
});

test("buildTopicTreeRows computes independent unread state and respects active-thread read semantics", () => {
  const envId = "env-1" as EnvironmentId;
  const topic = makeTopic();
  const build = (threads: readonly ThreadShell[], selectedThreadId: ThreadId | null = null) => {
    const envIndex = buildSidebarEnvironmentThreadIndex(threads, [topic]);
    return buildTopicTreeRows({
      entry: {
        environmentId: envId,
        environmentName: "Local",
        connectionState: "connected",
        topic,
        threads,
        attentionCount: 0,
      },
      showArchived: false,
      searchQuery: "",
      threadFilter: "all",
      selectedThreadId,
      envIndex,
    })[0]?.topicLead;
  };

  // Background unread Lead.
  const unreadLead = makeThread("lead-1", {
    lastActivityAt: "2026-12-31T08:05:00Z",
    lastVisitedAt: "2026-12-31T08:04:00Z",
  });
  expect(build([unreadLead])?.hasUnread).toBe(true);
  expect(shouldShowTopicUnreadDot(build([unreadLead])!)).toBe(true);
  // Active-thread suppression when viewing the only unread Lead.
  expect(build([unreadLead], "lead-1" as ThreadId)?.hasUnread).toBe(false);

  // Background unread Worker still marks Topic unread even when Lead is currently open and read.
  const readLead = makeThread("lead-1", {
    lastActivityAt: "2026-12-31T08:04:00Z",
    lastVisitedAt: "2026-12-31T08:05:00Z",
  });
  const unreadWorker = makeThread("worker-1", {
    lastActivityAt: "2026-12-31T08:06:00Z",
    lastVisitedAt: "2026-12-31T08:05:00Z",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  expect(build([readLead, unreadWorker], "lead-1" as ThreadId)?.hasUnread).toBe(true);
  // Active-thread suppression when viewing the only unread Worker.
  expect(build([readLead, unreadWorker], "worker-1" as ThreadId)?.hasUnread).toBe(false);

  // Manual unreadOverride stays unread even when active.
  const manualUnread = makeThread("lead-1", { unreadOverride: true });
  expect(build([manualUnread], "lead-1" as ThreadId)?.hasUnread).toBe(true);

  // Archived unread Worker does not mark the Topic unread.
  const archivedUnread = makeThread("worker-arc", {
    archivedAt: "2026-12-31T08:07:00Z",
    lastActivityAt: "2026-12-31T08:08:00Z",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  expect(build([readLead, archivedUnread])?.hasUnread).toBe(false);
});

test("resolveTopicNeedsYouBadge stays distinct from automation_paused and coexists with running state", () => {
  const runningWithActionable = {
    attentionCount: 3,
    actionableAttentionCount: 2,
    isRunning: true,
  };
  expect(resolveTopicNeedsYouBadge(runningWithActionable)).toEqual({
    count: 2,
    label: "2",
    tooltip: "Needs You (2 items)",
    accessibilityLabel: "Needs You: 2 items",
  });

  expect(resolveTopicNeedsYouBadge({ attentionCount: 1 })).toEqual({
    count: 1,
    label: "1",
    tooltip: "Needs You (1 item)",
    accessibilityLabel: "Needs You: 1 item",
  });

  // Paused-only attention item does not raise a Needs You warning badge.
  expect(
    resolveTopicNeedsYouBadge({
      attentionCount: 1,
      actionableAttentionCount: 0,
    }),
  ).toBeNull();
});

test("createTopicElapsedTicker runs only while active and cleans up cleanly", () => {
  let nextId = 1;
  let activeIntervals = 0;
  let tickCallback: (() => void) | null = null;
  const ticks: number[] = [];
  let fakeNow = 1_000;

  const ticker = createTopicElapsedTicker({
    intervalMs: 1_000,
    now: () => fakeNow,
    onTick: (ms) => ticks.push(ms),
    setIntervalFn: (cb) => {
      activeIntervals += 1;
      tickCallback = cb;
      return nextId++ as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: () => {
      activeIntervals = Math.max(0, activeIntervals - 1);
      tickCallback = null;
    },
  });

  expect(ticker.isActive()).toBe(false);
  expect(activeIntervals).toBe(0);
  expect(ticks).toEqual([]);

  ticker.setActive(true);
  expect(ticker.isActive()).toBe(true);
  expect(activeIntervals).toBe(1);
  expect(ticks).toEqual([1_000]);

  // Repeated activation is idempotent.
  ticker.setActive(true);
  expect(activeIntervals).toBe(1);
  expect(ticks).toEqual([1_000]);

  fakeNow = 2_000;
  expect(tickCallback).not.toBeNull();
  (tickCallback as unknown as () => void)();
  expect(ticks).toEqual([1_000, 2_000]);

  // Deactivating clears the interval immediately.
  ticker.setActive(false);
  expect(ticker.isActive()).toBe(false);
  expect(activeIntervals).toBe(0);

  // Reactivating then disposing cleans up and blocks future starts.
  fakeNow = 5_000;
  ticker.setActive(true);
  expect(activeIntervals).toBe(1);
  ticker.dispose();
  expect(ticker.isActive()).toBe(false);
  expect(activeIntervals).toBe(0);
  ticker.setActive(true);
  expect(activeIntervals).toBe(0);
});

test("hasAnyRunningTopicWithElapsed returns true only when a running Topic has a valid timestamp", () => {
  const envId = "env-1" as EnvironmentId;
  const topic = makeTopic();
  const buildRows = (status: ThreadShell["status"], startMs: number | null) =>
    buildTopicTreeRows({
      entry: {
        environmentId: envId,
        environmentName: "Local",
        connectionState: "connected",
        topic,
        threads: [makeThread("lead-1", { status })],
        attentionCount: 0,
      },
      showArchived: false,
      searchQuery: "",
      threadFilter: "all",
      getRunningStartedAtMs: () => startMs,
    });

  expect(hasAnyRunningTopicWithElapsed(buildRows("idle", null))).toBe(false);
  expect(hasAnyRunningTopicWithElapsed(buildRows("running", null))).toBe(false);
  expect(hasAnyRunningTopicWithElapsed(buildRows("running", 1_000))).toBe(true);
});

test("EnvironmentStore tracks observed running start times and upgrades to authoritative run startedAt", () => {
  const store = new EnvironmentStore("env-1" as EnvironmentId);
  const runningThread = makeThread("t-1", {
    status: "running",
    activeRunId: "run-1" as RunId,
  });

  store.applyShellMessage({
    type: "threadUpserted",
    seq: 1,
    thread: runningThread,
  });
  const firstObserved = store.getThreadRunningStartedAtMs(runningThread);
  expect(firstObserved !== null && Number.isFinite(firstObserved)).toBe(true);

  // Subsequent updates for the same activeRunId keep the original timestamp.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 2,
    thread: { ...runningThread, updatedAt: "2026-12-31T09:00:00Z" },
  });
  expect(store.getThreadRunningStartedAtMs(runningThread)).toBe(firstObserved);

  // Server run.startedAt overrides the observed time and bumps runningStartedAtRevision once.
  const revBefore = store.runningStartedAtRevision();
  const authoritativeIso = "2026-12-31T08:55:00.000Z";
  store.applyThreadMessage("t-1" as ThreadId, {
    type: "snapshot",
    seq: 1,
    detail: {
      thread: runningThread,
      runs: [makeRun("run-1", "t-1", authoritativeIso)],
      items: [],
      pendingRequests: [],
      delegatedTasks: [],
      checkpoints: [],
      seq: 1,
    },
  });
  expect(store.getThreadRunningStartedAtMs(runningThread)).toBe(Date.parse(authoritativeIso));
  expect(store.runningStartedAtRevision()).toBe(revBefore + 1);

  // Idle transition clears the tracked timestamp (and stale detail caches do not leak).
  const idleThread = {
    ...runningThread,
    status: "idle" as const,
    activeRunId: null,
    updatedAt: "2026-12-31T09:05:00Z",
  };
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: idleThread,
  });
  expect(store.getThreadRunningStartedAtMs(idleThread)).toBeNull();
  expect(store.getThreadRunningStartedAtMs(runningThread)).toBeNull();
});
