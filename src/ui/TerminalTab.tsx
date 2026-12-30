import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import type { TerminalId, TerminalSessionInfo } from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import { describeError } from "./logic";
import {
  EMPTY_TERMINAL_WRITE_CURSOR,
  planTerminalWrite,
  type TerminalWriteCursor,
} from "./terminalBufferSync";
import {
  createTerminalContextChip,
  type TerminalContextChip,
} from "./terminalContextChips";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import { HoverButton, UiIcon } from "./icons";

export interface TerminalTabProps {
  registry: ClientRegistry;
  onOpenFile?: ((path: string, line?: number) => void) | undefined;
  requestedTerminalId?: TerminalId | null | undefined;
  onTerminalOpened?: ((terminalId: TerminalId) => void) | undefined;
  onAttachTerminalContext?: ((chip: TerminalContextChip) => void) | undefined;
  onTerminalFocusChange?: ((focused: boolean) => void) | undefined;
  onOpenTopicOverview?: (() => void) | undefined;
}

const RESIZE_DEBOUNCE_MS = 50;

/**
 * Interactive workspace terminal backed by NSH's native `Terminal` emulator
 * and the server's `PtyManager`.
 */
export function TerminalTab(props: TerminalTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.threads().find((entry) => entry.id === tid) ?? null;
  });
  const activeTopic = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: threadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: store()?.projects(),
      fallbackProjectId: null,
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);
  const effectiveProjectRoot = computed(() => {
    const thread = activeThread();
    if (!isTopicLead() && thread?.workspace?.rootPath) return thread.workspace.rootPath;
    const pid = effectiveProjectId();
    if (pid === null) return null;
    return store()?.projects().find((entry) => entry.id === pid)?.workspaceRoot ?? null;
  });
  const normalizeRoot = (value: string) => value.replace(/\/+$/, "");
  const loadedScopeKey = signal<string | null>(null);
  let refreshGeneration = 0;
  const canOperate = computed(() =>
    props.registry.hasSessionScope(environmentId(), "orchestration:operate"),
  );

  const terminals = signal<TerminalSessionInfo[]>([]);
  const activeId = signal<TerminalId | null>(null);
  const titlesById = signal<Record<TerminalId, string>>({});
  const terminalRef = signal<TerminalRef | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);

  let lastScopeKey: string | null = null;
  let lastRef: TerminalRef | null = null;
  let writeCursor: TerminalWriteCursor = EMPTY_TERMINAL_WRITE_CURSOR;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingResize: { id: TerminalId; cols: number; rows: number } | null = null;
  let lastSentResizeKey: string | null = null;

  const clearResizeTimer = () => {
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer);
      resizeTimer = null;
    }
  };

  cleanup(() => {
    clearResizeTimer();
    props.onTerminalFocusChange?.(false);
  });

  effect(() => {
    if (activeSession() === null) {
      props.onTerminalFocusChange?.(false);
    }
  });

  const activeBuffer = computed(() => {
    const id = activeId();
    if (id === null) return null;
    return store()?.terminalBuffers()[id] ?? null;
  });

  const activeSession = computed(
    () => terminals().find((t) => t.id === activeId()) ?? null,
  );

  const attachActiveOutputToChat = () => {
    const callback = props.onAttachTerminalContext;
    const session = activeSession();
    const buffer = activeBuffer();
    if (callback === undefined || session === null || buffer === null) return;
    const tabTitle = titlesById()[session.id]?.trim() || session.id.slice(0, 8);
    const chip = createTerminalContextChip({
      terminalId: session.id,
      terminalLabel: tabTitle,
      rawOutput: buffer.output,
    });
    if (chip === null) {
      toast.info("Terminal output is empty.");
      return;
    }
    callback(chip);
    toast.success(`Attached ${tabTitle} output to chat`);
  };

  const flushResize = () => {
    const pending = pendingResize;
    if (pending === null || !canOperate()) return;
    const env = environmentId();
    const id = activeId();
    if (env === null || id === null || id !== pending.id) return;
    const generation = store()?.terminalBuffers()[id]?.sessionGeneration ?? null;
    if (generation === null) return;
    const key = `${id}:${generation}:${pending.cols}x${pending.rows}`;
    if (key === lastSentResizeKey) return;
    lastSentResizeKey = key;
    void props.registry.resizeTerminal(env, id, pending.cols, pending.rows);
  };

  const scheduleResize = (id: TerminalId, cols: number, rows: number) => {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
    const nextCols = Math.max(1, Math.trunc(cols));
    const nextRows = Math.max(1, Math.trunc(rows));
    pendingResize = { id, cols: nextCols, rows: nextRows };
    clearResizeTimer();
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      flushResize();
    }, RESIZE_DEBOUNCE_MS);
  };

  // Sync incremental output (or full reset + snapshot on session switch/replace/trim).
  effect(() => {
    const ref = terminalRef();
    const buffer = activeBuffer();
    const id = activeId();
    if (ref === null) {
      lastRef = null;
      writeCursor = EMPTY_TERMINAL_WRITE_CURSOR;
      return;
    }
    if (ref !== lastRef) {
      lastRef = ref;
      writeCursor = EMPTY_TERMINAL_WRITE_CURSOR;
    }
    const plan = planTerminalWrite(writeCursor, buffer);
    writeCursor = plan.nextCursor;
    if (plan.reset) {
      ref.reset();
    }
    if (plan.data.length > 0) {
      ref.write(plan.data);
    }
    if (id !== null && buffer?.sessionGeneration) {
      flushResize();
    }
  });

  const createdInScope = new Set<string>();
  let refreshedForRequest: string | null = null;

  const filterSessionsForScope = (list: TerminalSessionInfo[]): TerminalSessionInfo[] => {
    if (!isTopicLead()) return list;
    const expectedRoot = effectiveProjectRoot();
    if (expectedRoot === null || expectedRoot === "") return [];
    const normalizedExpected = normalizeRoot(expectedRoot);
    return list.filter(
      (session) =>
        createdInScope.has(session.id) || normalizeRoot(session.cwd) === normalizedExpected,
    );
  };

  const refresh = async () => {
    if (needsBoundProject()) {
      refreshGeneration += 1;
      terminals.set([]);
      activeId.set(null);
      error.set(null);
      return;
    }
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) {
      refreshGeneration += 1;
      terminals.set([]);
      activeId.set(null);
      return;
    }
    const mine = ++refreshGeneration;
    const expectedScope = lastScopeKey;
    try {
      const list = filterSessionsForScope(await props.registry.listTerminals(env, tid));
      if (mine !== refreshGeneration || expectedScope !== lastScopeKey) return;
      terminals.set(list);
      loadedScopeKey.set(expectedScope);
      const req = props.requestedTerminalId ?? null;
      const requestedMatch = req !== null ? list.find((t) => t.id === req) : undefined;
      const current = activeId();
      if (requestedMatch !== undefined) {
        activeId.set(requestedMatch.id);
        void props.registry.attachTerminal(env, tid, requestedMatch.id);
      } else if (current === null || !list.some((t) => t.id === current)) {
        const next = list[0]?.id ?? null;
        activeId.set(next);
        if (next !== null) void props.registry.attachTerminal(env, tid, next);
      }
    } catch (err) {
      if (mine !== refreshGeneration || expectedScope !== lastScopeKey) return;
      error.set(describeError(err));
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const pid = effectiveProjectId();
    const root = effectiveProjectRoot();
    const unbound = needsBoundProject();
    const key = JSON.stringify([env, tid, isTopicLead() ? pid : null, isTopicLead() ? root : null, unbound]);
    if (key !== lastScopeKey) {
      lastScopeKey = key;
      refreshGeneration += 1;
      createdInScope.clear();
      refreshedForRequest = null;
      loadedScopeKey.set(null);
      error.set(null);
      activeId.set(null);
      terminals.set([]);
      pendingResize = null;
      lastSentResizeKey = null;
      clearResizeTimer();
      if (unbound) {
        return;
      }
      void refresh();
    }
  });

  effect(() => {
    const req = props.requestedTerminalId ?? null;
    const env = environmentId();
    const tid = threadId();
    const loaded = loadedScopeKey();
    if (req === null || env === null || tid === null || needsBoundProject()) return;
    const reqKey = `${lastScopeKey}:${req}`;
    const matching = terminals().some((t) => t.id === req);
    if (loaded !== lastScopeKey || (!matching && refreshedForRequest !== reqKey)) {
      refreshedForRequest = reqKey;
      void refresh();
      return;
    }
    if (!isTopicLead() || matching) {
      activeId.set(req);
      void props.registry.attachTerminal(env, tid, req);
    }
    props.onTerminalOpened?.(req);
  });

  const selectTerminal = (id: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (activeId() !== id) {
      clearResizeTimer();
      pendingResize = null;
      lastSentResizeKey = null;
      activeId.set(id);
    }
    if (env !== null && tid !== null) {
      void props.registry.attachTerminal(env, tid, id);
    }
    if (canOperate()) {
      terminalRef()?.focus();
    }
  };

  const spawnTerminal = async () => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    const expectedScope = lastScopeKey;
    const expectedGen = refreshGeneration;
    busy.set(true);
    error.set(null);
    try {
      const cols = pendingResize?.cols ?? 100;
      const rows = pendingResize?.rows ?? 28;
      const created = await props.registry.createTerminal(env, tid, { cols, rows });
      if (
        expectedScope !== lastScopeKey ||
        expectedGen !== refreshGeneration ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      createdInScope.add(created.id);
      terminals.update((prev) => [...prev.filter((t) => t.id !== created.id), created]);
      clearResizeTimer();
      pendingResize = null;
      lastSentResizeKey = null;
      activeId.set(created.id);
      void props.registry.attachTerminal(env, tid, created.id);
      if (canOperate()) {
        setTimeout(() => terminalRef()?.focus(), 0);
      }
    } catch (err) {
      if (expectedScope !== lastScopeKey || expectedGen !== refreshGeneration) return;
      const message = describeError(err);
      error.set(message);
      toast.error(message);
    } finally {
      busy.set(false);
    }
  };

  const closeTerminal = async (id: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.registry.deleteTerminal(env, tid, id);
      const nextList = terminals().filter((t) => t.id !== id);
      terminals.set(nextList);
      titlesById.update((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (activeId() === id) {
        clearResizeTimer();
        pendingResize = null;
        lastSentResizeKey = null;
        activeId.set(nextList[0]?.id ?? null);
      }
    } catch (err) {
      const message = describeError(err);
      error.set(message);
      toast.error(message);
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="terminal-tab" class="flex-1 min-h-0 flex-col bg-background">
      <If
        when={!needsBoundProject()}
        else={
          <Empty testID="terminal-topic-unbound-empty" class="flex-1 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="terminal" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="Bind a project to this Topic" />
              <EmptyDescription description="Bind a project to this Topic to open a workspace terminal." />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  onPress={() => props.onOpenTopicOverview?.()}
                  testID="terminal-topic-lead-open-overview"
                />
              </EmptyContent>
            </If>
          </Empty>
        }
      >
      <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5">
        <Scroll horizontal scrollbar={false} class="flex-1 min-w-0">
          <View class="flex-row items-center gap-1">
            {() =>
              terminals().map((item) => {
                const selected = activeId() === item.id;
                const tabTitle = titlesById()[item.id]?.trim() || item.id.slice(0, 8);
                return (
                  <View
                    class="max-w-52 shrink-0 flex-row items-center gap-0.5 overflow-hidden rounded-md border px-1 py-0.5"
                    classList={{
                      "border-border bg-accent/70": selected,
                      "border-transparent hover:bg-muted/60": !selected,
                    }}
                  >
                    <Tooltip
                      trigger={
                        <View
                          role="button"
                          focusable
                          accessibilityLabel={tabTitle}
                          onPress={() => selectTerminal(item.id)}
                          class="h-5 max-w-44 min-w-0 flex-row items-center overflow-hidden rounded px-1.5 hover:bg-accent/50"
                        >
                          <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                            {tabTitle}
                          </Text>
                        </View>
                      }
                    >
                      <TooltipContent text={tabTitle} />
                    </Tooltip>
                    {canOperate() ? (
                      <Tooltip
                        trigger={
                          <HoverButton
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy()}
                            accessibilityLabel="Close terminal"
                            onPress={() => void closeTerminal(item.id)}
                            class="size-4 shrink-0"
                          ><UiIcon name="x" class="size-3 shrink-0 text-current" /></HoverButton>
                        }
                      >
                        <TooltipContent text="Close terminal" />
                      </Tooltip>
                    ) : null}
                  </View>
                );
              })
            }
          </View>
        </Scroll>
        <If when={activeBuffer()?.exited === true}>
          <Badge
            variant="outline"
            label={
              activeBuffer()?.exitCode !== null && activeBuffer()?.exitCode !== undefined
                ? `exited (${activeBuffer()!.exitCode})`
                : "exited"
            }
            class="h-5 shrink-0 px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
          />
        </If>
        <If when={busy()}>
          <Spinner class="size-3.5 shrink-0 text-muted-foreground" />
        </If>
        <If when={activeSession() !== null && props.onAttachTerminalContext !== undefined}>
          <Tooltip
            side="bottom"
            delayDuration={400}
            trigger={
              <HoverButton
                variant="ghost"
                size="xs"
                label="Attach to chat"
                disabled={busy() || (activeBuffer()?.output ?? "").trim() === ""}
                accessibilityLabel="Attach terminal output to chat"
                onPress={attachActiveOutputToChat}
                testID="terminal-attach-to-chat"
                class="h-6 shrink-0 px-2 text-xs"
                leading={<UiIcon name="paperclip" class="size-3 shrink-0 text-current" />}
               />
            }
          >
            <TooltipContent text="Attach recent terminal output (up to 80 lines) to chat" />
          </Tooltip>
        </If>
        {() =>
          canOperate() ? (
            <Tooltip
              trigger={
                <HoverButton
                  variant="ghost"
                  size="icon-xs"
                  disabled={busy()}
                  accessibilityLabel="New terminal"
                  onPress={() => void spawnTerminal()}
                  testID="terminal-new"
                ><UiIcon name="plus" class="size-3 shrink-0 text-current" /></HoverButton>
              }
            >
              <TooltipContent text="New terminal" />
            </Tooltip>
          ) : null
        }
      </View>

      {() =>
        error() !== null ? (
          <View class="shrink-0 px-2.5 pt-2">
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={error()} />
            </Alert>
          </View>
        ) : null
      }

      {() =>
        activeSession() === null ? (
          <Empty class="flex-1 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="terminal" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="No active terminal" />
              <EmptyDescription description="Interactive PTY shell for this workspace." />
            </EmptyHeader>
            {canOperate() ? (
              <EmptyContent>
                <HoverButton
                  variant="secondary"
                  size="sm"
                  label="New terminal"
                  disabled={busy()}
                  onPress={() => void spawnTerminal()}
                  leading={<UiIcon name="plus" class="size-3.5 shrink-0 text-current" />}
                 />
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <View
            class="flex-1 min-h-0 flex-col bg-background"
            onFocusIn={() => props.onTerminalFocusChange?.(true)}
            onFocusOut={() => props.onTerminalFocusChange?.(false)}
          >
            <Terminal
              ref={(el) => {
                terminalRef.set(el);
              }}
              testID="terminal-output"
              accessibilityLabel={
                activeSession() !== null
                  ? `Terminal ${titlesById()[activeSession()!.id]?.trim() || activeSession()!.id.slice(0, 8)}`
                  : "Terminal"
              }
              scrollback={2000}
              fontSize={12}
              lineHeight={17}
              cursorBlink
              readOnly={!canOperate()}
              onData={({ data }) => {
                if (!canOperate()) return;
                const env = environmentId();
                const id = activeId();
                if (env === null || id === null) return;
                void props.registry.sendTerminalInput(env, id, data);
              }}
              onResize={({ cols, rows }) => {
                if (!canOperate()) return;
                const id = activeId();
                if (id === null) return;
                scheduleResize(id, cols, rows);
              }}
              onTitleChange={({ title }) => {
                const id = activeId();
                if (id === null) return;
                titlesById.update((prev) =>
                  prev[id] === title ? prev : { ...prev, [id]: title },
                );
              }}
              class="flex-1 min-h-0 w-full bg-background px-3 py-2 text-foreground"
            />
          </View>
        )
      }
      </If>
    </View>
  );
}
