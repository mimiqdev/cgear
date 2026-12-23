import { untracked, cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Menu, MenuItem, MenuSeparator, Tab, Tabs } from "nsh/base";


import type { ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import { UiIcon, UiIconButton, type IconName } from "./icons";
import { describeError, runtimeModeLabel } from "./logic";
import {
  isSubagentStatusActive,
  SideThreadPane,
  SubagentsTab,
  summarizeSubagents,
  type SubagentListEntry,
} from "./SubagentsTab";
import { TerminalTab } from "./TerminalTab";
import {
  createRightPanelSessionCache,
  DEFAULT_BUILT_IN_SURFACE,
  MAX_CLOSED_SURFACES,
  type AnyRightPanelSurface,
  type WebStorageLike,
} from "./workspaceLayout";

export type RightPanelSurface = AnyRightPanelSurface;

export interface RightPanelProps {
  registry: ClientRegistry;
  onClose?: () => void;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  panelMode?: "inline" | "overlay";
  onResetWidth?: () => void;
  requestedFilePath?: string | null;
  requestedFileLine?: number;
  onClearRequestedFile?: () => void;
  requestedSubagent?: { threadId: ThreadId | null } | null;
  onClearRequestedSubagent?: () => void;
  onOpenFile?: (path: string) => void;
  autoFocusOnMount?: boolean;
  storage?: WebStorageLike;
  sessionCache?: ReturnType<typeof createRightPanelSessionCache>;
}

const DEFAULT_SURFACE: RightPanelSurface = DEFAULT_BUILT_IN_SURFACE;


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
    case "peers":
      return "server";
  }
}

