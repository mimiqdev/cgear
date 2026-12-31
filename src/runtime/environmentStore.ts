import { PullRequestStreams, VcsBranchStreams, VcsStatusStreams } from "./vcsStatus";
import { trimTerminalChunks } from "./terminalHistory";
import { CommandOutputStreams } from "./commandOutput";
import { batch, computed, signal, type Accessor, type Signal } from "nsh";

import type {
  AuthScope,
  ChatAttachment,
  EnvironmentDescriptor,
  EnvironmentId,
  GitHookProgress,
  PeerLinkId,
  PeerLinkRecord,
  PendingAttentionItem,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ProjectShell,
  RpcError,
  RunId,
  ShellStreamMessage,
  TerminalId,
  TerminalReplayOptions,
  TerminalContinuation,
  WsServerFrame,
  ThreadDetail,
  ThreadId,
  ThreadItemsPage,
  ThreadPreviewState,
  ThreadShell,
  ThreadStreamMessage,
  TopicDetail,
  TopicId,
  TopicShell,
  TurnItem,
} from "../contracts";

/** Server-recorded activity newer than the last visit from any device. */
export function hasUnseenThreadActivity(
  thread: Pick<ThreadShell, "lastActivityAt" | "lastVisitedAt">,
): boolean {
  if (thread.lastActivityAt == null) return false;
  return thread.lastVisitedAt == null || thread.lastActivityAt > thread.lastVisitedAt;
}

/**
 * Manual "mark unread" always shows. Unseen activity shows unless the thread is
 * open here, where the client reports the visit instead.
 */
export function isThreadUnreadEffective(
  thread: Pick<ThreadShell, "unreadOverride" | "lastActivityAt" | "lastVisitedAt">,
  open: boolean,
): boolean {
  return thread.unreadOverride === true || (!open && hasUnseenThreadActivity(thread));
}

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "auth_error";

export function peerThreadKey(linkId: PeerLinkId, remoteThreadId: ThreadId): string {
  return `${encodeURIComponent(linkId)}:${encodeURIComponent(remoteThreadId)}`;
}

function optimisticUserItemId(runId: RunId): string {
  return `optimistic:${runId}`;
}

function peerLinkKeyPrefix(linkId: PeerLinkId): string {
  return `${encodeURIComponent(linkId)}:`;
}

function isPeerLinkActive(link: PeerLinkRecord): boolean {
  return link.revokedAt === undefined || link.revokedAt === null;
}

const TERMINAL_HISTORY_BYTES = 256 * 1024;
const terminalEncoder = new TextEncoder();

export interface TerminalBuffer {
  ownerThreadId?: ThreadId;
  // Display cursor advances in JS string units, independent of transport bytes.
  replay: object;
  displayed: number;
  continuation?: TerminalContinuation;
  alternateScreen?: number;
  privateModes?: string;
  sequence: number;
  sessionGeneration: string | null;
  retainedBytes: number;
  terminalId: TerminalId;
  chunks: string[];
  output: string;
  exitCode: number | null;
  exited: boolean;
}

function emptyTerminalBuffer(terminalId: TerminalId): TerminalBuffer {
  return { terminalId, replay: {}, displayed: 0, sequence: 0, sessionGeneration: null, retainedBytes: 0, chunks: [], output: "", exitCode: null, exited: false };
}

function upsertById<T>(list: readonly T[], value: T, idOf: (entry: T) => string): T[] {
  const targetId = idOf(value);
  // Scan backwards: active streaming items, runs, and tasks are almost always at the tail.
  let index = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (idOf(list[i]!) === targetId) {
      index = i;
      break;
    }
  }
  if (index === -1) return [...list, value];
  const next = list.slice();
  next[index] = value;
  return next;
}

/** Moves an unstarted run's user message to the end of the timeline when promoted to active. */
function moveRunUserMessageToEnd(items: TurnItem[], runId: RunId): TurnItem[] {
  let index = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const entry = items[i]!;
    if (entry.runId === runId) {
      if (entry.type !== "user_message") return items;
      index = i;
      break;
    }
  }
  if (index === -1 || index === items.length - 1) return items;
  const next = items.slice();
  const [moved] = next.splice(index, 1);
  next.push(moved!);
  return next;
}

function isUnstartedQueuedRun(detail: ThreadDetail, runId: RunId): boolean {
  const activeRun = detail.runs.find((run) => run.id === runId);
  return (
    activeRun === undefined ||
    (activeRun.status === "queued" && activeRun.startedAt === null)
  );
}

function reorderItemsOnThreadPromotion(
  detail: ThreadDetail,
  nextThread: ThreadShell,
): TurnItem[] {
  if (
    nextThread.activeRunId !== null &&
    nextThread.activeRunId !== detail.thread.activeRunId &&
    isUnstartedQueuedRun(detail, nextThread.activeRunId)
  ) {
    return moveRunUserMessageToEnd(detail.items, nextThread.activeRunId);
  }
  return detail.items;
}

function inferThreadId(msg: ThreadStreamMessage): ThreadId | null {
  switch (msg.type) {
    case "snapshot":
      return msg.detail.thread.id;
    case "threadUpdated":
      return msg.thread.id;
    case "runUpdated":
      return msg.run.threadId;
    case "itemUpserted":
      return msg.item.threadId;
    case "textDelta":
      return msg.threadId;
    case "requestUpdated":
      return msg.request.threadId;
    case "delegatedTaskUpdated":
      return msg.task.parentThreadId;
    case "delegationContextUpdated":
      return msg.context.childThreadId;
    case "previewStateUpdated":
      return msg.state.threadId;
    case "synchronized":
      return null;
  }
}

const threadRemovedListeners = new Set<
  (environmentId: EnvironmentId, threadId: ThreadId) => void
>();

/** Notifies when the server shell drops a thread, so device-side state can be released. */
export function onThreadRemoved(
  listener: (environmentId: EnvironmentId, threadId: ThreadId) => void,
) {
  threadRemovedListeners.add(listener);
  return () => { threadRemovedListeners.delete(listener); };
}

/**
 * Reactive per-environment state store: connection metadata, shell lists, and
 * per-thread detail caches keyed by thread id so a late event for an old
 * selection can never overwrite the newly selected thread.
 */
export class EnvironmentStore {
  private readonly gitActions = new Map<string, { threadId: ThreadId; report: (phase: string, hook?: GitHookProgress) => void }>();

  watchGitAction(threadId: ThreadId, id: string, report: (phase: string, hook?: GitHookProgress) => void) {
    const target = { threadId, report };
    this.gitActions.set(id, target);
    return () => {
      if (this.gitActions.get(id) === target) this.gitActions.delete(id);
    };
  }

  applyGitProgress(frame: Extract<WsServerFrame, { type: "gitActionProgress" }>) {
    const target = this.gitActions.get(frame.actionId);
    if (target && target.threadId === frame.threadId) target.report(frame.phase, frame.hook);
  }

  readonly vcsBranchStreams = new VcsBranchStreams();
  readonly vcsStatusStreams = new VcsStatusStreams();
  readonly pullRequestStreams = new PullRequestStreams();
  readonly commandOutputs = new CommandOutputStreams();
  readonly environmentId: EnvironmentId;

