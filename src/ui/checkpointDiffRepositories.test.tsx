import { expect, open, test } from "nsh/test";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitStatusSnapshot,
} from "../contracts";

const BASE = "http://127.0.0.1:7541";
const THREAD_IDS = ["t-multi", "t-empty", "t-truncated", "t-stale"] as const;

function makeNetwork() {
  const descriptor = {
    environmentId: "env-cp",
    name: "Checkpoint Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7541",
    requiresPairing: true,
    providers: [],
  };
  const routes: Record<string, () => { status: number; body: unknown }> = {
    [`POST ${BASE}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-cp",
        accessToken: "tok-checkpoints",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptor,
      },
    }),
    [`POST ${BASE}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
  const checkpoints: Record<string, CheckpointRecord[]> = {
    "t-multi": [
      {
        id: "cp-m1",
        threadId: "t-multi",
        runId: "run-m1",
        gitRef: "refs/cgear/checkpoints/t-multi/run-m1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
      {
        id: "cp-m2",
        threadId: "t-multi",
        runId: "run-m2",
        gitRef: "refs/cgear/checkpoints/t-multi/run-m2",
        status: "captured",
        createdAt: "2026-12-23T00:02:00Z",
      },
    ],
    "t-empty": [
      {
        id: "cp-e1",
        threadId: "t-empty",
        runId: "run-e1",
        gitRef: "refs/cgear/checkpoints/t-empty/run-e1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
    ],
    "t-truncated": [
      {
        id: "cp-t1",
        threadId: "t-truncated",
        runId: "run-t1",
        gitRef: "refs/cgear/checkpoints/t-truncated/run-t1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
    ],
    "t-stale": [
      {
        id: "cp-s1",
        threadId: "t-stale",
        runId: "run-s1",
        gitRef: "refs/cgear/checkpoints/t-stale/run-s1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
    ],
  };
  for (const threadId of THREAD_IDS) {
    const status: GitStatusSnapshot = {
      rootPath: "/tmp/checkpoint-project",
      branch: "main",
      headCommit: "abc1234",
      hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [],
    };
    const branches: GitBranchesSnapshot = {
      current: "main",
      branches: [{ name: "main", current: true }],
    };
    routes[`GET ${BASE}/api/threads/${threadId}/vcs/status`] = () => ({
      status: 200,
      body: status,
    });
    routes[`GET ${BASE}/api/threads/${threadId}/vcs/branches`] = () => ({
      status: 200,
      body: branches,
    });
    routes[`GET ${BASE}/api/threads/${threadId}/checkpoints`] = () => ({
      status: 200,
      body: checkpoints[threadId],
    });
  }
  return routes;
}

async function setupApp() {
  const app = await open("./checkpointDiffRepositories.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    network: makeNetwork(),
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-multi")));
  return app;
}

async function selectCheckpointScope(
  app: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  await app.press("id:vcs-scope-select");
  await app.waitFor("text:Checkpoint");
  await app.press("text:Checkpoint");
  await app.waitFor("id:vcs-diff-header");
}

test("shows per-repository diffs, filters with the selector, and keeps keyboard focus", async () => {
  const app = await setupApp();
  try {
    await selectCheckpointScope(app);
    await app.waitUntil(
      () => app.texts().includes("+api change") && app.texts().includes("+web change"),
    );
    await app.waitFor("id:vcs-checkpoint-repository-select");
    expect(app.texts()).toContain("All repositories");

    // Selecting a repository narrows the visible diff and stats to that repository.
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:web (packages/web)");
    await app.press("text:web (packages/web)");
    await app.waitUntil(() => app.texts().includes("+web change"));
    expect(app.texts()).not.toContain("+api change");
    expect(app.texts()).toContain("web");
    expect(app.texts().some((text) => text.includes("+web change"))).toBe(true);

    // The selector keeps keyboard focus after choosing; keyboard switches to "All repositories".
    await app.keyboard.press("Enter");
    await app.keyboard.press("Home");
    await app.keyboard.press("Enter");
    await app.waitUntil(
      () => app.texts().includes("+api change") && app.texts().includes("+web change"),
    );
    expect(app.texts()).toContain("All repositories");

    // Keyboard selection again narrows to a repository without a pointer press.
    await app.keyboard.press("Enter");
    await app.keyboard.press("Home");
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("Enter");
    await app.waitUntil(() => app.texts().includes("+api change") && !app.texts().includes("+web change"));
    expect(app.texts()).not.toContain("+web change");
    expect(app.texts()).not.toContain("All repositories");
    expect(app.shows("id:vcs-checkpoint-repository-select")).toBe(true);

    // A manual refresh reloads the active turn diff while keeping the repository selection.
    const callsBeforeRefresh = app.texts().find((text) => text.includes("calls=")) ?? "";
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => {
      const current = app.texts().find((text) => text.includes("calls=")) ?? "";
      return current !== callsBeforeRefresh;
    });
    await app.waitUntil(() => app.texts().includes("+api change"));
    expect(app.texts()).not.toContain("+web change");
    expect(app.texts()).not.toContain("All repositories");

    // Switching threads clears the repository filter and returns to all repositories.
    await app.press("id:fix-thread-empty");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-empty")));
    await app.press("id:fix-thread-multi");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-multi")));
    await selectCheckpointScope(app);
    await app.waitUntil(
      () => app.texts().includes("+api change") && app.texts().includes("+web change"),
    );
    expect(app.texts()).toContain("All repositories");
    expect(app.shows("id:vcs-checkpoint-repository-select")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("renders empty checkpoint ranges and truncated diffs without stale repositories", async () => {
  const app = await setupApp();
  try {
    await selectCheckpointScope(app);
    await app.waitUntil(() => app.texts().includes("+api change"));

    await app.press("id:fix-thread-empty");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-empty")));
    await selectCheckpointScope(app);
    await app.waitFor("id:vcs-checkpoint-empty");
    expect(app.texts()).toContain("No net changes in this selection.");
    expect(app.shows("id:vcs-checkpoint-repository-select")).toBe(false);
    expect(app.shows("id:vcs-diff-truncated")).toBe(false);
    expect(app.texts()).not.toContain("+api change");
    expect(app.texts()).not.toContain("+web change");

    await app.press("id:fix-thread-truncated");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:t-truncated")),
    );
    await selectCheckpointScope(app);
    await app.waitFor("id:vcs-diff-truncated");
    expect(
      app.texts().some(
        (text) =>
          text.includes("truncated by the server") &&
          text.includes("incomplete"),
      ),
    ).toBe(true);
    await app.waitUntil(() => app.texts().includes("+partial truncated change"));
    await app.waitFor("id:vcs-checkpoint-repository-select");
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:web (packages/web)");
    await app.press("text:web (packages/web)");
    await app.waitUntil(() => app.texts().includes("+web change"));
    expect(app.texts()).not.toContain("+partial truncated change");
    // The response was truncated overall, so the warning remains visible for any selection.
    expect(app.shows("id:vcs-diff-truncated")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("thread switches and newer requests discard stale checkpoint diffs and reset selection", async () => {
  const app = await setupApp();
  try {
    await app.press("id:fix-thread-stale");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-stale")));
    await app.press("id:fix-hold-next");
    await selectCheckpointScope(app);
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("held=1")),
    );

    // Switch threads while the stale thread's diff is still pending.
    await app.press("id:fix-thread-multi");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-multi")));
    await selectCheckpointScope(app);
    await app.waitUntil(
      () => app.texts().includes("+api change") && app.texts().includes("+web change"),
    );
    expect(app.texts().some((text) => text.includes("aborted=") && !text.includes("aborted=0"))).toBe(true);

    await app.press("id:fix-resolve-held");
    await app.waitUntil(() => app.texts().some((text) => text.includes("held=0")));
    await app.wait(30);
    expect(app.texts()).not.toContain("+stale thread change");
    expect(app.texts()).toContain("+api change");
    expect(app.texts()).toContain("+web change");

    // Same-thread out-of-order response: an older turn-range request cannot overwrite full thread.
    await app.press("id:fix-hold-next");
    await app.press("id:checkpoint-mode-turn-range");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("held=1")),
    );
    expect(app.texts().some((text) => text.includes("last=t-multi:0->3"))).toBe(true);
    await app.press("id:checkpoint-mode-full-thread");
    await app.waitUntil(
      () => app.texts().includes("+api change") && app.texts().includes("+web change"),
    );
    await app.press("id:fix-resolve-held");
    await app.waitUntil(() => app.texts().some((text) => text.includes("held=0")));
    await app.wait(30);
    expect(app.texts()).not.toContain("+range only change");
    expect(app.texts()).toContain("+api change");
    expect(app.texts()).toContain("+web change");
  } finally {
    app.dispose();
  }
});
