import type { ScriptPreviewRequest } from "./previewTarget";
import type { ClosedPanelView, createClosedPanelViews } from "./closedPanelViews";
import type { JumpRequest } from "./jumpRequest";
import {
  cleanup,
  computed,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type KeyEvent,
  type ScrollRef,
  type ViewRef,
  type WheelEvent as NshWheelEvent,
} from "nsh";
import { ContextMenu, Menu, MenuItem, MenuSeparator, Tabs } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Card,
  ContextMenuItem,
  ContextMenuSeparator,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type { ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { AssistantCitation } from "./assistantCitations";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import { HoverBaseButton, UiIcon, UiIconButton, type IconName, HoverView } from "./icons";
import { UiButton, UiTooltip } from "./primitives";
import { describeError, runtimeModeLabel } from "./logic";
import { isSideChatUnused } from "./sideChat";
import {
  adjacentRightPanelSurfaceId,
  clampRightPanelTabScrollOffset,
  closeRightPanelSurfaces,
  createRightPanelDragPayload,
  moveRightPanelSurfaces,
  moveRightPanelSurfacesByStep,
  parseRightPanelDragPayload,
  planReopenRightPanelSurface,
  pruneRightPanelSelection,
  reopenAllRightPanelSurfaces,
  resolveTabDragAutoScrollDirection,
  rightPanelSelectionIds,
  shiftClickSelection,
  toggleRightPanelSelection,
  type RightPanelSelection,
} from "./rightPanelTabs";
import {
  isSubagentStatusActive,
  SideThreadPane,
  SubagentsTab,
  summarizeSubagents,
  type SubagentListEntry,
} from "./SubagentsTab";
import { TerminalTab } from "./TerminalTab";
import type { TerminalContextChip } from "./terminalContextChips";
import { PreviewPanel } from "./PreviewPanel";
import { PullRequestPanel } from "./PullRequestPanel";
import { IssueDetailPanel, type RequestedIssueTarget } from "./IssueDetailPanel";
import { uiStorage } from "./nshPersistence";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import {
  createRightPanelSessionCache,
  MAX_CLOSED_SURFACES,
  resolveDefaultRightPanelSurface,
  resolveRightPanelSyncAction,
  RIGHT_PANEL_SURFACES_STORAGE_KEY,
  rightPanelContextKey,
  type AnyRightPanelSurface,
  type PersistedRightPanelSurface,
  type WebStorageLike,
} from "./workspaceLayout";

export type RightPanelSurface = AnyRightPanelSurface;

/** Where a right panel jump request lands. */
export type RightPanelJumpTarget =
  | { readonly kind: "view"; readonly view: ClosedPanelView }
  | { readonly kind: "file"; readonly path: string; readonly line?: number }
  | { readonly kind: "preview"; readonly preview: ScriptPreviewRequest }
  | { readonly kind: "terminal"; readonly terminalId: string }
  | { readonly kind: "subagent"; readonly threadId: ThreadId | null }
  | {
      readonly kind: "sideChat";
      readonly threadId: ThreadId;
      readonly initialDraft?: string;
      readonly initialCitation?: AssistantCitation;
    }
  | { readonly kind: "pullRequest"; readonly reference?: string; readonly url?: string }
  | { readonly kind: "issue"; readonly issue: Omit<RequestedIssueTarget, "nonce"> }
  | { readonly kind: "surface"; readonly surface: "changes" | "files" | "terminal" };

export interface RightPanelProps {
  registry: ClientRegistry;
  onClose?: () => void;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  panelMode?: "inline" | "overlay";
  onResetWidth?: () => void;
  closedViews?: ReturnType<typeof createClosedPanelViews>;
  /** The pending jump for this panel's thread. Call `onJumpHandled` once it ran. */
  jumpRequest?: JumpRequest<RightPanelJumpTarget> | null;
  onJumpHandled?: (nonce: number) => void;
  onAddSideChat?: (options?: { sandbox?: boolean }) => void;
  sideChatAvailable?: boolean;
  sideChatDisabledReason?: string | null;
  onAddSideChatToParent?: (thread: ThreadShell) => void;
  onTerminalFocusChange?: (focused: boolean) => void;
  onCreatePullRequest?: () => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenTopicOverview?: () => void;
  onAttachTerminalContext?: (chip: TerminalContextChip) => void;
  autoFocusOnMount?: boolean;
  storage?: WebStorageLike;
  sessionCache?: ReturnType<typeof createRightPanelSessionCache>;
}

const TAB_MENU_POPUP_CLASS =
  "w-56 rounded-lg border border-border bg-popover p-1 shadow-lg";
const ADD_MENU_POPUP_CLASS =
  "z-50 w-64 max-w-72 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg transition duration-150 ease-[cubic-bezier(0.25,0.1,0.25,1)] origin-top";
const ADD_MENU_STARTING_CLASS = "opacity-0 scale-95 -translate-y-2";
const ADD_MENU_ENDING_CLASS = "opacity-0 scale-95";
const ADD_MENU_MAX_HEIGHT = 360;
const ADD_MENU_ITEM_CLASS =
  "relative flex h-7 cursor-default flex-row items-center gap-1.5 rounded-sm px-2 py-1 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground disabled:pointer-events-none disabled:opacity-50";
const ADD_MENU_CHECKBOX_ITEM_CLASS =
  "relative flex h-7 min-w-0 cursor-default flex-row items-center gap-1.5 overflow-hidden rounded-sm py-1 pr-2 pl-8 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground disabled:pointer-events-none disabled:opacity-50";
const ADD_MENU_INDICATOR_CLASS =
  "pointer-events-none absolute left-2 flex size-3.5 items-center justify-center opacity-0 checked:opacity-100";
const ADD_MENU_SEPARATOR_CLASS = "-mx-1 my-1 h-px bg-border";
const ADD_MENU_LABEL_CLASS = "px-2 py-1";
const ADD_MENU_LABEL_TEXT_CLASS =
  "text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";
const NARROW_TOUCH_SELECTION_MAX_WIDTH = 460;

function threadSurface(threadId: ThreadId): Extract<RightPanelSurface, { kind: "thread" }> {
  return {
    id: `thread:${threadId}`,
    kind: "thread",
    threadId,
  };
}

function surfaceIcon(kind: RightPanelSurface["kind"]): IconName {
  switch (kind) {
    case "changes":
      return "gitBranch";
    case "files":
      return "fileCode";
    case "subagents":
    case "thread":
      return "bot";
    case "terminal":
      return "terminal";
    case "preview": return "monitor";
    case "peers":
      return "server";
    case "pull-request":
      return "gitPullRequest";
    case "issue":
      return "circleDot";
  }
}

function surfaceTestId(surface: RightPanelSurface): string {
  switch (surface.kind) {
    case "changes":
    case "files":
    case "subagents":
    case "terminal":
    case "preview":
    case "peers":
    case "pull-request":
    case "issue":
      return `inspector-tab-${surface.kind}`;
    case "thread":
      return `inspector-tab-thread-${surface.threadId}`;
  }
}

export function RightPanel(props: RightPanelProps) {
  const sessionCache = props.sessionCache ?? createRightPanelSessionCache(props.storage);
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const threadId = computed(() => props.registry.activeThreadId());
  const ready = computed(
    () => environmentId() !== null && store() !== null && threadId() !== null,
  );
  const contextKey = () => {
    const env = environmentId();
    const parent = threadId();
    return env && parent ? rightPanelContextKey(env, parent) : null;
  };
  const selectionScope = computed(() => contextKey());

  const isTopicLead = computed(() => {
    const currentStore = store();
    const tid = threadId();
    if (currentStore === null || tid === null) return false;
    return isTopicLeadThread({
      threadId: tid,
      topicByLeadThread: currentStore.getTopicByLeadThreadId(tid),
    });
  });
  const activeThread = computed(() => {
    const currentStore = store();
    const tid = threadId();
    if (currentStore === null || tid === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === tid) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === tid) ?? null;
  });
  const isStandaloneProjectFree = computed(() => {
    const thread = activeThread();
    if (thread === null || isTopicLead()) return false;
    const currentStore = store();
    return (
      resolveEffectiveProjectId({
        thread,
        topicByLeadThread: null,
        projects: currentStore?.projects() ?? [],
        fallbackProjectId: null,
      }) === null
    );
  });
  const defaultSurface = computed<PersistedRightPanelSurface>(() =>
    resolveDefaultRightPanelSurface(isTopicLead()),
  );

  const loadState = (key: string | null) => {
    const fallback = defaultSurface();
    const state = sessionCache.load(key, fallback);
    const parent = threadId();
    const current = store();
    const children = new Set(summarizeSubagents(current, parent).entries.map((entry) => entry.id));
    const valid = (surface: RightPanelSurface) =>
      surface.kind !== "thread" ||
      (parent !== null &&
        (children.has(surface.threadId) ||
          current?.threads().some(
            (thread) => thread.id === surface.threadId && thread.lineage.parentThreadId === parent,
          )));
    const tabs = state.surfaces.filter(valid);
    if (!tabs.length) tabs.push(fallback);
    return {
      surfaces: tabs,
      activeSurfaceId: tabs.some((tab) => tab.id === state.activeSurfaceId)
        ? state.activeSurfaceId
        : tabs[0]!.id,
      closedSurfaces: state.closedSurfaces.filter(valid),
    };
  };
  let loadedKey = contextKey();
  let loadedHadPersistedState = loadedKey !== null && sessionCache.has(loadedKey);
  let hasUserMutatedTabs = false;
  let suppressNextHydrationSave = false;
  let loadedIsTopicLead = isTopicLead();
  const markTabsMutated = () => {
    hasUserMutatedTabs = true;
    suppressNextHydrationSave = false;
  };
  const initial = loadState(loadedKey);
  const surfaces = signal<RightPanelSurface[]>(initial.surfaces);
  const activeSurfaceId = signal<string>(initial.activeSurfaceId);
  const closedSurfaces = signal<RightPanelSurface[]>(initial.closedSurfaces);
  if (props.storage === undefined) {
    cleanup(
      uiStorage.subscribe(RIGHT_PANEL_SURFACES_STORAGE_KEY, () => {
        if (hasUserMutatedTabs || loadedKey === null || !sessionCache.has(loadedKey)) return;
        const next = untracked(() => loadState(loadedKey));
        loadedHadPersistedState = true;
        suppressNextHydrationSave = true;
        surfaces.set(next.surfaces);
        activeSurfaceId.set(next.activeSurfaceId);
        closedSurfaces.set(next.closedSurfaces);
      }),
    );
  }
  const pendingSideChatInit = signal<
    Record<string, { initialDraft?: string; initialCitation?: AssistantCitation }>
  >({});
  const hintedSideChatIds = signal<Record<string, boolean>>({});
  const hoveredTabId = signal<string | null>(null);
  const focusedTabId = signal<string | null>(null);
  const selection = signal<RightPanelSelection | null>(null);
  const touchSelection = signal<string[] | null>(null);
  const addMenuOpen = signal(false);
  const addMenuAvailableHeight = signal<number | null>(null);
  const addMenuMaxHeight = computed(() => {
    const available = addMenuAvailableHeight();
    return available !== null && available > 0
      ? Math.min(ADD_MENU_MAX_HEIGHT, available)
      : ADD_MENU_MAX_HEIGHT;
  });
  const tabMenuId = signal<string | null>(null);
  const layerfsAvailable = signal(false);
  let layerfsProbeSeq = 0;
  let lastLayerfsProbeEnvId: string | null = null;
  effect(() => {
    const envId = environmentId();
    if (envId === lastLayerfsProbeEnvId) return;
    lastLayerfsProbeEnvId = envId;
    const seq = ++layerfsProbeSeq;
    layerfsAvailable.set(false);
    if (envId === null || typeof props.registry.getWorkspaceBackends !== "function") return;
    void props.registry
      .getWorkspaceBackends(envId)
      .then((caps) => {
        if (seq !== layerfsProbeSeq || environmentId() !== envId) return;
        layerfsAvailable.set(caps?.layerfs?.available === true);
      })
      .catch(() => {
        if (seq !== layerfsProbeSeq || environmentId() !== envId) return;
        layerfsAvailable.set(false);
      });
  });
  const canAddSandboxSideChat = computed(
    () => layerfsAvailable() && (activeThread()?.projectId ?? null) !== null,
  );
  const panelWidth = signal(0);
  const dragState = signal<{
    targetId: string;
    movingIds: string[];
    draggedId: string;
    wasSelected: boolean;
  } | null>(null);
  const stripWidth = signal(0);
  const scrollMetrics = signal({
    offsetX: 0,
    contentWidth: 0,
    viewportWidth: 0,
  });
  const tabRefs = new Map<string, ViewRef>();
  const tabLayouts = new Map<string, { x: number; width: number }>();
  let tabsOriginX = 0;
  let tabScrollRef: ScrollRef | undefined;
  let dragAutoScrollTimer: number | null = null;
  let dragScrollDirection: -1 | 0 | 1 = 0;
  let disposed = false;

  const stopDragAutoScroll = () => {
    if (dragAutoScrollTimer !== null) {
      clearInterval(dragAutoScrollTimer);
      dragAutoScrollTimer = null;
    }
    dragScrollDirection = 0;
  };

  cleanup(() => {
    disposed = true;
    stopDragAutoScroll();
  });

  const focusTab = (surfaceId: string) => {
    queueMicrotask(() => {
      if (disposed) return;
      try {
        tabRefs.get(surfaceId)?.focus();
      } catch {
        // Ignore focus failures on non-interactive hosts.
      }
    });
  };

  const clearSelections = () => {
    selection.set(null);
    touchSelection.set(null);
  };

  const changedFileCount = signal(0);
  const requestedPrTarget = signal<{
    readonly reference: string;
    readonly url?: string;
    readonly nonce: number;
  } | null>(null);
  const requestedIssueTarget = signal<RequestedIssueTarget | null>(null);
  effect(() => {
    const key = contextKey();
    const topicLead = isTopicLead();
    const fallback = defaultSurface();
    const currentSurfaces = surfaces();
    const currentActiveSurfaceId = activeSurfaceId();
    const currentClosedSurfaces = closedSurfaces();
    const action = resolveRightPanelSyncAction({
      contextChanged: key !== loadedKey,
      hadPersistedState: loadedHadPersistedState,
      userMutated: hasUserMutatedTabs,
      loadedIsTopicLead,
      isTopicLead: topicLead,
    });
    if (action.load === "context") {
      const hadPersisted = key !== null && sessionCache.has(key);
      const next = untracked(() => loadState(key));
      loadedKey = key;
      loadedHadPersistedState = hadPersisted;
      hasUserMutatedTabs = false;
      loadedIsTopicLead = topicLead;
      changedFileCount.set(0);
      requestedPrTarget.set(null);
      requestedIssueTarget.set(null);
      hoveredTabId.set(null);
      focusedTabId.set(null);
      clearSelections();
      tabMenuId.set(null);
      dragState.set(null);
      stopDragAutoScroll();
      surfaces.set(next.surfaces);
      activeSurfaceId.set(next.activeSurfaceId);
      closedSurfaces.set(next.closedSurfaces);
      return;
    }
    if (action.load === "default") {
      const hadPersisted = key !== null && sessionCache.has(key);
      loadedHadPersistedState = hadPersisted;
      loadedIsTopicLead = topicLead;
      if (!hadPersisted) {
        surfaces.set([fallback]);
        activeSurfaceId.set(fallback.id);
        closedSurfaces.set([]);
      }
      return;
    }
    if (suppressNextHydrationSave) {
      suppressNextHydrationSave = false;
      return;
    }
    if (!action.shouldSave || key === null) return;
    loadedHadPersistedState = true;
    sessionCache.save(
      key,
      {
        surfaces: currentSurfaces,
        activeSurfaceId: currentActiveSurfaceId,
        closedSurfaces: currentClosedSurfaces,
      },
      fallback,
    );
  });

  const selectedIds = computed(() => {
    const touch = touchSelection();
    if (touch !== null) {
      return pruneRightPanelSelection(
        touch,
        surfaces().map((entry) => entry.id),
      );
    }
    return rightPanelSelectionIds(surfaces(), activeSurfaceId(), selection(), selectionScope());
  });
  const narrowPanel = computed(
    () => panelWidth() > 0 && panelWidth() <= NARROW_TOUCH_SELECTION_MAX_WIDTH,
  );

  effect(() => {
    const current = selection();
    if (current === null) return;
    if (rightPanelSelectionIds(surfaces(), activeSurfaceId(), current, selectionScope()).length === 0) {
      selection.set(null);
    }
  });

  effect(() => {
    const current = touchSelection();
    if (current === null) return;
    const next = pruneRightPanelSelection(
      current,
      surfaces().map((entry) => entry.id),
    );
    if (next.length !== current.length) {
      touchSelection.set(next.length > 0 ? next : null);
    }
  });

  effect(() => {
    const openId = tabMenuId();
    if (openId !== null && !surfaces().some((entry) => entry.id === openId)) {
      tabMenuId.set(null);
    }
  });

  effect(() => {
    if (selection() === null && touchSelection() === null) return;
    return keymap.bind(
      "escape",
      () => {
        clearSelections();
      },
      { when: "notEditing", repeat: false },
    );
  });

  const subagentSummary = computed(() => summarizeSubagents(store(), threadId()));
  const subagentById = computed(() => {
    const map = new Map<ThreadId, SubagentListEntry>();
    for (const entry of subagentSummary().entries) {
      map.set(entry.id, entry);
    }
    return map;
  });
  const subagentBadgeCount = computed(() =>
    subagentSummary().runningCount > 0
      ? subagentSummary().runningCount
      : subagentSummary().totalCount,
  );
  const subagentBadgeRunning = computed(() => subagentSummary().runningCount > 0);

  const activePullRequest = computed(() => {
    const envId = environmentId();
    const tid = threadId();
    if (envId === null || tid === null) return null;
    return props.registry.getThreadPullRequest(envId, tid)?.pullRequest ?? null;
  });

  const clearPendingSideChatInit = (targetThreadId: ThreadId) => {
    const current = pendingSideChatInit();
    if (!(targetThreadId in current)) return;
    const next = { ...current };
    delete next[targetThreadId];
    pendingSideChatInit.set(next);
  };

  const findThreadById = (subId: ThreadId): ThreadShell | undefined =>
    store()?.threads().find((entryThread) => entryThread.id === subId);

  const isThreadSideChat = (subId: ThreadId): boolean => {
    const thread = findThreadById(subId);
    if (thread !== undefined) return thread.sideChat === true;
    return hintedSideChatIds()[subId] === true;
  };

  const surfaceIconFor = (surface: RightPanelSurface): IconName => {
    if (surface.kind === "thread" && isThreadSideChat(surface.threadId)) {
      return "messageSquare";
    }
    return surfaceIcon(surface.kind);
  };

  const surfaceTitle = (surface: RightPanelSurface): string => {
    switch (surface.kind) {
      case "changes":
        return "Changes";
      case "files":
        return "Files";
      case "subagents":
        return "Subagents";
      case "terminal":
        return "Terminal";
      case "preview": return "Preview";
      case "peers":
        return "Peers";
      case "pull-request": {
        const pr = activePullRequest();
        return pr !== null ? `PR #${pr.number}` : "Pull Request";
      }
      case "issue": {
        const target = requestedIssueTarget();
        if (target !== null) return `#${target.number}`;
        const first = store()?.threads().find((candidate) => candidate.id === threadId())?.issues?.[0];
        return first !== undefined ? first.displayKey || `#${first.number}` : "Issue";
      }
      case "thread": {
        const thread = findThreadById(surface.threadId);
        if (thread?.sideChat === true || (thread === undefined && isThreadSideChat(surface.threadId))) {
          return thread?.title || "Side chat";
        }
        const entry = subagentById().get(surface.threadId);
        return thread?.title || entry?.title || "Subagent";
      }
    }
  };

  const isThreadSurfaceRunning = (subId: ThreadId): boolean => {
    const entry = subagentById().get(subId);
    if (entry !== undefined) return isSubagentStatusActive(entry.status);
    const thread = store()?.threads().find((candidate) => candidate.id === subId);
    return thread?.status === "running" || thread?.status === "waiting_approval";
  };

  const isThreadSurfaceWaiting = (subId: ThreadId): boolean => {
    const entry = subagentById().get(subId);
    if (entry !== undefined) return entry.status === "waiting_approval";
    const thread = store()?.threads().find((candidate) => candidate.id === subId);
    return thread?.status === "waiting_approval";
  };

  const canReopenSurface = (surface: RightPanelSurface): boolean => {
    if (surface.kind !== "thread") return true;
    const parent = threadId();
    if (parent === null) return false;
    const thread = findThreadById(surface.threadId);
    if (thread !== undefined && isSideChatUnused(thread)) return false;
    if (subagentById().has(surface.threadId)) return true;
    return thread !== undefined && thread.lineage.parentThreadId === parent;
  };

  const openOrActivateSurface = (
    surface: RightPanelSurface,
    options?: { focus?: boolean },
  ) => {
    clearSelections();
    tabMenuId.set(null);
    markTabsMutated();
    const current = surfaces();
    if (!current.some((entry) => entry.id === surface.id)) {
      surfaces.set([...current, surface]);
    }
    const env = environmentId();
    const owner = threadId();
    if (env && owner) props.closedViews?.forget({ environmentId: env, threadId: owner, surface });
    closedSurfaces.update((stack) => stack.filter((entry) => entry.id !== surface.id));
    activeSurfaceId.set(surface.id);
    if (options?.focus) focusTab(surface.id);
  };

  const openPanelFile = (path: string, line?: number) => {
    if (props.onOpenFile === undefined) return;
    openOrActivateSurface({ id: "files", kind: "files" });
    props.onOpenFile(path, line);
  };

  const closeSurfaceIds = (
    closingIds: readonly string[],
    options?: {
      forcedActiveId?: string | null;
      fallbackActiveId?: string | null;
      forgetClosed?: boolean;
    },
  ) => {
    const current = surfaces();
    const openIds = new Set<string>(current.map((entry) => entry.id));
    const existing = closingIds.filter((id) => openIds.has(id));
    if (existing.length === 0) return;
    const env = environmentId();
    const owner = threadId();
    const skipClosedIds = new Set<string>();
    const closingSurfaces = current.filter((surface) => existing.includes(surface.id));
    for (const surface of closingSurfaces) {
      if (surface.kind !== "thread") continue;
      if (options?.forgetClosed) {
        skipClosedIds.add(surface.id);
        clearPendingSideChatInit(surface.threadId);
        continue;
      }
      const thread = findThreadById(surface.threadId);
      if (thread !== undefined && isSideChatUnused(thread)) {
        skipClosedIds.add(surface.id);
        clearPendingSideChatInit(surface.threadId);
        if (env !== null) {
          void props.registry
            .deleteThread(env, surface.threadId, { onlyIfUnused: true })
            .catch(() => undefined);
        }
      }
    }
    if (options?.forgetClosed) {
      for (const id of existing) skipClosedIds.add(id);
    }
    const result = closeRightPanelSurfaces({
      surfaces: current,
      activeSurfaceId: activeSurfaceId(),
      closedSurfaces: closedSurfaces(),
      closingIds: existing,
      fallbackSurface: defaultSurface(),
      maxClosed: MAX_CLOSED_SURFACES,
      forcedActiveId: options?.forcedActiveId ?? null,
      fallbackActiveId: options?.fallbackActiveId ?? null,
    });
    const filteredClosed =
      skipClosedIds.size === 0
        ? result.closedSurfaces
        : result.closedSurfaces.filter((surface) => !skipClosedIds.has(surface.id));
    if (env && owner) {
      const removed = closingSurfaces
        .filter((surface) => !skipClosedIds.has(surface.id))
        .reverse();
      if (removed.length > 0) {
        const active = activeSurfaceId();
        removed.sort((a, b) => Number(b.id === active) - Number(a.id === active));
        props.closedViews?.remember(removed.map((surface) => ({ environmentId: env, threadId: owner, surface })));
      }
      for (const surface of closingSurfaces) {
        if (skipClosedIds.has(surface.id)) {
          props.closedViews?.forget({ environmentId: env, threadId: owner, surface });
        }
      }
    }
    if (!result.closedPanel) markTabsMutated();
    surfaces.set(result.surfaces);
    activeSurfaceId.set(result.activeSurfaceId);
    closedSurfaces.set(filteredClosed);
    if (result.closedActive && !result.closedPanel) {
      focusTab(result.activeSurfaceId);
    }
    if (result.closedPanel) {
      props.onClose?.();
    }
  };

  const closeSurface = (surfaceId: string) => {
    closeSurfaceIds([surfaceId]);
  };

  const closeOtherSurfaces = (surfaceId: string) => {
    const current = surfaces();
    if (!current.some((entry) => entry.id === surfaceId)) return;
    const closing = current
      .filter((entry) => entry.id !== surfaceId)
      .map((entry) => entry.id);
    if (closing.length === 0) return;
    closeSurfaceIds(closing, { forcedActiveId: surfaceId });
  };

  const closeSurfacesToRight = (surfaceId: string) => {
    const current = surfaces();
    const index = current.findIndex((entry) => entry.id === surfaceId);
    if (index < 0 || index >= current.length - 1) return;
    const closing = current.slice(index + 1).map((entry) => entry.id);
    closeSurfaceIds(closing, { fallbackActiveId: surfaceId });
  };

  const closeAllSurfaces = () => {
    const current = surfaces();
    if (current.length === 0) return;
    closeSurfaceIds(current.map((entry) => entry.id));
  };

  const clearTouchSelection = () => {
    clearSelections();
  };

  const closeTouchSelected = () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    closeSurfaceIds(ids);
  };

  const startTouchSelection = (surfaceId: string) => {
    selection.set(null);
    touchSelection.set([surfaceId]);
    tabMenuId.set(null);
  };

  const activateTab = (surface: RightPanelSurface, extendSelection: boolean) => {
    if (touchSelection() !== null) {
      const next = toggleRightPanelSelection(selectedIds(), surface.id);
      selection.set(null);
      touchSelection.set(next.length > 0 ? next : null);
      return;
    }
    if (extendSelection) {
      const activeId = activeSurfaceId();
      if (activeId === null) return;
      selection.set(shiftClickSelection(activeId, surface.id, selectionScope()));
      return;
    }
    clearSelections();
    if (activeSurfaceId() !== surface.id) markTabsMutated();
    activeSurfaceId.set(surface.id);
    focusTab(surface.id);
  };

  const handleTabKeyDown = (surface: RightPanelSurface, event: KeyEvent) => {
    if (event.isComposing) return;
    const { key, modifiers } = event;
    if (modifiers.alt && modifiers.shift && (key === "ArrowLeft" || key === "ArrowRight")) {
      const step = key === "ArrowLeft" ? -1 : 1;
      const ids = selectedIds();
      const moving = ids.includes(surface.id) ? ids : [surface.id];
      const current = surfaces();
      const next = moveRightPanelSurfacesByStep(current, moving, step);
      if (next.map((entry) => entry.id).join("\u0000") !== current.map((entry) => entry.id).join("\u0000")) {
        markTabsMutated();
        surfaces.set(next);
      }
      focusTab(surface.id);
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const nextId = adjacentRightPanelSurfaceId(
        surfaces(),
        surface.id,
        key === "ArrowLeft" ? -1 : 1,
      );
      if (nextId === null) return;
      if (modifiers.shift) {
        touchSelection.set(null);
        const activeId = activeSurfaceId() ?? surface.id;
        selection.set(shiftClickSelection(activeId, nextId, selectionScope()));
        focusTab(nextId);
        return;
      }
      clearSelections();
      if (activeSurfaceId() !== nextId) markTabsMutated();
      activeSurfaceId.set(nextId);
      focusTab(nextId);
      return;
    }
    if (key === "Home" || key === "End") {
      const current = surfaces();
      const next = current[key === "Home" ? 0 : current.length - 1];
      if (next === undefined) return;
      if (modifiers.shift) {
        touchSelection.set(null);
        const activeId = activeSurfaceId() ?? surface.id;
        selection.set(shiftClickSelection(activeId, next.id, selectionScope()));
        focusTab(next.id);
        return;
      }
      clearSelections();
      if (activeSurfaceId() !== next.id) markTabsMutated();
      activeSurfaceId.set(next.id);
      focusTab(next.id);
      return;
    }
    if (key === "Escape" && (selection() !== null || touchSelection() !== null)) {
      clearSelections();
    }
  };

  const reopenClosedTab = () => {
    const plan = planReopenRightPanelSurface(
      surfaces(),
      closedSurfaces(),
      canReopenSurface,
    );
    if (plan.surface === null) {
      if (closedSurfaces().length > 0) closedSurfaces.set([]);
      return;
    }
    closedSurfaces.set(plan.closedSurfaces);
    openOrActivateSurface(plan.surface, { focus: true });
  };

  const reopenAllClosedTabs = () => {
    const result = reopenAllRightPanelSurfaces({
      surfaces: surfaces(),
      activeSurfaceId: activeSurfaceId(),
      closedSurfaces: closedSurfaces(),
      canReopen: canReopenSurface,
    });
    if (result.reopenedIds.length === 0) {
      if (closedSurfaces().length > 0) closedSurfaces.set([]);
      return;
    }
    selection.set(null);
    touchSelection.set(null);
    markTabsMutated();
    surfaces.set(result.surfaces);
    activeSurfaceId.set(result.activeSurfaceId);
    closedSurfaces.set(result.closedSurfaces);
    const env = environmentId();
    const owner = threadId();
    if (env && owner) {
      for (const surface of result.surfaces) props.closedViews?.forget({ environmentId: env, threadId: owner, surface });
    }
    focusTab(result.activeSurfaceId);
  };

  const updateScrollMetrics = (patch: Partial<{
    offsetX: number;
    contentWidth: number;
    viewportWidth: number;
  }>) => {
    scrollMetrics.update((current) => {
      const next = { ...current, ...patch };
      if (
        current.offsetX === next.offsetX &&
        current.contentWidth === next.contentWidth &&
        current.viewportWidth === next.viewportWidth
      ) {
        return current;
      }
      return next;
    });
  };

  const hasOverflow = computed(
    // Arrows occupy part of the scroll viewport. Measure against the whole
    // strip so they disappear as soon as the tabs fit without them.
    () => stripWidth() > 0 && scrollMetrics().contentWidth - stripWidth() > 1,
  );
  const canScrollLeft = computed(
    () => hasOverflow() && scrollMetrics().offsetX > 1,
  );
  const canScrollRight = computed(
    () =>
      hasOverflow() &&
      scrollMetrics().offsetX + scrollMetrics().viewportWidth <
        scrollMetrics().contentWidth - 1,
  );

  const scrollTabs = (direction: -1 | 1) => {
    const metrics = scrollMetrics();
    const step = Math.max(120, metrics.viewportWidth * 0.75);
    const next = clampRightPanelTabScrollOffset(
      metrics.offsetX + direction * step,
      metrics.contentWidth,
      metrics.viewportWidth,
    );
    tabScrollRef?.scrollTo({ x: next, animated: false });
  };

  const handleTabWheel = (event: NshWheelEvent) => {
    if (event.modifiers.control) return;
    const dominant =
      Math.abs(event.delta.x) >= Math.abs(event.delta.y) ? event.delta.x : event.delta.y;
    const scale = event.deltaMode === "lines" ? 16 : 1;
    const delta = dominant * scale;
    if (delta === 0) return;
    const metrics = scrollMetrics();
    const next = clampRightPanelTabScrollOffset(
      metrics.offsetX + delta,
      metrics.contentWidth,
      metrics.viewportWidth,
    );
    if (next === metrics.offsetX) return;
    tabScrollRef?.scrollTo({ x: next, animated: false });
  };

  const ensureDragAutoScroll = (direction: -1 | 0 | 1) => {
    if (direction === dragScrollDirection && (direction === 0 || dragAutoScrollTimer !== null)) {
      return;
    }
    stopDragAutoScroll();
    dragScrollDirection = direction;
    if (direction === 0) return;
    dragAutoScrollTimer = setInterval(() => {
      if (dragScrollDirection === 0 || tabScrollRef === undefined) return;
      const metrics = scrollMetrics();
      const next = clampRightPanelTabScrollOffset(
        metrics.offsetX + dragScrollDirection * 24,
        metrics.contentWidth,
        metrics.viewportWidth,
      );
      if (next === metrics.offsetX) return;
      tabScrollRef.scrollTo({ x: next, animated: false });
    }, 30);
  };

  const handleTabDragOver = (
    targetId: string,
    event: { value: unknown; x: number; width: number },
  ) => {
    const payload = parseRightPanelDragPayload(event.value);
    if (payload === null) return;
    tabMenuId.set(null);
    if (!payload.wasSelected && selection() !== null) selection.set(null);
    if (!payload.wasSelected && touchSelection() !== null) touchSelection.set(null);
    const current = dragState();
    const movingKey = payload.ids.join("\u0000");
    if (
      current === null ||
      current.targetId !== targetId ||
      current.draggedId !== payload.draggedId ||
      current.wasSelected !== payload.wasSelected ||
      current.movingIds.join("\u0000") !== movingKey
    ) {
      dragState.set({
        targetId,
        movingIds: [...payload.ids],
        draggedId: payload.draggedId,
        wasSelected: payload.wasSelected,
      });
    }
    const layout = tabLayouts.get(targetId);
    if (layout === undefined) {
      ensureDragAutoScroll(0);
      return;
    }
    const metrics = scrollMetrics();
    const pointerViewportX = tabsOriginX + layout.x + event.x - metrics.offsetX;
    ensureDragAutoScroll(
      resolveTabDragAutoScrollDirection({
        pointerViewportX,
        scroll: metrics,
      }),
    );
  };

  const handleTabDrop = (targetId: string, event: { value: unknown }) => {
    const payload = parseRightPanelDragPayload(event.value);
    dragState.set(null);
    ensureDragAutoScroll(0);
    tabMenuId.set(null);
    if (payload === null) return;
    if (!payload.wasSelected && selection() !== null) selection.set(null);
    if (!payload.wasSelected && touchSelection() !== null) touchSelection.set(null);
    const current = surfaces();
    const next = moveRightPanelSurfaces(current, payload.ids, targetId);
    if (
      next.map((entry) => entry.id).join("\u0000") !==
      current.map((entry) => entry.id).join("\u0000")
    ) {
      markTabsMutated();
      surfaces.set(next);
    }
  };

  effect(() => {
    const id = activeSurfaceId();
    if (id === "") return;
    if (!hasOverflow()) return;
    surfaces();
    queueMicrotask(() => {
      if (disposed) return;
      try {
        tabRefs.get(id)?.reveal({ horizontal: "nearest", vertical: "nearest", animated: false });
      } catch {
        // Ignore reveal failures on headless or detached hosts.
      }
    });
  });

  if (props.autoFocusOnMount) {
    queueMicrotask(() => {
      if (disposed) return;
      const target = tabRefs.get(activeSurfaceId()) ?? tabRefs.get(surfaces()[0]?.id ?? "");
      try {
        target?.focus();
      } catch {
        // Ignore focus failures on non-interactive hosts.
      }
    });
  }

  // Child tabs finish file, preview and terminal jumps once they have opened the target.
  const pendingJump = <K extends RightPanelJumpTarget["kind"]>(kind: K) => {
    const request = props.jumpRequest ?? null;
    return request !== null && request.target.kind === kind
      ? (request.target as Extract<RightPanelJumpTarget, { kind: K }>)
      : null;
  };
  const finishJump = (kind: RightPanelJumpTarget["kind"]) => {
    const request = untracked(() => props.jumpRequest ?? null);
    if (request !== null && request.target.kind === kind) props.onJumpHandled?.(request.nonce);
  };

  effect(() => {
    const request = props.jumpRequest ?? null;
    if (request === null) return;
    untracked(() => {
      const target = request.target;
      switch (target.kind) {
        case "view":
          if (canReopenSurface(target.view.surface)) {
            openOrActivateSurface(target.view.surface, { focus: true });
          }
          break;
        case "file":
          openOrActivateSurface({ id: "files", kind: "files" });
          return;
        case "preview":
          openOrActivateSurface({ id: "preview", kind: "preview" });
          return;
        case "terminal":
          openOrActivateSurface({ id: "terminal", kind: "terminal" });
          return;
        case "subagent":
          openOrActivateSurface(
            target.threadId === null
              ? { id: "subagents", kind: "subagents" }
              : threadSurface(target.threadId),
          );
          break;
        case "sideChat":
          hintedSideChatIds.update((current) => ({ ...current, [target.threadId]: true }));
          if (target.initialDraft !== undefined || target.initialCitation !== undefined) {
            pendingSideChatInit.update((current) => ({
              ...current,
              [target.threadId]: {
                ...(target.initialDraft !== undefined ? { initialDraft: target.initialDraft } : {}),
                ...(target.initialCitation !== undefined
                  ? { initialCitation: target.initialCitation }
                  : {}),
              },
            }));
          }
          openOrActivateSurface(threadSurface(target.threadId), { focus: true });
          break;
        case "pullRequest": {
          const reference = target.reference?.trim();
          requestedPrTarget.set(
            reference !== undefined && reference !== ""
              ? {
                  reference,
                  ...(target.url !== undefined ? { url: target.url } : {}),
                  nonce: request.nonce,
                }
              : null,
          );
          openOrActivateSurface({ id: "pull-request", kind: "pull-request" });
          break;
        }
        case "issue":
          requestedIssueTarget.set({ ...target.issue, nonce: request.nonce });
          openOrActivateSurface({ id: "issue", kind: "issue" });
          break;
        case "surface":
          openOrActivateSurface({ id: target.surface, kind: target.surface });
          break;
      }
      props.onJumpHandled?.(request.nonce);
    });
  });

  const activeSurface = computed<RightPanelSurface>(
    () =>
      surfaces().find((entry) => entry.id === activeSurfaceId()) ??
      surfaces()[0] ??
      defaultSurface(),
  );
  const needsProjectWorkspace = computed(() => {
    const kind = activeSurface().kind;
    return (
      isStandaloneProjectFree() &&
      (kind === "changes" ||
        kind === "files" ||
        kind === "terminal" ||
        kind === "preview" ||
        kind === "pull-request" ||
        kind === "issue")
    );
  });
  effect(() => {
    if (activeSurface().kind !== "terminal") {
      props.onTerminalFocusChange?.(false);
    }
  });

  cleanup(() => {
    props.onTerminalFocusChange?.(false);
  });

  const activeThreadSurfaceId = computed<ThreadId | null>(() => {
    const surface = activeSurface();
    return surface.kind === "thread" ? surface.threadId : null;
  });

  const panelAddChoices: { surface: RightPanelSurface; label: string; icon: IconName }[] = [
    { surface: { id: "changes", kind: "changes" }, label: "Changes", icon: "gitBranch" },
    { surface: { id: "files", kind: "files" }, label: "Files", icon: "fileCode" },
    { surface: { id: "subagents", kind: "subagents" }, label: "Subagents", icon: "bot" },
    { surface: { id: "terminal", kind: "terminal" }, label: "Terminal", icon: "terminal" },
    { surface: { id: "preview", kind: "preview" }, label: "Preview", icon: "monitor" },
    { surface: { id: "peers", kind: "peers" }, label: "Peers", icon: "server" },
    { surface: { id: "pull-request", kind: "pull-request" }, label: "Pull Request", icon: "gitPullRequest" },
    { surface: { id: "issue", kind: "issue" }, label: "Issue", icon: "circleDot" },
  ];
  const subagentAddChoices = computed<{ surface: RightPanelSurface; label: string; icon: IconName }[]>(() =>
    subagentSummary()
      .entries.slice(0, 8)
      .map((entry) => ({
        surface: threadSurface(entry.id),
        label: entry.title,
        icon: "bot" as IconName,
      })),
  );
  const menuRow =
    "h-7 gap-1.5 rounded-sm px-2 py-1 text-xs";

  return (
    <View
      class="h-full min-h-0 flex-col overflow-hidden bg-background text-foreground"
      onLayout={(event) => panelWidth.set(event.bounds.size.width)}
      classList={{
        "border-l border-border/60": !props.maximized && props.panelMode !== "overlay",
      }}
    >
      <View class="h-11 shrink-0 border-b border-border/60 bg-background px-2 flex-row items-center justify-between gap-1">
        <View
          class="flex-1 min-w-0 flex-row items-center gap-1"
          onLayout={(event) => stripWidth.set(event.bounds.size.width)}
        >
          <Scroll
            ref={(el) => {
              tabScrollRef = el;
            }}
            horizontal
            scrollbar={false}
            class="flex-1 min-w-0"
            testID="right-panel-tab-strip"
            onLayout={(event) => {
              updateScrollMetrics({ viewportWidth: event.bounds.size.width });
            }}
            onScroll={(event) => {
              updateScrollMetrics({
                offsetX: event.offset.x,
                contentWidth: event.contentSize.width,
                viewportWidth: event.size.width,
              });
            }}
          >
            <View
              class="h-full flex-row items-center gap-0.5 pr-1"
              onLayout={(event) => {
                updateScrollMetrics({ contentWidth: event.bounds.size.width });
              }}
              onWheel={handleTabWheel}
            >
              <Tabs
                orientation="horizontal"
                class="flex-row items-center gap-0.5"
                accessibilityLabel="Inspector sections"
                onLayout={(event) => {
                  tabsOriginX = event.bounds.origin.x;
                }}
              >
                <Each of={surfaces()} key={(surface) => surface.id}>
                  {(surface) => {
                    const isActive = computed(() => activeSurface().id === surface().id);
                    const isHovered = computed(() => hoveredTabId() === surface().id);
                    const isFocused = computed(() => focusedTabId() === surface().id);
                    const isSelected = computed(() => selectedIds().includes(surface().id));
                    const isCloseVisible = computed(
                      () => isActive() || isHovered() || isFocused() || isSelected(),
                    );
                    const isDragTarget = computed(() => {
                      const currentDrag = dragState();
                      return (
                        currentDrag !== null &&
                        currentDrag.targetId === surface().id &&
                        !currentDrag.movingIds.includes(surface().id)
                      );
                    });
                    const label = computed(() => surfaceTitle(surface()));
                    const threadRunning = computed(() => {
                      const s = surface();
                      return s.kind === "thread" && isThreadSurfaceRunning(s.threadId);
                    });
                    const threadWaiting = computed(() => {
                      const s = surface();
                      return s.kind === "thread" && isThreadSurfaceWaiting(s.threadId);
                    });
                    const row = (
                      <View
                        ref={(el) => {
                          const id = surface().id;
                          if (el !== null) tabRefs.set(id, el);
                          else tabRefs.delete(id);
                        }}
                        testID={surfaceTestId(surface())}
                        role="tab"
                        accessibilityLabel={label()}
                        accessibilityState={{ selected: isActive() || isSelected() }}
                        onPress={(event) => activateTab(surface(), event.modifiers.shift)}
                        onKeyDown={(event) => handleTabKeyDown(surface(), event)}
                        onMouseEnter={() => hoveredTabId.set(surface().id)}
                        onMouseLeave={() => {
                          if (hoveredTabId() === surface().id) hoveredTabId.set(null);
                        }}
                        onFocusIn={() => focusedTabId.set(surface().id)}
                        onFocusOut={() => {
                          if (focusedTabId() === surface().id) focusedTabId.set(null);
                        }}
                        onAuxClick={(event) => {
                          if (event.button === "middle") closeSurface(surface().id);
                        }}
                        dragValue={createRightPanelDragPayload(surface().id, selectedIds())}
                        canDrop={(value) => parseRightPanelDragPayload(value) !== null}
                        onDragOver={(event) => handleTabDragOver(surface().id, event)}
                        onDragLeave={() => {
                          if (dragState()?.targetId === surface().id) {
                            dragState.set(null);
                            ensureDragAutoScroll(0);
                          }
                        }}
                        onDrop={(event) => handleTabDrop(surface().id, event)}
                        class="h-7 shrink-0 flex-row items-center rounded-md transition"
                        classList={{
                          "bg-accent text-foreground": isActive() && !isSelected(),
                          "text-muted-foreground hover:bg-accent/60 hover:text-foreground":
                            !isActive() && !isSelected(),
                          "bg-primary/15 text-foreground ring-1 ring-inset ring-primary/50 hover:bg-primary/20":
                            isSelected(),
                          "ring-1 ring-primary/60": isDragTarget(),
                        }}
                      >
                        <View class="h-7 shrink-0 flex-row items-center gap-1 rounded-md pl-1.5 pr-1">
                          <UiIcon
                            name={surfaceIconFor(surface())}
                            class={
                              isActive() || isSelected()
                                ? "size-3 shrink-0 tint-foreground"
                                : "size-3 shrink-0 tint-muted-foreground"
                            }
                          />
                          <If when={threadRunning()}>
                            <View
                              class="size-1.5 shrink-0 rounded-full"
                              classList={{
                                "bg-amber-500": threadWaiting(),
                                "bg-sky-500": !threadWaiting(),
                              }}
                            />
                          </If>
                          <Text
                            class="truncate text-xs font-medium"
                            style={
                              surface().kind === "thread" ? { maxWidth: 120 } : undefined
                            }
                          >
                            {label()}
                          </Text>
                          <If when={surface().kind === "changes" && changedFileCount() > 0}>
                            <Text
                              class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80"
                              testID="inspector-changes-count"
                            >
                              {changedFileCount() > 99 ? "99+" : String(changedFileCount())}
                            </Text>
                          </If>
                          <If
                            when={
                              surface().kind === "subagents" && subagentBadgeCount() > 0
                            }
                          >
                            <View class="shrink-0 flex-row items-center gap-1" testID="inspector-subagents-count">
                              <If when={subagentBadgeRunning()}>
                                <View class="size-1.5 shrink-0 rounded-full bg-sky-500" />
                              </If>
                              <Text
                                class="font-mono text-[11px] tabular-nums"
                                classList={{
                                  "font-medium text-sky-600 dark:text-sky-400": subagentBadgeRunning(),
                                  "text-muted-foreground/80": !subagentBadgeRunning(),
                                }}
                              >
                                {subagentBadgeCount() > 99
                                  ? "99+"
                                  : String(subagentBadgeCount())}
                              </Text>
                            </View>
                          </If>
                        </View>
                        <HoverBaseButton
                          onPress={() => closeSurface(surface().id)}
                          accessibilityLabel={`Close ${label()}`}
                          testID={`inspector-tab-close-${surface().id}`}
                          class="mr-0.5 size-4 shrink-0 items-center justify-center rounded-sm hover:bg-background/80 active:opacity-70"
                          classList={{
                            "opacity-75 hover:opacity-100": isCloseVisible(),
                            "opacity-0": !isCloseVisible(),
                            "pointer-events-none": !isCloseVisible(),
                          }}
                        >
                          <UiIcon
                            name="x"
                            class="size-2.5 shrink-0 tint-muted-foreground"
                          />
                        </HoverBaseButton>
                      </View>
                    );
                    return (
                      <ContextMenu
                        open={tabMenuId() === surface().id}
                        onOpenChange={(event) => {
                          if (!event.open) {
                            if (tabMenuId() === surface().id) tabMenuId.set(null);
                            return;
                          }
                          if (event.reason === "longPress" && touchSelection() !== null) return;
                          tabMenuId.set(surface().id);
                        }}
                        disabled={touchSelection() !== null}
                        presentation="popover"
                        popupClass={TAB_MENU_POPUP_CLASS}
                        class="h-7 shrink-0"
                        onLayout={(event) => {
                          tabLayouts.set(surface().id, {
                            x: event.bounds.origin.x,
                            width: event.bounds.size.width,
                          });
                        }}
                        trigger={row}
                      >
                        <If when={surface().kind === "thread" && !isThreadSideChat(surface().kind === "thread" ? (surface() as Extract<RightPanelSurface, { kind: "thread" }>).threadId : "")}>
                          <ContextMenuItem
                            class={menuRow}
                            testID="right-panel-tab-menu-open-main"
                            onSelect={() => {
                              tabMenuId.set(null);
                              const selectedSurface = surface();
                              if (selectedSurface.kind === "thread") {
                                props.registry.selectThread(selectedSurface.threadId);
                              }
                            }}
                          >
                            <UiIcon name="externalLink" class="size-3.5 shrink-0 text-muted-foreground" />
                            <Text>Open in main view</Text>
                          </ContextMenuItem>
                        </If>
                        <ContextMenuItem
                          class={menuRow}
                          label={
                            selectedIds().includes(surface().id)
                              ? "Close selected tabs"
                              : "Close"
                          }
                          testID="right-panel-tab-menu-close"
                          onSelect={() => {
                            tabMenuId.set(null);
                            const selected = selectedIds();
                            const target = surface();
                            if (selected.includes(target.id)) closeSurfaceIds(selected);
                            else closeSurfaceIds([target.id]);
                          }}
                        />
                        <ContextMenuItem
                          class={menuRow}
                          label="Close others"
                          testID="right-panel-tab-menu-close-others"
                          disabled={surfaces().length <= 1}
                          onSelect={() => {
                            tabMenuId.set(null);
                            closeOtherSurfaces(surface().id);
                          }}
                        />
                        <ContextMenuItem
                          class={menuRow}
                          label="Close to the right"
                          testID="right-panel-tab-menu-close-right"
                          disabled={
                            surfaces().findIndex((entry) => entry.id === surface().id) >=
                            surfaces().length - 1
                          }
                          onSelect={() => {
                            tabMenuId.set(null);
                            closeSurfacesToRight(surface().id);
                          }}
                        />
                        <ContextMenuItem
                          class={menuRow}
                          label="Close all"
                          testID="right-panel-tab-menu-close-all"
                          disabled={surfaces().length === 0}
                          onSelect={() => {
                            tabMenuId.set(null);
                            closeAllSurfaces();
                          }}
                        />
                        <If when={narrowPanel()}>
                          <ContextMenuSeparator class="my-1" />
                          <ContextMenuItem
                            class={menuRow}
                            label="Select tabs"
                            testID="right-panel-tab-menu-select"
                            onSelect={() => startTouchSelection(surface().id)}
                          />
                        </If>
                      </ContextMenu>
                    );
                  }}
                </Each>
              </Tabs>
              <UiTooltip
                text="Add panel"
                side="bottom"
                open={addMenuOpen() ? false : null}
                trigger={
                  <Menu
                    open={addMenuOpen()}
                    onOpenChange={({ open }) => {
                      addMenuOpen.set(open);
                      if (!open) addMenuAvailableHeight.set(null);
                    }}
                    onPosition={({ available }) => {
                      addMenuAvailableHeight.set(available.height);
                    }}
                    presentation="popover"
                    placement="bottom"
                    align="end"
                    offset={4}
                    popupClass={ADD_MENU_POPUP_CLASS}
                    popupStyle={{ maxHeight: addMenuMaxHeight() }}
                    popupStartingClass={ADD_MENU_STARTING_CLASS}
                    popupEndingClass={ADD_MENU_ENDING_CLASS}
                    trigger={
                      <HoverView
                        role="button"
                        focusable
                        accessibilityLabel="Add panel surface"
                        testID="right-panel-add-surface"
                        class="size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground active:opacity-80"
                      >
                        <UiIcon name="plus" class="size-3 shrink-0 tint-muted-foreground" />
                      </HoverView>
                    }
                  >
                    <View class="p-1">
                      <If when={props.onAddSideChat !== undefined}>
                        <MenuItem
                          class={ADD_MENU_ITEM_CLASS}
                          disabled={
                            props.sideChatAvailable === false ||
                            Boolean(props.sideChatDisabledReason)
                          }
                          accessibilityLabel={
                            props.sideChatDisabledReason ?? "New side chat"
                          }
                          testID="right-panel-add-side-chat"
                          onSelect={() => props.onAddSideChat?.()}
                        >
                          <UiIcon
                            name="messageSquare"
                            class="size-3 shrink-0 tint-muted-foreground"
                          />
                          <Text class="min-w-0 truncate text-xs text-popover-foreground">
                            New side chat
                          </Text>
                          <If when={Boolean(props.sideChatDisabledReason)}>
                            <Text class="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">
                              {props.sideChatDisabledReason}
                            </Text>
                          </If>
                        </MenuItem>
                        <If when={canAddSandboxSideChat()}>
                          <MenuItem
                            class={ADD_MENU_ITEM_CLASS}
                            disabled={
                              props.sideChatAvailable === false ||
                              Boolean(props.sideChatDisabledReason)
                            }
                            accessibilityLabel={
                              props.sideChatDisabledReason ?? "New side chat in LayerFS sandbox"
                            }
                            testID="right-panel-add-side-chat-sandbox"
                            onSelect={() => props.onAddSideChat?.({ sandbox: true })}
                          >
                            <UiIcon
                              name="hardDrive"
                              class="size-3 shrink-0 tint-sky-600 dark:tint-sky-400"
                            />
                            <Text class="min-w-0 truncate text-xs text-popover-foreground">
                              New side chat (Sandbox · LayerFS)
                            </Text>
                          </MenuItem>
                        </If>
                        <MenuSeparator class={ADD_MENU_SEPARATOR_CLASS} />
                      </If>
                      <View class={ADD_MENU_LABEL_CLASS}>
                        <Text class={ADD_MENU_LABEL_TEXT_CLASS}>Panels</Text>
                      </View>
                      <Each of={panelAddChoices} key={(choice) => choice.surface.id}>
                        {(choice) => (
                          <MenuItem
                            class={ADD_MENU_CHECKBOX_ITEM_CLASS}
                            checked={surfaces().some((entry) => entry.id === choice().surface.id)}
                            indicatorClass={ADD_MENU_INDICATOR_CLASS}
                            indicator={
                              <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                            }
                            testID={`right-panel-add-${choice().surface.id}`}
                            onSelect={() => openOrActivateSurface(choice().surface)}
                          >
                            <UiIcon
                              name={choice().icon}
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                            <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
                              {choice().label}
                            </Text>
                          </MenuItem>
                        )}
                      </Each>
                      <If when={subagentAddChoices().length > 0}>
                        <MenuSeparator class={ADD_MENU_SEPARATOR_CLASS} />
                        <View class={ADD_MENU_LABEL_CLASS}>
                          <Text class={ADD_MENU_LABEL_TEXT_CLASS}>Subagents & Chats</Text>
                        </View>
                        <Each of={subagentAddChoices()} key={(choice) => choice.surface.id}>
                          {(choice) => (
                            <MenuItem
                              class={ADD_MENU_CHECKBOX_ITEM_CLASS}
                              checked={surfaces().some((entry) => entry.id === choice().surface.id)}
                              indicatorClass={ADD_MENU_INDICATOR_CLASS}
                              indicator={
                                <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                              }
                              testID={`right-panel-add-${choice().surface.id}`}
                              onSelect={() => openOrActivateSurface(choice().surface)}
                            >
                              <UiIcon
                                name={choice().icon}
                                class="size-3 shrink-0 tint-muted-foreground"
                              />
                              <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
                                {choice().label}
                              </Text>
                            </MenuItem>
                          )}
                        </Each>
                      </If>
                      <If when={closedSurfaces().length > 0 || props.onResetWidth !== undefined}>
                        <MenuSeparator class={ADD_MENU_SEPARATOR_CLASS} />
                      </If>
                      <If when={closedSurfaces().length > 0}>
                        <MenuItem
                          class={ADD_MENU_ITEM_CLASS}
                          testID="right-panel-reopen-closed"
                          onSelect={reopenClosedTab}
                        >
                          <UiIcon name="rotateCcw" class="size-3 shrink-0 tint-muted-foreground" />
                          <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
                            Reopen closed tab
                          </Text>
                        </MenuItem>
                        <If when={closedSurfaces().length > 1}>
                          <MenuItem
                            class={ADD_MENU_ITEM_CLASS}
                            testID="right-panel-reopen-all"
                            onSelect={reopenAllClosedTabs}
                          >
                            <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
                              Reopen all closed tabs
                            </Text>
                          </MenuItem>
                        </If>
                      </If>
                      <If when={props.onResetWidth !== undefined}>
                        <MenuItem
                          class={ADD_MENU_ITEM_CLASS}
                          testID="right-panel-reset-width"
                          onSelect={() => props.onResetWidth?.()}
                        >
                          <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
                            Reset panel width
                          </Text>
                        </MenuItem>
                      </If>
                    </View>
                  </Menu>
                }
              />
            </View>
          </Scroll>
          <If when={hasOverflow()}>
            <View
              class="shrink-0 flex-row items-center gap-0.5"
              role="group"
              accessibilityLabel="Scroll panel tabs"
            >
              <UiTooltip
                text="Scroll tabs left"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="chevronLeft"
                    size="xs"
                    disabled={!canScrollLeft()}
                    accessibilityLabel="Scroll tabs left"
                    testID="right-panel-tab-scroll-left"
                    onPress={() => scrollTabs(-1)}
                  />
                }
              />
              <UiTooltip
                text="Scroll tabs right"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="chevronRight"
                    size="xs"
                    disabled={!canScrollRight()}
                    accessibilityLabel="Scroll tabs right"
                    testID="right-panel-tab-scroll-right"
                    onPress={() => scrollTabs(1)}
                  />
                }
              />
            </View>
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <Separator orientation="vertical" class="mx-0.5 h-4" />
          <If when={props.onToggleMaximize !== undefined}>
            <UiTooltip
              text={props.maximized ? "Restore panel width" : "Maximize panel"}
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon={props.maximized ? "minimize2" : "maximize2"}
                  size="xs"
                  accessibilityLabel={props.maximized ? "Restore panel width" : "Maximize panel"}
                  onPress={() => props.onToggleMaximize?.()}
                  testID="right-panel-maximize"
                />
              }
            />
          </If>
          <If when={props.onClose !== undefined}>
            <UiTooltip
              text="Close inspector"
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Close inspector"
                  onPress={() => props.onClose?.()}
                  testID="inspector-close"
                />
              }
            />
          </If>
        </View>
      </View>

      <If when={touchSelection() !== null}>
        <View
          testID="right-panel-selection-bar"
          class="h-9 shrink-0 border-b border-border/60 bg-muted/40 px-3 flex-row items-center justify-between gap-2"
        >
          <Text
            testID="right-panel-selection-count"
            class="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
          >
            {`${selectedIds().length} selected`}
          </Text>
          <View class="shrink-0 flex-row items-center gap-1">
            <UiButton
              variant="secondary"
              size="xs"
              label="Close selected"
              testID="right-panel-selection-close"
              accessibilityLabel="Close selected tabs"
              disabled={selectedIds().length === 0}
              onPress={closeTouchSelected}
            />
            <UiIconButton
              icon="x"
              size="xs"
              testID="right-panel-selection-clear"
              accessibilityLabel="Clear tab selection"
              onPress={clearTouchSelection}
            />
          </View>
        </View>
      </If>

      <If when={ready()}>
        <View class="flex-1 min-h-0">
          <If when={needsProjectWorkspace()}>
            <View class="flex-1 items-center justify-center p-6" testID="right-panel-no-project">
              <Empty class="border-0">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UiIcon name="folder" class="size-6 shrink-0 text-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle title="No project workspace" class="text-xs font-medium" />
                  <EmptyDescription
                    description="This standalone thread isn't attached to a project. Changes, files, terminals, previews, and pull requests require a project."
                    class="text-xs"
                  />
                </EmptyHeader>
              </Empty>
            </View>
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "changes"}>
            <ChangesTab
              registry={props.registry}
              onChangedFileCount={(count) => changedFileCount.set(count)}
              onOpenFile={props.onOpenFile === undefined ? undefined : openPanelFile}
              onOpenTopicOverview={props.onOpenTopicOverview}
            />
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "files"}>
            <FilesTab
              registry={props.registry}
              requestedFilePath={pendingJump("file")?.path ?? null}
              requestedFileLine={pendingJump("file")?.line}
              onFileOpened={() => finishJump("file")}
              onOpenTopicOverview={props.onOpenTopicOverview}
            />
          </If>
          <If when={activeSurface().kind === "subagents"}>
            <SubagentsTab
              registry={props.registry}
              selectedSubagentId={null}
              onSelectSubagent={(subId) => {
                if (subId !== null) {
                  openOrActivateSurface(threadSurface(subId));
                }
              }}
              onOpenInMainView={(subId) => props.registry.selectThread(subId)}
              onOpenFile={props.onOpenFile === undefined ? undefined : openPanelFile}
            />
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "preview"}>
            <PreviewPanel registry={props.registry} requestedPreview={pendingJump("preview")?.preview ?? null}
              onPreviewOpened={() => finishJump("preview")} />
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "terminal"}>
            <TerminalTab registry={props.registry}
              onOpenFile={props.onOpenFile === undefined ? undefined : openPanelFile}
              requestedTerminalId={pendingJump("terminal")?.terminalId ?? null}
              onTerminalOpened={() => finishJump("terminal")}
              onAttachTerminalContext={props.onAttachTerminalContext}
              onTerminalFocusChange={props.onTerminalFocusChange}
              onOpenTopicOverview={props.onOpenTopicOverview} />
          </If>
          <If when={activeSurface().kind === "peers"}>
            <PeersPanel registry={props.registry} />
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "pull-request"}>
            <PullRequestPanel
              registry={props.registry}
              onCreatePullRequest={props.onCreatePullRequest}
              targetPullRequest={requestedPrTarget()}
              onClearTargetPullRequest={() => requestedPrTarget.set(null)}
              onOpenTopicOverview={props.onOpenTopicOverview}
            />
          </If>
          <If when={!needsProjectWorkspace() && activeSurface().kind === "issue"}>
            <IssueDetailPanel
              registry={props.registry}
              targetIssue={requestedIssueTarget()}
              onClearTargetIssue={() => requestedIssueTarget.set(null)}
              onOpenTopicOverview={props.onOpenTopicOverview}
              onSelectIssue={(link) =>
                requestedIssueTarget.set({
                  number: link.number,
                  host: link.host,
                  repository: link.repository,
                  url: link.url,
                  title: link.title,
                  nonce: Date.now(),
                })
              }
              onUnlinked={(removed) => {
                const cur = requestedIssueTarget();
                if (
                  cur &&
                  cur.number === removed.number &&
                  (!cur.host || cur.host.toLowerCase() === removed.host.toLowerCase()) &&
                  (!cur.repository || cur.repository.toLowerCase() === removed.repository.toLowerCase())
                ) {
                  requestedIssueTarget.set(null);
                }
              }}
            />
          </If>
          <If when={activeThreadSurfaceId()}>
            {(subId) => (
              <SideThreadPane
                registry={props.registry}
                threadId={subId()}
                isSideChatHint={hintedSideChatIds()[subId()] === true}
                onBackToSubagents={() =>
                  openOrActivateSurface({ id: "subagents", kind: "subagents" })
                }
                onOpenInMainView={(targetId) => {
                  if (!isThreadSideChat(targetId)) {
                    props.registry.selectThread(targetId);
                  }
                }}
                onAddToParentChat={props.onAddSideChatToParent}
                onDeleted={(deletedId) => {
                  clearPendingSideChatInit(deletedId);
                  closeSurfaceIds([`thread:${deletedId}`], { forgetClosed: true });
                }}
                initialDraft={pendingSideChatInit()[subId()]?.initialDraft ?? null}
                initialCitation={pendingSideChatInit()[subId()]?.initialCitation ?? null}
                onInitialDraftConsumed={() => clearPendingSideChatInit(subId())}
                onClose={() => closeSurface(`thread:${subId()}`)}
                onOpenFile={props.onOpenFile === undefined ? undefined : openPanelFile}
              />
            )}
          </If>
        </View>
      </If>

      <If when={!ready()}>
        <View class="flex-1 items-center justify-center p-6">
          <Empty class="border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="frame" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="No thread selected" class="text-xs font-medium" />
              <EmptyDescription
                description="Select a thread to inspect its changes, files, terminals, and peers."
                class="text-xs"
              />
            </EmptyHeader>
          </Empty>
        </View>
      </If>
    </View>
  );
}

