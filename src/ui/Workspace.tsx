import { type InputRef, cleanup, computed, effect, signal, Text, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";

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

export interface WorkspaceProps {
  registry?: ClientRegistry;
}

const RIGHT_PANEL_WIDTH_STORAGE_KEY = "cgear.ui.rightPanelWidth";
const RIGHT_PANEL_DEFAULT_WIDTH = 540;
const RIGHT_PANEL_MIN_WIDTH = 360;
const RIGHT_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
const RIGHT_PANEL_FALLBACK_MAX_WIDTH = 1008;
const SIDEBAR_WIDTH_STORAGE_KEY = "cgear.ui.sidebarWidth";
const SIDEBAR_DEFAULT_WIDTH = 280;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function resolveWebStorage(): WebStorageLike | undefined {
  try {
    const storage = (globalThis as { localStorage?: WebStorageLike | null }).localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function"
    ) {
      return storage;
    }
  } catch {
    // Storage may be unavailable or blocked in restricted contexts.
  }
  return undefined;
}

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function readInitialSidebarWidth(): number {
  const storage = resolveWebStorage();
  if (storage === undefined) return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function writeSidebarWidth(width: number): void {
  const storage = resolveWebStorage();
  if (storage === undefined) return;
  try {
    storage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

function clearSidebarWidth(): void {
  const storage = resolveWebStorage();
  if (storage === undefined || typeof storage.removeItem !== "function") return;
  try {
    storage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function clampRightPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return RIGHT_PANEL_DEFAULT_WIDTH;
  return Math.max(RIGHT_PANEL_MIN_WIDTH, Math.round(width));
}

function readInitialRightPanelWidth(): number {
  const storage = resolveWebStorage();
  if (storage === undefined) return RIGHT_PANEL_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return RIGHT_PANEL_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampRightPanelWidth(parsed) : RIGHT_PANEL_DEFAULT_WIDTH;
  } catch {
    return RIGHT_PANEL_DEFAULT_WIDTH;
  }
}

function writeRightPanelWidth(width: number): void {
  const storage = resolveWebStorage();
  if (storage === undefined) return;
  try {
    storage.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, String(clampRightPanelWidth(width)));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

function readWindowInnerWidth(): number | null {
  const maybeWindow = (globalThis as { window?: { innerWidth?: unknown } }).window;
  if (
    maybeWindow !== undefined &&
    typeof maybeWindow.innerWidth === "number" &&
    Number.isFinite(maybeWindow.innerWidth) &&
    maybeWindow.innerWidth > 0
  ) {
    return maybeWindow.innerWidth;
  }
  return null;
}

const INSPECTOR_NARROW_BREAKPOINT = 1000;
const SIDEBAR_NARROW_BREAKPOINT = 768;

export function Workspace(props: WorkspaceProps) {
  const registry = props.registry ?? clientRegistry;
  const sidebarWidth = signal(readInitialSidebarWidth());
  const desktopSidebarOpen = signal(true);
  const mobileSidebarOpen = signal(false);
  const compact = computed(() => windowSize().width < SIDEBAR_NARROW_BREAKPOINT);
  const sidebarOpen = computed(() => compact() ? mobileSidebarOpen() : desktopSidebarOpen());
  const setSidebarOpen = (open: boolean) => {
    if (compact()) mobileSidebarOpen.set(open);
    else desktopSidebarOpen.set(open);
  };
  const resetSidebarWidth = () => {
    clearSidebarWidth();
    sidebarWidth.set(SIDEBAR_DEFAULT_WIDTH);
  };
  const inspectorWidth = signal(readInitialRightPanelWidth());
  const inspectorFits = () => windowSize().width >= Math.max(
    INSPECTOR_NARROW_BREAKPOINT,
    (sidebarOpen() ? sidebarWidth() : 0) + inspectorWidth() + SIBLING_COLUMN_MIN_WIDTH,
  );
  const inspectorOpen = signal(inspectorFits());
  const inspectorMaximized = signal(false);
  const viewportWidth = signal<number | null>(readWindowInnerWidth());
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
      viewportWidth.set(readWindowInnerWidth());
    };
    browserWindow.addEventListener("resize", onResize);
    cleanup(() => browserWindow.removeEventListener?.("resize", onResize));
  }
  const rightPanelMaxWidth = computed(() => {
    const vw = viewportWidth();
    if (vw === null) return RIGHT_PANEL_FALLBACK_MAX_WIDTH;
    const occupiedSidebar = sidebarOpen() ? sidebarWidth() : 0;
    return Math.max(
      RIGHT_PANEL_MIN_WIDTH,
      Math.min(
        Math.floor(vw * RIGHT_PANEL_MAX_WIDTH_FRACTION),
        vw - occupiedSidebar - SIBLING_COLUMN_MIN_WIDTH,
      ),
    );
  });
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
  let focusedEditor: InputRef | null = null;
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
    inspectorOpen.set(true);
  };

  const openSubagentInInspector = (childThreadId: ThreadId) => {
    requestedSubagentId.set(childThreadId);
    inspectorOpen.set(true);
  };

  effect(() => {
    registry.activeThreadId();
    compact();
    mobileSidebarOpen.set(false);
  });

  let lastNarrow = !inspectorFits();
  effect(() => {
    const narrow = !inspectorFits();
    if (narrow && !lastNarrow) inspectorOpen.set(false);
    lastNarrow = narrow;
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
      if (
        key === "escape" &&
        !commandPaletteOpen() &&
        !settingsOpen() &&
        !pairingOpen() &&
        !handoffOpen() &&
        !citationEditorOpen()
      ) {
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
    <View class="flex-1 flex-col bg-background text-foreground">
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
          visible={sidebarOpen()}
          onResize={({ size }) => {
            const clamped = clampSidebarWidth(size);
            writeSidebarWidth(clamped);
          }}
          class="h-full"
        >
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
        </ResizablePanel>

        <ResizablePanel
          class="h-full min-w-0"
          visible={!(inspectorOpen() && inspectorMaximized())}
        >
          <View class="relative h-full flex-1 flex-col min-w-0 bg-background">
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
              onToggleInspector={() => inspectorOpen.update((open) => !open)}
              onOpenHandoff={() => handoffOpen.set(true)}
              onOpenCommandPalette={() => commandPaletteOpen.set(true)}
              onOpenTerminal={() => inspectorOpen.set(true)}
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
            inspectorOpen() && inspectorMaximized()
              ? undefined
              : Math.min(inspectorWidth(), rightPanelMaxWidth())
          }
          minSize={RIGHT_PANEL_MIN_WIDTH}
          maxSize={inspectorOpen() && inspectorMaximized() ? undefined : rightPanelMaxWidth()}
          fixed={!(inspectorOpen() && inspectorMaximized())}
          visible={inspectorOpen()}
          onResize={({ size }) => {
            if (inspectorMaximized()) return;
            const clamped = Math.max(
              RIGHT_PANEL_MIN_WIDTH,
              Math.min(rightPanelMaxWidth(), Math.round(size)),
            );
            inspectorWidth.set(clamped);
            writeRightPanelWidth(clamped);
          }}
          class="h-full min-w-0"
        >
          <If when={inspectorOpen()}>
            <RightPanel
              registry={registry}
              onClose={() => inspectorOpen.set(false)}
              maximized={inspectorMaximized()}
              onToggleMaximize={() => inspectorMaximized.update((m) => !m)}
              requestedFilePath={requestedFilePath()}
              onClearRequestedFile={() => requestedFilePath.set(null)}
              requestedSubagentId={requestedSubagentId()}
              onClearRequestedSubagent={() => requestedSubagentId.set(null)}
              onOpenFile={openFileInInspector}
            />
          </If>
        </ResizablePanel>
      </ResizablePanelGroup>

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
        onToggleInspector={() => inspectorOpen.update((open) => !open)}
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
