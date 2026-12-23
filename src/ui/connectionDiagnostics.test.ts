import { expect, test } from "nsh/test";

import {
  PROTOCOL_VERSION,
  type AuthorizedSessionInfo,
  type EnvironmentDescriptor,
  type ProviderInstanceDescriptor,
} from "../contracts";
import {
  ProtocolVersionMismatchError,
  type CredentialStorageCapability,
  type SavedEnvironment,
} from "../runtime";
import {
  buildConnectionDiagnostics,
  copyDiagnosticsText,
  formatDiagnosticsReport,
  isDiagnosticScopeCurrent,
  redactDiagnosticText,
  summarizeAuthorizedSession,
  type ConnectionDiagnosticsInput,
} from "./connectionDiagnostics";

const SECRET_TOKEN = "cgear_secret_token_987654321+abc/def";

const BASE_CAPABILITY: CredentialStorageCapability = {
  available: true,
  persistent: false,
  protection: "ephemeral-memory",
  backend: "memory",
  reason: "In-memory store only.",
};

function makeSaved(overrides?: Partial<SavedEnvironment>): SavedEnvironment {
  return {
    environmentId: "env-alpha",
    displayName: "Alpha Box",
    host: "10.0.0.5",
    port: 7333,
    useTls: false,
    sessionId: "sess-alpha",
    maxRuntimeMode: "auto",
    token: SECRET_TOKEN,
    ...overrides,
  };
}

function makeProvider(overrides?: Partial<ProviderInstanceDescriptor>): ProviderInstanceDescriptor {
  return {
    instanceId: "pi",
    driver: "pi",
    displayName: "Pi",
    enabled: true,
    status: { type: "ready" },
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
    models: [],
    ...overrides,
  };
}

function makeDescriptor(overrides?: Partial<EnvironmentDescriptor>): EnvironmentDescriptor {
  return {
    environmentId: "env-alpha",
    name: "Alpha Box",
    version: "0.4.2",
    protocolVersion: PROTOCOL_VERSION,
    listenAddr: "10.0.0.5:7333",
    requiresPairing: true,
    providers: [makeProvider()],
    ...overrides,
  };
}

function makeInput(overrides?: Partial<ConnectionDiagnosticsInput>): ConnectionDiagnosticsInput {
  return {
    environmentId: "env-alpha",
    saved: makeSaved(),
    missingCredential: false,
    connectionState: "connected",
    lastError: null,
    descriptor: makeDescriptor(),
    providers: [makeProvider()],
    projectCount: 3,
    threadCount: 12,
    protocolError: null,
    isProtocolBlocked: false,
    isStopped: false,
    credentialStorageCapability: BASE_CAPABILITY,
    ...overrides,
  };
}

test("healthy connected snapshot preserves all legacy rows and hides token", () => {
  const model = buildConnectionDiagnostics(makeInput());

  expect(model.condition).toBe("connected");
  expect(model.hasIssue).toBe(false);
  expect(model.statusLabel).toBe("Connected");
  expect(model.statusTone).toBe("success");
  expect(model.canRetry).toBe(true);
  expect(model.canRefreshProviders).toBe(true);
  expect(model.canCheckSession).toBe(true);
  expect(model.canClearCredential).toBe(true);
  expect(model.shouldSuggestRePair).toBe(false);
  expect(model.hops.every((hop) => hop.result === "ok")).toBe(true);

  const rowMap = new Map(model.rows.map((row) => [row.label, row.value]));
  expect(rowMap.get("Environment ID")).toBe("env-alpha");
  expect(rowMap.get("Host : Port")).toBe("http://10.0.0.5:7333");
  expect(rowMap.get("Connection state")).toBe("Connected");
  expect(rowMap.get("Protocol version")).toBe(String(PROTOCOL_VERSION));
  expect(rowMap.get("Server version")).toBe("0.4.2");
  expect(rowMap.get("Provider count")).toBe("1");
  expect(rowMap.get("Project count")).toBe("3");
  expect(rowMap.get("Thread count")).toBe("12");
  expect(rowMap.get("Session max permission")).toBe("Auto");
  expect(rowMap.get("Expected protocol")).toBe(String(PROTOCOL_VERSION));
  expect(rowMap.get("Protocol status")).toBe(`Compatible (v${PROTOCOL_VERSION})`);
  expect(rowMap.get("Pairing required")).toBe("Yes");
  expect(rowMap.get("Session ID")).toBe("sess-alpha");
  expect(rowMap.get("Credential status")).toBe("Present (hidden)");
  expect(rowMap.get("Supervisor state")).toBe("Active");

  expect(model.reportText).not.toContain(SECRET_TOKEN);
  expect(JSON.stringify(model.rows)).not.toContain(SECRET_TOKEN);
});

