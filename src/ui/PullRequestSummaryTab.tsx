// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestSummaryTab.tsx)
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Collapsible,
  CollapsibleContent,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  Separator,
  Skeleton,
  Spinner,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  ProjectId,
  PullRequestActivityEntry,
  PullRequestInfo,
  PullRequestReviewThread,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, HoverButton, HoverCollapsibleTrigger, HoverDropdownMenuTrigger } from "./icons";
import { describeError, type Tone } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { UiBadge, UiErrorBanner } from "./primitives";
import { PullRequestChecksSectionBody } from "./PullRequestChecksPopover";
import {
  buildPullRequestConversations,
  filterAndSortPullRequestConversations,
  type PullRequestSortOrder,
} from "./pullRequestTimeline";

export interface PullRequestSummaryTabProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
  projectId?: ProjectId | null;
  linked?: boolean;
  isArchived: boolean;
  checksRevealNonce: () => number;
  ciLogsOpen: () => boolean;
  ciLogsLoading: () => boolean;
  ciLogsOutput: () => string;
  ciLogsSummary: () => string;
  ciLogsError: () => string | null;
  ciRerunBusy: () => boolean;
  onLoadCiLogs: () => void;
  onRerunCi: () => void;
  onOpenExternal: (url: string) => void;
  onLinkPress: (url: string) => void;
  onScrollTopChange?: (scrollTop: number) => void;
}

function appendUnique<T extends { id: string }>(before: T[], after: T[]): T[] {
  const byId = new Map(before.map((item) => [item.id, item]));
  for (const item of after) if (!byId.has(item.id)) byId.set(item.id, item);
  return [...byId.values()];
}

function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function reviewOutcomeBadge(state: string | undefined): { label: string; tone: Tone } | null {
  if (!state) return null;
  const normalized = state.trim().toLowerCase();
  if (normalized === "approved") return { label: "Approved", tone: "success" };
  if (normalized === "changes_requested" || normalized === "changes-requested") {
    return { label: "Changes requested", tone: "danger" };
  }
  if (normalized === "commented") return { label: "Commented", tone: "neutral" };
  if (normalized === "dismissed") return { label: "Dismissed", tone: "neutral" };
  return { label: state, tone: "neutral" };
}

