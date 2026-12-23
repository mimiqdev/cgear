import { expect, open, test } from "nsh/test";

import { PROTOCOL_VERSION } from "../contracts";

const ALPHA_TOKEN = "tok-alpha-super-secret-do-not-render";
const BETA_TOKEN = "tok-beta-super-secret-do-not-render";
const PROTO_TOKEN = "tok-proto-super-secret-do-not-render";
const AUTH_TOKEN = "tok-auth-super-secret-do-not-render";

function makeProvider(instanceId = "pi", driver = "pi", displayName = "Pi", errorMsg?: string) {
  return {
    instanceId,
    driver,
    displayName,
    enabled: true,
    status: errorMsg !== undefined ? { type: "error", message: errorMsg } : { type: "ready" },
    capabilities: {
      sessions: {
        supportsModelSwitchInSession: true,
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
    },
    models: [{ id: "default", label: `${displayName} default`, isDefault: true, options: [] }],
  };
}

function makeEnvDescriptor(
  environmentId: string,
  name: string,
  port: number,
  protocolVersion: number = PROTOCOL_VERSION,
  providers = [makeProvider()],
) {
  return {
    environmentId,
    name,
    version: "0.9.1",
    protocolVersion,
    listenAddr: `127.0.0.1:${port}`,
    requiresPairing: true,
    providers,
  };
}

interface NetworkState {
  protoServerVersion: number;
  protoEnvChecks: number;
  authTicketFailures: number;
}

function makeNetwork(state: NetworkState) {
  return {
    // Pairing exchange succeeds for all 4 isolated mock environments.
    "POST http://127.0.0.1:7481/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: ALPHA_TOKEN,
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "access:read"],
        environment: makeEnvDescriptor("env-alpha", "Alpha", 7481),
      },
    }),
    "POST http://127.0.0.1:7482/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: BETA_TOKEN,
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "access:read"],
        environment: makeEnvDescriptor("env-beta", "Beta", 7482),
      },
    }),
    "POST http://127.0.0.1:7483/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-proto",
        accessToken: PROTO_TOKEN,
        maxRuntimeMode: "auto-accept-edits",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read"],
        environment: makeEnvDescriptor("env-proto", "Proto", 7483, PROTOCOL_VERSION),
      },
    }),
    "POST http://127.0.0.1:7484/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-auth",
        accessToken: AUTH_TOKEN,
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read"],
        environment: makeEnvDescriptor("env-auth", "Auth", 7484),
      },
    }),

    // /api/environment endpoints
    "GET http://127.0.0.1:7481/api/environment": () => ({
      status: 200,
      body: makeEnvDescriptor("env-alpha", "Alpha", 7481),
    }),
    "GET http://127.0.0.1:7482/api/environment": () => ({
      status: 200,
      body: makeEnvDescriptor("env-beta", "Beta", 7482),
    }),
    "GET http://127.0.0.1:7483/api/environment": () => {
      state.protoEnvChecks += 1;
      return {
        status: 200,
        body: makeEnvDescriptor("env-proto", "Proto", 7483, state.protoServerVersion),
      };
    },
    "GET http://127.0.0.1:7484/api/environment": () => ({
      status: 200,
      body: makeEnvDescriptor("env-auth", "Auth", 7484),
    }),

    // /api/providers endpoints
    "GET http://127.0.0.1:7481/api/providers": () => ({
      status: 200,
      body: {
        providers: [
          makeProvider("pi", "pi", "Pi"),
          makeProvider("codex", "codex", "Codex", `boom Bearer ${ALPHA_TOKEN}`),
        ],
      },
    }),
    "GET http://127.0.0.1:7482/api/providers": () => ({
      status: 200,
      body: { providers: [makeProvider("pi", "pi", "Pi")] },
    }),
    "GET http://127.0.0.1:7483/api/providers": () => ({
      status: 200,
      body: { providers: [makeProvider("pi", "pi", "Pi")] },
    }),
    "GET http://127.0.0.1:7484/api/providers": () => ({
      status: 401,
      body: { code: "unauthorized", message: `revoked ${AUTH_TOKEN}`, retryable: false },
    }),

    // /api/sessions endpoints
    "GET http://127.0.0.1:7481/api/sessions": () => ({
      status: 200,
      body: [
        {
          sessionId: "sess-alpha",
          label: `Desk ${ALPHA_TOKEN}`,
          scopes: ["orchestration:read", "access:read"],
          maxRuntimeMode: "full-access",
          createdAt: "2026-12-20T00:00:00Z",
          lastSeenAt: "2026-12-23T12:00:00Z",
          revokedAt: null,
        },
      ],
    }),
    "GET http://127.0.0.1:7482/api/sessions": () => ({
      status: 200,
      body: [
        {
          sessionId: "sess-beta",
          label: "Beta Laptop",
          scopes: ["orchestration:read", "access:read"],
          maxRuntimeMode: "auto",
          createdAt: "2026-12-20T00:00:00Z",
          lastSeenAt: "2026-12-23T12:00:00Z",
          revokedAt: null,
        },
      ],
    }),

    // /api/ws-ticket: fail auth env with 401, others with transient 503 so no real WS needed.
    "POST http://127.0.0.1:7484/api/ws-ticket": () => {
      state.authTicketFailures += 1;
      return {
        status: 401,
        body: { code: "session_revoked", message: `revoked ${AUTH_TOKEN}`, retryable: false },
      };
    },
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 503,
      body: { code: "unavailable", message: "offline ws", retryable: true },
    }),
  };
}