  readonly sessionScopes = signal<readonly AuthScope[]>([]);
  readonly connectionState: Signal<ConnectionState> = signal<ConnectionState>("disconnected");
  readonly lastError: Signal<string | null> = signal<string | null>(null);
  readonly descriptor: Signal<EnvironmentDescriptor | null> =
    signal<EnvironmentDescriptor | null>(null);
  readonly providers: Signal<ProviderInstanceDescriptor[]> = signal<ProviderInstanceDescriptor[]>(
    [],
  );
  readonly modelsByProvider: Signal<Record<ProviderInstanceId, ProviderModelInfo[]>> = signal<
    Record<ProviderInstanceId, ProviderModelInfo[]>
  >({});

  readonly projects: Signal<ProjectShell[]> = signal<ProjectShell[]>([]);
  readonly topics: Signal<TopicShell[]> = signal<TopicShell[]>([]);
  readonly pendingAttention: Signal<PendingAttentionItem[]> = signal<PendingAttentionItem[]>([]);
  readonly threads: Signal<ThreadShell[]> = signal<ThreadShell[]>([]);
  readonly shellSeq: Signal<number> = signal<number>(0);
  /** Bumps only when a running thread's authoritative start timestamp changes. */
  readonly runningStartedAtRevision: Signal<number> = signal<number>(0);

  readonly activeThreadId: Signal<ThreadId | null> = signal<ThreadId | null>(null);
  readonly activeThreadDetail: Accessor<ThreadDetail | null>;
  /** Called when the open thread has activity it has not reported as visited yet. */
  onActiveThreadActivity: ((threadId: ThreadId) => void) | null = null;

  /** Remote peer links associated with this environment. */
  readonly peerLinks: Signal<PeerLinkRecord[]> = signal<PeerLinkRecord[]>([]);
  /** Peer thread detail cache, keyed by `${linkId}:${remoteThreadId}`. */
  readonly peerThreadDetails: Signal<Record<string, ThreadDetail>> = signal<
    Record<string, ThreadDetail>
  >({});
  /** Why a relayed peer thread stream stopped, keyed like `peerThreadDetails`; cleared by its next event. */
  readonly peerThreadErrors: Signal<Record<string, RpcError>> = signal<Record<string, RpcError>>({});
  /** Terminal output buffers, keyed by terminal id. */
  readonly terminalBuffers: Signal<Record<TerminalId, TerminalBuffer>> = signal<
    Record<TerminalId, TerminalBuffer>
  >({});

  /** Per-thread detail cache, keyed by thread id. */
  readonly threadDetails = new Map<ThreadId, ThreadDetail>();
  /** Per-topic detail cache, keyed by topic id. */
  readonly topicDetails = new Map<TopicId, TopicDetail>();
  private readonly topicDetailsRevision = signal<number>(0);
  /** Latest server-side agent preview state per thread (ephemeral, synced via WS). */
  readonly threadPreviewStates = signal<Record<string, ThreadPreviewState>>({});
  /** Last committed thread stream sequence per thread. */
  readonly threadSeqMap = new Map<ThreadId, number>();
  /** Last committed peer thread stream sequence per `${linkId}:${remoteThreadId}`. */
  readonly peerThreadSeqMap = new Map<string, number>();

  private readonly detailsRevision = signal<number>(0);
  /** True once at least one shell snapshot has been applied for this environment. */
  readonly shellHydrated: Signal<boolean> = signal<boolean>(false);
  private hasShellSnapshot = false;
  private readonly threadSnapshotIds = new Set<ThreadId>();
  private readonly synchronizedThreads = new Set<ThreadId>();
  private readonly observedRunningStartedAt = new Map<
    ThreadId,
    { runKey: string; startedAtMs: number }
  >();
  private readonly optimisticUserItems = new Map<ThreadId, Map<RunId, TurnItem>>();
  private readonly peerThreadSnapshotKeys = new Set<string>();
  private readonly revokedPeerLinkIds = new Set<PeerLinkId>();
  private peerLinksEpoch = 0;
  private readonly removedThreadShellSeq = new Map<ThreadId, number>();
  private readonly reconciledThreadShells = new Map<ThreadId, ThreadShell>();

  constructor(environmentId: EnvironmentId) {
    this.environmentId = environmentId;
    this.activeThreadDetail = computed(() => {
      const threadId = this.activeThreadId();
      this.detailsRevision();
      if (threadId === null) return null;
      return this.threadDetails.get(threadId) ?? null;
    });
  }

  // --- connection metadata -------------------------------------------------

  setDescriptor(descriptor: EnvironmentDescriptor | null): void {
    this.descriptor.set(descriptor);
  }

  setProviders(providers: readonly ProviderInstanceDescriptor[]): void {
    const next: Record<ProviderInstanceId, ProviderModelInfo[]> = Object.create(null);
    for (const provider of providers) {
      next[provider.instanceId] = [...(provider.models ?? [])];
    }
    batch(() => {
      this.providers.set([...providers]);
      this.modelsByProvider.set(next);
    });
  }

  setModels(providerInstanceId: ProviderInstanceId, models: readonly ProviderModelInfo[]): void {
    this.modelsByProvider.update((current) => ({
      ...current,
      [providerInstanceId]: [...models],
    }));
  }

  /** Replaces or appends a single provider descriptor and its model list. */
  upsertProvider(provider: ProviderInstanceDescriptor): void {
    batch(() => {
      this.providers.update((providers) =>
        upsertById(providers, provider, (entry) => entry.instanceId),
      );
      this.modelsByProvider.update((current) => ({
        ...current,
        [provider.instanceId]: [...(provider.models ?? [])],
      }));
    });
  }

  getModels(providerInstanceId: ProviderInstanceId): ProviderModelInfo[] {
    return this.modelsByProvider()[providerInstanceId] ?? [];
  }

  // --- shell stream --------------------------------------------------------

  /** Lets a requested snapshot replace local state even at the current sequence. */
  expectShellSnapshot(): void {
    this.hasShellSnapshot = false;
  }

