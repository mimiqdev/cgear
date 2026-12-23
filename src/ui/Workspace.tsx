import { type Accessor, type InputRef, cleanup, computed, effect, keymap, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup } from "nsh/base";

import type { ProjectId, ThreadId, TurnItemId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { clientRegistry } from "../runtime";
import { MainSubagentStatus } from "./SubagentsTab";
import { ApprovalBar } from "./ApprovalBar";
import { clearComposerCache } from "./composerDraftState";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader } from "./ChatHeader";
import { CommandPalette } from "./CommandPalette";
import { HandoffDialog } from "./HandoffDialog";
import { connectionMeta, describeError } from "./logic";
import { PairingDialog } from "./PairingDialog";
import { RightPanel } from "./RightPanel";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { PendingAssistantCitationBar } from "./AssistantCitation";
import {
  assistantCitationContextKey,
  assistantCitationToPendingQuote,
  pruneCitationsForEnvironment,
  resolveAssistantCitationSourceStatus,
  withAssistantCitationComment,
  type AssistantCitation,
  type AssistantCitationJumpRequest,
} from "./assistantCitations";
import { Timeline, type QuotedSnippet } from "./Timeline";
import { UiIconButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";

import {
  captureDomActiveElement,
  clampRightPanelWidth,
  clampSidebarWidth,
  clearRightPanelWidth,
  clearSidebarWidth,
  computeWorkspaceLayout,
  createRightPanelSessionCache,
  observePrefersReducedMotion,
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
  /** Optional storage override (used by isolated tests). */
  storage?: WebStorageLike;
  /** Optional reactive viewport width override (used by headless resize tests). */
  viewportWidthOverride?: Accessor<number | null>;
}



export function Workspace(props: WorkspaceProps) {
  const registry = props.registry ?? clientRegistry;
  const storage = props.storage;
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
  const inspectorOpen = computed(() => layout().inspectorVisible);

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
  let focusedEditor: InputRef | null = null;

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
        if (overlayInspectorOpen()) overlayInspectorOpen.set(false);
        sidebarFocusOrigin = captureDomActiveElement();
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
      const hadFocus = sidebarFocusWithin;
      desktopSidebarOpen.set(false);
      writeSidebarOpen(false, storage);
      if (hadFocus) restoreFromSidebar(true);
    }
  };

  const openInspector = () => {
    if (layout().inspectorMode === "overlay") {
      if (mobileSidebarOpen()) mobileSidebarOpen.set(false);
      if (!overlayInspectorOpen()) {
        inspectorFocusOrigin = captureDomActiveElement();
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
  const settingsOpen = signal(false);
  const settingsInitialSection = signal<string | undefined>(undefined);
  const settingsInitialProjectId = signal<ProjectId | null>(null);
  const openAddProjectCounter = signal(0);
  const requestedFilePath = signal<string | null>(null);
  const requestedSubagentId = signal<ThreadId | null>(null);
  const requestedItemId = signal<TurnItemId | null>(null);
  let citationActivationCounter = 0;
  const citationsByContext = signal<Record<string, AssistantCitation>>({});
  const plainQuote = signal<QuotedSnippet | null>(null);
  const requestedCitation = signal<AssistantCitationJumpRequest | null>(null);
  const citationEditorOpen = signal(false);

  const activeCitationContext = computed(() =>
    assistantCitationContextKey(registry.activeEnvironmentId(), registry.activeThreadId()),
  );
  const activeCitation = computed<AssistantCitation | null>(() => {
    const key = activeCitationContext();
    if (key === null) return null;
    return citationsByContext()[key] ?? null;
  });
  const pendingQuote = computed<(QuotedSnippet & { onConsumed?: () => void }) | null>(() => {
    const citation = activeCitation();
    const key = activeCitationContext();
    if (citation !== null && key !== null) return {
      ...assistantCitationToPendingQuote(citation),
      onConsumed: () => {
        // A late receipt can consume only the exact revision that was sent.
        if (citationsByContext()[key] !== citation) return;
        if (activeCitationContext() === key) return clearActiveQuote();
        citationsByContext.update(prev => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      },
    };
    return plainQuote();
  });
  const activeCitationSourceStatus = computed(() => {
    const citation = activeCitation();
    if (citation === null) return "missing" as const;
    const store = registry.activeStore();
    const detail = store?.getThreadDetail(citation.threadId) ?? null;
    return resolveAssistantCitationSourceStatus(
      citation,
      detail?.items ?? [],
      detail?.hasEarlierItems === true,
    );
  });

  const setActiveCitation = (citation: AssistantCitation) => {
    const key = assistantCitationContextKey(citation.environmentId, citation.threadId);
    if (key === null) return;
    if (key === activeCitationContext()) {
      plainQuote.set(null);
    }
    citationsByContext.update((prev) => ({ ...prev, [key]: citation }));
  };

  const clearActiveQuote = () => {
    const key = activeCitationContext();
    if (key !== null && key in citationsByContext()) {
      citationsByContext.update((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
    plainQuote.set(null);
    requestedCitation.set(null);
    citationEditorOpen.set(false);
  };

  const updateActiveCitationComment = (comment: string) => {
    const key = activeCitationContext();
    const current = activeCitation();
    if (key === null || current === null) return;
    const updated = withAssistantCitationComment(current, comment);
    citationsByContext.update((prev) => ({ ...prev, [key]: updated }));
  };

  const jumpToCitationSource = (citation: AssistantCitation) => {
    citationActivationCounter += 1;
    requestedCitation.set({ citation, activation: citationActivationCounter });
  };

  const writeCitationToClipboard = (text: string): Promise<unknown> | null => {
    const nav = (globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<unknown> } } }).navigator;
    const clipboard = nav?.clipboard;
    const writeText = clipboard?.writeText;
    if (clipboard === undefined || typeof writeText !== "function") return null;
    try {
      return Promise.resolve(writeText.call(clipboard, text));
    } catch {
      return null;
    }
  };

  effect(() => {
    registry.activeEnvironmentId();
    registry.activeThreadId();
    plainQuote.set(null);
    requestedCitation.set(null);
    citationEditorOpen.set(false);
  });
  let previousEnvironments = new Set<string>();
  effect(() => {
    const current = new Set(registry.environments().map(entry => entry.environmentId));
    for (const id of previousEnvironments) {
      if (!current.has(id)) {
        clearComposerCache(registry, id);
        citationsByContext.update((prev) => pruneCitationsForEnvironment(prev, id));
      }
    }
    previousEnvironments = current;
  });
  const initError = signal<string | null>(null);

  const openAddProject = () => {
    openAddProjectCounter.update((value) => value + 1);
  };

  const openProjectSettings = (projectId: ProjectId) => {
    settingsInitialSection.set("projects");
    settingsInitialProjectId.set(projectId);
    settingsOpen.set(true);
  };

  const openGeneralSettings = () => {
    settingsInitialSection.set(undefined);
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

  const openFileInInspector = (path: string) => {
    requestedFilePath.set(path);
    openInspector();
  };

  const openSubagentInInspector = (childThreadId: ThreadId) => {
    requestedSubagentId.set(childThreadId);
    openInspector();
  };

  let lastCompact = layout().compact;
  let lastMobileThreadId = registry.activeThreadId();
  effect(() => {
    const activeId = registry.activeThreadId();
    const isCompact = compact();
    if (activeId !== lastMobileThreadId || isCompact !== lastCompact) {
      const compactChanged = isCompact !== lastCompact;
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

  effect(() => {
    void registry.init().catch((error) => initError.set(describeError(error)));
  });

  // NSH can consume Escape before the browser's window listener runs.
  effect(() => {
    const action = resolveEscapeOverlayAction({
      mobileSidebarVisible: layout().mobileSidebarVisible,
      overlayInspectorVisible: layout().overlayInspectorVisible,
      dialogOpen: commandPaletteOpen() || settingsOpen() || pairingOpen() || handoffOpen(),
      citationEditorOpen: citationEditorOpen(),
    });
    if (action === "close-mobile-sidebar" || action === "close-inspector-overlay") {
      return keymap.bind("escape", () => {
        if (action === "close-mobile-sidebar") closeMobileSidebar(true);
        else closeInspectorOverlay(true);
      }, { when: "notEditing" });
    }
  });

  // Global keyboard shortcuts when running in web/browser hosts.
  const win = globalThis as unknown as {
    addEventListener?: (type: string, fn: (event: unknown) => void) => void;
    removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
  };
  if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
    const onKeyDown = (raw: unknown) => {
      const event = raw as {
        key?: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        defaultPrevented?: boolean;
        preventDefault?: () => void;
      };
      const mod = Boolean(event.metaKey || event.ctrlKey);
      const key = (event.key ?? "").toLowerCase();
      if (mod && key === "k") {
        event.preventDefault?.();
        commandPaletteOpen.update((open) => !open);
        return;
      }
      if (mod && key === ",") {
        event.preventDefault?.();
        settingsOpen.update((open) => !open);
        return;
      }
      if (mod && key === "b") {
        event.preventDefault?.();
        setSidebarOpen(!sidebarOpen());
        return;
      }
      if (key === "escape") {
        if (event.defaultPrevented) return;
        const action = resolveEscapeOverlayAction({
          mobileSidebarVisible: layout().mobileSidebarVisible,
          overlayInspectorVisible: layout().overlayInspectorVisible,
          dialogOpen: commandPaletteOpen() || settingsOpen() || pairingOpen() || handoffOpen(),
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
          <View class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2">
            <Text class="text-xs text-red-700 dark:text-red-300">
              {`Failed to initialize workspace state: ${error()}`}
            </Text>
          </View>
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
            }}
            onFocusOut={() => {
              sidebarFocusWithin = false;
            }}
            class="h-full w-full"
            testID="workspace-sidebar-panel"
          >
            <If when={!compact()}>
              <Sidebar
                registry={registry}
                onOpenPairing={() => pairingOpen.set(true)}
                onOpenCommandPalette={() => commandPaletteOpen.set(true)}
                onOpenSettings={openGeneralSettings}
                onOpenProjectSettings={openProjectSettings}
                openAddProjectSignal={openAddProjectCounter}
                onCollapseSidebar={() => setSidebarOpen(false)}
                onResetSidebarWidth={resetSidebarWidth}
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
          >
            <If when={!sidebarOpen()}>
              <View class="absolute left-3 top-2.5 z-20 rounded-md bg-background/90">
                <UiIconButton
                  icon="panelLeft"
                  size="sm"
                  accessibilityLabel="Show sidebar"
                  onPress={() => setSidebarOpen(true)}
                  testID="workspace-show-sidebar"
                />
              </View>
            </If>

            <ChatHeader
              registry={registry}
              inspectorOpen={inspectorOpen()}
              onToggleInspector={toggleInspector}
              onOpenHandoff={() => handoffOpen.set(true)}
              onOpenCommandPalette={() => commandPaletteOpen.set(true)}
              onOpenTerminal={openInspector}
            />

            <If when={!registry.initialized()}>
              <View class="flex-1 items-center justify-center p-8">
                <Text class="text-sm text-muted-foreground">Starting workspace…</Text>
              </View>
            </If>

            <If when={registry.initialized() && activeThread() !== null}>
              <Timeline
                registry={registry}
                onOpenFile={openFileInInspector}
                onOpenSubagent={openSubagentInInspector}
                focusedEditor={() => focusedEditor}
                onQuoteText={(quote) => {
                  const key = activeCitationContext();
                  if (key !== null && key in citationsByContext()) {
                    citationsByContext.update((prev) => {
                      const next = { ...prev };
                      delete next[key];
                      return next;
                    });
                  }
                  citationEditorOpen.set(false);
                  plainQuote.set(quote);
                }}
                citationEditorOpen={citationEditorOpen()}
                onQuoteCitation={setActiveCitation}
                requestedItemId={requestedItemId()}
                onClearRequestedItem={() => requestedItemId.set(null)}
                requestedCitation={requestedCitation()}
                onClearRequestedCitation={() => requestedCitation.set(null)}
              />
              <If when={activeThread()?.lineage.relationshipToParent === "subagent"}>
                <MainSubagentStatus registry={registry} />
              </If>
              <ApprovalBar registry={registry} />
              <If when={activeCitation()}>
                {(citation) => (
                  <PendingAssistantCitationBar
                    citation={citation()}
                    sourceStatus={activeCitationSourceStatus()}
                    editorOpen={citationEditorOpen()}
                    onEditorOpenChange={(open) => citationEditorOpen.set(open)}
                    onJumpToSource={jumpToCitationSource}
                    onSaveComment={updateActiveCitationComment}
                    onCopyCitation={writeCitationToClipboard}
                    onRemove={clearActiveQuote}
                    onRestoreFocus={() => focusedEditor?.focus()}
                  />
                )}
              </If>
              <ChatComposer
                registry={registry}
                onEditorFocus={(editor) => { focusedEditor = editor; }}
                pendingQuote={pendingQuote()}
                onClearQuote={clearActiveQuote}
              />
            </If>

            <If when={registry.initialized() && activeThread() === null}>
              <WorkspaceEmpty
                registry={registry}
                onOpenPairing={() => pairingOpen.set(true)}
              />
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
            }}
            onFocusOut={() => {
              inspectorFocusWithin = false;
            }}
            class="h-full w-full"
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
                requestedFilePath={requestedFilePath()}
                onClearRequestedFile={() => requestedFilePath.set(null)}
                requestedSubagentId={requestedSubagentId()}
                onClearRequestedSubagent={() => requestedSubagentId.set(null)}
                onOpenFile={openFileInInspector}
                storage={storage}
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
              sidebarFocusWithin = false;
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
              registry={registry}
              onOpenPairing={() => pairingOpen.set(true)}
              onOpenCommandPalette={() => commandPaletteOpen.set(true)}
              onOpenSettings={openGeneralSettings}
              onOpenProjectSettings={openProjectSettings}
              openAddProjectSignal={openAddProjectCounter}
              onCollapseSidebar={() => closeMobileSidebar(true)}
              onResetSidebarWidth={resetSidebarWidth}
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
              inspectorFocusWithin = false;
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
              requestedFilePath={requestedFilePath()}
              onClearRequestedFile={() => requestedFilePath.set(null)}
              requestedSubagentId={requestedSubagentId()}
              onClearRequestedSubagent={() => requestedSubagentId.set(null)}
              onOpenFile={openFileInInspector}
              storage={storage}
              sessionCache={panelSessionCache}
            />
          </View>
        </View>
      </If>

      <PairingDialog
        registry={registry}
        open={pairingOpen()}
        onOpenChange={(open) => pairingOpen.set(open)}
      />
      <HandoffDialog
        registry={registry}
        open={handoffOpen()}
        onOpenChange={(open) => handoffOpen.set(open)}
      />
      <CommandPalette
        registry={registry}
        open={commandPaletteOpen()}
        onOpenChange={(open) => commandPaletteOpen.set(open)}
        onOpenPairing={() => pairingOpen.set(true)}
        onToggleInspector={toggleInspector}
        onOpenSettings={openGeneralSettings}
        onOpenAddProject={openAddProject}
        onCreateScratchProject={createScratchProject}
        onSelectSearchHit={(envId, projectId, threadId, itemId) => {
          registry.selectEnvironmentProjectThread(envId, projectId, threadId);
          requestedItemId.set(itemId);
        }}
      />
      <SettingsDialog
        registry={registry}
        open={settingsOpen()}
        initialSection={settingsInitialSection()}
        initialProjectId={settingsInitialProjectId()}
        onOpenAddProject={openAddProject}
        onOpenChange={(open) => {
          settingsOpen.set(open);
          if (!open) {
            settingsInitialSection.set(undefined);
            settingsInitialProjectId.set(null);
          }
        }}
        onOpenPairing={() => {
          settingsOpen.set(false);
          pairingOpen.set(true);
        }}
      />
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
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);
  const activeProjectTitle = computed(() => {
    const projectId = props.registry.activeProjectId();
    if (projectId === null) return null;
    return projects().find((project) => project.id === projectId)?.title ?? null;
  });

  return (
    <View class="flex-1 min-h-0 items-center justify-center bg-background p-8">
      <View class="w-full max-w-sm items-center gap-3 px-6 py-8">
        <If when={environments().length === 0}>
          <Text class="text-base font-medium tracking-tight text-foreground">
            Pair an cgear-server
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            Connect to a server by direct IP and one-time invite code. For this machine, loopback
            127.0.0.1:7319 works out of the box.
          </Text>
          <View class="pt-1">
            <UiButton
              variant="primary"
              size="md"
              label="Pair server"
              onPress={props.onOpenPairing}
              testID="empty-pair-server"
            />
          </View>
        </If>

        <If when={environments().length > 0 && projects().length === 0}>
          <Text class="text-base font-medium tracking-tight text-foreground">
            {connectionState() === "connected" ? "No projects yet" : "Waiting for server…"}
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            {connectionState() === "connected"
              ? "Add a project in the sidebar with its title and workspace path, then start a thread."
              : "The workspace will load projects and threads once the environment connects."}
          </Text>
          <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
          <View class="pt-1">
            <UiButton
              variant="secondary"
              size="md"
              label="Environments"
              onPress={props.onOpenPairing}
            />
          </View>
        </If>

        <If when={projects().length > 0}>
          <Text class="text-base font-medium tracking-tight text-foreground">
            {activeProjectTitle() !== null
              ? `Select a thread in ${activeProjectTitle()}`
              : "Select a thread"}
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            Choose a thread from the sidebar, or start a fresh conversation from any project.
          </Text>
        </If>
      </View>
    </View>
  );
}
