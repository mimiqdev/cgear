import { batch, computed, signal, type Accessor, type Signal } from "nsh";

import type {
  CommandId,
  CommandReceipt,
  EnvironmentId,
  OrchestrationCommand,
  PairingExchangeRequest,
  ProjectId,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ThreadId,
} from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import {
  buildHttpBaseUrl,
  exchangePairingCode,
  fetchModels,
  fetchProviders,
  type DirectTarget,
} from "./rpcClient";
import {
  clearDraft as clearPersistedDraft,
  draftKey,
  loadDrafts,
  loadLastSelection,
  loadSavedEnvironments,
  removeEnvironment,
  saveEnvironment,
  saveLastSelection,
  setDraft as persistDraft,
  type LastSelection,
  type SavedEnvironment,
} from "./storage";
import { EnvironmentSupervisor } from "./supervisor";

type WithoutCommandId<T> = T extends { commandId: CommandId } ? Omit<T, "commandId"> : never;

/** An orchestration command before the registry assigns its idempotency `commandId`. */
export type OrchestrationCommandInput = WithoutCommandId<OrchestrationCommand> & {
  commandId?: CommandId;
};

export interface ClientRegistryOptions {
  /** WebSocket path on the target server; defaults to `DEFAULT_WS_PATH`. */
  wsPath?: string;
}

export interface PairAndConnectInput {
  host: string;
  port: number;
  useTls: boolean;
  code: string;
  deviceLabel: string;
  deviceOs?: string;
  deviceType?: string;
}

export interface EnvironmentConnection {
  readonly environmentId: EnvironmentId;
  readonly saved: SavedEnvironment;
  readonly store: EnvironmentStore;
  readonly supervisor: EnvironmentSupervisor;
}

function targetOf(saved: SavedEnvironment): DirectTarget {
  return { host: saved.host, port: saved.port, useTls: saved.useTls };
}

/**
 * Client-side registry for direct-IP mmq-server environments.
 *
 * Owns saved credentials, per-environment stores/supervisors, the active
 * selection, command dispatch, and unsent thread drafts.
 */
export class ClientRegistry {
  readonly environments: Signal<SavedEnvironment[]> = signal<SavedEnvironment[]>([]);
  readonly activeEnvironmentId: Signal<EnvironmentId | null> = signal<EnvironmentId | null>(null);
  readonly activeProjectId: Signal<ProjectId | null> = signal<ProjectId | null>(null);
  readonly activeThreadId: Signal<ThreadId | null> = signal<ThreadId | null>(null);
  readonly initialized: Signal<boolean> = signal<boolean>(false);
  readonly activeStore: Accessor<EnvironmentStore | null>;

  private readonly connections = new Map<EnvironmentId, EnvironmentConnection>();
  private readonly connectionsRevision = signal<number>(0);
  private readonly drafts = new Map<string, string>();
  private lastSelection: LastSelection = {
    environmentId: null,
    projectId: null,
    threadId: null,
  };
  private initPromise: Promise<void> | null = null;
  private readonly wsPath: string | undefined;

  constructor(options?: ClientRegistryOptions) {
    this.wsPath = options?.wsPath;
    this.activeStore = computed(() => {
      this.connectionsRevision();
      const environmentId = this.activeEnvironmentId();
      if (environmentId === null) return null;
      return this.connections.get(environmentId)?.store ?? null;
    });
  }

  /** Loads persisted environments, drafts, and selection, then starts supervisors. */
  init(): Promise<void> {
    if (this.initPromise === null) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const [savedEnvironments, savedDrafts, savedSelection] = await Promise.all([
      loadSavedEnvironments(),
      loadDrafts(),
      loadLastSelection(),
    ]);

    this.drafts.clear();
    for (const [key, text] of Object.entries(savedDrafts)) {
      if (text !== "") this.drafts.set(key, text);
    }

    const connections = savedEnvironments.map((saved) => this.createConnection(saved));
    for (const connection of connections) {
      this.connections.set(connection.environmentId, connection);
    }
    this.connectionsRevision.update((revision) => revision + 1);
    this.environments.set([...savedEnvironments]);

    let environmentId: EnvironmentId | null = null;
    let projectId: ProjectId | null = null;
    let threadId: ThreadId | null = null;
    if (
      savedSelection.environmentId !== null &&
      this.connections.has(savedSelection.environmentId)
    ) {
      environmentId = savedSelection.environmentId;
      projectId = savedSelection.projectId;
      threadId = savedSelection.threadId;
    } else if (savedEnvironments.length > 0) {
      environmentId = savedEnvironments[0]?.environmentId ?? null;
    }

    this.lastSelection = { environmentId, projectId, threadId };
    batch(() => {
      this.activeEnvironmentId.set(environmentId);
      this.activeProjectId.set(projectId);
      this.activeThreadId.set(threadId);
    });
    if (environmentId !== null) {
      const connection = this.connections.get(environmentId);
      connection?.store.setActiveThread(threadId);
    }
    this.persistSelection();

    for (const connection of connections) {
      connection.supervisor.start();
    }
    this.initialized.set(true);
  }

