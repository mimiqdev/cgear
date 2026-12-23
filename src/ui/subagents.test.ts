import { describe, expect, test } from "nsh/test";

import type {
  DelegatedTaskRecord,
  ProviderInstanceDescriptor,
  RunRecord,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime";
import {
  buildSubagentContextKey,
  deliveryNoteForTask,
  findOwnerTaskForChild,
  formatSubagentElapsed,
  formatSubagentSummaryFooter,
  resolveOpenParentAction,
  resolveSubagentModelMeta,
  resolveSubagentStopTarget,
  SubagentCancelTracker,
  summarizeSubagents,
  wakePolicyLabel,
} from "./subagents";

const BASE_TIME = "2026-12-23T10:00:00Z";

function makeProvider(
  instanceId: string,
  displayName: string,
  models: ProviderInstanceDescriptor["models"],
): ProviderInstanceDescriptor {
  return {
    instanceId,
    driver: instanceId === "codex" ? "codex" : "pi",
    displayName,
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
    models,
  };
}

function makeThread(
  id: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId: "proj-1",
    title: id,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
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
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    archivedAt: null,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  parentThreadId: string,
  childThreadId: string,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId,
    parentThreadId,
    parentRunId: "p-run-1",
    childThreadId,
    childRunId: `${childThreadId}-run-1`,
    title: `Task ${taskId}`,
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workState: "working",
    status: "running",
    hasPendingQuestion: false,
    hasPendingApproval: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    completedAt: null,
    ...overrides,
  };
}

function makeRun(
  id: string,
  threadId: string,
  overrides: Partial<RunRecord> = {},
): RunRecord {
  return {
    id,
    threadId,
    ordinal: 1,
    status: "running",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    requestedAt: BASE_TIME,
    startedAt: "2026-12-23T10:00:02Z",
    completedAt: null,
    error: null,
    ...overrides,
  };
}

function makeDetail(
  thread: ThreadShell,
  overrides: Partial<ThreadDetail> = {},
): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
    ...overrides,
  };
}

function makeStore(
  threads: ThreadShell[],
  details: ThreadDetail[],
  providers: ProviderInstanceDescriptor[] = [
    makeProvider("codex", "Codex", [
      {
        id: "gpt-6",
        label: "GPT-6",
        isDefault: true,
        options: [
          {
            id: "reasoningEffort",
            values: ["low", "medium", "high", "xhigh"],
            default: "medium",
          },
        ],
      },
    ]),
    makeProvider("pi", "Pi", [
      {
        id: "default",
        label: "Pi default",
        isDefault: true,
        options: [{ id: "thinking", values: ["off", "low", "high"], default: "off" }],
      },
    ]),
  ],
): EnvironmentStore {
  const store = new EnvironmentStore("env-1");
  store.setProviders(providers);
  store.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: [],
    threads,
  });
  for (const detail of details) {
    store.applyThreadMessage(detail.thread.id, {
      type: "snapshot",
      seq: 2,
      detail,
    });
  }
  return store;
}

