// Pure recipient eligibility, normalization, and label logic for the Topic composer
// recipient switcher (Issue #417).

import type {
  DelegatedTaskRecord,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { displayWorkerRole } from "./topicDagLogic";

export type TopicRecipient =
  | { readonly kind: "lead" }
  | { readonly kind: "all" }
  | { readonly kind: "worker"; readonly threadId: ThreadId };

export const DEFAULT_TOPIC_RECIPIENT: TopicRecipient = { kind: "lead" };

export interface TopicRecipientWorkerOption {
  readonly threadId: ThreadId;
  readonly label: string;
  readonly fullTitle: string;
  readonly role: string | null;
  readonly status: ThreadShell["status"];
  readonly providerId: string | null;
  readonly isRunning: boolean;
}

export interface ResolveTopicRecipientsInput {
  readonly topic: Pick<TopicShell, "leadThreadId" | "projects"> | null;
  readonly threads: readonly ThreadShell[];
  readonly delegatedTasks: readonly DelegatedTaskRecord[];
}

function isHandoffLocked(thread: ThreadShell): boolean {
  const status = thread.handoff?.status;
  return status === "released" || status === "offered" || status === "transferring";
}

function isThreadRunning(thread: ThreadShell): boolean {
  return (
    thread.activeRunId !== null ||
    thread.status === "running" ||
    thread.status === "waiting_approval"
  );
}

function latestTasksByChildId(
  tasks: readonly DelegatedTaskRecord[],
): Map<ThreadId, DelegatedTaskRecord> {
  const map = new Map<ThreadId, DelegatedTaskRecord>();
  for (const task of tasks) {
    const existing = map.get(task.childThreadId);
    if (
      existing === undefined ||
      task.updatedAt > existing.updatedAt ||
      (task.updatedAt === existing.updatedAt && task.createdAt > existing.createdAt)
    ) {
      map.set(task.childThreadId, task);
    }
  }
  return map;
}

function shortWorkerLabel(role: string | null, title: string): string {
  if (role !== null && role.trim() !== "") return role.trim();
  const trimmed = title.trim();
  if (trimmed === "") return "Worker";
  return trimmed.length > 22 ? `${trimmed.slice(0, 21).trimEnd()}…` : trimmed;
}

/**
 * Resolves eligible active non-blind Worker threads for a Topic composer recipient switcher.
 * Mirrors backend `is_eligible_broadcast_worker`:
 * - Direct non-side-chat children of `topic.leadThreadId`
 * - Strictly excludes `contextPolicy === "blind"` and tasks with `reviewTarget`
 * - Excludes archived, settled, or handoff-locked threads
 * - When idle, excludes workers whose latest delegated task is `cancelled` or `accepted`
 * Sorted stably by `createdAt` ascending (tie-break by `id`) so pills never jump while running.
 */
export function resolveEligibleTopicWorkers(
  input: ResolveTopicRecipientsInput,
): TopicRecipientWorkerOption[] {
  const topic = input.topic;
  if (topic === null) return [];

  const boundProjectIds = new Set((topic.projects ?? []).map((b) => b.projectId));
  const latestByChild = latestTasksByChildId(input.delegatedTasks);
  const candidates: Array<{ createdAt: string; option: TopicRecipientWorkerOption }> = [];

  for (const thread of input.threads) {
    if (thread.id === topic.leadThreadId) continue;
    if (thread.lineage.parentThreadId !== topic.leadThreadId) continue;
    if (thread.sideChat === true) continue;
    if (thread.contextPolicy === "blind") continue;
    if (thread.archivedAt !== null) continue;
    if (thread.settledAt !== undefined) continue;
    if (isHandoffLocked(thread)) continue;
    if (thread.projectId !== null && !boundProjectIds.has(thread.projectId)) continue;

    const latestTask = latestByChild.get(thread.id);
    if (latestTask?.reviewTarget !== undefined) continue;

    const isRunning = isThreadRunning(thread);
    if (!isRunning && latestTask !== undefined) {
      if (latestTask.status === "cancelled") continue;
      if (latestTask.acceptance?.state === "accepted") continue;
    }

    const role = displayWorkerRole(latestTask?.role);
    const fullTitle = latestTask?.title?.trim() || thread.title?.trim() || role || "Worker";
    candidates.push({
      createdAt: thread.createdAt,
      option: {
        threadId: thread.id,
        label: shortWorkerLabel(role, fullTitle),
        fullTitle,
        role,
        status: thread.status,
        providerId:
          latestTask?.modelSelection?.instanceId ?? thread.providerInstanceId ?? null,
        isRunning,
      },
    });
  }

  candidates.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.option.threadId < b.option.threadId
      ? -1
      : a.option.threadId > b.option.threadId
        ? 1
        : 0;
  });

  return candidates.map((entry) => entry.option);
}

export function normalizeTopicRecipient(
  current: TopicRecipient,
  workers: readonly TopicRecipientWorkerOption[],
): TopicRecipient {
  if (current.kind === "lead") return current;
  if (current.kind === "all") {
    return workers.length > 0 ? current : DEFAULT_TOPIC_RECIPIENT;
  }
  return workers.some((worker) => worker.threadId === current.threadId)
    ? current
    : DEFAULT_TOPIC_RECIPIENT;
}

export function topicRecipientKey(recipient: TopicRecipient): string {
  if (recipient.kind === "lead") return "lead";
  if (recipient.kind === "all") return "all";
  return `worker:${recipient.threadId}`;
}

export function resolveTopicRecipientPlaceholder(
  recipient: TopicRecipient,
  workers: readonly TopicRecipientWorkerOption[],
): string | null {
  if (recipient.kind === "lead") return null;
  if (recipient.kind === "all") {
    if (workers.length === 0) return null;
    return `Broadcast to Lead & ${workers.length} worker${workers.length === 1 ? "" : "s"}…`;
  }
  const target = workers.find((worker) => worker.threadId === recipient.threadId);
  if (target === undefined) return null;
  return `Message @${target.label}…`;
}

export function resolveTopicRecipientPrimaryLabel(
  recipient: TopicRecipient,
  workers: readonly TopicRecipientWorkerOption[],
  targetAction: "send" | "steer" | "queue" = "send",
): string | null {
  if (recipient.kind === "lead") return null;
  if (recipient.kind === "all") {
    if (workers.length === 0) return null;
    return `Broadcast to Lead & ${workers.length} (Enter)`;
  }
  const target = workers.find((worker) => worker.threadId === recipient.threadId);
  if (target === undefined) return null;
  if (targetAction === "steer") return `Steer @${target.label} (Enter)`;
  if (targetAction === "queue") return `Queue for @${target.label} (Enter)`;
  return `Send to @${target.label} (Enter)`;
}
