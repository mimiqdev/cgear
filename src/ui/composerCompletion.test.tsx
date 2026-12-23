import { expect, open, test } from "nsh/test";

function makeDescriptor(supportsActiveSteering: boolean) {
  return {
    environmentId: "env-comp",
    name: "Completion Lab",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7351",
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
            supportsActiveSteering,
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

function makeNetwork(options: {
  supportsActiveSteering?: boolean;
  onDispatch: (body: Record<string, unknown>) => void;
}) {
  return {
    "POST http://127.0.0.1:7351/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-comp",
        accessToken: "tok-comp",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeDescriptor(options.supportsActiveSteering ?? true),
      },
    }),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:*/api/rpc/dispatch": (req: { body?: string | null }) => {
      const body =
        typeof req.body === "string" && req.body !== ""
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
      options.onDispatch(body);
      return {
        status: 200,
        body: {
          commandId: String(body.commandId ?? "cmd-1"),
          status: "accepted",
          seq: 2,
        },
      };
    },
    "GET http://127.0.0.1:*/api/threads/*/files/search*": () => ({
      status: 200,
      body: {
        query: "probe",
        matches: [],
        truncated: false,
      },
    }),
    "GET http://127.0.0.1:*/api/threads/*/files*": () => ({
      status: 200,
      body: [
        { path: "probe0.txt", name: "probe0.txt", isDir: false, sizeBytes: 10 },
        { path: "probe1.txt", name: "probe1.txt", isDir: false, sizeBytes: 10 },
        { path: "probe2.txt", name: "probe2.txt", isDir: false, sizeBytes: 10 },
      ],
    }),
  };
}

test("slash completion offers only real /goal and /compact commands, supports keyboard navigation without accidental send", async () => {
  const dispatches: Array<Record<string, unknown>> = [];
  const app = await open("./composerCompletion.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({ onDispatch: (b) => dispatches.push(b) }),
  });

  try {
    await app.waitFor("id:comp-init");
    await app.press("id:comp-init");
    await app.waitUntil(() => app.texts().includes("ctx|t-idle"));

    // Idle thread without goal: only /goal and /compact.
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-mention-list");
    expect(app.shows("id:composer-command-goal")).toBe(true);
    expect(app.shows("id:composer-command-compact")).toBe(true);
    expect(app.shows("id:composer-command-goal-pause")).toBe(false);
    expect(app.shows("id:composer-command-goal-resume")).toBe(false);
    expect(app.shows("id:composer-command-goal-clear")).toBe(false);

    // ArrowDown -> /compact, Tab accepts without dispatching.
    await app.keyboard.press("down");
    await app.keyboard.press("tab");
    await app.waitUntil(() => app.value("id:composer-input") === "/compact ");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // Escape closes menu without blurring or clearing draft.
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "/g");
    await app.waitFor("id:composer-command-goal");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:composer-mention-list"));
    expect(app.value("id:composer-input")).toBe("/g");
    expect(dispatches.length).toBe(0);

    // Active goal thread: /goal pause and /goal clear appear; Enter on /goal does NOT reopen pause menu or dispatch.
    await app.press("id:comp-go-active-goal");
    await app.waitUntil(() => app.texts().includes("ctx|t-goal-active"));
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-command-goal-pause");
    expect(app.shows("id:composer-command-goal-clear")).toBe(true);
    expect(app.shows("id:composer-command-goal-resume")).toBe(false);

    await app.keyboard.press("enter");
    await app.waitUntil(() => app.value("id:composer-input") === "/goal ");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // Typing `p` after `/goal ` narrows to `/goal pause` and Enter inserts without trailing space or sending.
    await app.type("id:composer-input", "p");
    await app.waitFor("id:composer-command-goal-pause");
    expect(app.shows("id:composer-command-goal-clear")).toBe(false);
    expect(app.shows("id:composer-command-compact")).toBe(false);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.value("id:composer-input") === "/goal pause");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // Paused goal thread: /goal resume appears, /goal pause does not.
    await app.press("id:comp-go-paused-goal");
    await app.waitUntil(() => app.texts().includes("ctx|t-goal-paused"));
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-command-goal-resume");
    expect(app.shows("id:composer-command-goal-pause")).toBe(false);
    expect(app.shows("id:composer-command-goal-clear")).toBe(true);
    expect(dispatches.length).toBe(0);
  } finally {
    app.dispose();
  }
});

