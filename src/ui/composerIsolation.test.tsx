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

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function makeNetwork() {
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
    "POST http://127.0.0.1:7341/api/pairing/exchange": pairHandler("env-alpha", "Alpha", 7341),
    "POST http://127.0.0.1:7342/api/pairing/exchange": pairHandler("env-beta", "Beta", 7342),
    "POST http://127.0.0.1:7343/api/pairing/exchange": pairHandler("env:1", "Colon 1", 7343),
    "POST http://127.0.0.1:7344/api/pairing/exchange": pairHandler("env", "Colon 2", 7344),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:*/api/rpc/dispatch": (req: { body?: string | null }) => {
      const body = parseBody(req.body);
      return {
        status: 200,
        body: {
          commandId: String(body.commandId ?? "cmd-1"),
          status: "accepted",
          seq: 3,
        },
      };
    },
  };
}

test("same-named projects across threads, environments, and colon IDs isolate drafts and panels", async () => {
  const app = await open("./composerIsolation.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork(),
  });

  try {
    await app.waitFor("id:iso-init-fresh");
    await app.press("id:iso-init-fresh");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a1|t-shared")));

    // Type draft, open attach panel with file path, and open queued-run edit in alpha/t-shared.
    await app.type("id:composer-input", "alpha-shared-draft");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel");
    await app.type("id:composer-attach-file-input", "src/alpha.ts");
    await app.press("id:queued-edit-q-t-shared");
    await app.waitFor("id:queued-edit-input-q-t-shared");

    // Switch to same-named project "app" different thread (alpha/t-second).
    await app.press("id:iso-go-alpha-second");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a2|t-second")));
    expect(app.value("id:composer-input")).toBe("");
    expect(app.shows("id:composer-attach-panel")).toBe(false);
    expect(app.shows("id:queued-edit-input-q-t-shared")).toBe(false);
    await app.type("id:composer-input", "alpha-second-draft");

    // Switch to same-named project "app" AND same threadId "t-shared" in env-beta.
    await app.press("id:iso-go-beta-shared");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-beta|proj-a1|t-shared")));
    expect(app.value("id:composer-input")).toBe("");
    expect(app.shows("id:composer-attach-panel")).toBe(false);
    await app.type("id:composer-input", "beta-shared-draft");

    // Colon-containing IDs ("env:1" + "t:2" vs "env" + "1:t:2"):
    await app.press("id:iso-go-colon-1");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env:1|proj-c1|t:2")));
    await app.type("id:composer-input", "draft-one");
    await app.press("id:composer-attach");
    await app.waitFor("id:composer-attach-panel");
    await app.type("id:composer-attach-file-input", "src/colon-one.ts");

    await app.press("id:iso-go-colon-2");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env|proj-c2|1:t:2")));
    expect(app.shows("id:composer-attach-panel")).toBe(false);

    expect(app.value("id:composer-input")).toBe("");
    await app.type("id:composer-input", "draft-two");
    // Switch back to every context and confirm exact draft & panel isolation.
    await app.press("id:iso-go-colon-1");
    expect(app.value("id:composer-input")).toBe("draft-one");
    await app.waitFor("id:composer-attach-panel");
    expect(app.value("id:composer-attach-file-input")).toBe("src/colon-one.ts");

    await app.press("id:iso-go-beta-shared");
    await app.waitUntil(() => app.value("id:composer-input") === "beta-shared-draft");
    expect(app.shows("id:composer-attach-panel")).toBe(false);

    await app.press("id:iso-go-alpha-second");
    await app.waitUntil(() => app.value("id:composer-input") === "alpha-second-draft");
    expect(app.shows("id:composer-attach-panel")).toBe(false);

    await app.press("id:iso-go-alpha-shared");
    await app.waitUntil(() => app.value("id:composer-input") === "alpha-shared-draft");
    expect(app.shows("id:composer-attach-panel")).toBe(true);
    expect(app.value("id:composer-attach-file-input")).toBe("src/alpha.ts");
    expect(app.shows("id:queued-edit-input-q-t-shared")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("reopen restores drafts, stashed drafts, and sent history per environment and thread from Storage", async () => {
  const initial = await open("./composerIsolation.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork(),
  });

  let persistedStorage: Record<string, string>;
  try {
    await initial.waitFor("id:iso-init-fresh");
    await initial.press("id:iso-init-fresh");
    await initial.waitUntil(() =>
      initial.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a1|t-shared")),
    );

    // Send one message in alpha/t-shared to populate sent history, then stash and leave a draft.
    await initial.type("id:composer-input", "alpha-history-1");
    await initial.press("id:composer-send");
    await initial.waitUntil(() => initial.value("id:composer-input") === "");

    await initial.type("id:composer-input", "alpha-stashed-1");
    await initial.keyboard.press("mod+s");
    await initial.waitUntil(() => initial.value("id:composer-input") === "");

    await initial.type("id:composer-input", "alpha-reopen-draft");

    // In env-beta/t-shared (same project name & threadId), send a different history entry and keep another draft.
    await initial.press("id:iso-go-beta-shared");
    await initial.waitUntil(() =>
      initial.texts().some((t) => t.startsWith("ctx|env-beta|proj-a1|t-shared")),
    );
    await initial.type("id:composer-input", "beta-history-1");
    await initial.press("id:composer-send");
    await initial.waitUntil(() => initial.value("id:composer-input") === "");
    await initial.type("id:composer-input", "beta-reopen-draft");

    await initial.wait(50);
    persistedStorage = initial.storage();
  } finally {
    initial.dispose();
  }

  // Inject malformed metadata for alpha/t-second to confirm reopen never crashes.
  const alphaSecondKey = JSON.stringify(["env-alpha", "t-second"]);
  persistedStorage[`cgear.composer.stash.${alphaSecondKey}`] = "{not-json";
  persistedStorage[`cgear.composer.selection.${alphaSecondKey}`] = JSON.stringify({ start: -5 });

  // Cold reopen in a brand-new NSH engine instance.
  const reopened = await open("./composerIsolation.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    storage: persistedStorage,
    network: makeNetwork(),
  });

  try {
    await reopened.waitFor("id:iso-init-reopen");
    await reopened.press("id:iso-init-reopen");
    await reopened.waitUntil(() =>
      reopened.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a1|t-shared")),
    );

    expect(reopened.value("id:composer-input")).toBe("alpha-reopen-draft");

    // Stashed draft restored in alpha/t-shared.
    await reopened.waitFor("id:composer-stash-draft");
    await reopened.press("id:composer-stash-draft");
    await reopened.waitFor("id:composer-stashed-drafts");
    expect(reopened.texts().some((t) => t.includes("alpha-stashed-1"))).toBe(true);

    // Clear alpha draft and verify ArrowUp recalls alpha-history-1 (not beta-history-1).
    await reopened.clear("id:composer-input");
    await reopened.keyboard.press("up");
    await reopened.waitUntil(() => reopened.value("id:composer-input") === "alpha-history-1");

    // Switch to env-beta/t-shared and verify its draft & isolated history.
    await reopened.press("id:iso-go-beta-shared");
    await reopened.waitUntil(() => reopened.value("id:composer-input") === "beta-reopen-draft");
    expect(reopened.shows("id:composer-stash-draft")).toBe(false);
    await reopened.clear("id:composer-input");
    await reopened.keyboard.press("up");
    await reopened.waitUntil(() => reopened.value("id:composer-input") === "beta-history-1");

    // Corrupted metadata in alpha/t-second recovers cleanly without crashing.
    await reopened.press("id:iso-go-alpha-second");
    await reopened.waitUntil(() =>
      reopened.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a2|t-second")),
    );
    expect(reopened.value("id:composer-input")).toBe("");
  } finally {
    reopened.dispose();
  }
});

test("in-flight send completing or failing after thread/environment switch never mutates or blames the new context", async () => {
  const app = await open("./composerIsolation.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork(),
  });

  try {
    await app.waitFor("id:iso-init-fresh");
    await app.press("id:iso-init-fresh");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-alpha|proj-a1|t-shared")));

    await app.press("id:iso-toggle-pending");
    await app.type("id:composer-input", "alpha-inflight");
    await app.press("id:composer-send");

    // Switch to env-beta/t-shared while alpha's send is still in flight.
    await app.press("id:iso-go-beta-shared");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("ctx|env-beta|proj-a1|t-shared")));
    await app.type("id:composer-input", "beta-keep-me");
    expect(app.enabled("id:composer-send")).toBe(true);

    // Resolve alpha's send -> beta's draft must stay untouched!
    await app.press("id:iso-resolve-pending");
    await app.wait(30);
    expect(app.value("id:composer-input")).toBe("beta-keep-me");

    // Return to alpha/t-shared -> alpha's draft is cleared and history recorded.
    await app.press("id:iso-go-alpha-shared");
    await app.waitUntil(() => app.value("id:composer-input") === "");
    await app.clear("id:composer-input");
    await app.keyboard.press("up");
    await app.waitUntil(() => app.value("id:composer-input") === "alpha-inflight");

    // Start another pending send in alpha, switch to beta, reject alpha -> no error banner on beta.
    await app.press("id:composer-send");
    await app.press("id:iso-go-beta-shared");
    await app.waitUntil(() => app.value("id:composer-input") === "beta-keep-me");
    await app.press("id:iso-reject-pending");
    await app.wait(30);
    expect(app.texts().some((t) => t.includes("alpha-send-failed"))).toBe(false);
    expect(app.value("id:composer-input")).toBe("beta-keep-me");
  } finally {
    app.dispose();
  }
});

test("IME candidate Enter keeps the draft unsent until committed and explicitly submitted", async () => {
  const app = await open("./composerIsolation.fixture.tsx", {
    platform: "linux", width: 1100, height: 760, network: makeNetwork(),
  });
  try {
    await app.press("id:iso-init-fresh");
    const input = "id:composer-input";
    await app.waitFor(input);
    await app.type(input, "prefix");
    await app.compose(input, "zhong");
    await app.compose(input, "中");
    await app.keyboard.press("enter");
    expect(app.texts().some(t => t.includes("dispatched=0"))).toBe(true);
    expect(app.value(input)).toBe("prefix中");
    await app.press("id:iso-go-beta-shared");
    await app.waitUntil(() => app.value(input) === "");
    await app.press("id:iso-go-alpha-shared");
    await app.waitUntil(() => app.value(input) === "prefix中");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().includes("env-alpha|t-shared|prefix中"));
    expect(app.texts().some(t => t.includes("dispatched=1"))).toBe(true);
  } finally {
    app.dispose();
  }
});
