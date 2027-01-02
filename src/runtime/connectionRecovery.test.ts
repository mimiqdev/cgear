import { manualRoute } from "./routes";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import { PROTOCOL_VERSION } from "../contracts";
import type { EnvironmentDescriptor, ProjectShell, ThreadShell } from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import { ClientRegistry } from "./registry";
import {
  ProtocolVersionMismatchError,
  RpcWebSocket,
  checkProtocolVersion,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import { loadSavedEnvironments, saveEnvironment, type SavedEnvironment } from "./storage";
import {
  EnvironmentSupervisor,
  reachesConnectionSupervisor,
  resetsRetryBackoff,
  shouldResubscribeAfterWakeup,
} from "./supervisor";

class FakeConnection {
  writes: string[] = [];
  closeCode: number | null = null;
  closeReason: string | null = null;
  disposed = false;
  hangClose = false;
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
    if (this.hangClose) {
      return new Promise(() => undefined);
    }
    this.push(null);
  }

  dispose(): void {
    this.disposed = true;
  }

  frames(): Array<Record<string, unknown>> {
    return this.writes.map((text) => JSON.parse(text) as Record<string, unknown>);
  }
}

function makeSocket(conn: FakeConnection, handlers?: RpcWebSocketHandlers): RpcWebSocket {
  const Constructor = RpcWebSocket as unknown as new (
    connection: unknown,
    handlers: RpcWebSocketHandlers,
  ) => RpcWebSocket;
  return new Constructor(conn, handlers ?? {});
}

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = performance.now();
  while (!condition()) {
    if (performance.now() - started > timeoutMs) throw new Error("Timeout waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function authHeader(init?: RequestInit): string | null {
  const headers = init?.headers;
  if (headers === undefined) return null;
  if (headers instanceof Headers) return headers.get("Authorization");
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === "authorization");
    return entry?.[1] ?? null;
  }
  return (headers as Record<string, string>).Authorization ?? null;
}

function makeDescriptor(
  environmentId: string,
  name: string,
  listenAddr: string,
  protocolVersion: unknown = PROTOCOL_VERSION,
  omitProtocolVersion = false,
): EnvironmentDescriptor {
  const base: Record<string, unknown> = {
    environmentId,
    name,
    version: "0.1.0",
    listenAddr,
    requiresPairing: true,
    providers: [],
  };
  if (!omitProtocolVersion) {
    base.protocolVersion = protocolVersion;
  }
  return base as unknown as EnvironmentDescriptor;
}

function makeProject(id: string, title = id): ProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt = "2026-01-01T00:00:00Z",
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
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt,
    archivedAt: null,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("checkProtocolVersion enforces strict equality with no legacy default", () => {
  expect(checkProtocolVersion(makeDescriptor("e1", "Host", "127.0.0.1:1", PROTOCOL_VERSION))).toBeNull();

  const missing = checkProtocolVersion(
    makeDescriptor("e1", "Host", "127.0.0.1:1", undefined, true),
  );
  expect(missing instanceof ProtocolVersionMismatchError).toBe(true);
  expect(missing?.reason).toBe("missing");
  expect(missing?.actualProtocolVersion).toBeNull();

  const nullVer = checkProtocolVersion(makeDescriptor("e1", "Host", "127.0.0.1:1", null));
  expect(nullVer?.reason).toBe("missing");

  for (const bad of ["1", 1.5, -1, Number.NaN, true, {}]) {
    const err = checkProtocolVersion(makeDescriptor("e1", "Host", "127.0.0.1:1", bad));
    expect(err?.reason).toBe("invalid");
  }

  const older = checkProtocolVersion(makeDescriptor("e1", "Old Host", "127.0.0.1:1", 0));
  expect(older?.reason).toBe("older");
  expect(older?.actualProtocolVersion).toBe(0);
  expect(older?.message).toContain("Update the server");

  const newer = checkProtocolVersion(makeDescriptor("e1", "New Host", "127.0.0.1:1", 2));
  expect(newer?.reason).toBe("newer");
  expect(newer?.actualProtocolVersion).toBe(2);
  expect(newer?.message).toContain("Update this client");
});

