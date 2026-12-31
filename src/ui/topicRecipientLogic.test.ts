import { describe, expect, test } from "nsh/test";

import type {
  DelegatedTaskRecord,
  ProjectId,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicProjectBinding,
} from "../contracts";
import {
  DEFAULT_TOPIC_RECIPIENT,
  normalizeTopicRecipient,
  resolveEligibleTopicWorkers,
  resolveTopicRecipientPlaceholder,
  resolveTopicRecipientPrimaryLabel,
  topicRecipientKey,
} from "./topicRecipientLogic";

const LEAD_ID = "th_lead" as ThreadId;
const BOUND_PROJECTS: TopicProjectBinding[] = [
  {
    topicId: "topic_1" as TopicId,
    projectId: "proj_1" as ProjectId,
    note: "main",
    isPrimary: true,
    addedAt: "2026-12-31T10:00:00.000Z",
  },
];

function makeThread(overrides: Partial<ThreadShell> & { id: string }): ThreadShell {
  return {
    id: overrides.id as ThreadId,
    projectId:
      "projectId" in overrides
        ? (overrides.projectId ?? null)
        : ("proj_1" as ThreadShell["projectId"]),
    title: overrides.title ?? overrides.id,
    modelSelection: {
      instanceId: "pi" as ThreadShell["modelSelection"]["instanceId"],
      model: "default",
    },
    providerInstanceId: "pi" as ThreadShell["providerInstanceId"],
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    lineage: overrides.lineage ?? {
      parentThreadId: LEAD_ID,
      relationshipToParent: "subagent",
      rootThreadId: LEAD_ID,
    },
    status: overrides.status ?? "idle",
    activeRunId: overrides.activeRunId ?? null,
    latestRunId: overrides.latestRunId ?? null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: overrides.createdAt ?? "2026-12-31T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-31T10:00:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    settledAt: overrides.settledAt,
    sideChat: overrides.sideChat,
    handoff: overrides.handoff,
    contextPolicy: overrides.contextPolicy ?? "normal",
  };
}

