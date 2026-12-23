import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { PullRequestInfo, PullRequestReviewThread } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

function appendUnique<T extends { id: string }>(before: T[], after: T[]): T[] {
  const byId = new Map(before.map(item => [item.id, item]));
  for (const item of after) if (!byId.has(item.id)) byId.set(item.id, item);
  return [...byId.values()];
}

export function PullRequestDiscussions(props: {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
}) {
  const threads = signal<PullRequestReviewThread[]>([]);
  const next = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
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

  effect(() => {
    void scope();
    pending?.abort();
    pending = undefined;
    threads.set([]);
    next.set(null);
    error.set(null);
    busy.set(false);
    untracked(() => void load());
  });

  return (
    <Scroll class="flex-1 min-h-0 rounded-lg border border-border/60" contentClass="p-2 gap-2"
      testID="pr-discussions">
      <Each of={threads()} key={row => row.id}>
        {row => (
          <View class="gap-1 border-b border-border/50 p-2" testID={`pr-thread-${row().id}`}>
            <Text class="text-xs font-mono text-foreground select-text">
              {row().path + (row().line === null ? "" : `:${row().line}`)}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {[row().side === "left" ? "Old" : "New", row().isResolved ? "Resolved" : "Unresolved",
                row().isOutdated && "Outdated"].filter(Boolean).join(" · ")}
            </Text>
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
