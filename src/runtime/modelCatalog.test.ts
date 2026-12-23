import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import type {
  EnvironmentDescriptor,
  ModelSelection,
  ProviderCapabilities,
  ProviderInstanceDescriptor,
  ProviderModelInfo,
} from "../contracts";
import { ClientRegistry } from "./registry";

function makeCapabilities(
  overrides?: Partial<ProviderCapabilities["sessions"]>,
): ProviderCapabilities {
  return {
    sessions: {
      supportsModelSwitchInSession: true,
      supportsRuntimeModeSwitchInSession: true,
      canResumeAfterRestart: true,
      ...overrides,
    },
    turns: {
      supportsInterrupt: true,
      supportsActiveSteering: true,
      supportsQueuedMessages: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
    },
    tools: {
      emitsToolStarted: true,
      emitsToolCompleted: true,
      supportsMcpTools: true,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileChangeApproval: true,
      supportsStructuredQuestions: true,
    },
    runtimePolicyEnforcement: "native",
  };
}

function makeProvider(
  instanceId: string,
  driver: "pi" | "codex" | "antigravity",
  displayName: string,
  models: ProviderModelInfo[],
  options?: {
    enabled?: boolean;
    status?: ProviderInstanceDescriptor["status"];
    supportsModelSwitchInSession?: boolean;
  },
): ProviderInstanceDescriptor {
  return {
    instanceId,
    driver,
    displayName,
    enabled: options?.enabled ?? true,
    status: options?.status ?? { type: "ready" },
    capabilities: makeCapabilities(
      options?.supportsModelSwitchInSession !== undefined
        ? { supportsModelSwitchInSession: options.supportsModelSwitchInSession }
        : undefined,
    ),
    models,
  };
}

