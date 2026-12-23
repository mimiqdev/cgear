import { expect, open, test, type App } from "nsh/test";


async function replaceInput(app: App, selector: string, value: string): Promise<void> {
  await app.type(selector, "");
  await app.keyboard.press("ctrl+a");
  await app.keyboard.press("backspace");
  await app.type(selector, value);
}

function makeNetwork(options?: {
  onRead?: (path: string) => { status: number; body: unknown };
  onWrite?: (body: Record<string, unknown>) => { status: number; body: unknown };
}) {
  return {
    "POST http://127.0.0.1:7360/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-b33",
        accessToken: "tok-b33",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-b33",
          name: "B33 Lab",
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
    "GET http://127.0.0.1:7360/api/threads/*/files/read*": (req: { url: string }) => {
      expect(req.url).toContain("allowMissing=true");
      const idx = req.url.indexOf("path=");
      const path = idx >= 0 ? decodeURIComponent(req.url.slice(idx + 5).split("&")[0] ?? "") : "";
      if (options?.onRead) return options.onRead(path);
      return {
        status: 200,
        body: { path, exists: false, content: "", sha256: "", sizeBytes: 0, binary: false, truncated: false },
      };
    },
    "POST http://127.0.0.1:7360/api/threads/*/files/write": (req: { body?: string }) => {
      const parsed = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
      if (options?.onWrite) return options.onWrite(parsed);
      return {
        status: 200,
        body: {
          path: parsed.path,
          sha256: "abc123",
          conflict: false,
        },
      };
    },
  };
}

