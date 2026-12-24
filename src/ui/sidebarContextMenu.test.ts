import { expect, test } from "nsh/test";

import {
  buildBulkMenuEntries,
  buildGroupMenuEntries,
  buildProjectMenuEntries,
  buildSidebarHeaderMenuEntries,
  buildThreadMenuEntries,
  resolveSidebarContextMenuOpen,
  sidebarMenuTestID,
  type SidebarMenuEntry,
} from "./sidebarContextMenu";
import {
  projectIdentityKey,
  safeDomToken,
  type SidebarProjectGroupingMode,
} from "./sidebarOrganization";

function actionEntries(entries: readonly SidebarMenuEntry[]) {
  return entries.filter(
    (entry): entry is Extract<SidebarMenuEntry, { kind: "action" }> => entry.kind === "action",
  );
}

function labels(entries: readonly SidebarMenuEntry[]) {
  return entries.map((entry) =>
    entry.kind === "action" ? entry.label : "---",
  );
}

function invoke(entries: readonly SidebarMenuEntry[], id: string) {
  const action = actionEntries(entries).find((entry) => entry.id === id);
  expect(action !== undefined).toBe(true);
  action?.onSelect();
}

test("thread context menu preserves every single-thread action and state variants", () => {
  const calls: string[] = [];
  const input = {
    pinned: false,
    archived: false,
    settled: false,
    onToggleSettlement: () => calls.push("settle"),
    snoozed: false,
    canSnooze: true,
    onEnterSelectionMode: () => calls.push("select"),
    onTogglePin: () => calls.push("pin"),
    onUnsnooze: () => calls.push("unsnooze"),
    onOpenSnooze: (view: "presets" | "custom") => calls.push(`snooze:${view}`),
    onFork: () => calls.push("fork"),
    onToggleArchive: () => calls.push("archive"),
    onCopyThreadId: () => calls.push("copy"),
  };
  const entries = buildThreadMenuEntries(input);
  expect(labels(entries)).toEqual([
    "Select",
    "---",
    "Pin",
    "Settle thread",
    "Snooze (this device)…",
    "Custom snooze… (this device)",
    "Fork",
    "Archive",
    "Copy Thread ID",
  ]);
  expect(actionEntries(entries).map((entry) => entry.id)).toEqual([
    "thread-select",
    "thread-pin",
    "thread-settle",
    "thread-snooze",
    "thread-custom-snooze",
    "thread-fork",
    "thread-archive",
    "thread-copy-id",
  ]);
  invoke(entries, "thread-select");
  invoke(entries, "thread-pin");
  invoke(entries, "thread-settle");
  expect(labels(buildThreadMenuEntries({...input, settled: true}))).toContain("Un-settle thread");
  invoke(entries, "thread-snooze");
  invoke(entries, "thread-custom-snooze");
  invoke(entries, "thread-fork");
  invoke(entries, "thread-archive");
  invoke(entries, "thread-copy-id");
  expect(calls).toEqual([
    "select",
    "pin",
    "settle",
    "snooze:presets",
    "snooze:custom",
    "fork",
    "archive",
    "copy",
  ]);

  const snoozed = buildThreadMenuEntries({
    ...input,
    pinned: true,
    archived: true,
    snoozed: true,
    canSnooze: false,
  });
  expect(labels(snoozed)).toEqual([
    "Select",
    "---",
    "Unpin",
    "Unsnooze (this device)",
    "Change snooze… (this device)",
    "Fork",
    "Restore",
    "Copy Thread ID",
  ]);
  expect(actionEntries(snoozed).map((entry) => entry.id)).toContain("thread-unsnooze");
  expect(actionEntries(snoozed).map((entry) => entry.id)).toContain("thread-change-snooze");

  const noSnooze = buildThreadMenuEntries({ ...input, canSnooze: false });
  expect(labels(noSnooze)).not.toContain("Snooze (this device)…");
  expect(labels(noSnooze)).not.toContain("Custom snooze… (this device)");
});

