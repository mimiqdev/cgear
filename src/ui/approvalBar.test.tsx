import { expect, open, test } from "nsh/test";

interface DispatchedRecord {
  env: "env-a" | "env-b";
  body: Record<string, unknown>;
}

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function pairResponse(envId: "env-a" | "env-b", port: number, code: string | undefined) {
  const maxRuntimeMode =
    code === "full"
      ? "full-access"
      : code === "auto"
        ? "auto"
        : "approval-required";
  return {
    status: 200,
    body: {
      sessionId: `sess-${envId}`,
      accessToken: `tok-${envId}`,
      maxRuntimeMode,
      expiresAt: "2027-01-01T00:00:00Z",
      scopes: ["orchestration:read", "orchestration:operate"],
      environment: {
        environmentId: envId,
        name: envId === "env-a" ? "Env A" : "Env B",
        version: "0.1.0",
        protocolVersion: 1,
        listenAddr: `127.0.0.1:${port}`,
        requiresPairing: true,
        providers: [],
      },
    },
  };
}

function acceptedReceipt(body: Record<string, unknown>) {
  return {
    status: 200,
    body: {
      commandId: String(body.commandId ?? "cmd-1"),
      status: "accepted",
      aggregateKind: "thread",
      aggregateId: String(body.threadId ?? "thread-a"),
      seq: 10,
      events: [],
    },
  };
}

function rejectedReceipt(body: Record<string, unknown>, error: string) {
  return {
    status: 200,
    body: {
      commandId: String(body.commandId ?? "cmd-1"),
      status: "rejected",
      aggregateKind: "thread",
      aggregateId: String(body.threadId ?? "thread-a"),
      error,
      events: [],
    },
  };
}

function makeNetwork(options: {
  onDispatchA: (body: Record<string, unknown>) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
  onDispatchB?: (body: Record<string, unknown>) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
}) {
  return {
    "POST http://127.0.0.1:7341/api/pairing/exchange": (req: { body?: string | null }) =>
      pairResponse("env-a", 7341, String(parseBody(req.body).code ?? "")),
    "POST http://127.0.0.1:7342/api/pairing/exchange": (req: { body?: string | null }) =>
      pairResponse("env-b", 7342, String(parseBody(req.body).code ?? "")),
    "POST http://127.0.0.1:7341/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7342/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7341/api/rpc/dispatch": (req: { body?: string | null }) =>
      options.onDispatchA(parseBody(req.body)),
    "POST http://127.0.0.1:7342/api/rpc/dispatch": (req: { body?: string | null }) =>
      options.onDispatchB
        ? options.onDispatchB(parseBody(req.body))
        : acceptedReceipt(parseBody(req.body)),
  };
}

