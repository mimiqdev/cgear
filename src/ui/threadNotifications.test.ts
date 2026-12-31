import { describe, expect, test } from "nsh/test";
import {
  computed,
  type NotificationPermission,
  type NotificationPress,
  type NotificationsEvent,
  type ShowNotificationOptions,
} from "nsh";

import type { PendingAttentionItem, ThreadShell } from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { attentionItemKey } from "./needsYouLogic";
import {
  applyNotificationModeChange,
  attentionLevel,
  attentionNotificationKind,
  createBrowserNotificationCapabilities,
  createNotificationSettings,
  createThreadNotificationCoordinator,
  decodeNotificationId,
  encodeNotificationId,
  resolvePermissionDeniedMessage,
  type NativeNotificationsLike,
  type NotificationCapabilities,
  type NotificationObservedEnvironment,
  type NotificationTarget,
  type ThreadNotificationPreferences,
} from "./threadNotifications";
import type { AsyncStorageLike } from "./sidebarSnooze";

const ENV = "env_local";
const TOPIC = "topic_1";

function thread(id: string, status: ThreadShell["status"], subagent = false): ThreadShell {
  return {
    id,
    projectId: "proj_1",
    title: `Title ${id}`,
    status,
    lineage: { relationshipToParent: subagent ? "subagent" : "root" },
    latestRunId: `run_${id}`,
    pendingRequestCount: 0,
    lastError: null,
    archivedAt: null,
    updatedAt: "2026-12-28T00:00:00Z",
  } as unknown as ThreadShell;
}

function item(
  threadId: string,
  requestKind: PendingAttentionItem["requestKind"],
  requestId: string,
  extra: Partial<PendingAttentionItem> = {},
): PendingAttentionItem {
  return {
    threadId,
    topicId: TOPIC,
    requestKind,
    requestId,
    title: "SENSITIVE_LABEL",
    summary: "rm -rf / with token sk-secret",
    createdAt: "2026-12-28T00:00:00Z",
    ...extra,
  };
}

interface Shown {
  title: string;
  body: string;
  closed: boolean;
  click: () => void;
}

/** Drives one client's coordinator through scripted snapshots and records every alert. */
function harness(prefs: Partial<ThreadNotificationPreferences> = {}) {
  const shown: Shown[] = [];
  const sounds: string[] = [];
  const opened: NotificationTarget[] = [];
  const caps: NotificationCapabilities = {
    getPermission: () => "granted",
    requestPermission: async () => "granted",
    showSystemNotification: (request) => {
      const entry: Shown = { title: request.title, body: request.body, closed: false, click: () => {} };
      shown.push(entry);
      return {
        close: () => { entry.closed = true; },
        onClick: (handler) => { entry.click = handler; },
      };
    },
    unlockAudio: () => {},
    playSound: (kind) => { sounds.push(kind); return true; },
    setBadge: () => {},
    isWindowFocused: () => false,
    focusWindow: () => {},
    isWindows: () => false,
  };
  const coordinator = createThreadNotificationCoordinator({
    capabilities: caps,
    onOpen: (target) => opened.push(target),
    completionAutoDismissMs: 0,
  });
  let preferences: ThreadNotificationPreferences = {
    mode: "notifications-and-sound",
    inAppEnabled: true,
    onlyWhenNeeded: true,
    ...prefs,
  };
  const observe = (
    threads: ThreadShell[],
    pendingAttention: PendingAttentionItem[],
    connectionState: NotificationObservedEnvironment["connectionState"] = "connected",
  ) =>
    coordinator.observe({
      environments: [
        {
          environmentId: ENV,
          connectionState,
          threads,
          getThreadDetail: () => null,
          isThreadUnread: () => true,
          shellHydrated: true,
          pendingAttention,
          topicTitle: (topicId) => (topicId === TOPIC ? "Release Topic" : null),
        },
      ],
      activeEnvironmentId: ENV,
      activeThreadId: "lead_other",
      scopedProject: null,
      snoozeEntries: {},
      nowMs: Date.parse("2026-12-28T00:00:00Z"),
      preferences,
    });
  const setPrefs = (patch: Partial<ThreadNotificationPreferences>) => {
    preferences = { ...preferences, ...patch };
  };
  return { shown, sounds, opened, observe, setPrefs, coordinator };
}

