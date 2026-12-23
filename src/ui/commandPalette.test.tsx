import { expect, open, test } from "nsh/test";

function makeEnvironment(id: string, name: string, port: number) {
  return {
    environmentId: id,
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
          { id: "alpha-default-model", label: "Alpha Default", isDefault: false, options: [] },
          { id: "beta-default-model", label: "Beta Default", isDefault: false, options: [] },
        ],
      },
    ],
  };
}

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7591/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-alpha", "Alpha", 7591),
      },
    }),
    "POST http://127.0.0.1:7592/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-b",
        accessToken: "tok-b",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-beta", "Beta", 7592),
      },
    }),
    "POST http://127.0.0.1:7593/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-c",
        accessToken: "tok-c",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-gamma", "Gamma", 7593),
      },
    }),
    "POST http://127.0.0.1:7591/api/rpc/dispatch": () => ({
      status: 200,
      body: { status: "accepted", commandId: "cmd-a", eventIds: [] },
    }),
    "POST http://127.0.0.1:7592/api/rpc/dispatch": () => ({
      status: 200,
      body: { status: "accepted", commandId: "cmd-b", eventIds: [] },
    }),
  };
}

test("CommandPalette handles submenus, A05 project models, A12 shortcuts, and focus restore", async () => {
  const app = await open("./commandPalette.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready:true"));
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");

    // Existing testIDs and A12 custom shortcut badges are present.
    expect(app.shows("id:command-palette-input")).toBe(true);
    expect(app.shows("id:command-palette-close")).toBe(true);
    expect(app.shows("id:command-palette-thread-thr-alpha-1")).toBe(true);
    expect(app.shows("id:command-palette-pinned-thr-alpha-1")).toBe(true);
    expect(app.shows("id:command-palette-project-proj-alpha")).toBe(true);
    expect(app.shows("id:command-palette-action-new-thread")).toBe(true);
    expect(app.shows("id:command-palette-action-open-settings")).toBe(true);
    expect(app.texts()).toContain("Ctrl+Shift+O");
    expect(app.texts()).toContain("Ctrl+Shift+P");

    // ArrowDown moves selection by EXACTLY 1 row (thr-alpha-1 -> thr-alpha-2, NOT thr-beta-1).
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("active:env-alpha:proj-alpha:thr-alpha-2");
    // Focus restored back to opener button on close.
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("focus:") && t !== "focus:0"));

    // Verify running thread disables delete & branch copy with clear reasons, and Backspace pops submenu cleanly.
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");
    await app.press("id:command-palette-action-thread-actions");
    await app.waitFor("id:command-palette-action-thread-delete");
    expect(app.texts()).toContain("Stop the running thread before deleting it");
    expect(app.texts()).toContain("No branch attached");
    await app.keyboard.press("backspace");
    await app.waitFor("id:command-palette-submenu-title", { state: "gone" });
    expect(app.shows("id:command-palette")).toBe(true);

    // Push "New thread in…" submenu, verify Back button pops without closing palette.
    await app.press("id:command-palette-action-new-thread-in");
    await app.waitFor("id:command-palette-submenu-title");
    await app.press("id:command-palette-back");
    await app.waitFor("id:command-palette-submenu-title", { state: "gone" });
    expect(app.shows("id:command-palette")).toBe(true);

    // Enter submenu and pick Beta Repo -> must use A05 beta-default-model!
    await app.press("id:command-palette-action-new-thread-in");
    await app.waitFor("id:command-palette-new-thread-in-proj-beta");
    await app.press("id:command-palette-new-thread-in-proj-beta");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("create:env-beta:proj-beta:beta-default-model");
  } finally {
    app.dispose();
  }
});

