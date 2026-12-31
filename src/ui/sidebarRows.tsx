// Sidebar rows: the project and group header rows, the snoozed shelf row and the thread row,
// with the selection and snooze contexts the Sidebar hands each thread row.
//
// Sidebar renders these in its thread list from the rows sidebarListRows.ts builds.

import type { Accessor, ViewRef, PressEvent } from "nsh";
import {
  computed,
  effect,
  signal,
  Text,
  View,
} from "nsh";
import { ContextMenu } from "nsh/base";
import {
  Badge,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  toast,
} from "nsh-shadcn";
import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadShell,
  ThreadStatus,
  TopicId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { WorkspacePage } from "../runtime/navigationHistory";
import { resolveTopicBoundProjectId, resolveTopicProjectsIndicator } from "./topicUiLogic";
import type { SnoozeDialogInitialView } from "./CustomSnoozeDialog";
import { copyTextWithResult, writeTextToClipboard } from "./clipboard";
import { resolveChevronRotateDeg } from "./iconMotion";
import { HoverBaseButton, UiIcon, UiIconButton, HoverDropdownMenuTrigger, HoverView } from "./icons";
import { SwipeActionRow } from "./SwipeActionRow";
import { showThreadArchivedUndoToast } from "./threadArchiveToast";
import { ThreadActivityIndicator } from "./ThreadActivityIndicator";
import {
  describeError,
  dispatchChecked,
  canForkAsSideChat,
  isThreadUnreadEffective,
  type ThreadTreeRow,
} from "./logic";
import {
  resolveThreadGroupColorPreset,
  resolveThreadGroupIcon,
  type ThreadGroupDialogRequest,
} from "./ThreadGroupDialog";
import { SOFT_WARNING_BADGE_CLASS, UiErrorBanner, UiTooltip } from "./primitives";
import {
  isPinnedThread,
  safeDomToken,
  threadIdentityKey,
  type SidebarProjectGroupingMode,
} from "./sidebarOrganization";
import { cgearChamferStyle } from "./cgearTheme";
import { TopicStatusIndicator } from "./sidebarChrome";
import { resolveSidebarThreadPullRequest } from "./sidebarPullRequest";
import { resolveTopicLeadStatus, type SidebarListRow, type TopicLeadMeta } from "./sidebarListRows";
import { resolveTopicNeedsYouBadge, shouldShowTopicUnreadDot } from "./sidebarTopicRuntime";
import type {
  PressModifiersLike,
  SidebarVisibleThreadEntry,
  ThreadSelectionState,
} from "./sidebarSelection";
import {
  buildGroupMenuEntries,
  buildProjectMenuEntries,
  buildThreadMenuEntries,
  buildTopicLeadMenuEntries,
  resolveSidebarContextMenuOpen,
  SIDEBAR_MENU_POPUP_CLASS,
  SidebarMenuItems,
  type SidebarMenuEntry,
} from "./sidebarContextMenu";
import {
  canSnoozeLocal,
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
  type ThreadSnoozeRecord,
} from "./sidebarSnooze";
import type { SidebarProps } from "./Sidebar";

const DEFAULT_BRANCH_NAMES = new Set(["main", "master"]);
const UNIFIED_ROW_PADDING_LEFT_PX = 10;
const TOPIC_LEAD_PADDING_LEFT_PX = 6;
/** Center of the Topic Lead's `size-4` chevron (6px padding + 8px half-width -> viewport `x = 22px`). */
export const TOPIC_TREE_GUIDE_LEFT_PX = TOPIC_LEAD_PADDING_LEFT_PX + 8;
export const TOPIC_CHILD_PADDING_LEFT_PX = 28;
const THREAD_DEPTH_INDENT_PX = 14;

/** Pure typography emphasis for sidebar thread titles (no unread dot or rail). */
export function resolveSidebarThreadTitleClass(state: {
  readonly isTopicLead: boolean;
  readonly active: boolean;
  readonly unread: boolean;
}): string {
  if (state.isTopicLead || state.unread) {
    return "font-semibold text-sidebar-accent-foreground";
  }
  if (state.active) {
    return "font-medium text-sidebar-accent-foreground";
  }
  return "text-sidebar-foreground/75";
}

function formatRelativeShort(iso: string): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

function threadStatusBadge(
  status: ThreadStatus,
): { label: string; className: string } | null {
  switch (status) {
    case "running":
      return { label: "Running", className: "text-sky-600 dark:text-sky-400" };
    case "waiting_approval":
      return { label: "Approval", className: "text-amber-600 dark:text-amber-400" };
    case "error":
      return { label: "Failed", className: "text-red-600 dark:text-red-400" };
    case "interrupted":
      return { label: "Paused", className: "text-amber-600 dark:text-amber-400" };
    case "idle":
      return null;
  }
}

function visibleBranchLabel(thread: ThreadShell): string | null {
  const branch = thread.workspace?.branch?.trim();
  if (branch === undefined || branch === "") return null;
  if (thread.workspace?.mode === "worktree") return branch;
  if (DEFAULT_BRANCH_NAMES.has(branch)) return null;
  return branch;
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  return writeTextToClipboard(text);
}

export interface SidebarSnoozeContext {
  readonly nowMs: Accessor<number>;
  readonly recordForKey: (key: string) => ThreadSnoozeRecord | undefined;
  readonly isKeySnoozed: (key: string) => boolean;
  readonly snoozedKeys: Accessor<ReadonlySet<string>>;
  readonly wokeAtForKey: (key: string) => string | null;
  readonly onOpenSnooze: (
    entry: SidebarVisibleThreadEntry,
    initialView: SnoozeDialogInitialView,
    triggerRef?: ViewRef | null,
  ) => void;
  readonly onSnoozePreset: (
    entry: SidebarVisibleThreadEntry,
    snoozedUntil: string,
  ) => void;
  readonly onUnsnooze: (key: string) => void;
  readonly onOpenGroupDialog: (request: ThreadGroupDialogRequest) => void;
}

export interface SidebarSelectionContext {
  readonly selectionMode: Accessor<boolean>;
  readonly rangeMode: Accessor<boolean>;
  readonly selectionState: Accessor<ThreadSelectionState>;
  readonly bulkBusy: Accessor<boolean>;
  readonly activePage?: Accessor<WorkspacePage>;
  readonly vimActive?: Accessor<boolean>;
  readonly vimCursorKey?: Accessor<string | null>;
  readonly openSwipeRowKey?: Accessor<string | null>;
  readonly onOpenSwipeRowKeyChange?: (key: string | null) => void;
  readonly onThreadPress: (
    entry: SidebarVisibleThreadEntry,
    event?: PressEvent | { modifiers?: PressModifiersLike },
  ) => void;
  readonly onToggleSelect: (entry: SidebarVisibleThreadEntry) => void;
  readonly onLongPressSelect: (entry: SidebarVisibleThreadEntry) => void;
  readonly onEnterSelectionMode: (initialKey?: string) => void;
  readonly bulkMenuEntries: Accessor<readonly SidebarMenuEntry[]>;
  readonly onRecordUserInput: () => void;
}

interface SidebarProjectHeaderRowProps {
  row: Accessor<Extract<SidebarListRow, { kind: "project_header" }>>;
  onToggleCollapsed: () => void;
  onCreateThread: (projectId: ProjectId) => void;
  onOpenProjectSettings: (projectId: ProjectId) => void;
  onRequestDeleteProject: (project: ProjectShell, threadCount: number) => void;
  onMove: (direction: "up" | "down") => void;
  onSetGroupingOverride: (selection: SidebarProjectGroupingMode | "inherit") => void;
  onRecordUserInput: () => void;
}

