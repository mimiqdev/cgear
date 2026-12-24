import { expect, open, test } from "nsh/test";

import { safeDomToken, threadIdentityKey } from "./sidebarOrganization";

function makeEnvironment(environmentId: string, name: string, port: number) {
  return {
    environmentId,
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

interface DispatchCall {
  envId: string;
  body: Record<string, unknown>;
}

function makeNetwork(options?: {
  onDispatch?: (call: DispatchCall) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
}) {
  const calls: DispatchCall[] = [];
  const envHandlers = (id: string, name: string, port: number) => ({
    [`POST http://127.0.0.1:${port}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: `sess-${id}`,
        accessToken: `tok-${id}`,
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment(id, name, port),
      },
    }),
    [`GET http://127.0.0.1:${port}/api/environment`]: () => ({
      status: 200,
      body: makeEnvironment(id, name, port),
    }),
    [`GET http://127.0.0.1:${port}/api/projects`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/threads`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/providers`]: () => ({ status: 200, body: [] }),
    [`POST http://127.0.0.1:${port}/api/rpc/dispatch`]: async (req: { body?: string | null }) => {
      const parsed =
        typeof req.body === "string" && req.body.trim() !== ""
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
      const call: DispatchCall = { envId: id, body: parsed };
      calls.push(call);
      if (options?.onDispatch) {
        return options.onDispatch(call);
      }
      return { status: 200, body: { commandId: parsed.commandId ?? "cmd", status: "accepted" } };
    },
  });

  return {
    calls,
    handlers: {
      ...envHandlers("env-alpha", "Alpha", 7391),
      ...envHandlers("env-beta", "Beta", 7392),
    },
  };
}

const ALPHA_SHARED_DOM = safeDomToken(threadIdentityKey("env-alpha", "shared-thr"));
const ALPHA_SECOND_DOM = safeDomToken(threadIdentityKey("env-alpha", "thr-a2"));
const ALPHA_DOCS_DOM = safeDomToken(threadIdentityKey("env-alpha", "thr-docs"));
const BETA_SHARED_DOM = safeDomToken(threadIdentityKey("env-beta", "shared-thr"));
const BETA_SECOND_DOM = safeDomToken(threadIdentityKey("env-beta", "thr-b2"));

test("touch entry, duplicate ID isolation, range skipping collapsed project, and hidden-target deselection", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSelection.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Enter selection mode via the scope popover touch entry.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor("id:sidebar-bulk-bar");
    expect(app.texts()).toContain("Select threads");

    // Selecting Beta's `shared-thr` does NOT select Alpha's `shared-thr`.
    await app.press(`id:thread-select-${BETA_SHARED_DOM}`);
    await app.waitUntil(() => app.texts().includes("1 selected"));

    // Copy IDs single unique ID vs duplicate raw IDs.
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.waitUntil(() => app.texts().includes("2 selected"));
    await app.press("id:sidebar-bulk-copy-ids");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("copied:env-alpha:shared-thr\nenv-beta:shared-thr")),
    );
    expect(app.texts().some((t) => t.includes("Prefixed with environment ID"))).toBe(true);

    // Clear, select Alpha Shared, collapse Docs, then touch Range to Beta Second -> skips Docs!
    await app.press("id:sidebar-bulk-clear");
    await app.waitFor("id:sidebar-bulk-bar", { state: "gone" });

    // Collapse Docs project first.
    await app.press("id:project-proj-a-docs");
    await app.waitFor(`id:thread-thr-docs`, { state: "gone" });

    // Re-enter selection mode, pick Alpha Shared as anchor, enable Range, tap Beta Second.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor("id:sidebar-bulk-bar");
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.waitUntil(() => app.texts().includes("1 selected"));
    await app.press("id:sidebar-bulk-range-toggle");
    await app.waitFor("id:sidebar-bulk-range-hint");
    await app.press(`id:thread-select-${BETA_SECOND_DOM}`);
    // Visible order is: Alpha Shared, Alpha Second, Beta Shared, Beta Second (4 rows, Docs excluded).
    await app.waitUntil(() => app.texts().includes("4 selected"));

    // Expand Docs, select Docs thread, then collapse Docs -> explicit deselection warning appears!
    await app.press("id:project-proj-a-docs");
    await app.waitFor(`id:thread-select-${ALPHA_DOCS_DOM}`);
    await app.press(`id:thread-select-${ALPHA_DOCS_DOM}`);
    await app.waitUntil(() => app.texts().includes("5 selected"));
    await app.press("id:project-proj-a-docs");
    await app.waitUntil(() => app.texts().includes("4 selected"));
    expect(
      app.texts().some((t) => t.includes("Deselected 1 thread hidden by the current filter or collapsed project.")),
    ).toBe(true);

    // Also test filter hiding selected rows: switch to Running -> only Alpha Second stays selected!
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-filter-running");
    await app.press("id:sidebar-scope-filter-running");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.texts().includes("1 selected"));
    expect(
      app.texts().some((t) => t.includes("Deselected 3 threads hidden by the current filter or collapsed project.")),
    ).toBe(true);

    // Progressive Escape: turn on Range mode -> first Escape exits Range, second clears selection.
    await app.press("id:sidebar-bulk-range-toggle");
    await app.waitFor("id:sidebar-bulk-range-hint");
    await app.press("id:sidebar-bulk-range-toggle");
    await app.waitFor("id:sidebar-bulk-range-hint", { state: "gone" });
    await app.press("id:sidebar-bulk-range-toggle");
    await app.waitFor("id:sidebar-bulk-range-hint");
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-bulk-range-hint", { state: "gone" });
    expect(app.shows("id:sidebar-bulk-bar")).toBe(true);
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-bulk-bar", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("bulk archive partial failure reports error and keeps only failed thread selected", async () => {
  const net = makeNetwork({
    onDispatch: (call) => {
      if (
        call.body.type === "threadArchive" &&
        call.envId === "env-alpha" &&
        call.body.threadId === "shared-thr"
      ) {
        return {
          status: 200,
          body: {
            commandId: call.body.commandId ?? "cmd",
            status: "rejected",
            error: "Thread is locked",
          },
        };
      }
      return {
        status: 200,
        body: { commandId: call.body.commandId ?? "cmd", status: "accepted" },
      };
    },
  });
  const app = await open("./sidebarSelection.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor("id:sidebar-bulk-bar");

    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.press(`id:thread-select-${BETA_SHARED_DOM}`);
    await app.waitUntil(() => app.texts().includes("2 selected"));

    await app.press("id:sidebar-bulk-archive");
    await app.waitFor("id:sidebar-bulk-feedback");
    const texts = app.texts();
    expect(texts.some((t) => t.includes("Archived 1 of 2 threads; 1 failed"))).toBe(true);
    expect(texts.some((t) => t.includes("Alpha Shared: Thread is locked"))).toBe(true);
    // Succeeded Beta Shared is deselected; failed Alpha Shared remains selected for retry!
    expect(texts).toContain("1 selected");
    expect(net.calls.filter((c) => c.body.type === "threadArchive")).toHaveLength(2);
  } finally {
    app.dispose();
  }
});

