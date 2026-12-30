import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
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
  GlobalIssueEntry,
  IssueDetail,
  ProjectId,
  ProjectShell,
  ThreadIssueLink,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, HoverButton } from "./icons";
import { UiTooltip } from "./primitives";
import { describeError } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { openExternalUrl } from "./PullRequestPanel";
import {
  formatIssueChipLabel,
  formatIssueTimestamp,
  issueLinkKey,
  issueStateIconClass,
  issueStateLabel,
} from "./threadIssues";
import { TopicBoundIssuesList } from "./TopicBoundInboxLists";
import {
  isTopicLeadThread,
  resolveEffectiveProjectId,
  resolveTopicBoundProjectIds,
} from "./topicUiLogic";

export interface RequestedIssueTarget {
  readonly number: number;
  readonly host?: string;
  readonly repository?: string;
  readonly url?: string;
  readonly title?: string;
  readonly projectId?: ProjectId;
  readonly nonce: number;
}

export interface IssueDetailPanelProps {
  registry: ClientRegistry;
  targetIssue: RequestedIssueTarget | null;
  onSelectIssue?: (link: ThreadIssueLink) => void;
  onClearTargetIssue?: () => void;
  onUnlinked?: (link: { host: string; repository: string; number: number }) => void;
  onOpenTopicOverview?: () => void;
}

