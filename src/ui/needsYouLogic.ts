import type {
  AttentionRequestKind,
  CommandReceipt,
  DelegatedAcceptanceState,
  EnvironmentId,
  OrchestrationCommand,
  PeerLinkRecord,
  PendingAttentionItem,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";
import { attentionItemKey } from "../runtime/attentionResolution";
import { extractPendingSecretRequests } from "./secretRequest";

/** Never an array index, so concurrent resolutions cannot shift focus onto the wrong card. */
export type AttentionKey = string;
export { attentionItemKey };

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
  /** The list was seen live and empty after the anchor vanished, so later requests are new. */
  drained: boolean;
}

export const IDLE_ATTENTION_FOCUS: AttentionFocusState = {
  viewKey: null,
  anchor: null,
  drained: false,
};

/** The Topic thread on screen and the attention known for its Topic. */
export interface AttentionView {
  environmentId: EnvironmentId;
  topicId: TopicId;
  threadId: ThreadId;
  isViewingWorker: boolean;
  /** False while the environment is disconnected or unhydrated, when the list proves nothing. */
  live: boolean;
  items: readonly ScopedAttentionItem[];
  /** Requests the viewed thread still reports as pending, which can run ahead of `items`. */
  threadRequestIds: readonly string[];
  /** Identities this client resolved and the server accepted. */
  resolvedHere: ReadonlySet<AttentionKey>;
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
  return { viewKey: null, anchor: anchorOf(entry), drained: false };
}

function listed(view: AttentionView, anchor: AttentionAnchor): boolean {
  return view.items.some((entry) => entry.key === anchor.key);
}

/** Ids of the approvals, questions and secrets a thread reports as pending. */
export function pendingRequestIds(detail: ThreadDetail | null): string[] {
  if (detail === null) return [];
  return [
    ...detail.pendingRequests
      .filter((request) => request.status === "pending")
      .map((request) => request.id),
    ...extractPendingSecretRequests(detail.items).map((item) => item.requestId),
  ];
}

function successorPending(view: AttentionView, anchor: AttentionAnchor): boolean {
  return view.threadRequestIds.some((id) => id !== anchor.requestId);
}

/**
 * Updates the anchor after the view or its attention changes. It never navigates. A vanished
 * anchor stays in place, so another request cannot slide under the pointer, unless this client
 * resolved it or the list has since been empty. Returns `state` itself when nothing changes.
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
  let drained = sameView && state.drained;
  // A new view keeps only an anchor on its own thread that is explicit or still pending.
  if (
    !sameView &&
    anchor !== null &&
    (anchor.threadId !== view.threadId || (state.viewKey !== null && !listed(view, anchor)))
  ) {
    anchor = null;
  }
  if (
    view.live &&
    view.items.length === 0 &&
    anchor !== null &&
    !successorPending(view, anchor)
  ) {
    // Only a Worker's own request still has something to report.
    if (view.isViewingWorker && anchor.threadId === view.threadId) drained = true;
    else anchor = null;
  }
  const own = view.items.find((entry) => entry.item.threadId === view.threadId);
  if (anchor !== null && !listed(view, anchor)) {
    let next: ScopedAttentionItem | null = null;
    if (view.resolvedHere.has(anchor.key)) {
      // In the Lead view the switcher may move on to another thread's request without navigating.
      next = own ?? (view.isViewingWorker ? null : nextAttentionItem(view.items, anchor));
    } else if (drained) {
      next = own ?? null;
    }
    if (next !== null) anchor = anchorOf(next);
  }
  if (own !== undefined && anchor?.threadId !== view.threadId) {
    anchor = anchorOf(own);
  } else if (anchor === null && view.items[0] !== undefined) {
    anchor = anchorOf(view.items[0]);
  }
  if (anchor === null || listed(view, anchor)) drained = false;
  return sameView && anchor === state.anchor && drained === state.drained
    ? state
    : { viewKey, anchor, drained };
}

/** The anchor when its request has left the current view's list. */
function vanishedAnchor(
  state: AttentionFocusState,
  view: AttentionView | null,
): AttentionAnchor | null {
  if (view === null || state.viewKey !== attentionViewKey(view)) return null;
  const anchor = state.anchor;
  return anchor === null || listed(view, anchor) ? null : anchor;
}