export function SidebarProjectHeaderRow(props: SidebarProjectHeaderRowProps) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  effect(() => {
    props.row().key;
    hovered.set(false);
    menuOpen.set(false);
  });
  const collapsed = computed(() => props.row().collapsed);
  const project = computed(() => props.row().project);
  const pathHint = computed(() => props.row().pathHint);
  const showCollapsedCount = computed(
    () => collapsed() && !hovered() && props.row().rowCount > 0,
  );

  return (
    <View
      class="relative h-8 flex-row items-center rounded-lg transition hover:bg-sidebar-accent/60"
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => hovered.set(true)}
      onFocusOut={() => hovered.set(false)}
      onContextMenu={() => {
        if (menuOpen()) return;
        props.onRecordUserInput();
        menuOpen.set(true);
      }}
    >
      <ContextMenu
        open={menuOpen()}
        onOpenChange={(event) => {
          const open = resolveSidebarContextMenuOpen(event);
          if (open) props.onRecordUserInput();
          menuOpen.set(open);
        }}
        presentation="popover"
        popupClass={SIDEBAR_MENU_POPUP_CLASS}
        class="flex-1 min-w-0 flex-row"
        trigger={
          <HoverBaseButton
            onPress={props.onToggleCollapsed}
            accessibilityLabel={
              pathHint() !== null
                ? collapsed()
                  ? `Expand project ${project().title} (${pathHint()})`
                  : `Collapse project ${project().title} (${pathHint()})`
                : collapsed()
                  ? `Expand project ${project().title}`
                  : `Collapse project ${project().title}`
            }
            testID={`project-${project().id}`}
            class="flex-1 min-w-0 h-8 flex-row items-center justify-start gap-2 rounded-lg px-2.5 font-normal hover:bg-transparent active:opacity-80"
          >
            <UiIcon
              name={collapsed() ? "folder" : "folderOpen"}
              class="size-4 shrink-0 tint-muted-foreground"
            />
            <View
              class="flex-1 min-w-0 flex-row items-center gap-1.5"
              classList={{ "pr-14": hovered() }}
            >
              <Text class="min-w-0 shrink truncate text-sm font-medium text-sidebar-foreground/90">
                {project().title}
              </Text>
              <If when={pathHint() !== null}>
                <Text
                  class="shrink-0 truncate font-mono text-[10px] text-muted-foreground/75"
                  style={{ maxWidth: 92 }}
                >
                  {pathHint()!}
                </Text>
              </If>
            </View>
            <If when={showCollapsedCount()}>
              <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
                {String(props.row().rowCount)}
              </Text>
            </If>
            <View testID={`project-collapse-${project().id}`} class="shrink-0">
              <UiIcon
                name="chevronRight"
                rotateDeg={() => resolveChevronRotateDeg(!collapsed())}
                recycleKey={() => props.row().key}
                class="size-3 shrink-0 tint-muted-foreground"
              />
            </View>
          </HoverBaseButton>
        }
      >
        <SidebarMenuItems
          entries={() => {
            const p = project();
            const r = props.row();
            return buildProjectMenuEntries({
              groupingOverride: r.groupingOverride,
              canMoveUp: r.canMoveUp,
              canMoveDown: r.canMoveDown,
              onNewThread: () => props.onCreateThread(p.id),
              onCopyPath: () => {
                void copyTextToClipboard(p.workspaceRoot).then((ok) => {
                  if (ok) toast.success("Project path copied");
                  else toast.error("Failed to copy project path");
                });
              },
              onMoveUp: () => props.onMove("up"),
              onMoveDown: () => props.onMove("down"),
              onSetGroupingOverride: props.onSetGroupingOverride,
              onOpenSettings: () => props.onOpenProjectSettings(p.id),
              onDelete: () => props.onRequestDeleteProject(p, r.threadCount),
            });
          }}
        />
      </ContextMenu>

      <If when={props.row().projectSortOrder === "manual"}>
        <View class="shrink-0 flex-row items-center gap-0.5 pr-1">
          <UiIconButton
            icon="chevronUp"
            size="xs"
            disabled={!props.row().canMoveUp}
            accessibilityLabel={`Move project ${project().title} up`}
            onPress={() => props.onMove("up")}
            testID={`project-move-up-${project().id}`}
          />
          <UiIconButton
            icon="chevronDown"
            size="xs"
            disabled={!props.row().canMoveDown}
            accessibilityLabel={`Move project ${project().title} down`}
            onPress={() => props.onMove("down")}
            testID={`project-move-down-${project().id}`}
          />
        </View>
      </If>

      <View
        class="absolute inset-y-0 flex-row items-center gap-0.5 transition-opacity"
        classList={{
          "opacity-100": hovered(),
          "opacity-0": !hovered(),
        }}
        style={{
          right: props.row().projectSortOrder === "manual" ? 84 : 28,
          pointerEvents: hovered() ? "auto" : "none",
        }}
      >
        <UiIconButton
          icon="plus"
          size="xs"
          accessibilityLabel={`New thread in ${project().title}`}
          onPress={() => props.onCreateThread(project().id)}
          testID={`new-thread-${project().id}`}
        />
      </View>
    </View>
  );
}

interface SidebarGroupHeaderRowProps {
  row: Accessor<Extract<SidebarListRow, { kind: "group_header" }>>;
  threadsByEnv: Accessor<ReadonlyMap<EnvironmentId, readonly ThreadShell[]>>;
  onToggleCollapsed: () => void;
  onCreateThread: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => void;
  onOpenProjectSettings: (environmentId: EnvironmentId, projectId: ProjectId) => void;
  onRequestDeleteProject: (
    environmentId: EnvironmentId,
    project: ProjectShell,
    threadCount: number,
  ) => void;
  onMove: (direction: "up" | "down") => void;
  onSetGroupingOverride: (
    overrideKey: string,
    selection: SidebarProjectGroupingMode | "inherit",
  ) => void;
  onRecordUserInput: () => void;
}

