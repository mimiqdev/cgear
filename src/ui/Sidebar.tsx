import type { Accessor, ContextMenuEvent } from "nsh";
import { computed, effect, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Tab, Tabs } from "nsh/base";

import type {
  EnvironmentId,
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
import { UiIcon, UiIconButton } from "./icons";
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
}

interface SidebarThreadTreeNode {
  readonly thread: ThreadShell;
  readonly children: SidebarThreadTreeNode[];
}

type SidebarThreadFilter = "all" | "running" | "pinned";

const THEME_CYCLE: readonly ThemePreference[] = ["system", "dark", "light"];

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

function threadDotClass(status: ThreadStatus): Record<string, boolean> {
  return {
    "bg-sky-500": status === "running",
    "bg-amber-500": status === "waiting_approval" || status === "interrupted",
    "bg-red-500": status === "error",
    "bg-muted-foreground/40": status === "idle",
  };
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
      return true;
    case "running":
      return thread.status === "running";
    case "pinned":
      return isPinnedThread(thread);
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
 * first within every project, matching the sidebar's tree and search behavior.
 */
function buildSidebarThreadRows(
  threads: readonly ThreadShell[],
  query: string,
  showArchived: boolean,
): ThreadTreeRow[] {
  const visible = threads.filter((thread) => showArchived || thread.archivedAt === null);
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
  const matches = (thread: ThreadShell): boolean => {
    if (normalizedQuery === "") return true;
    if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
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
  const showArchived = signal(false);
  const threadFilter = signal<SidebarThreadFilter>("all");
  const addProjectEnvId = signal<EnvironmentId | null>(null);
  const sidebarError = signal<string | null>(null);
  const collapsedProjects = signal<Record<string, boolean>>({});
  const notificationsEnabled = signal(false);
  const previousThreadStatuses = new Map<string, ThreadStatus>();

  const environments = computed(() => props.registry.environments());
  const entries = computed(() => props.registry.allEnvironmentEntries());
  const theme = computed(() => props.registry.theme());
  const themeIcon = computed(() => themeIconName(theme()));

  effect(() => {
    setColorScheme(props.registry.theme());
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

  const cycleTheme = () => {
    const next = nextTheme(theme());
    setColorScheme(next);
    void props.registry.setTheme(next).catch((error) => {
      sidebarError.set(describeError(error));
    });
  };

  return (
    <View class="h-full flex-1 flex-col border-r border-border/60 bg-muted/30 text-foreground">
      <View class="h-11 shrink-0 px-3 flex-row items-center justify-between gap-2">
        <Text class="truncate text-xs font-semibold tracking-tight text-foreground">
          mmq-studio
        </Text>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <UiIconButton
            icon="search"
            size="sm"
            accessibilityLabel="Open command palette"
            disabled={props.onOpenCommandPalette === undefined}
            onPress={() => props.onOpenCommandPalette?.()}
            testID="open-command-palette"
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
            icon="archive"
            size="sm"
            active={showArchived()}
            accessibilityLabel={
              showArchived() ? "Hide archived threads" : "Show archived threads"
            }
            onPress={() => showArchived.update((value) => !value)}
            testID="sidebar-toggle-archived"
          />
        </View>
      </View>

      <View class="shrink-0 px-3 pb-1.5">
        <Tabs
          orientation="horizontal"
          accessibilityLabel="Filter threads by status"
          class="flex-row items-center gap-0.5"
        >
          <Tab
            selected={threadFilter() === "all"}
            onPress={() => threadFilter.set("all")}
            testID="sidebar-filter-all"
            class="h-6 flex-1 items-center justify-center rounded-md px-2 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": threadFilter() === "all",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground": threadFilter() !== "all",
            }}
          >
            <Text class="text-xs font-medium">All</Text>
          </Tab>
          <Tab
            selected={threadFilter() === "running"}
            onPress={() => threadFilter.set("running")}
            testID="sidebar-filter-running"
            class="h-6 flex-1 items-center justify-center rounded-md px-2 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": threadFilter() === "running",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground": threadFilter() !== "running",
            }}
          >
            <Text class="text-xs font-medium">Running</Text>
          </Tab>
          <Tab
            selected={threadFilter() === "pinned"}
            onPress={() => threadFilter.set("pinned")}
            testID="sidebar-filter-pinned"
            class="h-6 flex-1 items-center justify-center rounded-md px-2 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": threadFilter() === "pinned",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground": threadFilter() !== "pinned",
            }}
          >
            <Text class="text-xs font-medium">Pinned</Text>
          </Tab>
        </Tabs>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="px-2 py-1.5 gap-2">
        <UiErrorBanner message={sidebarError()} />

        <If when={entries().length === 0}>
          <View class="gap-0.5 px-1 py-1">
            <Text class="text-xs font-medium text-foreground">No server paired</Text>
            <Text class="text-xs text-muted-foreground">
              Pair a direct-IP mmq-server to load projects and threads.
            </Text>
          </View>
        </If>

        <Each of={entries()} key={(entry) => entry.environmentId}>
          {(entry) => (
            <EnvironmentSection
              registry={props.registry}
              environmentId={entry().environmentId}
              showArchived={showArchived()}
              threadFilter={threadFilter()}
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
              collapsedProjects={collapsedProjects}
              onToggleProjectCollapsed={toggleProjectCollapsed}
            />
          )}
        </Each>
      </Scroll>

      <View
        testID="sidebar-footer"
        class="h-10 shrink-0 border-t border-border/60 px-2.5 flex-row items-center justify-between"
      >
        <Button
          disabled={props.onOpenSettings === undefined}
          accessibilityLabel="Open settings"
          onPress={() => props.onOpenSettings?.()}
          testID="open-settings"
          class="h-7 flex-row items-center gap-1.5 rounded-md px-2 transition hover:bg-accent/80 active:opacity-80 disabled:opacity-40"
        >
          <UiIcon name="settings" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs text-muted-foreground">Settings</Text>
        </Button>
        <UiIconButton
          icon={themeIcon()}
          size="xs"
          accessibilityLabel="Cycle color theme"
          onPress={cycleTheme}
          testID="sidebar-theme-toggle"
        />
      </View>
    </View>
  );
}