function surfaceTestId(surface: RightPanelSurface): string {
  switch (surface.kind) {
    case "changes":
    case "files":
    case "subagents":
    case "terminal":
    case "peers":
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
    return env && parent ? JSON.stringify([env, parent]) : null;
  };
  const loadState = (key: string | null) => {
    const state = sessionCache.load(key);
    const parent = threadId();
    const current = store();
    const children = new Set(summarizeSubagents(current, parent).entries.map(entry => entry.id));
    const valid = (surface: RightPanelSurface) =>
      surface.kind !== "thread" || (parent !== null && (
        children.has(surface.threadId) ||
        current?.threads().some(t => t.id === surface.threadId && t.lineage.parentThreadId === parent)
      ));
    const tabs = state.surfaces.filter(valid);
    if (!tabs.length) tabs.push(DEFAULT_SURFACE);
    return {
      surfaces: tabs,
      activeSurfaceId: tabs.some(tab => tab.id === state.activeSurfaceId)
        ? state.activeSurfaceId : tabs[0]!.id,
      closedSurfaces: state.closedSurfaces.filter(valid),
    };
  };
  let loadedKey = contextKey();
  const initial = loadState(loadedKey);
  const surfaces = signal<RightPanelSurface[]>(initial.surfaces);
  const activeSurfaceId = signal<string>(initial.activeSurfaceId);
  const closedSurfaces = signal<RightPanelSurface[]>(initial.closedSurfaces);
  const hoveredTabId = signal<string | null>(null);
  const focusedTabId = signal<string | null>(null);
  const tabRefs = new Map<string, { focus: () => void }>();

  const changedFileCount = signal(0);
  effect(() => {
    const key = contextKey();
    if (key !== loadedKey) {
      const next = untracked(() => loadState(key));
      loadedKey = key;
      changedFileCount.set(0);
      hoveredTabId.set(null);
      focusedTabId.set(null);
      surfaces.set(next.surfaces);
      activeSurfaceId.set(next.activeSurfaceId);
      closedSurfaces.set(next.closedSurfaces);
    }
    sessionCache.save(key, {
      surfaces: surfaces(),
      activeSurfaceId: activeSurfaceId(),
      closedSurfaces: closedSurfaces(),
    });
  });

  let disposed = false;
  cleanup(() => {
    disposed = true;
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

  const openOrActivateSurface = (surface: RightPanelSurface) => {
    const current = surfaces();
    if (!current.some((entry) => entry.id === surface.id)) {
      surfaces.set([...current, surface]);
    }
    closedSurfaces.update((stack) => stack.filter((entry) => entry.id !== surface.id));
    activeSurfaceId.set(surface.id);
  };

  const closeSurface = (surfaceId: string) => {
    const current = surfaces();
    const index = current.findIndex((entry) => entry.id === surfaceId);
    if (index === -1) return;
    const closing = current[index]!;
    const wasActive = activeSurfaceId() === surfaceId;
    const next = current.filter((entry) => entry.id !== surfaceId);
    if (next.length === 0) {
      if (closing.id !== DEFAULT_SURFACE.id) {
        closedSurfaces.update((stack) =>
          [...stack.filter((entry) => entry.id !== closing.id), closing].slice(
            -MAX_CLOSED_SURFACES,
          ),
        );
      }
      surfaces.set([DEFAULT_SURFACE]);
      activeSurfaceId.set(DEFAULT_SURFACE.id);
      props.onClose?.();
      return;
    }
    closedSurfaces.update((stack) =>
      [...stack.filter((entry) => entry.id !== closing.id), closing].slice(
        -MAX_CLOSED_SURFACES,
      ),
    );
    surfaces.set(next);
    if (wasActive) {
      const nextActiveId = next[Math.min(index, next.length - 1)]!.id;
      activeSurfaceId.set(nextActiveId);
      queueMicrotask(() => {
        try {
          tabRefs.get(nextActiveId)?.focus();
        } catch {
          // Ignore focus failures on non-interactive hosts.
        }
      });
    }
  };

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
      case "peers":
        return "Peers";
      case "thread": {
        const entry = subagentById().get(surface.threadId);
        const thread = store()?.threads().find((t) => t.id === surface.threadId);
        return thread?.title || entry?.title || "Subagent";
      }
    }
  };

  const isThreadSurfaceRunning = (subId: ThreadId): boolean => {
    const entry = subagentById().get(subId);
    if (entry !== undefined) return isSubagentStatusActive(entry.status);
    const thread = store()?.threads().find((t) => t.id === subId);
    return thread?.status === "running" || thread?.status === "waiting_approval";
  };

  const isThreadSurfaceWaiting = (subId: ThreadId): boolean => {
    const entry = subagentById().get(subId);
    if (entry !== undefined) return entry.status === "waiting_approval";
    const thread = store()?.threads().find((t) => t.id === subId);
    return thread?.status === "waiting_approval";
  };

  effect(() => {
    const requested = props.requestedFilePath ?? null;
    if (requested !== null) {
      openOrActivateSurface({ id: "files", kind: "files" });
    }
  });

  effect(() => {
    const requested = props.requestedSubagent ?? null;
    if (requested !== null) {
      openOrActivateSurface(requested.threadId === null
        ? { id: "subagents", kind: "subagents" }
        : threadSurface(requested.threadId));
      props.onClearRequestedSubagent?.();
    }
  });

  const activeSurface = computed<RightPanelSurface>(
    () => surfaces().find((entry) => entry.id === activeSurfaceId()) ?? surfaces()[0] ?? DEFAULT_SURFACE,
  );
  const activeThreadSurfaceId = computed<ThreadId | null>(() => {
    const surface = activeSurface();
    return surface.kind === "thread" ? surface.threadId : null;
  });

  const reopenClosedTab = () => {
    const openIds = new Set(surfaces().map((entry) => entry.id));
    const stack = closedSurfaces();
    const activeParentId = threadId();
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const candidate = stack[i]!;
      if (openIds.has(candidate.id)) continue;
      if (candidate.kind === "thread") {
        const existsInSubagents = subagentById().has(candidate.threadId);
        const shell = store()?.threads().find((t) => t.id === candidate.threadId);
        if (!existsInSubagents && shell?.lineage.parentThreadId !== activeParentId) {
          continue;
        }
      }
      closedSurfaces.set(stack.slice(0, i));
      openOrActivateSurface(candidate);
      return;
    }
    closedSurfaces.set([]);
  };

  const addChoices = computed(() => {
    const items: { surface: RightPanelSurface; label: string; icon: IconName }[] = [
      { surface: { id: "changes", kind: "changes" }, label: "Changes", icon: "gitBranch" },
      { surface: { id: "files", kind: "files" }, label: "Files", icon: "fileCode" },
      { surface: { id: "subagents", kind: "subagents" }, label: "Subagents", icon: "bot" },
      { surface: { id: "terminal", kind: "terminal" }, label: "Terminal", icon: "terminal" },
      { surface: { id: "peers", kind: "peers" }, label: "Peers", icon: "server" },
    ];
    for (const entry of subagentSummary().entries.slice(0, 8)) {
      items.push({ surface: threadSurface(entry.id), label: entry.title, icon: "bot" });
    }
    return items;
  });
  const menuRow = "flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent focus:bg-accent";

  return (
    <View
      class="h-full min-h-0 flex-col overflow-hidden bg-background text-foreground"
      classList={{
        "border-l border-border/60": !props.maximized && props.panelMode !== "overlay",
      }}
    >
      <View class="h-[52px] shrink-0 border-b border-border/60 bg-background px-2 flex-row items-center justify-between gap-1">
        <Scroll
          horizontal
          scrollbar={false}
          class="flex-1 min-w-0"
          contentClass="flex-row items-center gap-0.5 pr-1"
        >
          <Tabs
            orientation="horizontal"
            class="flex-row items-center gap-0.5"
            accessibilityLabel="Inspector sections"
          >
            <Each of={surfaces()} key={(surface) => surface.id}>
              {(surface) => {
                const isActive = computed(() => activeSurface().id === surface().id);
                const isHovered = computed(() => hoveredTabId() === surface().id);
                const isFocused = computed(() => focusedTabId() === surface().id);
                const label = computed(() => surfaceTitle(surface()));
                const threadRunning = computed(() => {
                  const s = surface();
                  return s.kind === "thread" && isThreadSurfaceRunning(s.threadId);
                });
                const threadWaiting = computed(() => {
                  const s = surface();
                  return s.kind === "thread" && isThreadSurfaceWaiting(s.threadId);
                });
                return (
                  <View
                    onMouseEnter={() => hoveredTabId.set(surface().id)}
                    onMouseLeave={() => {
                      if (hoveredTabId() === surface().id) hoveredTabId.set(null);
                    }}
                    onFocusIn={() => focusedTabId.set(surface().id)}
                    onFocusOut={() => {
                      if (focusedTabId() === surface().id) focusedTabId.set(null);
                    }}
                    class="h-7 shrink-0 flex-row items-center rounded-md transition"
                    classList={{
                      "bg-accent text-foreground": isActive(),
                      "text-muted-foreground hover:bg-accent/60 hover:text-foreground":
                        !isActive(),
                    }}
                  >
                    <Tab
                      ref={(el) => {
                        const id = surface().id;
                        if (el !== null) tabRefs.set(id, el);
                        else tabRefs.delete(id);
                      }}
                      selected={isActive()}
                      onPress={() => activeSurfaceId.set(surface().id)}
                      testID={surfaceTestId(surface())}
                      class="h-7 shrink-0 flex-row items-center gap-1 rounded-md pl-1.5 pr-1 active:opacity-80"
                    >
                      <UiIcon
                        name={surfaceIcon(surface().kind)}
                        class={
                          isActive()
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
                        style={surface().kind === "thread" ? { maxWidth: 120 } : undefined}
                      >
                        {label()}
                      </Text>
                      <If when={surface().kind === "changes" && changedFileCount() > 0}>
                        <View
                          class="shrink-0 flex-row items-center justify-center rounded-full bg-muted px-1"
                          style={{ minWidth: 16, height: 16 }}
                          testID="inspector-changes-count"
                        >
                          <Text class="text-[10px] font-mono leading-none text-muted-foreground">
                            {changedFileCount() > 99 ? "99+" : String(changedFileCount())}
                          </Text>
                        </View>
                      </If>
                      <If when={surface().kind === "subagents" && subagentBadgeCount() > 0}>
                        <View
                          class="shrink-0 flex-row items-center justify-center rounded-full px-1"
                          classList={{
                            "bg-sky-500/20": subagentBadgeRunning(),
                            "bg-muted": !subagentBadgeRunning(),
                          }}
                          style={{ minWidth: 16, height: 16 }}
                          testID="inspector-subagents-count"
                        >
                          <Text
                            class="text-[10px] font-mono leading-none"
                            classList={{
                              "text-sky-700 dark:text-sky-300": subagentBadgeRunning(),
                              "text-muted-foreground": !subagentBadgeRunning(),
                            }}
                          >
                            {subagentBadgeCount() > 99 ? "99+" : String(subagentBadgeCount())}
                          </Text>
                        </View>
                      </If>
                    </Tab>
                    <Button
                      onPress={() => closeSurface(surface().id)}
                      accessibilityLabel={`Close ${label()}`}
                      testID={`inspector-tab-close-${surface().id}`}
                      class="mr-0.5 size-4 shrink-0 items-center justify-center rounded-sm transition hover:bg-background/80 active:opacity-70"
                      classList={{
                        "opacity-75 hover:opacity-100": isActive() || isHovered() || isFocused(),
                        "opacity-0": !isActive() && !isHovered() && !isFocused(),
                      }}
                    >
                      <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
                    </Button>
                  </View>
                );
              }}
            </Each>
          </Tabs>
          <Menu
            align="end"
            popupClass="w-56 rounded-lg border border-border bg-popover p-1 shadow-lg"
            trigger={
              <Button
                class="size-6 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                accessibilityLabel="Add panel surface"
                testID="right-panel-add-surface"
              >
                <UiIcon name="plus" class="size-3.5 tint-muted-foreground" />
              </Button>
            }
          >
            <Each of={addChoices()} key={(choice) => choice.surface.id}>
              {(choice) => (
                <MenuItem
                  class={menuRow}
                  checked={surfaces().some((entry) => entry.id === choice().surface.id)}
                  testID={`right-panel-add-${choice().surface.id}`}
                  onSelect={() => openOrActivateSurface(choice().surface)}
                >
                  <UiIcon name={choice().icon} class="size-3.5 tint-muted-foreground" />
                  <Text class="flex-1 truncate text-sm text-foreground">{choice().label}</Text>
                </MenuItem>
              )}
            </Each>
            <If when={closedSurfaces().length > 0 || props.onResetWidth !== undefined}>
              <MenuSeparator class="my-1 h-px bg-border" />
            </If>
            <If when={closedSurfaces().length > 0}>
              <MenuItem class={menuRow} onSelect={reopenClosedTab}>
                <Text class="text-sm text-foreground">Reopen closed tab</Text>
              </MenuItem>
            </If>
            <If when={props.onResetWidth !== undefined}>
              <MenuItem class={menuRow} onSelect={() => props.onResetWidth?.()}>
                <Text class="text-sm text-foreground">Reset panel width</Text>
              </MenuItem>
            </If>
          </Menu>
        </Scroll>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <If when={props.onToggleMaximize !== undefined}>
            <UiIconButton
              icon={props.maximized ? "minimize2" : "maximize2"}
              size="xs"
              accessibilityLabel={props.maximized ? "Restore panel width" : "Maximize panel"}
              onPress={() => props.onToggleMaximize?.()}
              testID="right-panel-maximize"
            />
          </If>
          <If when={props.onClose !== undefined}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Close inspector"
              onPress={() => props.onClose?.()}
              testID="inspector-close"
            />
          </If>
        </View>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0">
          <If when={activeSurface().kind === "changes"}>
            <ChangesTab
              registry={props.registry}
              onChangedFileCount={(count) => changedFileCount.set(count)}
            />
          </If>
          <If when={activeSurface().kind === "files"}>
            <FilesTab
              registry={props.registry}
              requestedFilePath={props.requestedFilePath ?? null}
              requestedFileLine={props.requestedFileLine}
              onFileOpened={() => props.onClearRequestedFile?.()}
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
              onOpenFile={props.onOpenFile}
            />
          </If>
          <If when={activeSurface().kind === "terminal"}>
            <TerminalTab registry={props.registry} />
          </If>
          <If when={activeSurface().kind === "peers"}>
            <PeersPanel registry={props.registry} />
          </If>
          <If when={activeThreadSurfaceId()}>
            {(subId) => (
              <SideThreadPane
                registry={props.registry}
                threadId={subId()}
                onBackToSubagents={() => openOrActivateSurface({ id: "subagents", kind: "subagents" })}
                onOpenInMainView={(targetId) => props.registry.selectThread(targetId)}
                onClose={() => closeSurface(`thread:${subId()}`)}
                onOpenFile={props.onOpenFile}
              />
            )}
          </If>
        </View>
      </If>

      <If when={!ready()}>
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-center text-xs text-muted-foreground">
            Select a thread to inspect its changes, files, terminals, and peers.
          </Text>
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
      <View class="shrink-0 h-10 border-b border-border/60 px-2 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-muted-foreground">
            {`Peers (${peers().length})`}
          </Text>
        </View>
        <UiIconButton
          icon="refresh"
          size="xs"
          accessibilityLabel="Refresh peer links"
          disabled={loading()}
          onPress={() => void load()}
          testID="peers-refresh"
        />
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-0.5">
        <If when={error() !== null}>
          <Text class="px-2 py-1 text-xs text-red-700 dark:text-red-300 select-text">
            {error()}
          </Text>
        </If>

        <If when={loading() && peers().length === 0}>
          <Text class="px-2 py-1 text-xs text-muted-foreground">Loading peers…</Text>
        </If>

        <If when={!loading() && peers().length === 0}>
          <Text class="px-2 py-1 text-xs text-muted-foreground">
            No peer links yet. Pair another server from the server menu.
          </Text>
        </If>

        <Each of={peers()} key={(link) => link.id}>
          {(link) => (
            <View class="gap-0.5 rounded-md px-2 py-1.5 hover:bg-accent/40">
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
                <Text class="shrink-0 text-xs text-muted-foreground/70">
                  {link().revokedAt === undefined ? "Active" : "Revoked"}
                </Text>
              </View>
              <Text class="pl-3.5 truncate text-xs font-mono text-muted-foreground/70">
                {link().peerBaseUrl}
              </Text>
              <Text class="pl-3.5 truncate text-xs text-muted-foreground/60">
                {`Max permission: ${runtimeModeLabel(link().maxRuntimeMode)}`}
              </Text>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