export function SidebarGroupHeaderRow(props: SidebarGroupHeaderRowProps) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  effect(() => {
    props.row().key;
    hovered.set(false);
    menuOpen.set(false);
  });
  const group = computed(() => props.row().group);
  const collapsed = computed(() => props.row().collapsed);
  const showCollapsedCount = computed(
    () => collapsed() && !hovered() && props.row().rowCount > 0,
  );
  const singleEnvBadge = computed(() => props.row().singleEnvBadge);

  return (
    <View
      testID={`project-group-wrapper-${group().domId}`}
      class="relative h-8 flex-row items-center rounded-lg transition hover:bg-sidebar-accent/60"
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => hovered.set(true)}
      onFocusOut={() => hovered.set(false)}
      onContextMenu={() => {
        if (menuOpen()) return;
        props.onRecordUserInput();
        menuOpen.set(true);
      }}
    >
      <ContextMenu
        open={menuOpen()}
        onOpenChange={(event) => {
          const open = resolveSidebarContextMenuOpen(event);
          if (open) props.onRecordUserInput();
          menuOpen.set(open);
        }}
        presentation="popover"
        popupClass={SIDEBAR_MENU_POPUP_CLASS}
        class="flex-1 min-w-0 flex-row"
        trigger={
          <HoverBaseButton
            onPress={props.onToggleCollapsed}
            accessibilityLabel={
              group().pathHint !== null
                ? collapsed()
                  ? `Expand project group ${group().displayName} (${group().pathHint})`
                  : `Collapse project group ${group().displayName} (${group().pathHint})`
                : collapsed()
                  ? `Expand project group ${group().displayName}`
                  : `Collapse project group ${group().displayName}`
            }
            testID={`project-group-${group().domId}`}
            class="flex-1 min-w-0 h-8 flex-row items-center justify-start gap-2 rounded-lg px-2.5 font-normal hover:bg-transparent active:opacity-80"
          >
            <UiIcon
              name={collapsed() ? "folder" : "folderOpen"}
              class="size-4 shrink-0 tint-muted-foreground"
            />
            <View
              class="flex-1 min-w-0 flex-row items-center gap-1.5"
              classList={{ "pr-14": hovered() }}
            >
              <Text class="min-w-0 shrink truncate text-sm font-medium text-sidebar-foreground/90">
                {group().displayName}
              </Text>
              <If when={group().pathHint !== null}>
                <Text
                  class="shrink-0 truncate font-mono text-[10px] text-muted-foreground/75"
                  style={{ maxWidth: 88 }}
                >
                  {group().pathHint!}
                </Text>
              </If>
              <If when={group().members.length > 1}>
                <Text
                  testID={`project-group-count-${group().domId}`}
                  class="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground/70"
                >
                  {String(group().members.length)}
                </Text>
              </If>
              <If when={singleEnvBadge() !== null && !hovered()}>
                <Text
                  class="shrink-0 truncate text-[10px] text-muted-foreground/70"
                  style={{ maxWidth: 64 }}
                >
                  {singleEnvBadge()!}
                </Text>
              </If>
            </View>
            <If when={showCollapsedCount()}>
              <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
                {String(props.row().rowCount)}
              </Text>
            </If>
            <View class="shrink-0">
              <UiIcon
                name="chevronRight"
                rotateDeg={() => resolveChevronRotateDeg(!collapsed())}
                recycleKey={() => props.row().key}
                class="size-3 shrink-0 tint-muted-foreground"
              />
            </View>
          </HoverBaseButton>
        }
      >
        <SidebarMenuItems
          entries={() => {
            const g = group();
            const r = props.row();
            const rep = g.representative;
            const repThreadCount = (props.threadsByEnv().get(rep.environmentId) ?? []).filter(
              (t) => t.projectId === rep.project.id,
            ).length;
            return buildGroupMenuEntries({
              members: g.members.map((member) => ({
                identityKey: member.identityKey,
                environmentName: member.environmentName,
                projectId: member.project.id,
              })),
              hasOverride: g.hasOverride,
              repEnvironmentName: rep.environmentName,
              canMoveUp: r.canMoveUp,
              canMoveDown: r.canMoveDown,
              onNewThread: () =>
                props.onCreateThread(rep.environmentId, rep.project.id),
              onCopyPath: () => {
                void copyTextToClipboard(rep.project.workspaceRoot).then((ok) => {
                  if (ok) toast.success("Project path copied");
                  else toast.error("Failed to copy project path");
                });
              },
              onMoveUp: () => props.onMove("up"),
              onMoveDown: () => props.onMove("down"),
              onKeepSeparate: (identityKey) =>
                props.onSetGroupingOverride(identityKey, "separate"),
              onUseDefaultGrouping: () => {
                for (const member of g.members) {
                  props.onSetGroupingOverride(member.identityKey, "inherit");
                }
              },
              onOpenSettings: () =>
                props.onOpenProjectSettings(rep.environmentId, rep.project.id),
              onDelete: () =>
                props.onRequestDeleteProject(
                  rep.environmentId,
                  rep.project,
                  g.members.length > 1 ? repThreadCount : r.totalThreadCount,
                ),
            });
          }}
        />
      </ContextMenu>

      <If when={props.row().projectSortOrder === "manual"}>
        <View class="shrink-0 flex-row items-center gap-0.5 pr-1">
          <UiIconButton
            icon="chevronUp"
            size="xs"
            disabled={!props.row().canMoveUp}
            accessibilityLabel={`Move project group ${group().displayName} up`}
            onPress={() => props.onMove("up")}
            testID={`project-group-move-up-${group().domId}`}
          />
          <UiIconButton
            icon="chevronDown"
            size="xs"
            disabled={!props.row().canMoveDown}
            accessibilityLabel={`Move project group ${group().displayName} down`}
            onPress={() => props.onMove("down")}
            testID={`project-group-move-down-${group().domId}`}
          />
        </View>
      </If>

      <View
        class="absolute inset-y-0 flex-row items-center gap-0.5 transition-opacity"
        classList={{
          "opacity-100": hovered(),
          "opacity-0": !hovered(),
        }}
        style={{
          right: props.row().projectSortOrder === "manual" ? 84 : 28,
          pointerEvents: hovered() ? "auto" : "none",
        }}
      >
        <UiIconButton
          icon="plus"
          size="xs"
          accessibilityLabel={`New thread in ${group().displayName}`}
          onPress={() =>
            props.onCreateThread(
              group().representative.environmentId,
              group().representative.project.id,
            )
          }
          testID={`project-group-new-thread-${group().domId}`}
        />
      </View>
    </View>
  );
}

interface SidebarSnoozedShelfRowProps {
  row: Accessor<Extract<SidebarListRow, { kind: "snoozed_shelf_thread" }>>;
  selectionState: Accessor<ThreadSelectionState>;
  selectionMode: Accessor<boolean>;
  vimActive?: Accessor<boolean>;
  vimCursorKey?: Accessor<string | null>;
  resolveSnoozeRecord: (key: string) => ThreadSnoozeRecord | undefined;
  snoozeNowMs: Accessor<number>;
  onToggleSelect: (entry: SidebarVisibleThreadEntry) => void;
  onPress: (entry: SidebarVisibleThreadEntry, event?: PressEvent) => void;
  onOpenSnooze: (entry: SidebarVisibleThreadEntry, triggerRef?: ViewRef | null) => void;
  onUnsnooze: (key: string) => void;
}

export function SidebarSnoozedShelfRow(props: SidebarSnoozedShelfRowProps) {
  let editRef: ViewRef | null = null;
  const item = computed(() => props.row().entry);
  const wakeText = computed(() => {
    const rec = props.resolveSnoozeRecord(item().key);
    return rec !== undefined
      ? snoozeWakeLabel(rec.snoozedUntil, props.snoozeNowMs())
      : "";
  });
  const selected = computed(() => props.selectionState().selectedKeys.has(item().key));
  const vimFocused = computed(
    () => (props.vimActive?.() ?? false) && props.vimCursorKey?.() === item().key,
  );
  const inSelection = computed(() => props.selectionMode());
  return (
    <View
      testID={`snoozed-row-${item().domId}`}
      class="h-9 flex-row items-center gap-1.5 rounded-lg pl-2 pr-1.5 transition hover:bg-sidebar-accent/60"
      classList={{
        "bg-primary/12 ring-1 ring-inset ring-primary/50": selected(),
        "bg-primary/8 ring-1 ring-inset ring-primary/60": !selected() && vimFocused(),
      }}
    >
      <If when={inSelection()}>
        <HoverBaseButton
          testID={`thread-select-${item().domId}`}
          accessibilityLabel={
            selected()
              ? `Deselect snoozed thread ${item().thread.title}`
              : `Select snoozed thread ${item().thread.title}`
          }
          accessibilityState={{ checked: selected() }}
          onPress={() => props.onToggleSelect(item())}
          class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent/70"
        >
          <View
            class="size-4 items-center justify-center rounded border"
            classList={{
              "border-primary bg-primary": selected(),
              "border-muted-foreground/50 bg-background/60": !selected(),
            }}
          >
            <If when={selected()}>
              <UiIcon name="check" class="size-2.5 shrink-0 tint-primary-foreground" />
            </If>
          </View>
        </HoverBaseButton>
      </If>
      <View
        role="button"
        onPress={(event) => props.onPress(item(), event)}
        accessibilityLabel={`Open snoozed thread ${item().thread.title}`}
        testID={`snoozed-open-${item().domId}`}
        class="flex-1 min-w-0 h-8 justify-center rounded-md focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Text class="truncate text-xs text-muted-foreground">
          {item().thread.title}
        </Text>
        <If when={props.row().showEnvironmentLabel}>
          <Text class="truncate text-[10px] text-muted-foreground/70">
            {item().environmentName}
          </Text>
        </If>
      </View>
      <Text
        testID={`snoozed-wake-${item().domId}`}
        class="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground"
      >
        {wakeText()}
      </Text>
      <UiIconButton
        ref={(el) => {
          editRef = el;
        }}
        icon="clock"
        size="xs"
        accessibilityLabel={`Change snooze time for ${item().thread.title}`}
        onPress={() => props.onOpenSnooze(item(), editRef)}
        testID={`snooze-edit-${item().domId}`}
      />
      <UiIconButton
        icon="rotateCcw"
        size="xs"
        accessibilityLabel={`Unsnooze ${item().thread.title} on this device`}
        onPress={() => props.onUnsnooze(item().key)}
        testID={`unsnooze-thread-${item().domId}`}
      />
    </View>
  );
}

