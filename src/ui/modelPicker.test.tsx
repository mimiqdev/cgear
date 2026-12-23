import { expect, open, test } from "nsh/test";

function makeCaps(
  supportsModelSwitchInSession = true,
  supportsRuntimeModeSwitchInSession = true,
) {
  return {
    sessions: {
      supportsModelSwitchInSession,
      supportsRuntimeModeSwitchInSession,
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

function makeEnvAProviders(version: "initial" | "refreshed" | "narrowed") {
  if (version === "initial") {
    return [
      {
        instanceId: "codex:1",
        driver: "codex",
        displayName: "Codex A1",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(true, true),
        models: [
          {
            id: "m:alpha",
            label: "Alpha Col",
            options: [{ id: "reasoningEffort", values: ["low", "high"], default: "low" }],
          },
          {
            id: "m:no-opts",
            label: "Omitted Options Model",
          },
        ],
      },
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex A2",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(true, true),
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
  if (version === "refreshed") {
    return [
      {
        instanceId: "codex:1",
        driver: "codex",
        displayName: "Codex A1",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(false, false),
        models: [
          {
            id: "m:alpha",
            label: "Alpha Refreshed",
            options: [
              { id: "reasoningEffort", values: ["low", "high", "max"], default: "high" },
              { id: "fastMode", values: [false, true], default: false },
            ],
          },
          {
            id: "m:no-opts",
            label: "Omitted Options Model",
          },
        ],
      },
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex A2",
        enabled: true,
        status: { type: "ready" },
        capabilities: makeCaps(true, true),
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
      capabilities: makeCaps(false, false),
      models: [
        {
          id: "m:alpha",
          label: "Alpha Narrowed",
          options: [
            { id: "reasoningEffort", values: ["low", "high"], default: "low" },
            { id: "fastMode", values: [false, true], default: false },
          ],
        },
        {
          id: "m:no-opts",
          label: "Omitted Options Model",
        },
      ],
    },
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex A2",
      enabled: true,
      status: { type: "ready" },
      capabilities: makeCaps(true, true),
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
    capabilities: makeCaps(true, true),
    models: [{ id: "b-model", label: "Env B Model", options: [] }],
  },
];

test("ModelPicker isolates favorites/keys by env & instance, syncs refreshed options, handles defaults/invalid options, and retries errors", async () => {
  let envARefreshMode: "fail" | "refreshed" | "narrowed" = "fail";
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
        if (envARefreshMode === "fail") {
          return {
            status: 503,
            body: { code: "unavailable", message: "catalog offline", retryable: true },
          };
        }
        return { status: 200, body: makeEnvAProviders(envARefreshMode) };
      },
      "GET http://127.0.0.1:7342/api/providers": () => ({
        status: 200,
        body: envBProviders,
      }),
      "POST http://127.0.0.1:7341/api/providers/codex%3A1/refresh": () => {
        codex1RefreshCalls += 1;
        const mode = envARefreshMode === "narrowed" ? "narrowed" : "refreshed";
        return { status: 200, body: makeEnvAProviders(mode)[0] };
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
    await app.waitFor("id:model-picker-option-default-reasoningEffort-low");

    // Retry succeeds: error clears, refreshed options (max, fastMode), default badge (high), capability notes, and saved unknown option appear.
    envARefreshMode = "refreshed";
    await app.press("id:model-picker-retry");
    await app.waitFor("id:model-picker-error", { state: "gone" });
    await app.waitUntil(() => app.texts().some((t) => t.includes("Alpha Refreshed")));
    await app.waitFor("id:model-picker-option-reasoningEffort-max");
    await app.waitFor("id:model-picker-option-default-reasoningEffort-high");
    await app.waitFor("id:model-picker-option-fastMode");
    await app.waitFor("id:model-picker-option-default-fastMode");
    await app.waitFor("id:model-picker-model-switch-note");
    await app.waitFor("id:model-picker-runtime-switch-note");
    expect(app.texts().some((t) => t.includes("Saved: legacyFlag=keep-me"))).toBe(true);

    // Edit options: select `max` and toggle `fastMode` on; callbacks receive canonical types.
    await app.press("id:model-picker-option-reasoningEffort-max");
    await app.press("id:model-picker-option-fastMode");
    await app.waitUntil(() =>
      app.texts().some((t) =>
        t.includes("codex:1|m:alpha|reasoningEffort=string:max;codex:1|m:alpha|fastMode=boolean:true"),
      ),
    );
    expect(app.texts().some((t) => t.includes("· Max"))).toBe(true);

    // Star only codex:1/m:alpha — colliding codex/1:m:alpha must NOT appear in Favorites.
    await app.press("id:model-picker-fav-codex:1-m:alpha");
    await app.press("id:model-picker-filter-favorites");
    expect(app.texts().some((t) => t.includes("Alpha Refreshed"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Colliding Key Model"))).toBe(false);

    // Filtering to codex:1 and pressing refresh after catalog narrows `reasoningEffort` marks `max` unsupported.
    envARefreshMode = "narrowed";
    await app.press("id:model-picker-filter-codex:1");
    await app.press("id:model-picker-refresh");
    await app.waitUntil(() => codex1RefreshCalls === 1);
    await app.waitUntil(() => app.texts().some((t) => t.includes("Alpha Narrowed")));
    await app.waitFor("id:model-picker-option-invalid-reasoningEffort");
    expect(app.texts().some((t) => t.includes("Saved: max (unsupported)"))).toBe(true);

    // Selecting the valid default repairs the invalid saved value and clears the warning.
    await app.press("id:model-picker-option-reasoningEffort-low");
    await app.waitFor("id:model-picker-option-invalid-reasoningEffort", { state: "gone" });
    await app.waitUntil(() => app.texts().some((t) => t.includes("· Low")));

    // Close and switch to Env B: Favorites must be empty (isolated by environment).
    await app.press("id:model-picker-close");
    await app.press("id:fixture-env-b");
    await app.waitUntil(() => app.texts().includes("ready:env-b"));
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    await app.press("id:model-picker-filter-favorites");
    expect(app.texts().some((t) => t.includes("No favorite models"))).toBe(true);
    await app.press("id:model-picker-close");

    // Back to Env A with a selection removed from catalog: row stays visible with Unavailable badge,
    // options column shows read-only notice without stale editable effort buttons, and preserves saved options.
    await app.press("id:fixture-env-a");
    await app.waitUntil(() => app.texts().includes("ready:env-a"));
    await app.press("id:fixture-removed-sel");
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    await app.waitFor("id:model-picker-model-unavailable-notice");
    expect(app.texts().some((t) => t.includes("removed-model"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Unavailable"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Saved: legacyFlag=keep-me"))).toBe(true);
    await app.waitFor("id:model-picker-effort-low", { state: "gone" });
    await app.press("id:model-picker-close");

    // Exact catalog model with omitted `options` (Rust skip_serializing_if = "Vec::is_empty")
    // must NOT leak stale legacy `effortValues` buttons.
    await app.press("id:fixture-no-opts-sel");
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    expect(app.texts().some((t) => t.includes("Saved: legacyFlag=keep-no-opts"))).toBe(true);
    await app.waitFor("id:model-picker-effort-low", { state: "gone" });
    await app.waitFor("id:model-picker-model-unavailable-notice", { state: "gone" });
    await app.press("id:model-picker-close");

    // Switching to colliding instance/model isolates options completely.
    await app.press("id:fixture-colliding-sel");
    await app.press("id:model-picker-trigger");
    await app.waitFor("id:model-picker-dialog");
    expect(app.texts().some((t) => t.includes("Saved: variant=balanced"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Saved: legacyFlag=keep-no-opts"))).toBe(false);
    await app.waitFor("id:model-picker-model-switch-note", { state: "gone" });
    await app.press("id:model-picker-close");

    // Disabled picker marks trigger disabled and keeps dialog closed.
    await app.press("id:fixture-toggle-disabled");
    let triggerError = "";
    try {
      await app.press("id:model-picker-trigger");
    } catch (err) {
      triggerError = err instanceof Error ? err.message : String(err);
    }
    expect(triggerError).toContain("disabled");
    await app.waitFor("id:model-picker-dialog", { state: "gone" });
  } finally {
    app.dispose();
  }
});
