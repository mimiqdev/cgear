import { projectDelegatedNotification } from "../runtime/delegatedNotification";
import type { Tone } from "./logic";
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
  return (
    item.type === "user_message" &&
    item.createdBy === "agent" &&
    item.creationSource === "server" &&
    (!!item.senderThreadId?.trim() ||
      (item.notification?.kind === "delegated_task" && item.notification.taskIds.length > 1))
  );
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
  }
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
    preview: source ? (source.title.replace(/\s+/g, " ").trim() || "Subagent update")
      : delegationNotificationPreview(item.text),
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
