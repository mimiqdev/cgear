import type {
  EnvironmentId,
  OrchestrationCommand,
  PendingAttentionItem,
} from "../contracts";

/**
 * Stable identity key for a pending attention item:
 * `(environmentId, threadId, requestKind, requestId)`.
 */
export function attentionItemKey(
  environmentId: EnvironmentId,
  item: Pick<PendingAttentionItem, "threadId" | "requestKind" | "requestId">,
): string {
  return `${environmentId}\0${item.threadId}\0${item.requestKind}\0${item.requestId}`;
}

/** Oldest records are dropped past this many, so the set cannot grow with a long session. */
const RESOLUTION_LIMIT = 64;

/** True when an accepted `command` resolves `item`. */
export function commandResolvesAttention(
  command: OrchestrationCommand,
  item: PendingAttentionItem,
): boolean {
  switch (command.type) {
    case "runtimeRequestRespond":
    case "threadUserInputDismiss":
      return (
        item.threadId === command.threadId &&
        item.requestId === command.requestId &&
        item.requestKind !== "secret_request" &&
        item.requestKind !== "summary_interrupted" &&
        item.requestKind !== "automation_paused" &&
        item.requestKind !== "topic_ask_approval" &&
        item.requestKind !== "topic_handoff_approval" &&
        item.requestKind !== "acceptance_decision"
      );
    case "topicUpdate":
      return (
        command.automationPaused === false &&
        item.requestKind === "automation_paused" &&
        item.topicId === command.topicId
      );
    case "leadResummarize":
      return (
        item.requestKind === "summary_interrupted" &&
        item.threadId === command.threadId &&
        command.results.some((result) => result.taskId === item.requestId)
      );
    case "delegatedTaskRecordAcceptance":
      return (
        item.requestKind === "acceptance_decision" &&
        item.acceptanceDecision !== undefined &&
        item.acceptanceDecision.taskId === command.taskId &&
        item.acceptanceDecision.childRunId === command.childRunId &&
        (item.acceptanceDecision.revision ?? undefined) === (command.revision ?? undefined)
      );
    default:
      return false;
  }
}

export function withResolutions(
  resolved: ReadonlySet<string>,
  keys: readonly string[],
): ReadonlySet<string> {
  if (keys.length === 0) return resolved;
  const next = [...resolved].filter((key) => !keys.includes(key));
  next.push(...keys);
  return new Set(next.slice(-RESOLUTION_LIMIT));
}

export function withoutResolutions(
  resolved: ReadonlySet<string>,
  drop: (key: string) => boolean,
): ReadonlySet<string> {
  const next = [...resolved].filter((key) => !drop(key));
  return next.length === resolved.size ? resolved : new Set(next);
}
