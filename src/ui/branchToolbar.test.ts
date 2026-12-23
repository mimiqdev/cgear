import { describe, expect, test } from "nsh/test";

import type { GitBranchInfo, GitBranchesSnapshot } from "../contracts";
import {
  branchListQueryKey,
  branchRefAccessibilityLabel,
  branchRefBadge,
  branchRefKey,
  branchRefUpstreamLabel,
  buildBranchListRequestOptions,
  canRequestBranchLoadMore,
  createBranchSearchMatcher,
  filterBranchesForView,
  formatBranchLoadError,
  initialBranchHighlightIndex,
  mergeBranchSnapshot,
  moveBranchHighlightIndex,
  resolveBranchHighlightIndex,
  resolveCurrentBranchName,
  shouldRestoreBranchTriggerFocus,
  snapshotCurrentBranchName,
  sortBranchesForDisplay,
} from "./branchToolbar";

function branch(
  name: string,
  overrides: Partial<GitBranchInfo> = {},
): GitBranchInfo {
  return {
    name,
    current: false, isDefault: false, worktreePath: null,
    ...overrides,
  };
}

function snapshot(
  branches: GitBranchInfo[],
  overrides: Partial<GitBranchesSnapshot> = {},
): GitBranchesSnapshot {
  return {
    branches,
    ...overrides,
  };
}

describe("branch toolbar search and filtering", () => {
  test("matches non-ASCII refs with NFD and final sigma folding", () => {
    const cafe = createBranchSearchMatcher("café");
    expect(cafe("feature/café")).toBe(true);
    expect(cafe("feature/cafe\u0301")).toBe(true);
    expect(cafe("feature/cafe")).toBe(false);

    const greek = createBranchSearchMatcher("feature/οσ");
    expect(greek("feature/ΟΣΑ")).toBe(true);
    expect(greek("feature/ος")).toBe(true);
    expect(greek("feature/ΑΛΛΟ")).toBe(false);
  });

  test("keeps local, remote and all views separated under a query", () => {
    const refs = [
      branch("alpha"),
      branch("feature/alpha"),
      branch("origin/alpha", { isRemote: true, remoteName: "origin" }),
      branch("origin/main", { isRemote: true, remoteName: "origin" }),
    ];
    expect(filterBranchesForView(refs, { refKind: "local", query: "" })).toEqual([
      refs[0],
      refs[1],
    ]);
    expect(filterBranchesForView(refs, { refKind: "remote", query: "" })).toEqual([
      refs[2],
      refs[3],
    ]);
    expect(filterBranchesForView(refs, { refKind: "all", query: "" })).toEqual(refs);
    expect(filterBranchesForView(refs, { refKind: "local", query: "alpha" })).toEqual([
      refs[0],
      refs[1],
    ]);
    expect(filterBranchesForView(refs, { refKind: "remote", query: "alpha" })).toEqual([
      refs[2],
    ]);
    expect(filterBranchesForView(refs, { refKind: "all", query: "ALPHA" })).toEqual([
      refs[0],
      refs[1],
      refs[2],
    ]);
  });
});

