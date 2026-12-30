import { onEnvironmentForgotten } from "../runtime/storage";
import type { Accessor, ViewRef } from "nsh";
import { cleanup, computed, effect, keymap, List, Scroll, setColorScheme, signal, Text, View, type ListRef } from "nsh";
import { ContextMenu, Input, Popover } from "nsh/base";
import {
  Badge,
  Button,
  ButtonGroup,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";
import type { ClientRegistry, ConnectionState, ThemePreference } from "../runtime";
import type { WorkspacePage } from "../runtime/navigationHistory";
import {
  loadCollapsedProjects,
  saveCollapsedProjects,
} from "../runtime";
import {
  AddProjectDialog,
  buildSameTitleProjectMap,
  type AddProjectEntryMode,
} from "./AddProjectDialog";
import { NewTopicDialog } from "./NewTopicDialog";
import {
  filterVisibleTopics,
  sortSidebarTopics,
} from "./topicUiLogic";
import { CustomSnoozeDialog, type SnoozeDialogInitialView } from "./CustomSnoozeDialog";
import {
  createNotificationSettings,
  createThreadNotificationCoordinator,
  hasNotificationSound,
  type NotificationSettings,
  type NotificationCapabilities,
  type NotificationTarget,
  type ThreadNotificationCoordinator,
} from "./threadNotifications";
import type { AttentionKey, ScopedAttentionItem } from "./needsYouLogic";
import {
  ThreadNotificationsControl,
  ThreadNotificationToasts,
} from "./ThreadNotificationsControl";
import { HostPressureIndicator } from "./HostPressureIndicator";
import { resolveChevronRotateDeg } from "./iconMotion";
import { CGearMark, createIconHover, HoverButton, HoverDropdownMenuTrigger, HoverView, IconHoverScope, UiIcon, UiIconButton } from "./icons";
import {
  describeError,
  dispatchChecked,
  formatHostPort,
  resolvePiModelSelection,
  type ThreadTreeRow,
} from "./logic";
import { isListedSidebarThread } from "./sideChat";
import {
  collectExistingThreadGroups,
  ThreadGroupDialog,
  type ThreadGroupDialogRequest,
  type ThreadGroupTarget,
} from "./ThreadGroupDialog";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  UiButton,
  UiErrorBanner,
  UiField,
  UiTooltip,
} from "./primitives";
import {
  buildCrossGroupSameTitleHints,
  buildGroupedThreadRows,
  buildSidebarProjectGroups,
  ensureManualOrderSeeded,
  loadSidebarOrganizationPreferences,
  makeSidebarProjectEntry,
  moveProjectInOrder,
  projectIdentityKey,
  safeDomToken,
  saveSidebarOrganizationPreferences,
  sortSidebarProjectEntries,
  threadIdentityKey,
  withProjectGroupingOverride,
  type SidebarOrganizationPreferences,
  type SidebarProjectEntry,
  type SidebarProjectGroup,
  type SidebarProjectGroupingMode,
  type SidebarProjectSortOrder,
  type SidebarThreadFilter,
  type SidebarThreadListMode,
  type WebStorageLike,
} from "./sidebarOrganization";
import { SidebarSectionHeader } from "./sidebarChrome";
import {
  SidebarGroupHeaderRow,
  SidebarProjectHeaderRow,
  SidebarSnoozedShelfRow,
  ThreadRow,
  TOPIC_CHILD_PADDING_LEFT_PX,
  TOPIC_TREE_GUIDE_LEFT_PX,
  type SidebarSnoozeContext,
} from "./sidebarRows";
import {
  archiveTopicCompletedThreads,
  buildSidebarListRows,
  buildTopicSectionItems,
  collectActiveTopicArchivedChildIdsByEnv,
  collectTopicThreadIdsByEnv,
  isTopicCompletedHeaderItem,
  topicCompletedShelfKey,
  type SidebarListEnvironmentInput,
  type SidebarListRow,
  type SidebarTopicsSectionInput,
  type TopicCompletedShelfMeta,
} from "./sidebarListRows";
import {
  getVisibleUnifiedEntries,
  isSubagentChildThread,
  loadSettledShelfExpanded,
  partitionSidebarThreadSections,
  saveSettledShelfExpanded,
  SETTLED_SHELF_PAGE_SIZE,
  type SidebarThreadSectionEnvironment,
  type UnifiedThreadEntry,
} from "./sidebarThreadSections";
import {
  buildOrderedVisibleThreadEntries,
  createRowMoveGuard,
  removeFromSelection,
  resolveVisibleBulkTargets,
  summarizeBulkSelection,
  type SidebarVisibleThreadEntry,
} from "./sidebarSelection";
import { createSidebarBulkSelection } from "./sidebarBulkSelection";
import {
  buildBulkMenuEntries,
  buildSidebarHeaderMenuEntries,
  SIDEBAR_MENU_POPUP_CLASS,
  SidebarMenuItems,
  type SidebarMenuEntry,
} from "./sidebarContextMenu";
import {
  buildEffectiveSnoozedKeySet,
  canSnoozeLocal,
  computeSidebarFilterCounts,
  computeSnoozeTickDelayMs,
  EMPTY_PERSISTED_SNOOZE_STATE,
  loadSnoozeState,
  nshSnoozeStorage,
  pruneExpiredSnoozeEntries,
  removeSnoozeKeys,
  resolveEffectiveSnoozedUntil,
  saveSnoozeState,
  snoozeWakeLabel,
  type AsyncStorageLike,
  type PersistedSnoozeState,
  type ThreadSnoozeRecord,
} from "./sidebarSnooze";

export interface SidebarVimController {
  moveCursor: (delta: number) => string | null;
  jumpTop: () => string | null;
  jumpBottom: () => string | null;
  openCursor: () => boolean;
  createNewThread: () => boolean;
  getCursorKey: () => string | null;
}

export interface SidebarProps {
  registry: ClientRegistry;
  onOpenPairing: () => void;
  onOpenCommandPalette?: () => void;
  onOpenSettings?: () => void;
  onOpenProjectSettings?: (projectId: ProjectId) => void;
  onOpenSideChat?: (input: {
    environmentId: EnvironmentId;
    parentThreadId: ThreadId;
    threadId: ThreadId;
  }) => void;
  activePage?: Accessor<WorkspacePage>;
  onOpenPage?: (page: WorkspacePage) => void;
  onOpenTopicOverview?: (environmentId: EnvironmentId, topicId: TopicId) => void;
  /** Opens a Needs You item in its Worker, as the Needs You page does. */
  onOpenAttentionItem?: (entry: ScopedAttentionItem, anchorKey: AttentionKey) => void;
  openAddProjectSignal?: Accessor<number>;
  onCollapseSidebar?: () => void;
  onResetSidebarWidth?: () => void;
  titleBarLeftInset?: number;
  organizationStorage?: WebStorageLike;
  snoozeStorage?: AsyncStorageLike;
  notifications?: NotificationSettings;
  notificationStorage?: AsyncStorageLike;
  notificationCapabilities?: NotificationCapabilities;
  nowProvider?: () => number;
  vimActive?: Accessor<boolean>;
  vimCursorKey?: Accessor<string | null>;
  onVimCursorKeyChange?: (key: string | null) => void;
  onVimController?: (controller: SidebarVimController | null) => void;
  /** Hands this sidebar's notification coordinator to the C-Gear bottom row, which shows the bell in its place. */
  onNotificationCoordinator?: (coordinator: ThreadNotificationCoordinator, mounted: boolean) => void;
}

const THEME_CYCLE: readonly ThemePreference[] = ["system", "dark", "light"];
const TOPIC_COMPLETED_BUTTON_PADDING_X_PX = 6;
const TOPIC_COMPLETED_ICON_AND_GAP_PX = 14;
const TOPIC_COMPLETED_ROW_PADDING_LEFT_PX =
  TOPIC_CHILD_PADDING_LEFT_PX -
  TOPIC_COMPLETED_BUTTON_PADDING_X_PX -
  TOPIC_COMPLETED_ICON_AND_GAP_PX;

export function nextTheme(current: ThemePreference): ThemePreference {
  const index = THEME_CYCLE.indexOf(current);
  return THEME_CYCLE[(index + 1) % THEME_CYCLE.length] ?? "system";
}

export function themeIconName(theme: ThemePreference): "monitor" | "moon" | "sun" {
  switch (theme) {
    case "dark":
      return "moon";
    case "light":
      return "sun";
    case "system":
      return "monitor";
  }
}

const FILTER_OPTIONS: readonly { id: SidebarThreadFilter; label: string; shortLabel: string }[] = [
  { id: "all", label: "All threads", shortLabel: "All" },
  { id: "running", label: "Running", shortLabel: "Running" },
  { id: "pinned", label: "Pinned", shortLabel: "Pinned" },
  { id: "snoozed", label: "Snoozed", shortLabel: "Snoozed" },
  { id: "settled", label: "Settled", shortLabel: "Settled" },
  { id: "archived", label: "Archived", shortLabel: "Archived" },
];

const THREAD_LIST_MODE_OPTIONS: readonly {
  id: SidebarThreadListMode;
  label: string;
  accessibilityLabel: string;
}[] = [
  {
    id: "unified",
    label: "Threads",
    accessibilityLabel: "Show unified thread list across projects",
  },
  {
    id: "projects",
    label: "By project",
    accessibilityLabel: "Group threads inside project folders",
  },
];

const GROUPING_MODE_OPTIONS: readonly {
  id: Extract<SidebarProjectGroupingMode, "separate" | "repository_path">;
  label: string;
  accessibilityLabel: string;
}[] = [
  {
    id: "separate",
    label: "By env",
    accessibilityLabel: "Group projects by environment (keep separate)",
  },
  {
    id: "repository_path",
    label: "By path",
    accessibilityLabel: "Group projects with the same workspace path",
  },
];

const PROJECT_SORT_OPTIONS: readonly {
  id: SidebarProjectSortOrder;
  label: string;
  accessibilityLabel: string;
}[] = [
  { id: "updated_at", label: "Recent", accessibilityLabel: "Sort projects by recent activity" },
  { id: "created_at", label: "Created", accessibilityLabel: "Sort projects by creation time" },
  { id: "manual", label: "Manual", accessibilityLabel: "Sort projects manually" },
];

function filterShortLabel(filter: SidebarThreadFilter): string {
  return FILTER_OPTIONS.find((opt) => opt.id === filter)?.shortLabel ?? "All";
}

function connectionDotClass(state: ConnectionState): Record<string, boolean> {
  return {
    "bg-emerald-500": state === "connected",
    "bg-sky-500": state === "connecting" || state === "reconnecting",
    "bg-red-500": state === "auth_error",
    "bg-muted-foreground/40":
      state !== "connected" &&
      state !== "connecting" &&
      state !== "reconnecting" &&
      state !== "auth_error",
  };
}

function ConnectionStatusDot(props: {
  state: ConnectionState;
  sizeClass: string;
  testID?: string;
}) {
  const reconnecting = computed(
    () => props.state === "connecting" || props.state === "reconnecting",
  );
  return (
    <>
      <If when={reconnecting()}>
        <View
          testID={props.testID}
          class="shrink-0 items-center justify-center"
        >
          <UiIcon
            name="refresh"
            motion="pulse"
            class="size-2.5 shrink-0 tint-sky-500"
          />
        </View>
      </If>
      <If when={!reconnecting()}>
        <View
          class={`${props.sizeClass} shrink-0 rounded-full`}
          classList={connectionDotClass(props.state)}
          testID={props.testID}
        />
      </If>
    </>
  );
}

