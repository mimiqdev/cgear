import type { Accessor } from "nsh";
import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadShell,
  WorkspaceMode,
} from "../contracts";
import type { ClientRegistry, ConnectionState } from "../runtime";
import {
  connectionMeta,
  describeError,
  dispatchChecked,
  formatHostPort,
  resolvePiModelSelection,
  threadStatusMeta,
  type ThreadTreeRow,
} from "./logic";
import {
  UiBadge,
  UiButton,
  UiErrorBanner,
  UiField,
  UiToggle,
} from "./primitives";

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

function isPinnedThread(thread: ThreadShell): boolean {
  return thread.pinnedAt !== undefined && thread.pinnedAt !== null;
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

function connectionDotClass(state: ConnectionState): Record<string, boolean> {
  return {
    "bg-emerald-500": state === "connected",
    "bg-sky-500": state === "connecting" || state === "reconnecting",
    "bg-red-500": state === "auth_error",
  };
}

export function Sidebar(props: SidebarProps) {
  const searchQuery = signal("");
  const showArchived = signal(false);
  const workspaceMode = signal<WorkspaceMode>("shared");
  const addProjectEnvId = signal<EnvironmentId | null>(null);
  const sidebarError = signal<string | null>(null);

  const environments = computed(() => props.registry.environments());
  const entries = computed(() => props.registry.allEnvironmentEntries());
  const activeEnvironment = computed(() => {
    const id = props.registry.activeEnvironmentId();
    if (id === null) return null;
    return entries().find((entry) => entry.environmentId === id)?.saved ?? null;
  });
  const activeEnvironmentName = computed(
    () => activeEnvironment()?.displayName ?? "No server paired",
  );
  const activeEnvironmentHost = computed(() => {
    const environment = activeEnvironment();
    return environment !== null
      ? formatHostPort(environment)
      : "Pair an mmq-server to begin";
  });
  const activeStore = computed(() => props.registry.activeStore());
  const activeConnectionState = computed(
    () => activeStore()?.connectionState() ?? "disconnected",
  );
  const activeConnectionStatus = computed(() =>
    connectionMeta(activeConnectionState()),
  );

  const createThread = async (environmentId: EnvironmentId, projectId: ProjectId) => {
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
    const runtimeMode = props.registry.getPreferredRuntimeMode(environmentId);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadCreate",
        threadId,
        projectId,
        title: "New thread",
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: workspaceMode(),
      });
      props.registry.selectEnvironmentProjectThread(environmentId, projectId, threadId);
    } catch (error) {
      sidebarError.set(describeError(error));
    }
  };

  return (
    <View class="h-full flex-1 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      <View class="shrink-0 gap-2 border-b border-sidebar-border p-3">
        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-semibold text-sidebar-foreground truncate">
              {activeEnvironmentName()}
            </Text>
            <Text class="text-xs text-muted-foreground truncate">
              {activeEnvironmentHost()}
            </Text>
          </View>
          <UiButton
            size="xs"
            variant="secondary"
            label="Search ⌘K"
            accessibilityLabel="Open command palette"
            disabled={props.onOpenCommandPalette === undefined}
            onPress={() => props.onOpenCommandPalette?.()}
            testID="open-command-palette"
          />
        </View>
        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <View
              class="size-2 rounded-full bg-muted-foreground"
              classList={connectionDotClass(activeConnectionState())}
            />
            <Text class="flex-1 text-xs text-muted-foreground truncate">
              {activeEnvironment() !== null
                ? activeConnectionStatus().label
                : "No cloud relay or account required"}
            </Text>
          </View>
          <UiButton
            size="xs"
            variant="secondary"
            label={environments().length > 0 ? "Environments" : "Pair server"}
            onPress={props.onOpenPairing}
            testID="open-pairing"
          />
        </View>
      </View>

      <View class="shrink-0 gap-2 border-b border-sidebar-border px-3 py-2">
        <Input
          value={searchQuery()}
          onChange={({ value }) => searchQuery.set(value)}
          placeholder="Search threads"
          autoCapitalize="none"
          autoCorrect={false}
          testID="sidebar-search"
          class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
        />
        <View class="flex-row items-center gap-2">
          <UiToggle
            checked={showArchived()}
            onChange={showArchived.set}
            label="Show archived"
            accessibilityLabel="Show archived threads"
          />
          <View class="flex-1" />
          <Text class="text-xs text-muted-foreground">
            {`${entries().length} ${entries().length === 1 ? "machine" : "machines"}`}
          </Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="text-xs text-muted-foreground">New thread:</Text>
          <UiButton
            size="xs"
            variant={workspaceMode() === "shared" ? "primary" : "secondary"}
            selected={workspaceMode() === "shared"}
            label="Shared"
            accessibilityLabel="Create new threads in the shared workspace"
            onPress={() => workspaceMode.set("shared")}
            testID="new-thread-mode-shared"
          />
          <UiButton
            size="xs"
            variant={workspaceMode() === "worktree" ? "primary" : "secondary"}
            selected={workspaceMode() === "worktree"}
            label="Worktree"
            accessibilityLabel="Create new threads in a Git worktree"
            onPress={() => workspaceMode.set("worktree")}
            testID="new-thread-mode-worktree"
          />
        </View>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="gap-2 p-2">
        <UiErrorBanner message={sidebarError()} />

        <If when={entries().length === 0}>
          <View class="gap-1 rounded-md border border-dashed border-border p-3">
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
              query={searchQuery()}
              showArchived={showArchived()}
              addProjectOpen={addProjectEnvId() === entry().environmentId}
              onToggleAddProject={() =>
                addProjectEnvId.update((current) =>
                  current === entry().environmentId ? null : entry().environmentId,
                )
              }
              onCloseAddProject={() => addProjectEnvId.set(null)}
              onCreateThread={(environmentId, projectId) =>
                void createThread(environmentId, projectId)
              }
            />
          )}
        </Each>
      </Scroll>

      <View
        testID="sidebar-footer"
        class="shrink-0 border-t border-sidebar-border bg-sidebar px-3 py-2"
      >
        <UiButton
          size="sm"
          variant="secondary"
          label="Settings ⌘,"
          accessibilityLabel="Open settings"
          disabled={props.onOpenSettings === undefined}
          onPress={() => props.onOpenSettings?.()}
          testID="open-settings"
          style={{ alignSelf: "stretch" }}
        />
      </View>
    </View>
  );
}

