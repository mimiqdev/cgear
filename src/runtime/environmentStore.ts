import { batch, computed, signal, type Accessor, type Signal } from "nsh";

import type {
  EnvironmentDescriptor,
  EnvironmentId,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ProjectShell,
  ShellStreamMessage,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  ThreadStreamMessage,
  TurnItem,
} from "../contracts";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "auth_error";

function upsertById<T>(list: readonly T[], value: T, idOf: (entry: T) => string): T[] {
  const targetId = idOf(value);
  const index = list.findIndex((entry) => idOf(entry) === targetId);
  if (index === -1) return [...list, value];
  const next = list.slice();
  next[index] = value;
  return next;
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
    case "synchronized":
      return null;
  }
}

/**
 * Reactive per-environment state store: connection metadata, shell lists, and
 * per-thread detail caches keyed by thread id so a late event for an old
 * selection can never overwrite the newly selected thread.
 */
export class EnvironmentStore {
  readonly environmentId: EnvironmentId;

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
  readonly threads: Signal<ThreadShell[]> = signal<ThreadShell[]>([]);
  readonly shellSeq: Signal<number> = signal<number>(0);

  readonly activeThreadId: Signal<ThreadId | null> = signal<ThreadId | null>(null);
  readonly activeThreadDetail: Accessor<ThreadDetail | null>;

  /** Per-thread detail cache, keyed by thread id. */
  readonly threadDetails = new Map<ThreadId, ThreadDetail>();
  /** Last committed thread stream sequence per thread. */
  readonly threadSeqMap = new Map<ThreadId, number>();

