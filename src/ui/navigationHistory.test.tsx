import { expect, open, test } from "nsh/test";

function makeEnvDescriptor(environmentId: string, name: string, listenAddr: string) {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr,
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
        models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
      },
    ],
  };
}

function makeNetwork() {
  const mkHost = (port: number, envId: string, name: string) => ({
    [`POST http://127.0.0.1:${port}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: `sess-${envId}`,
        accessToken: `tok-${envId}`,
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvDescriptor(envId, name, `127.0.0.1:${port}`),
      },
    }),
    [`GET http://127.0.0.1:${port}/api/environment`]: () => ({
      status: 200,
      body: makeEnvDescriptor(envId, name, `127.0.0.1:${port}`),
    }),
    [`GET http://127.0.0.1:${port}/api/projects`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/threads`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/providers`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/vcs/status`]: () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    [`GET http://127.0.0.1:${port}/api/peer/links`]: () => ({ status: 200, body: [] }),
    [`POST http://127.0.0.1:${port}/api/rpc/dispatch`]: () => ({
      status: 200,
      body: { ok: true, seq: 3 },
    }),
  });
  return {
    ...mkHost(7381, "env-nav-a", "Nav Host A"),
    ...mkHost(7382, "env-nav-b", "Nav Host B"),
    "GET http://127.0.0.1:7381/api/threads/thr-nav-a1/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7381/api/threads/thr-nav-a1/checkpoints": () => ({
      status: 200,
      body: [],
    }),
    "GET http://127.0.0.1:7381/api/threads/thr-nav-a2/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7381/api/threads/thr-nav-a2/checkpoints": () => ({
      status: 200,
      body: [],
    }),
    "GET http://127.0.0.1:7382/api/threads/thr-nav-b1/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7382/api/threads/thr-nav-b1/checkpoints": () => ({
      status: 200,
      body: [],
    }),
  };
}

test("cross-environment back/forward skips deleted thread, shows dismissible banner, and navigates with keyboard", async () => {
  const app = await open("./navigationHistory.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:nav-init-1440");
    await app.press("id:nav-init-1440");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env-nav-b:proj-nav-b:thr-nav-b1:back=true:fwd=false")),
    );

    // Delete Alpha Thread 2 in Env A while currently viewing Beta Thread 1 in Env B.
    await app.press("id:nav-delete-a2");

    // Keyboard shortcut (Alt+Left) navigates back across environments and skips deleted thr-nav-a2.
    await app.keyboard.press("alt+left");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env-nav-a:proj-nav-a:thr-nav-a1:back=true:fwd=true:skip=1")),
    );
    await app.waitFor("id:workspace-nav-skipped-banner");
    expect(app.texts().some((t) => t.includes("Skipped 1 deleted destination."))).toBe(true);

    // Dismissing the banner removes it cleanly.
    await app.press("id:workspace-nav-skipped-dismiss");
    await app.waitFor("id:workspace-nav-skipped-banner", { state: "gone" });

    // Forward button in Sidebar returns across environments to Beta Thread 1, skipping deleted thr-nav-a2.
    await app.press("id:sidebar-nav-forward");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env-nav-b:proj-nav-b:thr-nav-b1:back=true:fwd=false:skip=1")),
    );
    await app.waitFor("id:workspace-nav-skipped-banner");

    // Mod+[ navigates back again across environments and skips deleted thr-nav-a2.
    await app.keyboard.press("mod+[");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env-nav-a:proj-nav-a:thr-nav-a1:back=true:fwd=true:skip=1")),
    );

    // Mod+] goes forward again.
    await app.keyboard.press("mod+]");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env-nav-b:proj-nav-b:thr-nav-b1:back=true:fwd=false:skip=1")),
    );
  } finally {
    app.dispose();
  }
});

test("mobile sidebar drawer closes when opening a modal dialog or switching empty project/environment", async () => {
  const app = await open("./navigationHistory.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:nav-init-390");
    await app.press("id:nav-init-390");
    await app.waitFor("id:workspace-show-sidebar");

    // Open mobile sidebar and switch to empty project B2 (thread stays null) -> drawer closes.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    await app.press("id:nav-switch-b2-null");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // Open mobile sidebar again and switch to empty project A (thread stays null -> null) -> drawer closes.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    await app.press("id:nav-switch-a-null");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // While mobile sidebar is open, Escape dismisses it cleanly.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    await app.keyboard.press("escape");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // Open inspector overlay now that backdrop is gone, then Escape dismisses inspector overlay.
    await app.press("id:toggle-inspector");
    await app.waitFor("id:inspector-overlay");
    expect(app.shows("id:mobile-sidebar-overlay")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:inspector-overlay", { state: "gone" });

    // Opening Settings from inside mobile sidebar closes the drawer so it is not trapped behind the dialog.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    await app.waitFor("id:open-settings");
    await app.press("id:open-settings");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // Closing Settings leaves the workspace cleanly uncovered (no stuck drawer behind modal).
    await app.keyboard.press("escape");
    await app.waitFor("id:workspace-show-sidebar");
    expect(app.shows("id:mobile-sidebar-overlay")).toBe(false);
  } finally {
    app.dispose();
  }
});
