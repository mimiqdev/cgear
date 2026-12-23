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

interface NetworkOptions {
  onDispatch?: (
    env: "alpha" | "beta",
    command: Record<string, unknown>,
  ) => { status: number; body: unknown } | null;
}

function defaultReceipt(command: Record<string, unknown>, seq: number) {
  return {
    status: 200,
    body: {
      commandId: String(command.commandId ?? "cmd"),
      aggregateKind: "project",
      aggregateId: String(command.projectId ?? "agg"),
      commandType: String(command.type ?? "unknown"),
      acceptedAt: "2026-12-23T00:00:00Z",
      resultSequence: seq,
      status: "accepted",
      error: null,
    },
  };
}

function makeNetwork(recorded: RecordedCommand[], options?: NetworkOptions) {
  const handleDispatch = (env: "alpha" | "beta", req: { body?: string }) => {
    const command = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    recorded.push({ env, command });
    const override = options?.onDispatch?.(env, command);
    if (override !== null && override !== undefined) return override;
    return defaultReceipt(command, recorded.length);
  };

  return {
    "POST http://127.0.0.1:7381/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-alpha", "Alpha", 7381),
      },
    }),
    "POST http://127.0.0.1:7382/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: "tok-beta",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-beta", "Beta", 7382),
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
    "GET http://127.0.0.1:*/api/mcp-servers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/sessions": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/tasks": () => ({ status: 200, body: [] }),
    "POST http://127.0.0.1:7381/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("alpha", req),
    "POST http://127.0.0.1:7382/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("beta", req),
  };
}

test("filters list, disambiguates duplicates, validates title, reverts on Escape, and saves on Enter", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./projectProfilePanel.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-all");
    await app.waitFor("id:settings-project-item-shared-proj");

    // Same-name disambiguation & Archived badge.
    expect(app.texts()).toContain("work/repo");
    expect(app.texts()).toContain("alt/repo");
    expect(app.texts()).toContain("Archived");

    // Filter projects by path.
    await app.type("id:settings-project-search", "alt");
    await app.waitUntil(() => !app.shows("id:settings-project-item-shared-proj"));
    expect(app.shows("id:settings-project-item-alpha-dup")).toBe(true);

    // Open project detail for alpha-dup.
    await app.press("id:settings-project-item-alpha-dup");
    await app.waitFor("id:settings-project-title");
    expect(app.shows("id:settings-project-same-name-hint")).toBe(true);
    expect(app.texts().some(t => t.includes("Editing “Repo” on"))).toBe(true);

    // Go back via breadcrumb to shared-proj.
    await app.press("id:settings-breadcrumb-projects");
    await app.waitFor("id:settings-project-search");
    await app.clear("id:settings-project-search");
    await app.waitFor("id:settings-project-item-shared-proj");
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-title");

    // Empty title validation shows inline alert and blocks dispatch.
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "   ");
    await app.waitFor("id:settings-project-title-error");
    expect(app.texts()).toContain("Project title cannot be empty.");
    await app.keyboard.press("Enter");
    expect(recorded.length).toBe(0);

    // Edit title, press Escape -> reverts draft and keeps SettingsDialog open.
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Draft Name");
    await app.waitFor("id:settings-project-title-revert");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:settings-project-title-revert"));
    expect(app.shows("id:settings-dialog")).toBe(true);
    expect(app.value("id:settings-project-title")).toBe("Repo");

    // Edit with surrounding spaces and submit with Enter.
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "  Renamed Repo  ");
    await app.keyboard.press("Enter");
    await app.waitFor("id:settings-project-success");
    expect(app.texts()).toContain("Renamed project to “Renamed Repo”.");
    expect(app.shows("id:settings-saved-pill")).toBe(true);

    expect(recorded.length).toBe(1);
    expect(recorded[0]!.env).toBe("alpha");
    expect(recorded[0]!.command.type).toBe("projectUpdate");
    expect(recorded[0]!.command.projectId).toBe("shared-proj");
    expect(recorded[0]!.command.title).toBe("Renamed Repo");

    // Simulate WS echo after closing and reopening -> draft matches echoed title cleanly.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-echo-rename");
    await app.press("id:fixture-open-shared");
    await app.waitFor("id:settings-project-title");
    expect(app.value("id:settings-project-title")).toBe("Renamed Repo");
    expect(app.shows("id:settings-project-title-revert")).toBe(false);
  } finally {
    await app.dispose();
  }
});