  private readonly detailsRevision = signal<number>(0);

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
    this.providers.set([...providers]);
    let next: Record<ProviderInstanceId, ProviderModelInfo[]> | null = null;
    for (const provider of providers) {
      const models = provider.models ?? [];
      if (models.length === 0) continue;
      next ??= { ...this.modelsByProvider() };
      next[provider.instanceId] = [...models];
    }
    if (next !== null) {
      this.modelsByProvider.set(next);
    }
  }

  setModels(providerInstanceId: ProviderInstanceId, models: readonly ProviderModelInfo[]): void {
    this.modelsByProvider.update((current) => ({
      ...current,
      [providerInstanceId]: [...models],
    }));
  }

  getModels(providerInstanceId: ProviderInstanceId): ProviderModelInfo[] {
    return this.modelsByProvider()[providerInstanceId] ?? [];
  }

  // --- shell stream --------------------------------------------------------

  applyShellMessage(msg: ShellStreamMessage): void {
    const currentSeq = this.shellSeq();

    if (msg.type === "snapshot") {
      if (msg.seq < currentSeq) return;
      batch(() => {
        this.projects.set([...msg.projects]);
        this.threads.set([...msg.threads]);
        this.shellSeq.set(msg.seq);
      });
      const present = new Set<ThreadId>(msg.threads.map((thread) => thread.id));
      for (const threadId of [...this.threadDetails.keys()]) {
        if (!present.has(threadId)) {
          this.threadDetails.delete(threadId);
          this.threadSeqMap.delete(threadId);
        }
      }
      const activeThread = this.activeThreadId();
      if (activeThread !== null && !present.has(activeThread)) {
        this.activeThreadId.set(null);
        this.detailsRevision.update((revision) => revision + 1);
      }
      for (const thread of msg.threads) {
        this.updateCachedThreadShell(thread);
      }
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
          this.removeThreadFromCache(threadId);
        }
        return;
      }

      case "threadUpserted":
        batch(() => {
          this.threads.update((threads) =>
            upsertById(threads, msg.thread, (thread) => thread.id),
          );
          this.shellSeq.set(msg.seq);
        });
        this.updateCachedThreadShell(msg.thread);
        return;

      case "threadRemoved":
        batch(() => {
          this.threads.update((threads) => threads.filter((thread) => thread.id !== msg.threadId));
          this.shellSeq.set(msg.seq);
        });
        this.removeThreadFromCache(msg.threadId);
        return;

      case "synchronized":
        this.shellSeq.set(msg.seq);
        return;
    }
  }

  private removeThreadFromCache(threadId: ThreadId): void {
    this.threadDetails.delete(threadId);
    this.threadSeqMap.delete(threadId);
    if (this.activeThreadId() === threadId) {
      this.activeThreadId.set(null);
      this.detailsRevision.update((revision) => revision + 1);
    }
  }

  private updateCachedThreadShell(thread: ThreadShell): void {
    const detail = this.threadDetails.get(thread.id);
    if (detail === undefined || detail.thread === thread) return;
    this.threadDetails.set(thread.id, { ...detail, thread });
    if (this.activeThreadId() === thread.id) {
      this.detailsRevision.update((revision) => revision + 1);
    }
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
    const currentSeq = this.threadSeqMap.get(threadId) ?? 0;

    if (msg.type === "snapshot") {
      // A stale snapshot must not overwrite a newer state for this thread.
      if (msg.seq < currentSeq) return;
      const detail: ThreadDetail = { ...msg.detail, seq: msg.seq };
      this.threadDetails.set(threadId, detail);
      this.threadSeqMap.set(threadId, msg.seq);
      if (this.activeThreadId() === threadId) {
        this.detailsRevision.update((revision) => revision + 1);
      }
      return;
    }

    // Ephemeral text/reasoning deltas share the latest persisted sequence and must flow when seq >= currentSeq.
    if (msg.type === "textDelta") {
      if (msg.seq < currentSeq) return;
    } else if (msg.seq <= currentSeq) {
      return;
    }

    let detail = this.threadDetails.get(threadId);
    if (detail === undefined) {
      const shell = this.threads().find((thread) => thread.id === threadId);
      if (shell === undefined) {
        // Wait for the snapshot instead of advancing the sequence without state.
        return;
      }
      detail = {
        thread: shell,
        runs: [],
        items: [],
        pendingRequests: [],
        delegatedTasks: [],
        checkpoints: [],
        seq: currentSeq,
      };
    }

    const next = this.reduceThreadDetail(detail, msg);
    this.threadDetails.set(threadId, { ...next, seq: msg.seq });
    this.threadSeqMap.set(threadId, msg.seq);
    if (this.activeThreadId() === threadId) {
      this.detailsRevision.update((revision) => revision + 1);
    }
  }

  private reduceThreadDetail(
    detail: ThreadDetail,
    msg: ThreadStreamMessage,
  ): ThreadDetail {
    switch (msg.type) {
      case "snapshot":
        return { ...msg.detail, seq: msg.seq };

      case "threadUpdated":
        return { ...detail, thread: msg.thread, seq: msg.seq };

      case "runUpdated":
        return {
          ...detail,
          runs: upsertById(detail.runs, msg.run, (run) => run.id),
          seq: msg.seq,
        };

      case "itemUpserted":
        return {
          ...detail,
          items: upsertById(detail.items, msg.item, (item) => item.id),
          seq: msg.seq,
        };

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

      case "synchronized":
        return { ...detail, seq: msg.seq };
    }
  }

  private applyTextDelta(
    detail: ThreadDetail,
    msg: Extract<ThreadStreamMessage, { type: "textDelta" }>,
  ): ThreadDetail {
    const now = new Date().toISOString();
    const items = detail.items.slice();
    const index = items.findIndex((item) => item.id === msg.itemId);

    if (index === -1) {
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
      items.push(item);
    } else {
      const current = items[index];
      if (current !== undefined && (current.type === "assistant_message" || current.type === "reasoning")) {
        items[index] = {
          ...current,
          text: current.text + msg.delta,
          streaming: true,
          updatedAt: now,
        };
      }
    }

    return { ...detail, items, seq: msg.seq };
  }

  // --- selection / cache helpers -------------------------------------------

  setActiveThread(threadId: ThreadId | null): void {
    this.activeThreadId.set(threadId);
  }

  getThreadDetail(threadId: ThreadId): ThreadDetail | null {
    return this.threadDetails.get(threadId) ?? null;
  }

  getThreadSeq(threadId: ThreadId): number {
    return this.threadSeqMap.get(threadId) ?? 0;
  }

  clearThreadCache(threadId?: ThreadId): void {
    if (threadId === undefined) {
      this.threadDetails.clear();
      this.threadSeqMap.clear();
    } else {
      this.threadDetails.delete(threadId);
      this.threadSeqMap.delete(threadId);
    }
    this.detailsRevision.update((revision) => revision + 1);
  }

  /** Clears all cached server data (used when an environment is forgotten). */
  reset(): void {
    batch(() => {
      this.connectionState.set("disconnected");
      this.lastError.set(null);
      this.descriptor.set(null);
      this.providers.set([]);
      this.modelsByProvider.set({});
      this.projects.set([]);
      this.threads.set([]);
      this.shellSeq.set(0);
      this.activeThreadId.set(null);
      this.detailsRevision.update((revision) => revision + 1);
    });
    this.threadDetails.clear();
    this.threadSeqMap.clear();
  }
}