test("CommandPalette supports Escape back from submenu, thread actions, and delete confirmation", async () => {
  const app = await open("./commandPalette.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready:true"));
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");

    // Enter Thread actions -> Delete thread confirm -> Escape pops confirm -> Escape pops thread actions -> Escape closes.
    await app.press("id:command-palette-action-thread-actions");
    await app.waitFor("id:command-palette-action-thread-delete");
    await app.press("id:command-palette-action-thread-delete");
    await app.waitFor("id:command-palette-delete-confirm");
    await app.keyboard.press("escape");
    await app.waitFor("id:command-palette-delete-confirm", { state: "gone" });
    expect(app.shows("id:command-palette-action-thread-delete")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:command-palette-submenu-title", { state: "gone" });
    expect(app.shows("id:command-palette")).toBe(true);

    // Pin toggle (thr-alpha-1 is pinned -> shows Unpin thread).
    await app.press("id:command-palette-action-thread-actions");
    await app.waitFor("id:command-palette-action-thread-unpin");
    await app.press("id:command-palette-action-thread-unpin");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("update:env-alpha:thr-alpha-1:pinned=false");

    // Two-step delete confirmation actually deletes when confirmed.
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");
    await app.press("id:command-palette-action-thread-actions");
    await app.waitFor("id:command-palette-action-thread-delete");
    await app.press("id:command-palette-action-thread-delete");
    await app.waitFor("id:command-palette-delete-confirm");
    await app.press("id:command-palette-delete-confirm");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("delete:env-alpha:thr-alpha-1");
  } finally {
    app.dispose();
  }
});

test("CommandPalette enforces cross-env attribution, B01 jump, partial failures, and stale isolation", async () => {
  const app = await open("./commandPalette.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready:true"));
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");

    // Search returns hits from BOTH connected envs (alpha + beta) while gamma is offline.
    await app.type("id:command-palette-input", "deploy");
    await app.waitFor("id:command-palette-message-thr-alpha-1");
    await app.waitFor("id:command-palette-message-thr-beta-1");
    expect(app.texts().some((t) => t.includes("1 offline"))).toBe(true);

    // Clicking beta hit preserves owning envId, projectId, threadId, and B01 itemId!
    await app.press("id:command-palette-message-thr-beta-1");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("jump:env-beta:proj-beta:thr-beta-1:item-beta-99");

    // Partial failure: beta fails, alpha hit still renders.
    await app.press("id:a07-toggle-fail-beta");
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");
    await app.type("id:command-palette-input", "cert");
    await app.waitFor("id:command-palette-message-thr-alpha-1");
    await app.waitUntil(() => app.texts().some((t) => t.includes("1 failed")));
    expect(app.shows("id:command-palette-message-thr-beta-1")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:command-palette", { state: "gone" });

    // Stale response isolation: "old" resolves slowly after "new" -> thr-stale must never show.
    await app.press("id:a07-toggle-fail-beta");
    await app.press("id:a07-toggle-stale-race");
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");
    await app.type("id:command-palette-input", "old");
    await app.waitUntil(() => app.texts().some((t) => t.includes("search:env-alpha:old")));
    await app.clear("id:command-palette-input");
    await app.type("id:command-palette-input", "new");
    await app.waitFor("id:command-palette-message-thr-alpha-1");
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(app.shows("id:command-palette-message-thr-stale")).toBe(false);
    expect(app.texts().some((t) => t.includes("STALE RESULT"))).toBe(false);
  } finally {
    app.dispose();
  }
});

test("CommandPalette supports > actions mode, settings direct jump, and flattened theme suggestion", async () => {
  const app = await open("./commandPalette.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready:true"));
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");

    // ">" prefix filters to actions only.
    await app.type("id:command-palette-input", ">fork");
    await app.waitFor("id:command-palette-action-thread-fork");
    expect(app.shows("id:command-palette-thread-thr-alpha-1")).toBe(false);
    expect(app.shows("id:command-palette-project-proj-alpha")).toBe(false);

    // Clear and search setting -> triggers onOpenSettingsTarget.
    await app.clear("id:command-palette-input");
    await app.type("id:command-palette-input", "auto compact idle");
    await app.waitFor("id:command-palette-setting-auto-compact-idle");
    await app.press("id:command-palette-setting-auto-compact-idle");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("setting:general:auto-compact-idle:env-alpha");

    // Flattened suggestion "Change theme: Dark" updates theme directly.
    await app.press("id:a07-open-palette");
    await app.waitFor("id:command-palette");
    await app.type("id:command-palette-input", "dark");
    await app.waitFor("id:command-palette-suggestion-change-theme:theme:dark");
    await app.press("id:command-palette-suggestion-change-theme:theme:dark");
    await app.waitFor("id:command-palette", { state: "gone" });
    expect(app.texts()).toContain("theme:dark");
  } finally {
    app.dispose();
  }
});
