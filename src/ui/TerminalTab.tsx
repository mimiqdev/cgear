import {
  Clipboard,
  cleanup,
  colorScheme,
  computed,
  effect,
  keymap,
  platform,
  Scroll,
  setColorScheme,
  signal,
  Text,
  token,
  untracked,
  View,
  windowSize,
  type InputRef,
  type KeyEvent,
  type ViewRef,
} from "nsh";
import {
  AlertDialog,
  Button,
  Input,
  ResizablePanel,
  ResizablePanelGroup,
  Terminal,
  type TerminalRef,
} from "nsh/base";

import type {
  EnvironmentId,
  TerminalId,
  TerminalSessionInfo,
  ThreadId,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiErrorBanner, UiButton } from "./primitives";
import {
  EMPTY_TERMINAL_OUTPUT_CURSOR,
  MAX_TERMINALS_PER_GROUP,
  TERMINAL_PANE_MIN_SIZE,
  TERMINAL_PANE_RESIZE_SCALE,
  activateGroupInLayout,
  activateTerminalInLayout,
  addTerminalAsNewGroup,
  adjacentVisibleTerminalId,
  addTerminalToActiveGroup,
  adjustTerminalPaneFractions,
  canSplitActiveGroup,
  createEmptyTerminalLayout,
  cycleTerminalInLayout,
  hasCustomTerminalPaneFractions,
  normalizeTerminalLayout,
  planTerminalOutputSync,
  readTerminalLayout,
  reconcileTerminalLayout,
  removeTerminalFromLayout,
  resolveTerminalStorage,
  terminalGroupLabel,
  terminalLabel,
  terminalLayoutsEqual,
  terminalPaneFractions,
  terminalPaneFractionsFromSizes,
  terminalPaneKeyAction,
  terminalPaneResizeKeyAction,
  terminalPaneSizes,
  terminalSidebarNavigation,
  terminalThreadKey,
  updateTerminalGroupPaneFractions,
  visibleTerminalIds,
  writeTerminalLayout,
  type TerminalGroup,
  type TerminalLayoutState,
  type TerminalOutputCursor,
  type TerminalPaneKeyAction,
  type TerminalPaneResizeAction,
  type TerminalSidebarNavigation,
  type TerminalSplitDirection,
  type TerminalStorageLike,
} from "./terminalPanes";
import {
  buildTerminalFindContext,
  formatTerminalFindCount,
  reconcileTerminalFindResult,
  searchTerminalFind,
  stepTerminalFindResult,
  type TerminalFindResult,
} from "./terminalFind";
import {
  extractTerminalLinks,
  formatTerminalLinkLabel,
  isSafeTerminalHttpUrl,
  normalizeWorkspaceRelativePath,
  type TerminalLinkMatch,
} from "./terminalLinks";
import {
  encodeTerminalPaste,
  inferTerminalHostPlatform,
  isTerminalDeviceReply,
  resolveTerminalModifiedInput,
  shouldShowTerminalMobileKeys,
  terminalMobileKeyActions,
  type TerminalHostPlatform,
  type TerminalMobileKeyAction,
  type TerminalPendingModifier,
} from "./terminalMobileKeys";
import { terminalPaletteForScheme } from "./terminalTheme";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  normalizeTerminalFontSize,
  readTerminalFontSize,
  stepTerminalFontSize,
  terminalLineHeightForFontSize,
  writeTerminalFontSize,
} from "./terminalFont";
import {
  TERMINAL_CONTEXT_TEXT_MAX_CHARS,
  appendTerminalContextToDraft,
  formatTerminalContextLabel,
  resolveTerminalContextSelection,
  terminalContextSnapshotLines,
  type TerminalContextRangeResult,
} from "./terminalContext";

export interface TerminalTabProps {
  registry: ClientRegistry;
  storage?: TerminalStorageLike;
  requestedTerminalId?: TerminalId | null;
  onTerminalOpened?: () => void;
  onOpenFile?: (path: string, line?: number) => void;
}