test("bulk context menu preserves counts, disabled states and action callbacks", () => {
  const calls: string[] = [];
  const summary = {
    total: 4,
    settleCount: 2,
    unsettleCount: 1,
    unpinnedCount: 2,
    pinnedCount: 2,
    snoozableCount: 3,
    snoozedCount: 1,
    forkableCount: 4,
    archivableCount: 2,
    restorableCount: 1,
    deletableCount: 3,
  };
  const entries = buildBulkMenuEntries({
    summary,
    visibleTotal: 7,
    busy: false,
    onSettle: () => calls.push("settle"),
    onUnsettle: () => calls.push("unsettle"),
    onPin: () => calls.push("pin"),
    onUnpin: () => calls.push("unpin"),
    onSnooze: () => calls.push("snooze"),
    onUnsnooze: () => calls.push("unsnooze"),
    onFork: () => calls.push("fork"),
    onArchive: () => calls.push("archive"),
    onRestore: () => calls.push("restore"),
    onCopyIds: () => calls.push("copy"),
    onDelete: () => calls.push("delete"),
    onSelectAll: () => calls.push("select-all"),
    onClearSelection: () => calls.push("clear"),
  });
  expect(labels(entries)).toEqual([
    "Pin (2)",
    "Unpin (2)",
    "Settle (2)",
    "Un-settle (1)",
    "Snooze (this device) (3)…",
    "Unsnooze (this device) (1)",
    "Fork (4)",
    "Archive (2)",
    "Restore (1)",
    "Copy Thread IDs (4)",
    "---",
    "Delete (3)…",
    "---",
    "Select all visible (7)",
    "Clear selection",
  ]);
  expect(actionEntries(entries).map((entry) => entry.id)).toEqual([
    "bulk-pin",
    "bulk-unpin",
    "bulk-settle",
    "bulk-unsettle",
    "bulk-snooze",
    "bulk-unsnooze",
    "bulk-fork",
    "bulk-archive",
    "bulk-restore",
    "bulk-copy-ids",
    "bulk-delete",
    "bulk-select-all",
    "bulk-clear",
  ]);
  for (const id of [
    "bulk-pin",
    "bulk-unpin",
    "bulk-settle",
    "bulk-unsettle",
    "bulk-snooze",
    "bulk-unsnooze",
    "bulk-fork",
    "bulk-archive",
    "bulk-restore",
    "bulk-copy-ids",
    "bulk-delete",
    "bulk-select-all",
    "bulk-clear",
  ]) {
    invoke(entries, id);
  }
  expect(calls).toEqual([
    "pin",
    "unpin",
    "settle",
    "unsettle",
    "snooze",
    "unsnooze",
    "fork",
    "archive",
    "restore",
    "copy",
    "delete",
    "select-all",
    "clear",
  ]);

  const busy = actionEntries(
    buildBulkMenuEntries({
      summary,
      visibleTotal: 7,
      busy: true,
      onSettle: () => undefined,
      onUnsettle: () => undefined,
      onPin: () => undefined,
      onUnpin: () => undefined,
      onSnooze: () => undefined,
      onUnsnooze: () => undefined,
      onFork: () => undefined,
      onArchive: () => undefined,
      onRestore: () => undefined,
      onCopyIds: () => undefined,
      onDelete: () => undefined,
      onSelectAll: () => undefined,
      onClearSelection: () => undefined,
    }),
  );
  expect(busy.find((entry) => entry.id === "bulk-pin")?.disabled).toBe(true);
  expect(busy.find((entry) => entry.id === "bulk-delete")?.disabled).toBe(true);
  expect(busy.find((entry) => entry.id === "bulk-select-all")?.disabled).toBe(true);
  expect(busy.find((entry) => entry.id === "bulk-copy-ids")?.disabled).toBeUndefined();

  const noVisible = actionEntries(
    buildBulkMenuEntries({
      summary: { ...summary, settleCount: 0, unsettleCount: 0, unpinnedCount: 0, pinnedCount: 0, snoozableCount: 0, snoozedCount: 0, archivableCount: 0, restorableCount: 0 },
      visibleTotal: 0,
      busy: false,
      onSettle: () => undefined,
      onUnsettle: () => undefined,
      onPin: () => undefined,
      onUnpin: () => undefined,
      onSnooze: () => undefined,
      onUnsnooze: () => undefined,
      onFork: () => undefined,
      onArchive: () => undefined,
      onRestore: () => undefined,
      onCopyIds: () => undefined,
      onDelete: () => undefined,
      onSelectAll: () => undefined,
      onClearSelection: () => undefined,
    }),
  );
  expect(noVisible.map((entry) => entry.id)).toEqual([
    "bulk-fork",
    "bulk-copy-ids",
    "bulk-delete",
    "bulk-select-all",
    "bulk-clear",
  ]);
  expect(noVisible.find((entry) => entry.id === "bulk-select-all")?.disabled).toBe(true);
});

