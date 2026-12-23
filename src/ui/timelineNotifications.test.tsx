import { expect, open, test } from "nsh/test";

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7363/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-tn",
        accessToken: "tok-tn",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-tn",
          name: "Timeline Notifications Lab",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7363",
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
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
  };
}

test("separates delegated returns into compact grouped notifications and preserves bubbles, failures, cancellations, questions, and header lineage", async () => {
  const app = await open("./timelineNotifications.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:tn-init");
    await app.press("id:tn-init");
    await app.waitUntil(() => app.texts().includes("status:ready"));
    await app.waitFor("id:timeline-delegation-group-n1");

    // Human messages remain right-side user bubbles with quote actions.
    await app.waitFor("id:timeline-user-message-u1");
    expect(app.shows("id:quote-user-u1")).toBe(true);
    await app.waitFor("id:timeline-user-message-u2");
    expect(app.shows("id:quote-user-u2")).toBe(true);

    // Delegated returns are not user bubbles, and default to single-line compact rows.
    expect(app.shows("id:timeline-user-message-n1")).toBe(false);
    expect(app.shows("id:quote-user-n1")).toBe(false);
    expect(app.shows("id:timeline-delegation-notification-n1")).toBe(true);
    expect(app.shows("id:timeline-delegation-body-n1")).toBe(false);
    expect(app.shows("id:timeline-delegation-toggle-u2")).toBe(false);

    // Four consecutive returns share one compact group; all rows stay visible.
    expect(app.shows("id:timeline-delegation-group-n1")).toBe(true);
    expect(app.shows("id:timeline-delegation-group-count-n1")).toBe(true);
    expect(app.shows("id:timeline-delegation-toggle-n2")).toBe(true);
    expect(app.shows("id:timeline-delegation-toggle-n3")).toBe(true);
    expect(app.shows("id:timeline-delegation-toggle-n4")).toBe(true);
    const texts = app.texts().join("\n");
    expect(texts).toContain("4 agent updates");
    for (const label of ["Completed", "Failed", "Cancelled", "Question"]) {
      expect(app.texts().includes(label)).toBe(true);
    }
    expect(app.shows("id:timeline-delegation-status-u2")).toBe(false);
    expect(texts).toContain("Chooser");
    expect(texts).not.toContain("taskId: task-1");
    expect(texts).not.toContain("Unique searchable body alpha-detail-77");

    // Another return after an assistant response forms its own single-row group.
    expect(app.shows("id:timeline-delegation-group-n5")).toBe(true);
    expect(app.shows("id:timeline-delegation-group-count-n5")).toBe(false);
    expect(texts).toContain("Result n5");

    // Live delegated task state never leaks into historical notification rows.
    expect(texts).not.toContain("STALE-TASK-STATE-1");
    expect(texts).not.toContain("STALE-TASK-STATE-2");
    expect(texts).not.toContain("STALE-TASK-STATE-5");
    expect(texts).not.toContain("Current title one");

    // The human message whose text mimics a delegation header stays a bubble.
    expect(texts).toContain('Delegated task "Spoof" [failed]');

    // Expanding shows the complete original text, not just the single-line preview.
    await app.press("id:timeline-delegation-toggle-n1");
    await app.waitFor("id:timeline-delegation-body-n1");
    const expandedTexts = app.texts().join("\n");
    expect(expandedTexts).toContain("Unique searchable body alpha-detail-77");
    expect(expandedTexts).toContain("Trailing line");
    await app.press("id:timeline-delegation-toggle-n1");
    await app.waitFor("id:timeline-delegation-body-n1", { state: "gone" });

    // Top-right thread relationships entry remains available beside notifications.
    await app.press("id:header-thread-details");
    await app.waitFor("id:thread-lineage");
    await app.waitFor("id:lineage-subagents");
    expect(app.texts().some((entry) => entry.includes("Subagents (5)"))).toBe(true);
    await app.press("id:lineage-subagents");
    await app.waitUntil(() => app.texts().includes("subagents:all"));

    // User quote callback still works for human bubbles.
    await app.press("id:quote-user-u1");
    await app.waitUntil(() => app.texts().includes("quotes:You"));
  } finally {
    app.dispose();
  }
});