interface ThreadRowProps {
  registry: ClientRegistry;
  environmentId: Accessor<EnvironmentId>;
  environmentName: Accessor<string>;
  environmentLabel?: Accessor<string | undefined>;
  projectLabel?: Accessor<string | undefined>;
  inset?: Accessor<"folder" | "unified" | "topic">;
  scopeKey: Accessor<string>;
  row: Accessor<ThreadTreeRow>;
  runningSubagentCount: Accessor<number>;
  topicLead?: Accessor<TopicLeadMeta | undefined>;
  topicElapsedNowMs?: Accessor<number>;
  collapsed?: Accessor<boolean>;
  onToggleCollapse?: () => void;
  onOpenTopicOverview?: (environmentId: EnvironmentId, topicId: TopicId) => void;
  onOpenPage?: (page: WorkspacePage) => void;
  selection: SidebarSelectionContext;
  snooze: SidebarSnoozeContext;
  onOpenSideChat?: SidebarProps["onOpenSideChat"];
}

export function ThreadRow(props: ThreadRowProps) {
  const busy = signal(false);
  const hovered = signal(false);
  const menuOpen = signal(false);
  const snoozeMenuOpen = signal(false);
  const snoozePresets = signal<readonly SnoozePreset[]>([]);
  const rowError = signal<string | null>(null);
  let snoozeButtonRef: ViewRef | null = null;
  const showQuickActions = computed(() => hovered() || snoozeMenuOpen());
  const thread = computed(() => props.row().thread);
  const topicLead = computed(() => props.topicLead?.());
  const isTopicLead = computed(() => topicLead() !== undefined);
  const depth = computed(() => props.row().depth);
  const childCount = computed(() => props.row().childCount);
  const hasChildren = computed(
    () => childCount() > 0 && props.onToggleCollapse !== undefined,
  );
  const isCollapsed = computed(() => props.collapsed?.() ?? false);
  const displayTitle = computed(() => topicLead()?.topic.title ?? thread().title);
  const projectBadge = computed(() =>
    isTopicLead() ? null : (props.projectLabel?.() ?? null),
  );
  const environmentLabel = computed(() =>
    isTopicLead() ? null : (props.environmentLabel?.() ?? null),
  );
  const isUnifiedInset = computed(() => props.inset?.() === "unified");
  const isTopicInset = computed(() => props.inset?.() === "topic");
  const isFlatInset = computed(() => isUnifiedInset() || isTopicInset());
  const inSelectionMode = computed(
    () => props.selection.selectionMode() && !isTopicLead(),
  );
  const depthIndentPx = computed(() => Math.min(depth(), 4) * THREAD_DEPTH_INDENT_PX);
  const rowPaddingLeft = computed(() => {
    if (inSelectionMode()) return 8 + depthIndentPx();
    if (isTopicInset()) {
      if (depth() === 0) return TOPIC_LEAD_PADDING_LEFT_PX;
      return TOPIC_CHILD_PADDING_LEFT_PX + (Math.min(depth(), 4) - 1) * THREAD_DEPTH_INDENT_PX;
    }
    if (isUnifiedInset()) return UNIFIED_ROW_PADDING_LEFT_PX + depthIndentPx();
    return depth() === 0 ? 32 : 30 + depthIndentPx();
  });
  const threadKey = computed(() => threadIdentityKey(props.environmentId(), thread().id));
  const threadDomId = computed(() => safeDomToken(threadKey()));
  effect(() => {
    threadKey();
    busy.set(false);
    hovered.set(false);
    menuOpen.set(false);
    snoozeMenuOpen.set(false);
    snoozePresets.set([]);
    rowError.set(null);
  });
  const selectionEntry = computed<SidebarVisibleThreadEntry>(() => ({
    key: threadKey(),
    domId: threadDomId(),
    environmentId: props.environmentId(),
    environmentName: props.environmentName(),
    projectId: thread().projectId,
    scopeKey: props.scopeKey(),
    thread: thread(),
  }));
  const selected = computed(
    () => !isTopicLead() && props.selection.selectionState().selectedKeys.has(threadKey()),
  );
  const vimFocused = computed(
    () => (props.selection.vimActive?.() ?? false) && props.selection.vimCursorKey?.() === threadKey(),
  );
  const isAnchor = computed(() => props.selection.selectionState().anchorKey === threadKey());
  const rowBusy = computed(() => busy() || props.selection.bulkBusy());
  const canOperate = computed(() => {
    const envId = props.environmentId();
    const entry = props.registry
      .allEnvironmentEntries()
      .find((item) => item.environmentId === envId);
    if (entry === undefined) return false;
    if (entry.store.connectionState() !== "connected") return false;
    const scopes = entry.store.sessionScopes();
    return scopes.length === 0 || scopes.includes("orchestration:operate");
  });
  const isSnoozed = computed(() => !isTopicLead() && props.snooze.isKeySnoozed(threadKey()));
  const snoozeRecord = computed(() => props.snooze.recordForKey(threadKey()));
  const snoozeLabel = computed(() => {
    const rec = snoozeRecord();
    if (!isSnoozed() || rec === undefined) return null;
    return snoozeWakeLabel(rec.snoozedUntil, props.snooze.nowMs());
  });
  const canSnooze = computed(() => !isTopicLead() && canSnoozeLocal(thread()));
  const wokeAt = computed(() => (isTopicLead() ? null : props.snooze.wokeAtForKey(threadKey())));
  const active = computed(
    () =>
      props.registry.activeEnvironmentId() === props.environmentId() &&
      props.registry.activeThreadId() === thread().id &&
      (!isTopicLead() || (props.selection.activePage?.() ?? "chat") === "chat"),
  );
  const archived = computed(() => {
    const meta = topicLead();
    if (meta !== undefined) {
      return meta.topic.status === "archived" || Boolean(meta.topic.archivedAt);
    }
    return thread().archivedAt !== null;
  });
  const pinned = computed(() => isPinnedThread(thread()));
  const unread = computed(() =>
    isThreadUnreadEffective(
      thread(),
      props.registry.activeEnvironmentId() === props.environmentId() &&
        props.registry.activeThreadId() === thread().id,
    ),
  );
  const groupPreset = computed(() => {
    if (isTopicLead()) return null;
    const group = thread().group;
    return group !== undefined ? resolveThreadGroupColorPreset(group.color) : null;
  });
  const groupIcon = computed(() => resolveThreadGroupIcon(thread().group?.icon));
  const forkSideChatAllowed = computed(
    () => canForkAsSideChat(thread()),
  );
  const pullRequest = computed(() =>
    isTopicLead()
      ? null
      : resolveSidebarThreadPullRequest(
          thread(),
          props.registry.getThreadPullRequest(props.environmentId(), thread().id),
        ),
  );
  const statusBadge = computed(() => threadStatusBadge(thread().status));
  const branchLabel = computed(() =>
    isTopicLead() ? null : visibleBranchLabel(thread()),
  );
  const subagentCount = computed(() =>
    isTopicLead() ? 0 : props.runningSubagentCount(),
  );
  const hasSubtitle = computed(
    () =>
      projectBadge() !== null ||
      branchLabel() !== null ||
      subagentCount() > 0 ||
      environmentLabel() !== null,
  );

  const openTopicOverview = () => {
    const meta = topicLead();
    if (meta === undefined) return;
    if (props.onOpenTopicOverview !== undefined) {
      props.onOpenTopicOverview(meta.environmentId, meta.topic.id);
      return;
    }
    props.registry.navigate({
      page: "chat",
      environmentId: meta.environmentId,
      projectId: resolveTopicBoundProjectId(meta.topic),
      threadId: meta.topic.leadThreadId,
    });
    props.onOpenPage?.("chat");
  };

  const onRowPress = (event?: PressEvent) => {
    const meta = topicLead();
    if (meta !== undefined) {
      props.selection.onRecordUserInput();
      props.registry.navigate({
        page: "chat",
        environmentId: meta.environmentId,
        projectId: resolveTopicBoundProjectId(meta.topic),
        threadId: meta.topic.leadThreadId,
      });
      props.onOpenPage?.("chat");
      return;
    }
    props.selection.onThreadPress(selectionEntry(), event);
  };

  const togglePin = async () => {
    if (busy()) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    const nextPinned = !pinned();
    busy.set(true);
    rowError.set(null);
    try {
      const receipt = await props.registry.togglePinThread(envId, id, nextPinned);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the pin update.");
      }
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const forkThread = async (sideChat = false) => {
    if (busy()) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    busy.set(true);
    rowError.set(null);
    try {
      if (sideChat && props.onOpenSideChat !== undefined) {
        const newThreadId = crypto.randomUUID();
        await dispatchChecked(props.registry, envId, {
          type: "threadFork",
          sourceThreadId: id,
          newThreadId,
          title: "Side chat",
          sideChat: true,
        });
        props.onOpenSideChat({
          environmentId: envId,
          parentThreadId: id,
          threadId: newThreadId,
        });
        return;
      }
      await props.registry.forkThread(
        envId,
        id,
        sideChat ? { sideChat: true } : undefined,
      );
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const markUnread = async () => {
    if (busy()) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    busy.set(true);
    rowError.set(null);
    try {
      const receipt = await props.registry.markThreadUnread(envId, id);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected marking the thread unread.");
      }
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const ungroupThread = async () => {
    const currentGroup = thread().group;
    if (busy() || currentGroup === undefined) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    busy.set(true);
    rowError.set(null);
    try {
      const receipt = await props.registry.setThreadGroup(envId, id, null, currentGroup.id);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected removing the thread group.");
      }
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const toggleSettlement = async () => {
    if (busy() || archived()) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    const settling = thread().settledOverride !== "settled";
    busy.set(true);
    rowError.set(null);
    try {
      await dispatchChecked(props.registry, envId, {
        type: settling ? "threadSettle" : "threadUnsettle",
        threadId: id,
      });
      if (settling && key === threadKey() && isSnoozed()) props.snooze.onUnsnooze(key);
    } catch (error) {
      if (key === threadKey()) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const topicAutomationPaused = computed(() => topicLead()?.topic.automationPaused === true);
  const topicLeadStatusKind = computed(() => {
    const meta = topicLead();
    return meta !== undefined ? resolveTopicLeadStatus(meta).kind : null;
  });

  const toggleTopicAutomationPaused = async () => {
    const meta = topicLead();
    if (meta === undefined || rowBusy()) return;
    const envId = meta.environmentId;
    const key = threadKey();
    const nextPaused = !meta.topic.automationPaused;
    busy.set(true);
    rowError.set(null);
    try {
      await dispatchChecked(props.registry, envId, {
        type: "topicUpdate",
        topicId: meta.topic.id,
        expectedRevision: meta.topic.revision,
        automationPaused: nextPaused,
      });
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const toggleArchive = async () => {
    if (busy()) return;
    const envId = props.environmentId();
    const id = thread().id;
    const key = threadKey();
    const meta = topicLead();
    busy.set(true);
    rowError.set(null);
    try {
      if (meta !== undefined) {
        const topicArchived =
          meta.topic.status === "archived" || Boolean(meta.topic.archivedAt);
        if (topicArchived) {
          await dispatchChecked(props.registry, envId, {
            type: "topicUpdate",
            topicId: meta.topic.id,
            expectedRevision: meta.topic.revision,
            status: "active",
          });
        } else {
          await dispatchChecked(props.registry, envId, {
            type: "topicArchive",
            topicId: meta.topic.id,
          });
        }
        return;
      }
      const isArchived = thread().archivedAt !== null;
      const title = thread().title;
      if (isArchived) {
        await dispatchChecked(props.registry, envId, {
          type: "threadUnarchive",
          threadId: id,
        });
      } else {
        await dispatchChecked(props.registry, envId, {
          type: "threadArchive",
          threadId: id,
        });
        showThreadArchivedUndoToast({
          registry: props.registry,
          environmentId: envId,
          threadId: id,
          title,
        });
      }
    } catch (error) {
      if (threadKey() === key) rowError.set(describeError(error));
    } finally {
      if (threadKey() === key) busy.set(false);
    }
  };

  const copyThreadId = async () => {
    const key = threadKey();
    const result = await copyTextWithResult(thread().id);
    if (result.ok) {
      toast.success("Thread ID copied");
    } else {
      if (threadKey() === key) rowError.set(result.error);
      toast.error(`Failed to copy thread ID: ${result.error}`);
    }
  };

  const threadMenuEntries = () => {
    const meta = topicLead();
    if (meta !== undefined) {
      return buildTopicLeadMenuEntries({
        pinned: pinned(),
        archived: archived(),
        unread: unread(),
        canForkSideChat: forkSideChatAllowed() && !archived(),
        onOpenOverview: openTopicOverview,
        onTogglePin: () => void togglePin(),
        onMarkUnread: () => void markUnread(),
        onForkSideChat: () => void forkThread(true),
        onToggleArchive: () => void toggleArchive(),
        onCopyThreadId: () => void copyThreadId(),
      });
    }
    const state = props.selection.selectionState();
    if (state.selectedKeys.size > 0 && state.selectedKeys.has(threadKey())) {
      return props.selection.bulkMenuEntries();
    }
    const envId = props.environmentId();
    return buildThreadMenuEntries({
      pinned: pinned(),
      archived: archived(),
      settled: thread().settledOverride === "settled",
      unread: unread(),
      grouped: thread().group !== undefined,
      canForkSideChat: forkSideChatAllowed(),
      onToggleSettlement: () => void toggleSettlement(),
      snoozed: isSnoozed(),
      canSnooze: canSnooze(),
      onEnterSelectionMode: () => props.selection.onEnterSelectionMode(threadKey()),
      onTogglePin: () => void togglePin(),
      onMarkUnread: () => void markUnread(),
      onOpenGroup: () =>
        props.snooze.onOpenGroupDialog({
          kind: "add",
          threads: [{ environmentId: envId, thread: thread() }],
        }),
      onRenameGroup: () => {
        const group = thread().group;
        if (group === undefined) return;
        props.snooze.onOpenGroupDialog({
          kind: "rename",
          group,
          threads: [{ environmentId: envId, thread: thread() }],
        });
      },
      onUngroup: () => void ungroupThread(),
      onUnsnooze: () => props.snooze.onUnsnooze(threadKey()),
      onOpenSnooze: (initialView) =>
        props.snooze.onOpenSnooze(selectionEntry(), initialView, snoozeButtonRef),
      onFork: () => void forkThread(false),
      onForkSideChat: () => void forkThread(true),
      onToggleArchive: () => void toggleArchive(),
      onCopyThreadId: () => void copyThreadId(),
    });
  };

  const RowBody = () => (
      <View
        class="relative rounded-lg flex-row items-center gap-1.5 transition"
        classList={{
          "h-9": !hasSubtitle(),
          "min-h-[42px] py-1.5": hasSubtitle(),
          "pr-2.5": !isFlatInset() || inSelectionMode(),
          "pr-0.5": isFlatInset() && !inSelectionMode(),
          "bg-primary/12 ring-1 ring-inset ring-primary/50 text-sidebar-accent-foreground":
            selected(),
          "ring-2 ring-primary":
            selected() && isAnchor() && props.selection.rangeMode(),
          "ring-1 ring-inset ring-primary/60 bg-primary/8":
            !selected() && vimFocused(),
          "bg-sidebar-accent text-sidebar-accent-foreground": !selected() && active(),
          "hover:bg-sidebar-accent/60": !selected() && !active() && !vimFocused(),
        }}
        style={{ paddingLeft: rowPaddingLeft() }}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onFocusIn={() => hovered.set(true)}
        onFocusOut={() => hovered.set(false)}
        onContextMenu={() => {
          if (menuOpen()) return;
          props.selection.onRecordUserInput();
          menuOpen.set(true);
        }}
      >
        <If when={isTopicInset() && depth() >= 1 && !inSelectionMode()}>
          <View
            testID={`topic-tree-guide-${thread().id}`}
            importantForAccessibility="no"
            class="absolute inset-y-0 w-px bg-border/45"
            style={{ left: TOPIC_TREE_GUIDE_LEFT_PX, pointerEvents: "none" }}
          />
        </If>

        <If when={inSelectionMode()}>
          <HoverBaseButton
            testID={`thread-select-${threadDomId()}`}
            accessibilityLabel={
              selected()
                ? `Deselect thread ${displayTitle()}`
                : `Select thread ${displayTitle()}`
            }
            accessibilityState={{ checked: selected() }}
            disabled={props.selection.bulkBusy()}
            onPress={() => props.selection.onToggleSelect(selectionEntry())}
            class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent/70 disabled:opacity-35"
          >
            <View
              class="size-4 items-center justify-center rounded border"
              classList={{
                "border-primary bg-primary": selected(),
                "border-muted-foreground/50 bg-background/60": !selected(),
              }}
            >
              <If when={selected()}>
                <UiIcon name="check" class="size-2.5 shrink-0 tint-primary-foreground" />
              </If>
            </View>
          </HoverBaseButton>
        </If>

        <If when={hasChildren()}>
          <HoverView
            role="button"
            focusable
            testID={`thread-toggle-${thread().id}`}
            accessibilityLabel={
              isCollapsed()
                ? `Expand ${displayTitle()} (${childCount()})`
                : `Collapse ${displayTitle()} (${childCount()})`
            }
            accessibilityState={{ expanded: !isCollapsed() }}
            onPress={() => props.onToggleCollapse?.()}
            class="size-4 shrink-0 items-center justify-center rounded hover:bg-sidebar-accent/80 focus-visible:ring-1 focus-visible:ring-ring"
          >
            <UiIcon
              name="chevronRight"
              rotateDeg={() => resolveChevronRotateDeg(!isCollapsed())}
              recycleKey={() => `${threadKey()}:toggle`}
              class="size-3 shrink-0 tint-muted-foreground"
            />
          </HoverView>
        </If>
        <If when={!hasChildren() && isTopicInset() && depth() === 0}>
          <View class="size-4 shrink-0" />
        </If>

        <ContextMenu
          open={menuOpen()}
          onOpenChange={(event) => {
            const open = resolveSidebarContextMenuOpen(event, { ignoreLongPress: true });
            if (open) props.selection.onRecordUserInput();
            menuOpen.set(open);
          }}
          presentation="popover"
          popupClass={SIDEBAR_MENU_POPUP_CLASS}
          class="flex-1 min-w-0 flex-row"
          disabled={selected() && props.selection.bulkMenuEntries().length === 0}
          trigger={
            <View
              role="button"
              onLongPress={() => {
                if (!isTopicLead()) props.selection.onLongPressSelect(selectionEntry());
              }}
              onPress={onRowPress}
              accessibilityLabel={
                inSelectionMode()
                  ? selected()
                    ? `Deselect thread ${displayTitle()}`
                    : `Select thread ${displayTitle()}`
                  : `${isTopicLead() ? "Open topic" : "Open thread"} ${displayTitle()}${unread() ? ", unread" : ""}`
              }
              accessibilityState={{ selected: active() || selected() }}
              testID={topicLead() ? `sidebar-topic-${topicLead()!.topic.id}` : `thread-${thread().id}`}
              class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-lg active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              classList={{
                "h-9": !hasSubtitle(),
                "min-h-[30px]": hasSubtitle(),
              }}
            >
              <View
                class="flex-1 min-w-0 flex-col justify-center"
                classList={{ "gap-0.5": hasSubtitle() }}
              >
                <View class="flex-row items-center gap-1.5 min-w-0">
                  <Text
                    class={`min-w-0 truncate text-[13px] ${
                      isTopicLead() ? "shrink" : "flex-1"
                    } ${resolveSidebarThreadTitleClass({
                      isTopicLead: isTopicLead(),
                      active: active(),
                      unread: unread(),
                    })}`}
                  >
                    {displayTitle()}
                  </Text>
                  {/* Right after the title so Topic Lead titles stay vertically aligned. */}
                  <If when={resolveTopicProjectsIndicator(topicLead()?.topic.projects?.length ?? 0)}>
                    {(indicator) => (
                      <UiTooltip
                        text={indicator().label}
                        side="top"
                        trigger={
                          <View
                            testID={`sidebar-topic-projects-${topicLead()?.topic.id}`}
                            accessibilityLabel={indicator().label}
                            class="shrink-0 flex-row items-center gap-0.5"
                          >
                            <UiIcon name="folder" class="size-3 shrink-0 tint-muted-foreground" />
                            <Text class="text-[10px] font-medium tabular-nums text-muted-foreground">
                              {indicator().count}
                            </Text>
                          </View>
                        }
                      />
                    )}
                  </If>
                  <If when={topicLead()}>
                    {(meta) => (
                      <>
                        <If when={resolveTopicNeedsYouBadge(meta())}>
                          {(needsYou) => (
                            <UiTooltip
                              text={needsYou().tooltip}
                              side="top"
                              trigger={
                                <View
                                  testID={`topic-needs-you-${meta().topic.id}`}
                                  accessible={true}
                                  accessibilityLabel={needsYou().accessibilityLabel}
                                  class={`shrink-0 h-4 flex-row items-center gap-0.5 px-1 ${SOFT_WARNING_BADGE_CLASS}`}
                                >
                                  <UiIcon
                                    name="bell"
                                    class="size-2.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                                  />
                                  <Text class="shrink-0 text-[10px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                                    {needsYou().label}
                                  </Text>
                                </View>
                              }
                            />
                          )}
                        </If>
                        <If when={meta().isStale}>
                          <Badge variant="outline" label="Stale" />
                        </If>
                      </>
                    )}
                  </If>
                  <If when={!isTopicLead() && thread().settledOverride === "settled"}>
                    <View testID={`thread-settled-${thread().id}`} accessibilityLabel="Settled" class="shrink-0">
                      <UiIcon name="check" class="size-3 shrink-0 tint-muted-foreground" />
                    </View>
                  </If>
                  <If when={pinned()}>
                    <View testID={`thread-pinned-${thread().id}`} class="shrink-0">
                      <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
                    </View>
                  </If>
                  <If when={!isTopicLead() && thread().sideChat === true}>
                    <Text
                      testID={`thread-side-chat-${thread().id}`}
                      accessibilityLabel="Side chat"
                      class="shrink-0 text-[10px] font-medium text-sky-600 dark:text-sky-400"
                    >
                      Side
                    </Text>
                  </If>
                  <If when={thread().group !== undefined && groupPreset() !== null}>
                    <View
                      testID={`thread-group-${thread().id}`}
                      accessibilityLabel={`Group: ${thread().group!.name}`}
                      class="shrink-0 flex-row items-center gap-1"
                      style={{ maxWidth: 88 }}
                    >
                      <If when={groupIcon() !== null}>
                        <UiIcon
                          name={groupIcon()!}
                          class={`size-2.5 shrink-0 ${groupPreset()!.tintClass}`}
                        />
                      </If>
                      <If when={groupIcon() === null}>
                        <View class={`size-1.5 shrink-0 rounded-full ${groupPreset()!.dotClass}`} />
                      </If>
                      <Text class={`truncate text-[10px] font-medium ${groupPreset()!.textClass}`}>
                        {thread().group!.name}
                      </Text>
                    </View>
                  </If>
                  <If when={snoozeLabel() !== null}>
                    <View
                      testID={`thread-snoozed-${thread().id}`}
                      accessibilityLabel="Snoozed"
                      class="shrink-0 flex-row items-center gap-0.5"
                    >
                      <UiIcon name="clock" class="size-2.5 shrink-0 tint-muted-foreground" />
                      <Text class="text-[10px] font-medium tabular-nums text-muted-foreground">
                        {snoozeLabel()!}
                      </Text>
                    </View>
                  </If>
                  <If when={snoozeLabel() === null && wokeAt() !== null}>
                    <View
                      testID={`thread-woke-${thread().id}`}
                      accessibilityLabel="Woke from local snooze"
                      class="shrink-0 flex-row items-center gap-1"
                    >
                      <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
                      <Text class="text-[10px] font-medium text-amber-700 dark:text-amber-400">
                        Woke
                      </Text>
                    </View>
                  </If>
                  <If when={pullRequest()}>
                    {(pr) => (
                      <View
                        testID={`thread-pr-${thread().id}`}
                        class="shrink-0 flex-row items-center gap-1"
                      >
                        <View
                          class="size-1.5 shrink-0 rounded-full"
                          classList={{
                            "bg-emerald-500": pr().ciStatus === "passing",
                            "bg-red-500": pr().ciStatus === "failing",
                            "bg-amber-500": pr().ciStatus === "pending",
                            "bg-muted-foreground/40":
                              pr().ciStatus === "neutral" || pr().ciStatus === "none",
                          }}
                        />
                        <Text class="font-mono text-[10px] text-muted-foreground">
                          {`#${pr().number}`}
                        </Text>
                      </View>
                    )}
                  </If>
                </View>

                <If when={hasSubtitle()}>
                  <View class="flex-row items-center gap-2 min-w-0">
                    <If when={projectBadge()}>
                      {(projectName) => (
                        <Text
                          testID={`thread-project-${thread().id}`}
                          class="shrink-0 truncate text-[11px] font-medium text-muted-foreground/75"
                          style={{ maxWidth: 96 }}
                        >
                          {projectName()}
                        </Text>
                      )}
                    </If>
                    <If when={environmentLabel()}>
                      {(envLabel) => (
                        <Text
                          class="shrink-0 truncate text-[10px] text-muted-foreground/75"
                          style={{ maxWidth: 72 }}
                        >
                          {envLabel()}
                        </Text>
                      )}
                    </If>
                    <If when={branchLabel()}>
                      {(branch) => (
                        <View class="min-w-0 flex-row items-center gap-1">
                          <UiIcon name="gitBranch" class="size-2.5 shrink-0 tint-muted-foreground" />
                          <Text class="truncate text-[11px] text-muted-foreground/80">
                            {branch()}
                          </Text>
                        </View>
                      )}
                    </If>
                    <If when={subagentCount() > 0}>
                      <View class="shrink-0 flex-row items-center gap-0.5">
                        <UiIcon
                          name="bot"
                          motion="pulse"
                          class="size-2.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="text-[11px] tabular-nums text-muted-foreground">
                          {String(subagentCount())}
                        </Text>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </View>
          }
        >
          <SidebarMenuItems entries={threadMenuEntries} />
        </ContextMenu>

        <View
          class="relative shrink-0 h-7 flex-row items-center justify-end"
          classList={{
            "gap-0.5": !inSelectionMode() && showQuickActions(),
          }}
          style={{ minWidth: 32 }}
        >
          <If
            when={
              (inSelectionMode() || !showQuickActions()) &&
              (!isTopicLead() || !topicAutomationPaused() || topicLeadStatusKind() !== "paused")
            }
          >
            <View
              class="flex-row items-center justify-end gap-1"
              classList={{
                "pr-1.5": isFlatInset() && !inSelectionMode() && !topicAutomationPaused(),
                "pr-1": isFlatInset() && !inSelectionMode() && topicAutomationPaused(),
              }}
            >
              <If when={topicLead()}>
                {(meta) => (
                  <View class="shrink-0 flex-row items-center gap-1.5">
                    <If when={shouldShowTopicUnreadDot(meta())}>
                      <View
                        testID={`topic-unread-${meta().topic.id}`}
                        accessible={true}
                        accessibilityLabel="Unread activity"
                        class="size-1.5 shrink-0 rounded-full bg-sky-500"
                      />
                    </If>
                    <TopicStatusIndicator
                      meta={meta}
                      themeStyle={props.registry.themeStyle()}
                      elapsedNowMs={props.topicElapsedNowMs}
                    />
                  </View>
                )}
              </If>
              <If when={!isTopicLead()}>
                <If when={thread().status === "running"}>
                  <ThreadActivityIndicator
                    threadId={thread().id}
                    activity={thread().activeActivity}
                  />
                </If>
                <If when={thread().status !== "running" && statusBadge() !== null}>
                  <Text class={`shrink-0 text-xs font-medium tabular-nums ${statusBadge()!.className}`}>
                    {statusBadge()!.label}
                  </Text>
                </If>
                <If when={statusBadge() === null}>
                  <Text class="shrink-0 text-xs tabular-nums text-muted-foreground/70">
                    {formatRelativeShort(thread().updatedAt)}
                  </Text>
                </If>
              </If>
            </View>
          </If>

          <If when={!inSelectionMode() && showQuickActions()}>
            <View
              class="flex-row items-center gap-0.5 rounded-md pl-1"
            >
              <If when={topicLead()}>
                {(meta) => (
                  <UiTooltip
                    text="Overview"
                    side="top"
                    trigger={
                      <UiIconButton
                        icon="workflow"
                        size="xs"
                        accessibilityLabel={`Open Topic Overview for ${meta().topic.title}`}
                        disabled={rowBusy()}
                        onPress={openTopicOverview}
                        testID={`topic-overview-${meta().topic.id}`}
                      />
                    }
                  />
                )}
              </If>
              <If when={isSnoozed()}>
                <UiTooltip
                  text="Unsnooze"
                  side="top"
                  trigger={
                    <UiIconButton
                      icon="rotateCcw"
                      size="xs"
                      accessibilityLabel={`Unsnooze thread ${thread().title} on this device`}
                      disabled={rowBusy()}
                      onPress={() => props.snooze.onUnsnooze(threadKey())}
                      testID={`unsnooze-thread-${thread().id}`}
                    />
                  }
                />
              </If>
              <If when={canSnooze()}>
                <UiTooltip
                  text={isSnoozed() ? "Change snooze time" : "Snooze"}
                  side="top"
                  open={snoozeMenuOpen() ? false : null}
                  trigger={
                    <DropdownMenu
                      open={snoozeMenuOpen()}
                      onOpenChange={({ open }) => {
                        if (open && rowBusy()) return;
                        if (open) snoozePresets.set(resolveSnoozePresets(new Date()));
                        snoozeMenuOpen.set(open);
                      }}
                      side="bottom"
                      align="end"
                      sideOffset={4}
                      contentClass="w-56 rounded-lg border-border bg-popover p-1 text-popover-foreground shadow-lg"
                      trigger={
                        <HoverDropdownMenuTrigger
                          ref={(el) => {
                            snoozeButtonRef = el;
                          }}
                          variant={isSnoozed() ? "secondary" : "ghost"}
                          size="icon-xs"
                          accessibilityLabel={
                            isSnoozed()
                              ? `Change snooze time for ${thread().title}`
                              : `Snooze thread ${thread().title}`
                          }
                          testID={`snooze-thread-${thread().id}`}
                          class="size-6 rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          classList={{ "pointer-events-none opacity-35": rowBusy() }}
                        >
                          <UiIcon name="clock" class="size-3 shrink-0 text-current" />
                        </HoverDropdownMenuTrigger>
                      }
                    >
                      <If when={isSnoozed()}>
                        <DropdownMenuItem
                          testID={`snooze-menu-unsnooze-${thread().id}`}
                          onSelect={() => {
                            snoozeMenuOpen.set(false);
                            props.snooze.onUnsnooze(threadKey());
                          }}
                          class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                        >
                          <UiIcon name="rotateCcw" class="size-3.5 shrink-0 text-muted-foreground" />
                          <Text class="text-xs text-foreground">Unsnooze</Text>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator class="my-1" />
                      </If>
                      <Each of={snoozePresets()} key={(preset) => preset.id}>
                        {(preset) => (
                          <DropdownMenuItem
                            testID={`snooze-preset-${preset().id}`}
                            accessibilityLabel={
                              preset().whenLabel !== ""
                                ? `${preset().label} (${preset().whenLabel})`
                                : preset().label
                            }
                            onSelect={() => {
                              const picked = pickSnoozePreset(
                                snoozePresets(),
                                preset().id,
                                new Date(),
                              );
                              snoozeMenuOpen.set(false);
                              if (picked !== null) {
                                props.snooze.onSnoozePreset(selectionEntry(), picked.snoozedUntil);
                              }
                            }}
                            class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                          >
                            <View class="flex-1 min-w-0 flex-row items-center justify-between gap-3">
                              <Text class="truncate text-xs text-foreground">
                                {preset().label}
                              </Text>
                              <If when={preset().whenLabel !== ""}>
                                <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                                  {preset().whenLabel}
                                </Text>
                              </If>
                            </View>
                          </DropdownMenuItem>
                        )}
                      </Each>
                      <DropdownMenuSeparator class="my-1" />
                      <DropdownMenuItem
                        testID={`snooze-menu-custom-${thread().id}`}
                        onSelect={() => {
                          snoozeMenuOpen.set(false);
                          props.snooze.onOpenSnooze(selectionEntry(), "custom", snoozeButtonRef);
                        }}
                        class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                      >
                        <UiIcon name="calendar" class="size-3.5 shrink-0 text-muted-foreground" />
                        <Text class="text-xs text-foreground">Custom…</Text>
                      </DropdownMenuItem>
                    </DropdownMenu>
                  }
                />
              </If>
              <If when={!isSnoozed()}>
                <UiTooltip
                  text={pinned() ? "Unpin" : "Pin"}
                  side="top"
                  trigger={
                    <UiIconButton
                      icon="pin"
                      size="xs"
                      active={pinned()}
                      accessibilityLabel={
                        pinned()
                          ? `Unpin ${isTopicLead() ? "topic" : "thread"} ${displayTitle()}`
                          : `Pin ${isTopicLead() ? "topic" : "thread"} ${displayTitle()}`
                      }
                      disabled={rowBusy()}
                      onPress={() => void togglePin()}
                      testID={`pin-thread-${thread().id}`}
                    />
                  }
                />
                <If when={!isTopicLead()}>
                  <UiTooltip
                    text="Fork"
                    side="top"
                    trigger={
                      <UiIconButton
                        icon="gitFork"
                        size="xs"
                        accessibilityLabel={`Fork thread ${thread().title}`}
                        disabled={rowBusy()}
                        onPress={() => void forkThread()}
                        testID={`fork-thread-${thread().id}`}
                      />
                    }
                  />
                </If>
              </If>
              <UiTooltip
                text={
                  isTopicLead()
                    ? archived()
                      ? "Restore Topic"
                      : "Archive Topic"
                    : archived()
                      ? "Restore"
                      : "Archive"
                }
                side="top"
                align="end"
                trigger={
                  <UiIconButton
                    icon="archive"
                    size="xs"
                    accessibilityLabel={
                      isTopicLead()
                        ? archived()
                          ? `Restore topic ${displayTitle()}`
                          : `Archive topic ${displayTitle()}`
                        : archived()
                          ? `Restore thread ${thread().title}`
                          : `Archive thread ${thread().title}`
                    }
                    disabled={rowBusy()}
                    onPress={() => void toggleArchive()}
                    testID={
                      topicLead()
                        ? `archive-topic-${topicLead()!.topic.id}`
                        : `archive-thread-${thread().id}`
                    }
                  />
                }
              />
            </View>
          </If>

          <If when={topicLead()}>
            {(meta) => (
              <If when={topicAutomationPaused() || (!inSelectionMode() && showQuickActions())}>
                <View
                  class="shrink-0 flex-row items-center justify-end"
                  classList={{
                    "pr-1.5": topicAutomationPaused() && isFlatInset() && !inSelectionMode(),
                  }}
                >
                  <If when={topicAutomationPaused() && topicLeadStatusKind() === "paused"}>
                    <UiTooltip
                      text="Resume Topic auto-advance"
                      side="top"
                      trigger={
                        <HoverBaseButton
                          disabled={rowBusy()}
                          accessibilityLabel={`Resume Topic auto-advance for ${meta().topic.title}`}
                          accessibilityState={{ disabled: rowBusy() }}
                          onPress={() => void toggleTopicAutomationPaused()}
                          testID={`topic-pause-toggle-${meta().topic.id}`}
                          style={cgearChamferStyle(props.registry.themeStyle(), 3)}
                          class="h-5 shrink-0 flex-row items-center gap-1 px-1.5 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 active:opacity-80 disabled:opacity-35 dark:text-amber-300"
                          classList={{
                            "rounded-md border border-amber-500/30":
                              props.registry.themeStyle() !== "cgear",
                          }}
                        >
                          <UiIcon
                            name="play"
                            class="size-2.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                          />
                          <Text class="shrink-0 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            Paused
                          </Text>
                        </HoverBaseButton>
                      }
                    />
                  </If>
                  <If when={topicAutomationPaused() && topicLeadStatusKind() !== "paused"}>
                    <UiTooltip
                      text="Resume Topic auto-advance"
                      side="top"
                      trigger={
                        <HoverBaseButton
                          disabled={rowBusy()}
                          accessibilityLabel={`Resume Topic auto-advance for ${meta().topic.title}`}
                          accessibilityState={{ disabled: rowBusy() }}
                          onPress={() => void toggleTopicAutomationPaused()}
                          testID={`topic-pause-toggle-${meta().topic.id}`}
                          style={cgearChamferStyle(props.registry.themeStyle(), 3)}
                          class="size-5 shrink-0 items-center justify-center bg-amber-500/12 hover:bg-amber-500/20 active:opacity-80 disabled:opacity-35"
                          classList={{
                            "rounded-md border border-amber-500/30":
                              props.registry.themeStyle() !== "cgear",
                          }}
                        >
                          <UiIcon
                            name="play"
                            class="size-2.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                          />
                        </HoverBaseButton>
                      }
                    />
                  </If>
                  <If when={!topicAutomationPaused()}>
                    <UiTooltip
                      text="Pause Topic auto-advance"
                      side="top"
                      trigger={
                        <UiIconButton
                          icon="pause"
                          size="xs"
                          disabled={rowBusy()}
                          accessibilityLabel={`Pause Topic auto-advance for ${meta().topic.title}`}
                          onPress={() => void toggleTopicAutomationPaused()}
                          testID={`topic-pause-toggle-${meta().topic.id}`}
                        />
                      }
                    />
                  </If>
                </View>
              </If>
            )}
          </If>
        </View>
      </View>
  );

  const protectFromSwipe = computed(() => isTopicLead() || isTopicInset());

  return (
    <View class="gap-0.5">
      <If when={protectFromSwipe()}>
        <RowBody />
      </If>
      <If when={!protectFromSwipe()}>
        <SwipeActionRow
          rowId={threadKey}
          openRowId={props.selection.openSwipeRowKey}
          onOpenRowIdChange={props.selection.onOpenSwipeRowKeyChange}
          label={() => (archived() ? "Restore" : "Archive")}
          icon={() => (archived() ? "rotateCcw" : "archive")}
          tone={() => (archived() ? "restore" : "archive")}
          disabled={() => !canOperate() || inSelectionMode() || rowBusy()}
          actionTestID={() =>
            archived()
              ? `swipe-restore-thread-${thread().id}`
              : `swipe-archive-thread-${thread().id}`
          }
          actionAccessibilityLabel={() =>
            archived()
              ? `Restore thread ${thread().title}`
              : `Archive thread ${thread().title}`
          }
          onAction={() => void toggleArchive()}
        >
          <RowBody />
        </SwipeActionRow>
      </If>
      <UiErrorBanner message={rowError()} />
    </View>
  );
}
