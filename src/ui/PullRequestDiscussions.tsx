import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Skeleton,
  Spinner,
  Textarea,
  toast,
} from "nsh-shadcn";
import type { PullRequestInfo, PullRequestReviewThread } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { UiErrorBanner } from "./primitives";
import { UiIcon } from "./icons";

function appendUnique<T extends { id: string }>(before: T[], after: T[]): T[] {
  const byId = new Map(before.map(item => [item.id, item]));
  for (const item of after) if (!byId.has(item.id)) byId.set(item.id, item);
  return [...byId.values()];
}

export function PullRequestDiscussions(props: {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
  disabled?: boolean;
  linked?: boolean;
}) {
  const threads = signal<PullRequestReviewThread[]>([]);
  const next = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const mutationError = signal<string | null>(null);
  const replyingThreadId = signal<string | null>(null);
  const replyDraft = signal("");
  const mutatingThreadId = signal<string | null>(null);
  const scope = computed(() => JSON.stringify([
    props.registry.activeEnvironmentId(), props.registry.activeThreadId(),
    props.pr.number, props.pr.url, props.pr.headBranch, props.revision,
  ]));
  let pending: AbortController | undefined;
  let retry: () => void;
  cleanup(() => pending?.abort());

  async function load(after?: string, thread?: string) {
    const key = scope();
    const env = props.registry.activeEnvironmentId();
    const id = props.registry.activeThreadId();
    if (!env || !id || pending) return;
    const request = new AbortController();
    pending = request;
    const valid = () => !request.signal.aborted && scope() === key;
    busy.set(true);
    error.set(null);
    try {
      const page = await props.registry.fetchPullRequestDiscussions(env, id, props.pr, request.signal, after, thread, props.linked);
      if (!valid()) return;
      if (page.kind === "threads" && !thread) {
        threads.set(appendUnique(threads(), page.threads));
        next.set(page.nextCursor);
      } else if (page.kind === "replies" && page.reviewThreadId === thread) {
        threads.set(threads().map(row => row.id !== thread ? row : {
          ...row, comments: appendUnique(row.comments, page.comments), nextCommentsCursor: page.nextCursor,
        }));
      } else {
        throw new Error("Review thread changed. Refresh the pull request.");
      }
    } catch (err) {
      if (!valid()) return;
      retry = () => void load(after, thread);
      error.set(describeError(err));
    } finally {
      if (pending === request) {
        pending = undefined;
        busy.set(false);
      }
    }
  }

  const reload = async () => {
    pending?.abort();
    pending = undefined;
    threads.set([]);
    next.set(null);
    await load();
  };

  const toggleResolved = async (row: PullRequestReviewThread) => {
    const env = props.registry.activeEnvironmentId();
    const id = props.registry.activeThreadId();
    if (!env || !id || props.disabled || mutatingThreadId() !== null) return;
    const targetKey = scope();
    const nextResolved = !row.isResolved;
    mutatingThreadId.set(row.id);
    mutationError.set(null);
    try {
      await props.registry.respondThreadPullRequest(env, id, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        reviewThreadId: row.id,
        resolved: nextResolved,
      });
      if (scope() !== targetKey) return;
      toast.success(nextResolved ? "Thread resolved." : "Thread reopened.");
      await reload();
    } catch (err) {
      if (scope() === targetKey) {
        const message = describeError(err);
        mutationError.set(message);
        toast.error(message);
      }
    } finally {
      if (mutatingThreadId() === row.id) mutatingThreadId.set(null);
    }
  };

  const submitReply = async (row: PullRequestReviewThread) => {
    const env = props.registry.activeEnvironmentId();
    const id = props.registry.activeThreadId();
    const body = replyDraft().trim();
    if (!env || !id || !body || props.disabled || mutatingThreadId() !== null) return;
    const targetKey = scope();
    mutatingThreadId.set(row.id);
    mutationError.set(null);
    try {
      await props.registry.respondThreadPullRequest(env, id, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        reviewThreadId: row.id,
        body,
      });
      if (scope() !== targetKey) return;
      replyDraft.set("");
      replyingThreadId.set(null);
      toast.success("Reply posted.");
      await reload();
    } catch (err) {
      if (scope() === targetKey) {
        const message = describeError(err);
        mutationError.set(message);
        toast.error(message);
      }
    } finally {
      if (mutatingThreadId() === row.id) mutatingThreadId.set(null);
    }
  };

  effect(() => {
    void scope();
    pending?.abort();
    pending = undefined;
    threads.set([]);
    next.set(null);
    error.set(null);
    mutationError.set(null);
    replyingThreadId.set(null);
    replyDraft.set("");
    mutatingThreadId.set(null);
    busy.set(false);
    untracked(() => void load());
  });

  return (
    <Scroll class="flex-1 min-h-0 rounded-lg border border-border/60 bg-background/40" contentClass="p-2 gap-2"
      testID="pr-discussions">
      <UiErrorBanner message={mutationError()} />
      <Each of={threads()} key={row => row.id}>
        {row => (
          <Card
            testID={`pr-thread-${row().id}`}
            class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background/75 py-0 shadow-none"
          >
            <CardHeader class="flex-row items-start justify-between gap-2 border-b border-border/50 bg-muted/20 px-2.5 py-2">
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-xs font-mono font-medium text-foreground select-text">
                  {row().path + (row().line === null ? "" : `:${row().line}`)}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    label={row().isResolved ? "Resolved" : "Unresolved"}
                    class="rounded-full px-1.5 py-0 text-[10px] font-medium leading-tight"
                    classList={{
                      "border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300":
                        row().isResolved,
                      "border-amber-500/30 bg-amber-500/12 text-amber-800 dark:border-amber-400/30 dark:text-amber-300":
                        !row().isResolved,
                    }}
                  />
                  <Text class="text-[11px] text-muted-foreground">
                    {[row().side === "left" ? "Old" : "New",
                      row().isOutdated && "Outdated"].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              </View>
              <View class="shrink-0 flex-row items-center gap-0.5">
                <Button
                  size="xs"
                  variant="ghost"
                  label="Reply"
                  disabled={props.disabled === true || mutatingThreadId() !== null}
                  testID={`pr-thread-reply-toggle-${row().id}`}
                  class="h-6 px-2 text-xs"
                  onPress={() => {
                    if (replyingThreadId() === row().id) {
                      replyingThreadId.set(null);
                    } else {
                      replyingThreadId.set(row().id);
                      replyDraft.set("");
                    }
                  }}
                />
                <Button
                  size="xs"
                  variant="ghost"
                  label={row().isResolved ? "Reopen" : "Resolve"}
                  disabled={props.disabled === true || mutatingThreadId() !== null}
                  testID={`pr-thread-resolve-${row().id}`}
                  class="h-6 px-2 text-xs"
                  onPress={() => void toggleResolved(row())}
                >
                  <If when={mutatingThreadId() === row().id && replyingThreadId() !== row().id}>
                    <Spinner class="size-3" accessibilityLabel="Updating thread" />
                  </If>
                </Button>
              </View>
            </CardHeader>
            <CardContent class="gap-1.5 px-2.5 py-2">
              <Each of={row().comments} key={item => item.id}>
                {(item, idx) => (
                  <View class="gap-1">
                    <If when={idx() > 0}>
                      <Separator class="my-0.5 bg-border/50" />
                    </If>
                    <View class="gap-0.5 py-0.5" testID={`pr-reply-${item().id}`}>
                      <Text class="text-[11px] text-muted-foreground">
                        {[item().author, item().occurredAt].filter(Boolean).join(" · ")}
                      </Text>
                      <Text class="text-xs leading-relaxed text-foreground select-text">{item().text}</Text>
                      <If when={item().truncated}>
                        <Text class="text-[11px] text-muted-foreground">Truncated. Open the pull request for the full text.</Text>
                      </If>
                    </View>
                  </View>
                )}
              </Each>
              <If when={!!row().nextCommentsCursor}>
                <View class="flex-row pt-0.5">
                  <Button
                    size="xs"
                    variant="outline"
                    label="More replies"
                    disabled={busy()}
                    testID={`pr-replies-more-${row().id}`}
                    class="h-6 px-2 text-xs"
                    onPress={() => void load(row().nextCommentsCursor!, row().id)}
                  />
                </View>
              </If>
              <If when={replyingThreadId() === row().id}>
                <View class="mt-1 gap-1.5 rounded-md border border-border/60 bg-muted/25 p-2">
                  <Textarea
                    testID={`pr-thread-reply-input-${row().id}`}
                    value={replyDraft()}
                    onChange={({ value }) => replyDraft.set(value)}
                    placeholder="Write a reply…"
                    disabled={mutatingThreadId() !== null}
                    class="min-h-14 w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
                  />
                  <View class="flex-row items-center justify-end gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Cancel"
                      disabled={mutatingThreadId() !== null}
                      class="h-6 px-2 text-xs"
                      onPress={() => {
                        replyingThreadId.set(null);
                        replyDraft.set("");
                      }}
                    />
                    <Button
                      size="xs"
                      variant="default"
                      label={mutatingThreadId() === row().id ? "Sending…" : "Send reply"}
                      disabled={replyDraft().trim() === "" || mutatingThreadId() !== null}
                      testID={`pr-thread-reply-submit-${row().id}`}
                      class="h-6 px-2.5 text-xs"
                      onPress={() => void submitReply(row())}
                    >
                      <If when={mutatingThreadId() === row().id}>
                        <Spinner class="size-3" accessibilityLabel="Sending reply" />
                      </If>
                    </Button>
                  </View>
                </View>
              </If>
            </CardContent>
          </Card>
        )}
      </Each>
      <If when={busy()}>
        <View class="gap-2 p-2">
          <View class="flex-row items-center gap-1.5">
            <Spinner class="size-3.5 text-muted-foreground" accessibilityLabel="Loading threads" />
            <Text class="text-xs text-muted-foreground">Loading…</Text>
          </View>
          <If when={threads().length === 0}>
            <View class="gap-1.5">
              <Skeleton class="h-14 w-full rounded-lg" />
              <Skeleton class="h-14 w-full rounded-lg" />
            </View>
          </If>
        </View>
      </If>
      <UiErrorBanner message={error()} />
      <If when={!busy() && !error() && !next() && threads().length === 0}>
        <Empty class="gap-1.5 border-0 py-6">
          <EmptyHeader class="gap-1.5">
            <EmptyMedia variant="icon" class="size-8 rounded-md"><UiIcon name="messageSquare" class="size-4 shrink-0 text-foreground" /></EmptyMedia>
            <EmptyTitle title="No review threads" class="text-xs font-medium" />
            <EmptyDescription description="No review threads yet." class="text-xs" />
          </EmptyHeader>
        </Empty>
      </If>
      <If when={!busy() && (!!error() || !!next())}>
        <View class="flex-row justify-center pt-0.5">
          <Button
            size="xs"
            variant="outline"
            label={error() ? "Retry" : "More threads"}
            testID="pr-threads-more"
            class="h-6 px-2.5 text-xs"
            onPress={() => error() ? retry() : void load(next()!)}
          />
        </View>
      </If>
    </Scroll>
  );
}
