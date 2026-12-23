import { expect, open, test } from "nsh/test";

function makeDescriptor(envId: string, name: string, port: number) {
  return {
    environmentId: envId,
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

function makeNetwork(options?: {
  onUpload?: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  let seq = 0;
  const pairHandler = (envId: string, name: string, port: number) => () => ({
    status: 200,
    body: {
      sessionId: `sess-${envId}`,
      accessToken: `tok-${envId}`,
      maxRuntimeMode: "approval-required",
      expiresAt: "2027-01-01T00:00:00Z",
      scopes: ["orchestration:read", "orchestration:operate"],
      environment: makeDescriptor(envId, name, port),
    },
  });

  return {
    "POST http://127.0.0.1:7361/api/pairing/exchange": pairHandler("env-alpha", "Alpha", 7361),
    "POST http://127.0.0.1:7362/api/pairing/exchange": pairHandler("env-beta", "Beta", 7362),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:*/api/attachments": (req: { body?: string | null }) => {
      const body =
        typeof req.body === "string" && req.body !== ""
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
      if (options?.onUpload) return options.onUpload(body);
      seq += 1;
      return {
        status: 200,
        body: {
          id: `att-srv-${seq}`,
          name: String(body.name ?? "file"),
          mimeType: String(body.mimeType ?? "application/octet-stream"),
          sizeBytes: 12,
        },
      };
    },
    "HEAD http://127.0.0.1:*/api/attachments/*": () => ({
      status: 200,
      body: "",
    }),
  };
}

test("stashes multiple text, image, document, and workspace-file drafts, merges on restore, and persists across reopen", async () => {
  const initial = await open("./composerStash.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork(),
  });

  let savedStorage: Record<string, string>;
  try {
    await initial.waitFor("id:st-init-fresh");
    await initial.press("id:st-init-fresh");
    await initial.waitUntil(() => initial.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));

    // Entry 1: text + uploaded pdf + uploaded png + workspace file
    await initial.press("id:st-mock-mixed");
    await initial.press("id:composer-attach");
    await initial.waitFor("id:composer-pick-files");
    await initial.press("id:composer-pick-files");
    await initial.waitUntil(() => initial.texts().some((t) => t.includes("uploads=2")));
    await initial.type("id:composer-attach-file-input", "src/ui/Timeline.tsx");
    await initial.press("id:composer-attach-file-add");
    await initial.waitUntil(() => initial.texts().some((t) => t.includes("Timeline.tsx")));
    await initial.type("id:composer-input", "Review bundle");
    await initial.keyboard.press("mod+s");
    await initial.waitUntil(() => initial.value("id:composer-input") === "");
    await initial.waitFor("id:composer-attachments", { state: "gone" });
    expect(initial.shows("id:composer-stash-count")).toBe(true);
    expect(initial.texts().includes("1")).toBe(true);

    // Entry 2: attachment-only draft (markdown doc + png image, no text)
    await initial.press("id:st-mock-img-doc");
    await initial.press("id:composer-attach");
    await initial.waitFor("id:composer-pick-files");
    await initial.press("id:composer-pick-files");
    await initial.waitUntil(() => initial.texts().some((t) => t.includes("uploads=4")));
    await initial.press("id:composer-stash-draft");
    await initial.waitFor("id:composer-stash-current");
    await initial.press("id:composer-stash-current");
    await initial.waitFor("id:composer-attachments", { state: "gone" });
    await initial.waitUntil(() => initial.texts().includes("Stashed drafts (2)"));
    expect(initial.texts().some((t) => t.includes("(2 attachments)"))).toBe(true);

    // Save storage for cold reopen test, then test merge-on-restore right here.
    await initial.wait(50);
    savedStorage = initial.storage();

    // Add existing draft text + workspace file before restoring both entries.
    await initial.press("id:composer-attach");
    await initial.waitFor("id:composer-attach-file-input");
    await initial.type("id:composer-attach-file-input", "src/keep.ts");
    await initial.press("id:composer-attach-file-add");
    await initial.type("id:composer-input", "existing note");
    await initial.waitUntil(() => !initial.shows("id:composer-stashed-drafts"));

    // Open stash drawer via button and restore entry with text+mixed attachments first.
    await initial.press("id:composer-stash-draft");
    await initial.waitFor("id:composer-stashed-drafts");
    await initial.press("label:Restore stashed draft: Review bundle");
    await initial.waitUntil(() => initial.value("id:composer-input") === "existing note\n\nReview bundle");
    expect(initial.texts().some((t) => t.includes("keep.ts"))).toBe(true);
    expect(initial.texts().some((t) => t.includes("report.pdf"))).toBe(true);
    expect(initial.texts().some((t) => t.includes("shot.png"))).toBe(true);
    expect(initial.texts().some((t) => t.includes("Timeline.tsx"))).toBe(true);
    // Drawer stays open with the remaining attachment-only entry.
    expect(initial.shows("id:composer-stashed-drafts")).toBe(true);

    // Restore the attachment-only entry: text unchanged, new attachments appended, drawer closes.
    await initial.press("label:Restore stashed draft: (2 attachments)");
    await initial.waitFor("id:composer-stashed-drafts", { state: "gone" });
    expect(initial.value("id:composer-input")).toBe("existing note\n\nReview bundle");
    expect(initial.texts().some((t) => t.includes("notes.md"))).toBe(true);
    expect(initial.texts().some((t) => t.includes("pixel.png"))).toBe(true);
  } finally {
    initial.dispose();
  }

  // Cold reopen in a fresh engine instance preserves structured stash entries & attachments.
  const reopened = await open("./composerStash.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    storage: savedStorage,
    network: makeNetwork(),
  });
  try {
    await reopened.waitFor("id:st-init-reopen");
    await reopened.press("id:st-init-reopen");
    await reopened.waitUntil(() => reopened.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));
    await reopened.waitFor("id:composer-stash-draft");
    await reopened.press("id:composer-stash-draft");
    await reopened.waitFor("id:composer-stashed-drafts");
    expect(reopened.texts().some((t) => t.includes("Review bundle"))).toBe(true);
    expect(reopened.texts().some((t) => t.includes("(2 attachments)"))).toBe(true);
  } finally {
    reopened.dispose();
  }
});

