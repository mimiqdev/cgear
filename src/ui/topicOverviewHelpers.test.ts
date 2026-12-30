import { describe, expect, test } from "nsh/test";

import type { DelegatedTaskRecord } from "../contracts";
import {
  attentionDismissKey,
  isTaskDismissible,
  loadDismissedTopicAlerts,
  saveDismissedTopicAlerts,
} from "./topicOverviewHelpers";

function makeTask(overrides: Partial<DelegatedTaskRecord> = {}): DelegatedTaskRecord {
  return {
    taskId: "dt_1",
    parentThreadId: "th_lead",
    parentRunId: "run_lead",
    childThreadId: "th_worker_1",
    childRunId: "run_worker_1",
    title: "Run checks",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: "failed",
    status: "failed",
    hasPendingApproval: false,
    hasPendingQuestion: false,
    createdAt: "2026-12-30T00:00:00Z",
    updatedAt: "2026-12-30T00:05:00Z",
    completedAt: "2026-12-30T00:05:00Z",
    ...overrides,
  };
}

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

describe("topicOverviewHelpers alert dismissal", () => {
  test("keys dismissals by taskId, status, updatedAt, and acceptance state", () => {
    const failed = makeTask();
    expect(attentionDismissKey(failed)).toBe("dt_1:failed:2026-12-30T00:05:00Z:");

    const updated = makeTask({ updatedAt: "2026-12-30T00:06:00Z" });
    expect(attentionDismissKey(updated)).not.toBe(attentionDismissKey(failed));

    const withAcceptance = makeTask({
      status: "completed",
      acceptance: { policy: { acceptor: "user" }, state: "pending" },
    });
    expect(attentionDismissKey(withAcceptance)).toBe(
      "dt_1:completed:2026-12-30T00:05:00Z:pending",
    );

    const accepted = makeTask({
      status: "completed",
      acceptance: { policy: { acceptor: "user" }, state: "accepted" },
    });
    expect(attentionDismissKey(accepted)).not.toBe(attentionDismissKey(withAcceptance));
  });

  test("forbids dismissing actively running or queued tasks", () => {
    expect(isTaskDismissible(makeTask({ status: "running" }))).toBe(false);
    expect(isTaskDismissible(makeTask({ status: "queued" }))).toBe(false);
    expect(isTaskDismissible(makeTask({ status: "failed" }))).toBe(true);
    expect(isTaskDismissible(makeTask({ status: "cancelled" }))).toBe(true);
    expect(isTaskDismissible(makeTask({ status: "completed" }))).toBe(true);
  });

  test("persists and reloads dismissed alert keys per topic", () => {
    const storage = createMemoryStorage();
    const key = attentionDismissKey(makeTask());
    saveDismissedTopicAlerts("topic-a", new Set([key]), storage);

    expect(storage.data.has("cgear.ui.dismissedTopicAlerts.topic-a")).toBe(true);
    expect([...loadDismissedTopicAlerts("topic-a", storage)]).toEqual([key]);
    expect([...loadDismissedTopicAlerts("topic-b", storage)]).toEqual([]);

    saveDismissedTopicAlerts("topic-a", new Set(), storage);
    expect(storage.data.has("cgear.ui.dismissedTopicAlerts.topic-a")).toBe(false);
  });
});