describe("threadNotifications attention tiers", () => {
  test("tiers come from typed kind, pause reason, and recovery state only", () => {
    expect(attentionLevel(item("w", "secret_request", "s"))).toBe("interrupt");
    expect(attentionLevel(item("w", "command", "c"))).toBe("interrupt");
    expect(attentionLevel(item("lead", "automation_paused", "p", { pauseReason: "manual" }))).toBe("log");
    expect(attentionLevel(item("lead", "automation_paused", "p", { pauseReason: "auto_turn_budget" }))).toBe("interrupt");
    expect(
      attentionLevel(item("lead", "summary_interrupted", "t", {
        interruptedSummary: { childRunId: "r", recoveryRunId: "rr" },
      })),
    ).toBe("quiet");
    expect(
      attentionLevel(item("lead", "summary_interrupted", "t", { interruptedSummary: { childRunId: "r" } })),
    ).toBe("interrupt");
    expect(attentionLevel(item("w", "acceptance_decision", "acceptance:t:r:rev"))).toBe("interrupt");
    expect(attentionNotificationKind(item("w", "acceptance_decision", "acceptance:t:r:rev"))).toBe(
      "acceptance",
    );
  });

  test("scenario replay: no unnecessary interruptions and no missed actionable requests", () => {
    const h = harness();
    const preexisting = item("worker_a", "secret_request", "sec_old");
    const running = [thread("lead", "running"), thread("worker_a", "running", true), thread("worker_b", "running", true)];

    // First snapshot is baseline: a request already pending on load does not alert.
    h.observe(running, [preexisting]);
    expect(h.shown.length).toBe(0);

    // Simultaneous completions, a new secret request in an unopened Worker, budget exhaustion,
    // a manual pause, and a summary interruption whose recovery run is already queued.
    const secret = item("worker_b", "secret_request", "sec_new");
    const budget = item("lead", "automation_paused", `topic-paused:${TOPIC}`, { pauseReason: "auto_turn_budget" });
    const manual = item("lead_2", "automation_paused", "topic-paused:topic_2", { topicId: "topic_2", pauseReason: "manual" });
    const recovering = item("lead", "summary_interrupted", "task_9", {
      interruptedSummary: { childRunId: "run_c", recoveryRunId: "run_r" },
    });
    const settled = [thread("lead", "idle"), thread("worker_a", "idle", true), thread("worker_b", "idle", true)];
    const pending = [preexisting, secret, budget, manual, recovering];
    h.observe(settled, pending);

    expect(h.shown.map((entry) => entry.title).sort()).toEqual(["Secret requested", "Topic paused"]);
    expect(h.sounds).toEqual(["input", "input"]);

    // Content uses titles only: no labels, reasons, prompts, or command payloads.
    for (const entry of h.shown) {
      expect(entry.body.includes("SENSITIVE_LABEL")).toBe(false);
      expect(entry.body.includes("sk-secret")).toBe(false);
    }
    expect(h.shown.find((entry) => entry.title === "Secret requested")?.body).toBe("Title worker_b · Release Topic");

    // Snapshot replay, a reconnect, and the same delta again never re-alert the same identity.
    h.observe(settled, pending);
    h.observe(settled, pending, "reconnecting");
    h.observe(settled, pending);
    h.observe(settled, [...pending]);
    expect(h.shown.length).toBe(2);

    // Another client resolves the secret request: the matching local alert closes.
    const secretAlert = h.shown.find((entry) => entry.title === "Secret requested")!;
    h.observe(settled, [preexisting, budget, manual, recovering]);
    expect(secretAlert.closed).toBe(true);
    expect(h.shown.find((entry) => entry.title === "Topic paused")?.closed).toBe(false);

    // The recovery run ends without reporting: the same identity escalates to an interrupt once.
    const stuck = { ...recovering, interruptedSummary: { childRunId: "run_c" } };
    h.observe(settled, [preexisting, budget, manual, stuck]);
    h.observe(settled, [preexisting, budget, manual, stuck]);
    expect(h.shown.filter((entry) => entry.title === "Summary interrupted").length).toBe(1);

    // Selecting an alert opens that exact attention item, not just its thread.
    h.shown.find((entry) => entry.title === "Topic paused")!.click();
    expect(h.opened).toEqual([
      { environmentId: ENV, projectId: "proj_1", threadId: "lead", attentionKey: attentionItemKey(ENV, budget) },
    ]);
  });

  test("notifications off records identities so turning them on later does not replay", () => {
    const h = harness({ mode: "off", inAppEnabled: false });
    h.observe([thread("worker", "running", true)], []);
    const secret = item("worker", "secret_request", "s1");
    h.observe([thread("worker", "running", true)], [secret]);
    h.setPrefs({ mode: "notifications-and-sound", inAppEnabled: true });
    h.observe([thread("worker", "running", true)], [secret]);
    expect(h.shown.length + h.sounds.length).toBe(0);
    h.observe([thread("worker", "running", true)], [secret, item("worker", "user_input", "q1")]);
    expect(h.shown.map((entry) => entry.title)).toEqual(["Input needed"]);
  });

  test("a routine completion stays quiet when only-when-needed is on and alerts when it is off", () => {
    const quiet = harness();
    quiet.observe([thread("plain", "running")], []);
    quiet.observe([thread("plain", "idle")], []);
    expect(quiet.shown.length + quiet.sounds.length).toBe(0);

    const loud = harness({ onlyWhenNeeded: false });
    loud.observe([thread("plain", "running")], []);
    loud.observe([thread("plain", "idle")], []);
    expect(loud.shown.map((entry) => entry.title)).toEqual(["Thread completed"]);
    expect(loud.sounds).toEqual(["completion"]);
  });
});

