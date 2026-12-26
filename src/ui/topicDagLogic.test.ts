import { describe, expect, test } from "nsh/test";

import type { DelegatedTaskRecord, PendingAttentionItem } from "../contracts";
import { buildTopicWorkerDag } from "./topicDagLogic";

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
});