test("redacts literal, URL-encoded, bearer, query, and JSON secrets", () => {
  const encoded = encodeURIComponent(SECRET_TOKEN);
  const raw =
    `fail tok=${SECRET_TOKEN} enc=${encoded} ` +
    `Authorization: Bearer abc.def.ghi ` +
    `url=http://10.0.0.5:7333/api/ws?ticket=wst_123&token=t_456&code=inv_789 ` +
    `body={"accessToken":"json_secret","nested":{"token":"inner_secret"}}`;

  const sanitized = redactDiagnosticText(raw, SECRET_TOKEN);
  expect(sanitized).not.toContain(SECRET_TOKEN);
  expect(sanitized).not.toContain(encoded);
  expect(sanitized).not.toContain("abc.def.ghi");
  expect(sanitized).not.toContain("wst_123");
  expect(sanitized).not.toContain("t_456");
  expect(sanitized).not.toContain("inv_789");
  expect(sanitized).not.toContain("json_secret");
  expect(sanitized).not.toContain("inner_secret");
  expect(sanitized).toContain("[redacted]");
});

test("protocol blocked reasons map to accurate guidance and keep retry enabled", () => {
  const cases: Array<{
    reason: "newer" | "older" | "missing" | "invalid";
    actual: number | null;
    expectedStepText: string;
    expectedStatus: string;
  }> = [
    {
      reason: "newer",
      actual: 9,
      expectedStepText: "Update this client",
      expectedStatus: "Blocked (server newer than client)",
    },
    {
      reason: "older",
      actual: 0,
      expectedStepText: "Update cgear-server",
      expectedStatus: "Blocked (server older than client)",
    },
    {
      reason: "missing",
      actual: null,
      expectedStepText: "Update cgear-server",
      expectedStatus: "Blocked (missing protocolVersion)",
    },
    {
      reason: "invalid",
      actual: null,
      expectedStepText: "valid cgear-server",
      expectedStatus: "Blocked (invalid protocolVersion)",
    },
  ];

  for (const item of cases) {
    const error = new ProtocolVersionMismatchError(
      PROTOCOL_VERSION,
      item.actual,
      item.reason,
      "Alpha Box",
    );
    const model = buildConnectionDiagnostics(
      makeInput({
        connectionState: "disconnected",
        descriptor: null,
        protocolError: error,
        isProtocolBlocked: true,
        lastError: error.message,
      }),
    );

    expect(model.condition).toBe("protocol_blocked");
    expect(model.canCheckSession).toBe(false);
    expect(model.hasIssue).toBe(true);
    expect(model.statusLabel).toBe("Protocol blocked");
    expect(model.statusTone).toBe("danger");
    expect(model.protocolStatusLabel).toBe(item.expectedStatus);
    expect(model.protocolActual).toBe(item.actual);
    expect(model.supervisorStateLabel).toBe("Blocked (protocol mismatch)");
    expect(model.canRetry).toBe(true);
    expect(model.canRefreshProviders).toBe(false);
    expect(model.hops.find((hop) => hop.id === "protocol")?.result).toBe("failed");
    expect(model.steps.some((step) => step.includes(item.expectedStepText))).toBe(true);
  }
});

test("auth error disables retry, marks credential and session hops failed, and suggests re-pair", () => {
  const model = buildConnectionDiagnostics(
    makeInput({
      connectionState: "auth_error",
      lastError: `401 Unauthorized for Bearer ${SECRET_TOKEN}`,
      descriptor: null,
    }),
  );

  expect(model.condition).toBe("auth_error");
  expect(model.statusLabel).toBe("Auth error");
  expect(model.statusTone).toBe("danger");
  expect(model.canRetry).toBe(false);
  expect(model.retryDisabledReason).toContain("re-pair");
  expect(model.canCheckSession).toBe(false);
  expect(model.canClearCredential).toBe(true);
  expect(model.shouldSuggestRePair).toBe(true);
  expect(model.lastError).not.toContain(SECRET_TOKEN);
  expect(model.lastError).toContain("[redacted]");
  expect(model.hops.find((hop) => hop.id === "credential")?.result).toBe("failed");
  expect(model.hops.find((hop) => hop.id === "session")?.result).toBe("failed");
  expect(model.reportText).not.toContain(SECRET_TOKEN);
});

test("missing credential distinguishes itself from no server selected", () => {
  const model = buildConnectionDiagnostics(
    makeInput({
      saved: null,
      missingCredential: true,
      connectionState: null,
      descriptor: null,
      providers: [],
      projectCount: 0,
      threadCount: 0,
    }),
  );

  expect(model.condition).toBe("missing_credential");
  expect(model.statusLabel).toBe("Missing credential");
  expect(model.statusTone).toBe("danger");
  expect(model.canRetry).toBe(false);
  expect(model.canCheckSession).toBe(false);
  expect(model.canClearCredential).toBe(false);
  expect(model.shouldSuggestRePair).toBe(true);
  expect(model.hops.find((hop) => hop.id === "credential")?.result).toBe("failed");
});

