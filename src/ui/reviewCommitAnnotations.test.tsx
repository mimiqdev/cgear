import { expect, open, test } from "nsh/test";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitCommitSummary,
  GitStatusSnapshot,
} from "../contracts";
import { reviewSessionStorageKey } from "./reviewSession";

const BASE = "http://127.0.0.1:7621";
const BASE_B = "http://127.0.0.1:7622";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_K = "d".repeat(40);

function commit(sha: string, shortSha: string, subject: string): GitCommitSummary {
  return {
    sha,
    shortSha,
    subject,
    author: "Reviewer",
    committedAt: "2026-12-23T00:00:00Z",
  };
}

const COMMIT_A_PATCH = `diff --git a/src/alpha.ts b/src/alpha.ts
--- a/src/alpha.ts
+++ b/src/alpha.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const old = true;
+const addedA = 2;
 const tail = 3;
diff --git a/packages/web/app.ts b/packages/web/app.ts
--- a/packages/web/app.ts
+++ b/packages/web/app.ts
@@ -1,1 +1,2 @@
 const base = 0;
+const webA = 1;
`;

const COMMIT_B_PATCH = `diff --git a/src/beta.ts b/src/beta.ts
--- a/src/beta.ts
+++ b/src/beta.ts
@@ -0,0 +1,2 @@
+const beta = true;
+const betaSecond = 2;
`;

const BRANCH_AUTO_PATCH = `diff --git a/src/base.ts b/src/base.ts
--- a/src/base.ts
+++ b/src/base.ts
@@ -1,1 +1,2 @@
 const baseLine = 0;
+const autoBase = 1;
diff --git a/packages/web/view.tsx b/packages/web/view.tsx
--- a/packages/web/view.tsx
+++ b/packages/web/view.tsx
@@ -0,0 +1,1 @@
+export const view = 1;
`;

const BRANCH_RELEASE_PATCH = `diff --git a/src/feature.ts b/src/feature.ts
--- a/src/feature.ts
+++ b/src/feature.ts
@@ -1,3 +1,4 @@
 const f1 = 1;
-const oldFeature = 2;
+const newFeature = 2;
+const extraFeature = 3;
 const f3 = 4;
`;

const BRANCH_RELEASE_MOVED_PATCH = `diff --git a/src/feature.ts b/src/feature.ts
--- a/src/feature.ts
+++ b/src/feature.ts
@@ -1,2 +1,5 @@
 const f1 = 1;
+const inserted = 1;
+const newFeature = 2;
+const extraFeature = 3;
 const f3 = 4;
`;

const BRANCH_RELEASE_MISSING_PATCH = `diff --git a/src/feature.ts b/src/feature.ts
--- a/src/feature.ts
+++ b/src/feature.ts
@@ -1,3 +1,3 @@
 const f1 = 1;
-const newFeature = 2;
+const replacedFeature = 9;
 const f3 = 4;
`;

const KEYBOARD_REVIEW_PATCH = `diff --git a/src/keyboard.ts b/src/keyboard.ts
--- a/src/keyboard.ts
+++ b/src/keyboard.ts
@@ -1,6 +1,5 @@
 context one
-old alpha
-old beta
+new alpha
 context two
-old gamma
+new beta
 context three
diff --git a/src/other.ts b/src/other.ts
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,1 +1,2 @@
 base
+other added
`;

const KEYBOARD_REVIEW_MOVED_PATCH = `diff --git a/src/keyboard.ts b/src/keyboard.ts
--- a/src/keyboard.ts
+++ b/src/keyboard.ts
@@ -1,6 +1,6 @@
+leading add
 context one
-old alpha
-old beta
+new alpha
 context two
-old gamma
+new beta
 context three
diff --git a/src/other.ts b/src/other.ts
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,1 +1,2 @@
 base
+other added
`;

const WORK_DIFF_PATCH = `diff --git a/src/work.ts b/src/work.ts
--- a/src/work.ts
+++ b/src/work.ts
@@ -1,3 +1,4 @@
 const first = 1;
-const old = 2;
+const changed = 2;
 const third = 3;
+const fourth = 4;
`;

interface NetState {
  commits: GitCommitSummary[];
  branchAutoPatch: string;
  branchReleasePatch: string;
  keyboardPatch: string;
}

