import { computed } from "nsh";
import type { Accessor } from "nsh";
import { ContextMenuItem, ContextMenuSeparator } from "nsh-shadcn";

import { safeDomToken, type SidebarProjectGroupingMode } from "./sidebarOrganization";

export type SidebarMenuEntry =
  | {
      kind: "action";
      id: string;
      label: string;
      disabled?: boolean;
      destructive?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator"; id: string };

export interface SidebarMenuItemsProps {
  entries: Accessor<readonly SidebarMenuEntry[]>;
}

export const SIDEBAR_MENU_POPUP_CLASS =
  "w-64 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md";

const SIDEBAR_MENU_ITEM_CLASS = "h-7 gap-1.5 rounded-sm px-2 py-1 text-xs";

const SIDEBAR_MENU_SEPARATOR_CLASS = "my-1";

export function sidebarMenuTestID(id: string): string {
  return `sidebar-menu-${id}`;
}

export function resolveSidebarContextMenuOpen(
  event: { open: boolean; reason: string },
  options?: { ignoreLongPress?: boolean },
): boolean {
  if (!event.open) return false;
  if (options?.ignoreLongPress === true && event.reason === "longPress") return false;
  return true;
}

export function SidebarMenuItems(props: SidebarMenuItemsProps) {
  const entries = computed(() => props.entries());
  return (
    <Each of={entries()} key={(entry) => entry.id}>
      {(entry) => {
        const action = computed(() => {
          const current = entry();
          return current.kind === "action" ? current : null;
        });
        return (
          <If
            when={action()}
            else={<ContextMenuSeparator class={SIDEBAR_MENU_SEPARATOR_CLASS} />}
          >
            {(item) => (
              <ContextMenuItem
                testID={sidebarMenuTestID(item().id)}
                accessibilityLabel={item().label}
                label={item().label}
                variant={item().destructive === true ? "destructive" : "default"}
                disabled={item().disabled === true}
                onSelect={() => item().onSelect()}
                class={SIDEBAR_MENU_ITEM_CLASS}
              />
            )}
          </If>
        );
      }}
    </Each>
  );
}

export interface SidebarThreadMenuInput {
  pinned: boolean;
  archived: boolean;
  settled: boolean;
  unread?: boolean;
  grouped?: boolean;
  canForkSideChat?: boolean;
  onToggleSettlement: () => void;
  snoozed: boolean;
  canSnooze: boolean;
  onEnterSelectionMode: () => void;
  onTogglePin: () => void;
  onMarkUnread?: () => void;
  onOpenGroup?: () => void;
  onRenameGroup?: () => void;
  onUngroup?: () => void;
  onUnsnooze: () => void;
  onOpenSnooze: (initialView: "presets" | "custom") => void;
  onFork: () => void;
  onForkSideChat?: () => void;
  onToggleArchive: () => void;
  onCopyThreadId: () => void;
}

export function buildThreadMenuEntries(input: SidebarThreadMenuInput): SidebarMenuEntry[] {
  const entries: SidebarMenuEntry[] = [
    {
      kind: "action",
      id: "thread-select",
      label: "Select",
      onSelect: input.onEnterSelectionMode,
    },
    { kind: "separator", id: "thread-sep-1" },
    {
      kind: "action",
      id: input.pinned ? "thread-unpin" : "thread-pin",
      label: input.pinned ? "Unpin" : "Pin",
      onSelect: input.onTogglePin,
    },
  ];
  if (!input.unread && input.onMarkUnread !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-mark-unread",
      label: "Mark as unread",
      onSelect: input.onMarkUnread,
    });
  }
  if (!input.archived) {
    entries.push({
      kind: "action",
      id: input.settled ? "thread-unsettle" : "thread-settle",
      label: input.settled ? "Un-settle thread" : "Settle thread",
      onSelect: input.onToggleSettlement,
    });
  }
  if (input.onOpenGroup !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-group",
      label: input.grouped ? "Move to group…" : "Group…",
      onSelect: input.onOpenGroup,
    });
  }
  if (input.grouped && input.onRenameGroup !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-group-edit",
      label: "Edit group…",
      onSelect: input.onRenameGroup,
    });
  }
  if (input.grouped && input.onUngroup !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-ungroup",
      label: "Ungroup",
      onSelect: input.onUngroup,
    });
  }
  if (input.snoozed) {
    entries.push(
      {
        kind: "action",
        id: "thread-unsnooze",
        label: "Unsnooze",
        onSelect: input.onUnsnooze,
      },
      {
        kind: "action",
        id: "thread-change-snooze",
        label: "Change snooze…",
        onSelect: () => input.onOpenSnooze("custom"),
      },
    );
  } else if (input.canSnooze) {
    entries.push(
      {
        kind: "action",
        id: "thread-snooze",
        label: "Snooze…",
        onSelect: () => input.onOpenSnooze("presets"),
      },
      {
        kind: "action",
        id: "thread-custom-snooze",
        label: "Custom snooze…",
        onSelect: () => input.onOpenSnooze("custom"),
      },
    );
  }
  entries.push({
    kind: "action",
    id: "thread-fork",
    label: "Fork",
    onSelect: input.onFork,
  });
  if (input.canForkSideChat !== false && input.onForkSideChat !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-fork-side-chat",
      label: "Fork as Side Chat",
      onSelect: input.onForkSideChat,
    });
  }
  entries.push(
    {
      kind: "action",
      id: input.archived ? "thread-restore" : "thread-archive",
      label: input.archived ? "Restore" : "Archive",
      onSelect: input.onToggleArchive,
    },
    {
      kind: "action",
      id: "thread-copy-id",
      label: "Copy Thread ID",
      onSelect: input.onCopyThreadId,
    },
  );
  return entries;
}

