import { manualRoute } from "./routes";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import { PROTOCOL_VERSION } from "../contracts";
import type {
  CommandReceipt,
  EnvironmentDescriptor,
  PeerLinkRecord,
  ProjectShell,
  RuntimeRequest,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore, peerThreadKey } from "./environmentStore";
import { ClientRegistry, RemoteThreadRoutingError } from "./registry";
import {
  ProtocolVersionMismatchError,
  RpcWebSocket,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import { saveEnvironment, type SavedEnvironment } from "./storage";
import { EnvironmentSupervisor } from "./supervisor";

class FakeConnection {
  writes: string[] = [];
  closeCode: number | null = null;
  closeReason: string | null = null;
  disposed = false;
  private queue: Array<string | null | Error> = [];
  private waiter: ((value: string | null) => void) | null = null;
  private rejecter: ((error: Error) => void) | null = null;

  push(frame: string | object | null): void {
    this.queue.push(typeof frame === "object" && frame !== null ? JSON.stringify(frame) : frame);
    this.flush();
  }

  fail(error: Error): void {
    this.queue.push(error);
    this.flush();
  }

  private flush(): void {
    if (this.waiter === null && this.rejecter === null) return;
    if (this.queue.length === 0) return;
    const next = this.queue.shift();
    const resolve = this.waiter;
    const reject = this.rejecter;
    this.waiter = null;
    this.rejecter = null;
    if (next instanceof Error) reject?.(next);
    else resolve?.(next ?? null);
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    }
    return new Promise((resolve, reject) => {
      this.waiter = resolve;
      this.rejecter = reject;
    });
  }

  async write(data: string | Uint8Array): Promise<void> {
    this.writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.push(null);
  }

  dispose(): void {
    this.disposed = true;
  }

  frames(): Array<Record<string, unknown>> {
    return this.writes.map((text) => JSON.parse(text) as Record<string, unknown>);
  }
}

function makeSocket(conn: FakeConnection, handlers: RpcWebSocketHandlers): RpcWebSocket {
  const Constructor = RpcWebSocket as unknown as new (
    connection: unknown,
    handlers: RpcWebSocketHandlers,
  ) => RpcWebSocket;
  return new Constructor(conn, handlers);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = performance.now();
  while (!condition()) {
    if (performance.now() - started > timeoutMs) throw new Error("Timeout waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDescriptor(
  environmentId: string,
  name = environmentId,
  protocolVersion = PROTOCOL_VERSION,
): EnvironmentDescriptor {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion,
    listenAddr: "127.0.0.1:0",
    requiresPairing: true,
    providers: [],
  };
}

function makeLink(
  id: string,
  peerEnvironmentId: string,
  peerName = peerEnvironmentId,
  revokedAt?: string,
): PeerLinkRecord {
  const record: PeerLinkRecord = {
    id,
    peerEnvironmentId,
    peerName,
    peerBaseUrl: `http://127.0.0.1:9000`,
    maxRuntimeMode: "approval-required",
    accessTokenHint: "...hint",
    createdAt: "2026-12-23T00:00:00Z",
  };
  if (revokedAt !== undefined) record.revokedAt = revokedAt;
  return record;
}

function makeProject(id: string, title = id): ProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt = "2026-12-23T00:00:00Z",
): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "m" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt,
    archivedAt: null,
  };
}

function makeDetail(
  thread: ThreadShell,
  seq: number,
  pendingRequests: RuntimeRequest[] = [],
): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests,
    delegatedTasks: [],
    checkpoints: [],
    seq,
  };
}

function makeRequest(
  id: string,
  threadId: string,
  status: RuntimeRequest["status"] = "pending",
): RuntimeRequest {
  return {
    id,
    threadId,
    runId: "run-1",
    kind: "command",
    status,
    prompt: "Run command?",
    createdAt: "2026-12-23T00:00:00Z",
    resolvedAt: status === "pending" ? null : "2026-12-23T00:01:00Z",
  };
}

function makeReceipt(commandId: string, threadId: string): CommandReceipt {
  return {
    commandId,
    aggregateKind: "thread",
    aggregateId: threadId,
    commandType: "runtimeRequestRespond",
    acceptedAt: "2026-12-23T00:02:00Z",
    resultSequence: 1,
    status: "accepted",
  };
}

