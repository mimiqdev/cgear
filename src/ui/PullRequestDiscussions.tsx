import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import type { PullRequestInfo, PullRequestReviewThread } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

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
      const page = await props.registry.fetchPullRequestDiscussions(env, id, props.pr, request.signal, after, thread);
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
    mutatingThreadId.set(row.id);
    mutationError.set(null);
    try {
      await props.registry.respondThreadPullRequest(env, id, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        reviewThreadId: row.id,
        resolved: !row.isResolved,
      });
      if (scope() !== targetKey) return;
      await reload();
    } catch (err) {
      if (scope() === targetKey) mutationError.set(describeError(err));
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
      await reload();
    } catch (err) {
      if (scope() === targetKey) mutationError.set(describeError(err));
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
    <Scroll class="flex-1 min-h-0 rounded-lg border border-border/60" contentClass="p-2 gap-2"
      testID="pr-discussions">
      <UiErrorBanner message={mutationError()} />
      <Each of={threads()} key={row => row.id}>
        {row => (
          <View class="gap-1.5 border-b border-border/50 p-2" testID={`pr-thread-${row().id}`}>
            <View class="flex-row items-start justify-between gap-2">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-xs font-mono text-foreground select-text">
                  {row().path + (row().line === null ? "" : `:${row().line}`)}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <UiBadge
                    label={row().isResolved ? "Resolved" : "Unresolved"}
                    tone={row().isResolved ? "success" : "warning"}
                  />
                  <Text class="text-xs text-muted-foreground">
                    {[row().side === "left" ? "Old" : "New",
                      row().isOutdated && "Outdated"].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              </View>
              <View class="shrink-0 flex-row items-center gap-1">
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Reply"
                  disabled={props.disabled === true || mutatingThreadId() !== null}
                  testID={`pr-thread-reply-toggle-${row().id}`}
                  onPress={() => {
                    if (replyingThreadId() === row().id) {
                      replyingThreadId.set(null);
                    } else {
                      replyingThreadId.set(row().id);
                      replyDraft.set("");
                    }
                  }}
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label={row().isResolved ? "Reopen" : "Resolve"}
                  busy={mutatingThreadId() === row().id && replyingThreadId() !== row().id}
                  disabled={props.disabled === true || mutatingThreadId() !== null}
                  testID={`pr-thread-resolve-${row().id}`}
                  onPress={() => void toggleResolved(row())}
                />
              </View>
            </View>
            <Each of={row().comments} key={item => item.id}>
              {item => (
                <View class="gap-1 py-1" testID={`pr-reply-${item().id}`}>
                  <Text class="text-xs text-muted-foreground">
                    {[item().author, item().occurredAt].filter(Boolean).join(" · ")}
                  </Text>
                  <Text class="text-sm text-foreground select-text">{item().text}</Text>
                  <If when={item().truncated}>
                    <Text class="text-xs text-muted-foreground">Truncated. Open the pull request for the full text.</Text>
                  </If>
                </View>
              )}
            </Each>
            <If when={!!row().nextCommentsCursor}>
              <UiButton size="xs" label="More replies" disabled={busy()} testID={`pr-replies-more-${row().id}`}
                onPress={() => void load(row().nextCommentsCursor!, row().id)} />
            </If>
            <If when={replyingThreadId() === row().id}>
              <View class="mt-1 gap-1.5 rounded-md border border-border/60 bg-muted/25 p-2">
                <Input
                  testID={`pr-thread-reply-input-${row().id}`}
                  value={replyDraft()}
                  onChange={({ value }) => replyDraft.set(value)}
                  placeholder="Write a reply…"
                  multiline
                  submitBehavior="newline"
                  disabled={mutatingThreadId() !== null}
                  class="w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                />
                <View class="flex-row items-center justify-end gap-1.5">
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="Cancel"
                    disabled={mutatingThreadId() !== null}
                    onPress={() => {
                      replyingThreadId.set(null);
                      replyDraft.set("");
                    }}
                  />
                  <UiButton
                    size="xs"
                    variant="primary"
                    label={mutatingThreadId() === row().id ? "Sending…" : "Send reply"}
                    busy={mutatingThreadId() === row().id}
                    disabled={replyDraft().trim() === "" || mutatingThreadId() !== null}
                    testID={`pr-thread-reply-submit-${row().id}`}
                    onPress={() => void submitReply(row())}
                  />
                </View>
              </View>
            </If>
          </View>
        )}
      </Each>
      <If when={busy()}><Text class="text-xs text-muted-foreground">Loading…</Text></If>
      <UiErrorBanner message={error()} />
      <If when={!busy() && !error() && !next() && threads().length === 0}>
        <Text class="text-xs text-muted-foreground">No review threads yet.</Text>
      </If>
      <If when={!busy() && (!!error() || !!next())}>
        <UiButton size="xs" label={error() ? "Retry" : "More threads"} testID="pr-threads-more"
          onPress={() => error() ? retry() : void load(next()!)} />
      </If>
    </Scroll>
  );
}
