import { expect, open, test } from "nsh/test";

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function pairResponse(envId: string, port: number) {
  return {
    status: 200,
    body: {
      sessionId: `sess-${envId}`,
      accessToken: `tok-${envId}`,
      maxRuntimeMode: "approval-required",
      expiresAt: "2027-01-01T00:00:00Z",
      scopes: ["orchestration:read", "orchestration:operate"],
      environment: {
        environmentId: envId,
        name: envId === "env-a" ? "Env A" : "Env B",
        version: "0.1.0",
        protocolVersion: 1,
        listenAddr: `127.0.0.1:${port}`,
        requiresPairing: true,
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Codex",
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
              {
                id: "gpt-6",
                label: "GPT-6",
                isDefault: true,
                options: [
                  {
                    id: "reasoningEffort",
                    values: ["low", "medium", "high", "xhigh"],
                    default: "medium",
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  };
}

function acceptedReceipt(body: Record<string, unknown>) {
  return {
    status: 200,
    body: {
      commandId: String(body.commandId ?? "cmd-1"),
      aggregateKind: "thread",
      aggregateId: String(body.parentThreadId ?? body.threadId ?? "parent-1"),
      commandType: String(body.type ?? "unknown"),
      acceptedAt: "2026-12-23T10:00:00Z",
      resultSequence: 10,
      status: "accepted",
    },
  };
}

function rejectedReceipt(body: Record<string, unknown>, error: string) {
  return {
    status: 200,
    body: {
      commandId: String(body.commandId ?? "cmd-1"),
      aggregateKind: "thread",
      aggregateId: String(body.parentThreadId ?? body.threadId ?? "parent-1"),
      commandType: String(body.type ?? "unknown"),
      acceptedAt: "2026-12-23T10:00:00Z",
      resultSequence: 10,
      status: "rejected",
      error,
    },
  };
}

function makeNetwork(options: {
  onDispatchA: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  return {
    "POST http://127.0.0.1:7361/api/pairing/exchange": () => pairResponse("env-a", 7361),
    "POST http://127.0.0.1:7362/api/pairing/exchange": () => pairResponse("env-b", 7362),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:7361/api/rpc/dispatch": (req: { body?: string | null }) =>
      options.onDispatchA(parseBody(req.body)),
    "POST http://127.0.0.1:7362/api/rpc/dispatch": (req: { body?: string | null }) =>
      acceptedReceipt(parseBody(req.body)),
  };
}

test("renders model, effort, approval status, nested lineage, A24 notes, and persistent actions", async () => {
  const app = await open("./subagents.fixture.tsx", {
    platform: "web",
    width: 900,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => acceptedReceipt(body),
    }),
  });

  try {
    await app.waitFor("id:fx-init");
    await app.press("id:fx-init");
    await app.waitFor("id:subagent-row-child-a");

    const texts = app.texts();
    expect(texts).toContain("Subagents (4)");
    expect(texts).toContain("Approval");
    expect(texts).toContain("Ready");
    expect(texts).toContain("GPT-6 · High");
    expect(texts).toContain("GPT-6 · Medium");
    expect(texts).toContain("On settle");
    expect(texts).toContain("wt/a");
    expect(texts.some((t) => t.includes("1 needs approval"))).toBe(true);
    expect(texts.some((t) => t.includes("4 subagents"))).toBe(true);

    // Action buttons are persistently visible without hover.
    await app.waitFor("id:subagent-row-stop-child-a");
    await app.waitFor("id:subagent-row-open-main-child-a");
    await app.waitFor("id:subagent-row-stop-child-bare");

    // Open child-a pane: status bar shows model, effort, approval, and disabled Parent active.
    await app.press("id:subagent-row-child-a");
    await app.waitFor("id:subagent-status-bar");
    expect(app.texts()).toContain("GPT-6");
    expect(app.texts()).toContain("High");
    expect(app.texts()).toContain("Parent active");

    // Open nested grandchild pane: Open parent jumps to its real owner parent (child-a).
    await app.press("id:fx-select-grand-pane");
    await app.waitFor("id:subagent-open-parent");
    await app.press("id:subagent-open-parent");
    await app.waitUntil(() => app.texts().includes("main:child-a"));

    // Custom callback mode invokes onOpenParent directly.
    await app.press("id:fx-toggle-parent-cb");
    await app.press("id:subagent-open-parent");
    await app.waitUntil(() => app.texts().includes("parent:child-a"));
  } finally {
    app.dispose();
  }
});

test("uses delegatedTaskCancel vs runInterrupt, prevents duplicate cancel across views, and isolates errors", async () => {
  const dispatched: Record<string, unknown>[] = [];
  let failOnce = false;

  const app = await open("./subagents.fixture.tsx", {
    platform: "web",
    width: 900,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        dispatched.push(body);
        if (failOnce) {
          failOnce = false;
          return rejectedReceipt(body, "temporary reject");
        }
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:fx-init");
    await app.press("id:fx-init");
    await app.waitFor("id:subagent-row-stop-child-a");

    // Stopping delegated task sends delegatedTaskCancel (not runInterrupt).
    await app.press("id:subagent-row-stop-child-a");
    await app.waitUntil(() => dispatched.length === 1);
    expect(dispatched[0]?.type).toBe("delegatedTaskCancel");
    expect(dispatched[0]?.parentThreadId).toBe("parent-1");
    expect(dispatched[0]?.taskId).toBe("task-a");

    // Still locked before server event settles (duplicate click blocked in list and pane).
    await app.waitUntil(() => app.texts().includes("Stopping…"));
    await expect(app.press("id:subagent-row-stop-child-a")).rejects.toThrow(/disabled/i);
    await app.press("id:subagent-row-child-a");
    await app.waitFor("id:subagent-pane-stop");
    await expect(app.press("id:subagent-pane-stop")).rejects.toThrow(/disabled/i);
    expect(dispatched.length).toBe(1);

    // Settling task-a clears the lock and removes stop button.
    await app.press("id:fx-settle-task-a");
    await app.press("id:fx-select-list");
    await app.waitFor("id:subagent-row-stop-child-bare");

    // First stop attempt on bare active run fails: error shown only on parent-1.
    failOnce = true;
    await app.press("id:subagent-row-stop-child-bare");
    await app.waitFor("id:subagents-action-error");
    expect(app.texts()).toContain("temporary reject");

    // Switching to parent-2 or env-b must not show parent-1's error.
    await app.press("id:fx-switch-parent-2");
    await app.waitFor("id:subagent-row-child-other");
    expect(app.texts().includes("temporary reject")).toBe(false);

    await app.press("id:fx-switch-env-b");
    await app.waitUntil(() => app.texts().includes("No subagents yet"));
    expect(app.texts().includes("temporary reject")).toBe(false);

    // Switching back to parent-1 on env-a preserves its error and allows retry via runInterrupt.
    await app.press("id:fx-switch-env-a");
    await app.waitFor("id:subagents-action-error");
    expect(app.texts()).toContain("temporary reject");
    await app.press("id:subagent-row-stop-child-bare");
    await app.waitUntil(() => dispatched.length === 3);
    expect(dispatched[2]?.type).toBe("runInterrupt");
    expect(dispatched[2]?.threadId).toBe("child-bare");
    expect(dispatched[2]?.runId).toBe("child-bare-run-2");

    await app.press("id:fx-settle-bare");
    await app.waitUntil(() => app.texts().includes("Interrupted"));
  } finally {
    app.dispose();
  }
});

test("supports keyboard navigation across subagent rows", async () => {
  const app = await open("./subagents.fixture.tsx", {
    platform: "web",
    width: 900,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => acceptedReceipt(body),
    }),
  });

  try {
    await app.waitFor("id:fx-init");
    await app.press("id:fx-init");
    await app.waitFor("id:subagent-row-child-a");

    // Fixture toolbar has 10 buttons (Init..List); the 11th Tab press focuses subagent-row-child-a.
    // Wait until a fresh Tab step lands on the first row, then verify ArrowDown / End / Home + Enter.
    for (let i = 0; i < 11; i += 1) {
      await app.keyboard.press("tab");
    }
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitFor("id:subagent-status-bar");
    expect(app.texts()).toContain("Nested Checker");

    await app.press("id:subagent-pane-back");
    await app.waitFor("id:subagent-row-child-done");
    for (let i = 0; i < 11; i += 1) {
      await app.keyboard.press("tab");
    }
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitFor("id:subagent-status-bar");
    expect(app.texts()).toContain("Completed Helper");

    await app.press("id:subagent-pane-back");
    await app.waitFor("id:subagent-row-child-a");
    for (let i = 0; i < 11; i += 1) {
      await app.keyboard.press("tab");
    }
    await app.keyboard.press("home");
    await app.keyboard.press("enter");
    await app.waitFor("id:subagent-status-bar");
    expect(app.texts()).toContain("Approval Helper");
  } finally {
    app.dispose();
  }
});