  applyShellMessage(msg: ShellStreamMessage): void {
    const currentSeq = this.shellSeq();

    if (msg.type === "snapshot") {
      if (msg.seq < currentSeq) return;
      if (this.hasShellSnapshot && msg.seq === currentSeq) return;
      const nextThreads: ThreadShell[] = [];
      for (const incoming of msg.threads) {
        const removedSeq = this.removedThreadShellSeq.get(incoming.id);
        if (removedSeq !== undefined) {
          if (msg.seq <= removedSeq) continue;
          this.removedThreadShellSeq.delete(incoming.id);
        }
        const reconciled = this.reconciledThreadShells.get(incoming.id);
        if (reconciled !== undefined && !shouldApplyReconciledThread(reconciled, incoming)) {
          nextThreads.push(reconciled);
        } else {
          if (reconciled !== undefined) this.reconciledThreadShells.delete(incoming.id);
          nextThreads.push(incoming);
        }
      }
      const present = new Set<ThreadId>(nextThreads.map((thread) => thread.id));
      for (const oldThread of this.threads()) {
        if (!present.has(oldThread.id)) {
          this.recordRemovedThread(oldThread.id, msg.seq);
        }
      }
      this.hasShellSnapshot = true;
      const existingTopicsById = new Map(this.topics().map((topic) => [topic.id, topic]));
      const rawIncomingTopics = Array.isArray(msg.topics) ? msg.topics : [];
      const incomingTopics = rawIncomingTopics.map((topic) => {
        const existing = existingTopicsById.get(topic.id);
        return existing !== undefined && existing.revision > topic.revision ? existing : topic;
      });
      const incomingTopicIds = new Set(incomingTopics.map((topic) => topic.id));
      const incomingAttention = Array.isArray(msg.pendingAttention)
        ? [...msg.pendingAttention]
        : [];
      const visibleProjects = [...msg.projects];
      for (const thread of nextThreads) {
        this.syncObservedRunningState(thread);
      }
      for (const threadId of [...this.observedRunningStartedAt.keys()]) {
        if (!present.has(threadId)) {
          this.observedRunningStartedAt.delete(threadId);
        }
      }
      batch(() => {
        this.projects.set(visibleProjects);
        this.topics.set(incomingTopics);
        this.pendingAttention.set(incomingAttention);
        this.threads.set(nextThreads);
        this.shellSeq.set(msg.seq);
        this.shellHydrated.set(true);
      });
      const activeShell = nextThreads.find((thread) => thread.id === this.activeThreadId());
      if (activeShell !== undefined) this.noteActiveThreadShell(activeShell);
      let topicDetailsChanged = false;
      for (const topicId of [...this.topicDetails.keys()]) {
        if (!incomingTopicIds.has(topicId)) {
          this.topicDetails.delete(topicId);
          topicDetailsChanged = true;
        }
      }
      for (const topic of incomingTopics) {
        const cached = this.topicDetails.get(topic.id);
        if (cached !== undefined && cached.topic.revision !== topic.revision) {
          this.topicDetails.delete(topic.id);
          topicDetailsChanged = true;
        }
      }
      if (topicDetailsChanged) {
        this.topicDetailsRevision.update((rev) => rev + 1);
      }
      let pruned = false;
      for (const threadId of [...this.threadDetails.keys()]) {
        if (!present.has(threadId)) {
          this.recordRemovedThread(threadId, msg.seq);
          this.threadDetails.delete(threadId);
          this.threadSeqMap.delete(threadId);
          this.threadSnapshotIds.delete(threadId);
          this.synchronizedThreads.delete(threadId);
          this.optimisticUserItems.delete(threadId);
          pruned = true;
        }
      }
      const activeThread = this.activeThreadId();
      if (activeThread !== null && !present.has(activeThread)) {
        this.activeThreadId.set(null);
        this.detailsRevision.update((revision) => revision + 1);
      } else if (pruned) {
        this.detailsRevision.update((revision) => revision + 1);
      }
      for (const thread of nextThreads) {
        this.updateCachedThreadShell(thread);
      }
      return;
    }

    if (msg.type === "attentionUpdated") {
      if (msg.seq < currentSeq) return;
      batch(() => {
        this.pendingAttention.set([...msg.items]);
        if (msg.seq > currentSeq) {
          this.shellSeq.set(msg.seq);
        }
      });
      return;
    }

    if (msg.seq <= currentSeq) return;

    switch (msg.type) {
      case "projectUpserted":
        batch(() => {
          this.projects.update((projects) =>
            upsertById(projects, msg.project, (project) => project.id),
          );
          this.shellSeq.set(msg.seq);
        });
        return;

      case "topicUpserted": {
        const existingTopic = this.topics().find((topic) => topic.id === msg.topic.id);
        if (existingTopic !== undefined && existingTopic.revision > msg.topic.revision) {
          this.shellSeq.set(msg.seq);
          return;
        }
        batch(() => {
          this.topics.update((topics) =>
            upsertById(topics, msg.topic, (topic) => topic.id),
          );
          const cached = this.topicDetails.get(msg.topic.id);
          if (cached !== undefined) {
            if (cached.topic.revision !== msg.topic.revision) {
              // Memory entries in the cached detail may be stale when topic revision advances.
              this.topicDetails.delete(msg.topic.id);
            } else {
              this.topicDetails.set(msg.topic.id, {
                ...cached,
                topic: msg.topic,
              });
            }
            this.topicDetailsRevision.update((rev) => rev + 1);
          }
          this.shellSeq.set(msg.seq);
        });
        return;
      }

      case "topicMemoryCandidateUpdated": {
        batch(() => {
          const cached = this.topicDetails.get(msg.candidate.topicId);
          if (cached !== undefined) {
            const current = cached.memoryCandidates ?? [];
            const next =
              msg.candidate.status === "pending"
                ? [
                    msg.candidate,
                    ...current.filter((c) => c.candidateId !== msg.candidate.candidateId),
                  ]
                : current.filter((c) => c.candidateId !== msg.candidate.candidateId);
            this.topicDetails.set(msg.candidate.topicId, {
              ...cached,
              memoryCandidates: next,
            });
            this.topicDetailsRevision.update((rev) => rev + 1);
          }
          this.shellSeq.set(msg.seq);
        });
        return;
      }

      case "projectRemoved": {
        const removedThreadIds: ThreadId[] = [];
        batch(() => {
          this.projects.update((projects) =>
            projects.filter((project) => project.id !== msg.projectId),
          );
          this.threads.update((threads) =>
            threads.filter((thread) => {
              if (thread.projectId !== msg.projectId) return true;
              removedThreadIds.push(thread.id);
              return false;
            }),
          );
          this.shellSeq.set(msg.seq);
        });
        for (const threadId of removedThreadIds) {
          this.recordRemovedThread(threadId, msg.seq);
          this.removeThreadFromCache(threadId);
        }
        return;
      }

      case "threadUpserted": {
        const removedSeq = this.removedThreadShellSeq.get(msg.thread.id);
        if (removedSeq !== undefined) {
          if (msg.seq <= removedSeq) {
            this.shellSeq.set(msg.seq);
            return;
          }
          this.removedThreadShellSeq.delete(msg.thread.id);
        }
        const reconciled = this.reconciledThreadShells.get(msg.thread.id);
        if (reconciled !== undefined && !shouldApplyReconciledThread(reconciled, msg.thread)) {
          this.shellSeq.set(msg.seq);
          return;
        }
        if (reconciled !== undefined) {
          this.reconciledThreadShells.delete(msg.thread.id);
        }
        this.syncObservedRunningState(msg.thread);
        batch(() => {
          this.threads.update((threads) =>
            upsertById(threads, msg.thread, (thread) => thread.id),
          );
          this.shellSeq.set(msg.seq);
        });
        this.updateCachedThreadShell(msg.thread);
        this.noteActiveThreadShell(msg.thread);
        return;
      }

      case "threadRemoved":
        batch(() => {
          this.threads.update((threads) => threads.filter((thread) => thread.id !== msg.threadId));
          this.shellSeq.set(msg.seq);
        });
        this.recordRemovedThread(msg.threadId, msg.seq);
        this.removeThreadFromCache(msg.threadId);
        return;

      case "synchronized":
        this.shellSeq.set(msg.seq);
        return;
    }
  }

  getTopicByLeadThreadId(threadId: ThreadId): TopicShell | null {
    return this.topics().find((topic) => topic.leadThreadId === threadId) ?? null;
  }

  getTopicDetail(topicId: TopicId): TopicDetail | null {
    this.topicDetailsRevision();
    return this.topicDetails.get(topicId) ?? null;
  }

