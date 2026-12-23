import { expect, open, test } from "nsh/test";

function makeNetwork() {
  const env = {
    environmentId: "env-a12",
    name: "A12 Test Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7391",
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

  return {
    "POST http://127.0.0.1:7391/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a12",
        accessToken: "tok-a12",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: env,
      },
    }),
    "GET http://127.0.0.1:7391/api/environment": () => ({ status: 200, body: env }),
    "GET http://127.0.0.1:7391/api/projects": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7391/api/threads": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7391/api/providers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7391/api/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7391/api/threads/thr-a12-1/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7391/api/threads/thr-a12-2/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7391/api/threads/thr-a12-1/checkpoints": () => ({
      status: 200,
      body: [],
    }),
    "GET http://127.0.0.1:7391/api/threads/thr-a12-2/checkpoints": () => ({
      status: 200,
      body: [],
    }),
    "GET http://127.0.0.1:7391/api/peer/links": () => ({ status: 200, body: [] }),
    "POST http://127.0.0.1:7391/api/rpc/dispatch": () => ({
      status: 200,
      body: { ok: true, seq: 3 },
    }),
  };
}

test("KeybindingsSettings records, cancels with Escape, detects conflicts, rejects reserved keys, persists, and resets", async () => {
  const app = await open("./keybindings.fixture.tsx", {
    platform: "linux",
    width: 1280,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:keybindings-settings");
    await app.press("id:a12-clear-storage");
    await app.waitFor("id:keybinding-pill-commandPalette.toggle");

    // Recording + bare Escape cancels without leaving recording stuck.
    await app.press("id:keybinding-pill-commandPalette.toggle");
    await app.waitFor("id:keybinding-input-commandPalette.toggle");
    await app.waitUntil(() => app.texts().some((t) => t.includes("recording:true")));
    await app.keyboard.press("escape");
    await app.waitFor("id:keybinding-pill-commandPalette.toggle");
    await app.waitUntil(() => app.texts().some((t) => t.includes("recording:false")));

    // Parent Escape guard reports cancelled while recording.
    await app.press("id:keybinding-pill-commandPalette.toggle");
    await app.waitFor("id:keybinding-input-commandPalette.toggle");
    await app.press("id:a12-test-escape-cancel");
    await app.waitUntil(() => app.texts().some((t) => t.includes("escape:cancelled")));
    await app.waitFor("id:keybinding-pill-commandPalette.toggle");

    // Record custom chord for Command Palette and verify persistence across remount.
    await app.press("id:keybinding-pill-commandPalette.toggle");
    await app.waitFor("id:keybinding-input-commandPalette.toggle");
    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:keybinding-reset-commandPalette.toggle");
    await app.press("id:a12-read-storage");
    await app.waitUntil(() => app.texts().some((t) => t.includes("mod+shift+p")));

    await app.press("id:a12-remount");
    await app.waitFor("id:keybinding-reset-commandPalette.toggle");

    // Conflict detection warns on both rows when two bindings share a chord.
    await app.press("id:keybinding-pill-sidebar.toggle");
    await app.waitFor("id:keybinding-input-sidebar.toggle");
    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:keybinding-conflict-sidebar.toggle");
    await app.waitFor("id:keybinding-conflict-commandPalette.toggle");

    // Scope toggle switches between Always active and Outside inputs.
    await app.press("id:keybinding-when-sidebar.toggle");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Outside inputs")));

    // Reserved OS shortcut is rejected with an inline error.
    await app.press("id:keybinding-pill-settings.toggle");
    await app.waitFor("id:keybinding-input-settings.toggle");
    await app.keyboard.press("ctrl+q");
    await app.waitFor("id:keybindings-error");

    // Clear (unassign) and reset single rule, then reset all.
    await app.press("id:keybinding-unassign-settings.toggle");
    await app.waitFor("id:keybinding-reset-settings.toggle");
    await app.press("id:keybinding-reset-settings.toggle");
    await app.waitFor("id:keybinding-reset-settings.toggle", { state: "gone" });
    await app.press("id:keybindings-reset-all");
    await app.waitFor("id:keybinding-conflict-sidebar.toggle", { state: "gone" });

    // Corrupt storage shows warning banner and falls back safely.
    await app.press("id:a12-seed-corrupt");
    await app.waitFor("id:keybindings-warning");
  } finally {
    app.dispose();
  }
});

test("Workspace executes default and customized shortcuts and respects dialog priority", async () => {
  const app = await open("./keybindings.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:a12-clear-storage");
    await app.press("id:a12-clear-storage");
    await app.press("id:a12-mode-workspace");
    await app.waitFor("id:workspace-root");
    await app.waitUntil(() => app.texts().some((t) => t.includes("thread:thr-a12-2")));

    // Default mod+k opens and closes command palette without double-firing.
    await app.keyboard.press("mod+k");
    await app.waitFor("id:command-palette");
    await app.keyboard.press("mod+k");
    await app.waitFor("id:command-palette", { state: "gone" });

    // Default mod+, opens and closes settings dialog.
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dialog");
    // While dialog is open, mod+b must not toggle sidebar underneath.
    await app.keyboard.press("mod+b");
    expect(app.shows("id:workspace-show-sidebar")).toBe(false);
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dialog", { state: "gone" });

    // Default mod+b collapses and restores sidebar.
    await app.keyboard.press("mod+b");
    await app.waitFor("id:workspace-show-sidebar");
    await app.keyboard.press("mod+b");
    await app.waitFor("id:workspace-show-sidebar", { state: "gone" });

    // Navigation shortcuts move back and forward across history.
    await app.keyboard.press("mod+[");
    await app.waitUntil(() => app.texts().some((t) => t.includes("thread:thr-a12-1")));
    await app.keyboard.press("mod+]");
    await app.waitUntil(() => app.texts().some((t) => t.includes("thread:thr-a12-2")));
    await app.keyboard.press("alt+left");
    await app.waitUntil(() => app.texts().some((t) => t.includes("thread:thr-a12-1")));
    await app.keyboard.press("alt+right");
    await app.waitUntil(() => app.texts().some((t) => t.includes("thread:thr-a12-2")));

    // Switch to settings view, customize commandPalette.toggle to mod+shift+p, return to workspace.
    await app.press("id:a12-mode-settings");
    await app.waitFor("id:keybinding-pill-commandPalette.toggle");
    await app.press("id:keybinding-pill-commandPalette.toggle");
    await app.waitFor("id:keybinding-input-commandPalette.toggle");
    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:keybinding-reset-commandPalette.toggle");

    await app.press("id:a12-mode-workspace");
    await app.waitFor("id:workspace-root");

    // Old default mod+k no longer opens palette; custom mod+shift+p opens and closes it.
    await app.keyboard.press("mod+k");
    await app.waitFor("id:workspace-root");
    expect(app.shows("id:command-palette")).toBe(false);

    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:command-palette");
    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:command-palette", { state: "gone" });

    // While recording inside KeybindingsSettings alongside mounted Workspace,
    // pressing mod+k or mod+b is captured and does not open palette or toggle sidebar.
    await app.press("id:a12-clear-storage");
    await app.press("id:a12-mode-both");
    await app.waitFor("id:keybinding-pill-sidebar.toggle");
    await app.press("id:keybinding-pill-sidebar.toggle");
    await app.waitFor("id:keybinding-input-sidebar.toggle");
    await app.keyboard.press("mod+k");
    await app.waitFor("id:keybinding-conflict-sidebar.toggle");
    expect(app.shows("id:command-palette")).toBe(false);
    expect(app.shows("id:workspace-show-sidebar")).toBe(false);

    // Search filters visible rows cleanly and Escape clears non-empty query.
    await app.type("id:keybindings-search", "sidebar");
    await app.waitFor("id:keybinding-row-sidebar.toggle");
    expect(app.shows("id:keybinding-row-settings.toggle")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:keybinding-row-settings.toggle");
  } finally {
    app.dispose();
  }
});