function savedEnv(
  environmentId: string,
  port: number,
  token: string,
  displayName = environmentId,
): SavedEnvironment {
  return {
    environmentId,
    displayName,
    routes: [manualRoute(`http://127.0.0.1:${port}`)],
    host: "127.0.0.1",
    port,
    useTls: false,
    sessionId: `sess-${environmentId}`,
    token,
    maxRuntimeMode: "full-access",
  };
}

test("peerThreadKey prevents delimiter collisions and isolates cache/tombstones per link and from local threads", () => {
  expect(peerThreadKey("a", "b:t1")).not.toBe(peerThreadKey("a:b", "t1"));

  const store = new EnvironmentStore("env-a");
  store.setPeerLinks([makeLink("a", "env-b"), makeLink("a:b", "env-c")]);

  store.applyThreadMessage({
    type: "snapshot",
    seq: 1,
    detail: makeDetail(makeThread("t1", "p-local", "Local T1"), 1),
  });
  store.applyPeerThreadMessage("a", "t1", {
    type: "snapshot",
    seq: 4,
    detail: makeDetail(makeThread("t1", "p-b", "Remote A"), 4),
  });
  store.applyPeerThreadMessage("a:b", "t1", {
    type: "snapshot",
    seq: 9,
    detail: makeDetail(makeThread("t1", "p-c", "Remote A:B"), 9),
  });

  // Removing link "a" must NOT remove "a:b" or local "t1".
  store.removePeerLink("a");
  expect(store.getPeerThreadDetail("a", "t1")).toBeNull();
  expect(store.getPeerThreadSeq("a", "t1")).toBe(0);
  expect(store.getPeerThreadDetail("a:b", "t1")?.thread.title).toBe("Remote A:B");
  expect(store.getPeerThreadSeq("a:b", "t1")).toBe(9);
  expect(store.getThreadDetail("t1")?.thread.title).toBe("Local T1");
  expect(store.isPeerLinkRevoked("a")).toBe(true);
  expect(store.isPeerLinkRevoked("a:b")).toBe(false);

  // Late frames for revoked link "a" are dropped.
  store.applyPeerThreadMessage("a", "t1", {
    type: "snapshot",
    seq: 100,
    detail: makeDetail(makeThread("t1", "p-b", "Ghost A"), 100),
  });
  expect(store.getPeerThreadDetail("a", "t1")).toBeNull();
  expect(store.getPeerThreadSeq("a", "t1")).toBe(0);

  // Local thread deletion tombstone does not affect peer thread with the same ID.
  store.applyShellMessage({ type: "threadRemoved", seq: 2, threadId: "t1" });
  expect(store.getThreadDetail("t1")).toBeNull();
  store.applyPeerThreadMessage("a:b", "t1", {
    type: "threadUpdated",
    seq: 10,
    thread: makeThread("t1", "p-c", "Remote A:B v2", "2026-12-23T00:05:00Z"),
  });
  expect(store.getPeerThreadDetail("a:b", "t1")?.thread.title).toBe("Remote A:B v2");

  // setPeerLinks omits "a:b" -> invalidates its cache and blocks late events; keeps healthy links.
  store.upsertPeerLink(makeLink("link-ok", "env-d"));
  store.applyPeerThreadMessage("link-ok", "t2", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(makeThread("t2", "p-d", "Remote D"), 2),
  });
  const removed = store.setPeerLinks([makeLink("link-ok", "env-d")]);
  expect(removed).toEqual(["a:b"]);
  expect(store.getPeerThreadDetail("a:b", "t1")).toBeNull();
  expect(store.isPeerLinkRevoked("a:b")).toBe(true);
  expect(store.getPeerThreadDetail("link-ok", "t2")?.thread.title).toBe("Remote D");

  // upsertPeerLink with revokedAt marks revoked and clears cache.
  store.upsertPeerLink(makeLink("link-ok", "env-d", "env-d", "2026-12-23T00:10:00Z"));
  expect(store.getPeerLink("link-ok")).toBeNull();
  expect(store.getPeerThreadDetail("link-ok", "t2")).toBeNull();
  expect(store.isPeerLinkRevoked("link-ok")).toBe(true);

  // reset clears revocation tombstones and advances epoch so stale fetches cannot apply.
  const epochBeforeReset = store.getPeerLinksEpoch();
  store.reset();
  expect(store.getPeerLinksEpoch()).toBeGreaterThan(epochBeforeReset);
  expect(store.isPeerLinkRevoked("link-ok")).toBe(false);
});