interface EnvironmentSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  query: string;
  showArchived: boolean;
  addProjectOpen: boolean;
  onToggleAddProject: () => void;
  onCloseAddProject: () => void;
  onCreateThread: (environmentId: EnvironmentId, projectId: ProjectId) => void;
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
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const isActiveEnvironment = computed(
    () => props.registry.activeEnvironmentId() === props.environmentId,
  );
  const displayName = computed(() => saved()?.displayName ?? props.environmentId);
  const host = computed(() => {
    const current = saved();
    return current !== null ? formatHostPort(current) : "";
  });

  return (
    <View
      class="gap-1.5 rounded-lg border border-sidebar-border bg-background/40 p-2"
      testID={`environment-${props.environmentId}`}
    >
      <View class="flex-row items-center gap-1.5">
        <View
          class="size-2 rounded-full bg-muted-foreground"
          classList={connectionDotClass(connectionState())}
          testID={`environment-dot-${props.environmentId}`}
        />
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-1.5">
            <Text class="truncate text-sm font-semibold text-sidebar-foreground">
              {displayName()}
            </Text>
            <If when={isActiveEnvironment()}>
              <UiBadge
                label="Active"
                tone="accent"
                testID={`environment-active-${props.environmentId}`}
              />
            </If>
          </View>
          <Text class="truncate text-xs text-muted-foreground">{host()}</Text>
        </View>
        <UiBadge
          label={connectionStatus().label}
          tone={connectionStatus().tone}
          testID={`environment-status-${props.environmentId}`}
        />
      </View>

      <View class="flex-row items-center gap-1.5">
        <Text class="flex-1 text-xs text-muted-foreground">
          {`${projects().length} ${projects().length === 1 ? "project" : "projects"}`}
        </Text>
        <UiButton
          size="xs"
          variant={props.addProjectOpen ? "secondary" : "ghost"}
          label={props.addProjectOpen ? "Cancel" : "Add project"}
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
          <Text class="text-xs font-medium text-foreground">
            {connectionState() === "connected" ? "No projects yet" : "Waiting for server…"}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {connectionState() === "connected"
              ? "Use Add project to give this machine a workspace."
              : "The environment will load its projects once it connects."}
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
                query={props.query}
                showArchived={props.showArchived}
                onCreateThread={(projectId) =>
                  props.onCreateThread(props.environmentId, projectId)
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
  query: string;
  showArchived: boolean;
  onCreateThread: (projectId: ProjectId) => void;
}

function ProjectSection(props: ProjectSectionProps) {
  const store = computed(
    () =>
      props.registry
        .allEnvironmentEntries()
        .find((entry) => entry.environmentId === props.environmentId)?.store ?? null,
  );
  const rows = computed(() => {
    const currentStore = store();
    if (currentStore === null) return [];
    const projectId = props.project().id;
    const threads = currentStore.threads().filter((thread) => thread.projectId === projectId);
    return buildSidebarThreadRows(threads, props.query, props.showArchived);
  });
  const activeProject = computed(
    () =>
      props.registry.activeEnvironmentId() === props.environmentId &&
      props.registry.activeProjectId() === props.project().id,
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
    <View class="gap-1">
      <View
        class="flex-row items-center gap-1 rounded-md"
        classList={{ "bg-sidebar-accent": activeProject() }}
      >
        <Button
          onPress={openProject}
          accessibilityLabel={`Select project ${props.project().title}`}
          class="flex-1 min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-sidebar-accent"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <Text
              class="truncate text-sm font-medium text-sidebar-foreground"
              classList={{ "text-sidebar-accent-foreground": activeProject() }}
            >
              {props.project().title}
            </Text>
            <Text class="truncate text-xs text-muted-foreground">
              {props.project().workspaceRoot}
            </Text>
          </View>
          <Text class="text-xs text-muted-foreground">{`${rows().length}`}</Text>
        </Button>
        <UiButton
          size="xs"
          variant="ghost"
          label="New"
          accessibilityLabel={`New thread in ${props.project().title}`}
          onPress={() => props.onCreateThread(props.project().id)}
          testID={`new-thread-${props.project().id}`}
        />
      </View>

      <If when={rows().length === 0}>
        <Text class="px-2 py-1 text-xs text-muted-foreground">
          {props.query.trim() !== ""
            ? "No matching threads."
            : "No threads yet. Press New to start one."}
        </Text>
      </If>

      <If when={rows().length > 0}>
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
  const thread = computed(() => props.row().thread);
  const depth = computed(() => props.row().depth);
  const active = computed(
    () =>
      props.registry.activeEnvironmentId() === props.environmentId &&
      props.registry.activeThreadId() === thread().id,
  );
  const archived = computed(() => thread().archivedAt !== null);
  const pinned = computed(() => isPinnedThread(thread()));
  const status = computed(() => threadStatusMeta(thread().status));
  const branch = computed(() => thread().workspace?.branch ?? null);
  const linkOrigin = computed(() => thread().linkOrigin ?? null);
  const handoff = computed(() => thread().handoff ?? null);
  const unread = computed(() =>
    props.registry.isThreadUnread(props.environmentId, thread().id),
  );
  const goalActive = computed(() => thread().goal?.status === "active");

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

  return (
    <View class="gap-0.5">
      <View
        class="gap-0.5 rounded-md"
        classList={{ "bg-sidebar-accent": active() }}
        style={{ paddingLeft: depth() * 12 }}
      >
        <View class="flex-row items-center gap-1">
          <Button
            onPress={openThread}
            accessibilityLabel={`Open thread ${thread().title}`}
            testID={`thread-${thread().id}`}
            class="flex-1 min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-sidebar-accent"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <If when={unread()}>
                  <View
                    testID={`thread-unread-${thread().id}`}
                    accessibilityLabel="Unread thread"
                    class="size-1.5 shrink-0 rounded-full bg-primary"
                  />
                </If>
                <Text
                  class="truncate text-sm text-sidebar-foreground"
                  classList={{ "font-medium text-sidebar-accent-foreground": active() }}
                >
                  {thread().title}
                </Text>
                <If when={pinned()}>
                  <UiBadge
                    label="Pinned"
                    tone="accent"
                    testID={`thread-pinned-${thread().id}`}
                  />
                </If>
                <If when={goalActive()}>
                  <UiBadge
                    label="Goal"
                    tone="info"
                    testID={`thread-goal-${thread().id}`}
                  />
                </If>
                <If when={thread().lineage.parentThreadId !== null}>
                  <Text class="text-xs text-muted-foreground">
                    {thread().lineage.relationshipToParent ?? "child"}
                  </Text>
                </If>
              </View>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <UiBadge label={status().label} tone={status().tone} />
                <If when={branch()}>
                  {(branchName) => (
                    <UiBadge
                      label={branchName()}
                      tone="neutral"
                      testID={`thread-branch-${thread().id}`}
                    />
                  )}
                </If>
                <If when={linkOrigin()}>
                  {(origin) => (
                    <UiBadge
                      label={origin().fenced ? "Linked · fenced" : "Linked"}
                      tone={origin().fenced ? "warning" : "info"}
                      testID={`thread-link-${thread().id}`}
                    />
                  )}
                </If>
                <If when={handoff()}>
                  {(record) => (
                    <UiBadge
                      label="Handoff"
                      tone={
                        record().status === "failed"
                          ? "danger"
                          : record().status === "released" ||
                              record().status === "adopted"
                            ? "success"
                            : "warning"
                      }
                      testID={`thread-handoff-${thread().id}`}
                    />
                  )}
                </If>
                <If when={thread().pendingRequestCount > 0}>
                  <Text class="text-xs text-amber-700 dark:text-amber-300">
                    {`${thread().pendingRequestCount} pending`}
                  </Text>
                </If>
                <If when={archived()}>
                  <Text class="text-xs text-muted-foreground">Archived</Text>
                </If>
              </View>
            </View>
          </Button>
        </View>
        <View class="flex-row flex-wrap items-center gap-1 px-2 pb-1">
          <UiButton
            size="xs"
            variant="ghost"
            label={pinned() ? "Unpin" : "Pin"}
            accessibilityLabel={
              pinned()
                ? `Unpin thread ${thread().title}`
                : `Pin thread ${thread().title}`
            }
            disabled={busy()}
            onPress={() => void togglePin()}
            testID={`pin-thread-${thread().id}`}
          />
          <UiButton
            size="xs"
            variant="ghost"
            label="Fork"
            accessibilityLabel={`Fork thread ${thread().title}`}
            disabled={busy()}
            onPress={() => void forkThread()}
            testID={`fork-thread-${thread().id}`}
          />
          <UiButton
            size="xs"
            variant="ghost"
            label={archived() ? "Restore" : "Archive"}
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
    <View class="gap-2 rounded-lg border border-border bg-card p-3 text-card-foreground">
      <Text class="text-sm font-medium text-foreground">Add project</Text>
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
      <View class="flex-row items-center gap-2">
        <UiButton
          size="sm"
          variant="primary"
          label={busy() ? "Creating…" : "Create project"}
          busy={busy()}
          disabled={busy()}
          onPress={() => void submit()}
          testID="add-project-submit"
        />
        <UiButton size="sm" variant="ghost" label="Cancel" onPress={props.onClose} />
      </View>
    </View>
  );
}
