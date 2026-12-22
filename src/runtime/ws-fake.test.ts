import { expect, test } from "nsh/test";

import { EnvironmentStore } from "./environmentStore";
import {
  RpcWebSocket,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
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
      return new Response(JSON.stringify({ ticket: `ticket-${connections.length + 1}` }), {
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
      target: { host: "127.0.0.1", port: 9999, useTls: false },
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
    await waitFor(() => store.shellSeq() === 10 && store.getThreadSeq("t1") === 6);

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
    onTerminalOutput: (terminalId, data) => outputs.push({ terminalId, data }),
    onTerminalExit: (terminalId, exitCode) => exits.push({ terminalId, exitCode }),
    onPeerThreadEvent: (linkId, remoteThreadId, message) =>
      peerEvents.push({ linkId, remoteThreadId, message }),
  });

  await socket.terminalAttach("t1", "term-1");
  await socket.terminalInput("term-1", "ls\n");
  await socket.terminalResize("term-1", 120, 40);
  await socket.terminalDetach("term-1");
  await socket.subscribePeerThread("link-1", "rt-1", 7);
  await socket.subscribePeerThread("link-1", "rt-2");
  await socket.unsubscribePeerThread("link-1", "rt-1");

  const sent = conn.frames();
  expect(sent[0]).toEqual({ type: "terminalAttach", threadId: "t1", terminalId: "term-1" });
  expect(sent[1]).toEqual({ type: "terminalInput", terminalId: "term-1", data: "ls\n" });
  expect(sent[2]).toEqual({ type: "terminalResize", terminalId: "term-1", cols: 120, rows: 40 });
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

  conn.push({ type: "terminalOutput", terminalId: "term-1", data: "hello" });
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
      return new Response(JSON.stringify({ ticket: `ticket-${connections.length + 1}` }), {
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
      target: { host: "127.0.0.1", port: 9998, useTls: false },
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

    conn1.push({ type: "terminalOutput", terminalId: "term-1", data: "hi" });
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
    });
    expect(conn2Frames.find((frame) => frame.type === "subscribePeerThread")).toEqual({
      type: "subscribePeerThread",
      linkId: "link-1",
      remoteThreadId: "rt-1",
      afterSeq: 2,
    });

    conn2.push({ type: "terminalOutput", terminalId: "term-1", data: "!" });
    conn2.push({ type: "terminalExit", terminalId: "term-1", exitCode: 0 });
    await waitFor(() => store.getTerminalBuffer("term-1")?.output === "hi!");
    expect(store.getTerminalBuffer("term-1")?.exitCode).toBe(0);

    await supervisor.terminalDetach("term-1");
    await waitFor(() => conn2.frames().some((frame) => frame.type === "terminalDetach"));
    await supervisor.stop();
    expect(store.connectionState()).toBe("disconnected");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