/**
 * True when the viewed thread's own anchored request vanished without this client resolving
 * it. The thread's other requests stay hidden until the user asks, so a successor never
 * appears under an in-progress click or keystroke.
 */
export function holdsBackThreadRequests(
  state: AttentionFocusState,
  view: AttentionView | null,
): boolean {
  const anchor = vanishedAnchor(state, view);
  return (
    anchor !== null && anchor.threadId === view?.threadId && !view.resolvedHere.has(anchor.key)
  );
}

export type AttentionNotice = "next_request" | "all_handled";

export function attentionNotice(
  state: AttentionFocusState,
  view: AttentionView | null,
): AttentionNotice | null {
  const anchor = vanishedAnchor(state, view);
  if (anchor === null || view === null || !view.live) return null;
  const own = anchor.threadId === view.threadId;
  const successor = successorPending(view, anchor);
  // After a local resolution the thread's next card shows by itself once it is reported.
  if (successor && view.resolvedHere.has(anchor.key)) return null;
  if (view.items.length > 0 || (own && successor)) return "next_request";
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

/**
 * Dispatches a user acceptance decision for an `acceptance_decision` attention item.
 * Refreshes the authoritative projection on rejection or failure so stale cards update.
 */
export async function dispatchAcceptanceDecision(
  dispatch: (
    environmentId: EnvironmentId,
    command: Extract<OrchestrationCommand, { type: "delegatedTaskRecordAcceptance" }>,
  ) => Promise<CommandReceipt>,
  entry: Pick<ScopedAttentionItem, "environmentId" | "item">,
  state: Exclude<DelegatedAcceptanceState, "pending">,
  refresh: (environmentId: EnvironmentId) => Promise<void>,
): Promise<string | null> {
  const decision = entry.item.acceptanceDecision;
  if (entry.item.requestKind !== "acceptance_decision" || decision === undefined) return null;
  try {
    const receipt = await dispatch(entry.environmentId, {
      type: "delegatedTaskRecordAcceptance",
      commandId: crypto.randomUUID(),
      taskId: decision.taskId,
      childRunId: decision.childRunId,
      ...(decision.revision !== undefined ? { revision: decision.revision } : {}),
      state,
      actor: "user",
    });
    if (receipt.status !== "rejected") return null;
    await refresh(entry.environmentId).catch(() => undefined);
    return receipt.error ?? "Acceptance decision was rejected.";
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
    case "topic_ask_approval":
      return "Cross-Topic ask";
    case "topic_handoff_approval":
      return "Cross-Topic handoff";
    case "acceptance_decision":
      return "Acceptance";
  }
}

export function formatAcceptanceReworkBadge(item: PendingAttentionItem): string | null {
  const decision = item.acceptanceDecision;
  if (item.requestKind !== "acceptance_decision" || decision === undefined) return null;
  if (decision.stopReason === "budget_exhausted") {
    return decision.reworkAttemptsUsed !== undefined && decision.maxReworkAttempts !== undefined
      ? `Rework limit ${decision.reworkAttemptsUsed}/${decision.maxReworkAttempts}`
      : "Rework limit";
  }
  if (decision.stopReason === "no_progress") {
    return "No progress";
  }
  if (
    decision.attempt !== undefined &&
    decision.attempt > 1 &&
    decision.reworkAttemptsUsed !== undefined &&
    decision.maxReworkAttempts !== undefined
  ) {
    return `Attempt ${decision.attempt} · ${decision.reworkAttemptsUsed}/${decision.maxReworkAttempts}`;
  }
  return null;
}

export function isHighAttentionKind(kind: AttentionRequestKind): boolean {
  return (
    kind === "secret_request" ||
    kind === "command" ||
    kind === "file_change" ||
    kind === "permission" ||
    kind === "summary_interrupted" ||
    kind === "topic_ask_approval" ||
    kind === "topic_handoff_approval" ||
    kind === "acceptance_decision"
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
