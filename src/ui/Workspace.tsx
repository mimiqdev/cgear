import { scriptPreviewRequest, type ScriptPreviewRequest } from "./previewTarget";
import { createClosedPanelViews, type ClosedPanelView } from "./closedPanelViews";
import { onEnvironmentForgotten } from "../runtime/storage";
import { createNotificationSettings } from "./threadNotifications";
import type { SettingsTargetId } from "./settingsSearch";
import { type Accessor, type Bounds, type InputRef, cleanup, computed, effect, keymap, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { currentWindow, isAvailable, type TitleBarArea, type WindowRef } from "nsh/desktop";
import {
  Alert,
  AlertDescription,
  Button as ShadcnButton,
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
import {
  createNavigationFocusMemory,
  detectNavigationFocusHint,
  formatSkippedNavigationMessage,
  isEditableElementLike,
  type FocusableHintElementLike,
  type NavigationDirection,
  type NavigationEvent,
  type NavigationTarget,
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
import {
  isEmptyTopicLeadThread,
  runStarterPromptSend,
  starterPromptContextKey,
  type StarterPromptSendRequest,
} from "./topicOnboardingLogic";
import { clearComposerCache } from "./composerDraftState";
import { ChatComposer, type CitationInsertRequest, type ComposerVimHandle } from "./ChatComposer";
import { ChatHeader, type ChatHeaderProjectScriptActions } from "./ChatHeader";
import { ThreadDetailsInlineCard } from "./ThreadDetailsPanel";
import {
  estimateChatCanvasWidth,
  promotePopoverToInline,
  readPersistedThreadDetailsVisibility,
  resolveThreadDetailsLayout,
  selectThreadDetailsVisibility,
  setThreadDetailsOpen,
  syncThreadDetailsWithInspectorTransition,
  threadDetailsContextKey,
  toggleThreadDetailsOpen,
  writePersistedThreadDetailsVisibility,
  type ThreadDetailsVisibility,
} from "./threadDetailsLayout";
import { CommandPalette } from "./CommandPalette";
import { HandoffDialog } from "./HandoffDialog";
import { connectionMeta, describeError, dispatchChecked, resolvePiModelSelection } from "./logic";
import {
  computeTitleBarInsets,
  formatWindowTitle,
  ZERO_TITLE_BAR,
  type DesktopMenuActions,
} from "./desktopShell";
import { PairingDialog } from "./PairingDialog";
import { RightPanel, type RequestedPullRequest } from "./RightPanel";
import type { TerminalContextChip } from "./terminalContextChips";
import type { RequestedIssueTarget } from "./IssueDetailPanel";
import { SettingsDialog } from "./SettingsDialog";
import { IssuesPage } from "./IssuesPage";
import { PullRequestsPage } from "./PullRequestsPage";
import { NeedsYouPage } from "./NeedsYouPage";
import { AllTopicsPage } from "./AllTopicsPage";
import {
  reconcileAttentionFocus,
  remoteAttentionBlocker,
  type AttentionKey,
  type ScopedAttentionItem,
} from "./needsYouLogic";
import { TopicOverviewPage } from "./TopicOverviewPage";
import type { TopicViewMode } from "./topicUiLogic";
import { Sidebar, type SidebarMainPage, type SidebarVimController } from "./Sidebar";
import {
  formatAssistantCitationsForPrompt,
  type AssistantCitation,
  type AssistantCitationJumpRequest,
} from "./assistantCitations";
import {
  formatSideChatThreadReference,
  resolveSideChatDisabledReason,
  resolveThreadOpenRoute,
} from "./sideChat";
import { createSideChatController } from "./useSideChat";
import { Timeline, type QuotedSnippet, type TimelineVimController } from "./Timeline";
import { VimModeOverlay } from "./VimModeOverlay";
import { vimModeStore as defaultVimModeStore, type VimAction, type VimModeStore } from "./vimMode";
import { UiIcon, UiIconButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";

import {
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
  resolvePanelAnimation,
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
  const requestedView = signal<ClosedPanelView | null>(null);
  const activeMainPage = signal<SidebarMainPage>("chat");
  const topicViewMode = signal<TopicViewMode>("chat");
  const activeTopicInfo = computed(() => registry.getActiveTopic());
  const activeTopicCtx = computed(() => registry.getActiveTopicContext());
  const sendingStarterPromptKeys = signal<ReadonlySet<string>>(new Set());
  const dismissedOnboardingOpeningKey = signal<string | null>(null);
  const activeOpeningKey = computed<string | null>(() => {
    const envId = registry.activeEnvironmentId();
    const threadId = registry.activeStore()?.activeThreadId() ?? null;
    if (envId === null || threadId === null) return null;
    return starterPromptContextKey(envId, threadId);
  });
  let lastOpeningKey: string | null = null;
  effect(() => {
    const envId = registry.activeEnvironmentId();
    const threadId = registry.activeStore()?.activeThreadId() ?? null;
    const nextKey = envId !== null && threadId !== null ? starterPromptContextKey(envId, threadId) : null;
    // Observe draftRevision so restored drafts (including whitespace-only drafts)
    // immediately mark the current opening dismissed and stay dismissed after clearing.
    registry.draftRevision();
    const openingChanged = nextKey !== lastOpeningKey;
    if (openingChanged) {
      lastOpeningKey = nextKey;
      dismissedOnboardingOpeningKey.set(null);
    }
    if (envId !== null && threadId !== null && nextKey !== null) {
      if (registry.getDraft(envId, threadId).length > 0) {
        dismissedOnboardingOpeningKey.set(nextKey);
      }
    }
  });
  const onboardingDismissed = computed(() => {
    const opening = activeOpeningKey();
    return opening !== null && dismissedOnboardingOpeningKey() === opening;
  });
  const markOnboardingDismissed = (envId: EnvironmentId, threadId: ThreadId) => {
    const key = starterPromptContextKey(envId, threadId);
    if (activeOpeningKey() === key) {
      dismissedOnboardingOpeningKey.set(key);
    }
  };
  const sendingStarterPrompt = computed(() => {
    const opening = activeOpeningKey();
    return opening !== null && sendingStarterPromptKeys().has(opening);
  });

  const handleSendTopicStarterPrompt = async (request: StarterPromptSendRequest) => {
    await runStarterPromptSend({
      environmentId: request.environmentId,
      threadId: request.threadId,
      prompt: request.prompt,
      getDraft: (e, t) => registry.getDraft(e, t),
      setDraft: (e, t, text) => registry.setDraft(e, t, text),
      canSend: (e, t) => {
        if (
          registry.activeEnvironmentId() !== e ||
          (registry.activeStore()?.activeThreadId() ?? null) !== t
        ) {
          return false;
        }
        const store = registry.getStore(e);
        const thread = store?.threads().find((item) => item.id === t) ?? null;
        const topic = store?.getTopicByLeadThreadId(t) ?? null;
        if (thread === null || topic === null) return false;
        const detailItems = store?.getThreadDetail(t)?.items.length ?? 0;
        return isEmptyTopicLeadThread({
          activeTopic: topic,
          activeThreadId: t,
          itemCount: thread.itemCount,
          hasItems: detailItems > 0,
          hasActiveRun: thread.activeRunId !== null,
        });
      },
      dispatchSend: async (e, t, text) => {
        await dispatchChecked(registry, e, {
          type: "runSendMessage",
          threadId: t,
          runId: crypto.randomUUID(),
          text,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: false,
        });
      },
      onDismiss: (e, t) => markOnboardingDismissed(e, t),
      isActiveThread: (e, t) =>
        registry.activeEnvironmentId() === e &&
        (registry.activeStore()?.activeThreadId() ?? null) === t,
      onDraftConflict: () => {
        toast.info("Send or clear your current draft before using a starter prompt.");
      },
      onError: (err) => {
        toast.error(describeError(err));
      },
      onFocusComposer: () => {
        focusedEditor?.focus();
      },
      isKeyBusy: (originKey) => sendingStarterPromptKeys().has(originKey),
      setKeyBusy: (originKey, busy) => {
        sendingStarterPromptKeys.update((prev) => {
          const next = new Set(prev);
          if (busy) next.add(originKey);
          else next.delete(originKey);
          return next;
        });
      },
    });
  };
  const anchoredAttentionKey = signal<AttentionKey | null>(null);
  const needsYouTopicFilter = signal<{
    environmentId: EnvironmentId;
    topicId: TopicId;
    title?: string;
  } | null>(null);

  function openAttentionItemInChat(entry: ScopedAttentionItem, anchorKey: AttentionKey): void {
    const targetEnvId = entry.item.targetEnvironmentId ?? entry.environmentId;
    const store = registry.getStore(targetEnvId);
    const blocker = remoteAttentionBlocker(entry, store);
    if (blocker) {
      anchoredAttentionKey.set(null);
      if (activeMainPage() !== "needs-you") {
        needsYouTopicFilter.set(null);
      }
      activeMainPage.set("needs-you");
      toast.error(blocker);
      return;
    }
    const targetThread = store?.threads().find((t) => t.id === entry.item.threadId);
    const projectId =
      targetThread?.projectId ??
      (entry.item.topicId !== undefined
        ? store?.topics().find((t) => t.id === entry.item.topicId)?.scratchProjectId
        : undefined);
    anchoredAttentionKey.set(anchorKey);
    if (projectId !== undefined) {
      registry.selectEnvironmentProjectThread(targetEnvId, projectId, entry.item.threadId);
    } else if (registry.activeEnvironmentId() === targetEnvId) {
      registry.selectThread(entry.item.threadId);
    }
    topicViewMode.set("chat");
    activeMainPage.set("chat");
  }

  // Re-align or clear anchoredAttentionKey when the user manually switches to another thread
  // so ApprovalBar never stays stuck on an item belonging to a previously viewed Worker.
  effect(() => {
    const ctx = activeTopicCtx();
    const anchor = untracked(anchoredAttentionKey);
    if (ctx === null) {
      if (anchor !== null) anchoredAttentionKey.set(null);
      return;
    }
    const topicItems = registry.getTopicPendingAttention(ctx.environmentId, ctx.topic.id);
    if (anchor === null) {
      if (ctx.isViewingWorker) {
        const sameThreadItem = topicItems.find(
          (entry) => entry.item.threadId === ctx.activeThread.id,
        );
        if (sameThreadItem !== undefined) {
          anchoredAttentionKey.set(sameThreadItem.key);
        }
      }
      return;
    }
    const currentAnchored = topicItems.find((entry) => entry.key === anchor);
    if (currentAnchored !== undefined && currentAnchored.item.threadId !== ctx.activeThread.id) {
      const sameThreadItem = topicItems.find(
        (entry) => entry.item.threadId === ctx.activeThread.id,
      );
      anchoredAttentionKey.set(sameThreadItem?.key ?? null);
    }
  });

  // Identity-anchored focus reconciliation + auto-return to Lead (with draft restoration)
  // when a Topic's pending attention drains to 0 while viewing a Worker for attention.
  effect(() => {
    const ctx = activeTopicCtx();
    const anchor = anchoredAttentionKey();
    if (ctx === null || anchor === null) return;
    const topicItems = registry.getTopicPendingAttention(ctx.environmentId, ctx.topic.id);
    const resolution = reconcileAttentionFocus(topicItems, anchor);
    if (resolution.shouldReturnToLead) {
      anchoredAttentionKey.set(null);
      if (ctx.isViewingWorker) {
        registry.selectEnvironmentProjectThread(
          ctx.environmentId,
          ctx.topic.scratchProjectId,
          ctx.topic.leadThreadId,
        );
      }
      return;
    }
    if (resolution.focused !== null && resolution.focusedKey !== null && resolution.focusedKey !== anchor) {
      if (ctx.isViewingWorker && resolution.focused.item.threadId !== ctx.activeThread.id) {
        openAttentionItemInChat(resolution.focused, resolution.focusedKey);
      } else {
        anchoredAttentionKey.set(resolution.focusedKey);
      }
    }
  });
  let pendingTopicViewTarget: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    mode: "overview";
  } | null = null;
  const openTopicOverview = (environmentId: EnvironmentId, topicId: TopicId) => {
    const s = registry.getStore(environmentId);
    const topic = s?.topics().find((t) => t.id === topicId);
    if (topic) {
      const alreadyActive =
        registry.activeEnvironmentId() === environmentId &&
        registry.activeThreadId() === topic.leadThreadId;
      if (!alreadyActive) {
        pendingTopicViewTarget = {
          environmentId,
          threadId: topic.leadThreadId,
          mode: "overview",
        };
        registry.selectEnvironmentProjectThread(
          environmentId,
          topic.scratchProjectId,
          topic.leadThreadId,
        );
      }
      topicViewMode.set("overview");
      activeMainPage.set("chat");
    }
  };
  effect(() => {
    // Reset to Chat view when switching environments or threads/topics unless
    // an explicit navigation (e.g. All Topics row click) requested Overview for this exact target.
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    const pending = pendingTopicViewTarget;
    pendingTopicViewTarget = null;
    if (
      pending !== null &&
      envId === pending.environmentId &&
      tid === pending.threadId
    ) {
      topicViewMode.set(pending.mode);
    } else {
      topicViewMode.set("chat");
    }
  });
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
  const titleBarInsets = computed(() =>
    computeTitleBarInsets(rawTitleBar(), !layout().inlineSidebarVisible),
  );
  const expandedSidebarLeftInset = computed(() =>
    computeTitleBarInsets(rawTitleBar(), false).sidebarLeftInset,
  );
  const inspectorOpen = computed(() => layout().inspectorVisible);

  const threadDetailsVisibilityByContext = signal<Record<string, ThreadDetailsVisibility>>(
    readPersistedThreadDetailsVisibility(storage),
  );
  const measuredChatCanvasSize = signal<{ width: number; height: number } | null>(null);
  let headerProjectScriptActions: ChatHeaderProjectScriptActions | null = null;

  const activeThreadDetailsKey = computed(() => {
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    return envId !== null && tid !== null ? threadDetailsContextKey(envId, tid) : null;
  });

  const activeThreadDetailsVisibility = computed(() =>
    selectThreadDetailsVisibility(threadDetailsVisibilityByContext(), activeThreadDetailsKey()),
  );

  const estimatedChatCanvasWidth = computed(() =>
    estimateChatCanvasWidth({
      viewportWidth: effectiveViewportWidth(),
      sidebarOccupiedWidth: layout().sidebarOccupiedWidth,
      inlineInspectorVisible: layout().inlineInspectorVisible,
      displayedInspectorWidth: layout().displayedInspectorWidth,
    }),
  );

  const chatCanvasWidth = computed(() => {
    if (props.viewportWidthOverride !== undefined) {
      return estimatedChatCanvasWidth();
    }
    return measuredChatCanvasSize()?.width ?? estimatedChatCanvasWidth();
  });

  const chatCanvasHeight = computed(() => {
    const measured = measuredChatCanvasSize()?.height;
    if (measured !== undefined && Number.isFinite(measured) && measured > 0) return measured;
    const winHeight = windowSize().height;
    return Number.isFinite(winHeight) && winHeight > 0 ? Math.max(0, winHeight - 48) : null;
  });

  const threadDetailsLayout = computed(() =>
    resolveThreadDetailsLayout({
      canvasWidth: chatCanvasWidth(),
      canvasHeight: chatCanvasHeight(),
      inlineOpen: activeThreadDetailsVisibility().inlineOpen,
    }),
  );

  const threadDetailsOpen = computed(() =>
    threadDetailsLayout().mode === "inline"
      ? activeThreadDetailsVisibility().inlineOpen
      : activeThreadDetailsVisibility().popoverOpen,
  );

  const toggleThreadDetailsInline = () => {
    const key = activeThreadDetailsKey();
    if (key === null) return;
    const next = toggleThreadDetailsOpen(threadDetailsVisibilityByContext(), key, "inline");
    threadDetailsVisibilityByContext.set(next);
    writePersistedThreadDetailsVisibility(next, storage);
  };

  const setThreadDetailsPopoverOpen = (open: boolean) => {
    const key = activeThreadDetailsKey();
    if (key === null) return;
    threadDetailsVisibilityByContext.set(
      setThreadDetailsOpen(threadDetailsVisibilityByContext(), key, "popover", open),
    );
  };

  // Match T3: when the chat canvas widens into inline mode while a popover is
  // open, seamlessly promote it into the docked inline card.
  effect(() => {
    if (threadDetailsLayout().mode !== "inline") return;
    const key = activeThreadDetailsKey();
    if (key === null) return;
    const current = selectThreadDetailsVisibility(threadDetailsVisibilityByContext(), key);
    if (!current.popoverOpen) return;
    const next = promotePopoverToInline(untracked(threadDetailsVisibilityByContext), key);
    threadDetailsVisibilityByContext.set(next);
    writePersistedThreadDetailsVisibility(next, storage);
  });

  // Match T3: opening the inspector closes a transient details popover; closing
  // the inspector promotes an open popover back to inline.
  let prevInspectorOpen = untracked(inspectorOpen);
  effect(() => {
    const nextInspectorOpen = inspectorOpen();
    if (nextInspectorOpen === prevInspectorOpen) return;
    const wasOpen = prevInspectorOpen;
    prevInspectorOpen = nextInspectorOpen;
    const key = untracked(activeThreadDetailsKey);
    if (key === null) return;
    const currentMap = untracked(threadDetailsVisibilityByContext);
    const nextMap = syncThreadDetailsWithInspectorTransition(
      currentMap,
      key,
      wasOpen,
      nextInspectorOpen,
    );
    if (nextMap !== currentMap) {
      threadDetailsVisibilityByContext.set(nextMap);
      writePersistedThreadDetailsVisibility(nextMap, storage);
    }
  });

  effect(() => {
    if (
      activeMainPage() !== "chat" ||
      layout().chatColumnMaximizedAway ||
      registry.activeThreadId() === null
    ) {
      measuredChatCanvasSize.set(null);
    }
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
  const settingsInitialTarget = signal<SettingsTargetId | undefined>(undefined);
  const settingsOpen = signal(false);
  const settingsInitialSection = signal<string | undefined>(undefined);
  const settingsInitialProjectId = signal<ProjectId | null>(null);
  const openAddProjectCounter = signal(0);
  const requestedFile = signal<{ path: string; line?: number } | null>(null);
  const requestedPreview = signal<ScriptPreviewRequest | null>(null);
  effect(() => {
    const req = requestedPreview();
    if (req && scriptPreviewRequest(registry, req.raw)?.key !== req.key) requestedPreview.set(null);
  });
  const requestedTerminal = signal<string | null>(null);
  const requestedSubagent = signal<{ threadId: ThreadId | null } | null>(null);
  const requestedSideChat = signal<{
    threadId: ThreadId;
    initialDraft?: string;
    initialCitation?: AssistantCitation;
    nonce: number;
  } | null>(null);
  let sideChatRequestNonce = 0;
  const sideChatErrorBanner = signal<string | null>(null);
  const requestedPullRequest = signal<RequestedPullRequest | null>(null);
  const requestedIssue = signal<RequestedIssueTarget | null>(null);
  const requestedChanges = signal<{ nonce: number } | null>(null);
  const requestedSurface = signal<{ kind: "changes" | "files" | "terminal"; nonce: number } | null>(null);
  const createPrRequestNonce = signal(0);
  const requestedItemId = signal<TurnItemId | null>(null);
  let citationActivationCounter = 0;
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
  const requestedCitation = signal<AssistantCitationJumpRequest | null>(null);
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
    requestedCitation.set(null);
  };

  const openSideChatTabInInspector = (input: {
    threadId: ThreadId;
    initialDraft?: string;
    initialCitation?: AssistantCitation;
  }) => {
    sideChatRequestNonce += 1;
    requestedSideChat.set({
      threadId: input.threadId,
      ...(input.initialDraft !== undefined ? { initialDraft: input.initialDraft } : {}),
      ...(input.initialCitation !== undefined ? { initialCitation: input.initialCitation } : {}),
      nonce: sideChatRequestNonce,
    });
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
      registry.selectEnvironmentProjectThread(
        envId,
        parentShell?.projectId ?? targetShell.projectId,
        route.targetThreadId,
      );
      if (route.openSideChatId !== null) {
        openSideChatTabInInspector({ threadId: route.openSideChatId });
        return;
      }
    }
    if (itemId !== undefined && itemId !== null) {
      requestedItemId.set(itemId);
    }
  };

  const jumpToCitationSource = (citation: AssistantCitation) => {
    citationActivationCounter += 1;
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
    requestedCitation.set({ citation, activation: citationActivationCounter });
  };

  effect(() => {
    registry.activeEnvironmentId();
    registry.activeThreadId();
    plainQuote.set(null);
    requestedCitation.set(null);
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
    commandPaletteOpen() || settingsOpen() || pairingOpen() || handoffOpen();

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

  const getCurrentNavTarget = (): NavigationTarget | null => {
    const environmentId = registry.activeEnvironmentId();
    if (environmentId === null) return null;
    return {
      environmentId,
      projectId: registry.activeProjectId(),
      threadId: registry.activeThreadId(),
    };
  };

  const rememberCurrentNavFocus = (element: FocusableElementLike | null = captureDomActiveElement()) => {
    if (isAnyDialogOpen()) return;
    const target = getCurrentNavTarget();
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
      if (remembered?.testId) {
        const rememberedEl = queryDomTestIdElement(remembered.testId);
        if (isElementFocusableOutside(rememberedEl, null)) {
          restoreWorkspaceFocus({
            origin: rememberedEl,
            fallbackTestId: sidebarOpen() ? "toggle-inspector" : "workspace-show-sidebar",
            editor: event.to.threadId !== null ? focusedEditor : null,
          });
          return;
        }
      }

      if (event.to.threadId !== null && (remembered === null || remembered.area === "composer")) {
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
        editor: event.to.threadId !== null ? focusedEditor : null,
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

  const openPairingDialog = () => {
    closeOverlaysForDialog();
    pairingOpen.set(true);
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

  const openGeneralSettings = (target?: SettingsTargetId) => {
    closeOverlaysForDialog();
    settingsInitialTarget.set(target);
    settingsInitialSection.set(target !== undefined ? "general" : undefined);
    settingsInitialProjectId.set(null);
    settingsOpen.set(true);
  };

  const openUpdatesSettings = () => {
    closeOverlaysForDialog();
    settingsInitialTarget.set("desktop-updates");
    settingsInitialSection.set("general");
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

  const createNewThreadFromMenu = async () => {
    const entries = registry.allEnvironmentEntries();
    const activeEnvId = registry.activeEnvironmentId();
    const activeProjId = registry.activeProjectId();
    let target: { environmentId: typeof entries[number]["environmentId"]; projectId: ProjectId } | null = null;
    if (activeEnvId !== null && activeProjId !== null) {
      const entry = entries.find((item) => item.environmentId === activeEnvId);
      if (entry?.store.projects().some((project) => project.id === activeProjId) === true) {
        target = { environmentId: activeEnvId, projectId: activeProjId };
      }
    }
    if (target === null && activeEnvId !== null) {
      const entry = entries.find((item) => item.environmentId === activeEnvId);
      const first = entry?.store.projects()[0];
      if (first !== undefined) {
        target = { environmentId: activeEnvId, projectId: first.id };
      }
    }
    if (target === null) {
      for (const entry of entries) {
        const first = entry.store.projects()[0];
        if (first !== undefined) {
          target = { environmentId: entry.environmentId, projectId: first.id };
          break;
        }
      }
    }
    if (target === null) return;
    const store = registry.getStore(target.environmentId);
    if (store === null) return;
    const threadId = crypto.randomUUID();
    const modelSelection =
      registry.getPreferredModelForProject(target.environmentId, target.projectId) ??
      resolvePiModelSelection(store);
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
        workspaceMode: "shared",
      });
      registry.selectEnvironmentProjectThread(target.environmentId, target.projectId, threadId);
    } catch (error) {
      initError.set(describeError(error));
    }
  };

  const openFileInInspector = (path: string, line?: number) => {
    requestedFile.set({ path, line });
    openInspector();
  };

  const openSubagentInInspector = (childThreadId: ThreadId | null) => {
    requestedSubagent.set({ threadId: childThreadId });
    openInspector();
  };

  const openPullRequestInInspector = (target?: { reference?: string; url?: string }) => {
    requestedPullRequest.update((prev) => ({
      nonce: (prev?.nonce ?? 0) + 1,
      ...(target?.reference ? { reference: target.reference } : {}),
      ...(target?.url ? { url: target.url } : {}),
    }));
    openInspector();
  };

  const openIssueInInspector = (link: ThreadIssueLink) => {
    requestedIssue.update((prev) => ({
      number: link.number,
      host: link.host,
      repository: link.repository,
      url: link.url,
      title: link.title,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    openInspector();
  };

  const openChangesInInspector = () => {
    requestedChanges.update((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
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
      if (activeEnvId !== lastMobileEnvId || activeId !== lastMobileThreadId) requestedTerminal.set(null);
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
        openSettings: () => openGeneralSettings(),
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
        activeMainPage.set("chat");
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
        activeMainPage.set(action.page);
        activeVimMode.activePane.set("timeline");
        return;
      case "openRightPanelTab":
        requestedSurface.update((prev) => ({ kind: action.tab, nonce: (prev?.nonce ?? 0) + 1 }));
        openInspector();
        activeVimMode.activePane.set("right");
        return;
      case "openSettings":
        openGeneralSettings();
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
        if (settingsOpen()) settingsOpen.set(false);
        else openGeneralSettings();
        handled = true;
        break;
      case "sidebar.toggle":
        if (isAnyDialogOpen()) return false;
        setSidebarOpen(!sidebarOpen());
        handled = true;
        break;
      case "view.reopenClosed": {
        if (isAnyDialogOpen() || citationEditorOpen() || requestedView()) return false;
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
        requestedView.set(view);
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

  return (
    <View
      class="relative flex-1 flex-col bg-background text-foreground"
      testID="workspace-root"
    >
      <If when={initError()}>
        {(error) => (
          <Alert
            variant="destructive"
            icon="circle-alert"
            class="shrink-0 rounded-none border-x-0 border-t-0 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5"
          >
            <AlertDescription
              description={`Failed to initialize workspace state: ${error()}`}
              class="text-xs"
            />
          </Alert>
        )}
      </If>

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
                onOpenPairing={openPairingDialog}
                onOpenCommandPalette={openCommandPaletteDialog}
                onOpenSettings={openGeneralSettings}
                onOpenProjectSettings={openProjectSettings}
                activePage={activeMainPage}
                onOpenPage={(page) => {
                  if (page === "needs-you") {
                    needsYouTopicFilter.set(null);
                  }
                  activeMainPage.set(page);
                }}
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
                onOpenSideChat={({ environmentId, parentThreadId, threadId }) => {
                  activeMainPage.set("chat");
                  const parent = findThreadShell(environmentId, parentThreadId);
                  if (parent !== null) {
                    registry.selectEnvironmentProjectThread(environmentId, parent.projectId, parent.id);
                  }
                  openSideChatTabInInspector({ threadId });
                }}
              />
            </If>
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

            <If when={activeMainPage() === "all-topics"}>
              <AllTopicsPage
                registry={registry}
                onOpenTopicOverview={openTopicOverview}
                onOpenTopicNeedsYou={(environmentId, topicId, title) => {
                  needsYouTopicFilter.set({ environmentId, topicId, title });
                  activeMainPage.set("needs-you");
                }}
                onBackToChat={() => activeMainPage.set("chat")}
                titleBarLeftInset={
                  titleBarInsets().headerLeftInset > 0
                    ? titleBarInsets().headerLeftInset + (!sidebarOpen() ? 36 : 0)
                    : !sidebarOpen()
                      ? 44
                      : 0
                }
                titleBarRightInset={titleBarInsets().headerRightInset}
              />
            </If>

            <If when={activeMainPage() === "needs-you"}>
              <NeedsYouPage
                registry={registry}
                topicFilter={needsYouTopicFilter()}
                onClearTopicFilter={() => needsYouTopicFilter.set(null)}
                onOpenAttentionItem={openAttentionItemInChat}
                onBackToChat={() => activeMainPage.set("chat")}
                titleBarLeftInset={
                  titleBarInsets().headerLeftInset > 0
                    ? titleBarInsets().headerLeftInset + (!sidebarOpen() ? 36 : 0)
                    : !sidebarOpen()
                      ? 44
                      : 0
                }
                titleBarRightInset={titleBarInsets().headerRightInset}
              />
            </If>

            <If when={activeMainPage() === "pull-requests"}>
              <PullRequestsPage
                registry={registry}
                titleBarLeftInset={
                  titleBarInsets().headerLeftInset > 0
                    ? titleBarInsets().headerLeftInset + (!sidebarOpen() ? 36 : 0)
                    : !sidebarOpen()
                      ? 44
                      : 0
                }
                titleBarRightInset={titleBarInsets().headerRightInset}
                onOpenThread={(envId, projId, tid) => {
                  registry.selectEnvironmentProjectThread(envId, projId, tid);
                  activeMainPage.set("chat");
                }}
              />
            </If>

            <If when={activeMainPage() === "issues"}>
              <IssuesPage
                registry={registry}
                titleBarLeftInset={
                  titleBarInsets().headerLeftInset > 0
                    ? titleBarInsets().headerLeftInset + (!sidebarOpen() ? 36 : 0)
                    : !sidebarOpen()
                      ? 44
                      : 0
                }
                titleBarRightInset={titleBarInsets().headerRightInset}
                onOpenThread={(envId, projId, tid) => {
                  registry.selectEnvironmentProjectThread(envId, projId, tid);
                  activeMainPage.set("chat");
                }}
              />
            </If>

            <If when={activeMainPage() === "chat"}>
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
              onOpenTerminal={id => { requestedPreview.set(null); requestedTerminal.set(id); openInspector(); }}
              onOpenScriptPreview={req => { requestedTerminal.set(null); requestedPreview.set(req); openInspector(); }}
              titleBarLeftInset={
                titleBarInsets().headerLeftInset > 0
                  ? titleBarInsets().headerLeftInset + (!sidebarOpen() ? 36 : 0)
                  : 0
              }
              titleBarRightInset={titleBarInsets().headerRightInset}
              titleBarLeadingOffset={
                !sidebarOpen() && titleBarInsets().headerLeftInset > 0 ? 24 : 0
              }
              topicViewMode={topicViewMode}
              onChangeTopicViewMode={(mode) => topicViewMode.set(mode)}
            />

            <If when={updater.bannerVisible()}>
              <Alert
                icon="download"
                testID="workspace-update-banner"
                class="shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-border/70 bg-primary/8 px-3 py-1"
              >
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
                    <ShadcnButton
                      size="xs"
                      variant="default"
                      label="Download"
                      onPress={() => void updater.downloadUpdate()}
                      testID="workspace-update-banner-download"
                      class="h-6 px-2 text-xs"
                    />
                  </If>
                  <If when={updater.state().status === "ready"}>
                    <ShadcnButton
                      size="xs"
                      variant="default"
                      label="Restart to Update"
                      onPress={() => void updater.installAndRestart()}
                      testID="workspace-update-banner-restart"
                      class="h-6 px-2 text-xs"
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
                  class="shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-border bg-muted/60 px-3 py-1"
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
                onOpenWorkerThread={(tid) => {
                  const info = activeTopicInfo();
                  if (info !== null) {
                    const worker = registry
                      .getStore(info.environmentId)
                      ?.threads()
                      .find((t) => t.id === tid);
                    if (worker !== undefined) {
                      registry.selectEnvironmentProjectThread(
                        info.environmentId,
                        worker.projectId,
                        tid,
                      );
                      topicViewMode.set("chat");
                      return;
                    }
                  }
                  openSubagentInInspector(tid);
                }}
                onBackToChat={() => {
                  const info = activeTopicInfo();
                  if (info !== null) {
                    registry.selectEnvironmentProjectThread(
                      info.environmentId,
                      info.topic.scratchProjectId,
                      info.topic.leadThreadId,
                    );
                  }
                  topicViewMode.set("chat");
                }}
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
                      icon="circle-alert"
                      testID="workspace-side-chat-error"
                      class="shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-destructive/30 bg-destructive/10 px-3 py-1"
                    >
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
                    requestedItemId={requestedItemId()}
                    onClearRequestedItem={() => requestedItemId.set(null)}
                    requestedCitation={requestedCitation()}
                    onClearRequestedCitation={() => requestedCitation.set(null)}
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
                    anchoredAttentionKey={anchoredAttentionKey}
                    onSelectAttentionItem={(entry) => openAttentionItemInChat(entry, entry.key)}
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
                onOpenPairing={openPairingDialog}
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
              <RightPanel
                registry={registry}
                panelMode="inline"
                onClose={() => closeInspector(true)}
                maximized={layout().effectiveInspectorMaximized}
                onToggleMaximize={() => inspectorMaximized.update((m) => !m)}
                onResetWidth={resetRightPanelWidth}
                requestedFilePath={requestedFile()?.path}
                requestedFileLine={requestedFile()?.line}
                onClearRequestedFile={() => requestedFile.set(null)}
                requestedPreview={requestedPreview()}
                onPreviewOpened={() => requestedPreview.set(null)}
                requestedTerminalId={requestedTerminal()}
                onTerminalOpened={() => requestedTerminal.set(null)}
                requestedSubagent={requestedSubagent()}
                onClearRequestedSubagent={() => requestedSubagent.set(null)}
                requestedSideChat={requestedSideChat()}
                onClearRequestedSideChat={() => requestedSideChat.set(null)}
                onAddSideChat={() => void sideChatController.open()}
                sideChatAvailable={sideChatAvailable()}
                sideChatDisabledReason={sideChatDisabledReason()}
                onAddSideChatToParent={handleAddSideChatToParent}
                requestedPullRequest={requestedPullRequest()}
                onClearRequestedPullRequest={() => requestedPullRequest.set(null)}
                requestedIssue={requestedIssue()}
                onClearRequestedIssue={() => requestedIssue.set(null)}
                requestedChanges={requestedChanges()}
                onClearRequestedChanges={() => requestedChanges.set(null)}
                requestedSurface={requestedSurface()}
                onClearRequestedSurface={() => requestedSurface.set(null)}
                onTerminalFocusChange={(focused) => terminalFocused.set(focused)}
                onCreatePullRequest={requestCreatePullRequest}
                onOpenFile={openFileInInspector}
                onOpenTopicOverview={() => topicViewMode.set("overview")}
                onAttachTerminalContext={attachTerminalContext}
                storage={storage}
                closedViews={closedViews}
                requestedView={requestedView()}
                onViewRestored={() => requestedView.set(null)}
                sessionCache={panelSessionCache}
              />
            </If>
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>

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
              onOpenPairing={openPairingDialog}
              onOpenCommandPalette={openCommandPaletteDialog}
              onOpenSettings={openGeneralSettings}
              onOpenProjectSettings={openProjectSettings}
              activePage={activeMainPage}
              onOpenPage={(page) => {
                if (page === "needs-you") {
                  needsYouTopicFilter.set(null);
                }
                activeMainPage.set(page);
                closeMobileSidebar(false);
              }}
              onOpenTopicOverview={(environmentId, topicId) => {
                openTopicOverview(environmentId, topicId);
                closeMobileSidebar(false);
              }}
              onOpenAttentionItem={(entry, anchorKey) => {
                openAttentionItemInChat(entry, anchorKey);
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
              onOpenSideChat={({ environmentId, parentThreadId, threadId }) => {
                activeMainPage.set("chat");
                closeMobileSidebar(false);
                const parent = findThreadShell(environmentId, parentThreadId);
                if (parent !== null) {
                  registry.selectEnvironmentProjectThread(environmentId, parent.projectId, parent.id);
                }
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

      <If when={layout().overlayInspectorVisible}>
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
            <RightPanel
              registry={registry}
              panelMode="overlay"
              autoFocusOnMount
              onClose={() => closeInspectorOverlay(true)}
              maximized={layout().effectiveInspectorMaximized}
              onToggleMaximize={() => inspectorMaximized.update((m) => !m)}
              onResetWidth={resetRightPanelWidth}
              requestedFilePath={requestedFile()?.path}
              requestedFileLine={requestedFile()?.line}
              onClearRequestedFile={() => requestedFile.set(null)}
              requestedPreview={requestedPreview()}
              onPreviewOpened={() => requestedPreview.set(null)}
              requestedTerminalId={requestedTerminal()}
              onTerminalOpened={() => requestedTerminal.set(null)}
              requestedSubagent={requestedSubagent()}
              onClearRequestedSubagent={() => requestedSubagent.set(null)}
              requestedSideChat={requestedSideChat()}
              onClearRequestedSideChat={() => requestedSideChat.set(null)}
              onAddSideChat={() => void sideChatController.open()}
              sideChatAvailable={sideChatAvailable()}
              sideChatDisabledReason={sideChatDisabledReason()}
              onAddSideChatToParent={handleAddSideChatToParent}
              requestedPullRequest={requestedPullRequest()}
              onClearRequestedPullRequest={() => requestedPullRequest.set(null)}
              requestedIssue={requestedIssue()}
              onClearRequestedIssue={() => requestedIssue.set(null)}
              requestedChanges={requestedChanges()}
              onClearRequestedChanges={() => requestedChanges.set(null)}
              requestedSurface={requestedSurface()}
              onClearRequestedSurface={() => requestedSurface.set(null)}
              onTerminalFocusChange={(focused) => terminalFocused.set(focused)}
              onCreatePullRequest={requestCreatePullRequest}
              onOpenFile={openFileInInspector}
              onOpenTopicOverview={() => topicViewMode.set("overview")}
              onAttachTerminalContext={attachTerminalContext}
              storage={storage}
              closedViews={closedViews}
              requestedView={requestedView()}
              onViewRestored={() => requestedView.set(null)}
              sessionCache={panelSessionCache}
            />
          </View>
        </View>
      </If>

      <If when={pairingOpen()}>
        <PairingDialog
          registry={registry}
          open={pairingOpen()}
          onOpenChange={(open) => pairingOpen.set(open)}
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
          onOpenPairing={openPairingDialog}
          onToggleInspector={toggleInspector}
          onOpenSettings={openGeneralSettings}
          onOpenPage={(page) => activeMainPage.set(page)}
          onOpenAddProject={openAddProject}
          onCreateScratchProject={createScratchProject}
          onSelectSearchHit={(envId, projectId, threadId, itemId) => {
            activeMainPage.set("chat");
            const targetShell = findThreadShell(envId, threadId);
            if (targetShell !== null && targetShell.sideChat === true && targetShell.lineage.parentThreadId) {
              openThreadWithSideChatRoute(envId, threadId, itemId);
              return;
            }
            registry.selectEnvironmentProjectThread(envId, projectId, threadId);
            requestedItemId.set(itemId);
          }}
        />
      </If>
      <If when={settingsOpen()}>
        <SettingsDialog
          notifications={notifications}
          initialTarget={settingsInitialTarget()}
          keybindings={activeKeybindings}
          vimMode={activeVimMode}
          registry={registry}
          localBackendManager={props.localBackendManager}
          updater={updater}
          open={settingsOpen()}
          initialSection={settingsInitialSection()}
          initialProjectId={settingsInitialProjectId()}
          onOpenAddProject={openAddProject}
          onOpenChange={(open) => {
            settingsOpen.set(open);
            if (!open) {
              settingsInitialTarget.set(undefined);
              settingsInitialSection.set(undefined);
              settingsInitialProjectId.set(null);
            }
          }}
          onOpenPairing={() => {
            settingsOpen.set(false);
            openPairingDialog();
          }}
        />
      </If>
      <VimModeOverlay vimMode={activeVimMode} />
    </View>
  );
}

interface WorkspaceEmptyProps {
  registry: ClientRegistry;
  onOpenPairing: () => void;
}

function WorkspaceEmpty(props: WorkspaceEmptyProps) {
  const environments = computed(() => props.registry.environments());
  const store = computed(() => props.registry.activeStore());
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const shellHydrated = computed(() => store()?.shellHydrated() ?? false);
  const isLoadingWorkspace = computed(() => connectionState() === "connected" && !shellHydrated());
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);
  const activeProjectTitle = computed(() => {
    const projectId = props.registry.activeProjectId();
    if (projectId === null) return null;
    return projects().find((project) => project.id === projectId)?.title ?? null;
  });

  return (
    <View class="flex-1 min-h-0 items-center justify-center bg-background p-8">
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
            <EmptyMedia variant="icon" icon="folder" />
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
                    ? "Add a project in the sidebar with its title and workspace path, then start a thread."
                    : "The workspace will load projects and threads once the environment connects."
              }
            />
          </EmptyHeader>
          <EmptyContent class="items-center gap-2">
            <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
            <UiButton
              variant="secondary"
              size="sm"
              label="Environments"
              onPress={props.onOpenPairing}
            />
          </EmptyContent>
        </If>

        <If when={projects().length > 0}>
          <EmptyHeader>
            <EmptyMedia variant="icon" icon="message-square" />
            <EmptyTitle
              title={
                activeProjectTitle() !== null
                  ? `Select a thread in ${activeProjectTitle()}`
                  : "Select a thread"
              }
            />
            <EmptyDescription description="Choose a thread from the sidebar, or start a fresh conversation from any project." />
          </EmptyHeader>
        </If>
      </Empty>
    </View>
  );
}
