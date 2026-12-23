import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import type { EnvironmentId, ProjectId, ThreadId, ThreadSearchHit, TurnItemId } from "../contracts";
import type { ClientRegistry, ThemePreference } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import {
  describeError,
  dispatchChecked,
  resolvePiModelSelection,
  threadStatusMeta,
  type StatusMeta,
  type Tone,
} from "./logic";
import { UiErrorBanner } from "./primitives";

export interface CommandPaletteProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPairing?: () => void;
  onToggleInspector?: () => void;
  onOpenSettings?: () => void;
  onOpenAddProject?: () => void;
  onCreateScratchProject?: () => void;
  onSelectSearchHit?: (
    envId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
    itemId: TurnItemId | null,
  ) => void;
}

interface PaletteThreadItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string;
  readonly environmentName: string;
  readonly branch: string | null;
  readonly status: StatusMeta;
  readonly pinned: boolean;
  readonly unread: boolean;
}

interface PaletteMessageItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId | null;
  readonly threadTitle: string;
  readonly snippet: string;
  readonly environmentName: string;
}

interface PaletteProjectItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly environmentName: string;
}

interface PaletteActionItem {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly keywords: string;
  readonly disabled: boolean;
  readonly run: () => void;
}

const THEME_ORDER: readonly ThemePreference[] = ["system", "dark", "light"];

function nextTheme(current: ThemePreference): ThemePreference {
  const index = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(index + 1) % THEME_ORDER.length] ?? "system";
}

function statusDotClass(tone: Tone): Record<string, boolean> {
  return {
    "bg-sky-500": tone === "info",
    "bg-emerald-500": tone === "success",
    "bg-amber-500": tone === "warning",
    "bg-red-500": tone === "danger",
    "bg-primary": tone === "accent",
    "bg-muted-foreground/40": tone === "neutral",
  };
}

function matchesQuery(
  query: string,
  ...fields: Array<string | null | undefined>
): boolean {
  if (query === "") return true;
  const haystack = fields
    .filter((field): field is string => field !== null && field !== undefined && field !== "")
    .join(" ")
    .toLowerCase();
  return query
    .split(/\s+/)
    .filter((part) => part !== "")
    .every((part) => haystack.includes(part));
}

interface PaletteRow {
  readonly key: string;
  readonly disabled: boolean;
  readonly run: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const query = signal("");
  const actionError = signal<string | null>(null);
  const actionBusy = signal<string | null>(null);
  const selectedIndex = signal(0);
  const messageHits = signal<ThreadSearchHit[]>([]);
  const messageSearchLoading = signal(false);
  const messageSearchEnvId = signal<EnvironmentId | null>(null);
  let searchGeneration = 0;

  const normalizedQuery = computed(() => query().trim().toLowerCase());

  const threadItems = computed<PaletteThreadItem[]>(() => {
    const q = normalizedQuery();
    const items: PaletteThreadItem[] = [];
    for (const entry of props.registry.allEnvironmentEntries()) {
      const environmentName = entry.saved.displayName;
      const projectTitles = new Map(
        entry.store.projects().map((project) => [project.id, project.title] as const),
      );
      for (const thread of entry.store.threads()) {
        const projectTitle = projectTitles.get(thread.projectId) ?? "";
        const branch = thread.workspace?.branch ?? null;
        if (!matchesQuery(q, thread.title, projectTitle, environmentName, branch)) continue;
        items.push({
          key: `${entry.environmentId}:${thread.id}`,
          environmentId: entry.environmentId,
          projectId: thread.projectId,
          threadId: thread.id,
          title: thread.title,
          projectTitle,
          environmentName,
          branch,
          status: threadStatusMeta(thread.status),
          pinned: thread.pinnedAt !== undefined && thread.pinnedAt !== null,
          unread: props.registry.isThreadUnread(entry.environmentId, thread.id),
        });
      }
    }
    return items;
  });

  const messageItems = computed<PaletteMessageItem[]>(() => {
    const envId = messageSearchEnvId();
    if (envId === null) return [];
    const environmentName =
      props.registry.allEnvironmentEntries().find((entry) => entry.environmentId === envId)?.saved
        .displayName ?? envId;
    return messageHits().map((hit, idx) => ({
      key: `msg:${envId}:${hit.threadId}:${hit.itemId ?? idx}`,
      environmentId: envId,
      projectId: hit.projectId,
      threadId: hit.threadId,
      itemId: hit.itemId ?? null,
      threadTitle: hit.threadTitle,
      snippet: hit.snippet,
      environmentName,
    }));
  });

