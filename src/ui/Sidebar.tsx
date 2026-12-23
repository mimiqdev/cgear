import type { Accessor, ContextMenuEvent } from "nsh";
import { computed, effect, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Dialog, Input, Popover } from "nsh/base";

import type {
  EnvironmentId,
  FsBrowseResult,
  ProjectId,
  ProjectShell,
  ThreadShell,
  ThreadStatus,
  WorkspaceMode,
} from "../contracts";
import type { ClientRegistry, ConnectionState, ThemePreference } from "../runtime";
import {
  loadCollapsedProjects,
  loadNotificationsEnabled,
  saveCollapsedProjects,
  saveNotificationsEnabled,
} from "../runtime";
import { CGearMark, UiIcon, UiIconButton } from "./icons";
import {
  describeError,
  dispatchChecked,
  formatHostPort,
  resolvePiModelSelection,
  type ThreadTreeRow,
} from "./logic";
import { UiButton, UiErrorBanner, UiField } from "./primitives";

export interface SidebarProps {
  registry: ClientRegistry;
  onOpenPairing: () => void;
  onOpenCommandPalette?: () => void;
  onOpenSettings?: () => void;
  onOpenProjectSettings?: (projectId: ProjectId) => void;
  openAddProjectSignal?: Accessor<number>;
  onCollapseSidebar?: () => void;
  onResetSidebarWidth?: () => void;
}

interface SidebarThreadTreeNode {
  readonly thread: ThreadShell;
  readonly children: SidebarThreadTreeNode[];
}

type SidebarThreadFilter = "all" | "running" | "pinned" | "archived";

const THEME_CYCLE: readonly ThemePreference[] = ["system", "dark", "light"];
const DEFAULT_BRANCH_NAMES = new Set(["main", "master"]);

function nextTheme(current: ThemePreference): ThemePreference {
  const index = THEME_CYCLE.indexOf(current);
  return THEME_CYCLE[(index + 1) % THEME_CYCLE.length] ?? "system";
}

function themeIconName(theme: ThemePreference): "monitor" | "moon" | "sun" {
  switch (theme) {
    case "dark":
      return "moon";
    case "light":
      return "sun";
    case "system":
      return "monitor";
  }
}

function formatRelativeShort(iso: string): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

