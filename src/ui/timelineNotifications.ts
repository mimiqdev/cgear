import { projectDelegatedNotification } from "../runtime/delegatedNotification";
import type { Tone } from "./logic";
import { isTopicHandoffNotification } from "./topicHandoffLogic";
import type {
  ChatAttachment,
  IsoDateTime,
  RunId,
  ThreadId,
  TurnItem,
  TurnItemId,
} from "../contracts";

export type SubagentReturnMessage = Extract<TurnItem, { type: "user_message" }>;

export interface TimelineDelegationNotification {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly childThreadId: ThreadId | null;
  readonly createdAt: IsoDateTime;
  readonly text: string;
  readonly preview: string;
  readonly completedParentRunId?: RunId;
  readonly badge?: { label: string; tone: Tone };
  readonly attachments: readonly ChatAttachment[];
}

export interface TimelineDelegationNotificationGroup {
  readonly key: string;
  readonly notifications: readonly TimelineDelegationNotification[];
}

/**
 * Delegated returns are persisted as server-authored agent user messages naming the
 * child thread or the set of tasks represented by a combined result. MCP child prompts also name a sender thread but use
 * `creationSource: "mcp"`, so they stay regular task messages.
 */
export function isSubagentReturnMessage(item: TurnItem): item is SubagentReturnMessage {
  if (item.type === "user_message" && isTopicHandoffNotification(item.notification)) {
    return false;
  }
  return (
    item.type === "user_message" &&
    item.createdBy === "agent" &&
    item.creationSource === "server" &&
    (!!item.senderThreadId?.trim() ||
      (item.notification?.kind === "delegated_task" && item.notification.taskIds.length > 1))
  );
}

/**
 * Whether a server-authored notification item stays visible in the timeline even
 * while its associated wake run is still queued or cancelled before starting.
 */
export function isVisibleWhileRunQueued(item: TurnItem): boolean {
  if (
    item.type === "user_message" &&
    item.createdBy === "agent" &&
    item.creationSource === "server" &&
    isTopicHandoffNotification(item.notification)
  ) {
    return true;
  }
  return isSubagentReturnMessage(item);
}

export function delegationNotificationPreview(text: string): string {
  const firstLine = text.trimStart().split(/\r?\n/, 1)[0]?.trim();
  return firstLine === undefined || firstLine === ""
    ? "Agent returned with no text."
    : firstLine;
}

export function deriveDelegationNotification(
  item: TurnItem,
): TimelineDelegationNotification | null {
  if (!isSubagentReturnMessage(item)) return null;
  // Sender metadata determines presentation. Only a recorded notification can
  // establish what happened. A task's current status may have changed since.
  const source = projectDelegatedNotification(item)?.source;
  let badge: TimelineDelegationNotification["badge"];
  if (source?.kind === "delegated_question") {
    badge = { label: source.requestKind === "user-input" ? "Question" : "Approval", tone: "warning" };
  } else if (source?.kind === "delegated_task") {
    const status = source.status;
    badge = {
      label: status.charAt(0).toUpperCase() + status.slice(1),
      tone: status === "failed" ? "danger" : status === "completed" ? "success" : "neutral",
    };
  } else if (source?.kind === "topic_ask") {
    badge = { label: `Ask · ${source.sourceTopicTitle}`, tone: "warning" };
  } else if (source?.kind === "topic_ask_answer") {
    badge = {
      label: source.truncated
        ? `Answer · ${source.targetTopicTitle} (truncated)`
        : `Answer · ${source.targetTopicTitle}`,
      tone: "success",
    };
  }
  const preview =
    source?.kind === "topic_ask"
      ? `Cross-Topic ask from ${source.sourceTopicTitle}`
      : source?.kind === "topic_ask_answer"
        ? `Cross-Topic answer from ${source.targetTopicTitle}`
        : source?.kind === "delegated_task" || source?.kind === "delegated_question"
          ? (source.title.replace(/\s+/g, " ").trim() || "Subagent update")
          : delegationNotificationPreview(item.text);
  return {
    ...(badge ? { badge } : {}),
    ...(source?.kind === "delegated_task" && source.status === "completed" && source.taskIds.length > 0
      ? { completedParentRunId: source.parentRunId } : {}),
    id: item.id,
    threadId: item.threadId,
    runId: item.runId,
    childThreadId: source?.kind === "delegated_task" && source.taskIds.length > 1
      ? null : item.senderThreadId ?? null,
    createdAt: item.createdAt,
    text: item.text,
    preview,
    attachments: item.attachments ?? [],
  };
}

