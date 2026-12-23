import { expect, open, test } from "nsh/test";

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7360/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-md",
        accessToken: "tok-md",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-md",
          name: "Markdown Lab",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7360",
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

test("streaming code blocks, mermaid/svg fallbacks, wrap toggle, copy, and isolated HTML preview dialog", async () => {
  const app = await open("./markdownExtensions.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:markdown-code-block-html");
    expect(app.shows("id:markdown-code-streaming")).toBe(true);
    expect(app.shows("id:markdown-code-preview")).toBe(false);
    expect(app.texts()).toContain("card.html");

    await app.press("id:md-finish-stream");
    await app.waitFor("id:markdown-code-preview");
    expect(app.shows("id:markdown-code-streaming")).toBe(false);
    expect(app.shows("id:markdown-code-mermaid-notice")).toBe(true);
    expect(app.shows("id:markdown-code-svg-notice")).toBe(true);
    expect(app.shows("id:markdown-blocked-image")).toBe(true);
    expect(app.texts().some((text) => text.includes("[Image blocked: md-img]"))).toBe(true);

    // Toggle word wrap on HTML block and copy HTML + Mermaid sources.
    await app.press("id:markdown-code-wrap-html");
    await app.press("id:markdown-code-copy-html");
    await app.waitUntil(() => app.texts().includes("copied:1"));
    expect(app.texts().some((t) => t.includes("<script>alert(1)</script>"))).toBe(true);
    await app.press("id:markdown-code-copy-mermaid");
    await app.waitUntil(() => app.texts().includes("copied:2"));
    expect(app.texts().some((t) => t.includes("graph LR"))).toBe(true);

    // Open isolated HTML preview dialog.
    await app.press("id:markdown-code-preview");
    await app.waitFor("id:html-preview-dialog");
    expect(app.shows("id:html-preview-isolated-badge")).toBe(true);
    expect(app.shows("id:html-preview-surface")).toBe(true);
    expect(app.texts()).toContain("card.html");
    expect(
      app.texts().some((t) => t.includes("Blocked/stripped:") && t.includes("script")),
    ).toBe(true);
    expect(app.texts().some((t) => t.includes("[Image blocked: tracking pixel]"))).toBe(true);
    // Ensure raw script content is NOT rendered in static preview surface text.
    expect(app.shows("id:html-preview-source")).toBe(false);
    // Stripped link text inside preview is non-pressable and triggers no navigation or file read.
    expect(app.texts()).toContain("Safe body host file");
    await expect(app.press("text:host file")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_NOT_FOUND",
    });
    expect(app.texts()).toContain("links:");

    // Zoom controls across 25%–200% and reset.
    expect(app.texts()).toContain("100%");
    await app.press("id:html-preview-zoom-out");
    await app.waitUntil(() => app.texts().includes("75%"));
    await app.press("id:html-preview-zoom-out");
    await app.press("id:html-preview-zoom-out");
    await app.waitUntil(() => app.texts().includes("25%"));
    await expect(app.press("id:html-preview-zoom-out")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });
    await app.press("id:html-preview-zoom-reset");
    await app.waitUntil(() => app.texts().includes("100%"));
    await app.press("id:html-preview-zoom-in");
    await app.waitUntil(() => app.texts().includes("125%"));

    // Toggle to Source mode and copy source.
    await app.press("id:html-preview-tab-source");
    await app.waitFor("id:html-preview-source");
    await app.press("id:html-preview-copy");
    await app.waitUntil(() => app.texts().includes("copied:3"));

    // Close via Escape.
    await app.keyboard.press("escape");
    await app.waitFor("id:html-preview-dialog", { state: "gone" });

    // Script-only HTML defaults to Source view instead of empty preview.
    await app.press("id:md-open-script-only");
    await app.waitFor("id:html-preview-source");
    await app.press("id:html-preview-tab-preview");
    await app.waitFor("id:html-preview-empty");
    await app.press("id:html-preview-close");
    await app.waitFor("id:html-preview-dialog", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("Timeline integrates Markdown extensions while preserving A37 minimap and assistant copy", async () => {
  const app = await open("./markdownExtensions.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:md-init-timeline");
    await app.press("id:md-init-timeline");
    await app.waitUntil(() => app.texts().includes("ready"));

    expect(app.shows("id:timeline-minimap")).toBe(true);
    expect(app.shows("id:markdown-code-preview")).toBe(true);
    expect(app.shows("id:markdown-code-mermaid-notice")).toBe(true);
    expect(app.shows("id:markdown-blocked-image")).toBe(true);
    expect(app.shows("id:copy-assistant-a-1")).toBe(true);

    await app.press("id:markdown-code-preview");
    await app.waitFor("id:html-preview-dialog");
    expect(app.texts()).toContain("demo.html");
    expect(app.texts().some((t) => t.includes("Preview Heading"))).toBe(true);
    expect(app.texts().some((t) => t.includes("[Image blocked: tracker]"))).toBe(true);
    await app.press("id:html-preview-close");
    await app.waitFor("id:html-preview-dialog", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("A40 timeline opens bounded read chunks and sends the first line to the inspector", async () => {
  const app = await open("./markdownExtensions.fixture.tsx", {
    platform: "linux", width: 1120, height: 900, network: makeNetwork(),
  });
  try {
    await app.press("id:md-init-timeline");
    await app.waitFor("id:work-group-wg:read-test");
    await app.press("id:work-group-wg:read-test");
    await app.press("id:tool-call-toggle-read-test");
    await app.waitFor("id:file-read-region");
    expect(app.texts()).toContain("L11-35");
    await app.press("id:file-read-more");
    expect(app.shows("id:file-read-more")).toBe(false);
    await app.press("id:file-read-open");
    expect(app.texts()).toContain("links:file:hello.ts:11");
  } finally {
    app.dispose();
  }
});