  private createConnection(
    saved: SavedEnvironment,
    existingStore?: EnvironmentStore,
  ): EnvironmentConnection {
    const store = existingStore ?? new EnvironmentStore(saved.environmentId);
    const supervisor = new EnvironmentSupervisor({
      environmentId: saved.environmentId,
      target: targetOf(saved),
      token: saved.token,
      store,
      ...(this.wsPath !== undefined ? { wsPath: this.wsPath } : {}),
    });
    return {
      environmentId: saved.environmentId,
      saved,
      store,
      supervisor,
    };
  }

  // --- environments --------------------------------------------------------

  async pairAndConnect(input: PairAndConnectInput): Promise<SavedEnvironment> {
    await this.init();
    const host = input.host.trim();
    const port = input.port;
    const code = input.code.trim();
    const deviceLabel = input.deviceLabel.trim();
    if (host === "") throw new Error("Host is required.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Port must be an integer between 1 and 65535.");
    }
    if (code === "") throw new Error("Pairing code is required.");
    if (deviceLabel === "") throw new Error("Device label is required.");

    const target: DirectTarget = { host, port, useTls: input.useTls };
    const request: PairingExchangeRequest = { code, deviceLabel };
    if (input.deviceOs !== undefined) request.deviceOs = input.deviceOs;
    if (input.deviceType !== undefined) request.deviceType = input.deviceType;

    const response = await exchangePairingCode(buildHttpBaseUrl(target), request);

    const saved: SavedEnvironment = {
      environmentId: response.environment.environmentId,
      displayName: response.environment.name,
      host,
      port,
      useTls: input.useTls,
      sessionId: response.sessionId,
      token: response.accessToken,
      maxRuntimeMode: response.maxRuntimeMode,
    };

    await saveEnvironment(saved);

    const existing = this.connections.get(saved.environmentId);
    const store = existing?.store ?? new EnvironmentStore(saved.environmentId);
    const environmentProviders = response.environment.providers ?? [];
    store.setDescriptor(response.environment);
    if (environmentProviders.length > 0) {
      store.setProviders(environmentProviders);
    }
    if (existing !== undefined) {
      await existing.supervisor.stop();
    }

    const connection = this.createConnection(saved, store);
    this.connections.set(saved.environmentId, connection);
    this.connectionsRevision.update((revision) => revision + 1);
    this.environments.update((environments) => {
      const index = environments.findIndex((entry) => entry.environmentId === saved.environmentId);
      if (index === -1) return [...environments, saved];
      const next = environments.slice();
      next[index] = saved;
      return next;
    });