function makeNetwork() {
  const net: NetState = {
    commits: [
      commit(SHA_A, "aaaaaaa", "First commit"),
      commit(SHA_B, "bbbbbbb", "Second commit"),
      commit(SHA_C, "ccccccc", "Third commit"),
      commit(SHA_K, "ddddddd", "Keyboard review"),
    ],
    branchAutoPatch: BRANCH_AUTO_PATCH,
    branchReleasePatch: BRANCH_RELEASE_PATCH,
    keyboardPatch: KEYBOARD_REVIEW_PATCH,
  };
  const sent: Array<{ type?: string; threadId?: string; text?: string }> = [];
  const descriptor = {
    environmentId: "env-review",
    name: "Review Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7621",
    requiresPairing: true,
    providers: [],
  };
  const statuses: Record<string, GitStatusSnapshot> = {
    "t-review": {
      rootPath: "/tmp/review-project",
      branch: "feature",
      headCommit: "aaa1111",
      hasPrimaryRemote: true, isDefaultRef: false, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [
        { path: "src/work.ts", staged: false, unstaged: true, status: "modified" },
      ],
    },
    "t-other": {
      rootPath: "/tmp/other-project",
      branch: "other",
      headCommit: "bbb2222",
      hasPrimaryRemote: true, isDefaultRef: false, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [],
    },
  };
  const defaultBranches: Record<string, GitBranchesSnapshot> = {
    "t-review": {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "feature",
      branches: [
        { name: "feature", current: true, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: false, worktreePath: null },
      ],
    },
    "t-other": {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      current: "other",
      branches: [{ name: "other", current: true, isDefault: false, worktreePath: null }],
    },
  };
  const allBranches: GitBranchesSnapshot = {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "feature",
    branches: [
      { name: "feature", current: true, isDefault: false, worktreePath: null },
      { name: "main", current: false, isDefault: false, worktreePath: null },
      { name: "release", current: false, isDefault: false, worktreePath: null },
      { name: "origin/main", current: false, isDefault: false, worktreePath: null, isRemote: true, remoteName: "origin" },
    ],
  };
  const checkpoints: Record<string, CheckpointRecord[]> = {
    "t-review": [
      {
        id: "cp-m1",
        threadId: "t-review",
        runId: "run-m1",
        gitRef: "refs/cgear/checkpoints/t-review/run-m1",
        status: "captured",
        createdAt: "2026-12-23T00:01:00Z",
      },
    ],
    "t-other": [],
  };
  const diffBody = (
    scope: string,
    patch: string,
    extra: Record<string, unknown> = {},
  ) => ({
    scope,
    staged: false,
    ignoreWhitespace: false,
    patch,
    truncated: false,
    binary: false,
    ...extra,
  });

  const routes: Record<
    string,
    (request: { body?: string | null }) => { status: number; body: unknown }
  > = {
    [`POST ${BASE}/api/pairing/exchange`]: () => ({
      status: 201,
      body: {
        sessionId: "sess-review",
        accessToken: "token-review",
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
    [`POST ${BASE}/api/rpc/dispatch`]: (request: { body?: string | null }) => {
      const raw =
        typeof request.body === "string" && request.body.trim() !== ""
          ? JSON.parse(request.body)
          : {};
      const cmd = (raw.command ?? raw) as {
        commandId?: string;
        type?: string;
        threadId?: string;
        text?: string;
      };
      if (cmd.type) sent.push(cmd);
      return {
        status: 200,
        body: {
          receipt: {
            commandId: cmd.commandId ?? "cmd-review",
            aggregateKind: "thread",
            aggregateId: cmd.threadId ?? "t-review",
            commandType: cmd.type ?? "runSendMessage",
            acceptedAt: "2026-12-23T00:00:10Z",
            resultSequence: 10,
            status: "accepted",
          },
        },
      };
    },
  };

  for (const tid of ["t-review", "t-other"]) {
    routes[`GET ${BASE}/api/threads/${tid}/vcs/status`] = () => ({
      status: 200,
      body: statuses[tid],
    });
    routes[`GET ${BASE}/api/threads/${tid}/vcs/branches`] = () => ({
      status: 200,
      body: defaultBranches[tid],
    });
    routes[`GET ${BASE}/api/threads/${tid}/checkpoints`] = () => ({
      status: 200,
      body: checkpoints[tid],
    });
  }
  routes[`GET ${BASE}/api/threads/t-review/vcs/branches?refKind=all&limit=500`] = () => ({
    status: 200,
    body: allBranches,
  });
  routes[`GET ${BASE}/api/threads/t-review/vcs/commits?limit=101`] = () => ({
    status: 200,
    body: { branch: "feature", baseRef: "main", commits: net.commits },
  });
  routes[`GET ${BASE}/api/threads/t-other/vcs/commits?limit=101`] = () => ({
    status: 200,
    body: { branch: "other", baseRef: null, commits: net.commits },
  });
  const sections = (patch: string) => patch.split(/(?=^diff --git )/m).map(text => ({
    path: text.split("\n")[0]!.split(" b/")[1]!,
    patch: text, binary: false, truncated: false, staged: false,
  }));
  for (const tid of ["t-review", "t-other"]) {
    const prefix = BASE + "/api/threads/" + tid + "/vcs/diff";
    for (const [sha, patch] of [[SHA_A, COMMIT_A_PATCH], [SHA_B, COMMIT_B_PATCH], [SHA_K, KEYBOARD_REVIEW_PATCH]] as const) {
      routes[`GET ${prefix}?metadataOnly=true&includeFileFingerprints=true&scope=commit&targetRef=${sha}&ignoreWhitespace=false`] = () => ({
        status: 200,
        body: diffBody("commit", "", {
          targetRef: sha, patchesDeferred: true,
          files: sections(sha === SHA_K ? net.keyboardPatch : patch).map(({path}) => ({
            path, previousPath: null, additions: 1, deletions: 0, changeType: "change", binary: false,
          })),
        }),
      });
    }
    for (const base of ["main", "release"]) {
      for (const ignore of [true, false]) {
        routes[`GET ${prefix}?metadataOnly=true&includeFileFingerprints=true&scope=branch_base${base === "main" ? "" : "&baseRef=release"}&ignoreWhitespace=${ignore}`] = () => ({
          status: 200,
          body: diffBody("branch_base", "", {
            baseRef: base, ignoreWhitespace: ignore, patchesDeferred: true,
            files: sections(base === "main" ? net.branchAutoPatch : net.branchReleasePatch).map(({path}) => ({
              path, previousPath: null, additions: 1, deletions: 0, changeType: "change", binary: false,
            })),
          }),
        });
      }
    }
    routes[`POST ${prefix}`] = request => {
      const body = JSON.parse(request.body ?? "{}");
      const patch = body.scope === "branch_base"
        ? body.baseRef === "main" ? net.branchAutoPatch : net.branchReleasePatch
        : body.targetRef === SHA_A ? COMMIT_A_PATCH : body.targetRef === SHA_K ? net.keyboardPatch : COMMIT_B_PATCH;
      const paths = new Set(body.files.map((f: {path: string}) => f.path));
      return { status: 200, body: { truncated: false, patches: sections(patch).filter(p => paths.has(p.path)) } };
    };
  }
  routes[
    `GET ${BASE}/api/threads/t-review/vcs/diff?path=src%2Fwork.ts&scope=working&ignoreWhitespace=false`
  ] = () => ({
    status: 200,
    body: diffBody("working", WORK_DIFF_PATCH, { path: "src/work.ts" }),
  });
  // A second isolated environment with the same thread/path shape for isolation checks.
  routes[`POST ${BASE_B}/api/pairing/exchange`] = () => ({
    status: 201,
    body: {
      sessionId: "sess-review-b",
      accessToken: "{{SECRET_b6d5d4a3}}",
      maxRuntimeMode: "full-access",
      expiresAt: "2027-01-01T00:00:00Z",
      scopes: ["orchestration:read", "orchestration:operate"],
      environment: {
        ...descriptor,
        environmentId: "env-review-b",
        name: "Review Host B",
        listenAddr: "127.0.0.1:7622",
      },
    },
  });
  routes[`POST ${BASE_B}/api/ws-ticket`] = () => ({
    status: 401,
    body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
  });
  for (const [key, handler] of Object.entries(routes)) {
    if (
      key === `POST ${BASE}/api/pairing/exchange` ||
      key === `POST ${BASE}/api/ws-ticket`
    ) {
      continue;
    }
    const secondKey = key.replace(BASE, BASE_B);
    if (secondKey !== key) routes[secondKey] = handler;
  }
  return { routes, sent, net };
}

async function setupApp(
  routes: Record<
    string,
    (request: { body?: string | null }) => { status: number; body: unknown }
  >,
) {
  const app = await open("./reviewCommitAnnotations.fixture.tsx", {
    platform: "linux",
    width: 980,
    height: 820,
    network: routes,
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-review")));
  await app.waitFor("id:vcs-scope-select");
  return app;
}

async function setupReopenApp(
  routes: Record<
    string,
    (request: { body?: string | null }) => { status: number; body: unknown }
  >,
  storage: Record<string, string>,
) {
  const app = await open("./reviewCommitAnnotations.fixture.tsx", {
    platform: "linux",
    width: 980,
    height: 820,
    network: routes,
    storage,
  });
  await app.waitFor("id:fix-setup-reopen");
  await app.press("id:fix-setup-reopen");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("ready:t-review")),
  );
  await app.waitFor("id:vcs-scope-select");
  return app;
}

async function selectScope(
  app: Awaited<ReturnType<typeof open>>,
  label: string,
): Promise<void> {
  const scopes = [
    "Working Tree",
    "Staged",
    "Unstaged",
    "Branch vs Base",
    "Commit",
    "Checkpoint",
  ];
  const index = scopes.indexOf(label);
  await app.press("id:vcs-scope-select");
  await app.keyboard.press("Home");
  for (let step = 0; step < index; step += 1) {
    await app.keyboard.press("ArrowDown");
  }
  await app.keyboard.press("Enter");
}

async function selectCommit(
  app: Awaited<ReturnType<typeof open>>,
  title: string,
): Promise<void> {
  await app.press("id:vcs-commit-select");
  await app.waitFor(`text:${title}`);
  await app.press(`text:${title}`);
}

async function addComment(
  app: Awaited<ReturnType<typeof open>>,
  label: string,
  comment: string,
): Promise<void> {
  await app.press(`label:${label}`);
  await app.waitFor("id:vcs-review-comment-input");
  await app.type("id:vcs-review-comment-input", comment);
  await app.press("id:vcs-review-comment-submit");
  await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
  await app.waitFor("id:vcs-review-annotations");
}

async function openDraft(
  app: Awaited<ReturnType<typeof open>>,
  label: string,
  text: string,
): Promise<void> {
  await app.press(`label:${label}`);
  await app.waitFor("id:vcs-review-comment-input");
  if (text !== "") await app.type("id:vcs-review-comment-input", text);
}

async function refreshDiff(
  app: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  const before = activeText(app);
  await app.press("id:vcs-refresh");
  await app.waitUntil(() => activeText(app) !== before);
}

async function selectEnvironment(
  app: Awaited<ReturnType<typeof open>>,
  env: "env-review" | "env-review-b",
): Promise<void> {
  await app.press(env === "env-review" ? "id:fix-env-a" : "id:fix-env-b");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes(`:env=${env}`)),
  );
}

function activeText(app: Awaited<ReturnType<typeof open>>): string {
  return app.texts().find((text) => text.includes("diffCalls=")) ?? "";
}

function reviewStorageWriteCount(app: Awaited<ReturnType<typeof open>>): number {
  const text =
    app.texts().find((entry) => entry.startsWith("reviewWrites:")) ??
    "reviewWrites:0";
  return Number(text.slice("reviewWrites:".length));
}

test("commit review annotates real paths, switches commits, restores focus, and sends scoped context", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:aaaaaaa — First commit");
    await app.waitFor("text:+const addedA = 2;");
    expect(app.texts()).toContain("Context: Commit aaaaaaa — First commit");

    // Deleting old lines anchors to the old side with the real multi-file path.
    await app.press("label:Add review comment on deleted line 2 in src/alpha.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.texts()).toContain("src/alpha.ts:2");
    await app.type("id:vcs-review-comment-input", "Old value should stay documented");
    await app.press("id:vcs-review-comment-submit");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts()).toContain("src/alpha.ts:2");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);

    // Adding restores focus to the annotated line; Enter reopens the composer on that line.
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.texts()).toContain("src/alpha.ts:2");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    // Escape also returns focus to the same line.
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    await app.press("id:vcs-review-comment-cancel");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    await addComment(
      app,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Second file in the same commit diff",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);
    expect(app.texts()).toContain("packages/web/app.ts:2");

    // Switching commits hides commit A's annotations and attributes new lines to commit B.
    await selectCommit(app, "bbbbbbb — Second commit");
    await app.waitFor("text:+const beta = true;");
    await app.waitFor("id:vcs-review-context");
    expect(app.texts()).toContain("Context: Commit bbbbbbb — Second commit");
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);
    expect(app.shows("id:vcs-review-annotations")).toBe(false);
    expect(app.texts().some((text) => text.includes("Old value should stay documented"))).toBe(false);

    await addComment(
      app,
      "Add review comment on added line 1 in src/beta.ts:1",
      "Second commit note",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);

    // Returning to commit A restores only commit A's annotations.
    await selectCommit(app, "aaaaaaa — First commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.waitFor("id:vcs-review-context");
    expect(app.texts()).toContain("Context: Commit aaaaaaa — First commit");
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Second commit note"))).toBe(false);

    // Sending uses only the active commit's annotations and real paths.
    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    const sent = net.sent[0]!;
    expect(sent.type).toBe("runSendMessage");
    expect(sent.threadId).toBe("t-review");
    expect(sent.text).toContain("Context: Commit aaaaaaa — First commit");
    expect(sent.text).toContain("src/alpha.ts:2");
    expect(sent.text).toContain("old side");
    expect(sent.text).toContain("Old value should stay documented");
    expect(sent.text).toContain("packages/web/app.ts:2");
    expect(sent.text).toContain("Second file in the same commit diff");
    expect(sent.text).not.toContain("Second commit note");
    expect(sent.text).not.toContain("bbbbbbb");

    await app.waitFor("id:vcs-review-annotations", { state: "gone" });
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("branch base selection drives baseRef requests, keeps annotations per context, and handles moved/missing lines", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Branch vs Base");
    await app.waitFor("id:vcs-base-ref-select");
    await app.waitFor("text:+const autoBase = 1;");
    expect(app.texts()).toContain("HEAD vs main");
    expect(app.texts()).toContain("Context: Branch vs Base · main");
    expect(activeText(app)).toContain('"scope":"branch_base"');
    expect(activeText(app)).toContain('"baseRef":null');

    await addComment(
      app,
      "Add review comment on added line 1 in packages/web/view.tsx:1",
      "Automatic base note",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts()).toContain("packages/web/view.tsx:1");

    // Choosing an explicit base ref issues a baseRef diff and starts a separate context.
    await app.press("id:vcs-base-ref-select");
    await app.waitFor("text:release");
    await app.press("text:release");
    await app.waitFor("text:+const newFeature = 2;");
    expect(activeText(app)).toContain('"baseRef":"release"');
    expect(app.texts()).toContain("HEAD vs release");
    expect(app.texts()).toContain("Context: Branch vs Base · release");
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Automatic base note"))).toBe(false);

    await addComment(
      app,
      "Add review comment on added line 2 in src/feature.ts:2",
      "Release base note",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);

    // Manual refresh preserves the selected baseRef and relocates the unique quoted line.
    net.net.branchReleasePatch = BRANCH_RELEASE_MOVED_PATCH;
    const callsBeforeRefresh = activeText(app);
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => activeText(app) !== callsBeforeRefresh);
    await app.waitFor("text:Moved to L3");
    expect(activeText(app)).toContain('"baseRef":"release"');
    expect(activeText(app)).toContain('"scope":"branch_base"');
    expect(app.texts()).toContain("src/feature.ts:3");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);

    // When the quoted line disappears, it is not guessed onto another line or dropped.
    net.net.branchReleasePatch = BRANCH_RELEASE_MISSING_PATCH;
    const callsBeforeMissing = activeText(app);
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => activeText(app) !== callsBeforeMissing);
    await app.waitFor("text:Line not found in current diff");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts()).toContain("src/feature.ts:2");

    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    expect(net.sent[0]!.text).toContain("Context: Branch vs Base · release");
    expect(net.sent[0]!.text).toContain("src/feature.ts:2");
    expect(net.sent[0]!.text).toContain("Release base note");
    expect(net.sent[0]!.text).toContain("Line not found in current diff");
    expect(net.sent[0]!.text).not.toContain("Automatic base note");

    // Returning to automatic restores its separate annotation context.
    await app.press("id:vcs-base-ref-select");
    await app.waitFor("text:Automatic");
    await app.press("text:Automatic");
    await app.waitFor("text:+const autoBase = 1;");
    await app.waitFor("id:vcs-review-annotations");
    expect(activeText(app)).toContain('"baseRef":null');
    expect(app.texts()).toContain("Context: Branch vs Base · main");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Automatic base note"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("multi-repository checkpoint annotations keep repository identity and filter their send scope", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Checkpoint");
    await app.waitFor("text:+root shared line");
    await app.waitFor("text:+web shared line");
    await app.waitFor("id:vcs-checkpoint-repository-select");
    expect(app.texts()).toContain("Context: Checkpoint · Full thread (turns 0 → 1)");

    await addComment(
      app,
      "Add review comment on added line 1 in api · src/shared.ts:1",
      "Root repository note",
    );
    await addComment(
      app,
      "Add review comment on added line 1 in web (packages/web) · src/shared.ts:1",
      "Web repository note",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);
    expect(app.texts()).toContain("api · src/shared.ts:1");
    expect(app.texts()).toContain("web (packages/web) · src/shared.ts:1");

    // Filtering to web hides root annotations and sends only web's same-path comment.
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:web (packages/web)");
    await app.press("text:web (packages/web)");
    await app.waitUntil(() => !app.texts().includes("+root shared line"));
    expect(app.texts()).toContain("+web shared line");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Web repository note"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Root repository note"))).toBe(false);

    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    expect(net.sent[0]!.text).toContain("Checkpoint · Full thread (turns 0 → 1)");
    expect(net.sent[0]!.text).toContain("web (packages/web) · src/shared.ts:1");
    expect(net.sent[0]!.text).toContain("Web repository note");
    expect(net.sent[0]!.text).not.toContain("Root repository note");
    expect(net.sent[0]!.text).not.toContain("api · src/shared.ts:1");

    // Back to all repositories, the untouched root note is still available.
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:All repositories");
    await app.press("text:All repositories");
    await app.waitUntil(() => app.texts().includes("+root shared line"));
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Root repository note"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Web repository note"))).toBe(false);
  } finally {
    app.dispose();
  }
});

