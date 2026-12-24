import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { TextView } from "nsh/base";
import type { PullRequestActivityEntry, PullRequestActivityKind, PullRequestInfo } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { sanitizeHtmlDocument } from "./markdownExtensionsLogic";

function ArtifactBody(props: { entry: PullRequestActivityEntry }) {
  const source = signal(false);
  const kind = computed(() => props.entry.artifact?.artifactType);
  const html = computed(() => {
    if (kind() !== "embedded_html" || props.entry.truncated) return null;
    const text = props.entry.text;
    try {
      return sanitizeHtmlDocument(TextView.parseHtml(text), text);
    } catch {
      return null;
    }
  });
  const previewable = computed(() => !props.entry.truncated &&
    (kind() === "generic" || !!html()?.hasVisibleContent));
  return (
    <View class="gap-1">
      <If when={previewable()}>
        <UiButton size="xs" label={source() ? "Static preview" : "Show source"}
          testID={`pr-artifact-source-${props.entry.id}`} onPress={() => source.set(!source())} />
      </If>
      <If when={source() || !previewable()}>
        <Text class="text-sm text-foreground select-text">{props.entry.text}</Text>
      </If>
      <If when={!source() && previewable() && kind() === "generic"}>
        <TimelineMarkdown markdown={props.entry.text} streaming={false} onLinkPress={() => undefined} />
      </If>
      <If when={!source() && html()?.hasVisibleContent === true}>
        <TextView document={html()!.document} selectable onLinkPress={() => undefined}
          class="text-foreground" testID={`pr-artifact-preview-${props.entry.id}`} />
      </If>
    </View>
  );
}

export function PullRequestActivityList(props: {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  kind: PullRequestActivityKind;
  revision: number;
  waitForHead?: boolean;
}) {
  const expanded = signal<string | null>(null);
  const rows = signal<PullRequestActivityEntry[]>([]);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const nextPage = signal<number | undefined>(undefined);
  const scope = computed(() => JSON.stringify([
    props.registry.activeEnvironmentId(), props.registry.activeThreadId(),
    props.pr.url, props.pr.number, props.pr.headBranch, props.kind, props.revision,
    props.kind === "artifacts" ? props.pr.headSha : undefined,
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
      expanded.set(null);
      nextPage.set(undefined);
    }
    // The host paginates the current head. Do not mix pages across a push.
    if (props.waitForHead || (props.kind === "artifacts" && (!props.pr.headSha || props.pr.forge !== "github"))) {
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
            <If when={!!item().artifact}>
              <Text class="text-sm font-medium text-foreground">{item().artifact?.name}</Text>
              <Text class="text-xs text-muted-foreground">
                {[item().artifact?.artifactType, item().artifact?.commitSha?.slice(0, 7)].filter(Boolean).join(" · ")}
              </Text>
              <UiButton size="xs" label={expanded() === item().id ? "Collapse" : "Expand"}
                testID={`pr-artifact-toggle-${item().id}`}
                onPress={() => expanded.set(expanded() === item().id ? null : item().id)} />
            </If>
            <Text class="text-xs text-muted-foreground">
              {[item().author, item().reviewState, props.kind === "commits" && item().id.slice(0, 8), item().occurredAt].filter(Boolean).join(" · ")}
            </Text>
            <If when={!!item().artifact && expanded() === item().id}>
              <ArtifactBody entry={item()} />
            </If>
            <If when={!!item().text && !item().artifact}>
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
        <Text class="text-xs text-muted-foreground">{props.kind === "artifacts" ? "No artifacts for this revision" : `No ${props.kind} yet.`}</Text>
      </If>
      <If when={!props.waitForHead && !busy() && (error() !== null || nextPage() !== undefined)}>
        <UiButton size="xs" label={error() ? "Retry" : "Load more"} testID="pr-activity-more"
          onPress={() => void load(error() ? retryPage : nextPage()!)} />
      </If>
    </Scroll>
  );
}
