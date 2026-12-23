import { expect, open, test } from "nsh/test";

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7379/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a09",
        accessToken: "dummy-a09-token",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-a09",
          name: "A09 Test Host",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7379",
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
        },
      },
    }),
    "GET http://127.0.0.1:7379/api/environment": () => ({
      status: 200,
      body: {
        environmentId: "env-a09",
        name: "A09 Test Host",
        version: "0.1.0",
        protocolVersion: 1,
        listenAddr: "127.0.0.1:7379",
        requiresPairing: true,
        providers: [],
      },
    }),
    "GET http://127.0.0.1:7379/api/projects": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/threads": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/providers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7379/api/threads/thr-a09-a/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7379/api/threads/thr-a09-b/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "GET http://127.0.0.1:7379/api/peer/links": () => ({ status: 200, body: [] }),
    "POST http://127.0.0.1:7379/api/rpc/dispatch": () => ({
      status: 200,
      body: { ok: true, seq: 3 },
    }),
  };
}

test("bidirectional resize auto-collapses inspector narrow, restores desktop open preference, and opens overlays without losing chat", async () => {
  const app = await open("./workspaceLayout.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:a09-init-1440");
    await app.press("id:a09-init-1440");
    await app.waitFor("id:inspector-tab-changes");
    await app.waitFor("id:approval-card-req-a09-1");

    // 1440 -> 1024: inspector auto-collapses so approval and chat remain accessible.
    await app.press("id:a09-vw-1024");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    expect(app.shows("id:approval-card-req-a09-1")).toBe(true);
    expect(app.shows("id:inspector-overlay")).toBe(false);

    // 1024 -> 768 -> 390: compact hides inline sidebar and shows restore button.
    await app.press("id:a09-vw-768");
    await app.waitFor("id:workspace-show-sidebar", { state: "gone" });
    await app.press("id:a09-vw-390");
    await app.waitFor("id:workspace-show-sidebar");
    expect(app.shows("id:approval-card-req-a09-1")).toBe(true);

    // Opening mobile sidebar renders overlay drawer with dismiss backdrop.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    expect(app.shows("id:mobile-sidebar-backdrop")).toBe(true);
    await app.press("id:mobile-sidebar-backdrop");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // Opening inspector at 390px renders overlay drawer without replacing chat.
    await app.press("id:toggle-inspector");
    await app.waitFor("id:inspector-overlay");
    await app.waitFor("id:inspector-tab-changes");
    await app.press("id:inspector-close");
    await app.waitFor("id:inspector-overlay", { state: "gone" });

    // Widening back 390 -> 1024 -> 1440 restores the user's desktop inspector preference.
    await app.press("id:a09-vw-1024");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    await app.press("id:a09-vw-1440");
    await app.waitFor("id:inspector-tab-changes");
    expect(app.shows("id:inspector-overlay")).toBe(false);
    expect(app.shows("id:approval-card-req-a09-1")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("cold start at 390px keeps inspector and mobile sidebar closed, and respects desktop close preference across remount", async () => {
  const app = await open("./workspaceLayout.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:a09-init-390");
    await app.press("id:a09-init-390");
    await app.waitFor("id:workspace-show-sidebar");
    await app.waitFor("id:approval-card-req-a09-1");
    expect(app.shows("id:inspector-tab-changes")).toBe(false);
    expect(app.shows("id:mobile-sidebar-overlay")).toBe(false);

    // Move to desktop 1440 -> inspector opens automatically since desktop preference is true.
    await app.press("id:a09-vw-1440");
    await app.waitFor("id:inspector-tab-changes");

    // Seed saved built-in tabs and remount -> active tab and open tabs survive.
    await app.press("id:a09-seed-tabs");
    await app.press("id:toggle-inspector");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    await app.press("id:a09-read-storage");
    await app.waitUntil(() => app.texts().some((t) => t.includes('"rightPanelOpen":"false"')));

    // Remounting preserves closed desktop inspector preference.
    await app.press("id:a09-remount");
    await app.waitFor("id:toggle-inspector");
    expect(app.shows("id:inspector-tab-changes")).toBe(false);

    // Reopening restores the seeded built-in tabs including Peers active.
    await app.press("id:toggle-inspector");
    await app.waitFor("id:inspector-tab-peers");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.shows("id:inspector-tab-changes")).toBe(true);

    // Closing the active tab selects a sibling tab cleanly.
    await app.press("id:a09-switch-b");
    await app.waitFor("id:inspector-tab-peers");
    await app.press("id:inspector-tab-close-peers");
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    await app.press("id:a09-switch-a");
    await app.waitFor("id:inspector-tab-peers");
    await app.press("id:a09-switch-b");
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("overlay inspector promotes cleanly when widening and mobile sidebar closes on thread switch", async () => {
  const app = await open("./workspaceLayout.fixture.tsx", {
    platform: "linux",
    width: 1440,
    height: 900,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:a09-init-390");
    await app.press("id:a09-init-390");
    await app.waitFor("id:workspace-show-sidebar");

    // Open mobile sidebar overlay; switching thread dismisses it cleanly.
    await app.press("id:workspace-show-sidebar");
    await app.waitFor("id:mobile-sidebar-overlay");
    await app.press("id:a09-switch-b");
    await app.waitFor("id:mobile-sidebar-overlay", { state: "gone" });

    // Open inspector overlay at 390px and widen to 1440px -> promotes to inline.
    await app.press("id:toggle-inspector");
    await app.waitFor("id:inspector-overlay");
    await app.waitFor("id:inspector-tab-changes");
    await app.press("id:a09-vw-1440");
    await app.waitFor("id:inspector-overlay", { state: "gone" });
    expect(app.shows("id:inspector-tab-changes")).toBe(true);

    // Narrow to 390px again -> auto-collapses without leaving overlay open.
    await app.press("id:a09-vw-390");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    expect(app.shows("id:inspector-overlay")).toBe(false);
    expect(app.texts().some((t) => t.includes("int=0"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("reopen closed tab returns to its owner thread and opens a collapsed inspector", async () => {
  const app = await open("./workspaceLayout.fixture.tsx", {
    platform: "linux", width: 1440, height: 900, network: makeNetwork(),
  });
  try {
    await app.press("id:a09-init-1440");
    await app.waitFor("id:inspector-tab-changes");
    await app.press("id:right-panel-add-surface");
    await app.press("id:right-panel-add-peers");
    await app.press("id:inspector-tab-close-peers");
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    await app.press("id:a09-switch-b");
    await app.press("id:inspector-close");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    await app.keyboard.press("mod+shift+t");
    await app.waitFor("id:inspector-tab-peers");
    await app.waitFor("id:approval-card-req-a09-1");
    await app.press("id:a09-switch-b");
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    await app.keyboard.press("mod+shift+t");
    expect(app.shows("id:inspector-tab-peers")).toBe(false);
  } finally { app.dispose(); }
});