test("renders empty state with preserved settings-empty-pair button and triggers pairing", async () => {
  const state: NetworkState = { protoServerVersion: 99, protoEnvChecks: 0, authTicketFailures: 0 };
  const app = await open("./connectionDiagnostics.fixture.tsx", {
    platform: "linux",
    width: 1024,
    height: 820,
    network: makeNetwork(state),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-env-none");
    await app.waitFor("id:settings-empty-pair");
    expect(app.texts()).toContain("No active server selected");

    await app.press("id:settings-empty-pair");
    await app.waitUntil(() => app.texts().includes("pair:1"));
  } finally {
    await app.dispose();
  }
});

test("displays legacy fields, redacts secrets, checks session, and handles clipboard honestly", async () => {
  const state: NetworkState = { protoServerVersion: 99, protoEnvChecks: 0, authTicketFailures: 0 };
  const app = await open("./connectionDiagnostics.fixture.tsx", {
    platform: "linux",
    width: 1024,
    height: 920,
    network: makeNetwork(state),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    const allTexts = app.texts();
    // NSH applies CSS `uppercase` to section headers in rendered text output.
    expect(allTexts.some((t) => t.toLowerCase() === "active server diagnostics")).toBe(true);
    for (const label of [
      "Providers",
      "Projects",
      "Threads",
      "Environment ID",
      "Host : Port",
      "Connection state",
      "Protocol version",
      "Server version",
      "Provider count",
      "Project count",
      "Thread count",
      "Session max permission",
      "Expected protocol",
      "Protocol status",
      "Credential storage",
      "Supervisor state",
    ]) {
      expect(allTexts).toContain(label);
    }

    // Secret tokens never appear anywhere in rendered UI.
    expect(allTexts.some((t) => t.includes(ALPHA_TOKEN))).toBe(false);
    expect(allTexts.some((t) => t.includes(BETA_TOKEN))).toBe(false);

    // Unsupported host metrics are honestly disclaimed rather than mocked.
    expect(app.shows("id:diagnostics-unsupported-notice")).toBe(true);

    // On-demand session verification works and redacts token even from session label.
    await app.press("id:diagnostics-check-session");
    await app.waitFor("id:diagnostics-session-scopes");
    expect(app.texts().some((t) => t.includes("orchestration:read, access:read"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Desk [redacted]"))).toBe(true);
    expect(app.texts().some((t) => t.includes(ALPHA_TOKEN))).toBe(false);

    await app.press("id:diagnostics-copy");
    await app.waitFor("id:diagnostics-action-notice");
    expect(app.clipboard()).toContain("Session check:");
    expect(app.clipboard()).not.toContain(ALPHA_TOKEN);
    expect(app.clipboard()).not.toContain(BETA_TOKEN);
  } finally {
    await app.dispose();
  }
});

test("shows protocol blocked state and re-probes /api/environment on retry", async () => {
  const state: NetworkState = { protoServerVersion: 99, protoEnvChecks: 0, authTicketFailures: 0 };
  const app = await open("./connectionDiagnostics.fixture.tsx", {
    platform: "linux",
    width: 1024,
    height: 920,
    network: makeNetwork(state),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-env-proto");

    await app.waitUntil(() => app.texts().includes("Protocol blocked"));
    expect(app.shows("id:diagnostics-details")).toBe(true);
    expect(app.texts().some((t) => t.includes("Update this client"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Blocked (server newer than client)"))).toBe(true);
    expect(app.texts().some((t) => t.includes(PROTO_TOKEN))).toBe(false);
    const checksBeforeRetry = state.protoEnvChecks;

    // Server upgraded back to compatible protocol version; Retry re-probes.
    state.protoServerVersion = PROTOCOL_VERSION;
    await app.press("id:diagnostics-retry");
    await app.waitUntil(() => state.protoEnvChecks > checksBeforeRetry);
    await app.waitUntil(() => !app.texts().includes("Protocol blocked"));
    expect(app.texts().some((t) => t.includes(`Compatible (v${PROTOCOL_VERSION})`))).toBe(true);
  } finally {
    await app.dispose();
  }
});

test("auth error disables retry, redacts token, and clear credential transitions to missing credential", async () => {
  const state: NetworkState = { protoServerVersion: 99, protoEnvChecks: 0, authTicketFailures: 0 };
  const app = await open("./connectionDiagnostics.fixture.tsx", {
    platform: "linux",
    width: 1024,
    height: 920,
    network: makeNetwork(state),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-env-auth");

    await app.waitUntil(() => app.texts().includes("Auth error"));
    expect(app.shows("id:diagnostics-error-banner")).toBe(true);
    expect(app.texts().some((t) => t.includes(AUTH_TOKEN))).toBe(false);

    // Retry button is disabled and does not trigger more requests.
    const failuresBefore = state.authTicketFailures;
    await app.press("id:diagnostics-retry").catch(() => undefined);
    expect(state.authTicketFailures).toBe(failuresBefore);

    // Re-pair button opens pairing callback.
    await app.press("id:diagnostics-repair");
    await app.waitUntil(() => app.texts().includes("pair:1"));

    // Clear credential requires two-step confirm; cancel preserves state.
    await app.press("id:diagnostics-clear-credential");
    await app.waitFor("id:diagnostics-clear-credential-cancel");
    await app.press("id:diagnostics-clear-credential-cancel");
    await app.waitUntil(() => !app.shows("id:diagnostics-clear-credential-confirm"));
    expect(app.texts()).toContain("Auth error");

    // Confirming clear credential transitions cleanly to Missing credential state.
    await app.press("id:diagnostics-clear-credential");
    await app.waitFor("id:diagnostics-clear-credential-confirm");
    await app.press("id:diagnostics-clear-credential-confirm");
    await app.waitUntil(() => app.texts().includes("Missing credential"));
    expect(app.texts()).toContain("env-auth");
    expect(app.texts().some((t) => t.includes("Missing (re-pair required)"))).toBe(true);
  } finally {
    await app.dispose();
  }
});

test("switching environments clears transient state and drops stale async session failures", async () => {
  const state: NetworkState = { protoServerVersion: 99, protoEnvChecks: 0, authTicketFailures: 0 };
  const app = await open("./connectionDiagnostics.fixture.tsx", {
    platform: "linux",
    width: 1024,
    height: 920,
    network: makeNetwork(state),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Arm slow failing session check on Alpha, trigger it, then immediately switch to Beta.
    await app.press("id:fixture-arm-slow-alpha");
    await app.press("id:diagnostics-check-session");
    await app.waitUntil(() => app.texts().includes("slow:started"));

    await app.press("id:fixture-env-beta");
    await app.waitUntil(() => app.texts().includes("env-beta"));
    expect(app.shows("id:diagnostics-session-check")).toBe(false);
    expect(app.shows("id:diagnostics-session-error")).toBe(false);

    // Wait for slow Alpha failure to settle and confirm Beta is unaffected.
    await app.waitUntil(() => app.texts().includes("slow:settled"));
    expect(app.shows("id:diagnostics-session-error")).toBe(false);
    expect(app.shows("id:diagnostics-action-error")).toBe(false);
    expect(app.texts().some((t) => t.includes("alpha late session failure"))).toBe(false);
    expect(app.texts().some((t) => t.includes(ALPHA_TOKEN))).toBe(false);

    // Beta's own session check works cleanly.
    await app.press("id:diagnostics-check-session");
    await app.waitFor("id:diagnostics-session-status");
    expect(app.texts().some((t) => t.includes("Beta Laptop"))).toBe(true);
  } finally {
    await app.dispose();
  }
});