test("same-request dedup holds in-flight lock across thread switches and locks after accept until requestUpdated", async () => {
  const calls: Record<string, unknown>[] = [];

  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-dedup");
    await app.press("id:setup-dedup");
    await app.waitFor("id:approval-card-req-1");

    // Rapid double press and opposing action while first request is still in flight.
    await app.press("id:approve-req-1");
    await app.waitUntil(() => app.texts().includes("dedupCalls:1"));
    await expect(app.press("id:approve-req-1")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:deny-req-1")).rejects.toThrow(/disabled/i);
    expect(app.texts().includes("dedupCalls:1")).toBe(true);

    // Switch away to thread-b and back to thread-a: in-flight lock must persist.
    await app.press("id:select-thread-b");
    await app.waitFor("id:approval-card-req-2");
    await app.press("id:select-thread-a");
    await app.waitFor("id:approval-card-req-1");
    expect(app.texts().some((text) => text.includes("Submitting…"))).toBe(true);
    await expect(app.press("id:approve-req-1")).rejects.toThrow(/disabled/i);
    expect(app.texts().includes("dedupCalls:1")).toBe(true);

    // Release deferred dispatch -> server HTTP returns accepted without WS requestUpdated yet.
    await app.press("id:release-dedup");
    await app.waitFor("id:approval-status-req-1");
    expect(calls.length).toBe(1);
    expect(app.texts().some((text) => text.includes("Submitted"))).toBe(true);
    await expect(app.press("id:approve-req-1")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:deny-req-1")).rejects.toThrow(/disabled/i);
    expect(calls.length).toBe(1);
    expect(app.texts().includes("dedupCalls:1")).toBe(true);

    // WS requestUpdated settles the card.
    await app.press("id:resolve-req-1");
    await app.waitFor("id:approval-card-req-1", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("visible failure preserves note, retries idempotently on 5xx, uses fresh commandId after rejected receipt and delivery failure", async () => {
  const calls: Record<string, unknown>[] = [];
  let req1Attempts = 0;
  let req2Attempts = 0;

  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        const reqId = String(body.requestId ?? "");
        if (reqId === "req-1") {
          req1Attempts += 1;
          if (req1Attempts === 1) {
            return {
              status: 500,
              body: { code: "internal", message: "gateway timeout", retryable: true },
            };
          }
          return acceptedReceipt(body);
        }
        if (reqId === "req-2") {
          req2Attempts += 1;
          if (req2Attempts === 1) {
            return rejectedReceipt(body, "no active provider session for runtime request");
          }
          return acceptedReceipt(body);
        }
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-retry");
    await app.press("id:setup-retry");
    await app.waitFor("id:approval-card-req-1");

    // 1) Transient 500 failure keeps feedback note and Retry reuses the same commandId.
    await app.press("id:feedback-toggle-req-1");
    await app.waitFor("id:feedback-req-1");
    await app.type("id:feedback-req-1", "check carefully");
    await app.press("id:deny-req-1");
    await app.waitFor("id:approval-error-req-1");
    await app.waitFor("id:approval-retry-req-1");
    expect(app.texts().some((text) => text.includes("gateway timeout"))).toBe(true);

    await app.press("id:approval-retry-req-1");
    await app.waitFor("id:approval-status-req-1");
    const req1Calls = calls.filter((entry) => entry.requestId === "req-1");
    expect(req1Calls.length).toBe(2);
    expect(req1Calls[1]?.commandId).toBe(req1Calls[0]?.commandId);
    expect(req1Calls[1]?.decision).toBe("decline");
    expect(req1Calls[1]?.feedback).toBe("check carefully");

    // 2) Recorded server rejection clears commandId so Retry sends a fresh commandId.
    await app.press("id:approve-req-2");
    await app.waitFor("id:approval-error-req-2");
    await app.waitFor("id:approval-retry-req-2");
    await app.press("id:approval-retry-req-2");
    await app.waitFor("id:approval-status-req-2");
    const req2Calls = calls.filter((entry) => entry.requestId === "req-2");
    expect(req2Calls.length).toBe(2);
    expect(req2Calls[1]?.commandId).not.toBe(req2Calls[0]?.commandId);

    // 3) Server delivery failure item clears awaitingSync and surfaces retryable failure.
    await app.press("id:approve-req-3");
    await app.waitFor("id:approval-status-req-3");
    await app.press("id:emit-delivery-fail-3");
    await app.waitFor("id:approval-delivery-error-req-3");
    expect(
      app.texts().some((text) => text.includes("simulated provider transport error")),
    ).toBe(true);
    await app.waitFor("id:approval-status-req-3", { state: "gone" });
    await app.press("id:approve-req-3");
    await app.waitFor("id:approval-status-req-3");
    const req3Calls = calls.filter((entry) => entry.requestId === "req-3");
    expect(req3Calls.length).toBe(2);
    expect(req3Calls[1]?.commandId).not.toBe(req3Calls[0]?.commandId);
  } finally {
    app.dispose();
  }
});

test("concurrent approval loss hides Retry and both parent and child cards converge immediately", async () => {
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) =>
        rejectedReceipt(body, `runtime request ${String(body.requestId)} is already resolved`),
    }),
  });

  try {
    await app.waitFor("id:setup-convergence");
    await app.press("id:setup-convergence");
    await app.waitFor("id:approval-card-req-race-1");
    await app.waitFor("id:approval-card-req-child-1");

    await app.press("id:approve-req-race-1");
    await app.waitFor("id:approval-error-req-race-1");
    expect(app.texts().some((text) => text.includes("already resolved"))).toBe(true);
    expect(app.shows("id:approval-retry-req-race-1")).toBe(false);
    await expect(app.press("id:approve-req-race-1")).rejects.toThrow(/disabled/i);

    // Parent card converges on WS requestUpdated.
    await app.press("id:resolve-race-1");
    await app.waitFor("id:approval-card-req-race-1", { state: "gone" });

    // Child card converges immediately without stuck "Loading details…" fallback.
    await app.press("id:resolve-child-1");
    await app.waitFor("id:approval-card-req-child-1", { state: "gone" });
    expect(
      app.texts().some((text) => text.includes("Loading details…")),
    ).toBe(false);
  } finally {
    app.dispose();
  }
});