const FILTER_OPTIONS: readonly { id: SidebarThreadFilter; label: string; shortLabel: string }[] = [
  { id: "all", label: "All threads", shortLabel: "All" },
  { id: "running", label: "Running", shortLabel: "Running" },
  { id: "pinned", label: "Pinned", shortLabel: "Pinned" },
  { id: "archived", label: "Archived", shortLabel: "Archived" },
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

function threadStatusBadge(
  status: ThreadStatus,
): { label: string; className: string } | null {
  switch (status) {
    case "running":
      return { label: "Running", className: "text-sky-600 dark:text-sky-400" };
    case "waiting_approval":
      return { label: "Approval", className: "text-amber-600 dark:text-amber-400" };
    case "error":
      return { label: "Failed", className: "text-red-600 dark:text-red-400" };
    case "interrupted":
      return { label: "Paused", className: "text-amber-600 dark:text-amber-400" };
    case "idle":
      return null;
  }
}

function visibleBranchLabel(thread: ThreadShell): string | null {
  const branch = thread.workspace?.branch?.trim();
  if (branch === undefined || branch === "") return null;
  if (thread.workspace?.mode === "worktree") return branch;
  if (DEFAULT_BRANCH_NAMES.has(branch)) return null;
  return branch;
}

interface BrowserClipboardLike {
  writeText?: (text: string) => Promise<unknown> | unknown;
}

interface BrowserNavigatorLike {
  clipboard?: BrowserClipboardLike;
}

interface BrowserNotificationLike {
  onclick: (() => void) | null;
  close?: () => void;
}

interface BrowserNotificationConstructor {
  new (title: string, options?: { body?: string }): BrowserNotificationLike;
  readonly permission?: string;
  requestPermission?: () => Promise<unknown> | unknown;
}

function browserNotificationConstructor(): BrowserNotificationConstructor | null {
  const candidate = (globalThis as { Notification?: unknown }).Notification;
  if (typeof candidate !== "function") return null;
  return candidate as BrowserNotificationConstructor;
}

function copyTextToClipboard(text: string): Promise<unknown> | null {
  const nav = (globalThis as { navigator?: BrowserNavigatorLike }).navigator;
  const clipboard = nav?.clipboard;
  const writeText = clipboard?.writeText;
  if (clipboard === undefined || typeof writeText !== "function") return null;
  try {
    return Promise.resolve(writeText.call(clipboard, text));
  } catch {
    return null;
  }
}

function focusBrowserWindow(): void {
  const host = globalThis as {
    focus?: () => void;
    window?: { focus?: () => void };
  };
  try {
    if (typeof host.window?.focus === "function") {
      host.window.focus();
    } else {
      host.focus?.();
    }
  } catch {
    // Non-DOM hosts may not implement window focus.
  }
}

function notifyBackgroundThread(
  thread: ThreadShell,
  outcome: "Completed" | "Failed",
  onClick: () => void,
): void {
  const NotificationCtor = browserNotificationConstructor();
  if (NotificationCtor === null || NotificationCtor.permission !== "granted") return;
  try {
    const notification = new NotificationCtor(thread.title, { body: outcome });
    notification.onclick = () => {
      try {
        onClick();
      } finally {
        try {
          notification.close?.();
        } catch {
          // Closing is best effort.
        }
      }
    };
  } catch {
    // Notifications are unavailable outside browser hosts.
  }
}

function isPinnedThread(thread: ThreadShell): boolean {
  return thread.pinnedAt !== undefined && thread.pinnedAt !== null;
}

function matchesThreadFilter(thread: ThreadShell, filter: SidebarThreadFilter): boolean {
  switch (filter) {
    case "all":
      return thread.archivedAt === null;
    case "running":
      return thread.archivedAt === null && thread.status === "running";
    case "pinned":
      return thread.archivedAt === null && isPinnedThread(thread);
    case "archived":
      return thread.archivedAt !== null;
  }
}

function compareSidebarThreads(a: ThreadShell, b: ThreadShell): number {
  const aPinned = isPinnedThread(a);
  const bPinned = isPinnedThread(b);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Flattens threads into parent/child delegation rows with pinned threads
 * first within every project, live-filtering by title, preview, branch, or project.
 */
function buildSidebarThreadRows(
  threads: readonly ThreadShell[],
  query: string,
  filter: SidebarThreadFilter,
  projectTitle: string,
): ThreadTreeRow[] {
  const visible = threads.filter(
    (thread) =>
      thread.lineage.relationshipToParent !== "subagent" &&
      matchesThreadFilter(thread, filter),
  );
  const nodeById = new Map<string, SidebarThreadTreeNode>();
  for (const thread of visible) {
    nodeById.set(thread.id, { thread, children: [] });
  }
  const roots: SidebarThreadTreeNode[] = [];
  for (const thread of visible) {
    const node = nodeById.get(thread.id);
    if (node === undefined) continue;
    const parentId = thread.lineage.parentThreadId;
    const parent = parentId !== null ? nodeById.get(parentId) : undefined;
    if (parent !== undefined) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: SidebarThreadTreeNode[]): void => {
    nodes.sort((a, b) => compareSidebarThreads(a.thread, b.thread));
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(roots);

  const normalizedQuery = query.trim().toLowerCase();
  const projectMatches =
    normalizedQuery !== "" && projectTitle.toLowerCase().includes(normalizedQuery);
  const matches = (thread: ThreadShell): boolean => {
    if (normalizedQuery === "" || projectMatches) return true;
    if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.workspace?.branch ?? "").toLowerCase().includes(normalizedQuery)) return true;
    return false;
  };

  const included = new Map<SidebarThreadTreeNode, boolean>();
  const computeIncluded = (node: SidebarThreadTreeNode): boolean => {
    let childIncluded = false;
    for (const child of node.children) {
      if (computeIncluded(child)) childIncluded = true;
    }
    const value = matches(node.thread) || childIncluded;
    included.set(node, value);
    return value;
  };
  for (const root of roots) computeIncluded(root);

  const rows: ThreadTreeRow[] = [];
  const walk = (node: SidebarThreadTreeNode, depth: number): void => {
    if (included.get(node) !== true) return;
    const children = node.children.filter((child) => included.get(child) === true);
    rows.push({ thread: node.thread, depth, childCount: children.length });
    for (const child of children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return rows;
}

export function Sidebar(props: SidebarProps) {
  const searchQuery = signal("");
  const threadFilter = signal<SidebarThreadFilter>("all");
  const scopeMenuOpen = signal(false);
  const projectScopeQuery = signal("");
  const scopedProjectTarget = signal<{ environmentId: EnvironmentId; projectId: ProjectId } | null>(null);
  const addProjectEnvId = signal<EnvironmentId | null>(null);
  const deleteProjectTarget = signal<{ environmentId: EnvironmentId; project: ProjectShell; threadCount: number } | null>(null);
  const sidebarError = signal<string | null>(null);
  const collapsedProjects = signal<Record<string, boolean>>({});
  const notificationsEnabled = signal(false);
  const previousThreadStatuses = new Map<string, ThreadStatus>();

  const entries = computed(() => props.registry.allEnvironmentEntries());
  const defaultEnvId = computed<EnvironmentId | null>(
    () => props.registry.activeEnvironmentId() ?? entries()[0]?.environmentId ?? null,
  );
  const allScopeProjects = computed(() => {
    const list: Array<{ environmentId: EnvironmentId; environmentName: string; project: ProjectShell }> = [];
    for (const entry of entries()) {
      for (const project of entry.store.projects()) {
        list.push({
          environmentId: entry.environmentId,
          environmentName: entry.saved.displayName,
          project,
        });
      }
    }
    return list;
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
  const hasActiveScopeOrFilter = computed(
    () => threadFilter() !== "all" || effectiveScopedProject() !== null,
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

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  let lastOpenAddProjectSignal = props.openAddProjectSignal?.() ?? 0;
  effect(() => {
    const value = props.openAddProjectSignal?.();
    if (value === undefined || value === lastOpenAddProjectSignal) return;
    lastOpenAddProjectSignal = value;
    const targetEnvId = defaultEnvId();
    if (targetEnvId !== null) {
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
    void loadNotificationsEnabled()
      .then((enabled) => {
        if (active) notificationsEnabled.set(enabled);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  });

  effect(() => {
    const currentEntries = entries();
    const enabled = notificationsEnabled();
    const activeEnvironmentId = props.registry.activeEnvironmentId();
    const activeThreadId = props.registry.activeThreadId();
    const nextStatuses = new Map<string, ThreadStatus>();
    for (const entry of currentEntries) {
      for (const thread of entry.store.threads()) {
        const key = `${entry.environmentId}:${thread.id}`;
        nextStatuses.set(key, thread.status);
        const previous = previousThreadStatuses.get(key);
        const isBackground =
          entry.environmentId !== activeEnvironmentId || thread.id !== activeThreadId;
        if (
          enabled &&
          isBackground &&
          previous === "running" &&
          (thread.status === "idle" || thread.status === "error")
        ) {
          const outcome = thread.status === "idle" ? "Completed" : "Failed";
          notifyBackgroundThread(thread, outcome, () => {
            focusBrowserWindow();
            props.registry.selectEnvironmentProjectThread(
              entry.environmentId,
              thread.projectId,
              thread.id,
            );
          });
        }
      }
    }
    previousThreadStatuses.clear();
    for (const [key, status] of nextStatuses) {
      previousThreadStatuses.set(key, status);
    }
  });

  const toggleProjectCollapsed = (environmentId: EnvironmentId, projectId: ProjectId) => {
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

  const toggleNotifications = () => {
    const next = !notificationsEnabled();
    notificationsEnabled.set(next);
    if (next) {
      const NotificationCtor = browserNotificationConstructor();
      const requestPermission = NotificationCtor?.requestPermission;
      if (NotificationCtor !== null && typeof requestPermission === "function") {
        try {
          const pending = requestPermission.call(NotificationCtor);
          if (
            pending !== undefined &&
            typeof (pending as Promise<unknown>).catch === "function"
          ) {
            (pending as Promise<unknown>).catch(() => undefined);
          }
        } catch {
          // Permission requests may be unavailable outside browser hosts.
        }
      }
    }
    void saveNotificationsEnabled(next).catch((error) => {
      sidebarError.set(describeError(error));
    });
  };

  const createThread = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    mode: WorkspaceMode,
  ) => {
    const store = props.registry.getStore(environmentId);
    if (store === null) {
      sidebarError.set("Pair and connect a server before creating a thread.");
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
        workspaceMode: mode,
      });
      props.registry.selectEnvironmentProjectThread(environmentId, projectId, threadId);
    } catch (error) {
      sidebarError.set(describeError(error));
    }
  };

  const createGlobalThread = () => {
    const target = newThreadTarget();
    if (target === null) return;
    void createThread(target.environmentId, target.projectId, "shared");
  };

  const cycleTheme = () => {
    const next = nextTheme(theme());
    setColorScheme(next);
    void props.registry.setTheme(next).catch((error) => {
      sidebarError.set(describeError(error));
    });
  };

  const createScratchProject = async (environmentId: EnvironmentId) => {
    sidebarError.set(null);
    try {
      const response = await props.registry.ensureScratchProject(environmentId);
      props.registry.selectEnvironmentProjectThread(
        environmentId,
        response.project.id,
        null,
      );
    } catch (error) {
      sidebarError.set(describeError(error));
    }
  };

  const openAddProjectDialog = (envId?: EnvironmentId | null) => {
    const targetEnvId = envId ?? defaultEnvId();
    if (targetEnvId === null) {
      sidebarError.set("Pair and connect a server before adding a project.");
      return;
    }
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

  return (
    <View class="h-full flex-1 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      <View
        class="h-[52px] shrink-0 px-3 flex-row items-center justify-between gap-2"
        onContextMenu={(event) => {
          if (props.onResetSidebarWidth === undefined) return;
          try {
            void Menu.popup(
              [
                {
                  label: "Reset sidebar width",
                  onSelect: () => props.onResetSidebarWidth?.(),
                },
              ],
              event?.pagePosition,
            ).catch(() => undefined);
          } catch {
            // Ignore popup failures on non-menu hosts.
          }
        }}
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <CGearMark class="size-[18px] shrink-0" dark={theme() === "dark"} />
          <Text class="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
            C-Gear
          </Text>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <Button
              testID="sidebar-nav-back"
              accessibilityLabel="Navigate back"
              disabled={!props.registry.canGoBack()}
              onPress={() => {
                props.registry.goBack();
              }}
              class="size-6 items-center justify-center rounded-md bg-transparent text-muted-foreground transition hover:bg-sidebar-accent/80 hover:text-sidebar-foreground active:opacity-80 disabled:opacity-35"
            >
              <Text class="text-xs leading-none">←</Text>
            </Button>
            <Button
              testID="sidebar-nav-forward"
              accessibilityLabel="Navigate forward"
              disabled={!props.registry.canGoForward()}
              onPress={() => {
                props.registry.goForward();
              }}
              class="size-6 items-center justify-center rounded-md bg-transparent text-muted-foreground transition hover:bg-sidebar-accent/80 hover:text-sidebar-foreground active:opacity-80 disabled:opacity-35"
            >
              <Text class="text-xs leading-none">→</Text>
            </Button>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <If when={defaultEnvId() !== null}>
            <UiIconButton
              icon="plus"
              size="sm"
              accessibilityLabel="Add project"
              onPress={() => openAddProjectDialog()}
              testID="sidebar-add-project"
            />
          </If>
          <If when={props.onCollapseSidebar !== undefined}>
            <UiIconButton
              icon="panelLeft"
              size="sm"
              accessibilityLabel="Hide sidebar"
              onPress={() => props.onCollapseSidebar?.()}
              testID="sidebar-collapse"
            />
          </If>
        </View>
      </View>

      <View class="shrink-0 px-2.5 pb-2 flex-row items-center gap-1">
        <View class="flex-1 min-w-0 h-8 flex-row items-center gap-2 rounded-md px-2 hover:bg-sidebar-accent/60 focus-within:bg-sidebar-accent focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/60">
          <UiIcon name="search" class="size-4 shrink-0 tint-muted-foreground" />
          <Input
            testID="sidebar-search"
            accessibilityLabel="Search threads"
            value={searchQuery()}
            onChange={({ value }) => searchQuery.set(value)}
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
          trigger={
            <Button
              accessibilityLabel={
                effectiveScopedProject() !== null
                  ? `Project scope: ${effectiveScopedProject()!.project.title}`
                  : "Filter projects and threads"
              }
              testID="sidebar-project-scope"
              class="relative size-7 shrink-0 items-center justify-center rounded-md transition hover:bg-accent/80 active:opacity-80"
              classList={{
                "bg-accent text-foreground": hasActiveScopeOrFilter(),
                "bg-transparent": !hasActiveScopeOrFilter(),
              }}
            >
              <UiIcon
                name={effectiveScopedProject() !== null ? "folder" : "slidersHorizontal"}
                class={
                  hasActiveScopeOrFilter()
                    ? "size-3.5 shrink-0 tint-foreground"
                    : "size-3.5 shrink-0 tint-muted-foreground"
                }
              />
              <If when={hasActiveScopeOrFilter()}>
                <View class="absolute right-1 top-1 size-1.5 rounded-full bg-primary" />
              </If>
            </Button>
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
              <Button
                accessibilityLabel="Show all projects"
                onPress={() => {
                  scopedProjectTarget.set(null);
                  scopeMenuOpen.set(false);
                  projectScopeQuery.set("");
                }}
                testID="sidebar-scope-all"
                class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                classList={{
                  "bg-accent text-accent-foreground": effectiveScopedProject() === null,
                }}
              >
                <UiIcon name="slidersHorizontal" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                  All projects
                </Text>
                <If when={effectiveScopedProject() === null}>
                  <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                </If>
              </Button>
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
                    <Button
                      accessibilityLabel={`Scope sidebar to ${item().project.title}`}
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
                      class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                      classList={{
                        "bg-accent text-accent-foreground": isSelected(),
                      }}
                    >
                      <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                        {item().project.title}
                      </Text>
                      <If when={entries().length > 1}>
                        <Text
                          class="shrink-0 truncate text-[10px] text-muted-foreground/70"
                          style={{ maxWidth: 80 }}
                        >
                          {item().environmentName}
                        </Text>
                      </If>
                      <If when={isSelected()}>
                        <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                      </If>
                    </Button>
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

            <View class="h-px bg-border/60" />

            <View class="gap-1 px-1">
              <Text class="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Thread status
              </Text>
              <View class="flex-row flex-wrap items-center gap-1">
                <Each of={FILTER_OPTIONS} key={(option) => option.id}>
                  {(option) => (
                    <Button
                      accessibilityLabel={`Filter threads: ${option().label}`}
                      onPress={() => threadFilter.set(option().id)}
                      testID={`sidebar-scope-filter-${option().id}`}
                      class="h-6 flex-row items-center rounded-md border px-2 transition active:opacity-80"
                      classList={{
                        "border-border bg-accent text-accent-foreground":
                          threadFilter() === option().id,
                        "border-transparent bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground":
                          threadFilter() !== option().id,
                      }}
                    >
                      <Text class="text-xs font-medium">{option().shortLabel}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            </View>

            <View class="h-px bg-border/60" />

            <View class="gap-0.5">
              <Button
                accessibilityLabel="Add project"
                disabled={defaultEnvId() === null}
                onPress={() => openAddProjectDialog()}
                testID="sidebar-scope-add-project"
                class="h-8 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/80 active:opacity-80 disabled:opacity-40"
              >
                <UiIcon name="plus" class="size-3.5 shrink-0 tint-foreground" />
                <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                  Add project…
                </Text>
              </Button>
              <Button
                accessibilityLabel="New scratch project"
                disabled={defaultEnvId() === null}
                onPress={() => {
                  const targetEnvId = defaultEnvId();
                  scopeMenuOpen.set(false);
                  if (targetEnvId !== null) void createScratchProject(targetEnvId);
                }}
                testID="sidebar-scope-scratch"
                class="h-8 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/80 active:opacity-80 disabled:opacity-40"
              >
                <UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                  New scratch project
                </Text>
              </Button>
            </View>
          </View>
        </Popover>
        <UiIconButton
          icon="squarePen"
          size="sm"
          disabled={newThreadTarget() === null}
          accessibilityLabel="New thread"
          onPress={createGlobalThread}
          testID="sidebar-new-thread"
        />
      </View>

      <If when={hasActiveScopeOrFilter()}>
        <View class="shrink-0 px-2.5 pb-1.5 flex-row flex-wrap items-center gap-1">
          <If when={effectiveScopedProject()}>
            {(scoped) => (
              <Button
                onPress={() => scopedProjectTarget.set(null)}
                accessibilityLabel={`Clear project scope ${scoped().project.title}`}
                testID="sidebar-scope-clear"
                class="h-5 max-w-full flex-row items-center gap-1 rounded-full bg-sidebar-accent px-2 transition hover:bg-sidebar-accent/80 active:opacity-80"
              >
                <UiIcon name="folder" class="size-2.5 shrink-0 tint-muted-foreground" />
                <Text class="truncate text-[11px] font-medium text-sidebar-accent-foreground">
                  {scoped().project.title}
                </Text>
                <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
              </Button>
            )}
          </If>
          <If when={threadFilter() !== "all"}>
            <Button
              onPress={() => threadFilter.set("all")}
              accessibilityLabel={`Clear filter ${filterShortLabel(threadFilter())}`}
              testID="sidebar-filter-clear"
              class="h-5 flex-row items-center gap-1 rounded-full bg-sidebar-accent px-2 transition hover:bg-sidebar-accent/80 active:opacity-80"
            >
              <Text class="text-[11px] font-medium text-sidebar-accent-foreground">
                {`Filtering: ${filterShortLabel(threadFilter())}`}
              </Text>
              <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
            </Button>
          </If>
        </View>
      </If>

      <Scroll class="flex-1 min-h-0" contentClass="px-2 py-1 gap-2">
        <UiErrorBanner message={sidebarError()} />

        <If when={entries().length === 0}>
          <View class="gap-0.5 px-2 py-1.5">
            <Text class="text-xs font-medium text-sidebar-foreground">No server paired</Text>
            <Text class="text-xs text-muted-foreground">
              Pair a direct-IP cgear-server to load projects and threads.
            </Text>
          </View>
        </If>

        <Each of={visibleEntries()} key={(entry) => entry.environmentId}>
          {(entry) => (
            <EnvironmentSection
              registry={props.registry}
              environmentId={entry().environmentId}
              isSingleEnvironment={entries().length === 1}
              searchQuery={searchQuery()}
              threadFilter={threadFilter()}
              scopedProjectId={
                effectiveScopedProject()?.environmentId === entry().environmentId
                  ? effectiveScopedProject()!.project.id
                  : null
              }
              addProjectOpen={addProjectEnvId() === entry().environmentId}
              onToggleAddProject={() =>
                addProjectEnvId.update((current) =>
                  current === entry().environmentId ? null : entry().environmentId,
                )
              }
              onCloseAddProject={() => addProjectEnvId.set(null)}
              onCreateThread={(environmentId, projectId, mode) =>
                void createThread(environmentId, projectId, mode)
              }
              onOpenProjectSettings={openProjectSettingsFor}
              onRequestDeleteProject={(environmentId, project, threadCount) =>
                deleteProjectTarget.set({ environmentId, project, threadCount })
              }
              collapsedProjects={collapsedProjects}
              onToggleProjectCollapsed={toggleProjectCollapsed}
            />
          )}
        </Each>
      </Scroll>

      <View
        testID="sidebar-footer"
        class="h-10 shrink-0 border-t border-sidebar-border px-2 flex-row items-center gap-1"
      >
        <View class="shrink-0 flex-row items-center gap-0.5">
          <UiIconButton
            icon="settings"
            size="sm"
            accessibilityLabel="Open settings"
            disabled={props.onOpenSettings === undefined}
            onPress={() => props.onOpenSettings?.()}
            testID="open-settings"
          />
          <UiIconButton
            icon="server"
            size="sm"
            accessibilityLabel="Pair server"
            onPress={props.onOpenPairing}
            testID="open-pairing"
          />
          <UiIconButton
            icon="bell"
            size="sm"
            active={notificationsEnabled()}
            accessibilityLabel={
              notificationsEnabled()
                ? "Disable desktop notifications"
                : "Enable desktop notifications"
            }
            onPress={toggleNotifications}
            testID="sidebar-toggle-notifications"
          />
          <UiIconButton
            icon={themeIcon()}
            size="sm"
            accessibilityLabel="Cycle color theme"
            onPress={cycleTheme}
            testID="sidebar-theme-toggle"
          />
        </View>
      </View>

      <AddProjectDialog
        registry={props.registry}
        environmentId={addProjectEnvId()}
        onClose={() => addProjectEnvId.set(null)}
      />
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
    </View>
  );
}

interface EnvironmentSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  isSingleEnvironment: boolean;
  searchQuery: string;
  threadFilter: SidebarThreadFilter;
  scopedProjectId: ProjectId | null;
  addProjectOpen: boolean;
  onToggleAddProject: () => void;
  onCloseAddProject: () => void;
  onCreateThread: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    mode: WorkspaceMode,
  ) => void;
  onOpenProjectSettings: (environmentId: EnvironmentId, projectId: ProjectId) => void;
  onRequestDeleteProject: (
    environmentId: EnvironmentId,
    project: ProjectShell,
    threadCount: number,
  ) => void;
  collapsedProjects: Accessor<Record<string, boolean>>;
  onToggleProjectCollapsed: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}

function EnvironmentSection(props: EnvironmentSectionProps) {
  const entry = computed(
    () =>
      props.registry
        .allEnvironmentEntries()
        .find((item) => item.environmentId === props.environmentId) ?? null,
  );
  const store = computed(() => entry()?.store ?? null);
  const saved = computed(() => entry()?.saved ?? null);
  const projects = computed(() => store()?.projects() ?? []);
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const displayName = computed(() => saved()?.displayName ?? props.environmentId);
  const host = computed(() => {
    const current = saved();
    return current !== null ? formatHostPort(current) : "";
  });
  const isActiveEnvironment = computed(
    () => props.registry.activeEnvironmentId() === props.environmentId,
  );
  const searching = computed(() => props.searchQuery.trim() !== "");
  const visibleProjects = computed(() => {
    const scopedId = props.scopedProjectId;
    const base =
      scopedId !== null ? projects().filter((project) => project.id === scopedId) : projects();
    if (!searching()) return base;
    const currentStore = store();
    const threads = currentStore?.threads() ?? [];
    return base.filter(
      (project) =>
        buildSidebarThreadRows(
          threads.filter((thread) => thread.projectId === project.id),
          props.searchQuery,
          props.threadFilter,
          project.title,
        ).length > 0,
    );
  });

  const showMachineHeader = computed(
    () => !props.isSingleEnvironment || projects().length === 0,
  );

  return (
    <View class="gap-1" testID={`environment-${props.environmentId}`}>
      <If when={showMachineHeader()}>
        <View class="h-7 px-2 flex-row items-center gap-1.5">
          <View
            class="size-1.5 shrink-0 rounded-full"
            classList={connectionDotClass(connectionState())}
            testID={`environment-dot-${props.environmentId}`}
          />
          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <Text
              class="flex-1 min-w-0 truncate text-xs font-medium"
              classList={{
                "text-sidebar-foreground": isActiveEnvironment(),
                "text-muted-foreground": !isActiveEnvironment(),
              }}
            >
              {displayName()}
            </Text>
            <Text
              class="shrink-0 truncate text-xs text-muted-foreground/60"
              style={{ maxWidth: 120 }}
            >
              {host()}
            </Text>
          </View>
          <UiIconButton
            icon="plus"
            size="xs"
            active={props.addProjectOpen}
            accessibilityLabel={`Add project on ${displayName()}`}
            onPress={props.onToggleAddProject}
            testID={
              isActiveEnvironment()
                ? "toggle-add-project"
                : `add-project-${props.environmentId}`
            }
          />
        </View>
      </If>

      <If when={projects().length === 0}>
        <View class="gap-1 px-2 py-0.5">
          <Text class="text-xs text-muted-foreground">
            {connectionState() === "connected" ? "No projects yet" : "Waiting for server…"}
          </Text>
          <Text class="text-xs text-muted-foreground/60">
            {connectionState() === "connected"
              ? "Add a workspace directory to start a thread."
              : "Projects load once this environment connects."}
          </Text>
          <If when={props.isSingleEnvironment && connectionState() === "connected"}>
            <View class="pt-1 flex-row">
              <UiButton
                size="xs"
                variant="secondary"
                label="Add project"
                onPress={props.onToggleAddProject}
                testID="empty-add-project"
              />
            </View>
          </If>
        </View>
      </If>

      <If when={projects().length > 0 && searching() && visibleProjects().length === 0}>
        <Text class="px-2.5 py-1 text-xs text-muted-foreground/70">No matching threads.</Text>
      </If>

      <If when={visibleProjects().length > 0}>
        <View class="gap-1.5">
          <Each of={visibleProjects()} key={(project) => project.id}>
            {(project) => (
              <ProjectSection
                registry={props.registry}
                environmentId={props.environmentId}
                project={project}
                searchQuery={props.searchQuery}
                threadFilter={props.threadFilter}
                onCreateThread={(projectId, mode) =>
                  props.onCreateThread(props.environmentId, projectId, mode)
                }
                onOpenProjectSettings={(projectId) =>
                  props.onOpenProjectSettings(props.environmentId, projectId)
                }
                onRequestDeleteProject={(project, threadCount) =>
                  props.onRequestDeleteProject(props.environmentId, project, threadCount)
                }
                collapsedProjects={props.collapsedProjects}
                onToggleCollapsed={() =>
                  props.onToggleProjectCollapsed(props.environmentId, project().id)
                }
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

interface ProjectSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  project: Accessor<ProjectShell>;
  searchQuery: string;
  threadFilter: SidebarThreadFilter;
  onCreateThread: (projectId: ProjectId, mode: WorkspaceMode) => void;
  onOpenProjectSettings: (projectId: ProjectId) => void;
  onRequestDeleteProject: (project: ProjectShell, threadCount: number) => void;
  collapsedProjects: Accessor<Record<string, boolean>>;
  onToggleCollapsed: () => void;
}

function ProjectSection(props: ProjectSectionProps) {
  const hovered = signal(false);
  const store = computed(
    () =>
      props.registry
        .allEnvironmentEntries()
        .find((entry) => entry.environmentId === props.environmentId)?.store ?? null,
  );
  const projectThreads = computed(() => {
    const currentStore = store();
    if (currentStore === null) return [];
    const projectId = props.project().id;
    return currentStore.threads().filter((thread) => thread.projectId === projectId);
  });
  const rows = computed(() =>
    buildSidebarThreadRows(
      projectThreads(),
      props.searchQuery,
      props.threadFilter,
      props.project().title,
    ),
  );
  const runningSubagentsByParent = computed(() => {
    const counts = new Map<string, number>();
    for (const thread of projectThreads()) {
      const parentId = thread.lineage.parentThreadId;
      if (
        parentId !== null &&
        thread.lineage.relationshipToParent === "subagent" &&
        thread.status === "running"
      ) {
        counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
      }
    }
    return counts;
  });
  const emptyText = computed(() => {
    const hasTopLevelThreads = projectThreads().some(
      (thread) => thread.lineage.relationshipToParent !== "subagent",
    );
    if (!hasTopLevelThreads) return "No threads yet.";
    if (props.threadFilter === "running") return "No running threads.";
    if (props.threadFilter === "pinned") return "No pinned threads.";
    if (props.threadFilter === "archived") return "No archived threads.";
    return "No threads yet.";
  });
  const collapsed = computed(
    () =>
      props.searchQuery.trim() === "" &&
      props.collapsedProjects()[`${props.environmentId}:${props.project().id}`] === true,
  );
  const showCollapsedCount = computed(
    () => collapsed() && !hovered() && rows().length > 0,
  );

  const openProjectMenu = (event?: ContextMenuEvent) => {
    const project = props.project();
    const threadCount = projectThreads().length;
    const items: Array<
      | { label: string; onSelect: () => void }
      | { type: "separator" }
    > = [
      {
        label: "New thread",
        onSelect: () => props.onCreateThread(project.id, "shared"),
      },
      {
        label: "New worktree thread",
        onSelect: () => props.onCreateThread(project.id, "worktree"),
      },
      {
        label: "Copy path",
        onSelect: () => {
          void copyTextToClipboard(project.workspaceRoot)?.catch(() => undefined);
        },
      },
      { type: "separator" },
      {
        label: "Project settings…",
        onSelect: () => props.onOpenProjectSettings(project.id),
      },
      {
        label: "Delete project…",
        onSelect: () => props.onRequestDeleteProject(project, threadCount),
      },
    ];
    try {
      void Menu.popup(items, event?.pagePosition).catch(() => undefined);
    } catch {
      // Ignore popup failures on non-menu hosts.
    }
  };

  return (
    <View class="gap-0.5">
      <View
        class="relative h-8 flex-row items-center rounded-lg transition hover:bg-sidebar-accent/60"
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onFocusIn={() => hovered.set(true)}
        onFocusOut={() => hovered.set(false)}
        onContextMenu={openProjectMenu}
      >
        <Button
          onPress={props.onToggleCollapsed}
          accessibilityLabel={
            collapsed()
              ? `Expand project ${props.project().title}`
              : `Collapse project ${props.project().title}`
          }
          testID={`project-${props.project().id}`}
          class="flex-1 min-w-0 h-8 flex-row items-center gap-2 rounded-lg px-2.5 active:opacity-80"
        >
          <UiIcon
            name={collapsed() ? "folder" : "folderOpen"}
            class="size-4 shrink-0 tint-muted-foreground"
          />
          <Text
            class="flex-1 min-w-0 truncate text-sm font-medium text-sidebar-foreground/90"
            classList={{ "pr-14": hovered() }}
          >
            {props.project().title}
          </Text>
          <If when={showCollapsedCount()}>
            <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
              {String(rows().length)}
            </Text>
          </If>
          <View testID={`project-collapse-${props.project().id}`} class="shrink-0">
            <UiIcon
              name={collapsed() ? "chevronRight" : "chevronDown"}
              class="size-3 shrink-0 tint-muted-foreground"
            />
          </View>
        </Button>

        <View
          class="absolute inset-y-0 right-7 flex-row items-center gap-0.5 transition-opacity"
          classList={{
            "opacity-100": hovered(),
            "opacity-0": !hovered(),
          }}
          style={{ pointerEvents: hovered() ? "auto" : "none" }}
        >
          <UiIconButton
            icon="plus"
            size="xs"
            accessibilityLabel={`New thread in ${props.project().title}`}
            onPress={() => props.onCreateThread(props.project().id, "shared")}
            testID={`new-thread-${props.project().id}`}
          />
          <UiIconButton
            icon="gitBranch"
            size="xs"
            accessibilityLabel={`New worktree thread in ${props.project().title}`}
            onPress={() => props.onCreateThread(props.project().id, "worktree")}
            testID={`new-worktree-thread-${props.project().id}`}
          />
        </View>
      </View>

      <If when={!collapsed() && rows().length === 0}>
        <Text class="pl-8 pr-2.5 py-0.5 text-xs text-muted-foreground/60">{emptyText()}</Text>
      </If>

      <If when={!collapsed() && rows().length > 0}>
        <View class="gap-0.5">
          <Each of={rows()} key={(row) => row.thread.id}>
            {(row) => (
              <ThreadRow
                registry={props.registry}
                environmentId={props.environmentId}
                row={row}
                runningSubagentCount={runningSubagentsByParent().get(row().thread.id) ?? 0}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

interface ThreadRowProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  row: Accessor<ThreadTreeRow>;
  runningSubagentCount: number;
}

function ThreadRow(props: ThreadRowProps) {
  const busy = signal(false);
  const hovered = signal(false);
  const rowError = signal<string | null>(null);
  const thread = computed(() => props.row().thread);
  const depth = computed(() => props.row().depth);
  const active = computed(
    () =>
      props.registry.activeEnvironmentId() === props.environmentId &&
      props.registry.activeThreadId() === thread().id,
  );
  const archived = computed(() => thread().archivedAt !== null);
  const pinned = computed(() => isPinnedThread(thread()));
  const unread = computed(() =>
    props.registry.isThreadUnread(props.environmentId, thread().id),
  );
  const pullRequest = computed(
    () =>
      props.registry.getThreadPullRequest(props.environmentId, thread().id)?.pullRequest ?? null,
  );
  const statusBadge = computed(() => threadStatusBadge(thread().status));
  const branchLabel = computed(() => visibleBranchLabel(thread()));

  const openThread = () => {
    props.registry.selectEnvironmentProjectThread(
      props.environmentId,
      thread().projectId,
      thread().id,
    );
  };

  const togglePin = async () => {
    if (busy()) return;
    busy.set(true);
    rowError.set(null);
    try {
      const receipt = await props.registry.togglePinThread(
        props.environmentId,
        thread().id,
        !pinned(),
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the pin update.");
      }
    } catch (error) {
      rowError.set(describeError(error));
    } finally {
      busy.set(false);
    }
  };

  const forkThread = async () => {
    if (busy()) return;
    busy.set(true);
    rowError.set(null);
    try {
      await props.registry.forkThread(props.environmentId, thread().id);
    } catch (error) {
      rowError.set(describeError(error));
    } finally {
      busy.set(false);
    }
  };

  const toggleArchive = async () => {
    if (busy()) return;
    busy.set(true);
    rowError.set(null);
    try {
      if (thread().archivedAt !== null) {
        await dispatchChecked(props.registry, props.environmentId, {
          type: "threadUnarchive",
          threadId: thread().id,
        });
      } else {
        await dispatchChecked(props.registry, props.environmentId, {
          type: "threadArchive",
          threadId: thread().id,
        });
      }
    } catch (error) {
      rowError.set(describeError(error));
    } finally {
      busy.set(false);
    }
  };

  const copyThreadId = async () => {
    try {
      const pending = copyTextToClipboard(thread().id);
      if (pending !== null) await pending;
    } catch (error) {
      rowError.set(describeError(error));
    }
  };

  const openThreadMenu = (event?: ContextMenuEvent) => {
    const items = [
      {
        label: pinned() ? "Unpin" : "Pin",
        onSelect: () => void togglePin(),
      },
      {
        label: "Fork",
        onSelect: () => void forkThread(),
      },
      {
        label: archived() ? "Restore" : "Archive",
        onSelect: () => void toggleArchive(),
      },
      {
        label: "Copy Thread ID",
        onSelect: () => void copyThreadId(),
      },
    ];
    try {
      void Menu.popup(items, event?.pagePosition).catch(() => undefined);
    } catch {
      // Ignore popup failures on non-menu hosts.
    }
  };

  return (
    <View class="gap-0.5">
      <View
        class="relative h-9 rounded-lg flex-row items-center gap-1.5 transition"
        classList={{
          "pl-11 pr-2.5": depth() > 0,
          "pl-8 pr-2.5": depth() === 0,
          "bg-sidebar-accent text-sidebar-accent-foreground": active(),
          "hover:bg-sidebar-accent/60": !active(),
        }}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onFocusIn={() => hovered.set(true)}
        onFocusOut={() => hovered.set(false)}
        onContextMenu={openThreadMenu}
      >
        <If when={unread()}>
          <View
            testID={`thread-unread-${thread().id}`}
            accessibilityLabel="Unread thread"
            class="absolute size-1.5 shrink-0 rounded-full bg-primary"
            style={{ left: depth() > 0 ? 28 : 16 }}
          />
        </If>

        <Button
          onPress={openThread}
          accessibilityLabel={`Open thread ${thread().title}`}
          testID={`thread-${thread().id}`}
          class="flex-1 min-w-0 h-9 flex-row items-center gap-1.5 rounded-lg active:opacity-80"
        >
          <View class="flex-1 min-w-0 flex-col justify-center">
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Text
                class="flex-1 min-w-0 truncate text-[13px]"
                classList={{
                  "font-medium text-sidebar-accent-foreground": active(),
                  "text-sidebar-foreground/85": !active(),
                }}
              >
                {thread().title}
              </Text>
              <If when={pinned()}>
                <View testID={`thread-pinned-${thread().id}`} class="shrink-0">
                  <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
                </View>
              </If>
              <If when={pullRequest()}>
                {(pr) => (
                  <View
                    testID={`thread-pr-${thread().id}`}
                    class="shrink-0 flex-row items-center gap-1 rounded-sm bg-muted/70 px-1 py-0.5"
                  >
                    <View
                      class="size-1.5 shrink-0 rounded-full"
                      classList={{
                        "bg-emerald-500": pr().ciStatus === "passing",
                        "bg-red-500": pr().ciStatus === "failing",
                        "bg-amber-500": pr().ciStatus === "pending",
                        "bg-muted-foreground/40":
                          pr().ciStatus === "neutral" || pr().ciStatus === "none",
                      }}
                    />
                    <Text class="text-[10px] font-mono text-muted-foreground">
                      {`#${pr().number}`}
                    </Text>
                  </View>
                )}
              </If>
            </View>

            <If when={branchLabel() !== null || props.runningSubagentCount > 0}>
              <View class="flex-row items-center gap-2 min-w-0">
                <If when={branchLabel()}>
                  {(branch) => (
                    <View class="min-w-0 flex-row items-center gap-1">
                      <UiIcon name="gitBranch" class="size-2.5 shrink-0 tint-muted-foreground" />
                      <Text class="truncate text-[11px] text-muted-foreground/80">
                        {branch()}
                      </Text>
                    </View>
                  )}
                </If>
                <If when={props.runningSubagentCount > 0}>
                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <UiIcon name="bot" class="size-2.5 shrink-0 tint-muted-foreground" />
                    <Text class="text-[11px] tabular-nums text-muted-foreground">
                      {String(props.runningSubagentCount)}
                    </Text>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </Button>

        <View
          class="relative shrink-0 h-7 flex-row items-center justify-end"
          style={{ minWidth: 32 }}
        >
          <View
            class="flex-row items-center justify-end transition-opacity"
            classList={{
              "opacity-0": hovered(),
              "opacity-100": !hovered(),
            }}
          >
            <If when={statusBadge()}>
              {(badge) => (
                <Text class={`shrink-0 text-xs font-medium tabular-nums ${badge().className}`}>
                  {badge().label}
                </Text>
              )}
            </If>
            <If when={statusBadge() === null}>
              <Text class="shrink-0 text-xs tabular-nums text-muted-foreground/70">
                {formatRelativeShort(thread().updatedAt)}
              </Text>
            </If>
          </View>

          <View
            class="absolute inset-y-0 right-0 flex-row items-center gap-0.5 rounded-md pl-1 transition-opacity"
            classList={{
              "opacity-100": hovered(),
              "opacity-0": !hovered(),
              "bg-sidebar-accent": active(),
              "bg-sidebar-accent/95": !active() && hovered(),
            }}
            style={{ pointerEvents: hovered() ? "auto" : "none" }}
          >
            <UiIconButton
              icon="pin"
              size="xs"
              active={pinned()}
              accessibilityLabel={
                pinned()
                  ? `Unpin thread ${thread().title}`
                  : `Pin thread ${thread().title}`
              }
              disabled={busy()}
              onPress={() => void togglePin()}
              testID={`pin-thread-${thread().id}`}
            />
            <UiIconButton
              icon="gitFork"
              size="xs"
              accessibilityLabel={`Fork thread ${thread().title}`}
              disabled={busy()}
              onPress={() => void forkThread()}
              testID={`fork-thread-${thread().id}`}
            />
            <UiIconButton
              icon="archive"
              size="xs"
              accessibilityLabel={
                archived()
                  ? `Restore thread ${thread().title}`
                  : `Archive thread ${thread().title}`
              }
              disabled={busy()}
              onPress={() => void toggleArchive()}
              testID={`archive-thread-${thread().id}`}
            />
          </View>
        </View>
      </View>
      <UiErrorBanner message={rowError()} />
    </View>
  );
}

interface AddProjectDialogProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  onClose: () => void;
}

function basenameFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (cleaned === "") return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function AddProjectDialog(props: AddProjectDialogProps) {
  const title = signal("");
  const workspaceRoot = signal("");
  const busy = signal(false);
  const scratchBusy = signal(false);
  const error = signal<string | null>(null);
  const browserOpen = signal(false);
  const browseResult = signal<FsBrowseResult | null>(null);
  const browseLoading = signal(false);
  const browseError = signal<string | null>(null);
  let browseGeneration = 0;

  const browseDirs = computed(() =>
    (browseResult()?.entries ?? []).filter((entry) => entry.isDir),
  );

  effect(() => {
    browseGeneration += 1;
    error.set(null);
    browseError.set(null);
    browseLoading.set(false);
    if (props.environmentId === null) {
      browserOpen.set(false);
      browseResult.set(null);
    }
  });

  const loadDirectory = async (targetPath?: string) => {
    const envId = props.environmentId;
    if (envId === null) return;
    const mine = ++browseGeneration;
    browseLoading.set(true);
    browseError.set(null);
    try {
      const result = await props.registry.browseFilesystem(envId, targetPath);
      if (mine !== browseGeneration) return;
      browseResult.set(result);
    } catch (err) {
      if (mine !== browseGeneration) return;
      browseError.set(describeError(err));
    } finally {
      if (mine === browseGeneration) browseLoading.set(false);
    }
  };

  const toggleBrowser = () => {
    const next = !browserOpen();
    browserOpen.set(next);
    if (next) {
      const trimmed = workspaceRoot().trim();
      void loadDirectory(trimmed !== "" ? trimmed : undefined);
    } else {
      browseGeneration += 1;
      browseLoading.set(false);
      browseError.set(null);
    }
  };

  const useCurrentFolder = () => {
    const current = browseResult()?.path;
    if (current === undefined || current === "") return;
    workspaceRoot.set(current);
    browserOpen.set(false);
  };

  const createScratch = async () => {
    const envId = props.environmentId;
    if (busy() || scratchBusy() || envId === null) return;
    scratchBusy.set(true);
    error.set(null);
    try {
      const response = await props.registry.ensureScratchProject(envId);
      props.registry.selectEnvironmentProjectThread(envId, response.project.id, null);
      title.set("");
      workspaceRoot.set("");
      browserOpen.set(false);
      browseResult.set(null);
      props.onClose();
    } catch (createError) {
      error.set(describeError(createError));
    } finally {
      scratchBusy.set(false);
    }
  };

  const submit = async () => {
    const envId = props.environmentId;
    if (busy() || scratchBusy() || envId === null) return;
    const pathValue = workspaceRoot().trim();
    if (pathValue === "") {
      error.set("Enter a workspace directory path.");
      return;
    }
    const titleValue = title().trim() || basenameFromPath(pathValue) || "Project";
    busy.set(true);
    error.set(null);
    try {
      const projectId = crypto.randomUUID();
      await dispatchChecked(props.registry, envId, {
        type: "projectCreate",
        projectId,
        title: titleValue,
        workspaceRoot: pathValue,
      });
      props.registry.selectEnvironmentProjectThread(envId, projectId, null);
      title.set("");
      workspaceRoot.set("");
      browserOpen.set(false);
      browseResult.set(null);
      props.onClose();
    } catch (createError) {
      error.set(describeError(createError));
    } finally {
      busy.set(false);
    }
  };

  return (
    <Dialog
      open={props.environmentId !== null}
      onClose={props.onClose}
      accessibilityLabel="Add project"
      backdropClass="bg-black/40"
      class="w-full max-w-md overflow-hidden rounded-xl border border-border/80 bg-popover p-4 shadow-xl"
    >
      <View class="flex-col gap-3" style={{ height: 460 }}>
        <View class="shrink-0 flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-sm font-semibold text-foreground">Add project</Text>
            <Text class="text-xs text-muted-foreground">
              Connect a local repository or folder on this machine.
            </Text>
          </View>
          <UiIconButton
            icon="x"
            size="sm"
            accessibilityLabel="Close add project dialog"
            onPress={props.onClose}
          />
        </View>
        <View class="shrink-0 flex-row items-end gap-2">
          <UiField
            label="Workspace path"
            value={workspaceRoot()}
            onChange={workspaceRoot.set}
            placeholder="/home/me/code/project"
            mono
            testID="add-project-path"
            onSubmit={() => void submit()}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label={browserOpen() ? "Hide" : "Browse…"}
            onPress={toggleBrowser}
            testID="add-project-browse"
          />
        </View>
        <If when={browserOpen()}>
          <View class="flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-background/60">
            <View class="shrink-0 border-b border-border/60 px-2.5 py-1.5 flex-row items-center justify-between gap-2">
              <Text class="flex-1 min-w-0 truncate font-mono text-xs text-muted-foreground">
                {browseResult()?.path ?? (browseLoading() ? "Loading…" : "Select a directory")}
              </Text>
              <UiButton
                size="xs"
                variant="secondary"
                label="Use current folder"
                disabled={browseLoading() || browseResult() === null}
                onPress={useCurrentFolder}
                testID="add-project-use-dir"
              />
            </View>
            <If when={browseError() !== null}>
              <View class="shrink-0 p-2">
                <UiErrorBanner message={browseError()} />
              </View>
            </If>
            <Scroll class="flex-1 min-h-0" contentClass="p-1 gap-0.5">
              <If when={browseLoading() && browseResult() === null}>
                <Text class="px-2 py-2 text-xs text-muted-foreground">Loading folders…</Text>
              </If>
              <If when={browseResult()?.parentPath}>
                {(parentPath) => (
                  <Button
                    accessibilityLabel="Open parent directory"
                    onPress={() => void loadDirectory(parentPath())}
                    class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                  >
                    <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="flex-1 min-w-0 truncate font-mono text-xs text-foreground">
                      ..
                    </Text>
                  </Button>
                )}
              </If>
              <Each of={browseDirs()} key={(entry) => entry.path}>
                {(entry) => (
                  <Button
                    accessibilityLabel={`Open folder ${entry().name}`}
                    onPress={() => void loadDirectory(entry().path)}
                    class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                  >
                    <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                      {entry().name}
                    </Text>
                    <If when={entry().isGitRepo}>
                      <View class="shrink-0 rounded-sm bg-muted px-1.5 py-0.5">
                        <Text class="text-[10px] font-mono leading-none text-muted-foreground">
                          git
                        </Text>
                      </View>
                    </If>
                  </Button>
                )}
              </Each>
              <If
                when={
                  !browseLoading() &&
                  browseResult() !== null &&
                  browseDirs().length === 0
                }
              >
                <Text class="px-2 py-2 text-xs text-muted-foreground">
                  No subdirectories in this folder.
                </Text>
              </If>
            </Scroll>
          </View>
        </If>
        <View class="shrink-0">
          <UiField
            label="Title (optional)"
            value={title()}
            onChange={title.set}
            placeholder={basenameFromPath(workspaceRoot()) || "Auto-filled from folder name"}
            testID="add-project-title"
            onSubmit={() => void submit()}
          />
        </View>
        <UiErrorBanner message={error()} />
        <If when={!browserOpen()}>
          <View class="flex-1" />
        </If>
        <View class="shrink-0 flex-row items-center justify-between gap-2 pt-1">
          <UiButton
            size="sm"
            variant="secondary"
            label={scratchBusy() ? "Creating…" : "Create scratch project"}
            busy={scratchBusy()}
            disabled={busy() || scratchBusy()}
            onPress={() => void createScratch()}
            testID="add-project-scratch"
          />
          <View class="flex-row items-center gap-2">
            <UiButton size="sm" variant="ghost" label="Cancel" onPress={props.onClose} />
            <UiButton
              size="sm"
              variant="primary"
              label={busy() ? "Adding…" : "Add project"}
              busy={busy()}
              disabled={busy() || scratchBusy() || workspaceRoot().trim() === ""}
              onPress={() => void submit()}
              testID="add-project-submit"
            />
          </View>
        </View>
      </View>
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
      onClose={props.onClose}
      accessibilityLabel="Delete project"
      backdropClass="bg-black/40"
      class="w-full max-w-md overflow-hidden rounded-xl border border-border/80 bg-popover p-4 shadow-xl"
    >
      <View class="gap-3" testID="delete-project-dialog">
        <View class="flex-row items-start justify-between gap-2">
          <View class="gap-1 flex-1 min-w-0">
            <Text class="text-sm font-semibold text-foreground">Delete project</Text>
            <Text class="text-xs text-muted-foreground">
              {props.target !== null
                ? `Remove “${props.target.project.title}” and its ${threadLabel()} from this server? Files on disk will not be deleted.`
                : ""}
            </Text>
          </View>
          <UiIconButton
            icon="x"
            size="sm"
            accessibilityLabel="Close delete project dialog"
            onPress={props.onClose}
          />
        </View>
        <If when={props.target !== null}>
          <View class="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
            <Text class="truncate font-mono text-xs text-muted-foreground">
              {props.target?.project.workspaceRoot ?? ""}
            </Text>
          </View>
        </If>
        <UiErrorBanner message={error()} />
        <View class="flex-row items-center justify-end gap-2 pt-1">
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
        </View>
      </View>
    </Dialog>
  );
}