export interface SidebarTopicLeadMenuInput {
  pinned: boolean;
  archived: boolean;
  unread?: boolean;
  canForkSideChat?: boolean;
  onOpenOverview: () => void;
  onTogglePin: () => void;
  onMarkUnread?: () => void;
  onForkSideChat?: () => void;
  onToggleArchive: () => void;
  onCopyThreadId: () => void;
}

export function buildTopicLeadMenuEntries(
  input: SidebarTopicLeadMenuInput,
): SidebarMenuEntry[] {
  const entries: SidebarMenuEntry[] = [
    {
      kind: "action",
      id: "topic-open-overview",
      label: "Open Overview",
      onSelect: input.onOpenOverview,
    },
    { kind: "separator", id: "topic-sep-1" },
    {
      kind: "action",
      id: input.pinned ? "thread-unpin" : "thread-pin",
      label: input.pinned ? "Unpin" : "Pin",
      onSelect: input.onTogglePin,
    },
  ];
  if (!input.unread && input.onMarkUnread !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-mark-unread",
      label: "Mark as unread",
      onSelect: input.onMarkUnread,
    });
  }
  if (input.canForkSideChat !== false && input.onForkSideChat !== undefined) {
    entries.push({
      kind: "action",
      id: "thread-fork-side-chat",
      label: "Fork as Side Chat",
      onSelect: input.onForkSideChat,
    });
  }
  entries.push(
    {
      kind: "action",
      id: input.archived ? "topic-restore" : "topic-archive",
      label: input.archived ? "Restore Topic" : "Archive Topic",
      onSelect: input.onToggleArchive,
    },
    {
      kind: "action",
      id: "thread-copy-id",
      label: "Copy Thread ID",
      onSelect: input.onCopyThreadId,
    },
  );
  return entries;
}

export interface SidebarBulkMenuSummary {
  total: number;
  settleCount: number;
  unsettleCount: number;
  unpinnedCount: number;
  pinnedCount: number;
  snoozableCount: number;
  snoozedCount: number;
  forkableCount: number;
  archivableCount: number;
  restorableCount: number;
  deletableCount: number;
}

export interface SidebarBulkMenuInput {
  summary: SidebarBulkMenuSummary;
  visibleTotal: number;
  busy: boolean;
  onSettle: () => void;
  onUnsettle: () => void;
  onPin: () => void;
  onUnpin: () => void;
  onSnooze: () => void;
  onUnsnooze: () => void;
  onFork: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onCopyIds: () => void;
  onDelete: () => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
}