export function PullRequestSummaryTab(props: PullRequestSummaryTabProps) {
  const descriptionOpen = signal(true);
  const checksOpen = signal(false);
  const commentsOpen = signal(true);
  const showBots = signal(false);
  const showResolved = signal(false);
  const commentOrder = signal<PullRequestSortOrder>("newest");

  const threads = signal<PullRequestReviewThread[]>([]);
  const threadsNextCursor = signal<string | null>(null);
  const comments = signal<PullRequestActivityEntry[]>([]);
  const commentsNextPage = signal<number | undefined>(undefined);
  const reviews = signal<PullRequestActivityEntry[]>([]);
  const loading = signal(false);
  const loadingMore = signal(false);
  const error = signal<string | null>(null);
  const mutationError = signal<string | null>(null);

  const expandedResolvedIds = signal<ReadonlySet<string>>(new Set());
  const replyingThreadId = signal<string | null>(null);
  const replyDraft = signal("");
  const mutatingThreadId = signal<string | null>(null);

  let lastChecksNonce = 0;
  effect(() => {
    const nonce = props.checksRevealNonce();
    if (nonce > 0 && nonce !== lastChecksNonce) {
      lastChecksNonce = nonce;
      checksOpen.set(true);
    }
  });

  const scope = computed(() =>
    JSON.stringify([
      props.registry.activeEnvironmentId(),
      props.projectId ?? null,
      props.registry.activeThreadId(),
      props.pr.url,
      props.pr.number,
      props.pr.headBranch,
      props.revision,
      props.linked === true,
    ]),
  );

  let lastScope = "";
  let controller: AbortController | undefined;

  cleanup(() => {
    controller?.abort();
    controller = undefined;
  });

  const loadConversation = async () => {
    const envId = props.registry.activeEnvironmentId();
    const projectId = props.projectId ?? null;
    const threadId = props.registry.activeThreadId();
    const key = scope();
    controller?.abort();
    controller = undefined;
    if (!envId || (!projectId && !threadId)) return;
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    loading.set(true);
    error.set(null);

    try {
      const threadsPromise =
        props.pr.forge === "github"
          ? (projectId
              ? props.registry.fetchProjectPullRequestDiscussions(
                  envId,
                  projectId,
                  props.pr,
                  request.signal,
                  undefined,
                  undefined,
                  props.linked,
                )
              : props.registry.fetchPullRequestDiscussions(
                  envId,
                  threadId!,
                  props.pr,
                  request.signal,
                  undefined,
                  undefined,
                  props.linked,
                )
            ).catch(() => null)
          : Promise.resolve(null);

      const [discussionsPage, commentsPage, reviewsPage] = await Promise.all([
        threadsPromise,
        projectId
          ? props.registry.fetchProjectPullRequestActivity(
              envId,
              projectId,
              props.pr,
              "comments",
              1,
              request.signal,
              props.linked,
            )
          : props.registry.fetchPullRequestActivity(
              envId,
              threadId!,
              props.pr,
              "comments",
              1,
              request.signal,
              props.linked,
            ),
        projectId
          ? props.registry.fetchProjectPullRequestActivity(
              envId,
              projectId,
              props.pr,
              "reviews",
              1,
              request.signal,
              props.linked,
            )
          : props.registry.fetchPullRequestActivity(
              envId,
              threadId!,
              props.pr,
              "reviews",
              1,
              request.signal,
              props.linked,
            ),
      ]);
      if (!valid()) return;

      if (discussionsPage && discussionsPage.kind === "threads") {
        threads.set(discussionsPage.threads);
        threadsNextCursor.set(discussionsPage.nextCursor);
      } else {
        threads.set([]);
        threadsNextCursor.set(null);
      }
      comments.set(commentsPage.entries);
      commentsNextPage.set(
        commentsPage.nextPage && commentsPage.nextPage > 1 ? commentsPage.nextPage : undefined,
      );
      reviews.set(reviewsPage.entries);
    } catch (err) {
      if (!valid()) return;
      error.set(describeError(err));
    } finally {
      if (controller === request) {
        controller = undefined;
        loading.set(false);
      }
    }
  };

  effect(() => {
    const key = scope();
    if (key === lastScope) return;
    lastScope = key;
    threads.set([]);
    threadsNextCursor.set(null);
    comments.set([]);
    commentsNextPage.set(undefined);
    reviews.set([]);
    mutationError.set(null);
    replyingThreadId.set(null);
    replyDraft.set("");
    untracked(() => void loadConversation());
  });

  const loadMoreThreads = async () => {
    const cursor = threadsNextCursor();
    const envId = props.registry.activeEnvironmentId();
    const projectId = props.projectId ?? null;
    const threadId = props.registry.activeThreadId();
    const key = scope();
    if (!cursor || !envId || (!projectId && !threadId) || loadingMore()) return;
    const req = new AbortController();
    loadingMore.set(true);
    try {
      const page = projectId
        ? await props.registry.fetchProjectPullRequestDiscussions(
            envId,
            projectId,
            props.pr,
            req.signal,
            cursor,
            undefined,
            props.linked,
          )
        : await props.registry.fetchPullRequestDiscussions(
            envId,
            threadId!,
            props.pr,
            req.signal,
            cursor,
            undefined,
            props.linked,
          );
      if (scope() !== key) return;
      if (page.kind === "threads") {
        threads.set(appendUnique(threads(), page.threads));
        threadsNextCursor.set(page.nextCursor);
      }
    } catch (err) {
      if (scope() === key) error.set(describeError(err));
    } finally {
      if (scope() === key) loadingMore.set(false);
    }
  };

  const loadMoreReplies = async (row: PullRequestReviewThread) => {
    const cursor = row.nextCommentsCursor;
    const envId = props.registry.activeEnvironmentId();
    const projectId = props.projectId ?? null;
    const threadId = props.registry.activeThreadId();
    const key = scope();
    if (!cursor || !envId || (!projectId && !threadId) || loadingMore()) return;
    const req = new AbortController();
    loadingMore.set(true);
    try {
      const page = projectId
        ? await props.registry.fetchProjectPullRequestDiscussions(
            envId,
            projectId,
            props.pr,
            req.signal,
            cursor,
            row.id,
            props.linked,
          )
        : await props.registry.fetchPullRequestDiscussions(
            envId,
            threadId!,
            props.pr,
            req.signal,
            cursor,
            row.id,
            props.linked,
          );
      if (scope() !== key) return;
      if (page.kind === "replies" && page.reviewThreadId === row.id) {
        threads.set(
          threads().map((entry) =>
            entry.id !== row.id
              ? entry
              : {
                  ...entry,
                  comments: appendUnique(entry.comments, page.comments),
                  nextCommentsCursor: page.nextCursor,
                },
          ),
        );
      }
    } catch (err) {
      if (scope() === key) error.set(describeError(err));
    } finally {
      if (scope() === key) loadingMore.set(false);
    }
  };

  const loadMoreComments = async () => {
    const pageNum = commentsNextPage();
    const envId = props.registry.activeEnvironmentId();
    const projectId = props.projectId ?? null;
    const threadId = props.registry.activeThreadId();
    const key = scope();
    if (!pageNum || !envId || (!projectId && !threadId) || loadingMore()) return;
    const req = new AbortController();
    loadingMore.set(true);
    try {
      const page = projectId
        ? await props.registry.fetchProjectPullRequestActivity(
            envId,
            projectId,
            props.pr,
            "comments",
            pageNum,
            req.signal,
            props.linked,
          )
        : await props.registry.fetchPullRequestActivity(
            envId,
            threadId!,
            props.pr,
            "comments",
            pageNum,
            req.signal,
            props.linked,
          );
      if (scope() !== key) return;
      comments.set(appendUnique(comments(), page.entries));
      commentsNextPage.set(page.nextPage && page.nextPage > pageNum ? page.nextPage : undefined);
    } catch (err) {
      if (scope() === key) error.set(describeError(err));
    } finally {
      if (scope() === key) loadingMore.set(false);
    }
  };

  const canMutateThreads = computed(
    () => !props.isArchived && props.linked !== true && !props.projectId,
  );

  const toggleResolved = async (row: PullRequestReviewThread) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (!envId || !threadId || !canMutateThreads() || mutatingThreadId() !== null) return;
    const key = scope();
    const nextResolved = !row.isResolved;
    mutatingThreadId.set(row.id);
    mutationError.set(null);
    try {
      await props.registry.respondThreadPullRequest(envId, threadId, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        reviewThreadId: row.id,
        resolved: nextResolved,
      });
      if (scope() !== key) return;
      toast.success(nextResolved ? "Thread resolved." : "Thread reopened.");
      await loadConversation();
    } catch (err) {
      if (scope() === key) {
        const message = describeError(err);
        mutationError.set(message);
        toast.error(message);
      }
    } finally {
      if (scope() === key) mutatingThreadId.set(null);
    }
  };

  const submitReply = async (row: PullRequestReviewThread) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const body = replyDraft().trim();
    if (!envId || !threadId || !canMutateThreads() || !body || mutatingThreadId() !== null) return;
    const key = scope();
    mutatingThreadId.set(row.id);
    mutationError.set(null);
    try {
      await props.registry.respondThreadPullRequest(envId, threadId, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        reviewThreadId: row.id,
        body,
      });
      if (scope() !== key) return;
      replyingThreadId.set(null);
      replyDraft.set("");
      toast.success("Reply posted.");
      await loadConversation();
    } catch (err) {
      if (scope() === key) {
        const message = describeError(err);
        mutationError.set(message);
        toast.error(message);
      }
    } finally {
      if (scope() === key) mutatingThreadId.set(null);
    }
  };

  const bodyText = computed(() => props.pr.body?.trim() ?? "");
  const allConversations = computed(() =>
    buildPullRequestConversations({
      threads: threads(),
      comments: comments(),
      reviews: reviews(),
    }),
  );
  const filteredConversations = computed(() =>
    filterAndSortPullRequestConversations(
      allConversations(),
      { showBots: showBots(), showResolved: showResolved() },
      commentOrder(),
    ),
  );
  const totalCommentCount = computed(() => allConversations().length);

  return (
    <Scroll
      class="flex-1 min-h-0"
      contentClass="pb-16"
      testID="pr-summary-scroll"
      onScroll={(ev) => props.onScrollTopChange?.(ev.offset.y)}
    >
      {/* Section 1: Description (T3 PullRequestSection) */}
      <View testID="pr-summary-body" class="border-b border-border/50">
        <Collapsible
          open={descriptionOpen()}
          onOpenChange={({ open }) => descriptionOpen.set(open)}
        >
          <HoverCollapsibleTrigger class="w-full flex-row items-center gap-1.5 px-4 py-2.5 transition hover:opacity-80">
            <Text class="text-xs font-medium text-muted-foreground">Description</Text>
            <UiIcon
              name={descriptionOpen() ? "chevronDown" : "chevronRight"}
              class="size-3.5 shrink-0 tint-muted-foreground/70"
            />
          </HoverCollapsibleTrigger>
          <CollapsibleContent class="px-4 pb-4">
            <If when={bodyText() !== ""}>
              <TimelineMarkdown
                markdown={bodyText()}
                streaming={false}
                compact
                defaultRepo={props.pr.repo}
                onLinkPress={props.onLinkPress}
              />
            </If>
            <If when={bodyText() === ""}>
              <Text class="text-xs italic text-muted-foreground">No description provided.</Text>
            </If>
          </CollapsibleContent>
        </Collapsible>
      </View>

      {/* Section 2: Checks (T3 PullRequestSection, collapsed by default) */}
      <View testID="pr-section-checks" class="border-b border-border/50">
        <Collapsible
          open={checksOpen()}
          onOpenChange={({ open }) => checksOpen.set(open)}
        >
          <HoverCollapsibleTrigger class="w-full flex-row items-center justify-between gap-2 px-4 py-2.5 transition hover:opacity-80">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">Checks</Text>
              <UiIcon
                name={checksOpen() ? "chevronDown" : "chevronRight"}
                class="size-3.5 shrink-0 tint-muted-foreground/70"
              />
            </View>
            <If when={props.pr.checks.length > 0}>
              <Text class="text-[11px] text-muted-foreground tabular-nums">
                {`${props.pr.checksPassed}/${props.pr.checks.length} passed`}
              </Text>
            </If>
          </HoverCollapsibleTrigger>
          <CollapsibleContent class="px-4 pb-4">
            <PullRequestChecksSectionBody
              pr={props.pr}
              isForeignLinkedPr={props.linked === true}
              isArchived={props.isArchived}
              ciLogsOpen={props.ciLogsOpen}
              ciLogsLoading={props.ciLogsLoading}
              ciLogsOutput={props.ciLogsOutput}
              ciLogsSummary={props.ciLogsSummary}
              ciLogsError={props.ciLogsError}
              ciRerunBusy={props.ciRerunBusy}
              onLoadCiLogs={props.onLoadCiLogs}
              onRerunCi={props.onRerunCi}
              onOpenExternal={props.onOpenExternal}
            />
          </CollapsibleContent>
        </Collapsible>
      </View>

      {/* Section 3: Comments (T3 PullRequestSection with Filter menu & Sort toggle) */}
      <View testID="pr-section-comments">
        <Collapsible
          open={commentsOpen()}
          onOpenChange={({ open }) => commentsOpen.set(open)}
        >
          <View class="flex-row items-center justify-between gap-2 pr-4">
            <HoverCollapsibleTrigger class="min-w-0 flex-1 flex-row items-center gap-1.5 px-4 py-2.5 transition hover:opacity-80">
              <Text class="text-xs font-medium text-muted-foreground">
                {loading() ? "Comments (…)" : `Comments (${totalCommentCount()})`}
              </Text>
              <UiIcon
                name={commentsOpen() ? "chevronDown" : "chevronRight"}
                class="size-3.5 shrink-0 tint-muted-foreground/70"
              />
            </HoverCollapsibleTrigger>

            <View class="shrink-0 flex-row items-center gap-1">
              <DropdownMenu
                trigger={
                  <HoverDropdownMenuTrigger
                    variant="ghost"
                    size="xs"
                    testID="pr-comments-filter"
                    accessibilityLabel="Filter comments"
                    class="h-6 flex-row items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
                  >
                    <UiIcon name="listFilter" class="size-3 shrink-0 tint-muted-foreground" />
                    <Text class="text-xs text-muted-foreground">
                      {filteredConversations().hiddenCount > 0
                        ? `${filteredConversations().hiddenCount} hidden`
                        : "Filter"}
                    </Text>
                  </HoverDropdownMenuTrigger>
                }
              >
                <DropdownMenuLabel label="Show" />
                <DropdownMenuCheckboxItem
                  label="Bot comments"
                  checked={showBots()}
                  onCheckedChange={({ checked }) => showBots.set(checked)}
                />
                <DropdownMenuCheckboxItem
                  label="Resolved threads"
                  checked={showResolved()}
                  onCheckedChange={({ checked }) => showResolved.set(checked)}
                />
              </DropdownMenu>

              <HoverButton
                size="xs"
                variant="ghost"
                testID="pr-comments-sort"
                accessibilityLabel={
                  commentOrder() === "newest"
                    ? "Show oldest comments first"
                    : "Show newest comments first"
                }
                onPress={() =>
                  commentOrder.update((prev) => (prev === "newest" ? "oldest" : "newest"))
                }
                class="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <UiIcon name="arrowUpDown" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="text-xs text-muted-foreground">
                  {commentOrder() === "newest" ? "Newest first" : "Oldest first"}
                </Text>
              </HoverButton>
            </View>
          </View>

          <CollapsibleContent class="gap-3 px-4 pb-4">
            <If when={mutationError() !== null}>
              <UiErrorBanner message={mutationError()} />
            </If>

            <If when={loading() && totalCommentCount() === 0}>
              <View class="gap-2 py-1">
                <View class="flex-row items-center gap-2">
                  <Spinner class="size-3.5 text-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">Loading comments…</Text>
                </View>
                <Skeleton class="h-16 w-full rounded-lg" />
                <Skeleton class="h-14 w-full rounded-lg" />
              </View>
            </If>

            <If when={error() !== null}>
              <UiErrorBanner
                message={error()}
                actionLabel="Retry"
                onAction={() => void loadConversation()}
              />
            </If>

            <If when={!loading() && error() === null && totalCommentCount() === 0}>
              <Text class="py-1 text-xs text-muted-foreground">No comments yet.</Text>
            </If>

            <If
              when={
                !loading() &&
                error() === null &&
                totalCommentCount() > 0 &&
                filteredConversations().visible.length === 0
              }
            >
              <Text class="py-1 text-xs text-muted-foreground">
                {`All ${filteredConversations().hiddenCount} comments are hidden by the filter.`}
              </Text>
            </If>

            <If when={filteredConversations().visible.length > 0}>
              <View class="gap-2.5">
                <Each of={filteredConversations().visible} key={(item) => item.id}>
                  {(item) => {
                    const isThread = () => item().kind === "thread";
                    const threadRow = () =>
                      item().kind === "thread"
                        ? (item() as Extract<typeof item extends () => infer T ? T : never, { kind: "thread" }>).thread
                        : null;
                    const commentEntry = () =>
                      item().kind === "comment"
                        ? (item() as Extract<typeof item extends () => infer T ? T : never, { kind: "comment" }>).entry
                        : null;
                    const reviewBadge = () =>
                      item().kind === "comment"
                        ? reviewOutcomeBadge(commentEntry()?.reviewState)
                        : null;

                    return (
                      <If
                        when={isThread()}
                        else={
                          <Card
                            testID={commentEntry() ? `pr-activity-${commentEntry()!.id}` : undefined}
                            class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none"
                          >
                            <View class="flex-row flex-wrap items-center justify-between gap-2 bg-muted/25 px-3 py-2">
                              <View class="min-w-0 flex-row flex-wrap items-center gap-1.5">
                                <Text class="text-xs font-medium text-foreground">
                                  {`@${item().author}`}
                                </Text>
                                <If when={reviewBadge() !== null}>
                                  <UiBadge label={reviewBadge()!.label} tone={reviewBadge()!.tone} />
                                </If>
                              </View>
                              <If when={formatRelativeTime(item().occurredAt) !== ""}>
                                <Text class="text-[11px] text-muted-foreground">
                                  {formatRelativeTime(item().occurredAt)}
                                </Text>
                              </If>
                            </View>
                            <If when={(commentEntry()?.text ?? "").trim() !== ""}>
                              <CardContent class="px-3 py-2.5">
                                <TimelineMarkdown
                                  markdown={commentEntry()?.text ?? ""}
                                  streaming={false}
                                  compact
                                  defaultRepo={props.pr.repo}
                                  onLinkPress={props.onLinkPress}
                                />
                              </CardContent>
                            </If>
                          </Card>
                        }
                      >
                        <If when={threadRow() !== null}>
                          {() => {
                            const row = () => threadRow()!;
                            const resolved = () => row().isResolved;
                            const isExpanded = () =>
                              !resolved() || expandedResolvedIds().has(row().id);
                            const rootComment = () => row().comments[0];
                            const replies = () => row().comments.slice(1);
                            const locationLabel = () =>
                              row().line ? `${row().path}:${row().line}` : row().path;
                            const isReplying = () => replyingThreadId() === row().id;
                            const isMutating = () => mutatingThreadId() === row().id;

                            return (
                              <View class="gap-2" testID={`pr-thread-${row().id}`}>
                                <Card class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none">
                                  <View class="flex-row flex-wrap items-center justify-between gap-2 bg-muted/25 px-3 py-2">
                                    <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                                      <Text class="text-xs font-medium text-foreground">
                                        {`@${rootComment()?.author ?? "Unknown"}`}
                                      </Text>
                                      <If when={resolved()}>
                                        <Badge
                                          variant="outline"
                                          label="Resolved"
                                          class="h-4 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
                                        />
                                      </If>
                                      <If when={row().isOutdated}>
                                        <Badge
                                          variant="outline"
                                          label="Outdated"
                                          class="h-4 border-amber-500/30 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                                        />
                                      </If>
                                      <If when={formatRelativeTime(rootComment()?.occurredAt) !== ""}>
                                        <Text class="text-[11px] text-muted-foreground">
                                          {formatRelativeTime(rootComment()?.occurredAt)}
                                        </Text>
                                      </If>
                                    </View>
                                    <View class="shrink-0 flex-row items-center gap-1">
                                      <If when={resolved()}>
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          label={isExpanded() ? "Hide" : "Show"}
                                          class="h-5 px-1.5 text-[11px]"
                                          onPress={() => {
                                            const next = new Set(expandedResolvedIds());
                                            if (next.has(row().id)) next.delete(row().id);
                                            else next.add(row().id);
                                            expandedResolvedIds.set(next);
                                          }}
                                        />
                                      </If>
                                      <If when={canMutateThreads()}>
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          label={resolved() ? "Reopen" : "Resolve"}
                                          disabled={mutatingThreadId() !== null}
                                          testID={`pr-thread-resolve-${row().id}`}
                                          class="h-5 px-1.5 text-[11px]"
                                          onPress={() => void toggleResolved(row())}
                                        />
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          label="Reply"
                                          disabled={mutatingThreadId() !== null}
                                          testID={`pr-thread-reply-toggle-${row().id}`}
                                          class="h-5 px-1.5 text-[11px]"
                                          onPress={() => {
                                            if (isReplying()) {
                                              replyingThreadId.set(null);
                                              replyDraft.set("");
                                            } else {
                                              replyingThreadId.set(row().id);
                                              replyDraft.set("");
                                            }
                                          }}
                                        />
                                      </If>
                                    </View>
                                  </View>

                                  <If when={isExpanded()}>
                                    <View class="px-3 pt-2">
                                      <Text class="truncate font-mono text-[11px] text-muted-foreground">
                                        {locationLabel()}
                                      </Text>
                                    </View>
                                    <If when={rootComment() !== undefined}>
                                      <CardContent
                                        testID={`pr-reply-${rootComment()!.id}`}
                                        class="px-3 py-2.5"
                                      >
                                        <TimelineMarkdown
                                          markdown={rootComment()!.text}
                                          streaming={false}
                                          compact
                                          defaultRepo={props.pr.repo}
                                          onLinkPress={props.onLinkPress}
                                        />
                                      </CardContent>
                                    </If>

                                    <If when={isReplying()}>
                                      <Separator class="bg-border/50" />
                                      <View class="gap-2 bg-muted/15 p-2.5">
                                        <Textarea
                                          testID={`pr-thread-reply-input-${row().id}`}
                                          value={replyDraft()}
                                          onChange={({ value }) => replyDraft.set(value)}
                                          placeholder="Write a reply…"
                                          disabled={isMutating()}
                                          class="min-h-14 w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground"
                                        />
                                        <View class="flex-row items-center justify-end gap-1.5">
                                          <Button
                                            size="xs"
                                            variant="ghost"
                                            label="Cancel"
                                            disabled={isMutating()}
                                            class="h-6 px-2 text-xs"
                                            onPress={() => {
                                              replyingThreadId.set(null);
                                              replyDraft.set("");
                                            }}
                                          />
                                          <Button
                                            size="xs"
                                            variant="default"
                                            label={isMutating() ? "Replying…" : "Reply"}
                                            disabled={isMutating() || replyDraft().trim() === ""}
                                            testID={`pr-thread-reply-submit-${row().id}`}
                                            class="h-6 px-2.5 text-xs"
                                            onPress={() => void submitReply(row())}
                                          />
                                        </View>
                                      </View>
                                    </If>
                                  </If>
                                </Card>

                                {/* Nested replies indented with left border rail (T3 style) */}
                                <If when={isExpanded() && (replies().length > 0 || row().nextCommentsCursor !== null)}>
                                  <View class="ml-4 gap-2 border-l-2 border-border/60 pl-3">
                                    <Each of={replies()} key={(reply) => reply.id}>
                                      {(reply) => (
                                        <Card
                                          testID={`pr-reply-${reply().id}`}
                                          class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none"
                                        >
                                          <View class="flex-row items-center justify-between gap-2 bg-muted/20 px-3 py-1.5">
                                            <Text class="text-xs font-medium text-foreground">
                                              {`@${reply().author}`}
                                            </Text>
                                            <If when={formatRelativeTime(reply().occurredAt) !== ""}>
                                              <Text class="text-[11px] text-muted-foreground">
                                                {formatRelativeTime(reply().occurredAt)}
                                              </Text>
                                            </If>
                                          </View>
                                          <CardContent class="px-3 py-2">
                                            <TimelineMarkdown
                                              markdown={reply().text}
                                              streaming={false}
                                              compact
                                              defaultRepo={props.pr.repo}
                                              onLinkPress={props.onLinkPress}
                                            />
                                          </CardContent>
                                        </Card>
                                      )}
                                    </Each>
                                    <If when={row().nextCommentsCursor !== null}>
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        label={loadingMore() ? "Loading replies…" : "Load more replies"}
                                        disabled={loadingMore()}
                                        testID={`pr-replies-more-${row().id}`}
                                        class="h-6 self-start px-2 text-xs text-muted-foreground"
                                        onPress={() => void loadMoreReplies(row())}
                                      />
                                    </If>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </If>
                      </If>
                    );
                  }}
                </Each>

                <If when={threadsNextCursor() !== null || commentsNextPage() !== undefined}>
                  <View class="flex-row flex-wrap items-center gap-2 pt-1">
                    <If when={threadsNextCursor() !== null}>
                      <Button
                        size="xs"
                        variant="outline"
                        label={loadingMore() ? "Loading…" : "Load more review threads"}
                        disabled={loadingMore()}
                        testID="pr-threads-more"
                        class="h-6 px-2.5 text-xs"
                        onPress={() => void loadMoreThreads()}
                      />
                    </If>
                    <If when={commentsNextPage() !== undefined}>
                      <Button
                        size="xs"
                        variant="outline"
                        label={loadingMore() ? "Loading…" : "Load more comments"}
                        disabled={loadingMore()}
                        testID="pr-activity-more"
                        class="h-6 px-2.5 text-xs"
                        onPress={() => void loadMoreComments()}
                      />
                    </If>
                  </View>
                </If>
              </View>
            </If>
          </CollapsibleContent>
        </Collapsible>
      </View>
    </Scroll>
  );
}
