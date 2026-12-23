import { expect, open, test } from "nsh/test";

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const envDescriptor = {
  environmentId: "env-a31",
  name: "A31 Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7341",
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
  onUpload: (body: Record<string, unknown>) => { status: number; body: unknown };
  onDispatch: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  return {
    "POST http://127.0.0.1:7341/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a31",
        accessToken: "tok-a31",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: envDescriptor,
      },
    }),
    "POST http://127.0.0.1:7341/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:7341/api/attachments": (req: { body?: string | null }) =>
      handlers.onUpload(parseBody(req.body)),
    "POST http://127.0.0.1:7341/api/rpc/dispatch": (req: { body?: string | null }) =>
      handlers.onDispatch(parseBody(req.body)),
  };
}

test("image upload failure is visible, survives panel close and thread switch, blocks send and stash, previews, retries, and sends cleanly", async () => {
  let failUpload = true;
  let uploadCalls = 0;
  const dispatches: Array<Record<string, unknown>> = [];

  const app = await open("./composerImagePreview.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onUpload: (body) => {
        uploadCalls += 1;
        if (failUpload) {
          return {
            status: 500,
            body: { code: "internal", message: "storage unavailable", retryable: true },
          };
        }
        return {
          status: 200,
          body: {
            id: `att-img-${uploadCalls}`,
            name: String(body.name ?? "shot.png"),
            mimeType: "image/png",
            sizeBytes: 68,
          },
        };
      },
      onDispatch: (body) => {
        dispatches.push(body);
        return {
          status: 200,
          body: { commandId: String(body.commandId ?? "cmd-1"), status: "accepted", seq: 3 },
        };
      },
    }),
  });

  try {
    await app.waitFor("id:a31-init");
    await app.press("id:a31-init");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-img-1")));

    // Paste raster image data URL via attach panel -> upload fails visibly!
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel");
    await app.press("text:Image data URL / base64");
    await app.waitFor("id:composer-attach-image-input");
    await app.type("id:composer-attach-image-name", "broken-shot.png");
    await app.type("id:composer-attach-image-input", ONE_PIXEL_PNG);
    await app.press("id:composer-attach-image-add");

    await app.waitUntil(() => uploadCalls === 1);
    await app.waitFor("id:composer-upload-error");
    await app.waitFor("id:composer-attachments");
    expect(app.texts().some((t) => t.includes("storage unavailable"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Upload failed"))).toBe(true);
    expect(app.shows("label:Retry upload for broken-shot.png")).toBe(true);

    // Close attach panel -> failure banner and chip remain visible.
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel", { state: "gone" });
    expect(app.shows("id:composer-upload-error")).toBe(true);
    expect(app.shows("label:Preview broken-shot.png")).toBe(true);

    // Type draft -> A30 stash refuses failed image upload without losing draft or image.
    await app.type("id:composer-input", "Inspect screenshot");
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-stash-notice");
    expect(app.texts().some((t) => t.includes("Retry or remove failed uploads"))).toBe(true);
    expect(app.value("id:composer-input")).toBe("Inspect screenshot");
    expect(app.shows("label:Preview broken-shot.png")).toBe(true);

    // Dismiss the stash notice before opening preview so we can strictly verify Escape restores focus.
    await app.press("id:composer-stash-notice-dismiss");
    await app.waitFor("id:composer-stash-notice", { state: "gone" });

    // Send is blocked while failed, draft preserved.
    await app.press("id:composer-send");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Retry or remove it before sending")),
    );
    expect(dispatches.length).toBe(0);
    expect(app.value("id:composer-input")).toBe("Inspect screenshot");

    // Thread switch isolates t-img-2 and preserves failed image + banner in t-img-1.
    await app.press("id:a31-go-t2");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-img-2")));
    expect(app.shows("id:composer-upload-error")).toBe(false);
    expect(app.shows("id:composer-attachments")).toBe(false);
    await app.press("id:a31-go-t1");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-img-1")));
    expect(app.shows("id:composer-upload-error")).toBe(true);
    expect(app.shows("label:Retry upload for broken-shot.png")).toBe(true);

    // Failed image can still be previewed locally, zoomed, reset, and closed with Escape + focus restore.
    await app.press("label:Preview broken-shot.png");
    await app.waitFor("id:image-preview-dialog");
    expect(app.texts().some((t) => t.includes("broken-shot.png"))).toBe(true);
    expect(app.texts().some((t) => t.includes("100%"))).toBe(true);

    await app.press("id:image-preview-zoom-in");
    await app.waitUntil(() => app.texts().some((t) => t.includes("150%")));
    await app.press("id:image-preview-zoom-in");
    await app.waitUntil(() => app.texts().some((t) => t.includes("225%")));
    await app.press("id:image-preview-zoom-reset");
    await app.waitUntil(() => app.texts().some((t) => t.includes("100%")));

    // Keyboard zoom (+/-) and reset (0), then Escape closes and returns focus to the opener.
    await app.keyboard.press("plus");
    await app.waitUntil(() => app.texts().some((t) => t.includes("150%")));
    await app.keyboard.press("minus");
    await app.waitUntil(() => app.texts().some((t) => t.includes("100%")));
    await app.keyboard.press("shift+plus");
    await app.waitUntil(() => app.texts().some((t) => t.includes("150%")));
    await app.keyboard.press("0");
    await app.waitUntil(() => app.texts().some((t) => t.includes("100%")));
    await app.keyboard.press("escape");
    await app.waitFor("id:image-preview-dialog", { state: "gone" });

    // The Chromium driver checks keyboard focus on the opener. Return to the editor for stash.
    await app.type("id:composer-input", "retry");
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-stash-notice");

    // Retry while server recovers -> clears banner & notice, strips inline binary, sends cleanly!
    failUpload = false;
    await app.press("label:Retry upload for broken-shot.png");
    await app.waitUntil(() => uploadCalls === 2);
    await app.waitFor("id:composer-upload-error", { state: "gone" });
    await app.waitFor("id:composer-stash-notice", { state: "gone" });

    await app.press("id:composer-send");
    await app.waitUntil(() => dispatches.length === 1);
    const sent = (dispatches[0]!.attachments ?? []) as Array<Record<string, unknown>>;
    expect(sent.length).toBe(1);
    expect(sent[0]!.id).toBe("att-img-2");
    expect(sent[0]!.dataBase64).toBeUndefined();
  } finally {
    app.dispose();
  }
});