  reconcileTopics(incoming: readonly TopicShell[]): void {
    const existingById = new Map(this.topics().map((topic) => [topic.id, topic]));
    const seen = new Set<TopicId>();
    const next: TopicShell[] = [];
    let detailInvalidated = false;
    for (const topic of incoming) {
      seen.add(topic.id);
      const existing = existingById.get(topic.id);
      const chosen =
        existing !== undefined && existing.revision > topic.revision ? existing : topic;
      next.push(chosen);
      const cached = this.topicDetails.get(chosen.id);
      if (cached !== undefined && cached.topic.revision < chosen.revision) {
        this.topicDetails.delete(chosen.id);
        detailInvalidated = true;
      }
    }
    // Preserve topics newly added via ShellStream during an in-flight HTTP list request.
    for (const [id, existing] of existingById) {
      if (!seen.has(id)) {
        next.push(existing);
      }
    }
    batch(() => {
      this.topics.set(next);
      if (detailInvalidated) {
        this.topicDetailsRevision.update((rev) => rev + 1);
      }
    });
  }

  setTopicDetail(detail: TopicDetail): boolean {
    const existingTopic = this.topics().find((topic) => topic.id === detail.topic.id);
    const existingDetail = this.topicDetails.get(detail.topic.id);
    const currentRevision = Math.max(
      existingTopic?.revision ?? -1,
      existingDetail?.topic.revision ?? -1,
    );
    if (detail.topic.revision < currentRevision) {
      return false;
    }
    batch(() => {
      // Avoid replacing the topics array when the cached shell is already at the same revision
      // so reactive effects watching liveTopic().revision do not re-trigger fetch loops.
      if (existingTopic === undefined || detail.topic.revision > existingTopic.revision) {
        this.topics.update((topics) =>
          upsertById(topics, detail.topic, (topic) => topic.id),
        );
      }
      this.topicDetails.set(detail.topic.id, detail);
      this.topicDetailsRevision.update((rev) => rev + 1);
    });
    return true;
  }

  private recordRemovedThread(threadId: ThreadId, shellSeq: number): void {
    const previous = this.removedThreadShellSeq.get(threadId);
    if (previous === undefined || shellSeq > previous) {
      this.removedThreadShellSeq.set(threadId, shellSeq);
    }
    this.reconciledThreadShells.delete(threadId);
    for (const listener of threadRemovedListeners) listener(this.environmentId, threadId);
  }

  private removeThreadFromCache(threadId: ThreadId): void {
    const hadDetail = this.threadDetails.delete(threadId);
    this.threadSeqMap.delete(threadId);
    this.threadSnapshotIds.delete(threadId);
    this.synchronizedThreads.delete(threadId);
    this.observedRunningStartedAt.delete(threadId);
    if (this.activeThreadId() === threadId) {
      this.activeThreadId.set(null);
      this.detailsRevision.update((revision) => revision + 1);
    } else if (hadDetail) {
      this.detailsRevision.update((revision) => revision + 1);
    }
  }

  /** Apply an HTTP response without advancing either WebSocket sequence. */
  reconcileThreadShell(updated: ThreadShell): void {
    if (this.removedThreadShellSeq.has(updated.id)) return;
    const existingListThread = this.threads().find((entry) => entry.id === updated.id);
    const prevDetail = this.threadDetails.get(updated.id);
    const applyToList = shouldApplyReconciledThread(existingListThread, updated);
    const applyToDetail =
      prevDetail !== undefined && shouldApplyReconciledThread(prevDetail.thread, updated);
    if (!applyToList && !applyToDetail) return;

    if (applyToList) {
      this.reconciledThreadShells.set(updated.id, updated);
    }
    if (applyToList) {
      this.syncObservedRunningState(updated);
    }
    batch(() => {
      if (applyToList) {
        this.threads.update((threads) => {
          const index = threads.findIndex((entry) => entry.id === updated.id);
          if (index === -1) return [...threads, updated];
          const next = threads.slice();
          next[index] = updated;
          return next;
        });
      }
      if (applyToDetail && prevDetail !== undefined) {
        this.updateCachedThreadShell(updated);
      }
    });
    if (applyToList) {
      this.noteActiveThreadShell(updated);
    }
  }

