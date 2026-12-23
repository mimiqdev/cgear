import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { PullRequestActivityEntry, PullRequestActivityKind, PullRequestInfo } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

export function PullRequestActivityList(props: {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  kind: PullRequestActivityKind;
  revision: number;
  waitForHead?: boolean;
}) {
  const rows = signal<PullRequestActivityEntry[]>([]);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const nextPage = signal<number | undefined>(undefined);
  const scope = computed(() => JSON.stringify([
    props.registry.activeEnvironmentId(), props.registry.activeThreadId(),
    props.pr.url, props.pr.number, props.pr.headBranch, props.kind, props.revision,
  ]));
  let current = "";
  let controller: AbortController | undefined;
  let retryPage = 1;
  cleanup(() => controller?.abort());

  async function load(page: number) {
    const env = props.registry.activeEnvironmentId();
    const thread = props.registry.activeThreadId();
    const { kind, pr } = props;
    const key = scope();
    controller?.abort();
    if (!env || !thread || !kind) return;
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    busy.set(true);
    error.set(null);
    retryPage = page;
    try {
      const result = await props.registry.fetchPullRequestActivity(env, thread, pr, kind, page, request.signal);
      if (!valid()) return;
      if (result.number !== pr.number || result.kind !== kind || result.headBranch !== pr.headBranch) {
        throw new Error("Pull request changed. Refresh the pull request.");
      }
      const merged = new Map((page === 1 ? [] : rows()).map((item) => [item.id, item]));
      for (const item of result.entries) merged.set(item.id, item);
      rows.set([...merged.values()]);
      nextPage.set(result.nextPage && result.nextPage > page ? result.nextPage : undefined);
    } catch (err) {
      if (valid()) error.set(describeError(err));
    } finally {
      if (valid()) busy.set(false);
    }
  }
  effect(() => {
    const key = scope();
    if (key !== current) {
      current = key;
      error.set(null);
      rows.set([]);
      nextPage.set(undefined);
    }
    // The host paginates the current head. Do not mix pages across a push.
    if (props.waitForHead) {
      controller?.abort();
      busy.set(false);
      return;
    }
    untracked(() => void load(1));
  });

  return (
    <Scroll class="flex-1 min-h-0 rounded-lg border border-border/60" contentClass="p-2 gap-2"
      testID="pr-activity">
      <Each of={rows()} key={(item) => item.id}>
        {(item) => (
          <View class="gap-1 border-b border-border/50 p-2" testID={`pr-activity-${item().id}`}>
            <Text class="text-xs text-muted-foreground">
              {[item().author, item().reviewState, props.kind === "commits" && item().id.slice(0, 8), item().occurredAt].filter(Boolean).join(" · ")}
            </Text>
            <If when={!!item().text}>
              <Text class="text-sm text-foreground select-text">{item().text}</Text>
            </If>
            <If when={item().truncated}>
              <Text class="text-xs text-muted-foreground">Truncated. Open the pull request for the full text.</Text>
            </If>
          </View>
        )}
      </Each>
      <If when={busy()}><Text class="text-xs text-muted-foreground">Loading…</Text></If>
      <UiErrorBanner message={error()} />
      <If when={!props.waitForHead && !busy() && !error() && rows().length === 0}>
        <Text class="text-xs text-muted-foreground">{`No ${props.kind} yet.`}</Text>
      </If>
      <If when={!props.waitForHead && !busy() && (error() !== null || nextPage() !== undefined)}>
        <UiButton size="xs" label={error() ? "Retry" : "Load more"} testID="pr-activity-more"
          onPress={() => void load(error() ? retryPage : nextPage()!)} />
      </If>
    </Scroll>
  );
}