export function buildBulkMenuEntries(input: SidebarBulkMenuInput): SidebarMenuEntry[] {
  const entries: SidebarMenuEntry[] = [];
  const summary = input.summary;
  if (summary.unpinnedCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-pin",
      label: `Pin (${summary.unpinnedCount})`,
      disabled: input.busy,
      onSelect: input.onPin,
    });
  }
  if (summary.pinnedCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-unpin",
      label: `Unpin (${summary.pinnedCount})`,
      disabled: input.busy,
      onSelect: input.onUnpin,
    });
  }
  if (summary.settleCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-settle",
      label: `Settle (${summary.settleCount})`,
      disabled: input.busy,
      onSelect: input.onSettle,
    });
  }
  if (summary.unsettleCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-unsettle",
      label: `Un-settle (${summary.unsettleCount})`,
      disabled: input.busy,
      onSelect: input.onUnsettle,
    });
  }
  if (summary.snoozableCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-snooze",
      label: `Snooze (this device) (${summary.snoozableCount})…`,
      disabled: input.busy,
      onSelect: input.onSnooze,
    });
  }
  if (summary.snoozedCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-unsnooze",
      label: `Unsnooze (this device) (${summary.snoozedCount})`,
      disabled: input.busy,
      onSelect: input.onUnsnooze,
    });
  }
  entries.push({
    kind: "action",
    id: "bulk-fork",
    label: `Fork (${summary.forkableCount})`,
    disabled: input.busy,
    onSelect: input.onFork,
  });
  if (summary.archivableCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-archive",
      label: `Archive (${summary.archivableCount})`,
      disabled: input.busy,
      onSelect: input.onArchive,
    });
  }
  if (summary.restorableCount > 0) {
    entries.push({
      kind: "action",
      id: "bulk-restore",
      label: `Restore (${summary.restorableCount})`,
      disabled: input.busy,
      onSelect: input.onRestore,
    });
  }
  entries.push(
    {
      kind: "action",
      id: "bulk-copy-ids",
      label: `Copy Thread IDs (${summary.total})`,
      onSelect: input.onCopyIds,
    },
    { kind: "separator", id: "bulk-sep-1" },
    {
      kind: "action",
      id: "bulk-delete",
      label: `Delete (${summary.deletableCount})…`,
      disabled: input.busy,
      destructive: true,
      onSelect: input.onDelete,
    },
    { kind: "separator", id: "bulk-sep-2" },
    {
      kind: "action",
      id: "bulk-select-all",
      label: `Select all visible (${input.visibleTotal})`,
      disabled: input.visibleTotal === 0 || input.busy,
      onSelect: input.onSelectAll,
    },
    {
      kind: "action",
      id: "bulk-clear",
      label: "Clear selection",
      disabled: input.busy,
      onSelect: input.onClearSelection,
    },
  );
  return entries;
}

export interface SidebarProjectMenuInput {
  groupingOverride: SidebarProjectGroupingMode | undefined;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onNewThread: () => void;
  onCopyPath: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onSetGroupingOverride: (selection: SidebarProjectGroupingMode | "inherit") => void;
  onOpenSettings: () => void;
  onDelete: () => void;
}