test("late commit diffs and thread switches cannot leak annotations or overwrite newer state", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Thread A annotation",
    );
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);

    // Hold commit B's diff, move to commit A, then resolve B late: A and its annotation stay.
    await app.press("id:fix-hold-diff");
    await selectCommit(app, "bbbbbbb — Second commit");
    await app.waitUntil(() => activeText(app).includes("hold=1"));
    await selectCommit(app, "aaaaaaa — First commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.press("id:fix-resolve-diff");
    await app.waitUntil(() => activeText(app).includes("hold=0"));
    await app.waitFor("text:+const addedA = 2;");
    expect(app.texts().some((text) => text.includes("const beta = true;"))).toBe(false);
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Thread A annotation"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Line not found in current diff"))).toBe(false);

    // Switching threads clears annotations and never attributes them to thread B.
    await app.press("id:fix-thread-b");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-other")));
    expect(app.texts().some((text) => text.includes("Thread A annotation"))).toBe(false);
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);

    await app.press("id:fix-thread-a");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ready:t-review")));
    await app.waitFor("id:vcs-scope-select");
    expect(app.texts().some((text) => text.includes("Thread A annotation"))).toBe(false);
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    // Returning to thread A restores its own in-session annotation without thread B leakage.
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Thread A annotation"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    expect(net.sent[0]!.text).toContain("Context: Commit aaaaaaa — First commit");
    expect(net.sent[0]!.text).toContain("Thread A annotation");
    expect(net.sent[0]!.text).not.toContain("src/beta.ts");
  } finally {
    app.dispose();
  }
});