test("EnvironmentStore preserves stream sequence guards on remote peer thread streams", () => {
  const store = new EnvironmentStore("env-a");
  store.setPeerLinks([makeLink("link-b", "env-b")]);

  // Synchronized before snapshot does not fabricate detail.
  store.applyPeerThreadMessage("link-b", "rt-1", { type: "synchronized", seq: 3 });
  expect(store.getPeerThreadDetail("link-b", "rt-1")).toBeNull();
  expect(store.getPeerThreadSeq("link-b", "rt-1")).toBe(0);

  // Misrouted frame whose inferred threadId does not match is rejected.
  store.applyPeerThreadMessage("link-b", "rt-1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(makeThread("rt-other", "p-b", "Wrong Thread"), 5),
  });
  expect(store.getPeerThreadDetail("link-b", "rt-1")).toBeNull();

  // First snapshot accepted, duplicate same-seq snapshot ignored.
  store.applyPeerThreadMessage("link-b", "rt-1", {
    type: "snapshot",
    seq: 5,
    detail: {
      ...makeDetail(makeThread("rt-1", "p-b", "Original"), 5),
      items: [
        {
          type: "assistant_message",
          id: "m1",
          threadId: "rt-1",
          runId: "r1",
          text: "Final",
          streaming: false,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
        },
      ],
    },
  });
  store.applyPeerThreadMessage("link-b", "rt-1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(makeThread("rt-1", "p-b", "Stale Dup"), 5),
  });
  expect(store.getPeerThreadDetail("link-b", "rt-1")?.thread.title).toBe("Original");

  // Same-seq textDelta on a finalized (streaming: false) item is ignored.
  store.applyPeerThreadMessage("link-b", "rt-1", {
    type: "textDelta",
    seq: 5,
    threadId: "rt-1",
    runId: "r1",
    itemId: "m1",
    delta: " ghost",
    isReasoning: false,
  });
  const item = store.getPeerThreadDetail("link-b", "rt-1")?.items[0];
  expect(item?.type === "assistant_message" ? item.text : "").toBe("Final");

  // Unknown link is not poisoned by setPeerLinks([]) when no link was previously known.
  const freshStore = new EnvironmentStore("env-fresh");
  freshStore.setPeerLinks([]);
  expect(freshStore.isPeerLinkRevoked("link-unlisted")).toBe(false);
});