  private resolveDetailActiveRunStartedAtMs(detail: ThreadDetail): number | null {
    const runId = detail.thread.activeRunId;
    if (runId === null) return null;
    const activeRun = detail.runs.find((run) => run.id === runId);
    if (activeRun === undefined || activeRun.startedAt === null) return null;
    const parsed = Date.parse(activeRun.startedAt);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private syncObservedRunningState(thread: ThreadShell, nowMs = Date.now()): void {
    if (thread.status !== "running") {
      this.observedRunningStartedAt.delete(thread.id);
      return;
    }
    const runKey = thread.activeRunId ?? "";
    const detail = this.threadDetails.get(thread.id);
    const detailStartedAtMs =
      detail !== undefined ? this.resolveDetailActiveRunStartedAtMs(detail) : null;
    if (detailStartedAtMs !== null) {
      const prev = this.observedRunningStartedAt.get(thread.id);
      if (prev === undefined || prev.runKey !== runKey || prev.startedAtMs !== detailStartedAtMs) {
        this.observedRunningStartedAt.set(thread.id, { runKey, startedAtMs: detailStartedAtMs });
      }
      return;
    }
    const prev = this.observedRunningStartedAt.get(thread.id);
    if (prev === undefined || prev.runKey !== runKey) {
      this.observedRunningStartedAt.set(thread.id, { runKey, startedAtMs: nowMs });
    }
  }

  private syncObservedRunningFromDetail(detail: ThreadDetail): void {
    if (detail.thread.status !== "running") return;
    const startedAtMs = this.resolveDetailActiveRunStartedAtMs(detail);
    if (startedAtMs === null) return;
    const runKey = detail.thread.activeRunId ?? "";
    const prev = this.observedRunningStartedAt.get(detail.thread.id);
    if (prev === undefined || prev.runKey !== runKey || prev.startedAtMs !== startedAtMs) {
      this.observedRunningStartedAt.set(detail.thread.id, { runKey, startedAtMs });
      this.runningStartedAtRevision.update((rev) => rev + 1);
    }
  }

  /**
   * Returns the best known start timestamp (epoch ms) for a running thread:
   * prefers the cached active run's server `startedAt`, otherwise falls back to
   * the monotonic client-observed start time for this run, or `null` if unknown.
   */
  getThreadRunningStartedAtMs(thread: ThreadShell): number | null {
    if (thread.status !== "running") return null;
    const runKey = thread.activeRunId ?? "";
    const detail = this.threadDetails.get(thread.id);
    if (
      detail !== undefined &&
      detail.thread.status === "running" &&
      detail.thread.activeRunId === thread.activeRunId
    ) {
      const detailStartedAtMs = this.resolveDetailActiveRunStartedAtMs(detail);
      if (detailStartedAtMs !== null) {
        return detailStartedAtMs;
      }
    }
    const observed = this.observedRunningStartedAt.get(thread.id);
    if (observed !== undefined && observed.runKey === runKey) {
      return observed.startedAtMs;
    }
    return null;
  }

  private updateCachedThreadShell(thread: ThreadShell): void {
    const detail = this.threadDetails.get(thread.id);
    if (detail === undefined || detail.thread === thread) return;
    if (!shouldApplyReconciledThread(detail.thread, thread)) return;
    const items = reorderItemsOnThreadPromotion(detail, thread);
    this.threadDetails.set(thread.id, { ...detail, thread, items });
    this.detailsRevision.update((revision) => revision + 1);
  }

  private noteActiveThreadShell(thread: ThreadShell): void {
    if (thread.id !== this.activeThreadId()) return;
    if (thread.unreadOverride === true || !hasUnseenThreadActivity(thread)) return;
    this.onActiveThreadActivity?.(thread.id);
  }

  /** Whether the sidebar shows the thread as unread: marked by hand, or with activity not seen while it was open. */
  isThreadUnread(threadId: ThreadId): boolean {
    const thread = this.threads().find((entry) => entry.id === threadId);
    return thread !== undefined && isThreadUnreadEffective(thread, threadId === this.activeThreadId());
  }

  // --- thread stream -------------------------------------------------------

  applyThreadMessage(message: ThreadStreamMessage): void;
  applyThreadMessage(threadId: ThreadId, message: ThreadStreamMessage): void;
  applyThreadMessage(
    first: ThreadId | ThreadStreamMessage,
    second?: ThreadStreamMessage,
  ): void {
    if (second !== undefined) {
      if (typeof first !== "string") return;
      this.applyThreadMessageTo(first, second);
      return;
    }
    const message = first as ThreadStreamMessage;
    const threadId = inferThreadId(message);
    if (threadId === null) return;
    this.applyThreadMessageTo(threadId, message);
  }

  private applyThreadMessageTo(threadId: ThreadId, msg: ThreadStreamMessage): void {
    if (this.removedThreadShellSeq.has(threadId)) return;
    const inferred = inferThreadId(msg);
    if (inferred !== null && inferred !== threadId) return;
    if (msg.type === "previewStateUpdated") {
      this.setThreadPreviewState(threadId, msg.state);
      return;
    }
    const currentSeq = this.threadSeqMap.get(threadId) ?? 0;
    const hasSnapshot = this.threadSnapshotIds.has(threadId);
    const result = this.applyStreamMessage(
      this.threadDetails.get(threadId),
      currentSeq,
      hasSnapshot,
      msg,
      () => this.threads().find((thread) => thread.id === threadId),
    );
    if (result === null) {
      if (
        msg.type === "synchronized" &&
        msg.seq >= currentSeq &&
        !this.synchronizedThreads.has(threadId)
      ) {
        this.synchronizedThreads.add(threadId);
        this.detailsRevision.update((revision) => revision + 1);
      }
      return;
    }
    this.threadDetails.set(threadId, result.detail);
    this.threadSeqMap.set(threadId, result.seq);
    if (msg.type === "snapshot") {
      this.threadSnapshotIds.add(threadId);
    }
    if (msg.type === "synchronized") {
      this.synchronizedThreads.add(threadId);
    }
    if (msg.type === "snapshot" || msg.type === "runUpdated" || msg.type === "threadUpdated") {
      this.syncObservedRunningFromDetail(result.detail);
    }
    this.detailsRevision.update((revision) => revision + 1);
  }

  /** Applies a peer thread stream message to the remote thread cache. */
  applyPeerThreadMessage(
    linkId: PeerLinkId,
    remoteThreadId: ThreadId,
    msg: ThreadStreamMessage,
  ): void {
    if (linkId.trim() === "" || remoteThreadId.trim() === "") return;
    if (this.isPeerLinkRevoked(linkId)) return;
    const inferred = inferThreadId(msg);
    if (inferred !== null && inferred !== remoteThreadId) return;
    const key = peerThreadKey(linkId, remoteThreadId);
    const currentSeq = this.peerThreadSeqMap.get(key) ?? 0;
    const hasSnapshot = this.peerThreadSnapshotKeys.has(key);
    const current = this.peerThreadDetails();
    const result = this.applyStreamMessage(current[key], currentSeq, hasSnapshot, msg, () => undefined);
    if (result === null) return;
    this.peerThreadSeqMap.set(key, result.seq);
    if (msg.type === "snapshot") {
      this.peerThreadSnapshotKeys.add(key);
    }
    this.peerThreadDetails.set({ ...current, [key]: result.detail });
    this.setPeerThreadError(linkId, remoteThreadId, null);
  }

  setPeerThreadError(linkId: PeerLinkId, remoteThreadId: ThreadId, error: RpcError | null): void {
    const key = peerThreadKey(linkId, remoteThreadId);
    const current = this.peerThreadErrors();
    if (error === null) {
      if (!(key in current)) return;
      const next = { ...current };
      delete next[key];
      this.peerThreadErrors.set(next);
      return;
    }
    this.peerThreadErrors.set({ ...current, [key]: error });
  }

  private applyStreamMessage(
    detail: ThreadDetail | undefined,
    currentSeq: number,
    hasSnapshot: boolean,
    msg: ThreadStreamMessage,
    shellForHydration: () => ThreadShell | undefined,
  ): { detail: ThreadDetail; seq: number } | null {
    if (msg.type === "snapshot") {
      // A stale or same-seq duplicate snapshot must not overwrite newer state or paginated history.
      if (msg.seq < currentSeq) return null;
      if (hasSnapshot && msg.seq === currentSeq) return null;
      const existingShell = detail?.thread ?? shellForHydration();
      const thread =
        existingShell !== undefined && !shouldApplyReconciledThread(existingShell, msg.detail.thread)
          ? existingShell
          : msg.detail.thread;
      const items = this.reconcileOptimisticWithSnapshot(thread.id, msg.detail.items);
      return { detail: { ...msg.detail, thread, items, seq: msg.seq }, seq: msg.seq };
    }

    // Ephemeral text/reasoning deltas share the latest persisted sequence and must flow when seq >= currentSeq.
    if (msg.type === "textDelta") {
      if (msg.seq < currentSeq) return null;
    } else if (msg.seq <= currentSeq) {
      return null;
    }

    let base = detail;
    if (base === undefined) {
      if (msg.type === "synchronized") return null;
      const shell = shellForHydration();
      const initialThread =
        msg.type === "threadUpdated"
          ? shell !== undefined && !shouldApplyReconciledThread(shell, msg.thread)
            ? shell
            : msg.thread
          : shell;
      if (initialThread === undefined) {
        // Wait for the snapshot instead of advancing the sequence without state.
        return null;
      }
      base = {
        thread: initialThread,
        runs: [],
        items: [],
        pendingRequests: [],
        delegatedTasks: [],
        checkpoints: [],
        seq: currentSeq,
      };
    }

    const next = this.reduceThreadDetail(base, msg);
    return { detail: { ...next, seq: msg.seq }, seq: msg.seq };
  }

  private reduceThreadDetail(
    detail: ThreadDetail,
    msg: ThreadStreamMessage,
  ): ThreadDetail {
    switch (msg.type) {
      case "snapshot":
        return { ...msg.detail, seq: msg.seq };

      case "threadUpdated": {
        const applied = shouldApplyReconciledThread(detail.thread, msg.thread);
        const nextThread = applied ? msg.thread : detail.thread;
        const nextItems = applied
          ? reorderItemsOnThreadPromotion(detail, nextThread)
          : detail.items;
        return {
          ...detail,
          thread: nextThread,
          items: nextItems,
          seq: msg.seq,
        };
      }

      case "runUpdated": {
        const prevRun = detail.runs.find((run) => run.id === msg.run.id);
        const runs = upsertById(detail.runs, msg.run, (run) => run.id);
        const startedFromQueue =
          prevRun?.status === "queued" &&
          prevRun.startedAt === null &&
          msg.run.status === "running";
        const promotedInQueue =
          prevRun?.status === "queued" &&
          prevRun.startedAt === null &&
          prevRun.queueOrder != null &&
          msg.run.status === "queued" &&
          msg.run.queueOrder == null;
        const items =
          startedFromQueue || promotedInQueue
            ? moveRunUserMessageToEnd(detail.items, msg.run.id)
            : detail.items;
        return {
          ...detail,
          runs,
          items,
          seq: msg.seq,
        };
      }

      case "itemUpserted": {
        const { item } = msg;
        const source = detail.importSource;
        const startsImport = source?.continuationRunId === null &&
          item.type === "user_message" && item.createdBy === "agent" &&
          item.creationSource === "mcp" && item.threadId === detail.thread.id &&
          item.id === `${detail.thread.id}:continue` && item.runId !== null;
        let items = this.upsertTurnItemReconcilingOptimistic(detail.thread.id, detail.items, item);
        if (
          item.type === "user_message" &&
          item.runId !== null &&
          item.runId === detail.thread.activeRunId &&
          isUnstartedQueuedRun(detail, item.runId)
        ) {
          items = moveRunUserMessageToEnd(items, item.runId);
        }
        return {
          ...detail,
          ...(startsImport ? { importSource: { ...source, continuationRunId: item.runId } } : {}),
          items,
          seq: msg.seq,
        };
      }

      case "textDelta":
        return this.applyTextDelta(detail, msg);

      case "requestUpdated": {
        const requests = detail.pendingRequests.slice();
        const index = requests.findIndex((request) => request.id === msg.request.id);
        if (msg.request.status === "pending") {
          if (index === -1) requests.push(msg.request);
          else requests[index] = msg.request;
        } else if (index !== -1) {
          requests.splice(index, 1);
        }
        return { ...detail, pendingRequests: requests, seq: msg.seq };
      }

      case "delegatedTaskUpdated":
        return {
          ...detail,
          delegatedTasks: upsertById(detail.delegatedTasks, msg.task, (task) => task.taskId),
          seq: msg.seq,
        };

      case "delegationContextUpdated":
        return {
          ...detail,
          delegationContexts: upsertById(
            detail.delegationContexts ?? [],
            msg.context,
            (context) => context.taskId,
          ),
          seq: msg.seq,
        };

      case "previewStateUpdated":
        return detail;

      case "synchronized":
        return { ...detail, seq: msg.seq };
    }
  }

  private applyTextDelta(
    detail: ThreadDetail,
    msg: Extract<ThreadStreamMessage, { type: "textDelta" }>,
  ): ThreadDetail {
    const existing = detail.items;
    let index = -1;
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      if (existing[i]!.id === msg.itemId) {
        index = i;
        break;
      }
    }

    if (index !== -1) {
      const current = existing[index];
      if (current !== undefined && (current.type === "assistant_message" || current.type === "reasoning")) {
        if (!current.streaming) return detail;
        const now = new Date().toISOString();
        const items = existing.slice();
        items[index] = {
          ...current,
          text: current.text + msg.delta,
          streaming: true,
          updatedAt: now,
        };
        return { ...detail, items, seq: msg.seq };
      }
      return { ...detail, seq: msg.seq };
    }

    const now = new Date().toISOString();
    const base = {
      id: msg.itemId,
      threadId: msg.threadId,
      runId: msg.runId,
      text: msg.delta,
      streaming: true,
      createdAt: now,
      updatedAt: now,
    };
    const item: TurnItem = msg.isReasoning
      ? { type: "reasoning", ...base }
      : { type: "assistant_message", ...base };
    return { ...detail, items: [...existing, item], seq: msg.seq };
  }

