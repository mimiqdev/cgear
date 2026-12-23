import {
  cleanup,
  colorScheme,
  computed,
  effect,
  Scroll,
  setColorScheme,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { AlertDialog, Button, Terminal, type TerminalRef } from "nsh/base";

import type {
  EnvironmentId,
  TerminalId,
  TerminalSessionInfo,
  ThreadId,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { describeError } from "./logic";
import { UiErrorBanner, UiButton } from "./primitives";
import {
  EMPTY_TERMINAL_OUTPUT_CURSOR,
  MAX_TERMINALS_PER_GROUP,
  activateGroupInLayout,
  activateTerminalInLayout,
  addTerminalAsNewGroup,
  addTerminalToActiveGroup,
  canSplitActiveGroup,
  createEmptyTerminalLayout,
  normalizeTerminalLayout,
  planTerminalOutputSync,
  readTerminalLayout,
  reconcileTerminalLayout,
  removeTerminalFromLayout,
  resolveTerminalStorage,
  terminalGroupLabel,
  terminalLabel,
  terminalLayoutsEqual,
  terminalThreadKey,
  visibleTerminalIds,
  writeTerminalLayout,
  type TerminalLayoutState,
  type TerminalOutputCursor,
  type TerminalSplitDirection,
  type TerminalStorageLike,
} from "./terminalPanes";
import { terminalPaletteForScheme } from "./terminalTheme";

export interface TerminalTabProps {
  registry: ClientRegistry;
  storage?: TerminalStorageLike;
  requestedTerminalId?: TerminalId | null;
  onTerminalOpened?: () => void;
}

interface AttachedTerminal {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function TerminalPane(props: {
  terminalId: TerminalId;
  label: string;
  active: boolean;
  running: boolean;
  first: boolean;
  splitDirection: TerminalSplitDirection;
  store: EnvironmentStore;
  onActivate: () => void;
  onData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
}) {
  let terminalApi: TerminalRef | null = null;
  let cursor: TerminalOutputCursor = EMPTY_TERMINAL_OUTPUT_CURSOR;
  let lastSentCols = 0;
  let lastSentRows = 0;
  const apiRevision = signal(0);
  const buffer = computed(
    () => props.store.terminalBuffers()[props.terminalId] ?? null,
  );
  const exited = computed(() => buffer()?.exited === true);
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

  effect(() => {
    apiRevision();
    const api = terminalApi;
    if (api === null || !props.active || readOnly()) return;
    api.focus();
  });

  cleanup(() => {
    terminalApi = null;
  });

  return (
    <View
      testID={`terminal-pane-${props.terminalId}`}
      class="flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-background"
      classList={{
        "border-primary/70": props.active,
        "border-border/70": !props.active,
        "border-l": !props.first && props.splitDirection !== "vertical",
        "border-t": !props.first && props.splitDirection === "vertical",
      }}
      onPressDown={() => props.onActivate()}
      onFocusIn={() => props.onActivate()}
    >
      <View class="flex-1 min-h-0 min-w-0 p-1">
        <Terminal
          ref={(api) => {
            if (api === null || api === undefined) {
              terminalApi = null;
              return;
            }
            terminalApi = api;
            cursor = EMPTY_TERMINAL_OUTPUT_CURSOR;
            lastSentCols = 0;
            lastSentRows = 0;
            apiRevision.update((value) => value + 1);
          }}
          testID={`terminal-surface-${props.terminalId}`}
          accessibilityLabel={props.label}
          fontSize={13}
          lineHeight={18}
          readOnly={readOnly()}
          palette={palette()}
          class="flex-1 min-h-0 min-w-0"
          onData={(event) => {
            if (event.data !== "") props.onData(event.data);
          }}
          onResize={(event) => {
            if (event.cols < 1 || event.rows < 1) return;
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

  const terminals = signal<TerminalSessionInfo[]>([]);
  const layout = signal<TerminalLayoutState>(createEmptyTerminalLayout());
  const layoutReady = signal(false);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const creating = signal(false);
  const closingId = signal<TerminalId | null>(null);
  const confirmingCloseId = signal<TerminalId | null>(null);

  let currentContextKey: string | null = null;
  let contextEpoch = 0;
  let listGeneration = 0;
  let listController: AbortController | null = null;
  let persistedLayoutForContext: TerminalLayoutState = createEmptyTerminalLayout();
  const attached = new Map<TerminalId, AttachedTerminal>();

  const isCurrentContext = (env: EnvironmentId, tid: ThreadId, epoch: number) =>
    epoch === contextEpoch &&
    environmentId() === env &&
    threadId() === tid;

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
      terminals.set(list);
      const base = layoutReady() ? layout() : persistedLayoutForContext;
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
    const key = env !== null && tid !== null ? terminalThreadKey(env, tid) : "";
    const requested = props.requestedTerminalId;
    if (key === currentContextKey) {
      if (requested && env && tid) void loadTerminals(env, tid, contextEpoch);
      return;
    }
    currentContextKey = key;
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
    confirmingCloseId.set(null);
    persistedLayoutForContext =
      env !== null && tid !== null
        ? readTerminalLayout(storage, env, tid)
        : createEmptyTerminalLayout();
    if (env !== null && tid !== null) {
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

  cleanup(() => {
    listController?.abort();
    listController = null;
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

  const labelFor = (terminalId: TerminalId): string => {
    const index = layout().terminalIds.indexOf(terminalId);
    return terminalLabel(terminalId, Math.max(0, index));
  };

  const refreshTerminals = () => {
    const env = environmentId();
    const tid = threadId();
    if (env !== null && tid !== null) {
      void loadTerminals(env, tid, contextEpoch);
    }
  };

  const activateTerminal = (terminalId: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const next = activateTerminalInLayout(layout(), terminalId);
    if (terminalLayoutsEqual(next, layout())) return;
    commitLayout(env, tid, contextEpoch, next);
  };

  const activateGroup = (groupId: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const next = activateGroupInLayout(layout(), groupId);
    if (terminalLayoutsEqual(next, layout())) return;
    commitLayout(env, tid, contextEpoch, next);
  };

  const createTerminalInLayout = async (
    mode: "new" | "split",
    direction: TerminalSplitDirection = "horizontal",
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || creating()) return;
    if (mode === "split" && !canSplitActiveGroup(layout())) return;
    const epoch = contextEpoch;
    const active = activeTerminal();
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
    } catch (createError) {
      if (isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(createError));
      }
    } finally {
      if (contextEpoch === epoch) creating.set(false);
    }
  };

  const closeTerminal = async (terminalId: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || closingId() !== null) return;
    const epoch = contextEpoch;
    closingId.set(terminalId);
    actionError.set(null);
    try {
      await props.registry.deleteTerminal(env, tid, terminalId);
      if (!isCurrentContext(env, tid, epoch)) return;
      store()?.clearTerminalBuffer(terminalId);
      terminals.update((list) => list.filter((entry) => entry.id !== terminalId));
      commitLayout(env, tid, epoch, removeTerminalFromLayout(layout(), terminalId));
    } catch (deleteError) {
      if (isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(deleteError));
      }
    } finally {
      if (contextEpoch === epoch) closingId.set(null);
    }
  };

  const requestCloseTerminal = async (terminalId: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (
      env === null ||
      tid === null ||
      closingId() !== null ||
      confirmingCloseId() !== null
    ) {
      return;
    }
    const epoch = contextEpoch;
    const info = terminals().find((entry) => entry.id === terminalId) ?? null;
    const exited = store()?.terminalBuffers()[terminalId]?.exited === true;
    if (info === null || !info.running || exited) {
      await closeTerminal(terminalId);
      return;
    }
    confirmingCloseId.set(terminalId);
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
        isCurrentContext(env, tid, epoch) &&
        closingId() === null
      ) {
        await closeTerminal(terminalId);
      }
    } catch {
      // A dialog that cannot be shown leaves the terminal open.
    } finally {
      if (confirmingCloseId() === terminalId) confirmingCloseId.set(null);
    }
  };

  const handleInput = (terminalId: TerminalId, data: string) => {
    const env = environmentId();
    if (env === null) return;
    const epoch = contextEpoch;
    const tid = threadId();
    void props.registry.sendTerminalInput(env, terminalId, data).catch((sendError) => {
      if (tid !== null && isCurrentContext(env, tid, epoch)) {
        actionError.set(describeError(sendError));
      }
    });
  };

  const handleResize = (terminalId: TerminalId, cols: number, rows: number) => {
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
          <UiButton
            size="xs"
            variant="secondary"
            label={loading() ? "Refreshing…" : "Refresh"}
            disabled={loading()}
            onPress={refreshTerminals}
            testID="terminal-refresh"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label="Split right"
            accessibilityLabel={splitHorizontalLabel()}
            disabled={
              !canSplit() || creating() || closingId() !== null || confirmingCloseId() !== null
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
              !canSplit() || creating() || closingId() !== null || confirmingCloseId() !== null
            }
            onPress={() => void createTerminalInLayout("split", "vertical")}
            testID="terminal-split-vertical"
          />
          <UiButton
            size="xs"
            variant="primary"
            label={creating() ? "Creating…" : "New terminal"}
            busy={creating()}
            disabled={creating()}
            onPress={() => void createTerminalInLayout("new")}
            testID="terminal-new"
          />
          <UiButton
            size="xs"
            variant="ghost"
            label={closingId() !== null ? "Closing…" : "Close"}
            accessibilityLabel="Close active terminal"
            disabled={
              activeTerminal() === null ||
              closingId() !== null ||
              confirmingCloseId() !== null
            }
            onPress={() => {
              const active = activeTerminal();
              if (active !== null) void requestCloseTerminal(active.id);
            }}
            testID="terminal-close-active"
          />
        </View>
      </View>

      <View class="flex-1 min-h-0 gap-2 p-2">
        <UiErrorBanner message={error()} />
        <UiErrorBanner message={actionError()} />

        <If when={layout().terminalIds.length === 0}>
          <View class="flex-1 items-center justify-center rounded-md border border-dashed border-border p-4">
            <Text
              testID="terminal-empty"
              class="text-center text-xs text-muted-foreground"
            >
              {loading()
                ? "Loading terminals…"
                : "No terminals yet. Create one to start an interactive shell."}
            </Text>
          </View>
        </If>

        <If when={layout().terminalIds.length > 0 && store() !== null}>
          <View class="flex-1 min-h-0 flex-row gap-1.5">
            <View
              testID="terminal-pane-grid"
              class="flex-1 min-w-0 min-h-0"
              classList={{
                "flex-col": splitDirection() === "vertical",
                "flex-row": splitDirection() !== "vertical",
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
                  const first = computed(() => visibleIds().indexOf(id()) === 0);
                  return (
                    <If when={terminal()}>
                      {(entry) => (
                        <TerminalPane
                          terminalId={id()}
                          label={labelFor(id())}
                          active={layout().activeTerminalId === id()}
                          running={entry().running}
                          first={first()}
                          splitDirection={splitDirection()}
                          store={store() as EnvironmentStore}
                          onActivate={() => activateTerminal(id())}
                          onData={(data) => handleInput(id(), data)}
                          onResize={(cols, rows) => handleResize(id(), cols, rows)}
                        />
                      )}
                    </If>
                  );
                }}
              </Each>
            </View>

            <If when={hasSidebar()}>
              <View
                testID="terminal-sidebar"
                class="w-36 shrink-0 min-h-0 flex-col border border-border/70 bg-muted/10"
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
                            testID={`terminal-group-${group().id}`}
                            accessibilityLabel={`Show ${terminalGroupLabel(group())} group`}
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
                            const exited = computed(
                              () =>
                                store()?.terminalBuffers()[terminalId()]?.exited === true,
                            );
                            const running = computed(
                              () => info()?.running === true && !exited(),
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
                                  onPress={() => activateTerminal(terminalId())}
                                  accessibilityLabel={`Select ${label()}`}
                                  testID={`terminal-select-${terminalId()}`}
                                  class="flex-1 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 py-1 hover:bg-accent"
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
                                <UiButton
                                  size="xs"
                                  variant="ghost"
                                  label={closingId() === terminalId() ? "Closing…" : "Close"}
                                  accessibilityLabel={`Close ${label()}`}
                                  busy={closingId() === terminalId()}
                                  disabled={
                                    closingId() !== null || confirmingCloseId() !== null
                                  }
                                  onPress={() => void requestCloseTerminal(terminalId())}
                                  testID={`terminal-close-${terminalId()}`}
                                />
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
          </View>
        </If>
      </View>
    </View>
  );
}