test("switching threads and environments with identical request IDs never leaks notes or mis-answers", async () => {
  const calls: DispatchedRecord[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push({ env: "env-a", body });
        return acceptedReceipt(body);
      },
      onDispatchB: (body) => {
        calls.push({ env: "env-b", body });
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-switch");
    await app.press("id:setup-switch");
    await app.waitFor("id:approval-card-shared-req-1");

    // Draft a decline note on env-a / thread-a.
    await app.press("id:feedback-toggle-shared-req-1");
    await app.waitFor("id:feedback-shared-req-1");
    await app.type("id:feedback-shared-req-1", "note for thread-a");

    // Switch to env-a / thread-a2 (same requestId): note must not leak; Approve targets thread-a2.
    await app.press("id:select-thread-a2");
    await app.waitFor("id:approval-card-shared-req-1");
    expect(app.shows("id:feedback-shared-req-1")).toBe(false);
    await app.press("id:approve-shared-req-1");
    await app.waitUntil(() => calls.length === 1);
    expect(calls[0]?.env).toBe("env-a");
    expect(calls[0]?.body.threadId).toBe("thread-a2");
    expect(calls[0]?.body.decision).toBe("accept");
    expect(calls[0]?.body.feedback).toBeUndefined();

    // Switch to env-b / thread-b (same requestId): Decline targets env-b / thread-b.
    await app.press("id:select-env-b");
    await app.waitFor("id:approval-card-shared-req-1");
    await app.press("id:deny-shared-req-1");
    await app.waitUntil(() => calls.length === 2);
    expect(calls[1]?.env).toBe("env-b");
    expect(calls[1]?.body.threadId).toBe("thread-b");
    expect(calls[1]?.body.decision).toBe("decline");
    expect(calls[1]?.body.feedback).toBeUndefined();
  } finally {
    app.dispose();
  }
});

test("lower permission hides persistent approvals and blocks above-ceiling requests while full-access shows all options", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    // 1) approval-required session: no persistent approval options, Cancel remains.
    await app.waitFor("id:setup-perm-approval");
    await app.press("id:setup-perm-approval");
    await app.waitFor("id:approval-more-req-perm-approval");
    await app.press("id:approval-more-req-perm-approval");
    await app.waitUntil(() => app.texts().includes("Cancel"));
    expect(app.texts().includes("Always allow this session")).toBe(false);
    expect(app.texts().includes("Always allow")).toBe(false);
    await app.press("id:approval-cancel-req-perm-approval");
    await app.waitUntil(() => calls.length === 1);
    expect(calls[0]?.decision).toBe("cancel");

    // 2) Above-ceiling full-access thread under approval-required session is blocked.
    await app.press("id:select-thread-full");
    await app.waitFor("id:approval-mode-limit-req-perm-high");
    await expect(app.press("id:approve-req-perm-high")).rejects.toThrow(/disabled/i);
    expect(calls.length).toBe(1);

    // 3) auto session (< full-access): still hides persistent approval options.
    await app.press("id:setup-perm-auto");
    await app.waitFor("id:approval-more-req-perm-auto");
    await app.press("id:approval-more-req-perm-auto");
    await app.waitUntil(() => app.texts().includes("Cancel"));
    expect(app.texts().includes("Always allow this session")).toBe(false);
    expect(app.texts().includes("Always allow")).toBe(false);

    // 4) full-access session: exposes both persistent approval options and dispatches acceptForSession.
    await app.press("id:setup-perm-full");
    await app.waitFor("id:approval-more-req-perm-full");
    await app.press("id:approval-more-req-perm-full");
    await app.waitUntil(() => app.texts().includes("Always allow this session"));
    expect(app.texts().includes("Always allow")).toBe(true);
    expect(app.texts().includes("Cancel")).toBe(true);
    await app.press("id:approval-accept-session-req-perm-full");
    await app.waitUntil(() => calls.length === 2);
    expect(calls[1]?.decision).toBe("acceptForSession");
  } finally {
    app.dispose();
  }
});

