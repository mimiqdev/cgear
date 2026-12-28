import { describe, expect, test } from "nsh/test";

import type { PendingAttentionItem, ThreadShell } from "../contracts";
import { attentionItemKey } from "./needsYouLogic";
import {
  attentionLevel,
  createThreadNotificationCoordinator,
  type NotificationCapabilities,
  type NotificationObservedEnvironment,
  type NotificationTarget,
  type ThreadNotificationPreferences,
} from "./threadNotifications";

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
