import { scriptPreviewRequest } from "./previewTarget";
import { createClosedPanelViews } from "./closedPanelViews";
import { createJumpChannel } from "./jumpRequest";
import { onEnvironmentForgotten } from "../runtime/storage";
import { createNotificationSettings, type ThreadNotificationCoordinator } from "./threadNotifications";
import { resolveSectionForTarget, type SettingsTargetId } from "./settingsSearch";
import { type Accessor, type Bounds, type InputRef, cleanup, computed, effect, keymap, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { currentWindow, isAvailable, type TitleBarArea, type WindowRef } from "nsh/desktop";
import {
  Alert,
  AlertDescription,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId, ProjectId, ThreadId, ThreadIssueLink, ThreadShell, TopicId, TurnItemId } from "../contracts";
import type { ClientRegistry, DesktopUpdater, LocalBackendManager } from "../runtime";
import { clientRegistry, desktopUpdater as defaultDesktopUpdater } from "../runtime";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import {
  createNavigationFocusMemory,
  detectNavigationFocusHint,
  formatSkippedNavigationMessage,
  isEditableElementLike,
  type FocusableHintElementLike,
  type NavigationDirection,
  type NavigationEvent,
} from "../runtime/navigationHistory";
import {
  isImeOrDeadKeyEvent,
  keybindingsStore as defaultKeybindingsStore,
  matchKeybindingEvent,
  orderedRulesForKeymap,
  shortcutConflictKey,
  type KeybindingCommandId,
  type KeybindingsStore,
} from "./keybindings";
import { MainSubagentStatus } from "./SubagentsTab";
import { ApprovalBar } from "./ApprovalBar";
import { createTopicStarterPrompts } from "./topicStarterPrompts";
import {
  clearComposerCache,
  commitMigratedComposerSnapshot,
  composerContextKey,
  getComposerSnapshot,
  hasInFlightAttachmentWork,
  hasStagedAttachments,
  hasWorkspaceRelativeAttachments,
  persistComposerStash,
  persistMigratedComposerStash,
} from "./composerDraftState";
import { ChatComposer, type CitationInsertRequest, type ComposerVimHandle } from "./ChatComposer";
import { ChatHeader, type ChatHeaderProjectScriptActions } from "./ChatHeader";
import { ThreadDetailsInlineCard } from "./ThreadDetailsPanel";
import { createThreadDetailsVisibility } from "./threadDetailsVisibility";
import { CGearFrame } from "./CGearChrome";
import { CGearEdgeFragment, CGearHexField } from "./CGearHexField";
import { CommandPalette } from "./CommandPalette";
import { HandoffDialog } from "./HandoffDialog";
import { NewTopicDialog } from "./NewTopicDialog";
import { connectionMeta, describeError, dispatchChecked, resolvePiModelSelection } from "./logic";
import {
  hasChildThreadsFor,
  isSessionOperable,
  isThreadTargetMutable,
  resolveRetargetModelSelection,
} from "./threadTargetStripLogic";
import { resolveTopicBoundProjectId } from "./topicUiLogic";
import {
  computeTitleBarInsets,
  formatWindowTitle,
  ZERO_TITLE_BAR,
  type DesktopMenuActions,
} from "./desktopShell";
import { PairingDialog } from "./PairingDialog";
import { RightPanel, type RightPanelJumpTarget } from "./RightPanel";
import type { TerminalContextChip } from "./terminalContextChips";
import { SettingsPage } from "./settings/SettingsPage";
import { IssuesPage } from "./IssuesPage";
import { PullRequestsPage } from "./PullRequestsPage";
import { NeedsYouPage } from "./NeedsYouPage";
import { AllTopicsPage } from "./AllTopicsPage";
import { RemoteThreadView } from "./RemoteThreadView";
import { createWorkspaceAttention } from "./workspaceAttention";
import { TopicOverviewPage } from "./TopicOverviewPage";
import { Sidebar, type SidebarVimController } from "./Sidebar";
import {
  formatAssistantCitationsForPrompt,
  type AssistantCitation,
} from "./assistantCitations";
import {
  formatSideChatThreadReference,
  resolveSideChatDisabledReason,
  resolveThreadOpenRoute,
} from "./sideChat";
import { createSideChatController } from "./useSideChat";
import {
  Timeline,
  type QuotedSnippet,
  type TimelineJumpTarget,
  type TimelineVimController,
} from "./Timeline";
import { VimModeOverlay } from "./VimModeOverlay";
import { vimModeStore as defaultVimModeStore, type VimAction, type VimModeStore } from "./vimMode";
import { UiIcon, UiIconButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";

import { hydrateUiStorage } from "./nshPersistence";
import {
  bindWorkspaceLayoutStorage,
  captureDomActiveElement,
  clampRightPanelWidth,
  clampSidebarWidth,
  clearRightPanelWidth,
  clearSidebarWidth,
  computeWorkspaceLayout,
  createRightPanelSessionCache,
  rightPanelContextKey,
  isElementFocusableOutside,
  observePrefersReducedMotion,
  queryDomTestIdElement,
  readInitialPanelAnimationDurationMs,
  readInitialRightPanelOpen,
  readInitialRightPanelWidth,
  readInitialSidebarOpen,
  readInitialSidebarWidth,
  readPrefersReducedMotion,
  readWindowInnerWidth,
  resolveEffectiveViewportWidth,
  resolveEscapeOverlayAction,
  resolveHeaderSidebarToggleClearance,
  resolvePanelAnimation,
  resolveSettingsToggleAction,
  restoreWorkspaceFocus,
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  writeRightPanelOpen,
  writeRightPanelWidth,
  writeSidebarOpen,
  writeSidebarWidth,
  type FocusableElementLike,
  type WebStorageLike,
} from "./workspaceLayout";

export interface WorkspaceProps {
  registry?: ClientRegistry;
  /** Optional desktop updater override (used by isolated tests). */
  updater?: DesktopUpdater;
  /** Optional storage override (used by isolated tests). */
  storage?: WebStorageLike;
  /** Optional keybindings store override (used by isolated tests). */
  keybindings?: KeybindingsStore;
  /** Optional Vim mode store override (used by isolated tests). */
  vimMode?: VimModeStore;
  /** Optional reactive viewport width override (used by headless resize tests). */
  viewportWidthOverride?: Accessor<number | null>;
  /** Optional managed local server controller (desktop only). */
  localBackendManager?: LocalBackendManager;
  /** Optional desktop application menu action registrar. */
  onRegisterDesktopMenuActions?: (actions: DesktopMenuActions) => () => void;
}



export function Workspace(props: WorkspaceProps) {
  const registry = props.registry ?? clientRegistry;
  const updater = props.updater ?? defaultDesktopUpdater;
  const hostWindow: WindowRef | null = (() => {
    if (!isAvailable) return null;
    try {
      return currentWindow();
    } catch {
      return null;
    }
  })();
  const storage = props.storage;
  const activeKeybindings = props.keybindings ?? defaultKeybindingsStore;
  const activeVimMode = props.vimMode ?? defaultVimModeStore;
  const closedViews = createClosedPanelViews(storage);
  cleanup(() => closedViews.dispose());
  const activeMainPage = registry.activePage;
  const topicViewMode = registry.activeTopicView;
  const needsYouTopicFilter = registry.needsYouTopicFilter;
  const activeTopicInfo = computed(() => registry.getActiveTopic());
  const { sendingStarterPrompt, onboardingDismissed, markOnboardingDismissed, handleSendTopicStarterPrompt } =
    createTopicStarterPrompts(registry, () => focusedEditor?.focus());
  const {
    attentionFocus,
    attentionView,
    remoteThreadView,
    remotePairingPrefill,
    openAttentionItemInChat,
    handleRemoteConnected,
    returnToTopicLead,
  } = createWorkspaceAttention(registry);
  const openTopicOverview = (environmentId: EnvironmentId, topicId: TopicId) => {
    const topic = registry.getStore(environmentId)?.topics().find((t) => t.id === topicId);
    if (topic === undefined) return;
    registry.navigate({
      page: "chat",
      topicView: "overview",
      environmentId,
      projectId: resolveTopicBoundProjectId(topic),
      threadId: topic.leadThreadId,
    });
  };
  effect(() => onEnvironmentForgotten(id => closedViews.forgetEnvironment(id)));
  const panelSessionCache = createRightPanelSessionCache(storage);

  const sidebarWidth = signal(readInitialSidebarWidth(storage));
  const desktopSidebarOpen = signal(readInitialSidebarOpen(storage));
  const mobileSidebarOpen = signal(false);

  const inspectorWidth = signal(readInitialRightPanelWidth(storage));
  const desktopInspectorOpen = signal(readInitialRightPanelOpen(storage));
  const overlayInspectorOpen = signal(false);
  const inspectorMaximized = signal(false);

  const panelAnimationDurationMs = signal(readInitialPanelAnimationDurationMs(storage));
  if (storage === undefined) {
    cleanup(
      bindWorkspaceLayoutStorage({
        setSidebarWidth: (width) => sidebarWidth.set(width),
        setSidebarOpen: (open) => desktopSidebarOpen.set(open),
        setRightPanelWidth: (width) => inspectorWidth.set(width),
        setRightPanelOpen: (open) => desktopInspectorOpen.set(open),
        setPanelAnimationDurationMs: (ms) => panelAnimationDurationMs.set(ms),
      }),
    );
    void hydrateUiStorage();
  }
  const prefersReducedMotion = signal(readPrefersReducedMotion());
  const panelAnimation = computed(() =>
    resolvePanelAnimation(panelAnimationDurationMs(), prefersReducedMotion()),
  );

  const browserViewportWidth = signal<number | null>(readWindowInnerWidth());
  const browserWindow = (
    globalThis as {
      window?: {
        innerWidth?: unknown;
        addEventListener?: (type: string, fn: (event: unknown) => void) => void;
        removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
      };
    }
  ).window;
  if (
    browserWindow !== undefined &&
    typeof browserWindow.addEventListener === "function" &&
    typeof browserWindow.removeEventListener === "function"
  ) {
    const onResize = () => {
      browserViewportWidth.set(readWindowInnerWidth());
    };
    browserWindow.addEventListener("resize", onResize);
    cleanup(() => browserWindow.removeEventListener?.("resize", onResize));
  }
  const stopReducedMotion = observePrefersReducedMotion((matches) => {
    prefersReducedMotion.set(matches);
  });
  cleanup(stopReducedMotion);

  const effectiveViewportWidth = computed(() => {
    const override = props.viewportWidthOverride?.() ?? null;
    if (override !== null && Number.isFinite(override) && override > 0) return override;
    return resolveEffectiveViewportWidth(windowSize().width, browserViewportWidth());
  });

  const layout = computed(() =>
    computeWorkspaceLayout({
      viewportWidth: effectiveViewportWidth(),
      sidebarWidth: sidebarWidth(),
      desktopSidebarOpen: desktopSidebarOpen(),
      mobileSidebarOpen: mobileSidebarOpen(),
      inspectorWidth: inspectorWidth(),
      desktopInspectorOpen: desktopInspectorOpen(),
      overlayInspectorOpen: overlayInspectorOpen(),
      inspectorMaximized: inspectorMaximized(),
    }),
  );

  const compact = computed(() => layout().compact);
  const sidebarOpen = computed(() =>
    compact() ? layout().mobileSidebarVisible : layout().inlineSidebarVisible,
  );
  const rawTitleBar = computed<TitleBarArea>(() => {
    if (!isAvailable || hostWindow === null) return ZERO_TITLE_BAR;
    return hostWindow.titleBar();
  });
  // The C-Gear top row takes the title bar's place, so the panes below it need no insets.
  const paneTitleBar = computed(() =>
    registry.themeStyle() === "cgear" ? ZERO_TITLE_BAR : rawTitleBar(),
  );
  const titleBarInsets = computed(() =>
    computeTitleBarInsets(paneTitleBar(), !layout().inlineSidebarVisible),
  );
  const headerSidebarClearance = computed(() =>
    resolveHeaderSidebarToggleClearance(sidebarOpen(), titleBarInsets().headerLeftInset),
  );
  const expandedSidebarLeftInset = computed(() =>
    computeTitleBarInsets(paneTitleBar(), false).sidebarLeftInset,
  );
  const inspectorOpen = computed(() => layout().inspectorVisible);

  let headerProjectScriptActions: ChatHeaderProjectScriptActions | null = null;
  const {
    measuredChatCanvasSize,
    threadDetailsLayout,
    threadDetailsOpen,
    toggleThreadDetailsInline,
    setThreadDetailsPopoverOpen,
  } = createThreadDetailsVisibility({
    registry,
    storage,
    layout,
    effectiveViewportWidth,
    inspectorOpen,
    viewportWidthOverridden: props.viewportWidthOverride !== undefined,
  });

  const resetSidebarWidth = () => {
    clearSidebarWidth(storage);
    sidebarWidth.set(SIDEBAR_DEFAULT_WIDTH);
  };
  const resetRightPanelWidth = () => {
    clearRightPanelWidth(storage);
    inspectorWidth.set(RIGHT_PANEL_DEFAULT_WIDTH);
  };

  let sidebarFocusOrigin: FocusableElementLike | null = null;
  let inspectorFocusOrigin: FocusableElementLike | null = null;
  let sidebarContainer: FocusableElementLike | null = null;
  let inspectorContainer: FocusableElementLike | null = null;
  let sidebarFocusWithin = false;
  let inspectorFocusWithin = false;
  let focusedEditor: { focus: () => void; blur?: () => void } | null = null;
  let composerVimHandle: ComposerVimHandle | null = null;
  let sidebarVimController: SidebarVimController | null = null;
  let timelineVimController: TimelineVimController | null = null;
  const composerFocused = signal(false);
  const terminalFocused = signal(false);
  const otherInputFocused = signal(false);
  const vimCursorKey = signal<string | null>(null);
  const vimPaneIndicatorVisible = (pane: "sidebar" | "timeline" | "right") =>
    activeVimMode.enabled() &&
    activeVimMode.mode() === "normal" &&
    activeVimMode.activePane() === pane;

  const handleContainerFocusOut = (
    containerRef: () => FocusableElementLike | null,
    setWithin: (value: boolean) => void,
  ) => {
    queueMicrotask(() => {
      const currentContainer = containerRef();
      const active = captureDomActiveElement();
      if (
        active !== null &&
        currentContainer !== null &&
        typeof currentContainer.contains === "function"
      ) {
        try {
          if (currentContainer.contains(active)) {
            setWithin(true);
            return;
          }
        } catch {
          // Ignore non-DOM element errors.
        }
      }
      setWithin(false);
    });
  };

  const captureOriginOutside = (
    closingContainer: FocusableElementLike | null,
    inheritedOrigin: FocusableElementLike | null,
  ): FocusableElementLike | null => {
    const active = captureDomActiveElement();
    if (active !== null && isElementFocusableOutside(active, closingContainer)) {
      return active;
    }
    if (inheritedOrigin !== null && isElementFocusableOutside(inheritedOrigin, closingContainer)) {
      return inheritedOrigin;
    }
    return null;
  };

  const restoreFromSidebar = (forceRestore = false) => {
    const shouldRestore = forceRestore || sidebarFocusWithin;
    const origin = sidebarFocusOrigin;
    sidebarFocusOrigin = null;
    if (!shouldRestore) return;
    queueMicrotask(() => {
      restoreWorkspaceFocus({
        origin,
        container: sidebarContainer,
        fallbackTestId: "workspace-show-sidebar",
        editor: focusedEditor,
      });
    });
  };

  const restoreFromInspector = (forceRestore = false) => {
    const shouldRestore = forceRestore || inspectorFocusWithin;
    const origin = inspectorFocusOrigin;
    inspectorFocusOrigin = null;
    if (!shouldRestore) return;
    queueMicrotask(() => {
      restoreWorkspaceFocus({
        origin,
        container: inspectorContainer,
        fallbackTestId: "toggle-inspector",
        editor: focusedEditor,
      });
    });
  };

  const closeMobileSidebar = (restoreFocus = true) => {
    if (!mobileSidebarOpen()) return;
    mobileSidebarOpen.set(false);
    restoreFromSidebar(restoreFocus);
  };

  const closeInspectorOverlay = (restoreFocus = true) => {
    if (!overlayInspectorOpen()) return;
    overlayInspectorOpen.set(false);
    inspectorMaximized.set(false);
    restoreFromInspector(restoreFocus);
  };

  const setSidebarOpen = (open: boolean) => {
    if (compact()) {
      if (open) {
        const hadInspectorOverlay = overlayInspectorOpen();
        const origin = hadInspectorOverlay
          ? captureOriginOutside(inspectorContainer, inspectorFocusOrigin)
          : captureDomActiveElement();
        if (hadInspectorOverlay) {
          overlayInspectorOpen.set(false);
          inspectorMaximized.set(false);
          inspectorFocusOrigin = null;
        }
        sidebarFocusOrigin = origin;
        mobileSidebarOpen.set(true);
      } else {
        closeMobileSidebar(true);
      }
      return;
    }
    if (open) {
      sidebarFocusOrigin = captureDomActiveElement();
      desktopSidebarOpen.set(true);
      writeSidebarOpen(true, storage);
    } else {
      const active = captureDomActiveElement();
      const hadFocus =
        sidebarFocusWithin ||
        (sidebarContainer !== null &&
          typeof sidebarContainer.contains === "function" &&
          active !== null &&
          sidebarContainer.contains(active));
      desktopSidebarOpen.set(false);
      writeSidebarOpen(false, storage);
      if (hadFocus) restoreFromSidebar(true);
    }
  };

  const openInspector = () => {
    if (layout().inspectorMode === "overlay") {
      const hadMobileSidebar = mobileSidebarOpen();
      const origin = hadMobileSidebar
        ? captureOriginOutside(sidebarContainer, sidebarFocusOrigin)
        : captureDomActiveElement();
      if (hadMobileSidebar) {
        mobileSidebarOpen.set(false);
        sidebarFocusOrigin = null;
      }
      if (!overlayInspectorOpen()) {
        inspectorFocusOrigin = origin;
        overlayInspectorOpen.set(true);
      }
      return;
    }
    if (!desktopInspectorOpen()) {
      inspectorFocusOrigin = captureDomActiveElement();
      desktopInspectorOpen.set(true);
      writeRightPanelOpen(true, storage);
    }
  };

  const closeInspector = (restoreFocus = true) => {
    if (layout().inspectorMode === "overlay") {
      closeInspectorOverlay(restoreFocus);
      return;
    }
    if (!desktopInspectorOpen()) return;
    const hadFocus = inspectorFocusWithin;
    desktopInspectorOpen.set(false);
    writeRightPanelOpen(false, storage);
    inspectorMaximized.set(false);
    if (hadFocus || restoreFocus) restoreFromInspector(hadFocus || restoreFocus);
  };

  const toggleInspector = () => {
    if (inspectorOpen()) {
      closeInspector(true);
    } else {
      openInspector();
    }
  };

  effect(() => {
    if (!inspectorOpen() && inspectorMaximized()) {
      inspectorMaximized.set(false);
    }
  });
  const pairingOpen = signal(false);
  const handoffOpen = signal(false);
  const commandPaletteOpen = signal(false);
  const notifications = createNotificationSettings();
  // The mounted sidebar's coordinator, so the C-Gear bottom row can show its bell.
  const notificationCoordinator = signal<ThreadNotificationCoordinator | null>(null);
  const trackNotificationCoordinator = (coordinator: ThreadNotificationCoordinator, mounted: boolean) => {
    if (mounted) notificationCoordinator.set(coordinator);
    else if (notificationCoordinator() === coordinator) notificationCoordinator.set(null);
  };
  const settingsInitialTarget = signal<SettingsTargetId | undefined>(undefined);
  const settingsOpen = signal(false);
  const settingsInitialSection = signal<string | undefined>(undefined);
  const settingsInitialProjectId = signal<ProjectId | null>(null);
  const openAddProjectCounter = signal(0);
  const homeNewTopicOpen = signal(false);
  // One-shot jumps into the right panel and the Timeline. Each request belongs to
  // the thread that was active when it was sent and is dropped when that changes.
  const activeJumpScope = () => ({
    environmentId: registry.activeEnvironmentId(),
    threadId: registry.activeThreadId(),
  });
  const panelJump = createJumpChannel<RightPanelJumpTarget>(activeJumpScope);
  const timelineJump = createJumpChannel<TimelineJumpTarget>(activeJumpScope);
  effect(() => {
    const request = panelJump.current();
    if (request?.target.kind !== "preview") return;
    const { raw, key } = request.target.preview;
    if (scriptPreviewRequest(registry, raw)?.key !== key) panelJump.handled(request.nonce);
  });
  const sideChatErrorBanner = signal<string | null>(null);
  const retargetingThread = signal(false);
  const createPrRequestNonce = signal(0);
  let citationInsertNonce = 0;
  const plainQuote = signal<QuotedSnippet | null>(null);
  const terminalContextsByScope = signal<Record<string, TerminalContextChip[]>>({});
  const activeTerminalContextKey = computed(() => {
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    return envId !== null && tid !== null ? `${envId}:${tid}` : null;
  });
  const pendingTerminalContexts = computed<readonly TerminalContextChip[]>(() => {
    const key = activeTerminalContextKey();
    if (key === null) return [];
    return terminalContextsByScope()[key] ?? [];
  });
  const attachTerminalContext = (chip: TerminalContextChip) => {
    const key = activeTerminalContextKey();
    if (key === null) return;
    terminalContextsByScope.update((prev) => ({
      ...prev,
      [key]: [...(prev[key] ?? []), chip],
    }));
  };
  const removeTerminalContext = (chipId: string) => {
    const key = activeTerminalContextKey();
    if (key === null) return;
    terminalContextsByScope.update((prev) => {
      const list = prev[key];
      if (!list) return prev;
      const next = list.filter((entry) => entry.id !== chipId);
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  };
  const clearTerminalContexts = (consumedIds?: readonly string[]) => {
    const key = activeTerminalContextKey();
    if (key === null) return;
    terminalContextsByScope.update((prev) => {
      const list = prev[key];
      if (!list) return prev;
      if (consumedIds === undefined) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      const consumedSet = new Set(consumedIds);
      const next = list.filter((entry) => !consumedSet.has(entry.id));
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  };
  const citationEditorOpen = signal(false);
  const citationInsertRequest = signal<CitationInsertRequest | null>(null);
  const composerSendNonce = signal(0);

  const pendingQuote = computed<(QuotedSnippet & { onConsumed?: () => void }) | null>(() =>
    plainQuote(),
  );

  const findThreadShell = (envId: EnvironmentId, threadId: ThreadId): ThreadShell | null => {
    const store = registry.getStore(envId);
    if (store === undefined || store === null) return null;
    return store.threads().find((entry) => entry.id === threadId) ?? null;
  };

  const addActiveCitation = (
    citation: AssistantCitation,
    options?: { openComment?: boolean; sourceBounds?: Bounds },
  ) => {
    plainQuote.set(null);
    citationInsertNonce += 1;
    citationInsertRequest.set({
      citation,
      ...(options?.openComment !== undefined ? { openComment: options.openComment } : {}),
      ...(options?.sourceBounds !== undefined ? { sourceBounds: options.sourceBounds } : {}),
      nonce: citationInsertNonce,
    });
  };

  const clearActiveQuote = () => {
    plainQuote.set(null);
    const request = timelineJump.current();
    if (request?.target.kind === "citation") timelineJump.handled(request.nonce);
  };

  const openSideChatTabInInspector = (input: {
    threadId: ThreadId;
    initialDraft?: string;
    initialCitation?: AssistantCitation;
  }) => {
    panelJump.request({ kind: "sideChat", ...input });
    openInspector();
  };

  const openThreadWithSideChatRoute = (
    envId: EnvironmentId,
    threadId: ThreadId,
    itemId?: TurnItemId | null,
  ) => {
    const targetShell = findThreadShell(envId, threadId);
    if (targetShell !== null) {
      const route = resolveThreadOpenRoute(targetShell);
      const parentShell =
        route.openSideChatId !== null ? findThreadShell(envId, route.targetThreadId) : targetShell;
      registry.navigate({
        page: "chat",
        environmentId: envId,
        projectId: parentShell?.projectId ?? targetShell.projectId,
        threadId: route.targetThreadId,
      });
      if (route.openSideChatId !== null) {
        openSideChatTabInInspector({ threadId: route.openSideChatId });
        return;
      }
    }
    if (itemId !== undefined && itemId !== null) {
      timelineJump.request({ kind: "item", itemId });
    }
  };

  const openTopicLeadChat = (itemId?: TurnItemId) => {
    const info = activeTopicInfo();
    registry.navigate(
      info !== null
        ? {
            topicView: "chat",
            environmentId: info.environmentId,
            projectId: resolveTopicBoundProjectId(info.topic),
            threadId: info.topic.leadThreadId,
          }
        : { topicView: "chat" },
    );
    if (info !== null && itemId !== undefined) timelineJump.request({ kind: "item", itemId });
  };

  const jumpToCitationSource = (citation: AssistantCitation) => {
    const envId = citation.environmentId;
    const targetShell = findThreadShell(envId, citation.threadId);
    if (targetShell !== null && targetShell.sideChat === true && targetShell.lineage.parentThreadId) {
      openThreadWithSideChatRoute(envId, targetShell.id);
      return;
    }
    if (
      registry.activeEnvironmentId() !== envId ||
      registry.activeThreadId() !== citation.threadId
    ) {
      if (targetShell !== null) {
        registry.selectEnvironmentProjectThread(envId, targetShell.projectId, targetShell.id);
      }
    }
    timelineJump.request({ kind: "citation", citation });
  };

  effect(() => {
    registry.activeEnvironmentId();
    registry.activeThreadId();
    plainQuote.set(null);
    citationEditorOpen.set(false);
    sideChatErrorBanner.set(null);
  });
  let previousEnvironments = new Set<string>();
  effect(() => {
    const current = new Set(registry.environments().map(entry => entry.environmentId));
    for (const id of previousEnvironments) {
      if (!current.has(id)) {
        clearComposerCache(registry, id);
        navFocusMemory.deleteEnvironment(id);
      }
    }
    previousEnvironments = current;
  });

  let lastSeenNavEventSeq = registry.lastNavigationEvent()?.seq ?? 0;
  effect(() => {
    const event = registry.lastNavigationEvent();
    if (event === null || event.seq === lastSeenNavEventSeq) return;
    lastSeenNavEventSeq = event.seq;
    showSkippedNavBanner(event.skipped);
    // Sidebar owns focus for button navigation, including disabled boundaries.
    if (pendingShortcut) scheduleNavigationFocusRestore(event);
    pendingShortcut = false;
  });
  const initError = signal<string | null>(null);
  const skippedNavBanner = signal<string | null>(null);
  let skippedNavTimer: ReturnType<typeof setTimeout> | null = null;
  const navFocusMemory = createNavigationFocusMemory();
  let navFocusRestoreSeq = 0;
  let pendingShortcut = false;
  const handledChordsInTick = new Set<string>();

  const isAnyDialogOpen = () =>
    commandPaletteOpen() || settingsOpen() || pairingOpen() || handoffOpen() || homeNewTopicOpen();

  const clearSkippedNavTimer = () => {
    if (skippedNavTimer !== null) {
      clearTimeout(skippedNavTimer);
      skippedNavTimer = null;
    }
  };
  cleanup(clearSkippedNavTimer);

  const dismissSkippedNavBanner = () => {
    clearSkippedNavTimer();
    skippedNavBanner.set(null);
  };

  const showSkippedNavBanner = (skipped: number) => {
    const message = formatSkippedNavigationMessage(skipped);
    clearSkippedNavTimer();
    skippedNavBanner.set(message);
    if (message !== null) {
      skippedNavTimer = setTimeout(() => {
        skippedNavTimer = null;
        skippedNavBanner.set(null);
      }, 4000);
    }
  };

  const rememberCurrentNavFocus = (element: FocusableElementLike | null = captureDomActiveElement()) => {
    if (isAnyDialogOpen()) return;
    const target = registry.currentLocation();
    if (target === null) return;
    const hint = detectNavigationFocusHint(element as FocusableHintElementLike | null);
    if (hint !== null) {
      navFocusMemory.remember(target, hint);
    }
  };

  const cancelPendingNavFocusRestore = () => {
    navFocusRestoreSeq += 1;
  };

  const scheduleNavigationFocusRestore = (event: NavigationEvent) => {
    const seq = ++navFocusRestoreSeq;
    queueMicrotask(() => {
      if (seq !== navFocusRestoreSeq) return;
      if (isAnyDialogOpen() || layout().mobileSidebarVisible || layout().overlayInspectorVisible) {
        return;
      }

      const remembered = navFocusMemory.get(event.to);
      const toThreadChat =
        event.to.page === "chat" && event.to.topicView === "chat" && event.to.threadId !== null;
      if (remembered?.testId) {
        const rememberedEl = queryDomTestIdElement(remembered.testId);
        if (isElementFocusableOutside(rememberedEl, null)) {
          restoreWorkspaceFocus({
            origin: rememberedEl,
            fallbackTestId: sidebarOpen() ? "toggle-inspector" : "workspace-show-sidebar",
            editor: toThreadChat ? focusedEditor : null,
          });
          return;
        }
      }

      if (toThreadChat && (remembered === null || remembered.area === "composer")) {
        if (focusedEditor !== null) {
          try {
            focusedEditor.focus();
            return;
          } catch {
            // Fall through to fallback control.
          }
        }
      }

      restoreWorkspaceFocus({
        fallbackTestId: sidebarOpen() ? "toggle-inspector" : "workspace-show-sidebar",
        editor: toThreadChat ? focusedEditor : null,
      });
    });
  };

  const performHistoryNavigation = (direction: NavigationDirection): boolean => {
    rememberCurrentNavFocus();
    pendingShortcut = true;
    const moved = direction === "back" ? registry.goBack() : registry.goForward();
    if (!moved) pendingShortcut = false;
    return moved;
  };

  const closeOverlaysForDialog = () => {
    if (mobileSidebarOpen()) {
      mobileSidebarOpen.set(false);
      sidebarFocusOrigin = null;
    }
  };

  const openPairingDialog = (prefill?: LinkedPairingPrefill) => {
    closeOverlaysForDialog();
    remotePairingPrefill.set(prefill ?? null);
    pairingOpen.set(true);
  };

  const openServersSettings = () => {
    closeOverlaysForDialog();
    settingsInitialTarget.set(undefined);
    settingsInitialSection.set("paired-servers");
    settingsInitialProjectId.set(null);
    settingsOpen.set(true);
  };

  const openServersOrPairing = () => {
    if (environments().length > 0) {
      openServersSettings();
    } else {
      openPairingDialog();
    }
  };

  const openCommandPaletteDialog = () => {
    closeOverlaysForDialog();
    commandPaletteOpen.set(true);
  };

  const openHandoffDialog = () => {
    closeOverlaysForDialog();
    handoffOpen.set(true);
  };

  const openAddProject = () => {
    openAddProjectCounter.update((value) => value + 1);
  };

  const openProjectSettings = (projectId: ProjectId) => {
    closeOverlaysForDialog();
    settingsInitialTarget.set(undefined);
    settingsInitialSection.set("projects");
    settingsInitialProjectId.set(projectId);
    settingsOpen.set(true);
  };

  const closeSettings = () => {
    settingsOpen.set(false);
    settingsInitialTarget.set(undefined);
    settingsInitialSection.set(undefined);
    settingsInitialProjectId.set(null);
  };

  const openGeneralSettings = (target?: SettingsTargetId) => {
    closeOverlaysForDialog();
    settingsInitialTarget.set(target);
    settingsInitialSection.set(resolveSectionForTarget(target));
    settingsInitialProjectId.set(null);
    settingsOpen.set(true);
  };

  const toggleSettings = () => {
    if (resolveSettingsToggleAction(settingsOpen()) === "close") closeSettings();
    else openGeneralSettings();
  };

  const openUpdatesSettings = () => {
    closeOverlaysForDialog();
    settingsInitialTarget.set("desktop-updates");
    settingsInitialSection.set("app");
    settingsInitialProjectId.set(null);
    settingsOpen.set(true);
  };

  const createScratchProject = () => {
    const envId =
      registry.activeEnvironmentId() ??
      registry.allEnvironmentEntries()[0]?.environmentId ??
      null;
    if (envId === null) return;
    void registry
      .ensureScratchProject(envId)
      .then((response) => {
        registry.selectEnvironmentProjectThread(envId, response.project.id, null);
      })
      .catch((error) => {
        initError.set(describeError(error));
      });
  };

  const createNewThreadFromMenu = async (
    explicitTarget?: { environmentId: EnvironmentId; projectId: ProjectId | null } | null,
  ) => {
    let target: { environmentId: EnvironmentId; projectId: ProjectId | null } | null =
      explicitTarget ?? null;
    if (target === null) {
      const envId = resolveOperableThreadEnvironment(registry);
      if (envId !== null) {
        target = { environmentId: envId, projectId: null };
      }
    }
    if (target === null) return;
    const store = registry.getStore(target.environmentId);
    if (store === null) return;
    const threadId = crypto.randomUUID();
    const modelSelection =
      (target.projectId !== null
        ? registry.getPreferredModelForProject(target.environmentId, target.projectId)
        : null) ?? resolvePiModelSelection(store);
    try {
      await dispatchChecked(registry, target.environmentId, {
        type: "threadCreate",
        threadId,
        projectId: target.projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        ...(target.projectId !== null ? { workspaceMode: "shared" as const } : {}),
      });
      registry.selectEnvironmentProjectThread(target.environmentId, target.projectId, threadId);
    } catch (error) {
      initError.set(describeError(error));
    }
  };

  const retargetEmptyThread = async (target: {
    environmentId: EnvironmentId;
    projectId: ProjectId | null;
  }) => {
    const sourceEnvId = registry.activeEnvironmentId();
    const sourceThreadId = registry.activeThreadId();
    const sourceStore = sourceEnvId !== null ? registry.getStore(sourceEnvId) : null;
    const targetStore = registry.getStore(target.environmentId);
    if (
      sourceEnvId === null ||
      sourceThreadId === null ||
      sourceStore === null ||
      targetStore === null ||
      retargetingThread()
    ) {
      return;
    }
    if (targetStore.connectionState() !== "connected") return;
    if (!isSessionOperable(targetStore.sessionScopes())) return;
    if (
      target.projectId !== null &&
      !targetStore.projects().some((project) => project.id === target.projectId)
    ) {
      return;
    }
    const readSourceThread = () => {
      const currentDetail = sourceStore.activeThreadDetail();
      const currentThreads = sourceStore.threads();
      const currentThread =
        currentDetail !== null && currentDetail.thread.id === sourceThreadId
          ? currentDetail.thread
          : (currentThreads.find((thread) => thread.id === sourceThreadId) ?? null);
      return { currentDetail, currentThreads, currentThread };
    };
    const canRetargetSource = () => {
      if (
        registry.activeEnvironmentId() !== sourceEnvId ||
        registry.activeThreadId() !== sourceThreadId
      ) {
        return false;
      }
      const { currentDetail, currentThreads, currentThread } = readSourceThread();
      if (currentThread === null) return false;
      const topic = registry.getTopicForThread(sourceEnvId, sourceThreadId);
      return isThreadTargetMutable({
        thread: currentThread,
        detail: currentDetail,
        activeThreadId: sourceThreadId,
        isTopicLead: topic !== null && topic.leadThreadId === sourceThreadId,
        isTopicWorker: topic !== null && topic.leadThreadId !== sourceThreadId,
        hasChildThreads: hasChildThreadsFor(currentThreads, sourceThreadId),
        isSideChat: currentThread.sideChat === true,
        readOnly: !isSessionOperable(sourceStore.sessionScopes()),
        busy: false,
      });
    };
    const { currentThread: sourceThread } = readSourceThread();
    if (sourceThread === null) return;
    const sameServer = target.environmentId === sourceEnvId;
    if (sameServer && target.projectId === sourceThread.projectId) {
      return;
    }
    if (!canRetargetSource()) return;

    const sourceContextKey = composerContextKey(sourceEnvId, sourceThreadId);
    const sourceSnapshot = getComposerSnapshot(registry, sourceContextKey);
    const checkAttachmentGuard = () => {
      if (!sameServer && hasStagedAttachments(sourceSnapshot)) {
        toast.info("Remove staged attachments before switching servers.");
        return false;
      }
      if (sameServer && hasInFlightAttachmentWork(sourceSnapshot)) {
        toast.info("Wait for attachments to finish uploading before switching projects.");
        return false;
      }
      if (sameServer && hasWorkspaceRelativeAttachments(sourceSnapshot)) {
        toast.info("Remove workspace file attachments before switching projects.");
        return false;
      }
      return true;
    };
    if (!checkAttachmentGuard()) return;

    const nextThreadId = crypto.randomUUID();
    const targetContextKey = composerContextKey(target.environmentId, nextThreadId);
    const modelSelection = resolveRetargetModelSelection({
      sameServer,
      currentModelSelection: sourceThread.modelSelection,
      preferredTargetModel:
        target.projectId !== null
          ? registry.getPreferredModelForProject(target.environmentId, target.projectId)
          : null,
      fallbackTargetModel: resolvePiModelSelection(targetStore),
    });

    const discardNewThread = (clearTargetStash = false) => {
      if (clearTargetStash) {
        void persistComposerStash(registry, targetContextKey, [], {
          commitOnFailure: true,
        });
      }
      void registry
        .deleteThread(target.environmentId, nextThreadId, { onlyIfUnused: true })
        .catch(() => undefined);
    };

    retargetingThread.set(true);
    try {
      await dispatchChecked(registry, target.environmentId, {
        type: "threadCreate",
        threadId: nextThreadId,
        projectId: target.projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: sourceThread.runtimeMode ?? "full-access",
        interactionMode: sourceThread.interactionMode ?? "default",
        createdBy: "user",
        creationSource: "client",
        ...(target.projectId !== null ? { workspaceMode: "shared" as const } : {}),
      });
      if (!canRetargetSource() || !checkAttachmentGuard()) {
        discardNewThread();
        return;
      }
      const { hasStash, targetPersisted } = await persistMigratedComposerStash(
        registry,
        sourceContextKey,
        targetContextKey,
        {
          sourceEnvironmentId: sourceEnvId,
          sameServer,
        },
      );
      if (!canRetargetSource() || !checkAttachmentGuard()) {
        discardNewThread(hasStash);
        return;
      }
      const unsentDraft = registry.getDraft(sourceEnvId, sourceThreadId);
      const draftCopyPromise =
        unsentDraft !== ""
          ? registry
              .setDraft(target.environmentId, nextThreadId, unsentDraft)
              .then(() => true)
              .catch(() => false)
          : null;
      commitMigratedComposerSnapshot(registry, sourceContextKey, targetContextKey, {
        includeAttachments: sameServer,
      });
      registry.selectEnvironmentProjectThread(
        target.environmentId,
        target.projectId,
        nextThreadId,
      );
      if (draftCopyPromise !== null) {
        void draftCopyPromise.then((copied) => {
          if (copied) {
            void registry.clearDraft(sourceEnvId, sourceThreadId).catch(() => undefined);
          }
        });
      }
      if (hasStash && !targetPersisted) {
        toast.error(
          "Could not save stashed prompts to the new thread. Kept the previous thread so they are not lost.",
        );
      } else {
        if (hasStash) {
          void persistComposerStash(registry, sourceContextKey, [], {
            commitOnFailure: true,
          });
        }
        void registry
          .deleteThread(sourceEnvId, sourceThreadId, { onlyIfUnused: true })
          .catch(() => undefined);
      }
    } catch (error) {
      toast.error(describeError(error));
    } finally {
      retargetingThread.set(false);
    }
  };

  const openFileInInspector = (path: string, line?: number) => {
    panelJump.request({ kind: "file", path, ...(line !== undefined ? { line } : {}) });
    openInspector();
  };

  const openSubagentInInspector = (childThreadId: ThreadId | null) => {
    panelJump.request({ kind: "subagent", threadId: childThreadId });
    openInspector();
  };

  const openPullRequestInInspector = (target?: { reference?: string; url?: string }) => {
    panelJump.request({
      kind: "pullRequest",
      ...(target?.reference ? { reference: target.reference } : {}),
      ...(target?.url ? { url: target.url } : {}),
    });
    openInspector();
  };

  const openIssueInInspector = (
    link: Pick<ThreadIssueLink, "number" | "host" | "repository" | "url"> & { title?: string },
  ) => {
    panelJump.request({
      kind: "issue",
      issue: {
        number: link.number,
        host: link.host,
        repository: link.repository,
        url: link.url,
        title: link.title,
      },
    });
    openInspector();
  };

  const openChangesInInspector = () => {
    panelJump.request({ kind: "surface", surface: "changes" });
    openInspector();
  };

  const requestCreatePullRequest = () => {
    createPrRequestNonce.update((nonce) => nonce + 1);
  };

  let lastCompact = layout().compact;
  let lastMobileEnvId = registry.activeEnvironmentId();
  let lastMobileProjectId = registry.activeProjectId();
  let lastMobileThreadId = registry.activeThreadId();
  effect(() => {
    const activeEnvId = registry.activeEnvironmentId();
    const activeProjectId = registry.activeProjectId();
    const activeId = registry.activeThreadId();
    const isCompact = compact();
    if (
      activeEnvId !== lastMobileEnvId ||
      activeProjectId !== lastMobileProjectId ||
      activeId !== lastMobileThreadId ||
      isCompact !== lastCompact
    ) {
      const compactChanged = isCompact !== lastCompact;
      lastMobileEnvId = activeEnvId;
      lastMobileProjectId = activeProjectId;
      lastMobileThreadId = activeId;
      lastCompact = isCompact;
      if (untracked(() => mobileSidebarOpen())) {
        closeMobileSidebar(compactChanged);
      }
    }
  });

  let lastInspectorMode = layout().inspectorMode;
  effect(() => {
    const mode = layout().inspectorMode;
    if (mode !== lastInspectorMode) {
      if (mode === "overlay") {
        const hadFocus = inspectorFocusWithin;
        if (untracked(() => overlayInspectorOpen())) {
          overlayInspectorOpen.set(false);
        }
        inspectorMaximized.set(false);
        if (hadFocus) restoreFromInspector(true);
      } else {
        if (untracked(() => overlayInspectorOpen())) {
          overlayInspectorOpen.set(false);
          desktopInspectorOpen.set(true);
          writeRightPanelOpen(true, storage);
        }
      }
      lastInspectorMode = mode;
    }
  });

  const environments = computed(() => registry.environments());
  const activeStore = computed(() => registry.activeStore());
  const activeThread = computed(() => {
    const threadId = registry.activeThreadId();
    if (threadId === null) return null;
    const store = activeStore();
    if (store === null) return null;
    const detail = store.activeThreadDetail();
    if (detail !== null && detail.thread.id === threadId) return detail.thread;
    return store.threads().find((thread) => thread.id === threadId) ?? null;
  });

  const sideChatDisabledReason = computed(() =>
    resolveSideChatDisabledReason(activeThread()),
  );
  const sideChatAvailable = computed(
    () => activeThread() !== null && sideChatDisabledReason() === null,
  );
  const sideChatController = createSideChatController({
    registry,
    getParentRef: () => {
      const environmentId = registry.activeEnvironmentId();
      const thread = activeThread();
      if (environmentId === null || thread === null) return null;
      return { environmentId, threadId: thread.id };
    },
    readSettings: () => {
      const thread = activeThread();
      return {
        runtimeMode: thread?.runtimeMode,
        modelSelection: thread?.modelSelection ?? undefined,
      };
    },
    onOpenSideChatTab: (target) => {
      sideChatErrorBanner.set(null);
      openSideChatTabInInspector({
        threadId: target.threadId,
        initialDraft: target.initialDraft,
        initialCitation: target.initialCitation,
      });
    },
    onError: (message) => {
      sideChatErrorBanner.set(message);
    },
  });

  const handleAddSideChatToParent = (sideThread: ThreadShell) => {
    const envId = registry.activeEnvironmentId();
    const mainThread = activeThread();
    if (envId === null || mainThread === null) return;
    const reference = formatSideChatThreadReference(sideThread);
    const currentDraft = registry.getDraft(envId, mainThread.id);
    if (currentDraft.includes(reference)) {
      focusedEditor?.focus();
      return;
    }
    const separator =
      currentDraft.trim() === "" ? "" : currentDraft.endsWith("\n") ? "\n" : "\n\n";
    void registry.setDraft(envId, mainThread.id, `${currentDraft}${separator}${reference}\n`);
    focusedEditor?.focus();
  };

  effect(() => {
    const envId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (
      envId !== null &&
      thread !== null &&
      thread.sideChat === true &&
      thread.lineage.parentThreadId
    ) {
      const parentShell = findThreadShell(envId, thread.lineage.parentThreadId);
      if (parentShell !== null) {
        registry.selectEnvironmentProjectThread(envId, parentShell.projectId, parentShell.id);
        openSideChatTabInInspector({ threadId: thread.id });
      }
    }
  });

  const activeProject = computed(() => {
    const projectId = activeThread()?.projectId ?? registry.activeProjectId();
    if (projectId === null) return null;
    return activeStore()?.projects().find((project) => project.id === projectId) ?? null;
  });

  effect(() => {
    if (!isAvailable || hostWindow === null) return;
    hostWindow.set({
      title: formatWindowTitle(activeThread()?.title, activeProject()?.title),
    });
  });

  if (props.onRegisterDesktopMenuActions !== undefined) {
    cleanup(
      props.onRegisterDesktopMenuActions({
        checkForUpdates: () => {
          openUpdatesSettings();
          void updater.checkForUpdates({ quiet: false });
        },
        openSettings: toggleSettings,
        openPairing: () => openPairingDialog(),
        newThread: () => {
          void createNewThreadFromMenu();
        },
        addProject: () => openAddProject(),
        openCommandPalette: () => openCommandPaletteDialog(),
        toggleSidebar: () => setSidebarOpen(!sidebarOpen()),
        ...(props.localBackendManager !== undefined
          ? {
              restartLocalServer: () => {
                void props.localBackendManager?.restart();
              },
              openLocalServerSettings: () => openGeneralSettings("local-server"),
            }
          : {}),
      }),
    );
  }

  cleanup(updater.start());

  effect(() => {
    void registry.init().catch((error) => initError.set(describeError(error)));
  });

  // Hydrate persisted keybindings from NSH Storage and stay synced across windows.
  effect(() => {
    void activeKeybindings.hydrate();
    void activeVimMode.hydrate();
    const unsubscribe = activeKeybindings.subscribeStorageChanges();
    return () => {
      unsubscribe();
      activeVimMode.dispose();
    };
  });

  // Keep Vim mode synced with composer, terminal, and other editable inputs.
  effect(() => {
    if (!activeVimMode.enabled()) {
      activeVimMode.mode.set("normal");
      return;
    }
    if (terminalFocused() && inspectorOpen()) {
      activeVimMode.clearPending();
      activeVimMode.mode.set("terminal");
      return;
    }
    if (composerFocused() || otherInputFocused()) {
      activeVimMode.clearPending();
      activeVimMode.mode.set("insert");
      return;
    }
    activeVimMode.mode.set("normal");
  });

  // Reset terminal focus when the right panel closes.
  effect(() => {
    if (!inspectorOpen() && terminalFocused()) {
      terminalFocused.set(false);
    }
  });

  // Keep active Vim pane on a visible pane whenever sidebar or right panel closes.
  effect(() => {
    if (!activeVimMode.enabled()) return;
    const pane = activeVimMode.activePane();
    if (pane === "sidebar" && !sidebarOpen()) {
      activeVimMode.activePane.set("timeline");
    } else if (pane === "right" && !inspectorOpen()) {
      activeVimMode.activePane.set("timeline");
    }
  });

  const dispatchVimAction = (action: VimAction) => {
    switch (action.type) {
      case "none":
      case "cancel":
      case "toggleCheatSheet":
      case "switchPane":
        return;
      case "focusComposer":
        registry.navigate({ page: "chat" });
        composerVimHandle?.focus();
        return;
      case "move":
        if (action.pane === "sidebar") {
          sidebarVimController?.moveCursor(action.delta);
        } else if (action.pane === "timeline") {
          timelineVimController?.scrollBy(action.delta);
        }
        return;
      case "halfPage": {
        const sign = action.direction === "down" ? 1 : -1;
        if (action.pane === "sidebar") {
          sidebarVimController?.moveCursor(sign * 8 * action.count);
        } else if (action.pane === "timeline") {
          timelineVimController?.scrollBy(sign * 320 * action.count);
        }
        return;
      }
      case "jumpTop":
        if (action.pane === "sidebar") sidebarVimController?.jumpTop();
        else if (action.pane === "timeline") timelineVimController?.scrollToTop();
        return;
      case "jumpBottom":
        if (action.pane === "sidebar") sidebarVimController?.jumpBottom();
        else if (action.pane === "timeline") timelineVimController?.scrollToBottom();
        return;
      case "jumpTurn":
        timelineVimController?.jumpTurn(action.direction, action.count);
        return;
      case "openPage":
        registry.navigate({ page: action.page });
        activeVimMode.activePane.set("timeline");
        return;
      case "openRightPanelTab":
        panelJump.request({ kind: "surface", surface: action.tab });
        openInspector();
        activeVimMode.activePane.set("right");
        return;
      case "openSettings":
        toggleSettings();
        return;
      case "toggleSidebar":
        setSidebarOpen(!sidebarOpen());
        return;
      case "sidebarOpen":
        if (sidebarVimController?.openCursor() && action.focusTimeline) {
          activeVimMode.activePane.set("timeline");
        }
        return;
      case "sidebarNewThread":
        sidebarVimController?.createNewThread();
        return;
      case "timelineFind":
        timelineVimController?.openSearch();
        return;
    }
  };

  // Bind NORMAL-mode Vim keys only when enabled, in normal mode, and no dialog/recorder is active.
  effect(() => {
    if (
      !activeVimMode.enabled() ||
      activeVimMode.mode() !== "normal" ||
      isAnyDialogOpen() ||
      citationEditorOpen() ||
      activeKeybindings.isRecording()
    ) {
      return;
    }
    const pendingPrefix = activeVimMode.pendingPrefix();
    const unbinders: Array<() => void> = [];
    const bindKey = (keymapKey: string, vimKey: string, repeat: boolean) => {
      try {
        unbinders.push(
          keymap.bind(
            keymapKey,
            () => {
              const action = activeVimMode.handleNormalKey(vimKey, {
                activePane: activeVimMode.activePane(),
                sidebarOpen: sidebarOpen(),
                rightPanelOpen: inspectorOpen(),
              });
              dispatchVimAction(action);
            },
            { when: "notEditing", repeat },
          ),
        );
      } catch {
        // Ignore platform-rejected chords.
      }
    };

    // If the cheat sheet is open, only allow ? and Escape so background panes stay put.
    if (activeVimMode.cheatSheetOpen()) {
      bindKey("shift+/", "?", false);
      bindKey("escape", "escape", false);
      return () => {
        for (const unbind of unbinders) unbind();
      };
    }

    // Repeating navigation keys.
    bindKey("j", "j", true);
    bindKey("k", "k", true);
    bindKey("ctrl+d", "ctrl+d", true);
    bindKey("ctrl+u", "ctrl+u", true);

    // Non-repeating normal-mode keys.
    bindKey("i", "i", false);
    bindKey("a", "a", false);
    bindKey("h", "h", false);
    bindKey("l", "l", false);
    bindKey("ctrl+h", "ctrl+h", false);
    bindKey("ctrl+l", "ctrl+l", false);
    bindKey("g", "g", false);
    bindKey("shift+g", "G", false);
    bindKey("[", "[", false);
    bindKey("]", "]", false);
    bindKey("o", "o", false);
    bindKey("n", "n", false);
    bindKey("enter", "enter", false);
    bindKey("/", "/", false);
    bindKey("shift+/", "?", false);
    bindKey("escape", "escape", false);
    for (let d = 0; d <= 9; d += 1) {
      bindKey(String(d), String(d), false);
    }

    // Bind chord second keys only while a prefix is pending.
    if (pendingPrefix === "g") {
      bindKey("p", "p", false);
      bindKey("c", "c", false);
      bindKey("f", "f", false);
      bindKey("t", "t", false);
      bindKey("s", "s", false);
      bindKey("b", "b", false);
    }

    return () => {
      for (const unbind of unbinders) unbind();
    };
  });

  // Escape in INSERT mode blurs the composer back to NORMAL (menus/IME still close first).
  effect(() => {
    if (
      !activeVimMode.enabled() ||
      activeVimMode.mode() !== "insert" ||
      !composerFocused() ||
      isAnyDialogOpen() ||
      citationEditorOpen() ||
      activeKeybindings.isRecording()
    ) {
      return;
    }
    return keymap.bind(
      "escape",
      () => {
        if (composerVimHandle?.isComposing() || composerVimHandle?.hasActiveMenu()) {
          return;
        }
        composerVimHandle?.blur();
        activeVimMode.mode.set("normal");
      },
      { when: "always", overFocused: true, repeat: false },
    );
  });

  // NSH can consume Escape before the browser's window listener runs.
  effect(() => {
    const action = resolveEscapeOverlayAction({
      mobileSidebarVisible: layout().mobileSidebarVisible,
      overlayInspectorVisible: layout().overlayInspectorVisible,
      dialogOpen: isAnyDialogOpen(),
      citationEditorOpen: citationEditorOpen(),
    });
    if (action === "close-mobile-sidebar" || action === "close-inspector-overlay") {
      return keymap.bind("escape", () => {
        if (action === "close-mobile-sidebar") closeMobileSidebar(true);
        else closeInspectorOverlay(true);
      }, { when: "notEditing", repeat: false });
    }
  });

  // Shared single-fire shortcut dispatcher used by both NSH keymap and window keydown.
  const runShortcutCommand = (command: KeybindingCommandId, conflictKey: string): boolean => {
    if (activeKeybindings.isRecording()) return false;
    if (handledChordsInTick.has(conflictKey)) return true;

    let handled = false;
    switch (command) {
      case "commandPalette.toggle":
        if (!commandPaletteOpen()) closeOverlaysForDialog();
        commandPaletteOpen.update((open) => !open);
        handled = true;
        break;
      case "settings.toggle":
        toggleSettings();
        handled = true;
        break;
      case "sidebar.toggle":
        if (isAnyDialogOpen()) return false;
        setSidebarOpen(!sidebarOpen());
        handled = true;
        break;
      case "view.reopenClosed": {
        if (isAnyDialogOpen() || citationEditorOpen() ||
          panelJump.current()?.target.kind === "view") return false;
        const view = closedViews.take(({ environmentId, threadId, surface }) => {
          const store = registry.getStore(environmentId);
          if (!store) return registry.initialized() ? "skip" : "pending";
          const threads = store.threads();
          if (!threads.some(thread => thread.id === threadId) ||
            (surface.kind === "thread" && !threads.some(thread =>
              thread.id === surface.threadId && thread.lineage.parentThreadId === threadId))) {
            return store.connectionState() === "connected" && store.shellSeq() > 0 ? "skip" : "pending";
          }
          const panel = panelSessionCache.load(rightPanelContextKey(environmentId, threadId));
          if (inspectorOpen() && registry.activeEnvironmentId() === environmentId &&
            registry.activeThreadId() === threadId && panel.surfaces.some(tab => tab.id === surface.id)) return "skip";
          return "restore";
        });
        if (!view) return false;
        const owner = registry.getStore(view.environmentId)?.threads().find(thread => thread.id === view.threadId);
        if (!owner) return false;
        registry.selectEnvironmentProjectThread(view.environmentId, owner.projectId, owner.id);
        panelJump.request({ kind: "view", view });
        openInspector();
        handled = true;
        break;
      }
      case "navigation.back":
      case "navigation.forward":
        if (
          isAnyDialogOpen() ||
          layout().mobileSidebarVisible ||
          layout().overlayInspectorVisible ||
          citationEditorOpen()
        ) {
          return false;
        }
        performHistoryNavigation(command === "navigation.back" ? "back" : "forward");
        handled = true;
        break;
    }

    if (handled) {
      handledChordsInTick.add(conflictKey);
      queueMicrotask(() => {
        handledChordsInTick.delete(conflictKey);
      });
    }
    return handled;
  };

  // Bind active customizable shortcuts via NSH keymap (defaults first, custom last so custom wins).
  // Unbind completely while recording so the recorder receives chords instead of executing them.
  effect(() => {
    if (activeKeybindings.isRecording()) return;
    const ordered = orderedRulesForKeymap(activeKeybindings.rules());
    const unbinders: Array<() => void> = [];
    for (const rule of ordered) {
      if (rule.command === "view.reopenClosed" && !closedViews.available()) continue;
      const conflictKey = shortcutConflictKey(rule.key);
      if (conflictKey === null) continue;
      try {
        unbinders.push(
          keymap.bind(
            rule.key,
            () => {
              runShortcutCommand(rule.command, conflictKey);
            },
            { when: rule.when, repeat: false },
          ),
        );
      } catch {
        // Ignore platform-rejected chords; validation in KeybindingsSettings prevents saving them.
      }
    }
    return () => {
      for (const unbind of unbinders) unbind();
    };
  });

  // Remember focus target per (env, project, thread) and cancel stale focus restores on user input.
  const doc = (
    globalThis as {
      document?: {
        addEventListener?: (type: string, fn: (event: unknown) => void, capture?: boolean) => void;
        removeEventListener?: (type: string, fn: (event: unknown) => void, capture?: boolean) => void;
      };
    }
  ).document;
  if (
    doc !== undefined &&
    typeof doc.addEventListener === "function" &&
    typeof doc.removeEventListener === "function"
  ) {
    const onFocusIn = (raw: unknown) => {
      const target = (raw as { target?: FocusableElementLike | null } | null)?.target ?? null;
      rememberCurrentNavFocus(target);
      otherInputFocused.set(
        isEditableElementLike(target as FocusableHintElementLike | null),
      );
    };
    const onFocusOut = () => {
      queueMicrotask(() => {
        const active = captureDomActiveElement() as FocusableHintElementLike | null;
        otherInputFocused.set(isEditableElementLike(active));
      });
    };
    const onPointerDown = () => {
      cancelPendingNavFocusRestore();
    };
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    cleanup(() => {
      doc.removeEventListener?.("focusin", onFocusIn, true);
      doc.removeEventListener?.("focusout", onFocusOut, true);
      doc.removeEventListener?.("pointerdown", onPointerDown, true);
    });
  }

  // Global keyboard shortcuts when running in web/browser hosts.
  const win = globalThis as unknown as {
    addEventListener?: (type: string, fn: (event: unknown) => void) => void;
    removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
  };
  if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
    const onKeyDown = (raw: unknown) => {
      const event = raw as {
        key?: string;
        code?: string;
        keyCode?: number;
        isComposing?: boolean;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        repeat?: boolean;
        target?: FocusableHintElementLike | null;
        defaultPrevented?: boolean;
        preventDefault?: () => void;
        getModifierState?: (key: string) => boolean;
      };
      if (isImeOrDeadKeyEvent(event)) return;
      if (activeKeybindings.isRecording()) return;

      const isEditable = isEditableElementLike(
        event.target ?? (captureDomActiveElement() as FocusableHintElementLike | null),
      );
      const matched = matchKeybindingEvent(activeKeybindings.rules(), event, {
        isEditable,
        recording: activeKeybindings.isRecording(),
      });
      if (matched !== null) {
        if (runShortcutCommand(matched.rule.command, matched.conflictKey)) {
          event.preventDefault?.();
        }
        return;
      }

      const key = (event.key ?? "").toLowerCase();
      if (key === "escape") {
        // Ignore held Escape repeats so closing a nested popup never dismisses an overlay underneath.
        if (event.repeat) {
          event.preventDefault?.();
          return;
        }
        if (event.defaultPrevented) return;
        const action = resolveEscapeOverlayAction({
          mobileSidebarVisible: layout().mobileSidebarVisible,
          overlayInspectorVisible: layout().overlayInspectorVisible,
          dialogOpen: isAnyDialogOpen(),
          citationEditorOpen: citationEditorOpen(),
        });
        if (action === "close-mobile-sidebar") {
          event.preventDefault?.();
          closeMobileSidebar(true);
          return;
        }
        if (action === "close-inspector-overlay") {
          event.preventDefault?.();
          closeInspectorOverlay(true);
          return;
        }
        if (action === "interrupt-candidate") {
          const envId = registry.activeEnvironmentId();
          const thread = activeThread();
          if (
            envId !== null &&
            thread !== null &&
            thread.activeRunId !== null &&
            (thread.status === "running" || thread.status === "waiting_approval")
          ) {
            void registry
              .dispatchCommand(envId, {
                type: "runInterrupt",
                threadId: thread.id,
                runId: thread.activeRunId,
                reason: "Stopped via Esc shortcut.",
              })
              .catch(() => undefined);
          }
        }
      }
    };
    win.addEventListener("keydown", onKeyDown);
    cleanup(() => win.removeEventListener?.("keydown", onKeyDown));
  }

  let wasEmpty = false;
  effect(() => {
    const ready = registry.initialized();
    const count = environments().length;
    const isEmpty = ready && count === 0;
    if (isEmpty && !wasEmpty) {
      pairingOpen.set(true);
    }
    wasEmpty = isEmpty;
  });

  const attemptedModelLoads = new Set<string>();
  effect(() => {
    const environmentId = registry.activeEnvironmentId();
    const store = activeStore();
    if (environmentId === null || store === null) return;
    if (store.connectionState() !== "connected") return;
    const providers = store.providers();
    const modelsByProvider = store.modelsByProvider();
    for (const provider of providers) {
      if (!provider.enabled) continue;
      const key = `${environmentId}:${provider.instanceId}`;
      if (attemptedModelLoads.has(key)) continue;
      if ((modelsByProvider[provider.instanceId]?.length ?? 0) > 0) continue;
      if ((provider.models?.length ?? 0) > 0) continue;
      attemptedModelLoads.add(key);
      void registry.loadModels(environmentId, provider.instanceId).catch(() => {
        attemptedModelLoads.delete(key);
      });
    }
  });

  // The inline and overlay inspectors differ only in mode, close action and focus.
  const renderRightPanel = (panelMode: "inline" | "overlay", onClose: () => void) => (
    <RightPanel
      registry={registry}
      panelMode={panelMode}
      autoFocusOnMount={panelMode === "overlay"}
      onClose={onClose}
      maximized={layout().effectiveInspectorMaximized}
      onToggleMaximize={() => inspectorMaximized.update((m) => !m)}
      onResetWidth={resetRightPanelWidth}
      jumpRequest={panelJump.current()}
      onJumpHandled={panelJump.handled}
      onAddSideChat={(options) => void sideChatController.open(options)}
      sideChatAvailable={sideChatAvailable()}
      sideChatDisabledReason={sideChatDisabledReason()}
      onAddSideChatToParent={handleAddSideChatToParent}
      onTerminalFocusChange={(focused) => terminalFocused.set(focused)}
      onCreatePullRequest={requestCreatePullRequest}
      onOpenFile={openFileInInspector}
      onOpenTopicOverview={() => registry.navigate({ topicView: "overview" })}
      onAttachTerminalContext={attachTerminalContext}
      storage={storage}
      closedViews={closedViews}
      sessionCache={panelSessionCache}
    />
  );

  return (
    <CGearFrame
      registry={registry}
      titleBar={rawTitleBar()}
      onOpenHome={() => registry.navigate({ page: "home", needsYouTopic: null })}
      onOpenNeedsYou={() => registry.navigate({ page: "needs-you", needsYouTopic: null })}
      onOpenSettings={toggleSettings}
      settingsOpen={settingsOpen()}
      onOpenCommandPalette={openCommandPaletteDialog}
      onOpenServers={openServersOrPairing}
      activePage={activeMainPage()}
      onOpenPage={(page) => registry.navigate({ page, needsYouTopic: null })}
      notifications={notifications}
      notificationCoordinator={notificationCoordinator()}
    >
    <View
      class="relative flex-1 flex-col bg-background text-foreground"
      testID="workspace-root"
    >
      <If when={initError()}>
        {(error) => (
          <Alert
            variant="destructive"
            class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 rounded-none border-x-0 border-t-0 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5"
          >
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription
              description={`Failed to initialize workspace state: ${error()}`}
              class="text-xs"
            />
          </Alert>
        )}
      </If>

      <View
        class={settingsOpen() ? "hidden" : "flex-1 min-h-0 flex-col"}
        testID="workspace-main-shell"
      >
        <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-h-0"
        handleClass="bg-sidebar-border group-hover:bg-ring group-active:bg-primary"
        handleAccessibilityLabel="Resize sidebar"
      >
        <ResizablePanel
          size={sidebarWidth()}
          minSize={SIDEBAR_MIN_WIDTH}
          maxSize={SIDEBAR_MAX_WIDTH}
          fixed
          visible={layout().inlineSidebarVisible}
          onResize={({ size }) => {
            if (!layout().inlineSidebarVisible) return;
            const clamped = clampSidebarWidth(size);
            sidebarWidth.set(clamped);
            writeSidebarWidth(clamped, storage);
          }}
          class="h-full"
        >
          <View
            ref={(el) => {
              sidebarContainer = el as FocusableElementLike | null;
            }}
            onFocusIn={() => {
              sidebarFocusWithin = true;
              if (activeVimMode.enabled()) activeVimMode.activePane.set("sidebar");
            }}
            onFocusOut={() => {
              handleContainerFocusOut(
                () => sidebarContainer,
                (within) => {
                  sidebarFocusWithin = within;
                },
              );
            }}
            class="relative h-full w-full"
            testID="workspace-sidebar-panel"
          >
            <If when={!compact()}>
              <Sidebar
                notifications={notifications}
                registry={registry}
                onOpenPairing={openServersOrPairing}
                onOpenCommandPalette={openCommandPaletteDialog}
                onOpenSettings={toggleSettings}
                settingsOpen={settingsOpen}
                onOpenProjectSettings={openProjectSettings}
                activePage={activeMainPage}
                onOpenPage={(page) => registry.navigate({ page, needsYouTopic: null })}
                onOpenTopicOverview={openTopicOverview}
                onOpenAttentionItem={openAttentionItemInChat}
                openAddProjectSignal={openAddProjectCounter}
                onCollapseSidebar={() => setSidebarOpen(false)}
                onResetSidebarWidth={resetSidebarWidth}
                titleBarLeftInset={titleBarInsets().sidebarLeftInset}
                vimActive={computed(() => vimPaneIndicatorVisible("sidebar"))}
                vimCursorKey={vimCursorKey}
                onVimCursorKeyChange={(key) => vimCursorKey.set(key)}
                onVimController={(controller) => {
                  sidebarVimController = controller;
                }}
                onNotificationCoordinator={trackNotificationCoordinator}
                onOpenSideChat={({ environmentId, parentThreadId, threadId }) => {
                  const parent = findThreadShell(environmentId, parentThreadId);
                  registry.navigate(
                    parent !== null
                      ? { page: "chat", environmentId, projectId: parent.projectId, threadId: parent.id }
                      : { page: "chat" },
                  );
                  openSideChatTabInInspector({ threadId });
                }}
              />
            </If>
            <CGearEdgeFragment registry={registry} edge="right" bottom={96} />
          </View>
        </ResizablePanel>

        <ResizablePanel
          class="h-full min-w-0"
          visible={!layout().chatColumnMaximizedAway}
        >
          <View
            class="relative h-full flex-1 flex-col min-w-0 bg-background"
            testID="workspace-chat-panel"
            onFocusIn={() => {
              if (activeVimMode.enabled()) activeVimMode.activePane.set("timeline");
            }}
          >
            <If when={!sidebarOpen()}>
              <View
                class="absolute left-3 top-2.5 z-20 rounded-md bg-background/90"
                style={
                  titleBarInsets().headerLeftInset > 0
                    ? { left: titleBarInsets().headerLeftInset }
                    : undefined
                }
              >
                <UiIconButton
                  icon="panelLeft"
                  size="sm"
                  accessibilityLabel="Show sidebar"
                  onPress={() => setSidebarOpen(true)}
                  testID="workspace-show-sidebar"
                />
              </View>
            </If>

            <If when={activeMainPage() === "home"}>
              <CommandRadarHome
                registry={registry}
                onOpenNeedsYou={() => registry.navigate({ page: "needs-you", needsYouTopic: null })}
                onOpenRunning={() => registry.navigate({ page: "all-topics", needsYouTopic: null })}
                onOpenServers={openServersOrPairing}
                onNewTopic={() => homeNewTopicOpen.set(true)}
                onAddProject={openAddProject}
              />
            </If>

            <If when={activeMainPage() === "all-topics"}>
              <AllTopicsPage
                registry={registry}
                onOpenTopicOverview={openTopicOverview}
                onOpenTopicNeedsYou={(environmentId, topicId, title) => {
                  registry.navigate({ page: "needs-you", needsYouTopic: { environmentId, topicId, title } });
                }}
                onBackToChat={() => registry.navigate({ page: "chat" })}
                titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
                titleBarRightInset={titleBarInsets().headerRightInset}
              />
            </If>

            <If when={activeMainPage() === "needs-you"}>
              <NeedsYouPage
                registry={registry}
                topicFilter={needsYouTopicFilter()}
                onClearTopicFilter={() => registry.navigate({ needsYouTopic: null })}
                onOpenAttentionItem={openAttentionItemInChat}
                onBackToChat={() => registry.navigate({ page: "chat" })}
                titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
                titleBarRightInset={titleBarInsets().headerRightInset}
              />
            </If>

            <If when={activeMainPage() === "pull-requests"}>
              <PullRequestsPage
                registry={registry}
                titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
                titleBarRightInset={titleBarInsets().headerRightInset}
                onOpenThread={(envId, projId, tid) => {
                  registry.navigate({ page: "chat", environmentId: envId, projectId: projId, threadId: tid });
                }}
              />
            </If>

            <If when={activeMainPage() === "issues"}>
              <IssuesPage
                registry={registry}
                titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
                titleBarRightInset={titleBarInsets().headerRightInset}
                onOpenThread={(envId, projId, tid) => {
                  registry.navigate({ page: "chat", environmentId: envId, projectId: projId, threadId: tid });
                }}
              />
            </If>

            <If when={activeMainPage() === "chat" ? remoteThreadView() : null}>
              {(view) => (
                <RemoteThreadView
                  registry={registry}
                  state={view().state}
                  titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
                  titleBarRightInset={titleBarInsets().headerRightInset}
                  onClose={() => remoteThreadView.set(null)}
                  onConnected={(state) => void handleRemoteConnected(state)}
                  onPairWithCode={(prefill) => {
                    remotePairingPrefill.set(prefill);
                    pairingOpen.set(true);
                  }}
                />
              )}
            </If>

            <If when={activeMainPage() === "chat" && remoteThreadView() === null}>
            <ChatHeader
              onOpenSubagent={openSubagentInInspector}
              onOpenPullRequest={openPullRequestInInspector}
              onOpenIssue={openIssueInInspector}
              onOpenChanges={openChangesInInspector}
              createPrRequestNonce={createPrRequestNonce()}
              registry={registry}
              inspectorOpen={inspectorOpen()}
              onToggleInspector={toggleInspector}
              threadDetailsPresentation={threadDetailsLayout().mode}
              threadDetailsOpen={threadDetailsOpen()}
              onToggleThreadDetailsInline={toggleThreadDetailsInline}
              onThreadDetailsPopoverOpenChange={setThreadDetailsPopoverOpen}
              onRegisterProjectScriptActions={(actions) => {
                headerProjectScriptActions = actions;
              }}
              onOpenHandoff={openHandoffDialog}
              onOpenCommandPalette={openCommandPaletteDialog}
              onOpenTerminal={terminalId => { panelJump.request({ kind: "terminal", terminalId }); openInspector(); }}
              onOpenScriptPreview={preview => { panelJump.request({ kind: "preview", preview }); openInspector(); }}
              titleBarLeftInset={headerSidebarClearance().titleBarLeftInset}
              titleBarRightInset={titleBarInsets().headerRightInset}
              titleBarLeadingOffset={headerSidebarClearance().titleBarLeadingOffset}
              topicViewMode={topicViewMode}
              onChangeTopicViewMode={(mode) => registry.navigate({ topicView: mode })}
            />

            <If when={updater.bannerVisible()}>
              <Alert
                testID="workspace-update-banner"
                class="flex shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-border/70 bg-primary/8 px-3 py-1"
              >
                <UiIcon name="download" class="size-4 shrink-0 text-current" />
                <View class="flex-1 min-w-0 flex-row items-center gap-2">
                  <UiBadge
                    label={`v${updater.state().availableVersion ?? ""}`}
                    tone={updater.state().status === "ready" ? "success" : "accent"}
                    mono
                  />
                  <AlertDescription
                    description={
                      updater.state().status === "ready"
                        ? "Update downloaded and ready to install."
                        : "A new version of c-gear is available."
                    }
                    class="flex-1 min-w-0 truncate text-xs text-foreground"
                  />
                </View>
                <View class="shrink-0 flex-row items-center gap-1">
                  <If when={updater.state().status === "available" && updater.state().canInstall}>
                    <UiButton
                      size="xs"
                      variant="primary"
                      label="Download"
                      onPress={() => void updater.downloadUpdate()}
                      testID="workspace-update-banner-download"
                    />
                  </If>
                  <If when={updater.state().status === "ready"}>
                    <UiButton
                      size="xs"
                      variant="primary"
                      label="Restart to Update"
                      onPress={() => void updater.installAndRestart()}
                      testID="workspace-update-banner-restart"
                    />
                  </If>
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss update notice"
                    onPress={() => updater.dismissBanner(updater.state().availableVersion ?? undefined)}
                    testID="workspace-update-banner-dismiss"
                  />
                </View>
              </Alert>
            </If>

            <If when={skippedNavBanner()}>
              {(message) => (
                <Alert
                  testID="workspace-nav-skipped-banner"
                  class="flex shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-border bg-muted/60 px-3 py-1"
                >
                  <AlertDescription
                    description={message()}
                    class="flex-1 min-w-0 truncate text-xs text-muted-foreground"
                  />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss navigation notice"
                    onPress={dismissSkippedNavBanner}
                    testID="workspace-nav-skipped-dismiss"
                  />
                </Alert>
              )}
            </If>

            <If when={!registry.initialized()}>
              <View class="flex-1 flex-row items-center justify-center gap-2 p-8">
                <Spinner class="size-4 text-muted-foreground" accessibilityLabel="Starting workspace" />
                <Text class="text-xs text-muted-foreground">Starting workspace…</Text>
              </View>
            </If>

            <If when={registry.initialized() && activeThread() !== null && activeTopicInfo() !== null && topicViewMode() === "overview"}>
              <TopicOverviewPage
                registry={registry}
                environmentId={activeTopicInfo()!.environmentId}
                topic={activeTopicInfo()!.topic}
                onOpenWorkerThread={(tid, changes) => {
                  const info = activeTopicInfo();
                  if (info !== null) {
                    const worker = registry
                      .getStore(info.environmentId)
                      ?.threads()
                      .find((t) => t.id === tid);
                    if (worker !== undefined) {
                      registry.navigate({
                        topicView: "chat",
                        environmentId: info.environmentId,
                        projectId: worker.projectId,
                        threadId: tid,
                      });
                      if (changes) openChangesInInspector();
                      return;
                    }
                  }
                  openSubagentInInspector(tid);
                }}
                onBackToChat={() => openTopicLeadChat()}
                onOpenLeadMessage={(itemId) => openTopicLeadChat(itemId)}
              />
            </If>

            <If when={registry.initialized() && activeThread() !== null && !(activeTopicInfo() !== null && topicViewMode() === "overview")}>
              <View
                testID="workspace-chat-canvas"
                class="relative flex-1 min-h-0"
                onLayout={({ bounds }) => {
                  if (bounds.size.width > 0 && bounds.size.height > 0) {
                    measuredChatCanvasSize.set({
                      width: bounds.size.width,
                      height: bounds.size.height,
                    });
                  }
                }}
              >
                <View
                  class="flex-1 min-h-0"
                  style={
                    threadDetailsLayout().chatLanePaddingRight > 0
                      ? { paddingRight: threadDetailsLayout().chatLanePaddingRight }
                      : undefined
                  }
                >
                  <If when={sideChatErrorBanner() !== null}>
                    <Alert
                      variant="destructive"
                      testID="workspace-side-chat-error"
                      class="flex shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-destructive/30 bg-destructive/10 px-3 py-1"
                    >
                      <UiIcon name="alertCircle" class="size-4 shrink-0 text-current" />
                      <AlertDescription
                        description={sideChatErrorBanner() ?? ""}
                        class="flex-1 min-w-0 text-xs"
                      />
                      <UiIconButton
                        icon="x"
                        size="xs"
                        accessibilityLabel="Dismiss side chat error"
                        onPress={() => sideChatErrorBanner.set(null)}
                      />
                    </Alert>
                  </If>
                  <Timeline
                    registry={registry}
                    onOpenThread={openSubagentInInspector}
                    onOpenFile={openFileInInspector}
                    onOpenPullRequest={openPullRequestInInspector}
                    onOpenIssue={openIssueInInspector}
                    onOpenTopicOverview={() => registry.navigate({ topicView: "overview" })}
                    focusedEditor={() => focusedEditor}
                    onQuoteText={(quote) => {
                      plainQuote.set(quote);
                    }}
                    citationEditorOpen={citationEditorOpen()}
                    modalOpen={isAnyDialogOpen()}
                    onQuoteCitation={addActiveCitation}
                    onAskInSideChat={
                      sideChatAvailable()
                        ? (citation) => {
                            void sideChatController.openDraft({ citation });
                          }
                        : undefined
                    }
                    onJumpToCitation={jumpToCitationSource}
                    jumpRequest={timelineJump.current()}
                    onJumpHandled={timelineJump.handled}
                    onVimController={(controller) => {
                      timelineVimController = controller;
                    }}
                    sendingStarterPrompt={sendingStarterPrompt()}
                    onboardingDismissed={onboardingDismissed()}
                    onSelectStarterPrompt={(request) => void handleSendTopicStarterPrompt(request)}
                  />
                  <If when={activeThread()?.lineage.relationshipToParent === "subagent"}>
                    <MainSubagentStatus registry={registry} />
                  </If>
                  <ApprovalBar
                    registry={registry}
                    attentionFocus={attentionFocus}
                    attentionView={attentionView}
                    onSelectAttentionItem={openAttentionItemInChat}
                    onReturnToLead={returnToTopicLead}
                    onDismissAttentionNotice={() =>
                      attentionFocus.update((state) => ({ ...state, anchor: null }))
                    }
                  />
                  <ChatComposer
                    registry={registry}
                    onOpenFile={openFileInInspector}
                    onEditorFocus={(editor) => {
                      focusedEditor = editor;
                      composerFocused.set(editor !== null);
                    }}
                    onVimHandle={(handle) => {
                      composerVimHandle = handle;
                    }}
                    onUserInputActivity={markOnboardingDismissed}
                    pendingQuote={pendingQuote()}
                    onClearQuote={clearActiveQuote}
                    pendingTerminalContexts={pendingTerminalContexts()}
                    onRemoveTerminalContext={removeTerminalContext}
                    onClearTerminalContexts={clearTerminalContexts}
                    citationInsertRequest={citationInsertRequest()}
                    onCitationEditorOpenChange={(open) => citationEditorOpen.set(open)}
                    onJumpToCitation={jumpToCitationSource}
                    onSideChat={({ prompt, citations }) => {
                      if (prompt === "" && (citations?.length ?? 0) > 0) {
                        return sideChatController.openDraft({ citation: citations![0]! });
                      }
                      const finalPrompt =
                        citations && citations.length > 0
                          ? formatAssistantCitationsForPrompt(citations, prompt)
                          : prompt;
                      return sideChatController.open(
                        finalPrompt !== "" ? { prompt: finalPrompt } : undefined,
                      );
                    }}
                    sideChatAvailable={sideChatAvailable()}
                    sideChatDisabledReason={sideChatDisabledReason()}
                    sendRequestNonce={composerSendNonce()}
                    onChangeThreadServer={(nextEnvironmentId) => {
                      void retargetEmptyThread({
                        environmentId: nextEnvironmentId,
                        projectId: null,
                      });
                    }}
                    onChangeThreadProject={(nextProjectId) => {
                      const envId = registry.activeEnvironmentId();
                      if (envId === null) return;
                      void retargetEmptyThread({
                        environmentId: envId,
                        projectId: nextProjectId,
                      });
                    }}
                    retargetingThread={retargetingThread()}
                  />
                </View>

                <If when={threadDetailsLayout().inlineVisible}>
                  <ThreadDetailsInlineCard
                    registry={registry}
                    width={threadDetailsLayout().cardWidth}
                    gap={threadDetailsLayout().cardGap}
                    maxHeight={threadDetailsLayout().cardMaxHeight}
                    onOpenSubagent={openSubagentInInspector}
                    onOpenPullRequest={openPullRequestInInspector}
                    onOpenIssue={openIssueInInspector}
                    onOpenChanges={openChangesInInspector}
                    onRunProjectScript={(script) => headerProjectScriptActions?.runScript(script)}
                    onOpenProjectScripts={() => headerProjectScriptActions?.openAddScriptEditor()}
                  />
                </If>
              </View>
            </If>

            <If when={registry.initialized() && activeThread() === null}>
              <WorkspaceEmpty
                registry={registry}
                onOpenNeedsYou={() => registry.navigate({ page: "needs-you", needsYouTopic: null })}
                onOpenRunning={() => registry.navigate({ page: "all-topics", needsYouTopic: null })}
                onOpenPairing={openServersOrPairing}
                onNewThread={() =>
                  void createNewThreadFromMenu(resolveActiveExplicitProjectOrStandaloneTarget(registry))
                }
                onNewTopic={() => homeNewTopicOpen.set(true)}
              />
            </If>
            </If>
          </View>
        </ResizablePanel>

        <ResizablePanel
          size={
            layout().effectiveInspectorMaximized
              ? undefined
              : layout().displayedInspectorWidth
          }
          minSize={RIGHT_PANEL_MIN_WIDTH}
          maxSize={
            layout().effectiveInspectorMaximized ? undefined : layout().rightPanelMaxWidth
          }
          fixed={!layout().effectiveInspectorMaximized}
          visible={layout().inlineInspectorVisible}
          onResize={({ size }) => {
            if (!layout().inlineInspectorVisible || layout().effectiveInspectorMaximized) return;
            const maxW = layout().rightPanelMaxWidth;
            const clamped = Math.max(
              RIGHT_PANEL_MIN_WIDTH,
              Math.min(maxW, Math.round(size)),
            );
            // Do not permanently clobber a wider desktop preference during a narrow window clamp.
            if (clamped === maxW && inspectorWidth() > maxW) return;
            inspectorWidth.set(clamped);
            writeRightPanelWidth(clamped, storage);
          }}
          class="h-full min-w-0"
        >
          <View
            ref={(el) => {
              inspectorContainer = el as FocusableElementLike | null;
            }}
            onFocusIn={() => {
              inspectorFocusWithin = true;
              if (activeVimMode.enabled()) activeVimMode.activePane.set("right");
            }}
            onFocusOut={() => {
              handleContainerFocusOut(
                () => inspectorContainer,
                (within) => {
                  inspectorFocusWithin = within;
                },
              );
            }}
            class="relative h-full w-full"
            testID="workspace-inspector-panel"
          >
            <If when={layout().inlineInspectorVisible}>
                {renderRightPanel("inline", () => closeInspector(true))}
            </If>
            <CGearEdgeFragment registry={registry} edge="left" bottom={150} />
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>
      </View>

      <If when={settingsOpen()}>
        <SettingsPage
          notifications={notifications}
          initialTarget={settingsInitialTarget()}
          keybindings={activeKeybindings}
          vimMode={activeVimMode}
          registry={registry}
          localBackendManager={props.localBackendManager}
          updater={updater}
          initialSection={settingsInitialSection()}
          initialProjectId={settingsInitialProjectId()}
          compact={compact}
          titleBarLeftInset={computeTitleBarInsets(paneTitleBar(), true).headerLeftInset}
          titleBarRightInset={computeTitleBarInsets(paneTitleBar(), true).headerRightInset}
          onOpenAddProject={openAddProject}
          onClose={closeSettings}
          onOpenPairing={(prefill) => {
            closeSettings();
            openPairingDialog(prefill);
          }}
        />
      </If>

      <If when={layout().mobileSidebarVisible}>
        <View class="absolute inset-0 z-30 flex-row" testID="mobile-sidebar-overlay">
          <View
            ref={(el) => {
              sidebarContainer = el as FocusableElementLike | null;
            }}
            onFocusIn={() => {
              sidebarFocusWithin = true;
            }}
            onFocusOut={() => {
              handleContainerFocusOut(
                () => sidebarContainer,
                (within) => {
                  sidebarFocusWithin = within;
                },
              );
            }}
            style={{
              width: layout().overlaySidebarWidth,
              ...(panelAnimation().active
                ? { transitionDuration: `${panelAnimation().durationMs}ms` }
                : {}),
            }}
            class="h-full shrink-0 border-r border-sidebar-border bg-sidebar shadow-lg"
            testID="mobile-sidebar-drawer"
          >
            <Sidebar
              notifications={notifications}
              registry={registry}
              onOpenPairing={openServersOrPairing}
              onOpenCommandPalette={openCommandPaletteDialog}
              onOpenSettings={toggleSettings}
              settingsOpen={settingsOpen}
              onOpenProjectSettings={openProjectSettings}
              activePage={activeMainPage}
              onOpenPage={(page) => {
                registry.navigate({ page, needsYouTopic: null });
                closeMobileSidebar(false);
              }}
              onOpenTopicOverview={(environmentId, topicId) => {
                openTopicOverview(environmentId, topicId);
                closeMobileSidebar(false);
              }}
              onOpenAttentionItem={(entry) => {
                openAttentionItemInChat(entry);
                closeMobileSidebar(false);
              }}
              openAddProjectSignal={openAddProjectCounter}
              onCollapseSidebar={() => closeMobileSidebar(true)}
              onResetSidebarWidth={resetSidebarWidth}
              titleBarLeftInset={expandedSidebarLeftInset()}
              vimActive={computed(() => vimPaneIndicatorVisible("sidebar"))}
              vimCursorKey={vimCursorKey}
              onVimCursorKeyChange={(key) => vimCursorKey.set(key)}
              onVimController={(controller) => {
                sidebarVimController = controller;
              }}
              onNotificationCoordinator={trackNotificationCoordinator}
              onOpenSideChat={({ environmentId, parentThreadId, threadId }) => {
                closeMobileSidebar(false);
                const parent = findThreadShell(environmentId, parentThreadId);
                registry.navigate(
                  parent !== null
                    ? { page: "chat", environmentId, projectId: parent.projectId, threadId: parent.id }
                    : { page: "chat" },
                );
                openSideChatTabInInspector({ threadId });
              }}
            />
          </View>
          <Button
            onPress={() => closeMobileSidebar(true)}
            accessibilityLabel="Dismiss sidebar"
            class="flex-1 bg-black/35"
            testID="mobile-sidebar-backdrop"
          />
        </View>
      </If>

      <If when={layout().overlayInspectorVisible && !settingsOpen()}>
        <View class="absolute inset-0 z-30 flex-row" testID="inspector-overlay">
          <If when={layout().overlayInspectorWidth < (effectiveViewportWidth() ?? Infinity)}>
            <Button
              onPress={() => closeInspectorOverlay(true)}
              accessibilityLabel="Dismiss inspector"
              class="flex-1 bg-black/35"
              testID="inspector-overlay-backdrop"
            />
          </If>
          <View
            ref={(el) => {
              inspectorContainer = el as FocusableElementLike | null;
            }}
            onFocusIn={() => {
              inspectorFocusWithin = true;
            }}
            onFocusOut={() => {
              handleContainerFocusOut(
                () => inspectorContainer,
                (within) => {
                  inspectorFocusWithin = within;
                },
              );
            }}
            style={{
              width: layout().overlayInspectorWidth,
              ...(panelAnimation().active
                ? { transitionDuration: `${panelAnimation().durationMs}ms` }
                : {}),
            }}
            class="h-full shrink-0 border-l border-border bg-background shadow-lg"
            testID="inspector-overlay-drawer"
          >
            {renderRightPanel("overlay", () => closeInspectorOverlay(true))}
          </View>
        </View>
      </If>

      <If when={pairingOpen()}>
        <PairingDialog
          registry={registry}
          open={pairingOpen()}
          onOpenChange={(open) => {
            pairingOpen.set(open);
            if (!open) remotePairingPrefill.set(null);
          }}
          prefill={remotePairingPrefill()}
          onPaired={(environmentId) => {
            const view = remoteThreadView();
            if (view !== null && view.state.target.remoteEnvironmentId === environmentId) {
              void handleRemoteConnected(view.state);
            }
          }}
        />
      </If>
      <If when={handoffOpen()}>
        <HandoffDialog
          registry={registry}
          open={handoffOpen()}
          onOpenChange={(open) => handoffOpen.set(open)}
        />
      </If>
      <If when={commandPaletteOpen()}>
        <CommandPalette
          keybindings={activeKeybindings}
          onOpenSettingsTarget={(target) => {
            if (target.environmentId !== registry.activeEnvironmentId()) return;
            closeOverlaysForDialog();
            settingsInitialSection.set(target.section);
            settingsInitialProjectId.set(target.projectId ?? null);
            settingsInitialTarget.set(target.targetId);
            settingsOpen.set(true);
          }}
          registry={registry}
          open={commandPaletteOpen()}
          onOpenChange={(open) => commandPaletteOpen.set(open)}
          onOpenPairing={() => openPairingDialog()}
          onToggleInspector={toggleInspector}
          onOpenSettings={openGeneralSettings}
          onOpenPage={(page) => registry.navigate({ page, needsYouTopic: null })}
          onOpenAddProject={openAddProject}
          onCreateScratchProject={createScratchProject}
          onSelectSearchHit={(envId, projectId, threadId, itemId) => {
            const targetShell = findThreadShell(envId, threadId);
            if (targetShell !== null && targetShell.sideChat === true && targetShell.lineage.parentThreadId) {
              openThreadWithSideChatRoute(envId, threadId, itemId);
              return;
            }
            registry.navigate({ page: "chat", environmentId: envId, projectId, threadId });
            if (itemId !== null) timelineJump.request({ kind: "item", itemId });
          }}
        />
      </If>
      <NewTopicDialog
        registry={registry}
        open={homeNewTopicOpen()}
        environmentId={registry.activeEnvironmentId()}
        initialProject={resolveActiveEnvironmentProjectTarget(registry)}
        onClose={() => homeNewTopicOpen.set(false)}
        onCreated={() => {
          registry.navigate({ page: "chat", needsYouTopic: null });
        }}
      />
      <VimModeOverlay vimMode={activeVimMode} />
    </View>
    </CGearFrame>
  );
}

interface CommandRadarHomeProps {
  registry: ClientRegistry;
  onOpenNeedsYou: () => void;
  onOpenRunning: () => void;
  onOpenServers: () => void;
  onNewTopic: () => void;
  onAddProject: () => void;
}

function CommandRadarHome(props: CommandRadarHomeProps) {
  const environments = computed(() => props.registry.environments());
  const store = computed(() => props.registry.activeStore());
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const shellHydrated = computed(() => store()?.shellHydrated() ?? false);
  const isLoadingWorkspace = computed(() => connectionState() === "connected" && !shellHydrated());
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);
  const hasEnvironment = computed(() => environments().length > 0);

  return (
    <View
      testID="home-command-radar"
      class="flex-1 min-h-0 flex-col items-center justify-center gap-6 bg-background p-8"
    >
      <CGearHexField
        registry={props.registry}
        onOpenNeedsYou={props.onOpenNeedsYou}
        onOpenRunning={props.onOpenRunning}
        onOpenServers={props.onOpenServers}
      />
      <If when={!hasEnvironment()}>
        <View class="max-w-sm flex-col items-center gap-1.5">
          <Text class="text-center text-sm font-medium text-foreground">Pair a cgear-server</Text>
          <Text class="text-center text-xs text-muted-foreground">
            Connect by direct IP and invite code, or use loopback 127.0.0.1:7319.
          </Text>
        </View>
      </If>
      <If when={hasEnvironment() && projects().length === 0}>
        <View class="max-w-sm flex-col items-center gap-1.5">
          <Text class="text-center text-sm font-medium text-foreground">
            {isLoadingWorkspace()
              ? "Loading workspace…"
              : connectionState() === "connected"
                ? "No projects yet"
                : "Waiting for server…"}
          </Text>
          <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
        </View>
      </If>
      <View
        testID="home-quick-launch"
        class="flex-row flex-wrap items-center justify-center gap-2.5"
      >
        <UiButton
          variant="primary"
          size="sm"
          label="New Topic"
          leading={<UiIcon name="plus" class="size-3.5 shrink-0 text-current" />}
          disabled={!hasEnvironment()}
          onPress={props.onNewTopic}
          testID="home-new-topic"
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Add Project"
          leading={<UiIcon name="folder" class="size-3.5 shrink-0 text-current" />}
          disabled={!hasEnvironment()}
          onPress={props.onAddProject}
          testID="home-add-project"
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Servers"
          leading={<UiIcon name="server" class="size-3.5 shrink-0 text-current" />}
          onPress={props.onOpenServers}
          testID="home-open-servers"
        />
      </View>
    </View>
  );
}

export function resolveActiveEnvironmentProjectTarget(
  registry: ClientRegistry,
): { environmentId: EnvironmentId; projectId: ProjectId } | null {
  const activeEnvId = registry.activeEnvironmentId();
  if (activeEnvId === null) return null;
  const projects = registry.getStore(activeEnvId)?.projects() ?? [];
  if (projects.length === 0) return null;
  const activeProjId = registry.activeProjectId();
  if (activeProjId !== null && projects.some((project) => project.id === activeProjId)) {
    return { environmentId: activeEnvId, projectId: activeProjId };
  }
  return { environmentId: activeEnvId, projectId: projects[0]!.id };
}

export function resolveOperableThreadEnvironment(registry: ClientRegistry): EnvironmentId | null {
  const activeEnvId = registry.activeEnvironmentId();
  if (activeEnvId !== null) {
    const store = registry.getStore(activeEnvId);
    if (
      store !== null &&
      store.connectionState() === "connected" &&
      isSessionOperable(store.sessionScopes())
    ) {
      return activeEnvId;
    }
  }
  for (const entry of registry.allEnvironmentEntries()) {
    if (entry.store.connectionState() !== "connected") continue;
    if (isSessionOperable(entry.store.sessionScopes())) {
      return entry.environmentId;
    }
  }
  return null;
}

export function resolveActiveExplicitProjectOrStandaloneTarget(
  registry: ClientRegistry,
): { environmentId: EnvironmentId; projectId: ProjectId | null } | null {
  const activeEnvId = registry.activeEnvironmentId();
  if (activeEnvId !== null) {
    const store = registry.getStore(activeEnvId);
    if (store !== null && store.connectionState() === "connected") {
      const activeProjId = registry.activeProjectId();
      if (activeProjId !== null && store.projects().some((project) => project.id === activeProjId)) {
        return { environmentId: activeEnvId, projectId: activeProjId };
      }
    }
  }
  const envId = resolveOperableThreadEnvironment(registry);
  return envId !== null ? { environmentId: envId, projectId: null } : null;
}

export interface WorkspaceEmptyProps {
  registry: ClientRegistry;
  onOpenNeedsYou: () => void;
  onOpenRunning: () => void;
  onOpenPairing: () => void;
  onNewThread: () => void;
  onNewTopic: () => void;
}

export function WorkspaceEmpty(props: WorkspaceEmptyProps) {
  const environments = computed(() => props.registry.environments());
  const store = computed(() => props.registry.activeStore());
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const shellHydrated = computed(() => store()?.shellHydrated() ?? false);
  const isLoadingWorkspace = computed(() => connectionState() === "connected" && !shellHydrated());
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);
  const targetProject = computed(() => resolveActiveEnvironmentProjectTarget(props.registry));
  const activeProjectTitle = computed(() => {
    const projectId = props.registry.activeProjectId();
    if (projectId === null) return null;
    return projects().find((project) => project.id === projectId)?.title ?? null;
  });
  const canCreateThread = computed(() => resolveOperableThreadEnvironment(props.registry) !== null);
  const canCreateInProject = computed(() => {
    if (targetProject() === null || connectionState() !== "connected") return false;
    const scopes = store()?.sessionScopes() ?? [];
    return scopes.length === 0 || scopes.includes("orchestration:operate");
  });

  return (
    <View class="flex-1 min-h-0 items-center justify-center bg-background p-8">
      <If when={props.registry.themeStyle() === "cgear"}>
        <CGearHexField
          registry={props.registry}
          onOpenNeedsYou={props.onOpenNeedsYou}
          onOpenRunning={props.onOpenRunning}
          onOpenServers={props.onOpenPairing}
        />
      </If>
      <Empty class="w-full max-w-sm border-0">
        <If when={environments().length === 0}>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UiIcon name="server" class="size-5 shrink-0 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="Pair an cgear-server" />
            <EmptyDescription description="Connect to a server by direct IP and one-time invite code. For this machine, loopback 127.0.0.1:7319 works out of the box." />
          </EmptyHeader>
          <EmptyContent>
            <UiButton
              variant="primary"
              size="sm"
              label="Pair server"
              onPress={props.onOpenPairing}
              testID="empty-pair-server"
            />
          </EmptyContent>
        </If>

        <If when={environments().length > 0 && projects().length === 0}>
          <EmptyHeader>
            <EmptyMedia variant="icon"><UiIcon name="folder" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
            <EmptyTitle
              title={
                isLoadingWorkspace()
                  ? "Loading workspace…"
                  : connectionState() === "connected"
                    ? "No projects yet"
                    : "Waiting for server…"
              }
            />
            <EmptyDescription
              description={
                isLoadingWorkspace()
                  ? "Syncing projects and threads from this server…"
                  : connectionState() === "connected"
                    ? "Start a standalone thread right away, or add a project in the sidebar for a repository workspace."
                    : "The workspace will load projects and threads once the environment connects."
              }
            />
          </EmptyHeader>
          <EmptyContent class="items-center gap-2">
            <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
            <View class="flex-row flex-wrap items-center justify-center gap-2">
              <If when={connectionState() === "connected" && !isLoadingWorkspace()}>
                <UiButton
                  variant="primary"
                  size="sm"
                  label="New thread"
                  leading={<UiIcon name="squarePen" class="size-3.5 shrink-0 text-current" />}
                  disabled={!canCreateThread()}
                  onPress={props.onNewThread}
                  testID="empty-workspace-new-thread"
                />
              </If>
              <UiButton
                variant="secondary"
                size="sm"
                label="Environments"
                onPress={props.onOpenPairing}
              />
            </View>
          </EmptyContent>
        </If>

        <If when={projects().length > 0}>
          <EmptyHeader>
            <EmptyMedia variant="icon"><UiIcon name="messageSquare" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
            <EmptyTitle
              title={
                activeProjectTitle() !== null
                  ? `Select a thread in ${activeProjectTitle()}`
                  : "Select a thread"
              }
            />
            <EmptyDescription
              description={
                activeProjectTitle() !== null
                  ? `Start a thread or topic in ${activeProjectTitle()}, or choose one from the sidebar.`
                  : "Start a thread or topic, or choose one from the sidebar."
              }
            />
          </EmptyHeader>
          <EmptyContent>
            <View class="flex-row flex-wrap items-center justify-center gap-2">
              <UiButton
                variant="primary"
                size="sm"
                label="New thread"
                leading={<UiIcon name="squarePen" class="size-3.5 shrink-0 text-current" />}
                disabled={!canCreateThread()}
                onPress={props.onNewThread}
                testID="empty-workspace-new-thread"
              />
              <UiButton
                variant="secondary"
                size="sm"
                label="New topic"
                leading={<UiIcon name="galleryVerticalEnd" class="size-3.5 shrink-0 text-current" />}
                disabled={!canCreateInProject()}
                onPress={props.onNewTopic}
                testID="empty-workspace-new-topic"
              />
            </View>
          </EmptyContent>
        </If>
      </Empty>
    </View>
  );
}