test("question request retries idempotently on 500 and converges on requestUpdated", async () => {
  const calls: Record<string, unknown>[] = [];
  let attempts = 0;

  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 760,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 500,
            body: { code: "internal", message: "db busy", retryable: true },
          };
        }
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-question");
    await app.press("id:setup-question");
    await app.waitFor("id:approval-card-q-1");

    await app.type("id:answer-custom-q-1-target", "unit");
    await app.press("id:submit-answer-q-1");
    await app.waitFor("id:approval-error-q-1");
    await app.waitFor("id:approval-retry-q-1");
    expect(app.texts().some((text) => text.includes("db busy"))).toBe(true);

    await app.press("id:approval-retry-q-1");
    await app.waitFor("id:approval-status-q-1");
    expect(calls.length).toBe(2);
    expect(calls[1]?.commandId).toBe(calls[0]?.commandId);
    expect(calls[1]?.answers).toEqual({ target: "unit" });

    await app.press("id:resolve-q-1");
    await app.waitFor("id:approval-card-q-1", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("Codex form honors offered scopes, optional fields and explicit cancellation", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux", width: 1200, height: 1400,
    network: makeNetwork({ onDispatchA: body => {
      calls.push(body);
      return acceptedReceipt(body);
    } }),
  });
  try {
    await app.press("id:setup-mcp");
    await app.waitFor("id:approval-more-permission");
    await app.press("id:approval-more-permission");
    await app.waitUntil(() => app.texts().includes("Allow for this test session"));
    expect(app.texts().includes("Always allow")).toBe(false);
    await app.press("id:approval-accept-session-permission");
    await app.press("id:submit-answer-optional");
    await app.press("id:question-cancel-cancel");
    await app.press("id:question-decline-decline");
    await app.waitUntil(() => calls.length === 4);
    expect(calls[0]?.decision).toBe("acceptForSession");
    expect(calls[1]?.answers).toEqual({});
    expect(calls[2]?.decision).toBe("cancel");
    expect(calls[3]?.decision).toBe("decline");
  } finally {
    app.dispose();
  }
});

