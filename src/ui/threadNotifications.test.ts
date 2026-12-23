import { expect, test } from "nsh/test";

import type {
  EnvironmentId,
  RunRecord,
  RuntimeRequest,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { threadIdentityKey } from "./sidebarOrganization";
import type { AsyncStorageLike, ThreadSnoozeRecord } from "./sidebarSnooze";
import {
  applyNotificationModeChange,
  buildThreadNotificationObservation,
  createBrowserNotificationCapabilities,
  createThreadNotificationCoordinator,
  createThreadNotificationGate,
  DEFAULT_NOTIFICATION_PREFERENCES,
  hasDesktopNotifications,
  hasNotificationSound,
  isSnoozedForCompletionNotification,
  loadNotificationPreferences,
  resolvePermissionDeniedMessage,
  saveNotificationPreferences,
  soundKindForNotification,
  THREAD_NOTIFICATIONS_STORAGE_KEY,
  threadNotificationTag,
  type NotificationCapabilities,
  type NotificationPermissionState,
  type NotificationSoundKind,
  type SystemNotificationHandle,
  type SystemNotificationRequest,
  type ThreadNotificationKind,
  type ThreadNotificationPreferences,
} from "./threadNotifications";

function makeMemoryStorage(): AsyncStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function makeThread(id: string, overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: "run-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T10:00:00.000Z",
    updatedAt: "2026-12-23T10:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeRequest(
  id: string,
  threadId: string,
  kind: RuntimeRequest["kind"],
  overrides: Partial<RuntimeRequest> = {},
): RuntimeRequest {
  return {
    id,
    threadId,
    runId: "run-1",
    kind,
    status: "pending",
    createdAt: "2026-12-23T10:01:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

function makeRun(
  id: string,
  threadId: string,
  status: RunRecord["status"],
  overrides: Partial<RunRecord> = {},
): RunRecord {
  return {
    id,
    threadId,
    ordinal: 1,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-12-23T10:00:00.000Z",
    startedAt: "2026-12-23T10:00:01.000Z",
    completedAt: status === "completed" || status === "failed" ? "2026-12-23T10:02:00.000Z" : null,
    error: status === "failed" ? "boom" : null,
    ...overrides,
  };
}

function makeDetail(thread: ThreadShell, overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 1,
    ...overrides,
  };
}

interface MockNotificationRecord {
  request: SystemNotificationRequest;
  closed: boolean;
  clickHandlers: Array<() => void>;
}

function makeMockCapabilities(initial?: {
  permission?: NotificationPermissionState;
  requestResult?: Exclude<NotificationPermissionState, "default">;
  focused?: boolean;
  windows?: boolean;
}) {
  let permission: NotificationPermissionState = initial?.permission ?? "granted";
  let requestResult: Exclude<NotificationPermissionState, "default"> =
    initial?.requestResult ?? "granted";
  let requestThrow = false;
  let focused = initial?.focused ?? false;
  const windows = initial?.windows ?? false;

  const shown: MockNotificationRecord[] = [];
  const sounds: NotificationSoundKind[] = [];
  const badgeCalls: number[] = [];
  let requestPermissionCalls = 0;
  let unlockCalls = 0;
  let focusCalls = 0;

  const capabilities: NotificationCapabilities = {
    getPermission: () => permission,
    requestPermission: async () => {
      requestPermissionCalls += 1;
      if (requestThrow) throw new Error("permission unavailable");
      permission = requestResult;
      return requestResult;
    },
    showSystemNotification: (request): SystemNotificationHandle => {
      const record: MockNotificationRecord = {
        request,
        closed: false,
        clickHandlers: [],
      };
      shown.push(record);
      return {
        close: () => {
          record.closed = true;
        },
        onClick: (handler) => {
          record.clickHandlers.push(handler);
        },
      };
    },
    unlockAudio: () => {
      unlockCalls += 1;
    },
    playSound: (kind, shouldPlay) => {
      if (!shouldPlay()) return false;
      sounds.push(kind);
      return true;
    },
    setBadge: (count) => {
      badgeCalls.push(count);
    },
    isWindowFocused: () => focused,
    focusWindow: () => {
      focusCalls += 1;
    },
    isWindows: () => windows,
  };

  return {
    capabilities,
    shown,
    sounds,
    badgeCalls,
    setPermission: (p: NotificationPermissionState) => {
      permission = p;
    },
    setRequestResult: (p: Exclude<NotificationPermissionState, "default">) => {
      requestResult = p;
    },
    setRequestThrow: (v: boolean) => {
      requestThrow = v;
    },
    setFocused: (v: boolean) => {
      focused = v;
    },
    get requestPermissionCalls() {
      return requestPermissionCalls;
    },
    get unlockCalls() {
      return unlockCalls;
    },
    get focusCalls() {
      return focusCalls;
    },
    clickLast: () => {
      const last = shown[shown.length - 1];
      last?.clickHandlers.forEach((fn) => fn());
    },
  };
}

test("mode helpers, tag hashing, and sound mapping match upstream rules", () => {
  expect(hasDesktopNotifications("off")).toBe(false);
  expect(hasDesktopNotifications("sound")).toBe(false);
  expect(hasDesktopNotifications("notifications")).toBe(true);
  expect(hasDesktopNotifications("notifications-and-sound")).toBe(true);

  expect(hasNotificationSound("off")).toBe(false);
  expect(hasNotificationSound("notifications")).toBe(false);
  expect(hasNotificationSound("sound")).toBe(true);
  expect(hasNotificationSound("notifications-and-sound")).toBe(true);

  expect(soundKindForNotification("completion")).toBe("completion");
  expect(soundKindForNotification("failed")).toBe("input");
  expect(soundKindForNotification("approval")).toBe("input");
  expect(soundKindForNotification("input")).toBe("input");

  const tagA = threadNotificationTag("env-alpha", "shared-thr");
  const tagB = threadNotificationTag("env-beta", "shared-thr");
  expect(tagA.length).toBe(16);
  expect(/^[0-9a-f]{16}$/.test(tagA)).toBe(true);
  expect(tagA).not.toBe(tagB);
  expect(tagA).toBe(threadNotificationTag("env-alpha", "shared-thr"));
});

test("storage preferences default to off, sanitize invalid data, and persist cleanly", async () => {
  const storage = makeMemoryStorage();
  expect(await loadNotificationPreferences(storage)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

  storage.data.set(THREAD_NOTIFICATIONS_STORAGE_KEY, "{not-json");
  expect(await loadNotificationPreferences(storage)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

  storage.data.set(
    THREAD_NOTIFICATIONS_STORAGE_KEY,
    JSON.stringify({ mode: "bogus", inAppEnabled: "yes", onlyWhenNeeded: 1 }),
  );
  expect(await loadNotificationPreferences(storage)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

  const saved: ThreadNotificationPreferences = {
    mode: "notifications-and-sound",
    inAppEnabled: true,
    onlyWhenNeeded: true,
  };
  expect(await saveNotificationPreferences(saved, storage)).toBe(true);
  expect(await loadNotificationPreferences(storage)).toEqual(saved);

  const throwingStorage: AsyncStorageLike = {
    getItem: () => {
      throw new Error("boom");
    },
    setItem: () => {
      throw new Error("boom");
    },
  };
  expect(await loadNotificationPreferences(throwingStorage)).toEqual(
    DEFAULT_NOTIFICATION_PREFERENCES,
  );
  expect(await saveNotificationPreferences(saved, throwingStorage)).toBe(false);
});

test("applyNotificationModeChange enforces explicit permission and returns actionable hints", async () => {
  const insecureMock = makeMockCapabilities({ permission: "insecure" });
  const insecureRes = await applyNotificationModeChange(
    "notifications",
    insecureMock.capabilities,
  );
  expect(insecureRes.ok).toBe(false);
  if (!insecureRes.ok) {
    expect(insecureRes.message).toBe(resolvePermissionDeniedMessage("insecure"));
  }
  expect(insecureMock.requestPermissionCalls).toBe(0);

  const deniedMock = makeMockCapabilities({ permission: "denied" });
  const deniedRes = await applyNotificationModeChange(
    "notifications-and-sound",
    deniedMock.capabilities,
  );
  expect(deniedRes.ok).toBe(false);
  if (!deniedRes.ok) {
    expect(deniedRes.message).toContain("Sound only is still available");
  }
  expect(deniedMock.unlockCalls).toBe(1);
  expect(deniedMock.requestPermissionCalls).toBe(0);

  const promptDeniedMock = makeMockCapabilities({
    permission: "default",
    requestResult: "denied",
  });
  const promptDeniedRes = await applyNotificationModeChange(
    "notifications",
    promptDeniedMock.capabilities,
  );
  expect(promptDeniedRes.ok).toBe(false);
  expect(promptDeniedMock.requestPermissionCalls).toBe(1);

  const errorMock = makeMockCapabilities({ permission: "default" });
  errorMock.setRequestThrow(true);
  const errorRes = await applyNotificationModeChange(
    "notifications",
    errorMock.capabilities,
  );
  expect(errorRes.ok).toBe(false);
  if (!errorRes.ok) {
    expect(errorRes.message).toBe(resolvePermissionDeniedMessage("error"));
  }

  const grantMock = makeMockCapabilities({
    permission: "default",
    requestResult: "granted",
  });
  const grantRes = await applyNotificationModeChange(
    "notifications-and-sound",
    grantMock.capabilities,
  );
  expect(grantRes).toEqual({
    ok: true,
    mode: "notifications-and-sound",
    permissionState: "granted",
  });
  expect(grantMock.unlockCalls).toBe(1);
  expect(grantMock.requestPermissionCalls).toBe(1);

  // Sound-only works even when desktop notifications are denied/unsupported.
  const soundOnlyMock = makeMockCapabilities({ permission: "unsupported" });
  const soundRes = await applyNotificationModeChange("sound", soundOnlyMock.capabilities);
  expect(soundRes.ok).toBe(true);
  expect(soundOnlyMock.unlockCalls).toBe(1);
  expect(soundOnlyMock.requestPermissionCalls).toBe(0);
});

test("gate deduplicates requests, hydrates shell-to-detail without double-buzz, and suppresses archived/snoozed completions", () => {
  const emitted: Array<{ key: string; kind: ThreadNotificationKind }> = [];
  const gate = createThreadNotificationGate<string>((key, kind) => {
    emitted.push({ key, kind });
  });

  // First sighting establishes baseline without firing.
  const t1Idle = buildThreadNotificationObservation(
    makeThread("t1", { status: "idle", latestRunId: "r1" }),
    null,
    false,
  );
  gate.observe("t1", undefined, t1Idle, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted.length).toBe(0);

  // Shell-only running -> idle fires completion once.
  const t1Run = buildThreadNotificationObservation(
    makeThread("t1", { status: "running", latestRunId: "r2" }),
    null,
    false,
  );
  gate.observe("t1", t1Idle, t1Run, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  const t1Done = buildThreadNotificationObservation(
    makeThread("t1", { status: "idle", latestRunId: "r2" }),
    null,
    true,
  );
  gate.observe("t1", t1Run, t1Done, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  gate.observe("t1", t1Done, t1Done, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted).toEqual([{ key: "t1", kind: "completion" }]);

  // Waiting approval from shell, then detail hydration for same request does NOT double notify.
  const t1WaitShell = buildThreadNotificationObservation(
    makeThread("t1", {
      status: "waiting_approval",
      latestRunId: "r3",
      pendingRequestCount: 1,
    }),
    null,
    true,
  );
  gate.observe("t1", t1Done, t1WaitShell, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  const t1WaitDetail = buildThreadNotificationObservation(
    makeThread("t1", {
      status: "waiting_approval",
      latestRunId: "r3",
      pendingRequestCount: 1,
    }),
    makeDetail(makeThread("t1", { status: "waiting_approval", latestRunId: "r3" }), {
      pendingRequests: [makeRequest("req-1", "t1", "command")],
    }),
    true,
  );
  gate.observe("t1", t1WaitShell, t1WaitDetail, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted).toEqual([
    { key: "t1", kind: "completion" },
    { key: "t1", kind: "approval" },
  ]);

  // A new user-input request ID fires `"input"` even while previous request existed.
  const t1Input = buildThreadNotificationObservation(
    makeThread("t1", {
      status: "waiting_approval",
      latestRunId: "r3",
      pendingRequestCount: 2,
    }),
    makeDetail(makeThread("t1", { status: "waiting_approval", latestRunId: "r3" }), {
      pendingRequests: [
        makeRequest("req-1", "t1", "command"),
        makeRequest("req-2", "t1", "user-input"),
      ],
    }),
    true,
  );
  gate.observe("t1", t1WaitDetail, t1Input, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted).toEqual([
    { key: "t1", kind: "completion" },
    { key: "t1", kind: "approval" },
    { key: "t1", kind: "input" },
  ]);

  // Repeated observation with same request id does NOT re-fire.
  gate.observe("t1", t1Input, t1Input, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted.length).toBe(3);

  // Snoozed completion is suppressed AND stays suppressed after waking.
  const t1Run4 = buildThreadNotificationObservation(
    makeThread("t1", { status: "running", latestRunId: "r4" }),
    null,
    false,
  );
  const t1Done4 = buildThreadNotificationObservation(
    makeThread("t1", { status: "idle", latestRunId: "r4" }),
    makeDetail(makeThread("t1", { status: "idle", latestRunId: "r4" }), {
      runs: [makeRun("r4", "t1", "completed")],
    }),
    true,
  );
  gate.observe("t1", t1Run4, t1Done4, {
    archived: false,
    quiet: false,
    completionSnoozed: true,
    attentionSnoozed: true,
  });
  gate.observe("t1", t1Done4, t1Done4, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted.length).toBe(3);

  // Approval wakes early even when attentionSnoozed is true; stale error does not.
  const t1Err = buildThreadNotificationObservation(
    makeThread("t1", { status: "error", latestRunId: "r5", lastError: "old" }),
    null,
    false,
  );
  gate.observe("t1", t1Done4, t1Err, {
    archived: false,
    quiet: false,
    completionSnoozed: true,
    attentionSnoozed: true,
  });
  expect(emitted.length).toBe(3);

  // Fresh error when attentionSnoozed is false (woken by A03) fires `"failed"`.
  const t1FreshErr = buildThreadNotificationObservation(
    makeThread("t1", { status: "error", latestRunId: "r6", lastError: "new boom" }),
    null,
    true,
  );
  gate.observe("t1", t1Err, t1FreshErr, {
    archived: false,
    quiet: false,
    completionSnoozed: false,
    attentionSnoozed: false,
  });
  expect(emitted[3]).toEqual({ key: "t1", kind: "failed" });
});

test("snooze suppression catches delayed completions from the snooze window", () => {
  const thread = makeThread("t1", { status: "idle" });
  const record: ThreadSnoozeRecord = {
    environmentId: "env-a",
    threadId: "t1",
    snoozedAt: "2026-12-23T10:00:00.000Z",
    snoozedUntil: "2026-12-23T11:00:00.000Z",
  };
  // Inside active snooze window.
  expect(
    isSnoozedForCompletionNotification(
      thread,
      record,
      undefined,
      Date.parse("2026-12-23T10:30:00.000Z"),
      Date.parse("2026-12-23T10:31:00.000Z"),
    ),
  ).toBe(true);
  // After wake, record pruned, but completion timestamp fell inside last snooze window.
  expect(
    isSnoozedForCompletionNotification(
      thread,
      undefined,
      {
        snoozedAtMs: Date.parse(record.snoozedAt),
        snoozedUntilMs: Date.parse(record.snoozedUntil),
      },
      Date.parse("2026-12-23T10:59:30.000Z"),
      Date.parse("2026-12-23T11:00:05.000Z"),
    ),
  ).toBe(true);
  // Completion after wake is allowed to notify.
  expect(
    isSnoozedForCompletionNotification(
      thread,
      undefined,
      {
        snoozedAtMs: Date.parse(record.snoozedAt),
        snoozedUntilMs: Date.parse(record.snoozedUntil),
      },
      Date.parse("2026-12-23T11:05:00.000Z"),
      Date.parse("2026-12-23T11:05:01.000Z"),
    ),
  ).toBe(false);
});

test("coordinator sends zero alerts when off, supports all 4 modes, read-clearing, tag replacement, reconnect pause, and env cleanup", () => {
  const mock = makeMockCapabilities({ permission: "granted", focused: false });
  const opened: Array<{ envId: EnvironmentId; projectId: string; threadId: string }> = [];
  const coordinator = createThreadNotificationCoordinator({
    capabilities: mock.capabilities,
    onOpenThread: (envId, projectId, threadId) => opened.push({ envId, projectId, threadId }),
    completionAutoDismissMs: 0,
  });

  const makeSnap = (
    threadsA: ThreadShell[],
    options: {
      prefs?: ThreadNotificationPreferences;
      activeEnv?: EnvironmentId | null;
      activeThread?: string | null;
      unreadA?: ReadonlySet<string>;
      detailsA?: ReadonlyMap<string, ThreadDetail>;
      connA?: "connected" | "reconnecting";
      scopedProject?: { environmentId: EnvironmentId; projectId: string } | null;
      snoozeEntries?: Readonly<Record<string, ThreadSnoozeRecord>>;
      nowMs?: number;
      includeEnvB?: boolean;
      threadsB?: ThreadShell[];
    } = {},
  ) => ({
    environments: [
      {
        environmentId: "env-a",
        connectionState: options.connA ?? "connected",
        threads: threadsA,
        getThreadDetail: (id: string) => options.detailsA?.get(id) ?? null,
        isThreadUnread: (id: string) => options.unreadA?.has(id) ?? false,
      },
      ...(options.includeEnvB
        ? [
            {
              environmentId: "env-b",
              connectionState: "connected" as const,
              threads: options.threadsB ?? [],
              getThreadDetail: () => null,
              isThreadUnread: () => false,
            },
          ]
        : []),
    ],
    activeEnvironmentId: options.activeEnv ?? "env-a",
    activeThreadId: options.activeThread ?? "active-t",
    scopedProject: options.scopedProject ?? null,
    snoozeEntries: options.snoozeEntries ?? {},
    nowMs: options.nowMs ?? Date.parse("2026-12-23T10:05:00.000Z"),
    preferences: options.prefs ?? DEFAULT_NOTIFICATION_PREFERENCES,
  });

  // 1. Default mode ("off") produces ZERO calls.
  const active = makeThread("active-t");
  const bgRun = makeThread("bg-1", { status: "running", latestRunId: "r1" });
  coordinator.observe(makeSnap([active, bgRun]));
  const bgDone = makeThread("bg-1", { status: "idle", latestRunId: "r1" });
  coordinator.observe(makeSnap([active, bgDone], { unreadA: new Set(["bg-1"]) }));
  expect(mock.shown.length).toBe(0);
  expect(mock.sounds.length).toBe(0);
  expect(mock.badgeCalls.length).toBe(0);

  // 2. "notifications-and-sound" emits system notification + sound + badge.
  const prefsBoth: ThreadNotificationPreferences = {
    mode: "notifications-and-sound",
    inAppEnabled: false,
    onlyWhenNeeded: false,
  };
  const bgRun2 = makeThread("bg-1", { status: "running", latestRunId: "r2" });
  coordinator.observe(makeSnap([active, bgRun2], { prefs: prefsBoth }));
  const bgDone2 = makeThread("bg-1", { status: "idle", latestRunId: "r2" });
  coordinator.observe(
    makeSnap([active, bgDone2], { prefs: prefsBoth, unreadA: new Set(["bg-1"]) }),
  );
  expect(mock.shown.length).toBe(1);
  expect(mock.shown[0]!.request.title).toBe("Thread completed");
  expect(mock.shown[0]!.request.tag).toBe(threadNotificationTag("env-a", "bg-1"));
  expect(mock.sounds).toEqual(["completion"]);
  expect(coordinator.pendingCount()).toBe(1);
  expect(mock.badgeCalls[mock.badgeCalls.length - 1]).toBe(1);

  // 3. Same-thread second alert closes previous handle and keeps badge at 1.
  const bgFail = makeThread("bg-1", {
    status: "error",
    latestRunId: "r3",
    lastError: "disk full",
  });
  coordinator.observe(
    makeSnap([active, bgFail], { prefs: prefsBoth, unreadA: new Set(["bg-1"]) }),
  );
  expect(mock.shown.length).toBe(2);
  expect(mock.shown[0]!.closed).toBe(true);
  expect(mock.shown[1]!.request.title).toBe("Thread failed");
  expect(mock.sounds).toEqual(["completion", "input"]);
  expect(coordinator.pendingCount()).toBe(1);

  // 4. Mark-read clears pending notification and resets badge to 0.
  coordinator.observe(makeSnap([active, bgFail], { prefs: prefsBoth, unreadA: new Set() }));
  expect(mock.shown[1]!.closed).toBe(true);
  expect(coordinator.pendingCount()).toBe(0);
  expect(mock.badgeCalls[mock.badgeCalls.length - 1]).toBe(0);

  // 5. Clicking notification focuses window, closes alert, and opens thread.
  const bgWait = makeThread("bg-1", {
    status: "waiting_approval",
    latestRunId: "r4",
    pendingRequestCount: 1,
  });
  const detailInput = makeDetail(bgWait, {
    pendingRequests: [makeRequest("req-q1", "bg-1", "user-input")],
  });
  coordinator.observe(
    makeSnap([active, bgWait], {
      prefs: prefsBoth,
      detailsA: new Map([["bg-1", detailInput]]),
      unreadA: new Set(["bg-1"]),
    }),
  );
  expect(mock.shown[2]!.request.title).toBe("Input needed");
  mock.clickLast();
  expect(mock.shown[2]!.closed).toBe(true);
  expect(mock.focusCalls).toBe(1);
  expect(opened).toEqual([{ envId: "env-a", projectId: "proj-1", threadId: "bg-1" }]);

  // 6. Focused window + inAppEnabled shows toast (deduped per thread) and no OS notification.
  mock.setFocused(true);
  const prefsInApp: ThreadNotificationPreferences = {
    mode: "notifications",
    inAppEnabled: true,
    onlyWhenNeeded: true,
  };
  const bgRun5 = makeThread("bg-2", { status: "running", latestRunId: "r5" });
  coordinator.observe(makeSnap([active, bgRun5], { prefs: prefsInApp }));
  const bgDone5 = makeThread("bg-2", { status: "idle", latestRunId: "r5" });
  coordinator.observe(
    makeSnap([active, bgDone5], { prefs: prefsInApp, unreadA: new Set(["bg-2"]) }),
  );
  // Completion toast still appears when inAppEnabled is true (only OS/sound are quieted by onlyWhenNeeded).
  expect(coordinator.toasts().length).toBe(1);
  expect(coordinator.toasts()[0]!.title).toBe("Thread completed");
  expect(mock.shown.length).toBe(3);

  // New approval for same thread replaces toast in place (deduped by tag).
  const bgApprove = makeThread("bg-2", {
    status: "waiting_approval",
    latestRunId: "r6",
    pendingRequestCount: 1,
  });
  coordinator.observe(
    makeSnap([active, bgApprove], { prefs: prefsInApp, unreadA: new Set(["bg-2"]) }),
  );
  expect(coordinator.toasts().length).toBe(1);
  expect(coordinator.toasts()[0]!.title).toBe("Approval needed");

  // Reconnect pause keeps existing toast and does not re-emit already-seen state.
  coordinator.observe(
    makeSnap([active, bgApprove], {
      prefs: prefsInApp,
      connA: "reconnecting",
      unreadA: new Set(["bg-2"]),
    }),
  );
  expect(coordinator.toasts().length).toBe(1);
  coordinator.observe(
    makeSnap([active, bgApprove], {
      prefs: prefsInApp,
      connA: "connected",
      unreadA: new Set(["bg-2"]),
    }),
  );
  expect(coordinator.toasts().length).toBe(1);
  expect(mock.shown.length).toBe(3);

  // Forgetting environment clears its toasts and gate state.
  coordinator.handleEnvironmentForgotten("env-a");
  expect(coordinator.toasts().length).toBe(0);

  // 7. onlyWhenNeeded silences completion OS alerts & sounds while preserving approval alerts.
  mock.setFocused(false);
  const prefsNeeded: ThreadNotificationPreferences = {
    mode: "notifications-and-sound",
    inAppEnabled: false,
    onlyWhenNeeded: true,
  };
  const shownBefore = mock.shown.length;
  const soundsBefore = mock.sounds.length;
  const bgBRun = makeThread("b1", { status: "running", latestRunId: "rb1" });
  coordinator.observe(
    makeSnap([active], { prefs: prefsNeeded, includeEnvB: true, threadsB: [bgBRun] }),
  );
  const bgBDone = makeThread("b1", { status: "idle", latestRunId: "rb1" });
  coordinator.observe(
    makeSnap([active], { prefs: prefsNeeded, includeEnvB: true, threadsB: [bgBDone] }),
  );
  expect(mock.shown.length).toBe(shownBefore);
  expect(mock.sounds.length).toBe(soundsBefore);

  const bgBWait = makeThread("b1", {
    status: "waiting_approval",
    latestRunId: "rb2",
    pendingRequestCount: 1,
  });
  coordinator.observe(
    makeSnap([active], { prefs: prefsNeeded, includeEnvB: true, threadsB: [bgBWait] }),
  );
  expect(mock.shown.length).toBe(shownBefore + 1);
  expect(mock.shown[shownBefore]!.request.title).toBe("Approval needed");
  expect(mock.sounds.length).toBe(soundsBefore + 1);

  // 8. Snoozed completion is suppressed; fresh error wakes early and notifies.
  const snoozeKey = threadIdentityKey("env-b", "b2");
  const snoozeRecord: ThreadSnoozeRecord = {
    environmentId: "env-b",
    threadId: "b2",
    snoozedAt: "2026-12-23T10:00:00.000Z",
    snoozedUntil: "2026-12-23T12:00:00.000Z",
  };
  const b2Run = makeThread("b2", {
    status: "running",
    latestRunId: "rb2-1",
    updatedAt: "2026-12-23T10:02:00.000Z",
  });
  coordinator.observe(
    makeSnap([active], {
      prefs: prefsBoth,
      includeEnvB: true,
      threadsB: [b2Run],
      snoozeEntries: { [snoozeKey]: snoozeRecord },
      nowMs: Date.parse("2026-12-23T10:05:00.000Z"),
    }),
  );
  const b2Done = makeThread("b2", {
    status: "idle",
    latestRunId: "rb2-1",
    updatedAt: "2026-12-23T10:10:00.000Z",
  });
  coordinator.observe(
    makeSnap([active], {
      prefs: prefsBoth,
      includeEnvB: true,
      threadsB: [b2Done],
      snoozeEntries: { [snoozeKey]: snoozeRecord },
      nowMs: Date.parse("2026-12-23T10:11:00.000Z"),
    }),
  );
  expect(mock.shown.length).toBe(shownBefore + 1);

  // Fresh error after snoozedAt wakes early & notifies!
  const b2Err = makeThread("b2", {
    status: "error",
    latestRunId: "rb2-2",
    lastError: "crashed",
    updatedAt: "2026-12-23T10:15:00.000Z",
  });
  coordinator.observe(
    makeSnap([active], {
      prefs: prefsBoth,
      includeEnvB: true,
      threadsB: [b2Err],
      snoozeEntries: { [snoozeKey]: snoozeRecord },
      nowMs: Date.parse("2026-12-23T10:16:00.000Z"),
    }),
  );
  expect(mock.shown.length).toBe(shownBefore + 2);
  expect(mock.shown[shownBefore + 1]!.request.title).toBe("Thread failed");

  coordinator.dispose();
  expect(mock.badgeCalls[mock.badgeCalls.length - 1]).toBe(0);
});

test("browser capability adapter stays safe and lazy when Notification and AudioContext are absent", () => {
  const caps = createBrowserNotificationCapabilities();
  const permission = caps.getPermission();
  expect(["granted", "denied", "default", "unsupported", "insecure"]).toContain(permission);
  expect(caps.playSound("completion", () => true)).toBe(false);
  caps.unlockAudio();
  caps.setBadge(0);
  caps.focusWindow();
});
