import { expect, open, test } from "nsh/test";

const envDescriptor = {
  environmentId: "env-attach",
  name: "Attach Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7330",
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

function baseNetwork(handlers: {
  onUpload: (body: Record<string, unknown>) => { status: number; body: unknown };
  onDispatch: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  return {
    "POST http://127.0.0.1:7330/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-1",
        accessToken: "tok-attach",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: envDescriptor,
      },
    }),
    "POST http://127.0.0.1:7330/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:7330/api/attachments": (req: { body?: string | null }) =>
      handlers.onUpload(parseBody(req.body)),
    "POST http://127.0.0.1:7330/api/rpc/dispatch": (req: { body?: string | null }) =>
      handlers.onDispatch(parseBody(req.body)),
  };
}

test("mixed file selection uploads raster images, documents, and SVG with proper MIME and sanitized names", async () => {
  const uploads: Array<Record<string, unknown>> = [];
  const dispatches: Array<Record<string, unknown>> = [];
  let uploadSeq = 0;

  const app = await open("./composerAttachments.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: baseNetwork({
      onUpload: (body) => {
        uploads.push(body);
        uploadSeq += 1;
        return {
          status: 200,
          body: {
            id: `att-srv-${uploadSeq}`,
            name: String(body.name ?? "file"),
            mimeType: String(body.mimeType ?? "application/octet-stream"),
            sizeBytes: 12,
          },
        };
      },
      onDispatch: (body) => {
        dispatches.push(body);
        return {
          status: 200,
          body: {
            commandId: String(body.commandId ?? "cmd-1"),
            status: "accepted",
            seq: 3,
          },
        };
      },
    }),
  });

  try {
    await app.waitFor("id:fixture-init");
    await app.press("id:fixture-init");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ready|")));

    await app.press("id:fixture-mock-mixed");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-pick-files");
    await app.press("id:composer-pick-files");

    // 4 valid uploads (png, pdf, docx, svg); 2 rejected (empty.txt, huge.pdf).
    await app.waitUntil(() => uploads.length === 4);
    expect(
      app.texts().some((t) => t.includes("accept=|multi=true")),
    ).toBe(true);
    expect(app.texts().some((t) => t.includes("empty.txt"))).toBe(true);
    expect(app.texts().some((t) => t.includes("1 more file skipped"))).toBe(true);

    // Confirm MIME normalization, sanitized filenames, and no inline data URL prefix.
    const byName = new Map(uploads.map((u) => [String(u.name), u]));
    expect(byName.get("quarterly report.pdf")?.mimeType).toBe("application/pdf");
    expect(byName.get("quarterly report.pdf")?.dataBase64).toBe("JVBERi0xLjQ=");
    expect(byName.get("spec.docx")?.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(byName.get("vector.svg")?.mimeType).toBe("image/svg+xml");
    expect(byName.get("diagram.png")?.mimeType).toBe("image/png");

    // Wait for all chips to render and send the message.
    await app.waitFor("id:composer-attachments");
    await app.type("id:composer-input", "Review these attachments");
    await app.press("id:composer-send");
    await app.waitUntil(() => dispatches.length === 1);

    const sentAttachments = (dispatches[0]!.attachments ?? []) as Array<Record<string, unknown>>;
    expect(sentAttachments.length).toBe(4);
    for (const att of sentAttachments) {
      expect(String(att.id).startsWith("att-srv-")).toBe(true);
      expect(att.dataBase64).toBeUndefined();
    }
  } finally {
    app.dispose();
  }
});