describe("branch toolbar ordering", () => {
  test("puts the current local ref first, preserving the server order for other refs", () => {
    const refs = [
      branch("feature/b"),
      branch("origin/feature/b", { isRemote: true, remoteName: "origin" }),
      branch("feature/a"),
      branch("main", { current: true }),
      branch("local-a"),
      branch("origin/main", { isRemote: true, remoteName: "origin" }),
    ];
    expect(sortBranchesForDisplay(refs, "main").map((item) => item.name)).toEqual([
      "main",
      "feature/b",
      "origin/feature/b",
      "feature/a",
      "local-a",
      "origin/main",
    ]);
    // Remote booleans never mark a remote ref as current; missing default/worktree
    // fields are not fabricated into badges or ordering tiers.
    const remoteCurrent = snapshot([
      branch("origin/current", { isRemote: true, current: true, isDefault: false, worktreePath: null, remoteName: "origin" }),
      branch("main"),
      branch("feature/z"),
    ]);
    expect(sortBranchesForDisplay(remoteCurrent.branches, "main").map((item) => item.name)).toEqual([
      "main",
      "origin/current",
      "feature/z",
    ]);
    expect(branchRefBadge(remoteCurrent.branches[0]!, "main")).toEqual({
      kind: "remote",
      label: "origin · remote",
      tone: "info",
    });
  });

  test("extracts only snapshot-backed current names and falls back honestly", () => {
    expect(snapshotCurrentBranchName(snapshot([], { current: "" }))).toBeNull();
    expect(
      snapshotCurrentBranchName(
        snapshot([branch("main", { current: true }), branch("dev")]),
      ),
    ).toBe("main");
    expect(
      snapshotCurrentBranchName(
        snapshot([branch("main", { current: true }), branch("dev")], { current: "dev" }),
      ),
    ).toBe("dev");

    expect(
      resolveCurrentBranchName({
        snapshot: snapshot([branch("main", { current: true })]),
        lastKnownBranch: "stale",
        threadBranch: "thread-branch",
      }),
    ).toBe("main");
    expect(
      resolveCurrentBranchName({
        snapshot: null,
        lastKnownBranch: "known",
        threadBranch: "thread-branch",
      }),
    ).toBe("known");
    expect(
      resolveCurrentBranchName({
        snapshot: snapshot([], { current: "  " }),
        lastKnownBranch: null,
        threadBranch: "thread-branch",
      }),
    ).toBe("thread-branch");
  });
});

describe("branch toolbar pagination", () => {
  test("merges cursor pages with source-aware deduplication and latest cursors", () => {
    const first = snapshot(
      [
        branch("feature/a"),
        branch("main", { current: true }),
        branch("origin/feature/a", { isRemote: true, remoteName: "origin" }),
      ],
      { current: "main", hasMore: true, nextCursor: 3, totalCount: 5 },
    );
    const second = snapshot(
      [
        branch("feature/a"),
        branch("feature/b"),
        branch("origin/feature/a", { isRemote: true, remoteName: "origin" }),
        branch("origin/main", { isRemote: true, remoteName: "origin" }),
      ],
      { hasMore: false, nextCursor: undefined, totalCount: 5 },
    );
    const merged = mergeBranchSnapshot(first, second);
    expect(merged.branches.map(branchRefKey)).toEqual([
      "local:feature/a",
      "local:main",
      "remote:origin/feature/a",
      "local:feature/b",
      "remote:origin/main",
    ]);
    expect(merged.current).toBe("main");
    expect(merged.hasMore).toBe(false);
    expect(merged.nextCursor).toBeUndefined();
    expect(merged.totalCount).toBe(5);
  });

  test("request options omit refresh and remote matching flags for all views", () => {
    const localQuery = buildBranchListRequestOptions({
      refKind: "local",
      query: "  alpha  ",
      cursor: 50,
    });
    expect(localQuery).toEqual({
      refKind: "local",
      query: "alpha",
      cursor: 50,
      limit: 50,
    });
    expect(Object.keys(localQuery)).not.toContain("refresh");
    expect(Object.keys(localQuery)).not.toContain("includeMatchingRemoteRefs");

    const unfiltered = buildBranchListRequestOptions({
      refKind: "remote",
      query: "   ",
      cursor: -3,
    });
    expect(unfiltered).toEqual({ refKind: "remote", cursor: 0, limit: 50 });
    expect(Object.keys(unfiltered)).not.toContain("query");
    expect(Object.keys(unfiltered)).not.toContain("refresh");
  });

  test("load more is allowed only for the matching loaded view with no error or pending load", () => {
    const base = {
      snapshot: snapshot([branch("main")], { hasMore: true, nextCursor: 50 }),
      loadedKey: branchListQueryKey("local", ""),
      currentKey: branchListQueryKey("local", ""),
      loadError: null as string | null,
      loading: false,
      loadingMore: false,
      busy: false,
    };
    expect(canRequestBranchLoadMore(base)).toBe(true);
    expect(canRequestBranchLoadMore({ ...base, currentKey: branchListQueryKey("remote", "") })).toBe(
      false,
    );
    expect(canRequestBranchLoadMore({ ...base, loadError: "Failed to load branches." })).toBe(
      false,
    );
    expect(canRequestBranchLoadMore({ ...base, loading: true })).toBe(false);
    expect(canRequestBranchLoadMore({ ...base, loadingMore: true })).toBe(false);
    expect(canRequestBranchLoadMore({ ...base, busy: true })).toBe(false);
    expect(
      canRequestBranchLoadMore({
        ...base,
        snapshot: snapshot([branch("main")], { hasMore: true }),
      }),
    ).toBe(false);
  });
});

