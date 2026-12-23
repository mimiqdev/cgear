import { expect, open, test } from "nsh/test";

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7359/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-mm",
        accessToken: "tok-mm",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-mm",
          name: "Minimap Lab",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7359",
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
    "GET http://127.0.0.1:*/api/threads/t-paged/items*": () => {
      const items = [];
      for (let i = 1; i <= 10; i += 1) {
        const pad = String(i).padStart(2, "0");
        items.push(
          {
            type: "user_message",
            id: `t-paged-u-${pad}`,
            threadId: "t-paged",
            runId: `t-paged-r-${pad}`,
            createdBy: "user",
            creationSource: "client",
            text: `Earlier question ${pad}`,
            createdAt: "2026-12-23T00:00:00Z",
          },
          {
            type: "assistant_message",
            id: `t-paged-a-${pad}`,
            threadId: "t-paged",
            runId: `t-paged-r-${pad}`,
            text: `Earlier reply ${pad}`,
            streaming: false,
            createdAt: "2026-12-23T00:00:01Z",
            updatedAt: "2026-12-23T00:00:01Z",
          },
        );
      }
      return {
        status: 200,
        body: {
          items,
          hasEarlierItems: false,
          totalItemCount: 32,
          earliestLoadedItemId: "t-paged-u-01",
        },
      };
    },
  };
}

test("hides minimap for single-turn and embedded timelines, shows grouped marks for long history", async () => {
  const app = await open("./timelineMinimap.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 560,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:mm-init");
    await app.press("id:mm-init");
    await app.waitUntil(() => app.texts().includes("ready|t-short"));
    expect(app.shows("id:timeline-minimap")).toBe(false);

    await app.press("id:mm-go-long");
    await app.waitFor("id:timeline-minimap");
    expect(app.shows("id:timeline-minimap-rail")).toBe(true);
    expect(app.shows("id:timeline-minimap-prev")).toBe(true);
    expect(app.shows("id:timeline-minimap-next")).toBe(true);
    // 90 turns exceed the rail capacity at 560px viewport height, so marks are grouped (< 90 strips).
    expect(app.shows("id:timeline-minimap-mark-0")).toBe(true);
    expect(app.shows("id:timeline-minimap-mark-89")).toBe(false);

    await app.press("id:mm-toggle-embedded");
    await app.waitFor("id:timeline-minimap", { state: "gone" });
    await app.press("id:mm-toggle-embedded");
    await app.waitFor("id:timeline-minimap");
  } finally {
    app.dispose();
  }
});

test("isolates minimap across thread switches and preserves Load earlier pagination in Timeline", async () => {
  const app = await open("./timelineMinimap.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 560,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:mm-init");
    await app.press("id:mm-init");
    await app.waitUntil(() => app.texts().includes("ready|t-short"));
    await app.press("id:mm-go-long");
    await app.waitFor("id:timeline-minimap-rail");

    await app.press("id:mm-go-short");
    await app.waitFor("id:timeline-minimap", { state: "gone" });
    expect(app.shows("id:timeline-minimap-preview")).toBe(false);

    await app.press("id:mm-go-paged");
    await app.waitFor("id:timeline-minimap");
    await app.waitFor("id:timeline-load-earlier");
    expect(app.shows("id:timeline-minimap-preview")).toBe(false);

    await app.press("id:timeline-load-earlier");
    await app.waitFor("id:timeline-load-earlier", { state: "gone" });
    expect(app.texts().some((t) => t.includes("Earlier question 01"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Paged question 11"))).toBe(true);
    expect(app.shows("id:timeline-minimap")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("supports Tab focus, Home/End/Arrow/Enter/Escape keyboard nav, prev/next buttons, and resetKey isolation", async () => {
  const app = await open("./timelineMinimap.fixture.tsx", {
    platform: "web",
    width: 900,
    height: 600,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:mm-solo-mode");
    await app.press("id:mm-solo-mode");
    await app.waitFor("id:solo-focus-start");

    // Tab order: solo-focus-start -> solo-switch-thread -> prev -> rail.
    let focusedRail = false;
    for (let i = 0; i < 6; i += 1) {
      await app.keyboard.press("tab");
      await app.wait(10);
      if (app.shows("id:timeline-minimap-preview")) {
        focusedRail = true;
        break;
      }
    }
    expect(focusedRail).toBe(true);
    expect(app.texts().some((t) => t.includes("Turn 10 of 10"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Solo reply 10"))).toBe(true);

    await app.keyboard.press("home");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Turn 1 of 10")));
    expect(app.texts().some((t) => t.includes("Solo question 01"))).toBe(true);

    await app.keyboard.press("down");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Turn 2 of 10")));

    await app.keyboard.press("end");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Turn 10 of 10")));

    await app.keyboard.press("up");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Turn 9 of 10")));

    await app.keyboard.press("home");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Turn 1 of 10")));
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().includes("select:solo-u-01@0"));

    // Escape dismisses preview and reports consumption so outer handlers can yield.
    await app.keyboard.press("escape");
    await app.waitFor("id:timeline-minimap-preview", { state: "gone" });
    expect(app.texts()).toContain("esc:1");

    // Previous/Next turn buttons step one turn at a time.
    await app.press("id:timeline-minimap-next");
    await app.waitUntil(() => app.texts().includes("select:solo-u-02@1"));
    await app.press("id:timeline-minimap-prev");
    await app.waitUntil(() => app.texts().includes("select:solo-u-01@0"));

    // Re-open preview via switch resetKey isolation: switching threads clears stale preview.
    await app.press("id:solo-switch-thread");
    expect(app.shows("id:timeline-minimap-preview")).toBe(false);
  } finally {
    app.dispose();
  }
});
