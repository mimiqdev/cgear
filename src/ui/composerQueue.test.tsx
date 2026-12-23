import { expect, open, test } from "nsh/test";

const envDescriptor = {
  environmentId: "env-a32",
  name: "A32 Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7342",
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

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function makeNetwork(handlers: {
  onDispatch?: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  return {
    "POST http://127.0.0.1:7342/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a32",
        accessToken: "tok-a32",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: envDescriptor,
      },
    }),
    "POST http://127.0.0.1:7342/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:7342/api/rpc/dispatch": (req: { body?: string | null }) =>
      handlers.onDispatch
        ? handlers.onDispatch(parseBody(req.body))
        : {
            status: 200,
            body: {
              commandId: String(parseBody(req.body).commandId ?? "cmd-1"),
              status: "accepted",
              seq: 3,
            },
          },
  };
}

test("queued run edit protects failures, persists dirty drafts across thread switch, supports save + undo, collapses long queue, and previews queued images via A31 dialog", async () => {
  const dispatches: Array<Record<string, unknown>> = [];
  let failEdit = true;
  let failUndo = false;

  const app = await open("./composerQueue.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatch: (body) => {
        dispatches.push(body);
        if (body.type === "runEditQueued" && (failEdit || failUndo)) {
          return {
            status: 200,
            body: {
              commandId: String(body.commandId ?? "cmd-err"),
              status: "rejected",
              error: failUndo ? "undo temporarily blocked" : "queued edit failed",
            },
          };
        }
        return {
          status: 200,
          body: {
            commandId: String(body.commandId ?? "cmd-ok"),
            status: "accepted",
            seq: 10 + dispatches.length,
          },
        };
      },
    }),
  });

  try {
    await app.waitFor("id:a32-init");
    await app.press("id:a32-init");
    await app.waitFor("id:composer-queued-strip");

    // 4 queued items collapse to 2 + Show all toggle.
    expect(app.shows("id:queued-edit-q-1")).toBe(true);
    expect(app.shows("id:queued-edit-q-2")).toBe(true);
    expect(app.shows("id:queued-edit-q-3")).toBe(false);
    await app.press("id:queued-toggle-show-all");
    await app.waitFor("id:queued-edit-q-4");
    await app.press("id:queued-toggle-show-all");
    await app.waitFor("id:queued-edit-q-4", { state: "gone" });

    // Queued image attachments open A31 ImagePreviewDialog with gallery nav + Escape focus return.
    await app.press("id:queued-preview-image-q-1-q-img-1");
    await app.waitFor("id:image-preview-dialog");
    expect(app.texts().some((t) => t.includes("first-queued.png (1/2)"))).toBe(true);
    await app.press("id:image-preview-zoom-in");
    await app.waitUntil(() => app.texts().some((t) => t.includes("150%")));
    await app.press("id:image-preview-next");
    await app.waitUntil(() => app.texts().some((t) => t.includes("second-queued.png (2/2)")));
    expect(app.texts().some((t) => t.includes("100%"))).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:image-preview-dialog", { state: "gone" });

    // Edit queued message -> verify hint, switch thread -> dirty draft is recovered via non-intrusive banner (not auto-opened).
    await app.press("id:queued-edit-q-1");
    await app.waitFor("id:queued-edit-input-q-1");
    await app.waitFor("id:queued-edit-hint");
    await app.clear("id:queued-edit-input-q-1");
    await app.type("id:queued-edit-input-q-1", "Updated queued text");

    await app.press("id:a32-go-t2");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-q-2")));
    expect(app.shows("id:queued-edit-input-q-1")).toBe(false);
    expect(app.shows("id:queued-saved-draft-q-1")).toBe(false);

    await app.press("id:a32-go-t1");
    await app.waitFor("id:queued-saved-draft-q-1");
    expect(app.shows("id:queued-edit-input-q-1")).toBe(false);

    // Resume dirty draft -> save failure preserves editor text and shows role=alert error.
    await app.press("id:queued-resume-edit-q-1");
    await app.waitFor("id:queued-edit-input-q-1");
    expect(app.value("id:queued-edit-input-q-1")).toBe("Updated queued text");

    await app.press("id:queued-edit-save-q-1");
    await app.waitFor("id:composer-queue-error");
    expect(app.texts().some((t) => t.includes("queued edit failed"))).toBe(true);
    expect(app.value("id:queued-edit-input-q-1")).toBe("Updated queued text");

    // Server recovers -> save succeeds, clears editor & error, displays Undo banner.
    failEdit = false;
    await app.press("id:queued-edit-save-q-1");
    await app.waitFor("id:queued-edit-undo-banner");
    await app.waitFor("id:queued-edit-input-q-1", { state: "gone" });
    await app.waitFor("id:composer-queue-error", { state: "gone" });
    const saveCmd = dispatches[dispatches.length - 1]!;
    expect(saveCmd.type).toBe("runEditQueued");
    expect(saveCmd.text).toBe("Updated queued text");
    expect(saveCmd.attachments).toBeUndefined();

    // Failed undo preserves undo banner so user can retry.
    failUndo = true;
    await app.press("id:queued-edit-undo");
    await app.waitFor("id:composer-queue-error");
    expect(app.texts().some((t) => t.includes("undo temporarily blocked"))).toBe(true);
    expect(app.shows("id:queued-edit-undo-banner")).toBe(true);

    // Retry undo succeeds and restores previous text without touching attachments.
    failUndo = false;
    await app.press("id:queued-edit-undo");
    await app.waitFor("id:queued-edit-undo-banner", { state: "gone" });
    await app.waitFor("id:composer-queue-error", { state: "gone" });
    const undoCmd = dispatches[dispatches.length - 1]!;
    expect(undoCmd.type).toBe("runEditQueued");
    expect(undoCmd.text).toBe("Original queued message");
    expect(undoCmd.attachments).toBeUndefined();
  } finally {
    app.dispose();
  }
});

