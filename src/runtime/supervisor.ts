import { batch } from "nsh";

import type {
  CommandReceipt,
  EnvironmentDescriptor,
  EnvironmentId,
  OrchestrationCommand,
  PeerLinkId,
  RpcError,
  TerminalId,
  ThreadId,
} from "../contracts";
import { peerThreadKey, type ConnectionState, type EnvironmentStore } from "./environmentStore";
import {
  CommandRejectedError,
  EnvironmentIdentityMismatchError,
  RpcWebSocket,
  buildHttpBaseUrl,
  buildWsUrl,
  dispatchCommand as dispatchCommandHttp,
  fetchEnvironmentDescriptor,
  fetchPeerLinks,
  fetchProviders,
  isAuthHttpError,
  isAuthRpcError,
  isAuthTransportError,
  isEndpointUnavailableError,
  mintWsTicket,
  type DirectTarget,
  type RpcWebSocketHandlers,
} from "./rpcClient";

export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 15_000;
export const BACKOFF_RESET_AFTER_MS = 30_000;
export const COMMAND_TIMEOUT_MS = 30_000;

/** Ported retry ladder: jittered, capped, 500ms floor up to 15s ceiling. */
export function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(
    RETRY_MAX_DELAY_MS,
    RETRY_BASE_DELAY_MS * 2 ** (Math.max(0, failureCount) + 1),
  );
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

interface PendingCommand {
  resolve(receipt: CommandReceipt): void;
  reject(error: unknown): void;
  timer: number;
}

interface PeerThreadSubscription {
  linkId: PeerLinkId;
  remoteThreadId: ThreadId;
}

export interface SupervisorSubscriptionSnapshot {
  readonly subscribedThreadId: ThreadId | null;
  readonly sideThreadSubscriptions: ReadonlyMap<ThreadId, number>;
  readonly peerThreadSubscriptions: ReadonlyMap<string, PeerThreadSubscription>;
  readonly activeTerminals: ReadonlyMap<TerminalId, ThreadId>;
}

export interface EnvironmentSupervisorStopOptions {
  /** Keeps the shared store's `connectionState` untouched during a supervisor swap. */
  preserveStoreState?: boolean;
}

export interface EnvironmentSupervisorOptions {
  environmentId: EnvironmentId;
  target: DirectTarget;
  token: string;
  store: EnvironmentStore;
  wsPath?: string;
  initialSubscriptions?: SupervisorSubscriptionSnapshot;
}

type AttemptOutcome =
  | { kind: "auth_error"; message: string }
  | { kind: "stopped" }
  | { kind: "failure"; message: string; stable: boolean };

/**
 * Single transport retry owner for one environment.
 *
 * Owns at most one live WebSocket, drives capped exponential backoff with
 * jitter, stops permanently on auth failures, and re-subscribes the shell and
 * active thread streams from the last committed sequences after reconnect.
 * It never falls back to loopback: the only target is the configured address.
 */
export class EnvironmentSupervisor {
  readonly environmentId: EnvironmentId;
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly token: string;
  private readonly store: EnvironmentStore;

  private stopped = false;
  private running = false;
  private authFailed = false;
  private hasConnected = false;
  private failureCount = 0;
  private socket: RpcWebSocket | null = null;
  private subscribedThreadId: ThreadId | null = null;
  private readonly sideThreadSubscriptions = new Map<ThreadId, number>();
  private readonly peerThreadSubscriptions = new Map<string, PeerThreadSubscription>();
  private readonly activeTerminals = new Map<TerminalId, ThreadId>();
  private retryTimer: number | undefined;
  private sleepResolve: ((reason: "timeout" | "retry" | "stopped") => void) | null = null;
  private connectGeneration = 0;
  private readonly pendingCommands = new Map<string, PendingCommand>();

