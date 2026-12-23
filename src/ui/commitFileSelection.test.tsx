import { expect, open, test } from "nsh/test";

import type { GitBranchesSnapshot, GitStatusSnapshot } from "../contracts";

const BASE_A = "http://127.0.0.1:7341";
const BASE_B = "http://127.0.0.1:7342";

interface StubResponse {
  status?: number;
  body?: unknown;
}

function descriptor(environmentId: string, name: string, port: number) {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${port}`,
    requiresPairing: true,
    providers: [],
  };
}

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function makeNetwork() {
  const statuses: Record<string, GitStatusSnapshot> = {
    "a:t-a": {
      rootPath: "/tmp/commit-files-a",
      branch: "feature",
      headCommit: "aaa1111",
      hasPrimaryRemote: true,
      isDefaultRef: false,
      hasUpstream: true,
      upstreamRef: "origin/feature",
      aheadOfDefaultCount: 1,
      ahead: 0,
      behind: 0,
      entries: [
        { path: "src/a.ts", staged: false, unstaged: true, status: "modified" },
        { path: "src/b.ts", staged: true, unstaged: false, status: "added" },
        {
          path: "renamed.ts",
          oldPath: "old.ts",
          staged: true,
          unstaged: true,
          status: "renamed",
        },
        { path: "new-dir/", staged: false, unstaged: true, status: "untracked" },
        {
          path: "conflict.ts",
          staged: true,
          unstaged: true,
          status: "conflicted",
        },
      ],
    },
    "a:t-b": {
      rootPath: "/tmp/commit-files-a",
      branch: "other",
      headCommit: "bbb2222",
      hasPrimaryRemote: true,
      isDefaultRef: false,
      hasUpstream: false,
      aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [
        { path: "other.ts", staged: false, unstaged: true, status: "modified" },
      ],
    },
    "b:t-env-b": {
      rootPath: "/tmp/commit-files-b",
      branch: "main",
      headCommit: "ccc3333",
      hasPrimaryRemote: true,
      isDefaultRef: true,
      hasUpstream: false,
      aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [
        { path: "env-b.ts", staged: false, unstaged: true, status: "modified" },
      ],
    },
  };
  const branches: Record<string, GitBranchesSnapshot> = {
    "a:t-a": {
      isRepo: true,
      hasPrimaryRemote: true,
      current: "feature",
      branches: [
        { name: "feature", current: true, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: null },
      ],
    },
    "a:t-b": {
      isRepo: true,
      hasPrimaryRemote: true,
      current: "other",
      branches: [
        { name: "other", current: true, isDefault: false, worktreePath: null },
      ],
    },
    "b:t-env-b": {
      isRepo: true,
      hasPrimaryRemote: true,
      current: "main",
      branches: [
        { name: "main", current: true, isDefault: true, worktreePath: null },
      ],
    },
  };
  const stackedRequests: Array<Record<string, unknown>> = [];
  let stackedHandler: (body: Record<string, unknown>) => StubResponse = () => ({
    status: 200,
    body: {
      ok: true,
      branch: "feature",
      commit: "c1",
      steps: [{ step: "commit", ok: true, summary: "Committed" }],
    },
  });

  const routes: Record<string, (req?: { body?: string | null }) => StubResponse> = {
    [`POST ${BASE_A}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-commit-files-a",
        accessToken: "tok-commit-files-a",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptor("env-a", "Commit Files A", 7341),
      },
    }),
    [`POST ${BASE_B}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-commit-files-b",
        accessToken: "tok-commit-files-b",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptor("env-b", "Commit Files B", 7342),
      },
    }),
    [`POST ${BASE_A}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    [`POST ${BASE_B}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };

  for (const [key, [base, tid]] of [
    ["a:t-a", [BASE_A, "t-a"]],
    ["a:t-b", [BASE_A, "t-b"]],
    ["b:t-env-b", [BASE_B, "t-env-b"]],
  ] as const) {
    routes[`GET ${base}/api/threads/${tid}/vcs/status`] = () => ({
      status: 200,
      body: statuses[key],
    });
    routes[`GET ${base}/api/threads/${tid}/vcs/branches`] = () => ({
      status: 200,
      body: branches[key],
    });
    routes[`GET ${base}/api/threads/${tid}/checkpoints`] = () => ({
      status: 200,
      body: [],
    });
  }
  routes[`POST ${BASE_A}/api/threads/t-a/vcs/stacked-action`] = (req) => {
    const body = parseBody(req?.body);
    stackedRequests.push(body);
    return stackedHandler(body);
  };

  return {
    routes,
    statuses,
    branches,
    stackedRequests,
    setStackedHandler(handler: (body: Record<string, unknown>) => StubResponse) {
      stackedHandler = handler;
    },
  };
}

async function openFixture(net: ReturnType<typeof makeNetwork>) {
  const app = await open("./commitFileSelection.fixture.tsx", {
    platform: "linux",
    width: 1000,
    height: 900,
    clock: {},
    network: net.routes,
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("ready:env-a:t-a")),
  );
  await app.waitFor("id:vcs-commit-files-toggle");
  return app;
}

const STACKED_ACTIONS = ["Commit", "Commit & Push", "Commit, Push & PR"];

async function selectStackedAction(
  app: Awaited<ReturnType<typeof open>>,
  label: string,
): Promise<void> {
  const index = STACKED_ACTIONS.indexOf(label);
  await app.press("id:vcs-stacked-action-select");
  await app.keyboard.press("Home");
  for (let step = 0; step < index; step += 1) {
    await app.keyboard.press("ArrowDown");
  }
  await app.keyboard.press("Enter");
}

test("explicit file selection filters directories/conflicts and preserves staging and stageAll", async () => {
  const net = makeNetwork();
  const app = await openFixture(net);
  try {
    expect(app.texts().some((text) => text.includes("3 files"))).toBe(true);
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-files-note");
    expect(
      app.texts().some((text) => text.includes("full working tree version")),
    ).toBe(true);
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    await app.waitFor("id:vcs-commit-file-src/b.ts");
    await app.waitFor("id:vcs-commit-file-renamed.ts");
    expect(app.shows("id:vcs-commit-file-new-dir/")).toBe(false);
    expect(app.shows("id:vcs-commit-file-conflict.ts")).toBe(false);
    expect(app.texts().some((text) => text.includes("renamed.ts"))).toBe(true);

    await app.type("id:vcs-commit-input", "Partial");
    expect(app.enabled("id:vcs-commit-submit")).toBe(false);
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.press("id:vcs-commit-file-renamed.ts");
    expect(app.accessibility("id:vcs-commit-file-src/a.ts")?.checked).toBe("true");
    expect(app.accessibility("id:vcs-commit-file-src/b.ts")?.checked).toBe("false");
    expect(app.texts().some((text) => text.includes("2 of 3 selected"))).toBe(true);
    expect(app.enabled("id:vcs-commit-submit")).toBe(true);
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 1);
    const partial = net.stackedRequests[0]!;
    expect(partial.action).toBe("commit");
    expect(partial.message).toBe("Partial");
    expect(partial.stageAll).toBe(false);
    expect(partial.expectedBranch).toBe("feature");
    expect(partial.filePaths).toEqual(["src/a.ts", "renamed.ts"]);
    await app.waitFor("id:vcs-stacked-result");
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    // Closing explicit selection restores the original staging-only commit.
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-files-note", { state: "gone" });
    await app.type("id:vcs-commit-input", "Staged only");
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 2);
    const stagedOnly = net.stackedRequests[1]!;
    expect("filePaths" in stagedOnly).toBe(false);
    expect(stagedOnly.stageAll).toBe(false);
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    // Stage all remains the original all-changes entry point.
    await app.type("id:vcs-commit-input", "All changes");
    await app.press("id:vcs-commit-stage-all");
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 3);
    const stageAll = net.stackedRequests[2]!;
    expect("filePaths" in stageAll).toBe(false);
    expect(stageAll.stageAll).toBe(true);
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    // Explicit selection and stageAll are mutually exclusive in the request.
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    expect(app.enabled("id:vcs-commit-stage-all")).toBe(false);
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.type("id:vcs-commit-input", "Explicit wins");
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 4);
    const explicit = net.stackedRequests[3]!;
    expect(explicit.stageAll).toBe(false);
    expect(explicit.filePaths).toEqual(["src/a.ts"]);
  } finally {
    app.dispose();
  }
});

test("status changes keep explicit selection without auto-selecting new files and context changes clear it", async () => {
  const net = makeNetwork();
  const app = await openFixture(net);
  try {
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.type("id:vcs-commit-input", "Only A");

    const withLate = net.statuses["a:t-a"]!;
    net.statuses["a:t-a"] = {
      ...withLate,
      entries: [
        ...withLate.entries,
        { path: "src/late.ts", staged: false, unstaged: true, status: "added" },
      ],
    };
    await app.press("id:vcs-refresh");
    await app.waitFor("id:vcs-commit-file-src/late.ts");
    expect(app.accessibility("id:vcs-commit-file-src/a.ts")?.checked).toBe("true");
    expect(app.accessibility("id:vcs-commit-file-src/late.ts")?.checked).toBe("false");
    expect(app.texts().some((text) => text.includes("1 of 4 selected"))).toBe(true);
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 1);
    expect(net.stackedRequests[0]!.filePaths).toEqual(["src/a.ts"]);
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    // A branch change closes explicit selection and clears its choices.
    net.statuses["a:t-a"] = {
      ...net.statuses["a:t-a"]!,
      branch: "next",
    };
    net.branches["a:t-a"] = {
      isRepo: true,
      hasPrimaryRemote: true,
      current: "next",
      branches: [
        { name: "next", current: true, isDefault: false, worktreePath: null },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
      ],
    };
    await app.press("id:vcs-refresh");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "next"),
    );
    await app.waitFor("id:vcs-commit-files-note", { state: "gone" });
    await app.type("id:vcs-commit-input", "After branch");
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-files-required");
    expect(app.enabled("id:vcs-commit-submit")).toBe(false);

    // A thread change clears the selection even before coming back to t-a.
    await app.press("id:vcs-commit-file-src/a.ts");
    expect(app.enabled("id:vcs-commit-submit")).toBe(true);
    await app.press("id:fix-thread-b");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:env-a:t-b")),
    );
    await app.waitFor("id:vcs-file-unstaged-other.ts");
    await app.press("id:fix-thread-a");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:env-a:t-a")),
    );
    await app.waitFor("id:vcs-file-unstaged-src/a.ts");
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-files-required");
    await app.type("id:vcs-commit-input", "After thread");
    expect(app.enabled("id:vcs-commit-submit")).toBe(false);

    // An environment change also clears the selection and its open picker.
    await app.press("id:vcs-commit-file-src/a.ts");
    expect(app.enabled("id:vcs-commit-submit")).toBe(true);
    await app.press("id:fix-env-b");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:env-b:t-env-b")),
    );
    await app.waitFor("id:vcs-file-unstaged-env-b.ts");
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-files-required");
    await app.type("id:vcs-commit-input", "After env");
    expect(app.enabled("id:vcs-commit-submit")).toBe(false);
    expect(app.shows("id:vcs-commit-file-src/a.ts")).toBe(false);
    expect(app.shows("id:vcs-commit-file-env-b.ts")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("featureBranch and combined actions carry explicit filePaths through default branch confirmation", async () => {
  const net = makeNetwork();
  const app = await openFixture(net);
  try {
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.type("id:vcs-commit-input", "On feature");
    await app.waitFor("id:vcs-commit-feature");
    await app.press("id:vcs-commit-feature");
    await app.waitUntil(() => net.stackedRequests.length === 1);
    const featureRequest = net.stackedRequests[0]!;
    expect(featureRequest.action).toBe("commit");
    expect(featureRequest.featureBranch).toBe(true);
    expect(featureRequest.stageAll).toBe(false);
    expect(featureRequest.filePaths).toEqual(["src/a.ts"]);
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    // Move to the default branch: the selection clears, then combined actions
    // offer the feature branch option and Continue with the same filePaths.
    net.statuses["a:t-a"] = {
      ...net.statuses["a:t-a"]!,
      branch: "main",
      isDefaultRef: true,
    };
    net.branches["a:t-a"] = {
      isRepo: true,
      hasPrimaryRemote: true,
      current: "main",
      branches: [
        { name: "main", current: true, isDefault: true, worktreePath: null },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
      ],
    };
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => app.texts().some((text) => text === "main"));
    await app.waitFor("id:vcs-commit-files-note", { state: "gone" });
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.type("id:vcs-commit-input", "Combined feature");
    await selectStackedAction(app, "Commit & Push");
    await app.press("id:vcs-commit-submit");
    await app.waitFor("id:vcs-default-dialog");
    expect(net.stackedRequests.length).toBe(1);
    await app.press("id:vcs-default-feature");
    await app.waitUntil(() => net.stackedRequests.length === 2);
    const defaultFeature = net.stackedRequests[1]!;
    expect(defaultFeature.action).toBe("commit_push");
    expect(defaultFeature.featureBranch).toBe(true);
    expect(defaultFeature.stageAll).toBe(false);
    expect(defaultFeature.expectedBranch).toBe("main");
    expect(defaultFeature.filePaths).toEqual(["src/a.ts"]);
    await app.waitUntil(() => app.value("id:vcs-commit-input") === "");

    await app.type("id:vcs-commit-input", "Combined PR");
    await selectStackedAction(app, "Commit, Push & PR");
    await app.type("id:vcs-commit-pr-title", "PR title");
    await app.type("id:vcs-commit-pr-base", "main");
    await app.press("id:vcs-commit-submit");
    await app.waitFor("id:vcs-default-dialog");
    await app.press("id:vcs-default-confirm");
    await app.waitUntil(() => net.stackedRequests.length === 3);
    const prRequest = net.stackedRequests[2]!;
    expect(prRequest.action).toBe("commit_push_pr");
    expect(prRequest.stageAll).toBe(false);
    expect(prRequest.expectedBranch).toBe("main");
    expect(prRequest.filePaths).toEqual(["src/a.ts"]);
    expect(prRequest.prTitle).toBe("PR title");
    expect(prRequest.prBase).toBe("main");
  } finally {
    app.dispose();
  }
});

test("retry after a failed push does not carry explicit filePaths", async () => {
  const net = makeNetwork();
  let call = 0;
  net.setStackedHandler(() => {
    call += 1;
    if (call === 1) {
      return {
        status: 200,
        body: {
          ok: false,
          branch: "feature",
          commit: "c1",
          steps: [
            { step: "commit", ok: true, summary: "Committed" },
            {
              step: "push",
              ok: false,
              summary: "Push failed",
              stderr: "remote rejected",
            },
          ],
          error: "remote rejected",
        },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        branch: "feature",
        commit: "c1",
        steps: [{ step: "push", ok: true, summary: "Pushed" }],
      },
    };
  });
  const app = await openFixture(net);
  try {
    await app.press("id:vcs-commit-files-toggle");
    await app.waitFor("id:vcs-commit-file-src/a.ts");
    await app.press("id:vcs-commit-file-src/a.ts");
    await app.type("id:vcs-commit-input", "Retry partial");
    await selectStackedAction(app, "Commit & Push");
    await app.press("id:vcs-commit-submit");
    await app.waitUntil(() => net.stackedRequests.length === 1);
    const original = net.stackedRequests[0]!;
    expect(original.action).toBe("commit_push");
    expect(original.filePaths).toEqual(["src/a.ts"]);
    await app.waitFor("id:vcs-stacked-retry");
    await app.waitUntil(() => app.enabled("id:vcs-stacked-retry"));
    await app.press("id:vcs-stacked-retry");
    await app.waitUntil(() => net.stackedRequests.length === 2);
    const retry = net.stackedRequests[1]!;
    expect("filePaths" in retry).toBe(false);
    expect(retry.action).toBe("commit_push");
    expect(retry.stageAll).toBe(false);
    expect(retry.featureBranch).toBe(false);
    expect(retry.expectedBranch).toBe("feature");
    expect(retry.resume).toEqual({ step: "push", commit: "c1" });
  } finally {
    app.dispose();
  }
});
