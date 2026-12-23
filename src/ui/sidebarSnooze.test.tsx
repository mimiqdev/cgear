import { expect, open, test } from "nsh/test";

import { safeDomToken, threadIdentityKey } from "./sidebarOrganization";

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
        models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
      },
    ],
  };
}

function makeNetwork() {
  const dispatchCalls: Array<{ envId: string; body: Record<string, unknown> }> = [];
  const envHandlers = (id: string, name: string, port: number) => ({
    [`POST http://127.0.0.1:${port}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: `sess-${id}`,
        accessToken: `tok-${id}`,
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment(id, name, port),
      },
    }),
    [`GET http://127.0.0.1:${port}/api/environment`]: () => ({
      status: 200,
      body: makeEnvironment(id, name, port),
    }),
    [`GET http://127.0.0.1:${port}/api/projects`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/threads`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/providers`]: () => ({ status: 200, body: [] }),
    [`POST http://127.0.0.1:${port}/api/rpc/dispatch`]: (req: { body?: string | null }) => {
      const parsed =
        typeof req.body === "string" && req.body.trim() !== ""
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
      dispatchCalls.push({ envId: id, body: parsed });
      return { status: 200, body: { commandId: parsed.commandId ?? "cmd", status: "accepted" } };
    },
  });

  return {
    dispatchCalls,
    handlers: {
      ...envHandlers("env-alpha", "Alpha", 7491),
      ...envHandlers("env-beta", "Beta", 7492),
    },
  };
}

const ALPHA_SHARED_DOM = safeDomToken(threadIdentityKey("env-alpha", "shared-thr"));
const ALPHA_RUN_DOM = safeDomToken(threadIdentityKey("env-alpha", "thr-run"));
const BETA_SHARED_DOM = safeDomToken(threadIdentityKey("env-beta", "shared-thr"));

