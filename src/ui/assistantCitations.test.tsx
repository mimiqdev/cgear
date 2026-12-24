import { expect, open, test } from "nsh/test";

function makeNetwork(sentPayloads: Array<{ type?: string; threadId?: string; text?: string }>) {
  return {
    "POST http://127.0.0.1:7369/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a39",
        accessToken: "tok-a39",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-a39",
          name: "Citation Lab",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7369",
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
    "POST http://127.0.0.1:*/api/rpc/dispatch": (request: { body?: string | null }) => {
      const cmd = (
        typeof request.body === "string" && request.body.trim() !== ""
          ? JSON.parse(request.body)
          : {}
      ) as {
        commandId?: string;
        type?: string;
        threadId?: string;
        text?: string;
      };
      if (cmd.type) sentPayloads.push(cmd);
      return {
        status: 200,
        body: {
          receipt: {
            commandId: cmd.commandId ?? "cmd-a39",
            aggregateKind: "thread",
            aggregateId: cmd.threadId ?? "t-a",
            commandType: cmd.type ?? "runSendMessage",
            acceptedAt: "2026-12-23T00:00:10Z",
            resultSequence: 10,
            status: "accepted",
          },
        },
      };
    },
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
  };
}

test("quotes assistant text with source, edits/validates/copies comment, isolates threads, preserves A37/A38 and ChatComposer send text", async () => {
  const sent: Array<{ type?: string; threadId?: string; text?: string }> = [];
  const app = await open("./assistantCitations.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 820,
    network: makeNetwork(sent),
  });
  try {
    await app.waitFor("id:a39-init-harness");
    await app.press("id:a39-init-harness");
    await app.waitUntil(() => app.texts().includes("ready"));

    // A37 minimap and A38 HTML preview remain intact alongside A39.
    expect(app.shows("id:timeline-minimap")).toBe(true);
    expect(app.shows("id:markdown-code-preview")).toBe(true);

    // 1. DOM selection inside assistant message preserves exact source & duplicate-context prefix.
    await app.press("id:a39-select-assistant");
    await app.waitFor("id:timeline-quote-selection");
    expect(app.shows("id:timeline-quote-source-badge")).toBe(true);
    await app.press("id:timeline-quote-selection");
    await app.waitFor("id:assistant-citation-chip");
    expect(app.shows("id:composer-quote-preview")).toBe(true);
    expect(
      app.texts().some((text) => text.startsWith("src:t-a:a-1:") && text.includes("and ")),
    ).toBe(true);

    // 2. Open comment editor, test discard confirmation, save comment, copy citation.
    await app.press("id:citation-chip-edit-comment");
    await app.waitFor("id:citation-comment-dialog");
    await app.type("id:citation-comment-input", "Draft note");
    await app.press("id:citation-comment-cancel");
    await app.waitFor("id:citation-comment-discard-prompt");
    await app.press("id:citation-comment-keep");
    await app.waitFor("id:citation-comment-discard-prompt", { state: "gone" });
    await app.press("id:citation-comment-save");
    await app.waitFor("id:citation-comment-dialog", { state: "gone" });
    expect(app.shows("id:citation-chip-comment-badge")).toBe(true);

    await app.press("id:citation-chip-copy");
    await app.waitUntil(() => app.texts().includes("copied:1"));
    expect(app.texts().some((t) => t.includes("cgear-citation://v1/env-a39/t-a/a-1"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Draft+note") || t.includes("Draft%20note"))).toBe(true);

    // 3. Jump back to source message works repeatedly without error notice.
    await app.press("id:citation-chip-jump");
    expect(app.shows("id:timeline-citation-notice")).toBe(false);

    // 4. Cross-thread isolation: Thread B sees neither Thread A's citation nor pendingQuote.
    await app.press("id:a39-switch-b");
    await app.waitUntil(() => app.texts().includes("src:none"));
    expect(app.shows("id:assistant-citation-chip")).toBe(false);
    expect(app.shows("id:composer-quote-preview")).toBe(false);

    // Quote Thread B's assistant message via quote button, keeping Thread B's own source.
    await app.press("id:quote-assistant-b-1");
    await app.waitFor("id:assistant-citation-chip");
    expect(app.texts().some((t) => t.startsWith("src:t-b:b-1:"))).toBe(true);

    // Switch back to Thread A -> Thread A's citation & saved comment are restored intact.
    await app.press("id:a39-switch-a");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("src:t-a:a-1:")));
    expect(app.shows("id:citation-chip-comment-badge")).toBe(true);

    // 5. Sending via existing ChatComposer sends blockquote + Comment: line compatibly.
    await app.type("id:composer-input", "Follow up");
    await app.press("id:composer-send");
    await app.waitUntil(() => sent.some((cmd) => cmd.type === "runSendMessage"));
    const sentCmd = sent.find((cmd) => cmd.type === "runSendMessage")!;
    expect(sentCmd.threadId).toBe("t-a");
    expect(sentCmd.text).toBe("> repeat token\n> Comment: Draft note\n\nFollow up");
    await app.waitFor("id:assistant-citation-chip", { state: "gone" });
    expect(app.shows("id:composer-quote-preview")).toBe(false);

    // 6. Cross-message DOM selection degrades to plain quote without fabricating source metadata.
    await app.press("id:a39-select-cross");
    await app.waitFor("id:timeline-quote-selection");
    expect(app.shows("id:timeline-quote-source-badge")).toBe(false);
    await app.press("id:timeline-quote-selection");
    await app.waitFor("id:composer-quote-preview");
    expect(app.shows("id:assistant-citation-chip")).toBe(false);
    await app.press("id:composer-quote-dismiss");
    await app.waitFor("id:composer-quote-preview", { state: "gone" });

    // 7. Missing and changed source states degrade gracefully with notices.
    await app.press("id:a39-set-missing");
    await app.waitFor("id:citation-chip-status");
    expect(app.texts()).toContain("Source unavailable");
    await app.press("id:citation-chip-jump");
    await app.waitFor("id:timeline-citation-notice");
    expect(
      app.texts().some((t) => t.includes("no longer available")),
    ).toBe(true);

    await app.press("id:a39-seed-comment");
    await app.press("id:a39-mutate-source");
    await app.waitUntil(() => app.texts().includes("Source changed"));
    await app.press("id:citation-chip-jump");
    await app.waitFor("id:timeline-citation-notice");
    expect(
      app.texts().some((t) => t.includes("changed or could not be matched")),
    ).toBe(true);
  } finally {
    app.dispose();
  }
});

