import { expect, open, test } from "nsh/test";

function makeCaps(supportsModelSwitchInSession = true) {
  return {
    sessions: {
      supportsModelSwitchInSession,
      supportsRuntimeModeSwitchInSession: true,
      canResumeAfterRestart: true,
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

function makeEnvAProviders(version: "initial" | "refreshed") {
  if (version === "initial") {
    return [
      {
        instanceId: "codex:1",
        driver: "codex",
        displayName: "Codex A1",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(true),
        models: [
          {
            id: "m:alpha",
            label: "Alpha Col",
            options: [{ id: "reasoningEffort", values: ["low", "high"], default: "low" }],
          },
        ],
      },
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex A2",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(true),
        models: [
          {
            id: "1:m:alpha",
            label: "Colliding Key Model",
            options: [],
          },
        ],
      },
    ];
  }
  return [
    {
      instanceId: "codex:1",
      driver: "codex",
      displayName: "Codex A1",
      enabled: true,
      status: { type: "ready" },
      capabilities: makeCaps(false),
      models: [
        {
          id: "m:alpha",
          label: "Alpha Refreshed",
          options: [
            { id: "reasoningEffort", values: ["low", "high", "max"], default: "high" },
            { id: "fastMode", values: [false, true], default: false },
          ],
        },
      ],
    },
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex A2",
      enabled: true,
      status: { type: "ready" },
      capabilities: makeCaps(true),
      models: [
        {
          id: "1:m:alpha",
          label: "Colliding Key Model",
          options: [],
        },
      ],
    },
  ];
}

const envBProviders = [
  {
    instanceId: "pi-b",
    driver: "pi",
    displayName: "Pi Env B",
    enabled: true,
    status: { type: "ready" },
    capabilities: makeCaps(true),
    models: [{ id: "b-model", label: "Env B Model", options: [] }],
  },
];

test("ModelPicker isolates favorites/keys by env & instance, syncs refreshed options, preserves unavailable selection, and retries errors", async () => {
  let failEnvARefresh = true;
  let envARefreshCalls = 0;
  let codex1RefreshCalls = 0;

  const app = await open("./modelPicker.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: {
      "POST http://127.0.0.1:7341/api/pairing/exchange": () => ({
        status: 200,
        body: {
          sessionId: "sess-a",
          accessToken: "tok-a",
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
          scopes: ["orchestration:read", "orchestration:operate"],
          environment: {
            environmentId: "env-a",
            name: "Env A",
            version: "0.1.0",
            protocolVersion: 1,
            listenAddr: "127.0.0.1:7341",
            requiresPairing: true,
            providers: makeEnvAProviders("initial"),
          },
        },
      }),
      "POST http://127.0.0.1:7342/api/pairing/exchange": () => ({
        status: 200,
        body: {
          sessionId: "sess-b",
          accessToken: "tok-b",
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
          scopes: ["orchestration:read", "orchestration:operate"],
          environment: {
            environmentId: "env-b",
            name: "Env B",
            version: "0.1.0",
            protocolVersion: 1,
            listenAddr: "127.0.0.1:7342",
            requiresPairing: true,
            providers: envBProviders,
          },
        },
      }),
      "POST http://127.0.0.1:7341/api/ws-ticket": () => ({
        status: 401,
        body: { code: "unauthorized", message: "no ws", retryable: false },
      }),
      "POST http://127.0.0.1:7342/api/ws-ticket": () => ({
        status: 401,
        body: { code: "unauthorized", message: "no ws", retryable: false },
      }),
      "GET http://127.0.0.1:7341/api/providers": () => {
        envARefreshCalls += 1;
        if (failEnvARefresh) {
          return {
            status: 503,
            body: { code: "unavailable", message: "catalog offline", retryable: true },
          };
        }
        return { status: 200, body: makeEnvAProviders("refreshed") };
      },
      "GET http://127.0.0.1:7342/api/providers": () => ({
        status: 200,
        body: envBProviders,
      }),
      "POST http://127.0.0.1:7341/api/providers/codex%3A1/refresh": () => {
        codex1RefreshCalls += 1;
        return { status: 200, body: makeEnvAProviders("refreshed")[0] };
      },
    },
  });

  try {
    await app.waitFor("id:fixture-init");
    await app.press("id:fixture-init");
    await app.waitUntil(() => app.texts().includes("ready:env-a"));

    // Trigger label resolves strictly to codex:1/m:alpha.
    await app.waitUntil(() => app.texts().some((t) => t.includes("Alpha Col")));

    // Opening picker triggers refresh; failure shows inline error + Retry while keeping cached rows.
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-error");
    expect(envARefreshCalls).toBe(1);
    expect(app.texts().some((t) => t.includes("catalog offline"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Colliding Key Model"))).toBe(true);

    // Retry succeeds: error clears, refreshed options (max, fastMode) appear, saved unknown option preserved.
    failEnvARefresh = false;
    await app.press("id:model-picker-retry");
    await app.waitFor("id:model-picker-error", { state: "gone" });
    await app.waitUntil(() => app.texts().some((t) => t.includes("Alpha Refreshed")));
    await app.waitFor("id:model-picker-option-reasoningEffort-max");
    await app.waitFor("id:model-picker-option-fastMode");
    expect(app.texts().some((t) => t.includes("Saved: legacyFlag=keep-me"))).toBe(true);

    // Star only codex:1/m:alpha — colliding codex/1:m:alpha must NOT appear in Favorites.
    await app.press("id:model-picker-fav-codex:1-m:alpha");
    await app.press("id:model-picker-filter-favorites");
    expect(app.texts().some((t) => t.includes("Alpha Refreshed"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Colliding Key Model"))).toBe(false);

    // Filtering to codex:1 and pressing refresh calls POST /api/providers/codex%3A1/refresh.
    await app.press("id:model-picker-filter-codex:1");
    await app.press("id:model-picker-refresh");
    await app.waitUntil(() => codex1RefreshCalls === 1);

    // Close and switch to Env B: Favorites must be empty (isolated by environment).
    await app.press("id:model-picker-close");
    await app.press("id:fixture-env-b");
    await app.waitUntil(() => app.texts().includes("ready:env-b"));
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    await app.press("id:model-picker-filter-favorites");
    expect(app.texts().some((t) => t.includes("No favorite models"))).toBe(true);
    await app.press("id:model-picker-close");

    // Back to Env A with a selection removed from catalog: row stays visible with Unavailable badge.
    await app.press("id:fixture-env-a");
    await app.waitUntil(() => app.texts().includes("ready:env-a"));
    await app.press("id:fixture-removed-sel");
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    expect(app.texts().some((t) => t.includes("removed-model"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Unavailable"))).toBe(true);
  } finally {
    app.dispose();
  }
});
