// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestTimelineTab.tsx)
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Badge,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Skeleton,
  Spinner,
} from "nsh-shadcn";

import type { ProjectId, PullRequestActivityEntry, PullRequestInfo } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError, type Tone } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { UiBadge, UiErrorBanner } from "./primitives";
import {
  buildPullRequestTimelineEvents,
  type PullRequestSortOrder,
} from "./pullRequestTimeline";

export interface PullRequestTimelineStats {
  readonly commentCount: number;
  readonly commitCount: number;
  readonly loading: boolean;
  readonly error: boolean;
}

export interface PullRequestTimelineTabProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
  projectId?: ProjectId | null;
  linked?: boolean;
  order: () => PullRequestSortOrder;
  onLinkPress: (url: string) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  onStatsChange?: (stats: PullRequestTimelineStats) => void;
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

function reviewStateBadge(state: string | undefined): { label: string; tone: Tone } | null {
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

export function PullRequestTimelineTab(props: PullRequestTimelineTabProps) {
  const commits = signal<PullRequestActivityEntry[]>([]);
  const reviews = signal<PullRequestActivityEntry[]>([]);
  const comments = signal<PullRequestActivityEntry[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);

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

  let controller: AbortController | undefined;
  let lastScope = "";

  cleanup(() => {
    controller?.abort();
    controller = undefined;
  });

  const load = async () => {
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
    props.onStatsChange?.({
      commentCount: comments().length + reviews().length,
      commitCount: commits().length,
      loading: true,
      error: false,
    });
    const fetchKind = (kind: "commits" | "reviews" | "comments") =>
      projectId
        ? props.registry.fetchProjectPullRequestActivity(
            envId,
            projectId,
            props.pr,
            kind,
            1,
            request.signal,
            props.linked,
          )
        : props.registry.fetchPullRequestActivity(
            envId,
            threadId!,
            props.pr,
            kind,
            1,
            request.signal,
            props.linked,
          );
    try {
      const [commitsPage, reviewsPage, commentsPage] = await Promise.all([
        fetchKind("commits"),
        fetchKind("reviews"),
        fetchKind("comments"),
      ]);
      if (!valid()) return;
      commits.set(commitsPage.entries);
      reviews.set(reviewsPage.entries);
      comments.set(commentsPage.entries);
      props.onStatsChange?.({
        commentCount: commentsPage.entries.length + reviewsPage.entries.length,
        commitCount: commitsPage.entries.length,
        loading: false,
        error: false,
      });
    } catch (err) {
      if (!valid()) return;
      error.set(describeError(err));
      props.onStatsChange?.({
        commentCount: 0,
        commitCount: 0,
        loading: false,
        error: true,
      });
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
    commits.set([]);
    reviews.set([]);
    comments.set([]);
    untracked(() => void load());
  });

  const events = computed(() =>
    buildPullRequestTimelineEvents({
      commits: commits(),
      reviews: reviews(),
      comments: comments(),
      order: props.order(),
    }),
  );

  return (
    <Scroll
      class="flex-1 min-h-0"
      contentClass="px-4 pt-3 pb-16 gap-3"
      testID="pr-timeline-tab"
      onScroll={(ev) => props.onScrollTopChange?.(ev.offset.y)}
    >
      <If when={loading() && events().length === 0}>
        <View class="gap-2.5 py-2">
          <View class="flex-row items-center gap-2">
            <Spinner class="size-3.5 text-muted-foreground" />
            <Text class="text-xs text-muted-foreground">Loading timeline…</Text>
          </View>
          <Skeleton class="h-10 w-full rounded-lg" />
          <Skeleton class="h-14 w-full rounded-lg" />
          <Skeleton class="h-10 w-full rounded-lg" />
        </View>
      </If>

      <If when={error() !== null}>
        <UiErrorBanner message={error()} actionLabel="Retry" onAction={() => void load()} />
      </If>

      <If when={!loading() && error() === null && events().length === 0}>
        <Empty class="py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UiIcon name="gitCommit" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="No timeline activity yet" class="text-xs font-medium" />
            <EmptyDescription
              description="Commits, reviews, and comments on this pull request will appear here."
              class="text-xs"
            />
          </EmptyHeader>
        </Empty>
      </If>

      <If when={events().length > 0}>
        <View class="gap-2.5">
          <Each of={events()} key={(ev) => ev.id}>
            {(ev) => {
              const badge = () =>
                ev().kind === "review" ? reviewStateBadge(ev().reviewState) : null;
              const headline = () => ev().text.split("\n")[0]?.trim() ?? "";
              const commitSha = () => {
                const raw = ev().id.startsWith("commit:") ? ev().id.slice("commit:".length) : "";
                return raw.slice(0, 7);
              };
              const timeLabel = () => formatRelativeTime(ev().occurredAt);

              return (
                <If
                  when={ev().kind === "commit"}
                  else={
                    <View class="flex-row items-start gap-2.5">
                      <View class="mt-1 size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/40">
                        <UiIcon
                          name={ev().kind === "review" ? "checkCircle" : "messageSquare"}
                          class={`size-3 shrink-0 ${
                            ev().kind === "review" && badge()?.tone === "success"
                              ? "tint-emerald-600 dark:tint-emerald-400"
                              : ev().kind === "review" && badge()?.tone === "danger"
                                ? "tint-rose-600 dark:tint-rose-400"
                                : "tint-muted-foreground"
                          }`}
                        />
                      </View>
                      <Card class="min-w-0 flex-1 gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none">
                        <View class="flex-row flex-wrap items-center justify-between gap-2 bg-muted/25 px-3 py-1.5">
                          <View class="min-w-0 flex-row flex-wrap items-center gap-1.5">
                            <Text class="text-xs font-medium text-foreground">
                              {`@${ev().author}`}
                            </Text>
                            <If when={badge() !== null}>
                              <UiBadge label={badge()!.label} tone={badge()!.tone} />
                            </If>
                          </View>
                          <If when={timeLabel() !== ""}>
                            <Text class="text-[11px] text-muted-foreground">{timeLabel()}</Text>
                          </If>
                        </View>
                        <If when={ev().text.trim() !== ""}>
                          <CardContent class="px-3 py-2.5">
                            <TimelineMarkdown
                              markdown={ev().text}
                              streaming={false}
                              compact
                              defaultRepo={props.pr.repo}
                              onLinkPress={props.onLinkPress}
                            />
                          </CardContent>
                        </If>
                      </Card>
                    </View>
                  }
                >
                  <View class="flex-row items-center gap-2.5 py-0.5">
                    <View class="size-6 shrink-0 items-center justify-center rounded-full bg-muted/40">
                      <UiIcon name="gitCommit" class="size-3.5 shrink-0 tint-muted-foreground" />
                    </View>
                    <View class="min-w-0 flex-1 flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <Text class="shrink-0 text-xs font-medium text-foreground/85">
                          {ev().author}
                        </Text>
                        <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground select-text">
                          {headline() || "(no commit message)"}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <If when={commitSha() !== ""}>
                          <Badge
                            variant="outline"
                            label={commitSha()}
                            class="h-4 px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
                          />
                        </If>
                        <If when={timeLabel() !== ""}>
                          <Text class="text-[11px] text-muted-foreground">{timeLabel()}</Text>
                        </If>
                      </View>
                    </View>
                  </View>
                </If>
              );
            }}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}