test("standalone ProposedPlanCard handles streaming, collapse/expand, citation jump expand, A38 preview, copy/quote, and safe save conflict guards", async () => {
  const app = await open("./proposedPlan.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitFor("id:plan-demo-card");
    expect(app.shows("id:plan-demo-streaming")).toBe(true);
    expect(app.texts()).toContain("Draft");
    await expect(app.press("id:plan-demo-save")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });

    // Finish streaming with a long plan containing a fenced HTML snippet.
    await app.press("id:b33-finish-long");
    await app.waitFor("id:plan-demo-toggle");
    expect(app.shows("id:plan-demo-streaming")).toBe(false);
    expect(app.texts()).toContain("Active");
    expect(app.texts()).toContain("Migrate Scheduler Queue");
    expect(app.shows("id:plan-demo-collapsed-body")).toBe(true);
    expect(app.texts().some((t) => t.includes("Step 22"))).toBe(false);

    // Manual expand & collapse.
    await app.press("id:plan-demo-toggle");
    await app.waitFor("id:plan-demo-body");
    expect(app.texts().some((t) => t.includes("Step 22"))).toBe(true);
    expect(app.shows("id:markdown-code-preview")).toBe(true);
    await app.press("id:markdown-code-preview");
    await app.waitFor("id:html-preview-dialog");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:html-preview-dialog"));

    // Collapse, then auto-expand on A39 citation jump 1; manual collapse stays collapsed until jump 2.
    await app.press("id:plan-demo-toggle");
    await app.waitFor("id:plan-demo-collapsed-body");
    await app.press("id:b33-jump-1");
    await app.waitFor("id:plan-demo-body");
    await app.press("id:plan-demo-toggle");
    await app.waitFor("id:plan-demo-collapsed-body");
    await app.press("id:b33-jump-2");
    await app.waitFor("id:plan-demo-body");

    // Copy and quote actions.
    await app.press("id:plan-demo-copy");
    await app.waitUntil(() => app.texts().includes("copied:1"));
    await app.press("id:plan-demo-quote");
    await app.waitUntil(() => app.texts().includes("quoted:1"));

    // Invalid relative path is rejected locally with zero network calls.
    await app.press("id:plan-demo-save");
    await app.waitFor("id:plan-demo-save-dialog");
    await replaceInput(app, "id:plan-demo-save-path-input", "../escape.md");
    await app.press("id:plan-demo-save-submit");
    await app.waitFor("id:plan-demo-save-error");
    expect(app.texts()).toContain("reads:0");
    expect(app.texts()).toContain("writes:0");
    await app.press("id:plan-demo-save-close");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-dialog"));

    // 403 read error aborts without writing.
    await app.press("id:b33-scenario-forbidden");
    await app.press("id:plan-demo-save");
    await app.waitFor("id:plan-demo-save-dialog");
    await replaceInput(app, "id:plan-demo-save-path-input", "docs/plan.md");
    await app.press("id:plan-demo-save-submit");
    await app.waitUntil(() => app.texts().includes("reads:1"));
    await app.waitFor("id:plan-demo-save-error");
    expect(app.texts()).toContain("writes:0");
    await app.press("id:plan-demo-save-close");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-dialog"));

    // Existing 0-byte empty file triggers conflict confirmation instead of silent overwrite.
    await app.press("id:b33-scenario-empty");
    await app.press("id:plan-demo-save");
    await app.waitFor("id:plan-demo-save-dialog");
    await app.press("id:plan-demo-save-submit");
    await app.waitFor("id:plan-demo-save-conflict");
    expect(app.texts().some((t) => t.includes("[Empty file]"))).toBe(true);
    expect(app.texts()).toContain("writes:0");

    // Editing path clears stale conflict.
    await replaceInput(app, "id:plan-demo-save-path-input", "docs/new-plan.md");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-conflict"));
    await app.press("id:plan-demo-save-close");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-dialog"));

    // Race condition (absent on read, conflict:true on write) prompts instead of overwriting.
    await app.press("id:b33-scenario-race");
    await app.press("id:plan-demo-save");
    await app.waitFor("id:plan-demo-save-dialog");
    await app.press("id:plan-demo-save-submit");
    await app.waitFor("id:plan-demo-save-conflict");
    expect(app.texts().some((t) => t.includes("File changed on disk"))).toBe(true);
    expect(app.texts().some((t) => t.includes('"createOnly":true'))).toBe(true);
    await app.press("id:plan-demo-save-close");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-dialog"));

    // Double conflict: overwrite uses observed sha256; second change re-prompts; next confirm succeeds.
    await app.press("id:b33-scenario-double");
    await app.press("id:plan-demo-save");
    await app.waitFor("id:plan-demo-save-dialog");
    await app.press("id:plan-demo-save-submit");
    await app.waitFor("id:plan-demo-save-conflict");
    expect(app.texts().some((t) => t.includes("Keep me safe"))).toBe(true);
    await app.press("id:plan-demo-save-overwrite");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Updated again on disk")));
    expect(app.texts().some((t) => t.includes("aaaa1111bbbb2222"))).toBe(true);
    await app.press("id:plan-demo-save-overwrite");
    await app.waitUntil(() => !app.shows("id:plan-demo-save-dialog"));
    await app.waitFor("id:plan-demo-saved-banner");
    expect(app.texts().some((t) => t.includes("Saved to docs/new-plan.md"))).toBe(true);
    expect(app.texts().some((t) => t.includes("9999888877776666"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("Timeline integrates ProposedPlanCard strictly for plan-mode tags, preserves A38/A39, and guards save conflicts", async () => {
  let missingThread = true;
  const seenWrites: Array<Record<string, unknown>> = [];
  const app = await open("./proposedPlan.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork({
      onRead: (path) => missingThread ? {
        status: 404,
        body: { code: "thread_not_found", message: "Thread not found", retryable: false },
      } : ({
        status: 200,
        body: {
          path,
          content: "# Existing workspace plan\n",
          sha256: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          exists: true,
          truncated: false,
          sizeBytes: 25,
          binary: false,
        },
      }),
      onWrite: (body) => {
        seenWrites.push(body);
        return {
          status: 200,
          body: {
            path: body.path,
            sha256: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
            conflict: false,
          },
        };
      },
    }),
  });
  try {
    await app.waitFor("id:b33-init-timeline");
    await app.press("id:b33-init-timeline");
    await app.waitFor("id:proposed-plan-a-plan-0-card");

    // Default-mode tagged text and plan-mode ordinary Markdown are NOT turned into plan cards.
    expect(app.shows("id:proposed-plan-a-default-tag-0-card")).toBe(false);
    expect(app.shows("id:proposed-plan-a-ordinary-md-0-card")).toBe(false);
    expect(app.shows("id:copy-assistant-a-plan")).toBe(true);
    expect(app.shows("id:quote-assistant-a-plan")).toBe(true);

    // Quote the plan via card action, expand/verify A38, collapse, then jump via A39 citation.
    await app.press("id:proposed-plan-a-plan-0-quote");
    await app.waitUntil(() => app.texts().includes("citations:1"));
    await app.press("id:b33-jump-citation");
    await app.waitFor("id:proposed-plan-a-plan-0-body");
    expect(app.shows("id:markdown-code-preview")).toBe(true);

    // Open Save dialog, verify Escape closes only dialog without closing Timeline search.
    await app.keyboard.press("mod+f");
    await app.waitFor("id:timeline-search-bar");
    await app.press("id:proposed-plan-a-plan-0-save");
    await app.waitFor("id:proposed-plan-a-plan-0-save-dialog");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:proposed-plan-a-plan-0-save-dialog"));
    expect(app.shows("id:timeline-search-bar")).toBe(true);

    // Re-open Save dialog, hit conflict on existing workspace file, confirm overwrite.
    await app.press("id:proposed-plan-a-plan-0-save");
    await app.waitFor("id:proposed-plan-a-plan-0-save-dialog");
    await app.press("id:proposed-plan-a-plan-0-save-submit");
    await app.waitFor("id:proposed-plan-a-plan-0-save-error");
    expect(seenWrites.length).toBe(0);
    missingThread = false;
    await app.press("id:proposed-plan-a-plan-0-save-submit");
    await app.waitFor("id:proposed-plan-a-plan-0-save-conflict");
    expect(seenWrites.length).toBe(0);
    await app.press("id:proposed-plan-a-plan-0-save-overwrite");
    await app.waitUntil(() => !app.shows("id:proposed-plan-a-plan-0-save-dialog"));
    await app.waitFor("id:proposed-plan-a-plan-0-saved-banner");
    expect(seenWrites.length).toBe(1);
    expect(seenWrites[0]?.ifRevisions?.[0]).toBe(
      "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    );

    // Switching to default-mode thread shows no plan card.
    await app.press("id:b33-switch-default");
    await app.waitUntil(() => !app.shows("id:proposed-plan-a-plan-0-card"));
    expect(app.shows("id:proposed-plan-b-1-0-card")).toBe(false);
  } finally {
    app.dispose();
  }
});
