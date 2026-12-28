import { describe, expect, test } from "nsh/test";

import type { DelegatedTaskRecord, PendingAttentionItem } from "../contracts";
import {
  buildTopicWorkerDag,
  buildTopicWorkerWaveGroups,
  displayWorkerRole,
  mapWorkerStatus,
  shouldShowStatusPill,
} from "./topicDagLogic";

function makeWorker(
  taskId: string,
  childThreadId: string,
  parentRunId: string,
  createdAt: string,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId,
    parentThreadId: "th_lead",
    parentRunId,
    childThreadId,
    childRunId: `run_${taskId}`,
    title: `Worker ${taskId}`,
    role: "implementation",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: "working",
    status: "running",
    hasPendingApproval: false,
    hasPendingQuestion: false,
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    ...overrides,
  };
}

describe("topicDagLogic", () => {
  test("groups parallel siblings into the same wave layer and highlights Needs You nodes", () => {
    const w1 = makeWorker("t1", "th_w1", "run_lead_1", "2026-12-26T10:00:00Z");
    const w2 = makeWorker("t2", "th_w2", "run_lead_1", "2026-12-26T10:00:01Z", {
      hasPendingApproval: true,
    });
    const w3 = makeWorker("t3", "th_w3", "run_lead_2", "2026-12-26T10:05:00Z", {
      status: "completed",
      workState: "completed",
    });

    const attn: PendingAttentionItem[] = [
      {
        threadId: "th_w2",
        topicId: "topic_1",
        requestKind: "secret_request",
        requestId: "sec_1",
        title: "API key",
        createdAt: "2026-12-26T10:01:00Z",
      },
    ];

    const dag = buildTopicWorkerDag({
      topic: {
        id: "topic_1",
        title: "Auth Migration",
        leadThreadId: "th_lead",
        automationPaused: false,
      },
      leadThread: { id: "th_lead", status: "idle" },
      workers: [w1, w2, w3],
      attentionItems: attn,
    });

    expect(dag.layers.length).toBe(3); // layer 0 = Lead, layer 1 = first run group (t1, t2), layer 2 = second run group (t3)
    expect(dag.layers[0]?.map((n) => n.kind)).toEqual(["lead"]);
    expect(dag.layers[1]?.map((n) => n.threadId)).toEqual(["th_w1", "th_w2"]);
    expect(dag.layers[2]?.map((n) => n.threadId)).toEqual(["th_w3"]);

    const w2Node = dag.nodes.find((n) => n.threadId === "th_w2");
    expect(w2Node?.needsYou).toBe(true);
    expect(w2Node?.attentionCount).toBe(1);

    const w1Node = dag.nodes.find((n) => n.threadId === "th_w1");
    expect(w1Node?.needsYou).toBe(false);
    expect(dag.edges.length).toBe(3);
  });

  test("groups waves by layout mode and filters generic roles and completed status pills", () => {
    const workers = [
      makeWorker("s1", "th_s1", "run_seq", "2026-12-26T10:00:00Z", {
        status: "completed",
        workState: "completed",
        role: "worker",
      }),
      makeWorker("p1", "th_p1", "run_par2", "2026-12-26T10:01:00Z", {
        status: "running",
        role: "implementation",
      }),
      makeWorker("p2", "th_p2", "run_par2", "2026-12-26T10:01:01Z", {
        status: "failed",
        workState: "failed",
        role: "research",
      }),
      makeWorker("r1", "th_r1", "run_rail4", "2026-12-26T10:02:00Z"),
      makeWorker("r2", "th_r2", "run_rail4", "2026-12-26T10:02:01Z"),
      makeWorker("r3", "th_r3", "run_rail4", "2026-12-26T10:02:02Z"),
      makeWorker("r4", "th_r4", "run_rail4", "2026-12-26T10:02:03Z"),
    ];

    const dag = buildTopicWorkerDag({
      topic: {
        id: "topic_1",
        title: "Execution Graph",
        leadThreadId: "th_lead",
        automationPaused: false,
      },
      leadThread: { id: "th_lead", status: "running" },
      workers,
      attentionItems: [],
    });

    const groups = buildTopicWorkerWaveGroups(dag);
    expect(groups.lead?.kind).toBe("lead");
    expect(groups.waves.map((w) => ({ index: w.index, isParallel: w.isParallel, layout: w.layout }))).toEqual([
      { index: 1, isParallel: false, layout: "single" },
      { index: 2, isParallel: true, layout: "columns" },
      { index: 3, isParallel: true, layout: "rail" },
    ]);

    expect(displayWorkerRole("worker")).toBeNull();
    expect(displayWorkerRole(" Worker ")).toBeNull();
    expect(displayWorkerRole("")).toBeNull();
    expect(displayWorkerRole("implementation")).toBe("implementation");

    expect(mapWorkerStatus("queued")).toBe("running");
    expect(mapWorkerStatus("interrupted")).toBe("failed");
    expect(mapWorkerStatus("completed")).toBe("completed");

    expect(shouldShowStatusPill("completed", false)).toBe(false);
    expect(shouldShowStatusPill("idle", false)).toBe(false);
    expect(shouldShowStatusPill("completed", true)).toBe(true);
    expect(shouldShowStatusPill("running", false)).toBe(true);
    expect(shouldShowStatusPill("failed", false)).toBe(true);
  });

  test("switches parallel waves between columns and rail based on viewport width", () => {
    const workers = [
      makeWorker("p1", "th_p1", "run_2", "2026-12-26T10:00:00Z"),
      makeWorker("p2", "th_p2", "run_2", "2026-12-26T10:00:01Z"),
      makeWorker("c1", "th_c1", "run_3", "2026-12-26T10:01:00Z"),
      makeWorker("c2", "th_c2", "run_3", "2026-12-26T10:01:01Z"),
      makeWorker("c3", "th_c3", "run_3", "2026-12-26T10:01:02Z"),
    ];
    const dag = buildTopicWorkerDag({
      topic: {
        id: "topic_1",
        title: "Responsive Graph",
        leadThreadId: "th_lead",
        automationPaused: false,
      },
      leadThread: { id: "th_lead", status: "idle" },
      workers,
      attentionItems: [],
    });

    expect(buildTopicWorkerWaveGroups(dag, 390).waves.map((w) => w.layout)).toEqual([
      "rail",
      "rail",
    ]);
    expect(buildTopicWorkerWaveGroups(dag, 679).waves.map((w) => w.layout)).toEqual([
      "rail",
      "rail",
    ]);
    expect(buildTopicWorkerWaveGroups(dag, 680).waves.map((w) => w.layout)).toEqual([
      "columns",
      "rail",
    ]);
    expect(buildTopicWorkerWaveGroups(dag, 899).waves.map((w) => w.layout)).toEqual([
      "columns",
      "rail",
    ]);
    expect(buildTopicWorkerWaveGroups(dag, 900).waves.map((w) => w.layout)).toEqual([
      "columns",
      "columns",
    ]);
  });
});
