import { expect, open, test } from "nsh/test";

import { safeDomToken } from "./sidebarOrganization";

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
  });

  return {
    ...envHandlers("env-alpha", "Alpha", 7381),
    ...envHandlers("env-beta", "Beta", 7382),
  };
}

test("switches between separate and repository_path grouping while isolating same-name projects and duplicate thread IDs", async () => {
  const workGroupDomId = safeDomToken("path:/srv/work/app");
  const personalGroupDomId = safeDomToken("path:/srv/personal/app");
  const app = await open("./sidebarOrganization.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-clear-prefs");
    await app.waitFor("id:environment-env-alpha");
    await app.waitFor("id:environment-env-beta");

    // In default separate mode, same-name projects inside Alpha display distinguishing suffixes.
    expect(app.texts()).toContain("work/app");
    expect(app.texts()).toContain("personal/app");

    // Switch to repository_path grouping inside the scope popover.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-grouping-repository_path");
    await app.press("id:sidebar-grouping-repository_path");
    await app.waitFor("id:sidebar-grouped-projects");

    // Close popover with Escape.
    await app.keyboard.press("Escape");

    // /srv/work/app groups Alpha + Beta (count 2); /srv/personal/app stays separate.
    expect(app.shows(`id:project-group-${workGroupDomId}`)).toBe(true);
    expect(app.shows(`id:project-group-count-${workGroupDomId}`)).toBe(true);
    expect(app.shows(`id:project-group-${personalGroupDomId}`)).toBe(true);
    expect(app.shows(`id:project-group-count-${personalGroupDomId}`)).toBe(false);
    expect(app.texts()).toContain("2");

    // Clicking Beta's thread inside the merged group selects Beta (even with identical threadId `shared-thr`).
    await app.press("text:Beta Work Chat");
    await app.waitUntil(() =>
      app.texts().includes("sel:env-beta:proj-b-work:shared-thr"),
    );

    // Collapse the work group, remount sidebar, and verify grouping + collapsed state persist.
    await app.press(`id:project-group-${workGroupDomId}`);
    await app.waitFor("text:Beta Work Chat", { state: "gone" });
    await app.press("id:fixture-remount");
    await app.waitFor("id:sidebar-grouped-projects");
    expect(app.shows("text:Beta Work Chat")).toBe(false);
    expect(app.shows("text:Personal Chat")).toBe(true);

    // Seed per-project override splitting Beta out of the shared path group.
    await app.press("id:fixture-seed-override");
    await app.waitFor("id:sidebar-grouped-projects");
    expect(app.shows(`id:project-group-count-${workGroupDomId}`)).toBe(false);
    expect(app.shows("text:Beta Work Chat")).toBe(true);
    expect(app.shows("text:Alpha Work Chat")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("manual project reordering persists across remount and respects created_at sort mode", async () => {
  const app = await open("./sidebarOrganization.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-clear-prefs");
    await app.waitFor("id:environment-env-alpha");

    // Verify recent-activity default puts Docs first (Dec 23 09:00), then work/app (Dec 22), then personal/app (Dec 21).
    const initialTexts = app.texts();
    expect(initialTexts.indexOf("docs")).toBeLessThan(initialTexts.indexOf("work/app"));
    expect(initialTexts.indexOf("work/app")).toBeLessThan(initialTexts.indexOf("personal/app"));

    // Switch to manual sort order inside the popover.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-project-sort-manual");
    await app.press("id:sidebar-project-sort-manual");
    await app.waitFor("id:sidebar-sort-manual-badge");
    await app.keyboard.press("Escape");

    // Inline manual reorder buttons are immediately operable (touch/mouse/keyboard).
    await app.waitFor("id:project-move-down-proj-a-docs");
    await app.press("id:project-move-down-proj-a-docs");
    await app.press("id:fixture-read-storage");
    expect(app.shows("id:sidebar-sort-manual-badge")).toBe(true);
    expect(app.texts().some((t) => t.includes("proj-a-work"))).toBe(true);

    await app.waitUntil(() => {
      const t = app.texts();
      return t.indexOf("work/app") >= 0 && t.indexOf("docs") > t.indexOf("work/app");
    });

    // Remount and confirm manual order persisted in storage.
    await app.press("id:fixture-remount");
    await app.waitFor("id:sidebar-sort-manual-badge");
    const afterRemount = app.texts();
    expect(afterRemount.indexOf("work/app")).toBeLessThan(afterRemount.indexOf("docs"));

    // Switch to created_at sort order and verify order updates (personal Dec 20 > work Dec 10 > docs Dec 1).
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-project-sort-created_at");
    await app.press("id:sidebar-project-sort-created_at");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => {
      const t = app.texts();
      return (
        t.indexOf("personal/app") < t.indexOf("work/app") &&
        t.indexOf("work/app") < t.indexOf("docs")
      );
    });
    await app.press("id:fixture-read-storage");
    expect(app.texts().some((t) => t.includes('"projectSortOrder":"created_at"'))).toBe(true);
  } finally {
    app.dispose();
  }
});