function createFakeNativeNotifications(initial: NotificationPermission = "default") {
  let perm: NotificationPermission = initial;
  let nextRequest: NotificationPermission | Error = initial;
  let permissionImpl: (() => Promise<NotificationPermission>) | null = null;
  let requestImpl: (() => Promise<NotificationPermission>) | null = null;
  let showImpl: ((options: ShowNotificationOptions) => Promise<boolean>) | null = null;
  let setBadgeImpl: ((count: number) => Promise<void>) | null = null;
  let unsubscribedCount = 0;

  const shown: ShowNotificationOptions[] = [];
  const closed: string[] = [];
  const badges: number[] = [];
  const listeners = new Set<(press: NotificationPress) => void>();

  const native: NativeNotificationsLike = {
    permission: () => (permissionImpl ? permissionImpl() : Promise.resolve(perm)),
    requestPermission: () => {
      if (requestImpl) return requestImpl();
      if (nextRequest instanceof Error) return Promise.reject(nextRequest);
      perm = nextRequest;
      return Promise.resolve(nextRequest);
    },
    show: (options) => {
      shown.push(options);
      return showImpl ? showImpl(options) : Promise.resolve(true);
    },
    close: (id) => {
      closed.push(id);
      return Promise.resolve();
    },
    closeAll: () => Promise.resolve(),
    setBadge: (count) => {
      badges.push(count);
      return setBadgeImpl ? setBadgeImpl(count) : Promise.resolve();
    },
    on: (event: NotificationsEvent, listener: (press: NotificationPress) => void) => {
      if (event !== "press") return () => {};
      listeners.add(listener);
      return () => {
        unsubscribedCount += 1;
        listeners.delete(listener);
      };
    },
  };

  return {
    native,
    shown,
    closed,
    badges,
    listenerCount: () => listeners.size,
    unsubscribedCount: () => unsubscribedCount,
    emitPress: (id: string, action: string | null = null) => {
      for (const listener of [...listeners]) {
        listener({ id, action });
      }
    },
    setPermissionValue: (value: NotificationPermission) => {
      perm = value;
    },
    setNextRequest: (value: NotificationPermission | Error) => {
      nextRequest = value;
    },
    setPermissionImpl: (fn: (() => Promise<NotificationPermission>) | null) => {
      permissionImpl = fn;
    },
    setRequestImpl: (fn: (() => Promise<NotificationPermission>) | null) => {
      requestImpl = fn;
    },
    setShowImpl: (fn: ((options: ShowNotificationOptions) => Promise<boolean>) | null) => {
      showImpl = fn;
    },
    setBadgeImpl: (fn: ((count: number) => Promise<void>) | null) => {
      setBadgeImpl = fn;
    },
  };
}

