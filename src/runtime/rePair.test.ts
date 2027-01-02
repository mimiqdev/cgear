import { manualRoute } from "./routes";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import type { EnvironmentDescriptor, ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "./registry";
import {
  EnvironmentIdentityMismatchError,
  RpcWebSocket,
  exchangePairingCode,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import {
  STORAGE_KEYS,
  profileOfEnvironment,
  dedupeSavedEnvironments,
  loadSavedEnvironments,
  saveEnvironment,
  saveLastSelection,
  type SavedEnvironment,
} from "./storage";
import { EnvironmentStore } from "./environmentStore";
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

function makeDescriptor(
  environmentId: string,
  name: string,
  listenAddr: string,
): EnvironmentDescriptor {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr,
    requiresPairing: true,
    providers: [],
  };
}

function makeProject(id: string, title: string): ProjectShell {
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

function makeThread(id: string, projectId: string, title: string): ThreadShell {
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
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

interface RecordedRequest {
  url: string;
  method: string;
  auth: string | null;
}

function authHeader(init?: RequestInit): string | null {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers.Authorization ?? headers.authorization ?? null;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("storage deduplicates saved environments on reload and save while keeping order", async () => {
  await Storage.clear();
  const oldA: SavedEnvironment = {
    environmentId: "env-a",
    displayName: "A Old",
    routes: [manualRoute("http://10.0.0.1:8081")],
    host: " 10.0.0.1 ",
    port: 8081,
    useTls: false,
    sessionId: "sess-a1",
    token: "tok-a1",
    maxRuntimeMode: "auto",
  };
  const envB: SavedEnvironment = {
    environmentId: "env-b",
    displayName: "B",
    routes: [manualRoute("http://10.0.0.2:8082")],
    host: "10.0.0.2",
    port: 8082,
    useTls: false,
    sessionId: "sess-b",
    token: "tok-b",
    maxRuntimeMode: "full-access",
  };
  const newA: SavedEnvironment = {
    environmentId: "env-a",
    displayName: "A New",
    routes: [manualRoute("https://10.0.0.99:9443")],
    host: " 10.0.0.99 ",
    port: 9443,
    useTls: true,
    sessionId: "sess-a2",
    token: "tok-a2",
    maxRuntimeMode: "full-access",
  };

  expect(dedupeSavedEnvironments([oldA, envB, newA])).toEqual([
    { ...newA, host: "10.0.0.99" },
    envB,
  ]);

  await saveEnvironment(newA);
  await saveEnvironment(envB);
  await Storage.setItem(
    STORAGE_KEYS.environments,
    JSON.stringify([
      oldA,
      { ...oldA, environmentId: "", host: "127.0.0.1" },
      { ...oldA, environmentId: "bad-port", port: 70000 },
      envB,
      newA,
    ].map(profileOfEnvironment)),
  );

  const loaded = await loadSavedEnvironments();
  expect(loaded).toEqual([{ ...newA, host: "10.0.0.99" }, envB]);

  const newerA: SavedEnvironment = { ...newA, routes: [manualRoute("https://10.0.0.99:9555")], port: 9555, token: "tok-a3" };
  await saveEnvironment(newerA);
  const persisted = await loadSavedEnvironments();
  expect(persisted).toEqual([{ ...newerA, host: "10.0.0.99" }, envB]);
});

test("exchangePairingCode omits Authorization and validates response fields", async () => {
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  let mode: "ok" | "empty-token" | "empty-env" | "bad-mode" | "cross-origin" = "ok";

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      auth: authHeader(init),
    });
    if (mode === "cross-origin") {
      const redirected = json({
        sessionId: "s1",
        accessToken: "tok-1",
        environment: makeDescriptor("env-1", "Host", "127.0.0.1:8080"),
        scopes: [],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
      Object.defineProperty(redirected, "url", {
        value: "https://other.example/api/pairing/exchange",
      });
      return redirected;
    }
    if (mode === "empty-token") {
      return json({
        sessionId: "s1",
        accessToken: "   ",
        environment: makeDescriptor("env-1", "Host", "127.0.0.1:8080"),
        scopes: [],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (mode === "empty-env") {
      return json({
        sessionId: "s1",
        accessToken: "tok-1",
        environment: makeDescriptor("", "Host", "127.0.0.1:8080"),
        scopes: [],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (mode === "bad-mode") {
      return json({
        sessionId: "s1",
        accessToken: "tok-1",
        environment: makeDescriptor("env-1", "Host", "127.0.0.1:8080"),
        scopes: [],
        maxRuntimeMode: "superuser",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    return json({
      sessionId: "s1",
      accessToken: "tok-1",
      environment: makeDescriptor("env-1", "Host", "127.0.0.1:8080"),
      scopes: [],
      maxRuntimeMode: "auto",
      expiresAt: "2027-01-01T00:00:00Z",
    });
  };

  try {
    const ok = await exchangePairingCode("http://10.0.0.5:8080", {
      code: "invite-1",
      deviceLabel: "Desk",
    });
    expect(ok.environment.environmentId).toBe("env-1");
    expect(requests[0]?.auth).toBeNull();

    for (const invalid of ["empty-token", "empty-env", "bad-mode"] as const) {
      mode = invalid;
      let threw = false;
      try {
        await exchangePairingCode("http://10.0.0.5:8080", {
          code: "invite-2",
          deviceLabel: "Desk",
        });
      } catch (error) {
        threw = true;
        expect(String(error)).toContain("Invalid pairing exchange response");
      }
      expect(threw).toBe(true);
    }

    mode = "cross-origin";
    let redirectCaught = false;
    try {
      await exchangePairingCode("http://10.0.0.5:8080", {
        code: "invite-3",
        deviceLabel: "Desk",
      });
    } catch (error) {
      redirectCaught = true;
      expect(String(error)).toContain("cross-origin redirect");
    }
    expect(redirectCaught).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("re-pairing active environment deduplicates, updates endpoint/auth, preserves selection/projects/subscriptions, and reloads cleanly", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const wsConnections: Array<{ url: string; token: string; ticket?: string; conn: FakeConnection }> =
    [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    wsConnections.push({
      url: options.wsUrl,
      token: options.token,
      ...(options.ticket !== undefined ? { ticket: options.ticket } : {}),
      conn,
    });
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = authHeader(init);
    requests.push({ url, method: init?.method ?? "GET", auth });

    if (url === "http://10.0.0.1:8081/api/pairing/exchange") {
      return json({
        sessionId: "sess-a-old",
        accessToken: "tok-a-old",
        environment: makeDescriptor("env-a", "Host A Old", "10.0.0.1:8081"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "https://10.0.0.2:9443/api/pairing/exchange") {
      return json({
        sessionId: "sess-a-new",
        accessToken: "tok-a-new",
        environment: makeDescriptor("env-a", "Host A New", "10.0.0.2:9443"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) {
      const name = url.startsWith("https://10.0.0.2:9443") ? "Host A New" : "Host A Old";
      const listenAddr = url.startsWith("https://10.0.0.2:9443") ? "10.0.0.2:9443" : "10.0.0.1:8081";
      return json(makeDescriptor("env-a", name, listenAddr));
    }
    if (url.endsWith("/api/ws-ticket")) {
      const fresh = url.startsWith("https://");
      return json({
        scopes: fresh ? ["orchestration:read", "terminal:read"] : ["orchestration:read", "access:write", "orchestration:operate"],
        expiresAt: "2027-01-01T00:00:00Z",
        ticket: fresh ? "ticket-new" : "ticket-old",
      });
    }
    if (url.endsWith("/api/providers")) {
      const isNew = url.startsWith("https://10.0.0.2:9443");
      return json([
        {
          instanceId: isNew ? "pi-new" : "pi-old",
          driver: "pi",
          displayName: isNew ? "Pi New" : "Pi Old",
          enabled: true,
          status: "ready",
          capabilities: {
            supportsStreaming: true,
            supportsModelSwitchInSession: false,
            supportsSteer: false,
            supportsInterrupt: true,
            supportsApprovals: true,
            supportsUserInput: true,
            supportsCheckpoints: false,
            supportsImageInput: false,
            supportsMcp: false,
          },
          models: [],
        },
      ]);
    }
    if (url.endsWith("/api/peer-links")) {
      return json([]);
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string; type: string };
      return json({
        commandId: body.commandId,
        aggregateKind: "project",
        aggregateId: "p-a",
        commandType: body.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 2,
        status: "accepted",
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "invite-old",
      deviceLabel: "Desk",
    });
    await waitFor(() => wsConnections.length === 1 && registry.getStore("env-a")?.connectionState() === "connected");
    const oldConn = wsConnections[0]!.conn;
    expect(registry.hasSessionScope("env-a", "access:write")).toBe(true);
    const store = registry.getStore("env-a")!;

    const projectA = makeProject("p-a", "Alpha");
    const threadA = makeThread("t-a", "p-a", "Main");
    oldConn.push({
      type: "shellEvent",
      message: { type: "snapshot", seq: 7, projects: [projectA], threads: [threadA] },
    });
    await waitFor(() => store.projects().length === 1 && store.threads().length === 1);

    registry.selectEnvironmentProjectThread("env-a", "p-a", "t-a");
    await registry.setDraft("env-a", "t-a", "keep my draft");
    await registry.recordModelUsage("env-a", "p-a", { instanceId: "pi", model: "model-1" });
    registry.subscribeSideThread("env-a", "t-side");
    await registry.attachTerminal("env-a", "t-a", "term-1");
    registry.subscribePeerThread("env-a", "link-1", "rt-1");

    // Re-pair same environmentId at a new TLS address with new token and sessionId.
    const updated = await registry.pairAndConnect({
      host: " 10.0.0.2 ",
      port: 9443,
      useTls: true,
      code: "invite-new",
      deviceLabel: "Desk",
      expectedEnvironmentId: "env-a",
    });

    expect(updated.environmentId).toBe("env-a");
    expect(updated.host).toBe("10.0.0.2");
    expect(updated.port).toBe(9443);
    expect(updated.useTls).toBe(true);
    expect(updated.sessionId).toBe("sess-a-new");
    expect(updated.token).toBe("tok-a-new");
    expect(updated.maxRuntimeMode).toBe("full-access");
    expect(updated.displayName).toBe("Host A New");

    // No duplicate entries in memory or persisted storage.
    expect(registry.environments().length).toBe(1);
    expect((await loadSavedEnvironments()).length).toBe(1);

    // Selection, projects, threads, drafts, and model preferences are preserved.
    expect(registry.activeEnvironmentId()).toBe("env-a");
    expect(registry.activeProjectId()).toBe("p-a");
    expect(registry.activeThreadId()).toBe("t-a");
    expect(store.projects()[0]?.id).toBe("p-a");
    expect(store.threads()[0]?.id).toBe("t-a");
    expect(registry.getDraft("env-a", "t-a")).toBe("keep my draft");
    expect(registry.getPreferredModelForProject("env-a", "p-a")?.model).toBe("model-1");
    expect(registry.getPreferredRuntimeMode("env-a")).toBe("full-access");

    // Old credential was never sent to the new endpoint.
    const requestsToNew = requests.filter((r) => r.url.startsWith("https://10.0.0.2:9443"));
    expect(requestsToNew.every((r) => r.auth !== "Bearer tok-a-old")).toBe(true);
    const pairRequest = requestsToNew.find((r) => r.url.endsWith("/api/pairing/exchange"));
    expect(pairRequest?.auth).toBeNull();

    // New supervisor connects to new address with new token and re-subscribes.
    await waitFor(() => wsConnections.length === 2 && store.connectionState() === "connected");
    expect(registry.hasSessionScope("env-a", "access:write")).toBe(false);
    const newWs = wsConnections[1]!;
    expect(newWs.url).toBe("wss://10.0.0.2:9443/api/ws");
    expect(newWs.token).toBe("tok-a-new");
    expect(newWs.ticket).toBe("ticket-new");
    await waitFor(() =>
      newWs.conn.frames().some((f) => f.type === "subscribePeerThread") &&
      newWs.conn.frames().some((f) => f.type === "terminalObserve"),
    );
    await registry.resizeTerminal("env-a", "term-1", 90, 32);
    const refused = await registry.sendTerminalInput("env-a", "term-1", "test").then(() => false, () => true);
    expect(refused).toBe(true);
    const newFrames = newWs.conn.frames();
    expect(newFrames.some(frame => ["terminalAttach", "terminalInput", "terminalResize"].includes(String(frame.type)))).toBe(false);
    expect(requestsToNew.some(request => request.url.endsWith("/api/peer-links"))).toBe(false);
    expect(newFrames).toContainEqual({ type: "subscribeShell", afterSeq: 7 });
    expect(newFrames).toContainEqual({ type: "subscribeThread", threadId: "t-a" });
    expect(newFrames).toContainEqual({ type: "subscribeThread", threadId: "t-side" });
    expect(newFrames).toContainEqual({ type: "terminalObserve", threadId: "t-a", terminalId: "term-1", maxHistoryBytes: 262144 });
    expect(newFrames).toContainEqual({
      type: "subscribePeerThread",
      linkId: "link-1",
      remoteThreadId: "rt-1",
    });

    // Late frames and auth errors from the old connection cannot overwrite new state.
    oldConn.push({
      type: "shellEvent",
      message: {
        type: "snapshot",
        seq: 99,
        projects: [makeProject("p-stale", "Stale")],
        threads: [],
      },
    });
    oldConn.push({
      type: "error",
      error: { code: "unauthorized", message: "Old session revoked", retryable: false },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.connectionState()).toBe("connected");
    expect(store.lastError()).toBeNull();
    expect(store.descriptor()?.name).toBe("Host A New");
    expect(store.projects()[0]?.id).toBe("p-a");

    // Subsequent HTTP call uses the new endpoint and new token.
    await registry.refreshProviders("env-a");
    expect(store.providers()[0]?.instanceId).toBe("pi-new");
    const newProvidersCall = [...requests]
      .reverse()
      .find((r) => r.url === "https://10.0.0.2:9443/api/providers");
    expect(newProvidersCall?.auth).toBe("Bearer tok-a-new");

    await registry.forgetEnvironment("env-a");

    // Verify reload path with persisted duplicate records uses only the latest endpoint/token.
    await saveEnvironment(updated);
    await Storage.setItem(
      STORAGE_KEYS.environments,
      JSON.stringify([
        {
          environmentId: "env-a",
          displayName: "Host A Old",
          host: "10.0.0.1",
          port: 8081,
          useTls: false,
          sessionId: "sess-a-old",
          maxRuntimeMode: "auto",
        },
        profileOfEnvironment(updated),
      ]),
    );
    await saveLastSelection({ environmentId: "env-a", projectId: "p-a", threadId: "t-a" });
    wsConnections.length = 0;

    const reloaded = new ClientRegistry();
    await reloaded.init();
    expect(reloaded.environments().length).toBe(1);
    expect(reloaded.activeEnvironmentId()).toBe("env-a");
    expect(reloaded.activeProjectId()).toBe("p-a");
    expect(reloaded.activeThreadId()).toBe("t-a");
    await waitFor(() => wsConnections.length === 1 && reloaded.getStore("env-a")?.connectionState() === "connected");
    expect(wsConnections[0]?.url).toBe("wss://10.0.0.2:9443/api/ws");
    expect(wsConnections[0]?.token).toBe("tok-a-new");
    expect(reloaded.hasSessionScope("env-a", "orchestration:read")).toBe(true);
    expect(reloaded.hasSessionScope("env-a", "access:write")).toBe(false);
    await reloaded.forgetEnvironment("env-a");
    expect(reloaded.hasSessionScope("env-a", "orchestration:read")).toBe(false);
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("re-pairing a non-active environment keeps active selection and isolates other environments", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const wsByUrl = new Map<string, FakeConnection[]>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    const list = wsByUrl.get(options.wsUrl) ?? [];
    list.push(conn);
    wsByUrl.set(options.wsUrl, list);
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", auth: authHeader(init) });

    if (url === "http://10.0.0.20:8082/api/pairing/exchange") {
      return json({
        sessionId: "sess-b-new",
        accessToken: "tok-b-new",
        environment: makeDescriptor("env-b", "Host B New", "10.0.0.20:8082"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) {
      if (url.includes(":8081")) return json(makeDescriptor("env-a", "Host A", "10.0.0.1:8081"));
      return json(makeDescriptor("env-b", url.includes("10.0.0.20") ? "Host B New" : "Host B", "10.0.0.20:8082"));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  await saveEnvironment({
    environmentId: "env-a",
    displayName: "Host A",
    routes: [manualRoute("http://10.0.0.1:8081")],
    host: "10.0.0.1",
    port: 8081,
    useTls: false,
    sessionId: "sess-a",
    token: "tok-a",
    maxRuntimeMode: "auto",
  });
  await saveEnvironment({
    environmentId: "env-b",
    displayName: "Host B",
    routes: [manualRoute("http://10.0.0.2:8082")],
    host: "10.0.0.2",
    port: 8082,
    useTls: false,
    sessionId: "sess-b-old",
    token: "tok-b-old",
    maxRuntimeMode: "auto",
  });
  await saveLastSelection({ environmentId: "env-a", projectId: "p-a", threadId: "t-a" });

  try {
    const registry = new ClientRegistry();
    await registry.init();
    await waitFor(
      () =>
        registry.getStore("env-a")?.connectionState() === "connected" &&
        registry.getStore("env-b")?.connectionState() === "connected",
    );

    const storeA = registry.getStore("env-a")!;
    const storeB = registry.getStore("env-b")!;
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 3,
      projects: [makeProject("p-a", "Proj A")],
      threads: [makeThread("t-a", "p-a", "Thread A")],
    });
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 4,
      projects: [makeProject("p-b", "Proj B")],
      threads: [makeThread("t-b", "p-b", "Thread B")],
    });
    await registry.setDraft("env-a", "t-a", "draft A");
    await registry.setDraft("env-b", "t-b", "draft B");

    await registry.pairAndConnect({
      host: "10.0.0.20",
      port: 8082,
      useTls: false,
      code: "invite-b",
      deviceLabel: "Desk",
      expectedEnvironmentId: "env-b",
    });

    // Active selection remains on env-a / p-a / t-a.
    expect(registry.activeEnvironmentId()).toBe("env-a");
    expect(registry.activeProjectId()).toBe("p-a");
    expect(registry.activeThreadId()).toBe("t-a");
    expect(storeA.connectionState()).toBe("connected");
    expect(storeA.projects()[0]?.id).toBe("p-a");
    expect(storeB.projects()[0]?.id).toBe("p-b");
    expect(registry.getDraft("env-a", "t-a")).toBe("draft A");
    expect(registry.getDraft("env-b", "t-b")).toBe("draft B");
    expect(registry.getConnection("env-a")?.saved.token).toBe("tok-a");
    expect(registry.getConnection("env-b")?.saved.token).toBe("tok-b-new");
    expect(registry.getConnection("env-b")?.saved.host).toBe("10.0.0.20");
    expect(wsByUrl.get("ws://10.0.0.1:8081/api/ws")?.length).toBe(1);
    await waitFor(() => (wsByUrl.get("ws://10.0.0.20:8082/api/ws")?.length ?? 0) === 1);

    const reqsToNewB = requests.filter((r) => r.url.startsWith("http://10.0.0.20:8082"));
    expect(reqsToNewB.every((r) => r.auth !== "Bearer tok-b-old" && r.auth !== "Bearer tok-a")).toBe(
      true,
    );

    await registry.forgetEnvironment("env-a");
    await registry.forgetEnvironment("env-b");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("failed re-pair leaves old connection intact and late HTTP auth failure from old supervisor does not poison new state", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const oldDispatch = deferred<Response>();
  const requests: RecordedRequest[] = [];
  const wsConnections: Array<{ url: string; conn: FakeConnection }> = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    wsConnections.push({ url: options.wsUrl, conn });
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", auth: authHeader(init) });

    if (url === "http://10.0.0.3:8083/api/pairing/exchange") {
      return json({
        sessionId: "sess-wrong",
        accessToken: "tok-wrong",
        environment: makeDescriptor("env-other", "Other Host", "10.0.0.3:8083"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "http://10.0.0.4:8084/api/pairing/exchange") {
      return json(
        { code: "unauthorized", message: "Invite expired", retryable: false },
        401,
      );
    }
    if (url === "http://10.0.0.2:8082/api/pairing/exchange") {
      return json({
        sessionId: "sess-a-new",
        accessToken: "tok-a-new",
        environment: makeDescriptor("env-a", "Host A New", "10.0.0.2:8082"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "http://10.0.0.1:8081/api/rpc/dispatch") {
      return oldDispatch.promise;
    }
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor("env-a", "Host A", "10.0.0.1:8081"));
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  await saveEnvironment({
    environmentId: "env-a",
    displayName: "Host A",
    routes: [manualRoute("http://10.0.0.1:8081")],
    host: "10.0.0.1",
    port: 8081,
    useTls: false,
    sessionId: "sess-a-old",
    token: "tok-a-old",
    maxRuntimeMode: "auto",
  });
  await saveLastSelection({ environmentId: "env-a", projectId: "p-a", threadId: "t-a" });

  try {
    const registry = new ClientRegistry();
    await registry.init();
    await waitFor(() => registry.getStore("env-a")?.connectionState() === "connected");
    const store = registry.getStore("env-a")!;
    const oldConn = registry.getConnection("env-a")!;

    // 1. Mismatched environmentId fails without touching the old connection.
    let mismatchCaught: unknown = null;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.3",
        port: 8083,
        useTls: false,
        code: "invite-wrong",
        deviceLabel: "Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      mismatchCaught = error;
    }
    expect(mismatchCaught instanceof EnvironmentIdentityMismatchError).toBe(true);
    expect(registry.getConnection("env-a")?.saved.host).toBe("10.0.0.1");
    expect(registry.getConnection("env-a")?.saved.token).toBe("tok-a-old");
    expect(store.connectionState()).toBe("connected");
    expect(oldConn.supervisor.isStopped).toBe(false);

    // 2. Rejected pairing invite fails without touching the old connection or sending old token.
    let inviteCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.4",
        port: 8084,
        useTls: false,
        code: "expired",
        deviceLabel: "Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch {
      inviteCaught = true;
    }
    expect(inviteCaught).toBe(true);
    expect(registry.getConnection("env-a")?.saved.host).toBe("10.0.0.1");
    expect(store.connectionState()).toBe("connected");
    expect(oldConn.supervisor.isStopped).toBe(false);
    expect(
      requests
        .filter((r) => r.url.includes("10.0.0.3") || r.url.includes("10.0.0.4"))
        .every((r) => r.auth === null),
    ).toBe(true);

    // 3. In-flight HTTP command on the old supervisor returning 401 after re-pair must not flip new connection to auth_error.
    const oldCommandPromise = oldConn.supervisor.dispatchCommand({
      commandId: "cmd-old",
      type: "projectCreate",
      projectId: "p-old",
      title: "Old",
      workspaceRoot: "/tmp/old",
    });
    // Force HTTP path by closing the old WS before resolving? Actually dispatchOverSocket will run while open;
    // fail the old WS so it falls through to oldDispatch HTTP call.
    wsConnections[0]!.conn.fail(new Error("old socket dropped"));
    await waitFor(() =>
      requests.some((r) => r.url === "http://10.0.0.1:8081/api/rpc/dispatch"),
    );

    await registry.pairAndConnect({
      host: "10.0.0.2",
      port: 8082,
      useTls: false,
      code: "invite-new",
      deviceLabel: "Desk",
      expectedEnvironmentId: "env-a",
    });
    await waitFor(() => wsConnections.length === 2 && store.connectionState() === "connected");

    // Now resolve the delayed old HTTP dispatch with 401.
    oldDispatch.resolve(
      json({ code: "unauthorized", message: "Old token revoked", retryable: false }, 401),
    );
    let oldCmdRejected = false;
    try {
      await oldCommandPromise;
    } catch {
      oldCmdRejected = true;
    }
    expect(oldCmdRejected).toBe(true);
    expect(store.connectionState()).toBe("connected");
    expect(store.lastError()).toBeNull();
    expect(registry.getConnection("env-a")?.saved.token).toBe("tok-a-new");

    // 4. Persisting failure during re-pair leaves old connection intact and allows retry.
    const originalSetItem = Storage.setItem.bind(Storage);
    Storage.setItem = async () => {
      throw new Error("disk full");
    };
    const beforeStorageFail = registry.getConnection("env-a")!;
    let saveCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 8082,
        useTls: false,
        code: "invite-save-fail",
        deviceLabel: "Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      saveCaught = true;
      expect(String(error)).toContain("disk full");
    } finally {
      Storage.setItem = originalSetItem;
    }
    expect(saveCaught).toBe(true);
    expect(registry.getConnection("env-a")).toBe(beforeStorageFail);
    expect(beforeStorageFail.supervisor.isStopped).toBe(false);
    expect(store.connectionState()).toBe("connected");

    // 5. Late HTTP refreshProviders started on old connection must not overwrite new store state.
    const oldProviders = deferred<Response>();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://10.0.0.2:8082/api/providers") return oldProviders.promise;
      if (url === "http://10.0.0.5:8085/api/pairing/exchange") {
        return json({
          sessionId: "sess-a-5",
          accessToken: "tok-a-5",
          environment: makeDescriptor("env-a", "Host A 5", "10.0.0.5:8085"),
          scopes: ["orchestration:read", "orchestration:operate"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
        });
      }
      if (url.startsWith("http://10.0.0.5:8085/api/providers")) {
        return json([
          {
            instanceId: "pi-fresh",
            driver: "pi",
            displayName: "Pi Fresh",
            enabled: true,
            status: "ready",
            capabilities: {
              supportsStreaming: true,
              supportsModelSwitchInSession: false,
              supportsSteer: false,
              supportsInterrupt: true,
              supportsApprovals: true,
              supportsUserInput: true,
              supportsCheckpoints: false,
              supportsImageInput: false,
              supportsMcp: false,
            },
            models: [],
          },
        ]);
      }
      if (url === "http://10.0.0.5:8085/api/environment") {
        return json(makeDescriptor("env-a", "Host A 5", "10.0.0.5:8085"));
      }
      return prevFetch(input, init);
    };
    const staleRefresh = registry.refreshProviders("env-a");
    await registry.pairAndConnect({
      host: "10.0.0.5",
      port: 8085,
      useTls: false,
      code: "invite-5",
      deviceLabel: "Desk",
      expectedEnvironmentId: "env-a",
    });
    await waitFor(() => store.providers()[0]?.instanceId === "pi-fresh");
    oldProviders.resolve(
      json([
        {
          instanceId: "pi-stale",
          driver: "pi",
          displayName: "Pi Stale",
          enabled: true,
          status: "ready",
          capabilities: {
            supportsStreaming: true,
            supportsModelSwitchInSession: false,
            supportsSteer: false,
            supportsInterrupt: true,
            supportsApprovals: true,
            supportsUserInput: true,
            supportsCheckpoints: false,
            supportsImageInput: false,
            supportsMcp: false,
          },
          models: [],
        },
      ]),
    );
    await staleRefresh;
    expect(store.providers()[0]?.instanceId).toBe("pi-fresh");

    await registry.forgetEnvironment("env-a");
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("supervisor refuses to send saved credentials when endpoint identity does not match or cannot be verified", async () => {
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  let wsAttempts = 0;

  RpcWebSocket.connect = async () => {
    wsAttempts += 1;
    throw new Error("should not connect");
  };

  let endpointMode: "mismatch" | "missing" = "mismatch";
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", auth: authHeader(init) });
    if (url.endsWith("/api/environment")) {
      if (endpointMode === "missing") return new Response("not found", { status: 404 });
      return json(makeDescriptor("env-impostor", "Impostor", "10.0.0.9:8080"));
    }
    return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "should-not-mint" });
  };

  try {
    const store = new EnvironmentStore("env-a");
    store.setDescriptor(makeDescriptor("env-a", "Real A", "10.0.0.1:8080"));
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-a",
      routes: [manualRoute("http://10.0.0.9:8080")],
      token: "secret-tok-a",
      store,
    });
    supervisor.start();
    await waitFor(() => store.connectionState() === "reconnecting");
    expect(store.lastError()).toContain("env-impostor");
    expect(store.descriptor()?.environmentId).toBe("env-a");
    expect(wsAttempts).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.auth === null)).toBe(true);
    expect(requests.every((r) => r.url.endsWith("/api/environment"))).toBe(true);
    await supervisor.stop();

    requests.length = 0;
    endpointMode = "missing";
    const store2 = new EnvironmentStore("env-a");
    const supervisor2 = new EnvironmentSupervisor({
      environmentId: "env-a",
      routes: [manualRoute("http://10.0.0.9:8080")],
      token: "secret-tok-a",
      store: store2,
    });
    supervisor2.start();
    await waitFor(() => store2.connectionState() === "reconnecting");
    expect(wsAttempts).toBe(0);
    expect(requests.every((r) => r.auth === null)).toBe(true);
    expect(requests.every((r) => r.url.endsWith("/api/environment"))).toBe(true);
    await supervisor2.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("stale concurrent pairing attempt cannot overwrite newer pair or resurrect forgotten environment", async () => {
  await Storage.clear();
  const originalConnect = RpcWebSocket.connect;
  const originalFetch = globalThis.fetch;
  const slowPair = deferred<Response>();
  const fastPair = deferred<Response>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "http://10.0.0.1:8081/api/pairing/exchange") return slowPair.promise;
    if (url === "http://10.0.0.2:8082/api/pairing/exchange") return fastPair.promise;
    if (url.endsWith("/api/environment")) return json(makeDescriptor("env-a", "Host A", "10.0.0.2:8082"));
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "ticket" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry();
    await registry.init();

    // Start slow older attempt first, then newer attempt that completes first.
    const slowPromise = registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "invite-slow",
      deviceLabel: "Desk",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const fastPromise = registry.pairAndConnect({
      host: "10.0.0.2",
      port: 8082,
      useTls: false,
      code: "invite-fast",
      deviceLabel: "Desk",
    });

    fastPair.resolve(
      json({
        sessionId: "sess-fast",
        accessToken: "tok-fast",
        environment: makeDescriptor("env-a", "Fast A", "10.0.0.2:8082"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      }),
    );
    await fastPromise;

    slowPair.resolve(
      json({
        sessionId: "sess-slow",
        accessToken: "tok-slow",
        environment: makeDescriptor("env-a", "Slow A", "10.0.0.1:8081"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      }),
    );
    let slowRejected = false;
    try {
      await slowPromise;
    } catch (error) {
      slowRejected = true;
      expect(String(error)).toContain("superseded");
    }
    expect(slowRejected).toBe(true);
    expect(registry.getConnection("env-a")?.saved.host).toBe("10.0.0.2");
    expect(registry.getConnection("env-a")?.saved.token).toBe("tok-fast");
    expect((await loadSavedEnvironments())[0]?.token).toBe("tok-fast");

    // A pairing attempt started before forgetEnvironment must not resurrect it.
    const resurrectPair = deferred<Response>();
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "http://10.0.0.3:8083/api/pairing/exchange") return resurrectPair.promise;
      return new Response("not found", { status: 404 });
    };
    const beforeForget = registry.pairAndConnect({
      host: "10.0.0.3",
      port: 8083,
      useTls: false,
      code: "invite-stale",
      deviceLabel: "Desk",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await registry.forgetEnvironment("env-a");
    resurrectPair.resolve(
      json({
        sessionId: "sess-resurrect",
        accessToken: "tok-resurrect",
        environment: makeDescriptor("env-a", "Zombie A", "10.0.0.3:8083"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      }),
    );
    let resurrectRejected = false;
    try {
      await beforeForget;
    } catch (error) {
      resurrectRejected = true;
      expect(String(error)).toContain("superseded");
    }
    expect(resurrectRejected).toBe(true);
    expect(registry.environments().length).toBe(0);
    expect((await loadSavedEnvironments()).length).toBe(0);
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
