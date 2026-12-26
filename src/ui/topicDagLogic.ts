import type {
  DelegatedTaskRecord,
  PendingAttentionItem,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";

export interface TopicDagNode {
  id: string;
  threadId: ThreadId;
  label: string;
  role: string;
  kind: "lead" | "worker";
  status: "running" | "completed" | "failed" | "idle";
  needsYou: boolean;
  attentionCount: number;
  layer: number;
  parentRunId?: string;
  projectTitle?: string;
}

export interface TopicDagEdge {
  fromNodeId: string;
  toNodeId: string;
  label?: string;
}

export interface TopicWorkerDag {
  nodes: TopicDagNode[];
  edges: TopicDagEdge[];
  layers: TopicDagNode[][];
}

/**
 * Pure deterministic DAG builder from existing `delegated_tasks` + `PendingAttentionItem` projections.
 * - Layer 0: Topic Lead root node
 * - Layer 1+: Workers grouped chronologically by `parentRunId` wave (or parent-child edges)
 * - Highlights any node with unresolved attention items via `needsYou = true`
 */
export function buildTopicWorkerDag(input: {
  topic: Pick<TopicShell, "id" | "title" | "leadThreadId" | "automationPaused">;
  leadThread: Pick<ThreadShell, "id" | "status"> | null;
  workers: readonly DelegatedTaskRecord[];
  attentionItems: readonly PendingAttentionItem[];
  projectTitlesByThread?: ReadonlyMap<ThreadId, string>;
}): TopicWorkerDag {
  const attentionByThread = new Map<ThreadId, number>();
  for (const item of input.attentionItems) {
    attentionByThread.set(item.threadId, (attentionByThread.get(item.threadId) ?? 0) + 1);
  }

  const leadStatus: TopicDagNode["status"] =
    input.leadThread?.status === "running" || input.leadThread?.status === "waiting_approval"
      ? "running"
      : input.leadThread?.status === "error" || input.leadThread?.status === "interrupted"
        ? "failed"
        : "idle";
  const leadAttention = attentionByThread.get(input.topic.leadThreadId) ?? 0;

  const leadNode: TopicDagNode = {
    id: `lead:${input.topic.leadThreadId}`,
    threadId: input.topic.leadThreadId,
    label: input.topic.title,
    role: input.topic.automationPaused ? "Lead (Paused)" : "Lead",
    kind: "lead",
    status: leadStatus,
    needsYou: leadAttention > 0,
    attentionCount: leadAttention,
    layer: 0,
  };

  // Assign waves (layers 1..K) in chronological order of distinct parentRunId so parallel
  // sibling Workers appear side-by-side in the same layer and sequential waves stack cleanly.
  const sortedWorkers = [...input.workers].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  const waveLayerByParentRun = new Map<string, number>();
  let nextLayer = 1;
  for (const w of sortedWorkers) {
    const waveKey = w.parentRunId || "wave_default";
    if (!waveLayerByParentRun.has(waveKey)) {
      waveLayerByParentRun.set(waveKey, nextLayer);
      nextLayer += 1;
    }
  }

  const nodes: TopicDagNode[] = [leadNode];
  const edges: TopicDagEdge[] = [];

  for (const w of sortedWorkers) {
    const waveKey = w.parentRunId || "wave_default";
    const layer = waveLayerByParentRun.get(waveKey) ?? 1;
    const explicitAttn = attentionByThread.get(w.childThreadId) ?? 0;
    const attnCount =
      explicitAttn > 0 ? explicitAttn : w.hasPendingApproval || w.hasPendingQuestion ? 1 : 0;
    const status: TopicDagNode["status"] =
      w.status === "running" || w.status === "queued"
        ? "running"
        : w.status === "failed" || w.status === "cancelled" || w.status === "interrupted"
          ? "failed"
          : "completed";
    const nodeId = `worker:${w.taskId}`;
    const projectTitle = input.projectTitlesByThread?.get(w.childThreadId);
    nodes.push({
      id: nodeId,
      threadId: w.childThreadId,
      label: w.title || w.role || w.childThreadId,
      role: w.role ?? "worker",
      kind: "worker",
      status,
      needsYou: attnCount > 0,
      attentionCount: attnCount,
      layer,
      parentRunId: w.parentRunId,
      ...(projectTitle !== undefined ? { projectTitle } : {}),
    });
    edges.push({
      fromNodeId: leadNode.id,
      toNodeId: nodeId,
      ...(w.role ? { label: w.role } : {}),
    });
  }

  const maxLayer = nodes.reduce((acc, n) => Math.max(acc, n.layer), 0);
  const layers: TopicDagNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) {
    layers[n.layer]!.push(n);
  }

  return { nodes, edges, layers };
}