describe("branch toolbar labels, keyboard, and focus", () => {
  test("labels source/current state and only reports provided upstream/head fields", () => {
    const main = branch("main", {
      current: true, isDefault: false, worktreePath: null,
      upstreamRef: "origin/main",
      headSha: "abc1234",
    });
    expect(branchRefBadge(main, "main")).toEqual({
      kind: "current",
      label: "current",
      tone: "accent",
    });
    expect(branchRefBadge(branch("feature/x"), "main")).toEqual({
      kind: "local",
      label: "local",
      tone: "neutral",
    });
    expect(
      branchRefBadge(branch("origin/x", { isRemote: true, remoteName: "origin" }), "main"),
    ).toEqual({ kind: "remote", label: "origin · remote", tone: "info" });
    expect(branchRefBadge(branch("upstream/x", { isRemote: true }), "main")).toEqual({
      kind: "remote",
      label: "remote",
      tone: "info",
    });
    expect(branchRefUpstreamLabel(main)).toBe("origin/main");
    expect(branchRefUpstreamLabel(branch("feature/x"))).toBeNull();
    expect(branchRefAccessibilityLabel(main, "main")).toBe(
      "Branch main, current branch, tracks origin/main, head abc1234",
    );
    expect(
      branchRefAccessibilityLabel(
        branch("origin/x", { isRemote: true, remoteName: "origin" }),
        "main",
      ),
    ).toBe("Branch origin/x, remote branch, remote origin");
    expect(branchRefAccessibilityLabel(branch("feature/x"), "main")).toBe(
      "Branch feature/x, local branch",
    );
    expect(branchRefAccessibilityLabel(main, "main")).not.toContain("default");
    expect(branchRefAccessibilityLabel(main, "main")).not.toContain("worktree");
  });

  test("highlight resolves to the current branch, wraps on arrows, and clamps stale indexes", () => {
    const refs = [branch("main", { current: true }), branch("alpha"), branch("beta")];
    expect(initialBranchHighlightIndex([], "main")).toBe(-1);
    expect(initialBranchHighlightIndex(refs, "alpha")).toBe(1);
    expect(initialBranchHighlightIndex(refs, "missing")).toBe(0);
    expect(resolveBranchHighlightIndex({ requested: null, branches: refs, currentBranch: "main" })).toBe(
      0,
    );
    expect(resolveBranchHighlightIndex({ requested: 99, branches: refs, currentBranch: "main" })).toBe(
      2,
    );
    expect(resolveBranchHighlightIndex({ requested: -4, branches: refs, currentBranch: "main" })).toBe(
      0,
    );
    expect(moveBranchHighlightIndex(0, -1, 3)).toBe(2);
    expect(moveBranchHighlightIndex(2, 1, 3)).toBe(0);
    expect(moveBranchHighlightIndex(-1, 1, 3)).toBe(0);
    expect(moveBranchHighlightIndex(-1, -1, 3)).toBe(2);
    expect(moveBranchHighlightIndex(0, 1, 0)).toBe(-1);
  });

  test("restores trigger focus on cancel/selection but not pointer-outside closes", () => {
    expect(shouldRestoreBranchTriggerFocus(undefined)).toBe(true);
    expect(shouldRestoreBranchTriggerFocus("cancel")).toBe(true);
    expect(shouldRestoreBranchTriggerFocus("select")).toBe(true);
    expect(shouldRestoreBranchTriggerFocus("triggerPress")).toBe(true);
    expect(shouldRestoreBranchTriggerFocus("pressOutside")).toBe(false);
    expect(shouldRestoreBranchTriggerFocus("backdropPress")).toBe(false);
    expect(shouldRestoreBranchTriggerFocus("focus")).toBe(false);
    expect(formatBranchLoadError(new Error(" offline "))).toBe(
      "Failed to load branches: offline",
    );
    expect(formatBranchLoadError({ code: 503 })).toBe("Failed to load branches.");
  });
});