test("queued run leaving queue moves edit into empty draft, guards non-empty draft, and recovers persisted edit across reload", async () => {
  const initial = await open("./composerQueue.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({}),
  });

  let savedStorage: Record<string, string>;
  try {
    await initial.waitFor("id:a32-init");
    await initial.press("id:a32-init");
    await initial.waitFor("id:queued-edit-q-1");

    // Case 1: non-empty composer draft is NOT overwritten when run departs.
    await initial.type("id:composer-input", "Keep my composer draft");
    await initial.press("id:queued-edit-q-1");
    await initial.waitFor("id:queued-edit-input-q-1");
    await initial.clear("id:queued-edit-input-q-1");
    await initial.type("id:queued-edit-input-q-1", "Unsaved queue tweak");

    await initial.press("id:a32-drop-q1");
    await initial.waitFor("id:queued-recovery-notice");
    expect(initial.value("id:composer-input")).toBe("Keep my composer draft");
    await initial.press("id:queued-recovery-append");
    await initial.waitFor("id:queued-recovery-notice", { state: "gone" });
    expect(initial.value("id:composer-input")).toBe(
      "Keep my composer draft\n\nUnsaved queue tweak",
    );

    // Case 2: persist a dirty edit draft, then reopen fresh instance keeping Storage.
    await initial.clear("id:composer-input");
    await initial.press("id:a32-reflect-edited");
    await initial.waitFor("id:queued-edit-q-1");
    await initial.press("id:queued-edit-q-1");
    await initial.waitFor("id:queued-edit-input-q-1");
    await initial.clear("id:queued-edit-input-q-1");
    await initial.type("id:queued-edit-input-q-1", "Survives reload edit");
    await initial.waitUntil(() => true);
    savedStorage = await initial.storage();
  } finally {
    initial.dispose();
  }

  const reloaded = await open("./composerQueue.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    storage: savedStorage!,
    network: makeNetwork({}),
  });
  try {
    await reloaded.waitFor("id:a32-init-keep-storage");
    await reloaded.press("id:a32-init-keep-storage");
    await reloaded.waitFor("id:queued-saved-draft-q-1");
    expect(reloaded.texts().some((t) => t.includes("Survives reload edit"))).toBe(true);
    await reloaded.press("id:queued-resume-edit-q-1");
    await reloaded.waitFor("id:queued-edit-input-q-1");
    expect(reloaded.value("id:queued-edit-input-q-1")).toBe("Survives reload edit");

    // Departing with empty composer draft automatically moves edit into composer input.
    await reloaded.press("id:a32-drop-q1");
    await reloaded.waitFor("id:queued-recovery-notice");
    expect(reloaded.value("id:composer-input")).toBe("Survives reload edit");
    expect(reloaded.texts().some((t) => t.includes("moved to the composer"))).toBe(true);
  } finally {
    reloaded.dispose();
  }
});