function createMemoryStorage(): AsyncStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
    removeItem: async (key) => {
      map.delete(key);
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("NSH native notifications", () => {
  test("hydrates async permission values for default, granted, denied, and unavailable", async () => {
    const cases: Array<{
      nativeValue: NotificationPermission;
      expected: NotificationCapabilities["getPermission"] extends () => infer R ? R : never;
    }> = [
      { nativeValue: "default", expected: "default" },
      { nativeValue: "granted", expected: "granted" },
      { nativeValue: "denied", expected: "denied" },
      { nativeValue: "unavailable", expected: "unsupported" },
    ];

    for (const entry of cases) {
      const fake = createFakeNativeNotifications(entry.nativeValue);
      const caps = createBrowserNotificationCapabilities({
        native: fake.native,
        hostContext: { isDesktop: true, os: "macos" },
      });
      expect(caps.getPermission()).toBe("default");
      const refreshed = await caps.refreshPermission!();
      expect(refreshed).toBe(entry.expected);
      expect(caps.getPermission()).toBe(entry.expected);
    }

    // Rejected permission() degrades safely to unsupported.
    const failing = createFakeNativeNotifications("granted");
    failing.setPermissionImpl(() => Promise.reject(new Error("ERR_ACCESS_DENIED")));
    const failingCaps = createBrowserNotificationCapabilities({
      native: failing.native,
      hostContext: { isDesktop: true, os: "macos" },
    });
    expect(await failingCaps.refreshPermission!()).toBe("unsupported");
    expect(failingCaps.getPermission()).toBe("unsupported");
  });

  test("requestPermission transitions default to granted or denied and returns macOS desktop copy", async () => {
    const allowFake = createFakeNativeNotifications("default");
    allowFake.setNextRequest("granted");
    const allowCaps = createBrowserNotificationCapabilities({
      native: allowFake.native,
      hostContext: { isDesktop: true, os: "macos" },
    });
    const allowed = await applyNotificationModeChange("notifications-and-sound", allowCaps);
    expect(allowed).toEqual({
      ok: true,
      mode: "notifications-and-sound",
      permissionState: "granted",
    });
    expect(allowCaps.getPermission()).toBe("granted");

    const denyFake = createFakeNativeNotifications("default");
    denyFake.setNextRequest("denied");
    const denyCaps = createBrowserNotificationCapabilities({
      native: denyFake.native,
      hostContext: { isDesktop: true, os: "macos" },
    });
    const denied = await applyNotificationModeChange("notifications", denyCaps);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.permissionState).toBe("denied");
      expect(denied.message).toContain("System Settings");
      expect(denied.message).not.toContain("HTTPS");
    }
    expect(denyCaps.getPermission()).toBe("denied");

    const macUnavailableMsg = resolvePermissionDeniedMessage("unsupported", {
      isDesktop: true,
      os: "macos",
    });
    expect(macUnavailableMsg).toContain("unsigned");
    expect(macUnavailableMsg).not.toContain("HTTPS");

    const webUnavailableMsg = resolvePermissionDeniedMessage("unsupported", {
      isDesktop: false,
      os: "linux",
    });
    expect(webUnavailableMsg).toContain("HTTPS");
  });

  test("createNotificationSettings hydrates async permission on mount without clobbering selectMode", async () => {
    let resolveInitial!: (value: NotificationPermission) => void;
    const fake = createFakeNativeNotifications("default");
    fake.setPermissionImpl(
      () =>
        new Promise<NotificationPermission>((resolve) => {
          resolveInitial = resolve;
        }),
    );
    fake.setNextRequest("granted");

    const caps = createBrowserNotificationCapabilities({
      native: fake.native,
      hostContext: { isDesktop: true, os: "macos" },
    });
    const settings = createNotificationSettings(caps, createMemoryStorage());

    expect(settings.permission()).toBe("default");
    await settings.selectMode("notifications");
    expect(settings.permission()).toBe("granted");

    // Stale initial permission() resolving afterward must not overwrite granted state.
    resolveInitial("denied");
    await flushMicrotasks();
    expect(settings.permission()).toBe("granted");
  });

  test("encodes and decodes notification ids for warm and cold-start press navigation", () => {
    const threadTarget: NotificationTarget = {
      environmentId: "env_1",
      projectId: "proj_1",
      threadId: "thread_42",
      attentionKey: null,
    };
    const encoded = encodeNotificationId("deadbeef", threadTarget, false);
    expect(decodeNotificationId(encoded)).toEqual(threadTarget);

    const attentionTarget: NotificationTarget = {
      environmentId: "env_1",
      projectId: null,
      threadId: "worker_9",
      attentionKey: "env_1:worker_9:secret_request:s1" as NotificationTarget["attentionKey"],
    };
    const encodedAttention = encodeNotificationId("cafebabe", attentionTarget, false);
    expect(decodeNotificationId(encodedAttention)).toEqual(attentionTarget);

    expect(encodeNotificationId("shorttag", threadTarget, true)).toBe("shorttag");
    expect(decodeNotificationId("shorttag")).toBeNull();
    expect(decodeNotificationId("cgear:not-json")).toBeNull();
    expect(decodeNotificationId("cgear:[]")).toBeNull();
  });

  test("dispatches via native show(), preserves replaced id, handles warm & cold press, and unsubscribes on dispose", async () => {
    const fake = createFakeNativeNotifications("granted");
    const baseCaps = createBrowserNotificationCapabilities({
      native: fake.native,
      hostContext: { isDesktop: true, os: "macos" },
    });
    await baseCaps.refreshPermission!();

    let focusedCount = 0;
    const caps: NotificationCapabilities = {
      ...baseCaps,
      isWindowFocused: () => false,
      focusWindow: () => {
        focusedCount += 1;
      },
      playSound: () => false,
    };
    const opened: NotificationTarget[] = [];
    const coordinator = createThreadNotificationCoordinator({
      capabilities: caps,
      onOpen: (target) => opened.push(target),
      completionAutoDismissMs: 0,
    });
    expect(fake.listenerCount()).toBe(1);

    const prefs: ThreadNotificationPreferences = {
      mode: "notifications-and-sound",
      inAppEnabled: false,
      onlyWhenNeeded: false,
    };
    const observe = (threads: ThreadShell[], pendingAttention: PendingAttentionItem[]) =>
      coordinator.observe({
        environments: [
          {
            environmentId: ENV,
            connectionState: "connected",
            threads,
            getThreadDetail: () => null,
            isThreadUnread: () => true,
            shellHydrated: true,
            pendingAttention,
            topicTitle: () => "Release Topic",
          },
        ],
        activeEnvironmentId: ENV,
        activeThreadId: "other",
        scopedProject: null,
        snoozeEntries: {},
        nowMs: Date.parse("2026-12-28T00:00:00Z"),
        preferences: prefs,
      });

    observe([thread("t1", "running")], []);
    observe([thread("t1", "idle")], []);
    expect(fake.shown.length).toBe(1);
    const first = fake.shown[0]!;
    expect(first.title).toBe("Thread completed");
    expect(first.body).toBe("Title t1");
    // When Web Audio playSound returns false, macOS native notification plays system sound.
    expect(first.silent).toBe(false);
    expect("data" in first).toBe(false);
    expect(fake.badges).toEqual([1]);

    // Replacing the same notification id must not close the new notification when the old handle closes.
    const sameThreadTarget: NotificationTarget = {
      environmentId: ENV,
      projectId: "proj_1",
      threadId: "t1",
      attentionKey: null,
    };
    const oldHandle = caps.showSystemNotification({
      title: "Thread completed",
      body: "First",
      tag: "tag1",
      silent: true,
      requireInteraction: false,
      target: sameThreadTarget,
    });
    const newHandle = caps.showSystemNotification({
      title: "Thread completed",
      body: "Updated",
      tag: "tag1",
      silent: true,
      requireInteraction: false,
      target: sameThreadTarget,
    });
    expect(oldHandle).not.toBeNull();
    expect(newHandle).not.toBeNull();
    const secondId = fake.shown[1]!.id;
    const thirdId = fake.shown[2]!.id;
    expect(secondId).toBe(first.id);
    expect(thirdId).toBe(first.id);
    oldHandle!.close();
    expect(fake.closed).toEqual([]);
    // Closing the active handle dismisses the id once.
    newHandle!.close();
    expect(fake.closed).toEqual([first.id]);

    // Show a fresh alert via coordinator and verify warm press closes it and clears badge.
    const t2Target: NotificationTarget = {
      environmentId: ENV,
      projectId: "proj_1",
      threadId: "t2",
      attentionKey: null,
    };
    const t2Id = encodeNotificationId("t2", t2Target, false);
    observe([thread("t2", "running")], []);
    observe([thread("t2", "idle")], []);
    fake.closed.length = 0;
    fake.emitPress(t2Id);
    expect(opened).toEqual([t2Target]);
    expect(focusedCount).toBe(1);
    expect(fake.closed).toEqual([t2Id]);
    expect(fake.badges[fake.badges.length - 1]).toBe(0);

    // Cold-start press (no in-memory click handler) decodes the id and navigates.
    const coldTarget: NotificationTarget = {
      environmentId: "env_cold",
      projectId: "proj_cold",
      threadId: "thread_cold",
      attentionKey: null,
    };
    fake.emitPress(encodeNotificationId("cold", coldTarget, false));
    expect(opened).toEqual([t2Target, coldTarget]);
    expect(focusedCount).toBe(2);

    // Disposing unsubscribes from Notifications.on("press").
    coordinator.dispose();
    expect(fake.listenerCount()).toBe(0);
    expect(fake.unsubscribedCount()).toBe(1);
  });

  test("setBadge updates and clears native Dock badge and ignores rejections and invalid counts", async () => {
    const fake = createFakeNativeNotifications("granted");
    const caps = createBrowserNotificationCapabilities({
      native: fake.native,
      hostContext: { isDesktop: true, os: "macos" },
    });

    caps.setBadge(3);
    caps.setBadge(0);
    caps.setBadge(-2);
    caps.setBadge(2.9);
    caps.setBadge(Number.NaN);
    expect(fake.badges).toEqual([3, 0, 0, 2, 0]);

    fake.setBadgeImpl(() => Promise.reject(new Error("permission denied")));
    expect(() => caps.setBadge(5)).not.toThrow();
    await flushMicrotasks();

    fake.setBadgeImpl(() => {
      throw new Error("sync failure");
    });
    expect(() => caps.setBadge(4)).not.toThrow();
  });

  test("falls back to browser Notification when native Notifications is absent", async () => {
    const host = globalThis as {
      Notification?: unknown;
      isSecureContext?: unknown;
    };
    const prevNotification = host.Notification;
    const prevSecure = host.isSecureContext;
    const created: Array<{ title: string; body?: string }> = [];
    class FakeBrowserNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string }) {
        created.push({ title, body: options?.body });
      }
      close() {}
    }
    host.Notification = FakeBrowserNotification;
    host.isSecureContext = true;
    try {
      const caps = createBrowserNotificationCapabilities({
        native: null,
        hostContext: { isDesktop: false, os: "linux" },
      });
      expect(caps.getPermission()).toBe("granted");
      expect(await caps.refreshPermission!()).toBe("granted");
      const handle = caps.showSystemNotification({
        title: "Browser alert",
        body: "Hello",
        tag: "tag_b",
        silent: true,
        requireInteraction: false,
      });
      expect(handle).not.toBeNull();
      expect(created).toEqual([{ title: "Browser alert", body: "Hello" }]);
    } finally {
      host.Notification = prevNotification;
      host.isSecureContext = prevSecure;
    }
  });
});