test("project and group context menus keep A01 grouping, ordering, settings and delete actions", () => {
  const calls: string[] = [];
  const baseProject = {
    groupingOverride: undefined as "repository_path" | "separate" | undefined,
    canMoveUp: false,
    canMoveDown: true,
    onNewThread: () => calls.push("new"),
    onNewWorktreeThread: () => calls.push("worktree"),
    onCopyPath: () => calls.push("copy-path"),
    onMoveUp: () => calls.push("up"),
    onMoveDown: () => calls.push("down"),
    onSetGroupingOverride: (selection: SidebarProjectGroupingMode | "inherit") =>
      calls.push(`group:${selection}`),
    onOpenSettings: () => calls.push("settings"),
    onDelete: () => calls.push("delete"),
  };
  const projectDefault = buildProjectMenuEntries(baseProject);
  expect(labels(projectDefault)).toEqual([
    "New thread",
    "New worktree thread",
    "Copy path",
    "---",
    "Move project up",
    "Move project down",
    "---",
    "Always group by path",
    "---",
    "Project settings…",
    "Delete project…",
  ]);
  expect(actionEntries(projectDefault).find((entry) => entry.id === "project-move-up")?.disabled)
    .toBe(true);
  expect(actionEntries(projectDefault).find((entry) => entry.id === "project-move-down")?.disabled)
    .toBe(false);
  invoke(projectDefault, "project-new-thread");
  invoke(projectDefault, "project-new-worktree");
  invoke(projectDefault, "project-copy-path");
  invoke(projectDefault, "project-move-down");
  invoke(projectDefault, "project-group-by-path");
  invoke(projectDefault, "project-settings");
  invoke(projectDefault, "project-delete");
  expect(calls).toEqual([
    "new",
    "worktree",
    "copy-path",
    "down",
    "group:repository_path",
    "settings",
    "delete",
  ]);

  const projectPath = buildProjectMenuEntries({
    ...baseProject,
    groupingOverride: "repository_path",
  });
  expect(labels(projectPath)).toContain("Use default grouping");
  expect(labels(projectPath)).not.toContain("Always group by path");
  expect(actionEntries(projectPath).map((entry) => entry.id)).toContain(
    "project-use-default-grouping",
  );

  const projectSeparate = buildProjectMenuEntries({
    ...baseProject,
    groupingOverride: "separate",
  });
  expect(labels(projectSeparate)).toEqual([
    "New thread",
    "New worktree thread",
    "Copy path",
    "---",
    "Move project up",
    "Move project down",
    "---",
    "Always group by path",
    "Use default grouping",
    "---",
    "Project settings…",
    "Delete project…",
  ]);

  const alphaKey = projectIdentityKey("env-alpha", "proj-a-work");
  const betaKey = projectIdentityKey("env-beta", "proj-b-work");
  const groupCalls: string[] = [];
  const groupEntries = buildGroupMenuEntries({
    members: [
      { identityKey: alphaKey, environmentName: "Alpha", projectId: "proj-a-work" },
      { identityKey: betaKey, environmentName: "Beta", projectId: "proj-b-work" },
    ],
    hasOverride: true,
    repEnvironmentName: "Alpha",
    canMoveUp: true,
    canMoveDown: false,
    onNewThread: () => groupCalls.push("new"),
    onNewWorktreeThread: () => groupCalls.push("worktree"),
    onCopyPath: () => groupCalls.push("copy-path"),
    onMoveUp: () => groupCalls.push("up"),
    onMoveDown: () => groupCalls.push("down"),
    onKeepSeparate: (key) => groupCalls.push(`separate:${key}`),
    onUseDefaultGrouping: () => groupCalls.push("inherit"),
    onOpenSettings: () => groupCalls.push("settings"),
    onDelete: () => groupCalls.push("delete"),
  });
  expect(labels(groupEntries)).toEqual([
    "New thread",
    "New worktree thread",
    "Copy path",
    "---",
    "Move project up",
    "Move project down",
    "---",
    "Keep Alpha (proj-a) separate",
    "Keep Beta (proj-b) separate",
    "Use default grouping",
    "---",
    "Project settings (Alpha)…",
    "Delete Alpha project…",
  ]);
  expect(actionEntries(groupEntries).find((entry) => entry.id === "group-move-down")?.disabled)
    .toBe(true);
  expect(actionEntries(groupEntries).map((entry) => entry.id)).toContain(
    `group-keep-separate-${safeDomToken(betaKey)}`,
  );
  invoke(groupEntries, "group-new-thread");
  invoke(groupEntries, `group-keep-separate-${safeDomToken(betaKey)}`);
  invoke(groupEntries, "group-use-default-grouping");
  invoke(groupEntries, "group-settings");
  invoke(groupEntries, "group-delete");
  expect(groupCalls).toEqual([
    "new",
    `separate:${betaKey}`,
    "inherit",
    "settings",
    "delete",
  ]);

  const singleGroup = buildGroupMenuEntries({
    members: [{ identityKey: alphaKey, environmentName: "Alpha", projectId: "proj-a-work" }],
    hasOverride: false,
    repEnvironmentName: "Alpha",
    canMoveUp: false,
    canMoveDown: false,
    onNewThread: () => undefined,
    onNewWorktreeThread: () => undefined,
    onCopyPath: () => undefined,
    onMoveUp: () => undefined,
    onMoveDown: () => undefined,
    onKeepSeparate: () => undefined,
    onUseDefaultGrouping: () => undefined,
    onOpenSettings: () => undefined,
    onDelete: () => undefined,
  });
  expect(labels(singleGroup)).toContain("Keep separate");
  expect(labels(singleGroup)).toContain("Project settings…");
  expect(labels(singleGroup)).toContain("Delete project…");
  expect(labels(singleGroup)).not.toContain("Use default grouping");
});

test("header menu and context-menu open helper keep long-press selection behavior", () => {
  let resets = 0;
  const header = buildSidebarHeaderMenuEntries({
    onResetWidth: () => {
      resets += 1;
    },
  });
  expect(labels(header)).toEqual(["Reset sidebar width"]);
  expect(sidebarMenuTestID("reset-width")).toBe("sidebar-menu-reset-width");
  invoke(header, "reset-width");
  expect(resets).toBe(1);

  expect(resolveSidebarContextMenuOpen({ open: true, reason: "contextMenu" })).toBe(true);
  expect(
    resolveSidebarContextMenuOpen(
      { open: true, reason: "longPress" },
      { ignoreLongPress: true },
    ),
  ).toBe(false);
  expect(resolveSidebarContextMenuOpen({ open: true, reason: "longPress" })).toBe(true);
  expect(
    resolveSidebarContextMenuOpen(
      { open: false, reason: "cancel" },
      { ignoreLongPress: true },
    ),
  ).toBe(false);
});