test("A33 runtime send hints match steer/queue modes, shortcut promotes queued head, and attachment warns in steer mode", async () => {
  const dispatches: Array<Record<string, unknown>> = [];
  const app = await open("./composerQueue.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatch: (body) => {
        dispatches.push(body);
        return {
          status: 200,
          body: { commandId: String(body.commandId ?? "cmd-1"), status: "accepted", seq: 9 },
        };
      },
    }),
  });

  try {
    await app.waitFor("id:a32-init-running");
    await app.press("id:a32-init-running");
    await app.waitFor("id:composer-send-hint");

    // Active run with supportsActiveSteering shows steer hint & shortcut.
    expect(app.texts().some((t) => t.includes("Enter steers"))).toBe(true);
    expect(app.texts().some((t) => t.includes("⌘/Ctrl+Shift+Enter"))).toBe(true);

    // Focus composer and press mod+shift+enter to promote head queued message to steer.
    await app.type("id:composer-input", "Follow-up");
    await app.keyboard.press("mod+shift+enter");
    await app.waitUntil(() => dispatches.some((d) => d.type === "runPromoteQueuedToSteer"));
    const steerCmd = dispatches.find((d) => d.type === "runPromoteQueuedToSteer")!;
    expect(steerCmd.runId).toBe("q-1");

    // Switching to Queue mode updates hint immediately.
    await app.press("id:composer-run-mode-toggle");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Enter queues")));

    // Switch back to Steer mode and add a workspace file attachment -> warns steering sends text only.
    await app.press("id:composer-run-mode-toggle");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Enter steers")));
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel");
    await app.type("id:composer-attach-file-input", "src/ui/ChatComposer.tsx");
    await app.press("id:composer-attach-file-add");
    await app.waitFor("id:composer-attachments");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Steering only sends text")),
    );

    // Over-limit prompt immediately shows validation alert and disables action.
    await app.press("id:a32-seed-over-limit");
    await app.waitFor("id:composer-prompt-length-validation");
    expect(app.texts().some((t) => t.includes("5 characters over"))).toBe(true);
    expect(app.enabled("id:composer-steer")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("background queued edit failure and success isolate across thread switches", async () => {
  const app = await open("./composerQueue.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({}),
  });

  try {
    await app.waitFor("id:a32-init");
    await app.press("id:a32-init");
    await app.waitFor("id:queued-edit-q-1");
    await app.press("id:a32-toggle-pending");

    // Start an in-flight edit save, switch to t-q-2, reject -> error must NOT appear on t-q-2.
    await app.press("id:queued-edit-q-1");
    await app.waitFor("id:queued-edit-input-q-1");
    await app.clear("id:queued-edit-input-q-1");
    await app.type("id:queued-edit-input-q-1", "First save");
    await app.press("id:queued-edit-save-q-1");

    await app.press("id:a32-go-t2");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-q-2")));
    await app.press("id:a32-reject-edit");
    await app.wait(30);
    expect(app.shows("id:composer-queue-error")).toBe(false);

    // Return to t-q-1 -> error and dirty draft are both preserved.
    await app.press("id:a32-go-t1");
    await app.waitFor("id:composer-queue-error");
    expect(app.texts().some((t) => t.includes("bg edit failed"))).toBe(true);
    await app.waitFor("id:queued-saved-draft-q-1");

    // Retry save, switch to t-q-2, resolve accepted -> t-q-2 stays clean, t-q-1 shows Undo banner.
    await app.press("id:queued-resume-edit-q-1");
    await app.waitFor("id:queued-edit-input-q-1");
    await app.press("id:queued-edit-save-q-1");
    await app.press("id:a32-go-t2");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-q-2")));
    await app.press("id:a32-resolve-edit");
    await app.wait(30);
    expect(app.shows("id:queued-edit-undo-banner")).toBe(false);

    await app.press("id:a32-go-t1");
    await app.waitFor("id:queued-edit-undo-banner");
    expect(app.shows("id:queued-saved-draft-q-1")).toBe(false);
    expect(app.shows("id:composer-queue-error")).toBe(false);
  } finally {
    app.dispose();
  }
});