test("preserves unlisted default model, resets/updates model, and reports clipboard failures honestly", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./projectProfilePanel.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-clipboard-missing");
    await app.press("id:fixture-open-unlisted");
    await app.waitFor("id:settings-project-model-unlisted-note");

    // Clipboard unavailable must show error, not fake success.
    await app.press("id:settings-project-copy-path");
    await app.waitFor("id:settings-project-error");
    expect(app.shows("id:settings-project-success")).toBe(false);

    // Close, switch clipboard stub to working, reopen, and verify copy succeeds.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-clipboard-ok");
    await app.press("id:fixture-open-unlisted");
    await app.waitFor("id:settings-project-copy-path");

    await app.press("id:settings-project-copy-path");
    await app.waitUntil(() => app.texts().includes("copied:/srv/unlisted"));
    await app.press("id:settings-project-copy-id");
    await app.waitUntil(() => app.texts().includes("copied:alpha-unlisted"));

    // Reset unlisted default model to server default.
    await app.press("id:settings-project-default-model-reset");
    await app.waitFor("id:settings-project-success");
    expect(recorded.length).toBe(1);
    expect(recorded[0]!.command.type).toBe("projectUpdate");
    expect(recorded[0]!.command.projectId).toBe("alpha-unlisted");
    expect(recorded[0]!.command.clearDefaultModel).toBe(true);

    // Select a new default model (single provider omits provider suffix).
    await app.press("id:settings-project-default-model");
    await app.waitUntil(() => app.texts().includes("Pi fast"));
    await app.press("text:Pi fast");
    await app.waitUntil(() => recorded.length === 2);
    expect(recorded[1]!.env).toBe("alpha");
    expect(recorded[1]!.command.defaultModelSelection).toEqual({
      instanceId: "pi",
      model: "fast",
    });
  } finally {
    await app.dispose();
  }
});

test("prevents cross-environment write leakage when switching env during in-flight save and delete", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./projectProfilePanel.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-slow-save");
    await app.press("id:fixture-open-shared");
    await app.waitFor("id:settings-project-title");

    // Start slow failing rename on Alpha shared-proj (260ms).
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Alpha Slow Rename");
    await app.press("id:settings-project-save-title");
    await app.waitUntil(() => app.texts().some((t) => t.includes("alpha-save-started")));

    // Immediately switch environment to Beta via Settings' own environment dropdown.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("sel:env-beta:")));

    // Re-select Beta's shared-proj (same project ID, title, and path as Alpha!).
    await app.waitFor("id:settings-project-item-shared-proj");
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-title");
    expect(app.value("id:settings-project-title")).toBe("Repo");

    // Wait for Alpha's delayed failure to settle -> must NOT leak into Beta.
    await app.waitUntil(() => app.texts().some((t) => t.includes("alpha-save-settled")));
    await app.wait(60);
    expect(app.shows("id:settings-project-error")).toBe(false);
    expect(app.shows("id:settings-project-success")).toBe(false);
    expect(app.shows("id:settings-saved-pill")).toBe(false);

    // Beta's shared-proj remains independently editable and saves to Beta.
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Beta Name");
    await app.press("id:settings-project-save-title");
    await app.waitFor("id:settings-project-success");
    expect(recorded.length).toBe(1);
    expect(recorded[0]!.env).toBe("beta");
    expect(recorded[0]!.command.title).toBe("Beta Name");

    // Close, enable slow delete on Alpha, reopen on Alpha shared-proj.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-slow-delete");
    await app.press("id:fixture-open-shared");
    await app.waitFor("id:settings-scope-environment");
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Alpha"));
    await app.press("text:Alpha");
    await app.waitFor("id:settings-project-item-shared-proj");
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-delete");
    await app.press("id:settings-project-delete");
    await app.waitFor("id:settings-project-delete-confirm");
    await app.press("id:settings-project-delete-confirm");
    await app.waitUntil(() => app.texts().some((t) => t.includes("alpha-delete-started")));

    // Switch to Beta while Alpha's delete is in flight.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitFor("id:settings-project-item-shared-proj");
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-title");

    // Wait for Alpha's delete to finish -> must NOT hijack Beta's view or selection.
    await app.waitUntil(() => app.texts().some((t) => t.includes("alpha-delete-settled")));
    await app.wait(60);
    expect(app.shows("id:settings-project-title")).toBe(true);
    expect(app.shows("id:settings-project-success")).toBe(false);
    expect(app.texts().some((t) => t.startsWith("sel:env-beta:"))).toBe(true);
  } finally {
    await app.dispose();
  }
});

