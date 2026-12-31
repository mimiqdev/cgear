import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input, Toggle, ToggleGroup } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  GlobalIssueEntry,
  GlobalIssueListResponse,
  GlobalPullRequestEntry,
  GlobalPullRequestListResponse,
  GlobalPullRequestListState,
  InboxProjectError,
  ProjectId,
  ProjectShell,
  PullRequestState,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import { UiIcon, UiIconButton, type IconName } from "./icons";
import {
  ALL_PROJECTS_SENTINEL,
  filterAndSortIssues,
  filterAndSortPullRequests,
  formatInboxErrorsSummary,
  formatInboxRelativeTime,
  issueEntryKey,
  mergeAndDedupeIssues,
  mergeAndDedupePullRequests,
  parseProjectFilterValue,
  prCiBadge,
  prEntryKey,
  prReviewBadge,
  prStateBadge,
  projectFilterSelectValue,
  type InboxIssueStateFilter,
} from "./inboxLogic";
import { describeError } from "./logic";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  CompactSelect,
  UiBadge,
  UiButton,
  UiTooltip,
} from "./primitives";
import { issueStateIconClass } from "./threadIssues";

const ISSUE_STATE_OPTIONS: readonly { value: InboxIssueStateFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

const PR_STATE_OPTIONS: readonly { value: GlobalPullRequestListState; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

function prIconInfo(state: PullRequestState): { icon: IconName; tintClass: string } {
  switch (state) {
    case "merged":
      return { icon: "gitMerge", tintClass: "size-3.5 shrink-0 tint-violet-600 dark:tint-violet-400" };
    case "closed":
      return { icon: "gitPullRequest", tintClass: "size-3.5 shrink-0 tint-rose-600 dark:tint-rose-400" };
    case "draft":
      return { icon: "gitPullRequest", tintClass: "size-3.5 shrink-0 tint-muted-foreground" };
    case "open":
      return { icon: "gitPullRequest", tintClass: "size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400" };
  }
}

export async function fetchTopicBoundIssues(
  registry: ClientRegistry,
  envId: EnvironmentId,
  projects: readonly Pick<ProjectShell, "id" | "title">[],
  options: { state: InboxIssueStateFilter; projectId: ProjectId | null; limit?: number },
): Promise<GlobalIssueListResponse> {
  const limit = options.limit ?? 50;
  const targets =
    options.projectId !== null
      ? projects.filter((project) => project.id === options.projectId)
      : projects;
  const uniqueTargets: Pick<ProjectShell, "id" | "title">[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    uniqueTargets.push(target);
  }
  if (uniqueTargets.length === 0) {
    return { issues: [], errors: [], truncated: false };
  }
  const settled = await Promise.allSettled(
    uniqueTargets.map((project) =>
      registry.listGlobalIssues(envId, {
        state: options.state,
        projectId: project.id,
        limit,
      }),
    ),
  );
  const responses: GlobalIssueListResponse[] = [];
  const rejectedErrors: InboxProjectError[] = [];
  settled.forEach((result, index) => {
    const project = uniqueTargets[index]!;
    if (result.status === "fulfilled") {
      responses.push(result.value);
    } else {
      rejectedErrors.push({
        projectId: project.id,
        projectTitle: project.title,
        message: describeError(result.reason),
      });
    }
  });
  const merged = mergeAndDedupeIssues(responses);
  return {
    issues: merged.issues,
    errors: [...merged.errors, ...rejectedErrors],
    truncated: merged.truncated,
  };
}

export async function fetchTopicBoundPullRequests(
  registry: ClientRegistry,
  envId: EnvironmentId,
  projects: readonly Pick<ProjectShell, "id" | "title">[],
  options: { state: GlobalPullRequestListState; projectId: ProjectId | null; limit?: number },
): Promise<GlobalPullRequestListResponse> {
  const limit = options.limit ?? 50;
  const targets =
    options.projectId !== null
      ? projects.filter((project) => project.id === options.projectId)
      : projects;
  const uniqueTargets: Pick<ProjectShell, "id" | "title">[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    uniqueTargets.push(target);
  }
  if (uniqueTargets.length === 0) {
    return { pullRequests: [], errors: [], truncated: false };
  }
  const settled = await Promise.allSettled(
    uniqueTargets.map((project) =>
      registry.listGlobalPullRequests(envId, {
        state: options.state,
        projectId: project.id,
        limit,
      }),
    ),
  );
  const responses: GlobalPullRequestListResponse[] = [];
  const rejectedErrors: InboxProjectError[] = [];
  settled.forEach((result, index) => {
    const project = uniqueTargets[index]!;
    if (result.status === "fulfilled") {
      responses.push(result.value);
    } else {
      rejectedErrors.push({
        projectId: project.id,
        projectTitle: project.title,
        message: describeError(result.reason),
      });
    }
  });
  const merged = mergeAndDedupePullRequests(responses);
  return {
    pullRequests: merged.pullRequests,
    errors: [...merged.errors, ...rejectedErrors],
    truncated: merged.truncated,
  };
}

export interface TopicBoundIssuesListProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  boundProjects: readonly ProjectShell[];
  onSelectIssue: (issue: GlobalIssueEntry) => void;
}

export function TopicBoundIssuesList(props: TopicBoundIssuesListProps) {
  const stateFilter = signal<InboxIssueStateFilter>("open");
  const projectFilter = signal<ProjectId | null>(null);
  const searchQuery = signal("");
  const loading = signal(false);
  const fetchError = signal<string | null>(null);
  const projectErrors = signal<InboxProjectError[]>([]);
  const entries = signal<GlobalIssueEntry[]>([]);
  const truncated = signal(false);

  const hasMultipleProjects = computed(() => props.boundProjects.length > 1);
  const projectSelectItems = computed(() => [
    { value: ALL_PROJECTS_SENTINEL, title: "All repos" },
    ...props.boundProjects.map((project) => ({
      value: project.id,
      title: project.title,
    })),
  ]);

  const effectiveProjectFilter = computed<ProjectId | null>(() => {
    const current = projectFilter();
    if (current === null) return null;
    return props.boundProjects.some((project) => project.id === current) ? current : null;
  });

  const visibleEntries = computed(() =>
    filterAndSortIssues(entries(), {
      state: stateFilter(),
      projectId: effectiveProjectFilter(),
      query: searchQuery(),
      sort: "updated",
    }),
  );

  const projectErrorsSummary = computed(() => formatInboxErrorsSummary(projectErrors()));

  let loadSeq = 0;

  const refresh = async () => {
    const envId = props.environmentId;
    const projects = props.boundProjects;
    const targetState = stateFilter();
    const targetProject = effectiveProjectFilter();
    const seq = ++loadSeq;
    loading.set(true);
    fetchError.set(null);
    try {
      const response = await fetchTopicBoundIssues(props.registry, envId, projects, {
        state: targetState,
        projectId: targetProject,
        limit: 50,
      });
      if (seq !== loadSeq) return;
      entries.set(response.issues);
      projectErrors.set(response.errors);
      truncated.set(response.truncated);
    } catch (err) {
      if (seq !== loadSeq) return;
      entries.set([]);
      fetchError.set(describeError(err));
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  };

  effect(() => {
    const envId = props.environmentId;
    const projectIdsKey = props.boundProjects.map((project) => project.id).join(",");
    const nextState = stateFilter();
    const currentFilter = projectFilter();
    const nextFilter =
      currentFilter !== null && props.boundProjects.some((p) => p.id === currentFilter)
        ? currentFilter
        : null;
    void `${envId}|${projectIdsKey}|${nextState}|${nextFilter ?? ""}`;
    untracked(() => {
      if (currentFilter !== null && nextFilter === null) {
        projectFilter.set(null);
      }
      void refresh();
    });
  });

  return (
    <View class="flex-1 min-h-0 flex-col bg-background" testID="topic-issues-list">
      <View class="shrink-0 gap-1.5 border-b border-border/60 px-3 py-1.5">
        <View class="flex-row flex-wrap items-center justify-between gap-1.5">
          <View class="flex-row items-center gap-1.5">
            <ToggleGroup
              axis="horizontal"
              accessibilityLabel="Filter topic issues by state"
              testID="topic-issues-state-filter"
              style={cgearChamferStyle(activeThemeStyle(), 5)}
              class={
                activeThemeStyle() === "cgear"
                  ? COMPACT_SEGMENT_TRACK_CLASS.replace("rounded-md", "rounded-none")
                  : COMPACT_SEGMENT_TRACK_CLASS
              }
            >
              <Each of={ISSUE_STATE_OPTIONS} key={(option) => option.value}>
                {(option) => {
                  const active = () => stateFilter() === option().value;
                  return (
                    <Toggle
                      pressed={active()}
                      testID={`topic-issues-state-${option().value}`}
                      accessibilityLabel={`Show ${option().label} issues`}
                      onChange={() => stateFilter.set(option().value)}
                      style={cgearChamferStyle(activeThemeStyle(), 4)}
                      class={
                        activeThemeStyle() === "cgear"
                          ? "h-5 cursor-pointer items-center justify-center rounded-none px-2 text-xs font-medium transition-colors"
                          : "h-5 cursor-pointer items-center justify-center rounded-[5px] px-2 text-xs font-medium transition-colors"
                      }
                      classList={{
                        [COMPACT_SEGMENT_ACTIVE_CLASS]: active(),
                        "text-muted-foreground hover:text-foreground": !active(),
                      }}
                    >
                      <Text class="text-[11px] font-medium">{option().label}</Text>
                    </Toggle>
                  );
                }}
              </Each>
            </ToggleGroup>
            <Badge
              variant="secondary"
              label={String(visibleEntries().length)}
              class="h-5 px-1.5 text-[10px] tabular-nums"
            />
            <If when={truncated()}>
              <Badge variant="outline" label="50+" class="h-5 px-1.5 text-[10px]" />
            </If>
          </View>

          <View class="flex-row items-center gap-1">
            <If when={hasMultipleProjects()}>
              <CompactSelect
                items={projectSelectItems()}
                value={projectFilterSelectValue(effectiveProjectFilter())}
                size="sm"
                onValueChange={({ value }) => {
                  projectFilter.set(parseProjectFilterValue(value) as ProjectId | null);
                }}
                placeholder="All repos"
                accessibilityLabel="Filter issues by bound repository"
                testID="topic-issues-project-filter"
                class="h-6 w-[130px]"
              />
            </If>
            <UiTooltip
              text="Refresh issues"
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="refresh"
                  size="xs"
                  disabled={loading()}
                  accessibilityLabel="Refresh topic issues"
                  onPress={() => void refresh()}
                  testID="topic-issues-refresh"
                />
              }
            />
          </View>
        </View>

        <View class="h-7 flex-row items-center gap-1.5 rounded-md border border-border/70 bg-background px-2">
          <UiIcon name="search" class="size-3 shrink-0 tint-muted-foreground" />
          <Input
            testID="topic-issues-search"
            accessibilityLabel="Search topic issues"
            value={searchQuery()}
            onChange={({ value }) => searchQuery.set(value)}
            placeholder="Search title, #number, label…"
            autoCapitalize="none"
            autoCorrect={false}
            class="flex-1 min-w-0 h-6 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
          />
          <If when={searchQuery().trim() !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear issue search"
              onPress={() => searchQuery.set("")}
              testID="topic-issues-search-clear"
            />
          </If>
        </View>
      </View>

      <If when={fetchError() !== null}>
        <View class="shrink-0 px-3 pt-2">
          <Alert
            variant="destructive"
            testID="topic-issues-error"
            class="flex flex-row items-center gap-2 px-2.5 py-1.5"
          >
            <UiIcon name="alertCircle" class="size-3.5 shrink-0 text-current" />
            <AlertDescription description={fetchError() ?? ""} class="min-w-0 flex-1 text-xs" />
          </Alert>
        </View>
      </If>

      <If when={projectErrorsSummary() !== null}>
        <View class="shrink-0 px-3 pt-2">
          <Alert
            testID="topic-issues-partial-errors"
            class="flex flex-row items-center gap-2 px-2.5 py-1.5"
          >
            <UiIcon name="alertTriangle" class="size-3.5 shrink-0 text-current" />
            <AlertDescription
              description={projectErrorsSummary() ?? ""}
              class="min-w-0 flex-1 text-xs text-muted-foreground"
            />
          </Alert>
        </View>
      </If>

      <If when={loading() && entries().length === 0}>
        <View class="flex-1 flex-row items-center justify-center gap-2 px-3 py-6">
          <Spinner class="size-4 text-muted-foreground" accessibilityLabel="Loading issues" />
          <Text class="text-xs text-muted-foreground">Loading issues…</Text>
        </View>
      </If>

      <If when={!(loading() && entries().length === 0) && visibleEntries().length === 0}>
        <Empty class="flex-1 border-0 px-3 py-6" testID="topic-issues-empty">
          <EmptyHeader class="gap-2">
            <EmptyMedia variant="icon">
              <UiIcon name="circleDot" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle
              title={
                searchQuery().trim() !== ""
                  ? "No matching issues"
                  : `No ${stateFilter() === "all" ? "" : `${stateFilter()} `}issues`
              }
              class="text-sm font-medium"
            />
            <EmptyDescription
              description={
                searchQuery().trim() !== ""
                  ? `No issues matched "${searchQuery().trim()}".`
                  : projectErrors().length > 0 || fetchError() !== null
                    ? "Could not load issues for one or more bound repositories."
                    : "No issues found across the bound repositories."
              }
              class="text-xs"
            />
          </EmptyHeader>
          <If when={searchQuery().trim() !== ""}>
            <EmptyContent>
              <UiButton
                variant="secondary"
                size="xs"
                label="Clear search"
                onPress={() => searchQuery.set("")}
              />
            </EmptyContent>
          </If>
        </Empty>
      </If>

      <If when={visibleEntries().length > 0}>
        <Scroll class="flex-1 min-h-0">
          <Each of={visibleEntries()} key={(item) => issueEntryKey(item)}>
            {(item, index) => {
              const updated = computed(() => formatInboxRelativeTime(item().updatedAt));
              const visibleLabels = computed(() => item().labels.slice(0, 2));
              return (
                <View>
                  <If when={index() > 0}>
                    <Separator class="bg-border/60" />
                  </If>
                  <View
                    role="button"
                    focusable
                    testID={`topic-issue-row-${item().projectId}-${item().number}`}
                    onPress={() => props.onSelectIssue(item())}
                    class="flex-row items-start gap-2 px-3 py-2 cursor-pointer transition-colors hover:bg-accent/50"
                  >
                    <View class="pt-0.5 shrink-0">
                      <UiIcon
                        name={item().state === "closed" ? "checkCircle" : "circleDot"}
                        class={issueStateIconClass(item().state)}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                        {item().title}
                      </Text>
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Text class="shrink-0 font-mono text-[11px] text-muted-foreground">
                          {item().displayKey || `#${item().number}`}
                        </Text>
                        <If when={hasMultipleProjects()}>
                          <UiBadge label={item().projectTitle} tone="neutral" />
                        </If>
                        <Each of={visibleLabels()} key={(label) => label}>
                          {(label) => (
                            <Badge
                              variant="outline"
                              label={label()}
                              class="h-4 px-1 py-0 text-[10px] font-normal"
                            />
                          )}
                        </Each>
                        <If when={item().commentCount > 0}>
                          <View class="flex-row items-center gap-0.5">
                            <UiIcon
                              name="messageSquare"
                              class="size-2.5 shrink-0 tint-muted-foreground"
                            />
                            <Text class="text-[11px] tabular-nums text-muted-foreground">
                              {String(item().commentCount)}
                            </Text>
                          </View>
                        </If>
                        <If when={updated() !== ""}>
                          <Text class="shrink-0 text-[11px] text-muted-foreground">
                            {updated()}
                          </Text>
                        </If>
                      </View>
                    </View>
                  </View>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}

export interface TopicBoundPullRequestsListProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  boundProjects: readonly ProjectShell[];
  onSelectPullRequest: (pr: GlobalPullRequestEntry) => void;
}

export function TopicBoundPullRequestsList(props: TopicBoundPullRequestsListProps) {
  const stateFilter = signal<GlobalPullRequestListState>("open");
  const projectFilter = signal<ProjectId | null>(null);
  const searchQuery = signal("");
  const loading = signal(false);
  const fetchError = signal<string | null>(null);
  const projectErrors = signal<InboxProjectError[]>([]);
  const entries = signal<GlobalPullRequestEntry[]>([]);
  const truncated = signal(false);

  const hasMultipleProjects = computed(() => props.boundProjects.length > 1);
  const projectSelectItems = computed(() => [
    { value: ALL_PROJECTS_SENTINEL, title: "All repos" },
    ...props.boundProjects.map((project) => ({
      value: project.id,
      title: project.title,
    })),
  ]);

  const effectiveProjectFilter = computed<ProjectId | null>(() => {
    const current = projectFilter();
    if (current === null) return null;
    return props.boundProjects.some((project) => project.id === current) ? current : null;
  });

  const visibleEntries = computed(() =>
    filterAndSortPullRequests(entries(), {
      state: stateFilter(),
      projectId: effectiveProjectFilter(),
      query: searchQuery(),
      sort: "updated",
    }),
  );

  const projectErrorsSummary = computed(() => formatInboxErrorsSummary(projectErrors()));

  let loadSeq = 0;

  const refresh = async () => {
    const envId = props.environmentId;
    const projects = props.boundProjects;
    const targetState = stateFilter();
    const targetProject = effectiveProjectFilter();
    const seq = ++loadSeq;
    loading.set(true);
    fetchError.set(null);
    try {
      const response = await fetchTopicBoundPullRequests(props.registry, envId, projects, {
        state: targetState,
        projectId: targetProject,
        limit: 50,
      });
      if (seq !== loadSeq) return;
      entries.set(response.pullRequests);
      projectErrors.set(response.errors);
      truncated.set(response.truncated);
    } catch (err) {
      if (seq !== loadSeq) return;
      entries.set([]);
      fetchError.set(describeError(err));
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  };

  effect(() => {
    const envId = props.environmentId;
    const projectIdsKey = props.boundProjects.map((project) => project.id).join(",");
    const nextState = stateFilter();
    const currentFilter = projectFilter();
    const nextFilter =
      currentFilter !== null && props.boundProjects.some((p) => p.id === currentFilter)
        ? currentFilter
        : null;
    void `${envId}|${projectIdsKey}|${nextState}|${nextFilter ?? ""}`;
    untracked(() => {
      if (currentFilter !== null && nextFilter === null) {
        projectFilter.set(null);
      }
      void refresh();
    });
  });

  return (
    <View class="flex-1 min-h-0 flex-col bg-background" testID="topic-prs-list">
      <View class="shrink-0 gap-1.5 border-b border-border/60 px-3 py-1.5">
        <View class="flex-row flex-wrap items-center justify-between gap-1.5">
          <View class="flex-row items-center gap-1.5">
            <ToggleGroup
              axis="horizontal"
              accessibilityLabel="Filter topic pull requests by state"
              testID="topic-prs-state-filter"
              style={cgearChamferStyle(activeThemeStyle(), 5)}
              class={
                activeThemeStyle() === "cgear"
                  ? COMPACT_SEGMENT_TRACK_CLASS.replace("rounded-md", "rounded-none")
                  : COMPACT_SEGMENT_TRACK_CLASS
              }
            >
              <Each of={PR_STATE_OPTIONS} key={(option) => option.value}>
                {(option) => {
                  const active = () => stateFilter() === option().value;
                  return (
                    <Toggle
                      pressed={active()}
                      testID={`topic-prs-state-${option().value}`}
                      accessibilityLabel={`Show ${option().label} pull requests`}
                      onChange={() => stateFilter.set(option().value)}
                      style={cgearChamferStyle(activeThemeStyle(), 4)}
                      class={
                        activeThemeStyle() === "cgear"
                          ? "h-5 cursor-pointer items-center justify-center rounded-none px-2 text-xs font-medium transition-colors"
                          : "h-5 cursor-pointer items-center justify-center rounded-[5px] px-2 text-xs font-medium transition-colors"
                      }
                      classList={{
                        [COMPACT_SEGMENT_ACTIVE_CLASS]: active(),
                        "text-muted-foreground hover:text-foreground": !active(),
                      }}
                    >
                      <Text class="text-[11px] font-medium">{option().label}</Text>
                    </Toggle>
                  );
                }}
              </Each>
            </ToggleGroup>
            <Badge
              variant="secondary"
              label={String(visibleEntries().length)}
              class="h-5 px-1.5 text-[10px] tabular-nums"
            />
            <If when={truncated()}>
              <Badge variant="outline" label="50+" class="h-5 px-1.5 text-[10px]" />
            </If>
          </View>

          <View class="flex-row items-center gap-1">
            <If when={hasMultipleProjects()}>
              <CompactSelect
                items={projectSelectItems()}
                value={projectFilterSelectValue(effectiveProjectFilter())}
                size="sm"
                onValueChange={({ value }) => {
                  projectFilter.set(parseProjectFilterValue(value) as ProjectId | null);
                }}
                placeholder="All repos"
                accessibilityLabel="Filter pull requests by bound repository"
                testID="topic-prs-project-filter"
                class="h-6 w-[130px]"
              />
            </If>
            <UiTooltip
              text="Refresh pull requests"
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="refresh"
                  size="xs"
                  disabled={loading()}
                  accessibilityLabel="Refresh topic pull requests"
                  onPress={() => void refresh()}
                  testID="topic-prs-refresh"
                />
              }
            />
          </View>
        </View>

        <View class="h-7 flex-row items-center gap-1.5 rounded-md border border-border/70 bg-background px-2">
          <UiIcon name="search" class="size-3 shrink-0 tint-muted-foreground" />
          <Input
            testID="topic-prs-search"
            accessibilityLabel="Search topic pull requests"
            value={searchQuery()}
            onChange={({ value }) => searchQuery.set(value)}
            placeholder="Search title, #number, branch…"
            autoCapitalize="none"
            autoCorrect={false}
            class="flex-1 min-w-0 h-6 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
          />
          <If when={searchQuery().trim() !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear pull request search"
              onPress={() => searchQuery.set("")}
              testID="topic-prs-search-clear"
            />
          </If>
        </View>
      </View>

      <If when={fetchError() !== null}>
        <View class="shrink-0 px-3 pt-2">
          <Alert
            variant="destructive"
            testID="topic-prs-error"
            class="flex flex-row items-center gap-2 px-2.5 py-1.5"
          >
            <UiIcon name="alertCircle" class="size-3.5 shrink-0 text-current" />
            <AlertDescription description={fetchError() ?? ""} class="min-w-0 flex-1 text-xs" />
          </Alert>
        </View>
      </If>

      <If when={projectErrorsSummary() !== null}>
        <View class="shrink-0 px-3 pt-2">
          <Alert
            testID="topic-prs-partial-errors"
            class="flex flex-row items-center gap-2 px-2.5 py-1.5"
          >
            <UiIcon name="alertTriangle" class="size-3.5 shrink-0 text-current" />
            <AlertDescription
              description={projectErrorsSummary() ?? ""}
              class="min-w-0 flex-1 text-xs text-muted-foreground"
            />
          </Alert>
        </View>
      </If>

      <If when={loading() && entries().length === 0}>
        <View class="flex-1 flex-row items-center justify-center gap-2 px-3 py-6">
          <Spinner
            class="size-4 text-muted-foreground"
            accessibilityLabel="Loading pull requests"
          />
          <Text class="text-xs text-muted-foreground">Loading pull requests…</Text>
        </View>
      </If>

      <If when={!(loading() && entries().length === 0) && visibleEntries().length === 0}>
        <Empty class="flex-1 border-0 px-3 py-6" testID="topic-prs-empty">
          <EmptyHeader class="gap-2">
            <EmptyMedia variant="icon">
              <UiIcon name="gitPullRequest" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle
              title={
                searchQuery().trim() !== ""
                  ? "No matching pull requests"
                  : `No ${stateFilter() === "all" ? "" : `${stateFilter()} `}pull requests`
              }
              class="text-sm font-medium"
            />
            <EmptyDescription
              description={
                searchQuery().trim() !== ""
                  ? `No pull requests matched "${searchQuery().trim()}".`
                  : projectErrors().length > 0 || fetchError() !== null
                    ? "Could not load pull requests for one or more bound repositories."
                    : "No pull requests found across the bound repositories."
              }
              class="text-xs"
            />
          </EmptyHeader>
          <If when={searchQuery().trim() !== ""}>
            <EmptyContent>
              <UiButton
                variant="secondary"
                size="xs"
                label="Clear search"
                onPress={() => searchQuery.set("")}
              />
            </EmptyContent>
          </If>
        </Empty>
      </If>

      <If when={visibleEntries().length > 0}>
        <Scroll class="flex-1 min-h-0">
          <Each of={visibleEntries()} key={(item) => prEntryKey(item)}>
            {(item, index) => {
              const iconInfo = computed(() => prIconInfo(item().state));
              const stateMeta = computed(() => prStateBadge(item().state));
              const reviewMeta = computed(() => prReviewBadge(item().reviewState));
              const ciMeta = computed(() => prCiBadge(item().ciStatus));
              const updated = computed(() => formatInboxRelativeTime(item().updatedAt));
              return (
                <View>
                  <If when={index() > 0}>
                    <Separator class="bg-border/60" />
                  </If>
                  <View
                    role="button"
                    focusable
                    testID={`topic-pr-row-${item().projectId}-${item().number}`}
                    onPress={() => props.onSelectPullRequest(item())}
                    class="flex-row items-start gap-2 px-3 py-2 cursor-pointer transition-colors hover:bg-accent/50"
                  >
                    <View class="pt-0.5 shrink-0">
                      <UiIcon name={iconInfo().icon} class={iconInfo().tintClass} />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                        {item().title}
                      </Text>
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Text class="shrink-0 font-mono text-[11px] text-muted-foreground">
                          {`#${item().number}`}
                        </Text>
                        <If when={hasMultipleProjects()}>
                          <UiBadge label={item().projectTitle} tone="neutral" />
                        </If>
                        <If
                          when={
                            item().state === "draft" ||
                            item().state === "merged" ||
                            item().state === "closed"
                          }
                        >
                          <UiBadge label={stateMeta().label} tone={stateMeta().tone} />
                        </If>
                        <If when={ciMeta() !== null}>
                          <UiBadge label={ciMeta()!.label} tone={ciMeta()!.tone} />
                        </If>
                        <If when={reviewMeta() !== null}>
                          <UiBadge label={reviewMeta()!.label} tone={reviewMeta()!.tone} />
                        </If>
                      </View>
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Text class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                          {`${item().headBranch} → ${item().baseBranch}`}
                        </Text>
                        <If when={updated() !== ""}>
                          <Text class="shrink-0 text-[11px] text-muted-foreground">
                            {updated()}
                          </Text>
                        </If>
                      </View>
                    </View>
                  </View>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