test("document upload failure blocks sending without inline fallback, survives panel close, supports retry and remove", async () => {
  let failUploads = true;
  let nativeBytes: unknown;
  let uploadCalls = 0;
  const dispatches: Array<Record<string, unknown>> = [];

  const app = await open("./composerAttachments.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 760,
    network: baseNetwork({
      onUpload: (body) => {
        uploadCalls += 1;
        if (body.name === "native.pdf") nativeBytes = body.dataBase64;
        if (failUploads) {
          return {
            status: 500,
            body: { code: "internal", message: "disk full", retryable: true },
          };
        }
        return {
          status: 200,
          body: {
            id: "att-srv-retry-ok",
            name: String(body.name ?? "budget.pdf"),
            mimeType: "application/pdf",
            sizeBytes: 10,
          },
        };
      },
      onDispatch: (body) => {
        dispatches.push(body);
        return {
          status: 200,
          body: {
            commandId: String(body.commandId ?? "cmd-1"),
            status: "accepted",
            seq: 3,
          },
        };
      },
    }),
  });

  try {
    await app.waitFor("id:fixture-init");
    await app.press("id:fixture-init");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ready|")));

    await app.press("id:fixture-mock-doc");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-pick-files");
    await app.press("id:composer-pick-files");

    // Upload fails -> error banner visible, chip shows Upload failed.
    await app.waitUntil(() => uploadCalls === 1);
    await app.waitFor("id:composer-upload-error");
    expect(app.texts().some((t) => t.includes("disk full"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Upload failed"))).toBe(true);

    // Close attach panel -> upload error banner remains visible!
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel", { state: "gone" });
    expect(app.shows("id:composer-upload-error")).toBe(true);

    // Attempt to send -> blocked, zero RPC dispatches, draft preserved!
    await app.type("id:composer-input", "Please summarize");
    await app.press("id:composer-send");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Retry or remove it before sending")),
    );
    expect(dispatches.length).toBe(0);
    expect(app.value("id:composer-input")).toBe("Please summarize");

    // Retry while server recovers -> succeeds, error clears, send succeeds without inline binary.
    failUploads = false;
    await app.press("label:Retry upload for budget.pdf");
    await app.waitUntil(() => uploadCalls === 2);
    await app.waitFor("id:composer-upload-error", { state: "gone" });

    await app.press("id:composer-send");
    await app.waitUntil(() => dispatches.length === 1);
    const sent = (dispatches[0]!.attachments ?? []) as Array<Record<string, unknown>>;
    expect(sent.length).toBe(1);
    expect(sent[0]!.id).toBe("att-srv-retry-ok");
    expect(sent[0]!.dataBase64).toBeUndefined();

    // Fail again then remove -> unblocks send cleanly.
    failUploads = true;
    await app.press("id:composer-attach");
    await app.press("id:composer-pick-files");
    await app.waitUntil(() => uploadCalls === 3);
    await app.waitFor("id:composer-upload-error");
    await app.press("label:Remove budget.pdf");
    await app.waitFor("id:composer-upload-error", { state: "gone" });
    await app.waitFor("id:composer-attachments", { state: "gone" });

    // Exercise NSH's own picker and File implementation without a DOM.
    await app.press("id:fixture-mock-unavailable");
    failUploads = false;
    app.onPick(() => [{ name: "native.pdf", type: "application/pdf", data: new Uint8Array([0, 255, 1, 2]) }]);
    await app.press("id:composer-pick-files");
    await app.waitUntil(() => uploadCalls === 4);
    expect(nativeBytes).toBe("AP8BAg==");
    await app.press("label:Remove native.pdf");
    app.onPick(() => []);
    await app.press("id:composer-pick-files");
    await app.waitFor("id:composer-attachments", { state: "gone" });
    await app.type("id:composer-attach-file-input", "docs/spec.pdf");
    await app.press("id:composer-attach-file-add");
    await app.waitFor("id:composer-attachments");
    expect(app.texts().some((t) => t.includes("spec.pdf"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("queued message send also blocks failed document uploads and preserves image data URL paste", async () => {
  let uploadCalls = 0;
  const dispatches: Array<Record<string, unknown>> = [];

  const app = await open("./composerAttachments.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 760,
    network: baseNetwork({
      onUpload: (body) => {
        uploadCalls += 1;
        if (String(body.name) === "budget.pdf") {
          return {
            status: 413,
            body: { code: "payload_too_large", message: "too big", retryable: false },
          };
        }
        return {
          status: 200,
          body: {
            id: "att-img-1",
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
    await app.waitFor("id:fixture-init-running");
    await app.press("id:fixture-init-running");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ready|")));

    await app.press("id:fixture-mock-doc");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-pick-files");
    await app.press("id:composer-pick-files");

    await app.waitUntil(() => uploadCalls === 1);
    await app.waitFor("id:composer-upload-error");
    expect(app.texts().some((t) => t.includes("exceeds the server upload limit"))).toBe(true);

    await app.type("id:composer-input", "Keep the attachment");
    await app.press("id:composer-steer");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Steering only sends text")));
    expect(dispatches.length).toBe(0);
    expect(app.value("id:composer-input")).toBe("Keep the attachment");

    // Switch to queue mode (active run + attachment) and attempt to queue -> blocked!
    await app.press("id:composer-run-mode-toggle");
    await app.waitFor("id:composer-queue");
    await app.press("id:composer-queue");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Retry or remove it before sending")),
    );
    expect(dispatches.length).toBe(0);

    // Remove failed doc, paste raster image data URL via image tab, and queue successfully.
    await app.press("label:Remove budget.pdf");
    await app.waitFor("id:composer-upload-error", { state: "gone" });
    await app.press("text:Image data URL / base64");
    await app.waitFor("id:composer-attach-image-input");
    await app.type("id:composer-attach-image-name", "shot.png");
    await app.type(
      "id:composer-attach-image-input",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    );
    await app.press("id:composer-attach-image-add");
    await app.waitUntil(() => uploadCalls === 2);
    await app.waitFor("id:composer-attachments");
    await app.press("id:composer-queue");
    await app.waitUntil(() => dispatches.length === 1);
    expect(dispatches[0]!.queueIfRunning).toBe(true);
    const queued = (dispatches[0]!.attachments ?? []) as Array<Record<string, unknown>>;
    expect(queued.length).toBe(1);
    expect(queued[0]!.id).toBe("att-img-1");
  } finally {
    app.dispose();
  }
});
