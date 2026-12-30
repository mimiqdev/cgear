// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/issue/IssuesPage.tsx)
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input, Toggle, ToggleGroup } from "nsh/base";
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
  Select,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  GlobalIssueEntry,
  InboxProjectError,
  ProjectId,
  ThreadId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton, HoverButton } from "./icons";
import { describeError, dispatchChecked, resolvePiModelSelection } from "./logic";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  CompactSelect,
  UiBadge,
} from "./primitives";
import { openExternalUrl } from "./PullRequestPanel";
import { issueStateBadgeClass, issueStateIconClass, issueStateLabel } from "./threadIssues";
import {
  ALL_PROJECTS_SENTINEL,
  buildIssueThreadPrompt,
  filterAndSortIssues,
  formatInboxEmptyMessage,
  formatInboxErrorsSummary,
  formatInboxRelativeTime,
  groupIssues,
  issueEntryKey,
  parseProjectFilterValue,
  projectFilterSelectValue,
  type InboxGroupMode,
  type InboxIssueStateFilter,
} from "./inboxLogic";

export interface IssuesPageProps {
  registry: ClientRegistry;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
  onOpenThread: (environmentId: EnvironmentId, projectId: ProjectId, threadId: ThreadId) => void;
}

const ISSUE_STATE_OPTIONS: readonly { value: InboxIssueStateFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

const GROUP_OPTIONS: { value: InboxGroupMode; title: string }[] = [
  { value: "none", title: "No grouping" },
  { value: "project", title: "Group by project" },
  { value: "status", title: "Group by status" },
];

export function IssuesPage(props: IssuesPageProps) {
  const stateFilter = signal<InboxIssueStateFilter>("open");
  const projectFilter = signal<ProjectId | null>(null);
  const groupMode = signal<InboxGroupMode>("none");
  const searchQuery = signal("");
  const loading = signal(false);
  const fetchError = signal<string | null>(null);
  const projectErrors = signal<InboxProjectError[]>([]);
  const entries = signal<GlobalIssueEntry[]>([]);
  const truncated = signal(false);
  const selectedKey = signal<string | null>(null);
  const creatingKey = signal<string | null>(null);

  const activeEnvId = computed<EnvironmentId | null>(() => {
    const active = props.registry.activeEnvironmentId();
    if (active !== null) return active;
    return props.registry.environments()[0]?.environmentId ?? null;
  });

  const activeStore = computed(() => {
    const id = activeEnvId();
    return id !== null ? props.registry.getStore(id) : null;
  });

  const isConnected = computed(() => activeStore()?.connectionState() === "connected");

  const projects = computed(() => activeStore()?.projects() ?? []);

  const projectSelectItems = computed(() => [
    { value: ALL_PROJECTS_SENTINEL, title: "All projects" },
    ...projects().map((project) => ({
      value: project.id,
      title: project.title,
    })),
  ]);

  const selectedProjectTitle = computed(() => {
    const pid = projectFilter();
    if (pid === null) return null;
    return projects().find((p) => p.id === pid)?.title ?? null;
  });

  const visibleEntries = computed(() =>
    filterAndSortIssues(entries(), {
      state: stateFilter(),
      projectId: projectFilter(),
      query: searchQuery(),
      sort: "updated",
    }),
  );

  const groups = computed(() => groupIssues(visibleEntries(), groupMode()));

  const selectedEntry = computed(() => {
    const key = selectedKey();
    if (key === null) return null;
    return visibleEntries().find((item) => issueEntryKey(item) === key) ?? null;
  });

  const projectErrorsSummary = computed(() => formatInboxErrorsSummary(projectErrors()));

  const emptyMessage = computed(() =>
    formatInboxEmptyMessage({
      kind: "issues",
      state: stateFilter(),
      query: searchQuery(),
      projectTitle: selectedProjectTitle(),
      hasErrors: projectErrors().length > 0 || fetchError() !== null,
    }),
  );

  let loadSeq = 0;

  const refresh = async (opts?: {
    envId?: EnvironmentId | null;
    state?: InboxIssueStateFilter;
    projectId?: ProjectId | null;
  }) => {
    const envId = opts?.envId !== undefined ? opts.envId : activeEnvId();
    if (envId === null) {
      entries.set([]);
      projectErrors.set([]);
      fetchError.set(null);
      truncated.set(false);
      return;
    }
    const store = props.registry.getStore(envId);
    if (store === null || store.connectionState() !== "connected") {
      return;
    }
    const seq = ++loadSeq;
    loading.set(true);
    fetchError.set(null);
    try {
      const targetState = opts?.state ?? stateFilter();
      const targetProject = opts?.projectId !== undefined ? opts.projectId : projectFilter();
      const response = await props.registry.listGlobalIssues(envId, {
        state: targetState,
        ...(targetProject !== null ? { projectId: targetProject } : {}),
        limit: 50,
      });
      if (seq !== loadSeq) return;
      entries.set(response.issues);
      projectErrors.set(response.errors);
      truncated.set(response.truncated);
    } catch (error) {
      if (seq !== loadSeq) return;
      fetchError.set(describeError(error));
    } finally {
      if (seq === loadSeq) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const envId = activeEnvId();
    const connected = isConnected();
    const nextState = stateFilter();
    const nextProject = projectFilter();
    if (!connected || envId === null) {
      return;
    }
    untracked(() => {
      void refresh({ envId, state: nextState, projectId: nextProject });
    });
  });

  const startIssueThread = async (issue: GlobalIssueEntry) => {
    const envId = activeEnvId();
    const store = envId !== null ? props.registry.getStore(envId) : null;
    if (envId === null || store === null) {
      toast.error("Connect to a server before creating a thread.");
      return;
    }
    const key = issueEntryKey(issue);
    if (creatingKey() !== null) return;
    creatingKey.set(key);
    try {
      const threadId = crypto.randomUUID();
      const modelSelection =
        props.registry.getPreferredModelForProject(envId, issue.projectId) ??
        resolvePiModelSelection(store);
      const title = `${issue.displayKey}: ${issue.title}`.slice(0, 80);
      await dispatchChecked(props.registry, envId, {
        type: "threadCreate",
        threadId,
        projectId: issue.projectId,
        title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: "shared",
        initialText: buildIssueThreadPrompt(issue),
      });
      try {
        await props.registry.linkThreadIssue(envId, threadId, {
          url: issue.url,
          host: issue.host,
          repository: issue.repository,
          number: issue.number,
        });
      } catch (linkError) {
        toast.warning(`Thread created, but failed to link issue: ${describeError(linkError)}`);
      }
      props.onOpenThread(envId, issue.projectId, threadId);
    } catch (error) {
      toast.error(`Failed to create thread: ${describeError(error)}`);
    } finally {
      creatingKey.set(null);
    }
  };

  return (
    <View
      testID="issues-page"
      class="flex-1 min-h-0 flex-col bg-background"
    >
      {/* Top header */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          ...(props.titleBarLeftInset && props.titleBarLeftInset > 0
            ? { paddingLeft: props.titleBarLeftInset }
            : {}),
          ...(props.titleBarRightInset && props.titleBarRightInset > 0
            ? { paddingRight: props.titleBarRightInset }
            : {}),
        }}
        class="h-11 shrink-0 border-b border-border px-4 flex-row items-center justify-between gap-3"
      >
        <View class="min-w-0 flex-row items-center gap-2">
          <UiIcon name="circleDot" class="size-4 shrink-0 tint-foreground" />
          <Text class="text-sm font-semibold text-foreground">Issues</Text>
          <Badge variant="secondary" label={String(visibleEntries().length)} class="text-[10px] tabular-nums" />
          <If when={truncated()}>
            <Badge variant="outline" label="Truncated" class="text-[10px]" />
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <HoverButton
            variant="outline"
            size="sm"
            label={loading() ? "Refreshing…" : "Refresh"}
            disabled={!isConnected() || loading()}
            leading={
              loading()
                ? <Spinner class="size-3.5" />
                : <UiIcon name="refresh" class="size-3.5 shrink-0 tint-foreground" />
            }
            onPress={() => void refresh()}
            testID="issues-refresh"
            class="h-7 px-2.5 text-xs"
          />
        </View>
      </View>

      {/* Filters toolbar */}
      <View class="shrink-0 border-b border-border/70 px-4 py-2.5 flex-row flex-wrap items-center gap-2">
        <ToggleGroup
          axis="horizontal"
          accessibilityLabel="Filter issues by state"
          testID="issues-state-filter"
          class={COMPACT_SEGMENT_TRACK_CLASS}
        >
          <Each of={ISSUE_STATE_OPTIONS} key={(option) => option.value}>
            {(option) => {
              const active = () => stateFilter() === option().value;
              return (
                <Toggle
                  pressed={active()}
                  testID={`issues-state-${option().value}`}
                  accessibilityLabel={`Show ${option().label} issues`}
                  onChange={() => stateFilter.set(option().value)}
                  class="h-6 cursor-pointer items-center justify-center rounded-[5px] px-2.5 text-xs font-medium transition-colors"
                  classList={{
                    [COMPACT_SEGMENT_ACTIVE_CLASS]: active(),
                    "text-muted-foreground hover:text-foreground": !active(),
                  }}
                >
                  <Text class="text-xs font-medium">{option().label}</Text>
                </Toggle>
              );
            }}
          </Each>
        </ToggleGroup>

        <CompactSelect
          items={projectSelectItems()}
          value={projectFilterSelectValue(projectFilter())}
          size="sm"
          onValueChange={({ value }) => {
            projectFilter.set(parseProjectFilterValue(value));
          }}
          placeholder="All projects"
          accessibilityLabel="Filter issues by project"
          testID="issues-project-filter"
          class="w-[170px]"
        />

        <Select
          items={GROUP_OPTIONS}
          value={groupMode()}
          size="sm"
          onValueChange={({ value }) => {
            if (value === "none" || value === "project" || value === "status") {
              groupMode.set(value);
            }
          }}
          placeholder="No grouping"
          accessibilityLabel="Group issues"
          testID="issues-group-select"
          class="w-[150px]"
        />

        <View class="flex-1 min-w-[180px] h-7 flex-row items-center gap-1.5 rounded-md border border-border bg-background px-2">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Input
            testID="issues-search"
            accessibilityLabel="Search issues"
            value={searchQuery()}
            onChange={({ value }) => searchQuery.set(value)}
            placeholder="Search title, #number, label, author…"
            autoCapitalize="none"
            autoCorrect={false}
            class="flex-1 min-w-0 h-6 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
          />
          <If when={searchQuery().trim() !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear search"
              onPress={() => searchQuery.set("")}
            />
          </If>
        </View>
      </View>

      {/* Error notices */}
      <If when={fetchError() !== null}>
        <View class="shrink-0 px-4 pt-3">
          <Alert variant="destructive" testID="issues-error" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={fetchError() ?? ""} class="text-xs" />
          </Alert>
        </View>
      </If>

      <If when={projectErrorsSummary() !== null}>
        <View class="shrink-0 px-4 pt-3">
          <Alert testID="issues-partial-errors" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={projectErrorsSummary() ?? ""} class="text-xs text-muted-foreground" />
          </Alert>
        </View>
      </If>

      {/* Body */}
      <If when={!isConnected()}>
        <View class="flex-1 items-center justify-center p-8">
          <Empty class="border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UiIcon name="server" class="size-4 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle title="Server not connected" />
              <EmptyDescription description="Connect to an environment to browse issues across your projects." />
            </EmptyHeader>
          </Empty>
        </View>
      </If>

      <If when={isConnected() && loading() && entries().length === 0}>
        <View class="flex-1 flex-row items-center justify-center gap-2 p-8">
          <Spinner class="size-4 text-muted-foreground" accessibilityLabel="Loading issues" />
          <Text class="text-xs text-muted-foreground">Loading issues…</Text>
        </View>
      </If>

      <If when={isConnected() && !(loading() && entries().length === 0) && visibleEntries().length === 0}>
        <View class="flex-1 items-center justify-center p-8">
          <Empty class="border-0" testID="issues-empty">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UiIcon name="circleDot" class="size-4 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle title={emptyMessage().title} />
              <EmptyDescription description={emptyMessage().description} />
            </EmptyHeader>
            <If when={searchQuery().trim() !== ""}>
              <EmptyContent>
                <Button
                  variant="outline"
                  size="sm"
                  label="Clear search"
                  onPress={() => searchQuery.set("")}
                />
              </EmptyContent>
            </If>
          </Empty>
        </View>
      </If>

      <If when={isConnected() && visibleEntries().length > 0}>
        <View class="flex-1 min-h-0 flex-row">
          <Scroll class="flex-1 min-w-0" contentClass="p-3 gap-3">
            <Each of={groups()} key={(group) => group.key}>
              {(group) => (
                <View class="gap-1.5">
                  <If when={groupMode() !== "none"}>
                    <View class="flex-row items-center gap-2 px-1">
                      <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {group().label}
                      </Text>
                      <Text class="text-[10px] tabular-nums text-muted-foreground">
                        {String(group().items.length)}
                      </Text>
                    </View>
                  </If>

                  <View class="rounded-lg border border-border overflow-hidden">
                    <Each of={group().items} key={(item) => issueEntryKey(item)}>
                      {(item, index) => {
                        const rowKey = computed(() => issueEntryKey(item()));
                        const isSelected = computed(() => selectedKey() === rowKey());
                        const updated = computed(() => formatInboxRelativeTime(item().updatedAt));
                        const isCreating = computed(() => creatingKey() === rowKey());
                        const visibleLabels = computed(() => item().labels.slice(0, 4));
                        return (
                          <View>
                            <If when={index() > 0}>
                              <Separator />
                            </If>
                            <View
                              role="button"
                              focusable
                              testID={`issue-inbox-row-${item().number}`}
                              onPress={() => {
                                selectedKey.set(isSelected() ? null : rowKey());
                              }}
                              class="px-3 py-2.5 flex-row items-start gap-2.5 cursor-pointer transition-colors hover:bg-accent/50"
                              classList={{
                                "bg-accent/60": isSelected(),
                              }}
                            >
                              <View class="pt-0.5">
                                <UiIcon
                                  name={item().state === "closed" ? "checkCircle" : "circleDot"}
                                  class={issueStateIconClass(item().state)}
                                />
                              </View>
                              <View class="flex-1 min-w-0 gap-1">
                                <View class="flex-row flex-wrap items-center gap-1.5">
                                  <Text class="text-xs font-medium text-foreground">
                                    {item().title}
                                  </Text>
                                  <Text class="text-xs font-mono text-muted-foreground">
                                    {item().displayKey}
                                  </Text>
                                  <UiBadge label={item().projectTitle} tone="neutral" />
                                  <Each of={visibleLabels()} key={(label) => label}>
                                    {(label) => (
                                      <Badge variant="outline" label={label()} class="h-4 px-1.5 text-[10px]" />
                                    )}
                                  </Each>
                                </View>

                                <View class="flex-row flex-wrap items-center gap-2">
                                  <Text class="text-[11px] font-mono text-muted-foreground">
                                    {item().repository}
                                  </Text>
                                  <If when={item().author !== undefined && item().author !== ""}>
                                    <Text class="text-[11px] text-muted-foreground">
                                      {`@${item().author}`}
                                    </Text>
                                  </If>
                                  <If when={item().commentCount > 0}>
                                    <Text class="text-[11px] text-muted-foreground tabular-nums">
                                      {`${item().commentCount} comments`}
                                    </Text>
                                  </If>
                                  <If when={updated() !== ""}>
                                    <Text class="text-[11px] text-muted-foreground">
                                      {updated()}
                                    </Text>
                                  </If>
                                </View>

                                <If when={item().linkedThreads.length > 0}>
                                  <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
                                    <Each of={item().linkedThreads} key={(t) => t.threadId}>
                                      {(thread) => (
                                        <HoverButton
                                          variant="secondary"
                                          size="xs"
                                          label={thread().title}
                                          leading={
                                            <UiIcon name="messageSquare" class="size-3 shrink-0 tint-muted-foreground" />
                                          }
                                          onPress={() => {
                                            const env = activeEnvId();
                                            if (env !== null) {
                                              props.onOpenThread(env, item().projectId, thread().threadId);
                                            }
                                          }}
                                          testID={`issue-inbox-linked-thread-${thread().threadId}`}
                                          class="h-5 max-w-[200px] px-1.5 text-[10px]"
                                        />
                                      )}
                                    </Each>
                                  </View>
                                </If>
                              </View>

                              <View class="shrink-0 flex-row items-center gap-1">
                                <UiIconButton
                                  icon="externalLink"
                                  size="xs"
                                  accessibilityLabel={`Open issue ${item().displayKey} in browser`}
                                  onPress={() => openExternalUrl(item().url)}
                                  testID={`issue-inbox-open-url-${item().number}`}
                                />
                                <HoverButton
                                  variant="outline"
                                  size="xs"
                                  label={isCreating() ? "Creating…" : "Start thread"}
                                  disabled={creatingKey() !== null}
                                  leading={
                                    isCreating()
                                      ? <Spinner class="size-3" />
                                      : <UiIcon name="plus" class="size-3 shrink-0 tint-foreground" />
                                  }
                                  onPress={() => void startIssueThread(item())}
                                  testID={`issue-inbox-start-thread-${item().number}`}
                                  class="h-6 px-2 text-xs"
                                />
                              </View>
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </Scroll>

          {/* Inline detail preview */}
          <If when={selectedEntry()}>
            {(issue) => (
              <View
                testID="issue-inbox-detail-preview"
                class="w-[320px] shrink-0 border-l border-border bg-muted/20 p-4 flex-col gap-3"
              >
                <View class="flex-row items-start justify-between gap-2">
                  <View class="flex-1 min-w-0 gap-1">
                    <Text class="text-[11px] font-mono text-muted-foreground">
                      {`${issue().repository}${issue().displayKey}`}
                    </Text>
                    <Text class="text-sm font-semibold text-foreground">{issue().title}</Text>
                  </View>
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Close preview"
                    onPress={() => selectedKey.set(null)}
                  />
                </View>

                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    label={issueStateLabel(issue().state)}
                    class={issueStateBadgeClass(issue().state)}
                  />
                  <UiBadge label={issue().projectTitle} tone="neutral" />
                </View>

                <Separator />

                <View class="gap-1.5">
                  <Text class="text-[11px] font-medium text-muted-foreground">Repository</Text>
                  <Text class="text-xs font-mono text-foreground">{issue().repository}</Text>
                  <If when={issue().author !== undefined && issue().author !== ""}>
                    <Text class="text-[11px] font-medium text-muted-foreground pt-1">Author</Text>
                    <Text class="text-xs text-foreground">{`@${issue().author}`}</Text>
                  </If>
                  <If when={issue().assignees.length > 0}>
                    <Text class="text-[11px] font-medium text-muted-foreground pt-1">Assignees</Text>
                    <Text class="text-xs text-foreground">{issue().assignees.join(", ")}</Text>
                  </If>
                  <If when={issue().labels.length > 0}>
                    <Text class="text-[11px] font-medium text-muted-foreground pt-1">Labels</Text>
                    <View class="flex-row flex-wrap gap-1">
                      <Each of={issue().labels} key={(label) => label}>
                        {(label) => (
                          <Badge variant="outline" label={label()} class="text-[10px]" />
                        )}
                      </Each>
                    </View>
                  </If>
                  <Text class="text-[11px] font-medium text-muted-foreground pt-1">Comments</Text>
                  <Text class="text-xs tabular-nums text-foreground">{String(issue().commentCount)}</Text>
                </View>

                <If when={issue().linkedThreads.length > 0}>
                  <Separator />
                  <View class="gap-1.5">
                    <Text class="text-[11px] font-medium text-muted-foreground">Linked threads</Text>
                    <Each of={issue().linkedThreads} key={(t) => t.threadId}>
                      {(thread) => (
                        <HoverButton
                          variant="ghost"
                          size="xs"
                          label={thread().title}
                          leading={<UiIcon name="messageSquare" class="size-3.5 shrink-0 tint-muted-foreground" />}
                          onPress={() => {
                            const env = activeEnvId();
                            if (env !== null) {
                              props.onOpenThread(env, issue().projectId, thread().threadId);
                            }
                          }}
                          class="h-7 w-full justify-start px-2 text-xs"
                        />
                      )}
                    </Each>
                  </View>
                </If>

                <View class="flex-1" />

                <View class="flex-row items-center gap-2">
                  <Button
                    variant="default"
                    size="sm"
                    label="Start thread"
                    disabled={creatingKey() !== null}
                    onPress={() => void startIssueThread(issue())}
                    class="flex-1 h-8 text-xs"
                  />
                  <HoverButton
                    variant="outline"
                    size="sm"
                    label="Open"
                    leading={<UiIcon name="externalLink" class="size-3.5 shrink-0 tint-foreground" />}
                    onPress={() => openExternalUrl(issue().url)}
                    class="h-8 px-2.5 text-xs"
                  />
                </View>
              </View>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}