test("preserves uploading and failed attachments across thread/env switches and blocks stashing them", async () => {
  const app = await open("./composerStash.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork(),
  });

  try {
    await app.waitFor("id:st-init-fresh");
    await app.press("id:st-init-fresh");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));

    // Start a held document upload in env-alpha / t-shared.
    await app.press("id:st-toggle-hold-upload");
    await app.press("id:st-mock-doc");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-pick-files");
    await app.press("id:composer-pick-files");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Uploading…")));
    await app.type("id:composer-input", "alpha-with-uploading-doc");

    // Stashing while uploading is refused and keeps draft + attachment intact.
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-stash-notice");
    expect(app.texts().some((t) => t.includes("Wait for attachments to finish uploading"))).toBe(true);
    expect(app.value("id:composer-input")).toBe("alpha-with-uploading-doc");
    expect(app.shows("id:composer-attachments")).toBe(true);

    // Switch to env-beta / t-shared (same threadId!) -> completely isolated.
    await app.press("id:st-go-beta-shared");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-beta|t-shared")));
    expect(app.value("id:composer-input")).toBe("");
    expect(app.shows("id:composer-attachments")).toBe(false);
    expect(app.shows("id:composer-stash-notice")).toBe(false);
    expect(app.shows("id:composer-upload-error")).toBe(false);

    // Reject alpha's in-flight upload while viewing beta -> beta sees NO error.
    await app.press("id:st-reject-upload");
    await app.wait(40);
    expect(app.shows("id:composer-upload-error")).toBe(false);
    expect(app.shows("id:composer-attachments")).toBe(false);

    // Stash a separate draft in beta.
    await app.type("id:composer-input", "beta-only-stash");
    await app.keyboard.press("mod+s");
    await app.waitUntil(() => app.value("id:composer-input") === "");

    // Return to env-alpha / t-shared -> failed upload, error banner, Retry button & draft are ALL preserved!
    await app.press("id:st-go-alpha-shared");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));
    expect(app.value("id:composer-input")).toBe("alpha-with-uploading-doc");
    expect(app.shows("id:composer-attachments")).toBe(true);
    expect(app.shows("id:composer-upload-error")).toBe(true);
    expect(app.texts().some((t) => t.includes("Upload failed"))).toBe(true);
    // Beta's stash is NOT visible in alpha.
    expect(app.shows("id:composer-stash-draft")).toBe(false);

    // Stashing while upload is failed is refused and preserves the failed attachment.
    await app.press("id:composer-stash-notice-dismiss");
    await app.waitFor("id:composer-stash-notice", { state: "gone" });
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-stash-notice");
    expect(app.texts().some((t) => t.includes("Retry or remove failed uploads"))).toBe(true);
    expect(app.shows("id:composer-attachments")).toBe(true);

    // Retry upload and let it succeed -> notice clears, and stashing succeeds!
    await app.press("label:Retry upload for budget.pdf");
    await app.wait(20);
    await app.press("id:st-resolve-upload");
    await app.waitFor("id:composer-upload-error", { state: "gone" });
    await app.waitFor("id:composer-stash-notice", { state: "gone" });
    await app.type("id:composer-input", " ready");
    await app.keyboard.press("mod+s");
    await app.waitUntil(() => app.value("id:composer-input") === "");
    await app.waitFor("id:composer-attachments", { state: "gone" });
    await app.waitFor("id:composer-stash-draft");
  } finally {
    app.dispose();
  }
});

