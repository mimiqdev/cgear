import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import { EnvironmentStore } from "./environmentStore";
import { ClientRegistry } from "./registry";
import {
  RpcWebSocket,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import { saveEnvironment, saveLastSelection, type SavedEnvironment } from "./storage";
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

  get closeCodeValue(): number | null {
    return this.closeCode;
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
    if (performance.now() - started > timeoutMs) throw new Error("Timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("RpcWebSocket parses server frames and sends client frames", async () => {
  const conn = new FakeConnection();
  const shellMessages: unknown[] = [];
  const threadMessages: unknown[] = [];
  const errors: unknown[] = [];
  let closed: unknown = "unset";
  const socket = makeSocket(conn, {
    onShellMessage: (message) => shellMessages.push(message),
    onThreadMessage: (threadId, message) => threadMessages.push({ threadId, message }),
    onError: (error, requestId) => errors.push({ error, requestId }),
    onClose: (error) => {
      closed = error ?? null;
    },
  });

  await socket.subscribeShell(10);
  await socket.subscribeThread("t1", 5);
  await socket.unsubscribeThread("t1");
  await socket.ping(123);
  const sent = conn.frames();
  expect(sent[0]).toEqual({ type: "subscribeShell", afterSeq: 10 });
  expect(sent[1]).toEqual({ type: "subscribeThread", threadId: "t1", afterSeq: 5 });
  expect(sent[2]).toEqual({ type: "unsubscribeThread", threadId: "t1" });
  expect(sent[3]).toEqual({ type: "ping", ts: 123 });

  conn.push({ type: "shellEvent", message: { type: "synchronized", seq: 11 } });
  conn.push({
    type: "threadEvent",
    threadId: "t1",
    message: { type: "synchronized", seq: 8 },
  });
  conn.push({ type: "error", requestId: "req-1", error: { code: "bad", message: "nope", retryable: false } });
  conn.push("not json");
  await waitFor(() => shellMessages.length === 1 && threadMessages.length === 1 && errors.length === 1);
  expect(shellMessages[0]).toEqual({ type: "synchronized", seq: 11 });
  expect((errors[0] as { requestId?: string }).requestId).toBe("req-1");

  await socket.close();
  expect(closed).toBeNull();
  expect(conn.disposed).toBe(true);
});

test("RpcWebSocket reports auth close codes", async () => {
  const conn = new FakeConnection();
  conn.closeCode = 4401;
  conn.closeReason = "token revoked";
  const socket = makeSocket(conn);
  conn.push({
    type: "shellEvent",
    message: { type: "synchronized", seq: 1 },
  });
  // Force a clean read loop end by closing through the connection.
  conn.closeCode = 4401;
  conn.closeReason = "token revoked";
  conn.push(null);
  const error = await socket.closed;
  expect(error?.authFailure).toBe(true);
  expect(error?.code).toBe(4401);
});

test("supervisor reconnects and resubscribes with committed sequences", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connections: FakeConnection[] = [];
  const connectOptions: RpcWebSocketConnectOptions[] = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    connectOptions.push(options);
    const conn = new FakeConnection();
    connections.push(conn);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(JSON.stringify({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: `ticket-${connections.length + 1}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/api/environment")) {
      return new Response(
        JSON.stringify({
          environmentId: "env-sup",
          name: "Sup",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:9999",
          requiresPairing: true,
          providers: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/providers")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const store = new EnvironmentStore("env-sup");
    store.setActiveThread("t1");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-sup",
      routes: [manualRoute("http://127.0.0.1:9999")],
      token: "tok",
      store,
    });
    supervisor.start();

    await waitFor(() => connections.length === 1 && store.connectionState() === "connected");
    const conn1 = connections[0];
    if (conn1 === undefined) throw new Error("missing conn1");
    await waitFor(() => conn1.frames().some((f) => f.type === "subscribeShell"));
    await waitFor(() => conn1.frames().some((f) => f.type === "subscribeThread"));
    expect(conn1.frames()[0]).toEqual({ type: "subscribeShell" });
    expect(conn1.frames()[1]).toEqual({ type: "subscribeThread", threadId: "t1" });

    const thread = {
      id: "t1",
      projectId: "p1",
      title: "T1",
      createdBy: "user",
      creationSource: "client",
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "m" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t1" },
      status: "idle",
      activeRunId: null,
      latestRunId: null,
      activeProviderThreadId: null,
      pendingRequestCount: 0,
      itemCount: 0,
      lastError: null,
      latestMessagePreview: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      archivedAt: null,
    };

    conn1.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 10, projects: [], threads: [thread] },
    });
    conn1.push({
      type: "threadEvent",
      threadId: "t1",
      message: {
        type: "snapshot",
        seq: 5,
        detail: {
          thread,
          runs: [],
          items: [],
          pendingRequests: [],
          delegatedTasks: [],
          seq: 5,
        },
      },
    });
    conn1.push({
      type: "threadEvent",
      threadId: "t1",
      message: {
        type: "textDelta",
        seq: 6,
        threadId: "t1",
        runId: "r1",
        itemId: "i1",
        delta: "hi",
        isReasoning: false,
      },
    });
    // Headless tests have no mounted view to drive an animation frame.
    await waitFor(() => {
      store.flushPendingTextDeltas("t1");
      return store.shellSeq() === 10 && store.getThreadSeq("t1") === 6;
    });

    // Simulate a transport drop; supervisor should reconnect and resubscribe.
    conn1.fail(new Error("connection reset"));
    await waitFor(() => store.connectionState() === "reconnecting", 2000);
    await waitFor(() => connections.length === 2, 3000);
    const conn2 = connections[1];
    if (conn2 === undefined) throw new Error("missing conn2");
    await waitFor(() => conn2.frames().some((f) => f.type === "subscribeThread"));
    await waitFor(() => store.connectionState() === "connected");

    const conn2Frames = conn2.frames();
    expect(conn2Frames[0]).toEqual({ type: "subscribeShell", afterSeq: 10 });
    expect(conn2Frames[1]).toEqual({ type: "subscribeThread", threadId: "t1", afterSeq: 6 });
    expect(connectOptions[0]?.wsUrl).toBe("ws://127.0.0.1:9999/api/ws");
    expect(connectOptions[0]?.ticket).toBe("ticket-1");
    expect(connectOptions[1]?.ticket).toBe("ticket-2");

    await supervisor.stop();
    expect(store.connectionState()).toBe("disconnected");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("RpcWebSocket sends terminal and peer frames and dispatches their events", async () => {
  const conn = new FakeConnection();
  const outputs: unknown[] = [];
  const exits: unknown[] = [];
  const peerEvents: unknown[] = [];
  const socket = makeSocket(conn, {
    onTerminalOutput: ({terminalId, data}) => outputs.push({ terminalId, data }),
    onTerminalExit: (terminalId, exitCode) => exits.push({ terminalId, exitCode }),
    onPeerThreadEvent: (linkId, remoteThreadId, message) =>
      peerEvents.push({ linkId, remoteThreadId, message }),
  });

  await socket.terminalAttach("t1", "term-1");
  await socket.terminalInput("term-1", "gen", "ls\n");
  await socket.terminalResize("term-1", "gen", 120, 40);
  await socket.terminalDetach("term-1");
  await socket.subscribePeerThread("link-1", "rt-1", 7);
  await socket.subscribePeerThread("link-1", "rt-2");
  await socket.unsubscribePeerThread("link-1", "rt-1");

  const sent = conn.frames();
  expect(sent[0]).toEqual({ type: "terminalAttach", threadId: "t1", terminalId: "term-1" });
  expect(sent[1]).toEqual({ type: "terminalInput", terminalId: "term-1", sessionGeneration: "gen", data: "ls\n" });
  expect(sent[2]).toEqual({ type: "terminalResize", terminalId: "term-1", sessionGeneration: "gen", cols: 120, rows: 40 });
  expect(sent[3]).toEqual({ type: "terminalDetach", terminalId: "term-1" });
  expect(sent[4]).toEqual({
    type: "subscribePeerThread",
    linkId: "link-1",
    remoteThreadId: "rt-1",
    afterSeq: 7,
  });
  expect(sent[5]).toEqual({
    type: "subscribePeerThread",
    linkId: "link-1",
    remoteThreadId: "rt-2",
  });
  expect(sent[6]).toEqual({
    type: "unsubscribePeerThread",
    linkId: "link-1",
    remoteThreadId: "rt-1",
  });

  conn.push({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", sequence: 5, replace: true, data: "hello" });
  conn.push({ type: "terminalExit", terminalId: "term-1", exitCode: null });
  conn.push({
    type: "peerThreadEvent",
    linkId: "link-1",
    remoteThreadId: "rt-1",
    message: { type: "synchronized", seq: 3 },
  });
  await waitFor(() => outputs.length === 1 && exits.length === 1 && peerEvents.length === 1);
  expect(outputs[0]).toEqual({ terminalId: "term-1", data: "hello" });
  expect(exits[0]).toEqual({ terminalId: "term-1", exitCode: null });
  expect(peerEvents[0]).toEqual({
    linkId: "link-1",
    remoteThreadId: "rt-1",
    message: { type: "synchronized", seq: 3 },
  });

  await socket.close();
});

test("supervisor reattaches terminals and peer subscriptions after reconnect", async () => {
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
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(JSON.stringify({ scopes: ["orchestration:read", "orchestration:operate"], expiresAt: "2027-01-01T00:00:00Z", ticket: `ticket-${connections.length + 1}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/api/environment")) {
      return new Response(
        JSON.stringify({
          environmentId: "env-term",
          name: "Term",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:9998",
          requiresPairing: true,
          providers: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/providers")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/api/peer-links")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const store = new EnvironmentStore("env-term");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-term",
      routes: [manualRoute("http://127.0.0.1:9998")],
      token: "tok",
      store,
    });
    supervisor.start();
    await waitFor(() => connections.length === 1 && store.connectionState() === "connected");
    const conn1 = connections[0];
    if (conn1 === undefined) throw new Error("missing conn1");

    await supervisor.terminalAttach("t1", "term-1");
    supervisor.subscribePeerThread("link-1", "rt-1");
    await waitFor(
      () =>
        conn1.frames().some((frame) => frame.type === "terminalAttach") &&
        conn1.frames().some((frame) => frame.type === "subscribePeerThread"),
    );

    const remoteThread = {
      id: "rt-1",
      projectId: "remote-p",
      title: "Remote",
      createdBy: "user",
      creationSource: "client",
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "m" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "rt-1" },
      status: "idle",
      activeRunId: null,
      latestRunId: null,
      activeProviderThreadId: null,
      pendingRequestCount: 0,
      itemCount: 0,
      lastError: null,
      latestMessagePreview: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      archivedAt: null,
    };

    conn1.push({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", sequence: 2, replace: true, data: "hi" });
    conn1.push({
      type: "peerThreadEvent",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      message: { type: "threadUpdated", seq: 2, thread: remoteThread },
    });
    await waitFor(
      () =>
        store.getTerminalBuffer("term-1")?.output === "hi" &&
        store.getPeerThreadSeq("link-1", "rt-1") === 2,
    );
    expect(store.getPeerThreadDetail("link-1", "rt-1")?.thread.id).toBe("rt-1");

    conn1.fail(new Error("connection reset"));
    await waitFor(() => store.connectionState() === "reconnecting", 2000);
    await waitFor(() => connections.length === 2, 3000);
    const conn2 = connections[1];
    if (conn2 === undefined) throw new Error("missing conn2");
    await waitFor(() => store.connectionState() === "connected");
    await waitFor(
      () =>
        conn2.frames().some((frame) => frame.type === "terminalAttach") &&
        conn2.frames().some((frame) => frame.type === "subscribePeerThread"),
    );

    const conn2Frames = conn2.frames();
    expect(conn2Frames.find((frame) => frame.type === "terminalAttach")).toEqual({
      type: "terminalAttach",
      threadId: "t1",
      terminalId: "term-1",
      sessionGeneration: "term-1",
      afterSequence: 2,
      maxHistoryBytes: 262144,
    });
    expect(conn2Frames.find((frame) => frame.type === "subscribePeerThread")).toEqual({
      type: "subscribePeerThread",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      afterSeq: 2,
    });

    conn2.push({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", sequence: 3, replace: false, data: "!" });
    conn2.push({ type: "terminalExit", terminalId: "term-1", exitCode: 0 });
    await waitFor(() => store.getTerminalBuffer("term-1")?.output === "hi!");
    expect(store.getTerminalBuffer("term-1")?.exitCode).toBe(0);

    await supervisor.terminalAttach("t1", "hidden");
    conn2.push({ type: "terminalOutput", terminalId: "hidden", sessionGeneration: "hidden", sequence: 2, replace: true, data: "hi" });
    await waitFor(() => store.getTerminalBuffer("hidden")?.output === "hi");
    await supervisor.terminalDetach("hidden");
    await supervisor.terminalAttach("t2", "sibling");
    const thread = { ...remoteThread, id: "t1" };
    conn2.push({ type: "shellEvent", message: { type: "threadUpserted", seq: 10, thread } });
    const archived = { ...thread, archivedAt: "2026-01-02T00:00:00Z" };
    conn2.push({ type: "shellEvent", message: { type: "threadUpserted", seq: 9, thread: archived } });
    await waitFor(() => store.shellSeq() === 10);
    expect(store.getTerminalBuffer("term-1")?.output).toBe("hi!");
    conn2.push({ type: "shellEvent", message: { type: "threadUpserted", seq: 11, thread: archived } });
    await waitFor(() => store.getTerminalBuffer("term-1") === null);
    expect(supervisor.snapshotSubscriptions().activeTerminals.has("term-1")).toBe(false);
    expect(supervisor.snapshotSubscriptions().activeTerminals.has("sibling")).toBe(true);
    expect(store.getTerminalBuffer("hidden")).toBeNull();
    await waitFor(() => conn2.frames().some((frame) => frame.type === "terminalDetach" && frame.terminalId === "term-1"));
    conn2.push({ type: "terminalOutput", terminalId: "term-1", sessionGeneration: "term-1", sequence: 2, replace: true, data: "hi" });
    conn2.push({ type: "terminalOutput", terminalId: "sibling", sessionGeneration: "sibling", sequence: 2, replace: true, data: "ok" });
    await waitFor(() => store.getTerminalBuffer("sibling")?.output === "ok");
    expect(store.getTerminalBuffer("term-1")).toBeNull();
    await supervisor.terminalDetach("sibling");
    await supervisor.stop();
    expect(store.connectionState()).toBe("disconnected");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("registry auto-connects all environments and switches project+thread", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const connectionsByPort = new Map<number, FakeConnection[]>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const port = options.wsUrl.includes(":8081") ? 8081 : 8082;
    const conn = new FakeConnection();
    const list = connectionsByPort.get(port) ?? [];
    list.push(conn);
    connectionsByPort.set(port, list);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    const port = url.includes(":8081") ? "8081" : "8082";
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(JSON.stringify({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: `ticket-${port}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/api/environment")) {
      const envId = port === "8081" ? "env-a" : "env-b";
      return new Response(
        JSON.stringify({
          environmentId: envId,
          name: envId,
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: `127.0.0.1:${port}`,
          requiresPairing: true,
          providers: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const envA: SavedEnvironment = {
    environmentId: "env-a",
    displayName: "Host A",
    routes: [manualRoute("http://127.0.0.1:8081")],
    host: "127.0.0.1",
    port: 8081,
    useTls: false,
    sessionId: "sess-a",
    token: "tok-a",
    maxRuntimeMode: "auto",
  };
  const envB: SavedEnvironment = {
    environmentId: "env-b",
    displayName: "Host B",
    routes: [manualRoute("http://127.0.0.1:8082")],
    host: "127.0.0.1",
    port: 8082,
    useTls: false,
    sessionId: "sess-b",
    token: "tok-b",
    maxRuntimeMode: "full-access",
  };
  await saveEnvironment(envA);
  await saveEnvironment(envB);
  await saveLastSelection({ environmentId: "env-a", projectId: "p-a", threadId: "t-a" });

  try {
    const registry = new ClientRegistry();
    await registry.init();

    expect(registry.allEnvironmentEntries().length).toBe(2);
    expect(registry.activeEnvironmentId()).toBe("env-a");
    expect(registry.storesByEnvironment()["env-a"]).toBe(registry.getStore("env-a"));
    expect(registry.storesByEnvironment()["env-b"]).toBe(registry.getStore("env-b"));

    await waitFor(() =>
      registry
        .allEnvironmentEntries()
        .every((entry) => entry.store.connectionState() === "connected"),
    );
    const connA = connectionsByPort.get(8081)?.[0];
    const connB = connectionsByPort.get(8082)?.[0];
    if (connA === undefined || connB === undefined) throw new Error("missing connections");
    await waitFor(
      () =>
        connA.frames().some((frame) => frame.type === "subscribeShell") &&
        connB.frames().some((frame) => frame.type === "subscribeShell") &&
        connA.frames().some((frame) => frame.type === "subscribeThread"),
    );
    expect(connA.frames()[0]).toEqual({ type: "subscribeShell" });
    expect(connB.frames()[0]).toEqual({ type: "subscribeShell" });
    expect(connA.frames()[1]).toEqual({ type: "subscribeThread", threadId: "t-a" });

    const projectA = {
      id: "p-a",
      title: "Project A",
      workspaceRoot: "/tmp/a",
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      archivedAt: null,
    };
    const projectB = {
      id: "p-b",
      title: "Project B",
      workspaceRoot: "/tmp/b",
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      archivedAt: null,
    };
    const threadA = { id: "t-a", projectId: "p-a", title: "Thread A" };
    const threadB = { id: "t-b", projectId: "p-b", title: "Thread B" };

    connA.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 1, projects: [projectA], threads: [threadA] },
    });
    connB.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 1, projects: [projectB], threads: [threadB] },
    });
    await waitFor(
      () =>
        (registry.getStore("env-a")?.threads().length ?? 0) === 1 &&
        (registry.getStore("env-b")?.threads().length ?? 0) === 1,
    );

    // Non-active environment data is live without switching active selection.
    expect(registry.activeEnvironmentId()).toBe("env-a");
    const entryB = registry
      .allEnvironmentEntries()
      .find((entry) => entry.environmentId === "env-b");
    expect(entryB?.store.projects()[0]?.id).toBe("p-b");
    expect(entryB?.store.threads()[0]?.id).toBe("t-b");

    registry.selectEnvironmentProjectThread("env-b", "p-b", "t-b");
    expect(registry.activeEnvironmentId()).toBe("env-b");
    expect(registry.activeProjectId()).toBe("p-b");
    expect(registry.activeThreadId()).toBe("t-b");
    await waitFor(() =>
      connB.frames().some(
        (frame) => frame.type === "subscribeThread" && frame.threadId === "t-b",
      ),
    );
    expect(
      connA.frames().some(
        (frame) => frame.type === "unsubscribeThread" && frame.threadId === "t-a",
      ),
    ).toBe(true);
    expect(registry.getStore("env-a")?.activeThreadId()).toBeNull();
    expect(registry.getStore("env-b")?.activeThreadId()).toBe("t-b");

    await registry.forgetEnvironment("env-a");
    await registry.forgetEnvironment("env-b");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("RpcWebSocket isolates throwing frame handlers without closing the socket", async () => {
  const conn = new FakeConnection();
  const originalConsoleError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  let closed = false;
  let receivedPongs = 0;
  const socket = makeSocket(conn, {
    onShellMessage: () => {
      throw new ReferenceError("simulated listener failure");
    },
    onPong: () => {
      receivedPongs += 1;
    },
    onClose: () => {
      closed = true;
    },
  });
  try {
    conn.push({ type: "shellEvent", message: { type: "synchronized", seq: 1 } });
    conn.push({ type: "pong", ts: 123 });
    await waitFor(() => receivedPongs === 1);
    expect(closed).toBe(false);
    expect(logged.length).toBeGreaterThan(0);
  } finally {
    console.error = originalConsoleError;
    await socket.close();
  }
});