function makeDescriptor(
  environmentId: string,
  name: string,
  listenAddr: string,
  providers: ProviderInstanceDescriptor[] = [],
): EnvironmentDescriptor {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr,
    requiresPairing: true,
    providers,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function pairTwoEnvironments(
  registry: ClientRegistry,
  envAProviders: ProviderInstanceDescriptor[],
  envBProviders: ProviderInstanceDescriptor[],
): Promise<void> {
  await registry.pairAndConnect({
    host: "10.0.1.1",
    port: 7310,
    useTls: false,
    code: "code-a",
    deviceLabel: "Test",
  });
  await registry.pairAndConnect({
    host: "10.0.1.2",
    port: 7320,
    useTls: false,
    code: "code-b",
    deviceLabel: "Test",
  });
  const storeA = registry.getStore("env-a");
  const storeB = registry.getStore("env-b");
  expect(storeA?.providers().map((p) => p.instanceId)).toEqual(
    envAProviders.map((p) => p.instanceId),
  );
  expect(storeB?.providers().map((p) => p.instanceId)).toEqual(
    envBProviders.map((p) => p.instanceId),
  );
}

test("model catalog isolates environments and same-driver instances and syncs empty refreshes", async () => {
  await Storage.clear();
  const codex1Initial = makeProvider(
    "codex-1",
    "codex",
    "Codex Personal",
    [
      {
        id: "gpt-5",
        label: "GPT-5 Personal",
        options: [{ id: "reasoningEffort", values: ["low", "high"], default: "low" }],
      },
    ],
    { supportsModelSwitchInSession: true },
  );
  const codex2Initial = makeProvider(
    "codex-2",
    "codex",
    "Codex Work",
    [
      {
        id: "gpt-5",
        label: "GPT-5 Work",
        options: [{ id: "reasoningEffort", values: ["medium", "xhigh"], default: "medium" }],
      },
    ],
    { supportsModelSwitchInSession: false },
  );
  const envBProvider = makeProvider("codex-1", "codex", "Codex Env B", [
    {
      id: "gpt-5-mini",
      label: "GPT-5 Mini B",
      options: [{ id: "fastMode", values: [false, true], default: false }],
    },
  ]);

  let envAProvidersPayload: ProviderInstanceDescriptor[] = [codex1Initial, codex2Initial];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "http://10.0.1.1:7310/api/pairing/exchange") {
      return json({
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor("env-a", "Env A", "10.0.1.1:7310", [
          codex1Initial,
          codex2Initial,
        ]),
      });
    }
    if (url === "http://10.0.1.2:7320/api/pairing/exchange") {
      return json({
        sessionId: "sess-b",
        accessToken: "tok-b",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor("env-b", "Env B", "10.0.1.2:7320", [envBProvider]),
      });
    }
    if (url === "http://10.0.1.1:7310/api/providers" && method === "GET") {
      return json(envAProvidersPayload);
    }
    if (url === "http://10.0.1.2:7320/api/providers" && method === "GET") {
      return json([envBProvider]);
    }
    return json({ code: "not_found", message: url, retryable: false }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await pairTwoEnvironments(registry, [codex1Initial, codex2Initial], [envBProvider]);

    expect(registry.getProviderModels("env-a", "codex-1")[0]?.label).toBe("GPT-5 Personal");
    expect(registry.getProviderModels("env-a", "codex-2")[0]?.label).toBe("GPT-5 Work");
    expect(registry.getProviderModels("env-b", "codex-1")[0]?.label).toBe("GPT-5 Mini B");
    expect(registry.getProviderModels("env-b", "codex-2")).toEqual([]);

    // Refresh env-a: codex-1 loses all models (empty array) and codex-2 disappears.
    envAProvidersPayload = [
      makeProvider("codex-1", "codex", "Codex Personal", [], {
        status: { type: "unavailable", reason: "Signed out" },
      }),
    ];
    // A disconnected supervisor cannot clear the catalog from its old HTTP request.
    await registry.refreshProviders("env-a", () => false);
    expect(registry.getProviderModels("env-a", "codex-1")[0]?.label).toBe("GPT-5 Personal");
    expect(registry.getModelCatalogStatus("env-a").refreshing).toBe(false);
    await registry.refreshProviders("env-a");

    expect(registry.getProviderModels("env-a", "codex-1")).toEqual([]);
    expect(registry.getProviderModels("env-a", "codex-2")).toEqual([]);
    expect(registry.getStore("env-a")?.providers()[0]?.status).toEqual({
      type: "unavailable",
      reason: "Signed out",
    });
    // env-b remains untouched.
    expect(registry.getProviderModels("env-b", "codex-1")[0]?.label).toBe("GPT-5 Mini B");

    // Mutating returned descriptors must not mutate store state.
    const refreshedB = await registry.refreshProviders("env-b");
    refreshedB[0]!.models[0]!.label = "MUTATED";
    expect(registry.getProviderModels("env-b", "codex-1")[0]?.label).toBe("GPT-5 Mini B");
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    await registry.forgetEnvironment("env-b").catch(() => undefined);
    globalThis.fetch = originalFetch;
  }
});

