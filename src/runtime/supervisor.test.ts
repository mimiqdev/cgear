import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";

import { PROTOCOL_VERSION } from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import { RpcWebSocket, type RpcWebSocketHandlers } from "./rpcClient";
import { EnvironmentSupervisor, retryDelayMs, RETRY_MAX_DELAY_MS } from "./supervisor";

test("retry delay ladder is jittered and capped", () => {
  expect(retryDelayMs(0, 0)).toBe(500);
  expect(retryDelayMs(0, 1)).toBe(1000);
  expect(retryDelayMs(1, 0)).toBe(1000);
  expect(retryDelayMs(20, 1)).toBe(RETRY_MAX_DELAY_MS);
  expect(retryDelayMs(20, 0)).toBe(RETRY_MAX_DELAY_MS / 2);
  expect(typeof AbortSignal.timeout).toBe("function");
});

test("supervisor enters auth_error on 401 ticket without retrying", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ code: "unauthorized", message: "Device revoked", retryable: false }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-auth");
    store.sessionScopes.set(["access:write"]);
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-auth",
      routes: [manualRoute("http://127.0.0.1:1")],
      token: "bad-token",
      store,
    });
    supervisor.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Device revoked");
    expect(store.sessionScopes()).toEqual([]);
    expect(calls).toBe(1);
    supervisor.retryNow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(1);
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supervisor retries a transient failure then stops on auth failure", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "internal", message: "boom", retryable: true }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ code: "forbidden", message: "Revoked", retryable: false }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-retry");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-retry",
      routes: [manualRoute("http://127.0.0.1:1")],
      token: "tok",
      store,
    });
    const startedAt = performance.now();
    supervisor.start();
    expect(store.connectionState()).toBe("connecting");
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const elapsed = performance.now() - startedAt;
    expect(calls).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Revoked");
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supervisor isolates store.lastError from domain and RPC error frames", async () => {
  const originalFetch = globalThis.fetch;
  const originalConnect = RpcWebSocket.connect;
  let capturedHandlers: RpcWebSocketHandlers | undefined;
  let closeResolve: (() => void) | null = null;

  RpcWebSocket.connect = async (options) => {
    capturedHandlers = options.handlers ?? {};
    const closed = new Promise<null>((resolve) => {
      closeResolve = () => resolve(null);
    });
    return {
      isOpen: true,
      closed,
      waitUntilReady: async () => undefined,
      subscribeShell: async () => undefined,
      subscribeThread: async () => undefined,
      subscribeVcsStatus: async () => undefined,
      unsubscribeVcsStatus: async () => undefined,
      subscribeVcsBranch: async () => undefined,
      unsubscribeVcsBranch: async () => undefined,
      subscribePullRequest: async () => undefined,
      unsubscribePullRequest: async () => undefined,
      subscribeCommandOutput: async () => undefined,
      unsubscribeCommandOutput: async () => undefined,
      subscribePeerThread: async () => undefined,
      unsubscribePeerThread: async () => undefined,
      unsubscribeThread: async () => undefined,
      dispatchCommand: async () => undefined,
      terminalAttach: async () => undefined,
      terminalObserve: async () => undefined,
      terminalInput: async () => undefined,
      terminalResize: async () => undefined,
      terminalDetach: async () => undefined,
      ping: async () => undefined,
      close: async () => {
        closeResolve?.();
      },
    } as unknown as RpcWebSocket;
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/environment")) {
      return json({
        environmentId: "env-iso",
        label: "Isolated",
        platform: { os: "linux", arch: "x64" },
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        providers: [],
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return json({
        ticket: "ticket-iso",
        scopes: ["orchestration:read", "orchestration:operate"],
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/providers")) return json([]);
    return json({ error: "not found" }, 404);
  };

  try {
    const store = new EnvironmentStore("env-iso");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-iso",
      routes: [manualRoute("http://127.0.0.1:9123")],
      token: "tok-iso",
      store,
    });
    supervisor.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.connectionState()).toBe("connected");
    expect(store.lastError()).toBeNull();
    expect(capturedHandlers).toBeDefined();
    const handlers = capturedHandlers!;

    // Domain, subscription, and unmatched command errors must not pollute store.lastError.
    handlers.onError?.({
      code: "topic_no_bound_project",
      message: "Topic has no bound project.",
      retryable: false,
    });
    handlers.onError?.({
      code: "bad_request",
      message: "Invalid input payload.",
      retryable: false,
    });
    handlers.onError?.({
      code: "thread_not_found",
      message: "Thread t-missing not found.",
      retryable: false,
    });
    handlers.onError?.({
      code: "terminal_error",
      message: "Terminal exited.",
      retryable: false,
    });
    handlers.onError?.(
      {
        code: "dispatch_failed",
        message: "Stale command rejected.",
        retryable: false,
      },
      "req-unmatched",
    );
    expect(store.lastError()).toBeNull();
    expect(store.connectionState()).toBe("connected");

    // Genuine auth error still sets store.lastError and transitions to auth_error.
    handlers.onError?.({
      code: "session_revoked",
      message: "Session was revoked.",
      retryable: false,
    });
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Session was revoked.");

    await supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
