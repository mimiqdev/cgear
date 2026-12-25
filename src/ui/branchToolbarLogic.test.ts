import { expect, test } from "nsh/test";

import type { GitBranchInfo } from "../contracts";
import {
  BRANCH_COMBOBOX_GROUP,
  branchRefBadge,
  branchRefKey,
  buildBranchComboboxItems,
  filterBranchesForView,
  resolveSelectedBaseBranchKeys,
  resolveSelectedBranchKeys,
  shouldKeepBranchComboboxOpenOnSelect,
  shouldRestoreBranchTriggerFocus,
  sortBranchesForDisplay,
} from "./branchToolbarLogic";

const branches: GitBranchInfo[] = [
  { name: "main", current: false, isDefault: true, isRemote: false, worktreePath: null },
  { name: "feat/combobox", current: true, isDefault: false, isRemote: false, worktreePath: null },
  {
    name: "origin/main",
    current: false,
    isDefault: false,
    isRemote: true,
    remoteName: "origin",
    worktreePath: null,
  },
  {
    name: "feat/other-worktree",
    current: false,
    isDefault: false,
    isRemote: false,
    worktreePath: "/tmp/wt-other",
  },
];

test("buildBranchComboboxItems maps unique refs to SelectItem records", () => {
  const mapped = buildBranchComboboxItems([
    ...branches,
    { name: "main", current: false, isDefault: true, isRemote: false, worktreePath: null },
  ]);

  expect(mapped.items).toEqual([
    { value: "local:main", title: "main", group: BRANCH_COMBOBOX_GROUP },
    { value: "local:feat/combobox", title: "feat/combobox", group: BRANCH_COMBOBOX_GROUP },
    { value: "remote:origin/main", title: "origin/main", group: BRANCH_COMBOBOX_GROUP },
    {
      value: "local:feat/other-worktree",
      title: "feat/other-worktree",
      group: BRANCH_COMBOBOX_GROUP,
    },
  ]);
  expect(mapped.byKey.get("local:feat/other-worktree")?.worktreePath).toBe("/tmp/wt-other");
  expect(mapped.byKey.size).toBe(4);
});

test("buildBranchComboboxItems omits group when null is requested", () => {
  const mapped = buildBranchComboboxItems([branches[0]!], null);
  expect(mapped.items).toEqual([{ value: "local:main", title: "main" }]);
});

test("resolveSelectedBranchKeys matches only the active local branch", () => {
  expect(resolveSelectedBranchKeys(branches, "feat/combobox")).toEqual([
    "local:feat/combobox",
  ]);
  expect(resolveSelectedBranchKeys([branches[0]!, branches[2]!], "origin/main")).toEqual([]);
  expect(resolveSelectedBranchKeys(branches, null)).toEqual(["local:feat/combobox"]);
  expect(resolveSelectedBranchKeys([branches[0]!, branches[2]!], "missing")).toEqual([]);
});

test("resolveSelectedBaseBranchKeys highlights both local and remote base refs", () => {
  expect(resolveSelectedBaseBranchKeys(branches, "refs/heads/main")).toEqual(["local:main"]);
  expect(resolveSelectedBaseBranchKeys(branches, "refs/remotes/origin/main")).toEqual([
    "remote:origin/main",
  ]);
  expect(resolveSelectedBaseBranchKeys(branches, "origin/main")).toEqual(["remote:origin/main"]);
  expect(resolveSelectedBaseBranchKeys(branches, "feat/combobox")).toEqual([
    "local:feat/combobox",
  ]);
  expect(resolveSelectedBaseBranchKeys(branches, null)).toEqual([]);
  expect(resolveSelectedBaseBranchKeys(branches, "refs/heads/origin/main")).toEqual([]);
});

test("shouldKeepBranchComboboxOpenOnSelect keeps popup open for non-current targets", () => {
  expect(shouldKeepBranchComboboxOpenOnSelect(branches[1]!, "feat/combobox")).toBe(false);
  expect(shouldKeepBranchComboboxOpenOnSelect(branches[0]!, "feat/combobox")).toBe(true);
  expect(shouldKeepBranchComboboxOpenOnSelect(branches[2]!, "feat/combobox")).toBe(true);
  expect(shouldKeepBranchComboboxOpenOnSelect(branches[3]!, "feat/combobox")).toBe(true);
});

test("branch filtering, sorting, badges, and focus restore rules stay consistent", () => {
  const locals = filterBranchesForView(branches, { refKind: "local", query: "" });
  expect(locals.map(branchRefKey)).toEqual([
    "local:main",
    "local:feat/combobox",
    "local:feat/other-worktree",
  ]);
  const sorted = sortBranchesForDisplay(locals, "feat/combobox");
  expect(sorted[0]?.name).toBe("feat/combobox");
  expect(branchRefBadge(branches[1]!, "feat/combobox").kind).toBe("current");
  expect(branchRefBadge(branches[2]!, "feat/combobox").label).toBe("origin · remote");
  expect(branchRefBadge(branches[3]!, "feat/combobox").kind).toBe("worktree");
  expect(shouldRestoreBranchTriggerFocus("cancel")).toBe(true);
  expect(shouldRestoreBranchTriggerFocus("pressOutside")).toBe(false);
});