export function IssueDetailPanel(props: IssueDetailPanelProps) {
  const detail = signal<IssueDetail | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const unlinking = signal(false);
  const commentDraft = signal("");
  const commenting = signal(false);
  const commentError = signal<string | null>(null);
  const selectedTopicIssue = signal<RequestedIssueTarget | null>(null);

  const envId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeStore = computed(() => props.registry.activeStore());
  const activeThread = computed(() => {
    const store = activeStore();
    const tid = props.registry.activeThreadId();
    if (!store || !tid) return null;
    return store.threads().find((thread) => thread.id === tid) ?? null;
  });
  const activeTopic = computed(() => {
    const store = activeStore();
    const tid = props.registry.activeThreadId();
    if (!store || !tid) return null;
    return store.getTopicByLeadThreadId(tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: props.registry.activeThreadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const boundProjects = computed<ProjectShell[]>(() => {
    if (!isTopicLead()) return [];
    const projects = activeStore()?.projects() ?? [];
    const ids = resolveTopicBoundProjectIds(activeTopic(), projects);
    const byId = new Map(projects.map((project) => [project.id, project]));
    return ids
      .map((id) => byId.get(id))
      .filter((project): project is ProjectShell => project !== undefined);
  });
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: activeStore()?.projects(),
      fallbackProjectId: props.registry.activeProjectId(),
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && boundProjects().length === 0);
  const linkedIssues = computed<ThreadIssueLink[]>(() => activeThread()?.issues ?? []);

  const currentTarget = computed<RequestedIssueTarget | null>(() => {
    const requested = props.targetIssue;
    if (requested !== null) return requested;
    const selected = selectedTopicIssue();
    if (selected !== null) return selected;
    if (isTopicLead()) return null;
    const first = linkedIssues()[0];
    if (!first) return null;
    return {
      number: first.number,
      host: first.host,
      repository: first.repository,
      url: first.url,
      title: first.title,
      nonce: 0,
    };
  });

  const targetProjectId = computed<ProjectId | null>(() => {
    if (!isTopicLead()) return effectiveProjectId();
    const targetPid = currentTarget()?.projectId;
    if (targetPid && boundProjects().some((project) => project.id === targetPid)) {
      return targetPid;
    }
    return effectiveProjectId();
  });

  const showTopicIssueList = computed(
    () =>
      isTopicLead() &&
      !needsBoundProject() &&
      currentTarget() === null &&
      envId() !== null,
  );

  const handleBackToIssues = () => {
    selectedTopicIssue.set(null);
    detail.set(null);
    error.set(null);
    loading.set(false);
    commentDraft.set("");
    commentError.set(null);
    if (props.targetIssue !== null) {
      props.onClearTargetIssue?.();
    }
  };

  const handleSelectTopicIssue = (issue: GlobalIssueEntry) => {
    selectedTopicIssue.set({
      number: issue.number,
      host: issue.host,
      repository: issue.repository,
      url: issue.url,
      title: issue.title,
      projectId: issue.projectId,
      nonce: Date.now(),
    });
  };

  let lastThreadScope = "";
  effect(() => {
    const scope = `${envId() ?? ""}|${threadId() ?? ""}`;
    if (scope === lastThreadScope) return;
    lastThreadScope = scope;
    untracked(() => {
      selectedTopicIssue.set(null);
      commentDraft.set("");
      commentError.set(null);
    });
  });

  effect(() => {
    if (!isTopicLead()) return;
    const selected = selectedTopicIssue();
    if (!selected?.projectId) return;
    const known = boundProjects().some((project) => project.id === selected.projectId);
    if (!known) {
      untracked(() => selectedTopicIssue.set(null));
    }
  });

  const matchingLink = computed<ThreadIssueLink | null>(() => {
    const target = currentTarget();
    const d = detail();
    const host = d?.host ?? target?.host;
    const repo = d?.repository ?? target?.repository;
    const num = d?.number ?? target?.number;
    if (num === undefined) return null;
    return (
      linkedIssues().find(
        (link) =>
          link.number === num &&
          (host === undefined || link.host.toLowerCase() === host.toLowerCase()) &&
          (repo === undefined || link.repository.toLowerCase() === repo.toLowerCase()),
      ) ?? null
    );
  });

  let fetchSeq = 0;

  const loadIssue = async (target: RequestedIssueTarget | null) => {
    const env = envId();
    const tid = threadId();
    const topicLead = isTopicLead();
    const projectId = targetProjectId();
    if (!env || !tid || !target || (topicLead && projectId === null)) {
      detail.set(null);
      error.set(null);
      loading.set(false);
      return;
    }
    const seq = ++fetchSeq;
    loading.set(true);
    error.set(null);
    try {
      const options = {
        ...(target.host ? { host: target.host } : {}),
        ...(target.repository ? { repository: target.repository } : {}),
      };
      const loaded = topicLead
        ? await props.registry.readProjectIssue(env, projectId!, target.number, options)
        : await props.registry.readThreadIssue(env, tid, target.number, options);
      if (seq !== fetchSeq) return;
      detail.set(loaded);
    } catch (err) {
      if (seq !== fetchSeq) return;
      detail.set(null);
      error.set(describeError(err));
    } finally {
      if (seq === fetchSeq) loading.set(false);
    }
  };

  effect(() => {
    const env = envId();
    const tid = threadId();
    const projectId = isTopicLead() ? targetProjectId() : null;
    const target = currentTarget();
    const key =
      target && (!isTopicLead() || projectId !== null)
        ? `${env ?? ""}|${tid ?? ""}|${projectId ?? ""}|${target.host ?? ""}|${target.repository ?? ""}|${target.number}|${target.nonce}`
        : "";
    untracked(() => {
      if (key === "") {
        fetchSeq += 1;
        detail.set(null);
        error.set(null);
        loading.set(false);
        return;
      }
      void loadIssue(target);
    });
  });

  const handleUnlink = async () => {
    const env = envId();
    const tid = threadId();
    const link = matchingLink();
    if (!env || !tid || !link || unlinking() || needsBoundProject()) return;
    unlinking.set(true);
    error.set(null);
    try {
      await props.registry.unlinkThreadIssue(env, tid, {
        host: link.host,
        repository: link.repository,
        number: link.number,
      });
      props.onUnlinked?.({
        host: link.host,
        repository: link.repository,
        number: link.number,
      });
    } catch (err) {
      error.set(describeError(err));
    } finally {
      unlinking.set(false);
    }
  };

  const handleCommentSubmit = async () => {
    const env = envId();
    const tid = threadId();
    const d = detail();
    const body = commentDraft().trim();
    const target = currentTarget();
    if (
      !env ||
      !tid ||
      !d ||
      !target ||
      d.number !== target.number ||
      body === "" ||
      commenting() ||
      !d.writable ||
      needsBoundProject()
    ) {
      return;
    }
    const expectedSeq = fetchSeq;
    const expectedProjectId = targetProjectId();
    const isStillCurrent = () =>
      expectedSeq === fetchSeq &&
      !needsBoundProject() &&
      envId() === env &&
      threadId() === tid &&
      targetProjectId() === expectedProjectId &&
      currentTarget()?.number === d.number;
    commenting.set(true);
    commentError.set(null);
    try {
      await props.registry.commentThreadIssue(env, tid, d.number, {
        body,
        host: d.host,
        repository: d.repository,
      });
      if (!isStillCurrent()) return;
      commentDraft.set("");
      await loadIssue({
        number: d.number,
        host: d.host,
        repository: d.repository,
        url: d.url,
        ...(expectedProjectId ? { projectId: expectedProjectId } : {}),
        nonce: Date.now(),
      });
    } catch (err) {
      if (isStillCurrent()) commentError.set(describeError(err));
    } finally {
      commenting.set(false);
    }
  };

  return (
    <View class="relative flex-1 min-h-0 flex-col bg-background" testID="issue-detail-panel">
      <If when={linkedIssues().length > 1}>
        <View class="shrink-0 flex-row flex-wrap items-center gap-1 border-b border-border/60 px-2.5 py-1.5">
          <Each of={linkedIssues()} key={(item) => issueLinkKey(item)}>
            {(item) => {
              const active = computed(() => {
                const cur = currentTarget();
                return (
                  cur !== null &&
                  cur.number === item().number &&
                  (cur.host === undefined ||
                    cur.host.toLowerCase() === item().host.toLowerCase()) &&
                  (cur.repository === undefined ||
                    cur.repository.toLowerCase() === item().repository.toLowerCase())
                );
              });
              return (
                <HoverButton
                  variant={active() ? "secondary" : "ghost"}
                  size="xs"
                  onPress={() => props.onSelectIssue?.(item())}
                  testID={`issue-switcher-${item().number}`}
                  class="h-6 shrink-0 gap-1 rounded-full px-2 text-xs"
                >
                  <UiIcon
                    name={item().state === "closed" ? "checkCircle" : "circleDot"}
                    class={issueStateIconClass(item().state)}
                  />
                  <Text class="font-mono text-xs text-foreground">
                    {formatIssueChipLabel(item())}
                  </Text>
                </HoverButton>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={needsBoundProject()}>
        <Empty class="flex-1 justify-center p-6" testID="issue-topic-unbound-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UiIcon name="circleDot" class="size-5 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle
              title="Bind a project to this Topic"
              class="text-sm font-medium text-foreground"
            />
            <EmptyDescription
              description="Bind a project to this Topic to view issues."
              class="text-xs text-muted-foreground"
            />
          </EmptyHeader>
          <If when={props.onOpenTopicOverview !== undefined}>
            <EmptyContent>
              <Button
                size="sm"
                variant="secondary"
                label="Open Overview"
                testID="issue-topic-unbound-open-overview"
                class="h-7 px-3 text-xs"
                onPress={() => props.onOpenTopicOverview?.()}
              />
            </EmptyContent>
          </If>
        </Empty>
      </If>

      <If when={showTopicIssueList()}>
        <TopicBoundIssuesList
          registry={props.registry}
          environmentId={envId()!}
          boundProjects={boundProjects()}
          onSelectIssue={handleSelectTopicIssue}
        />
      </If>

      <If when={isTopicLead() && !needsBoundProject() && currentTarget() !== null}>
        <View class="shrink-0 flex-row items-center justify-between border-b border-border/60 bg-muted/25 px-2.5 py-1.5">
          <HoverButton
            variant="ghost"
            size="xs"
            onPress={handleBackToIssues}
            testID="issue-back-to-list"
            class="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <UiIcon name="arrowLeft" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">Issues</Text>
          </HoverButton>
        </View>
      </If>

      <If when={!isTopicLead() && !needsBoundProject() && currentTarget() === null}>
        <Empty class="flex-1 justify-center p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UiIcon name="circleDot" class="size-5 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="No issue selected" class="text-sm font-medium text-foreground" />
            <EmptyDescription
              description="Link an issue from Thread details or ask the agent to link one."
              class="text-xs text-muted-foreground"
            />
          </EmptyHeader>
        </Empty>
      </If>

      <If when={!needsBoundProject() && currentTarget() !== null && loading() && detail() === null}>
        <View class="flex-1 items-center justify-center gap-2 p-6">
          <Spinner class="size-4" accessibilityLabel="Loading issue" />
          <Text class="text-xs text-muted-foreground">Loading issue…</Text>
        </View>
      </If>

      <If when={error() !== null && detail() === null}>
        <View class="gap-3 p-3">
          <Alert variant="destructive" class="border-red-500/30 bg-red-500/10 px-3 py-2">
            <AlertDescription
              role="alert"
              description={error() ?? ""}
              class="text-xs text-red-700 dark:text-red-300"
            />
          </Alert>
          <View class="flex-row items-center gap-2">
            <HoverButton
              variant="outline"
              size="xs"
              onPress={() => void loadIssue(currentTarget())}
              class="h-7 gap-1 px-2.5 text-xs"
            >
              <UiIcon name="refresh" class="size-3 tint-foreground" />
              <Text class="text-xs text-foreground">Retry</Text>
            </HoverButton>
            <If when={Boolean(currentTarget()?.url)}>
              <HoverButton
                variant="outline"
                size="xs"
                onPress={() => openExternalUrl(currentTarget()?.url ?? "")}
                class="h-7 gap-1 px-2.5 text-xs"
              >
                <UiIcon name="externalLink" class="size-3 tint-foreground" />
                <Text class="text-xs text-foreground">Open in browser</Text>
              </HoverButton>
            </If>
          </View>
        </View>
      </If>

      <If when={needsBoundProject() ? null : detail()}>
        {(d) => (
          <Scroll class="flex-1 min-h-0">
            <View class="gap-3 p-3">
              <View class="gap-2">
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5 min-w-0">
                    <View class="flex-row items-center gap-1 shrink-0">
                      <View
                        class="size-1.5 shrink-0 rounded-full"
                        classList={{
                          "bg-emerald-500": d().state === "open",
                          "bg-muted-foreground/50": d().state !== "open",
                        }}
                      />
                      <Text
                        class="text-xs font-medium"
                        classList={{
                          "text-emerald-600 dark:text-emerald-400": d().state === "open",
                          "text-muted-foreground": d().state !== "open",
                        }}
                      >
                        {issueStateLabel(d().state)}
                      </Text>
                    </View>
                    <Text class="font-mono text-xs font-medium text-foreground">
                      {d().displayKey}
                    </Text>
                    <Text class="truncate font-mono text-xs text-muted-foreground">
                      {d().repository}
                    </Text>
                  </View>

                  <View class="flex-row items-center gap-1 shrink-0">
                    <UiTooltip
                      text="Refresh issue"
                      side="bottom"
                      trigger={
                        <HoverButton
                          variant="ghost"
                          size="icon-xs"
                          onPress={() => void loadIssue(currentTarget())}
                          disabled={loading()}
                          accessibilityLabel="Refresh issue"
                          testID="issue-refresh"
                          class="size-6 rounded-md"
                        >
                          <If
                            when={loading()}
                            else={<UiIcon name="refresh" class="size-3.5 tint-muted-foreground" />}
                          >
                            <Spinner class="size-3" accessibilityLabel="Refreshing" />
                          </If>
                        </HoverButton>
                      }
                    />
                    <UiTooltip
                      text="Open in browser"
                      side="bottom"
                      trigger={
                        <HoverButton
                          variant="ghost"
                          size="icon-xs"
                          onPress={() => openExternalUrl(d().url)}
                          accessibilityLabel="Open issue in browser"
                          testID="issue-open-external"
                          class="size-6 rounded-md"
                        >
                          <UiIcon name="externalLink" class="size-3.5 tint-muted-foreground" />
                        </HoverButton>
                      }
                    />
                    <If when={!needsBoundProject() && matchingLink() !== null}>
                      <UiTooltip
                        text="Unlink issue from thread"
                        side="bottom"
                        trigger={
                          <HoverButton
                            variant="ghost"
                            size="icon-xs"
                            onPress={() => void handleUnlink()}
                            disabled={unlinking()}
                            accessibilityLabel="Unlink issue"
                            testID="issue-unlink"
                            class="size-6 rounded-md"
                          >
                            <UiIcon name="unlink" class="size-3.5 tint-muted-foreground" />
                          </HoverButton>
                        }
                      />
                    </If>
                  </View>
                </View>

                <Text class="text-sm font-semibold leading-snug text-foreground select-text" testID="issue-title">
                  {d().title}
                </Text>

                <View class="flex-row flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <If when={d().author !== null}>
                    <Text class="text-xs text-muted-foreground">{`by ${d().author}`}</Text>
                  </If>
                  <Text class="text-xs text-muted-foreground">
                    {`· Created ${formatIssueTimestamp(d().createdAt)}`}
                  </Text>
                  <If when={d().updatedAt !== d().createdAt}>
                    <Text class="text-xs text-muted-foreground">
                      {`· Updated ${formatIssueTimestamp(d().updatedAt)}`}
                    </Text>
                  </If>
                  <If when={d().closedAt !== null}>
                    <Text class="text-xs text-muted-foreground">
                      {`· Closed ${formatIssueTimestamp(d().closedAt)}`}
                    </Text>
                  </If>
                </View>

                <If when={d().labels.length > 0 || d().assignees.length > 0}>
                  <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                    <Each of={d().labels} key={(label) => `label:${label}`}>
                      {(label) => (
                        <Badge
                          variant="secondary"
                          label={label()}
                          class="h-5 px-1.5 py-0 text-[11px] font-normal"
                        />
                      )}
                    </Each>
                    <Each of={d().assignees} key={(assignee) => `assignee:${assignee}`}>
                      {(assignee) => (
                        <Text class="font-mono text-[11px] text-muted-foreground">
                          {`@${assignee()}`}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
              </View>

              <If when={error() !== null}>
                <Alert variant="destructive" class="border-red-500/30 bg-red-500/10 px-2.5 py-1.5">
                  <AlertDescription
                    role="alert"
                    description={error() ?? ""}
                    class="text-xs text-red-700 dark:text-red-300"
                  />
                </Alert>
              </If>

              <Card class="gap-0 border-border/60 py-0 shadow-none">
                <CardContent class="p-3">
                  <If when={d().body.trim() !== ""}>
                    <TimelineMarkdown
                      markdown={d().body}
                      streaming={false}
                      compact
                      defaultRepo={d().repository}
                      onLinkPress={(url) => openExternalUrl(url)}
                    />
                  </If>
                  <If when={d().body.trim() === ""}>
                    <Text class="text-xs italic text-muted-foreground">
                      No description provided.
                    </Text>
                  </If>
                </CardContent>
              </Card>

              <Separator class="bg-border/50" />

              <View class="gap-2">
                <View class="flex-row items-center gap-1.5">
                  <UiIcon name="messageSquare" class="size-3.5 tint-muted-foreground" />
                  <Text class="text-xs font-medium text-foreground">
                    {`Comments (${d().commentCount})`}
                  </Text>
                  <If when={d().commentsTruncated}>
                    <Text class="text-[11px] text-muted-foreground/80">· truncated</Text>
                  </If>
                </View>

                <If when={d().comments.length === 0}>
                  <Text class="text-xs text-muted-foreground">No comments yet.</Text>
                </If>

                <Each of={d().comments} key={(c, i) => `${c.id || i}`}>
                  {(comment) => (
                    <Card class="gap-0 border-border/60 py-0 shadow-none">
                      <CardHeader class="flex-row items-center justify-between gap-2 border-b border-border/40 bg-muted/25 px-3 py-1.5">
                        <Text class="text-xs font-medium text-foreground">
                          {comment().author ?? "unknown"}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground">
                          {formatIssueTimestamp(comment().createdAt)}
                        </Text>
                      </CardHeader>
                      <CardContent class="p-3">
                        <TimelineMarkdown
                          markdown={comment().body}
                          streaming={false}
                          compact
                          defaultRepo={d().repository}
                          onLinkPress={(url) => openExternalUrl(url)}
                        />
                      </CardContent>
                    </Card>
                  )}
                </Each>

                <If when={!needsBoundProject() && d().writable}>
                  <View class="gap-1.5 pt-1">
                    <Input
                      value={commentDraft()}
                      onChange={({ value }) => commentDraft.set(value)}
                      placeholder="Write a comment…"
                      multiline
                      accessibilityLabel="Issue comment"
                      testID="issue-comment-input"
                      class="min-h-16 rounded-md border border-border/70 bg-background px-2.5 py-1.5 text-xs text-foreground"
                    />
                    <If when={commentError() !== null}>
                      <Text class="text-xs text-red-600 dark:text-red-400">
                        {commentError()}
                      </Text>
                    </If>
                    <View class="flex-row justify-end">
                      <Button
                        variant="default"
                        size="xs"
                        label={commenting() ? "Posting…" : "Comment"}
                        leading={
                          commenting() ? (
                            <Spinner class="size-3" accessibilityLabel="Posting comment" />
                          ) : undefined
                        }
                        disabled={commenting() || commentDraft().trim() === ""}
                        onPress={() => void handleCommentSubmit()}
                        testID="issue-comment-submit"
                        class="h-7 px-3 text-xs"
                      />
                    </View>
                  </View>
                </If>
                <If when={!d().writable}>
                  <Text class="text-[11px] text-muted-foreground">
                    Read-only: this issue belongs to a repository outside this project.
                  </Text>
                </If>
              </View>
            </View>
          </Scroll>
        )}
      </If>
    </View>
  );
}