export function groupConsecutiveDelegationNotifications(
  items: readonly TurnItem[],
): TimelineDelegationNotificationGroup[] {
  const groups: TimelineDelegationNotificationGroup[] = [];
  let current: TimelineDelegationNotification[] = [];
  const flush = () => {
    if (current.length === 0) return;
    groups.push({
      key: `delegation-group:${current[0]!.id}`,
      notifications: current,
    });
    current = [];
  };
  for (const item of items) {
    const notification = deriveDelegationNotification(item);
    if (notification === null) {
      flush();
      continue;
    }
    current.push(notification);
  }
  flush();
  return groups;
}

// Group display only. The original run and item ids remain authoritative for
// citations, forks, search and accounting. Never move an assistant reply.
export function planWakeFolds(
  items: readonly TurnItem[],
  runs: ReadonlyMap<RunId, Pick<import("../contracts").RunRecord,
    "threadId" | "status" | "createdBy" | "creationSource">>,
  tasks: readonly Pick<import("../contracts").DelegatedTaskRecord,
    "taskId" | "parentThreadId" | "parentRunId" | "childThreadId">[],
) {
  const owner = new Map(tasks.map(task => [task.taskId, task]));
  const targetByRunId = new Map<RunId, RunId>();
  const folded = new Set<TurnItemId>();
  const atAnchor = new Map<TurnItemId, TimelineDelegationNotification[]>();
  let anchor: SubagentReturnMessage | null = null;
  let candidate: SubagentReturnMessage | null = null;
  for (const item of items) {
    if (item.type === "user_message") {
      const source = projectDelegatedNotification(item)?.source;
      const run = item.runId ? runs.get(item.runId) : undefined;
      if (anchor?.runId && item.runId && item.runId !== anchor.runId &&
          item.threadId === anchor.threadId && run?.threadId === item.threadId &&
          run.status === "completed" && run.createdBy === "agent" && run.creationSource === "server" &&
          source?.kind === "delegated_task" && source.status === "completed" &&
          source.parentRunId === anchor.runId && source.taskIds.length > 0 &&
          source.taskIds.every(id => {
            const task = owner.get(id);
            return task?.parentThreadId === item.threadId && task.parentRunId === source.parentRunId &&
              (source.taskIds.length > 1 || task.childThreadId === item.senderThreadId);
          })) {
        candidate = item;
      } else {
        candidate = null;
        anchor = item.createdBy === "user" ? item : null;
      }
      continue;
    }
    if (!anchor?.runId || !item.runId) continue;
    if (candidate?.runId === item.runId && item.type === "assistant_message" &&
        !item.streaming && item.text.trim() && item.threadId === anchor.threadId) {
      const row = deriveDelegationNotification(candidate);
      if (row) {
        const rows = atAnchor.get(anchor.id) ?? [];
        rows.push(row);
        atAnchor.set(anchor.id, rows);
        folded.add(candidate.id);
        targetByRunId.set(item.runId, anchor.runId);
      }
      candidate = null;
    } else if (item.runId !== candidate?.runId && item.runId !== anchor.runId &&
               targetByRunId.get(item.runId) !== anchor.runId) {
      anchor = null;
      candidate = null;
    }
  }
  return { atAnchor, folded, targetByRunId };
}