  const projectItems = computed<PaletteProjectItem[]>(() => {
    const q = normalizedQuery();
    const items: PaletteProjectItem[] = [];
    for (const entry of props.registry.allEnvironmentEntries()) {
      const environmentName = entry.saved.displayName;
      for (const project of entry.store.projects()) {
        if (!matchesQuery(q, project.title, project.workspaceRoot, environmentName)) {
          continue;
        }
        items.push({
          key: `${entry.environmentId}:${project.id}`,
          environmentId: entry.environmentId,
          projectId: project.id,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          environmentName,
        });
      }
    }
    return items;
  });

  const activeProject = computed(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const projectId = props.registry.activeProjectId();
    if (environmentId === null || projectId === null) return null;
    const store = props.registry.getStore(environmentId);
    if (store === null) return null;
    return store.projects().find((project) => project.id === projectId) ?? null;
  });
  const currentTheme = computed(() => props.registry.theme());

  const close = () => {
    props.onOpenChange(false);
  };

  const selectThread = (item: PaletteThreadItem) => {
    props.registry.selectEnvironmentProjectThread(
      item.environmentId,
      item.projectId,
      item.threadId,
    );
    close();
  };

  const selectMessage = (item: PaletteMessageItem) => {
    if (props.onSelectSearchHit !== undefined) {
      props.onSelectSearchHit(
        item.environmentId,
        item.projectId,
        item.threadId,
        item.itemId,
      );
    } else {
      props.registry.selectEnvironmentProjectThread(
        item.environmentId,
        item.projectId,
        item.threadId,
      );
    }
    close();
  };

  const selectProject = (item: PaletteProjectItem) => {
    props.registry.selectEnvironmentProjectThread(item.environmentId, item.projectId, null);
    close();
  };

  const createNewThread = async () => {
    if (actionBusy() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const projectId = props.registry.activeProjectId();
    if (environmentId === null || projectId === null) {
      actionError.set("Select a project before starting a new thread.");
      return;
    }
    const store = props.registry.getStore(environmentId);
    if (store === null) {
      actionError.set("The active environment is not connected.");
      return;
    }
    actionBusy.set("new-thread");
    actionError.set(null);
    try {
      const threadId = crypto.randomUUID();
      const modelSelection =
        props.registry.getPreferredModelForProject(environmentId, projectId) ??
        resolvePiModelSelection(store);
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
        workspaceMode: "shared",
      });
      props.registry.selectEnvironmentProjectThread(environmentId, projectId, threadId);
      close();
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      actionBusy.set(null);
    }
  };

  const actionItems = computed<PaletteActionItem[]>(() => {
    const q = normalizedQuery();
    const theme = currentTheme();
    const project = activeProject();
    const hasActiveProject =
      props.registry.activeEnvironmentId() !== null &&
      props.registry.activeProjectId() !== null;
    const hasAnyEnvironment = props.registry.allEnvironmentEntries().length > 0;
    const allActions: PaletteActionItem[] = [
      {
        key: "new-thread",
        title: "New thread in active project",
        detail:
          project !== null
            ? `Start a thread in ${project.title}`
            : "Select a project first",
        keywords: "new thread create start active project chat",
        disabled: !hasActiveProject || actionBusy() !== null,
        run: () => {
          void createNewThread();
        },
      },
      {
        key: "add-project",
        title: "Add project…",
        detail: hasAnyEnvironment
          ? "Connect a local repository or folder"
          : "Pair a server first",
        keywords: "add project open folder repository workspace create",
        disabled: !hasAnyEnvironment || props.onOpenAddProject === undefined,
        run: () => {
          props.onOpenAddProject?.();
          close();
        },
      },
      {
        key: "new-scratch-project",
        title: "New scratch project",
        detail: hasAnyEnvironment
          ? "Create or open a temporary scratch workspace"
          : "Pair a server first",
        keywords: "new scratch project temporary sandbox workspace notes",
        disabled: !hasAnyEnvironment || props.onCreateScratchProject === undefined,
        run: () => {
          props.onCreateScratchProject?.();
          close();
        },
      },
      {
        key: "pair",
        title: "Pair machine",
        detail: "Connect another cgear-server by IP and invite code",
        keywords: "pair server machine add environment connect invite",
        disabled: props.onOpenPairing === undefined,
        run: () => {
          props.onOpenPairing?.();
          close();
        },
      },
      {
        key: "toggle-inspector",
        title: "Toggle Inspector",
        detail: "Show or hide the right inspector panel",
        keywords: "inspector panel right changes files terminal toggle",
        disabled: props.onToggleInspector === undefined,
        run: () => {
          props.onToggleInspector?.();
          close();
        },
      },
      {
        key: "open-settings",
        title: "Open Settings",
        detail: "Configure server defaults, MCP servers, scheduled tasks, and access",
        keywords: "settings preferences config server mcp scheduler access account",
        disabled: props.onOpenSettings === undefined,
        run: () => {
          props.onOpenSettings?.();
          close();
        },
      },
      {
        key: "cycle-theme",
        title: "Cycle theme",
        detail: `Current: ${theme} → next: ${nextTheme(theme)}`,
        keywords: "theme appearance dark light system color",
        disabled: false,
        run: () => {
          try {
            const next = nextTheme(theme);
            void Promise.resolve(props.registry.setTheme(next)).catch((error) =>
              actionError.set(describeError(error)),
            );
            close();
          } catch (error) {
            actionError.set(describeError(error));
          }
        },
      },
    ];
    if (q === "") return allActions;
    return allActions.filter((action) =>
      matchesQuery(q, action.title, action.keywords, action.detail),
    );
  });

  const rows = computed<PaletteRow[]>(() => {
    const list: PaletteRow[] = [];
    for (const item of threadItems()) {
      list.push({ key: item.key, disabled: false, run: () => selectThread(item) });
    }
    for (const item of messageItems()) {
      list.push({ key: item.key, disabled: false, run: () => selectMessage(item) });
    }
    for (const item of projectItems()) {
      list.push({ key: item.key, disabled: false, run: () => selectProject(item) });
    }
    for (const item of actionItems()) {
      list.push({ key: item.key, disabled: item.disabled, run: item.run });
    }
    return list;
  });

  const effectiveIndex = computed(() => {
    const count = rows().length;
    if (count === 0) return 0;
    return Math.min(Math.max(selectedIndex(), 0), count - 1);
  });

  const moveSelection = (delta: number) => {
    const count = rows().length;
    if (count === 0) return;
    selectedIndex.set((effectiveIndex() + delta + count) % count);
  };

  const activateSelected = () => {
    const list = rows();
    if (list.length === 0) return;
    const row = list[effectiveIndex()];
    if (row !== undefined && !row.disabled) row.run();
  };

  const isRowSelected = (index: number): boolean => effectiveIndex() === index;

  const messageRowOffset = computed(() => threadItems().length);
  const projectRowOffset = computed(() => threadItems().length + messageItems().length);
  const actionRowOffset = computed(
    () => threadItems().length + messageItems().length + projectItems().length,
  );

  const win = globalThis as unknown as {
    addEventListener?: (type: string, fn: (event: unknown) => void) => void;
    removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
  };

  effect(() => {
    const open = props.open;
    if (!open) {
      query.set("");
      actionError.set(null);
      selectedIndex.set(0);
      return;
    }
    selectedIndex.set(0);
    if (
      typeof win.addEventListener !== "function" ||
      typeof win.removeEventListener !== "function"
    ) {
      return;
    }
    const onKeyDown = (raw: unknown) => {
      const event = raw as {
        key?: string;
        isComposing?: boolean;
        defaultPrevented?: boolean;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        preventDefault?: () => void;
      };
      if (event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key ?? "";
      if (key === "ArrowDown") {
        event.preventDefault?.();
        moveSelection(1);
      } else if (key === "ArrowUp") {
        event.preventDefault?.();
        moveSelection(-1);
      } else if (key === "Enter") {
        if (event.defaultPrevented) return;
        event.preventDefault?.();
        activateSelected();
      }
    };
    win.addEventListener("keydown", onKeyDown);
    cleanup(() => win.removeEventListener?.("keydown", onKeyDown));
  });

  effect(() => {
    const open = props.open;
    const trimmed = query().trim();
    const envId =
      props.registry.activeEnvironmentId() ??
      props.registry.allEnvironmentEntries()[0]?.environmentId ??
      null;
    if (!open || trimmed.length < 2 || envId === null) {
      searchGeneration += 1;
      messageHits.set([]);
      messageSearchLoading.set(false);
      messageSearchEnvId.set(null);
      return;
    }
    const mine = ++searchGeneration;
    messageSearchLoading.set(true);
    messageSearchEnvId.set(envId);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void props.registry
        .searchThreads(envId, trimmed, undefined, controller.signal)
        .then((result) => {
          if (mine !== searchGeneration) return;
          messageHits.set(result.hits);
        })
        .catch(() => {
          if (mine !== searchGeneration) return;
          messageHits.set([]);
        })
        .finally(() => {
          if (mine === searchGeneration) {
            messageSearchLoading.set(false);
          }
        });
    }, 180);
    cleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

  const hasMatches = computed(
    () =>
      threadItems().length > 0 ||
      messageItems().length > 0 ||
      messageSearchLoading() ||
      projectItems().length > 0 ||
      actionItems().length > 0,
  );
  const environmentCount = computed(() => props.registry.allEnvironmentEntries().length);

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      accessibilityLabel="Command palette"
      onOpenChange={({ open }) => props.onOpenChange(open)}
      backdropClass="bg-black/40"
      class="m-auto w-full max-w-xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-xl"
    >
      <View class="flex-col" style={{ height: 460 }} testID="command-palette">
        <View class="shrink-0 border-b border-border/60 px-3.5 py-2.5 flex-row items-center gap-2">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Input
            value={query()}
            onChange={({ value }) => {
              query.set(value);
              selectedIndex.set(0);
              actionError.set(null);
            }}
            onSubmit={() => activateSelected()}
            onKeyDown={(event) => {
              if (event.isComposing) return;
              if (event.key === "ArrowDown") moveSelection(1);
              else if (event.key === "ArrowUp") moveSelection(-1);
            }}
            placeholder="Search threads, projects, branches, and actions…"
            autoFocus={props.open}
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            testID="command-palette-input"
            class="flex-1 min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Close command palette"
            onPress={close}
            testID="command-palette-close"
          />
        </View>

        <If when={actionError() !== null}>
          <View class="shrink-0 px-3 pt-2">
            <UiErrorBanner message={actionError()} />
          </View>
        </If>

        <Scroll class="flex-1 min-h-0" contentClass="gap-2 p-1.5">
          <If when={environmentCount() === 0}>
            <Text class="px-2 py-1 text-xs text-muted-foreground">
              No machines paired yet. Pair a machine to browse its projects and threads here.
            </Text>
          </If>

          <If when={threadItems().length > 0}>
            <View class="gap-0.5">
              <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                {`Threads (${threadItems().length})`}
              </Text>
              <Each of={threadItems()} key={(item) => item.key}>
                {(item, index) => (
                  <Button
                    onPress={() => selectThread(item())}
                    onMouseEnter={() => selectedIndex.set(index())}
                    selected={isRowSelected(index())}
                    accessibilityLabel={`Open thread ${item().title} on ${item().environmentName}`}
                    testID={`command-palette-thread-${item().threadId}`}
                    class="h-8 w-full flex-row items-center gap-2 rounded-md px-2.5 transition active:opacity-80"
                    classList={{
                      "bg-accent text-accent-foreground": isRowSelected(index()),
                      "hover:bg-accent/60": !isRowSelected(index()),
                    }}
                  >
                    <If when={item().unread}>
                      <View class="size-1.5 shrink-0 rounded-full bg-primary" />
                    </If>
                    <If when={!item().unread}>
                      <View
                        class="size-1.5 shrink-0 rounded-full"
                        classList={statusDotClass(item().status.tone)}
                      />
                    </If>
                    <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                      {item().title}
                    </Text>
                    <If when={item().pinned}>
                      <View testID={`command-palette-pinned-${item().threadId}`} class="shrink-0">
                        <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
                      </View>
                    </If>
                    <Text
                      class="shrink-0 truncate text-xs text-muted-foreground/70"
                      style={{ maxWidth: 170 }}
                    >
                      {item().branch !== null
                        ? `${item().environmentName} · ${item().branch}`
                        : item().environmentName}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={messageItems().length > 0 || (messageSearchLoading() && query().trim().length >= 2)}>
            <View class="gap-0.5">
              <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                {messageSearchLoading() && messageItems().length === 0
                  ? "Messages (searching…)"
                  : `Messages (${messageItems().length})`}
              </Text>
              <Each of={messageItems()} key={(item) => item.key}>
                {(item, index) => (
                  <Button
                    onPress={() => selectMessage(item())}
                    onMouseEnter={() => selectedIndex.set(messageRowOffset() + index())}
                    selected={isRowSelected(messageRowOffset() + index())}
                    accessibilityLabel={`Open thread ${item().threadTitle} matching message`}
                    testID={`command-palette-message-${item().threadId}`}
                    class="w-full flex-col items-start gap-0.5 rounded-md px-2.5 py-1.5 transition active:opacity-80"
                    classList={{
                      "bg-accent text-accent-foreground": isRowSelected(messageRowOffset() + index()),
                      "hover:bg-accent/60": !isRowSelected(messageRowOffset() + index()),
                    }}
                  >
                    <View class="w-full min-w-0 flex-row items-center gap-2">
                      <UiIcon name="search" class="size-3 shrink-0 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                        {item().threadTitle}
                      </Text>
                      <Text
                        class="shrink-0 truncate text-xs text-muted-foreground/70"
                        style={{ maxWidth: 140 }}
                      >
                        {item().environmentName}
                      </Text>
                    </View>
                    <Text class="w-full pl-5 truncate text-xs text-muted-foreground/80">
                      {item().snippet}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={projectItems().length > 0}>
            <View class="gap-0.5">
              <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                {`Projects (${projectItems().length})`}
              </Text>
              <Each of={projectItems()} key={(item) => item.key}>
                {(item, index) => (
                  <Button
                    onPress={() => selectProject(item())}
                    onMouseEnter={() => selectedIndex.set(projectRowOffset() + index())}
                    selected={isRowSelected(projectRowOffset() + index())}
                    accessibilityLabel={`Open project ${item().title} on ${item().environmentName}`}
                    testID={`command-palette-project-${item().projectId}`}
                    class="h-8 w-full flex-row items-center gap-2 rounded-md px-2.5 transition active:opacity-80"
                    classList={{
                      "bg-accent text-accent-foreground": isRowSelected(projectRowOffset() + index()),
                      "hover:bg-accent/60": !isRowSelected(projectRowOffset() + index()),
                    }}
                  >
                    <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                      {item().title}
                    </Text>
                    <Text class="shrink-0 truncate text-xs text-muted-foreground/70">
                      {item().environmentName}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={actionItems().length > 0}>
            <View class="gap-0.5">
              <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                Quick actions
              </Text>
              <Each of={actionItems()} key={(item) => item.key}>
                {(item, index) => (
                  <Button
                    onPress={() => {
                      if (!item().disabled) item().run();
                    }}
                    onMouseEnter={() => selectedIndex.set(actionRowOffset() + index())}
                    selected={isRowSelected(actionRowOffset() + index())}
                    disabled={item().disabled}
                    accessibilityLabel={item().title}
                    testID={`command-palette-action-${item().key}`}
                    class="h-8 w-full flex-row items-center gap-2 rounded-md px-2.5 transition active:opacity-80 disabled:opacity-40"
                    classList={{
                      "bg-accent text-accent-foreground": isRowSelected(actionRowOffset() + index()),
                      "hover:bg-accent/60": !isRowSelected(actionRowOffset() + index()),
                    }}
                  >
                    <UiIcon name="command" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      {item().title}
                    </Text>
                    <Text
                      class="shrink-0 truncate text-xs text-muted-foreground/70"
                      style={{ maxWidth: 210 }}
                    >
                      {item().detail}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={!hasMatches()}>
            <Text class="px-2 py-3 text-xs text-muted-foreground">
              {query().trim() === ""
                ? "No threads or projects yet."
                : `No matches for “${query().trim()}”.`}
            </Text>
          </If>

          <If
            when={
              query().trim() === "" &&
              threadItems().length === 0 &&
              projectItems().length === 0
            }
          >
            <Text class="px-2 py-1 text-xs text-muted-foreground">
              Projects and threads appear here once a paired machine connects.
            </Text>
          </If>
        </Scroll>

        <View class="shrink-0 border-t border-border/60 px-3 py-1.5 flex-row items-center justify-between text-[11px] text-muted-foreground">
          <View class="flex-row items-center gap-3">
            <Text class="text-[11px] text-muted-foreground">↑↓ Navigate</Text>
            <Text class="text-[11px] text-muted-foreground">↵ Select</Text>
          </View>
          <Text class="text-[11px] text-muted-foreground">Esc Close</Text>
        </View>
      </View>
    </Dialog>
  );
}
