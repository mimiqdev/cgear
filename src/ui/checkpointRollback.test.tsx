import { expect, open, test } from "nsh/test";

const envADescriptor = {
  environmentId: "env-a",
  name: "Host A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7321",
  requiresPairing: true,
  providers: [],
};

const envBDescriptor = {
  environmentId: "env-b",
  name: "Host B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7322",
  requiresPairing: true,
  providers: [],
};

function statusBody(rootPath: string) {
  return {
    rootPath,
    branch: "main",
    headCommit: "abc1234",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
    ahead: 0,
    behind: 0,
    entries: [],
  };
}

function branchesBody() {
  return {
    current: "main",
    branches: [{ name: "main", current: true }],
  };
}

function cp(
  id: string,
  threadId: string,
  runId: string,
  status: "captured" | "pending" | "failed" = "captured",
  error?: string,
) {
  return {
    id,
    threadId,
    runId,
    gitRef: `refs/cgear/checkpoints/${threadId}/${runId}`,
    status,
    ...(error !== undefined ? { error } : {}),
    createdAt: "2026-12-23T00:01:00Z",
  };
}

function makeNetwork(options: {
  onRollback?: (threadId: string, runId: string) => { status: number; body: unknown };
}) {
  const routes: Record<string, () => { status: number; body: unknown }> = {
    "POST http://127.0.0.1:7321/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a",
        accessToken: "tok-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: envADescriptor,
      },
    }),
    "POST http://127.0.0.1:7322/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-b",
        accessToken: "tok-b",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: envBDescriptor,
      },
    }),
    "POST http://127.0.0.1:7321/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7322/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "GET http://127.0.0.1:7322/api/threads/t-env-b/vcs/status": () => ({
      status: 200,
      body: statusBody("/tmp/proj-b"),
    }),
    "GET http://127.0.0.1:7322/api/threads/t-env-b/vcs/branches": () => ({
      status: 200,
      body: branchesBody(),
    }),
    "GET http://127.0.0.1:7322/api/threads/t-env-b/checkpoints": () => ({
      status: 200,
      body: [cp("cp-env-b", "t-env-b", "run-b1")],
    }),
  };

  const threadIds = [
    "t-idle",
    "t-b",
    "t-running",
    "t-queued",
    "t-waiting",
    "t-archived",
    "t-offered",
    "t-transferring",
    "t-released",
    "t-adopted",
  ];
  for (const tid of threadIds) {
    routes[`GET http://127.0.0.1:7321/api/threads/${tid}/vcs/status`] = () => ({
      status: 200,
      body: statusBody("/tmp/proj-a"),
    });
    routes[`GET http://127.0.0.1:7321/api/threads/${tid}/vcs/branches`] = () => ({
      status: 200,
      body: branchesBody(),
    });
    routes[`GET http://127.0.0.1:7321/api/threads/${tid}/checkpoints`] = () => ({
      status: 200,
      body:
        tid === "t-idle"
          ? [
              cp("cp-1", tid, "run-1", "captured"),
              cp("cp-pending", tid, "run-2", "pending"),
              cp("cp-failed", tid, "run-3", "failed", "snapshot disk full"),
            ]
          : [cp(`cp-${tid}`, tid, "run-1", "captured")],
    });
    routes[`POST http://127.0.0.1:7321/api/threads/${tid}/checkpoints/run-1/rollback`] = () =>
      options.onRollback
        ? options.onRollback(tid, "run-1")
        : { status: 200, body: { ok: true } };
  }
  return routes;
}

