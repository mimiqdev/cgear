import { expect, test } from "nsh/test";

import type {
  PullRequestInfo,
  ThreadId,
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  WorkspaceBinding,
} from "../contracts";
import { resolveSidebarThreadPullRequest } from "./sidebarPullRequest";

function makePr(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    forge: "github",
    repo: "mimiqdev/cgear",
    number: 99,
    title: "Demo PR",
    url: "https://github.com/mimiqdev/cgear/pull/99",
    state: "open",
    headBranch: "feat/demo",
    baseBranch: "main",
    reviewState: "none",
    ciStatus: "passing",
    checks: [],
    checksPassed: 2,
    checksFailed: 0,
    checksPending: 0,
    ...overrides,
  };
}

function makeSnapshot(pr: PullRequestInfo | null): ThreadPullRequestSnapshot {
  return {
    branch: pr?.headBranch ?? "main",
    forge: "github",
    repo: "mimiqdev/cgear",
    ...(pr !== null ? { pullRequest: pr } : {}),
    fetchedAt: "2026-12-26T00:00:00Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    threadId: "thread-1" as ThreadId,
    host: "github.com",
    repository: "mimiqdev/cgear",
    number,
    url: `https://github.com/mimiqdev/cgear/pull/${number}`,
    source: "created",
    linkedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

test("shared local thread does not inherit PR from shared repo branch checkout", () => {
  const sharedWorkspace: WorkspaceBinding = {
    mode: "shared",
    backend: "git-worktree",
    rootPath: "/repo",
    branch: "docs/other-pr",
  };
  const badge = resolveSidebarThreadPullRequest(
    { workspace: sharedWorkspace, pullRequests: [] },
    makeSnapshot(makePr({ number: 101, headBranch: "docs/other-pr" })),
  );
  expect(badge).toBe(null);

  const unboundBadge = resolveSidebarThreadPullRequest(
    { workspace: undefined, pullRequests: undefined },
    makeSnapshot(makePr({ number: 101, headBranch: "docs/other-pr" })),
  );
  expect(unboundBadge).toBe(null);
});

test("worktree thread falls back to its own dedicated worktree branch PR", () => {
  const worktreeWorkspace: WorkspaceBinding = {
    mode: "worktree",
    backend: "git-worktree",
    rootPath: "/worktrees/t1",
    branch: "feat/my-pr",
  };
  const badge = resolveSidebarThreadPullRequest(
    { workspace: worktreeWorkspace, pullRequests: [] },
    makeSnapshot(makePr({ number: 88, headBranch: "feat/my-pr", ciStatus: "pending" })),
  );
  expect(badge).toEqual({
    number: 88,
    ciStatus: "pending",
    state: "open",
    linkedCount: 1,
  });
});

test("explicitly linked PR on a local thread displays that thread's own PR and ignores dismissed links", () => {
  const sharedWorkspace: WorkspaceBinding = {
    mode: "shared",
    backend: "git-worktree",
    rootPath: "/repo",
    branch: "docs/unrelated",
  };
  const badge = resolveSidebarThreadPullRequest(
    {
      workspace: sharedWorkspace,
      pullRequests: [
        makeLink(50, {
          source: "stack-dismissed",
          linkedAt: "2026-12-26T02:00:00Z",
          snapshot: makePr({ number: 50, ciStatus: "failing" }),
        }),
        makeLink(96, {
          source: "created",
          linkedAt: "2026-12-26T01:00:00Z",
          snapshot: makePr({ number: 96, state: "merged", ciStatus: "passing" }),
        }),
        makeLink(100, {
          source: "agent",
          linkedAt: "2026-12-26T01:30:00Z",
          snapshot: makePr({ number: 100, state: "open", ciStatus: "pending" }),
          watch: {
            startedAt: "2026-12-26T01:30:00Z",
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            owedChecks: [],
            remarksThrough: "2026-12-26T01:30:00Z",
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        }),
      ],
    },
    makeSnapshot(makePr({ number: 101, headBranch: "docs/unrelated", ciStatus: "failing" })),
  );
  expect(badge).toEqual({
    number: 100,
    ciStatus: "pending",
    state: "open",
    linkedCount: 2,
  });
});

test("linked PR picks up fresher CI status when branch snapshot matches the same PR", () => {
  const badge = resolveSidebarThreadPullRequest(
    {
      workspace: { mode: "shared", backend: "git-worktree", rootPath: "/repo", branch: "feat/demo" },
      pullRequests: [
        makeLink(99, {
          snapshot: makePr({ number: 99, ciStatus: "pending" }),
        }),
      ],
    },
    makeSnapshot(makePr({ number: 99, ciStatus: "passing" })),
  );
  expect(badge).toEqual({
    number: 99,
    ciStatus: "passing",
    state: "open",
    linkedCount: 1,
  });
});