export function buildProjectMenuEntries(input: SidebarProjectMenuInput): SidebarMenuEntry[] {
  const entries: SidebarMenuEntry[] = [
    {
      kind: "action",
      id: "project-new-thread",
      label: "New thread",
      onSelect: input.onNewThread,
    },
    {
      kind: "action",
      id: "project-copy-path",
      label: "Copy path",
      onSelect: input.onCopyPath,
    },
    { kind: "separator", id: "project-sep-1" },
    {
      kind: "action",
      id: "project-move-up",
      label: "Move project up",
      disabled: !input.canMoveUp,
      onSelect: input.onMoveUp,
    },
    {
      kind: "action",
      id: "project-move-down",
      label: "Move project down",
      disabled: !input.canMoveDown,
      onSelect: input.onMoveDown,
    },
    { kind: "separator", id: "project-sep-2" },
  ];
  if (input.groupingOverride === "repository_path") {
    entries.push({
      kind: "action",
      id: "project-use-default-grouping",
      label: "Use default grouping",
      onSelect: () => input.onSetGroupingOverride("inherit"),
    });
  } else {
    entries.push({
      kind: "action",
      id: "project-group-by-path",
      label: "Always group by path",
      onSelect: () => input.onSetGroupingOverride("repository_path"),
    });
    if (input.groupingOverride === "separate") {
      entries.push({
        kind: "action",
        id: "project-use-default-grouping",
        label: "Use default grouping",
        onSelect: () => input.onSetGroupingOverride("inherit"),
      });
    }
  }
  entries.push(
    { kind: "separator", id: "project-sep-3" },
    {
      kind: "action",
      id: "project-settings",
      label: "Project settings…",
      onSelect: input.onOpenSettings,
    },
    {
      kind: "action",
      id: "project-delete",
      label: "Delete project…",
      destructive: true,
      onSelect: input.onDelete,
    },
  );
  return entries;
}

export interface SidebarGroupMemberInput {
  identityKey: string;
  environmentName: string;
  projectId: string;
}

export interface SidebarGroupMenuInput {
  members: readonly SidebarGroupMemberInput[];
  hasOverride: boolean;
  repEnvironmentName: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onNewThread: () => void;
  onCopyPath: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onKeepSeparate: (identityKey: string) => void;
  onUseDefaultGrouping: () => void;
  onOpenSettings: () => void;
  onDelete: () => void;
}

export function buildGroupMenuEntries(input: SidebarGroupMenuInput): SidebarMenuEntry[] {
  const entries: SidebarMenuEntry[] = [
    {
      kind: "action",
      id: "group-new-thread",
      label: "New thread",
      onSelect: input.onNewThread,
    },
    {
      kind: "action",
      id: "group-copy-path",
      label: "Copy path",
      onSelect: input.onCopyPath,
    },
    { kind: "separator", id: "group-sep-1" },
    {
      kind: "action",
      id: "group-move-up",
      label: "Move project up",
      disabled: !input.canMoveUp,
      onSelect: input.onMoveUp,
    },
    {
      kind: "action",
      id: "group-move-down",
      label: "Move project down",
      disabled: !input.canMoveDown,
      onSelect: input.onMoveDown,
    },
    { kind: "separator", id: "group-sep-2" },
  ];
  if (input.members.length > 1) {
    for (const member of input.members) {
      entries.push({
        kind: "action",
        id: `group-keep-separate-${safeDomToken(member.identityKey)}`,
        label: `Keep ${member.environmentName} (${member.projectId.slice(0, 6)}) separate`,
        onSelect: () => input.onKeepSeparate(member.identityKey),
      });
    }
  } else {
    const rep = input.members[0];
    entries.push({
      kind: "action",
      id: "group-keep-separate",
      label: "Keep separate",
      onSelect: () => {
        if (rep !== undefined) input.onKeepSeparate(rep.identityKey);
      },
    });
  }
  if (input.hasOverride) {
    entries.push({
      kind: "action",
      id: "group-use-default-grouping",
      label: "Use default grouping",
      onSelect: input.onUseDefaultGrouping,
    });
  }
  const multiMember = input.members.length > 1;
  entries.push(
    { kind: "separator", id: "group-sep-3" },
    {
      kind: "action",
      id: "group-settings",
      label: multiMember
        ? `Project settings (${input.repEnvironmentName})…`
        : "Project settings…",
      onSelect: input.onOpenSettings,
    },
    {
      kind: "action",
      id: "group-delete",
      label: multiMember
        ? `Delete ${input.repEnvironmentName} project…`
        : "Delete project…",
      destructive: true,
      onSelect: input.onDelete,
    },
  );
  return entries;
}

export interface SidebarHeaderMenuInput {
  onResetWidth: () => void;
}

export function buildSidebarHeaderMenuEntries(
  input: SidebarHeaderMenuInput,
): SidebarMenuEntry[] {
  return [
    {
      kind: "action",
      id: "reset-width",
      label: "Reset sidebar width",
      onSelect: input.onResetWidth,
    },
  ];
}
