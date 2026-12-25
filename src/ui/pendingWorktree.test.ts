import { beforeEach, expect, test } from "nsh/test";

import type { ModelSelection, ThreadShell } from "../contracts";
import {
  buildDeferredWorktreeThreadCreateCommand,
  clearAllPendingWorktrees,
  clearPendingWorktree,
  displayBaseRefName,
  formatPendingPullRequestLabel,
  getPendingWorktree,
  normalizeWorktreeBaseRef,
  pendingWorktreeKey,
  qualifiedBranchRef,
  setPendingWorktree,
  updatePendingWorktreeBaseRef,
} from "./pendingWorktree";

const modelSelection: ModelSelection = {
  instanceId: "pi-default",
  model: "claude-sonnet-4",
  options: [],
};

function makeThread(overrides?: Partial<ThreadShell>): ThreadShell {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "New thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi-default",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: "thread-1",
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  clearAllPendingWorktrees();
});

test("pendingWorktreeKey scopes entries by environment and thread", () => {
  expect(pendingWorktreeKey("env-a", "thread-1")).toBe("env-a:thread-1");
  expect(pendingWorktreeKey("env-b", "thread-1")).toBe("env-b:thread-1");
  expect(pendingWorktreeKey("env-a", "thread-2")).toBe("env-a:thread-2");
});