  // --- peer links and remote thread cache ---------------------------------

  getPeerLinksEpoch(): number {
    return this.peerLinksEpoch;
  }

  isPeerLinkRevoked(linkId: PeerLinkId): boolean {
    if (this.revokedPeerLinkIds.has(linkId)) return true;
    const link = this.getPeerLink(linkId);
    return link !== null && !isPeerLinkActive(link);
  }

  /**
   * Replaces the peer link list, invalidating remote thread caches for any
   * previously known active link that was removed or marked revoked.
   * Returns the removed/revoked link IDs so callers can cancel relay streams.
   */
  setPeerLinks(links: readonly PeerLinkRecord[]): PeerLinkId[] {
    const previous = this.peerLinks();
    const nextIds = new Set<PeerLinkId>();
    const invalidated = new Set<PeerLinkId>();
    const activeLinks: PeerLinkRecord[] = [];

    for (const link of links) {
      nextIds.add(link.id);
      if (isPeerLinkActive(link)) {
        this.revokedPeerLinkIds.delete(link.id);
        activeLinks.push(link);
      } else {
        this.revokedPeerLinkIds.add(link.id);
        invalidated.add(link.id);
      }
    }

    for (const prev of previous) {
      if (isPeerLinkActive(prev) && !nextIds.has(prev.id)) {
        this.revokedPeerLinkIds.add(prev.id);
        invalidated.add(prev.id);
      }
    }

    this.peerLinksEpoch += 1;
    this.peerLinks.set(activeLinks);
    const removedIds = [...invalidated];
    for (const linkId of removedIds) {
      this.clearPeerThreadCache(linkId);
    }
    return removedIds;
  }

  upsertPeerLink(record: PeerLinkRecord): void {
    this.peerLinksEpoch += 1;
    if (!isPeerLinkActive(record)) {
      this.revokedPeerLinkIds.add(record.id);
      this.peerLinks.update((links) => links.filter((link) => link.id !== record.id));
      this.clearPeerThreadCache(record.id);
      return;
    }
    this.revokedPeerLinkIds.delete(record.id);
    this.peerLinks.update((links) => upsertById(links, record, (link) => link.id));
  }

  removePeerLink(linkId: PeerLinkId): void {
    this.peerLinksEpoch += 1;
    this.revokedPeerLinkIds.add(linkId);
    this.peerLinks.update((links) => links.filter((link) => link.id !== linkId));
    this.clearPeerThreadCache(linkId);
  }

  getPeerLink(linkId: PeerLinkId): PeerLinkRecord | null {
    return this.peerLinks().find((link) => link.id === linkId) ?? null;
  }

  getPeerThreadDetail(linkId: PeerLinkId, remoteThreadId: ThreadId): ThreadDetail | null {
    return this.peerThreadDetails()[peerThreadKey(linkId, remoteThreadId)] ?? null;
  }

  getPeerThreadSeq(linkId: PeerLinkId, remoteThreadId: ThreadId): number {
    return this.peerThreadSeqMap.get(peerThreadKey(linkId, remoteThreadId)) ?? 0;
  }