test("same-side range comments and quotes re-anchor when the diff refreshes", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Branch vs Base");
    await app.waitFor("id:vcs-base-ref-select");
    await app.press("id:vcs-base-ref-select");
    await app.waitFor("text:release");
    await app.press("text:release");
    await app.waitFor("text:+const newFeature = 2;");

    await app.press("label:Add review comment on added line 2 in src/feature.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.down("shift");
    await app.press("label:Add review comment on added line 3 in src/feature.ts:3");
    await app.keyboard.up("shift");
    await app.waitFor("text:src/feature.ts:2-3");
    await app.press("id:vcs-review-comment-quote");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Review annotations (1)"))).toBe(true);
    expect(app.texts()).toContain("new · +2 to +3");

    await app.press("label:Add review comment on added line 2 in src/feature.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.down("shift");
    await app.press("label:Add review comment on added line 3 in src/feature.ts:3");
    await app.keyboard.up("shift");
    await app.waitFor("text:src/feature.ts:2-3");
    await app.type("id:vcs-review-comment-input", "Range comment");
    await app.press("id:vcs-review-comment-submit");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);

    // Adding an inserted line above moves the range on refresh; both annotations follow it.
    net.net.branchReleasePatch = BRANCH_RELEASE_MOVED_PATCH;
    const callsBeforeRefresh = activeText(app);
    await app.press("id:vcs-refresh");
    await app.waitUntil(() => activeText(app) !== callsBeforeRefresh);
    await app.waitFor("text:Moved to L3-L4");
    await app.waitFor("text:src/feature.ts:3-4");
    expect(app.texts()).toContain("new · +3 to +4");
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);

    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    const sent = net.sent[0]!;
    expect(sent.type).toBe("runSendMessage");
    expect(sent.text).toContain("Context: Branch vs Base · release");
    expect(sent.text).toContain("### `src/feature.ts:3-4` · +3 to +4 · new side");
    expect(sent.text).toContain("```diff\n+const newFeature = 2;\n+const extraFeature = 3;\n```");
    expect(sent.text).toContain("Range comment");
    expect(sent.text).not.toContain("Lines not found");
    expect(sent.text).not.toContain("src/feature.ts:2-3");
  } finally {
    app.dispose();
  }
});

