import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type { ProjectId, ProjectShell, ThreadId, WorkspaceMode } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  buildThreadTreeRows,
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
}

export function Sidebar(props: SidebarProps) {
  const searchQuery = signal("");
  const showArchived = signal(false);
  const workspaceMode = signal<WorkspaceMode>("shared");
  const addProjectOpen = signal(false);
  const sidebarError = signal<string | null>(null);
  const pendingThreadSelection = signal<ThreadId | null>(null);

  const store = computed(() => props.registry.activeStore());
  const environments = computed(() => props.registry.environments());
  const activeEnvironment = computed(() => {
    const id = props.registry.activeEnvironmentId();
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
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
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);

  effect(() => {
    const pending = pendingThreadSelection();
    if (pending === null) return;
    const threads = store()?.threads() ?? [];
    if (threads.some((thread) => thread.id === pending)) {
      props.registry.selectThread(pending);
      pendingThreadSelection.set(null);
    }
  });

  const createThread = async (projectId: ProjectId) => {
    const environmentId = props.registry.activeEnvironmentId();
    const currentStore = store();
    if (environmentId === null || currentStore === null) {
      sidebarError.set("Pair and connect a server before creating a thread.");
      return;
    }
    sidebarError.set(null);
    const threadId = crypto.randomUUID();
    const modelSelection = resolvePiModelSelection(currentStore);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadCreate",
        threadId,
        projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: workspaceMode(),
      });
      props.registry.selectProject(projectId);
      pendingThreadSelection.set(threadId);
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
          <If when={activeEnvironment() !== null}>
            <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-xs text-muted-foreground">
            {activeEnvironment() !== null
              ? "Direct-IP workspace"
              : "No cloud relay or account required"}
          </Text>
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
          <UiButton
            size="xs"
            variant={addProjectOpen() ? "secondary" : "primary"}
            label={addProjectOpen() ? "Cancel" : "Add project"}
            onPress={() => addProjectOpen.update((open) => !open)}
            testID="toggle-add-project"
          />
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
        <If when={addProjectOpen()}>
          <AddProjectForm
            registry={props.registry}
            onClose={() => addProjectOpen.set(false)}
          />
        </If>

        <UiErrorBanner message={sidebarError()} />

        <If when={projects().length === 0}>
          <View class="gap-1 rounded-md border border-dashed border-border p-3">
            <Text class="text-xs font-medium text-foreground">
              {environments().length === 0
                ? "No server paired"
                : connectionState() === "connected"
                  ? "No projects yet"
                  : "Waiting for server…"}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {environments().length === 0
                ? "Pair a direct-IP mmq-server to load projects and threads."
                : connectionState() === "connected"
                  ? "Use Add project above with a title and workspace path."
                  : "The environment will load its projects once it connects."}
            </Text>
          </View>
        </If>

        <Each of={projects()} key={(project) => project.id}>
          {(project) => (
            <ProjectSection
              registry={props.registry}
              project={project}
              query={searchQuery()}
              showArchived={showArchived()}
              onCreateThread={(projectId) => void createThread(projectId)}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}

interface ProjectSectionProps {
  registry: ClientRegistry;
  project: Accessor<ProjectShell>;
  query: string;
  showArchived: boolean;
  onCreateThread: (projectId: ProjectId) => void;
}

function ProjectSection(props: ProjectSectionProps) {
  const store = computed(() => props.registry.activeStore());
  const rows = computed(() => {
    const currentStore = store();
    if (currentStore === null) return [];
    const projectId = props.project().id;
    const threads = currentStore.threads().filter((thread) => thread.projectId === projectId);
    return buildThreadTreeRows(threads, props.query, props.showArchived);
  });
  const activeProject = computed(
    () => props.registry.activeProjectId() === props.project().id,
  );

  return (
    <View class="gap-1">
      <View
        class="flex-row items-center gap-1 rounded-md"
        classList={{ "bg-sidebar-accent": activeProject() }}
      >
        <Button
          onPress={() => props.registry.selectProject(props.project().id)}
          accessibilityLabel={`Select project ${props.project().title}`}
          class="flex-1 min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-sidebar-accent"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <Text
              class="text-sm font-medium truncate text-sidebar-foreground"
              classList={{ "text-sidebar-accent-foreground": activeProject() }}
            >
              {props.project().title}
            </Text>
            <Text class="text-xs text-muted-foreground truncate">
              {props.project().workspaceRoot}
            </Text>
          </View>
          <Text class="text-xs text-muted-foreground">
            {`${rows().length}`}
          </Text>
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
            {(row) => <ThreadRow registry={props.registry} row={row} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

interface ThreadRowProps {
  registry: ClientRegistry;
  row: Accessor<ThreadTreeRow>;
}

function ThreadRow(props: ThreadRowProps) {
  const busy = signal(false);
  const rowError = signal<string | null>(null);
  const thread = computed(() => props.row().thread);
  const depth = computed(() => props.row().depth);
  const active = computed(() => props.registry.activeThreadId() === thread().id);
  const archived = computed(() => thread().archivedAt !== null);
  const status = computed(() => threadStatusMeta(thread().status));
  const branch = computed(() => thread().workspace?.branch ?? null);
  const linkOrigin = computed(() => thread().linkOrigin ?? null);
  const handoff = computed(() => thread().handoff ?? null);

  const openThread = () => {
    props.registry.selectThread(thread().id);
  };

  const toggleArchive = async () => {
    if (busy()) return;
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) {
      rowError.set("No active environment.");
      return;
    }
    busy.set(true);
    rowError.set(null);
    try {
      if (thread().archivedAt !== null) {
        await dispatchChecked(props.registry, environmentId, {
          type: "threadUnarchive",
          threadId: thread().id,
        });
      } else {
        await dispatchChecked(props.registry, environmentId, {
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
    <View class="gap-1">
      <View
        class="flex-row items-center gap-1 rounded-md"
        classList={{ "bg-sidebar-accent": active() }}
        style={{ paddingLeft: 4 + depth() * 14 }}
      >
        <Button
          onPress={openThread}
          accessibilityLabel={`Open thread ${thread().title}`}
          class="flex-1 min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-sidebar-accent"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text
                class="text-sm text-sidebar-foreground truncate"
                classList={{ "font-medium text-sidebar-accent-foreground": active() }}
              >
                {thread().title}
              </Text>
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
      <UiErrorBanner message={rowError()} />
    </View>
  );
}

interface AddProjectFormProps {
  registry: ClientRegistry;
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
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) {
      error.set("Pair and connect a server first.");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      const projectId = crypto.randomUUID();
      await dispatchChecked(props.registry, environmentId, {
        type: "projectCreate",
        projectId,
        title: titleValue,
        workspaceRoot: pathValue,
      });
      props.registry.selectProject(projectId);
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