  constructor(options: EnvironmentSupervisorOptions) {
    this.environmentId = options.environmentId;
    const target: DirectTarget = {
      host: options.target.host,
      port: options.target.port,
      useTls: options.target.useTls,
    };
    this.baseUrl = buildHttpBaseUrl(target);
    this.wsUrl = buildWsUrl(target, options.wsPath);
    this.token = options.token;
    this.store = options.store;
    if (options.initialSubscriptions !== undefined) {
      this.subscribedThreadId = options.initialSubscriptions.subscribedThreadId;
      for (const [threadId, count] of options.initialSubscriptions.sideThreadSubscriptions) {
        if (count > 0) this.sideThreadSubscriptions.set(threadId, count);
      }
      for (const [key, subscription] of options.initialSubscriptions.peerThreadSubscriptions) {
        this.peerThreadSubscriptions.set(key, {
          linkId: subscription.linkId,
          remoteThreadId: subscription.remoteThreadId,
        });
      }
      for (const [terminalId, threadId] of options.initialSubscriptions.activeTerminals) {
        this.activeTerminals.set(terminalId, threadId);
      }
    }
  }

  /** Captures active subscription intents so a replacement supervisor can re-subscribe after re-pair. */
  snapshotSubscriptions(): SupervisorSubscriptionSnapshot {
    const peerCopies = new Map<string, PeerThreadSubscription>();
    for (const [key, subscription] of this.peerThreadSubscriptions) {
      peerCopies.set(key, {
        linkId: subscription.linkId,
        remoteThreadId: subscription.remoteThreadId,
      });
    }
    return {
      subscribedThreadId: this.subscribedThreadId,
      sideThreadSubscriptions: new Map(this.sideThreadSubscriptions),
      peerThreadSubscriptions: peerCopies,
      activeTerminals: new Map(this.activeTerminals),
    };
  }