test("warns on expired/dropped attachments, refuses cross-env restore, aborts restore on switch, and supports keyboard navigation", async () => {
  const alphaKey = JSON.stringify(["env-alpha", "t-shared"]);
  const storage: Record<string, string> = {
    [`cgear.composer.stash.${alphaKey}`]: JSON.stringify([
      {
        id: "st-expired",
        createdAt: "2026-12-23T00:00:00Z",
        prompt: "keep prompt",
        environmentId: "env-alpha",
        attachments: [
          { id: "att-gone", name: "expired.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
          { id: "att-valid", name: "valid.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
        ],
        droppedImageNames: ["huge.png"],
        unreadableImageNames: [],
      },
      {
        id: "st-other-env",
        createdAt: "2026-12-23T00:01:00Z",
        prompt: "from other host",
        environmentId: "env-foreign",
        attachments: [
          { id: "att-foreign", name: "remote.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
        ],
        droppedImageNames: [],
        unreadableImageNames: [],
      },
      {
        id: "st-kb",
        createdAt: "2026-12-23T00:02:00Z",
        prompt: "keyboard entry",
        environmentId: "env-alpha",
        attachments: [],
        droppedImageNames: [],
        unreadableImageNames: [],
      },
    ]),
  };

  const app = await open("./composerStash.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    storage,
    network: makeNetwork(),
  });

  try {
    await app.waitFor("id:st-init-reopen");
    await app.press("id:st-init-reopen");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));
    await app.press("id:st-mark-gone");

    // Open stash drawer: check badges for dropped image and foreign environment.
    await app.waitFor("id:composer-stash-draft");
    await app.press("id:composer-stash-draft");
    await app.waitFor("id:composer-stashed-drafts");
    expect(app.texts().some((t) => t.includes("1 image dropped"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Other env"))).toBe(true);

    // Cross-env restore is refused and keeps entry intact.
    await app.press("label:Restore stashed draft: from other host");
    await app.waitFor("id:composer-stash-notice");
    expect(app.texts().some((t) => t.includes("belong to another environment"))).toBe(true);
    expect(app.texts().some((t) => t.includes("from other host"))).toBe(true);

    // Hold HEAD verify, start restoring st-expired, switch thread before verify resolves -> aborted cleanly!
    await app.press("id:st-toggle-hold-verify");
    await app.press("label:Restore stashed draft: keep prompt");
    await app.press("label:Restore stashed draft: keep prompt");
    expect(app.texts().some(t => t.endsWith("|checks=2"))).toBe(true);
    await app.press("id:st-go-alpha-other");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|t-other")));
    await app.press("id:st-release-verify");
    await app.wait(40);
    expect(app.value("id:composer-input")).toBe("");
    expect(app.shows("id:composer-attachments")).toBe(false);

    // Switch back to t-shared: st-expired is still present, now restore it normally.
    await app.press("id:st-go-alpha-shared");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|t-shared")));
    await app.waitFor("id:composer-stashed-drafts");
    await app.press("label:Restore stashed draft: keep prompt");
    await app.waitUntil(() => app.value("id:composer-input") === "keep prompt");
    expect(app.shows("label:Remove valid.pdf")).toBe(true);
    expect(app.shows("label:Remove expired.pdf")).toBe(false);
    expect(app.texts().some((t) => t.includes("expired.pdf expired or was removed"))).toBe(true);
    expect(app.texts().some((t) => t.includes("huge.png"))).toBe(true);

    // Clear restored draft & attachment so mod+s toggles the stash drawer for keyboard navigation.
    await app.press("label:Remove valid.pdf");
    await app.waitFor("id:composer-attachments", { state: "gone" });
    await app.clear("id:composer-input");
    await app.press("id:composer-stash-draft");
    await app.waitFor("id:composer-stashed-drafts");
    await app.keyboard.press("escape");
    await app.waitFor("id:composer-stashed-drafts", { state: "gone" });
    // After Escape restores focus to composer-input, mod+s reopens the drawer.
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-stashed-drafts");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.value("id:composer-input") === "keyboard entry");

    // Mod+Backspace deletes the remaining foreign entry when stash drawer is opened.
    await app.clear("id:composer-input");
    await app.press("id:composer-stash-draft");
    await app.waitFor("id:composer-stashed-drafts");
    await app.keyboard.press("mod+backspace");
    await app.waitFor("id:composer-stashed-drafts", { state: "gone" });
    expect(app.shows("id:composer-stash-draft")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("stashing a quote preserves its outgoing multiline prefix exactly once", async () => {
  const app = await open("./composerStash.fixture.tsx", {
    platform: "linux", width: 1100, height: 760, network: makeNetwork(),
  });
  try {
    await app.press("id:st-init-fresh");
    await app.waitFor("id:composer-input");
    await app.press("id:st-quote");
    await app.waitFor("id:composer-quote-preview");
    await app.type("id:composer-input", "follow up");
    await app.keyboard.press("mod+s");
    await app.waitFor("id:composer-quote-preview", { state: "gone" });
    await app.waitUntil(() => app.value("id:composer-input") === "");
    await app.keyboard.press("mod+s");
    await app.waitUntil(() => app.value("id:composer-input") === "> line 1\n> line 2\n\nfollow up");
    expect(app.shows("id:composer-quote-preview")).toBe(false);
  } finally {
    app.dispose();
  }
});