    const sameActive = this.activeEnvironmentId() === saved.environmentId;
    this.applySelection(
      saved.environmentId,
      sameActive ? this.activeProjectId() : null,
      sameActive ? this.activeThreadId() : null,
    );
    connection.supervisor.start();
    return saved;
  }

  async forgetEnvironment(environmentId: EnvironmentId): Promise<void> {
    await this.init();
    const connection = this.connections.get(environmentId);
    const wasActive = this.activeEnvironmentId() === environmentId;

    if (connection !== undefined) {
      this.connections.delete(environmentId);
      this.connectionsRevision.update((revision) => revision + 1);
    }
    if (wasActive) {
      batch(() => {
        this.activeEnvironmentId.set(null);
        this.activeProjectId.set(null);
        this.activeThreadId.set(null);
      });
    }
    if (connection !== undefined) {
      await connection.supervisor.stop();
      connection.store.reset();
    }

    await removeEnvironment(environmentId);
    const prefix = `${environmentId}:`;
    for (const key of [...this.drafts.keys()]) {
      if (key.startsWith(prefix)) this.drafts.delete(key);
    }
    this.environments.update((environments) =>
      environments.filter((entry) => entry.environmentId !== environmentId),
    );

    if (wasActive) {
      this.lastSelection = { environmentId: null, projectId: null, threadId: null };
      await saveLastSelection(this.lastSelection);
      const next = this.environments()[0];
      if (next !== undefined) {
        this.selectEnvironment(next.environmentId);
      }
    }
  }

  selectEnvironment(environmentId: EnvironmentId | null): void {
    if (environmentId !== null && !this.connections.has(environmentId)) return;
    if (this.activeEnvironmentId() === environmentId) return;

    let projectId: ProjectId | null = null;
    let threadId: ThreadId | null = null;
    if (environmentId !== null && this.lastSelection.environmentId === environmentId) {
      projectId = this.lastSelection.projectId;
      threadId = this.lastSelection.threadId;
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  selectProject(projectId: ProjectId | null): void {
    const environmentId = this.activeEnvironmentId();
    const connection = environmentId === null ? undefined : this.connections.get(environmentId);
    let threadId = this.activeThreadId();
    if (threadId !== null && connection !== undefined) {
      const thread = connection.store.threads().find((entry) => entry.id === threadId);
      if (thread === undefined || thread.projectId !== projectId) {
        threadId = null;
      }
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  selectThread(threadId: ThreadId | null): void {
    const environmentId = this.activeEnvironmentId();
    if (environmentId === null) return;
    const connection = this.connections.get(environmentId);
    if (connection === undefined) return;

    let projectId = this.activeProjectId();
    if (threadId !== null) {
      const thread = connection.store.threads().find((entry) => entry.id === threadId);
      if (thread !== undefined) projectId = thread.projectId;
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  private applySelection(
    environmentId: EnvironmentId | null,
    projectId: ProjectId | null,
    threadId: ThreadId | null,
  ): void {
    const previousEnvironmentId = this.activeEnvironmentId();
    const previousThreadId = this.activeThreadId();

    if (previousEnvironmentId !== null && previousEnvironmentId !== environmentId) {
      const previous = this.connections.get(previousEnvironmentId);
      if (previous !== undefined) {
        if (previousThreadId !== null) previous.supervisor.unsubscribeThread(previousThreadId);
        previous.store.setActiveThread(null);
      }
    } else if (
      previousEnvironmentId === environmentId &&
      environmentId !== null &&
      previousThreadId !== null &&
      previousThreadId !== threadId
    ) {
      const connection = this.connections.get(environmentId);
      connection?.supervisor.unsubscribeThread(previousThreadId);
    }

    batch(() => {
      this.activeEnvironmentId.set(environmentId);
      this.activeProjectId.set(projectId);
      this.activeThreadId.set(threadId);
    });

    const connection = environmentId === null ? undefined : this.connections.get(environmentId);
    if (connection !== undefined) {
      connection.store.setActiveThread(threadId);
      const threadChanged =
        previousEnvironmentId !== environmentId || previousThreadId !== threadId;
      if (threadId !== null && threadChanged) {
        connection.supervisor.subscribeThread(threadId);
      }
    }

    this.setLastSelection({ environmentId, projectId, threadId });
  }

  private setLastSelection(selection: LastSelection): void {
    this.lastSelection = selection;
    this.persistSelection();
  }

  private persistSelection(): void {
    void saveLastSelection(this.lastSelection).catch((error) => {
      console.error("Failed to persist last selection:", error);
    });
  }

  // --- commands and provider metadata --------------------------------------

  async dispatchCommand(
    environmentId: EnvironmentId,
    command: OrchestrationCommandInput,
  ): Promise<CommandReceipt> {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) {
      throw new Error(`Environment ${environmentId} is not registered.`);
    }
    const commandId = command.commandId ?? crypto.randomUUID();
    const fullCommand = { ...command, commandId } as unknown as OrchestrationCommand;
    return connection.supervisor.dispatchCommand(fullCommand);
  }

  async refreshProviders(environmentId: EnvironmentId): Promise<ProviderInstanceDescriptor[]> {
    const connection = this.requireConnection(environmentId);
    const providers = await fetchProviders(
      buildHttpBaseUrl(targetOf(connection.saved)),
      connection.saved.token,
    );
    connection.store.setProviders(providers);
    return providers;
  }

  async loadModels(
    environmentId: EnvironmentId,
    providerInstanceId: ProviderInstanceId,
  ): Promise<ProviderModelInfo[]> {
    const connection = this.requireConnection(environmentId);
    const models = await fetchModels(
      buildHttpBaseUrl(targetOf(connection.saved)),
      connection.saved.token,
      providerInstanceId,
    );
    connection.store.setModels(providerInstanceId, models);
    return models;
  }

  retryEnvironment(environmentId: EnvironmentId): void {
    this.connections.get(environmentId)?.supervisor.retryNow();
  }

  // --- accessors -----------------------------------------------------------

  getStore(environmentId: EnvironmentId): EnvironmentStore | null {
    return this.connections.get(environmentId)?.store ?? null;
  }

  getConnection(environmentId: EnvironmentId): EnvironmentConnection | null {
    return this.connections.get(environmentId) ?? null;
  }

  private requireConnection(environmentId: EnvironmentId): EnvironmentConnection {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) {
      throw new Error(`Environment ${environmentId} is not registered.`);
    }
    return connection;
  }

  // --- drafts --------------------------------------------------------------

  getDraft(environmentId: EnvironmentId, threadId: ThreadId): string {
    return this.drafts.get(draftKey(environmentId, threadId)) ?? "";
  }

  async setDraft(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    text: string,
  ): Promise<void> {
    const key = draftKey(environmentId, threadId);
    if (text === "") this.drafts.delete(key);
    else this.drafts.set(key, text);
    await persistDraft(environmentId, threadId, text);
  }

  async clearDraft(environmentId: EnvironmentId, threadId: ThreadId): Promise<void> {
    this.drafts.delete(draftKey(environmentId, threadId));
    await clearPersistedDraft(environmentId, threadId);
  }
}

/** Convenience shared registry instance for the app. */
export const clientRegistry = new ClientRegistry();