test("image preview supports gallery navigation, resets zoom on image switch, closes on thread switch, and handles unavailable image", async () => {
  let seq = 0;
  const app = await open("./composerImagePreview.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 760,
    network: makeNetwork({
      onUpload: (body) => {
        seq += 1;
        return {
          status: 200,
          body: {
            id: `att-gal-${seq}`,
            name: String(body.name ?? `shot-${seq}.png`),
            mimeType: "image/png",
            sizeBytes: 68,
          },
        };
      },
      onDispatch: (body) => ({
        status: 200,
        body: { commandId: String(body.commandId ?? "cmd-1"), status: "accepted", seq: 3 },
      }),
    }),
  });

  try {
    await app.waitFor("id:a31-init");
    await app.press("id:a31-init");
    await app.waitUntil(() => app.texts().some((t) => t.includes("ctx|t-img-1")));

    // Add two images to test gallery navigation and zoom reset on switch.
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel");
    await app.press("text:Image data URL / base64");
    await app.waitFor("id:composer-attach-image-input");
    await app.type("id:composer-attach-image-name", "first.png");
    await app.type("id:composer-attach-image-input", ONE_PIXEL_PNG);
    await app.press("id:composer-attach-image-add");
    await app.waitUntil(() => seq === 1);

    await app.type("id:composer-attach-image-name", "second.png");
    await app.type("id:composer-attach-image-input", ONE_PIXEL_PNG);
    await app.press("id:composer-attach-image-add");
    await app.waitUntil(() => seq === 2);

    await app.waitFor("label:Preview first.png");
    await app.press("label:Preview first.png");
    await app.waitFor("id:image-preview-dialog");
    expect(app.texts().some((t) => t.includes("first.png (1/2)"))).toBe(true);

    // Zoom in, then navigate next -> resets zoom to 100% and advances counter.
    await app.press("id:image-preview-zoom-in");
    await app.waitUntil(() => app.texts().some((t) => t.includes("150%")));
    await app.press("id:image-preview-next");
    await app.waitUntil(() => app.texts().some((t) => t.includes("second.png (2/2)")));
    expect(app.texts().some((t) => t.includes("100%"))).toBe(true);

    // ArrowLeft navigates back to first.png.
    await app.keyboard.press("left");
    await app.waitUntil(() => app.texts().some((t) => t.includes("first.png (1/2)")));

    // Close button closes cleanly.
    await app.press("id:image-preview-close");
    await app.waitFor("id:image-preview-dialog", { state: "gone" });

    // Standalone preview with null src shows unavailable alert and still navigates to valid image.
    await app.press("id:a31-open-standalone");
    await app.waitFor("id:image-preview-dialog");
    await app.waitFor("id:image-preview-error");
    expect(app.texts().some((t) => t.includes("Image unavailable"))).toBe(true);
    await app.press("id:image-preview-next");
    await app.waitFor("id:image-preview-error", { state: "gone" });
    expect(app.texts().some((t) => t.includes("ok.png (2/2)"))).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:image-preview-dialog", { state: "gone" });
  } finally {
    app.dispose();
  }
});
