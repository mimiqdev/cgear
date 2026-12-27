import type { DelegatedNotification, TurnItem } from "../contracts";

type Input = Extract<TurnItem, { type: "user_message" }>;

export type NotificationItem = Pick<Input, "id" | "threadId" | "runId" | "createdAt"> & {
  type: "notification";
  // A re-summarize request is the user's own message, never a notification.
  source: Exclude<DelegatedNotification, { kind: "result_recovery" }>;
  senderThreadId: string | null;
};

// Keep full prompts in the thread store for delivery and inspection. Never infer a
// notification from text, lineage alone, or an unrelated server-generated turn.
export function projectDelegatedNotification(item: TurnItem): NotificationItem | null {
  if (item.type !== "user_message" || item.createdBy !== "agent" ||
      item.creationSource !== "server" || !item.notification ||
      item.notification.kind === "result_recovery") return null;
  const { id, threadId, runId, createdAt, senderThreadId, notification } = item;
  const combined = notification.kind === "delegated_task" && notification.taskIds.length > 1;
  if (!combined && !senderThreadId?.trim()) return null;
  return { type: "notification", id, threadId, runId, createdAt,
    senderThreadId: combined ? null : senderThreadId!, source: notification };
}

// Match A46 for inputs present in the loaded window. An inline steer does not
// introduce a second turn, even when the original input was automated.
export function humanTurnStarts(items: readonly TurnItem[]): Set<string> {
  const seenRuns = new Set<string>();
  const starts = new Set<string>();
  for (const item of items) {
    if (item.type !== "user_message" && item.type !== "system_note") continue;
    if (item.runId !== null) {
      if (seenRuns.has(item.runId)) continue;
      seenRuns.add(item.runId);
    }
    if (item.type === "user_message" && item.createdBy === "user") starts.add(item.id);
  }
  return starts;
}