test("handles failure retries (idempotent vs fresh commandId), delete cancel/retry, missing project, and reopen reset", async () => {
  const recorded: RecordedCommand[] = [];
  let mode: "503" | "reject" | "del-500" | "ok" = "503";

  const app = await open("./projectProfilePanel.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded, {
      onDispatch: (_env, command) => {
        if (command.type === "projectUpdate" && mode === "503") {
          mode = "ok";
          return {
            status: 503,
            body: { code: "unavailable", message: "try again", retryable: true },
          };
        }
        if (command.type === "projectUpdate" && mode === "reject") {
          mode = "ok";
          return {
            status: 200,
            body: {
              commandId: String(command.commandId),
              aggregateKind: "project",
              aggregateId: String(command.projectId),
              commandType: "projectUpdate",
              acceptedAt: "2026-12-23T00:00:00Z",
              resultSequence: recorded.length,
              status: "rejected",
              error: "project locked",
            },
          };
        }
        if (command.type === "projectDelete" && mode === "del-500") {
          mode = "ok";
          return {
            status: 500,
            body: { code: "internal", message: "delete failed", retryable: true },
          };
        }
        return null;
      },
    }),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Missing initialProjectId shows explicit unavailable view.
    await app.press("id:fixture-open-missing");
    await app.waitFor("id:settings-project-unavailable");
    await app.press("id:settings-project-back-all");
    await app.waitFor("id:settings-project-item-shared-proj");

    // 503 failure keeps draft and reuses same commandId on Retry.
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-title");
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Retry Same");
    await app.press("id:settings-project-save-title");
    await app.waitFor("id:settings-project-error");
    expect(app.value("id:settings-project-title")).toBe("Retry Same");
    await app.press("text:Retry");
    await app.waitFor("id:settings-project-success");
    expect(recorded[1]!.command.commandId).toBe(recorded[0]!.command.commandId);

    // Explicit rejection mints a new commandId on Retry.
    mode = "reject";
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Retry Fresh");
    await app.press("id:settings-project-save-title");
    await app.waitFor("id:settings-project-error");
    expect(app.texts().some((t) => t.includes("project locked"))).toBe(true);
    await app.press("text:Retry");
    await app.waitFor("id:settings-project-success");
    expect(recorded[3]!.command.commandId).not.toBe(recorded[2]!.command.commandId);

    // Close & reopen clears transient error/success and unsaved draft.
    await app.clear("id:settings-project-title");
    await app.type("id:settings-project-title", "Abandoned Draft");
    await app.waitFor("id:settings-project-title-revert");
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-open-shared");
    await app.waitFor("id:settings-project-title");
    expect(app.value("id:settings-project-title")).toBe("Repo");
    expect(app.shows("id:settings-project-title-revert")).toBe(false);
    expect(app.shows("id:settings-project-success")).toBe(false);
    expect(app.shows("id:settings-project-error")).toBe(false);

    // Delete cancel does not dispatch; 500 failure retries with same commandId and clears selection.
    await app.press("id:settings-project-delete");
    await app.waitFor("id:settings-project-delete-cancel");
    await app.press("id:settings-project-delete-cancel");
    await app.waitFor("id:settings-project-delete");
    expect(recorded.length).toBe(4);

    mode = "del-500";
    await app.press("id:settings-project-delete");
    await app.waitFor("id:settings-project-delete-confirm");
    await app.press("id:settings-project-delete-confirm");
    await app.waitFor("id:settings-project-error");
    await app.press("text:Retry");
    await app.waitFor("id:settings-project-success");
    expect(recorded[5]!.command.commandId).toBe(recorded[4]!.command.commandId);
    expect(app.texts().includes("sel:env-alpha:shared-proj:thr-a1")).toBe(false);
  } finally {
    await app.dispose();
  }
});

test("folder scans are explicit, retryable, and isolated by environment", async () => {
  let calls = 0;
  const recorded: RecordedCommand[] = [];
  const folders = (name: string) => ({
    status: 200,
    body: {
      workspaceRoot: "/work/repo",
      isGitRepository: false,
      codeWorkspaceFile: null,
      folders: [{ name, path: "/work/repo/api", isGitRepository: true, hasCommits: true, source: "child" }],
    },
  });
  const app = await open("./projectProfilePanel.fixture.tsx", {
    platform: "linux", width: 1120, height: 900,
    network: {
      ...makeNetwork(recorded),
      "GET http://127.0.0.1:7381/api/projects/shared-proj/folders/scan": () =>
        ++calls === 1
          ? { status: 500, body: { code: "fs_error", message: "scan failed", retryable: true } }
          : folders("Alpha API"),
      "GET http://127.0.0.1:7382/api/projects/shared-proj/folders/scan": () => folders("Beta API"),
    },
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-shared");
    await app.waitFor("id:settings-project-scan");
    expect(calls).toBe(0);
    await app.press("id:settings-project-scan");
    await app.waitUntil(() => app.texts().includes("Retry"));
    await app.press("id:settings-project-scan");
    await app.waitUntil(() => app.texts().includes("Alpha API"));
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitFor("id:settings-project-item-shared-proj");
    await app.press("id:settings-project-item-shared-proj");
    await app.waitFor("id:settings-project-scan");
    expect(app.shows("id:settings-project-folders")).toBe(false);
    await app.press("id:settings-project-scan");
    await app.waitUntil(() => app.texts().includes("Beta API"));
    expect(app.texts().includes("Alpha API")).toBe(false);
    expect(recorded.length).toBe(0);
  } finally {
    await app.dispose();
  }
});
