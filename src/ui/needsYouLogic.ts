import type {
  AttentionRequestKind,
  CommandReceipt,
  EnvironmentId,
  OrchestrationCommand,
  PeerLinkRecord,
  PendingAttentionItem,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";

/**
 * Stable identity key for a pending attention item:
 * `(environmentId, threadId, requestKind, requestId)`.
 * Never uses array index so multi-device concurrent resolutions never shift focus onto the wrong card.
 */
export type AttentionKey = string;

export function attentionItemKey(
  environmentId: EnvironmentId,
  item: Pick<PendingAttentionItem, "threadId" | "requestKind" | "requestId">,
): AttentionKey {
  return `${environmentId}\0${item.threadId}\0${item.requestKind}\0${item.requestId}`;
}

export interface ScopedAttentionItem {
  key: AttentionKey;
  environmentId: EnvironmentId;
  environmentName: string;
  stale: boolean;
  item: PendingAttentionItem;
  topicTitle?: string;
  threadTitle?: string;
  /** Populated when the owning Topic spans >= 2 repositories so multi-repo cards show repo context. */
  projectTitle?: string;
}

// Peer links relay attention summaries, but responses require a direct connection.
export function remoteAttentionBlocker(
  entry: ScopedAttentionItem,
  target: { connectionState(): string; threads(): readonly Pick<ThreadShell, "id">[] } | null,
): string | null {
  const id = entry.item.targetEnvironmentId;
  if (!id || id === entry.environmentId) return null;
  if (!target) return `Pair with execution host ${id} to handle this request.`;
  if (target.connectionState() !== "connected") return `Reconnect to execution host ${id} to handle this request.`;
  if (!target.threads().some((thread) => thread.id === entry.item.threadId)) {
    return `Worker unavailable on ${id}. Check access or wait for sync.`;
  }
  return null;
}

/**
 * The read-only route to a request on a host this client is not connected to: through the peer
 * link that the reporting environment holds to the execution host. Null when the request is local,
 * already reachable directly, or no active link leads there.
 */
export function linkedAttentionTarget(
  entry: ScopedAttentionItem,
  viaLinks: readonly PeerLinkRecord[],
): { viaEnvironmentId: EnvironmentId; link: PeerLinkRecord; remoteThreadId: ThreadId } | null {
  const id = entry.item.targetEnvironmentId;
  if (!id || id === entry.environmentId) return null;
  const link = viaLinks.find((candidate) => candidate.peerEnvironmentId === id && !candidate.revokedAt);
  return link ? { viaEnvironmentId: entry.environmentId, link, remoteThreadId: entry.item.threadId } : null;
}

export interface AttentionFocusResolution {
  focused: ScopedAttentionItem | null;
  focusedIndex: number;
  focusedKey: AttentionKey | null;
  /** True when the user was anchored on an item and the list just drained to empty. */
  shouldReturnToLead: boolean;
}

/**
 * Reconciles the currently anchored attention key against the latest list of items.
 * - Preserves exact identity across concurrent insertions/resolutions by other devices.
 * - Falls back to index 0 only if the anchored item itself disappeared while others remain.
 * - Signals `shouldReturnToLead = true` when the list drains from non-empty (anchored) to empty.
 */
export function reconcileAttentionFocus(
  items: readonly ScopedAttentionItem[],
  anchoredKey: AttentionKey | null,
): AttentionFocusResolution {
  if (items.length === 0) {
    return {
      focused: null,
      focusedIndex: -1,
      focusedKey: null,
      shouldReturnToLead: anchoredKey !== null,
    };
  }
  if (anchoredKey !== null) {
    const idx = items.findIndex((entry) => entry.key === anchoredKey);
    if (idx !== -1) {
      return {
        focused: items[idx]!,
        focusedIndex: idx,
        focusedKey: anchoredKey,
        shouldReturnToLead: false,
      };
    }
  }
  const first = items[0]!;
  return {
    focused: first,
    focusedIndex: 0,
    focusedKey: first.key,
    shouldReturnToLead: false,
  };
}

/**
 * Steps focus forward (`delta = 1`) or backward (`delta = -1`) across attention items with wrap-around.
 */
export function stepAttentionFocus(
  items: readonly ScopedAttentionItem[],
  anchoredKey: AttentionKey | null,
  delta: -1 | 1,
): AttentionFocusResolution {
  if (items.length === 0) {
    return {
      focused: null,
      focusedIndex: -1,
      focusedKey: null,
      shouldReturnToLead: false,
    };
  }
  const currentIdx =
    anchoredKey !== null ? items.findIndex((entry) => entry.key === anchoredKey) : -1;
  const baseIdx = currentIdx === -1 ? 0 : currentIdx;
  const nextIdx = (baseIdx + delta + items.length) % items.length;
  const next = items[nextIdx]!;
  return {
    focused: next,
    focusedIndex: nextIdx,
    focusedKey: next.key,
    shouldReturnToLead: false,
  };
}

/**
 * Four-dimensional orthogonal Topic status:
 * - `automation`: whether automatic wakeups/continuations are active or paused.
 * - `execution`: whether Lead or any Topic Worker is actively running/waiting or errored.
 * - `attentionCount`: number of unresolved `PendingAttentionItem`s for this Topic.
 * - `connection`: whether the owning environment stream is live or stale/disconnected.
 *
 * All four dimensions are independent: e.g., `paused` + `running` + `attentionCount > 0` + `stale`
 * can legitimately coexist at the same time.
 */
export interface FourDimTopicStatus {
  automation: "active" | "paused";
  execution: "running" | "error" | "idle";
  attentionCount: number;
  connection: "live" | "stale";
}

export function computeFourDimTopicStatus(input: {
  topic: Pick<TopicShell, "automationPaused">;
  leadThread: Pick<ThreadShell, "status"> | null;
  workerThreads: readonly Pick<ThreadShell, "status">[];
  attentionCount: number;
  isConnected: boolean;
}): FourDimTopicStatus {
  const automation: "active" | "paused" = input.topic.automationPaused ? "paused" : "active";
  const allThreads: readonly Pick<ThreadShell, "status">[] = [
    ...(input.leadThread ? [input.leadThread] : []),
    ...input.workerThreads,
  ];
  const anyRunning = allThreads.some(
    (t) => t.status === "running" || t.status === "waiting_approval",
  );
  const anyError = allThreads.some((t) => t.status === "error" || t.status === "interrupted");
  const execution: "running" | "error" | "idle" = anyRunning
    ? "running"
    : anyError
      ? "error"
      : "idle";
  return {
    automation,
    execution,
    attentionCount: Math.max(0, input.attentionCount),
    connection: input.isConnected ? "live" : "stale",
  };
}

/**
 * Re-summarize button for an interrupted-summary item, or null when it has none.
 * A queued or running re-summarize keeps the item visible with the button disabled.
 */
export function resummarizeAction(
  entry: Pick<ScopedAttentionItem, "item" | "stale">,
  requestInFlight = false,
): { label: string; disabled: boolean } | null {
  const summary = entry.item.interruptedSummary;
  if (entry.item.requestKind !== "summary_interrupted" || summary === undefined || entry.stale) {
    return null;
  }
  return summary.recoveryRunId === undefined
    ? { label: "Re-summarize", disabled: requestInFlight }
    : { label: "Re-summarizing…", disabled: true };
}

/**
 * Schedules a Lead summary of this item's persisted result. Resolves to the reason when
 * the server refuses (for example a stale result), after refetching the authoritative
 * projection: a refusal means this card may be out of date.
 */
export async function dispatchResummarize(
  dispatch: (
    environmentId: EnvironmentId,
    command: Extract<OrchestrationCommand, { type: "leadResummarize" }>,
  ) => Promise<CommandReceipt>,
  entry: Pick<ScopedAttentionItem, "environmentId" | "item">,
  refresh: (environmentId: EnvironmentId) => Promise<void>,
): Promise<string | null> {
  const summary = entry.item.interruptedSummary;
  if (summary === undefined) return null;
  try {
    const receipt = await dispatch(entry.environmentId, {
      type: "leadResummarize",
      commandId: crypto.randomUUID(),
      threadId: entry.item.threadId,
      runId: crypto.randomUUID(),
      results: [{ taskId: entry.item.requestId, childRunId: summary.childRunId }],
    });
    if (receipt.status !== "rejected") return null;
    await refresh(entry.environmentId).catch(() => undefined);
    return receipt.error ?? "Re-summarize was rejected.";
  } catch (error) {
    await refresh(entry.environmentId).catch(() => undefined);
    return error instanceof Error ? error.message : String(error);
  }
}

export function formatAttentionKindLabel(kind: AttentionRequestKind): string {
  switch (kind) {
    case "command":
      return "Command approval";
    case "file_change":
      return "File change";
    case "file_read":
      return "File read";
    case "permission":
      return "Permission";
    case "mcp_elicitation":
      return "MCP input";
    case "user_input":
      return "Question";
    case "secret_request":
      return "Secret";
    case "automation_paused":
      return "Paused";
    case "summary_interrupted":
      return "Summary interrupted";
  }
}

export function isHighAttentionKind(kind: AttentionRequestKind): boolean {
  return (
    kind === "secret_request" ||
    kind === "command" ||
    kind === "file_change" ||
    kind === "permission" ||
    kind === "summary_interrupted"
  );
}

/**
 * Parses a `cgear://thread/<threadId>` deep link. Returns `null` for any other scheme or
 * empty/malformed target so callers never act on invalid links.
 */
export function parseCgearThreadLink(href: string): ThreadId | null {
  const trimmed = href.trim();
  const prefix = "cgear://thread/";
  if (!trimmed.startsWith(prefix)) return null;
  const rest = trimmed.slice(prefix.length);
  const rawId = rest.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (rawId === "" || rawId.includes("/") || /\s/.test(rawId)) return null;
  return rawId as ThreadId;
}

/**
 * Anti-hallucination resolver for `cgear://thread/<threadId>`: only resolves to a real
 * non-archived thread present in the local store.
 */
export function resolveCgearThreadLink(
  href: string,
  knownThreads: readonly ThreadShell[],
): ThreadShell | null {
  const targetId = parseCgearThreadLink(href);
  if (targetId === null) return null;
  return (
    knownThreads.find(
      (t) => t.id === targetId && (t.archivedAt === undefined || t.archivedAt === null),
    ) ?? null
  );
}

export function filterAttentionByTopic(
  items: readonly ScopedAttentionItem[],
  topicFilter: { environmentId: EnvironmentId; topicId: TopicId } | null,
): ScopedAttentionItem[] {
  if (topicFilter === null) return [...items];
  return items.filter(
    (entry) =>
      entry.environmentId === topicFilter.environmentId &&
      entry.item.topicId === topicFilter.topicId,
  );
}