  /** Clears cached remote thread details for all links, one link, or one remote thread. */
  clearPeerThreadCache(linkId?: PeerLinkId, remoteThreadId?: ThreadId): void {
    if (linkId !== undefined && remoteThreadId !== undefined) {
      const key = peerThreadKey(linkId, remoteThreadId);
      this.peerThreadSeqMap.delete(key);
      this.peerThreadSnapshotKeys.delete(key);
      const current = this.peerThreadDetails();
      if (key in current) {
        const next = { ...current };
        delete next[key];
        this.peerThreadDetails.set(next);
      }
      return;
    }
    if (linkId !== undefined) {
      const prefix = peerLinkKeyPrefix(linkId);
      for (const key of [...this.peerThreadSeqMap.keys()]) {
        if (key.startsWith(prefix)) this.peerThreadSeqMap.delete(key);
      }
      for (const key of [...this.peerThreadSnapshotKeys]) {
        if (key.startsWith(prefix)) this.peerThreadSnapshotKeys.delete(key);
      }
      const current = this.peerThreadDetails();
      const next: Record<string, ThreadDetail> = {};
      let changed = false;
      for (const [key, value] of Object.entries(current)) {
        if (key.startsWith(prefix)) {
          changed = true;
          continue;
        }
        next[key] = value;
      }
      if (changed) this.peerThreadDetails.set(next);
      return;
    }
    this.peerThreadSeqMap.clear();
    this.peerThreadSnapshotKeys.clear();
    if (Object.keys(this.peerThreadDetails()).length > 0) {
      this.peerThreadDetails.set({});
    }
  }

  // --- terminal buffers ----------------------------------------------------

  terminalOwnerInactive(threadId: ThreadId): boolean {
    return this.removedThreadShellSeq.has(threadId)
      || this.threads().some(thread => thread.id === threadId && thread.archivedAt != null);
  }

  terminalReplayOptions(id: TerminalId): TerminalReplayOptions {
    const buffer = this.getTerminalBuffer(id);
    return {
      maxHistoryBytes: TERMINAL_HISTORY_BYTES,
      ...(buffer?.sessionGeneration ? {
        sessionGeneration: buffer.sessionGeneration, afterSequence: buffer.sequence,
      } : {}),
    };
  }

  // Return false on a gap. Reattach from the last contiguous byte.
  applyTerminalOutput(frame: Extract<WsServerFrame, { type: "terminalOutput" }>, ownerThreadId?: ThreadId): boolean {
    const { terminalId, data, sequence, sessionGeneration, replace } = frame;
    const current = this.terminalBuffers();
    const existing = current[terminalId];
    const bytes = terminalEncoder.encode(data).length;
    if (!replace) {
      if (!existing || existing.sessionGeneration !== sessionGeneration) return false;
      if (sequence <= existing.sequence) return true;
      if (sequence - existing.sequence !== bytes) return false;
    }
    const base = replace || !existing ? emptyTerminalBuffer(terminalId) : existing;
    let chunks = [...base.chunks];
    if (data) chunks.push(data);
    // Amortize many tiny PTY writes and only re-encode the prefix being evicted.
    if (chunks.length > 512) chunks = [chunks.slice(0, 256).join(""), ...chunks.slice(256)];
    const { retainedBytes, continuation, alternateScreen, privateModes } = trimTerminalChunks(
      chunks, base.retainedBytes + bytes, TERMINAL_HISTORY_BYTES,
      replace ? frame.continuation : base.continuation,
      replace ? frame.alternateScreen : base.alternateScreen,
      replace ? frame.privateModes : base.privateModes,
    );
    const next: TerminalBuffer = {
      ...base, chunks, retainedBytes, sequence, sessionGeneration, continuation, alternateScreen, privateModes,
      // An incomplete control at the start of a replacement can finish in a delta.
      replay: base.continuation && alternateScreen !== base.alternateScreen ? {} : base.replay,
      ownerThreadId: ownerThreadId ?? existing?.ownerThreadId,
      displayed: base.displayed + (base.continuation || frame.continuation
        ? chunks.join("").length : data.length),
      output: retainedBytes === base.retainedBytes + bytes ? base.output + data : chunks.join(""),
    };
    this.terminalBuffers.set({ ...current, [terminalId]: next });
    return true;
  }

  applyTerminalExit(terminalId: TerminalId, exitCode: number | null, ownerThreadId?: ThreadId): void {
    const current = this.terminalBuffers();
    const existing = current[terminalId] ?? emptyTerminalBuffer(terminalId);
    this.terminalBuffers.set({
      ...current,
      [terminalId]: { ...existing, ownerThreadId: ownerThreadId ?? existing.ownerThreadId, exitCode, exited: true },
    });
  }

  getTerminalBuffer(terminalId: TerminalId): TerminalBuffer | null {
    return this.terminalBuffers()[terminalId] ?? null;
  }

  clearTerminalBuffer(terminalId?: TerminalId): void {
    if (terminalId === undefined) {
      if (Object.keys(this.terminalBuffers()).length > 0) {
        this.terminalBuffers.set({});
      }
      return;
    }
    const current = this.terminalBuffers();
    if (!(terminalId in current)) return;
    const next = { ...current };
    delete next[terminalId];
    this.terminalBuffers.set(next);
  }

  // --- selection / cache helpers -------------------------------------------

  setActiveThread(threadId: ThreadId | null): void {
    if (this.activeThreadId() === threadId) return;
    this.activeThreadId.set(threadId);
  }

  setThreadPreviewState(threadId: ThreadId, state: ThreadPreviewState): void {
    this.threadPreviewStates.update((current) => {
      if (!state.active) {
        if (!(threadId in current)) return current;
        const next = { ...current };
        delete next[threadId];
        return next;
      }
      return { ...current, [threadId]: state };
    });
  }

  getThreadPreviewState(threadId: ThreadId): ThreadPreviewState | null {
    return this.threadPreviewStates()[threadId] ?? null;
  }

  getThreadDetail(threadId: ThreadId): ThreadDetail | null {
    this.detailsRevision();
    return this.threadDetails.get(threadId) ?? null;
  }

  prependEarlierItems(threadId: ThreadId, page: ThreadItemsPage): void {
    const detail = this.threadDetails.get(threadId);
    if (detail === undefined) return;
    const existingIds = new Set(detail.items.map((item) => item.id));
    const earlier = page.items.filter((item) => !existingIds.has(item.id));
    const mergedItems = earlier.length > 0 ? [...earlier, ...detail.items] : detail.items;
    const nextDetail: ThreadDetail = {
      ...detail,
      items: mergedItems,
      hasEarlierItems: page.hasEarlierItems,
      totalItemCount: Math.max(page.totalItemCount, mergedItems.length),
    };
    const earliest = page.earliestLoadedItemId ?? mergedItems[0]?.id;
    if (earliest !== undefined) {
      nextDetail.earliestLoadedItemId = earliest;
    }
    this.threadDetails.set(threadId, nextDetail);
    this.detailsRevision.update((revision) => revision + 1);
  }

  /** Inserts an optimistic user message bubble before the server echoes TurnItemUpserted. */
  addOptimisticUserMessage(
    threadId: ThreadId,
    runId: RunId,
    text: string,
    attachments: readonly ChatAttachment[] = [],
  ): TurnItem | null {
    const existing = this.threadDetails.get(threadId);
    const shell = existing?.thread ?? this.threads().find((thread) => thread.id === threadId);
    if (shell === undefined) return null;
    if (
      existing?.items.some(
        (item) => item.type === "user_message" && item.runId === runId,
      )
    ) {
      return null;
    }
    const optimisticItem: TurnItem = {
      type: "user_message",
      id: optimisticUserItemId(runId),
      threadId,
      runId,
      createdBy: "user",
      creationSource: "client",
      text,
      attachments: attachments.map((attachment) => ({ ...attachment })),
      createdAt: new Date().toISOString(),
    };
    let byRun = this.optimisticUserItems.get(threadId);
    if (byRun === undefined) {
      byRun = new Map<RunId, TurnItem>();
      this.optimisticUserItems.set(threadId, byRun);
    }
    byRun.set(runId, optimisticItem);

    const base: ThreadDetail = existing ?? {
      thread: shell,
      runs: [],
      items: [],
      pendingRequests: [],
      delegatedTasks: [],
      checkpoints: [],
      seq: this.threadSeqMap.get(threadId) ?? 0,
    };
    this.threadDetails.set(threadId, {
      ...base,
      items: upsertById(base.items, optimisticItem, (entry) => entry.id),
    });
    this.detailsRevision.update((revision) => revision + 1);
    return optimisticItem;
  }