test("slash commands respect thread scope, pending requests, queued runs, quotes, attachments, and steer mode", async () => {
  const app = await open("./composerCompletion.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      supportsActiveSteering: true,
      onDispatch: () => undefined,
    }),
  });

  try {
    await app.waitFor("id:comp-init");
    await app.press("id:comp-init");
    await app.waitUntil(() => app.texts().includes("ctx|t-idle"));

    // Pending quote hides slash commands.
    await app.press("id:comp-toggle-quote");
    await app.type("id:composer-input", "/");
    await app.wait(40);
    expect(app.shows("id:composer-mention-list")).toBe(false);
    await app.press("id:comp-toggle-quote");
    await app.waitFor("id:composer-command-compact");

    // Adding a workspace file attachment hides slash commands.
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-file-input");
    await app.type("id:composer-attach-file-input", "README.md");
    await app.press("id:composer-attach-file-add");
    await app.waitUntil(() => !app.shows("id:composer-mention-list"));

    // Queued run hides /compact while keeping /goal.
    await app.press("id:comp-go-queued");
    await app.waitUntil(() => app.texts().includes("ctx|t-queued"));
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-command-goal");
    expect(app.shows("id:composer-command-compact")).toBe(false);

    // Pending request hides /compact while keeping /goal.
    await app.press("id:comp-go-pending-req");
    await app.waitUntil(() => app.texts().includes("ctx|t-pending-req"));
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-command-goal");
    expect(app.shows("id:composer-command-compact")).toBe(false);

    // Archived thread hides all slash commands.
    await app.press("id:comp-go-archived");
    await app.waitUntil(() => app.texts().includes("ctx|t-archived"));
    await app.type("id:composer-input", "/");
    await app.wait(40);
    expect(app.shows("id:composer-mention-list")).toBe(false);

    // Running thread in steer mode hides slash commands; toggling to queue exposes /goal (not /compact).
    await app.press("id:comp-go-running");
    await app.waitUntil(() => app.texts().includes("ctx|t-running"));
    await app.type("id:composer-input", "/");
    await app.wait(40);
    expect(app.shows("id:composer-mention-list")).toBe(false);
    await app.press("id:composer-run-mode-toggle");
    await app.waitFor("id:composer-command-goal");
    expect(app.shows("id:composer-command-goal-pause")).toBe(true);
    expect(app.shows("id:composer-command-compact")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("@ file mention menu preserves keyboard Tab/Enter/Escape navigation without sending", async () => {
  const dispatches: Array<Record<string, unknown>> = [];
  const app = await open("./composerCompletion.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({ onDispatch: (b) => dispatches.push(b) }),
  });

  try {
    await app.waitFor("id:comp-init");
    await app.press("id:comp-init");
    await app.waitUntil(() => app.texts().includes("ctx|t-idle"));

    await app.type("id:composer-input", "@probe");
    await app.waitFor("id:composer-mention-list");
    await app.waitUntil(() => app.texts().includes("probe2.txt"));

    // ArrowUp wraps to last item (probe2.txt), Tab accepts without sending.
    await app.keyboard.press("up");
    await app.keyboard.press("tab");
    await app.waitUntil(() => app.value("id:composer-input") === "@probe2.txt ");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // ArrowDown selects probe1.txt, Enter accepts without sending.
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "@probe");
    await app.waitUntil(() => app.texts().includes("probe2.txt"));
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.value("id:composer-input") === "@probe1.txt ");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // Escape dismisses without changing draft or sending.
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "@probe");
    await app.waitUntil(() => app.texts().includes("probe2.txt"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:composer-mention-list"));
    expect(app.value("id:composer-input")).toBe("@probe");
    expect(dispatches.length).toBe(0);

    // Clicking a completion option inserts it, closes the menu, and never sends.
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "/");
    await app.waitFor("id:composer-command-compact");
    await app.press("id:composer-command-compact");
    await app.waitUntil(() => app.value("id:composer-input") === "/compact ");
    expect(app.shows("id:composer-mention-list")).toBe(false);
    expect(dispatches.length).toBe(0);

    // Unknown slash command does not show fabricated commands or trap Enter.
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "/nonexistent");
    await app.wait(30);
    expect(app.shows("id:composer-mention-list")).toBe(false);
    await app.keyboard.press("enter");
    await app.waitUntil(() => dispatches.length === 1);
    expect(dispatches[0]?.text).toBe("/nonexistent");
  } finally {
    app.dispose();
  }
});