test("wakeup helpers classify reasons accurately", () => {
  expect(reachesConnectionSupervisor("application-focused")).toBe(false);
  expect(resetsRetryBackoff("application-focused")).toBe(false);
  expect(shouldResubscribeAfterWakeup("application-focused")).toBe(false);

  for (const reason of [
    "network-online",
    "network-changed",
    "application-active",
    "application-active-long",
  ] as const) {
    expect(reachesConnectionSupervisor(reason)).toBe(true);
    expect(resetsRetryBackoff(reason)).toBe(true);
    expect(shouldResubscribeAfterWakeup(reason)).toBe(true);
  }
});

test("supervisor blocks incompatible protocolVersion without leaking credentials, then recovers after explicit retryNow", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; auth: string | null }> = [];
  let wsAttempts = 0;
  let serverProtocol: unknown = 2;

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    wsAttempts += 1;
    const conn = new FakeConnection();
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, auth: authHeader(init) });
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor("env-proto", "Proto Host", "10.0.0.1:8080", serverProtocol));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-1" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("unexpected", { status: 500 });
  };

  try {
    const store = new EnvironmentStore("env-proto");
    store.setDescriptor(makeDescriptor("env-proto", "Saved Host", "10.0.0.1:8080", 1));
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-proto",
      routes: [manualRoute("http://10.0.0.1:8080")],
      token: "secret-tok",
      store,
    });
    supervisor.start();

    await waitFor(() => supervisor.isProtocolBlocked);
    expect(store.connectionState()).toBe("disconnected");
    expect(supervisor.protocolError?.reason).toBe("newer");
    expect(store.lastError()).toContain("Update this client");
    expect(store.descriptor()?.protocolVersion).toBe(1);
    expect(wsAttempts).toBe(0);
    expect(requests.length).toBe(1);
    expect(requests[0]?.url).toContain("/api/environment");
    expect(requests[0]?.auth).toBeNull();

    // dispatchCommand must not leak credentials over HTTP while protocol-blocked.
    let dispatchErr: unknown = null;
    try {
      await supervisor.dispatchCommand({
        type: "threadUpdate",
        commandId: "cmd-1",
        threadId: "t-1",
        title: "nope",
      });
    } catch (error) {
      dispatchErr = error;
    }
    expect(dispatchErr instanceof ProtocolVersionMismatchError).toBe(true);
    expect(requests.length).toBe(1);

    // Passive wakeup while protocol-blocked does not hammer the incompatible host.
    supervisor.notifyWakeup("network-online");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(requests.length).toBe(1);

    // Once the server is upgraded, an explicit retryNow re-probes and connects.
    serverProtocol = PROTOCOL_VERSION;
    supervisor.retryNow();
    await waitFor(() => store.connectionState() === "connected");
    expect(supervisor.isProtocolBlocked).toBe(false);
    expect(wsAttempts).toBe(1);

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("supervisor blocks missing protocolVersion on initial connect and blocks mid-session protocol change on wakeup", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  let omitProtocol = true;
  let serverProtocol: unknown = undefined;
  let envAuthHeaders: Array<string | null> = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/environment")) {
      envAuthHeaders.push(authHeader(init));
      return json(makeDescriptor("env-mid", "Mid Host", "10.0.0.2:8080", serverProtocol, omitProtocol));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-mid" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    // Missing protocolVersion is strictly rejected (no legacy default to 1).
    const store1 = new EnvironmentStore("env-mid");
    const sup1 = new EnvironmentSupervisor({
      environmentId: "env-mid",
      routes: [manualRoute("http://10.0.0.2:8080")],
      token: "tok",
      store: store1,
    });
    sup1.start();
    await waitFor(() => sup1.isProtocolBlocked);
    expect(sup1.protocolError?.reason).toBe("missing");
    expect(connections.length).toBe(0);
    expect(envAuthHeaders.every((h) => h === null)).toBe(true);
    await sup1.stop();

    // Connect cleanly, then simulate server protocol changing to 0 before wakeup refresh.
    omitProtocol = false;
    serverProtocol = PROTOCOL_VERSION;
    const store2 = new EnvironmentStore("env-mid");
    const sup2 = new EnvironmentSupervisor({
      environmentId: "env-mid",
      routes: [manualRoute("http://10.0.0.2:8080")],
      token: "tok",
      store: store2,
    });
    sup2.start();
    await waitFor(() => connections.length === 1 && store2.connectionState() === "connected");
    const conn = connections[0]!;

    serverProtocol = 0;
    sup2.notifyWakeup("application-active");
    await waitFor(() => conn.frames().some((f) => f.type === "ping"));
    const pingTs = conn.frames().find((f) => f.type === "ping")?.ts;
    conn.push({ type: "pong", ts: pingTs });

    await waitFor(() => sup2.isProtocolBlocked);
    expect(sup2.protocolError?.reason).toBe("older");
    expect(store2.connectionState()).toBe("disconnected");
    expect(store2.lastError()).toContain("Update the server");
    expect(connections.length).toBe(1);
    await sup2.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("registry pairAndConnect rejects incompatible protocolVersion without saving or disturbing existing connection", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "http://10.0.0.1:8081/api/pairing/exchange") {
      return json({
        sessionId: "sess-old",
        accessToken: "tok-old",
        environment: makeDescriptor("env-a", "Host A", "10.0.0.1:8081", PROTOCOL_VERSION),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "http://10.0.0.2:8082/api/pairing/exchange") {
      return json({
        sessionId: "sess-new",
        accessToken: "tok-new",
        environment: makeDescriptor("env-a", "Host A v2", "10.0.0.2:8082", 2),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor("env-a", "Host A", "10.0.0.1:8081", PROTOCOL_VERSION));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-a" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry();
    await registry.init();
    await registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "c1",
      deviceLabel: "Desk",
    });
    await waitFor(() => registry.getStore("env-a")?.connectionState() === "connected");

    let mismatch: unknown = null;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 8082,
        useTls: false,
        code: "c2",
        deviceLabel: "Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      mismatch = error;
    }
    expect(mismatch instanceof ProtocolVersionMismatchError).toBe(true);
    expect(registry.getConnection("env-a")?.saved.port).toBe(8081);
    expect(registry.getConnection("env-a")?.saved.token).toBe("tok-old");
    expect(registry.getStore("env-a")?.connectionState()).toBe("connected");
    expect(connections.length).toBe(1);

    await registry.forgetEnvironment("env-a");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("healthy wakeup probe resubscribes streams with committed cursors without duplicating terminals and preserves stream sequence dedup", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor("env-wake", "Wake Host", "10.0.0.3:8080"));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read", "orchestration:operate"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-wake" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const store = new EnvironmentStore("env-wake");
    store.setActiveThread("t-main");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-wake",
      routes: [manualRoute("http://10.0.0.3:8080")],
      token: "tok",
      store,
      wakeupProbeTimeoutMs: 500,
    });
    supervisor.start();
    await waitFor(() => connections.length === 1 && store.connectionState() === "connected");
    const conn = connections[0]!;

    supervisor.subscribeSideThread("t-side");
    supervisor.subscribePeerThread("link-1", "rt-1");
    await supervisor.terminalAttach("t-main", "term-1");

    const mainThread = makeThread("t-main", "p1", "Main v1");
    const sideThread = makeThread("t-side", "p1", "Side v1");
    const remoteThread = makeThread("rt-1", "rp1", "Remote v1");
    conn.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 10, projects: [makeProject("p1")], threads: [mainThread, sideThread] },
    });
    conn.push({
      type: "threadEvent",
      threadId: "t-main",
      message: {
        type: "snapshot",
        seq: 12,
        detail: { thread: mainThread, runs: [], items: [], pendingRequests: [], delegatedTasks: [], seq: 12 },
      },
    });
    conn.push({
      type: "threadEvent",
      threadId: "t-side",
      message: {
        type: "snapshot",
        seq: 20,
        detail: { thread: sideThread, runs: [], items: [], pendingRequests: [], delegatedTasks: [], seq: 20 },
      },
    });
    conn.push({
      type: "peerThreadEvent",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      message: { type: "threadUpdated", seq: 7, thread: remoteThread },
    });
    await waitFor(
      () =>
        store.shellSeq() === 10 &&
        store.getThreadSeq("t-main") === 12 &&
        store.getThreadSeq("t-side") === 20 &&
        store.getPeerThreadSeq("link-1", "rt-1") === 7,
    );

    // Focus-only event does not send a ping.
    const framesBeforeFocus = conn.frames().length;
    supervisor.notifyWakeup("application-focused");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(conn.frames().length).toBe(framesBeforeFocus);

    // Wakeup sends ping; stale pong with wrong ts is ignored; matching pong resubscribes without terminalAttach.
    supervisor.notifyWakeup("application-active");
    await waitFor(() => conn.frames().some((f) => f.type === "ping"));
    const pingFrame = conn.frames().find((f) => f.type === "ping")!;
    const beforePongCount = conn.frames().length;

    conn.push({ type: "pong", ts: (pingFrame.ts as number) - 1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(conn.frames().length).toBe(beforePongCount);

    conn.push({ type: "pong", ts: pingFrame.ts });
    await waitFor(() =>
      conn.frames().slice(beforePongCount).some((f) => f.type === "subscribePeerThread"),
    );

    const resubFrames = conn.frames().slice(beforePongCount);
    expect(resubFrames).toEqual([
      { type: "subscribeShell", afterSeq: 10 },
      { type: "subscribeThread", threadId: "t-main", afterSeq: 12 },
      { type: "subscribeThread", threadId: "t-side", afterSeq: 20 },
      { type: "subscribePeerThread", linkId: "link-1", remoteThreadId: "rt-1", afterSeq: 7 },
    ]);

    // A42 dedup: duplicate same-seq snapshot does not regress state; newer event applies.
    const olderTitleThread = makeThread("t-main", "p1", "Stale Title", "2026-01-01T00:00:00Z");
    const newerTitleThread = makeThread("t-main", "p1", "Catch-up Title", "2026-01-01T00:01:00Z");
    store.reconcileThreadShell(makeThread("t-main", "p1", "Reconciled Title", "2026-01-01T00:00:30Z"));
    conn.push({
      type: "threadEvent",
      threadId: "t-main",
      message: {
        type: "snapshot",
        seq: 12,
        detail: {
          thread: olderTitleThread,
          runs: [],
          items: [],
          pendingRequests: [],
          delegatedTasks: [],
          seq: 12,
        },
      },
    });
    conn.push({
      type: "threadEvent",
      threadId: "t-main",
      message: { type: "threadUpdated", seq: 13, thread: newerTitleThread },
    });
    await waitFor(() => store.getThreadSeq("t-main") === 13);
    expect(store.getThreadDetail("t-main")?.thread.title).toBe("Catch-up Title");

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("dead half-open socket probe timeout reconnects immediately, restores main+side+peer+terminal subscriptions, and drops stale callbacks", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  const handlersList: RpcWebSocketHandlers[] = [];
  const metadataDeferreds = new Map<string, ReturnType<typeof deferred<Response>>>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    if (connections.length === 0) {
      // Simulate a half-open dead socket whose close() hangs indefinitely.
      conn.hangClose = true;
    }
    connections.push(conn);
    handlersList.push(options.handlers ?? {});
    return makeSocket(conn, options.handlers);
  };

  let providerCalls = 0;
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor("env-dead", "Dead Socket Host", "10.0.0.4:8080"));
    }
    if (url.endsWith("/api/ws-ticket")) {
      return json({ scopes: ["orchestration:read", "orchestration:operate"], expiresAt: "2027-01-01T00:00:00Z", ticket: `ticket-${connections.length + 1}` });
    }
    if (url.endsWith("/api/providers")) {
      providerCalls += 1;
      if (providerCalls === 1) {
        const d = deferred<Response>();
        metadataDeferreds.set("providers-1", d);
        return d.promise;
      }
      return json([]);
    }
    if (url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const store = new EnvironmentStore("env-dead");
    store.setActiveThread("t-main");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-dead",
      routes: [manualRoute("http://10.0.0.4:8080")],
      token: "tok",
      store,
      wakeupProbeTimeoutMs: 50,
    });
    supervisor.start();
    await waitFor(() => connections.length === 1 && store.connectionState() === "connected");
    const conn1 = connections[0]!;
    const handlers1 = handlersList[0]!;

    supervisor.subscribeSideThread("t-side");
    supervisor.subscribePeerThread("link-1", "rt-1");
    await supervisor.terminalAttach("t-main", "term-1");

    const mainThread = makeThread("t-main", "p1", "Main v1");
    const sideThread = makeThread("t-side", "p1", "Side v1");
    conn1.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 4, projects: [makeProject("p1")], threads: [mainThread, sideThread] },
    });
    conn1.push({
      type: "threadEvent",
      threadId: "t-main",
      message: {
        type: "snapshot",
        seq: 8,
        detail: { thread: mainThread, runs: [], items: [], pendingRequests: [], delegatedTasks: [], seq: 8 },
      },
    });
    conn1.push({
      type: "threadEvent",
      threadId: "t-side",
      message: {
        type: "snapshot",
        seq: 15,
        detail: { thread: sideThread, runs: [], items: [], pendingRequests: [], delegatedTasks: [], seq: 15 },
      },
    });
    conn1.push({
      type: "peerThreadEvent",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      message: { type: "threadUpdated", seq: 3, thread: makeThread("rt-1", "rp1", "Remote v1") },
    });
    await waitFor(
      () =>
        store.shellSeq() === 4 &&
        store.getThreadSeq("t-main") === 8 &&
        store.getThreadSeq("t-side") === 15 &&
        store.getPeerThreadSeq("link-1", "rt-1") === 3,
    );

    // Wakeup probe times out without blocking on conn1.close(), reconnecting immediately (< 450ms).
    const startedAt = performance.now();
    supervisor.notifyWakeup("network-online");
    await waitFor(() => connections.length === 2 && store.connectionState() === "connected", 1000);
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(450);

    const conn2 = connections[1]!;
    await waitFor(() => conn2.frames().some((f) => f.type === "terminalAttach"));
    expect(conn2.frames()).toEqual([
      { type: "subscribeShell", afterSeq: 4 },
      { type: "subscribeThread", threadId: "t-main", afterSeq: 8 },
      { type: "subscribeThread", threadId: "t-side", afterSeq: 15 },
      { type: "subscribePeerThread", linkId: "link-1", remoteThreadId: "rt-1", afterSeq: 3 },
      { type: "terminalAttach", threadId: "t-main", terminalId: "term-1", maxHistoryBytes: 262144 },
    ]);

    // Stale callbacks from socket #1 must NOT corrupt store or kill socket #2.
    handlers1.onShellMessage?.({
      type: "threadUpserted",
      seq: 99,
      thread: makeThread("t-main", "p1", "GHOST"),
    });
    handlers1.onThreadMessage?.("t-main", {
      type: "threadUpdated",
      seq: 99,
      thread: makeThread("t-main", "p1", "GHOST"),
    });
    handlers1.onTerminalOutput?.({ type: "terminalOutput", terminalId: "term-1", data: "stale-output", sequence: 12, sessionGeneration: "term-1", replace: true });
    handlers1.onTerminalExit?.("term-1", 137);
    handlers1.onPeerThreadEvent?.("link-1", "rt-1", {
      type: "threadUpdated",
      seq: 99,
      thread: makeThread("rt-1", "rp1", "GHOST-REMOTE"),
    });
    handlers1.onError?.({ code: "unauthorized", message: "stale revocation", retryable: false });

    // Stale in-flight metadata 401 from generation #1 must NOT kill socket #2.
    metadataDeferreds.get("providers-1")?.resolve(
      json({ code: "unauthorized", message: "stale 401", retryable: false }, 401),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(store.connectionState()).toBe("connected");
    expect(store.lastError()).toBeNull();
    expect(store.shellSeq()).toBe(4);
    expect(store.getThreadSeq("t-main")).toBe(8);
    expect(store.getThreadDetail("t-main")?.thread.title).toBe("Main v1");
    expect(store.getTerminalBuffer("term-1")).toBeNull();
    expect(store.getPeerThreadDetail("link-1", "rt-1")?.thread.title).toBe("Remote v1");

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("network-online wakeup resets backoff sleep and application-active-long aborts hung setup", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  let envCalls = 0;
  let firstAbortSawSignal = false;
  let hangNextEnv = false;

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/environment")) {
      envCalls += 1;
      if (envCalls === 1) {
        return json({ code: "internal", message: "down", retryable: true }, 500);
      }
      if (hangNextEnv) {
        hangNextEnv = false;
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            firstAbortSawSignal = true;
            reject(new Error("aborted"));
          });
        });
      }
      return json(makeDescriptor("env-backoff", "Backoff Host", "10.0.0.5:8080"));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-b" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const store = new EnvironmentStore("env-backoff");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-backoff",
      routes: [manualRoute("http://10.0.0.5:8080")],
      token: "tok",
      store,
    });
    supervisor.start();
    await waitFor(() => envCalls === 1 && store.connectionState() === "reconnecting");

    // Trigger hung second attempt via immediate wakeup while sleeping.
    hangNextEnv = true;
    const wakeAt = performance.now();
    supervisor.notifyWakeup("network-changed");
    await waitFor(() => envCalls === 2, 350);
    expect(performance.now() - wakeAt).toBeLessThan(350);

    // Simulate long suspension wakeup interrupting hung setup attempt.
    supervisor.notifyWakeup("application-active-long");
    await waitFor(() => firstAbortSawSignal && store.connectionState() === "connected", 1000);
    expect(envCalls).toBe(3);

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("offline and protocol-blocked environments do not block healthy environments or registry wakeup", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connectionsByEnv = new Map<string, FakeConnection[]>();
  const envCalls = new Map<string, number>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    const envId = options.wsUrl.includes(":8083") ? "env-ok" : "unexpected";
    const list = connectionsByEnv.get(envId) ?? [];
    list.push(conn);
    connectionsByEnv.set(envId, list);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("http://10.0.0.1:8081")) {
      envCalls.set("env-offline", (envCalls.get("env-offline") ?? 0) + 1);
      throw new Error("ECONNREFUSED");
    }
    if (url.startsWith("http://10.0.0.2:8082")) {
      envCalls.set("env-blocked", (envCalls.get("env-blocked") ?? 0) + 1);
      return json(makeDescriptor("env-blocked", "Blocked", "10.0.0.2:8082", 2));
    }
    if (url.startsWith("http://10.0.0.3:8083")) {
      envCalls.set("env-ok", (envCalls.get("env-ok") ?? 0) + 1);
      if (url.endsWith("/api/environment")) {
        return json(makeDescriptor("env-ok", "Healthy", "10.0.0.3:8083", PROTOCOL_VERSION));
      }
      if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket-ok" });
      if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    }
    return new Response("not found", { status: 404 });
  };

  const makeSaved = (id: string, host: string, port: number): SavedEnvironment => ({
    environmentId: id,
    displayName: id,
    routes: [manualRoute(`http://${host}:${port}`)],
    host,
    port,
    useTls: false,
    sessionId: `sess-${id}`,
    token: `tok-${id}`,
    maxRuntimeMode: "auto",
  });

  await saveEnvironment(makeSaved("env-offline", "10.0.0.1", 8081));
  await saveEnvironment(makeSaved("env-blocked", "10.0.0.2", 8082));
  await saveEnvironment(makeSaved("env-ok", "10.0.0.3", 8083));

  try {
    const registry = new ClientRegistry();
    await registry.init();

    await waitFor(
      () =>
        registry.getStore("env-ok")?.connectionState() === "connected" &&
        registry.getConnection("env-blocked")?.supervisor.isProtocolBlocked === true &&
        registry.getStore("env-offline")?.connectionState() === "reconnecting",
    );

    const okConn = connectionsByEnv.get("env-ok")?.[0];
    expect(okConn).toBeDefined();
    okConn?.push({
      type: "shellEvent",
      message: {
        type: "snapshot",
        seq: 5,
        projects: [makeProject("p-ok")],
        threads: [makeThread("t-ok", "p-ok", "Healthy Thread")],
      },
    });
    await waitFor(() => registry.getStore("env-ok")?.threads().length === 1);

    const offlineBefore = envCalls.get("env-offline") ?? 0;
    const blockedBefore = envCalls.get("env-blocked") ?? 0;
    registry.notifyWakeup("network-online");

    await waitFor(() => (envCalls.get("env-offline") ?? 0) > offlineBefore, 400);
    await waitFor(() => okConn!.frames().some((f) => f.type === "ping"));
    expect(envCalls.get("env-blocked")).toBe(blockedBefore);

    const pingTs = okConn!.frames().find((f) => f.type === "ping")?.ts;
    okConn!.push({ type: "pong", ts: pingTs });
    await waitFor(() =>
      okConn!.frames().some((f) => f.type === "subscribeShell" && f.afterSeq === 5),
    );
    expect(registry.getStore("env-ok")?.connectionState()).toBe("connected");

    await registry.forgetEnvironment("env-offline");
    await registry.forgetEnvironment("env-blocked");
    await registry.forgetEnvironment("env-ok");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("route failover checks identity before tickets, learns and reconnects without changing host", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const originalConnect = RpcWebSocket.connect;
  const registry = new ClientRegistry();
  const sockets: FakeConnection[] = [];
  const tickets: string[] = [];
  const primary = "http://10.1.1.1:7319";
  const secondary = "http://10.1.1.2:7319";
  const vpn = "http://100.65.1.3:7319";
  const id = "env-routes";
  await saveEnvironment({
    environmentId: id, displayName: "Office", host: "10.1.1.1", port: 7319, useTls: false,
    sessionId: "session", token: "token", maxRuntimeMode: "auto",
    routes: [manualRoute(primary), manualRoute(secondary)],
  });
  RpcWebSocket.connect = async options => {
    const socket = new FakeConnection();
    sockets.push(socket);
    return makeSocket(socket, options.handlers);
  };
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/api/environment") {
      if (url.origin === primary) return json(makeDescriptor("other", "Other", "other"));
      return json(makeDescriptor(id, "Office", url.host));
    }
    if (url.pathname === "/api/ws-ticket") {
      tickets.push(url.origin);
      return json({ ticket: "ticket", scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (url.pathname === "/api/environment/endpoints") {
      return json({ endpoints: [{ url: vpn, label: "VPN IP", kind: "lan", tls: false }] });
    }
    return json([]);
  };
  try {
    await registry.init();
    const store = registry.getStore(id)!;
    await waitFor(() => registry.environments()[0].routes.length === 3);
    expect(store.activeRoute()?.url).toBe(secondary);
    expect(registry.getConnection(id)?.supervisor.baseUrl).toBe(secondary);
    expect(registry.environments()[0].host).toBe("10.1.1.1");
    expect(tickets).toEqual([secondary]);
    sockets[0].push(null);
    await waitFor(() => store.activeRoute()?.url === vpn);
    expect(tickets).toEqual([secondary, vpn]);
    await registry.reorderEnvironmentRoutes(id, [secondary, vpn, primary]);
    await registry.fetchAdvertisedEndpoints(id);
    expect(registry.environments()[0].routes.map(r => r.url)).toEqual([secondary, vpn, primary]);
    expect(store.activeRoute()?.url).toBe(vpn);
    await registry.removeEnvironmentRoute(id, vpn);
    await waitFor(() => store.activeRoute()?.url === secondary);
    await registry.fetchAdvertisedEndpoints(id);
    expect((await loadSavedEnvironments())[0].routes.map(r => r.url)).toEqual([secondary, primary]);
    await registry.removeEnvironmentRoute(id, primary);
    await registry.removeEnvironmentRoute(id, secondary).then(
      () => { throw new Error("Removed last route"); },
      error => expect(error.message).toContain("at least one"),
    );
    await registry.addEnvironmentRoute(id, "https://office.example/", "Home");
    expect(registry.environments()).toHaveLength(1);
    expect(registry.environments()[0].routes.at(-1)?.label).toBe("Home");
    expect(registry.getStore(id)).toBe(store);
  } finally {
    await registry.forgetEnvironment(id);
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