test("multi-question keyboard digits, Alt+digit in custom input, collapse guard, and single shortcut owner", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 1100,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-mq-two");
    await app.press("id:setup-mq-two");
    await app.waitFor("id:approval-card-mq-1");
    await app.waitFor("id:approval-card-mq-2");

    // Only mq-1 owns digit shortcuts initially; mq-2 does not show shortcut badges.
    expect(app.shows("id:answer-shortcut-mq-1-mode-0")).toBe(true);
    expect(app.shows("id:answer-shortcut-mq-2-mode-0")).toBe(false);
    expect(app.texts().some((t) => t === "1")).toBe(true);

    // Focus custom input: bare "1" must type into the input (not select/advance),
    // and shortcut badge switches to Alt+1.
    await app.type("id:answer-custom-mq-1-mode", "1");
    expect(app.value("id:answer-custom-mq-1-mode")).toBe("1");
    await app.waitUntil(() => app.texts().includes("Alt+1"));
    expect(app.texts().includes("1 / 3")).toBe(true);

    // Collapsing mq-1 hides options/badges and prevents digit shortcuts from toggling.
    await app.press("id:question-toggle-mq-1");
    await app.waitFor("id:answer-option-mq-1-mode-0", { state: "gone" });
    await app.keyboard.press("2");
    await app.wait(260);
    // Still on step 1/3 because collapsed card ignores digit shortcut.
    expect(app.texts().includes("1 / 3")).toBe(true);

    // Expand mq-1 again and test Alt+1 from inside custom input selects option 1 and advances once.
    await app.press("id:question-toggle-mq-1");
    await app.waitFor("id:answer-custom-mq-1-mode");
    await app.type("id:answer-custom-mq-1-mode", "x");
    await app.keyboard.press("alt+1");
    // Optimistically advances to step 2/3 after 200ms without stealing custom input into Q2.
    await app.waitUntil(() => app.texts().includes("2 / 3"));
    expect(app.shows("id:answer-option-mq-1-checks-0")).toBe(true);

    // mq-2 is still at step 1/3 (only shortcut owner mq-1 reacted).
    await app.waitFor("id:answer-option-mq-2-mode-0");

    // Multi-select question: typing custom text then pressing digit "1" clears custom text
    // and selects Unit without auto-advancing.
    await app.type("id:answer-custom-mq-1-checks", "custom check");
    await app.press("id:question-prev-mq-1");
    await app.waitFor("id:answer-option-mq-1-mode-0");
    await app.press("id:question-next-mq-1");
    await app.waitFor("id:answer-option-mq-1-checks-0");
    // Press bare "1" via keyboard (focus is on Next button, not in Input).
    await app.keyboard.press("1");
    await app.wait(260);
    expect(app.texts().includes("2 / 3")).toBe(true);
    expect(app.value("id:answer-custom-mq-1-checks")).toBe("");

    // Also press "2" to multi-select E2E, then advance to step 3 and submit.
    await app.keyboard.press("2");
    await app.press("id:question-next-mq-1");
    await app.waitFor("id:answer-option-mq-1-confirm-0");
    // Last question single-select must NOT auto-submit.
    await app.keyboard.press("1");
    await app.wait(260);
    expect(calls.length).toBe(0);
    await app.press("id:submit-answer-mq-1");
    await app.waitUntil(() => calls.length === 1);
    expect(calls[0]?.answers).toEqual({
      mode: "canary",
      checks: ["unit", "e2e"],
      confirm: "ship",
    });

    // After mq-1 resolves, mq-2 becomes the shortcut owner.
    await app.press("id:resolve-mq-1");
    await app.waitFor("id:approval-card-mq-1", { state: "gone" });
    await app.waitFor("id:answer-shortcut-mq-2-mode-0");
  } finally {
    app.dispose();
  }
});

test("single-select auto-advance coalesces rapid changes and ArrowUp/ArrowDown move focus without selecting", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "web",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-mq");
    await app.press("id:setup-mq");
    await app.waitFor("id:answer-option-mq-1-mode-0");

    // Rapid switch from option 0 to option 1 within the 200ms auto-advance window:
    // must advance ONCE (to 2/3, NOT 3/3) and keep option 1 ("full").
    await app.press("id:answer-option-mq-1-mode-0");
    await app.wait(60);
    await app.press("id:answer-option-mq-1-mode-1");
    await app.wait(320);
    expect(app.shows("id:answer-option-mq-1-checks-0")).toBe(true);
    expect(app.shows("id:answer-option-mq-1-confirm-0")).toBe(false);

    // Go back to Q1, cancel pending auto-advance by pressing Next manually after clicking option 0.
    await app.press("id:question-prev-mq-1");
    await app.waitFor("id:answer-option-mq-1-mode-0");
    await app.press("id:answer-option-mq-1-mode-1");
    await app.press("id:question-next-mq-1");
    await app.wait(300);
    expect(app.shows("id:answer-option-mq-1-checks-0")).toBe(true);

    // Advance to Q3 (last question, single-select) and test ArrowDown/ArrowUp + Enter.
    await app.press("id:answer-option-mq-1-checks-0");
    await app.press("id:question-next-mq-1");
    await app.waitFor("id:answer-option-mq-1-confirm-0");

    // Verify ArrowDown moves focus from option 0 ("Ship") to option 1 ("Hold")
    // without selecting or submitting, then ArrowUp moves back to 0, then ArrowDown
    // moves to 1, and Enter selects "hold".
    await app.keyboard.press("down");
    await app.wait(20);
    await app.keyboard.press("up");
    await app.wait(20);
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.wait(100);
    expect(calls.length).toBe(0);
    await app.press("id:submit-answer-mq-1");
    await app.waitUntil(() => calls.length === 1);
    expect(calls[0]?.answers).toEqual({
      mode: "full",
      checks: ["unit"],
      confirm: "hold",
    });
  } finally {
    app.dispose();
  }
});