test("diff refresh relocates an open draft, and unresolved drafts stay detached and unsent", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Branch vs Base");
    await app.waitFor("id:vcs-base-ref-select");
    await app.press("id:vcs-base-ref-select");
    await app.waitFor("text:release");
    await app.press("text:release");
    await app.waitFor("text:+const newFeature = 2;");

    await addComment(
      app,
      "Add review comment on added line 2 in src/feature.ts:2",
      "Confirmed feature note",
    );
    await openDraft(
      app,
      "Add review comment on added line 3 in src/feature.ts:3",
      "Draft should follow",
    );
    expect(app.texts()).toContain("src/feature.ts:3");

    // A refresh inserts a line above both: the confirmed note and the open draft move together.
    net.net.branchReleasePatch = BRANCH_RELEASE_MOVED_PATCH;
    await refreshDiff(app);
    await app.waitFor("text:+const extraFeature = 3;");
    await app.waitFor("text:Moved to L3");
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Draft should follow");
    expect(app.texts()).toContain("src/feature.ts:4");
    expect(app.texts()).toContain("src/feature.ts:3");

    await app.press("id:vcs-review-comment-submit");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    expect(app.texts().some((text) => text.includes("Review annotations (2)"))).toBe(true);
    expect(app.texts()).toContain("src/feature.ts:4");

    // A new draft on line 4 cannot resolve after the quoted lines disappear; it must not
    // attach to another line or get included in the review message.
    await openDraft(
      app,
      "Add review comment on added line 4 in src/feature.ts:4",
      "Keep my unresolved draft",
    );
    net.net.branchReleasePatch = BRANCH_RELEASE_MISSING_PATCH;
    await refreshDiff(app);
    await app.waitFor("id:vcs-review-draft-kept");
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);
    expect(app.texts()).toContain(
      "Draft kept — src/feature.ts:4 is not in the current diff.",
    );
    expect(app.texts()).toContain("Keep my unresolved draft");

    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    const sent = net.sent[0]!;
    expect(sent.text).toContain("Confirmed feature note");
    expect(sent.text).toContain("Draft should follow");
    expect(sent.text).not.toContain("Keep my unresolved draft");

    // Restoring the lines brings the saved draft back with its original text and target.
    net.net.branchReleasePatch = BRANCH_RELEASE_MOVED_PATCH;
    await refreshDiff(app);
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Keep my unresolved draft");
    expect(app.texts()).toContain("src/feature.ts:4");
    await app.press("id:vcs-review-comment-cancel");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("tab, thread, and environment switches restore their own annotations and drafts", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env A thread A note",
    );
    await openDraft(
      app,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Env A thread A draft",
    );

    // Unmount/remount simulates switching right-panel tabs; both annotations and draft restore.
    await app.press("id:fix-toggle-panel");
    await app.waitFor("id:fix-panel-hidden");
    await app.press("id:fix-toggle-panel");
    await app.waitFor("id:vcs-scope-select");
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Env A thread A note"))).toBe(true);
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Env A thread A draft");
    expect(app.texts()).toContain("packages/web/app.ts:2");

    // Thread B starts empty, owns its own note/draft, and never sees thread A state.
    await app.press("id:fix-thread-b");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:t-other")),
    );
    await app.waitFor("id:vcs-scope-select");
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);
    expect(app.texts().some((text) => text.includes("Env A thread A note"))).toBe(false);
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env A thread B note",
    );
    await openDraft(
      app,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Env A thread B draft",
    );

    await app.press("id:fix-thread-a");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:t-review")),
    );
    await app.waitFor("id:vcs-scope-select");
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Env A thread A note"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Env A thread B note"))).toBe(false);
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Env A thread A draft");

    // Environment B repeats the same thread/path shape but is isolated from environment A.
    await selectEnvironment(app, "env-review-b");
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    expect(app.texts().some((text) => text.includes("Env A thread A note"))).toBe(false);
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);
    expect(app.texts().some((text) => text.includes("Review annotations (0)"))).toBe(true);
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env B note",
    );
    await openDraft(
      app,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Env B draft",
    );

    await selectEnvironment(app, "env-review");
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts().some((text) => text.includes("Env A thread A note"))).toBe(true);
    expect(app.texts().some((text) => text.includes("Env B note"))).toBe(false);
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Env A thread A draft");

    // Sending uses only the active environment/thread/context and never the open draft.
    await app.press("id:vcs-send-review");
    await app.waitUntil(() => net.sent.length === 1);
    expect(net.sent[0]!.threadId).toBe("t-review");
    expect(net.sent[0]!.text).toContain("Env A thread A note");
    expect(net.sent[0]!.text).not.toContain("Env A thread B note");
    expect(net.sent[0]!.text).not.toContain("Env B note");
    expect(net.sent[0]!.text).not.toContain("Env A thread A draft");
    await app.waitFor("id:vcs-review-annotations", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("checkpoint repository filters keep drafts isolated while confirmed notes still send by repository", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Checkpoint");
    await app.waitFor("text:+root shared line");
    await app.waitFor("text:+web shared line");
    await app.waitFor("id:vcs-checkpoint-repository-select");

    await openDraft(
      app,
      "Add review comment on added line 1 in api · src/shared.ts:1",
      "Root draft",
    );
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:web (packages/web)");
    await app.press("text:web (packages/web)");
    await app.waitUntil(() => !app.texts().includes("+root shared line"));
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);
    expect(app.texts().some((text) => text.includes("Root draft"))).toBe(false);

    await openDraft(
      app,
      "Add review comment on added line 1 in web (packages/web) · src/shared.ts:1",
      "Web draft",
    );
    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:All repositories");
    await app.press("text:All repositories");
    await app.waitUntil(() => app.texts().includes("+root shared line"));
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Root draft");
    expect(app.texts()).toContain("api · src/shared.ts:1");

    await app.press("id:vcs-checkpoint-repository-select");
    await app.waitFor("text:web (packages/web)");
    await app.press("text:web (packages/web)");
    await app.waitUntil(() => !app.texts().includes("+root shared line"));
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Web draft");
    expect(app.texts()).toContain("web (packages/web) · src/shared.ts:1");
  } finally {
    app.dispose();
  }
});

test("keyboard range selection extends, contracts, restores focus, and keeps its draft through refresh", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await selectCommit(app, "ddddddd — Keyboard review");
    await app.waitFor("text:+new alpha");

    // Focus the first new-side row through the same keyboard entry point as the composer.
    await app.press("label:Add review comment on added line 2 in src/keyboard.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:2-3");
    expect(app.texts().filter((text) => text.includes("src/keyboard.ts:2-3")).length).toBeGreaterThan(0);

    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-4");

    await app.keyboard.press("shift+ArrowUp");
    await app.waitUntil(() => app.texts().includes("src/keyboard.ts:2-3"));

    await app.keyboard.press("shift+ArrowUp");
    await app.waitUntil(
      () =>
        app.texts().includes("src/keyboard.ts:2") &&
        !app.texts().includes("src/keyboard.ts:2-3"),
    );

    // Extending again keeps the composer attached and Enter moves focus into its input.
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-3");
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.texts()).toContain("src/keyboard.ts:2-3");
    await app.keyboard.press("x");
    await app.waitUntil(
      () => app.value("id:vcs-review-comment-input") === "x",
    );

    // A refresh that inserts a line above relocates the selection and keeps the draft text.
    net.net.keyboardPatch = KEYBOARD_REVIEW_MOVED_PATCH;
    await refreshDiff(app);
    await app.waitFor("text:+leading add");
    await app.waitFor("text:src/keyboard.ts:3-4");
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("x");

    // Cancel restores focus to the relocated endpoint (new line 4), so Enter reopens there.
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:4");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    // At the end of the file's new side, Shift+ArrowDown does not cross into another file.
    await app.press("label:Add review comment on added line 5 in src/keyboard.ts:5");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:5-6");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitUntil(() => app.texts().includes("src/keyboard.ts:5-6"));
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("keyboard ranges stay on one file, side, and repository and work in split view", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await selectCommit(app, "ddddddd — Keyboard review");
    await app.waitFor("text:+new alpha");

    // Old-side keyboard ranges skip new-side additions and shared context rows as endpoints.
    await app.press("label:Add review comment on deleted line 2 in src/keyboard.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-3");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-5");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitUntil(() => app.texts().includes("src/keyboard.ts:2-5"));
    await app.keyboard.press("shift+ArrowUp");
    await app.waitUntil(() => app.texts().includes("src/keyboard.ts:2-3"));
    await app.keyboard.press("shift+ArrowUp");
    await app.waitUntil(
      () =>
        app.texts().includes("src/keyboard.ts:2") &&
        !app.texts().includes("src/keyboard.ts:2-3"),
    );
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-3");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-5");
    await app.press("id:vcs-review-comment-quote");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts()).toContain("old · 2 to 5");
    expect(app.texts()).toContain("src/keyboard.ts:2-5");
    // Quote returns focus to the active endpoint (old line 5), not the range top.
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:5");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    // New-side ranges skip old-side deletions and contract without leaving the file.
    await app.press("label:Add review comment on added line 2 in src/keyboard.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-3");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-4");
    await app.keyboard.press("shift+ArrowUp");
    await app.waitUntil(() => app.texts().includes("src/keyboard.ts:2-3"));
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-4");
    await app.press("id:vcs-review-comment-quote");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts()).toContain("new · 2 to 4");
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:4");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    // The same keyboard selection works in split view.
    await app.press("id:diff-split-toggle");
    await app.waitFor("id:vcs-diff-split-rows");
    await app.waitFor("text:+new alpha");
    await app.press("label:Add review comment on added line 2 in src/keyboard.ts:2");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:2-3");
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("text:src/keyboard.ts:2-4");
    await app.press("id:vcs-review-comment-quote");
    await app.waitFor("id:vcs-review-annotations");
    expect(app.texts()).toContain("new · 2 to 4");
    await app.keyboard.press("Enter");
    await app.waitFor("id:vcs-review-comment-input");
    await app.waitFor("text:src/keyboard.ts:4");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    // Checkpoint rows with the same path in separate repositories cannot form a keyboard range.
    await selectScope(app, "Checkpoint");
    await app.waitFor("text:+root shared line");
    await app.waitFor("text:+web shared line");
    await app.waitFor("id:vcs-checkpoint-repository-select");
    await app.press("label:Add review comment on added line 1 in api · src/shared.ts:1");
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowDown");
    await app.waitFor("id:vcs-review-context");
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);

    await app.press(
      "label:Add review comment on added line 1 in web (packages/web) · src/shared.ts:1",
    );
    await app.waitFor("id:vcs-review-comment-input");
    await app.keyboard.press("Escape");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await app.keyboard.press("shift+ArrowUp");
    await app.waitFor("id:vcs-review-context");
    expect(app.shows("id:vcs-review-comment-input")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("commit lists cap at 100 rows and mark truncation", async () => {
  const net = makeNetwork();
  net.net.commits = [
    commit(SHA_A, "aaaaaaa", "First commit"),
    ...Array.from({ length: 100 }, (_, index) =>
      commit(
        index.toString(16).padStart(40, "d"),
        `extra${String(index).padStart(2, "0")}`,
        `Extra commit ${index + 1}`,
      ),
    ),
  ];
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await app.waitFor("id:vcs-commits-truncated");
    expect(app.texts()).toContain("Showing the latest 100 commits.");
  } finally {
    app.dispose();
  }
});