function openExternalTerminalLink(url: string): boolean {
  const scope = globalThis as {
    open?: (url: string, target?: string, features?: string) => unknown;
  };
  if (typeof scope.open !== "function") return false;
  try {
    scope.open(url, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

function terminalLinkAccessibilityLabel(link: TerminalLinkMatch): string {
  return link.kind === "url"
    ? `Open link ${link.url}`
    : `Open file ${formatTerminalLinkLabel(link)}`;
}

interface AttachedTerminal {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

type TerminalFocusKind = "terminal" | "pane" | "new-button";

interface TerminalFocusRequest {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly epoch: number;
  readonly kind: TerminalFocusKind;
  readonly terminalId: TerminalId | null;
}

interface TerminalContextPanelState {
  readonly token: number;
  readonly sessionGeneration: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly epoch: number;
  readonly terminalId: TerminalId;
  readonly terminalLabel: string;
  readonly lines: readonly string[];
}

interface TerminalFindTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly epoch: number;
  readonly terminalId: TerminalId;
  readonly terminalLabel: string;
  readonly sessionGeneration: string | null;
}

interface TerminalFindSnapshotState extends TerminalFindTarget {
  readonly lines: readonly string[];
}

function TerminalPane(props: {
  terminalId: TerminalId;
  label: string;
  active: boolean;
  running: boolean;
  fontSize: number;
  lineHeight: number;
  splitDirection: TerminalSplitDirection;
  store: EnvironmentStore;
  onActivate: () => void;
  onData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onResizePane: (terminalId: TerminalId, action: TerminalPaneResizeAction) => void;
  onRegisterApi: (terminalId: TerminalId, api: TerminalRef) => () => void;
  onRegisterPane: (terminalId: TerminalId, pane: ViewRef) => () => void;
  onNavigatePane: (terminalId: TerminalId, target: TerminalSidebarNavigation) => void;
  onEnterPane: (terminalId: TerminalId) => void;
}) {
  let terminalApi: TerminalRef | null = null;
  let unregisterApi: (() => void) | null = null;
  let unregisterPane: (() => void) | null = null;
  let disposed = false;
  let cursor: TerminalOutputCursor = EMPTY_TERMINAL_OUTPUT_CURSOR;
  let lastSentCols = 0;
  let lastSentRows = 0;
  const apiRevision = signal(0);
  const chromeFocused = signal(false);
  const buffer = computed(
    () => props.store.terminalBuffers()[props.terminalId] ?? null,
  );
  const exited = computed(() => buffer()?.exited === true);
  const generation = computed(() => buffer()?.sessionGeneration);
  effect(() => {
    if (generation() && lastSentCols && lastSentRows && props.running) {
      untracked(() => props.onResize(lastSentCols, lastSentRows));
    }
  });
  const exitLabel = computed(() => {
    const code = buffer()?.exitCode;
    return code !== null && code !== undefined
      ? `Process exited (code ${code}).`
      : "Process exited.";
  });
  const readOnly = computed(() => exited() || !props.running);
  const palette = computed(() =>
    terminalPaletteForScheme(colorScheme(), token("foreground"), token("background")),
  );

  effect(() => {
    apiRevision();
    const api = terminalApi;
    if (api === null) return;
    const step = planTerminalOutputSync(cursor, props.terminalId, buffer());
    cursor = step.cursor;
    if (step.reset) api.reset();
    for (const chunk of step.chunks) {
      if (chunk !== "") api.write(chunk);
    }
  });

  const onPaneKeyDown = (event: KeyEvent) => {
    if (!chromeFocused()) return;
    const resizeAction = terminalPaneResizeKeyAction(event, props.splitDirection);
    if (resizeAction !== null) {
      props.onResizePane(props.terminalId, resizeAction);
      return;
    }
    const action: TerminalPaneKeyAction | null = terminalPaneKeyAction(
      event,
      props.splitDirection,
    );
    if (action === null) return;
    if (action.kind === "enter") {
      props.onEnterPane(props.terminalId);
    } else {
      props.onNavigatePane(props.terminalId, action.target);
    }
  };

  cleanup(() => {
    disposed = true;
    unregisterApi?.();
    unregisterApi = null;
    unregisterPane?.();
    unregisterPane = null;
    terminalApi = null;
  });

  return (
    <View
      ref={(pane) => {
        unregisterPane?.();
        unregisterPane = null;
        if (pane === null || pane === undefined) return;
        unregisterPane = props.onRegisterPane(props.terminalId, pane);
      }}
      testID={`terminal-pane-${props.terminalId}`}
      role="group"
      accessibilityLabel={`${props.label} pane`}
      accessibilityState={{ selected: props.active }}
      focusable
      class="flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      classList={{
        "ring-1 ring-inset ring-primary/50": props.active,
      }}
      onPressDown={() => props.onActivate()}
      onFocusIn={() => props.onActivate()}
      onFocus={() => chromeFocused.set(true)}
      onBlur={() => chromeFocused.set(false)}
      onKeyDown={onPaneKeyDown}
    >
      <View class="flex-1 min-h-0 min-w-0 p-1">
        <Terminal
          ref={(api) => {
            unregisterApi?.();
            unregisterApi = null;
            if (api === null || api === undefined) {
              terminalApi = null;
              return;
            }
            terminalApi = api;
            unregisterApi = props.onRegisterApi(props.terminalId, api);
            cursor = EMPTY_TERMINAL_OUTPUT_CURSOR;
            lastSentCols = 0;
            lastSentRows = 0;
            apiRevision.update((value) => value + 1);
          }}
          testID={`terminal-surface-${props.terminalId}`}
          accessibilityLabel={props.label}
          fontSize={props.fontSize}
          lineHeight={props.lineHeight}
          readOnly={readOnly()}
          palette={palette()}
          class="flex-1 min-h-0 min-w-0"
          onData={(event) => {
            if (disposed || event.data === "") return;
            props.onData(event.data);
          }}
          onResize={(event) => {
            if (disposed || event.cols < 1 || event.rows < 1) return;
            if (event.cols === lastSentCols && event.rows === lastSentRows) return;
            lastSentCols = event.cols;
            lastSentRows = event.rows;
            props.onResize(event.cols, event.rows);
          }}
        />
      </View>
      <If when={exited()}>
        <View class="shrink-0 border-t border-border/60 px-2 py-0.5">
          <Text
            testID={`terminal-exited-${props.terminalId}`}
            class="text-xs text-muted-foreground"
          >
            {exitLabel()}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function TerminalTab(props: TerminalTabProps) {
  const storage = props.storage ?? resolveTerminalStorage();
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const store = computed(() => props.registry.activeStore());

  const canOperate = computed(() => props.registry.hasSessionScope(environmentId(), "orchestration:operate"));
  const canRead = computed(() => canOperate() || props.registry.hasSessionScope(environmentId(), "terminal:read"));
  const terminals = signal<TerminalSessionInfo[]>([]);
  const layout = signal<TerminalLayoutState>(createEmptyTerminalLayout());
  const layoutReady = signal(false);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const creating = signal(false);
  const closingId = signal<TerminalId | null>(null);
  const confirmingActionId = signal<TerminalId | null>(null);
  const contextPanel = signal<TerminalContextPanelState | null>(null);
  const contextStartLine = signal("1");
  const contextEndLine = signal("1");
  const contextCapturing = signal(false);
  const contextAppending = signal(false);
  const contextError = signal<string | null>(null);
  const contextStatus = signal<string | null>(null);
  const findTarget = signal<TerminalFindTarget | null>(null);
  const findSnapshot = signal<TerminalFindSnapshotState | null>(null);
  const findQuery = signal("");
  const findResult = signal<TerminalFindResult>({ matches: [], active: -1 });
  const findCapturing = signal(false);
  const findError = signal<string | null>(null);
  const findInputFocused = signal(false);
  const findBarFocused = signal(false);
  const pendingMobileModifier = signal<TerminalPendingModifier | null>(null);
  const mobilePasting = signal(false);
  const terminalFontSize = signal(readTerminalFontSize(storage));
  const terminalLineHeight = computed(() =>
    terminalLineHeightForFontSize(terminalFontSize()),
  );
  const canDecreaseTerminalFont = computed(
    () => terminalFontSize() > MIN_TERMINAL_FONT_SIZE,
  );
  const canIncreaseTerminalFont = computed(
    () => terminalFontSize() < MAX_TERMINAL_FONT_SIZE,
  );
  const terminalFontDecreaseLabel = computed(
    () =>
      `Decrease terminal font size to ${stepTerminalFontSize(terminalFontSize(), -1)} px`,
  );
  const terminalFontIncreaseLabel = computed(
    () =>
      `Increase terminal font size to ${stepTerminalFontSize(terminalFontSize(), 1)} px`,
  );
  const declaredPaneState = signal<{
    readonly key: string;
    readonly fractions: number[];
    readonly scale: number;
  }>({
    key: "",
    fractions: [],
    scale: TERMINAL_PANE_RESIZE_SCALE,
  });

  const lostTerminals = signal(0);
  let wasConnected = false;
  let currentContextKey: string | null = null;
  let contextEpoch = 0;
  let listGeneration = 0;
  let listController: AbortController | null = null;
  let persistedLayoutForContext: TerminalLayoutState = createEmptyTerminalLayout();
  const attached = new Map<TerminalId, AttachedTerminal>();
  const terminalApis = new Map<TerminalId, TerminalRef>();
  const paneRefs = new Map<TerminalId, ViewRef>();
  const sidebarSelectRefs = new Map<TerminalId, ViewRef>();
  const sidebarGroupRefs = new Map<string, ViewRef>();
  const sidebarCloseRefs = new Map<TerminalId, ViewRef>();
  const refsRevision = signal(0);
  const focusRequest = signal<TerminalFocusRequest | null>(null);
  const focusedSidebarKey = signal<string | null>(null);
  let newTerminalButtonRef: ViewRef | null = null;
  let refreshButtonRef: ViewRef | null = null;
  let closeActiveButtonRef: ViewRef | null = null;
  let contextToken = 0;
  let activeAppendToken: number | null = null;
  let findInputRef: InputRef | null = null;
  let findToken = 0;
  let mobilePasteToken = 0;
  let ignoreFindSubmitFromShiftEnter = false;
  let ignoreFindSubmitTimer: ReturnType<typeof setTimeout> | null = null;

  const bumpRefs = () => refsRevision.update((value) => value + 1);

  const registerTerminalApi = (
    terminalId: TerminalId,
    api: TerminalRef,
  ): (() => void) => {
    if (terminalApis.get(terminalId) !== api) {
      terminalApis.set(terminalId, api);
      bumpRefs();
    }
    return () => {
      if (terminalApis.get(terminalId) === api) {
        terminalApis.delete(terminalId);
        bumpRefs();
      }
    };
  };

  const registerPane = (
    terminalId: TerminalId,
    pane: ViewRef,
  ): (() => void) => {
    if (paneRefs.get(terminalId) !== pane) {
      paneRefs.set(terminalId, pane);
      bumpRefs();
    }
    return () => {
      if (paneRefs.get(terminalId) === pane) {
        paneRefs.delete(terminalId);
        bumpRefs();
      }
    };
  };

  const setSidebarSelectRef = (
    terminalId: TerminalId,
    element: ViewRef | null | undefined,
  ) => {
    if (element === null || element === undefined) {
      if (sidebarSelectRefs.delete(terminalId)) bumpRefs();
      return;
    }
    if (sidebarSelectRefs.get(terminalId) === element) return;
    sidebarSelectRefs.set(terminalId, element);
    bumpRefs();
  };

  const setSidebarGroupRef = (
    groupId: string,
    element: ViewRef | null | undefined,
  ) => {
    if (element === null || element === undefined) {
      if (sidebarGroupRefs.delete(groupId)) bumpRefs();
      return;
    }
    if (sidebarGroupRefs.get(groupId) === element) return;
    sidebarGroupRefs.set(groupId, element);
    bumpRefs();
  };

  const setSidebarCloseRef = (
    terminalId: TerminalId,
    element: ViewRef | null | undefined,
  ) => {
    if (element === null || element === undefined) {
      sidebarCloseRefs.delete(terminalId);
      return;
    }
    sidebarCloseRefs.set(terminalId, element);
  };

  const generationOf = (id: TerminalId) =>
    store()?.terminalBuffers()[id]?.sessionGeneration ?? null;
  const resetTerminalContextPanel = (clearStatus: boolean) => {
    contextToken += 1;
    activeAppendToken = null;
    contextPanel.set(null);
    contextStartLine.set("1");
    contextEndLine.set("1");
    contextCapturing.set(false);
    contextAppending.set(false);
    contextError.set(null);
    if (clearStatus) contextStatus.set(null);
  };
  const clearFindSubmitGuard = () => {
    ignoreFindSubmitFromShiftEnter = false;
    if (ignoreFindSubmitTimer !== null) {
      clearTimeout(ignoreFindSubmitTimer);
      ignoreFindSubmitTimer = null;
    }
  };
  const cancelPendingMobilePaste = () => {
    mobilePasteToken += 1;
    if (mobilePasting()) mobilePasting.set(false);
  };
  const resetMobileKeyIntent = () => {
    if (pendingMobileModifier() !== null) pendingMobileModifier.set(null);
    cancelPendingMobilePaste();
  };
  const applyTerminalFontSize = (next: number) => {
    const normalized = normalizeTerminalFontSize(next);
    if (normalized === terminalFontSize()) return;
    resetMobileKeyIntent();
    terminalFontSize.set(normalized);
    writeTerminalFontSize(storage, normalized);
  };
  const adjustTerminalFontSize = (direction: -1 | 1) => {
    applyTerminalFontSize(stepTerminalFontSize(terminalFontSize(), direction));
  };
  const resetTerminalFontSize = () => {
    applyTerminalFontSize(DEFAULT_TERMINAL_FONT_SIZE);
  };
  const resetTerminalFind = (clearError = true) => {
    findToken += 1;
    findTarget.set(null);
    findSnapshot.set(null);
    findQuery.set("");
    findResult.set({ matches: [], active: -1 });
    findCapturing.set(false);
    findInputFocused.set(false);
    findBarFocused.set(false);
    if (clearError) findError.set(null);
    clearFindSubmitGuard();
  };

  const isCurrentContext = (env: EnvironmentId, tid: ThreadId, epoch: number) =>
    epoch === contextEpoch &&
    environmentId() === env &&
    threadId() === tid;

  const requestTerminalFocus = (
    env: EnvironmentId,
    tid: ThreadId,
    epoch: number,
    kind: TerminalFocusKind,
    terminalId: TerminalId | null,
  ) => {
    if (!isCurrentContext(env, tid, epoch)) return;
    focusRequest.set({ environmentId: env, threadId: tid, epoch, kind, terminalId });
  };

  const detachAttached = () => {
    for (const [terminalId, info] of [...attached]) {
      attached.delete(terminalId);
      void props.registry
        .detachTerminal(info.environmentId, terminalId)
        .catch(() => undefined);
    }
  };

  const detachRemoved = (
    env: EnvironmentId | null,
    tid: ThreadId | null,
    ids: readonly TerminalId[],
  ) => {
    for (const [terminalId, info] of [...attached]) {
      if (
        env === null ||
        tid === null ||
        info.environmentId !== env ||
        info.threadId !== tid ||
        !ids.includes(terminalId)
      ) {
        attached.delete(terminalId);
        void props.registry
          .detachTerminal(info.environmentId, terminalId)
          .catch(() => undefined);
      }
    }
  };

  const commitLayout = (
    env: EnvironmentId,
    tid: ThreadId,
    epoch: number,
    next: TerminalLayoutState,
  ) => {
    if (!isCurrentContext(env, tid, epoch)) return;
    const normalized = normalizeTerminalLayout(next);
    layoutReady.set(true);
    writeTerminalLayout(storage, env, tid, normalized);
    if (!terminalLayoutsEqual(layout(), normalized)) {
      layout.set(normalized);
    }
  };

  const loadTerminals = async (env: EnvironmentId, tid: ThreadId, epoch: number) => {
    const mine = ++listGeneration;
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    loading.set(true);
    error.set(null);
    try {
      const list = await props.registry.listTerminals(env, tid, controller.signal);
      if (
        controller.signal.aborted ||
        !isCurrentContext(env, tid, epoch) ||
        mine !== listGeneration
      ) {
        return;
      }
      const base = layoutReady() ? layout() : persistedLayoutForContext;
      const remaining = new Set(list.map(entry => entry.id));
      const missing = base.terminalIds.filter(id => !remaining.has(id));
      if (missing.length > 0) {
        lostTerminals.set(missing.length);
        for (const id of missing) store()?.clearTerminalBuffer(id);
      }
      terminals.set(list);
      const requested = props.requestedTerminalId;
      let reconciled = reconcileTerminalLayout(base, list.map((entry) => entry.id));
      if (requested && reconciled.terminalIds.includes(requested)) {
        reconciled = activateTerminalInLayout(reconciled, requested);
      }
      layoutReady.set(true);
      writeTerminalLayout(storage, env, tid, reconciled);
      if (!terminalLayoutsEqual(layout(), reconciled)) {
        layout.set(reconciled);
      }
      const activeId = reconciled.activeTerminalId;
      const activeEntry =
        activeId === ""
          ? undefined
          : list.find((entry) => entry.id === activeId);
      if (
        activeEntry !== undefined &&
        canOperate() &&
        activeEntry.running &&
        store()?.terminalBuffers()[activeId]?.exited !== true
      ) {
        requestTerminalFocus(env, tid, epoch, "terminal", activeId);
      }
    } catch (listError) {
      if (
        controller.signal.aborted ||
        !isCurrentContext(env, tid, epoch) ||
        mine !== listGeneration
      ) {
        return;
      }
      error.set(describeError(listError));
    } finally {
      if (isCurrentContext(env, tid, epoch) && mine === listGeneration) {
        loading.set(false);
        if (props.requestedTerminalId) props.onTerminalOpened?.();
      }
    }
  };

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const key = canRead() && env !== null && tid !== null ? terminalThreadKey(env, tid) : "";
    const requested = props.requestedTerminalId;
    const connected = store()?.connectionState() === "connected";
    const reconnected = connected && !wasConnected;
    wasConnected = connected;
    if (key === currentContextKey) {
      if (canRead() && (requested || reconnected) && env && tid) void loadTerminals(env, tid, contextEpoch);
      return;
    }
    currentContextKey = key;
    lostTerminals.set(0);
    contextEpoch += 1;
    listGeneration += 1;
    listController?.abort();
    listController = null;
    detachAttached();
    terminals.set([]);
    layout.set(createEmptyTerminalLayout());
    layoutReady.set(false);
    loading.set(false);
    error.set(null);
    actionError.set(null);
    creating.set(false);
    closingId.set(null);
    confirmingActionId.set(null);
    resetTerminalContextPanel(true);
    resetTerminalFind(true);
    resetMobileKeyIntent();
    terminalApis.clear();
    paneRefs.clear();
    sidebarSelectRefs.clear();
    sidebarGroupRefs.clear();
    sidebarCloseRefs.clear();
    focusRequest.set(null);
    focusedSidebarKey.set(null);
    bumpRefs();
    persistedLayoutForContext =
      env !== null && tid !== null
        ? readTerminalLayout(storage, env, tid)
        : createEmptyTerminalLayout();
    if (canRead() && env !== null && tid !== null) {
      void loadTerminals(env, tid, contextEpoch);
    }
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const ready = layoutReady();
    const ids = ready ? layout().terminalIds : [];
    detachRemoved(env, tid, ids);
    if (env === null || tid === null || !ready) return;
    for (const terminalId of ids) {
      if (attached.has(terminalId)) continue;
      attached.set(terminalId, { environmentId: env, threadId: tid });
      void props.registry
        .attachTerminal(env, tid, terminalId)
        .catch((attachError) => {
          if (
            isCurrentContext(env, tid, contextEpoch) &&
            attached.get(terminalId)?.environmentId === env
          ) {
            actionError.set(describeError(attachError));
          }
        });
    }
  });

  effect(() => {
    const panel = contextPanel();
    if (panel === null) return;
    const env = environmentId();
    const tid = threadId();
    const present =
      env === panel.environmentId &&
      tid === panel.threadId &&
      contextEpoch === panel.epoch &&
      generationOf(panel.terminalId) === panel.sessionGeneration &&
      layout().terminalIds.includes(panel.terminalId) &&
      terminals().some((entry) => entry.id === panel.terminalId);
    if (!present) resetTerminalContextPanel(false);
  });

  effect(() => {
    const target = findTarget();
    if (target === null) return;
    const env = environmentId();
    const tid = threadId();
    const present =
      canRead() &&
      env === target.environmentId &&
      tid === target.threadId &&
      contextEpoch === target.epoch &&
      layout().activeTerminalId === target.terminalId &&
      layout().terminalIds.includes(target.terminalId) &&
      terminals().some((entry) => entry.id === target.terminalId) &&
      generationOf(target.terminalId) === target.sessionGeneration;
    if (!present) resetTerminalFind(true);
  });

  cleanup(() => {
    listController?.abort();
    listController = null;
    contextToken += 1;
    activeAppendToken = null;
    findToken += 1;
    mobilePasteToken += 1;
    clearFindSubmitGuard();
    terminalApis.clear();
    paneRefs.clear();
    sidebarSelectRefs.clear();
    sidebarGroupRefs.clear();
    sidebarCloseRefs.clear();
    focusRequest.set(null);
    focusedSidebarKey.set(null);
    detachAttached();
  });

  const activeGroup = computed(() => {
    const state = layout();
    return (
      state.terminalGroups.find((group) => group.id === state.activeTerminalGroupId) ??
      state.terminalGroups.find((group) =>
        group.terminalIds.includes(state.activeTerminalId as TerminalId),
      ) ??
      null
    );
  });
  const activeTerminal = computed(() => {
    const id = layout().activeTerminalId;
    if (id === "") return null;
    return terminals().find((entry) => entry.id === id) ?? null;
  });
  const visibleIds = computed(() => visibleTerminalIds(layout()));
  const splitDirection = computed<TerminalSplitDirection>(() =>
    activeGroup()?.splitDirection === "vertical" ? "vertical" : "horizontal",
  );
  const canSplit = computed(() => canSplitActiveGroup(layout()));
  const hasSidebar = computed(() => layout().terminalIds.length > 1);
  const showGroupHeaders = computed(() => {
    const groups = layout().terminalGroups;
    return groups.length > 1 || groups.some((group) => group.terminalIds.length > 1);
  });
  const splitHorizontalLabel = computed(() =>
    canSplit()
      ? "Split terminal horizontally"
      : `Split terminal horizontally (max ${MAX_TERMINALS_PER_GROUP} per group)`,
  );
  const splitVerticalLabel = computed(() =>
    canSplit()
      ? "Split terminal vertically"
      : `Split terminal vertically (max ${MAX_TERMINALS_PER_GROUP} per group)`,
  );

  const paneLayoutKey = (group: TerminalGroup | null): string => {
    if (group === null) return "";
    return `${currentContextKey ?? ""}|${group.id}|${group.terminalIds.join("\u0000")}|${group.splitDirection === "vertical" ? "vertical" : "horizontal"}`;
  };
  const togglePaneScale = (scale: number): number =>
    scale === TERMINAL_PANE_RESIZE_SCALE
      ? TERMINAL_PANE_RESIZE_SCALE + 1
      : TERMINAL_PANE_RESIZE_SCALE;
  const activeGroupHasCustomSizes = computed(() => {
    const group = activeGroup();
    return group !== null && hasCustomTerminalPaneFractions(group);
  });
  const groupPaneSizes = computed(() => {
    const group = activeGroup();
    if (group === null) return [];
    const declared = declaredPaneState();
    const fractions = declared.fractions.length === group.terminalIds.length
      ? declared.fractions
      : terminalPaneFractions(group);
    return terminalPaneSizes(
      { terminalIds: group.terminalIds, paneFractions: fractions },
      declared.scale,
    );
  });
  effect(() => {
    const group = activeGroup();
    const key = paneLayoutKey(group);
    const current = untracked(declaredPaneState);
    if (group === null) {
      if (current.key !== "") {
        untracked(() => declaredPaneState.set({
          key: "",
          fractions: [],
          scale: TERMINAL_PANE_RESIZE_SCALE,
        }));
      }
      return;
    }
    if (current.key === key) return;
    const fractions = terminalPaneFractions(group);
    untracked(() => declaredPaneState.set({
      key,
      fractions,
      scale: TERMINAL_PANE_RESIZE_SCALE,
    }));
  });

  const labelFor = (terminalId: TerminalId): string => {
    const index = layout().terminalIds.indexOf(terminalId);
    return terminalLabel(terminalId, Math.max(0, index));
  };

  const contextPreview = computed<TerminalContextRangeResult | null>(() => {
    const panel = contextPanel();
    if (panel === null) return null;
    return resolveTerminalContextSelection(
      {
        terminalId: panel.terminalId,
        terminalLabel: panel.terminalLabel,
        lines: panel.lines,
      },
      contextStartLine(),
      contextEndLine(),
    );
  });
  const contextSelection = computed(() => {
    const preview = contextPreview();
    return preview !== null && preview.ok ? preview.selection : null;
  });
  const contextRangeError = computed(() => {
    const preview = contextPreview();
    return preview !== null && !preview.ok ? preview.error : null;
  });
  const contextTruncated = computed(() => {
    const preview = contextPreview();
    return preview !== null && preview.ok && preview.truncated;
  });
  const contextOriginalChars = computed(() => {
    const preview = contextPreview();
    return preview !== null && preview.ok ? preview.originalChars : 0;
  });

  const closeTerminalContextPanel = () => {
    if (contextAppending()) return;
    resetTerminalContextPanel(false);
  };

  const openTerminalContextPanel = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || contextCapturing()) return;
    resetMobileKeyIntent();
    const terminalId = layout().activeTerminalId;
    const info =
      terminalId === ""
        ? null
        : (terminals().find((entry) => entry.id === terminalId) ?? null);
    const api = terminalId === "" ? undefined : terminalApis.get(terminalId);
    if (info === null || api === undefined) {
      actionError.set("The active terminal is not ready yet.");
      return;
    }
    const epoch = contextEpoch;
    const token = ++contextToken;
    activeAppendToken = null;
    contextPanel.set(null);
    contextStartLine.set("1");
    contextEndLine.set("1");
    contextError.set(null);
    contextStatus.set(null);
    contextAppending.set(false);
    contextCapturing.set(true);
    try {
      const sessionGeneration = generationOf(terminalId);
      const raw = await api.text();
      if (
        sessionGeneration !== generationOf(terminalId) ||
        token !== contextToken ||
        !isCurrentContext(env, tid, epoch) ||
        !layout().terminalIds.includes(terminalId) ||
        !terminals().some((entry) => entry.id === terminalId)
      ) {
        return;
      }
      const terminalLabelValue = labelFor(terminalId);
      const lines = terminalContextSnapshotLines(raw);
      if (lines.length === 0) {
        actionError.set("The active terminal has no output to add.");
        return;
      }
      contextPanel.set({
        token,
        sessionGeneration,
        environmentId: env,
        threadId: tid,
        epoch,
        terminalId,
        terminalLabel: terminalLabelValue,
        lines,
      });
      contextStartLine.set(String(Math.max(1, lines.length - 9)));
      contextEndLine.set(String(lines.length));
      actionError.set(null);
    } catch (snapshotError) {
      if (token === contextToken && isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(snapshotError));
      }
    } finally {
      if (token === contextToken) contextCapturing.set(false);
    }
  };

  const appendTerminalContext = async () => {
    const panel = contextPanel();
    const preview = contextPreview();
    if (
      panel === null ||
      preview === null ||
      !preview.ok ||
      contextAppending()
    ) {
      return;
    }
    const env = environmentId();
    const tid = threadId();
    if (
      env === null ||
      tid === null ||
      env !== panel.environmentId ||
      tid !== panel.threadId ||
      contextEpoch !== panel.epoch
    ) {
      resetTerminalContextPanel(false);
      actionError.set("The terminal snapshot is no longer in the active thread.");
      return;
    }
    if (
      generationOf(panel.terminalId) !== panel.sessionGeneration ||
      !layout().terminalIds.includes(panel.terminalId) ||
      !terminals().some((entry) => entry.id === panel.terminalId)
    ) {
      resetTerminalContextPanel(false);
      actionError.set("The terminal snapshot is no longer available.");
      return;
    }
    const token = panel.token;
    const epoch = contextEpoch;
    activeAppendToken = token;
    contextAppending.set(true);
    contextError.set(null);
    const existing = props.registry.getDraft(panel.environmentId, panel.threadId);
    const next = appendTerminalContextToDraft(existing, preview.selection);
    try {
      await props.registry.setDraft(panel.environmentId, panel.threadId, next);
      if (
        activeAppendToken !== token ||
        contextPanel()?.token !== token ||
        !isCurrentContext(panel.environmentId, panel.threadId, epoch)
      ) {
        return;
      }
      contextPanel.set(null);
      contextError.set(null);
      contextStatus.set(
        `Added ${formatTerminalContextLabel(preview.selection)} to the composer draft.`,
      );
    } catch (appendError) {
      if (
        activeAppendToken === token &&
        contextPanel()?.token === token &&
        isCurrentContext(panel.environmentId, panel.threadId, epoch)
      ) {
        // setDraft publishes the in-memory draft before awaiting storage. Retrying
        // an already visible insertion would duplicate the terminal excerpt.
        if (props.registry.getDraft(panel.environmentId, panel.threadId) !== existing) {
          contextPanel.set(null);
          actionError.set("Draft could not be saved on this device. Check the composer before leaving this thread.");
        } else {
          contextError.set(describeError(appendError));
        }
      }
    } finally {
      if (activeAppendToken === token) {
        activeAppendToken = null;
        contextAppending.set(false);
      }
    }
  };

  const isFindTargetCurrent = (target: TerminalFindTarget): boolean => {
    const env = environmentId();
    const tid = threadId();
    return (
      canRead() &&
      env !== null &&
      tid !== null &&
      env === target.environmentId &&
      tid === target.threadId &&
      isCurrentContext(target.environmentId, target.threadId, target.epoch) &&
      layout().activeTerminalId === target.terminalId &&
      layout().terminalIds.includes(target.terminalId) &&
      terminals().some((entry) => entry.id === target.terminalId) &&
      generationOf(target.terminalId) === target.sessionGeneration
    );
  };

  const captureTerminalFindSnapshot = async (
    target: TerminalFindTarget,
    mode: "open" | "refresh",
  ) => {
    const api = terminalApis.get(target.terminalId);
    if (api === undefined) {
      if (mode === "open") {
        resetTerminalFind(true);
        actionError.set("The active terminal is not ready yet.");
      } else {
        findError.set("The active terminal is not ready to refresh the snapshot.");
      }
      return;
    }
    const token = ++findToken;
    findCapturing.set(true);
    findError.set(null);
    try {
      const raw = await api.text();
      if (token !== findToken || !isFindTargetCurrent(target)) return;
      const lines = terminalContextSnapshotLines(raw);
      const query = findQuery();
      const nextResult =
        mode === "refresh"
          ? reconcileTerminalFindResult(lines, query, findResult())
          : searchTerminalFind(lines, query);
      findSnapshot.set({ ...target, lines });
      findResult.set(nextResult);
    } catch (snapshotError) {
      if (token === findToken && isFindTargetCurrent(target)) {
        findError.set(describeError(snapshotError));
      }
    } finally {
      if (token === findToken) {
        findCapturing.set(false);
        if (!isFindTargetCurrent(target)) resetTerminalFind(true);
      }
    }
  };

  const openTerminalFind = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || !canRead()) return;
    resetMobileKeyIntent();
    if (findTarget() !== null) {
      findInputRef?.focus();
      if (findQuery() !== "") findInputRef?.setSelection(0, findQuery().length);
      return;
    }
    const terminalId = layout().activeTerminalId;
    const info =
      terminalId === ""
        ? null
        : (terminals().find((entry) => entry.id === terminalId) ?? null);
    if (info === null) return;
    if (!terminalApis.has(terminalId)) {
      actionError.set("The active terminal is not ready yet.");
      return;
    }
    const target: TerminalFindTarget = {
      environmentId: env,
      threadId: tid,
      epoch: contextEpoch,
      terminalId,
      terminalLabel: labelFor(terminalId),
      sessionGeneration: generationOf(terminalId),
    };
    resetTerminalFind(true);
    findTarget.set(target);
    actionError.set(null);
    void captureTerminalFindSnapshot(target, "open");
  };

  const refreshTerminalFind = () => {
    const target = findTarget();
    if (target === null || findCapturing()) return;
    if (!isFindTargetCurrent(target)) {
      resetTerminalFind(true);
      return;
    }
    void captureTerminalFindSnapshot(target, "refresh");
  };

  const changeTerminalFindQuery = (value: string) => {
    findQuery.set(value);
    const snapshot = findSnapshot();
    findResult.set(searchTerminalFind(snapshot?.lines ?? [], value));
  };

  const stepTerminalFind = (forward: boolean) => {
    if (findQuery().length === 0) return;
    const current = findResult();
    if (current.matches.length === 0) return;
    findResult.set(stepTerminalFindResult(current, forward));
  };

  const closeTerminalFind = (restoreFocus = true) => {
    const target = findTarget();
    if (target === null) return;
    const stillCurrent = isFindTargetCurrent(target);
    resetTerminalFind(true);
    if (restoreFocus && stillCurrent) {
      requestTerminalFocus(
        target.environmentId,
        target.threadId,
        target.epoch,
        "terminal",
        target.terminalId,
      );
    }
  };

  const openFindContextLink = (
    target: TerminalFindTarget,
    link: TerminalLinkMatch,
  ) => {
    if (
      findTarget() !== target ||
      findSnapshot() === null ||
      !isFindTargetCurrent(target)
    ) {
      return;
    }
    if (link.kind === "url") {
      if (!isSafeTerminalHttpUrl(link.url)) return;
      actionError.set(null);
      if (!openExternalTerminalLink(link.url)) {
        actionError.set("Opening links is unavailable in this environment.");
      }
      return;
    }
    if (!canOperate() || props.onOpenFile === undefined) return;
    const path = normalizeWorkspaceRelativePath(link.path);
    if (path === null || path !== link.path) return;
    if (
      link.line !== undefined &&
      (!Number.isSafeInteger(link.line) || link.line < 1)
    ) {
      return;
    }
    props.onOpenFile(path, link.line);
  };

  const findSnapshotLabel = computed(() => {
    if (findCapturing()) return "Capturing snapshot…";
    const snapshot = findSnapshot();
    if (snapshot !== null) {
      return `Captured snapshot · ${snapshot.lines.length} lines · not live history`;
    }
    return "Captured snapshot unavailable";
  });
  const findCountLabel = computed(() =>
    findQuery().length === 0
      ? ""
      : formatTerminalFindCount(findResult().active, findResult().matches.length),
  );
  const findNoResults = computed(
    () => findQuery().length > 0 && findResult().matches.length === 0,
  );
  const findContextLines = computed(() => {
    const snapshot = findSnapshot();
    const result = findResult();
    if (
      snapshot === null ||
      result.active < 0 ||
      result.active >= result.matches.length
    ) {
      return [];
    }
    const fileLinksAvailable = canOperate() && props.onOpenFile !== undefined;
    return buildTerminalFindContext(snapshot.lines, result.matches[result.active] ?? null)
      .map((line) => ({
        ...line,
        links: extractTerminalLinks(snapshot.lines[line.lineIndex] ?? "").filter(
          (link) => link.kind === "url" || fileLinksAvailable,
        ),
      }));
  });

  effect(() => {
    if (!findInputFocused() || findTarget() === null) return;
    const unbind = keymap.bind(
      "shift+enter",
      () => {
        ignoreFindSubmitFromShiftEnter = true;
        if (ignoreFindSubmitTimer !== null) {
          clearTimeout(ignoreFindSubmitTimer);
        }
        ignoreFindSubmitTimer = setTimeout(() => {
          ignoreFindSubmitTimer = null;
          ignoreFindSubmitFromShiftEnter = false;
        }, 0);
        stepTerminalFind(false);
      },
      { when: "always", overFocused: true },
    );
    cleanup(unbind);
  });

  effect(() => {
    if (!findBarFocused() || findTarget() === null) return;
    const unbind = keymap.bind(
      "escape",
      () => closeTerminalFind(true),
      { when: "always", overFocused: true },
    );
    cleanup(unbind);
  });

  const refreshTerminals = () => {
    const env = environmentId();
    const tid = threadId();
    if (canRead() && env !== null && tid !== null) {
      void loadTerminals(env, tid, contextEpoch);
    }
  };

  const activateTerminal = (
    terminalId: TerminalId,
    focusKind: "terminal" | "pane" | "none" = "terminal",
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const state = layout();
    if (!state.terminalIds.includes(terminalId)) return;
    if (state.activeTerminalId !== terminalId) resetMobileKeyIntent();
    focusedSidebarKey.set(null);
    const next = activateTerminalInLayout(state, terminalId);
    if (!terminalLayoutsEqual(next, state)) {
      commitLayout(env, tid, contextEpoch, next);
    }
    if (focusKind !== "none") {
      requestTerminalFocus(env, tid, contextEpoch, focusKind, terminalId);
    }
  };

  const activateGroup = (groupId: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const state = layout();
    const next = activateGroupInLayout(state, groupId);
    if (next.activeTerminalId !== state.activeTerminalId || next.activeTerminalGroupId !== state.activeTerminalGroupId) {
      resetMobileKeyIntent();
    }
    if (!terminalLayoutsEqual(next, state)) {
      commitLayout(env, tid, contextEpoch, next);
    }
    focusedSidebarKey.set(null);
    if (next.activeTerminalId !== "") {
      requestTerminalFocus(env, tid, contextEpoch, "terminal", next.activeTerminalId);
    }
  };

  const createTerminalInLayout = async (
    mode: "new" | "split",
    direction: TerminalSplitDirection = "horizontal",
  ) => {
    if (!canOperate()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || creating()) return;
    if (mode === "split" && !canSplitActiveGroup(layout())) return;
    const epoch = contextEpoch;
    const active = activeTerminal();
    resetMobileKeyIntent();
    creating.set(true);
    actionError.set(null);
    try {
      const created = await props.registry.createTerminal(env, tid, {
        cols: active?.cols ?? 80,
        rows: active?.rows ?? 24,
      });
      if (!isCurrentContext(env, tid, epoch)) {
        void props.registry.deleteTerminal(env, tid, created.id).catch(() => undefined);
        return;
      }
      listController?.abort();
      loading.set(false);
      lostTerminals.set(0);
      terminals.update((list) => [
        ...list.filter((entry) => entry.id !== created.id),
        created,
      ]);
      const base = layoutReady() ? layout() : createEmptyTerminalLayout();
      const next =
        mode === "new"
          ? addTerminalAsNewGroup(base, created.id)
          : addTerminalToActiveGroup(base, created.id, direction);
      if (mode === "split" && terminalLayoutsEqual(next, base)) {
        void props.registry.deleteTerminal(env, tid, created.id).catch(() => undefined);
        terminals.update((list) => list.filter((entry) => entry.id !== created.id));
        actionError.set(`Maximum of ${MAX_TERMINALS_PER_GROUP} terminals per split group reached.`);
        return;
      }
      commitLayout(env, tid, epoch, next);
      requestTerminalFocus(env, tid, epoch, "terminal", created.id);
    } catch (createError) {
      if (isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(createError));
      }
    } finally {
      if (contextEpoch === epoch) creating.set(false);
    }
  };

  const closeTerminal = async (terminalId: TerminalId) => {
    if (!canOperate()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || closingId() !== null) return;
    const epoch = contextEpoch;
    resetMobileKeyIntent();
    closingId.set(terminalId);
    actionError.set(null);
    try {
      await props.registry.deleteTerminal(env, tid, terminalId);
      if (!isCurrentContext(env, tid, epoch)) return;
      listController?.abort();
      loading.set(false);
      store()?.clearTerminalBuffer(terminalId);
      terminals.update((list) => list.filter((entry) => entry.id !== terminalId));
      const next = removeTerminalFromLayout(layout(), terminalId);
      commitLayout(env, tid, epoch, next);
      if (next.activeTerminalId !== "") {
        requestTerminalFocus(env, tid, epoch, "terminal", next.activeTerminalId);
      } else {
        requestTerminalFocus(env, tid, epoch, "new-button", null);
      }
    } catch (deleteError) {
      if (isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(deleteError));
      }
    } finally {
      if (contextEpoch === epoch) closingId.set(null);
    }
  };

  const terminalExited = (id: TerminalId) =>
    store()?.terminalBuffers()[id]?.exited ?? !(terminals().find(t => t.id === id)?.running);
  const activeExited = computed(() => {
    const active = activeTerminal();
    return active !== null && terminalExited(active.id);
  });

  const terminalHostPlatform = computed<TerminalHostPlatform>(() => {
    const env = environmentId();
    const descriptorName = store()?.descriptor()?.name ?? null;
    const savedName = env === null
      ? null
      : (props.registry.environments().find((entry) => entry.environmentId === env)?.displayName ?? null);
    return inferTerminalHostPlatform(descriptorName ?? savedName);
  });
  const mobileKeyActions = computed(() => terminalMobileKeyActions(terminalHostPlatform()));
  const isMobileKeyActionSelected = (action: TerminalMobileKeyAction): boolean =>
    action.kind === "modifier" && pendingMobileModifier() === action.modifier;
  const mobileKeyBarVisible = computed(() =>
    shouldShowTerminalMobileKeys({
      viewportWidth: windowSize().width,
      idiom: platform.idiom,
      canOperate: canOperate(),
      hasActiveTerminal: activeTerminal() !== null && layout().activeTerminalId !== "",
      activeExited: activeExited(),
    }) &&
    store() !== null &&
    layout().terminalIds.length > 0,
  );
  const mobileKeysDisabled = computed(() =>
    !canOperate() ||
    activeExited() ||
    closingId() !== null ||
    confirmingActionId() !== null ||
    mobilePasting(),
  );
  const pendingMobileModifierLabel = computed(() => {
    const pending = pendingMobileModifier();
    if (pending === null) return "";
    const action = mobileKeyActions().find(
      (entry) => entry.kind === "modifier" && entry.modifier === pending,
    );
    return action?.label ?? pending;
  });

  interface MobileKeyTarget {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly epoch: number;
    readonly terminalId: TerminalId;
    readonly sessionGeneration: string | null;
  }

  const captureMobileKeyTarget = (): MobileKeyTarget | null => {
    if (!canOperate()) return null;
    const env = environmentId();
    const tid = threadId();
    const terminalId = layout().activeTerminalId;
    if (env === null || tid === null || terminalId === "") return null;
    if (!layout().terminalIds.includes(terminalId)) return null;
    if (!terminals().some((entry) => entry.id === terminalId)) return null;
    if (terminalExited(terminalId)) return null;
    return {
      environmentId: env,
      threadId: tid,
      epoch: contextEpoch,
      terminalId,
      sessionGeneration: generationOf(terminalId),
    };
  };

  const isCurrentMobileKeyTarget = (target: MobileKeyTarget): boolean =>
    canOperate() &&
    environmentId() === target.environmentId &&
    threadId() === target.threadId &&
    contextEpoch === target.epoch &&
    layout().activeTerminalId === target.terminalId &&
    layout().terminalIds.includes(target.terminalId) &&
    terminals().some((entry) => entry.id === target.terminalId) &&
    generationOf(target.terminalId) === target.sessionGeneration &&
    !terminalExited(target.terminalId);

  const sendTerminalInputNow = (terminalId: TerminalId, data: string): boolean => {
    if (data.length === 0 || !canOperate()) return false;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return false;
    if (!layout().terminalIds.includes(terminalId) || terminalExited(terminalId)) return false;
    const epoch = contextEpoch;
    void props.registry.sendTerminalInput(env, terminalId, data).catch((sendError) => {
      if (tid !== null && isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(sendError));
      }
    });
    return true;
  };

  const focusActiveTerminalForMobile = (terminalId: TerminalId) => {
    if (!canOperate() || terminalExited(terminalId)) return;
    if (findTarget() !== null || contextPanel() !== null) return;
    if (layout().activeTerminalId !== terminalId) return;
    terminalApis.get(terminalId)?.focus();
  };

  const pasteTerminalClipboard = async () => {
    const target = captureMobileKeyTarget();
    if (target === null || mobilePasting()) return;
    const token = ++mobilePasteToken;
    pendingMobileModifier.set(null);
    mobilePasting.set(true);
    terminalApis.get(target.terminalId)?.clearInput();
    focusActiveTerminalForMobile(target.terminalId);
    try {
      const text = await Clipboard.readText();
      if (token !== mobilePasteToken || !isCurrentMobileKeyTarget(target)) return;
      const encoded = encodeTerminalPaste(text);
      if (encoded !== "") sendTerminalInputNow(target.terminalId, encoded);
    } catch (pasteError) {
      if (token === mobilePasteToken && isCurrentMobileKeyTarget(target)) {
        actionError.set(`Could not read the clipboard: ${describeError(pasteError)}`);
      }
    } finally {
      if (token === mobilePasteToken) mobilePasting.set(false);
    }
  };

  const handleMobileKeyAction = (action: TerminalMobileKeyAction) => {
    if (mobileKeysDisabled()) return;
    if (action.kind === "modifier") {
      cancelPendingMobilePaste();
      pendingMobileModifier.update((current) =>
        current === action.modifier ? null : action.modifier,
      );
      const activeId = layout().activeTerminalId;
      if (activeId !== "") focusActiveTerminalForMobile(activeId);
      return;
    }
    const target = captureMobileKeyTarget();
    if (target === null) {
      resetMobileKeyIntent();
      return;
    }
    const api = terminalApis.get(target.terminalId);
    if (action.kind === "clear") {
      if (pendingMobileModifier() !== null) pendingMobileModifier.set(null);
      cancelPendingMobilePaste();
      api?.clearInput();
      void requestHistoryAction("clear");
      return;
    }
    const pending = pendingMobileModifier();
    if (pending !== null) pendingMobileModifier.set(null);
    cancelPendingMobilePaste();
    api?.clearInput();
    const resolved = pending === null
      ? { kind: "write" as const, data: action.data }
      : resolveTerminalModifiedInput({
          data: action.data,
          modifier: pending,
          hostPlatform: terminalHostPlatform(),
        });
    if (resolved.kind === "paste") {
      void pasteTerminalClipboard();
      return;
    }
    sendTerminalInputNow(target.terminalId, resolved.data);
    focusActiveTerminalForMobile(target.terminalId);
  };

  let lastMobileKeyContext = "";
  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const activeId = layout().activeTerminalId;
    const activeGeneration = activeId === "" ? null : generationOf(activeId);
    const visible = mobileKeyBarVisible();
    const operable = canOperate();
    const exited = activeExited();
    const closing = closingId() !== null || confirmingActionId() !== null;
    const next = [
      env ?? "",
      tid ?? "",
      activeId,
      activeGeneration ?? "",
      visible ? "1" : "0",
      operable ? "1" : "0",
      exited ? "1" : "0",
      closing ? "1" : "0",
    ].join("\u0000");
    if (next === lastMobileKeyContext) return;
    lastMobileKeyContext = next;
    resetMobileKeyIntent();
  });

  effect(() => {
    const request = focusRequest();
    if (request === null) return;
    if (
      request.epoch !== contextEpoch ||
      request.environmentId !== environmentId() ||
      request.threadId !== threadId()
    ) {
      focusRequest.set(null);
      return;
    }
    refsRevision();
    if (request.kind === "new-button") {
      const target = canOperate() ? newTerminalButtonRef : refreshButtonRef;
      if (target === null) return;
      target.focus();
      focusRequest.set(null);
      return;
    }
    const terminalId = request.terminalId;
    if (terminalId === null) {
      focusRequest.set(null);
      return;
    }
    if (!layout().terminalIds.includes(terminalId)) {
      focusRequest.set(null);
      return;
    }
    if (request.kind === "terminal" && canOperate() && !terminalExited(terminalId)) {
      const api = terminalApis.get(terminalId);
      if (api === undefined) return;
      api.focus();
    } else {
      const target = paneRefs.get(terminalId) ?? sidebarSelectRefs.get(terminalId);
      if (target === undefined) return;
      target.focus();
    }
    focusRequest.set(null);
  });

  const sidebarFocusEntries = computed(() => {
    const entries: Array<{
      readonly key: string;
      readonly kind: "group" | "terminal";
      readonly id: string;
    }> = [];
    const showHeaders = showGroupHeaders();
    for (const group of layout().terminalGroups) {
      if (showHeaders) entries.push({ key: `group:${group.id}`, kind: "group", id: group.id });
      for (const terminalId of group.terminalIds) {
        entries.push({ key: `terminal:${terminalId}`, kind: "terminal", id: terminalId });
      }
    }
    return entries;
  });

  const handleSidebarKeyDown = (event: KeyEvent) => {
    const action = terminalSidebarNavigation(event);
    if (action === null) return;
    const entries = sidebarFocusEntries();
    if (entries.length === 0) return;
    const currentKey = focusedSidebarKey();
    const index = currentKey === null
      ? -1
      : entries.findIndex((entry) => entry.key === currentKey);
    if (index < 0) return;
    const nextIndex =
      action === "first"
        ? 0
        : action === "last"
          ? entries.length - 1
          : action === "next"
            ? (index + 1) % entries.length
            : (index - 1 + entries.length) % entries.length;
    const target = entries[nextIndex];
    if (target === undefined) return;
    focusedSidebarKey.set(target.key);
    if (target.kind === "group") {
      sidebarGroupRefs.get(target.id)?.focus();
    } else {
      sidebarSelectRefs.get(target.id as TerminalId)?.focus();
    }
  };

  const navigatePane = (terminalId: TerminalId, target: TerminalSidebarNavigation) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const state = layout();
    if (!state.terminalIds.includes(terminalId)) return;
    const visible = visibleTerminalIds(state);
    let nextId: TerminalId | null = null;
    if (target === "first") {
      nextId = visible[0] ?? null;
    } else if (target === "last") {
      nextId = visible[visible.length - 1] ?? null;
    } else {
      nextId = adjacentVisibleTerminalId(state, terminalId, target);
    }
    if (nextId === null) return;
    if (nextId !== state.activeTerminalId) resetMobileKeyIntent();
    const next = activateTerminalInLayout(state, nextId);
    if (!terminalLayoutsEqual(next, state)) {
      commitLayout(env, tid, contextEpoch, next);
    }
    requestTerminalFocus(env, tid, contextEpoch, "pane", nextId);
  };

  const enterPane = (terminalId: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || !canOperate()) return;
    const state = layout();
    if (!state.terminalIds.includes(terminalId)) return;
    if (state.activeTerminalId !== terminalId) resetMobileKeyIntent();
    const next = activateTerminalInLayout(state, terminalId);
    if (!terminalLayoutsEqual(next, state)) {
      commitLayout(env, tid, contextEpoch, next);
    }
    if (terminalExited(terminalId)) return;
    requestTerminalFocus(env, tid, contextEpoch, "terminal", terminalId);
  };

  const cycleTerminalFocus = (direction: "previous" | "next") => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const state = layout();
    if (state.activeTerminalId === "") return;
    const nextId = cycleTerminalInLayout(state, state.activeTerminalId, direction);
    if (nextId === null) return;
    if (nextId !== state.activeTerminalId) resetMobileKeyIntent();
    const next = activateTerminalInLayout(state, nextId);
    if (!terminalLayoutsEqual(next, state)) {
      commitLayout(env, tid, contextEpoch, next);
    }
    focusedSidebarKey.set(null);
    requestTerminalFocus(env, tid, contextEpoch, "terminal", nextId);
  };

  const requestHistoryAction = async (action: "clear" | "restart") => {
    const env = environmentId();
    const tid = threadId();
    const id = activeTerminal()?.id;
    if (!env || !tid || !id || !canOperate() || closingId() || confirmingActionId()) return;
    const epoch = contextEpoch;
    const generation = generationOf(id);
    const restart = action === "restart";
    if (!generation || (restart && !terminalExited(id))) return;
    resetMobileKeyIntent();
    confirmingActionId.set(id);
    try {
      const result = await AlertDialog.show({
        title: restart ? `Restart ${labelFor(id)}?` : `Clear history for ${labelFor(id)}?`,
        description: restart
          ? "Start a fresh shell in the thread workspace. All viewers will lose the previous terminal output."
          : "This clears terminal output for all viewers. The process will keep running if active.",
        actions: [
          { id: "cancel", label: "Cancel", role: "cancel" },
          { id: action, label: restart ? "Restart shell" : "Clear history", role: "destructive" },
        ],
      });
      if (result.action !== action || !isCurrentContext(env, tid, epoch) ||
          !canOperate() || activeTerminal()?.id !== id || generationOf(id) !== generation) return;
      actionError.set(null);
      // The server sends an authoritative replacement to every attached viewer.
      if (restart) {
        if (!terminalExited(id)) return;
        await props.registry.restartTerminal(env, tid, id, generation);
      } else {
        await props.registry.clearTerminalHistory(env, tid, id, generation);
      }
    } catch (err) {
      if (isCurrentContext(env, tid, epoch) && activeTerminal()?.id === id) {
        actionError.set(describeError(err));
      }
    } finally {
      if (isCurrentContext(env, tid, epoch)) confirmingActionId.set(null);
    }
  };

  const restoreCloseTriggerFocus = (
    env: EnvironmentId,
    tid: ThreadId,
    epoch: number,
    terminalId: TerminalId,
    trigger: "toolbar" | "sidebar" | undefined,
  ) => {
    if (!isCurrentContext(env, tid, epoch)) return;
    const state = layout();
    if (!state.terminalIds.includes(terminalId)) {
      if (state.activeTerminalId !== "") {
        requestTerminalFocus(env, tid, epoch, "terminal", state.activeTerminalId);
      } else {
        requestTerminalFocus(env, tid, epoch, "new-button", null);
      }
      return;
    }
    if (trigger === "toolbar") {
      if (closeActiveButtonRef !== null) {
        closeActiveButtonRef.focus();
        return;
      }
    } else if (trigger === "sidebar") {
      const sidebarClose = sidebarCloseRefs.get(terminalId);
      if (sidebarClose !== undefined) {
        sidebarClose.focus();
        return;
      }
    }
    requestTerminalFocus(env, tid, epoch, "terminal", terminalId);
  };

  const requestCloseTerminal = async (
    terminalId: TerminalId,
    trigger?: "toolbar" | "sidebar",
  ) => {
    if (!canOperate()) return;
    const env = environmentId();
    const tid = threadId();
    if (
      env === null ||
      tid === null ||
      closingId() !== null ||
      confirmingActionId() !== null
    ) {
      return;
    }
    const epoch = contextEpoch;
    resetMobileKeyIntent();
    const info = terminals().find((entry) => entry.id === terminalId) ?? null;
    if (info === null || terminalExited(terminalId)) {
      await closeTerminal(terminalId);
      return;
    }
    const generation = generationOf(terminalId);
    confirmingActionId.set(terminalId);
    const label = labelFor(terminalId);
    try {
      const result = await AlertDialog.show({
        title: `Close ${label}?`,
        description: "This stops the running process and clears its history.",
        actions: [
          { id: "cancel", label: "Cancel", role: "cancel" },
          { id: "close", label: "Close terminal", role: "destructive" },
        ],
      });
      if (
        result.action === "close" &&
        generationOf(terminalId) === generation &&
        isCurrentContext(env, tid, epoch) &&
        closingId() === null
      ) {
        await closeTerminal(terminalId);
      } else {
        restoreCloseTriggerFocus(env, tid, epoch, terminalId, trigger);
      }
    } catch {
      // A dialog that cannot be shown leaves the terminal open.
    } finally {
      if (isCurrentContext(env, tid, epoch) && confirmingActionId() === terminalId) confirmingActionId.set(null);
    }
  };

  const handleInput = (terminalId: TerminalId, data: string) => {
    if (!canOperate() || data.length === 0) return;
    if (!layout().terminalIds.includes(terminalId) || terminalExited(terminalId)) return;
    const pending = pendingMobileModifier();
    if (pending === null || layout().activeTerminalId !== terminalId || isTerminalDeviceReply(data)) {
      sendTerminalInputNow(terminalId, data);
      return;
    }
    pendingMobileModifier.set(null);
    cancelPendingMobilePaste();
    const resolved = resolveTerminalModifiedInput({
      data,
      modifier: pending,
      hostPlatform: terminalHostPlatform(),
    });
    terminalApis.get(terminalId)?.clearInput();
    if (resolved.kind === "paste") {
      void pasteTerminalClipboard();
      return;
    }
    sendTerminalInputNow(terminalId, resolved.data);
  };

  const handleResize = (terminalId: TerminalId, cols: number, rows: number) => {
    if (!canOperate()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (!layoutReady() || !layout().terminalIds.includes(terminalId)) return;
    const epoch = contextEpoch;
    const nextCols = Math.max(1, Math.trunc(cols));
    const nextRows = Math.max(1, Math.trunc(rows));
    terminals.update((list) => {
      let changed = false;
      const next = list.map((entry) => {
        if (entry.id !== terminalId || (entry.cols === nextCols && entry.rows === nextRows)) {
          return entry;
        }
        changed = true;
        return { ...entry, cols: nextCols, rows: nextRows };
      });
      return changed ? next : list;
    });
    void props.registry
      .resizeTerminal(env, terminalId, nextCols, nextRows)
      .catch((resizeError) => {
        if (isCurrentContext(env, tid, epoch)) {
          actionError.set(describeError(resizeError));
        }
      });
  };

  const handlePaneGroupResize = (groupId: string, sizes: readonly number[]) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const state = layout();
    const group = state.terminalGroups.find((entry) => entry.id === groupId);
    if (group === undefined || sizes.length !== group.terminalIds.length) return;
    const fractions = terminalPaneFractionsFromSizes(sizes);
    const next = updateTerminalGroupPaneFractions(state, groupId, fractions);
    if (!terminalLayoutsEqual(state, next)) {
      commitLayout(env, tid, contextEpoch, next);
    }
  };

  const resetActivePaneSizes = () => {
    const env = environmentId();
    const tid = threadId();
    const group = activeGroup();
    if (env === null || tid === null || group === null || group.terminalIds.length < 2) {
      return;
    }
    const next = updateTerminalGroupPaneFractions(layout(), group.id, undefined);
    const current = untracked(declaredPaneState);
    declaredPaneState.set({
      key: paneLayoutKey(group),
      fractions: terminalPaneFractions({ terminalIds: group.terminalIds }),
      scale: togglePaneScale(current.scale),
    });
    commitLayout(env, tid, contextEpoch, next);
  };

  const resizePaneByKeyboard = (
    terminalId: TerminalId,
    action: TerminalPaneResizeAction,
  ) => {
    const env = environmentId();
    const tid = threadId();
    const group = activeGroup();
    if (env === null || tid === null || group === null) return;
    if (!group.terminalIds.includes(terminalId)) return;
    const fractions = adjustTerminalPaneFractions(group, terminalId, action);
    if (fractions === null) return;
    const state = layout();
    const next = updateTerminalGroupPaneFractions(state, group.id, fractions);
    if (terminalLayoutsEqual(state, next)) return;
    const nextGroup = next.terminalGroups.find((entry) => entry.id === group.id) ?? null;
    const nextFractions = nextGroup === null
      ? terminalPaneFractions(group)
      : terminalPaneFractions(nextGroup);
    const current = untracked(declaredPaneState);
    const sameFractions =
      current.fractions.length === nextFractions.length &&
      current.fractions.every(
        (fraction, index) =>
          Math.abs(fraction - (nextFractions[index] ?? Number.NaN)) <= 1e-6,
      );
    declaredPaneState.set({
      key: paneLayoutKey(nextGroup),
      fractions: nextFractions,
      scale: sameFractions ? togglePaneScale(current.scale) : current.scale,
    });
    commitLayout(env, tid, contextEpoch, next);
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 gap-2 border-b border-border p-2">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="text-xs font-medium text-muted-foreground">
            {`Terminals (${layout().terminalIds.length})`}
          </Text>
          <If when={activeTerminal() !== null}>
            <Text
              testID="terminal-active-size"
              class="text-xs font-mono text-muted-foreground"
            >
              {`${activeTerminal()?.cols ?? 0}×${activeTerminal()?.rows ?? 0}`}
            </Text>
          </If>
          <View class="flex-1 min-w-0" />
          <Button
            ref={(element) => {
              refreshButtonRef = element;
            }}
            disabled={!canRead() || loading()}
            onPress={refreshTerminals}
            testID="terminal-refresh"
            class="h-6 flex-row items-center justify-center gap-1.5 rounded-md border border-border/70 bg-background px-2 text-xs font-medium text-foreground transition hover:bg-accent/80 hover:text-accent-foreground active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
          >
            <Text class="truncate">
              {loading() ? "Refreshing…" : "Refresh"}
            </Text>
          </Button>
          <UiButton
            size="xs"
            variant="secondary"
            label="Clear"
            accessibilityLabel="Clear terminal history for all viewers"
            disabled={!canOperate() || !generationOf(layout().activeTerminalId) || closingId() !== null || confirmingActionId() !== null}
            onPress={() => void requestHistoryAction("clear")}
            testID="terminal-clear"
          />
          <If when={activeExited()}>
            <UiButton
              size="xs"
              variant="secondary"
              label="Restart"
              disabled={!canOperate() || !generationOf(layout().activeTerminalId) || closingId() !== null || confirmingActionId() !== null}
              onPress={() => void requestHistoryAction("restart")}
              testID="terminal-restart"
            />
          </If>
          <UiButton
            size="xs"
            variant="secondary"
            label={contextCapturing() ? "Reading…" : "Add to chat"}
            accessibilityLabel="Add terminal snapshot to composer draft"
            busy={contextCapturing()}
            disabled={
              activeTerminal() === null || contextCapturing() || contextAppending()
            }
            onPress={() => void openTerminalContextPanel()}
            testID="terminal-context-open"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label="Split right"
            accessibilityLabel={splitHorizontalLabel()}
            disabled={
              !canOperate() || !canSplit() || creating() || closingId() !== null || confirmingActionId() !== null
            }
            onPress={() => void createTerminalInLayout("split", "horizontal")}
            testID="terminal-split-horizontal"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label="Split down"
            accessibilityLabel={splitVerticalLabel()}
            disabled={
              !canOperate() || !canSplit() || creating() || closingId() !== null || confirmingActionId() !== null
            }
            onPress={() => void createTerminalInLayout("split", "vertical")}
            testID="terminal-split-vertical"
          />
          <Button
            ref={(element) => {
              newTerminalButtonRef = element;
            }}
            busy={creating()}
            disabled={!canOperate() || creating()}
            onPress={() => void createTerminalInLayout("new")}
            testID="terminal-new"
            class="h-6 flex-row items-center justify-center gap-1.5 rounded-md border border-transparent bg-primary px-2 text-xs font-medium text-primary-foreground transition hover:bg-primary/90 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
          >
            <Text class="truncate">
              {creating() ? "Creating…" : "New terminal"}
            </Text>
          </Button>
          <Button
            ref={(element) => {
              closeActiveButtonRef = element;
            }}
            accessibilityLabel="Close active terminal"
            disabled={
              !canOperate() || activeTerminal() === null ||
              closingId() !== null ||
              confirmingActionId() !== null
            }
            onPress={() => {
              const active = activeTerminal();
              if (active !== null) void requestCloseTerminal(active.id, "toolbar");
            }}
            testID="terminal-close-active"
            class="h-6 flex-row items-center justify-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent/80 hover:text-foreground active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
          >
            <Text class="truncate">
              {closingId() !== null ? "Closing…" : "Close"}
            </Text>
          </Button>
          <UiButton
            size="xs"
            variant="secondary"
            label="Prev"
            accessibilityLabel="Previous terminal pane"
            disabled={
              !canRead() || layout().terminalIds.length < 2 ||
              creating() || closingId() !== null || confirmingActionId() !== null
            }
            onPress={() => cycleTerminalFocus("previous")}
            testID="terminal-previous"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label="Next"
            accessibilityLabel="Next terminal pane"
            disabled={
              !canRead() || layout().terminalIds.length < 2 ||
              creating() || closingId() !== null || confirmingActionId() !== null
            }
            onPress={() => cycleTerminalFocus("next")}
            testID="terminal-next"
          />
          <If when={activeGroupHasCustomSizes()}>
            <UiButton
              size="xs"
              variant="secondary"
              label="Reset sizes"
              accessibilityLabel="Reset terminal pane sizes"
              onPress={resetActivePaneSizes}
              testID="terminal-reset-pane-sizes"
            />
          </If>
          <UiButton
            size="xs"
            variant="secondary"
            label="Find"
            accessibilityLabel="Find in terminal"
            disabled={
              !canRead() || activeTerminal() === null ||
              creating() || closingId() !== null || confirmingActionId() !== null
            }
            onPress={openTerminalFind}
            testID="terminal-find-open"
          />
        </View>
        <If when={findTarget()}>
          {(target) => (
            <View
              testID="terminal-find-bar"
              role="search"
              accessibilityLabel="Find in terminal"
              class="gap-1.5 rounded-md border border-border/70 bg-muted/30 p-2"
              onFocusIn={() => findBarFocused.set(true)}
              onFocusOut={() => findBarFocused.set(false)}
              onKeyDown={(event) => {
                if (event.isComposing || event.key === "Process") return;
                if (event.key === "Escape") closeTerminalFind(true);
              }}
            >
              <View class="flex-row flex-wrap items-center gap-1.5">
                <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Input
                  ref={(element) => {
                    findInputRef = element;
                  }}
                  value={findQuery()}
                  onChange={({ value }) => changeTerminalFindQuery(value)}
                  onSubmit={() => {
                    if (ignoreFindSubmitFromShiftEnter) {
                      ignoreFindSubmitFromShiftEnter = false;
                      return;
                    }
                    stepTerminalFind(true);
                  }}
                  onFocus={() => findInputFocused.set(true)}
                  onBlur={() => findInputFocused.set(false)}
                  placeholder="Find in terminal"
                  accessibilityLabel="Find in terminal"
                  autoFocus
                  selectTextOnFocus
                  maxLength={200}
                  autoCapitalize="none"
                  autoCorrect={false}
                  submitBehavior="submit"
                  testID="terminal-find-input"
                  class="h-6 flex-1 min-w-32 rounded border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                />
                <Text
                  testID="terminal-find-count"
                  role="status"
                  accessibilityLiveRegion="polite"
                  class="min-w-10 shrink-0 text-center text-xs tabular-nums"
                  classList={{
                    "text-red-600 dark:text-red-400": findNoResults(),
                    "text-muted-foreground": !findNoResults(),
                  }}
                >
                  {findCountLabel()}
                </Text>
                <UiIconButton
                  icon="chevronUp"
                  size="xs"
                  accessibilityLabel="Previous match"
                  disabled={findResult().matches.length === 0}
                  onPress={() => stepTerminalFind(false)}
                  testID="terminal-find-previous"
                />
                <UiIconButton
                  icon="chevronDown"
                  size="xs"
                  accessibilityLabel="Next match"
                  disabled={findResult().matches.length === 0}
                  onPress={() => stepTerminalFind(true)}
                  testID="terminal-find-next"
                />
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Close find"
                  onPress={() => closeTerminalFind(true)}
                  testID="terminal-find-close"
                />
              </View>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text
                  testID="terminal-find-snapshot"
                  class="min-w-0 flex-1 text-[11px] text-muted-foreground"
                >
                  {`${target().terminalLabel} · ${findSnapshotLabel()}`}
                </Text>
                <UiButton
                  size="xs"
                  variant="ghost"
                  label={findCapturing() ? "Refreshing…" : "Refresh snapshot"}
                  accessibilityLabel="Refresh terminal output snapshot"
                  busy={findCapturing()}
                  disabled={findCapturing()}
                  onPress={refreshTerminalFind}
                  testID="terminal-find-refresh"
                />
              </View>
              <If when={findError()}>
                {(message) => (
                  <Text
                    testID="terminal-find-error"
                    class="text-xs text-red-700 dark:text-red-300"
                  >
                    {message()}
                  </Text>
                )}
              </If>
              <If when={findContextLines().length > 0}>
                <View
                  testID="terminal-find-context"
                  class="gap-0.5 rounded border border-border/60 bg-background p-1"
                >
                  <Each
                    of={findContextLines()}
                    key={(line) => `${line.lineIndex}`}
                  >
                    {(line) => (
                      <View class="gap-0.5">
                        <View
                          testID={`terminal-find-context-line-${line().lineNumber}`}
                          class="flex-row items-start gap-1.5 rounded px-1"
                          classList={{ "bg-amber-500/15": line().active }}
                        >
                          <Text
                            class="w-7 shrink-0 text-right font-mono text-[10px] leading-4 text-muted-foreground/70"
                          >
                            {String(line().lineNumber)}
                          </Text>
                          <Text
                            class="flex-1 min-w-0 font-mono text-[11px] leading-4 select-text"
                            classList={{
                              "text-foreground": line().active,
                              "text-muted-foreground": !line().active,
                            }}
                          >
                            {line().before}
                            <Text
                              class="rounded-sm"
                              classList={{ "bg-amber-500/30 text-foreground": line().matched !== "" }}
                            >
                              {line().matched}
                            </Text>
                            {line().after}
                          </Text>
                        </View>
                        <If when={line().links.length > 0}>
                          <View
                            testID={`terminal-find-links-${line().lineNumber}`}
                            class="flex-row flex-wrap items-center gap-1 pl-8"
                          >
                            <Each
                              of={line().links}
                              key={(link) => `${link.kind}:${link.start}:${link.end}`}
                            >
                              {(link, index) => (
                                <Button
                                  testID={`terminal-find-link-${line().lineNumber}-${index()}`}
                                  accessibilityLabel={terminalLinkAccessibilityLabel(link())}
                                  onPress={() => openFindContextLink(target(), link())}
                                  class="h-6 max-w-full flex-row items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 text-[10px] font-medium text-primary transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                >
                                  <UiIcon
                                    name={link().kind === "url" ? "externalLink" : "fileCode"}
                                    class="size-3 shrink-0 tint-muted-foreground"
                                  />
                                  <Text class="truncate font-mono text-[10px] text-primary">
                                    {formatTerminalLinkLabel(link())}
                                  </Text>
                                </Button>
                              )}
                            </Each>
                          </View>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <If when={findNoResults()}>
                <Text
                  testID="terminal-find-no-results"
                  class="text-[11px] text-muted-foreground"
                >
                  No matches in this snapshot.
                </Text>
              </If>
            </View>
          )}
        </If>
        <If when={!canOperate()}>
          <Text testID="terminal-access" class="text-xs text-muted-foreground">
            {canRead() ? "Read-only · Observing terminal output" : "Terminal access unavailable"}
          </Text>
        </If>
        <If when={contextStatus()}>
          {(status) => (
            <Text
              testID="terminal-context-status"
              role="status"
              class="text-xs text-emerald-700 dark:text-emerald-300"
            >
              {status()}
            </Text>
          )}
        </If>
        <If when={contextPanel()}>
          {(panel) => (
            <View
              testID="terminal-context-panel"
              class="gap-1.5 rounded-md border border-border/70 bg-muted/30 p-2"
            >
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-xs font-medium text-foreground">
                  Terminal snapshot
                </Text>
                <Text
                  testID="terminal-context-source"
                  class="text-xs text-muted-foreground"
                >
                  {`${panel().terminalLabel} · ${panel().lines.length} lines`}
                </Text>
                <View class="flex-1 min-w-0" />
              </View>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-[11px] text-muted-foreground">Lines</Text>
                <Input
                  value={contextStartLine()}
                  onChange={({ value }) => {
                    contextStartLine.set(value);
                    contextError.set(null);
                  }}
                  placeholder="Start"
                  accessibilityLabel="Start line"
                  autoFocus
                  selectTextOnFocus
                  submitBehavior="submit"
                  testID="terminal-context-start"
                  class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                />
                <Text class="text-[11px] text-muted-foreground">–</Text>
                <Input
                  value={contextEndLine()}
                  onChange={({ value }) => {
                    contextEndLine.set(value);
                    contextError.set(null);
                  }}
                  placeholder="End"
                  accessibilityLabel="End line"
                  selectTextOnFocus
                  submitBehavior="submit"
                  testID="terminal-context-end"
                  class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                />
                <Text class="text-[11px] text-muted-foreground">
                  {`of ${panel().lines.length}`}
                </Text>
              </View>
              <If when={contextError()}>
                {(message) => (
                  <Text
                    testID="terminal-context-error"
                    class="text-xs text-red-700 dark:text-red-300"
                  >
                    {message()}
                  </Text>
                )}
              </If>
              <If when={contextRangeError()}>
                {(message) => (
                  <Text
                    testID="terminal-context-range-error"
                    class="text-xs text-amber-700 dark:text-amber-300"
                  >
                    {message()}
                  </Text>
                )}
              </If>
              <If when={contextSelection()}>
                {(selection) => (
                  <View class="gap-1">
                    <Text
                      testID="terminal-context-range-label"
                      class="text-[11px] text-muted-foreground"
                    >
                      {formatTerminalContextLabel(selection())}
                    </Text>
                    <Scroll
                      style={{ maxHeight: 120 }}
                      class="rounded border border-border/60 bg-background"
                      contentClass="p-1.5"
                    >
                      <Text
                        testID="terminal-context-preview"
                        class="text-xs font-mono select-text text-foreground"
                      >
                        {selection().text}
                      </Text>
                    </Scroll>
                    <If when={contextTruncated()}>
                      <Text
                        testID="terminal-context-truncated"
                        class="text-[11px] text-amber-700 dark:text-amber-300"
                      >
                        {`Selection is ${contextOriginalChars()} characters; the excerpt is truncated to ${TERMINAL_CONTEXT_TEXT_MAX_CHARS}.`}
                      </Text>
                    </If>
                  </View>
                )}
              </If>
              <View class="flex-row flex-wrap items-center justify-end gap-1.5">
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Cancel"
                  disabled={contextAppending()}
                  onPress={closeTerminalContextPanel}
                  testID="terminal-context-cancel"
                />
                <UiButton
                  size="xs"
                  variant="primary"
                  label={contextAppending() ? "Adding…" : "Add to composer"}
                  busy={contextAppending()}
                  disabled={contextSelection() === null || contextAppending()}
                  onPress={() => void appendTerminalContext()}
                  testID="terminal-context-insert"
                />
              </View>
            </View>
          )}
        </If>
      </View>

      <View class="flex-1 min-h-0 gap-2 p-2">
        <UiErrorBanner message={error()} />
        <UiErrorBanner message={actionError()} />
        <If when={lostTerminals() > 0}>
          <View role="status" class="flex-row items-center gap-1">
            <Text testID="terminal-history-lost" class="flex-1 text-xs text-muted-foreground">
              {`${lostTerminals()} terminal ${lostTerminals() === 1 ? "session is" : "sessions are"} no longer available. A server restart or closure can remove history.${canOperate() ? " Use New terminal to start a fresh shell." : ""}`}
            </Text>
            <UiButton size="xs" variant="ghost" label="Dismiss" onPress={() => lostTerminals.set(0)} />
          </View>
        </If>

        <If when={layout().terminalIds.length === 0}>
          <View class="flex-1 items-center justify-center rounded-md border border-dashed border-border p-4">
            <Text
              testID="terminal-empty"
              class="text-center text-xs text-muted-foreground"
            >
              {loading()
                ? "Loading terminals…"
                : !canRead() ? "Ask the host for permission to view terminals."
                : !canOperate() ? "No terminals to observe."
                : "No terminals yet. Create one to start an interactive shell."}
            </Text>
          </View>
        </If>

        <If when={layout().terminalIds.length > 0 && store() !== null}>
          <View class="flex-1 min-h-0 flex-row-reverse gap-1.5">
            <If when={hasSidebar()}>
              <View
                testID="terminal-sidebar"
                class="w-36 shrink-0 min-h-0 flex-col border border-border/70 bg-muted/10"
                onKeyDown={handleSidebarKeyDown}
                onFocusOut={() => focusedSidebarKey.set(null)}
              >
                <Scroll class="flex-1 min-h-0" contentClass="gap-0.5 p-1">
                  <Each
                    of={layout().terminalGroups}
                    key={(group) => group.id}
                  >
                    {(group) => (
                      <View class="gap-0.5">
                        <If when={showGroupHeaders()}>
                          <Button
                            ref={(element) => setSidebarGroupRef(group().id, element)}
                            testID={`terminal-group-${group().id}`}
                            accessibilityLabel={`Show ${terminalGroupLabel(group())} group`}
                            selected={group().terminalIds.includes(
                              layout().activeTerminalId as TerminalId,
                            )}
                            onFocusIn={() => focusedSidebarKey.set(`group:${group().id}`)}
                            onPress={() => activateGroup(group().id)}
                            class="h-[22px] w-full flex-row items-center gap-1 rounded px-1.5 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            classList={{
                              "bg-accent/50 text-foreground": group().terminalIds.includes(
                                layout().activeTerminalId as TerminalId,
                              ),
                              "text-muted-foreground": !group().terminalIds.includes(
                                layout().activeTerminalId as TerminalId,
                              ),
                            }}
                          >
                            <Text class="flex-1 min-w-0 truncate text-[10px] font-medium">
                              {terminalGroupLabel(group())}
                            </Text>
                            <Text class="shrink-0 text-[10px] tabular-nums text-muted-foreground/70">
                              {String(group().terminalIds.length)}
                            </Text>
                          </Button>
                        </If>
                        <Each
                          of={group().terminalIds}
                          key={(terminalId) => terminalId}
                        >
                          {(terminalId) => {
                            const info = computed(
                              () =>
                                terminals().find((entry) => entry.id === terminalId()) ??
                                null,
                            );
                            const running = computed(
                              () => !terminalExited(terminalId()),
                            );
                            const active = computed(
                              () => layout().activeTerminalId === terminalId(),
                            );
                            const label = computed(() => labelFor(terminalId()));
                            return (
                              <View
                                class="flex-row items-center gap-0.5 rounded-md"
                                classList={{ "bg-accent": active() }}
                              >
                                <Button
                                  ref={(element) => setSidebarSelectRef(terminalId(), element)}
                                  onPress={() => activateTerminal(terminalId())}
                                  onFocusIn={() =>
                                    focusedSidebarKey.set(`terminal:${terminalId()}`)
                                  }
                                  selected={active()}
                                  accessibilityLabel={`Select ${label()}`}
                                  testID={`terminal-select-${terminalId()}`}
                                  class="flex-1 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 py-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                >
                                  <View
                                    class="size-1.5 shrink-0 rounded-full"
                                    classList={{
                                      "bg-emerald-500": running(),
                                      "bg-muted-foreground/50": !running(),
                                    }}
                                  />
                                  <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                                    {label()}
                                  </Text>
                                  <Text
                                    testID={`terminal-size-${terminalId()}`}
                                    class="shrink-0 text-[10px] font-mono text-muted-foreground"
                                  >
                                    {info() === null ? "" : `${info()!.cols}×${info()!.rows}`}
                                  </Text>
                                </Button>
                                <View
                                  onFocusIn={() =>
                                    focusedSidebarKey.set(`close:${terminalId()}`)
                                  }
                                >
                                  <Button
                                    ref={(element) =>
                                      setSidebarCloseRef(terminalId(), element)
                                    }
                                    busy={closingId() === terminalId()}
                                    disabled={
                                      !canOperate() || closingId() !== null ||
                                      confirmingActionId() !== null
                                    }
                                    accessibilityLabel={`Close ${label()}`}
                                    onPress={() =>
                                      void requestCloseTerminal(terminalId(), "sidebar")
                                    }
                                    testID={`terminal-close-${terminalId()}`}
                                    class="h-6 flex-row items-center justify-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent/80 hover:text-foreground active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
                                  >
                                    <Text class="truncate">
                                      {closingId() === terminalId() ? "Closing…" : "Close"}
                                    </Text>
                                  </Button>
                                </View>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </Scroll>
              </View>
            </If>

            <ResizablePanelGroup
              axis={splitDirection()}
              class="flex-1 min-w-0 min-h-0"
              testID="terminal-pane-grid"
              handleClass="bg-border group-hover:bg-ring group-active:bg-primary group-focus-visible:bg-ring"
              handleThumbClass="h-5 w-[3px] rounded-full bg-muted-foreground opacity-0 transition group-hover:opacity-40 group-active:opacity-80"
              handleAccessibilityLabel="Resize terminal panes"
              onResize={({ sizes }) => {
                const group = activeGroup();
                if (group !== null) handlePaneGroupResize(group.id, sizes);
              }}
            >
              <Each
                of={visibleIds()}
                key={(id) => `${currentContextKey ?? ""}:${id}`}
              >
                {(id) => {
                  const terminal = computed(
                    () => terminals().find((entry) => entry.id === id()) ?? null,
                  );
                  const paneIndex = computed(() => visibleIds().indexOf(id()));
                  return (
                    <If when={terminal()}>
                      {(entry) => (
                        <ResizablePanel
                          size={groupPaneSizes()[paneIndex()] ?? null}
                          minSize={TERMINAL_PANE_MIN_SIZE}
                          class="min-w-0 min-h-0"
                        >
                          <TerminalPane
                            terminalId={id()}
                            label={labelFor(id())}
                            active={layout().activeTerminalId === id()}
                            running={canOperate() && !terminalExited(id())}
                            fontSize={terminalFontSize()}
                            lineHeight={terminalLineHeight()}
                            splitDirection={splitDirection()}
                            store={store() as EnvironmentStore}
                            onActivate={() => activateTerminal(id(), "none")}
                            onData={(data) => handleInput(id(), data)}
                            onResize={(cols, rows) => handleResize(id(), cols, rows)}
                            onResizePane={resizePaneByKeyboard}
                            onRegisterApi={registerTerminalApi}
                            onRegisterPane={registerPane}
                            onNavigatePane={navigatePane}
                            onEnterPane={enterPane}
                          />
                        </ResizablePanel>
                      )}
                    </If>
                  );
                }}
              </Each>
            </ResizablePanelGroup>
          </View>
        </If>
      </View>

      <If when={layout().terminalIds.length > 0}>
        <View
          testID="terminal-font-controls"
          role="toolbar"
          accessibilityLabel="Terminal text size"
          class="shrink-0 border-t border-border/60 bg-background px-2 py-1"
        >
          <View class="flex-row flex-wrap items-center justify-end gap-1">
            <Text class="mr-1 text-[11px] font-medium text-muted-foreground">
              Text size
            </Text>
            <UiButton
              size="xs"
              variant="secondary"
              label="A-"
              accessibilityLabel={terminalFontDecreaseLabel()}
              disabled={!canDecreaseTerminalFont()}
              onPress={() => adjustTerminalFontSize(-1)}
              testID="terminal-font-decrease"
            />
            <Text
              testID="terminal-font-size"
              role="status"
              accessibilityLiveRegion="polite"
              class="min-w-10 text-center text-xs tabular-nums text-foreground"
            >
              {`${terminalFontSize()} px`}
            </Text>
            <UiButton
              size="xs"
              variant="secondary"
              label="A+"
              accessibilityLabel={terminalFontIncreaseLabel()}
              disabled={!canIncreaseTerminalFont()}
              onPress={() => adjustTerminalFontSize(1)}
              testID="terminal-font-increase"
            />
            <UiButton
              size="xs"
              variant="secondary"
              label="Reset"
              accessibilityLabel={`Reset terminal font size to default (${DEFAULT_TERMINAL_FONT_SIZE} px)`}
              disabled={terminalFontSize() === DEFAULT_TERMINAL_FONT_SIZE}
              onPress={resetTerminalFontSize}
              testID="terminal-font-reset"
            />
          </View>
        </View>
      </If>

      <If when={mobileKeyBarVisible()}>
        <View
          testID="terminal-mobile-keys"
          role="toolbar"
          accessibilityLabel="Terminal touch keys"
          class="shrink-0 border-t border-border bg-background px-2 py-1.5"
        >
          <View class="flex-row flex-wrap items-center gap-1">
            <Each of={mobileKeyActions()} key={(action) => action.key}>
              {(action) => (
                <Button
                  testID={`terminal-mobile-key-${action().key}`}
                  accessibilityLabel={action().accessibilityLabel}
                  selected={isMobileKeyActionSelected(action())}
                  disabled={mobileKeysDisabled()}
                  hitSlop={2}
                  onPress={() => handleMobileKeyAction(action())}
                  class="h-10 min-w-10 flex-row items-center justify-center rounded-md border border-border/70 bg-background px-2.5 text-xs font-medium text-foreground transition hover:bg-accent active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 selected:border-primary selected:bg-primary selected:text-primary-foreground"
                >
                  <Text
                    class="text-xs font-medium"
                    classList={{
                      "uppercase":
                        action().kind === "modifier" || action().kind === "clear",
                    }}
                  >
                    {action().label}
                  </Text>
                </Button>
              )}
            </Each>
            <Button
              testID="terminal-mobile-paste"
              accessibilityLabel="Paste clipboard into terminal"
              disabled={mobileKeysDisabled()}
              busy={mobilePasting()}
              hitSlop={2}
              onPress={() => void pasteTerminalClipboard()}
              class="h-10 min-w-10 flex-row items-center justify-center rounded-md border border-border/70 bg-background px-2.5 text-xs font-medium text-foreground transition hover:bg-accent active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
            >
              <Text class="text-xs font-medium uppercase">
                {mobilePasting() ? "Pasting…" : "Paste"}
              </Text>
            </Button>
          </View>
          <If when={pendingMobileModifier() !== null}>
            <Text
              testID="terminal-mobile-modifier-status"
              role="status"
              class="mt-1 text-[10px] text-muted-foreground"
            >
              {`${pendingMobileModifierLabel()} armed — tap a key or use the keyboard to combine`}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
