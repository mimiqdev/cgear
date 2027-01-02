import { routeTarget, type ConnectionRoute } from "./routes";
import { batch } from "nsh";

import type {
  AuthScope,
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
  ProtocolVersionMismatchError,
  RpcWebSocket,
  buildWsUrl,
  checkProtocolVersion,
  dispatchCommand as dispatchCommandHttp,
  fetchEnvironmentDescriptor,
  fetchPeerLinks,
  fetchProviders,
  isAuthHttpError,
  isAuthRpcError,
  isAuthTransportError,
  isEndpointUnavailableError,
  mintWsTicket,
  registerServerPublicKey,
  type RpcWebSocketError,
  type RpcWebSocketHandlers,
} from "./rpcClient";

export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 15_000;
export const BACKOFF_RESET_AFTER_MS = 30_000;
export const COMMAND_TIMEOUT_MS = 30_000;
export const WAKEUP_PROBE_TIMEOUT_MS = 3_000;

export type ConnectionWakeupReason =
  | "network-online"
  | "network-changed"
  | "application-active"
  | "application-active-long"
  | "application-focused";

export function resetsRetryBackoff(reason: ConnectionWakeupReason): boolean {
  return reason !== "application-focused";
}

export function shouldResubscribeAfterWakeup(reason: ConnectionWakeupReason): boolean {
  return (
    reason === "network-online" ||
    reason === "network-changed" ||
    reason === "application-active" ||
    reason === "application-active-long"
  );
}

export function reachesConnectionSupervisor(reason: ConnectionWakeupReason): boolean {
  return reason !== "application-focused";
}

/** Ported retry ladder: jittered, capped, 500ms floor up to 15s ceiling. */
export function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(
    RETRY_MAX_DELAY_MS,
    RETRY_BASE_DELAY_MS * 2 ** (Math.max(0, failureCount) + 1),
  );
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

const PEER_RELAY_ERROR_CODES: ReadonlySet<string> = new Set([
  "peer_link_revoked",
  "peer_relay_error",
  "peer_unreachable",
  "peer_disconnected",
]);

function isPeerRelayErrorCode(code: string | null | undefined): boolean {
  if (code === null || code === undefined) return false;
  return PEER_RELAY_ERROR_CODES.has(code.toLowerCase());
}

function isPeerLinkMissingError(error: RpcError): boolean {
  const code = error.code.toLowerCase();
  return (
    code === "peer_link_revoked" ||
    (code === "not_found" && error.message.startsWith("Peer link "))
  );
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
  routes: ConnectionRoute[];
  refreshRoutes?: () => Promise<void>;
  token: string;
  /** Pinned server X25519 public key (unpadded base64url) for identity verification and E2E. */
  serverPublicKey?: string;
  store: EnvironmentStore;
  wsPath?: string;
  initialSubscriptions?: SupervisorSubscriptionSnapshot;
  refreshCatalog?: (isCurrent: () => boolean) => Promise<void>;
  /** Override for the wakeup liveness ping timeout (defaults to `WAKEUP_PROBE_TIMEOUT_MS`). */
  wakeupProbeTimeoutMs?: number;
}

interface SocketScope {
  active: boolean;
}

type SocketEndEvent =
  | { kind: "closed"; error: RpcWebSocketError | null }
  | { kind: "probe_timeout"; message: string }
  | { kind: "superseded"; message: string };

type AttemptOutcome =
  | { kind: "auth_error"; message: string }
  | { kind: "protocol_error"; error: ProtocolVersionMismatchError }
  | { kind: "stopped" }
  | { kind: "failure"; message: string; stable: boolean; immediateRetry?: boolean };

/**
 * Single transport retry owner for one environment.
 *
 * Owns at most one live WebSocket, drives capped exponential backoff with
 * jitter, stops permanently on auth failures, and re-subscribes the shell and
 * active thread streams from the last committed sequences after reconnect.
 * Only explicitly configured routes may target loopback.
 */
export class EnvironmentSupervisor {
  readonly environmentId: EnvironmentId;
  private routes: ConnectionRoute[];
  private readonly wsPath?: string;
  private readonly refreshRoutes?: () => Promise<void>;
  private httpUrl: string | null;
  private attemptingUrl: string | null = null;

  private readonly token: string;
  private readonly serverPublicKey: string | undefined;
  private readonly store: EnvironmentStore;
  private readonly refreshCatalog: EnvironmentSupervisorOptions["refreshCatalog"];
  private readonly wakeupProbeTimeoutMs: number;

  private stopped = false;
  private running = false;
  private authFailed = false;
  private protocolBlockedError: ProtocolVersionMismatchError | null = null;
  private hasConnected = false;
  private failureCount = 0;
  private wokeDuringSetup = false;
  private socket: RpcWebSocket | null = null;
  private socketScope: SocketScope | null = null;
  private resolveActiveSocketEnd: ((event: SocketEndEvent) => void) | null = null;
  private attemptAbort: AbortController | null = null;
  private attemptGeneration = 0;
  private loopGeneration = 0;
  private wakeupProbeTimer: number | undefined;
  private activeProbeTs: number | null = null;
  private lastProbeTs = 0;
  private pendingWakeupResubscribe = false;
  private subscribedThreadId: ThreadId | null = null;
  private readonly sideThreadSubscriptions = new Map<ThreadId, number>();
  private readonly peerRetries = new Map<string, { failures: number; timer?: number }>();
  private readonly peerThreadSubscriptions = new Map<string, PeerThreadSubscription>();
  private readonly activeTerminals = new Map<TerminalId, ThreadId>();
  private retryTimer: number | undefined;
  private sleepResolve: ((reason: "timeout" | "retry" | "stopped") => void) | null = null;
  private connectGeneration = 0;
  private peerLinksFetchSeq = 0;
  private readonly pendingCommands = new Map<string, PendingCommand>();