  /** Current connection state (also exposed reactively on the store). */
  get connectionState(): ConnectionState {
    return this.store.connectionState();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  start(): void {
    if (this.stopped || this.running || this.authFailed) return;
    this.running = true;
    if (!this.hasConnected && this.failureCount === 0) {
      this.setConnectionState("connecting");
    }
    void this.runLoop().catch((error) => {
      this.running = false;
      if (!this.stopped) {
        console.error("Environment supervisor loop failed:", error);
        this.setConnectionState("reconnecting", messageOf(error));
      }
    });
  }

  async stop(options?: EnvironmentSupervisorStopOptions): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
    this.connectGeneration += 1;
    this.cancelSleep("stopped");
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      await socket.close().catch(() => undefined);
    }
    this.rejectPendingCommands(new Error("Environment connection stopped."));
    if (options?.preserveStoreState !== true) {
      this.store.connectionState.set("disconnected");
    }
  }

  /** Skips the current backoff wait (ignored in auth_error / stopped). */
  retryNow(): void {
    if (this.stopped || this.authFailed) return;
    if (this.retryTimer !== undefined || this.sleepResolve !== null) {
      this.cancelSleep("retry");
      return;
    }
    if (!this.running) {
      this.start();
    }
  }

  /**
   * Dispatches an orchestration command over the live socket when connected,
   * falling back to the direct HTTP endpoint otherwise (or if the socket drops
   * before a result arrives). The command's `commandId` makes the fallback
   * idempotent on the server.
   */
  async dispatchCommand(command: OrchestrationCommand): Promise<CommandReceipt> {
    const socket = this.socket;
    if (socket !== null && socket.isOpen && !this.stopped) {
      const requestId = crypto.randomUUID();
      try {
        return await this.dispatchOverSocket(socket, requestId, command);
      } catch (error) {
        if (error instanceof CommandRejectedError) {
          if (error.rpcError !== null && isAuthRpcError(error.rpcError)) {
            this.enterAuthError(error.message);
          }
          throw error;
        }
        if (isAuthTransportError(error)) {
          this.enterAuthError(messageOf(error));
          throw error;
        }
        // Transport failed before a receipt: fall through to the HTTP endpoint
        // with the same commandId, which the server deduplicates.
      }
    }
    try {
      return await dispatchCommandHttp(this.baseUrl, this.token, command);
    } catch (error) {
      if (isAuthHttpError(error)) {
        this.enterAuthError(messageOf(error));
      }
      throw error;
    }
  }

  subscribeThread(threadId: ThreadId, afterSeq?: number): void {
    this.subscribedThreadId = threadId;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    const seq = afterSeq ?? this.store.getThreadSeq(threadId);
    void socket.subscribeThread(threadId, seq > 0 ? seq : undefined).catch((error) => {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    });
  }

  unsubscribeThread(threadId: ThreadId): void {
    if (this.subscribedThreadId === threadId) this.subscribedThreadId = null;
    if (this.sideThreadSubscriptions.has(threadId)) return;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    void socket.unsubscribeThread(threadId).catch(() => undefined);
  }

  /**
   * Ref-counted subscription for threads viewed outside the main selection
   * (such as subagent panes in the right sidebar).
   */
  subscribeSideThread(threadId: ThreadId, afterSeq?: number): void {
    const count = this.sideThreadSubscriptions.get(threadId) ?? 0;
    this.sideThreadSubscriptions.set(threadId, count + 1);
    if (count > 0) return;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    const seq = afterSeq ?? this.store.getThreadSeq(threadId);
    void socket.subscribeThread(threadId, seq > 0 ? seq : undefined).catch((error) => {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    });
  }

  unsubscribeSideThread(threadId: ThreadId): void {
    const count = this.sideThreadSubscriptions.get(threadId);
    if (count === undefined) return;
    if (count > 1) {
      this.sideThreadSubscriptions.set(threadId, count - 1);
      return;
    }
    this.sideThreadSubscriptions.delete(threadId);
    if (threadId === this.store.activeThreadId() || threadId === this.subscribedThreadId) return;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    void socket.unsubscribeThread(threadId).catch(() => undefined);
  }

  /** Subscribes to a remote thread stream relayed through a peer link. */
  subscribePeerThread(linkId: PeerLinkId, remoteThreadId: ThreadId, afterSeq?: number): void {
    this.peerThreadSubscriptions.set(peerThreadKey(linkId, remoteThreadId), {
      linkId,
      remoteThreadId,
    });
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    const seq = afterSeq ?? this.store.getPeerThreadSeq(linkId, remoteThreadId);
    void socket
      .subscribePeerThread(linkId, remoteThreadId, seq > 0 ? seq : undefined)
      .catch((error) => {
        if (!this.stopped) this.store.lastError.set(messageOf(error));
      });
  }

  unsubscribePeerThread(linkId: PeerLinkId, remoteThreadId: ThreadId): void {
    this.peerThreadSubscriptions.delete(peerThreadKey(linkId, remoteThreadId));
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    void socket.unsubscribePeerThread(linkId, remoteThreadId).catch(() => undefined);
  }

  /**
   * Attaches a terminal stream. The attachment is remembered and re-sent after
   * every reconnect so the terminal keeps streaming across transport drops.
   */
  async terminalAttach(threadId: ThreadId, terminalId: TerminalId): Promise<void> {
    this.activeTerminals.set(terminalId, threadId);
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    try {
      await socket.terminalAttach(threadId, terminalId);
    } catch (error) {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    }
  }

  async terminalDetach(terminalId: TerminalId): Promise<void> {
    this.activeTerminals.delete(terminalId);
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    try {
      await socket.terminalDetach(terminalId);
    } catch {
      // Detach is best-effort; the socket may already be closing.
    }
  }

  async terminalInput(terminalId: TerminalId, data: string): Promise<void> {
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    try {
      await socket.terminalInput(terminalId, data);
    } catch (error) {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    }
  }

  async terminalResize(terminalId: TerminalId, cols: number, rows: number): Promise<void> {
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    try {
      await socket.terminalResize(terminalId, cols, rows);
    } catch (error) {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    }
  }

  private async runLoop(): Promise<void> {
    try {
      while (!this.stopped && !this.authFailed) {
        const nextState: ConnectionState =
          this.hasConnected || this.failureCount > 0 ? "reconnecting" : "connecting";
        this.setConnectionState(nextState);

        const outcome = await this.runAttempt();
        if (this.stopped) break;
        if (outcome.kind === "auth_error") {
          this.enterAuthError(outcome.message);
          break;
        }
        if (this.authFailed) break;
        if (outcome.kind === "stopped") break;

        if (outcome.stable) {
          this.failureCount = 0;
        }
        const delayMs = retryDelayMs(this.failureCount, Math.random());
        this.failureCount += 1;
        this.setConnectionState("reconnecting", outcome.message);

        const reason = await this.sleep(delayMs);
        if (reason === "stopped" || this.stopped || this.authFailed) break;
      }
    } finally {
      this.running = false;
    }
  }

  private async runAttempt(): Promise<AttemptOutcome> {
    let descriptor: EnvironmentDescriptor;
    try {
      descriptor = await fetchEnvironmentDescriptor(this.baseUrl);
    } catch (error) {
      if (this.stopped || this.authFailed) return { kind: "stopped" };
      if (isAuthHttpError(error)) {
        return { kind: "auth_error", message: messageOf(error) };
      }
      return { kind: "failure", message: messageOf(error), stable: false };
    }

    if (this.stopped || this.authFailed) return { kind: "stopped" };
    if (descriptor.environmentId !== this.environmentId) {
      const mismatch = new EnvironmentIdentityMismatchError(
        this.environmentId,
        descriptor.environmentId,
      );
      return { kind: "failure", message: mismatch.message, stable: false };
    }

    let ticket: string | undefined;

    try {
      const ticketResponse = await mintWsTicket(this.baseUrl, this.token);
      ticket = ticketResponse.ticket;
    } catch (error) {
      if (this.stopped || this.authFailed) return { kind: "stopped" };
      if (isAuthHttpError(error)) {
        return { kind: "auth_error", message: messageOf(error) };
      }
      if (!isEndpointUnavailableError(error)) {
        return { kind: "failure", message: messageOf(error), stable: false };
      }
    }

    if (this.stopped || this.authFailed) return { kind: "stopped" };

    let socket: RpcWebSocket | null = null;
    let connectError: unknown = null;
    const attempts: Array<string | undefined> =
      ticket !== undefined ? [ticket, undefined] : [undefined];
    for (const attemptTicket of attempts) {
      try {
        socket = await RpcWebSocket.connect({
          wsUrl: this.wsUrl,
          token: this.token,
          ...(attemptTicket !== undefined ? { ticket: attemptTicket } : {}),
          handlers: this.createSocketHandlers(),
        });
        break;
      } catch (error) {
        connectError = error;
        // A ticket failure falls through to the Authorization-header attempt.
        if (attemptTicket === undefined) break;
      }
    }
    if (socket === null) {
      if (this.stopped || this.authFailed) return { kind: "stopped" };
      if (isAuthTransportError(connectError)) {
        return { kind: "auth_error", message: messageOf(connectError) };
      }
      const probe = await this.probeAuth();
      if (this.stopped || this.authFailed) return { kind: "stopped" };
      if (probe === "auth_error") {
        return { kind: "auth_error", message: messageOf(connectError) };
      }
      return { kind: "failure", message: messageOf(connectError), stable: false };
    }

    if (this.stopped || this.authFailed) {
      await socket.close().catch(() => undefined);
      return { kind: "stopped" };
    }

    this.socket = socket;
    this.hasConnected = true;
    const generation = ++this.connectGeneration;
    const connectedAt = performance.now();
    batch(() => {
      this.store.connectionState.set("connected");
      this.store.lastError.set(null);
    });

    try {
      await this.subscribeInitial(socket);
    } catch {
      // A failed write means the socket is going away; socket.closed reports it.
    }
    void this.refreshMetadata(generation, descriptor);

    const closeError = await socket.closed;
    if (this.socket === socket) this.socket = null;
    this.rejectPendingCommands(new Error(closeError?.message ?? "Connection closed."));
    await socket.close().catch(() => undefined);
    const stable = performance.now() - connectedAt >= BACKOFF_RESET_AFTER_MS;

    if (this.stopped) return { kind: "stopped" };
    if (closeError?.authFailure === true) {
      return { kind: "auth_error", message: closeError.message };
    }
    return {
      kind: "failure",
      message: closeError?.message ?? "Connection closed.",
      stable,
    };
  }

  private async subscribeInitial(socket: RpcWebSocket): Promise<void> {
    const shellSeq = this.store.shellSeq();
    await socket.subscribeShell(shellSeq > 0 ? shellSeq : undefined);

    const threadId = this.store.activeThreadId() ?? this.subscribedThreadId;
    if (threadId !== null) {
      this.subscribedThreadId = threadId;
      const threadSeq = this.store.getThreadSeq(threadId);
      await socket.subscribeThread(threadId, threadSeq > 0 ? threadSeq : undefined);
    }

    for (const sideThreadId of this.sideThreadSubscriptions.keys()) {
      if (sideThreadId === threadId) continue;
      const sideSeq = this.store.getThreadSeq(sideThreadId);
      await socket.subscribeThread(sideThreadId, sideSeq > 0 ? sideSeq : undefined);
    }

    for (const subscription of this.peerThreadSubscriptions.values()) {
      const seq = this.store.getPeerThreadSeq(subscription.linkId, subscription.remoteThreadId);
      await socket.subscribePeerThread(
        subscription.linkId,
        subscription.remoteThreadId,
        seq > 0 ? seq : undefined,
      );
    }

    for (const [terminalId, terminalThreadId] of this.activeTerminals) {
      await socket.terminalAttach(terminalThreadId, terminalId);
    }
  }

  private createSocketHandlers(): RpcWebSocketHandlers {
    return {
      onShellMessage: (message) => {
        if (!this.stopped) this.store.applyShellMessage(message);
      },
      onThreadMessage: (threadId, message) => {
        if (!this.stopped) this.store.applyThreadMessage(threadId, message);
      },
      onCommandResult: (requestId, receipt) => {
        this.settleCommand(requestId, receipt);
      },
      onError: (error, requestId) => {
        this.handleServerError(error, requestId);
      },
      onTerminalOutput: (terminalId, data) => {
        if (!this.stopped) this.store.applyTerminalOutput(terminalId, data);
      },
      onTerminalExit: (terminalId, exitCode) => {
        if (!this.stopped) this.store.applyTerminalExit(terminalId, exitCode);
      },
      onPeerThreadEvent: (linkId, remoteThreadId, message) => {
        if (!this.stopped) this.store.applyPeerThreadMessage(linkId, remoteThreadId, message);
      },
    };
  }

  private dispatchOverSocket(
    socket: RpcWebSocket,
    requestId: string,
    command: OrchestrationCommand,
  ): Promise<CommandReceipt> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCommands.delete(requestId)) {
          reject(new Error("Command timed out waiting for the server."));
        }
      }, COMMAND_TIMEOUT_MS);
      this.pendingCommands.set(requestId, { resolve, reject, timer });
      void socket.dispatchCommand(requestId, command).catch((error) => {
        const pending = this.pendingCommands.get(requestId);
        if (pending === undefined) return;
        this.pendingCommands.delete(requestId);
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private settleCommand(requestId: string, receipt: CommandReceipt): void {
    const pending = this.pendingCommands.get(requestId);
    if (pending === undefined) return;
    this.pendingCommands.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(receipt);
  }

  private handleServerError(error: RpcError, requestId?: string): void {
    if (requestId !== undefined) {
      const pending = this.pendingCommands.get(requestId);
      if (pending !== undefined) {
        this.pendingCommands.delete(requestId);
        clearTimeout(pending.timer);
        if (!this.stopped && isAuthRpcError(error)) this.enterAuthError(error.message);
        pending.reject(new CommandRejectedError(error));
        return;
      }
    }
    if (this.stopped) return;
    if (isAuthRpcError(error)) {
      this.enterAuthError(error.message);
      return;
    }
    this.store.lastError.set(error.message);
  }

  private rejectPendingCommands(error: Error): void {
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingCommands.clear();
  }

  private async probeAuth(): Promise<"ok" | "auth_error" | "unknown"> {
    try {
      await fetchProviders(this.baseUrl, this.token);
      return "ok";
    } catch (error) {
      return isAuthHttpError(error) ? "auth_error" : "unknown";
    }
  }

  private async refreshMetadata(
    generation: number,
    initialDescriptor?: EnvironmentDescriptor,
  ): Promise<void> {
    try {
      const descriptor = initialDescriptor ?? (await fetchEnvironmentDescriptor(this.baseUrl));
      if (this.stopped || generation !== this.connectGeneration) return;
      if (descriptor.environmentId !== this.environmentId) {
        throw new EnvironmentIdentityMismatchError(
          this.environmentId,
          descriptor.environmentId,
        );
      }
      this.store.setDescriptor(descriptor);
      const descriptorProviders = descriptor.providers ?? [];
      if (descriptorProviders.length > 0) {
        this.store.setProviders(descriptorProviders);
      }
      const providers = await fetchProviders(this.baseUrl, this.token);
      if (this.stopped || generation !== this.connectGeneration) return;
      this.store.setProviders(providers);
      const peerLinks = await fetchPeerLinks(this.baseUrl, this.token);
      if (this.stopped || generation !== this.connectGeneration) return;
      this.store.setPeerLinks(peerLinks);
    } catch (error) {
      if (this.stopped || generation !== this.connectGeneration) return;
      if (error instanceof EnvironmentIdentityMismatchError) {
        this.store.lastError.set(error.message);
        const socket = this.socket;
        if (socket !== null) await socket.close().catch(() => undefined);
        return;
      }
      if (isAuthHttpError(error)) {
        this.enterAuthError(messageOf(error));
        const socket = this.socket;
        if (socket !== null) await socket.close().catch(() => undefined);
      }
      // Metadata refresh is best-effort; the live stream stays open.
    }
  }

  private enterAuthError(message: string): void {
    if (this.stopped || this.authFailed) return;
    this.authFailed = true;
    this.cancelSleep("stopped");
    this.setConnectionState("auth_error", message);
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      void socket.close().catch(() => undefined);
    }
    this.rejectPendingCommands(new Error(message));
  }

  private setConnectionState(next: ConnectionState, error?: string): void {
    if (this.stopped) return;
    batch(() => {
      this.store.connectionState.set(next);
      if (error !== undefined) this.store.lastError.set(error);
    });
  }

  private sleep(ms: number): Promise<"timeout" | "retry" | "stopped"> {
    return new Promise((resolve) => {
      const resolveOnce = (reason: "timeout" | "retry" | "stopped"): void => {
        this.sleepResolve = null;
        this.retryTimer = undefined;
        resolve(reason);
      };
      this.sleepResolve = resolveOnce;
      this.retryTimer = setTimeout(() => {
        if (this.sleepResolve === resolveOnce) resolveOnce("timeout");
      }, Math.max(0, ms));
    });
  }

  private cancelSleep(reason: "retry" | "stopped"): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const resolve = this.sleepResolve;
    this.sleepResolve = null;
    if (resolve !== null) resolve(reason);
  }
}
