import type {
  DelegatedNotification,
  IsoDateTime,
  TopicHandoffDeliverable,
  TopicHandoffId,
  TopicHandoffStatus,
  TopicId,
  TopicShell,
  TurnItem,
  TurnItemId,
} from "../contracts";
import type { Tone } from "./logic";

export type TopicHandoffNotification = Extract<
  DelegatedNotification,
  {
    kind:
      | "topic_handoff_outgoing"
      | "topic_handoff_incoming"
      | "topic_handoff_reply";
  }
>;

export interface TopicHandoffCardModel {
  readonly itemId: TurnItemId;
  readonly kind: TopicHandoffNotification["kind"];
  readonly handoffId: TopicHandoffId;
  readonly headerTitle: string;
  readonly directionBadge: { readonly label: string; readonly tone: Tone };
  readonly statusBadge: { readonly label: string; readonly tone: Tone };
  readonly sourceTopicId: TopicId;
  readonly sourceTopicTitle: string;
  readonly targetTopicId: TopicId;
  readonly targetTopicTitle: string;
  readonly senderAgent?: string;
  readonly hopDepth?: number;
  readonly rootHandoffId?: TopicHandoffId;
  readonly bodyLabel: string;
  readonly bodyText: string;
  readonly expectedOutput?: string;
  readonly deliverables: readonly TopicHandoffDeliverable[];
  readonly truncated: boolean;
  readonly totalBytes?: number;
  readonly acceptanceRequired: boolean;
  readonly createdAt: IsoDateTime;
  readonly jumpTargetTopicId: TopicId;
  readonly jumpLabel: string;
}

export const TOPIC_HANDOFF_BRIEF_PREVIEW_CHARS = 320;

export function isTopicHandoffNotification(
  notification: DelegatedNotification | undefined,
): notification is TopicHandoffNotification {
  return (
    notification !== undefined &&
    (notification.kind === "topic_handoff_outgoing" ||
      notification.kind === "topic_handoff_incoming" ||
      notification.kind === "topic_handoff_reply")
  );
}

export function trimHandoffPreview(
  text: string,
  maxChars = TOPIC_HANDOFF_BRIEF_PREVIEW_CHARS,
): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

export function formatTopicHandoffStatusBadge(
  status: TopicHandoffStatus,
): { readonly label: string; readonly tone: Tone } {
  switch (status) {
    case "pending_approval":
      return { label: "Pending approval", tone: "warning" };
    case "dispatched":
      return { label: "Dispatched", tone: "neutral" };
    case "replied":
      return { label: "Replied", tone: "success" };
    case "rejected":
      return { label: "Rejected", tone: "danger" };
    case "failed":
      return { label: "Failed", tone: "danger" };
  }
}

export function deriveTopicHandoffCard(
  item: TurnItem,
): TopicHandoffCardModel | null {
  if (
    item.type !== "user_message" ||
    item.createdBy !== "agent" ||
    item.creationSource !== "server" ||
    !isTopicHandoffNotification(item.notification)
  ) {
    return null;
  }

  const n = item.notification;
  if (n.kind === "topic_handoff_outgoing") {
    return {
      itemId: item.id,
      kind: n.kind,
      handoffId: n.handoffId,
      headerTitle: `${n.senderAgent} -> ${n.targetTopicTitle}`,
      directionBadge: { label: "Outgoing handoff", tone: "neutral" },
      statusBadge: formatTopicHandoffStatusBadge(n.status),
      sourceTopicId: n.sourceTopicId,
      sourceTopicTitle: n.sourceTopicTitle,
      targetTopicId: n.targetTopicId,
      targetTopicTitle: n.targetTopicTitle,
      senderAgent: n.senderAgent,
      hopDepth: n.hopDepth,
      rootHandoffId: n.rootHandoffId,
      bodyLabel: "Task brief",
      bodyText: trimHandoffPreview(n.taskBrief),
      expectedOutput: trimHandoffPreview(n.expectedOutput, 200),
      deliverables: [],
      truncated: false,
      acceptanceRequired: false,
      createdAt: n.createdAt,
      jumpTargetTopicId: n.targetTopicId,
      jumpLabel: `Open ${n.targetTopicTitle}`,
    };
  }

  if (n.kind === "topic_handoff_incoming") {
    return {
      itemId: item.id,
      kind: n.kind,
      handoffId: n.handoffId,
      headerTitle: `From ${n.sourceTopicTitle} : ${n.senderAgent}`,
      directionBadge: { label: "Incoming handoff", tone: "warning" },
      statusBadge: { label: `Hop ${n.hopDepth}`, tone: "neutral" },
      sourceTopicId: n.sourceTopicId,
      sourceTopicTitle: n.sourceTopicTitle,
      targetTopicId: n.targetTopicId,
      targetTopicTitle: n.targetTopicTitle,
      senderAgent: n.senderAgent,
      hopDepth: n.hopDepth,
      rootHandoffId: n.rootHandoffId,
      bodyLabel: "Task context",
      bodyText: trimHandoffPreview(n.taskBrief),
      expectedOutput: trimHandoffPreview(n.expectedOutput, 200),
      deliverables: [],
      truncated: false,
      acceptanceRequired: false,
      createdAt: n.createdAt,
      jumpTargetTopicId: n.sourceTopicId,
      jumpLabel: `Open ${n.sourceTopicTitle}`,
    };
  }

  return {
    itemId: item.id,
    kind: n.kind,
    handoffId: n.handoffId,
    headerTitle: `From ${n.targetTopicTitle} : Replied`,
    directionBadge: { label: "Auto-reply", tone: "success" },
    statusBadge: n.acceptanceRequired !== false
      ? { label: "Acceptance required", tone: "warning" }
      : { label: "Replied", tone: "success" },
    sourceTopicId: n.sourceTopicId,
    sourceTopicTitle: n.sourceTopicTitle,
    targetTopicId: n.targetTopicId,
    targetTopicTitle: n.targetTopicTitle,
    bodyLabel: "Reply summary",
    bodyText: n.replySummary.trim(),
    deliverables: n.deliverables ?? [],
    truncated: n.truncated,
    ...(n.totalBytes !== undefined ? { totalBytes: n.totalBytes } : {}),
    acceptanceRequired: n.acceptanceRequired !== false,
    createdAt: n.repliedAt,
    jumpTargetTopicId: n.targetTopicId,
    jumpLabel: `Open ${n.targetTopicTitle}`,
  };
}

/**
 * Formats provenance text for a deliverable attached to a handoff reply.
 */
export function formatDeliverableAttribution(
  deliverable: TopicHandoffDeliverable,
  fallbackTopicTitle: string,
): string {
  const origin = deliverable.sourceTopicTitle?.trim() || fallbackTopicTitle.trim();
  return origin ? `From ${origin}` : "";
}

/**
 * Resolves the Lead thread ID of the opposite Topic for a handoff card jump button.
 */
export function resolveTopicHandoffJumpThreadId(
  card: Pick<TopicHandoffCardModel, "jumpTargetTopicId">,
  topics: readonly Pick<TopicShell, "id" | "leadThreadId" | "status">[],
): string | null {
  const target = topics.find(
    (topic) => topic.id === card.jumpTargetTopicId && topic.status !== "archived",
  );
  return target?.leadThreadId ?? null;
}