async function openWorkingDiff(
  app: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  await selectScope(app, "Working Tree");
  await app.waitFor("id:vcs-file-unstaged-src/work.ts");
  await app.press("id:vcs-file-unstaged-src/work.ts");
  await app.waitFor("text:+const changed = 2;");
}

function openedFilesText(app: Awaited<ReturnType<typeof open>>): string {
  return app.texts().find((text) => text.startsWith("opened:")) ?? "";
}

async function waitForOpenedFiles(
  app: Awaited<ReturnType<typeof open>>,
  expected: string,
): Promise<void> {
  await app.waitUntil(() => openedFilesText(app) === `opened:${expected}`);
}

test("working tree annotations and composer open current files at line while refusing unsafe targets", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    // Historical commit lines must never be presented as the current workspace file.
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Historical note",
    );
    await app.press("label:Open src/alpha.ts:2 in Files");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("historical diff versions are not the current file")),
    );
    expect(openedFilesText(app)).toBe("opened:");

    await openWorkingDiff(app);
    await openDraft(
      app,
      "Add review comment on added line 2 in src/work.ts:2",
      "Draft stays while opening",
    );
    await app.press("id:vcs-review-composer-open");
    await waitForOpenedFiles(app, "src/work.ts@2");
    expect(app.value("id:vcs-review-comment-input")).toBe("Draft stays while opening");
    await app.press("id:vcs-review-comment-cancel");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });

    await addComment(
      app,
      "Add review comment on added line 2 in src/work.ts:2",
      "Line two note",
    );
    await app.press("label:Open src/work.ts:2 in Files");
    await waitForOpenedFiles(app, "src/work.ts@2,src/work.ts@2");

    // A stale current file (drift) is verified before jumping and refused instead of guessing.
    await app.press("id:fix-drift-work");
    await app.press("label:Open src/work.ts:2 in Files");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Current file has drifted from this diff")),
    );
    expect(openedFilesText(app)).toBe("opened:src/work.ts@2,src/work.ts@2");
    await app.press("id:fix-restore-work");
    await app.press("label:Open src/work.ts:2 in Files");
    await waitForOpenedFiles(app, "src/work.ts@2,src/work.ts@2,src/work.ts@2");

    // Old-side deletion targets are refused in both annotations and the composer.
    await openDraft(
      app,
      "Add review comment on deleted line 2 in src/work.ts:2",
      "Old side draft",
    );
    await app.press("id:vcs-review-composer-open");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Old-side lines are not in the current file.")),
    );
    expect(openedFilesText(app)).toBe(
      "opened:src/work.ts@2,src/work.ts@2,src/work.ts@2",
    );
    await app.press("id:vcs-review-comment-cancel");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("RightPanel opens FilesTab at the working-tree line and restores drafts after tab switches", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await app.press("id:fix-shell-right");
    await app.waitFor("id:vcs-scope-select");
    await openWorkingDiff(app);
    await openDraft(
      app,
      "Add review comment on added line 4 in src/work.ts:4",
      "Draft through tab switch",
    );
    await app.press("id:vcs-review-composer-open");
    await app.waitFor("id:files-editor");
    await app.waitUntil(() =>
      app.accessibility("id:files-editor")?.label?.includes("src/work.ts, line 4") === true,
    );
    expect(app.value("id:files-editor")).toContain("const fourth = 4;");
    expect(openedFilesText(app)).toContain("src/work.ts@4");

    // Returning to Changes restores the untouched composer draft and target.
    await app.press("id:inspector-tab-changes");
    await app.waitFor("id:vcs-scope-select");
    await openWorkingDiff(app);
    await app.waitFor("id:vcs-review-comment-input");
    expect(app.value("id:vcs-review-comment-input")).toBe("Draft through tab switch");
    expect(app.texts()).toContain("src/work.ts:4");

    // A pending read from thread A cannot open a file after switching to thread B.
    await app.press("id:vcs-review-comment-cancel");
    await app.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await addComment(
      app,
      "Add review comment on added line 2 in src/work.ts:2",
      "Thread A source note",
    );
    await app.press("id:fix-hold-read");
    await app.press("label:Open src/work.ts:2 in Files");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("held=1")),
    );
    await app.press("id:fix-thread-b");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:t-other")),
    );
    await app.press("id:fix-release-read");
    await app.waitFor("id:vcs-scope-select");
    expect(openedFilesText(app)).toBe("opened:src/work.ts@4");
  } finally {
    app.dispose();
  }
});