test("search and requested-item jumps expand notifications, child opening keeps MCP prompts as bubbles, and minimap ignores returns", async () => {
  const app = await open("./timelineNotifications.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:tn-init");
    await app.press("id:tn-init");
    await app.waitUntil(() => app.texts().includes("status:ready"));
    await app.waitFor("id:timeline-delegation-group-n1");

    // Search finds text inside the collapsed body, locates it, and expands that row.
    await app.keyboard.press("mod+f");
    await app.waitFor("id:timeline-search-bar");
    await app.type("id:timeline-search-input", "alpha-detail-77");
    await app.waitUntil(
      () =>
        app.texts().some((entry) => entry.includes("1 / 1")) &&
        app.shows("id:timeline-delegation-body-n1"),
    );
    expect(app.texts().join("\n")).toContain("Unique searchable body alpha-detail-77");
    await app.press("id:timeline-search-close");
    await app.waitFor("id:timeline-search-bar", { state: "gone" });

    // Requested-item jump expands the target notification row.
    await app.press("id:tn-request-n2");
    await app.waitFor("id:timeline-delegation-body-n2");
    expect(app.texts().join("\n")).toContain("Compiler failure detail failure-detail-88");

    // Single manual turn: the minimap stays hidden even with two delegated returns.
    await app.press("id:tn-go-single");
    await app.waitUntil(() => app.texts().includes("active:t-single"));
    await app.waitFor("id:timeline-delegation-group-single-n1");
    expect(app.shows("id:timeline-delegation-toggle-single-n2")).toBe(false);
    await app.press("id:timeline-delegation-group-toggle-single-n1");
    await app.waitFor("id:timeline-delegation-toggle-single-n2");
    await app.press("id:timeline-delegation-group-toggle-single-n1");
    await app.waitFor("id:timeline-delegation-toggle-single-n2", { state: "gone" });
    expect(app.shows("id:timeline-minimap")).toBe(false);
    expect(app.texts()).toContain("2 agent updates");
    await app.keyboard.press("mod+f");
    await app.waitFor("id:timeline-search-bar");
    await app.type("id:timeline-search-input", "second-compact-proof");
    await app.waitFor("id:timeline-delegation-body-single-n2");
    await app.press("id:timeline-search-close");

    // Switching threads isolates expanded notification state.
    await app.press("id:tn-go-parent");
    await app.waitUntil(() => app.texts().includes("active:t-parent"));
    await app.waitFor("id:timeline-delegation-group-n1");
    expect(app.shows("id:timeline-delegation-body-n1")).toBe(false);

    // Opening a return jumps to the sender child thread; its original MCP prompt stays a bubble.
    await app.press("id:timeline-delegation-open-n1");
    await app.waitUntil(() => app.texts().includes("active:t-child-1"));
    await app.waitFor("id:timeline-user-message-child-1-task");
    expect(app.shows("id:quote-user-child-1-task")).toBe(true);
    expect(app.shows("id:timeline-delegation-toggle-child-1-task")).toBe(false);
    expect(app.texts().join("\n")).toContain("Original MCP child task prompt");
    expect(app.texts().join("\n")).toContain("Child one finished audit.");
  } finally {
    app.dispose();
  }
});

test("import continuation links to its source without folding other input on the same run", async () => {
  const app = await open("./timelineNotifications.fixture.tsx", {
    platform: "linux", width: 1120, height: 760, network: makeNetwork(),
  });
  try {
    await app.press("id:tn-init");
    await app.waitUntil(() => app.texts().includes("status:ready"));
    await app.press("id:tn-go-single");
    await app.waitFor("id:timeline-import-divider");
    expect(app.texts().join("\n")).toContain("Thread imported from");
    expect(app.texts().join("\n")).not.toContain("Internal continuation");
    await app.waitFor("id:timeline-user-message-same-run");
    await app.press("id:timeline-import-open");
    await app.waitUntil(() => app.texts().includes("active:t-parent"));
    expect(app.shows("id:timeline-import-divider")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("task folder checks are explicit, retryable and scoped to the open thread", async () => {
  let reads = 0;
  const app = await open("./timelineNotifications.fixture.tsx", {
    platform: "linux", width: 1120, height: 760,
    network: {
      ...makeNetwork(),
      "GET http://127.0.0.1:7363/api/threads/t-single/task-folder/inspection": () => {
        reads++;
        if (reads === 1) return { status: 409, body: { error: "unavailable" } };
        return { status: 200, body: {
          blockers: ["Running terminal"], checkouts: [{ path: "web", blockers: ["Branch changed"] }],
        } };
      },
    },
  });
  try {
    await app.press("id:tn-init");
    await app.waitUntil(() => app.texts().includes("status:ready"));
    await app.press("id:tn-go-single");
    await app.press("id:header-thread-details");
    await app.waitFor("id:task-folder-inspect");
    expect(reads).toBe(0);
    await app.press("id:task-folder-inspect");
    await app.waitUntil(() => app.texts().includes("Retry check"));
    await app.press("id:task-folder-inspect");
    await app.waitFor("id:task-folder-report");
    expect(app.texts()).toContain("web · Branch changed");
    expect(app.texts()).toContain("Running terminal");
    await app.keyboard.press("escape");
    await app.waitFor("id:thread-lineage", { state: "gone" });
    await app.press("id:header-thread-details");
    await app.waitFor("id:task-folder-inspect");
    expect(app.shows("id:task-folder-report")).toBe(false);
    expect(reads).toBe(2);
  } finally {
    app.dispose();
  }
});
