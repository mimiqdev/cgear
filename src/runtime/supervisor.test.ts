import { expect, test } from "nsh/test";

import { EnvironmentStore } from "./environmentStore";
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
      target: { host: "127.0.0.1", port: 1, useTls: false },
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
      target: { host: "127.0.0.1", port: 1, useTls: false },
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
