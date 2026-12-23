import { expect, open, test } from "nsh/test";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitStatusSnapshot,
} from "../contracts";
import { CHANGES_AUTO_REFRESH_INTERVAL_MS } from "./changesRefresh";

const BASE = "http://127.0.0.1:7531";
const statusKey = (tid: string) => `GET ${BASE}/api/threads/${tid}/vcs/status`;
const branchesKey = (tid: string) => `GET ${BASE}/api/threads/${tid}/vcs/branches`;
const checkpointsKey = (tid: string) => `GET ${BASE}/api/threads/${tid}/checkpoints`;
const rollbackKey = `POST ${BASE}/api/threads/t-a/checkpoints/run-1/rollback`;
const diffAKey =
  `GET ${BASE}/api/threads/t-a/vcs/diff?path=src%2Fa.ts&scope=working&ignoreWhitespace=false`;

interface StubResponse {
  status?: number;
  body?: unknown;
}

function makeNetwork() {
  const descriptor = {
    environmentId: "env-a",
    name: "Changes Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7531",
    requiresPairing: true,
    providers: [],
  };
  const statuses: Record<string, GitStatusSnapshot> = {
    "t-a": {
      rootPath: "/tmp/changes-project",
      branch: "main",
      headCommit: "aaa1111",
      hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [
        { path: "src/a.ts", staged: false, unstaged: true, status: "modified" },
      ],
    },
    "t-b": {
      rootPath: "/tmp/changes-project",
      branch: "other",
      headCommit: "bbb2222",
      hasPrimaryRemote: true, isDefaultRef: false, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [],
    },
  };
  const branches: Record<string, GitBranchesSnapshot> = {
    "t-a": {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "main",
      branches: [
        { name: "main", current: true, isDefault: false, worktreePath: null },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
      ],
    },
    "t-b": {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "other",
      branches: [{ name: "other", current: true, isDefault: false, worktreePath: null }],
    },
  };
  const checkpoints: Record<string, CheckpointRecord[]> = {
    "t-a": [
      {
        id: "cp-1",
        threadId: "t-a",
        runId: "run-1",
        gitRef: "refs/cgear/checkpoints/t-a/run-1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
    ],
    "t-b": [],
  };
  const calls: string[] = [];
  const rollbackCalls: string[] = [];

  const dispatch = (key: string, body: unknown): StubResponse => {
    calls.push(key);
    return { status: 200, body };
  };
  const diffBody = {
    path: "src/a.ts",
    staged: false,
    patch:
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
    truncated: false,
    binary: false,
  };
  const routes: Record<string, () => StubResponse> = {
    [`POST ${BASE}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-changes",
        accessToken: "tok-changes",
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
  for (const tid of ["t-a", "t-b"]) {
    routes[statusKey(tid)] = () => dispatch(statusKey(tid), statuses[tid]);
    routes[branchesKey(tid)] = () => dispatch(branchesKey(tid), branches[tid]);
    routes[checkpointsKey(tid)] = () => dispatch(checkpointsKey(tid), checkpoints[tid]);
  }
  routes[diffAKey] = () => dispatch(diffAKey, diffBody);
  routes[rollbackKey] = () => {
    calls.push(rollbackKey);
    rollbackCalls.push("run-1");
    return { status: 200, body: { ok: true } };
  };

  return {
    routes,
    statuses,
    branches,
    checkpoints,
    calls,
    rollbackCalls,
  };
}

const count = (calls: readonly string[], key: string) =>
  calls.filter((entry) => entry === key).length;

test("background polling refreshes status and branches, pauses while hidden, and resumes when stale", async () => {
  const net = makeNetwork();
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    clock: {},
    network: net.routes,
  });
  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-a")));
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.waitFor("id:vcs-branch");

    expect(count(net.calls, statusKey("t-a"))).toBe(1);
    expect(count(net.calls, branchesKey("t-a"))).toBe(1);
    expect(count(net.calls, checkpointsKey("t-a"))).toBe(1);
    expect(count(net.calls, diffAKey)).toBe(0);

    expect(app.texts().includes("No upstream")).toBe(true);
    // External edits and checkout become visible without clicking refresh.
    net.statuses["t-a"] = {
      ...net.statuses["t-a"]!,
      branch: "feature", isDefaultRef: false, aheadOfDefaultCount: 2, ahead: 2,
      entries: [
        ...net.statuses["t-a"]!.entries,
        { path: "src/b.ts", staged: false, unstaged: true, status: "added" },
      ],
    };
    net.branches["t-a"] = {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "feature",
      branches: [
        { name: "main", current: false, isDefault: false, worktreePath: null },
        { name: "feature", current: true, isDefault: false, worktreePath: null },
      ],
    };
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS);
    await app.waitFor("id:vcs-file-unstaged-src/b.ts");
    await app.waitUntil(() => app.texts().some((text) => text.includes("feature")));
    expect(count(net.calls, statusKey("t-a"))).toBe(2);
    expect(count(net.calls, branchesKey("t-a"))).toBe(2);
    expect(count(net.calls, diffAKey)).toBe(0);

    expect(app.texts().includes("+2 vs base")).toBe(true);
    net.statuses["t-a"] = {
      ...net.statuses["t-a"]!, hasUpstream: true, upstreamRef: "origin/feature",
    };
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS);
    await app.waitUntil(() => app.texts().includes("↑2 ↓0"));

    // Hidden app pauses polling entirely.
    await app.setLifecycle("background");
    const hiddenStatus = count(net.calls, statusKey("t-a"));
    const hiddenBranches = count(net.calls, branchesKey("t-a"));
    const hiddenCheckpoints = count(net.calls, checkpointsKey("t-a"));
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(count(net.calls, statusKey("t-a"))).toBe(hiddenStatus);
    expect(count(net.calls, branchesKey("t-a"))).toBe(hiddenBranches);
    expect(count(net.calls, checkpointsKey("t-a"))).toBe(hiddenCheckpoints);

    // Returning after the interval refreshes once immediately and resumes polling.
    net.statuses["t-a"] = { ...net.statuses["t-a"]!, branch: "resumed" };
    net.branches["t-a"] = {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "resumed",
      branches: [{ name: "resumed", current: true, isDefault: false, worktreePath: null }],
    };
    await app.setLifecycle("active");
    await app.waitUntil(() => app.texts().some((text) => text.includes("resumed")));
    expect(count(net.calls, statusKey("t-a"))).toBe(hiddenStatus + 1);

    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS);
    expect(count(net.calls, statusKey("t-a"))).toBe(hiddenStatus + 2);
  } finally {
    app.dispose();
  }
});

test("background refresh is passive while manual refresh shows loading and reloads the active diff once", async () => {
  const net = makeNetwork();
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    clock: {},
    network: net.routes,
  });
  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-a")));
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.press("id:vcs-file-unstaged-src/a.ts");
    await app.waitFor("id:vcs-diff-line-add-1");
    expect(count(net.calls, diffAKey)).toBe(1);

    // Repeated background polls keep the loaded large diff untouched.
    for (let index = 0; index < 3; index += 1) {
      await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    }
    expect(count(net.calls, statusKey("t-a"))).toBe(4);
    expect(count(net.calls, diffAKey)).toBe(1);
    expect(app.shows("id:vcs-diff-line-add-1")).toBe(true);

    // A pending background refresh is invisible to the manual loading state and leaves the diff loaded.
    await app.press("id:fix-hold-status");
    const backgroundAdvance = app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    expect(app.enabled("id:vcs-refresh")).toBe(true);
    expect(app.shows("id:vcs-diff-line-add-1")).toBe(true);
    const updatedStatus: GitStatusSnapshot = {
      ...net.statuses["t-a"]!,
      entries: [
        ...net.statuses["t-a"]!.entries,
        { path: "src/b.ts", staged: false, unstaged: true, status: "added" },
      ],
    };
    net.statuses["t-a"] = updatedStatus;
    await app.press("id:fix-resolve-status");
    await backgroundAdvance;
    await app.waitFor("id:vcs-file-unstaged-src/b.ts");
    expect(count(net.calls, diffAKey)).toBe(1);
    expect(app.shows("id:vcs-diff-line-add-1")).toBe(true);

    // Manual refresh disables its button while loading and reloads the active diff exactly once.
    await app.press("id:fix-hold-status");
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    await app.waitUntil(() => !app.enabled("id:vcs-refresh"));
    await app.press("id:fix-resolve-status");
    await app.waitUntil(() => app.enabled("id:vcs-refresh"));
    await app.waitUntil(() => count(net.calls, diffAKey) === 2);
    expect(count(net.calls, diffAKey)).toBe(2);
  } finally {
    app.dispose();
  }
});

test("thread switches and late responses cannot overwrite newer state", async () => {
  const net = makeNetwork();
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    clock: {},
    network: net.routes,
  });
  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-a")));
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");

    // A slower earlier background response cannot overwrite a newer manual refresh.
    await app.press("id:fix-hold-status");
    const backgroundAdvance = app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    net.statuses["t-a"] = { ...net.statuses["t-a"]!, branch: "newer" };
    net.branches["t-a"] = {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "newer",
      branches: [{ name: "newer", current: true, isDefault: false, worktreePath: null }],
    };
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => app.texts().some((text) => text.includes("newer")));
    await app.press("id:fix-resolve-status");
    await backgroundAdvance;
    await app.clock!.runFor(1);
    expect(app.texts().some((text) => text.includes("newer"))).toBe(true);
    expect(app.texts().some((text) => text.includes("main"))).toBe(false);

    // Switching to thread B while thread A is held discards A and polls B only.
    await app.press("id:fix-hold-status");
    const threadSwitchAdvance = app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    await app.press("id:fix-thread-b");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-b")));
    const threadBStatusBefore = count(net.calls, statusKey("t-b"));
    await app.press("id:fix-resolve-status");
    await threadSwitchAdvance;
    await app.clock!.runFor(1);
    expect(app.texts().some((text) => text.includes("ready:t-b"))).toBe(true);
    expect(app.texts().some((text) => text.includes("newer"))).toBe(false);

    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS * 2 + 20);
    expect(count(net.calls, statusKey("t-b"))).toBeGreaterThan(threadBStatusBefore);
  } finally {
    app.dispose();
  }
});

test("unmounting stops polling and discards late responses until remounted", async () => {
  const net = makeNetwork();
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    clock: {},
    network: net.routes,
  });
  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-a")));
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");

    await app.press("id:fix-hold-status");
    const unmountAdvance = app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    const statusBeforeUnmount = count(net.calls, statusKey("t-a"));
    const branchesBeforeUnmount = count(net.calls, branchesKey("t-a"));
    const checkpointsBeforeUnmount = count(net.calls, checkpointsKey("t-a"));
    await app.press("id:fix-toggle-panel");
    await app.waitFor("id:fix-panel-hidden");
    net.statuses["t-a"] = { ...net.statuses["t-a"]!, branch: "after-unmount" };
    await app.press("id:fix-resolve-status");
    await unmountAdvance;
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(count(net.calls, statusKey("t-a"))).toBe(statusBeforeUnmount);
    expect(count(net.calls, branchesKey("t-a"))).toBe(branchesBeforeUnmount);
    expect(count(net.calls, checkpointsKey("t-a"))).toBe(checkpointsBeforeUnmount);

    await app.press("id:fix-toggle-panel");
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.waitUntil(() => count(net.calls, statusKey("t-a")) === statusBeforeUnmount + 1);
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    expect(count(net.calls, statusKey("t-a"))).toBe(statusBeforeUnmount + 2);
  } finally {
    app.dispose();
  }
});

test("checkpoint rollback confirmation survives polling, pauses background work, and resumes after close", async () => {
  const net = makeNetwork();
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 820,
    clock: {},
    network: net.routes,
  });
  try {
    await app.waitFor("id:fix-setup");
    await app.press("id:fix-setup");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-a")));
    await app.waitFor("id:checkpoint-rollback-cp-1");

    // Hold a poll that would replace the branch while confirmation is open.
    net.statuses["t-a"] = { ...net.statuses["t-a"]!, branch: "late-poll" };
    await app.press("id:fix-hold-status");
    const pending = app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS + 10);
    await app.waitUntil(() => app.texts().some((text) => text.includes("hold=0/1")));
    await pending;
    await app.press("id:fix-resolve-later");
    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-dialog");
    await app.clock!.runFor(510);
    expect(app.texts().some((text) => text.includes("hold=0/0"))).toBe(true);
    expect(app.texts().some((text) => text.includes("late-poll"))).toBe(false);
    const statusBeforeDialog = count(net.calls, statusKey("t-a"));
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(count(net.calls, statusKey("t-a"))).toBe(statusBeforeDialog);
    expect(app.shows("id:checkpoint-rollback-dialog")).toBe(true);
    await app.press("id:checkpoint-rollback-cancel");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    expect(net.rollbackCalls).toEqual([]);

    await app.press("id:checkpoint-rollback-cp-1");
    await app.waitFor("id:checkpoint-rollback-confirm");
    await app.press("id:checkpoint-rollback-confirm");
    await app.waitFor("id:checkpoint-rollback-dialog", { state: "gone" });
    await app.waitFor("id:checkpoint-rollback-success");
    expect(net.rollbackCalls).toEqual(["run-1"]);
    await app.clock!.runFor(1);
    const statusAfterRollback = count(net.calls, statusKey("t-a"));
    await app.clock!.runFor(CHANGES_AUTO_REFRESH_INTERVAL_MS);
    expect(count(net.calls, statusKey("t-a"))).toBe(statusAfterRollback + 1);
  } finally {
    app.dispose();
  }
});

test("large file diff recycles unified and split rows without another patch request", async () => {
  const net = makeNetwork();
  const rows = Array.from({ length: 6000 }, (_, i) => "+changed line " + (i + 1));
  net.routes[diffAKey] = () => {
    net.calls.push(diffAKey);
    return { status: 200, body: {
      path: "src/a.ts", staged: false, truncated: false, binary: false,
      patch: "@@ -0,0 +1,6000 @@\n" + rows.join("\n"),
    }};
  };
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux", width: 900, height: 820, clock: {}, network: net.routes,
  });
  try {
    await app.press("id:fix-setup");
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.press("id:vcs-file-unstaged-src/a.ts");
    for (const mode of ["unified", "split"]) {
      if (mode === "split") await app.press("id:diff-split-toggle");
      const list = "id:vcs-diff-" + mode + "-rows";
      await app.waitFor(list);
      const inView = () => app.texts().filter(text => text.includes("changed line "));
      await app.waitUntil(() => inView().some(text => text.endsWith("line 1")));
      expect(inView().length < 200).toBe(true);
      await app.scroll(list, 3000);
      await app.waitUntil(() => inView().some(text => Number(text.split(" ").pop()) > 100));
      expect(inView().length < 200).toBe(true);
      if (mode === "unified") {
        const visibleLine = Number(inView()[Math.floor(inView().length / 2)]!.split(" ").pop());
        await app.press("id:vcs-diff-line-add-" + visibleLine);
        await app.waitFor("id:vcs-review-comment-input");
        expect(app.texts().includes("src/a.ts:" + visibleLine)).toBe(true);
        await app.press("id:vcs-review-comment-cancel");
      }
    }
    expect(count(net.calls, diffAKey)).toBe(1);
  } finally {
    app.dispose();
  }
});

test("default push confirms once, cancels without writes and drops switched targets", async () => {
  const net = makeNetwork();
  const pushes: string[] = [];
  for (const tid of ["t-a", "t-b"]) {
    net.routes[`POST ${BASE}/api/threads/${tid}/vcs/push`] = () => {
      pushes.push(tid);
      return { status: 200, body: { ok: true, summary: "Pushed" } };
    };
  }
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux", width: 900, height: 820, clock: {}, network: net.routes,
  });
  try {
    await app.press("id:fix-setup");
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.press("id:vcs-push");
    await app.press("id:vcs-default-cancel");
    expect(pushes).toEqual([]);
    await app.press("id:vcs-push");
    await app.press("id:vcs-default-confirm");
    await app.waitUntil(() => pushes.length === 1);
    expect(pushes).toEqual(["t-a"]);
    await app.waitUntil(() => count(net.calls, statusKey("t-a")) > 1);
    await app.press("id:fix-switch-later");
    await app.press("id:vcs-push");
    await app.waitFor("id:vcs-default-dialog");
    await app.clock!.runFor(510);
    await app.waitFor("id:vcs-default-dialog", { state: "gone" });
    await app.waitUntil(() => app.texts().includes("other"));
    await app.press("id:vcs-push");
    await app.waitUntil(() => pushes.length === 2);
    expect(pushes).toEqual(["t-a", "t-b"]);
  } finally {
    app.dispose();
  }
});

test("new branch requires selected changes and keeps the draft on branch failure", async () => {
  const net = makeNetwork();
  let writes = 0;
  net.routes[`POST ${BASE}/api/threads/t-a/vcs/stacked-action`] = () => {
    writes++;
    return { status: 200, body: {
      ok: false, branch: "main", steps: [{ step: "branch", ok: false, summary: "branch failed" }],
      error: "Checkout changed",
    } };
  };
  const app = await open("./changesAutoRefresh.fixture.tsx", {
    platform: "linux", width: 900, height: 820, clock: {}, network: net.routes,
  });
  try {
    await app.press("id:fix-setup");
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.type("id:vcs-commit-input", "Keep my draft");
    await app.waitFor("id:vcs-commit-feature", { state: "gone" });
    await app.press("id:vcs-commit-stage-all");
    await app.press("id:vcs-commit-feature");
    await app.waitFor("id:vcs-stacked-result");
    expect(writes).toBe(1);
    expect(app.value("id:vcs-commit-input")).toBe("Keep my draft");
  } finally {
    app.dispose();
  }
});