test("device-local snooze isolates duplicate IDs, updates filter counts, persists across remount, and sends zero RPCs", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSnooze.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("text:Alpha Shared");
    await app.waitFor("text:Beta Shared");

    // Verify initial live filter counts inside scope popover:
    // all=4, running=1, pinned=1, snoozed=0, archived=1.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-filter-snoozed");
    expect(app.shows("id:sidebar-scope-filter-count-snoozed")).toBe(true);
    const initialTexts = app.texts();
    const initialFilterTexts = initialTexts.slice(initialTexts.indexOf("THREAD STATUS"));
    const initialSnoozedIdx = initialFilterTexts.indexOf("Snoozed");
    expect(initialSnoozedIdx >= 0).toBe(true);
    expect(initialFilterTexts[initialFilterTexts.indexOf("All") + 1]).toBe("4");
    expect(initialFilterTexts[initialFilterTexts.indexOf("Running") + 1]).toBe("1");
    expect(initialFilterTexts[initialFilterTexts.indexOf("Pinned") + 1]).toBe("1");
    expect(initialFilterTexts[initialSnoozedIdx + 1]).toBe("0");
    expect(initialFilterTexts[initialFilterTexts.indexOf("Archived") + 1]).toBe("1");

    // Enter selection mode, select ONLY Alpha Shared (not Beta Shared), open bulk Snooze dialog.
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.waitFor("id:sidebar-bulk-snooze");
    await app.press("id:sidebar-bulk-snooze");
    await app.waitFor("id:snooze-dialog");
    expect(app.texts().some((t) => t.includes("This device only"))).toBe(true);

    // Cancel via Escape keeps Alpha Shared visible and unselected change undone.
    await app.keyboard.press("Escape");
    await app.waitFor("id:snooze-dialog", { state: "gone" });
    expect(app.texts()).toContain("Alpha Shared");

    // Reopen and pick "In 1 hour" preset.
    await app.press("id:sidebar-bulk-snooze");
    await app.waitFor("id:snooze-preset-after-60");
    await app.press("id:snooze-preset-after-60");
    await app.waitFor("id:snooze-dialog", { state: "gone" });

    // Alpha Shared is hidden from normal list, Beta Shared remains visible,
    // A02 selection reconciled cleanly (deselected hidden thread), Snoozed shelf shows count 1.
    expect(app.shows(`id:thread-select-${ALPHA_SHARED_DOM}`)).toBe(false);
    expect(app.shows(`id:thread-select-${BETA_SHARED_DOM}`)).toBe(true);
    expect(app.shows("id:sidebar-snoozed-header")).toBe(true);
    expect(app.texts().some((t) => t.includes("Removed 1 from selection"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Snoozed “Alpha Shared” on this device"))).toBe(true);

    // Zero server RPC calls were emitted for local snooze.
    expect(net.dispatchCalls.length).toBe(0);

    // Check updated filter counts: all=3, pinned=0, snoozed=1.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-filter-snoozed");
    const updatedTexts = app.texts();
    const updatedFilterTexts = updatedTexts.slice(updatedTexts.indexOf("THREAD STATUS"));
    expect(updatedFilterTexts[updatedFilterTexts.indexOf("All") + 1]).toBe("3");
    expect(updatedFilterTexts[updatedFilterTexts.indexOf("Pinned") + 1]).toBe("0");
    expect(updatedFilterTexts[updatedFilterTexts.indexOf("Snoozed") + 1]).toBe("1");
    await app.keyboard.press("Escape");

    // Expand Snoozed shelf and remount -> both record and expanded state persist in NSH Storage.
    await app.press("id:sidebar-snoozed-header");
    await app.waitFor(`id:snoozed-row-${ALPHA_SHARED_DOM}`);
    await app.press("id:fixture-read-storage");
    await app.waitUntil(() =>
      app.texts().some((t) => t.startsWith("stored:") && t.includes("env-alpha")),
    );
    expect(app.texts().some((t) => t.includes('"shelfExpanded":true'))).toBe(true);

    await app.press("id:fixture-remount");
    await app.waitFor(`id:snoozed-row-${ALPHA_SHARED_DOM}`);

    // Switch to Snoozed filter and verify only Alpha Shared appears; unsnooze restores it.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-filter-snoozed");
    await app.press("id:sidebar-scope-filter-snoozed");
    await app.keyboard.press("Escape");
    await app.waitFor("text:Alpha Shared");
    expect(app.texts()).not.toContain("Beta Shared");

    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.waitFor("id:sidebar-bulk-unsnooze");
    await app.press("id:sidebar-bulk-unsnooze");
    await app.waitFor(`id:thread-select-${ALPHA_SHARED_DOM}`, { state: "gone" });
    expect(app.texts().some((t) => t.includes("Removed 1 from selection"))).toBe(true);
    expect(net.dispatchCalls.length).toBe(0);
  } finally {
    app.dispose();
  }
});

test("custom snooze dialog validates past date, invalid date, zero/negative duration with role=alert", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSnooze.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor(`id:thread-select-${ALPHA_RUN_DOM}`);
    await app.press(`id:thread-select-${ALPHA_RUN_DOM}`);
    await app.waitFor("id:sidebar-bulk-snooze");
    await app.press("id:sidebar-bulk-snooze");
    await app.waitFor("id:snooze-open-custom");
    await app.press("id:snooze-open-custom");
    await app.waitFor("id:snooze-date-input");

    // Past date rejected with role=alert.
    await app.clear("id:snooze-date-input");
    await app.type("id:snooze-date-input", "2020-01-01");
    await app.press("id:snooze-confirm");
    await app.waitFor("id:snooze-error");
    expect(app.texts().some((t) => t.includes("future"))).toBe(true);

    // Calendar rollover date rejected.
    await app.clear("id:snooze-date-input");
    await app.type("id:snooze-date-input", "2026-02-30");
    await app.press("id:snooze-confirm");
    await app.waitUntil(() => app.texts().some((t) => t.includes("valid calendar date")));

    // Switch to duration mode: 0, negative, and non-numeric rejected.
    await app.press("id:snooze-mode-duration");
    await app.waitFor("id:snooze-amount-input");
    await app.clear("id:snooze-amount-input");
    await app.type("id:snooze-amount-input", "0");
    await app.press("id:snooze-confirm");
    await app.waitFor("id:snooze-error");
    expect(app.texts().some((t) => t.includes("positive duration"))).toBe(true);

    await app.clear("id:snooze-amount-input");
    await app.type("id:snooze-amount-input", "-5");
    await app.press("id:snooze-confirm");
    await app.waitUntil(() => app.texts().some((t) => t.includes("positive duration")));

    await app.clear("id:snooze-amount-input");
    await app.type("id:snooze-amount-input", "abc");
    await app.press("id:snooze-confirm");
    await app.waitUntil(() => app.texts().some((t) => t.includes("positive duration")));

    // Valid decimal comma duration succeeds and hides Alpha Running into Snoozed shelf.
    await app.clear("id:snooze-amount-input");
    await app.type("id:snooze-amount-input", "2,5");
    await app.press("id:snooze-unit-hours");
    await app.press("id:snooze-confirm");
    await app.waitFor("id:snooze-dialog", { state: "gone" });
    await app.waitFor("id:sidebar-snoozed-header");
    expect(app.texts().some((t) => t.includes("Snoozed “Alpha Running” on this device"))).toBe(true);
    expect(net.dispatchCalls.length).toBe(0);
  } finally {
    app.dispose();
  }
});

test("short-lived snooze wakes automatically, shows Woke badge, and clears badge on open", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSnooze.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-seed-expiry");

    // Wait for automatic timer wake (~220ms) and verify thread returns with Woke badge.
    await app.waitFor("id:thread-woke-thr-run");
    expect(app.shows("id:sidebar-snoozed-header")).toBe(false);
    expect(app.texts()).toContain("Alpha Running");

    // Opening the woken thread clears the Woke badge.
    await app.press("id:thread-thr-run");
    await app.waitFor("id:thread-woke-thr-run", { state: "gone" });

    // Pruned from NSH Storage.
    await app.press("id:fixture-read-storage");
    await app.waitUntil(() =>
      app.texts().some((t) => t.startsWith("stored:") && t.includes('"entries":{}')),
    );
    expect(net.dispatchCalls.length).toBe(0);
  } finally {
    app.dispose();
  }
});