test("Workspace wires citation chip, comment editor, cross-thread isolation, and ChatComposer dismiss together", async () => {
  const sent: Array<{ type?: string; threadId?: string; text?: string }> = [];
  const app = await open("./assistantCitations.fixture.tsx", {
    platform: "linux",
    width: 1280,
    height: 820,
    network: makeNetwork(sent),
  });
  try {
    await app.waitFor("id:a39-init-workspace");
    await app.press("id:a39-init-workspace");
    await app.waitFor("id:quote-assistant-a-1");
    await app.press("id:quote-assistant-a-1");
    await app.waitFor("id:assistant-citation-chip");
    expect(app.shows("id:composer-quote-preview")).toBe(true);

    // Edit and save comment inside Workspace.
    await app.press("id:citation-chip-edit-comment");
    await app.waitFor("id:citation-comment-dialog");
    await app.type("id:citation-comment-input", "Workspace note");
    await app.press("id:citation-comment-save");
    await app.waitFor("id:citation-comment-dialog", { state: "gone" });
    expect(app.shows("id:citation-chip-comment-badge")).toBe(true);

    // Switch to Thread B -> Thread A citation hidden; switch back -> restored.
    await app.press("id:a39-switch-b");
    await app.waitFor("id:assistant-citation-chip", { state: "gone" });
    expect(app.shows("id:composer-quote-preview")).toBe(false);
    await app.press("id:a39-switch-a");
    await app.waitFor("id:assistant-citation-chip");
    expect(app.shows("id:citation-chip-comment-badge")).toBe(true);

    // Dismissing from ChatComposer clears Workspace's citation chip too.
    await app.press("id:composer-quote-dismiss");
    await app.waitFor("id:assistant-citation-chip", { state: "gone" });
    expect(app.shows("id:composer-quote-preview")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("Workspace opens quoted file ranges from history and draft and sends unchanged text only on request", async () => {
  const sent: Array<{ type?: string; text?: string; threadId?: string }> = [];
  let reads = 0;
  const app = await open("./assistantCitations.fixture.tsx", {
    platform: "linux", width: 1280, height: 820,
    network: {
      ...makeNetwork(sent),
      "GET http://127.0.0.1:7369/api/threads/t-a/files?dir=*": () => ({status:200,body:{entries:[]}}),
      "GET http://127.0.0.1:7369/api/threads/t-a/files/read*": () => {
        reads++;
        return {status: 200, body: {exists: true, path: "src/app.ts", content: "top\nsecond\nthird\nfourth",
          sha256: "a".repeat(64), sizeBytes: 23, binary: false, truncated: false}};
      },
    },
  });
  try {
    await app.press("id:a71-init");
    const history = "id:timeline-file-quote-u-a2-0";
    const draft = "id:composer-file-quote-0";
    await app.waitFor(history);
    await app.waitFor(draft);
    expect(reads).toBe(0);
    await app.press(history);
    await app.waitFor("id:files-editor");
    await app.waitUntil(() => !!app.accessibility("id:files-editor")?.label?.includes("lines 2-3"));
    await app.keyboard.press("shift+a");
    expect(app.value("id:files-editor")).toBe("top\nA\nfourth");
    await app.press(draft);
    await app.waitUntil(() => !!app.accessibility("id:files-editor")?.label?.includes("line 1"));
    expect(app.value("id:composer-input")).toBe("> `src/app.ts:L1`\n```\ntop\n```");
    await app.press("id:a39-switch-b");
    await app.waitFor(draft, {state: "gone"});
    expect(app.shows(history)).toBe(false);
    expect(sent.some(cmd => cmd.type === "runSendMessage")).toBe(false);
    await app.press("id:a39-switch-a");
    await app.waitFor(draft);
    await app.press("id:composer-send");
    await app.waitUntil(() => sent.some(cmd => cmd.type === "runSendMessage"));
    const sends = sent.filter(cmd => cmd.type === "runSendMessage");
    expect(sends.length).toBe(1);
    expect(sends[0]?.threadId).toBe("t-a");
    expect(sends[0]?.text).toBe("> `src/app.ts:L1`\n```\ntop\n```");
    await app.waitFor(draft, {state: "gone"});
  } finally {
    app.dispose();
  }
});