  constructor(options: EnvironmentSupervisorOptions) {
    this.environmentId = options.environmentId;
    this.routes = options.routes;
    this.httpUrl = this.routes.length === 1 ? this.routes[0].url : null;
    this.wsPath = options.wsPath;
    this.refreshRoutes = options.refreshRoutes;
    this.token = options.token;
    this.serverPublicKey = options.serverPublicKey;
    if (this.serverPublicKey && this.httpUrl) {
      registerServerPublicKey(this.httpUrl, this.serverPublicKey);
    }
    this.store = options.store;
    this.refreshCatalog = options.refreshCatalog;
    this.wakeupProbeTimeoutMs = Math.max(
      1,
      options.wakeupProbeTimeoutMs ?? WAKEUP_PROBE_TIMEOUT_MS,
    );
    if (options.initialSubscriptions !== undefined) {
      this.subscribedThreadId = options.initialSubscriptions.subscribedThreadId;
      for (const [threadId, count] of options.initialSubscriptions.sideThreadSubscriptions) {
        if (count > 0) this.sideThreadSubscriptions.set(threadId, count);
      }
      for (const [key, subscription] of options.initialSubscriptions.peerThreadSubscriptions) {
        if (this.store.isPeerLinkRevoked(subscription.linkId)) continue;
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

  get baseUrl(): string {
    // Never redirect authenticated HTTP to a newly promoted candidate during setup.
    if (!this.httpUrl) throw new Error("Waiting for a verified route to this server.");
    if (this.serverPublicKey) registerServerPublicKey(this.httpUrl, this.serverPublicKey);
    return this.httpUrl;
  }

  setRoutes(routes: ConnectionRoute[]): void {
    this.routes = routes;
    const active = this.store.activeRoute();
    const retained = routes.find(r => r.url === active?.url);
    if (retained) {
      this.store.activeRoute.set(retained);
      return;
    }
    if (!routes.some(r => r.url === this.httpUrl)) {
      this.httpUrl = null;
    }
    if (this.socket) {
      this.reconnectSocket(this.socket, this.connectGeneration, "Active route removed.");
    } else if (this.attemptingUrl && !routes.some(r => r.url === this.attemptingUrl)) {
      this.attemptGeneration++;
      this.abortAttempt();
    } else {
      this.retryNow();
    }
  }

  get connectionState(): ConnectionState {
    return this.store.connectionState();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get protocolError(): ProtocolVersionMismatchError | null {
    return this.protocolBlockedError;
  }

  get isProtocolBlocked(): boolean {
    return this.protocolBlockedError !== null;
  }

  start(): void {
    if (this.stopped || this.running || this.authFailed || this.protocolBlockedError !== null) {
      return;
    }
    this.running = true;
    const loopGen = ++this.loopGeneration;
    if (!this.hasConnected && this.failureCount === 0) {
      this.setConnectionState("connecting");
    }
    void this.runLoop(loopGen).catch((error) => {
      if (this.loopGeneration === loopGen) {
        this.running = false;
      }
      if (!this.stopped && this.loopGeneration === loopGen) {
        console.error("Environment supervisor loop failed:", error);
        this.setConnectionState("reconnecting", messageOf(error));
      }
    });
  }

  async stop(options?: EnvironmentSupervisorStopOptions): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
    this.loopGeneration += 1;
    this.attemptGeneration += 1;
    this.connectGeneration += 1;
    this.abortAttempt();
    this.cancelWakeupProbe();
    this.cancelSleep("stopped");
    const socket = this.detachActiveSocket({
      kind: "superseded",
      message: "Environment connection stopped.",
    });
    if (socket !== null) {
      await socket.close().catch(() => undefined);
    }
    this.rejectPendingCommands(new Error("Environment connection stopped."));
    if (options?.preserveStoreState !== true) {
      this.store.connectionState.set("disconnected");
    }
  }

  /**
   * Skips the current backoff wait (ignored in `auth_error` / `stopped`).
   * Clears a protocol-version block so an explicit user retry can re-probe
   * `/api/environment` without leaking credentials.
   */
  retryNow(): void {
    if (this.stopped || this.authFailed) return;
    if (this.protocolBlockedError !== null) {
      this.protocolBlockedError = null;
      this.failureCount = 0;
      this.start();
      return;
    }
    this.failureCount = 0;
    if (this.retryTimer !== undefined || this.sleepResolve !== null) {
      this.cancelSleep("retry");
      return;
    }
    if (!this.running) {
      this.start();
    }
  }

  /**
   * Handles network recovery or application wakeups: resets retry backoff,
   * probes an apparently-open socket (resubscribing with committed cursors on
   * pong, replacing immediately on timeout), and interrupts hung setup attempts
   * after long suspensions.
   */
  notifyWakeup(reason: ConnectionWakeupReason): void {
    if (
      this.stopped ||
      this.authFailed ||
      this.protocolBlockedError !== null ||
      !reachesConnectionSupervisor(reason)
    ) {
      return;
    }
    if (resetsRetryBackoff(reason)) {
      this.failureCount = 0;
    }
    if (this.retryTimer !== undefined || this.sleepResolve !== null) {
      this.cancelSleep("retry");
      return;
    }
    const socket = this.socket;
    if (socket !== null && socket.isOpen) {
      if (shouldResubscribeAfterWakeup(reason)) {
        this.pendingWakeupResubscribe = true;
      }
      this.startWakeupProbe(socket, this.connectGeneration);
      return;
    }
    if (this.running) {
      if (resetsRetryBackoff(reason)) {
        this.wokeDuringSetup = true;
      }
      if (reason === "application-active-long") {
        this.attemptGeneration += 1;
        this.abortAttempt();
      }
      return;
    }
    this.start();
  }

  /**
   * Dispatches an orchestration command over the live socket when connected,
   * falling back to the direct HTTP endpoint otherwise (or if the socket drops
   * before a result arrives). The command's `commandId` makes the fallback
   * idempotent on the server.
   */
  async dispatchCommand(command: OrchestrationCommand): Promise<CommandReceipt> {
    if (this.protocolBlockedError !== null) {
      throw this.protocolBlockedError;
    }
    const socket = this.socket;
    if (socket !== null && socket.isOpen && !this.stopped && !this.authFailed) {
      const requestId = crypto.randomUUID();
      try {
        return await this.dispatchOverSocket(socket, requestId, command);
      } catch (error) {
        if (error instanceof CommandRejectedError) {
          if (
            error.rpcError !== null &&
            !isPeerRelayErrorCode(error.rpcError.code) &&
            isAuthRpcError(error.rpcError)
          ) {
            this.enterAuthError(error.message);
          }
          throw error;
        }
        if (isAuthTransportError(error)) {
          this.enterAuthError(messageOf(error));
          throw error;
        }
        if (this.protocolBlockedError !== null || this.authFailed || this.stopped) {
          throw error;
        }
        // Transport failed before a receipt: fall through to the HTTP endpoint
        // with the same commandId, which the server deduplicates.
      }
    }
    if (this.protocolBlockedError !== null) {
      throw this.protocolBlockedError;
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

  /** Refetches the shell projection. A closed socket resubscribes on reconnect anyway. */
  async refreshShell(): Promise<void> {
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    this.store.expectShellSnapshot();
    await socket.subscribeShell();
  }

  subscribeThread(threadId: ThreadId, afterSeq?: number): void {
    this.subscribedThreadId = threadId;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    if (!this.sideThreadSubscriptions.has(threadId)) {
      this.store.markThreadSynchronizing(threadId);
    }
    const seq = afterSeq ?? this.store.getThreadSeq(threadId);
    void socket.subscribeThread(threadId, seq > 0 ? seq : undefined).catch((error) => {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    });
  }

  unsubscribeThread(threadId: ThreadId): void {
    if (this.subscribedThreadId === threadId) this.subscribedThreadId = null;
    if (this.sideThreadSubscriptions.has(threadId)) return;
    this.store.markThreadSynchronizing(threadId);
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

  private clearPeerRetry(key: string): void {
    const retry = this.peerRetries.get(key);
    if (retry?.timer !== undefined) clearTimeout(retry.timer);
    this.peerRetries.delete(key);
  }

  private clearPeerRetries(): void {
    for (const key of [...this.peerRetries.keys()]) this.clearPeerRetry(key);
  }

  // The host connection is healthy. Only renew the failed relay, using the
  // most recent accepted sequence rather than the original subscription cursor.
  private retryPeerStream(key: string): void {
    const retry = this.peerRetries.get(key) ?? { failures: 0, timer: undefined };
    const subscription = this.peerThreadSubscriptions.get(key);
    const socket = this.socket;
    const generation = this.connectGeneration;
    if (!subscription || retry.timer !== undefined || !socket?.isOpen) return;
    const { linkId, remoteThreadId } = subscription;
    const delay = retryDelayMs(retry.failures++, Math.random());
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      if (!this.isSocketCurrent(socket, generation) || !socket.isOpen ||
          this.peerThreadSubscriptions.get(key) !== subscription ||
          this.store.isPeerLinkRevoked(linkId)) return;
      const seq = this.store.getPeerThreadSeq(linkId, remoteThreadId);
      void socket.subscribePeerThread(linkId, remoteThreadId, seq > 0 ? seq : undefined)
        .catch(() => {
          if (this.peerRetries.get(key) === retry) this.retryPeerStream(key);
        });
    }, delay);
    this.peerRetries.set(key, retry);
  }

  /** Subscribes to a remote thread stream relayed through a peer link. */
  subscribePeerThread(linkId: PeerLinkId, remoteThreadId: ThreadId, afterSeq?: number): void {
    if (this.stopped || linkId.trim() === "" || remoteThreadId.trim() === "") return;
    if (this.store.isPeerLinkRevoked(linkId)) return;
    this.clearPeerRetry(peerThreadKey(linkId, remoteThreadId));
    this.peerThreadSubscriptions.set(peerThreadKey(linkId, remoteThreadId), {
      linkId,
      remoteThreadId,
    });
    const socket = this.socket;
    const socketGeneration = this.connectGeneration;
    if (socket === null || !socket.isOpen) return;
    const seq = afterSeq ?? this.store.getPeerThreadSeq(linkId, remoteThreadId);
    void socket
      .subscribePeerThread(linkId, remoteThreadId, seq > 0 ? seq : undefined)
      .catch((error) => {
        if (this.isSocketCurrent(socket, socketGeneration)) {
          this.store.lastError.set(messageOf(error));
        }
      });
  }

  unsubscribePeerThread(linkId: PeerLinkId, remoteThreadId: ThreadId): void {
    this.clearPeerRetry(peerThreadKey(linkId, remoteThreadId));
    this.peerThreadSubscriptions.delete(peerThreadKey(linkId, remoteThreadId));
    if (this.stopped) return;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    void socket.unsubscribePeerThread(linkId, remoteThreadId).catch(() => undefined);
  }

  /** Cancels all remote thread subscriptions belonging to one peer link. */
  unsubscribePeerLink(linkId: PeerLinkId): number {
    const removed: PeerThreadSubscription[] = [];
    for (const [key, subscription] of [...this.peerThreadSubscriptions.entries()]) {
      if (subscription.linkId !== linkId) continue;
      this.clearPeerRetry(key);
      this.peerThreadSubscriptions.delete(key);
      removed.push(subscription);
    }
    if (!this.stopped && this.socket !== null && this.socket.isOpen) {
      const socket = this.socket;
      for (const subscription of removed) {
        void socket
          .unsubscribePeerThread(subscription.linkId, subscription.remoteThreadId)
          .catch(() => undefined);
      }
    }
    return removed.length;
  }

  private async subscribeTerminal(socket: RpcWebSocket, threadId: ThreadId, terminalId: TerminalId): Promise<void> {
    const scopes = this.store.sessionScopes();
    const cursor = this.store.terminalReplayOptions(terminalId);
    if (scopes.includes("orchestration:operate")) {
      await socket.terminalAttach(threadId, terminalId, cursor);
    } else if (scopes.includes("terminal:read")) {
      await socket.terminalObserve(threadId, terminalId, cursor);
    }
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
      await this.subscribeTerminal(socket, threadId, terminalId);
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
    if (!this.store.sessionScopes().includes("orchestration:operate")) throw new Error("Terminal is read-only.");
    if (socket === null || !socket.isOpen) throw new Error("Terminal disconnected. Reconnect before sending input.");
    try {
      // The server assigns the terminal ID only to the initial generation.
      const generation = this.store.getTerminalBuffer(terminalId)?.sessionGeneration ?? terminalId;
      await socket.terminalInput(terminalId, generation, data);
    } catch (error) {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
      throw error;
    }
  }

  async terminalResize(terminalId: TerminalId, cols: number, rows: number): Promise<void> {
    if (!this.store.sessionScopes().includes("orchestration:operate")) return;
    const socket = this.socket;
    if (socket === null || !socket.isOpen) return;
    try {
      const generation = this.store.getTerminalBuffer(terminalId)?.sessionGeneration;
      if (!generation) return;
      await socket.terminalResize(terminalId, generation, cols, rows);
    } catch (error) {
      if (!this.stopped) this.store.lastError.set(messageOf(error));
    }
  }

  private async runLoop(loopGen: number): Promise<void> {
    const attempted = new Set<string>();
    try {
      while (
        !this.stopped &&
        !this.authFailed &&
        this.protocolBlockedError === null &&
        this.loopGeneration === loopGen
      ) {
        this.wokeDuringSetup = false;
        const nextState: ConnectionState =
          this.hasConnected || this.failureCount > 0 ? "reconnecting" : "connecting";
        this.setConnectionState(nextState);

        const route = this.routes.find(r => !attempted.has(r.url)) ?? this.routes[0];
        attempted.add(route.url);
        const outcome = await this.runAttempt(route);
        if (
          this.stopped ||
          this.authFailed ||
          this.protocolBlockedError !== null ||
          this.loopGeneration !== loopGen
        ) {
          break;
        }
        if (outcome.kind === "auth_error") {
          this.enterAuthError(outcome.message);
          break;
        }
        if (outcome.kind === "protocol_error") {
          this.enterProtocolError(outcome.error);
          break;
        }
        if (outcome.kind === "stopped") break;

        if (!outcome.stable && !outcome.immediateRetry && !this.wokeDuringSetup &&
            this.routes.some(r => !attempted.has(r.url))) {
          continue;
        }
        attempted.clear();
        if (outcome.immediateRetry === true || this.wokeDuringSetup) {
          this.wokeDuringSetup = false;
          this.failureCount = 0;
          this.setConnectionState("reconnecting", outcome.message);
          continue;
        }

        if (outcome.stable) {
          this.failureCount = 0;
        }
        const delayMs = retryDelayMs(this.failureCount, Math.random());
        this.failureCount += 1;
        this.setConnectionState("reconnecting", outcome.message);

        const reason = await this.sleep(delayMs);
        if (
          reason === "stopped" ||
          this.stopped ||
          this.authFailed ||
          this.protocolBlockedError !== null ||
          this.loopGeneration !== loopGen
        ) {
          break;
        }
      }
    } finally {
      if (this.loopGeneration === loopGen) {
        this.running = false;
      }
    }
  }

  private async runAttempt(route: ConnectionRoute): Promise<AttemptOutcome> {
    this.attemptingUrl = route.url;
    const attemptGen = ++this.attemptGeneration;
    const attemptAbort = new AbortController();
    this.attemptAbort = attemptAbort;
    // Supplying a cancellation signal bypasses the HTTP client's default timeout.
    const setupTimer = setTimeout(() => attemptAbort.abort(), 15_000);

    try {
      let descriptor: EnvironmentDescriptor;
      try {
        descriptor = await fetchEnvironmentDescriptor(route.url, attemptAbort.signal);
      } catch (error) {
        if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
          return { kind: "stopped" };
        }
        if (attemptGen !== this.attemptGeneration) {
          return {
            kind: "failure",
            message: "Connection attempt superseded.",
            stable: false,
            immediateRetry: true,
          };
        }
        if (isAuthHttpError(error) && this.routes.length === 1) {
          return { kind: "auth_error", message: messageOf(error) };
        }
        // Another address may be behind a proxy that refuses descriptor requests.
        return { kind: "failure", message: messageOf(error), stable: false };
      }

      if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
        return { kind: "stopped" };
      }
      if (attemptGen !== this.attemptGeneration) {
        return {
          kind: "failure",
          message: "Connection attempt superseded.",
          stable: false,
          immediateRetry: true,
        };
      }
      const identityError = this.verifyDescriptorIdentity(descriptor);
      if (identityError !== null) {
        return { kind: "failure", message: identityError.message, stable: false };
      }
      const protocolError = checkProtocolVersion(descriptor);
      if (protocolError !== null) {
        return { kind: "protocol_error", error: protocolError };
      }

      if (this.serverPublicKey) registerServerPublicKey(route.url, this.serverPublicKey);
      let ticket: string | undefined;
      let scopes: AuthScope[] = [];

      try {
        const ticketResponse = await mintWsTicket(
          route.url,
          this.token,
          attemptAbort.signal,
        );
        ticket = ticketResponse.ticket;
        scopes = ticketResponse.scopes;
      } catch (error) {
        if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
          return { kind: "stopped" };
        }
        if (attemptGen !== this.attemptGeneration) {
          return {
            kind: "failure",
            message: "Connection attempt superseded.",
            stable: false,
            immediateRetry: true,
          };
        }
        if (isAuthHttpError(error)) {
          return { kind: "auth_error", message: messageOf(error) };
        }
        if (!isEndpointUnavailableError(error)) {
          return { kind: "failure", message: messageOf(error), stable: false };
        }
      }

      if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
        return { kind: "stopped" };
      }
      if (attemptGen !== this.attemptGeneration) {
        return {
          kind: "failure",
          message: "Connection attempt superseded.",
          stable: false,
          immediateRetry: true,
        };
      }

      // Publish only after checking the attempt generation. A replaced session
      // can finish its ticket request after a new pairing has taken ownership.
      this.store.sessionScopes.set(scopes);
      if (!scopes.includes("access:read") && this.store.peerLinks().length) this.store.setPeerLinks([]);
      if (!scopes.includes("orchestration:operate") && !scopes.includes("terminal:read")) {
        this.store.clearTerminalBuffer();
      }
      let socket: RpcWebSocket | null = null;
      let socketGeneration = this.connectGeneration;
      let socketScope: SocketScope | null = null;
      let connectError: unknown = null;
      const requireE2eWs = this.serverPublicKey !== undefined;
      const attempts: Array<string | undefined> = requireE2eWs
        ? [ticket]
        : ticket !== undefined
          ? [ticket, undefined]
          : [undefined];
      for (const attemptTicket of attempts) {
        if (
          this.stopped ||
          this.authFailed ||
          this.protocolBlockedError !== null ||
          attemptGen !== this.attemptGeneration
        ) {
          break;
        }
        const candidateGeneration = ++this.connectGeneration;
        const candidateScope: SocketScope = { active: true };
        const isCurrent = (): boolean =>
          candidateScope.active &&
          !this.stopped &&
          !this.authFailed &&
          this.protocolBlockedError === null &&
          this.connectGeneration === candidateGeneration;
        try {
          socket = await RpcWebSocket.connect({
            wsUrl: buildWsUrl(routeTarget(route), this.wsPath),
            token: this.token,
            ...(attemptTicket !== undefined ? { ticket: attemptTicket } : {}),
            ...(this.serverPublicKey !== undefined
              ? { serverPublicKey: this.serverPublicKey }
              : {}),
            handlers: this.createSocketHandlers(isCurrent, candidateGeneration),
          });
          if (requireE2eWs) {
            await socket.waitUntilReady(attemptAbort.signal);
          }
          socketGeneration = candidateGeneration;
          socketScope = candidateScope;
          break;
        } catch (error) {
          candidateScope.active = false;
          if (socket !== null) {
            const failedSocket = socket;
            socket = null;
            await failedSocket.close().catch(() => undefined);
          }
          connectError = error;
          // A ticket failure falls through to the Authorization-header attempt when not E2E.
          if (attemptTicket === undefined || requireE2eWs) break;
        }
      }
      if (
        this.stopped ||
        this.authFailed ||
        this.protocolBlockedError !== null
      ) {
        if (socketScope !== null) socketScope.active = false;
        if (socket !== null) await socket.close().catch(() => undefined);
        return { kind: "stopped" };
      }
      if (attemptGen !== this.attemptGeneration) {
        if (socketScope !== null) socketScope.active = false;
        if (socket !== null) await socket.close().catch(() => undefined);
        return {
          kind: "failure",
          message: "Connection attempt superseded.",
          stable: false,
          immediateRetry: true,
        };
      }
      if (socket === null || socketScope === null) {
        if (isAuthTransportError(connectError)) {
          return { kind: "auth_error", message: messageOf(connectError) };
        }
        const probe = await this.probeAuth(route.url, attemptAbort.signal);
        if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
          return { kind: "stopped" };
        }
        if (attemptGen !== this.attemptGeneration) {
          return {
            kind: "failure",
            message: "Connection attempt superseded.",
            stable: false,
            immediateRetry: true,
          };
        }
        if (probe === "auth_error") {
          return { kind: "auth_error", message: messageOf(connectError) };
        }
        return { kind: "failure", message: messageOf(connectError), stable: false };
      }

      clearTimeout(setupTimer);
      this.httpUrl = route.url;
      this.socket = socket;
      this.socketScope = socketScope;
      this.hasConnected = true;
      const connectedAt = performance.now();
      let resolveEnded!: (event: SocketEndEvent) => void;
      const socketEnded = new Promise<SocketEndEvent>((resolve) => {
        resolveEnded = resolve;
      });
      this.resolveActiveSocketEnd = resolveEnded;

      batch(() => {
        this.store.activeRoute.set(route);
        this.store.connectionState.set("connected");
        this.store.lastError.set(null);
      });

      try {
        await this.subscribeInitial(socket, socketGeneration);
      } catch {
        // A failed write means the socket is going away; socket.closed reports it.
      }
      if (this.isSocketCurrent(socket, socketGeneration)) {
        void this.refreshMetadata(socketGeneration, descriptor);
      }

      const endEvent = await Promise.race<SocketEndEvent>([
        socket.closed.then((error) => ({ kind: "closed", error })),
        socketEnded,
      ]);
      if (this.resolveActiveSocketEnd === resolveEnded) {
        this.resolveActiveSocketEnd = null;
      }
      this.cancelWakeupProbe();
      socketScope.active = false;
      if (this.socket === socket) {
        this.store.commandOutputs.disconnect(socket);
        this.store.vcsBranchStreams.disconnect(socket);
        this.store.vcsStatusStreams.disconnect(socket);
        this.store.pullRequestStreams.disconnect(socket);
        this.clearPeerRetries();
        this.store.activeRoute.set(null);
        this.socket = null;
        this.socketScope = null;
      }

      if (endEvent.kind === "probe_timeout" || endEvent.kind === "superseded") {
        this.rejectPendingCommands(new Error(endEvent.message));
        void socket.close().catch(() => undefined);
        if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
          return { kind: "stopped" };
        }
        return {
          kind: "failure",
          message: endEvent.message,
          stable: true,
          immediateRetry: true,
        };
      }