test("reconnecting network error marks endpoint and stream hops failed", () => {
  const model = buildConnectionDiagnostics(
    makeInput({
      connectionState: "reconnecting",
      descriptor: null,
      lastError: "fetch failed: ECONNREFUSED 10.0.0.5:7333",
    }),
  );

  expect(model.condition).toBe("reconnecting");
  expect(model.statusTone).toBe("warning");
  expect(model.canRetry).toBe(true);
  expect(model.hops.find((hop) => hop.id === "endpoint")?.result).toBe("failed");
  expect(model.hops.find((hop) => hop.id === "stream")?.result).toBe("failed");
  expect(model.steps.some((step) => step.includes("http://10.0.0.5:7333"))).toBe(true);
});

test("connected environment with provider error surfaces warning and redacts token", () => {
  const model = buildConnectionDiagnostics(
    makeInput({
      providers: [
        makeProvider({
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          status: { type: "error", message: `auth failed with ${SECRET_TOKEN}` },
        }),
      ],
    }),
  );

  expect(model.condition).toBe("provider_issue");
  expect(model.statusLabel).toBe("Connected");
  expect(model.statusTone).toBe("warning");
  expect(model.hasIssue).toBe(true);
  expect(model.providerEntries[0]?.detail).not.toContain(SECRET_TOKEN);
  expect(model.providerEntries[0]?.detail).toContain("[redacted]");
  expect(model.reportText).not.toContain(SECRET_TOKEN);
});

test("scope guard, none/unregistered states, and session summary work accurately", () => {
  expect(
    isDiagnosticScopeCurrent({ generation: 2, environmentId: "env-a" }, 2, "env-a", false),
  ).toBe(true);
  expect(
    isDiagnosticScopeCurrent({ generation: 1, environmentId: "env-a" }, 2, "env-a", false),
  ).toBe(false);
  expect(
    isDiagnosticScopeCurrent({ generation: 2, environmentId: "env-a" }, 2, "env-b", false),
  ).toBe(false);
  expect(
    isDiagnosticScopeCurrent({ generation: 2, environmentId: "env-a" }, 2, "env-a", true),
  ).toBe(false);

  expect(buildConnectionDiagnostics(makeInput({ environmentId: null })).condition).toBe("none");
  expect(
    buildConnectionDiagnostics(
      makeInput({
        environmentId: "env-ghost",
        saved: null,
        connectionState: null,
        descriptor: null,
        providers: [],
      }),
    ).condition,
  ).toBe("unregistered");

  const sessions: AuthorizedSessionInfo[] = [
    {
      sessionId: "sess-alpha",
      label: `Desk Web ${SECRET_TOKEN}`,
      scopes: ["orchestration:read", "access:read"],
      maxRuntimeMode: "auto",
      createdAt: "2026-12-20T00:00:00Z",
      lastSeenAt: "2026-12-23T00:00:00Z",
      revokedAt: null,
    },
  ];
  const found = summarizeAuthorizedSession(sessions, "sess-alpha", SECRET_TOKEN);
  expect(found?.found).toBe(true);
  expect(found?.label).toBe("Desk Web [redacted]");
  expect(found?.scopes).toEqual(["orchestration:read", "access:read"]);
  const missing = summarizeAuthorizedSession(sessions, "sess-other", SECRET_TOKEN);
  expect(missing?.found).toBe(false);

  const report = formatDiagnosticsReport(buildConnectionDiagnostics(makeInput()), found);
  expect(report).toContain("Session check:");
  expect(report).toContain("Desk Web");
  expect(report).not.toContain(SECRET_TOKEN);
});

test("diagnostic clipboard distinguishes failed, unconfirmed and successful writes", async () => {
  const failed = await copyDiagnosticsText("hello", SECRET_TOKEN, async () => "failed");
  expect(failed.ok).toBe(false);
  const pending = await copyDiagnosticsText("hello", SECRET_TOKEN, async () => "requested");
  expect(pending.requested).toBe(true);
  const rejected = await copyDiagnosticsText("hello", SECRET_TOKEN, async () => {
    throw new Error(`denied ${SECRET_TOKEN}`);
  });
  expect(rejected.ok).toBe(false);
  expect(rejected.error).not.toContain(SECRET_TOKEN);
  expect(rejected.error).toContain("[redacted]");
  let written = "";
  const ok = await copyDiagnosticsText(`report ${SECRET_TOKEN}`, SECRET_TOKEN, async value => {
    written = value;
    return "written";
  });
  expect(ok.ok).toBe(true);
  expect(written).not.toContain(SECRET_TOKEN);
  expect(written).toContain("[redacted]");
});