test("refreshProvider validates instanceId and syncs capabilities and options", async () => {
  await Storage.clear();
  const initial = makeProvider(
    "pi-1",
    "pi",
    "Pi 1",
    [{ id: "m1", label: "M1", options: [{ id: "thinking", values: ["off", "low"], default: "off" }] }],
    { supportsModelSwitchInSession: false },
  );
  const sibling = makeProvider("pi-2", "pi", "Pi 2", [{ id: "m2", label: "M2", options: [] }]);

  let refreshMode: "mismatch" | "updated" = "mismatch";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "http://10.0.1.1:7310/api/pairing/exchange") {
      return json({
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor("env-a", "Env A", "10.0.1.1:7310", [initial, sibling]),
      });
    }
    if (url === "http://10.0.1.1:7310/api/providers/pi-1/refresh" && method === "POST") {
      if (refreshMode === "mismatch") {
        return json(makeProvider("pi-2", "pi", "Wrong Instance", [{ id: "hijack" }]));
      }
      return json(
        makeProvider(
          "pi-1",
          "pi",
          "Pi 1",
          [
            {
              id: "m1",
              label: "M1 Refreshed",
              options: [
                { id: "thinking", values: ["off", "low", "high", "max"], default: "high" },
                { id: "fastMode", values: [false, true], default: true },
              ],
            },
          ],
          { supportsModelSwitchInSession: true },
        ),
      );
    }
    if (url === "http://10.0.1.1:7310/api/providers/pi-1/models" && method === "GET") {
      return json([
        {
          id: "m1",
          label: "M1 From LoadModels",
          options: [{ id: "thinking", values: ["minimal", "xhigh"], default: "minimal" }],
        },
      ]);
    }
    return json({ code: "not_found", message: url, retryable: false }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await registry.pairAndConnect({
      host: "10.0.1.1",
      port: 7310,
      useTls: false,
      code: "code-a",
      deviceLabel: "Test",
    });

    // Mismatched instanceId must fail and leave both instances untouched.
    let mismatchCaught = false;
    try {
      await registry.refreshProvider("env-a", "pi-1");
    } catch (error) {
      mismatchCaught = error instanceof Error && error.message.includes("mismatched instance");
    }
    expect(mismatchCaught).toBe(true);
    expect(registry.getProviderModels("env-a", "pi-1")[0]?.id).toBe("m1");
    expect(registry.getProviderModels("env-a", "pi-2")[0]?.id).toBe("m2");
    expect(registry.getModelCatalogStatus("env-a", "pi-1").phase).toBe("error");

    // Retry succeeds and updates capabilities + options + clears error.
    refreshMode = "updated";
    await registry.refreshProvider("env-a", "pi-1");
    const pi1 = registry.getStore("env-a")?.providers().find((p) => p.instanceId === "pi-1");
    expect(pi1?.capabilities.sessions.supportsModelSwitchInSession).toBe(true);
    expect(pi1?.models[0]?.label).toBe("M1 Refreshed");
    expect(pi1?.models[0]?.options?.map((o) => o.id)).toEqual(["thinking", "fastMode"]);
    expect(registry.getModelCatalogStatus("env-a", "pi-1").phase).toBe("ready");
    expect(registry.getModelCatalogStatus("env-a", "pi-1").error).toBeNull();

    // loadModels keeps both providers[i].models and modelsByProvider synchronized.
    await registry.loadModels("env-a", "pi-1");
    const pi1AfterLoad = registry
      .getStore("env-a")
      ?.providers()
      .find((p) => p.instanceId === "pi-1");
    expect(pi1AfterLoad?.models[0]?.label).toBe("M1 From LoadModels");
    expect(registry.getProviderModels("env-a", "pi-1")[0]?.options?.[0]?.values).toEqual([
      "minimal",
      "xhigh",
    ]);
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    globalThis.fetch = originalFetch;
  }
});

