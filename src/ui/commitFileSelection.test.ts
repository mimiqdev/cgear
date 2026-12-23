import { describe, expect, test } from "nsh/test";

import type { GitStackedActionRequest, GitStatusSnapshot } from "../contracts";
import {
  orderedSelectedCommitPaths,
  pruneCommitFileSelection,
  retryStackedActionRequest,
  selectableCommitFiles,
  setAllCommitFileSelection,
  toggleCommitFileSelection,
} from "./commitFileSelection";

function status(overrides: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot {
  return {
    rootPath: "/tmp/project",
    branch: "main",
    headCommit: "abc1234",
    hasPrimaryRemote: true,
    isDefaultRef: false,
    hasUpstream: false,
    aheadOfDefaultCount: 0,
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
      { path: "conflict.ts", staged: true, unstaged: true, status: "conflicted" },
    ],
    ...overrides,
  };
}

describe("commitFileSelection", () => {
  test("lists selectable status files once, excluding directories, conflicts and empty paths", () => {
    expect(selectableCommitFiles(null)).toEqual([]);
    const files = selectableCommitFiles(
      status({
        entries: [
          { path: "src/a.ts", staged: true, unstaged: false, status: "modified" },
          { path: "src/a.ts", staged: false, unstaged: true, status: "modified" },
          { path: "new-dir/", staged: false, unstaged: true, status: "untracked" },
          { path: "", staged: false, unstaged: true, status: "added" },
          {
            path: "conflict.ts",
            staged: true,
            unstaged: true,
            status: "conflicted",
          },
          {
            path: "conflict.ts",
            staged: false,
            unstaged: true,
            status: "modified",
          },
          {
            path: "renamed.ts",
            oldPath: "old.ts",
            staged: true,
            unstaged: true,
            status: "renamed",
          },
        ],
      }),
    );
    expect(files).toEqual([
      {
        path: "src/a.ts",
        status: "modified",
        staged: true,
        unstaged: true,
      },
      {
        path: "renamed.ts",
        status: "renamed",
        staged: true,
        unstaged: true,
        oldPath: "old.ts",
      },
    ]);
    expect(selectableCommitFiles(status()).map((file) => file.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "renamed.ts",
    ]);
  });

  test("orders explicit paths by status and prunes vanished files without selecting new ones", () => {
    const candidates = selectableCommitFiles(status());
    const selected = new Set(["renamed.ts", "src/a.ts", "missing.ts"]);
    expect(orderedSelectedCommitPaths(selected, candidates)).toEqual([
      "src/a.ts",
      "renamed.ts",
    ]);

    const same = new Set(["src/b.ts", "renamed.ts"]);
    expect(pruneCommitFileSelection(same, candidates)).toBe(same);

    const pruned = pruneCommitFileSelection(
      new Set(["src/a.ts", "missing.ts"]),
      candidates,
    );
    expect([...pruned]).toEqual(["src/a.ts"]);

    const changed = status({
      entries: [
        { path: "src/a.ts", staged: false, unstaged: true, status: "modified" },
        { path: "src/late.ts", staged: false, unstaged: true, status: "added" },
      ],
    });
    const afterNewStatus = pruneCommitFileSelection(
      new Set(["src/a.ts"]),
      selectableCommitFiles(changed),
    );
    expect([...afterNewStatus]).toEqual(["src/a.ts"]);
    expect(afterNewStatus.has("src/late.ts")).toBe(false);
  });

  test("toggles single and all selections without combining unrelated paths", () => {
    const candidates = selectableCommitFiles(status());
    const initial = new Set<string>();
    const added = toggleCommitFileSelection(initial, "src/a.ts", true);
    expect([...added]).toEqual(["src/a.ts"]);
    expect(toggleCommitFileSelection(added, "src/a.ts", true)).toBe(added);
    expect([...toggleCommitFileSelection(added, "src/a.ts", false)]).toEqual([]);

    const all = setAllCommitFileSelection(initial, candidates, true);
    expect([...all]).toEqual(["src/a.ts", "src/b.ts", "renamed.ts"]);
    expect(setAllCommitFileSelection(all, candidates, true)).toBe(all);
    expect([...setAllCommitFileSelection(all, candidates, false)]).toEqual([]);
    expect(setAllCommitFileSelection(initial, candidates, false)).toBe(initial);
  });

  test("retry strips filePaths and forces the original commit resume", () => {
    const request: GitStackedActionRequest = {
      actionId: "action-1",
      action: "commit_push_pr",
      featureBranch: true,
      expectedBranch: "feature",
      message: "Selected files",
      stageAll: false,
      filePaths: ["src/a.ts", "renamed.ts"],
      prTitle: "Title",
      prBase: "main",
    };
    const retry = retryStackedActionRequest(request, {
      branch: "feature",
      step: "push",
      commit: "deadbeef",
    });
    expect(retry.action).toBe("commit_push_pr");
    expect(retry.actionId).toBe("action-1");
    expect(retry.message).toBe("Selected files");
    expect(retry.prTitle).toBe("Title");
    expect(retry.prBase).toBe("main");
    expect(retry.featureBranch).toBe(false);
    expect(retry.stageAll).toBe(false);
    expect(retry.expectedBranch).toBe("feature");
    expect(retry.resume).toEqual({ step: "push", commit: "deadbeef" });
    expect("filePaths" in retry).toBe(false);

    const failedCommit = retryStackedActionRequest(
      {
        action: "commit",
        message: "Partial",
        stageAll: false,
        filePaths: ["src/a.ts"],
      },
      { branch: "main", step: "pull_request", commit: "cafe" },
    );
    expect(failedCommit.resume).toEqual({
      step: "pull_request",
      commit: "cafe",
    });
    expect("filePaths" in failedCommit).toBe(false);
  });
});