test("supervisor isolates peer relay errors from host auth state and prunes only revoked links", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  let peerLinksResponse: PeerLinkRecord[] = [
    makeLink("link-1", "env-b", "Host B"),
    makeLink("link-2", "env-c", "Host C"),
  ];
  let peerLinksFetchCount = 0;

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers ?? {});
  };
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/environment")) return json(makeDescriptor("env-a", "Host A"));
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read", "access:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-a" });
    if (url.endsWith("/api/providers")) return json([]);
    if (url.endsWith("/api/peer-links")) {
      peerLinksFetchCount += 1;
      return json(peerLinksResponse);
    }
    return json({ error: "not found" }, 404);
  };

  try {
    const store = new EnvironmentStore("env-a");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-a",
      routes: [manualRoute("http://127.0.0.1:9101")],
      token: "tok-a",
      store,
    });
    supervisor.start();
    await waitFor(
      () =>
        connections.length === 1 &&
        store.connectionState() === "connected" &&
        store.peerLinks().length === 2,
    );
    const conn = connections[0]!;

    supervisor.subscribePeerThread("link-1", "rt-1");
    supervisor.subscribePeerThread("link-2", "rt-2");
    supervisor.subscribePeerThread("link-1", "   "); // empty remoteThreadId ignored
    await waitFor(
      () =>
        conn.frames().filter((f) => f.type === "subscribePeerThread").length === 2,
    );

    conn.push({
      type: "peerThreadEvent",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      message: { type: "snapshot", seq: 3, detail: makeDetail(makeThread("rt-1", "p-b", "B1"), 3) },
    });
    conn.push({
      type: "peerThreadEvent",
      linkId: "link-2",
      remoteThreadId: "rt-2",
      message: { type: "snapshot", seq: 8, detail: makeDetail(makeThread("rt-2", "p-c", "C2"), 8) },
    });
    await waitFor(
      () =>
        store.getPeerThreadSeq("link-1", "rt-1") === 3 &&
        store.getPeerThreadSeq("link-2", "rt-2") === 8,
    );

    const closeRelay = (id: string) => conn.push({
      type: "error",
      error: {
        code: "peer_disconnected", message: "Peer stream closed", retryable: true,
        details: { linkId: "link-1", remoteThreadId: id },
      },
    });
    supervisor.subscribePeerThread("link-1", "cancelled");
    closeRelay("cancelled");
    await waitFor(() => store.lastError() === "Peer stream closed");
    supervisor.unsubscribePeerThread("link-1", "cancelled");
    closeRelay("rt-1");
    closeRelay("rt-1");
    const peerSubs = (id: string) => conn.frames().filter(
      (f) => f.type === "subscribePeerThread" && f.remoteThreadId === id,
    );
    await waitFor(() => peerSubs("rt-1").length === 2);
    expect(peerSubs("rt-1")[1]).toEqual({
      type: "subscribePeerThread", linkId: "link-1", remoteThreadId: "rt-1", afterSeq: 3,
    });
    expect(peerSubs("rt-2").length).toBe(1);
    expect(connections.length).toBe(1);

    conn.push({
      type: "error",
      error: {
        code: "peer_relay_error",
        message: "Remote session revoked",
        retryable: false,
        details: { linkId: "link-1", remoteThreadId: "rt-1", remoteCode: "session_revoked" },
      },
    });
    await waitFor(() => store.lastError() === "Remote session revoked");
    expect(store.connectionState()).toBe("connected");
    supervisor.subscribePeerThread("link-1", "removed");
    conn.push({
      type: "peerThreadEvent", linkId: "link-1", remoteThreadId: "removed",
      message: { type: "snapshot", seq: 7, detail: makeDetail(makeThread("removed", "p-b", "Gone"), 7) },
    });
    await waitFor(() => store.getPeerThreadSeq("link-1", "removed") === 7);
    conn.push({
      type: "error",
      error: {
        code: "peer_relay_error", message: "Remote thread no longer exists", retryable: false,
        details: { linkId: "link-1", remoteThreadId: "removed", remoteCode: "thread_not_found" },
      },
    });
    await waitFor(() => store.getPeerThreadDetail("link-1", "removed") === null);
    expect(store.getPeerThreadSeq("link-1", "rt-1")).toBe(3);

    conn.push({
      type: "peerThreadEvent", linkId: "link-1", remoteThreadId: "removed",
      message: { type: "snapshot", seq: 8, detail: makeDetail(makeThread("removed", "p-b", "Late"), 8) },
    });

    // Remote 401 inside peer_unreachable must NOT tear down host A's valid session.
    conn.push({
      type: "error",
      error: {
        code: "peer_unreachable",
        message: "failed to connect to peer WebSocket http://127.0.0.1:9200: HTTP error: 401 Unauthorized",
        retryable: true,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.connectionState()).toBe("connected");
    expect(store.getPeerThreadDetail("link-2", "rt-2")?.thread.title).toBe("C2");

    expect(store.getPeerThreadDetail("link-1", "removed")).toBeNull();
    expect(peerSubs("cancelled").length).toBe(1);
    expect(peerSubs("rt-1").length).toBe(2);

    // Host A reports peer_link_revoked (contains "revoked"): must NOT enter auth_error,
    // and must refresh active peer links so ONLY link-1 is pruned and unsubscribed.
    const fetchesBefore = peerLinksFetchCount;
    peerLinksResponse = [makeLink("link-2", "env-c", "Host C")];
    conn.push({
      type: "error",
      error: {
        code: "peer_link_revoked",
        message: "Peer link link-1 has been revoked.",
        retryable: false,
      },
    });
    await waitFor(
      () =>
        peerLinksFetchCount > fetchesBefore &&
        store.getPeerLink("link-1") === null &&
        conn.frames().some(
          (f) =>
            f.type === "unsubscribePeerThread" &&
            f.linkId === "link-1" &&
            f.remoteThreadId === "rt-1",
        ),
    );
    expect(store.connectionState()).toBe("connected");
    expect(store.getPeerThreadDetail("link-1", "rt-1")).toBeNull();
    expect(store.getPeerThreadDetail("link-2", "rt-2")?.thread.title).toBe("C2");

    // Request-scoped CommandRejectedError with peer_link_revoked must NOT enter auth_error.
    const cmdPromise = supervisor.dispatchCommand({
      type: "threadUpdate",
      commandId: "cmd-peer-revoked",
      threadId: "t-local",
      title: "test",
    });
    await waitFor(() => conn.frames().some((f) => f.type === "dispatchCommand"));
    const dispatched = conn.frames().find((f) => f.type === "dispatchCommand")!;
    conn.push({
      type: "error",
      requestId: dispatched.requestId,
      error: {
        code: "peer_link_revoked",
        message: "Peer link link-1 has been revoked.",
        retryable: false,
      },
    });
    let cmdErr: unknown = null;
    try {
      await cmdPromise;
    } catch (err) {
      cmdErr = err;
    }
    expect(cmdErr instanceof Error).toBe(true);
    expect(store.connectionState()).toBe("connected");

    // Revoked link cannot be re-subscribed and is excluded from subscription snapshots.
    const subsBefore = conn.frames().filter((f) => f.type === "subscribePeerThread").length;
    supervisor.subscribePeerThread("link-1", "rt-1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(conn.frames().filter((f) => f.type === "subscribePeerThread").length).toBe(subsBefore);
    const snapshot = supervisor.snapshotSubscriptions();
    expect([...snapshot.peerThreadSubscriptions.values()]).toEqual([
      { linkId: "link-2", remoteThreadId: "rt-2" },
    ]);

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("stale peer-links refresh cannot resurrect a revoked link", async () => {
  await Storage.clear();
  await saveEnvironment(savedEnv("env-a", 9201, "tok-a", "Host A"));

  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  const staleRefresh = deferred<Response>();
  let peerLinksCall = 0;

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers ?? {});
  };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/environment")) return json(makeDescriptor("env-a", "Host A"));
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read", "access:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-a" });
    if (url.endsWith("/api/providers")) return json([]);
    if (url.endsWith("/api/peer-links") && method === "GET") {
      peerLinksCall += 1;
      if (peerLinksCall === 1) return json([makeLink("link-1", "env-b"), makeLink("link-2", "env-c")]);
      return staleRefresh.promise;
    }
    if (url.endsWith("/api/peer-links/link-1") && method === "DELETE") {
      return json({
        ok: true,
        removed: true,
        endedThere: false,
        remoteStatus: "unreachable",
        remoteError: "peer offline",
      });
    }
    return json({ error: "not found" }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await registry.init();
    const store = registry.getStore("env-a")!;
    await waitFor(() => connections.length === 1 && store.peerLinks().length === 2);
    const conn = connections[0]!;

    await registry.subscribePeerThread("env-a", "link-1", "rt-1");
    await registry.subscribePeerThread("env-a", "link-2", "rt-2");
    conn.push({
      type: "peerThreadEvent",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      message: { type: "snapshot", seq: 2, detail: makeDetail(makeThread("rt-1", "p-b", "B1"), 2) },
    });
    conn.push({
      type: "peerThreadEvent",
      linkId: "link-2",
      remoteThreadId: "rt-2",
      message: { type: "snapshot", seq: 4, detail: makeDetail(makeThread("rt-2", "p-c", "C2"), 4) },
    });
    await waitFor(
      () =>
        store.getPeerThreadSeq("link-1", "rt-1") === 2 &&
        store.getPeerThreadSeq("link-2", "rt-2") === 4,
    );

    // Start a refresh before revoking link-1; it will resolve AFTER revoke completes.
    const inFlightRefresh = registry.refreshPeerLinks("env-a");

    const removeResult = await registry.revokePeerLink("env-a", "link-1");
    expect(removeResult.removed).toBe(true);
    expect(removeResult.endedThere).toBe(false);
    expect(store.getPeerLink("link-1")).toBeNull();
    expect(store.getPeerThreadDetail("link-1", "rt-1")).toBeNull();
    expect(store.getPeerThreadDetail("link-2", "rt-2")?.thread.title).toBe("C2");
    await waitFor(() =>
      conn.frames().some(
        (f) => f.type === "unsubscribePeerThread" && f.linkId === "link-1" && f.remoteThreadId === "rt-1",
      ),
    );

    // Stale refresh resolves containing link-1; must NOT resurrect link-1.
    staleRefresh.resolve(json([makeLink("link-1", "env-b"), makeLink("link-2", "env-c")]));
    await inFlightRefresh;
    expect(store.getPeerLink("link-1")).toBeNull();
    expect(store.isPeerLinkRevoked("link-1")).toBe(true);
    expect(store.getPeerLink("link-2")?.id).toBe("link-2");

    // Reconnect must only resubscribe link-2 with its committed cursor.
    conn.fail(new Error("drop"));
    await waitFor(() => connections.length === 2);
    const conn2 = connections[1]!;
    await waitFor(() => conn2.frames().some((f) => f.type === "subscribePeerThread"));
    const resubPeers = conn2.frames().filter((f) => f.type === "subscribePeerThread");
    expect(resubPeers).toEqual([
      { type: "subscribePeerThread", linkId: "link-2", remoteThreadId: "rt-2", afterSeq: 4 },
    ]);

    // Unsubscribing after forgetEnvironment is idempotent and never throws.
    await registry.forgetEnvironment("env-a");
    await registry.unsubscribePeerThread("env-a", "link-2", "rt-2");
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("remote thread route resolution and approval responses always target the execution host", async () => {
  await Storage.clear();
  await saveEnvironment(savedEnv("env-a", 9301, "tok-a", "Host A"));
  await saveEnvironment(savedEnv("env-b", 9302, "tok-b", "Host B"));

  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connectionsByPort = new Map<number, FakeConnection[]>();
  const httpDispatches: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  let envBProtocol = PROTOCOL_VERSION;
  let envBDescriptorId = "env-b";

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const port = options.wsUrl.includes(":9301") ? 9301 : 9302;
    const conn = new FakeConnection();
    const list = connectionsByPort.get(port) ?? [];
    list.push(conn);
    connectionsByPort.set(port, list);
    return makeSocket(conn, options.handlers ?? {});
  };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    if (url.startsWith("http://127.0.0.1:9301")) {
      if (url.endsWith("/api/environment")) return json(makeDescriptor("env-a", "Host A"));
      if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read", "access:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-a" });
      if (url.endsWith("/api/providers")) return json([]);
      if (url.endsWith("/api/peer-links")) {
        return json([makeLink("link-ab", "env-b", "Host B"), makeLink("link-ac", "env-c", "Host C")]);
      }
      if (url.endsWith("/api/rpc/dispatch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        httpDispatches.push({ url, auth: headers.get("Authorization"), body });
        return json(makeReceipt(String(body.commandId), String(body.threadId)));
      }
    }
    if (url.startsWith("http://127.0.0.1:9302")) {
      if (url.endsWith("/api/environment")) return json(makeDescriptor(envBDescriptorId, "Host B", envBProtocol));
      if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read", "access:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-b" });
      if (url.endsWith("/api/providers")) return json([]);
      if (url.endsWith("/api/peer-links")) return json([]);
      if (url.endsWith("/api/rpc/dispatch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        httpDispatches.push({ url, auth: headers.get("Authorization"), body });
        return json(makeReceipt(String(body.commandId), String(body.threadId)));
      }
    }
    return json({ error: "not found" }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await registry.init();
    const storeA = registry.getStore("env-a")!;
    const storeB = registry.getStore("env-b")!;
    await waitFor(
      () =>
        storeA.connectionState() === "connected" &&
        storeB.connectionState() === "connected" &&
        storeA.peerLinks().length === 2,
    );
    const connA = connectionsByPort.get(9301)![0]!;
    const connB = connectionsByPort.get(9302)![0]!;

    // Seed identical thread ID "shared-t1" locally on env-a and remotely on env-b.
    const localThreadA = makeThread("shared-t1", "proj-a", "Local A");
    const remoteThreadB = makeThread("shared-t1", "proj-b", "Remote B");
    connA.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 1, projects: [makeProject("proj-a")], threads: [localThreadA] },
    });
    connB.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 1, projects: [makeProject("proj-b")], threads: [remoteThreadB] },
    });
    storeA.applyPeerThreadMessage("link-ab", "shared-t1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(remoteThreadB, 2, [makeRequest("req-b1", "shared-t1", "pending")]),
    });
    storeB.applyThreadMessage("shared-t1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(remoteThreadB, 2, [
        makeRequest("req-b1", "shared-t1", "pending"),
        makeRequest("req-wrong-thread", "other-t", "pending"),
        makeRequest("req-resolved", "shared-t1", "approved"),
      ]),
    });
    await waitFor(() => storeB.threads().length === 1 && storeA.threads().length === 1);

    // Keep env-a as active environment while routing remote approval to env-b.
    registry.selectEnvironmentProjectThread("env-a", "proj-a", "shared-t1");
    expect(registry.activeEnvironmentId()).toBe("env-a");

    // 1. Direct connected host wins for route resolution.
    expect(
      registry.resolveRemoteThreadRoute({
        viaEnvironmentId: "env-a",
        linkId: "link-ab",
        remoteThreadId: "shared-t1",
      }),
    ).toMatchObject({ mode: "direct", executionEnvironmentId: "env-b", reason: "direct_connected" });

    // 2. Unpaired host C linked through env-a resolves as linked-only, and approval FAILS CLOSED.
    expect(
      registry.resolveRemoteThreadRoute({
        viaEnvironmentId: "env-a",
        linkId: "link-ac",
        remoteThreadId: "rt-c1",
      }),
    ).toMatchObject({ mode: "linked", executionEnvironmentId: "env-c", reason: "linked_only" });

    let unpairedError: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        { viaEnvironmentId: "env-a", linkId: "link-ac", remoteThreadId: "rt-c1" },
        { requestId: "req-c1", decision: "accept", answeredBy: "user" },
      );
    } catch (err) {
      unpairedError = err;
    }
    expect(unpairedError instanceof RemoteThreadRoutingError).toBe(true);
    expect((unpairedError as RemoteThreadRoutingError).code).toBe("execution_host_not_paired");
    expect(connA.frames().some((f) => f.type === "dispatchCommand")).toBe(false);
    expect(httpDispatches.length).toBe(0);

    // 3. Environment mismatch between link and caller fails closed with zero dispatches.
    expect(registry.resolveRemoteThreadRoute({
      viaEnvironmentId: "env-a", linkId: "link-ab",
      remoteThreadId: "shared-t1", remoteEnvironmentId: "env-a",
    })).toMatchObject({ mode: "unavailable", reason: "environment_mismatch" });
    let mismatchError: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        {
          viaEnvironmentId: "env-a",
          linkId: "link-ab",
          remoteThreadId: "shared-t1",
          remoteEnvironmentId: "env-c",
        },
        { requestId: "req-b1", decision: "accept", answeredBy: "user" },
      );
    } catch (err) {
      mismatchError = err;
    }
    expect(mismatchError instanceof RemoteThreadRoutingError).toBe(true);
    expect((mismatchError as RemoteThreadRoutingError).code).toBe("environment_mismatch");

    // 4. Request belonging to another thread or already resolved fails closed.
    let threadMismatchErr: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        { viaEnvironmentId: "env-a", linkId: "link-ab", remoteThreadId: "shared-t1" },
        { requestId: "req-wrong-thread", decision: "accept", answeredBy: "user" },
      );
    } catch (err) {
      threadMismatchErr = err;
    }
    expect(threadMismatchErr instanceof RemoteThreadRoutingError).toBe(true);
    expect((threadMismatchErr as RemoteThreadRoutingError).code).toBe("request_thread_mismatch");

    let notPendingErr: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        { viaEnvironmentId: "env-a", linkId: "link-ab", remoteThreadId: "shared-t1" },
        { requestId: "req-resolved", decision: "accept", answeredBy: "user" },
      );
    } catch (err) {
      notPendingErr = err;
    }
    expect(notPendingErr instanceof RemoteThreadRoutingError).toBe(true);
    expect((notPendingErr as RemoteThreadRoutingError).code).toBe("request_not_pending");

    // 5. Valid approval routes EXCLUSIVELY to env-b (even though env-a is active with same threadId).
    const respondPromise = registry.respondToRemoteRuntimeRequest(
      { viaEnvironmentId: "env-a", linkId: "link-ab", remoteThreadId: "shared-t1" },
      { requestId: "req-b1", decision: "accept", feedback: "looks good", answeredBy: "user" },
    );
    await waitFor(() => connB.frames().some((f) => f.type === "dispatchCommand"));
    const dispatchB = connB.frames().find((f) => f.type === "dispatchCommand")!;
    const reqId = String(dispatchB.requestId);
    const cmdB = dispatchB.command as Record<string, unknown>;
    expect(cmdB.type).toBe("runtimeRequestRespond");
    expect(cmdB.threadId).toBe("shared-t1");
    expect(cmdB.requestId).toBe("req-b1");
    expect(cmdB.decision).toBe("accept");
    expect(cmdB.feedback).toBe("looks good");
    expect(connA.frames().some((f) => f.type === "dispatchCommand")).toBe(false);
    connB.push({
      type: "commandResult",
      requestId: reqId,
      receipt: makeReceipt(String(cmdB.commandId), "shared-t1"),
    });
    const receipt = await respondPromise;
    expect(receipt.status).toBe("accepted");

    // 6. openRemoteThread: linked-only subscribes via env-a relay without switching activeEnvironmentId;
    //    direct-connected switches directly to env-b.
    const linkedRoute = registry.openRemoteThread({
      viaEnvironmentId: "env-a",
      linkId: "link-ac",
      remoteThreadId: "rt-c1",
    });
    expect(linkedRoute.mode).toBe("linked");
    expect(registry.activeEnvironmentId()).toBe("env-a");
    await waitFor(() =>
      connA.frames().some(
        (f) => f.type === "subscribePeerThread" && f.linkId === "link-ac" && f.remoteThreadId === "rt-c1",
      ),
    );

    const directRoute = registry.openRemoteThread({
      viaEnvironmentId: "env-a",
      linkId: "link-ab",
      remoteThreadId: "shared-t1",
    });
    expect(directRoute.mode).toBe("direct");
    expect(registry.activeEnvironmentId()).toBe("env-b");
    expect(registry.activeProjectId()).toBe("proj-b");
    expect(registry.activeThreadId()).toBe("shared-t1");

    // 7. A16 descriptor mismatch on env-b fails closed with environment_mismatch.
    envBDescriptorId = "env-impostor";
    storeB.setDescriptor(makeDescriptor("env-impostor", "Impostor"));
    expect(
      registry.resolveRemoteThreadRoute({
        viaEnvironmentId: "env-a",
        linkId: "link-ab",
        remoteThreadId: "shared-t1",
      }),
    ).toMatchObject({ mode: "unavailable", executionEnvironmentId: null, reason: "environment_mismatch" });
    storeB.setDescriptor(makeDescriptor("env-b", "Host B"));
    envBDescriptorId = "env-b";

    // 8. A17 protocol block on env-b fails with ProtocolVersionMismatchError and never falls back to env-a.
    envBProtocol = PROTOCOL_VERSION + 1;
    registry.getConnection("env-b")!.supervisor.notifyWakeup("network-online");
    await waitFor(() => {
      const pongCheck = connB.frames().some((f) => f.type === "ping");
      return pongCheck || registry.getConnection("env-b")!.supervisor.isProtocolBlocked;
    });
    const pingFrame = connB.frames().find((f) => f.type === "ping");
    if (pingFrame !== undefined) {
      connB.push({ type: "pong", ts: pingFrame.ts });
    }
    await waitFor(() => registry.getConnection("env-b")!.supervisor.isProtocolBlocked);
    let protocolErr: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        { viaEnvironmentId: "env-a", linkId: "link-ab", remoteThreadId: "shared-t1" },
        { requestId: "req-b1", decision: "decline", answeredBy: "user" },
      );
    } catch (err) {
      protocolErr = err;
    }
    expect(protocolErr instanceof ProtocolVersionMismatchError).toBe(true);
    expect(connA.frames().some((f) => f.type === "dispatchCommand")).toBe(false);
    expect(httpDispatches.length).toBe(0);

    // 9. Revoking link-ab blocks subsequent routing referencing link-ab.
    storeA.removePeerLink("link-ab");
    let revokedErr: unknown = null;
    try {
      await registry.respondToRemoteRuntimeRequest(
        { viaEnvironmentId: "env-a", linkId: "link-ab", remoteThreadId: "shared-t1" },
        { requestId: "req-b1", decision: "accept", answeredBy: "user" },
      );
    } catch (err) {
      revokedErr = err;
    }
    expect(revokedErr instanceof RemoteThreadRoutingError).toBe(true);
    expect((revokedErr as RemoteThreadRoutingError).code).toBe("link_revoked");
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    await registry.forgetEnvironment("env-b").catch(() => undefined);
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
