import type {
  AttentionRequestKind,
  CommandReceipt,
  EnvironmentId,
  OrchestrationCommand,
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

export interface AttentionFocusResolution {
  focused: ScopedAttentionItem | null;
  focusedIndex: number;
  focusedKey: AttentionKey | null;
}

const NO_FOCUS: AttentionFocusResolution = { focused: null, focusedIndex: -1, focusedKey: null };

function focusAt(items: readonly ScopedAttentionItem[], index: number): AttentionFocusResolution {
  const focused = items[index];
  return focused === undefined ? NO_FOCUS : { focused, focusedIndex: index, focusedKey: focused.key };
}

/**
 * Locates the anchored request in the latest list. A null or vanished anchor resolves to
 * nothing: another request is never substituted, so a click or keystroke cannot land on it.
 */
export function reconcileAttentionFocus(
  items: readonly ScopedAttentionItem[],
  anchoredKey: AttentionKey | null,
): AttentionFocusResolution {
  return focusAt(items, items.findIndex((entry) => entry.key === anchoredKey));
}

/**
 * Steps focus forward (`delta = 1`) or backward (`delta = -1`) across attention items with wrap-around.
 */
export function stepAttentionFocus(
  items: readonly ScopedAttentionItem[],
  anchoredKey: AttentionKey | null,
  delta: -1 | 1,
): AttentionFocusResolution {
  const current = Math.max(0, items.findIndex((entry) => entry.key === anchoredKey));
  return focusAt(items, (current + delta + items.length) % items.length);
}

/** The request the Topic switcher presents. It outlives the item so a resolution stays visible. */
export interface AttentionAnchor {
  key: AttentionKey;
  threadId: ThreadId;
  requestId: string;
  createdAt: string;
}

export interface AttentionFocusState {
  /** The view the anchor belongs to; null until an explicit navigation is adopted by one. */
  viewKey: string | null;
  anchor: AttentionAnchor | null;
}

export const IDLE_ATTENTION_FOCUS: AttentionFocusState = { viewKey: null, anchor: null };

/** The Topic thread on screen and the attention known for its Topic. */
export interface AttentionView {
  environmentId: EnvironmentId;
  topicId: TopicId;
  threadId: ThreadId;
  isViewingWorker: boolean;
  /** False while the environment is disconnected or unhydrated, when the list proves nothing. */
  live: boolean;
  items: readonly ScopedAttentionItem[];
}

export function attentionViewKey(view: AttentionView): string {
  return `${view.environmentId}\0${view.topicId}\0${view.threadId}`;
}

function anchorOf(entry: ScopedAttentionItem): AttentionAnchor {
  const { threadId, requestId, createdAt } = entry.item;
  return { key: entry.key, threadId, requestId, createdAt };
}

/** Explicit user navigation to a request. Pass the result through `followAttention`. */
export function anchorAttention(entry: ScopedAttentionItem): AttentionFocusState {
  return { viewKey: null, anchor: anchorOf(entry) };
}

/**
 * Updates the anchor after the view or its attention changes. It never navigates, and it
 * keeps a vanished anchor in place instead of moving to another thread's request.
 * Returns `state` itself when nothing changes.
 */
export function followAttention(
  state: AttentionFocusState,
  view: AttentionView | null,
): AttentionFocusState {
  if (view === null) {
    return state.viewKey === null && state.anchor === null ? state : IDLE_ATTENTION_FOCUS;
  }
  const viewKey = attentionViewKey(view);
  const sameView = state.viewKey === viewKey;
  let anchor = state.anchor;
  // A new view keeps only an anchor on its own thread that is explicit or still pending.
  if (
    !sameView &&
    anchor !== null &&
    (anchor.threadId !== view.threadId ||
      (state.viewKey !== null && !view.items.some((entry) => entry.key === state.anchor?.key)))
  ) {
    anchor = null;
  }
  // Once the list drains, only a Worker's own request still has something to report.
  if (
    view.live &&
    view.items.length === 0 &&
    anchor !== null &&
    !(view.isViewingWorker && anchor.threadId === view.threadId)
  ) {
    anchor = null;
  }
  const own = view.items.find((entry) => entry.item.threadId === view.threadId);
  if (own !== undefined && anchor?.threadId !== view.threadId) {
    anchor = anchorOf(own);
  } else if (anchor === null && view.items[0] !== undefined) {
    anchor = anchorOf(view.items[0]);
  }
  return sameView && anchor === state.anchor ? state : { viewKey, anchor };
}

/** The anchor when its request has left the current view's list. */
function vanishedAnchor(
  state: AttentionFocusState,
  view: AttentionView | null,
): AttentionAnchor | null {
  if (view === null || state.viewKey !== attentionViewKey(view)) return null;
  const anchor = state.anchor;
  return anchor === null || view.items.some((entry) => entry.key === anchor.key) ? null : anchor;
}

/**
 * True when the viewed thread's own anchored request vanished. Its other requests stay hidden
 * until the user asks, so a successor never appears under an in-progress click or keystroke.
 */
export function holdsBackThreadRequests(
  state: AttentionFocusState,
  view: AttentionView | null,
): boolean {
  const anchor = vanishedAnchor(state, view);
  return anchor !== null && anchor.threadId === view?.threadId;
}

export type AttentionNotice = "next_request" | "all_handled";

/**
 * @param threadRequestIds requests the viewed thread still reports as pending, which can
 * run ahead of the attention list.
 */
export function attentionNotice(
  state: AttentionFocusState,
  view: AttentionView | null,
  threadRequestIds: readonly string[],
): AttentionNotice | null {
  const anchor = vanishedAnchor(state, view);
  if (anchor === null || view === null || !view.live) return null;
  const own = anchor.threadId === view.threadId;
  if (view.items.length > 0 || (own && threadRequestIds.some((id) => id !== anchor.requestId))) {
    return "next_request";
  }
  return own && view.isViewingWorker ? "all_handled" : null;
}

/** The request "Next request" opens: the first one at or after the vanished anchor, else the oldest. */
export function nextAttentionItem(
  items: readonly ScopedAttentionItem[],
  anchor: AttentionAnchor | null,
): ScopedAttentionItem | null {
  const after = items.find((entry) => anchor !== null && entry.item.createdAt >= anchor.createdAt);
  return after ?? items[0] ?? null;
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