function PeersPanel(props: { registry: ClientRegistry }) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const peers = computed(() => store()?.peerLinks() ?? []);
  const loading = signal(false);
  const error = signal<string | null>(null);
  let generation = 0;

  const load = async () => {
    const env = environmentId();
    if (env === null) return;
    const mine = ++generation;
    loading.set(true);
    error.set(null);
    try {
      await props.registry.refreshPeerLinks(env);
    } catch (fetchError) {
      if (mine !== generation) return;
      error.set(describeError(fetchError));
    } finally {
      if (mine === generation) loading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    generation += 1;
    error.set(null);
    loading.set(false);
    if (env !== null) {
      void load();
    }
  });

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 h-9 border-b border-border/60 px-3 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-muted-foreground">
            {`Peers (${peers().length})`}
          </Text>
        </View>
        <UiTooltip
          text="Refresh peer links"
          side="bottom"
          align="end"
          trigger={
            <UiIconButton
              icon="refresh"
              size="xs"
              accessibilityLabel="Refresh peer links"
              disabled={loading()}
              onPress={() => void load()}
              testID="peers-refresh"
            />
          }
        />
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="px-3 py-2 gap-1">
        <If when={error() !== null}>
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 px-2.5 py-1.5">
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={error()} class="text-xs select-text" />
          </Alert>
        </If>

        <If when={loading() && peers().length === 0}>
          <View class="flex-row items-center justify-center gap-2 py-8">
            <Spinner class="size-3.5 text-muted-foreground" accessibilityLabel="Loading peers" />
            <Text class="text-xs text-muted-foreground">Loading peers…</Text>
          </View>
        </If>

        <If when={!loading() && peers().length === 0}>
          <Empty class="py-8 px-3 border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UiIcon name="server" class="size-5 shrink-0 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle title="No peer links yet" class="text-xs font-medium" />
              <EmptyDescription
                description="Pair another server from the server menu."
                class="text-xs"
              />
            </EmptyHeader>
          </Empty>
        </If>

        <Each of={peers()} key={(link) => link.id}>
          {(link) => (
            <Card class="gap-0.5 rounded-md border border-border/50 bg-muted/15 px-2 py-1.5 shadow-none hover:bg-accent/40">
              <View class="flex-row items-center gap-2">
                <View
                  class="size-1.5 shrink-0 rounded-full"
                  classList={{
                    "bg-emerald-500": link().revokedAt === undefined,
                    "bg-muted-foreground/40": link().revokedAt !== undefined,
                  }}
                />
                <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                  {link().peerName}
                </Text>
                <Text
                  class="shrink-0 text-[11px] font-medium"
                  classList={{
                    "text-emerald-600 dark:text-emerald-400": link().revokedAt === undefined,
                    "text-muted-foreground": link().revokedAt !== undefined,
                  }}
                >
                  {link().revokedAt === undefined ? "Active" : "Revoked"}
                </Text>
              </View>
              <Text class="pl-3.5 truncate text-xs font-mono text-muted-foreground/70">
                {link().peerBaseUrl}
              </Text>
              <Text class="pl-3.5 truncate text-[11px] text-muted-foreground/60">
                {`Max permission: ${runtimeModeLabel(link().maxRuntimeMode)}`}
              </Text>
            </Card>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