test("auto-advance keeps focus on options when answering in options and leaves external focus alone", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "web",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-mq");
    await app.press("id:setup-mq");
    await app.waitFor("id:answer-option-mq-1-mode-0");

    // Trigger digit "1" while focus is on Elsewhere (outside the options group):
    // must advance to Q2 WITHOUT stealing focus from Elsewhere.
    await app.press("id:elsewhere-btn");
    await app.waitUntil(() => app.texts().includes("focused:elsewhere-pressed"));
    await app.keyboard.press("1");
    await app.waitFor("id:answer-option-mq-1-checks-0");
    // Enter must press Elsewhere (NOT the option button in Q2) since focus was not stolen.
    await app.keyboard.press("enter");
    // Give Q2 option a chance to not steal focus, and verify we stayed on Q2 without submitting.
    await app.wait(60);
    expect(app.shows("id:answer-option-mq-1-checks-0")).toBe(true);
    expect(calls.length).toBe(0);

    // Move back to Q1 via Previous (focus moves into Q1 options), press Enter to select "canary",
    // wait for auto-advance to Q2, press Enter to toggle "unit" (proving focus stayed on Q2's
    // option 0!), press Right arrow (bound only when optionsFocusWithin!) to jump to Q3, press
    // Enter to select "ship", and submit.
    await app.press("id:question-prev-mq-1");
    await app.waitFor("id:answer-option-mq-1-mode-0");
    await app.keyboard.press("enter");
    await app.waitFor("id:answer-option-mq-1-checks-0");
    await app.keyboard.press("enter");
    await app.keyboard.press("right");
    await app.waitFor("id:answer-option-mq-1-confirm-0");
    await app.keyboard.press("enter");
    await app.press("id:submit-answer-mq-1");
    await app.waitUntil(() => calls.length === 1);
    expect(calls[0]?.answers).toEqual({
      mode: "canary",
      checks: ["unit"],
      confirm: "ship",
    });
  } finally {
    app.dispose();
  }
});

test("multi-question drafts and step isolate across threads/envs and survive snapshot reload while resolved drops only its own", async () => {
  const calls: DispatchedRecord[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push({ env: "env-a", body });
        return acceptedReceipt(body);
      },
      onDispatchB: (body) => {
        calls.push({ env: "env-b", body });
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    await app.waitFor("id:setup-mq-iso");
    await app.press("id:setup-mq-iso");
    await app.waitFor("id:approval-card-shared-mq");

    // Answer Q1 on env-a / thread-a, move to Q2 and type custom text.
    await app.press("id:answer-option-shared-mq-mode-0");
    await app.waitFor("id:answer-custom-shared-mq-checks");
    await app.type("id:answer-custom-shared-mq-checks", "alpha-checks");

    // Switch to env-a / thread-a2 (same requestId): must start cleanly at step 1/3.
    await app.press("id:select-thread-a2");
    await app.waitFor("id:answer-option-shared-mq-mode-0");
    expect(app.texts().includes("1 / 3")).toBe(true);
    await app.press("id:answer-option-shared-mq-mode-1");
    await app.waitFor("id:answer-custom-shared-mq-checks");
    await app.type("id:answer-custom-shared-mq-checks", "a2-checks");

    // Switch to env-b / thread-b (same requestId): must also start cleanly at step 1/3.
    await app.press("id:select-env-b");
    await app.waitFor("id:answer-option-shared-mq-mode-0");
    expect(app.texts().includes("1 / 3")).toBe(true);
    await app.type("id:answer-custom-shared-mq-mode", "env-b-mode");

    // Return to env-a / thread-a: draft and step 2/3 must be preserved, even across snapshot reload!
    await app.press("id:select-thread-a");
    await app.waitFor("id:answer-custom-shared-mq-checks");
    expect(app.texts().includes("2 / 3")).toBe(true);
    expect(app.value("id:answer-custom-shared-mq-checks")).toBe("alpha-checks");
    await app.press("id:reload-mq-a");
    await app.wait(30);
    expect(app.texts().includes("2 / 3")).toBe(true);
    expect(app.value("id:answer-custom-shared-mq-checks")).toBe("alpha-checks");

    // Resolve env-a / thread-a -> discards thread-a only.
    await app.press("id:resolve-shared-mq-a");
    await app.waitFor("id:approval-card-shared-mq", { state: "gone" });

    // Switch to env-a / thread-a2: its step 2/3 and custom answer are intact!
    await app.press("id:select-thread-a2");
    await app.waitFor("id:answer-custom-shared-mq-checks");
    expect(app.texts().includes("2 / 3")).toBe(true);
    expect(app.value("id:answer-custom-shared-mq-checks")).toBe("a2-checks");

    // Switch to env-b / thread-b: its custom answer is intact!
    await app.press("id:select-env-b");
    await app.waitFor("id:answer-custom-shared-mq-mode");
    expect(app.value("id:answer-custom-shared-mq-mode")).toBe("env-b-mode");
  } finally {
    app.dispose();
  }
});