interface EnvironmentSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  showArchived: boolean;
  threadFilter: SidebarThreadFilter;
  addProjectOpen: boolean;
  onToggleAddProject: () => void;
  onCloseAddProject: () => void;
  onCreateThread: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    mode: WorkspaceMode,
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

  return (
    <View class="gap-1" testID={`environment-${props.environmentId}`}>
      <View class="h-7 px-1 flex-row items-center gap-1.5">
        <View
          class="size-1.5 shrink-0 rounded-full"
          classList={connectionDotClass(connectionState())}
          testID={`environment-dot-${props.environmentId}`}
        />
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <Text
            class="flex-1 min-w-0 truncate text-xs font-medium"
            classList={{
              "text-foreground": isActiveEnvironment(),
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

      <If when={props.addProjectOpen}>
        <AddProjectForm
          registry={props.registry}
          environmentId={props.environmentId}
          onClose={props.onCloseAddProject}
        />
      </If>

      <If when={projects().length === 0}>
        <View class="gap-0.5 px-1 py-0.5">
          <Text class="text-xs text-muted-foreground">
            {connectionState() === "connected" ? "No projects yet" : "Waiting for server…"}
          </Text>
          <Text class="text-xs text-muted-foreground/60">
            {connectionState() === "connected"
              ? "Use + to give this machine a workspace."
              : "Projects load once this environment connects."}
          </Text>
        </View>
      </If>

      <If when={projects().length > 0}>
        <View class="gap-1">
          <Each of={projects()} key={(project) => project.id}>
            {(project) => (
              <ProjectSection
                registry={props.registry}
                environmentId={props.environmentId}
                project={project}
                showArchived={props.showArchived}
                threadFilter={props.threadFilter}
                onCreateThread={(projectId, mode) =>
                  props.onCreateThread(props.environmentId, projectId, mode)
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
  showArchived: boolean;
  threadFilter: SidebarThreadFilter;
  onCreateThread: (projectId: ProjectId, mode: WorkspaceMode) => void;
  collapsedProjects: Accessor<Record<string, boolean>>;
  onToggleCollapsed: () => void;
}

function ProjectSection(props: ProjectSectionProps) {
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
  const rows = computed(() => {
    const threads = projectThreads().filter((thread) =>
      matchesThreadFilter(thread, props.threadFilter),
    );
    return buildSidebarThreadRows(threads, "", props.showArchived);
  });
  const emptyText = computed(() => {
    if (projectThreads().length === 0) return "No threads yet.";
    if (props.threadFilter === "running") return "No running threads.";
    if (props.threadFilter === "pinned") return "No pinned threads.";
    return "No threads yet.";
  });
  const activeProject = computed(
    () =>
      props.registry.activeEnvironmentId() === props.environmentId &&
      props.registry.activeProjectId() === props.project().id,
  );
  const collapsed = computed(
    () =>
      props.collapsedProjects()[`${props.environmentId}:${props.project().id}`] === true,
  );

  const openProject = () => {
    const currentThread = props.registry.activeThreadId();
    const sameContext =
      props.registry.activeEnvironmentId() === props.environmentId &&
      props.registry.activeProjectId() === props.project().id;
    const keepThread =
      sameContext &&
      currentThread !== null &&
      (store()?.threads().some(
        (thread) => thread.id === currentThread && thread.projectId === props.project().id,
      ) ??
        false)
        ? currentThread
        : null;
    props.registry.selectEnvironmentProjectThread(
      props.environmentId,
      props.project().id,
      keepThread,
    );
  };

  return (
    <View class="gap-0.5">
      <View class="h-7 px-1.5 flex-row items-center gap-1.5">
        <UiIconButton
          icon={collapsed() ? "chevronRight" : "chevronDown"}
          size="xs"
          accessibilityLabel={
            collapsed()
              ? `Expand project ${props.project().title}`
              : `Collapse project ${props.project().title}`
          }
          onPress={props.onToggleCollapsed}
          testID={`project-collapse-${props.project().id}`}
        />
        <Button
          onPress={openProject}
          accessibilityLabel={`Select project ${props.project().title}`}
          testID={`project-${props.project().id}`}
          class="flex-1 min-w-0 h-7 flex-row items-center gap-1.5 rounded-md px-1 transition hover:bg-accent/60 active:opacity-80"
        >
          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text
            class="flex-1 min-w-0 truncate text-xs font-medium"
            classList={{
              "text-foreground": activeProject(),
              "text-muted-foreground": !activeProject(),
            }}
          >
            {props.project().title}
          </Text>
        </Button>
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

      <If when={!collapsed() && rows().length === 0}>
        <Text class="px-2 py-0.5 text-xs text-muted-foreground/60">{emptyText()}</Text>
      </If>

      <If when={!collapsed() && rows().length > 0}>
        <View class="gap-0.5">
          <Each of={rows()} key={(row) => row.thread.id}>
            {(row) => (
              <ThreadRow
                registry={props.registry}
                environmentId={props.environmentId}
                row={row}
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
}

function ThreadRow(props: ThreadRowProps) {
  const busy = signal(false);
  const rowError = signal<string | null>(null);
  const threadMenuOpen = signal(false);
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

  const runThreadMenuAction = (action: () => void | Promise<void>) => {
    threadMenuOpen.set(false);
    void action();
  };

  const openThreadMenu = (event?: ContextMenuEvent) => {
    threadMenuOpen.set(true);
    const items = [
      {
        label: pinned() ? "Unpin" : "Pin",
        onSelect: () => runThreadMenuAction(togglePin),
      },
      {
        label: "Fork",
        onSelect: () => runThreadMenuAction(forkThread),
      },
      {
        label: archived() ? "Restore" : "Archive",
        onSelect: () => runThreadMenuAction(toggleArchive),
      },
      {
        label: "Copy Thread ID",
        onSelect: () => runThreadMenuAction(copyThreadId),
      },
    ];
    try {
      const pending = Menu.popup(items, event?.pagePosition);
      void pending.finally(() => threadMenuOpen.set(false));
    } catch {
      // The inline action menu remains available if the native popup cannot open.
    }
  };

  return (
    <View class="gap-0.5">
      <View
        class="h-8 rounded-md flex-row items-center gap-2"
        classList={{
          "pl-4 pr-2": depth() > 0,
          "px-2": depth() === 0,
          "bg-background text-foreground shadow-sm": active(),
          "hover:bg-accent/60": !active(),
        }}
        onContextMenu={openThreadMenu}
      >
        <Button
          onPress={openThread}
          accessibilityLabel={`Open thread ${thread().title}`}
          testID={`thread-${thread().id}`}
          class="flex-1 min-w-0 h-8 flex-row items-center gap-2 rounded-md active:opacity-80"
        >
          <If when={unread()}>
            <View
              testID={`thread-unread-${thread().id}`}
              accessibilityLabel="Unread thread"
              class="size-1.5 shrink-0 rounded-full bg-primary"
            />
          </If>
          <If when={!unread()}>
            <View
              class="size-1.5 shrink-0 rounded-full"
              classList={threadDotClass(thread().status)}
            />
          </If>
          <If when={pinned()}>
            <View testID={`thread-pinned-${thread().id}`} class="shrink-0">
              <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
            </View>
          </If>
          <Text
            class="flex-1 min-w-0 truncate text-xs"
            classList={{
              "font-medium text-foreground": active(),
              "text-muted-foreground": !active(),
            }}
          >
            {thread().title}
          </Text>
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
        </Button>

        <If when={!active()}>
          <Text class="shrink-0 text-xs text-muted-foreground/60">
            {formatRelativeShort(thread().updatedAt)}
          </Text>
        </If>

        <If when={active()}>
          <View class="shrink-0 flex-row items-center gap-0.5">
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
        </If>
      </View>
      <If when={threadMenuOpen()}>
        <View
          testID={`thread-menu-${thread().id}`}
          class="mx-2 mb-1 rounded-md border border-border/60 bg-background p-1 gap-0.5 shadow-sm"
        >
          <Button
            accessibilityLabel={pinned() ? "Unpin thread" : "Pin thread"}
            testID={`thread-menu-pin-${thread().id}`}
            onPress={() => runThreadMenuAction(togglePin)}
            class="h-6 w-full flex-row items-center gap-1.5 rounded-sm px-1.5 transition hover:bg-accent/60 active:opacity-80"
          >
            <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs">{pinned() ? "Unpin" : "Pin"}</Text>
          </Button>
          <Button
            accessibilityLabel="Fork thread"
            testID={`thread-menu-fork-${thread().id}`}
            onPress={() => runThreadMenuAction(forkThread)}
            class="h-6 w-full flex-row items-center gap-1.5 rounded-sm px-1.5 transition hover:bg-accent/60 active:opacity-80"
          >
            <UiIcon name="gitFork" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs">Fork</Text>
          </Button>
          <Button
            accessibilityLabel={archived() ? "Restore thread" : "Archive thread"}
            testID={`thread-menu-archive-${thread().id}`}
            onPress={() => runThreadMenuAction(toggleArchive)}
            class="h-6 w-full flex-row items-center gap-1.5 rounded-sm px-1.5 transition hover:bg-accent/60 active:opacity-80"
          >
            <UiIcon name="archive" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs">{archived() ? "Restore" : "Archive"}</Text>
          </Button>
          <Button
            accessibilityLabel="Copy Thread ID"
            testID={`thread-menu-copy-${thread().id}`}
            onPress={() => runThreadMenuAction(copyThreadId)}
            class="h-6 w-full flex-row items-center gap-1.5 rounded-sm px-1.5 transition hover:bg-accent/60 active:opacity-80"
          >
            <UiIcon name="copy" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs">Copy Thread ID</Text>
          </Button>
        </View>
      </If>
      <UiErrorBanner message={rowError()} />
    </View>
  );
}

interface AddProjectFormProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  onClose: () => void;
}

function AddProjectForm(props: AddProjectFormProps) {
  const title = signal("");
  const workspaceRoot = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);

  const submit = async () => {
    if (busy()) return;
    const titleValue = title().trim();
    const pathValue = workspaceRoot().trim();
    if (titleValue === "" || pathValue === "") {
      error.set("Enter both a project title and a workspace path.");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      const projectId = crypto.randomUUID();
      await dispatchChecked(props.registry, props.environmentId, {
        type: "projectCreate",
        projectId,
        title: titleValue,
        workspaceRoot: pathValue,
      });
      props.registry.selectEnvironmentProjectThread(props.environmentId, projectId, null);
      title.set("");
      workspaceRoot.set("");
      props.onClose();
    } catch (createError) {
      error.set(describeError(createError));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-1.5 rounded-md border border-border/60 bg-background/70 p-2">
      <Text class="text-xs font-medium text-foreground">Add project</Text>
      <UiField
        label="Title"
        value={title()}
        onChange={title.set}
        placeholder="My project"
        testID="add-project-title"
      />
      <UiField
        label="Workspace path"
        value={workspaceRoot()}
        onChange={workspaceRoot.set}
        placeholder="/home/me/code/project"
        testID="add-project-path"
        onSubmit={() => void submit()}
      />
      <UiErrorBanner message={error()} />
      <View class="flex-row items-center gap-1.5">
        <UiButton
          size="xs"
          variant="primary"
          label={busy() ? "Creating…" : "Create project"}
          busy={busy()}
          disabled={busy()}
          onPress={() => void submit()}
          testID="add-project-submit"
        />
        <UiButton size="xs" variant="ghost" label="Cancel" onPress={props.onClose} />
      </View>
    </View>
  );
}