function makeTask(
  overrides: Partial<DelegatedTaskRecord> & { childThreadId: string },
): DelegatedTaskRecord {
  return {
    taskId: `dt_${overrides.childThreadId}` as DelegatedTaskRecord["taskId"],
    parentThreadId: LEAD_ID,
    parentRunId: "run_parent" as DelegatedTaskRecord["parentRunId"],
    childThreadId: overrides.childThreadId as ThreadId,
    childRunId: "run_child" as DelegatedTaskRecord["childRunId"],
    title: overrides.title ?? `Task ${overrides.childThreadId}`,
    role: overrides.role,
    modelSelection: {
      instanceId: "pi" as DelegatedTaskRecord["modelSelection"]["instanceId"],
      model: "default",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: overrides.workState ?? "working",
    status: overrides.status ?? "running",
    hasPendingQuestion: false,
    hasPendingApproval: false,
    wakePolicy: "on_complete",
    createdAt: overrides.createdAt ?? "2026-12-31T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-31T10:00:00.000Z",
    completedAt: null,
    acceptance: overrides.acceptance,
    reviewTarget: overrides.reviewTarget,
  };
}

describe("topicRecipientLogic", () => {
  test("excludes blind reviewers, reviewTarget tasks, archived, settled, sideChat, cancelled, and accepted idle workers", () => {
    const threads: ThreadShell[] = [
      makeThread({
        id: LEAD_ID,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: LEAD_ID },
      }),
      makeThread({
        id: "th_backend",
        title: "Implement API",
        status: "running",
        activeRunId: "run_1" as ThreadShell["activeRunId"],
        createdAt: "2026-12-31T10:01:00.000Z",
      }),
      makeThread({
        id: "th_frontend",
        title: "Build Composer Pill",
        status: "idle",
        createdAt: "2026-12-31T10:02:00.000Z",
      }),
      makeThread({
        id: "th_blind",
        title: "Blind Reviewer",
        contextPolicy: "blind",
        status: "running",
        activeRunId: "run_blind" as ThreadShell["activeRunId"],
      }),
      makeThread({
        id: "th_review_target",
        title: "Implicit Blind Review",
        contextPolicy: "normal",
        status: "running",
        activeRunId: "run_rt" as ThreadShell["activeRunId"],
      }),
      makeThread({
        id: "th_archived",
        archivedAt: "2026-12-31T10:03:00.000Z",
      }),
      makeThread({
        id: "th_settled",
        settledAt: "2026-12-31T10:03:00.000Z",
      }),
      makeThread({
        id: "th_side",
        sideChat: true,
      }),
      makeThread({
        id: "th_cancelled",
        status: "idle",
      }),
      makeThread({
        id: "th_accepted",
        status: "idle",
      }),
      makeThread({
        id: "th_other",
        lineage: {
          parentThreadId: "th_someone_else" as ThreadId,
          relationshipToParent: "subagent",
          rootThreadId: "th_someone_else" as ThreadId,
        },
      }),
    ];

    const delegatedTasks: DelegatedTaskRecord[] = [
      makeTask({ childThreadId: "th_backend", role: "backend", status: "running" }),
      makeTask({ childThreadId: "th_frontend", role: "worker", title: "Build Composer Pill", status: "completed" }),
      makeTask({ childThreadId: "th_blind", role: "reviewer", status: "running" }),
      makeTask({
        childThreadId: "th_review_target",
        role: "reviewer",
        status: "running",
        reviewTarget: {
          taskId: "dt_th_backend" as DelegatedTaskRecord["taskId"],
          childRunId: "run_backend" as DelegatedTaskRecord["childRunId"] & string,
        },
      }),
      makeTask({ childThreadId: "th_cancelled", status: "cancelled" }),
      makeTask({
        childThreadId: "th_accepted",
        status: "completed",
        acceptance: {
          policy: { acceptor: "user" },
          state: "accepted",
        },
      }),
    ];

    const workers = resolveEligibleTopicWorkers({
      topic: { leadThreadId: LEAD_ID, projects: BOUND_PROJECTS },
      threads,
      delegatedTasks,
    });

    expect(workers.map((w) => w.threadId)).toEqual(["th_backend", "th_frontend"]);
    expect(workers[0]?.label).toBe("backend");
    expect(workers[0]?.isRunning).toBe(true);
    expect(workers[1]?.label).toBe("Build Composer Pill");
    expect(workers[1]?.isRunning).toBe(false);
  });

  test("returns empty list when topic is null", () => {
    expect(
      resolveEligibleTopicWorkers({
        topic: null,
        threads: [makeThread({ id: "th_w1" })],
        delegatedTasks: [],
      }),
    ).toEqual([]);
  });

  test("defaults to lead and normalizes stale recipients back to lead", () => {
    const workers = resolveEligibleTopicWorkers({
      topic: { leadThreadId: LEAD_ID, projects: BOUND_PROJECTS },
      threads: [makeThread({ id: "th_w1", title: "Researcher" })],
      delegatedTasks: [makeTask({ childThreadId: "th_w1", role: "researcher" })],
    });

    expect(DEFAULT_TOPIC_RECIPIENT).toEqual({ kind: "lead" });
    expect(normalizeTopicRecipient({ kind: "all" }, workers)).toEqual({ kind: "all" });
    expect(normalizeTopicRecipient({ kind: "all" }, [])).toEqual({ kind: "lead" });
    expect(
      normalizeTopicRecipient({ kind: "worker", threadId: "th_w1" as ThreadId }, workers),
    ).toEqual({ kind: "worker", threadId: "th_w1" as ThreadId });
    expect(
      normalizeTopicRecipient({ kind: "worker", threadId: "th_gone" as ThreadId }, workers),
    ).toEqual({ kind: "lead" });
    expect(topicRecipientKey({ kind: "lead" })).toBe("lead");
    expect(topicRecipientKey({ kind: "all" })).toBe("all");
    expect(topicRecipientKey({ kind: "worker", threadId: "th_w1" as ThreadId })).toBe(
      "worker:th_w1",
    );
  });

  test("produces clear placeholders and send labels for all and specific worker targets", () => {
    const workers = resolveEligibleTopicWorkers({
      topic: { leadThreadId: LEAD_ID, projects: BOUND_PROJECTS },
      threads: [
        makeThread({ id: "th_w1", createdAt: "2026-12-31T10:01:00.000Z" }),
        makeThread({ id: "th_w2", createdAt: "2026-12-31T10:02:00.000Z" }),
      ],
      delegatedTasks: [
        makeTask({ childThreadId: "th_w1", role: "backend" }),
        makeTask({ childThreadId: "th_w2", role: "frontend" }),
      ],
    });

    expect(resolveTopicRecipientPlaceholder({ kind: "lead" }, workers)).toBeNull();
    expect(resolveTopicRecipientPlaceholder({ kind: "all" }, workers)).toBe(
      "Broadcast to Lead & 2 workers…",
    );
    expect(
      resolveTopicRecipientPlaceholder({ kind: "worker", threadId: "th_w1" as ThreadId }, workers),
    ).toBe("Message @backend…");

    expect(resolveTopicRecipientPrimaryLabel({ kind: "lead" }, workers)).toBeNull();
    expect(resolveTopicRecipientPrimaryLabel({ kind: "all" }, workers)).toBe(
      "Broadcast to Lead & 2 (Enter)",
    );
    expect(
      resolveTopicRecipientPrimaryLabel({ kind: "worker", threadId: "th_w2" as ThreadId }, workers),
    ).toBe("Send to @frontend (Enter)");
    expect(
      resolveTopicRecipientPrimaryLabel(
        { kind: "worker", threadId: "th_w2" as ThreadId },
        workers,
        "steer",
      ),
    ).toBe("Steer @frontend (Enter)");
    expect(
      resolveTopicRecipientPrimaryLabel(
        { kind: "worker", threadId: "th_w2" as ThreadId },
        workers,
        "queue",
      ),
    ).toBe("Queue for @frontend (Enter)");
  });

  test("excludes workers whose project is no longer bound to the Topic", () => {
    const threads: ThreadShell[] = [
      makeThread({ id: "th_bound", projectId: "proj_1" as ProjectId }),
      makeThread({ id: "th_unbound", projectId: "proj_removed" as ProjectId }),
      makeThread({ id: "th_standalone", projectId: null }),
    ];

    const workers = resolveEligibleTopicWorkers({
      topic: { leadThreadId: LEAD_ID, projects: BOUND_PROJECTS },
      threads,
      delegatedTasks: [],
    });
    expect(workers.map((w) => w.threadId)).toEqual(["th_bound", "th_standalone"]);

    const noProjects = resolveEligibleTopicWorkers({
      topic: { leadThreadId: LEAD_ID, projects: undefined },
      threads,
      delegatedTasks: [],
    });
    expect(noProjects.map((w) => w.threadId)).toEqual(["th_standalone"]);
  });
});