test("multi-question prevents duplicate submit while in-flight and preserves MCP min/max constraint navigation", async () => {
  const calls: Record<string, unknown>[] = [];
  const app = await open("./approvalBar.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onDispatchA: (body) => {
        calls.push(body);
        return acceptedReceipt(body);
      },
    }),
  });

  try {
    // 1) Duplicate submit prevention across in-flight lock and thread switch.
    await app.waitFor("id:setup-mq-dedup");
    await app.press("id:setup-mq-dedup");
    await app.waitFor("id:answer-option-mq-1-mode-0");
    await app.press("id:answer-option-mq-1-mode-0");
    await app.waitFor("id:answer-option-mq-1-checks-0");
    await app.press("id:answer-option-mq-1-checks-0");
    await app.press("id:question-next-mq-1");
    await app.waitFor("id:answer-option-mq-1-confirm-0");
    await app.press("id:answer-option-mq-1-confirm-0");

    await app.press("id:submit-answer-mq-1");
    await app.waitUntil(() => app.texts().includes("dedupCalls:1"));
    await expect(app.press("id:submit-answer-mq-1")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:answer-option-mq-1-confirm-1")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:question-prev-mq-1")).rejects.toThrow(/disabled/i);

    await app.press("id:release-dedup");
    await app.waitFor("id:approval-status-mq-1");
    expect(calls.length).toBe(1);
    expect(calls[0]?.answers).toEqual({
      mode: "canary",
      checks: ["unit"],
      confirm: "ship",
    });

    // 2) MCP minItems/maxItems validation jumps back to offending step and shows error;
    // optional field may stay empty.
    await app.waitFor("id:setup-mq-mcp");
    await app.press("id:setup-mq-mcp");
    await app.waitFor("id:answer-option-mcp-mq-tags-0");
    await app.press("id:answer-option-mcp-mq-tags-0");
    await app.press("id:question-next-mcp-mq");
    await app.waitFor("id:submit-answer-mcp-mq");
    expect(app.texts().some((t) => t.includes("(optional)"))).toBe(true);

    await app.press("id:submit-answer-mcp-mq");
    await app.waitFor("id:approval-error-mcp-mq");
    expect(app.texts().some((t) => t.includes("Choose at least 2 options."))).toBe(true);
    // Jumped back to step 1 (tags).
    await app.waitFor("id:answer-option-mcp-mq-tags-1");
    await app.press("id:answer-option-mcp-mq-tags-1");
    await app.press("id:question-next-mcp-mq");
    await app.waitFor("id:submit-answer-mcp-mq");
    await app.press("id:submit-answer-mcp-mq");
    await app.waitUntil(() => calls.length === 2);
    expect(calls[1]?.answers).toEqual({ tags: ["alpha", "beta"] });
  } finally {
    app.dispose();
  }
});