describe("threadNotifications scaling & streaming isolation", () => {
  test("omitting isThreadUnread uses O(1) thread unread evaluation and skips textDelta re-sweeps", () => {
    const store = new EnvironmentStore(ENV);
    const baseThread: ThreadShell = {
      ...thread("t1", "running"),
      lastActivityAt: "2026-12-28T00:00:05Z",
    };
    const otherThread: ThreadShell = {
      ...thread("t2", "idle"),
    };
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [
        {
          id: "proj_1",
          title: "Proj",
          workspaceRoot: "/tmp/p",
          defaultModelSelection: null,
          createdAt: "2026-12-28T00:00:00Z",
          updatedAt: "2026-12-28T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [baseThread, otherThread],
    });
    store.applyThreadMessage("t1", {
      type: "snapshot",
      seq: 1,
      detail: {
        thread: baseThread,
        runs: [],
        items: [],
        pendingRequests: [],
        delegatedTasks: [],
        checkpoints: [],
        seq: 1,
      },
    });

    const shown: Array<{ title: string; body: string }> = [];
    const caps: NotificationCapabilities = {
      getPermission: () => "granted",
      requestPermission: async () => "granted",
      showSystemNotification: (req) => {
        shown.push({ title: req.title, body: req.body });
        return { close: () => {}, onClick: () => {} };
      },
      unlockAudio: () => {},
      playSound: () => false,
      setBadge: () => {},
      isWindowFocused: () => false,
      focusWindow: () => {},
      isWindows: () => false,
    };
    const coordinator = createThreadNotificationCoordinator({
      capabilities: caps,
      onOpen: () => {},
    });

    let sweeps = 0;
    const sweep = computed(() => {
      sweeps += 1;
      coordinator.observe({
        environments: [
          {
            environmentId: ENV,
            connectionState: store.connectionState(),
            threads: store.threads(),
            getThreadDetail: (id) => store.getThreadDetailForLifecycle(id),
            shellHydrated: store.shellHydrated(),
            pendingAttention: store.pendingAttention(),
            topicTitle: () => null,
          },
        ],
        activeEnvironmentId: ENV,
        activeThreadId: "other",
        scopedProject: null,
        snoozeEntries: {},
        nowMs: Date.parse("2026-12-28T00:00:10Z"),
        preferences: { mode: "notifications", inAppEnabled: false, onlyWhenNeeded: false },
      });
      return sweeps;
    });

    try {
      store.connectionState.set("connected");
      const baselineSweeps = sweep();

      for (let i = 0; i < 50; i += 1) {
        store.applyThreadMessage("t1", {
          type: "textDelta",
          seq: 1,
          threadId: "t1",
          runId: "r1",
          itemId: "i1",
          delta: `chunk-${i}`,
          isReasoning: false,
        });
        sweep();
      }

      // Per-token textDeltas MUST NOT trigger any notification coordinator re-sweep.
      expect(sweeps).toBe(baselineSweeps);

      // Thread completing via shell update triggers a single sweep and notification.
      store.applyShellMessage({
        type: "threadUpserted",
        seq: 2,
        thread: { ...baseThread, status: "idle", updatedAt: "2026-12-28T00:00:12Z" },
      });
      sweep();
      expect(sweeps).toBe(baselineSweeps + 1);
      expect(shown.length).toBe(1);
      expect(shown[0]?.title).toBe("Thread completed");
    } finally {
      coordinator.dispose();
    }
  });
});