test("two-step confirmation warns, cancel sends no request, and errors/success are shown", async () => {
  const rollbackRequests: string[] = [];
  let attempt = 0;

  const app = await open("./checkpointRollback.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    network: makeNetwork({
      onRollback: (threadId, runId) => {
        attempt += 1;
        rollbackRequests.push(`${threadId}:${runId}`);
        if (attempt === 1) {
          return {
            status: 403,
            body: { code: "forbidden", message: "insufficient scope", retryable: false },
          };
        }
        if (attempt === 2) {
          return {
            status: 409,
            body: {
              code: "checkpoint_rollback_failed",
              message: "dirty worktree conflict",
              retryable: false,
            },
          };
        }
        if (attempt === 3) {
          return {
            status: 404,
            body: {
              code: "checkpoint_rollback_failed",
              message: "no checkpoint found",
              retryable: false,
            },
          };
        }
        return { status: 200, body: { ok: true } };
      },
    }),
  });

  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitFor("id:checkpoint-rollback-cp-1");

    // Incomplete checkpoints are disabled and explain why.
    await app.waitFor("id:checkpoint-rollback-reason-cp-pending");
    expect(
      app.texts().some((text) => text.includes("still pending")),
    ).toBe(true);
    await app.waitFor("id:checkpoint-rollback-reason-cp-failed");
    expect(
      app.texts().some((text) => text.includes("checkpoint failed")),
    ).toBe(true);
    expect(
      app.texts().some((text) => text.includes("snapshot disk full")),
    ).toBe(true);

    // Incomplete checkpoints are disabled and open no dialog or request.
    await expect(app.press("id:checkpoint-rollback-cp-pending")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:checkpoint-rollback-cp-failed")).rejects.toThrow(/disabled/i);
    expect(app.shows("id:checkpoint-rollback-dialog")).toBe(false);
    expect(rollbackRequests).toEqual([]);

    // First click on captured checkpoint opens explicit confirmation dialog without sending RPC.
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-dialog");
    expect(rollbackRequests).toEqual([]);
    expect(app.texts().some((text) => text.includes("Roll back to checkpoint?"))).toBe(true);
    expect(
      app.texts().some((text) => text.includes("Workspace files will be restored")),
    ).toBe(true);
    expect(
      app.texts().some((text) => text.includes("Native session history after this target may also be rolled back")),
    ).toBe(true);
    expect(
      app.texts().some((text) => text.includes("Local timeline history records are preserved.")),
    ).toBe(true);

    // Cancel closes the dialog without sending any request.
    await app.press("id:checkpoint-rollback-cancel");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    expect(rollbackRequests).toEqual([]);

    // 403 rejection surfaced in dialog.
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-confirm");
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitFor("id:checkpoint-rollback-error");
    expect(
      app.texts().some((text) => text.includes("Rollback rejected (403)") && text.includes("Operate permission")),
    ).toBe(true);

    // 409 conflict surfaced in dialog.
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Rollback blocked (409)") && text.includes("dirty worktree conflict")),
    );

    // 404 not found surfaced in dialog.
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Rollback target not found (404)") && text.includes("no checkpoint found")),
    );

    // Retry succeeds -> dialog closes and success banner notes local history preserved.
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    await app.waitFor("id:checkpoint-rollback-success");
    expect(
      app.texts().some((text) => text.includes("Local timeline history was preserved.")),
    ).toBe(true);
    expect(rollbackRequests).toEqual([
      "t-idle:run-1",
      "t-idle:run-1",
      "t-idle:run-1",
      "t-idle:run-1",
    ]);
  } finally {
    app.dispose();
  }
});