test("deferred commit review pages at 32 files, retries an omitted file alone, and returns to the first group", async () => {
  const { routes } = makeNetwork();
  const url = BASE + "/api/threads/t-review/vcs/diff";
  const files = Array.from({ length: 33 }, (_, i) => ({
    path: `file-${i}.txt`, previousPath: null, additions: 1, deletions: 0, changeType: "new", binary: false,
  }));
  const counts: number[] = [];
  routes[`GET ${url}?metadataOnly=true&includeFileFingerprints=true&scope=commit&targetRef=${SHA_A}&ignoreWhitespace=false`] = () => ({
    status: 200, body: { scope: "commit", targetRef: SHA_A, ignoreWhitespace: false, patchesDeferred: true, files, patch: "", binary: false, staged: false, truncated: false },
  });
  const section = (path: string) => ({
    path, staged: false, binary: false, truncated: false,
    patch: `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+content-${path}\n`,
  });
  routes[`POST ${url}`] = request => {
    const batch = JSON.parse(request.body ?? "{}").files as {path:string}[];
    counts.push(batch.length);
    return { status: 200, body: {
      truncated: batch.length === 1, patches: batch.length === 1 ? [] : batch.map(f => section(f.path)),
    }};
  };
  routes[`GET ${url}?path=file-32.txt&scope=commit&targetRef=${SHA_A}&ignoreWhitespace=false`] = () => ({
    status: 200, body: { ...section("file-32.txt"), scope: "commit", targetRef: SHA_A, ignoreWhitespace: false },
  });
  const app = await setupApp(routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:Files 1–32 of 33");
    expect(counts).toEqual([32]);
    await app.press("id:vcs-review-next");
    await app.waitFor("text:+content-file-32.txt");
    expect(counts).toEqual([32, 1]);
    await app.press("id:vcs-review-prev");
    await app.waitFor("text:Files 1–32 of 33");
    expect(counts).toEqual([32, 1, 32]);
  } finally {
    app.dispose();
  }
});

test("reload restores confirmed annotations and unsent drafts with environment and thread isolation", async () => {
  const net = makeNetwork();
  const initial = await setupApp(net.routes);
  let savedStorage: Record<string, string>;
  try {
    await selectScope(initial, "Commit");
    await initial.waitFor("text:+const addedA = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Reloaded commit note",
    );
    await openDraft(
      initial,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Reloaded draft text",
    );

    await initial.press("id:fix-thread-b");
    await initial.waitUntil(() =>
      initial.texts().some((text) => text.includes("ready:t-other")),
    );
    await selectScope(initial, "Commit");
    await initial.waitFor("text:+const addedA = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Thread B persisted note",
    );

    await initial.press("id:fix-thread-a");
    await initial.waitUntil(() =>
      initial.texts().some((text) => text.includes("ready:t-review")),
    );
    await selectEnvironment(initial, "env-review-b");
    await selectScope(initial, "Commit");
    await initial.waitFor("text:+const addedA = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env B persisted note",
    );
    await openDraft(
      initial,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Env B draft text",
    );

    await initial.waitUntil(() => {
      const rawA = initial.storage()[reviewSessionStorageKey("env-review")] ?? "";
      const rawB =
        initial.storage()[reviewSessionStorageKey("env-review-b")] ?? "";
      return (
        rawA.includes("Reloaded commit note") &&
        rawA.includes("Reloaded draft text") &&
        rawA.includes("Thread B persisted note") &&
        rawB.includes("Env B persisted note") &&
        rawB.includes("Env B draft text")
      );
    });
    savedStorage = { ...initial.storage() };
  } finally {
    initial.dispose();
  }

  const reopened = await setupReopenApp(net.routes, savedStorage);
  try {
    // Environment A / thread A restores its confirmed note and open draft.
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    await reopened.waitFor("id:vcs-review-annotations");
    expect(reopened.texts().some((text) => text.includes("Reloaded commit note"))).toBe(
      true,
    );
    expect(
      reopened.texts().some((text) => text.includes("Thread B persisted note")),
    ).toBe(false);
    expect(
      reopened.texts().some((text) => text.includes("Env B persisted note")),
    ).toBe(false);
    await reopened.waitFor("id:vcs-review-comment-input");
    expect(reopened.value("id:vcs-review-comment-input")).toBe("Reloaded draft text");
    expect(reopened.texts()).toContain("packages/web/app.ts:2");

    // Sending includes only the active confirmed note, never the open draft or other scopes.
    await reopened.press("id:vcs-send-review");
    await reopened.waitUntil(() => net.sent.length === 1);
    expect(net.sent[0]!.threadId).toBe("t-review");
    expect(net.sent[0]!.text).toContain("Reloaded commit note");
    expect(net.sent[0]!.text).not.toContain("Reloaded draft text");
    expect(net.sent[0]!.text).not.toContain("Thread B persisted note");
    expect(net.sent[0]!.text).not.toContain("Env B persisted note");
    await reopened.waitFor("id:vcs-review-annotations", { state: "gone" });
    await reopened.waitUntil(() => {
      const rawA = reopened.storage()[reviewSessionStorageKey("env-review")] ?? "";
      return !rawA.includes("Reloaded commit note");
    });

    // Cancelling the draft removes its persisted entry too.
    await reopened.press("id:vcs-review-comment-cancel");
    await reopened.waitFor("id:vcs-review-comment-input", { state: "gone" });
    await reopened.waitUntil(() => {
      const rawA = reopened.storage()[reviewSessionStorageKey("env-review")] ?? "";
      return !rawA.includes("Reloaded draft text");
    });

    // Thread B restores only its own note and no thread A draft.
    await reopened.press("id:fix-thread-b");
    await reopened.waitUntil(() =>
      reopened.texts().some((text) => text.includes("ready:t-other")),
    );
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    await reopened.waitFor("id:vcs-review-annotations");
    expect(
      reopened.texts().some((text) => text.includes("Thread B persisted note")),
    ).toBe(true);
    expect(reopened.texts().some((text) => text.includes("Reloaded commit note"))).toBe(
      false,
    );
    expect(reopened.shows("id:vcs-review-comment-input")).toBe(false);

    // Environment B keeps its own note and draft, isolated from environment A.
    await selectEnvironment(reopened, "env-review-b");
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    await reopened.waitFor("id:vcs-review-annotations");
    expect(reopened.texts().some((text) => text.includes("Env B persisted note"))).toBe(
      true,
    );
    expect(
      reopened.texts().some((text) => text.includes("Thread B persisted note")),
    ).toBe(false);
    await reopened.waitFor("id:vcs-review-comment-input");
    expect(reopened.value("id:vcs-review-comment-input")).toBe("Env B draft text");
  } finally {
    reopened.dispose();
  }
});