test("get/set/update/clear isolate pending worktrees across environments and threads", () => {
  expect(getPendingWorktree(null, "thread-1")).toBeNull();
  expect(getPendingWorktree("env-a", null)).toBeNull();
  expect(getPendingWorktree("env-a", "thread-1")).toBeNull();

  setPendingWorktree("env-a", "thread-1", {
    baseRef: "refs/heads/main",
    branch: { kind: "new", name: "feat/lazy" },
    repositories: ["apps/web"],
  });
  setPendingWorktree("env-b", "thread-1", {
    baseRef: "refs/remotes/origin/dev",
  });
  setPendingWorktree("env-a", "thread-2", {
    baseRef: null,
    pullRequest: {
      url: "https://github.com/org/repo/pull/42",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
  });

  expect(getPendingWorktree("env-a", "thread-1")).toEqual({
    baseRef: "refs/heads/main",
    branch: { kind: "new", name: "feat/lazy" },
    repositories: ["apps/web"],
  });
  expect(getPendingWorktree("env-b", "thread-1")).toEqual({
    baseRef: "refs/remotes/origin/dev",
  });

  // Updating baseRef preserves custom new branch + repositories and clears pullRequest.
  updatePendingWorktreeBaseRef("env-a", "thread-2", "refs/remotes/origin/main");
  expect(getPendingWorktree("env-a", "thread-2")).toEqual({
    baseRef: "refs/remotes/origin/main",
  });

  updatePendingWorktreeBaseRef("env-a", "thread-1", "refs/remotes/origin/release");
  expect(getPendingWorktree("env-a", "thread-1")).toEqual({
    baseRef: "refs/remotes/origin/release",
    branch: { kind: "new", name: "feat/lazy" },
    repositories: ["apps/web"],
  });

  // Clearing an existing-branch pending config via updatePendingWorktreeBaseRef drops incompatible branch.
  setPendingWorktree("env-c", "thread-3", {
    baseRef: null,
    branch: {
      kind: "existing",
      name: "feat/existing",
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  });
  updatePendingWorktreeBaseRef("env-c", "thread-3", "refs/heads/main");
  expect(getPendingWorktree("env-c", "thread-3")).toEqual({
    baseRef: "refs/heads/main",
  });

  clearPendingWorktree("env-a", "thread-1");
  expect(getPendingWorktree("env-a", "thread-1")).toBeNull();
  expect(getPendingWorktree("env-b", "thread-1")).not.toBeNull();
});

test("ref and pull request formatting helpers normalize qualified and display names", () => {
  expect(qualifiedBranchRef({ name: "main", isRemote: false })).toBe("refs/heads/main");
  expect(qualifiedBranchRef({ name: "origin/main", isRemote: true })).toBe(
    "refs/remotes/origin/main",
  );
  expect(normalizeWorktreeBaseRef("refs/heads/main")).toBe("refs/heads/main");
  expect(normalizeWorktreeBaseRef("refs/remotes/upstream/dev")).toBe(
    "refs/remotes/upstream/dev",
  );
  expect(normalizeWorktreeBaseRef("origin/main")).toBe("refs/remotes/origin/main");
  expect(normalizeWorktreeBaseRef("main")).toBe("refs/heads/main");
  expect(displayBaseRefName("refs/heads/main")).toBe("main");
  expect(displayBaseRefName("refs/remotes/origin/main")).toBe("origin/main");
  expect(displayBaseRefName("   ")).toBeNull();
  expect(displayBaseRefName(null)).toBeNull();
  expect(
    formatPendingPullRequestLabel({
      url: "https://github.com/org/repo/pull/128",
      headSha: "abcdef1234567890",
    }),
  ).toBe("PR #128");
  expect(
    formatPendingPullRequestLabel({
      url: "https://example.com/custom",
      headSha: "abcdef1234567890",
    }),
  ).toBe("PR abcdef1");
});

test("buildDeferredWorktreeThreadCreateCommand omits worktreeBaseRef when baseRef is default/empty", () => {
  const command = buildDeferredWorktreeThreadCreateCommand({
    thread: makeThread({ title: "" }),
    threadId: "wt-thread-1",
    modelSelection,
    pending: { baseRef: null },
  });

  expect(command).toEqual({
    type: "threadCreate",
    threadId: "wt-thread-1",
    projectId: "project-1",
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    workspaceMode: "worktree",
  });
  expect("worktreeBaseRef" in command).toBe(false);
  expect("worktreeBranch" in command).toBe(false);
  expect("worktreePullRequest" in command).toBe(false);
  expect("worktreeRepositories" in command).toBe(false);
});

test("buildDeferredWorktreeThreadCreateCommand emits qualified local/remote base refs, custom branch, and repositories", () => {
  const localCommand = buildDeferredWorktreeThreadCreateCommand({
    thread: makeThread({ runtimeMode: "auto", interactionMode: "plan" }),
    threadId: "wt-local",
    modelSelection,
    pending: {
      baseRef: "refs/heads/main",
      branch: { kind: "new", name: "feat/custom" },
      repositories: ["apps/api", "apps/web"],
    },
  });

  expect(localCommand.worktreeBaseRef).toBe("refs/heads/main");
  expect(localCommand.worktreeBranch).toEqual({ kind: "new", name: "feat/custom" });
  expect(localCommand.worktreeRepositories).toEqual(["apps/api", "apps/web"]);
  expect(localCommand.runtimeMode).toBe("auto");
  expect(localCommand.interactionMode).toBe("plan");

  const remoteCommand = buildDeferredWorktreeThreadCreateCommand({
    thread: makeThread(),
    threadId: "wt-remote",
    modelSelection,
    pending: { baseRef: "origin/develop" },
  });

  expect(remoteCommand.worktreeBaseRef).toBe("refs/remotes/origin/develop");
  expect("worktreeRepositories" in remoteCommand).toBe(false);
});

test("buildDeferredWorktreeThreadCreateCommand omits worktreeBaseRef and repositories for PR checkout", () => {
  const pullRequest = {
    url: "https://github.com/org/repo/pull/77",
    headSha: "1111111111111111111111111111111111111111",
  };
  const command = buildDeferredWorktreeThreadCreateCommand({
    thread: makeThread(),
    threadId: "wt-pr",
    modelSelection,
    pending: {
      baseRef: "refs/heads/main",
      pullRequest,
      repositories: ["apps/web"],
      branch: { kind: "new", name: "pr-77" },
    },
  });

  expect(command.worktreePullRequest).toEqual(pullRequest);
  expect(command.worktreeBranch).toEqual({ kind: "new", name: "pr-77" });
  expect("worktreeBaseRef" in command).toBe(false);
  expect("worktreeRepositories" in command).toBe(false);
});

test("buildDeferredWorktreeThreadCreateCommand isolates existing-branch checkout from baseRef/PR/repositories", () => {
  const command = buildDeferredWorktreeThreadCreateCommand({
    thread: makeThread(),
    threadId: "wt-existing",
    modelSelection,
    pending: {
      baseRef: "refs/heads/main",
      pullRequest: {
        url: "https://github.com/org/repo/pull/99",
        headSha: "2222222222222222222222222222222222222222",
      },
      repositories: ["apps/web"],
      branch: {
        kind: "existing",
        name: "feat/existing",
        headSha: "3333333333333333333333333333333333333333",
      },
    },
  });

  expect(command.worktreeBranch).toEqual({
    kind: "existing",
    name: "feat/existing",
    headSha: "3333333333333333333333333333333333333333",
  });
  expect("worktreeBaseRef" in command).toBe(false);
  expect("worktreePullRequest" in command).toBe(false);
  expect("worktreeRepositories" in command).toBe(false);
});