test("busy, archived, and handoff states disable rollback with explicit reasons; adopted allows confirm", async () => {
  const rollbackRequests: string[] = [];
  const app = await open("./checkpointRollback.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    network: makeNetwork({
      onRollback: (tid, rid) => {
        rollbackRequests.push(`${tid}:${rid}`);
        return { status: 200, body: { ok: true } };
      },
    }),
  });

  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitFor("id:checkpoint-rollback-cp-1");

    const blockedCases: Array<{ btn: string; cpId: string; badge: string; reason: string }> = [
      {
        btn: "id:fix-t-running",
        cpId: "cp-t-running",
        badge: "Turn running",
        reason: "current or queued turn",
      },
      {
        btn: "id:fix-t-queued",
        cpId: "cp-t-queued",
        badge: "Turn running",
        reason: "current or queued turn",
      },
      {
        btn: "id:fix-t-waiting",
        cpId: "cp-t-waiting",
        badge: "Turn running",
        reason: "current or queued turn",
      },
      {
        btn: "id:fix-t-archived",
        cpId: "cp-t-archived",
        badge: "Archived",
        reason: "Unarchive this thread",
      },
      {
        btn: "id:fix-t-offered",
        cpId: "cp-t-offered",
        badge: "Handoff pending",
        reason: "Cancel the handoff first",
      },
      {
        btn: "id:fix-t-transferring",
        cpId: "cp-t-transferring",
        badge: "Handoff active",
        reason: "being handed off",
      },
      {
        btn: "id:fix-t-released",
        cpId: "cp-t-released",
        badge: "Read-only",
        reason: "read-only here",
      },
    ];

    for (const item of blockedCases) {
      await app.press(item.btn);
      await app.waitFor(`id:checkpoint-rollback-${item.cpId}`);
      await app.waitFor("id:checkpoints-status-badge");
      expect(app.texts().some((text) => text.includes(item.badge))).toBe(true);
      await app.waitFor(`id:checkpoint-rollback-reason-${item.cpId}`);
      expect(app.texts().some((text) => text.includes(item.reason))).toBe(true);
      await expect(app.press(`id:checkpoint-rollback-${item.cpId}`)).rejects.toThrow(/disabled/i);
      expect(app.shows("id:checkpoint-rollback-dialog")).toBe(false);
    }

    // Adopted (terminal unlocked handoff) allows opening confirmation dialog.
    await app.press("id:fix-t-adopted");
    await app.waitFor("id:checkpoint-rollback-cp-t-adopted");
    expect(app.shows("id:checkpoints-status-badge")).toBe(false);
    await app.press("id:checkpoint-rollback-cp-t-adopted");
    await app.waitFor("id:checkpoint-rollback-dialog");
    await app.press("id:checkpoint-rollback-cancel");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    expect(rollbackRequests).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("closes dialog on thread switch and blocks double-click while rollback is in flight", async () => {
  const app = await open("./checkpointRollback.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    network: makeNetwork({}),
  });

  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitFor("id:checkpoint-rollback-cp-1");

    // 1. Open dialog on Thread Idle, background switch to Thread B -> dialog closes with zero calls.
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-dialog");
    await app.keyboard.press("mod+shift+b");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    await app.waitFor("id:checkpoint-rollback-cp-t-b");
    expect(app.texts().some((text) => text.includes("calls=0"))).toBe(true);

    // 2. Switch back to Idle, hold the response while testing duplicate clicks.
    // Confirm disables both confirm and cancel buttons so double-click cannot fire a second request.
    await app.press("id:fix-t-idle");
    await app.waitFor("id:checkpoint-rollback-cp-1");
    await app.press("id:fix-hold-on");
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-confirm");
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitUntil(() => app.texts().some((text) => text.includes("calls=1")));
    await expect(app.press("id:checkpoint-rollback-confirm")).rejects.toThrow(/disabled/i);
    await expect(app.press("id:checkpoint-rollback-cancel")).rejects.toThrow(/disabled/i);
    expect(app.texts().some((text) => text.includes("calls=1"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("stale thread/env responses and live busy transition cannot leak or send rollback", async () => {
  const app = await open("./checkpointRollback.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    network: makeNetwork({}),
  });

  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitFor("id:checkpoint-rollback-cp-1");

    // 1. In-flight rollback on Thread Idle -> switch to Thread B -> late 409 reject does not leak or refresh Thread B.
    await app.press("id:fix-hold-on");
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-confirm");
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitUntil(() => app.texts().some((text) => text.includes("calls=1")));
    await app.keyboard.press("mod+shift+b");
    await app.waitFor("id:checkpoint-rollback-cp-t-b");
    const stateAfterSwitchB = app.texts().find((text) => text.includes("bref=")) ?? "";
    await app.press("id:fix-reject-409");
    await app.waitUntil(() => app.texts().some((text) => text.includes("settled:reject")));
    expect(app.shows("id:checkpoint-rollback-error")).toBe(false);
    expect(app.shows("id:checkpoint-rollback-dialog")).toBe(false);
    expect(app.texts().some((text) => text.includes("late conflict"))).toBe(false);
    expect(app.texts().find((text) => text.includes("bref=")) ?? "").toBe(stateAfterSwitchB);

    // 2. In-flight rollback on Thread Idle -> switch to Env B -> late resolve does not leak success or refresh Env B.
    await app.press("id:fix-t-idle");
    await app.waitFor("id:checkpoint-rollback-cp-1");
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-confirm");
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitUntil(() => app.texts().some((text) => text.includes("calls=2")));
    await app.keyboard.press("mod+shift+e");
    await app.waitFor("id:checkpoint-rollback-cp-env-b");
    const stateAfterSwitchEnvB = app.texts().find((text) => text.includes("bref=")) ?? "";
    await app.press("id:fix-resolve");
    await app.waitUntil(() => app.texts().some((text) => text.includes("settled:resolve")));
    expect(app.shows("id:checkpoint-rollback-success")).toBe(false);
    expect(app.shows("id:checkpoint-rollback-dialog")).toBe(false);
    expect(app.texts().find((text) => text.includes("bref=")) ?? "").toBe(stateAfterSwitchEnvB);

    // 3. Open dialog on Idle, thread becomes running while dialog is open -> confirm disabled + warning shown, no request sent.
    await app.press("id:fix-hold-off");
    await app.press("id:fix-t-idle");
    await app.waitFor("id:checkpoint-rollback-cp-1");
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-dialog");
    await app.keyboard.press("mod+shift+r");
    await app.waitFor("id:checkpoint-rollback-blocked-reason");
    await expect(app.press("id:checkpoint-rollback-confirm")).rejects.toThrow(/disabled/i);
    expect(app.texts().some((text) => text.includes("calls=2"))).toBe(true);
    await app.press("id:checkpoint-rollback-cancel");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
  } finally {
    app.dispose();
  }
});
