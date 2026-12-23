import { expect, open, test } from "nsh/test";

function makeEnvironment(environmentId: string, name: string, port: number) {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${port}`,
    requiresPairing: true,
    providers: [
      {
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
        models: [
          { id: "default", label: "Pi default", isDefault: true, options: [] },
          { id: "fast", label: "Pi fast", isDefault: false, options: [] },
        ],
      },
    ],
  };
}

interface RecordedCommand {
  env: "alpha" | "beta";
  command: Record<string, unknown>;
}

function makeNetwork(
  recorded: RecordedCommand[],
  onDispatch?: (
    env: "alpha" | "beta",
    command: Record<string, unknown>,
  ) => { status: number; body: unknown } | null,
) {
  const handleDispatch = (env: "alpha" | "beta", req: { body?: string }) => {
    const command = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    recorded.push({ env, command });
    const override = onDispatch?.(env, command);
    if (override !== null && override !== undefined) return override;
    return {
      status: 200,
      body: {
        commandId: String(command.commandId ?? "cmd"),
        aggregateKind: "project",
        aggregateId: String(command.projectId ?? "agg"),
        commandType: String(command.type ?? "unknown"),
        acceptedAt: "2026-12-23T01:00:00Z",
        resultSequence: recorded.length,
        status: "accepted",
        error: null,
      },
    };
  };

  return {
    "POST http://127.0.0.1:7481/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-alpha", "Alpha", 7481),
      },
    }),
    "POST http://127.0.0.1:7482/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: "tok-beta",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-beta", "Beta", 7482),
      },
    }),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "GET http://127.0.0.1:*/api/settings": () => ({
      status: 200,
      body: {
        defaultRuntimeMode: "approval-required",
        defaultWorkspaceMode: "shared",
        autoTitleEnabled: true,
        automaticGitFetchInterval: 30_000,
        piBin: null,
        codexBin: null,
        agyBin: null,
        agyGeminiDir: null,
        customInstructions: null,
        autoCompactThresholdTokens: null,
        autoCompactIdleMinutes: null,
      },
    }),
    "GET http://127.0.0.1:*/api/environment": () => ({
      status: 200,
      body: makeEnvironment("env-alpha", "Alpha", 7481),
    }),
    "GET http://127.0.0.1:*/api/mcp-servers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/sessions": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/tasks": () => ({ status: 200, body: [] }),
    "POST http://127.0.0.1:7481/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("alpha", req),
    "POST http://127.0.0.1:7482/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("beta", req),
  };
}

test("per-setting search navigates, highlights, focuses control, handles empty state and Escape", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./settingsSearch.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-general");
    await app.waitFor("id:settings-search-input");

    // Empty search state.
    await app.type("id:settings-search-input", "zzz-nonexistent");
    await app.waitFor("id:settings-search-empty");
    expect(app.texts()).toContain("No settings found");

    // Escape clears search first without closing dialog.
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:settings-search-empty"));
    expect(app.shows("id:settings-dialog")).toBe(true);
    expect(app.value("id:settings-search-input")).toBe("");

    // Search for "binary path" -> ArrowDown selects Codex -> Enter jumps to Providers and highlights/focuses row.
    await app.type("id:settings-search-input", "binary path");
    await app.waitFor("id:settings-search-results");
    expect(app.shows("id:settings-search-result-path-pi")).toBe(true);
    expect(app.shows("id:settings-search-result-path-codex")).toBe(true);
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("Enter");
    await app.waitFor("id:settings-path-codex");
    expect(app.texts().includes("Providers")).toBe(true);

    // Search for "custom instructions" -> click result -> jumps back to General.
    await app.clear("id:settings-search-input");
    await app.type("id:settings-search-input", "custom instructions");
    await app.waitFor("id:settings-search-result-custom-instructions");
    await app.press("id:settings-search-result-custom-instructions");
    await app.waitFor("id:settings-custom-instructions");

    // Search for "inherit model" -> click result -> focuses inheritance toggle so Enter expands it.
    await app.clear("id:settings-search-input");
    await app.type("id:settings-search-input", "inherit model");
    await app.waitFor("id:settings-search-result-project-default-model");
    await app.press("id:settings-search-result-project-default-model");
    await app.waitFor("id:settings-inheritance-toggle-default-model");
    await app.wait(60);
    await app.keyboard.press("Enter");
    await app.waitFor("id:settings-inheritance-panel-default-model");

    // Search for "protocol version" -> jumps to Diagnostics anchor without altering content.
    await app.clear("id:settings-search-input");
    await app.type("id:settings-search-input", "protocol version");
    await app.waitFor("id:settings-search-result-server-diagnostics");
    await app.press("id:settings-search-result-server-diagnostics");
    await app.waitFor("id:settings-target-server-diagnostics");
    expect(app.texts()).toContain("ACTIVE SERVER DIAGNOSTICS");
    expect(app.texts()).toContain("Protocol version");

    // Clear button restores grouped nav; Escape then closes dialog.
    await app.press("id:settings-search-clear");
    await app.waitFor("id:settings-nav-general");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
  } finally {
    app.dispose();
  }
});

test("distinguishes device, environment, and project default model inheritance with reset and retry", async () => {
  const recorded: RecordedCommand[] = [];
  let failOnce = true;

  const app = await open("./settingsSearch.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(recorded, (_env, command) => {
      if (command.type === "projectUpdate" && failOnce) {
        failOnce = false;
        return {
          status: 503,
          body: { code: "unavailable", message: "try again", retryable: true },
        };
      }
      return null;
    }),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Environment scope: shows banner, 2 overrides (active + archived), expand & open in Projects.
    await app.press("id:fixture-open-general");
    await app.waitFor("id:settings-scope-banner");
    expect(app.texts().some((t) => t.includes("All projects on Alpha"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Theme is saved locally on this device"))).toBe(true);
    expect(app.texts()).toContain("2 overrides");

    await app.press("id:settings-inheritance-toggle-default-model");
    await app.waitFor("id:settings-inheritance-panel-default-model");
    expect(app.shows("id:settings-override-row-proj-override")).toBe(true);
    expect(app.shows("id:settings-override-row-proj-archived")).toBe(true);
    expect(app.texts()).toContain("No env-wide override");
    expect(app.texts()).toContain("Archived");

    // Clicking Open switches to A05 ProjectProfilePanel for that exact project.
    await app.press("id:settings-override-open-proj-override");
    await app.waitFor("id:settings-project-title");
    expect(app.value("id:settings-project-title")).toBe("Override Repo");

    // Close and open directly in Inherit Repo project scope.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-open-inherit");
    await app.waitFor("id:settings-scope-banner");
    expect(app.texts().some((t) => t.includes("Viewing “Inherit Repo” on Alpha"))).toBe(true);
    expect(app.texts()).toContain("Inherited");
    expect(app.shows("id:settings-project-model-reset")).toBe(false);

    // Close and open Override Repo project scope -> expand Sources -> Reset fails 503 -> Retry succeeds reusing commandId.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-open-override");
    await app.waitFor("id:settings-project-model-reset");
    expect(app.texts()).toContain("Overridden");

    await app.press("id:settings-inheritance-toggle-default-model");
    await app.waitFor("id:settings-inheritance-panel-default-model");
    expect(app.texts()).toContain("Project (Override Repo)");
    expect(app.texts()).toContain("Pi fast");

    await app.press("id:settings-project-model-reset");
    await app.waitFor("text:Retry");
    expect(recorded.length).toBe(1);
    expect(recorded[0]!.command.clearDefaultModel).toBe(true);

    await app.press("text:Retry");
    await app.waitUntil(() => app.texts().includes("Inherited"));
    expect(recorded.length).toBe(2);
    expect(recorded[1]!.command.commandId).toBe(recorded[0]!.command.commandId);
    expect(app.shows("id:settings-project-model-reset")).toBe(false);

    // Scope banner quick action switches back to All projects.
    await app.press("id:settings-scope-clear-project");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("All projects on Alpha")),
    );
    expect(app.texts()).toContain("1 override");
  } finally {
    app.dispose();
  }
});

test("blocks late default-model reset error from leaking across environment switch", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./settingsSearch.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-slow-reset");
    await app.press("id:fixture-open-override");
    await app.waitFor("id:settings-project-model-reset");

    await app.press("id:settings-project-model-reset");
    await app.waitUntil(() => app.texts().includes("alpha-reset-started"));

    // Switch to Beta while Alpha reset is still in flight.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitUntil(() => app.texts().includes("env:env-beta"));

    await app.waitUntil(() => app.texts().includes("alpha-reset-settled"));
    await app.wait(60);
    expect(app.texts().some((t) => t.includes("delayed alpha reset failure"))).toBe(false);
    expect(app.shows("id:settings-saved-pill")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("Git fetch interval uses seconds in the form and milliseconds on the wire", async () => {
  const writes: number[] = [];
  const app = await open("./settingsSearch.fixture.tsx", {
    platform: "linux", width: 1180, height: 760,
    network: {
      ...makeNetwork([]),
      "PUT http://127.0.0.1:7481/api/settings": (req: { body?: string }) => {
        const body = JSON.parse(req.body ?? "{}") as { automaticGitFetchInterval: number };
        writes.push(body.automaticGitFetchInterval);
        if (writes.length === 4) return { status: 403, body: { message: "Denied" } };
        return { status: 200, body };
      },
    },
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-general");
    await app.waitFor("id:settings-search-input");
    await app.type("id:settings-search-input", "git fetch");
    await app.press("id:settings-search-result-git-fetch-interval");
    const input = "id:settings-fetch-seconds";
    await app.waitUntil(() => app.value(input) === "30");
    await app.press("id:settings-fetch-decrease");
    await app.waitUntil(() => writes.length === 1);
    expect(app.value(input)).toBe("25");
    await app.clear(input);
    await app.type(input, "0");
    await app.keyboard.press("Enter");
    await app.waitUntil(() => writes.length === 2);
    await app.press("id:settings-fetch-increase");
    await app.waitUntil(() => writes.length === 3);
    await app.clear(input);
    await app.type(input, "invalid");
    await app.keyboard.press("Enter");
    await app.waitUntil(() => app.value(input) === "5");
    await app.press("id:settings-fetch-increase");
    await app.waitUntil(() => writes.length === 4 && app.value(input) === "5");
    expect(writes).toEqual([25000, 0, 5000, 10000]);
  } finally {
    app.dispose();
  }
});