test("stale model catalog responses and errors never overwrite newer state", async () => {
  await Storage.clear();
  const initial = makeProvider("pi", "pi", "Pi", [{ id: "m-init", label: "Initial" }]);
  const reqLoad1 = deferred<Response>();
  const reqLoad2 = deferred<Response>();
  const reqProviders1 = deferred<Response>();
  const reqProviders2 = deferred<Response>();
  const reqRefresh1 = deferred<Response>();
  const reqRefresh2 = deferred<Response>();
  let loadCalls = 0;
  let providersCalls = 0;
  let refreshCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "http://10.0.1.1:7310/api/pairing/exchange") {
      return json({
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor("env-a", "Env A", "10.0.1.1:7310", [initial]),
      });
    }
    if (url === "http://10.0.1.1:7310/api/providers/pi/models" && method === "GET") {
      loadCalls += 1;
      return loadCalls === 1 ? reqLoad1.promise : reqLoad2.promise;
    }
    if (url === "http://10.0.1.1:7310/api/providers" && method === "GET") {
      providersCalls += 1;
      return providersCalls === 1 ? reqProviders1.promise : reqProviders2.promise;
    }
    if (url === "http://10.0.1.1:7310/api/providers/pi/refresh" && method === "POST") {
      refreshCalls += 1;
      return refreshCalls === 1 ? reqRefresh1.promise : reqRefresh2.promise;
    }
    return json({ code: "not_found", message: url, retryable: false }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await registry.pairAndConnect({
      host: "10.0.1.1",
      port: 7310,
      useTls: false,
      code: "code-a",
      deviceLabel: "Test",
    });

    // 1. Stale loadModels #1 resolves after loadModels #2 -> #2 wins.
    const load1 = registry.loadModels("env-a", "pi");
    const load2 = registry.loadModels("env-a", "pi");
    expect(registry.getModelCatalogStatus("env-a", "pi").phase).toBe("loading");
    expect(registry.getModelCatalogStatus("env-a", "pi").refreshing).toBe(true);
    reqLoad2.resolve(json([{ id: "m-new", label: "New" }]));
    await load2;
    reqLoad1.resolve(json([{ id: "m-stale", label: "Stale" }]));
    await load1;
    expect(registry.getProviderModels("env-a", "pi")[0]?.id).toBe("m-new");
    expect(registry.getModelCatalogStatus("env-a", "pi").phase).toBe("ready");

    // 2. Stale refreshProviders #1 resolves after newer refreshProvider #2 -> #2's instance wins.
    const prov1 = registry.refreshProviders("env-a");
    const ref1 = registry.refreshProvider("env-a", "pi");
    reqRefresh1.resolve(
      json(
        makeProvider("pi", "pi", "Pi Newer", [{ id: "m-ref1", label: "Refreshed 1" }], {
          supportsModelSwitchInSession: false,
        }),
      ),
    );
    await ref1;
    reqProviders1.resolve(
      json([
        makeProvider("pi", "pi", "Pi Stale List", [{ id: "m-prov-stale", label: "Stale List" }], {
          supportsModelSwitchInSession: true,
        }),
      ]),
    );
    await prov1;
    const piAfterStaleList = registry
      .getStore("env-a")
      ?.providers()
      .find((p) => p.instanceId === "pi");
    expect(piAfterStaleList?.displayName).toBe("Pi Newer");
    expect(registry.getProviderModels("env-a", "pi")[0]?.id).toBe("m-ref1");

    // 3. Stale refreshProvider #2 fails AFTER newer refreshProviders #2 succeeded -> status stays ready.
    const ref2 = registry.refreshProvider("env-a", "pi");
    const prov2 = registry.refreshProviders("env-a");
    reqProviders2.resolve(
      json([
        makeProvider("pi", "pi", "Pi Authoritative", [{ id: "m-auth", label: "Authoritative" }]),
      ]),
    );
    await prov2;
    reqRefresh2.reject(new Error("stale refresh failed"));
    let ref2Rejected = false;
    try {
      await ref2;
    } catch {
      ref2Rejected = true;
    }
    expect(ref2Rejected).toBe(true);
    expect(registry.getProviderModels("env-a", "pi")[0]?.id).toBe("m-auth");
    expect(registry.getModelCatalogStatus("env-a", "pi").phase).toBe("ready");
    expect(registry.getModelCatalogStatus("env-a", "pi").error).toBeNull();
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    globalThis.fetch = originalFetch;
  }
});