test("reload re-anchors moved review lines and keeps stale annotations and drafts unsent", async () => {
  const net = makeNetwork();
  const initial = await setupApp(net.routes);
  let savedStorage: Record<string, string>;
  try {
    await selectScope(initial, "Branch vs Base");
    await initial.waitFor("id:vcs-base-ref-select");
    await initial.press("id:vcs-base-ref-select");
    await initial.waitFor("text:release");
    await initial.press("text:release");
    await initial.waitFor("text:+const newFeature = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/feature.ts:2",
      "Moved after reload",
    );
    await openDraft(
      initial,
      "Add review comment on added line 3 in src/feature.ts:3",
      "Relocated draft",
    );
    await initial.waitUntil(() => {
      const raw = initial.storage()[reviewSessionStorageKey("env-review")] ?? "";
      return raw.includes("Moved after reload") && raw.includes("Relocated draft");
    });
    savedStorage = { ...initial.storage() };
  } finally {
    initial.dispose();
  }

  const movedNet = makeNetwork();
  movedNet.net.branchReleasePatch = BRANCH_RELEASE_MOVED_PATCH;
  const reopened = await setupReopenApp(movedNet.routes, savedStorage);
  try {
    await selectScope(reopened, "Branch vs Base");
    await reopened.waitFor("id:vcs-base-ref-select");
    await reopened.press("id:vcs-base-ref-select");
    await reopened.waitFor("text:release");
    await reopened.press("text:release");
    await reopened.waitFor("text:+const newFeature = 2;");
    await reopened.waitFor("text:Moved to L3");
    expect(reopened.texts().some((text) => text.includes("Moved after reload"))).toBe(
      true,
    );
    await reopened.waitFor("id:vcs-review-comment-input");
    expect(reopened.value("id:vcs-review-comment-input")).toBe("Relocated draft");
    await reopened.waitFor("text:src/feature.ts:4");
  } finally {
    reopened.dispose();
  }

  const missingNet = makeNetwork();
  missingNet.net.branchReleasePatch = BRANCH_RELEASE_MISSING_PATCH;
  const stale = await setupReopenApp(missingNet.routes, savedStorage);
  try {
    await selectScope(stale, "Branch vs Base");
    await stale.waitFor("id:vcs-base-ref-select");
    await stale.press("id:vcs-base-ref-select");
    await stale.waitFor("text:release");
    await stale.press("text:release");
    await stale.waitFor("text:+const replacedFeature = 9;");
    await stale.waitFor("text:Line not found in current diff");
    expect(stale.texts().some((text) => text.includes("Moved after reload"))).toBe(
      true,
    );
    expect(stale.texts()).toContain("src/feature.ts:2");
    await stale.waitFor("id:vcs-review-draft-kept");
    expect(stale.shows("id:vcs-review-comment-input")).toBe(false);
    expect(stale.texts()).toContain(
      "Draft kept — src/feature.ts:3 is not in the current diff.",
    );
    expect(stale.texts().some((text) => text.includes("Relocated draft"))).toBe(true);
    expect(missingNet.sent.length).toBe(0);

    await stale.press("id:vcs-send-review");
    await stale.waitUntil(() => missingNet.sent.length === 1);
    expect(missingNet.sent[0]!.text).toContain("Moved after reload");
    expect(missingNet.sent[0]!.text).toContain("Line not found in current diff");
    expect(missingNet.sent[0]!.text).not.toContain("Relocated draft");
  } finally {
    stale.dispose();
  }
});

test("corrupt persisted review storage recovers per environment without losing other environments", async () => {
  const net = makeNetwork();
  const initial = await setupApp(net.routes);
  let savedStorage: Record<string, string>;
  try {
    await selectScope(initial, "Commit");
    await initial.waitFor("text:+const addedA = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env A note before corruption",
    );
    await selectEnvironment(initial, "env-review-b");
    await selectScope(initial, "Commit");
    await initial.waitFor("text:+const addedA = 2;");
    await addComment(
      initial,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Env B survived corruption",
    );
    await initial.waitUntil(() => {
      const rawA = initial.storage()[reviewSessionStorageKey("env-review")] ?? "";
      const rawB =
        initial.storage()[reviewSessionStorageKey("env-review-b")] ?? "";
      return (
        rawA.includes("Env A note before corruption") &&
        rawB.includes("Env B survived corruption")
      );
    });
    savedStorage = { ...initial.storage() };
  } finally {
    initial.dispose();
  }

  savedStorage[reviewSessionStorageKey("env-review")] = "{bad-json";
  const reopened = await setupReopenApp(net.routes, savedStorage);
  try {
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    expect(reopened.shows("id:vcs-review-annotations")).toBe(false);
    expect(reopened.shows("id:vcs-review-comment-input")).toBe(false);
    expect(
      reopened.texts().some((text) => text.includes("Env A note before corruption")),
    ).toBe(false);

    await selectEnvironment(reopened, "env-review-b");
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    await reopened.waitFor("id:vcs-review-annotations");
    expect(
      reopened.texts().some((text) => text.includes("Env B survived corruption")),
    ).toBe(true);
    expect(
      reopened.texts().some((text) => text.includes("Env A note before corruption")),
    ).toBe(false);

    await selectEnvironment(reopened, "env-review");
    await selectScope(reopened, "Commit");
    await reopened.waitFor("text:+const addedA = 2;");
    await addComment(
      reopened,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Recovered after corrupt",
    );
    await reopened.waitUntil(() => {
      const raw = reopened.storage()[reviewSessionStorageKey("env-review")] ?? "";
      if (!raw.includes("Recovered after corrupt")) return false;
      try {
        JSON.parse(raw);
        return true;
      } catch {
        return false;
      }
    });
  } finally {
    reopened.dispose();
  }
});

test("live storage events merge and delete annotations without overwriting an open draft or writing back", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Local note",
    );
    await openDraft(
      app,
      "Add review comment on added line 2 in packages/web/app.ts:2",
      "Unsaved draft",
    );
    await app.waitUntil(() => {
      const raw = app.storage()[reviewSessionStorageKey("env-review")] ?? "";
      return raw.includes("Local note") && raw.includes("Unsaved draft");
    });
    await app.wait(80);
    const writesBeforeRemote = reviewStorageWriteCount(app);

    await app.press("id:fix-remote-add");
    await app.waitFor("text:Remote note");
    expect(app.texts().some((text) => text.includes("Local note"))).toBe(true);
    expect(app.value("id:vcs-review-comment-input")).toBe("Unsaved draft");
    expect(reviewStorageWriteCount(app)).toBe(writesBeforeRemote);

    await app.press("id:fix-remote-delete");
    await app.waitUntil(() =>
      !app.texts().some((text) => text.includes("Local note")),
    );
    await app.waitFor("text:Remote note");
    expect(app.value("id:vcs-review-comment-input")).toBe("Unsaved draft");
    expect(app.texts()).toContain("packages/web/app.ts:2");
    expect(reviewStorageWriteCount(app)).toBe(writesBeforeRemote);
  } finally {
    app.dispose();
  }
});

test("a late storage event cannot resurrect a deleted annotation or rewrite storage", async () => {
  const net = makeNetwork();
  const app = await setupApp(net.routes);
  try {
    await selectScope(app, "Commit");
    await app.waitFor("text:+const addedA = 2;");
    await addComment(
      app,
      "Add review comment on added line 2 in src/alpha.ts:2",
      "Local note",
    );
    await app.press("id:fix-remote-add");
    await app.waitFor("text:Remote note");
    await app.waitFor("id:vcs-review-annotation-delete-remote-note");
    await app.press("id:vcs-review-annotation-delete-remote-note");
    await app.waitFor("text:Remote note", { state: "gone" });
    await app.waitUntil(() => {
      const raw = app.storage()[reviewSessionStorageKey("env-review")] ?? "";
      return !raw.includes("Remote note");
    });
    await app.wait(80);
    const writesAfterDelete = reviewStorageWriteCount(app);

    await app.press("id:fix-remote-stale");
    await app.wait(80);
    expect(app.texts().some((text) => text.includes("Remote note"))).toBe(false);
    expect(app.texts().some((text) => text.includes("Local note"))).toBe(true);
    expect(reviewStorageWriteCount(app)).toBe(writesAfterDelete);
    const raw = app.storage()[reviewSessionStorageKey("env-review")] ?? "";
    expect(raw.includes("Remote note")).toBe(false);
    expect(raw.includes("Local note")).toBe(true);
  } finally {
    app.dispose();
  }
});
