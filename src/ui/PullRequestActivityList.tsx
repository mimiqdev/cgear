import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { TextView } from "nsh/base";
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Item,
  ItemContent,
  ItemGroup,
  ItemTitle,
  Skeleton,
  Spinner,
} from "nsh-shadcn";
import type {
  ProjectId,
  PullRequestActivityEntry,
  PullRequestActivityKind,
  PullRequestInfo,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { sanitizeHtmlDocument } from "./markdownExtensionsLogic";
import { UiErrorBanner } from "./primitives";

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
    <View class="gap-1.5 pt-1">
      <If when={previewable()}>
        <View class="flex-row">
          <Button
            variant="outline"
            size="xs"
            label={source() ? "Static preview" : "Show source"}
            testID={`pr-artifact-source-${props.entry.id}`}
            class="h-6 px-2 text-xs"
            onPress={() => source.set(!source())}
          />
        </View>
      </If>
      <If when={source() || !previewable()}>
        <Text class="text-xs leading-relaxed text-foreground select-text">{props.entry.text}</Text>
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
  projectId?: ProjectId | null;
  waitForHead?: boolean;
  linked?: boolean;
}) {
  const expanded = signal<string | null>(null);
  const rows = signal<PullRequestActivityEntry[]>([]);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const nextPage = signal<number | undefined>(undefined);
  const scope = computed(() => JSON.stringify([
    props.registry.activeEnvironmentId(), props.projectId ?? null, props.registry.activeThreadId(),
    props.pr.url, props.pr.number, props.pr.headBranch, props.kind, props.revision,
    props.kind === "artifacts" ? props.pr.headSha : undefined,
  ]));
  let current = "";
  let controller: AbortController | undefined;
  let retryPage = 1;
  cleanup(() => controller?.abort());

  async function load(page: number) {
    const env = props.registry.activeEnvironmentId();
    const projectId = props.projectId ?? null;
    const thread = props.registry.activeThreadId();
    const { kind, pr } = props;
    const key = scope();
    controller?.abort();
    if (!env || (!projectId && !thread) || !kind) return;
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    busy.set(true);
    error.set(null);
    retryPage = page;
    try {
      const result = projectId
        ? await props.registry.fetchProjectPullRequestActivity(env, projectId, pr, kind, page, request.signal, props.linked)
        : await props.registry.fetchPullRequestActivity(env, thread!, pr, kind, page, request.signal, props.linked);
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

  const emptyIcon = () => {
    switch (props.kind) {
      case "commits":
        return "gitBranch" as const;
      case "artifacts":
        return "fileText" as const;
      case "comments":
      case "reviews":
        return "messageSquare" as const;
    }
  };

  return (
    <Scroll class="flex-1 min-h-0 rounded-lg border border-border/60 bg-background/40" contentClass="p-2 gap-1.5"
      testID="pr-activity">
      <If when={rows().length > 0}>
        <ItemGroup class="gap-1.5">
          <Each of={rows()} key={(item) => item.id}>
            {(item) => (
              <Item
                variant="outline"
                size="sm"
                testID={`pr-activity-${item().id}`}
                class="flex-col items-stretch gap-1 rounded-md border-border/50 bg-background/70 px-2.5 py-2"
              >
                <If when={!!item().artifact}>
                  <Collapsible
                    open={expanded() === item().id}
                    onOpenChange={({ open }) => expanded.set(open ? item().id : null)}
                    class="gap-1"
                  >
                    <View class="flex-row items-start justify-between gap-2">
                      <ItemContent class="min-w-0 flex-1 gap-1">
                        <ItemTitle
                          title={item().artifact?.name ?? ""}
                          class="text-xs font-medium text-foreground"
                        />
                        <View class="flex-row flex-wrap items-center gap-1">
                          <If when={Boolean(item().artifact?.artifactType)}>
                            <Badge
                              variant="secondary"
                              label={item().artifact?.artifactType ?? ""}
                              class="px-1.5 py-0 text-[10px] font-medium leading-tight"
                            />
                          </If>
                          <If when={Boolean(item().artifact?.commitSha)}>
                            <Badge
                              variant="outline"
                              label={item().artifact?.commitSha?.slice(0, 7) ?? ""}
                              class="px-1.5 py-0 font-mono text-[10px] leading-tight text-muted-foreground"
                            />
                          </If>
                        </View>
                      </ItemContent>
                      <CollapsibleTrigger
                        variant="outline"
                        size="xs"
                        label={expanded() === item().id ? "Collapse" : "Expand"}
                        testID={`pr-artifact-toggle-${item().id}`}
                        class="h-6 shrink-0 px-2 text-xs"
                      />
                    </View>
                    <Text class="text-[11px] text-muted-foreground">
                      {[item().author, item().reviewState, item().occurredAt].filter(Boolean).join(" · ")}
                    </Text>
                    <CollapsibleContent>
                      <ArtifactBody entry={item()} />
                    </CollapsibleContent>
                  </Collapsible>
                </If>
                <If when={!item().artifact}>
                  <ItemContent class="gap-1">
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <If when={Boolean(item().author)}>
                        <Text class="text-xs font-medium text-foreground/90">{item().author}</Text>
                      </If>
                      <If when={props.kind === "commits"}>
                        <Badge
                          variant="outline"
                          label={item().id.slice(0, 8)}
                          class="px-1.5 py-0 font-mono text-[10px] leading-tight text-muted-foreground"
                        />
                      </If>
                      <If when={Boolean(item().reviewState)}>
                        <Badge
                          variant="secondary"
                          label={item().reviewState ?? ""}
                          class="px-1.5 py-0 text-[10px] font-medium leading-tight"
                        />
                      </If>
                      <If when={Boolean(item().occurredAt)}>
                        <Text class="text-[11px] text-muted-foreground">{item().occurredAt}</Text>
                      </If>
                    </View>
                    <If when={!!item().text}>
                      <Text class="text-xs leading-relaxed text-foreground select-text">{item().text}</Text>
                    </If>
                  </ItemContent>
                </If>
                <If when={item().truncated}>
                  <Text class="text-[11px] text-muted-foreground">Truncated. Open the pull request for the full text.</Text>
                </If>
              </Item>
            )}
          </Each>
        </ItemGroup>
      </If>
      <If when={busy()}>
        <View class="gap-2 p-2">
          <View class="flex-row items-center gap-1.5">
            <Spinner class="size-3.5 text-muted-foreground" accessibilityLabel="Loading activity" />
            <Text class="text-xs text-muted-foreground">Loading…</Text>
          </View>
          <If when={rows().length === 0}>
            <View class="gap-1.5">
              <Skeleton class="h-9 w-full rounded-md" />
              <Skeleton class="h-9 w-4/5 rounded-md" />
            </View>
          </If>
        </View>
      </If>
      <UiErrorBanner message={error()} />
      <If when={!props.waitForHead && !busy() && !error() && rows().length === 0}>
        <Empty class="gap-1.5 border-0 py-6">
          <EmptyHeader class="gap-1.5">
            <EmptyMedia variant="icon" class="size-8 rounded-md">
              <UiIcon name={emptyIcon()} class="size-4 shrink-0 text-foreground" />
            </EmptyMedia>
            <EmptyTitle
              title={props.kind === "artifacts" ? "No artifacts" : `No ${props.kind}`}
              class="text-xs font-medium"
            />
            <EmptyDescription
              description={props.kind === "artifacts" ? "No artifacts for this revision" : `No ${props.kind} yet.`}
              class="text-xs"
            />
          </EmptyHeader>
        </Empty>
      </If>
      <If when={!props.waitForHead && !busy() && (error() !== null || nextPage() !== undefined)}>
        <View class="flex-row justify-center pt-0.5">
          <Button
            variant="outline"
            size="xs"
            label={error() ? "Retry" : "Load more"}
            testID="pr-activity-more"
            class="h-6 px-2.5 text-xs"
            onPress={() => void load(error() ? retryPage : nextPage()!)}
          />
        </View>
      </If>
    </Scroll>
  );
}