describe("subagents model & effort resolution", () => {
  test("resolves catalog model label, effort label, and provider label", () => {
    const store = makeStore([], []);
    const meta = resolveSubagentModelMeta(store, {
      instanceId: "codex",
      model: "gpt-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    expect(meta).toEqual({
      instanceId: "codex",
      modelLabel: "GPT-6",
      effortLabel: "High",
      providerLabel: "Codex",
    });
  });

  test("falls back to explicit effort option when model is absent from catalog", () => {
    const store = makeStore([], []);
    const meta = resolveSubagentModelMeta(store, {
      instanceId: "codex",
      model: "gpt-unlisted",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
    expect(meta?.modelLabel).toBe("gpt-unlisted");
    expect(meta?.effortLabel).toBe("Extra high");
  });

  test("returns null effortLabel when model declares no effort option and none is set", () => {
    const store = makeStore([], [], [
      makeProvider("pi", "Pi", [{ id: "plain", label: "Plain", options: [] }]),
    ]);
    const meta = resolveSubagentModelMeta(store, { instanceId: "pi", model: "plain" });
    expect(meta?.modelLabel).toBe("Plain");
    expect(meta?.effortLabel).toBeNull();
  });
});

describe("resolveSubagentStopTarget", () => {
  test("prefers delegatedTaskCancel for active delegated task including pending approval", () => {
    const task = makeTask("task-1", "parent-1", "child-1", {
      hasPendingApproval: true,
      childRunId: "child-run-1",
    });
    const child = makeThread("child-1", {
      status: "waiting_approval",
      activeRunId: "child-run-1",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
    });
    expect(
      resolveSubagentStopTarget({ task, childThread: child, active: true }),
    ).toEqual({
      kind: "delegatedTask",
      parentThreadId: "parent-1",
      taskId: "task-1",
      childThreadId: "child-1",
      runId: "child-run-1",
    });
  });

  test("uses runInterrupt when child thread moved to a follow-up run after task settled", () => {
    const task = makeTask("task-1", "parent-1", "child-1", {
      status: "completed",
      workState: "completed",
      childRunId: "child-run-1",
      completedAt: "2026-12-23T10:01:00Z",
    });
    const child = makeThread("child-1", {
      status: "running",
      activeRunId: "child-run-2",
    });
    expect(
      resolveSubagentStopTarget({ task, childThread: child, active: true }),
    ).toEqual({
      kind: "run",
      threadId: "child-1",
      runId: "child-run-2",
    });
  });

  test("uses runInterrupt when non-terminal task child started a different active run", () => {
    const task = makeTask("task-1", "parent-1", "child-1", {
      status: "running",
      workState: "working",
      childRunId: "child-run-1",
    });
    const child = makeThread("child-1", {
      status: "running",
      activeRunId: "child-run-2",
    });
    expect(
      resolveSubagentStopTarget({ task, childThread: child, active: true }),
    ).toEqual({
      kind: "run",
      threadId: "child-1",
      runId: "child-run-2",
    });
  });

  test("returns null for terminal task with idle thread", () => {
    const task = makeTask("task-1", "parent-1", "child-1", {
      status: "completed",
      workState: "result_available",
      completedAt: "2026-12-23T10:01:00Z",
    });
    const child = makeThread("child-1", { status: "idle", activeRunId: null });
    expect(resolveSubagentStopTarget({ task, childThread: child, active: false })).toBeNull();
  });
});

describe("summarizeSubagents", () => {
  test("collects approval vs question, nested lineage, branch diff, A24 notes, and timing", () => {
    const parent = makeThread("parent-1", {
      workspace: { mode: "shared", backend: "git-worktree", rootPath: "/repo", branch: "main" },
    });
    const childApproval = makeThread("child-a", {
      title: "Approval worker",
      status: "waiting_approval",
      activeRunId: "child-a-run-1",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      workspace: { mode: "worktree", backend: "git-worktree", rootPath: "/wt/a", branch: "wt/child-a" },
      updatedAt: "2026-12-23T10:02:00Z",
    });
    const grandChild = makeThread("grand-1", {
      title: "Nested worker",
      status: "running",
      activeRunId: "grand-1-run-1",
      lineage: { parentThreadId: "child-a", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      updatedAt: "2026-12-23T10:03:00Z",
    });
    const childQuestion = makeThread("child-q", {
      title: "Question worker",
      status: "running",
      activeRunId: "child-q-run-1",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      updatedAt: "2026-12-23T10:01:00Z",
    });
    const childDone = makeThread("child-done", {
      title: "Done worker",
      status: "idle",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      updatedAt: "2026-12-23T10:04:00Z",
    });

    const parentDetail = makeDetail(parent, {
      delegatedTasks: [
        makeTask("t-a", "parent-1", "child-a", {
          title: "Approval worker",
          hasPendingApproval: true,
          workState: "waiting_for_children",
          updatedAt: "2026-12-23T10:02:00Z",
        }),
        makeTask("t-q", "parent-1", "child-q", {
          title: "Question worker",
          hasPendingQuestion: true,
          wakePolicy: "settled_only",
          updatedAt: "2026-12-23T10:01:00Z",
        }),
        makeTask("t-done", "parent-1", "child-done", {
          title: "Done worker",
          status: "completed",
          workState: "result_available",
          observedByParentRunId: undefined,
          wakePolicy: "silent",
          updatedAt: "2026-12-23T10:04:00Z",
          completedAt: "2026-12-23T10:04:00Z",
        }),
      ],
    });
    const childADetail = makeDetail(childApproval, {
      runs: [makeRun("child-a-run-1", "child-a")],
      delegatedTasks: [
        makeTask("t-grand", "child-a", "grand-1", {
          title: "Nested worker",
          updatedAt: "2026-12-23T10:03:00Z",
        }),
      ],
    });

    const store = makeStore(
      [parent, childApproval, grandChild, childQuestion, childDone],
      [parentDetail, childADetail],
    );
    const summary = summarizeSubagents(store, "parent-1");

    expect(summary.totalCount).toBe(4);
    expect(summary.runningCount).toBe(3);
    expect(summary.waitingApprovalCount).toBe(1);
    expect(summary.waitingQuestionCount).toBe(1);
    expect(summary.resultReadyCount).toBe(1);
    expect(summary.entries.map((entry) => entry.id)).toEqual([
      "child-a",
      "grand-1",
      "child-q",
      "child-done",
    ]);

    const a = summary.entries[0]!;
    expect(a.attentionKind).toBe("approval");
    expect(a.progressLabel).toBe("Needs approval");
    expect(a.effortLabel).toBe("High");
    expect(a.modelLabel).toBe("GPT-6");
    expect(a.branch).toBe("wt/child-a");
    expect(a.depth).toBe(0);
    expect(a.childCount).toBe(1);
    expect(a.startedAt).toBe("2026-12-23T10:00:02Z");
    expect(a.stopTarget?.kind).toBe("delegatedTask");

    const g = summary.entries[1]!;
    expect(g.depth).toBe(1);
    expect(g.parentThreadId).toBe("child-a");

    const q = summary.entries[2]!;
    expect(q.attentionKind).toBe("question");
    expect(q.progressLabel).toBe("Needs input");
    expect(wakePolicyLabel(q.wakePolicy)).toBe("On settle");

    const d = summary.entries[3]!;
    expect(d.progressLabel).toBe("Result ready");
    expect(d.stopTarget).toBeNull();
    expect(wakePolicyLabel(d.wakePolicy)).toBe("Silent");

    expect(formatSubagentSummaryFooter(summary)).toBe(
      "1 running · 1 needs approval · 1 needs input · 1 result ready · 4 subagents",
    );
    expect(findOwnerTaskForChild(store, "grand-1", "parent-1")?.taskId).toBe("t-grand");
  });

  test("handles malformed lineage cycles without looping", () => {
    const a = makeThread("a", {
      lineage: { parentThreadId: "b", relationshipToParent: "subagent", rootThreadId: "a" },
    });
    const b = makeThread("b", {
      lineage: { parentThreadId: "a", relationshipToParent: "subagent", rootThreadId: "a" },
    });
    const store = makeStore([a, b], []);
    const summary = summarizeSubagents(store, "a");
    expect(summary.entries.map((e) => e.id)).toEqual(["b"]);
  });

  test("formats delivery notes accurately", () => {
    expect(deliveryNoteForTask({ completionDelivery: { state: "pending" } })).toBe("Unobserved");
    expect(deliveryNoteForTask({ completionDelivery: { state: "claimed", runId: "queue" },
      observedByParentRunId: "queue", workState: "completed" })).toBe("Awaiting delivery");
    expect(deliveryNoteForTask({ completionDelivery: { state: "delivered", runId: "run" } })).toBe("Delivered");
    expect(deliveryNoteForTask({ completionDelivery: { state: "acknowledged", observedByRunId: "reader" } })).toBe("Acknowledged");
    expect(deliveryNoteForTask({ completionDelivery: { state: "disposed" } })).toBe("Dismissed");
    expect(
      deliveryNoteForTask({ workState: "completed", observedByParentRunId: "p-run-2" }),
    ).toBe("Delivered");
    expect(
      deliveryNoteForTask({ workState: "completed", notificationDisposedAt: BASE_TIME }),
    ).toBe("Dismissed");
    expect(
      deliveryNoteForTask({
        workState: "completed",
        observedByParentRunId: "p-run-2",
        notificationDisposedAt: BASE_TIME,
      }),
    ).toBe("Observed · dismissed");
    expect(deliveryNoteForTask({ workState: "result_available" })).toBeNull();
  });
});

describe("SubagentCancelTracker", () => {
  test("deduplicates across list and pane views and isolates errors per context", () => {
    const tracker = new SubagentCancelTracker();
    const target = {
      kind: "delegatedTask" as const,
      parentThreadId: "parent-1",
      taskId: "task-1",
      childThreadId: "child-1",
      runId: "child-run-1",
    };
    const listCtx = buildSubagentContextKey("env-1", "parent-1");
    const otherCtx = buildSubagentContextKey("env-1", "parent-2");

    const lockKey = tracker.begin("env-1", target, listCtx);
    expect(lockKey).not.toBeNull();
    // Second cancel for same target or same child thread is blocked.
    expect(tracker.begin("env-1", target, listCtx)).toBeNull();
    expect(tracker.isChildLocked("env-1", "child-1")).toBe(true);
    expect(tracker.isChildLocked("env-2", "child-1")).toBe(false);

    // Accepting keeps lock until authoritative store reaches terminal.
    tracker.markAccepted(lockKey!);
    expect(tracker.isLocked("env-1", target)).toBe(true);

    // Failed attempt on another task writes error only to its own context.
    const otherTarget = {
      kind: "run" as const,
      threadId: "child-x",
      runId: "run-x",
    };
    const otherLock = tracker.begin("env-1", otherTarget, otherCtx);
    expect(otherLock).not.toBeNull();
    tracker.markFailed(otherLock!, otherCtx, "network down");
    expect(tracker.getContextError(otherCtx)).toBe("network down");
    expect(tracker.getContextError(listCtx)).toBeNull();

    // Terminal delegated task prunes the settled lock so future follow-up runs can stop.
    const settledStore = makeStore(
      [makeThread("parent-1"), makeThread("child-1", { status: "interrupted" })],
      [
        makeDetail(makeThread("parent-1"), {
          delegatedTasks: [
            makeTask("task-1", "parent-1", "child-1", {
              status: "cancelled",
              workState: "cancelled",
              completedAt: "2026-12-23T10:01:00Z",
            }),
          ],
        }),
      ],
    );
    tracker.prune("env-1", settledStore);
    expect(tracker.isLocked("env-1", target)).toBe(false);
    expect(
      tracker.isLocked("env-1", {
        kind: "run",
        threadId: "child-1",
        runId: "child-run-2",
      }),
    ).toBe(false);
  });
});

describe("resolveOpenParentAction & formatSubagentElapsed", () => {
  test("never returns a no-op open-parent action", () => {
    expect(
      resolveOpenParentAction({
        ownerParentId: "parent-1",
        activeMainThreadId: "parent-1",
        subagentThreadId: "child-1",
        hasCustomCallback: false,
        hasOpenInMainView: true,
      }),
    ).toEqual({ parentThreadId: "parent-1", mode: "already-active" });

    expect(
      resolveOpenParentAction({
        ownerParentId: "parent-1",
        activeMainThreadId: "other-thread",
        subagentThreadId: "child-1",
        hasCustomCallback: false,
        hasOpenInMainView: true,
      }),
    ).toEqual({ parentThreadId: "parent-1", mode: "main" });

    expect(
      resolveOpenParentAction({
        ownerParentId: "parent-1",
        activeMainThreadId: "parent-1",
        subagentThreadId: "child-1",
        hasCustomCallback: true,
        hasOpenInMainView: true,
      }),
    ).toEqual({ parentThreadId: "parent-1", mode: "callback" });

    expect(
      resolveOpenParentAction({
        ownerParentId: null,
        activeMainThreadId: "child-1",
        subagentThreadId: "child-1",
        hasCustomCallback: true,
        hasOpenInMainView: true,
      }),
    ).toBeNull();
  });

  test("formats elapsed durations without fabricating missing timestamps", () => {
    const start = Date.parse("2026-12-23T10:00:00Z");
    expect(formatSubagentElapsed(null, null, start, true)).toBeNull();
    expect(formatSubagentElapsed("2026-12-23T10:00:00Z", null, start + 500, true)).toBe("<1s");
    expect(formatSubagentElapsed("2026-12-23T10:00:00Z", null, start + 15_000, true)).toBe("15s");
    expect(
      formatSubagentElapsed(
        "2026-12-23T10:00:00Z",
        "2026-12-23T10:02:05Z",
        start + 999_000,
        false,
      ),
    ).toBe("2m 5s");
    expect(
      formatSubagentElapsed(
        "2026-12-23T10:00:00Z",
        "2026-12-23T11:03:00Z",
        start,
        false,
      ),
    ).toBe("1h 3m");
  });
});
