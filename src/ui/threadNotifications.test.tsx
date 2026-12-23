import { expect, open, test } from "nsh/test";

function makeNetwork() {
  const environment = {
    environmentId: "env-alpha",
    name: "Alpha",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7491",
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
    "POST http://127.0.0.1:7491/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment,
      },
    }),
    "GET http://127.0.0.1:7491/api/environment": () => ({
      status: 200,
      body: environment,
    }),
    "GET http://127.0.0.1:7491/api/projects": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7491/api/threads": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7491/api/providers": () => ({ status: 200, body: [] }),
  };
}

test("notifications stay silent until opted in, show permission-denied hint, support 4 modes, snooze suppression, and early wake", async () => {
  const app = await open("./threadNotifications.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("text:Active Thread");

    // Default off: zero permission requests, zero audio unlocks, zero alerts.
    expect(app.texts()).toContain("reqs:0");
    expect(app.texts()).toContain("unlocks:0");
    expect(app.texts()).toContain("badge:0");
    expect(app.texts()).toContain("sys:");

    // Open popover while permission is denied -> clicking Notifications shows role=alert hint.
    await app.press("id:sidebar-toggle-notifications");
    await app.waitFor("id:notification-settings-popover");
    await app.press("id:notification-mode-notifications");
    await app.waitFor("id:notification-permission-message");
    expect(app.texts().some((t) => t.includes("Sound only is still available"))).toBe(true);
    expect(app.texts()).toContain("reqs:0");

    // Close popover, grant permission, reopen popover, select Notifications with sound -> unlocks audio and persists mode.
    await app.keyboard.press("Escape");
    await app.waitFor("id:notification-settings-popover", { state: "gone" });
    await app.press("id:fixture-perm-grant");
    await app.press("id:sidebar-toggle-notifications");
    await app.waitFor("id:notification-mode-notifications-and-sound");
    await app.press("id:notification-mode-notifications-and-sound");
    await app.waitUntil(() => app.texts().includes("unlocks:1"));
    await app.keyboard.press("Escape");
    await app.waitFor("id:notification-settings-popover", { state: "gone" });
    await app.press("id:fixture-read-stored");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes('"mode":"notifications-and-sound"')),
    );

    // Background completion fires system notification + completion sound + badge 1.
    await app.press("id:fixture-bg-complete");
    await app.waitUntil(() =>
      app.texts().includes("sys:Thread completed:Background Task:open"),
    );
    expect(app.texts()).toContain("sounds:completion");
    expect(app.texts()).toContain("badge:1");
    expect(app.shows("id:sidebar-notifications-badge")).toBe(true);

    // Snoozed thread completion is suppressed.
    await app.press("id:fixture-snoozed-complete");
    expect(app.texts()).toContain("badge:1");
    expect(app.texts()).toContain("sounds:completion");

    // Fresh error on snoozed thread wakes early and sends failed alert.
    await app.press("id:fixture-snoozed-fail");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Thread failed:Snoozed Task:open")),
    );
    expect(app.texts()).toContain("badge:2");
    expect(app.texts()).toContain("sounds:completion,input");

    // Clicking last system notification closes it, resets badge to 1, and selects that thread.
    await app.press("id:fixture-click-last-sys");
    await app.waitUntil(() => app.texts().includes("active:thr-snoozed"));
    expect(app.texts()).toContain("badge:1");
    expect(app.texts().some((t) => t.includes("Thread failed:Snoozed Task:closed"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("in-app toast shows when focused, distinguishes user-input, and opens target thread", async () => {
  const app = await open("./threadNotifications.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-perm-grant");
    await app.press("id:fixture-toggle-focus");

    // Enable in-app alerts explicitly and keep desktop notifications mode enabled.
    await app.press("id:sidebar-toggle-notifications");
    await app.waitFor("id:notification-in-app-toggle");
    await app.press("id:notification-mode-notifications");
    await app.press("id:notification-in-app-toggle");
    await app.keyboard.press("Escape");
    await app.waitFor("id:notification-settings-popover", { state: "gone" });
    await app.press("id:fixture-read-stored");
    await app.waitUntil(() => app.texts().some((t) => t.includes('"inAppEnabled":true')));

    // Emit user-input request on background thread while window is focused -> toast says "Input needed".
    await app.press("id:fixture-bg-input");
    await app.waitFor("id:notification-toast-thr-bg");
    expect(app.texts()).toContain("Input needed");
    expect(app.texts()).toContain("sys:");

    // Open thread from toast clears toast and selects thr-bg.
    await app.press("id:notification-toast-open-thr-bg");
    await app.waitFor("id:notification-toast-thr-bg", { state: "gone" });
    await app.waitUntil(() => app.texts().includes("active:thr-bg"));
  } finally {
    app.dispose();
  }
});