export function Sidebar(props: SidebarProps) {
  const searchQuery = signal("");
  const threadFilter = signal<SidebarThreadFilter>("all");
  const orgPrefs = signal<SidebarOrganizationPreferences>(
    loadSidebarOrganizationPreferences(props.organizationStorage),
  );
  const settledShelfExpanded = signal(loadSettledShelfExpanded(props.organizationStorage));
  const settledVisibleCount = signal(SETTLED_SHELF_PAGE_SIZE);
  const archivedShelfExpanded = signal(false);
  const scopeMenuOpen = signal(false);
  const projectScopeQuery = signal("");
  const scopedProjectTarget = signal<{ environmentId: EnvironmentId; projectId: ProjectId } | null>(null);
  const addProjectEnvId = signal<EnvironmentId | null>(null);
  const addProjectInitialMode = signal<AddProjectEntryMode>("path");
  let backButton: ViewRef | null = null;
  let forwardButton: ViewRef | null = null;
  const navigate = (back: boolean) => {
    const moved = back ? props.registry.goBack() : props.registry.goForward();
    if (!moved) return;
    queueMicrotask(() => {
      const canBack = props.registry.canGoBack();
      const canForward = props.registry.canGoForward();
      if (canBack && (back || !canForward)) backButton?.focus();
      else if (canForward) forwardButton?.focus();
    });
  };
  let lastAddProjectTrigger: ViewRef | null = null;
  let headerAddProjectRef: ViewRef | null = null;
  let scopeTriggerRef: ViewRef | null = null;
  const scopeTriggerHover = createIconHover();
  let snoozedShelfHeaderRef: ViewRef | null = null;
  let bulkSnoozeButtonRef: ViewRef | null = null;
  let snoozeTriggerRef: ViewRef | null = null;
  let snoozeTriggerThreadKey: string | null = null;
  const deleteProjectTarget = signal<{ environmentId: EnvironmentId; project: ProjectShell; threadCount: number } | null>(null);
  const deleteThreadsTarget = signal<SidebarVisibleThreadEntry[] | null>(null);
  const threadGroupDialogTarget = signal<ThreadGroupDialogRequest | null>(null);
  const currentNowMs = () => (props.nowProvider ? props.nowProvider() : Date.now());
  const snoozeStorageAdapter = () => props.snoozeStorage ?? nshSnoozeStorage;
  const snoozeState = signal<PersistedSnoozeState>(EMPTY_PERSISTED_SNOOZE_STATE);
  const snoozeNowMs = signal(currentNowMs());
  const wokeByKey = signal<Record<string, string>>({});
  const snoozeDialogTarget = signal<{
    initialView: SnoozeDialogInitialView;
    entries: SidebarVisibleThreadEntry[];
    currentSnoozedUntil: string | null;
  } | null>(null);
  const rowMoveGuard = createRowMoveGuard();
  const sidebarError = signal<string | null>(null);
  const collapsedProjects = signal<Record<string, boolean>>({});
  const collapsedThreads = signal<Record<string, boolean>>({});
  const collapsedThreadKeys = computed<ReadonlySet<string>>(() => {
    const record = collapsedThreads();
    const set = new Set<string>();
    for (const [key, flag] of Object.entries(record)) {
      if (flag) set.add(key);
    }
    return set;
  });
  const toggleThreadCollapsed = (threadKey: string) => {
    rowMoveGuard.recordUserInput();
    const current = collapsedThreads();
    const next = { ...current };
    if (next[threadKey] === true) delete next[threadKey];
    else next[threadKey] = true;
    collapsedThreads.set(next);
  };
  const newTopicDialogOpen = signal(false);
  const expandedCompletedTopics = signal<Record<string, boolean>>({});
  const expandedCompletedTopicKeys = computed<ReadonlySet<string>>(() => {
    const record = expandedCompletedTopics();
    const set = new Set<string>();
    for (const [key, flag] of Object.entries(record)) {
      if (flag) set.add(key);
    }
    return set;
  });
  const archivingCompletedTopics = signal<Record<string, boolean>>({});
  const toggleTopicCompleted = (environmentId: EnvironmentId, topicId: string) => {
    rowMoveGuard.recordUserInput();
    const key = topicCompletedShelfKey(environmentId, topicId);
    const current = expandedCompletedTopics();
    const next = { ...current };
    if (next[key] === true) delete next[key];
    else next[key] = true;
    expandedCompletedTopics.set(next);
  };
  const archiveCompletedTopicThreads = async (meta: TopicCompletedShelfMeta) => {
    rowMoveGuard.recordUserInput();
    const shelfKey = topicCompletedShelfKey(meta.environmentId, meta.topicId);
    if (archivingCompletedTopics()[shelfKey] === true || meta.threadIds.length === 0) return;
    archivingCompletedTopics.set({ ...archivingCompletedTopics(), [shelfKey]: true });
    try {
      const result = await archiveTopicCompletedThreads({
        environmentId: meta.environmentId,
        threadIds: meta.threadIds,
        archiveThread: async (environmentId, threadId) => {
          await dispatchChecked(props.registry, environmentId, {
            type: "threadArchive",
            threadId,
          });
        },
        formatError: describeError,
      });
      if (result.failed === 0) {
        toast.success(
          `Archived ${result.archived} completed ${result.archived === 1 ? "thread" : "threads"}`,
        );
      } else {
        toast.error(
          `Archived ${result.archived}, failed ${result.failed}${result.firstError ? `: ${result.firstError}` : ""}`,
        );
      }
    } finally {
      const next = { ...archivingCompletedTopics() };
      delete next[shelfKey];
      archivingCompletedTopics.set(next);
    }
  };

  const entries = computed(() => props.registry.allEnvironmentEntries());
  const defaultEnvId = computed<EnvironmentId | null>(
    () => props.registry.activeEnvironmentId() ?? entries()[0]?.environmentId ?? null,
  );
  const threadsByEnv = computed(() => {
    const map = new Map<EnvironmentId, readonly ThreadShell[]>();
    for (const entry of entries()) {
      map.set(entry.environmentId, entry.store.threads());
    }
    return map;
  });
  const topicsByEnv = computed(() => {
    const map = new Map<EnvironmentId, readonly TopicShell[]>();
    for (const entry of entries()) {
      map.set(entry.environmentId, entry.store.topics());
    }
    return map;
  });
  const topicThreadIdsByEnv = computed(() =>
    collectTopicThreadIdsByEnv(topicsByEnv(), threadsByEnv()),
  );
  const archivedActiveTopicChildIdsByEnv = computed(() =>
    collectActiveTopicArchivedChildIdsByEnv(topicsByEnv(), threadsByEnv()),
  );
  const archivedActiveTopicChildKeys = computed<ReadonlySet<string>>(() => {
    const keys = new Set<string>();
    for (const [envId, ids] of archivedActiveTopicChildIdsByEnv()) {
      for (const id of ids) {
        keys.add(threadIdentityKey(envId, id));
      }
    }
    return keys;
  });
  const isArchivedActiveTopicChild = (environmentId: EnvironmentId, thread: ThreadShell): boolean =>
    thread.archivedAt !== null &&
    (archivedActiveTopicChildIdsByEnv().get(environmentId)?.has(thread.id) ?? false);
  const isListedNonTopicThread = (environmentId: EnvironmentId, thread: ThreadShell): boolean =>
    isListedSidebarThread(thread) &&
    !(topicThreadIdsByEnv().get(environmentId)?.has(thread.id) ?? false);

  const topicsSection = computed<SidebarTopicsSectionInput>(() => {
    const currentEntries = entries();
    if (currentEntries.length === 0) {
      return {
        showArchived: false,
        totalCount: 0,
        rows: [],
        showHeader: false,
        showEmptyState: false,
      };
    }
    const filter = threadFilter();
    const showArchived = filter === "archived";
    const query = searchQuery();
    const searching = query.trim() !== "";
    const collapsedKeys = collapsedThreadKeys();
    const expandedCompletedKeys = expandedCompletedTopicKeys();
    const rows: ReturnType<typeof buildTopicSectionItems> = [];
    let visibleTopicCount = 0;
    for (const entry of currentEntries) {
      const envTopics = sortSidebarTopics(
        filterVisibleTopics(entry.store.topics(), showArchived),
      );
      const envThreads = entry.store.threads();
      const envName = entry.saved.displayName;
      const connectionState = entry.store.connectionState();
      for (const topic of envTopics) {
        const attentionItems = props.registry.getTopicPendingAttention(
          entry.environmentId,
          topic.id,
        );
        const attentionThreadIds = new Set<ThreadId>();
        let actionableAttentionCount = 0;
        for (const attention of attentionItems) {
          attentionThreadIds.add(attention.item.threadId);
          if (attention.item.requestKind !== "automation_paused") {
            actionableAttentionCount += 1;
          }
        }
        const treeRows = buildTopicSectionItems({
          entry: {
            environmentId: entry.environmentId,
            environmentName: envName,
            connectionState,
            topic,
            threads: envThreads,
            attentionCount: attentionItems.length,
            actionableAttentionCount,
          },
          showArchived,
          searchQuery: query,
          threadFilter: filter,
          collapsedThreadKeys: collapsedKeys,
          attentionThreadIds,
          expandedCompletedTopicKeys: expandedCompletedKeys,
        });
        if (treeRows.length > 0) {
          visibleTopicCount += 1;
          rows.push(...treeRows);
        }
      }
    }
    const isAllOrArchived = filter === "all" || filter === "archived";
    const showHeader = isAllOrArchived
      ? !searching || rows.length > 0
      : rows.length > 0;
    return {
      showArchived,
      totalCount: visibleTopicCount,
      rows,
      showHeader,
      showEmptyState: !searching && isAllOrArchived,
    };
  });
  let lastAutoExpandedCompletedKey: string | null = null;
  effect(() => {
    const activeEnvId = props.registry.activeEnvironmentId();
    const activeTid = props.registry.activeThreadId();
    const activeKey =
      activeEnvId !== null && activeTid !== null
        ? threadIdentityKey(activeEnvId, activeTid)
        : null;
    if (activeKey === null) {
      lastAutoExpandedCompletedKey = null;
      return;
    }
    const section = topicsSection();
    if (section.showArchived) return;
    let matchedShelfKey: string | null = null;
    let matchedExpanded = false;
    for (const item of section.rows) {
      if (!isTopicCompletedHeaderItem(item)) continue;
      const meta = item.completedHeader;
      if (
        meta.environmentId === activeEnvId &&
        meta.threadIds.includes(activeTid!)
      ) {
        matchedShelfKey = topicCompletedShelfKey(meta.environmentId, meta.topicId);
        matchedExpanded = meta.expanded;
        break;
      }
    }
    if (matchedShelfKey === null) {
      lastAutoExpandedCompletedKey = null;
      return;
    }
    if (lastAutoExpandedCompletedKey === activeKey) return;
    lastAutoExpandedCompletedKey = activeKey;
    if (!matchedExpanded) {
      const current = expandedCompletedTopics();
      if (current[matchedShelfKey] !== true) {
        expandedCompletedTopics.set({ ...current, [matchedShelfKey]: true });
      }
    }
  });
  const topicLeadThreadKeys = computed<ReadonlySet<string>>(() => {
    const keys = new Set<string>();
    for (const item of topicsSection().rows) {
      if (!isTopicCompletedHeaderItem(item) && item.topicLead !== undefined) {
        keys.add(threadIdentityKey(item.environmentId, item.row.thread.id));
      }
    }
    return keys;
  });
  const topicNavigableEntries = computed<SidebarVisibleThreadEntry[]>(() => {
    const section = topicsSection();
    if (!section.showHeader) return [];
    const out: SidebarVisibleThreadEntry[] = [];
    for (const item of section.rows) {
      if (isTopicCompletedHeaderItem(item)) continue;
      const key = threadIdentityKey(item.environmentId, item.row.thread.id);
      out.push({
        key,
        domId: safeDomToken(key),
        environmentId: item.environmentId,
        environmentName: item.environmentName,
        projectId: item.row.thread.projectId,
        scopeKey: item.scopeKey,
        thread: item.row.thread,
      });
    }
    return out;
  });
  const notifications = props.notifications ?? createNotificationSettings(
    props.notificationCapabilities, props.notificationStorage,
  );
  const { capabilities: notificationCapabilities, preferences: notificationPrefs,
    permission: notificationPermission } = notifications;
  const openNotificationTarget = (target: NotificationTarget) => {
    if (target.attentionKey !== null) {
      const entry = props.registry
        .getAllPendingAttention()
        .find((candidate) => candidate.key === target.attentionKey);
      if (entry !== undefined && props.onOpenAttentionItem !== undefined) {
        props.onOpenAttentionItem(entry, entry.key);
        return;
      }
      // Resolved since the alert, or no Worker navigation here: show what still needs the user.
      props.onOpenPage?.("needs-you");
      return;
    }
    if (target.projectId === null) return;
    props.registry.navigate({
      page: "chat",
      environmentId: target.environmentId,
      projectId: target.projectId,
      threadId: target.threadId,
    });
    props.onOpenPage?.("chat");
  };
  const notificationCoordinator = createThreadNotificationCoordinator({
    capabilities: notificationCapabilities,
    onOpen: openNotificationTarget,
  });
  cleanup(() => notificationCoordinator.dispose());
  props.onNotificationCoordinator?.(notificationCoordinator, true);
  cleanup(() => props.onNotificationCoordinator?.(notificationCoordinator, false));

  const updateOrgPrefs = (
    updater: (current: SidebarOrganizationPreferences) => SidebarOrganizationPreferences,
  ) => {
    const next = updater(orgPrefs());
    orgPrefs.set(next);
    saveSidebarOrganizationPreferences(next, props.organizationStorage);
  };

  const listedThreadsByEnv = computed(() => {
    const map = new Map<EnvironmentId, readonly ThreadShell[]>();
    for (const entry of entries()) {
      map.set(
        entry.environmentId,
        entry.store.threads().filter((thread) => isListedNonTopicThread(entry.environmentId, thread)),
      );
    }
    return map;
  });
  const effectiveSnoozedKeys = computed(() =>
    buildEffectiveSnoozedKeySet(threadsByEnv(), snoozeState().entries, snoozeNowMs()),
  );
  const existingThreadGroups = computed(() =>
    collectExistingThreadGroups(threadsByEnv()),
  );
  const findThreadByKey = (key: string): { environmentId: EnvironmentId; thread: ThreadShell } | null => {
    for (const [envId, threads] of threadsByEnv()) {
      for (const thread of threads) {
        if (threadIdentityKey(envId, thread.id) === key) {
          return { environmentId: envId, thread };
        }
      }
    }
    return null;
  };
  const allMembersForThreadGroup = (groupId: string): ThreadGroupTarget[] => {
    const members: ThreadGroupTarget[] = [];
    for (const [envId, threads] of threadsByEnv()) {
      for (const thread of threads) {
        if (thread.group?.id === groupId) {
          members.push({ environmentId: envId, thread });
        }
      }
    }
    return members;
  };
  const resolveSnoozeRecordForKey = (key: string): ThreadSnoozeRecord | undefined => {
    const found = findThreadByKey(key);
    const localRecord = snoozeState().entries[key];
    if (found !== null) {
      const effectiveUntil = resolveEffectiveSnoozedUntil(found.thread, localRecord, snoozeNowMs());
      if (effectiveUntil === null) return undefined;
      if (found.thread.snoozedUntil === effectiveUntil) {
        return {
          environmentId: found.environmentId,
          threadId: found.thread.id,
          snoozedAt: found.thread.updatedAt,
          snoozedUntil: effectiveUntil,
        };
      }
      return localRecord;
    }
    return localRecord;
  };
  const allProjectEntries = computed<SidebarProjectEntry[]>(() => {
    const list: SidebarProjectEntry[] = [];
    for (const entry of entries()) {
      const connectionState = entry.store.connectionState();
      for (const project of entry.store.projects()) {
        list.push(
          makeSidebarProjectEntry(
            entry.environmentId,
            entry.saved.displayName,
            connectionState,
            project,
          ),
        );
      }
    }
    return list;
  });
  const groupedProjects = computed(() =>
    buildSidebarProjectGroups({
      entries: allProjectEntries(),
      threadsByEnv: listedThreadsByEnv(),
      preferences: orgPrefs(),
      activeEnvironmentId: props.registry.activeEnvironmentId(),
    }),
  );
  const allScopeProjects = computed(() => {
    const rawItems = allProjectEntries().map((item) => ({
      groupKey: item.identityKey,
      displayName: item.project.title,
      representative: item,
      spansEnvironments: false,
    }));
    const crossHints = buildCrossGroupSameTitleHints(rawItems);
    return allProjectEntries().map((item) => {
      const hintInfo = crossHints.get(item.identityKey);
      return {
        environmentId: item.environmentId,
        environmentName: item.environmentName,
        project: item.project,
        identityKey: item.identityKey,
        pathHint: hintInfo?.hint ?? null,
        sameTitleCount: hintInfo?.count ?? 1,
      };
    });
  });
  const effectiveScopedProject = computed(() => {
    const target = scopedProjectTarget();
    if (target === null) return null;
    return (
      allScopeProjects().find(
        (item) =>
          item.environmentId === target.environmentId &&
          item.project.id === target.projectId,
      ) ?? null
    );
  });
  const visibleProjectGroups = computed(() => {
    const scoped = effectiveScopedProject();
    const q = searchQuery().trim();
    const filter = threadFilter();
    const envThreads = listedThreadsByEnv();
    return groupedProjects().filter((group) => {
      if (
        scoped !== null &&
        !group.members.some(
          (member) =>
            member.environmentId === scoped.environmentId &&
            member.project.id === scoped.project.id,
        )
      ) {
        return false;
      }
      if (q === "") return true;
      return (
        buildGroupedThreadRows(
          group.members,
          envThreads,
          q,
          filter,
          group.displayName,
          effectiveSnoozedKeys(),
          collapsedThreadKeys(),
        ).length > 0
      );
    });
  });
  const visibleGroupKeyRows = computed(() =>
    visibleProjectGroups().map((group) => group.members.map((member) => member.identityKey)),
  );
  const filteredScopeProjects = computed(() => {
    const q = projectScopeQuery().trim().toLowerCase();
    const list = allScopeProjects();
    if (q === "") return list;
    return list.filter(
      (item) =>
        item.project.title.toLowerCase().includes(q) ||
        item.project.workspaceRoot.toLowerCase().includes(q) ||
        item.environmentName.toLowerCase().includes(q),
    );
  });
  const isUnifiedMode = computed(() => orgPrefs().threadListMode === "unified");
  const scopedProjectKey = computed(() => {
    const scoped = effectiveScopedProject();
    return scoped !== null
      ? projectIdentityKey(scoped.environmentId, scoped.project.id)
      : null;
  });
  const activeSubagentThreadKey = computed<string | null>(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    // Topic Leads, Workers, and their descendants are shown exclusively inside the Topics
    // section of the main list, never duplicated inside the Projects/Threads list.
    if (topicThreadIdsByEnv().get(envId)?.has(threadId) === true) return null;
    if (props.registry.getTopicForThread(envId, threadId) !== null) return null;
    const entry = entries().find((item) => item.environmentId === envId);
    const thread = entry?.store.threads().find((item) => item.id === threadId);
    if (thread === undefined || !isSubagentChildThread(thread)) return null;
    return threadIdentityKey(envId, threadId);
  });
  const showProjectBadge = computed(() => effectiveScopedProject() === null);
  const unifiedSnoozedExpanded = computed(
    () => snoozeState().shelfExpanded || searchQuery().trim() !== "",
  );
  const unifiedSettledExpanded = computed(
    () => settledShelfExpanded() || searchQuery().trim() !== "",
  );
  const unifiedArchivedExpanded = computed(
    () => archivedShelfExpanded() || searchQuery().trim() !== "",
  );
  effect(() => {
    scopedProjectKey();
    settledVisibleCount.set(SETTLED_SHELF_PAGE_SIZE);
  });
  const unifiedSections = computed(() =>
    partitionSidebarThreadSections({
      environments: entries().map<SidebarThreadSectionEnvironment>((entry) => ({
        environmentId: entry.environmentId,
        environmentName: entry.saved.displayName,
        projects: entry.store.projects(),
        threads: entry.store
          .threads()
          .filter(
            (thread) =>
              isListedNonTopicThread(entry.environmentId, thread) ||
              isArchivedActiveTopicChild(entry.environmentId, thread),
          ),
      })),
      snoozedKeys: effectiveSnoozedKeys(),
      snoozeEntries: snoozeState().entries,
      scopedProjectKey: scopedProjectKey(),
      searchQuery: searchQuery(),
      threadFilter: threadFilter(),
      activeThreadKey: activeSubagentThreadKey(),
      settledVisibleCount: settledVisibleCount(),
      archivedTopicChildKeys: archivedActiveTopicChildKeys(),
    }),
  );
  const hasActiveScopeOrFilter = computed(
    () =>
      threadFilter() !== "all" ||
      effectiveScopedProject() !== null ||
      (!isUnifiedMode() &&
        (orgPrefs().projectGroupingMode !== "separate" ||
          orgPrefs().projectSortOrder === "manual")),
  );
  const singleEnvEntry = computed(() => {
    const list = entries();
    return list.length === 1 ? (list[0] ?? null) : null;
  });
  const singleEnvHasProjects = computed(() => {
    const single = singleEnvEntry();
    return single !== null && single.store.projects().length > 0;
  });
  const singleEnvConnectionState = computed<ConnectionState>(
    () => singleEnvEntry()?.store.connectionState() ?? "disconnected",
  );
  const theme = computed(() => props.registry.theme());
  const themeIcon = computed(() => themeIconName(theme()));

  const newThreadTarget = computed<{ environmentId: EnvironmentId; projectId: ProjectId } | null>(
    () => {
      const currentEntries = entries();
      const activeEnvId = props.registry.activeEnvironmentId();
      const activeProjId = props.registry.activeProjectId();
      if (activeEnvId !== null && activeProjId !== null) {
        const activeEntry = currentEntries.find((e) => e.environmentId === activeEnvId);
        if (activeEntry?.store.projects().some((p) => p.id === activeProjId) === true) {
          return { environmentId: activeEnvId, projectId: activeProjId };
        }
      }
      const scoped = effectiveScopedProject();
      if (scoped !== null) {
        return { environmentId: scoped.environmentId, projectId: scoped.project.id };
      }
      if (activeEnvId !== null) {
        const activeEntry = currentEntries.find((e) => e.environmentId === activeEnvId);
        const first = activeEntry?.store.projects()[0];
        if (first !== undefined) {
          return { environmentId: activeEnvId, projectId: first.id };
        }
      }
      for (const entry of currentEntries) {
        const first = entry.store.projects()[0];
        if (first !== undefined) {
          return { environmentId: entry.environmentId, projectId: first.id };
        }
      }
      return null;
    },
  );
  const newMenuOpen = signal(false);
  const newThreadInProjects = computed(() => {
    const currentEntries = entries();
    const showEnv = currentEntries.length > 1;
    return currentEntries.flatMap((entry) =>
      entry.store.projects().map((project) => ({
        key: `${entry.environmentId}:${project.id}`,
        environmentId: entry.environmentId,
        projectId: project.id,
        label: showEnv ? `${project.title} · ${entry.saved.displayName}` : project.title,
      })),
    );
  });

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  let lastOpenAddProjectSignal = props.openAddProjectSignal?.() ?? 0;
  effect(() => {
    const value = props.openAddProjectSignal?.();
    if (value === undefined || value === lastOpenAddProjectSignal) return;
    lastOpenAddProjectSignal = value;
    const targetEnvId = effectiveScopedProject()?.environmentId ?? defaultEnvId();
    if (targetEnvId !== null) {
      lastAddProjectTrigger = headerAddProjectRef;
      addProjectInitialMode.set("path");
      addProjectEnvId.set(targetEnvId);
    }
  });

  effect(() => {
    let active = true;
    void loadCollapsedProjects()
      .then((loaded) => {
        if (active) collapsedProjects.set(loaded);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  });

  effect(() => {
    let active = true;
    const nowMs = currentNowMs();
    snoozeNowMs.set(nowMs);
    void loadSnoozeState(snoozeStorageAdapter(), nowMs)
      .then((loaded) => {
        if (!active) return;
        snoozeState.set(loaded.state);
        if (loaded.expiredEntries.length > 0) {
          const nextWoke = { ...wokeByKey() };
          for (const rec of loaded.expiredEntries) {
            nextWoke[threadIdentityKey(rec.environmentId, rec.threadId)] = rec.snoozedUntil;
          }
          wokeByKey.set(nextWoke);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  });

  effect(() => onEnvironmentForgotten((environmentId) => {
    notificationCoordinator.handleEnvironmentForgotten(environmentId);
    const current = snoozeState();
    const keys = Object.keys(current.entries).filter(key => current.entries[key]?.environmentId === environmentId);
    if (keys.length) snoozeState.set({ ...current, entries: removeSnoozeKeys(current.entries, keys).entries });
    const woke = { ...wokeByKey() };
    for (const key of Object.keys(woke)) {
      if (JSON.parse(key)[0] === environmentId) delete woke[key];
    }
    wokeByKey.set(woke);
    if (snoozeDialogTarget()?.entries.some(item => item.environmentId === environmentId)) {
      snoozeDialogTarget.set(null);
    }
  }));

  effect(() => {
    const activeEntries = snoozeState().entries;
    const nowMs = snoozeNowMs();
    const delay = computeSnoozeTickDelayMs(activeEntries, nowMs);
    if (delay === null) return;
    const timer = setTimeout(() => {
      snoozeNowMs.set(currentNowMs());
    }, delay);
    return () => clearTimeout(timer);
  });

  effect(() => {
    const current = snoozeState();
    const nowMs = snoozeNowMs();
    const pruned = pruneExpiredSnoozeEntries(current.entries, nowMs, threadsByEnv());
    if (!pruned.changed) return;
    const nextState: PersistedSnoozeState = {
      entries: pruned.entries,
      shelfExpanded: current.shelfExpanded,
    };
    snoozeState.set(nextState);
    void saveSnoozeState(nextState, snoozeStorageAdapter());
    if (pruned.expiredEntries.length > 0) {
      const nextWoke = { ...wokeByKey() };
      for (const rec of pruned.expiredEntries) {
        nextWoke[threadIdentityKey(rec.environmentId, rec.threadId)] = rec.snoozedUntil;
      }
      wokeByKey.set(nextWoke);
    }
  });

  effect(() => {
    const host = globalThis as {
      window?: {
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      };
    };
    const win = host.window;
    if (!win?.addEventListener || !win.removeEventListener) return;
    const onFocus = () => {
      notificationPermission.set(notificationCapabilities.getPermission());
      notificationCoordinator.handleWindowFocus();
    };
    win.addEventListener("focus", onFocus);
    return () => win.removeEventListener?.("focus", onFocus);
  });

  effect(() => {
    if (!hasNotificationSound(notificationPrefs().mode)) return;
    const host = globalThis as {
      document?: {
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      };
    };
    const doc = host.document;
    if (!doc?.addEventListener || !doc.removeEventListener) return;
    const onGesture = () => notificationCapabilities.unlockAudio();
    doc.addEventListener("pointerdown", onGesture);
    doc.addEventListener("keydown", onGesture);
    return () => {
      doc.removeEventListener?.("pointerdown", onGesture);
      doc.removeEventListener?.("keydown", onGesture);
    };
  });

  effect(() => {
    const currentEntries = entries();
    const prefs = notificationPrefs();
    const activeEnvironmentId = props.registry.activeEnvironmentId();
    const activeThreadId = props.registry.activeThreadId();
    const scoped = effectiveScopedProject();
    const currentSnoozeEntries = snoozeState().entries;
    const nowMs = currentNowMs();
    notificationCoordinator.observe({
      environments: currentEntries.map((entry) => ({
        environmentId: entry.environmentId,
        connectionState: entry.store.connectionState(),
        threads: entry.store.threads(),
        getThreadDetail: (threadId) => entry.store.getThreadDetail(threadId),
        isThreadUnread: (threadId) => entry.store.isThreadUnread(threadId),
        shellHydrated: entry.store.shellHydrated(),
        pendingAttention: entry.store.pendingAttention(),
        topicTitle: (topicId) =>
          topicId === undefined
            ? null
            : (entry.store.topics().find((topic) => topic.id === topicId)?.title ?? null),
      })),
      activeEnvironmentId,
      activeThreadId,
      scopedProject:
        scoped === null
          ? null
          : { environmentId: scoped.environmentId, projectId: scoped.project.id },
      snoozeEntries: currentSnoozeEntries,
      nowMs,
      preferences: prefs,
    });
  });

  const toggleProjectCollapsed = (environmentId: EnvironmentId, projectId: ProjectId) => {
    rowMoveGuard.recordUserInput();
    const key = `${environmentId}:${projectId}`;
    const next = {
      ...collapsedProjects(),
      [key]: collapsedProjects()[key] !== true,
    };
    collapsedProjects.set(next);
    void saveCollapsedProjects(next).catch((error) => {
      sidebarError.set(describeError(error));
    });
  };

  const toggleGroupCollapsed = (groupKey: string) => {
    rowMoveGuard.recordUserInput();
    updateOrgPrefs((current) => {
      const nextCollapsed = { ...current.collapsedGroups };
      if (nextCollapsed[groupKey] === true) {
        delete nextCollapsed[groupKey];
      } else {
        nextCollapsed[groupKey] = true;
      }
      return { ...current, collapsedGroups: nextCollapsed };
    });
  };

  const setThreadListMode = (mode: SidebarThreadListMode) => {
    rowMoveGuard.recordUserInput();
    updateOrgPrefs((current) => ({ ...current, threadListMode: mode }));
  };

  const toggleSettledShelf = () => {
    rowMoveGuard.recordUserInput();
    const next = !settledShelfExpanded();
    settledShelfExpanded.set(next);
    saveSettledShelfExpanded(next, props.organizationStorage);
  };

  const toggleArchivedShelf = () => {
    rowMoveGuard.recordUserInput();
    archivedShelfExpanded.set(!archivedShelfExpanded());
  };

  const showMoreSettled = () => {
    rowMoveGuard.recordUserInput();
    settledVisibleCount.set(settledVisibleCount() + SETTLED_SHELF_PAGE_SIZE);
  };

  const setGroupingMode = (mode: SidebarProjectGroupingMode) => {
    rowMoveGuard.recordUserInput();
    updateOrgPrefs((current) => ({ ...current, projectGroupingMode: mode }));
  };

  const setProjectSortOrder = (sortOrder: SidebarProjectSortOrder) => {
    rowMoveGuard.recordUserInput();
    updateOrgPrefs((current) => {
      if (sortOrder !== "manual") {
        return { ...current, projectSortOrder: sortOrder };
      }
      const seedKeys =
        current.projectGroupingMode === "separate"
          ? entries().flatMap((entry) =>
              sortSidebarProjectEntries(
                entry.store
                  .projects()
                  .map((project) =>
                    makeSidebarProjectEntry(
                      entry.environmentId,
                      entry.saved.displayName,
                      entry.store.connectionState(),
                      project,
                    ),
                  ),
                threadsByEnv(),
                current.projectSortOrder,
                current.manualProjectOrder,
              ).map((item) => item.identityKey),
            )
          : groupedProjects().flatMap((group) => group.members.map((m) => m.identityKey));
      return {
        ...current,
        projectSortOrder: "manual",
        manualProjectOrder: ensureManualOrderSeeded(current.manualProjectOrder, seedKeys),
      };
    });
  };

  const resetManualProjectOrder = () => {
    updateOrgPrefs((current) => ({
      ...current,
      manualProjectOrder: [],
    }));
  };

  const setProjectGroupingOverride = (
    overrideKey: string,
    selection: SidebarProjectGroupingMode | "inherit",
  ) => {
    updateOrgPrefs((current) => ({
      ...current,
      projectGroupingOverrides: withProjectGroupingOverride(
        current.projectGroupingOverrides,
        overrideKey,
        selection,
      ),
    }));
  };

  const moveProjectRows = (
    visibleKeyRows: ReadonlyArray<readonly string[]>,
    fromIndex: number,
    direction: "up" | "down",
  ) => {
    updateOrgPrefs((current) => {
      const seeded = ensureManualOrderSeeded(
        current.manualProjectOrder,
        visibleKeyRows.flat(),
      );
      const moved = moveProjectInOrder(seeded, visibleKeyRows, fromIndex, direction);
      if (moved === null) return current;
      return {
        ...current,
        projectSortOrder: "manual",
        manualProjectOrder: moved,
      };
    });
  };

  const clearIncompatibleScope = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => {
    const scoped = scopedProjectTarget();
    if (
      scoped !== null &&
      (scoped.environmentId !== environmentId || scoped.projectId !== projectId)
    ) {
      scopedProjectTarget.set(null);
    }
  };

  const createThread = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => {
    const store = props.registry.getStore(environmentId);
    if (store === null) {
      sidebarError.set("Pair and connect a server before creating a thread.");
      return;
    }
    if (!store.projects().some((p) => p.id === projectId)) {
      sidebarError.set("Selected project no longer exists on this server.");
      return;
    }
    sidebarError.set(null);
    const threadId = crypto.randomUUID();
    const modelSelection =
      props.registry.getPreferredModelForProject(environmentId, projectId) ??
      resolvePiModelSelection(store);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadCreate",
        threadId,
        projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: "shared",
      });
      clearIncompatibleScope(environmentId, projectId);
      props.registry.navigate({ page: "chat", environmentId, projectId, threadId });
      props.onOpenPage?.("chat");
    } catch (error) {
      sidebarError.set(describeError(error));
    }
  };

  const createGlobalThread = () => {
    const target = newThreadTarget();
    if (target === null) return;
    void createThread(target.environmentId, target.projectId);
  };

  const cycleTheme = () => {
    const next = nextTheme(theme());
    void props.registry.setTheme(next).catch((error) => {
      sidebarError.set(describeError(error));
    });
  };

  const createScratchProject = async (environmentId: EnvironmentId) => {
    sidebarError.set(null);
    try {
      const response = await props.registry.ensureScratchProject(environmentId);
      clearIncompatibleScope(environmentId, response.project.id);
      props.registry.selectEnvironmentProjectThread(
        environmentId,
        response.project.id,
        null,
      );
    } catch (error) {
      sidebarError.set(describeError(error));
    }
  };

  const openAddProjectDialog = (
    envId?: EnvironmentId | null,
    initialMode: AddProjectEntryMode = "path",
    triggerRef?: ViewRef | null,
  ) => {
    const targetEnvId = envId ?? effectiveScopedProject()?.environmentId ?? defaultEnvId();
    if (targetEnvId === null) {
      sidebarError.set("Pair and connect a server before adding a project.");
      return;
    }
    lastAddProjectTrigger = triggerRef ?? headerAddProjectRef;
    addProjectInitialMode.set(initialMode);
    scopeMenuOpen.set(false);
    addProjectEnvId.set(targetEnvId);
  };

  const openProjectSettingsFor = (environmentId: EnvironmentId, projectId: ProjectId) => {
    props.registry.selectEnvironmentProjectThread(environmentId, projectId, null);
    props.onOpenProjectSettings?.(projectId);
  };

  const visibleEntries = computed(() => {
    const scoped = effectiveScopedProject();
    if (scoped === null) return entries();
    return entries().filter((entry) => entry.environmentId === scoped.environmentId);
  });

  const scopedThreadsForCounts = computed(() => {
    const scoped = effectiveScopedProject();
    const items: Array<{ environmentId: EnvironmentId; thread: ThreadShell }> = [];
    for (const entry of entries()) {
      if (scoped !== null && entry.environmentId !== scoped.environmentId) continue;
      for (const thread of entry.store.threads()) {
        if (
          !isListedNonTopicThread(entry.environmentId, thread) &&
          !isArchivedActiveTopicChild(entry.environmentId, thread)
        ) {
          continue;
        }
        if (scoped !== null && thread.projectId !== scoped.project.id) continue;
        items.push({ environmentId: entry.environmentId, thread });
      }
    }
    return items;
  });

  const filterCounts = computed(() =>
    computeSidebarFilterCounts(
      scopedThreadsForCounts(),
      snoozeState().entries,
      snoozeNowMs(),
    ),
  );

  const snoozedShelfEntries = computed<SidebarVisibleThreadEntry[]>(() => {
    const scoped = effectiveScopedProject();
    const snoozedKeys = effectiveSnoozedKeys();
    if (snoozedKeys.size === 0) return [];
    const rawQuery = searchQuery().trim().toLowerCase();
    const stateEntries = snoozeState().entries;
    const list: SidebarVisibleThreadEntry[] = [];
    for (const entry of entries()) {
      if (scoped !== null && entry.environmentId !== scoped.environmentId) continue;
      const projectTitles = new Map<ProjectId, string>();
      for (const project of entry.store.projects()) {
        projectTitles.set(project.id, project.title);
      }
      for (const thread of entry.store.threads()) {
        if (!isListedNonTopicThread(entry.environmentId, thread)) continue;
        if (scoped !== null && thread.projectId !== scoped.project.id) continue;
        if (thread.archivedAt !== null) continue;
        if (thread.lineage.relationshipToParent === "subagent") continue;
        const key = threadIdentityKey(entry.environmentId, thread.id);
        if (!snoozedKeys.has(key)) continue;
        if (rawQuery !== "") {
          const projectTitle =
            thread.projectId !== null ? (projectTitles.get(thread.projectId) ?? "") : "";
          const matched =
            thread.title.toLowerCase().includes(rawQuery) ||
            (thread.latestMessagePreview ?? "").toLowerCase().includes(rawQuery) ||
            (thread.workspace?.branch ?? "").toLowerCase().includes(rawQuery) ||
            projectTitle.toLowerCase().includes(rawQuery);
          if (!matched) continue;
        }
        list.push({
          key,
          domId: safeDomToken(key),
          environmentId: entry.environmentId,
          environmentName: entry.saved.displayName,
          projectId: thread.projectId,
          scopeKey:
            thread.projectId !== null
              ? projectIdentityKey(entry.environmentId, thread.projectId)
              : `topic-thread:${entry.environmentId}:${thread.id}`,
          thread,
        });
      }
    }
    list.sort((a, b) => {
      const aWake = Date.parse(
        resolveEffectiveSnoozedUntil(a.thread, stateEntries[a.key], snoozeNowMs()) ?? "",
      );
      const bWake = Date.parse(
        resolveEffectiveSnoozedUntil(b.thread, stateEntries[b.key], snoozeNowMs()) ?? "",
      );
      const aValid = Number.isFinite(aWake) ? aWake : Number.POSITIVE_INFINITY;
      const bValid = Number.isFinite(bWake) ? bWake : Number.POSITIVE_INFINITY;
      if (aValid !== bValid) return aValid - bValid;
      return a.thread.title.localeCompare(b.thread.title);
    });
    return list;
  });

  const showSnoozedShelf = computed(
    () => !isUnifiedMode() && threadFilter() === "all" && snoozedShelfEntries().length > 0,
  );
  const archivedDockEntries = computed(() => unifiedSections().archived);
  const showArchivedDock = computed(
    () => entries().length > 0 && threadFilter() === "all" && archivedDockEntries().length > 0,
  );

  const orderedVisibleThreads = computed<SidebarVisibleThreadEntry[]>(() => {
    const topicWorkers = topicNavigableEntries().filter(
      (entry) => !topicLeadThreadKeys().has(entry.key),
    );
    if (isUnifiedMode()) {
      const sections = unifiedSections();
      return [
        ...topicWorkers,
        ...getVisibleUnifiedEntries(sections, {
          threadFilter: threadFilter(),
          snoozedExpanded: unifiedSnoozedExpanded(),
          settledExpanded: unifiedSettledExpanded(),
          archivedExpanded: showArchivedDock() && unifiedArchivedExpanded(),
        }),
      ];
    }
    const base = buildOrderedVisibleThreadEntries({
      environments: entries().map((entry) => ({
        environmentId: entry.environmentId,
        environmentName: entry.saved.displayName,
        connectionState: entry.store.connectionState(),
        projects: entry.store.projects(),
      })),
      threadsByEnv: listedThreadsByEnv(),
      orgPrefs: orgPrefs(),
      searchQuery: searchQuery(),
      threadFilter: threadFilter(),
      scopedProject: effectiveScopedProject()
        ? {
            environmentId: effectiveScopedProject()!.environmentId,
            projectId: effectiveScopedProject()!.project.id,
          }
        : null,
      collapsedProjects: collapsedProjects(),
      activeEnvironmentId: props.registry.activeEnvironmentId(),
      groupedProjects: groupedProjects(),
      snoozedKeys: effectiveSnoozedKeys(),
      collapsedThreadKeys: collapsedThreadKeys(),
    });
    const extra: SidebarVisibleThreadEntry[] = [];
    if (showSnoozedShelf() && snoozeState().shelfExpanded) {
      extra.push(...snoozedShelfEntries());
    }
    if (showArchivedDock() && unifiedArchivedExpanded()) {
      extra.push(...archivedDockEntries());
    }
    return [...topicWorkers, ...base, ...extra];
  });
  const orderedNavigableThreads = computed<SidebarVisibleThreadEntry[]>(() => {
    const topicRows = topicNavigableEntries();
    if (topicRows.length === 0) return orderedVisibleThreads();
    const topicKeySet = new Set(topicRows.map((item) => item.key));
    const rest = orderedVisibleThreads().filter((item) => !topicKeySet.has(item.key));
    return [...topicRows, ...rest];
  });
  const orderedNavigableKeys = computed<string[]>(() =>
    orderedNavigableThreads().map((item) => item.key),
  );
  const navigableThreadByKey = computed<Map<string, SidebarVisibleThreadEntry>>(() => {
    const map = new Map<string, SidebarVisibleThreadEntry>();
    for (const item of orderedNavigableThreads()) map.set(item.key, item);
    return map;
  });
  const {
    selectionState,
    selectionMode,
    rangeMode,
    bulkProgress,
    bulkFeedback,
    orderedVisibleKeys,
    selectedVisibleTargets,
    bulkSummary,
    selectedCount,
    selectionBarVisible,
    clearSelection,
    enterSelectionMode,
    handleThreadPress,
    handleThreadToggleSelect,
    handleThreadLongPressSelect,
    selectAllVisible,
    toggleRangeMode,
    cancelBulkOperation,
    executeBulkAction,
    requestBulkDelete,
  } = createSidebarBulkSelection({
    props,
    rowMoveGuard,
    orderedVisibleThreads,
    effectiveSnoozedKeys,
    wokeByKey,
    unsnoozeLocalKeys: (keys) => unsnoozeLocalKeys(keys),
    deleteThreadsTarget,
  });

  const toggleSnoozedShelf = () => {
    rowMoveGuard.recordUserInput();
    const current = snoozeState();
    const next: PersistedSnoozeState = {
      entries: current.entries,
      shelfExpanded: !current.shelfExpanded,
    };
    snoozeState.set(next);
    void saveSnoozeState(next, snoozeStorageAdapter());
  };

  const openSnoozeDialog = (
    targetEntries: SidebarVisibleThreadEntry[],
    initialView: SnoozeDialogInitialView,
    triggerRef?: ViewRef | null,
  ) => {
    rowMoveGuard.recordUserInput();
    const eligible = targetEntries.filter((entry) => canSnoozeLocal(entry.thread));
    if (eligible.length === 0) {
      bulkFeedback.set({
        tone: "warning",
        message: "Selected threads cannot be snoozed while archived or awaiting approval.",
      });
      return;
    }
    snoozeTriggerRef = triggerRef ?? null;
    snoozeTriggerThreadKey = eligible.length === 1 ? eligible[0]!.key : null;
    const currentRecord =
      eligible.length === 1 ? resolveSnoozeRecordForKey(eligible[0]!.key) : undefined;
    const currentSnoozedUntil =
      currentRecord !== undefined && effectiveSnoozedKeys().has(eligible[0]!.key)
        ? currentRecord.snoozedUntil
        : null;
    snoozeDialogTarget.set({
      initialView,
      entries: eligible,
      currentSnoozedUntil,
    });
  };

  const applyServerSnooze = async (
    targetEntries: readonly SidebarVisibleThreadEntry[],
    snoozedUntil: string,
  ) => {
    rowMoveGuard.recordUserInput();
    const nowMs = currentNowMs();
    snoozeNowMs.set(nowMs);
    const eligible = targetEntries.filter((entry) => canSnoozeLocal(entry.thread));
    if (eligible.length === 0) return;

    const results = await Promise.all(
      eligible.map(async (entry) => {
        try {
          const receipt = await props.registry.snoozeThread(
            entry.environmentId,
            entry.thread.id,
            snoozedUntil,
          );
          if (receipt.status !== "accepted") {
            return { entry, ok: false as const, error: receipt.error ?? "Server rejected snooze." };
          }
          return { entry, ok: true as const };
        } catch (err) {
          return { entry, ok: false as const, error: describeError(err) };
        }
      }),
    );

    const succeeded = results.filter((r) => r.ok).map((r) => r.entry);
    const failed = results.filter((r) => !r.ok);

    if (succeeded.length > 0) {
      const current = snoozeState();
      const { entries: prunedEntries, removedCount } = removeSnoozeKeys(
        current.entries,
        succeeded.map((entry) => entry.key),
      );
      if (removedCount > 0) {
        const nextState: PersistedSnoozeState = {
          entries: prunedEntries,
          shelfExpanded: current.shelfExpanded,
        };
        snoozeState.set(nextState);
        void saveSnoozeState(nextState, snoozeStorageAdapter());
      }

      const woke = wokeByKey();
      let wokeChanged = false;
      const nextWoke = { ...woke };
      for (const entry of succeeded) {
        if (nextWoke[entry.key] !== undefined) {
          delete nextWoke[entry.key];
          wokeChanged = true;
        }
      }
      if (wokeChanged) wokeByKey.set(nextWoke);
    }

    const label = snoozeWakeLabel(snoozedUntil, nowMs);
    const count = succeeded.length;
    const leavesVisibleView =
      threadFilter() !== "snoozed" &&
      !(isUnifiedMode() ? unifiedSnoozedExpanded() : snoozeState().shelfExpanded);
    let deselectedCount = 0;
    if (count > 0 && leavesVisibleView) {
      const currentSel = selectionState();
      const targetKeys = succeeded.map((entry) => entry.key);
      const nextSel = removeFromSelection(currentSel, targetKeys);
      deselectedCount = currentSel.selectedKeys.size - nextSel.selectedKeys.size;
      if (deselectedCount > 0 || nextSel.anchorKey !== currentSel.anchorKey) {
        selectionState.set(nextSel);
        if (nextSel.anchorKey === null) rangeMode.set(false);
        if (nextSel.selectedKeys.size === 0 && !selectionMode()) {
          rangeMode.set(false);
        }
      }
    }
    const selNote =
      deselectedCount > 0
        ? ` Removed ${deselectedCount} from selection.`
        : "";
    if (failed.length > 0) {
      bulkFeedback.set({
        tone: "warning",
        message:
          count === 0
            ? `Could not snooze: ${failed[0]!.error}`
            : `Snoozed ${count}; failed ${failed.length}: ${failed[0]!.error}`,
      });
      return;
    }
    bulkFeedback.set({
      tone: "info",
      message:
        count === 1
          ? `Snoozed “${succeeded[0]!.thread.title}” (${label === "∞" ? "until unsnoozed" : label}).${selNote}`
          : `Snoozed ${count} threads (${label === "∞" ? "until unsnoozed" : label}).${selNote}`,
    });
  };

  const unsnoozeLocalKeys = (keys: readonly string[]) => {
    rowMoveGuard.recordUserInput();
    if (keys.length === 0) return;

    const current = snoozeState();
    const { entries: nextEntries, removedCount } = removeSnoozeKeys(current.entries, keys);
    if (removedCount > 0) {
      const nextState: PersistedSnoozeState = {
        entries: nextEntries,
        shelfExpanded: current.shelfExpanded,
      };
      snoozeState.set(nextState);
      void saveSnoozeState(nextState, snoozeStorageAdapter());
    }

    const serverTargets: { environmentId: EnvironmentId; thread: ThreadShell }[] = [];
    for (const key of keys) {
      const found = findThreadByKey(key);
      if (found !== null && found.thread.snoozedUntil !== undefined) {
        serverTargets.push(found);
      }
    }
    if (serverTargets.length > 0) {
      void Promise.all(
        serverTargets.map(({ environmentId, thread }) =>
          props.registry.unsnoozeThread(environmentId, thread.id).catch((err) => {
            bulkFeedback.set({
              tone: "warning",
              message: `Could not unsnooze “${thread.title}”: ${describeError(err)}`,
            });
          }),
        ),
      );
    }

    const totalCount = Math.max(removedCount, serverTargets.length);
    if (totalCount === 0) return;
    let deselectedCount = 0;
    if (threadFilter() === "snoozed") {
      const currentSel = selectionState();
      const nextSel = removeFromSelection(currentSel, keys);
      deselectedCount = currentSel.selectedKeys.size - nextSel.selectedKeys.size;
      if (deselectedCount > 0 || nextSel.anchorKey !== currentSel.anchorKey) {
        selectionState.set(nextSel);
        if (nextSel.anchorKey === null) rangeMode.set(false);
      }
    }
    const selNote =
      deselectedCount > 0
        ? ` Removed ${deselectedCount} from selection.`
        : "";
    bulkFeedback.set({
      tone: "info",
      message:
        totalCount === 1
          ? `Restored 1 thread from snooze.${selNote}`
          : `Restored ${totalCount} threads from snooze.${selNote}`,
    });
  };

  const restoreFocusAfterSnoozeDialog = (didMutate: boolean) => {
    const triggerRef = snoozeTriggerRef;
    const threadKey = snoozeTriggerThreadKey;
    snoozeTriggerRef = null;
    snoozeTriggerThreadKey = null;
    setTimeout(() => {
      if (!didMutate) {
        (triggerRef ?? scopeTriggerRef)?.focus();
        return;
      }
      if (threadKey !== null) {
        const isSnoozed = effectiveSnoozedKeys().has(threadKey);
        const shelfOpen = isUnifiedMode()
          ? unifiedSnoozedExpanded()
          : snoozeState().shelfExpanded;
        if (isSnoozed && !shelfOpen && threadFilter() !== "snoozed") {
          (snoozedShelfHeaderRef ?? scopeTriggerRef)?.focus();
          return;
        }
        if (!isSnoozed && threadFilter() === "snoozed") {
          (scopeTriggerRef)?.focus();
          return;
        }
      } else if (
        (showSnoozedShelf() && !snoozeState().shelfExpanded) ||
        (isUnifiedMode() &&
          unifiedSections().snoozed.length > 0 &&
          !unifiedSnoozedExpanded())
      ) {
        (snoozedShelfHeaderRef ?? scopeTriggerRef)?.focus();
        return;
      }
      (triggerRef ?? snoozedShelfHeaderRef ?? scopeTriggerRef)?.focus();
    }, 0);
  };

  const bulkMenuEntries = computed<SidebarMenuEntry[]>(() => {
    const { targets } = resolveVisibleBulkTargets(
      selectionState().selectedKeys,
      orderedVisibleThreads(),
    );
    if (targets.length === 0) return [];
    const summary = summarizeBulkSelection(targets, effectiveSnoozedKeys());
    return buildBulkMenuEntries({
      summary,
      visibleTotal: orderedVisibleKeys().length,
      busy: bulkProgress() !== null,
      onSettle: () => void executeBulkAction("settle"),
      onUnsettle: () => void executeBulkAction("unsettle"),
      onPin: () => void executeBulkAction("pin"),
      onUnpin: () => void executeBulkAction("unpin"),
      onSnooze: () => openSnoozeDialog(targets, "presets", bulkSnoozeButtonRef),
      onUnsnooze: () =>
        unsnoozeLocalKeys(
          targets
            .filter((item) => effectiveSnoozedKeys().has(item.key))
            .map((item) => item.key),
        ),
      onFork: () => void executeBulkAction("fork"),
      onArchive: () => void executeBulkAction("archive"),
      onRestore: () => void executeBulkAction("unarchive"),
      onCopyIds: () => void executeBulkAction("copyIds"),
      onDelete: () => requestBulkDelete(),
      onSelectAll: selectAllVisible,
      onClearSelection: () => clearSelection(true),
    });
  });

  const selectionContext = {
    selectionMode,
    rangeMode,
    selectionState,
    bulkBusy: computed(() => bulkProgress() !== null),
    bulkMenuEntries,
    activePage: props.activePage,
    vimActive: computed(() => props.vimActive?.() ?? false),
    vimCursorKey: computed(() => props.vimCursorKey?.() ?? null),
    onRecordUserInput: () => rowMoveGuard.recordUserInput(),
    onThreadPress: handleThreadPress,
    onToggleSelect: handleThreadToggleSelect,
    onLongPressSelect: handleThreadLongPressSelect,
    onEnterSelectionMode: enterSelectionMode,
  };

  let sidebarListRef: ListRef | undefined;
  const scrollSidebarToThreadKey = (threadKey: string) => {
    const rows = sidebarListRows();
    const index = rows.findIndex((row) => {
      if (row.kind === "unified_thread" || row.kind === "snoozed_shelf_thread") {
        return row.entry.key === threadKey;
      }
      if (row.kind === "tree_thread") {
        return threadIdentityKey(row.environmentId, row.row.thread.id) === threadKey;
      }
      return false;
    });
    if (index >= 0) {
      sidebarListRef?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    }
  };

  if (props.onVimController !== undefined) {
    const navigableOpenThreadKey = (): string | null => {
      const envId = props.registry.activeEnvironmentId();
      const threadId = props.registry.activeThreadId();
      if (envId === null || threadId === null) return null;
      const key = threadIdentityKey(envId, threadId);
      return navigableThreadByKey().has(key) ? key : null;
    };
    const moveCursor = (delta: number): string | null => {
      const keys = orderedNavigableKeys();
      if (keys.length === 0) return null;
      const current = props.vimCursorKey?.() ?? navigableOpenThreadKey();
      const baseIndex = current !== null ? keys.indexOf(current) : -1;
      const startIndex = baseIndex >= 0 ? baseIndex : 0;
      const nextIndex = Math.max(0, Math.min(keys.length - 1, startIndex + delta));
      const nextKey = keys[nextIndex] ?? null;
      if (nextKey !== null) {
        props.onVimCursorKeyChange?.(nextKey);
        scrollSidebarToThreadKey(nextKey);
      }
      return nextKey;
    };
    const jumpTop = (): string | null => {
      const keys = orderedNavigableKeys();
      const first = keys[0] ?? null;
      if (first !== null) {
        props.onVimCursorKeyChange?.(first);
        scrollSidebarToThreadKey(first);
      }
      return first;
    };
    const jumpBottom = (): string | null => {
      const keys = orderedNavigableKeys();
      const last = keys[keys.length - 1] ?? null;
      if (last !== null) {
        props.onVimCursorKeyChange?.(last);
        scrollSidebarToThreadKey(last);
      }
      return last;
    };
    const openCursor = (): boolean => {
      const key = props.vimCursorKey?.() ?? navigableOpenThreadKey();
      if (key === null) return false;
      const entry = navigableThreadByKey().get(key);
      if (entry === undefined) return false;
      if (topicLeadThreadKeys().has(entry.key)) {
        props.registry.navigate({
          page: "chat",
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          threadId: entry.thread.id,
        });
        props.onOpenPage?.("chat");
        return true;
      }
      handleThreadPress(entry);
      return true;
    };
    const createNewThread = (): boolean => {
      if (newThreadTarget() === null) return false;
      createGlobalThread();
      return true;
    };
    props.onVimController({
      moveCursor,
      jumpTop,
      jumpBottom,
      openCursor,
      createNewThread,
      getCursorKey: () => props.vimCursorKey?.() ?? null,
    });
    cleanup(() => props.onVimController?.(null));
  }

  const snoozeContext: SidebarSnoozeContext = {
    nowMs: snoozeNowMs,
    recordForKey: resolveSnoozeRecordForKey,
    isKeySnoozed: (key) => effectiveSnoozedKeys().has(key),
    snoozedKeys: effectiveSnoozedKeys,
    wokeAtForKey: (key) => wokeByKey()[key] ?? null,
    onOpenSnooze: (entry, initialView, triggerRef) =>
      openSnoozeDialog([entry], initialView, triggerRef),
    onSnoozePreset: (entry, snoozedUntil) => void applyServerSnooze([entry], snoozedUntil),
    onUnsnooze: (key) => unsnoozeLocalKeys([key]),
    onOpenGroupDialog: (request) => threadGroupDialogTarget.set(request),
  };

  const handleSidebarEscape = (): boolean => {
    if (
      scopeMenuOpen() ||
      deleteProjectTarget() !== null ||
      deleteThreadsTarget() !== null ||
      snoozeDialogTarget() !== null ||
      threadGroupDialogTarget() !== null ||
      addProjectEnvId() !== null
    ) {
      return false;
    }
    if (rangeMode()) {
      rowMoveGuard.recordUserInput();
      rangeMode.set(false);
      return true;
    }
    if (bulkProgress() !== null) {
      cancelBulkOperation();
      return true;
    }
    if (selectionMode() || selectionState().selectedKeys.size > 0) {
      rowMoveGuard.recordUserInput();
      clearSelection(true);
      return true;
    }
    return false;
  };

  const escapeHandlesSelection = computed(
    () =>
      !scopeMenuOpen() &&
      deleteProjectTarget() === null &&
      deleteThreadsTarget() === null &&
      snoozeDialogTarget() === null &&
      addProjectEnvId() === null &&
      (rangeMode() ||
        bulkProgress() !== null ||
        selectionMode() ||
        selectionState().selectedKeys.size > 0),
  );

  effect(() => {
    if (!escapeHandlesSelection()) return;
    const unbind = keymap.bind(
      "escape",
      () => {
        handleSidebarEscape();
      },
      { when: "notEditing", repeat: false },
    );
    return () => unbind();
  });

  const sidebarListRows = computed<SidebarListRow[]>(() => {
    const activeEnvId = props.registry.activeEnvironmentId();
    const mapEnv = (entry: ReturnType<typeof entries>[number]): SidebarListEnvironmentInput => ({
      environmentId: entry.environmentId,
      displayName: entry.saved.displayName,
      hostPort: formatHostPort(entry.saved),
      connectionState: entry.store.connectionState(),
      shellHydrated: entry.store.shellHydrated(),
      isActiveEnvironment: activeEnvId === entry.environmentId,
      projects: entry.store.projects(),
    });
    const scoped = effectiveScopedProject();
    return buildSidebarListRows({
      environments: entries().map(mapEnv),
      visibleEnvironments: visibleEntries().map(mapEnv),
      allProjectCount: allProjectEntries().length,
      isUnifiedMode: isUnifiedMode(),
      orgPrefs: orgPrefs(),
      searchQuery: searchQuery(),
      threadFilter: threadFilter(),
      scopedProject:
        scoped !== null
          ? { environmentId: scoped.environmentId, projectId: scoped.project.id }
          : null,
      showProjectBadge: showProjectBadge(),
      hasNewThreadTarget: newThreadTarget() !== null,
      defaultEnvId: defaultEnvId(),
      unifiedSections: unifiedSections(),
      unifiedSnoozedExpanded: unifiedSnoozedExpanded(),
      unifiedSettledExpanded: unifiedSettledExpanded(),
      visibleProjectGroups: visibleProjectGroups(),
      visibleGroupKeyRows: visibleGroupKeyRows(),
      threadsByEnv: listedThreadsByEnv(),
      collapsedProjects: collapsedProjects(),
      collapsedThreadKeys: collapsedThreadKeys(),
      topicsSection: topicsSection(),
      snoozedKeys: effectiveSnoozedKeys(),
      showBottomSnoozedShelf: showSnoozedShelf(),
      bottomSnoozedExpanded: snoozeState().shelfExpanded,
      snoozedShelfEntries: snoozedShelfEntries(),
    });
  });

  const openEnvAddProject = (environmentId: EnvironmentId, triggerRef?: ViewRef | null) => {
    if (addProjectEnvId() === environmentId) {
      addProjectEnvId.set(null);
      return;
    }
    lastAddProjectTrigger = triggerRef ?? headerAddProjectRef;
    addProjectInitialMode.set("path");
    addProjectEnvId.set(environmentId);
  };

  return (
    <View
      class="h-full flex-1 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
      onKeyDown={(event) => {
        if (event.isComposing) return;
        rowMoveGuard.recordUserInput();
      }}
    >
      <ContextMenu
        presentation="popover"
        class="shrink-0"
        popupClass={SIDEBAR_MENU_POPUP_CLASS}
        disabled={props.onResetSidebarWidth === undefined}
        onOpenChange={({ open }) => {
          if (open) rowMoveGuard.recordUserInput();
        }}
        trigger={
          <View
            testID="sidebar-header"
            desktop={{ windowDrag: true }}
            style={
              props.titleBarLeftInset !== undefined && props.titleBarLeftInset > 0
                ? { paddingLeft: props.titleBarLeftInset }
                : undefined
            }
            class="h-11 shrink-0 px-3 flex-row items-center justify-between gap-2"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <CGearMark class="size-[18px] shrink-0" dark={theme() === "dark"} />
              <Text class="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
                C-Gear
              </Text>
              <View class="shrink-0 flex-row items-center gap-0.5">
                <UiTooltip
                  text="Back"
                  side="bottom"
                  trigger={
                    <HoverButton
                      ref={(el) => { backButton = el; }}
                      variant="ghost"
                      size="icon-xs"
                      testID="sidebar-nav-back"
                      accessibilityLabel="Navigate back"
                      disabled={!props.registry.canGoBack()}
                      onPress={() => navigate(true)}
                      class="size-6 rounded-md text-muted-foreground hover:bg-sidebar-accent/80 hover:text-sidebar-foreground disabled:opacity-35"
                    ><UiIcon name="arrowLeft" class="size-3 shrink-0 text-current" /></HoverButton>
                  }
                />
                <UiTooltip
                  text="Forward"
                  side="bottom"
                  trigger={
                    <HoverButton
                      ref={(el) => { forwardButton = el; }}
                      variant="ghost"
                      size="icon-xs"
                      testID="sidebar-nav-forward"
                      accessibilityLabel="Navigate forward"
                      disabled={!props.registry.canGoForward()}
                      onPress={() => navigate(false)}
                      class="size-6 rounded-md text-muted-foreground hover:bg-sidebar-accent/80 hover:text-sidebar-foreground disabled:opacity-35"
                    ><UiIcon name="arrowRight" class="size-3 shrink-0 text-current" /></HoverButton>
                  }
                />
              </View>
            </View>
            <View class="shrink-0 flex-row items-center gap-0.5">
              <If when={defaultEnvId() !== null}>
                <UiTooltip
                  text="Add project"
                  side="bottom"
                  trigger={
                    <HoverButton
                      ref={(el) => {
                        headerAddProjectRef = el;
                      }}
                      variant="ghost"
                      size="icon-xs"
                      accessibilityLabel="Add project"
                      onPress={() => openAddProjectDialog(undefined, "path", headerAddProjectRef)}
                      testID="sidebar-add-project"
                      class="size-7 rounded-md text-muted-foreground hover:bg-accent/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    ><UiIcon name="plus" class="size-3 shrink-0 text-current" /></HoverButton>
                  }
                />
              </If>
              <If when={props.onCollapseSidebar !== undefined}>
                <UiTooltip
                  text="Hide sidebar"
                  side="bottom"
                  align="end"
                  trigger={
                    <UiIconButton
                      icon="panelLeft"
                      size="sm"
                      accessibilityLabel="Hide sidebar"
                      onPress={() => props.onCollapseSidebar?.()}
                      testID="sidebar-collapse"
                    />
                  }
                />
              </If>
            </View>
          </View>
        }
      >
        <SidebarMenuItems
          entries={() =>
            buildSidebarHeaderMenuEntries({
              onResetWidth: () => props.onResetSidebarWidth?.(),
            })
          }
        />
      </ContextMenu>

      <View class="shrink-0 px-2.5 pb-2 flex-row items-center gap-1">
        <View class="flex-1 min-w-0 h-8 flex-row items-center gap-2 rounded-md px-2 hover:bg-sidebar-accent/60 focus-within:bg-sidebar-accent focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/60">
          <UiIcon name="search" class="size-4 shrink-0 tint-muted-foreground" />
          <Input
            testID="sidebar-search"
            accessibilityLabel="Search threads"
            value={searchQuery()}
            onChange={({ value }) => {
              rowMoveGuard.recordUserInput();
              searchQuery.set(value);
            }}
            placeholder="Search"
            autoCapitalize="none"
            autoCorrect={false}
            class="flex-1 min-w-0 h-7 bg-transparent text-sm text-sidebar-foreground placeholder:text-muted-foreground"
          />
          <If when={searchQuery().trim() !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear thread search"
              onPress={() => searchQuery.set("")}
              testID="sidebar-search-clear"
            />
          </If>
        </View>
        <UiTooltip
          text="Filter projects and threads"
          side="bottom"
          open={scopeMenuOpen() ? false : null}
          trigger={
            <Popover
              open={scopeMenuOpen()}
              onOpenChange={({ open }) => {
                scopeMenuOpen.set(open);
                if (!open) projectScopeQuery.set("");
              }}
              placement="bottom"
              align="start"
              offset={6}
              popupClass="w-72 overflow-hidden rounded-xl border border-border/80 bg-popover p-1.5 text-popover-foreground shadow-xl"
              style={{ maxWidth: 268 }}
              trigger={
                <View
                  ref={(el) => {
                    scopeTriggerRef = el;
                  }}
                  role="button"
                  focusable
                  onMouseEnter={scopeTriggerHover.onMouseEnter}
                  onMouseLeave={scopeTriggerHover.onMouseLeave}
                  accessibilityState={{
                    expanded: scopeMenuOpen(),
                    selected: hasActiveScopeOrFilter(),
                  }}
                  accessibilityLabel={
                    effectiveScopedProject() !== null
                      ? `Project scope: ${effectiveScopedProject()!.project.title}`
                      : "Filter projects and threads"
                  }
                  testID="sidebar-project-scope"
                  class="relative size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition hover:bg-accent dark:hover:bg-accent/50 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                  classList={{
                    "bg-accent text-foreground": hasActiveScopeOrFilter(),
                  }}
                >
                  <IconHoverScope hover={scopeTriggerHover.hovered}>
                    <UiIcon
                      name={effectiveScopedProject() !== null ? "folder" : "slidersHorizontal"}
                      class={
                        hasActiveScopeOrFilter()
                          ? "size-3.5 shrink-0 tint-foreground"
                          : "size-3.5 shrink-0 tint-muted-foreground"
                      }
                    />
                  </IconHoverScope>
                  <If when={hasActiveScopeOrFilter()}>
                    <View class="absolute right-1 top-1 size-1.5 rounded-full bg-primary" />
                  </If>
                </View>
              }
        >
          <View class="gap-1.5">
            <View class="h-8 flex-row items-center gap-1.5 rounded-md border border-border/70 bg-background px-2">
              <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Input
                testID="sidebar-scope-search"
                accessibilityLabel="Search projects"
                value={projectScopeQuery()}
                onChange={({ value }) => projectScopeQuery.set(value)}
                placeholder="Search projects…"
                autoCapitalize="none"
                autoCorrect={false}
                class="flex-1 min-w-0 h-7 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
              />
              <If when={projectScopeQuery().trim() !== ""}>
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Clear project search"
                  onPress={() => projectScopeQuery.set("")}
                />
              </If>
            </View>

            <View class="gap-0.5">
              <HoverButton
                variant="ghost"
                size="xs"
                label="All projects"
                accessibilityLabel="Show all projects"
                leading={<UiIcon name="slidersHorizontal" class="size-3.5 shrink-0 tint-muted-foreground" />}
                onPress={() => {
                  scopedProjectTarget.set(null);
                  scopeMenuOpen.set(false);
                  projectScopeQuery.set("");
                }}
                testID="sidebar-scope-all"
                class="h-7 w-full justify-start gap-2 rounded-md px-2 text-xs"
                classList={{
                  "bg-accent font-medium text-foreground hover:bg-accent":
                    effectiveScopedProject() === null,
                  "font-normal text-foreground/85 hover:bg-accent/60 hover:text-foreground":
                    effectiveScopedProject() !== null,
                }}
              >
                <View class="flex-1" />
                <If when={effectiveScopedProject() === null}>
                  <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                </If>
              </HoverButton>
            </View>

            <Scroll style={{ maxHeight: 180 }} contentClass="gap-0.5">
              <Each
                of={filteredScopeProjects()}
                key={(item) => `${item.environmentId}:${item.project.id}`}
              >
                {(item) => {
                  const isSelected = computed(
                    () =>
                      effectiveScopedProject()?.environmentId === item().environmentId &&
                      effectiveScopedProject()?.project.id === item().project.id,
                  );
                  return (
                    <View
                      class="h-7 w-full flex-row items-center gap-0.5 rounded-md pr-0.5 transition hover:bg-accent/60"
                      classList={{
                        "bg-accent text-foreground hover:bg-accent": isSelected(),
                      }}
                    >
                      <HoverButton
                        variant="ghost"
                        size="xs"
                        accessibilityLabel={
                          item().sameTitleCount > 1
                            ? `Scope sidebar to ${item().project.title} on ${item().environmentName} (${item().project.workspaceRoot})`
                            : `Scope sidebar to ${item().project.title}`
                        }
                        onPress={() => {
                          scopedProjectTarget.set({
                            environmentId: item().environmentId,
                            projectId: item().project.id,
                          });
                          props.registry.selectEnvironmentProjectThread(
                            item().environmentId,
                            item().project.id,
                            null,
                          );
                          scopeMenuOpen.set(false);
                          projectScopeQuery.set("");
                        }}
                        testID={`sidebar-scope-project-${item().project.id}`}
                        class="flex-1 min-w-0 h-7 justify-start gap-2 rounded-md pl-2 pr-1 font-normal hover:bg-transparent"
                      >
                        <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                          <Text
                            class="min-w-0 shrink truncate text-xs"
                            classList={{
                              "font-medium text-foreground": isSelected(),
                              "text-foreground/85": !isSelected(),
                            }}
                          >
                            {item().project.title}
                          </Text>
                          <If when={item().pathHint !== null}>
                            <Text
                              class="shrink-0 truncate font-mono text-[10px] text-muted-foreground/75"
                              style={{ maxWidth: 80 }}
                            >
                              {item().pathHint!}
                            </Text>
                          </If>
                        </View>
                        <If when={entries().length > 1}>
                          <Text
                            class="shrink-0 truncate text-[10px] text-muted-foreground/70"
                            style={{ maxWidth: 64 }}
                          >
                            {item().environmentName}
                          </Text>
                        </If>
                        <If when={isSelected()}>
                          <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                        </If>
                      </HoverButton>
                      <UiIconButton
                        icon="settings"
                        size="xs"
                        accessibilityLabel={`Project settings for ${item().project.title}`}
                        onPress={() => {
                          const target = item();
                          scopeMenuOpen.set(false);
                          projectScopeQuery.set("");
                          openProjectSettingsFor(target.environmentId, target.project.id);
                        }}
                        testID={`sidebar-scope-project-settings-${item().project.id}`}
                      />
                      <UiIconButton
                        icon="trash"
                        size="xs"
                        accessibilityLabel={`Delete project ${item().project.title}`}
                        onPress={() => {
                          const target = item();
                          const threadCount =
                            props.registry
                              .getStore(target.environmentId)
                              ?.threads()
                              .filter((t) => t.projectId === target.project.id).length ?? 0;
                          scopeMenuOpen.set(false);
                          projectScopeQuery.set("");
                          deleteProjectTarget.set({
                            environmentId: target.environmentId,
                            project: target.project,
                            threadCount,
                          });
                        }}
                        testID={`sidebar-scope-project-delete-${item().project.id}`}
                      />
                    </View>
                  );
                }}
              </Each>
              <If when={filteredScopeProjects().length === 0}>
                <Text class="px-2 py-2 text-xs text-muted-foreground">
                  {allScopeProjects().length === 0
                    ? "No projects yet."
                    : "No matching projects."}
                </Text>
              </If>
            </Scroll>

            <Separator />

            <View class="gap-1.5 px-1">
              <Text class="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                View
              </Text>
              <View class={`self-start ${COMPACT_SEGMENT_TRACK_CLASS}`}>
                <Each of={THREAD_LIST_MODE_OPTIONS} key={(option) => option.id}>
                  {(option) => {
                    const active = () => orgPrefs().threadListMode === option().id;
                    return (
                      <Button
                        variant="ghost"
                        size="xs"
                        label={option().label}
                        accessibilityLabel={option().accessibilityLabel}
                        onPress={() => setThreadListMode(option().id)}
                        accessibilityState={{ selected: active() }}
                        testID={`sidebar-view-${option().id}`}
                        class="h-6 rounded-[5px] border-0 px-2.5 text-xs font-medium"
                        classList={{
                          [COMPACT_SEGMENT_ACTIVE_CLASS]: active(),
                          "text-muted-foreground hover:bg-transparent hover:text-foreground": !active(),
                        }}
                      />
                    );
                  }}
                </Each>
              </View>
            </View>

            <Separator />

            <View class="gap-1.5 px-1">
              <Text class="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Thread status
              </Text>
              <View class="flex-row flex-wrap items-center gap-1">
                <Each of={FILTER_OPTIONS} key={(option) => option.id}>
                  {(option) => {
                    const active = () => threadFilter() === option().id;
                    return (
                      <Button
                        variant="ghost"
                        size="xs"
                        label={option().shortLabel}
                        accessibilityLabel={`Filter threads: ${option().label} (${filterCounts()[option().id]})`}
                        onPress={() => {
                          rowMoveGuard.recordUserInput();
                          threadFilter.set(option().id);
                        }}
                        accessibilityState={{ selected: active() }}
                        testID={`sidebar-scope-filter-${option().id}`}
                        class="h-6 gap-1 rounded-md border-0 px-2 text-xs font-medium"
                        classList={{
                          "bg-accent text-foreground": active(),
                          "text-muted-foreground hover:bg-accent/50 hover:text-foreground": !active(),
                        }}
                      >
                        <Text
                          testID={`sidebar-scope-filter-count-${option().id}`}
                          class="text-[10px] tabular-nums opacity-70"
                        >
                          {String(filterCounts()[option().id])}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>

            <If when={!isUnifiedMode()}>
              <Separator />

              <View class="gap-1.5 px-1">
                <View class="gap-1">
                  <Text class="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Project grouping
                  </Text>
                  <View class={`self-start ${COMPACT_SEGMENT_TRACK_CLASS}`}>
                    <Each of={GROUPING_MODE_OPTIONS} key={(option) => option.id}>
                      {(option) => {
                        const active = () => orgPrefs().projectGroupingMode === option().id;
                        return (
                          <Button
                            variant="ghost"
                            size="xs"
                            label={option().label}
                            accessibilityLabel={option().accessibilityLabel}
                            onPress={() => setGroupingMode(option().id)}
                            accessibilityState={{ selected: active() }}
                            testID={`sidebar-grouping-${option().id}`}
                            class="h-6 rounded-[5px] border-0 px-2.5 text-xs font-medium"
                            classList={{
                              [COMPACT_SEGMENT_ACTIVE_CLASS]: active(),
                              "text-muted-foreground hover:bg-transparent hover:text-foreground": !active(),
                            }}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </View>

                <View class="gap-1">
                  <View class="flex-row items-center justify-between px-1">
                    <Text class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Project order
                    </Text>
                    <If
                      when={
                        orgPrefs().projectSortOrder === "manual" &&
                        orgPrefs().manualProjectOrder.length > 0
                      }
                    >
                      <Button
                        variant="ghost"
                        size="xs"
                        label="Reset"
                        accessibilityLabel="Reset manual project order"
                        onPress={resetManualProjectOrder}
                        testID="sidebar-project-order-reset"
                        class="h-5 rounded px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                      />
                    </If>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-1">
                    <Each of={PROJECT_SORT_OPTIONS} key={(option) => option.id}>
                      {(option) => {
                        const active = () => orgPrefs().projectSortOrder === option().id;
                        return (
                          <Button
                            variant="ghost"
                            size="xs"
                            label={option().label}
                            accessibilityLabel={option().accessibilityLabel}
                            onPress={() => setProjectSortOrder(option().id)}
                            accessibilityState={{ selected: active() }}
                            testID={`sidebar-project-sort-${option().id}`}
                            class="h-6 rounded-md border-0 px-2 text-xs font-medium"
                            classList={{
                              "bg-accent text-foreground": active(),
                              "text-muted-foreground hover:bg-accent/50 hover:text-foreground": !active(),
                            }}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </View>
            </If>

            <Separator />

            <View class="gap-0.5">
              <HoverButton
                variant="ghost"
                size="xs"
                leading={<UiIcon name="check" class="size-3.5 shrink-0 tint-muted-foreground" />}
                label={selectionMode() ? "Done selecting" : "Select threads"}
                accessibilityLabel={
                  selectionMode() ? "Exit thread selection mode" : "Select multiple threads"
                }
                disabled={orderedVisibleKeys().length === 0 && !selectionMode()}
                onPress={() => {
                  rowMoveGuard.recordUserInput();
                  scopeMenuOpen.set(false);
                  if (selectionMode()) {
                    clearSelection(true);
                  } else {
                    enterSelectionMode();
                  }
                }}
                testID="sidebar-scope-select-mode"
                class="h-7 w-full justify-start gap-2 rounded-md px-2 text-xs"
                classList={{
                  "bg-accent font-medium text-foreground hover:bg-accent": selectionMode(),
                  "font-normal text-foreground/85 hover:bg-accent/60 hover:text-foreground": !selectionMode(),
                }}
              />
              <HoverButton
                variant="ghost"
                size="xs"
                leading={<UiIcon name="plus" class="size-3.5 shrink-0 tint-muted-foreground" />}
                label="Add project…"
                accessibilityLabel="Add project"
                disabled={defaultEnvId() === null}
                onPress={() => openAddProjectDialog(undefined, "path", scopeTriggerRef)}
                testID="sidebar-scope-add-project"
                class="h-7 w-full justify-start gap-2 rounded-md px-2 text-xs font-normal text-foreground/85 hover:bg-accent/60 hover:text-foreground"
              />
              <HoverButton
                variant="ghost"
                size="xs"
                leading={<UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />}
                label="New scratch project"
                accessibilityLabel="New scratch project"
                disabled={defaultEnvId() === null}
                onPress={() => {
                  const targetEnvId = effectiveScopedProject()?.environmentId ?? defaultEnvId();
                  scopeMenuOpen.set(false);
                  if (targetEnvId !== null) void createScratchProject(targetEnvId);
                }}
                testID="sidebar-scope-scratch"
                class="h-7 w-full justify-start gap-2 rounded-md px-2 text-xs font-normal text-foreground/85 hover:bg-accent/60 hover:text-foreground"
              />
            </View>
          </View>
            </Popover>
          }
        />
        <ButtonGroup accessibilityLabel="Create" class="shrink-0">
          <UiTooltip
            text="New thread"
            side="bottom"
            align="end"
            trigger={
              <UiIconButton
                icon="squarePen"
                size="sm"
                disabled={newThreadTarget() === null}
                accessibilityLabel="New thread"
                onPress={createGlobalThread}
                testID="sidebar-new-thread"
              />
            }
          />
          <DropdownMenu
            open={newMenuOpen()}
            onOpenChange={({ open }) => newMenuOpen.set(open)}
            side="bottom"
            align="end"
            sideOffset={4}
            contentClass="w-56 rounded-lg border-border bg-popover p-1 text-popover-foreground shadow-lg"
            trigger={
              <HoverDropdownMenuTrigger
                variant="ghost"
                size="icon-xs"
                accessibilityLabel="More ways to create"
                testID="sidebar-new-menu"
                class="h-7 w-4 rounded-md text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <UiIcon name="chevronDown" class="size-3 shrink-0 text-current" />
              </HoverDropdownMenuTrigger>
            }
          >
            <DropdownMenuItem
              disabled={newThreadTarget() === null}
              testID="sidebar-new-menu-thread"
              onSelect={() => {
                newMenuOpen.set(false);
                createGlobalThread();
              }}
            >
              <UiIcon name="squarePen" class="size-3.5 shrink-0 text-muted-foreground" />
              <Text>New thread</Text>
            </DropdownMenuItem>
            <DropdownMenuSub
              label="New thread in…"
              inset
              disabled={newThreadInProjects().length === 0}
              contentClass="w-56 max-h-80 rounded-lg border-border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              <Each of={newThreadInProjects()} key={(item) => item.key}>
                {(item) => (
                  <DropdownMenuItem
                    testID={`sidebar-new-menu-thread-in-${item().projectId}`}
                    onSelect={() => {
                      newMenuOpen.set(false);
                      void createThread(item().environmentId, item().projectId);
                    }}
                  >
                    <UiIcon name="folder" class="size-3.5 shrink-0 text-muted-foreground" />
                    <Text>{item().label}</Text>
                  </DropdownMenuItem>
                )}
              </Each>
            </DropdownMenuSub>
            <DropdownMenuSeparator class="my-1" />
            <DropdownMenuItem
              testID="sidebar-new-topic"
              onSelect={() => {
                newMenuOpen.set(false);
                newTopicDialogOpen.set(true);
              }}
            >
              <UiIcon name="galleryVerticalEnd" class="size-3.5 shrink-0 text-muted-foreground" />
              <Text>New Topic…</Text>
            </DropdownMenuItem>
          </DropdownMenu>
        </ButtonGroup>
      </View>

      <If when={hasActiveScopeOrFilter()}>
        <View class="shrink-0 px-2.5 pb-1.5 flex-row flex-wrap items-center gap-1">
          <If when={effectiveScopedProject()}>
            {(scoped) => (
              <HoverButton
                variant="secondary"
                size="xs"
                onPress={() => scopedProjectTarget.set(null)}
                accessibilityLabel={
                  scoped().sameTitleCount > 1
                    ? `Clear project scope ${scoped().project.title} (${scoped().pathHint ?? scoped().environmentName})`
                    : `Clear project scope ${scoped().project.title}`
                }
                testID="sidebar-scope-clear"
                class="h-5 max-w-full gap-1 rounded-full bg-sidebar-accent px-2 text-[11px] font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent/80"
              >
                <UiIcon name="folder" class="size-2.5 shrink-0 tint-muted-foreground" />
                <Text class="truncate text-[11px] font-medium text-sidebar-accent-foreground">
                  {scoped().sameTitleCount > 1 && scoped().pathHint !== null
                    ? `${scoped().project.title} · ${scoped().pathHint}`
                    : scoped().project.title}
                </Text>
                <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
              </HoverButton>
            )}
          </If>
          <If when={threadFilter() !== "all"}>
            <HoverButton
              variant="secondary"
              size="xs"
              label={`Filtering: ${filterShortLabel(threadFilter())}`}
              onPress={() => threadFilter.set("all")}
              accessibilityLabel={`Clear filter ${filterShortLabel(threadFilter())}`}
              testID="sidebar-filter-clear"
              class="h-5 gap-1 rounded-full bg-sidebar-accent px-2 text-[11px] font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent/80"
            >
              <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
            </HoverButton>
          </If>
          <If when={!isUnifiedMode() && orgPrefs().projectGroupingMode !== "separate"}>
            <HoverButton
              variant="secondary"
              size="xs"
              label="Grouped by path"
              onPress={() => setGroupingMode("separate")}
              accessibilityLabel="Switch back to grouping projects by environment"
              testID="sidebar-grouping-clear"
              class="h-5 gap-1 rounded-full bg-sidebar-accent px-2 text-[11px] font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent/80"
            >
              <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
            </HoverButton>
          </If>
          <If when={!isUnifiedMode() && orgPrefs().projectSortOrder === "manual"}>
            <HoverButton
              variant="secondary"
              size="xs"
              label="Manual order"
              onPress={() => setProjectSortOrder("updated_at")}
              accessibilityLabel="Switch back to sorting projects by recent activity"
              testID="sidebar-sort-manual-badge"
              class="h-5 gap-1 rounded-full bg-sidebar-accent px-2 text-[11px] font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent/80"
            >
              <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
            </HoverButton>
          </If>
        </View>
      </If>

      <If when={selectionBarVisible()}>
        <Card
          testID="sidebar-bulk-bar"
          class="shrink-0 mx-2.5 mb-1.5 gap-1.5 rounded-lg border border-border/80 bg-sidebar-accent/70 p-2 shadow-none"
        >
          <View class="flex-row items-center justify-between gap-1.5">
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <If when={bulkProgress() !== null}>
                <Spinner class="size-3 shrink-0 text-muted-foreground" accessibilityLabel="Running bulk action" />
              </If>
              <Text
                testID="sidebar-bulk-count"
                class="flex-1 min-w-0 truncate text-xs font-semibold text-sidebar-foreground tabular-nums"
              >
                {bulkProgress() !== null
                  ? bulkProgress()!.cancelRequested
                    ? "Cancelling…"
                    : bulkProgress()!.label
                  : selectedCount() > 0
                    ? `${selectedCount()} selected`
                    : "Select threads"}
              </Text>
            </View>
            <If when={bulkProgress() === null}>
              <View class="shrink-0 flex-row items-center gap-1">
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="All"
                  accessibilityLabel={`Select all ${orderedVisibleKeys().length} visible threads`}
                  disabled={orderedVisibleKeys().length === 0}
                  onPress={selectAllVisible}
                  testID="sidebar-bulk-select-all"
                />
                <UiButton
                  size="xs"
                  variant={rangeMode() ? "primary" : "ghost"}
                  label="Range"
                  selected={rangeMode()}
                  accessibilityLabel="Select range from anchor thread"
                  disabled={selectedCount() === 0}
                  onPress={toggleRangeMode}
                  testID="sidebar-bulk-range-toggle"
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label={selectedCount() > 0 ? "Clear" : "Done"}
                  accessibilityLabel={
                    selectedCount() > 0 ? "Clear thread selection" : "Exit selection mode"
                  }
                  onPress={() => clearSelection(true)}
                  testID="sidebar-bulk-clear"
                />
              </View>
            </If>
            <If when={bulkProgress() !== null}>
              <UiButton
                size="xs"
                variant="secondary"
                label={bulkProgress()!.cancelRequested ? "Stopping…" : "Cancel"}
                disabled={bulkProgress()!.cancelRequested}
                onPress={cancelBulkOperation}
                testID="sidebar-bulk-cancel"
              />
            </If>
          </View>

          <If when={rangeMode() && bulkProgress() === null}>
            <Text testID="sidebar-bulk-range-hint" class="text-[11px] text-muted-foreground">
              Tap another thread to select the visible range.
            </Text>
          </If>

          <If when={bulkProgress() === null && selectedCount() > 0}>
            <View class="flex-row flex-wrap items-center gap-1">
              <If when={bulkSummary().unpinnedCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Pin (${bulkSummary().unpinnedCount})`}
                  accessibilityLabel={`Pin ${bulkSummary().unpinnedCount} selected threads`}
                  onPress={() => void executeBulkAction("pin")}
                  testID="sidebar-bulk-pin"
                />
              </If>
              <If when={bulkSummary().pinnedCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Unpin (${bulkSummary().pinnedCount})`}
                  accessibilityLabel={`Unpin ${bulkSummary().pinnedCount} selected threads`}
                  onPress={() => void executeBulkAction("unpin")}
                  testID="sidebar-bulk-unpin"
                />
              </If>
              <If when={bulkSummary().settleCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Settle (${bulkSummary().settleCount})`}
                  accessibilityLabel={`Settle ${bulkSummary().settleCount} selected threads`}
                  onPress={() => void executeBulkAction("settle")}
                  testID="sidebar-bulk-settle"
                />
              </If>
              <If when={bulkSummary().unsettleCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Un-settle (${bulkSummary().unsettleCount})`}
                  accessibilityLabel={`Un-settle ${bulkSummary().unsettleCount} selected threads`}
                  onPress={() => void executeBulkAction("unsettle")}
                  testID="sidebar-bulk-unsettle"
                />
              </If>
              <If when={bulkSummary().snoozableCount > 0}>
                <Button
                  ref={(el) => {
                    bulkSnoozeButtonRef = el;
                  }}
                  variant="outline"
                  size="xs"
                  label={`Snooze (${bulkSummary().snoozableCount})`}
                  accessibilityLabel={`Snooze ${bulkSummary().snoozableCount} selected threads on this device only`}
                  onPress={() =>
                    openSnoozeDialog(selectedVisibleTargets(), "presets", bulkSnoozeButtonRef)
                  }
                  testID="sidebar-bulk-snooze"
                  class="h-6 rounded-md border-border/70 bg-background px-2 text-xs font-medium"
                />
              </If>
              <If when={bulkSummary().snoozedCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Unsnooze (${bulkSummary().snoozedCount})`}
                  accessibilityLabel={`Unsnooze ${bulkSummary().snoozedCount} selected threads on this device`}
                  onPress={() =>
                    unsnoozeLocalKeys(
                      selectedVisibleTargets()
                        .filter((item) => effectiveSnoozedKeys().has(item.key))
                        .map((item) => item.key),
                    )
                  }
                  testID="sidebar-bulk-unsnooze"
                />
              </If>
              <UiButton
                size="xs"
                variant="secondary"
                label={`Fork (${bulkSummary().forkableCount})`}
                accessibilityLabel={`Fork ${bulkSummary().forkableCount} selected threads`}
                onPress={() => void executeBulkAction("fork")}
                testID="sidebar-bulk-fork"
              />
              <If when={bulkSummary().archivableCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Archive (${bulkSummary().archivableCount})`}
                  accessibilityLabel={`Archive ${bulkSummary().archivableCount} selected threads`}
                  onPress={() => void executeBulkAction("archive")}
                  testID="sidebar-bulk-archive"
                />
              </If>
              <If when={bulkSummary().restorableCount > 0}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`Restore (${bulkSummary().restorableCount})`}
                  accessibilityLabel={`Restore ${bulkSummary().restorableCount} selected threads`}
                  onPress={() => void executeBulkAction("unarchive")}
                  testID="sidebar-bulk-unarchive"
                />
              </If>
              <UiButton
                size="xs"
                variant="secondary"
                label="Copy IDs"
                accessibilityLabel={`Copy ${bulkSummary().total} selected thread IDs`}
                onPress={() => void executeBulkAction("copyIds")}
                testID="sidebar-bulk-copy-ids"
              />
              <UiButton
                size="xs"
                variant="danger"
                label={`Delete (${bulkSummary().deletableCount})`}
                accessibilityLabel={`Delete ${bulkSummary().deletableCount} selected threads`}
                onPress={() => requestBulkDelete()}
                testID="sidebar-bulk-delete"
              />
            </View>
          </If>
        </Card>
      </If>

      <If when={bulkFeedback()}>
        {(feedback) => (
          <View testID="sidebar-bulk-feedback" class="shrink-0 px-2.5 pb-1.5">
            <UiErrorBanner
              tone={feedback().tone}
              message={feedback().message}
              actionLabel="Dismiss"
              onAction={() => bulkFeedback.set(null)}
            />
          </View>
        )}
      </If>

      <If when={sidebarError() !== null}>
        <View class="shrink-0 px-2 pt-1">
          <UiErrorBanner message={sidebarError()} />
        </View>
      </If>

      {/* Conditional Needs You entry — appears only when attention items exist or page is active */}
      <If
        when={
          props.onOpenPage !== undefined &&
          (props.registry.getAllPendingAttention().length > 0 ||
            props.activePage?.() === "needs-you")
        }
      >
        <View class="shrink-0 border-b border-border/60 px-2 py-1.5">
          <HoverView
            role="button"
            focusable
            testID="sidebar-nav-needs-you"
            onPress={() =>
              props.onOpenPage?.(props.activePage?.() === "needs-you" ? "chat" : "needs-you")
            }
            class="flex-row items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60"
            classList={{
              "bg-accent text-accent-foreground": props.activePage?.() === "needs-you",
            }}
          >
            <View class="flex-row items-center gap-1.5 min-w-0">
              <UiIcon name="bell" class="size-3.5 shrink-0 tint-destructive" />
              <Text class="truncate text-xs font-medium text-foreground">Needs You</Text>
            </View>
            <Badge
              variant="destructive"
              label={`${props.registry.getAllPendingAttention().length}`}
            />
          </HoverView>
        </View>
      </If>

      <List
        ref={(node) => {
          sidebarListRef = node;
        }}
        class="flex-1 min-h-0"
        contentStyle={{ paddingHorizontal: 8, paddingVertical: 4, alignItems: "stretch" }}
        each={sidebarListRows()}
        keyExtractor={(row) => row.key}
        estimatedItemSize={38}
        testID="sidebar-list"
      >
        {(row) => (
          <View class="w-full pb-0.5">
            <If when={row().kind === "topics_section_header"}>
              {() => {
                const header = computed(
                  () => row() as Extract<SidebarListRow, { kind: "topics_section_header" }>,
                );
                return (
                  <SidebarSectionHeader
                    testID="sidebar-topics-section"
                    ruleTestID="sidebar-topics-rule"
                    label="Topics"
                    count={() => header().count}
                  >
                    <Button
                      variant={props.activePage?.() === "all-topics" ? "secondary" : "ghost"}
                      size="xs"
                      label="All"
                      class="h-5 px-1.5 text-[10px]"
                      onPress={() =>
                        props.onOpenPage?.(
                          props.activePage?.() === "all-topics" ? "chat" : "all-topics",
                        )
                      }
                      testID="sidebar-all-topics"
                    />
                  </SidebarSectionHeader>
                );
              }}
            </If>

            <If when={row().kind === "threads_section_header"}>
              {() => {
                const header = computed(
                  () => row() as Extract<SidebarListRow, { kind: "threads_section_header" }>,
                );
                return (
                  <SidebarSectionHeader
                    testID="sidebar-threads-section"
                    ruleTestID="sidebar-threads-rule"
                    label="Threads"
                    count={() => header().count}
                    topSpacing
                  />
                );
              }}
            </If>

            <If when={row().kind === "topics_empty"}>
              {() => {
                const empty = computed(
                  () => row() as Extract<SidebarListRow, { kind: "topics_empty" }>,
                );
                return (
                  <Text class="px-2 py-1 text-[11px] text-muted-foreground/75">
                    {empty().showArchived ? "No archived topics" : "No topics yet"}
                  </Text>
                );
              }}
            </If>

            <If when={row().kind === "topic_completed_header"}>
              {() => {
                const header = computed(
                  () => row() as Extract<SidebarListRow, { kind: "topic_completed_header" }>,
                );
                const meta = computed(() => header().completed);
                const shelfKey = computed(() =>
                  topicCompletedShelfKey(meta().environmentId, meta().topicId),
                );
                const isArchiving = computed(
                  () => archivingCompletedTopics()[shelfKey()] === true,
                );
                return (
                  <View
                    testID={`sidebar-topic-completed-row-${safeDomToken(shelfKey())}`}
                    class="relative h-6 w-full flex-row items-center gap-0.5 pr-0.5"
                    style={{ paddingLeft: TOPIC_COMPLETED_ROW_PADDING_LEFT_PX }}
                  >
                    <If when={!selectionMode()}>
                      <View
                        testID={`topic-completed-tree-guide-${safeDomToken(shelfKey())}`}
                        importantForAccessibility="no"
                        class="absolute inset-y-0 w-px bg-border/45"
                        style={{ left: TOPIC_TREE_GUIDE_LEFT_PX, pointerEvents: "none" }}
                      />
                    </If>
                    <HoverButton
                      variant="ghost"
                      size="sm"
                      onPress={() =>
                        toggleTopicCompleted(meta().environmentId, meta().topicId)
                      }
                      accessibilityLabel={
                        meta().expanded
                          ? `Collapse completed threads in ${meta().topicTitle} (${meta().count})`
                          : `Expand completed threads in ${meta().topicTitle} (${meta().count})`
                      }
                      accessibilityState={{ expanded: meta().expanded }}
                      testID={`sidebar-topic-completed-header-${safeDomToken(shelfKey())}`}
                      class="h-6 min-w-0 flex-1 flex-row items-center justify-start gap-1 rounded-md px-1.5 font-normal transition hover:bg-sidebar-accent/60 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <UiIcon
                        name="chevronRight"
                        rotateDeg={() => resolveChevronRotateDeg(meta().expanded)}
                        recycleKey={() => header().key}
                        class="size-2.5 shrink-0 tint-muted-foreground"
                      />
                      <Text class="truncate text-[11px] font-medium text-muted-foreground">
                        {`Completed (${meta().count})`}
                      </Text>
                    </HoverButton>
                    <UiTooltip
                      text="Archive completed threads"
                      side="right"
                      trigger={
                        <UiIconButton
                          icon="archive"
                          size="xs"
                          disabled={isArchiving()}
                          accessibilityLabel={`Archive completed threads in ${meta().topicTitle}`}
                          testID={`sidebar-topic-archive-completed-${safeDomToken(shelfKey())}`}
                          onPress={() => {
                            void archiveCompletedTopicThreads(meta());
                          }}
                        />
                      }
                    />
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "section_divider"}>
              <View class="my-1 border-b border-border/60" />
            </If>
            <If when={row().kind === "empty_no_server"}>
              <Empty class="border-0 px-2 py-6">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UiIcon name="server" class="size-5 shrink-0 tint-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle title="No server paired" class="text-xs font-medium" />
                  <EmptyDescription
                    description="Pair a direct-IP cgear-server to load projects and threads."
                    class="text-xs"
                  />
                </EmptyHeader>
                <EmptyContent>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Pair server"
                    onPress={props.onOpenPairing}
                  />
                </EmptyContent>
              </Empty>
            </If>

            <If when={row().kind === "empty_projects"}>
              {() => {
                const emptyRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "empty_projects" }>,
                );
                return (
                  <View class="gap-2 px-2 py-2" testID="sidebar-empty-projects">
                    <Each of={emptyRow().environments} key={(env) => env.environmentId}>
                      {(env) => (
                        <View class="gap-0.5 rounded-md px-1 py-1">
                          <View class="flex-row items-center gap-1.5 min-w-0">
                            <ConnectionStatusDot
                              state={env().connectionState}
                              sizeClass="size-2"
                            />
                            <Text class="flex-1 min-w-0 truncate text-xs font-medium text-sidebar-foreground">
                              {env().displayName}
                            </Text>
                          </View>
                          <Text class="truncate pl-3.5 text-[11px] font-mono text-muted-foreground/75">
                            {env().hostPort}
                          </Text>
                        </View>
                      )}
                    </Each>
                    <View class="gap-0.5 px-1">
                      <Text class="text-xs font-medium text-sidebar-foreground">
                        {emptyRow().loading === true ? "Loading workspace…" : "No projects yet"}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {emptyRow().loading === true
                          ? "Syncing projects and threads from this server…"
                          : "Add a workspace directory to start a thread."}
                      </Text>
                    </View>
                    <If when={emptyRow().loading !== true}>
                      <View class="flex-row items-center gap-1.5 px-1">
                        <UiButton
                          size="xs"
                          variant="secondary"
                          label="Add project"
                          accessibilityLabel="Add project"
                          disabled={!emptyRow().canAddProject}
                          onPress={() => openAddProjectDialog(undefined, "path", headerAddProjectRef)}
                          testID="sidebar-empty-add-project"
                        />
                      </View>
                    </If>
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "section_header"}>
              {() => {
                const header = computed(
                  () => row() as Extract<SidebarListRow, { kind: "section_header" }>,
                );
                return (
                  <View
                    testID={header().testID}
                    class="h-6 flex-row items-center gap-1.5 px-2"
                    classList={{ "pt-1.5": header().topPadding }}
                  >
                    <If when={header().icon === "pin"}>
                      <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
                    </If>
                    <Text class="text-[11px] font-medium text-muted-foreground">
                      {header().label}
                    </Text>
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "empty_state"}>
              {() => {
                const empty = computed(
                  () => row() as Extract<SidebarListRow, { kind: "empty_state" }>,
                );
                let emptyAddRef: ViewRef | null = null;
                return (
                  <>
                    <If when={empty().variant === "active"}>
                      <Empty class="border-0 px-2 py-4" testID={empty().testID}>
                        <EmptyHeader>
                          <EmptyTitle
                            title={empty().title}
                            class="text-xs font-medium text-muted-foreground"
                          />
                        </EmptyHeader>
                        <EmptyContent>
                          <View class="flex-row flex-wrap items-center justify-center gap-1.5">
                            <UiButton
                              size="xs"
                              variant="secondary"
                              label="New thread"
                              accessibilityLabel="New thread"
                              disabled={newThreadTarget() === null}
                              onPress={createGlobalThread}
                              testID="sidebar-empty-new-thread"
                            />
                          </View>
                        </EmptyContent>
                      </Empty>
                    </If>
                    <If when={empty().variant === "search"}>
                      <Empty class="border-0 px-2 py-4">
                        <EmptyHeader>
                          <EmptyMedia variant="icon"><UiIcon name="search" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                          <EmptyTitle
                            title={empty().title}
                            class="text-xs font-medium text-muted-foreground"
                          />
                        </EmptyHeader>
                      </Empty>
                    </If>
                    <If
                      when={
                        empty().variant === "filtered" ||
                        empty().variant === "env_no_matches" ||
                        empty().variant === "grouped_no_matches"
                      }
                    >
                      <Text
                        testID={empty().testID}
                        class="px-2.5 py-1 text-xs text-muted-foreground/70"
                      >
                        {empty().title}
                      </Text>
                    </If>
                    <If when={empty().variant === "project_empty"}>
                      <Text class="pl-8 pr-2.5 py-0.5 text-xs text-muted-foreground/60">
                        {empty().title}
                      </Text>
                    </If>
                    <If
                      when={
                        empty().variant === "grouped_no_projects" ||
                        empty().variant === "env_no_projects"
                      }
                    >
                      <View class="gap-1 px-2 py-1">
                        <Text class="text-xs text-muted-foreground">{empty().title}</Text>
                        <If when={empty().description !== undefined}>
                          <Text class="text-xs text-muted-foreground/60">
                            {empty().description}
                          </Text>
                        </If>
                        <If
                          when={
                            empty().showSingleEnvAddProject === true &&
                            empty().environmentId !== undefined
                          }
                        >
                          <View class="pt-1 flex-row">
                            <Button
                              ref={(el) => {
                                emptyAddRef = el;
                              }}
                              variant="outline"
                              size="xs"
                              label="Add project"
                              onPress={() => {
                                const envId = empty().environmentId;
                                if (envId !== undefined) openEnvAddProject(envId, emptyAddRef);
                              }}
                              testID="empty-add-project"
                              class="h-6 rounded-md border-border/70 bg-background px-2 text-xs font-medium"
                            />
                          </View>
                        </If>
                      </View>
                    </If>
                  </>
                );
              }}
            </If>

            <If when={row().kind === "collapsible_section_header"}>
              {() => {
                const header = computed(
                  () => row() as Extract<SidebarListRow, { kind: "collapsible_section_header" }>,
                );
                let headerNode: ViewRef | null = null;
                const shelfHeaderHover = createIconHover();
                effect(() => {
                  const section = header().section;
                  const node = headerNode;
                  if (node === null) return;
                  if (section === "snoozed" || section === "bottom_snoozed") {
                    snoozedShelfHeaderRef = node;
                    return () => {
                      if (snoozedShelfHeaderRef === node) snoozedShelfHeaderRef = null;
                    };
                  }
                });
                return (
                  <View
                    classList={{
                      "mt-2 border-t border-sidebar-border/70 pt-2": header().topBorder,
                      "pt-1.5": !header().topBorder,
                    }}
                  >
                    <Button
                      ref={(el) => {
                        headerNode = el;
                        const section = header().section;
                        if (section === "snoozed" || section === "bottom_snoozed") {
                          snoozedShelfHeaderRef = el;
                        }
                      }}
                      variant="ghost"
                      size="sm"
                      onMouseEnter={shelfHeaderHover.onMouseEnter}
                      onMouseLeave={shelfHeaderHover.onMouseLeave}
                      onPress={() => {
                        if (header().section === "settled") toggleSettledShelf();
                        else toggleSnoozedShelf();
                      }}
                      accessibilityLabel={header().accessibilityLabel}
                      accessibilityState={{ expanded: header().expanded }}
                      testID={header().headerTestID}
                      class="h-7 w-full flex-row items-center gap-1.5 rounded-md px-2 font-normal transition hover:bg-sidebar-accent/60 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <IconHoverScope hover={shelfHeaderHover.hovered}>
                        <UiIcon
                          name={header().section === "settled" ? "check" : "clock"}
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                          <Text class="truncate text-xs font-medium text-muted-foreground">
                            {header().label}
                          </Text>
                          <Text
                            testID={header().countTestID}
                            class="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground/70"
                          >
                            {String(header().count)}
                          </Text>
                        </View>
                        <UiIcon
                          name="chevronRight"
                          rotateDeg={() => resolveChevronRotateDeg(header().expanded)}
                          recycleKey={() => header().key}
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                      </IconHoverScope>
                    </Button>
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "settled_show_more"}>
              {() => {
                const more = computed(
                  () => row() as Extract<SidebarListRow, { kind: "settled_show_more" }>,
                );
                return (
                  <HoverButton
                    variant="ghost"
                    size="xs"
                    label={`Show ${more().nextBatchCount} more`}
                    testID="sidebar-settled-show-more"
                    accessibilityLabel={`Show ${more().nextBatchCount} more settled threads`}
                    onPress={showMoreSettled}
                    class="h-7 w-full justify-start gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"
                    leading={<UiIcon name="chevronDown" class="size-3 shrink-0 text-current" />}
                   />
                );
              }}
            </If>

            <If when={row().kind === "unified_thread"}>
              {() => {
                const uRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "unified_thread" }>,
                );
                const treeRow = computed<ThreadTreeRow>(() => ({
                  thread: uRow().entry.thread,
                  depth: 0,
                  childCount: 0,
                }));
                return (
                  <ThreadRow
                    registry={props.registry}
                    environmentId={computed(() => uRow().entry.environmentId)}
                    environmentName={computed(() => uRow().entry.environmentName)}
                    environmentLabel={computed(() =>
                      uRow().showEnvironmentLabel ? uRow().entry.environmentName : undefined,
                    )}
                    projectLabel={computed(() =>
                      uRow().showProjectBadge && uRow().entry.projectTitle !== ""
                        ? uRow().entry.projectTitle
                        : undefined,
                    )}
                    inset={computed(() => "unified" as const)}
                    scopeKey={computed(() => uRow().entry.scopeKey)}
                    row={treeRow}
                    runningSubagentCount={computed(() => uRow().entry.runningSubagentCount)}
                    selection={selectionContext}
                    snooze={snoozeContext}
                    onOpenSideChat={props.onOpenSideChat}
                  />
                );
              }}
            </If>

            <If when={row().kind === "environment_header"}>
              {() => {
                const env = computed(
                  () => row() as Extract<SidebarListRow, { kind: "environment_header" }>,
                );
                let envAddRef: ViewRef | null = null;
                return (
                  <View
                    testID={`environment-${env().environmentId}`}
                    class="h-7 px-2 pt-1 flex-row items-center gap-1.5"
                  >
                    <ConnectionStatusDot
                      state={env().connectionState}
                      sizeClass="size-1.5"
                      testID={`environment-dot-${env().environmentId}`}
                    />
                    <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                      <Text
                        class="flex-1 min-w-0 truncate text-xs font-medium"
                        classList={{
                          "text-sidebar-foreground": env().isActiveEnvironment,
                          "text-muted-foreground": !env().isActiveEnvironment,
                        }}
                      >
                        {env().displayName}
                      </Text>
                      <Text
                        class="shrink-0 truncate text-xs text-muted-foreground/60"
                        style={{ maxWidth: 120 }}
                      >
                        {env().hostPort}
                      </Text>
                    </View>
                    <HoverButton
                      ref={(el) => {
                        envAddRef = el;
                      }}
                      variant={addProjectEnvId() === env().environmentId ? "secondary" : "ghost"}
                      size="icon-xs"
                      accessibilityLabel={`Add project on ${env().displayName}`}
                      onPress={() => openEnvAddProject(env().environmentId, envAddRef)}
                      testID={
                        env().isActiveEnvironment
                          ? "toggle-add-project"
                          : `add-project-${env().environmentId}`
                      }
                      class="size-6 rounded-md focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    ><UiIcon name="plus" class="size-3 shrink-0 text-current" /></HoverButton>
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "project_header"}>
              {() => {
                const pRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "project_header" }>,
                );
                return (
                  <SidebarProjectHeaderRow
                    row={pRow}
                    onToggleCollapsed={() =>
                      toggleProjectCollapsed(pRow().environmentId, pRow().project.id)
                    }
                    onCreateThread={(projectId) =>
                      void createThread(pRow().environmentId, projectId)
                    }
                    onOpenProjectSettings={(projectId) =>
                      openProjectSettingsFor(pRow().environmentId, projectId)
                    }
                    onRequestDeleteProject={(project, threadCount) =>
                      deleteProjectTarget.set({
                        environmentId: pRow().environmentId,
                        project,
                        threadCount,
                      })
                    }
                    onMove={(direction) =>
                      moveProjectRows(pRow().visibleKeyRows, pRow().index, direction)
                    }
                    onSetGroupingOverride={(selection) =>
                      setProjectGroupingOverride(
                        projectIdentityKey(pRow().environmentId, pRow().project.id),
                        selection,
                      )
                    }
                    onRecordUserInput={selectionContext.onRecordUserInput}
                  />
                );
              }}
            </If>

            <If when={row().kind === "group_header"}>
              {() => {
                const gRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "group_header" }>,
                );
                return (
                  <SidebarGroupHeaderRow
                    row={gRow}
                    threadsByEnv={listedThreadsByEnv}
                    onToggleCollapsed={() => toggleGroupCollapsed(gRow().group.groupKey)}
                    onCreateThread={(environmentId, projectId) =>
                      void createThread(environmentId, projectId)
                    }
                    onOpenProjectSettings={openProjectSettingsFor}
                    onRequestDeleteProject={(environmentId, project, threadCount) =>
                      deleteProjectTarget.set({ environmentId, project, threadCount })
                    }
                    onMove={(direction) =>
                      moveProjectRows(gRow().visibleKeyRows, gRow().index, direction)
                    }
                    onSetGroupingOverride={setProjectGroupingOverride}
                    onRecordUserInput={selectionContext.onRecordUserInput}
                  />
                );
              }}
            </If>

            <If when={row().kind === "group_member_chips"}>
              {() => {
                const chipsRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "group_member_chips" }>,
                );
                return (
                  <View class="pl-8 pr-2 pb-0.5 flex-row flex-wrap items-center gap-1">
                    <Each of={chipsRow().chips} key={(chip) => chip.member.identityKey}>
                      {(chip) => (
                        <Button
                          variant="secondary"
                          size="xs"
                          label={chip().label}
                          testID={`project-group-member-${chip().domId}`}
                          accessibilityLabel={`Select ${chip().member.project.title} on ${chip().label}`}
                          onPress={() =>
                            props.registry.selectEnvironmentProjectThread(
                              chip().member.environmentId,
                              chip().member.project.id,
                              null,
                            )
                          }
                          leading={
                            <ConnectionStatusDot
                              state={chip().member.connectionState}
                              sizeClass="size-1.5"
                            />
                          }
                          class="h-5 gap-1 rounded bg-muted/60 px-1.5 text-[10px] text-muted-foreground hover:bg-sidebar-accent"
                        />
                      )}
                    </Each>
                  </View>
                );
              }}
            </If>

            <If when={row().kind === "tree_thread"}>
              {() => {
                const tRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "tree_thread" }>,
                );
                const isTopicRow = computed(
                  () => tRow().topicLead !== undefined || tRow().key.startsWith("topic:"),
                );
                const tKey = computed(() =>
                  threadIdentityKey(tRow().environmentId, tRow().row.thread.id),
                );
                return (
                  <ThreadRow
                    registry={props.registry}
                    environmentId={computed(() => tRow().environmentId)}
                    environmentName={computed(() => tRow().environmentName)}
                    environmentLabel={computed(() => tRow().environmentLabel)}
                    inset={computed(() =>
                      isTopicRow() ? ("topic" as const) : ("folder" as const),
                    )}
                    scopeKey={computed(() => tRow().scopeKey)}
                    row={computed(() => tRow().row)}
                    runningSubagentCount={computed(() => tRow().runningSubagentCount)}
                    topicLead={computed(() => tRow().topicLead)}
                    collapsed={computed(() => collapsedThreadKeys().has(tKey()))}
                    onToggleCollapse={() => toggleThreadCollapsed(tKey())}
                    onOpenTopicOverview={props.onOpenTopicOverview}
                    onOpenPage={props.onOpenPage}
                    selection={selectionContext}
                    snooze={snoozeContext}
                    onOpenSideChat={props.onOpenSideChat}
                  />
                );
              }}
            </If>

            <If when={row().kind === "snoozed_shelf_thread"}>
              {() => {
                const sRow = computed(
                  () => row() as Extract<SidebarListRow, { kind: "snoozed_shelf_thread" }>,
                );
                return (
                  <SidebarSnoozedShelfRow
                    row={sRow}
                    selectionState={selectionState}
                    selectionMode={selectionMode}
                    vimActive={selectionContext.vimActive}
                    vimCursorKey={selectionContext.vimCursorKey}
                    resolveSnoozeRecord={resolveSnoozeRecordForKey}
                    snoozeNowMs={snoozeNowMs}
                    onToggleSelect={handleThreadToggleSelect}
                    onPress={handleThreadPress}
                    onOpenSnooze={(entry, triggerRef) =>
                      openSnoozeDialog([entry], "custom", triggerRef)
                    }
                    onUnsnooze={(key) => unsnoozeLocalKeys([key])}
                  />
                );
              }}
            </If>
          </View>
        )}
      </List>

      <If when={showArchivedDock()}>
        <View
          testID="sidebar-archived-dock"
          class="shrink-0 border-t border-sidebar-border/80 bg-sidebar"
        >
          <View class="px-2 py-1">
            <HoverButton
              variant="ghost"
              size="sm"
              onPress={toggleArchivedShelf}
              accessibilityLabel={
                unifiedArchivedExpanded()
                  ? `Collapse archived threads (${archivedDockEntries().length})`
                  : `Expand archived threads (${archivedDockEntries().length})`
              }
              accessibilityState={{ expanded: unifiedArchivedExpanded() }}
              testID="sidebar-archived-header"
              class="h-7 w-full flex-row items-center gap-1.5 rounded-md px-2 font-normal transition hover:bg-sidebar-accent/60 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <UiIcon name="archive" class="size-3 shrink-0 tint-muted-foreground" />
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <Text class="truncate text-xs font-medium text-muted-foreground">
                  Archived
                </Text>
                <Text
                  testID="sidebar-archived-count"
                  class="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground/70"
                >
                  {String(archivedDockEntries().length)}
                </Text>
              </View>
              <UiIcon
                name="chevronDown"
                rotateDeg={() => (unifiedArchivedExpanded() ? 0 : 180)}
                recycleKey={() => "dock:archived"}
                class="size-3 shrink-0 tint-muted-foreground"
              />
            </HoverButton>
          </View>
          <If when={unifiedArchivedExpanded()}>
            <Scroll
              testID="sidebar-archived-scroll"
              style={{ maxHeight: 220 }}
              contentClass="px-2 pb-1.5 gap-0.5"
            >
              <Each of={archivedDockEntries()} key={(entry) => entry.key}>
                {(entry) => {
                  const treeRow = computed<ThreadTreeRow>(() => ({
                    thread: entry().thread,
                    depth: 0,
                    childCount: 0,
                  }));
                  return (
                    <ThreadRow
                      registry={props.registry}
                      environmentId={computed(() => entry().environmentId)}
                      environmentName={computed(() => entry().environmentName)}
                      environmentLabel={computed(() =>
                        entries().length > 1 ? entry().environmentName : undefined,
                      )}
                      projectLabel={computed(() =>
                        showProjectBadge() && entry().projectTitle !== ""
                          ? entry().projectTitle
                          : undefined,
                      )}
                      inset={computed(() => "unified" as const)}
                      scopeKey={computed(() => entry().scopeKey)}
                      row={treeRow}
                      runningSubagentCount={computed(() => entry().runningSubagentCount)}
                      selection={selectionContext}
                      snooze={snoozeContext}
                      onOpenSideChat={props.onOpenSideChat}
                    />
                  );
                }}
              </Each>
            </Scroll>
          </If>
        </View>
      </If>

      <ThreadNotificationToasts
        items={notificationCoordinator.toasts()}
        onOpen={(item) => {
          notificationCoordinator.dismissToast(item.id);
          notificationCapabilities.focusWindow();
          openNotificationTarget(item);
        }}
        onDismiss={(toastId) => notificationCoordinator.dismissToast(toastId)}
      />

      {/* C-Gear moves these tools into its bottom row. */}
      <If when={props.registry.themeStyle() !== "cgear"}>
      <View
        testID="sidebar-footer"
        class="h-9 shrink-0 border-t border-sidebar-border px-2 flex-row items-center gap-1"
      >
        <View class="shrink-0 flex-row items-center gap-0.5">
          <UiTooltip
            text="Settings"
            side="top"
            align="start"
            trigger={
              <UiIconButton
                icon="settings"
                size="sm"
                accessibilityLabel="Open settings"
                disabled={props.onOpenSettings === undefined}
                onPress={() => props.onOpenSettings?.()}
                testID="open-settings"
              />
            }
          />
          <If when={props.onOpenPage !== undefined}>
            <UiTooltip
              text={
                props.activePage?.() === "pull-requests"
                  ? "Pull Requests (click to return to chat)"
                  : "Pull Requests"
              }
              side="top"
              trigger={
                <UiIconButton
                  icon="gitPullRequest"
                  size="sm"
                  active={props.activePage?.() === "pull-requests"}
                  accessibilityLabel={
                    props.activePage?.() === "pull-requests"
                      ? "Return to chat from Pull Requests"
                      : "Open Pull Requests inbox"
                  }
                  onPress={() =>
                    props.onOpenPage?.(
                      props.activePage?.() === "pull-requests" ? "chat" : "pull-requests",
                    )
                  }
                  testID="sidebar-nav-pull-requests"
                />
              }
            />
            <UiTooltip
              text={
                props.activePage?.() === "issues"
                  ? "Issues (click to return to chat)"
                  : "Issues"
              }
              side="top"
              trigger={
                <UiIconButton
                  icon="circleDot"
                  size="sm"
                  active={props.activePage?.() === "issues"}
                  accessibilityLabel={
                    props.activePage?.() === "issues"
                      ? "Return to chat from Issues"
                      : "Open Issues inbox"
                  }
                  onPress={() =>
                    props.onOpenPage?.(
                      props.activePage?.() === "issues" ? "chat" : "issues",
                    )
                  }
                  testID="sidebar-nav-issues"
                />
              }
            />
          </If>
          <UiTooltip
            text="Pair server"
            side="top"
            trigger={
              <UiIconButton
                icon="server"
                size="sm"
                accessibilityLabel="Pair server"
                onPress={props.onOpenPairing}
                testID="open-pairing"
              />
            }
          />
          <ThreadNotificationsControl
            preferences={notificationPrefs()}
            permissionState={notificationPermission()}
            permissionMessage={notifications.message()}
            pendingCount={notificationCoordinator.pendingCount()}
            toastCount={notificationCoordinator.toasts().length}
            onSelectMode={notifications.selectMode}
            onToggleInApp={(inAppEnabled) => void notifications.update({ inAppEnabled })}
            onToggleOnlyWhenNeeded={(onlyWhenNeeded) => void notifications.update({ onlyWhenNeeded })}
            onClearAll={() => notificationCoordinator.clearAll()}
          />
          <UiTooltip
            text={`Theme: ${theme()}`}
            side="top"
            trigger={
              <UiIconButton
                icon={themeIcon()}
                size="sm"
                accessibilityLabel="Cycle color theme"
                onPress={cycleTheme}
                testID="sidebar-theme-toggle"
              />
            }
          />
        </View>
        <HostPressureIndicator registry={props.registry} />
      </View>
      </If>

      <NewTopicDialog
        registry={props.registry}
        open={newTopicDialogOpen()}
        environmentId={props.registry.activeEnvironmentId()}
        initialProject={(() => {
          const scoped = scopedProjectTarget();
          if (scoped !== null) return scoped;
          const activeEnv = props.registry.activeEnvironmentId();
          const activeProj = props.registry.activeProjectId();
          if (activeEnv !== null && activeProj !== null) {
            const match = props.registry
              .getStore(activeEnv)
              ?.projects()
              .find((p) => p.id === activeProj);
            if (match !== undefined) {
              return { environmentId: activeEnv, projectId: activeProj };
            }
          }
          return null;
        })()}
        onClose={() => newTopicDialogOpen.set(false)}
        onCreated={() => {
          props.onOpenPage?.("chat");
        }}
      />

      <If when={addProjectEnvId() !== null}>
        <AddProjectDialog
          registry={props.registry}
          environmentId={addProjectEnvId()}
          initialMode={addProjectInitialMode()}
          onClose={() => addProjectEnvId.set(null)}
          onProjectSelected={clearIncompatibleScope}
          onRestoreFocus={() => lastAddProjectTrigger?.focus()}
        />
      </If>
      <If when={deleteProjectTarget() !== null}>
        <DeleteProjectDialog
          registry={props.registry}
          target={deleteProjectTarget()}
          onClose={() => deleteProjectTarget.set(null)}
          onDeleted={(envId, projectId) => {
            if (
              scopedProjectTarget()?.environmentId === envId &&
              scopedProjectTarget()?.projectId === projectId
            ) {
              scopedProjectTarget.set(null);
            }
            if (
              props.registry.activeEnvironmentId() === envId &&
              props.registry.activeProjectId() === projectId
            ) {
              props.registry.selectEnvironmentProjectThread(envId, null, null);
            }
          }}
        />
      </If>
      <If when={deleteThreadsTarget() !== null}>
        <DeleteThreadsDialog
          targets={deleteThreadsTarget()}
          busy={bulkProgress() !== null}
          onClose={() => deleteThreadsTarget.set(null)}
          onConfirm={(snapshot) => {
            deleteThreadsTarget.set(null);
            void executeBulkAction(
              "delete",
              snapshot.map((item) => item.key),
            );
          }}
        />
      </If>
      <If when={snoozeDialogTarget() !== null}>
        <CustomSnoozeDialog
          open={snoozeDialogTarget() !== null}
          initialView={snoozeDialogTarget()?.initialView ?? "presets"}
          targetCount={snoozeDialogTarget()?.entries.length ?? 0}
          targetLabel={
            snoozeDialogTarget() === null
              ? ""
              : snoozeDialogTarget()!.entries.length === 1
                ? `${snoozeDialogTarget()!.entries[0]!.thread.title} · ${snoozeDialogTarget()!.entries[0]!.environmentName}`
                : `${snoozeDialogTarget()!.entries.length} selected threads`
          }
          currentSnoozedUntil={snoozeDialogTarget()?.currentSnoozedUntil ?? null}
          nowMs={snoozeNowMs()}
          onClose={() => snoozeDialogTarget.set(null)}
          onSelectSnooze={(snoozedUntil) => {
            const target = snoozeDialogTarget();
            if (target !== null) {
              void applyServerSnooze(target.entries, snoozedUntil);
            }
          }}
          onUnsnooze={
            snoozeDialogTarget()?.currentSnoozedUntil !== null &&
            snoozeDialogTarget()?.entries.length === 1
              ? () => {
                  const target = snoozeDialogTarget();
                  if (target !== null && target.entries.length === 1) {
                    unsnoozeLocalKeys([target.entries[0]!.key]);
                  }
                }
              : undefined
          }
          onRestoreFocus={restoreFocusAfterSnoozeDialog}
        />
      </If>
      <If when={threadGroupDialogTarget() !== null}>
        <ThreadGroupDialog
          registry={props.registry}
          request={threadGroupDialogTarget()}
          existingGroups={existingThreadGroups()}
          allMembersForGroup={allMembersForThreadGroup}
          onClose={() => threadGroupDialogTarget.set(null)}
        />
      </If>
    </View>
  );
}

interface DeleteThreadsDialogProps {
  targets: SidebarVisibleThreadEntry[] | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (targets: SidebarVisibleThreadEntry[]) => void;
}

function DeleteThreadsDialog(props: DeleteThreadsDialogProps) {
  const count = computed(() => props.targets?.length ?? 0);
  const envCount = computed(() =>
    props.targets !== null ? summarizeBulkSelection(props.targets).environmentCount : 0,
  );
  const preview = computed(() => (props.targets ?? []).slice(0, 5));
  const extraCount = computed(() => Math.max(0, count() - preview().length));

  return (
    <Dialog
      open={props.targets !== null}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
    >
      <DialogContent
        showCloseButton={!props.busy}
        accessibilityLabel="Delete selected threads"
        testID="delete-threads-dialog"
        class="max-w-md"
      >
        <DialogHeader>
          <DialogTitle text={`Delete ${count()} ${count() === 1 ? "thread" : "threads"}`} />
          <DialogDescription
            text={
              envCount() > 1
                ? `Permanently remove these ${count()} threads across ${envCount()} environments? Files on disk will not be deleted.`
                : `Permanently remove ${count() === 1 ? "this thread" : `these ${count()} threads`} from this server? Files on disk will not be deleted.`
            }
          />
        </DialogHeader>
        <If when={preview().length > 0}>
          <View class="gap-1 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
            <Each of={preview()} key={(item) => item.key}>
              {(item) => (
                <View class="flex-row items-center justify-between gap-2 min-w-0">
                  <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                    {item().thread.title}
                  </Text>
                  <If when={envCount() > 1}>
                    <Text class="shrink-0 text-[10px] text-muted-foreground">
                      {item().environmentName}
                    </Text>
                  </If>
                </View>
              )}
            </Each>
            <If when={extraCount() > 0}>
              <Text class="text-[11px] text-muted-foreground">
                {`…and ${extraCount()} more`}
              </Text>
            </If>
          </View>
        </If>
        <DialogFooter>
          <UiButton
            size="sm"
            variant="ghost"
            label="Cancel"
            disabled={props.busy}
            onPress={props.onClose}
            testID="delete-threads-cancel"
          />
          <UiButton
            size="sm"
            variant="danger"
            label={
              props.busy
                ? "Deleting…"
                : `Delete ${count()} ${count() === 1 ? "thread" : "threads"}`
            }
            busy={props.busy}
            disabled={props.busy || count() === 0}
            onPress={() => {
              if (props.targets !== null) props.onConfirm(props.targets);
            }}
            testID="delete-threads-confirm"
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface DeleteProjectDialogProps {
  registry: ClientRegistry;
  target: { environmentId: EnvironmentId; project: ProjectShell; threadCount: number } | null;
  onClose: () => void;
  onDeleted: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}

function DeleteProjectDialog(props: DeleteProjectDialogProps) {
  const busy = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    props.target;
    error.set(null);
  });

  const confirmDelete = async () => {
    const target = props.target;
    if (target === null || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await dispatchChecked(props.registry, target.environmentId, {
        type: "projectDelete",
        projectId: target.project.id,
      });
      props.onDeleted(target.environmentId, target.project.id);
      props.onClose();
    } catch (deleteError) {
      error.set(describeError(deleteError));
    } finally {
      busy.set(false);
    }
  };

  const threadLabel = computed(() => {
    const count = props.target?.threadCount ?? 0;
    return `${count} ${count === 1 ? "thread" : "threads"}`;
  });

  return (
    <Dialog
      open={props.target !== null}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
    >
      <DialogContent
        showCloseButton={!busy()}
        accessibilityLabel="Delete project"
        testID="delete-project-dialog"
        class="max-w-md"
      >
        <DialogHeader>
          <DialogTitle text="Delete project" />
          <DialogDescription
            text={
              props.target !== null
                ? `Remove “${props.target.project.title}” and its ${threadLabel()} from this server? Files on disk will not be deleted.`
                : ""
            }
          />
        </DialogHeader>
        <If when={props.target !== null}>
          <View class="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
            <Text class="truncate font-mono text-xs text-muted-foreground">
              {props.target?.project.workspaceRoot ?? ""}
            </Text>
          </View>
        </If>
        <UiErrorBanner message={error()} />
        <DialogFooter>
          <UiButton
            size="sm"
            variant="ghost"
            label="Cancel"
            disabled={busy()}
            onPress={props.onClose}
          />
          <UiButton
            size="sm"
            variant="danger"
            label={busy() ? "Deleting…" : "Delete project"}
            busy={busy()}
            disabled={busy()}
            onPress={() => void confirmDelete()}
            testID="delete-project-confirm"
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