test("refresh failure preserves cached models and retry recovers; recordModelUsage keeps newest selection", async () => {
  await Storage.clear();
  const initial = makeProvider("pi", "pi", "Pi", [{ id: "m-cached", label: "Cached Model" }]);
  let shouldFail = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "http://10.0.1.1:7310/api/pairing/exchange") {
      return json({
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor("env-a", "Env A", "10.0.1.1:7310", [initial]),
      });
    }
    if (url === "http://10.0.1.1:7310/api/providers" && method === "GET") {
      if (shouldFail) {
        return json({ code: "unavailable", message: "provider offline", retryable: true }, 503);
      }
      return json([makeProvider("pi", "pi", "Pi", [{ id: "m-fresh", label: "Fresh Model" }])]);
    }
    return json({ code: "not_found", message: url, retryable: false }, 404);
  };

  const registry = new ClientRegistry();
  try {
    await registry.pairAndConnect({
      host: "10.0.1.1",
      port: 7310,
      useTls: false,
      code: "code-a",
      deviceLabel: "Test",
    });

    // Failure keeps cached models visible and records error status.
    let failed = false;
    try {
      await registry.refreshModelCatalog("env-a");
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(registry.getProviderModels("env-a", "pi")[0]?.id).toBe("m-cached");
    expect(registry.getModelCatalogStatus("env-a").phase).toBe("error");
    expect(registry.getModelCatalogStatus("env-a").error).toContain("provider offline");

    // Retry succeeds and replaces cached models.
    shouldFail = false;
    await registry.refreshModelCatalog("env-a");
    expect(registry.getProviderModels("env-a", "pi")[0]?.id).toBe("m-fresh");
    expect(registry.getModelCatalogStatus("env-a").phase).toBe("ready");
    expect(registry.getModelCatalogStatus("env-a").error).toBeNull();
    expect(registry.getModelCatalogStatus("env-a").updatedAt).not.toBeNull();

    // Concurrent recordModelUsage keeps newest selection.
    const selA: ModelSelection = { instanceId: "pi", model: "m-old" };
    const selB: ModelSelection = { instanceId: "pi", model: "m-newest" };
    const p1 = registry.recordModelUsage("env-a", "proj-1", selA);
    const p2 = registry.recordModelUsage("env-a", "proj-1", selB);
    await Promise.all([p1, p2]);
    expect(registry.getPreferredModelForProject("env-a", "proj-1")?.model).toBe("m-newest");
    expect(registry.getRecentModels("env-a")[0]?.model).toBe("m-newest");

    const original: ModelSelection = {
      instanceId: "pi:a", model: "b",
      options: [{ id: "fastMode", value: false }, { id: "thinking", value: "high" }],
    };
    await registry.recordModelUsage("env-a", "proj-1", original);
    original.options![0]!.value = true;
    await registry.recordModelUsage("env-a", "proj-1", { instanceId: "pi", model: "a:b" });
    for (let i = 0; i < 9; i++) {
      await registry.recordModelUsage("env-a", "proj-1", { instanceId: "pi", model: "other" + i });
    }
    expect(registry.getRecentModels("env-a").some(entry => entry.model === "b")).toBe(false);
    const reopened = new ClientRegistry();
    await reopened.init();
    await reopened.getConnection("env-a")?.supervisor.stop();
    expect(reopened.getModelPreference("env-a", "pi:a", "b")?.options).toEqual([
      { id: "fastMode", value: false }, { id: "thinking", value: "high" },
    ]);
    expect(reopened.getModelPreference("env-a", "pi", "a:b")?.options).toBe(undefined);
    expect(reopened.getModelPreference("env-b", "pi:a", "b")).toBe(null);
    // forgetEnvironment clears catalog statuses so a re-paired env starts clean.
    await registry.forgetEnvironment("env-a");
    expect(registry.getModelPreference("env-a", "pi:a", "b")).toBe(null);
    expect(await Storage.getItem("cgear.modelPreferences.env-a")).toBe(null);
    expect(registry.getModelCatalogStatus("env-a").phase).toBe("idle");
    expect(registry.getProviderModels("env-a", "pi")).toEqual([]);
  } finally {
    await registry.forgetEnvironment("env-a").catch(() => undefined);
    globalThis.fetch = originalFetch;
  }
});