test("bulk delete cancel dialog aborts cleanly, and bulk fork preserves active selection", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSelection.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor("id:sidebar-bulk-bar");

    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.press(`id:thread-select-${BETA_SHARED_DOM}`);
    await app.waitUntil(() => app.texts().includes("2 selected"));

    // Bulk fork runs without changing active selection (protects A06 navigation).
    await app.press("id:sidebar-bulk-fork");
    await app.waitFor("id:sidebar-bulk-feedback");
    expect(app.texts().some((t) => t.includes("Forked 2 threads."))).toBe(true);
    expect(app.texts()).toContain("active:env-alpha:proj-a-work:shared-thr");
    expect(net.calls.filter((c) => c.body.type === "threadFork")).toHaveLength(2);

    // Re-enter selection mode and open Delete confirm dialog, then Cancel.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.press(`id:thread-select-${BETA_SHARED_DOM}`);
    await app.press("id:sidebar-bulk-delete");
    await app.waitFor("id:delete-threads-dialog");
    await app.press("id:delete-threads-cancel");
    await app.waitFor("id:delete-threads-dialog", { state: "gone" });
    expect(net.calls.filter((c) => c.body.type === "threadDelete")).toHaveLength(0);
    expect(app.texts()).toContain("2 selected");

    // Confirm Delete, then Cancel mid-batch while first delete is still in flight.
    await app.press("id:fixture-defer-delete");
    await app.press("id:sidebar-bulk-delete");
    await app.waitFor("id:delete-threads-dialog");
    await app.press("id:delete-threads-confirm");
    await app.waitFor("id:sidebar-bulk-cancel");
    await app.waitUntil(() => app.texts().includes("pending-deletes:1"));
    await app.press("id:sidebar-bulk-cancel");
    await app.press("id:fixture-release-delete");

    await app.waitFor("id:sidebar-bulk-feedback");
    expect(app.texts().some((t) => t.includes("Cancelled delete: 1 succeeded, 1 remaining"))).toBe(true);
    expect(net.calls.filter((c) => c.body.type === "threadDelete")).toHaveLength(1);
    // Remaining un-deleted thread stays selected!
    expect(app.texts()).toContain("1 selected");
  } finally {
    app.dispose();
  }
});

test("bulk bar stays usable at 280px mobile sidebar width", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSelection.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-select-mode");
    await app.press("id:sidebar-scope-select-mode");
    await app.waitFor("id:sidebar-bulk-bar");
    await app.press("id:sidebar-bulk-select-all");
    await app.waitUntil(() => app.texts().includes("5 selected"));
    expect(app.shows("id:sidebar-bulk-pin")).toBe(true);
    expect(app.shows("id:sidebar-bulk-fork")).toBe(true);
    expect(app.shows("id:sidebar-bulk-archive")).toBe(true);
    expect(app.shows("id:sidebar-bulk-copy-ids")).toBe(true);
    expect(app.shows("id:sidebar-bulk-delete")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("bulk settlement sends one command per environment for duplicate thread ids", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarSelection.fixture.tsx", {
    platform: "linux", width: 960, height: 760, network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:sidebar-project-scope");
    await app.press("id:sidebar-scope-select-mode");
    await app.press(`id:thread-select-${ALPHA_SHARED_DOM}`);
    await app.press(`id:thread-select-${BETA_SHARED_DOM}`);
    expect(app.shows("id:sidebar-bulk-unsettle")).toBe(false);
    await app.press("id:sidebar-bulk-settle");
    await app.waitFor("id:sidebar-bulk-feedback");
    expect(net.calls.filter(call => call.body.type === "threadSettle")
      .map(call => call.envId + "/" + call.body.threadId).sort())
      .toEqual(["env-alpha/shared-thr", "env-beta/shared-thr"]);
  } finally {
    app.dispose();
  }
});