      const closeError = endEvent.error;
      this.rejectPendingCommands(new Error(closeError?.message ?? "Connection closed."));
      await socket.close().catch(() => undefined);
      const stable = performance.now() - connectedAt >= BACKOFF_RESET_AFTER_MS;

      if (this.stopped || this.authFailed || this.protocolBlockedError !== null) {
        return { kind: "stopped" };
      }
      if (closeError?.authFailure === true) {
        return { kind: "auth_error", message: closeError.message };
      }
      return {
        kind: "failure",
        message: closeError?.message ?? "Connection closed.",
        stable,
      };
    } finally {
      clearTimeout(setupTimer);
      if (this.attemptAbort === attemptAbort) {
        this.attemptingUrl = null;
        this.attemptAbort = null;
      }
    }
  }

  private isSocketCurrent(socket: RpcWebSocket, socketGeneration: number): boolean {
    return (
      !this.stopped &&
      !this.authFailed &&
      this.protocolBlockedError === null &&
      this.socket === socket &&
      this.connectGeneration === socketGeneration
    );
  }

  private async subscribeInitial(
    socket: RpcWebSocket,
    socketGeneration: number,
  ): Promise<void> {
    await this.resubscribeStreams(socket, socketGeneration);
    for (const [terminalId, terminalThreadId] of this.activeTerminals) {
      if (!this.isSocketCurrent(socket, socketGeneration)) return;
      await this.subscribeTerminal(socket, terminalThreadId, terminalId);
    }
  }

  /**
   * Re-subscribes the shell, main thread, side threads, and peer threads using
   * each stream's last committed sequence without re-attaching live terminals.
   */
  private async resubscribeStreams(
    socket: RpcWebSocket,
    socketGeneration: number,
  ): Promise<void> {
    try {
      if (!this.isSocketCurrent(socket, socketGeneration)) return;
      this.store.commandOutputs.connect(socket);
      this.store.vcsBranchStreams.connect(socket);
      this.store.vcsStatusStreams.connect(socket);
      this.store.pullRequestStreams.connect(socket);
      const shellSeq = this.store.shellSeq();
      await socket.subscribeShell(shellSeq > 0 ? shellSeq : undefined);

      const threadId = this.store.activeThreadId() ?? this.subscribedThreadId;
      if (threadId !== null) {
        if (!this.isSocketCurrent(socket, socketGeneration)) return;
        this.subscribedThreadId = threadId;
        this.store.markThreadSynchronizing(threadId);
        const threadSeq = this.store.getThreadSeq(threadId);
        await socket.subscribeThread(threadId, threadSeq > 0 ? threadSeq : undefined);
      }

      for (const sideThreadId of this.sideThreadSubscriptions.keys()) {
        if (sideThreadId === threadId) continue;
        if (!this.isSocketCurrent(socket, socketGeneration)) return;
        this.store.markThreadSynchronizing(sideThreadId);
        const sideSeq = this.store.getThreadSeq(sideThreadId);
        await socket.subscribeThread(sideThreadId, sideSeq > 0 ? sideSeq : undefined);
      }

      for (const [key, subscription] of [...this.peerThreadSubscriptions.entries()]) {
        if (this.store.isPeerLinkRevoked(subscription.linkId)) {
          this.peerThreadSubscriptions.delete(key);
          continue;
        }
        if (!this.isSocketCurrent(socket, socketGeneration)) return;
        const seq = this.store.getPeerThreadSeq(
          subscription.linkId,
          subscription.remoteThreadId,
        );
        await socket.subscribePeerThread(
          subscription.linkId,
          subscription.remoteThreadId,
          seq > 0 ? seq : undefined,
        );
      }
    } catch {
      // A failed write means the socket is going away; socket.closed reports it.
    }
  }

  private createSocketHandlers(
    isCurrent: () => boolean,
    socketGeneration: number,
  ): RpcWebSocketHandlers {
    return {
      onShellMessage: (message) => {
        if (!isCurrent()) return;
        this.store.applyShellMessage(message);
        if (message.type === "snapshot" || message.type === "threadRemoved"
          || message.type === "projectRemoved"
          || (message.type === "threadUpserted" && message.thread.archivedAt != null)) {
          // Use the accepted projection so stale frames cannot drop a reopened shell.
          for (const [id, owner] of this.activeTerminals) {
            if (this.store.terminalOwnerInactive(owner)) void this.terminalDetach(id);
          }
          // A closed panel can still have a replay buffer without a subscription.
          for (const buffer of Object.values(this.store.terminalBuffers())) {
            if (buffer.ownerThreadId && this.store.terminalOwnerInactive(buffer.ownerThreadId)) {
              this.store.clearTerminalBuffer(buffer.terminalId);
            }
          }
        }
      },
      onVcsBranch: frame => {
        if (isCurrent()) this.store.vcsBranchStreams.apply(frame);
      },
      onVcsStatus: frame => {
        if (isCurrent()) this.store.vcsStatusStreams.apply(frame);
      },
      onGitActionProgress: frame => {
        if (isCurrent()) this.store.applyGitProgress(frame);
      },
      onPullRequestStatus: frame => {
        if (isCurrent()) this.store.pullRequestStreams.apply(frame);
      },
      onCommandOutput: frame => {
        if (isCurrent()) this.store.commandOutputs.apply(frame);
      },
      onThreadMessage: (threadId, message) => {
        if (isCurrent()) this.store.enqueueThreadMessage(threadId, message);
      },
      onCommandResult: (requestId, receipt) => {
        if (isCurrent()) this.settleCommand(requestId, receipt);
      },
      onError: (error, requestId) => {
        if (isCurrent()) this.handleServerError(error, requestId);
      },
      onTerminalOutput: (frame) => {
        if (!isCurrent()) return;
        const thread = this.activeTerminals.get(frame.terminalId);
        if (thread && !this.store.enqueueTerminalOutput(frame, thread)) {
          this.store.flushPendingTerminalOutputs(frame.terminalId);
          void this.terminalAttach(thread, frame.terminalId);
        }
      },
      onTerminalExit: (terminalId, exitCode) => {
        const owner = this.activeTerminals.get(terminalId);
        if (isCurrent() && owner) this.store.applyTerminalExit(terminalId, exitCode, owner);
      },
      onPeerThreadEvent: (linkId, remoteThreadId, message) => {
        if (isCurrent() && this.peerThreadSubscriptions.has(peerThreadKey(linkId, remoteThreadId))) {
          this.clearPeerRetry(peerThreadKey(linkId, remoteThreadId));
          this.store.applyPeerThreadMessage(linkId, remoteThreadId, message);
        }
      },
      onPong: (ts) => {
        if (isCurrent()) this.handlePong(socketGeneration, ts);
      },
    };
  }

  private startWakeupProbe(socket: RpcWebSocket, socketGeneration: number): void {
    if (this.wakeupProbeTimer !== undefined) return;
    if (!this.isSocketCurrent(socket, socketGeneration)) return;
    const now = Date.now();
    const probeTs = now > this.lastProbeTs ? now : this.lastProbeTs + 1;
    this.lastProbeTs = probeTs;
    this.activeProbeTs = probeTs;
    this.wakeupProbeTimer = setTimeout(() => {
      this.reconnectSocket(
        socket,
        socketGeneration,
        "Connection probe timed out after wakeup.",
      );
    }, this.wakeupProbeTimeoutMs);
    void socket.ping(probeTs).catch(() => {
      this.reconnectSocket(
        socket,
        socketGeneration,
        "Connection probe failed after wakeup.",
      );
    });
  }

  private handlePong(socketGeneration: number, ts: number): void {
    if (
      this.stopped ||
      this.authFailed ||
      this.protocolBlockedError !== null ||
      this.connectGeneration !== socketGeneration
    ) {
      return;
    }
    if (this.activeProbeTs === null || ts !== this.activeProbeTs) return;
    const shouldResubscribe = this.pendingWakeupResubscribe;
    this.cancelWakeupProbe();
    this.failureCount = 0;
    const socket = this.socket;
    if (shouldResubscribe && socket !== null && socket.isOpen) {
      void this.resubscribeStreams(socket, socketGeneration);
      void this.refreshMetadata(socketGeneration);
    }
  }

  private reconnectSocket(
    socket: RpcWebSocket,
    socketGeneration: number,
    message: string,
  ): void {
    if (!this.isSocketCurrent(socket, socketGeneration)) return;
    this.cancelWakeupProbe();
    this.failureCount = 0;
    this.connectGeneration += 1;
    this.detachActiveSocket({ kind: "probe_timeout", message });
    this.rejectPendingCommands(new Error(message));
    this.setConnectionState("reconnecting", message);
    void socket.close().catch(() => undefined);
  }

  private cancelWakeupProbe(): void {
    if (this.wakeupProbeTimer !== undefined) {
      clearTimeout(this.wakeupProbeTimer);
      this.wakeupProbeTimer = undefined;
    }
    this.activeProbeTs = null;
    this.pendingWakeupResubscribe = false;
  }

  private abortAttempt(): void {
    const controller = this.attemptAbort;
    this.attemptAbort = null;
    controller?.abort();
  }

  private detachActiveSocket(event: SocketEndEvent): RpcWebSocket | null {
    this.clearPeerRetries();
    const scope = this.socketScope;
    this.socketScope = null;
    if (scope !== null) scope.active = false;
    const socket = this.socket;
    if (socket) this.store.commandOutputs.disconnect(socket);
    if (socket) this.store.vcsBranchStreams.disconnect(socket);
    if (socket) this.store.vcsStatusStreams.disconnect(socket);
    if (socket) this.store.pullRequestStreams.disconnect(socket);
    this.socket = null;
    this.store.activeRoute.set(null);
    const resolveEnded = this.resolveActiveSocketEnd;
    this.resolveActiveSocketEnd = null;
    resolveEnded?.(event);
    return socket;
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
    const isPeerRelayError = isPeerRelayErrorCode(error.code);
    const shouldRefreshLinks = isPeerLinkMissingError(error);
    if (requestId !== undefined) {
      const pending = this.pendingCommands.get(requestId);
      if (pending !== undefined) {
        this.pendingCommands.delete(requestId);
        clearTimeout(pending.timer);
        if (!this.stopped && !isPeerRelayError && isAuthRpcError(error)) {
          this.enterAuthError(error.message);
        } else if (!this.stopped && shouldRefreshLinks) {
          void this.refreshPeerLinks(this.connectGeneration);
        }
        pending.reject(new CommandRejectedError(error));
        return;
      }
    }
    if (this.stopped) return;
    if (isPeerRelayError) {
      // Peer relay failures (including remote 401/revoked messages) must not
      // tear down the local host's valid authenticated session.
      const details = error.details;
      if (typeof details === "object" && details !== null &&
          "linkId" in details && "remoteThreadId" in details &&
          typeof details.linkId === "string" && typeof details.remoteThreadId === "string") {
        const { linkId, remoteThreadId } = details;
        const key = peerThreadKey(linkId, remoteThreadId);
        if (!this.peerThreadSubscriptions.has(key)) return;
        this.store.setPeerThreadError(linkId, remoteThreadId, error);
        if (error.retryable && !shouldRefreshLinks && error.code !== "peer_link_revoked") {
          this.retryPeerStream(key);
        } else {
          this.clearPeerRetry(key);
        }
        if ("remoteCode" in details && details.remoteCode === "thread_not_found") {
          this.unsubscribePeerThread(linkId, remoteThreadId);
          this.store.clearPeerThreadCache(linkId, remoteThreadId);
        }
      }
      this.store.lastError.set(error.message);
      if (shouldRefreshLinks) {
        void this.refreshPeerLinks(this.connectGeneration);
      }
      return;
    }
    if (isAuthRpcError(error)) {
      this.enterAuthError(error.message);
      return;
    }
    if (shouldRefreshLinks) {
      void this.refreshPeerLinks(this.connectGeneration);
    }
    // Non-auth, non-peer-relay RPC error frames (e.g. topic_no_bound_project,
    // thread_not_found, validation errors) are scoped to a command or
    // subscription and must not pollute store.lastError, which represents
    // environment connection health in PairingDialog.
  }

  private rejectPendingCommands(error: Error): void {
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingCommands.clear();
  }

  private async probeAuth(url: string, signal?: AbortSignal): Promise<"ok" | "auth_error" | "unknown"> {
    try {
      await fetchProviders(url, this.token, signal);
      return "ok";
    } catch (error) {
      return isAuthHttpError(error) ? "auth_error" : "unknown";
    }
  }

  private verifyDescriptorIdentity(
    descriptor: EnvironmentDescriptor,
  ): EnvironmentIdentityMismatchError | null {
    if (descriptor.environmentId !== this.environmentId) {
      return new EnvironmentIdentityMismatchError(
        this.environmentId,
        descriptor.environmentId,
      );
    }
    if (this.serverPublicKey !== undefined) {
      const actualKey =
        typeof descriptor.serverPublicKey === "string" && descriptor.serverPublicKey.trim() !== ""
          ? descriptor.serverPublicKey.trim()
          : undefined;
      if (actualKey !== this.serverPublicKey) {
        return new EnvironmentIdentityMismatchError(
          this.environmentId,
          descriptor.environmentId,
          {
            expectedServerPublicKey: this.serverPublicKey,
            ...(actualKey !== undefined ? { actualServerPublicKey: actualKey } : {}),
            message:
              actualKey === undefined
                ? `Endpoint did not report serverPublicKey (expected "${this.serverPublicKey}").`
                : `Endpoint reported serverPublicKey "${actualKey}", expected "${this.serverPublicKey}".`,
          },
        );
      }
    }
    return null;
  }

  private async refreshMetadata(
    generation: number,
    initialDescriptor?: EnvironmentDescriptor,
  ): Promise<void> {
    try {
      const descriptor = initialDescriptor ?? (await fetchEnvironmentDescriptor(this.baseUrl));
      if (
        this.stopped ||
        this.authFailed ||
        this.protocolBlockedError !== null ||
        generation !== this.connectGeneration
      ) {
        return;
      }
      const identityError = this.verifyDescriptorIdentity(descriptor);
      if (identityError !== null) {
        throw identityError;
      }
      const protocolError = checkProtocolVersion(descriptor);
      if (protocolError !== null) {
        throw protocolError;
      }
      this.store.setDescriptor(descriptor);
      if (this.store.sessionScopes().some(scope => scope === "access:read" || scope === "orchestration:read")) {
        void this.refreshRoutes?.().catch(() => undefined);
      }
      // Reconnect and manual refresh share request ordering. The environment
      // descriptor can predate a manual refresh, so never overwrite the catalog with it.
      const isCurrent = () => !this.stopped && !this.authFailed &&
        this.protocolBlockedError === null && generation === this.connectGeneration;
      if (this.refreshCatalog !== undefined) {
        await this.refreshCatalog(isCurrent);
      } else {
        const providers = await fetchProviders(this.baseUrl, this.token);
        if (isCurrent()) this.store.setProviders(providers);
      }
      if (!isCurrent()) return;
      await this.refreshPeerLinks(generation);
    } catch (error) {
      if (
        this.stopped ||
        this.authFailed ||
        this.protocolBlockedError !== null ||
        generation !== this.connectGeneration
      ) {
        return;
      }
      if (error instanceof ProtocolVersionMismatchError) {
        this.enterProtocolError(error);
        return;
      }
      if (error instanceof EnvironmentIdentityMismatchError) {
        this.store.lastError.set(error.message);
        const socket = this.socket;
        if (socket !== null) await socket.close().catch(() => undefined);
        return;
      }
      if (isAuthHttpError(error)) {
        this.enterAuthError(messageOf(error));
        return;
      }
      // Metadata refresh is best-effort; the live stream stays open.
    }
  }

  private async refreshPeerLinks(generation: number): Promise<void> {
    if (!this.store.sessionScopes().includes("access:read")) return;
    if (
      this.stopped ||
      this.authFailed ||
      this.protocolBlockedError !== null ||
      generation !== this.connectGeneration
    ) {
      return;
    }
    const fetchSeq = ++this.peerLinksFetchSeq;
    const startEpoch = this.store.getPeerLinksEpoch();
    try {
      const peerLinks = await fetchPeerLinks(this.baseUrl, this.token);
      if (
        this.stopped ||
        this.authFailed ||
        this.protocolBlockedError !== null ||
        generation !== this.connectGeneration ||
        fetchSeq !== this.peerLinksFetchSeq ||
        this.store.getPeerLinksEpoch() !== startEpoch
      ) {
        return;
      }
      const removedLinkIds = this.store.setPeerLinks(peerLinks);
      for (const linkId of removedLinkIds) {
        this.unsubscribePeerLink(linkId);
      }
    } catch (error) {
      if (
        this.stopped ||
        this.authFailed ||
        this.protocolBlockedError !== null ||
        generation !== this.connectGeneration
      ) {
        return;
      }
      if (isAuthHttpError(error)) {
        this.enterAuthError(messageOf(error));
      }
      // Peer link refresh is best-effort; the live stream stays open.
    }
  }

  private enterProtocolError(error: ProtocolVersionMismatchError): void {
    if (this.stopped || this.authFailed || this.protocolBlockedError !== null) return;
    this.protocolBlockedError = error;
    this.running = false;
    this.loopGeneration += 1;
    this.attemptGeneration += 1;
    this.connectGeneration += 1;
    this.abortAttempt();
    this.cancelWakeupProbe();
    this.cancelSleep("stopped");
    this.setConnectionState("disconnected", error.message);
    const socket = this.detachActiveSocket({ kind: "superseded", message: error.message });
    if (socket !== null) {
      void socket.close().catch(() => undefined);
    }
    this.rejectPendingCommands(error);
  }

  private enterAuthError(message: string): void {
    if (this.stopped || this.authFailed) return;
    this.authFailed = true;
    this.store.sessionScopes.set([]);
    this.store.clearTerminalBuffer();
    this.running = false;
    this.loopGeneration += 1;
    this.attemptGeneration += 1;
    this.connectGeneration += 1;
    this.abortAttempt();
    this.cancelWakeupProbe();
    this.cancelSleep("stopped");
    this.setConnectionState("auth_error", message);
    const socket = this.detachActiveSocket({ kind: "superseded", message });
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