  /** Removes a pending optimistic user message (e.g. if command dispatch fails). */
  removeOptimisticUserMessage(threadId: ThreadId, runId: RunId): boolean {
    const byRun = this.optimisticUserItems.get(threadId);
    const removedPending = byRun?.delete(runId) ?? false;
    if (byRun !== undefined && byRun.size === 0) {
      this.optimisticUserItems.delete(threadId);
    }
    const detail = this.threadDetails.get(threadId);
    if (detail === undefined) return removedPending;
    const targetId = optimisticUserItemId(runId);
    const filtered = detail.items.filter((item) => item.id !== targetId);
    if (filtered.length === detail.items.length) return removedPending;
    this.threadDetails.set(threadId, { ...detail, items: filtered });
    this.detailsRevision.update((revision) => revision + 1);
    return true;
  }

  private upsertTurnItemReconcilingOptimistic(
    threadId: ThreadId,
    existingItems: readonly TurnItem[],
    incoming: TurnItem,
  ): TurnItem[] {
    if (incoming.type === "user_message" && incoming.runId !== null) {
      const byRun = this.optimisticUserItems.get(threadId);
      if (byRun !== undefined && byRun.has(incoming.runId)) {
        byRun.delete(incoming.runId);
        if (byRun.size === 0) {
          this.optimisticUserItems.delete(threadId);
        }
        const targetId = optimisticUserItemId(incoming.runId);
        const idx = existingItems.findIndex((entry) => entry.id === targetId);
        if (idx !== -1) {
          const replaced = existingItems.slice();
          replaced[idx] = incoming;
          return replaced;
        }
      }
    }
    return upsertById(existingItems, incoming, (entry) => entry.id);
  }

  private reconcileOptimisticWithSnapshot(
    threadId: ThreadId,
    snapshotItems: readonly TurnItem[],
  ): TurnItem[] {
    const byRun = this.optimisticUserItems.get(threadId);
    if (byRun === undefined || byRun.size === 0) {
      return [...snapshotItems];
    }
    const committedRunIds = new Set<RunId>();
    for (const item of snapshotItems) {
      if (item.type === "user_message" && item.runId !== null) {
        committedRunIds.add(item.runId);
      }
    }
    const pending: TurnItem[] = [];
    for (const [runId, optimistic] of [...byRun.entries()]) {
      if (committedRunIds.has(runId)) {
        byRun.delete(runId);
      } else {
        pending.push(optimistic);
      }
    }
    if (byRun.size === 0) {
      this.optimisticUserItems.delete(threadId);
    }
    return pending.length > 0 ? [...snapshotItems, ...pending] : [...snapshotItems];
  }

  /** Replaces a cached turn item in place (e.g. after lazy-loading full tool call details). */
  replaceTurnItem(threadId: ThreadId, item: TurnItem): boolean {
    const detail = this.threadDetails.get(threadId);
    if (detail === undefined) return false;
    let index = -1;
    for (let i = detail.items.length - 1; i >= 0; i -= 1) {
      if (detail.items[i]!.id === item.id) {
        index = i;
        break;
      }
    }
    if (index === -1) return false;
    const items = detail.items.slice();
    items[index] = item;
    this.threadDetails.set(threadId, { ...detail, items });
    this.detailsRevision.update((revision) => revision + 1);
    return true;
  }

  getThreadSeq(threadId: ThreadId): number {
    return this.threadSeqMap.get(threadId) ?? 0;
  }

  /** Marks a thread as catching up until the server emits `synchronized`. */
  markThreadSynchronizing(threadId: ThreadId): void {
    if (this.synchronizedThreads.delete(threadId)) {
      this.detailsRevision.update((revision) => revision + 1);
    }
  }

  /** Reactive check: true once the active subscription has finished catch-up (`synchronized`). */
  isThreadSynchronized(threadId: ThreadId): boolean {
    this.detailsRevision();
    return this.synchronizedThreads.has(threadId);
  }

  clearThreadCache(threadId?: ThreadId): void {
    if (threadId === undefined) {
      this.threadDetails.clear();
      this.threadSeqMap.clear();
      this.threadSnapshotIds.clear();
      this.synchronizedThreads.clear();
    } else {
      this.threadDetails.delete(threadId);
      this.threadSeqMap.delete(threadId);
      this.threadSnapshotIds.delete(threadId);
      this.synchronizedThreads.delete(threadId);
    }
    this.detailsRevision.update((revision) => revision + 1);
  }

  /** Clears all cached server data (used when an environment is forgotten). */
  reset(): void {
    this.gitActions.clear();
    this.vcsBranchStreams.reset();
    this.vcsStatusStreams.reset();
    this.pullRequestStreams.reset();
    this.commandOutputs.reset();
    batch(() => {
      this.sessionScopes.set([]);
      this.connectionState.set("disconnected");
      this.lastError.set(null);
      this.descriptor.set(null);
      this.providers.set([]);
      this.modelsByProvider.set({});
      this.projects.set([]);
      this.topics.set([]);
      this.pendingAttention.set([]);
      this.threads.set([]);
      this.shellSeq.set(0);
      this.activeThreadId.set(null);
      this.peerLinks.set([]);
      this.peerThreadDetails.set({});
      this.terminalBuffers.set({});
      this.threadPreviewStates.set({});
      this.detailsRevision.update((revision) => revision + 1);
      this.topicDetailsRevision.update((revision) => revision + 1);
    });
    this.hasShellSnapshot = false;
    this.topicDetails.clear();
    this.threadDetails.clear();
    this.threadSeqMap.clear();
    this.threadSnapshotIds.clear();
    this.synchronizedThreads.clear();
    this.optimisticUserItems.clear();
    this.peerThreadSeqMap.clear();
    this.peerThreadSnapshotKeys.clear();
    this.revokedPeerLinkIds.clear();
    this.peerLinksEpoch += 1;
    this.removedThreadShellSeq.clear();
    this.reconciledThreadShells.clear();
  }
}

function shouldApplyReconciledThread(
  existing: ThreadShell | undefined,
  incoming: ThreadShell,
): boolean {
  if (existing === undefined) return true;
  if (incoming.updatedAt > existing.updatedAt) return true;
  if (incoming.updatedAt < existing.updatedAt) return false;
  if (existing.linkOrigin?.fenced === true && incoming.linkOrigin?.fenced !== true) {
    return true;
  }
  if (existing.linkOrigin?.fenced !== true && incoming.linkOrigin?.fenced === true) {
    return false;
  }
  return (incoming.handoff?.updatedAt ?? "") >= (existing.handoff?.updatedAt ?? "");
}
