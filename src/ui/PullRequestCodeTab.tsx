import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { DiffView, type DiffLayout } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type {
  PullRequestDiffFile,
  PullRequestDiffFileStatus,
  PullRequestDiffResponse,
  PullRequestInfo,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiBadge, UiErrorBanner } from "./primitives";
import {
  filterDiffFiles,
  formatDiffFileStatus,
  parseUnifiedPatch,
} from "./pullRequestDiff";

export interface PullRequestCodeTabProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
}

const DIFF_ROW_HEIGHT = 20;
const DIFF_MAX_CARD_HEIGHT = 560;
const DIFF_MIN_CARD_HEIGHT = 40;

function diffFileKey(file: PullRequestDiffFile): string {
  return file.previousPath ? `${file.previousPath}->${file.path}` : file.path;
}

function fileStatusBadge(status: PullRequestDiffFileStatus) {
  return formatDiffFileStatus(status);
}

function fileDisplayPath(file: PullRequestDiffFile): string {
  return file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
}

function normalizeSingleFilePatch(file: PullRequestDiffFile): string {
  const raw = file.patch ?? "";
  if (raw.startsWith("diff --git ") || raw.startsWith("--- ")) {
    return raw;
  }
  const oldHeader =
    file.status === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`;
  const newHeader = file.status === "removed" ? "/dev/null" : `b/${file.path}`;
  return `--- ${oldHeader}\n+++ ${newHeader}\n${raw}`;
}

function estimatePatchCardHeight(patch: string): number {
  const hunks = parseUnifiedPatch(patch);
  if (hunks.length === 0) return DIFF_MIN_CARD_HEIGHT;
  let rows = 0;
  for (const hunk of hunks) {
    rows += 1 + hunk.lines.length;
  }
  return Math.max(DIFF_MIN_CARD_HEIGHT, Math.min(DIFF_MAX_CARD_HEIGHT, rows * DIFF_ROW_HEIGHT + 8));
}

interface PullRequestDiffFileCardProps {
  file: () => PullRequestDiffFile;
  collapsed: () => boolean;
  layout: () => DiffLayout;
  onToggle: () => void;
}

function PullRequestDiffFileCard(props: PullRequestDiffFileCardProps) {
  const statusMeta = computed(() => fileStatusBadge(props.file().status));
  const hasPatch = computed(() => {
    const file = props.file();
    return file.patchOmitted !== true && Boolean(file.patch);
  });
  const hasHunks = computed(() => {
    const file = props.file();
    if (!hasPatch() || !file.patch) return false;
    return parseUnifiedPatch(file.patch).length > 0;
  });
  const normalizedPatch = computed(() => normalizeSingleFilePatch(props.file()));
  const cardDiffHeight = computed(() => {
    const file = props.file();
    if (!file.patch) return DIFF_MIN_CARD_HEIGHT;
    return estimatePatchCardHeight(file.patch);
  });

  return (
    <Card
      class="gap-0 overflow-hidden rounded-lg border border-border/60 bg-background py-0 shadow-none"
      testID={`pr-code-file-${props.file().path}`}
    >
      <Collapsible
        open={!props.collapsed()}
        onOpenChange={() => props.onToggle()}
      >
        <CollapsibleTrigger
          accessibilityLabel={`${props.collapsed() ? "Expand" : "Collapse"} diff for ${props.file().path}`}
          testID={`pr-code-file-toggle-${props.file().path}`}
          class="h-8 w-full flex-row items-center gap-2 bg-muted/25 px-2.5 py-0 transition hover:bg-muted/45 active:opacity-80"
        >
          <UiIcon
            name={props.collapsed() ? "chevronRight" : "chevronDown"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <UiBadge label={statusMeta().badge} tone={statusMeta().tone} mono />
          <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground select-text">
            {fileDisplayPath(props.file())}
          </Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={props.file().additions > 0 || props.file().deletions === 0}>
              <Text class="text-[11px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                {`+${props.file().additions}`}
              </Text>
            </If>
            <If when={props.file().deletions > 0}>
              <Text class="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
                {`-${props.file().deletions}`}
              </Text>
            </If>
          </View>
        </CollapsibleTrigger>

        <CollapsibleContent contentClass="border-t border-border/50">
          <If when={!hasPatch()}>
            <View class="px-3 py-2.5">
              <Text class="text-xs text-muted-foreground">
                Diff omitted for this file (binary or too large). Open on host to view.
              </Text>
            </View>
          </If>

          <If when={hasPatch() && !hasHunks()}>
            <View class="px-3 py-2.5">
              <Text class="text-xs text-muted-foreground">
                No textual changes in this file.
              </Text>
            </View>
          </If>

          <If when={hasPatch() && hasHunks()}>
            <View style={{ height: cardDiffHeight() }} class="w-full min-h-0">
              <DiffView
                patch={normalizedPatch()}
                language={props.file().path}
                layout={props.layout()}
                inline="wordAlt"
                indicators="classic"
                softWrap={props.layout() === "unified"}
                fontSize={11}
                lineHeight={DIFF_ROW_HEIGHT}
                class="flex-1 min-h-0 w-full"
              />
            </View>
          </If>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}

export function PullRequestCodeTab(props: PullRequestCodeTabProps) {
  const diff = signal<PullRequestDiffResponse | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const filterQuery = signal("");
  const splitView = signal(false);
  const collapsedKeys = signal<ReadonlySet<string>>(new Set());

  const prIdentity = computed(
    () =>
      `${props.pr.forge}:${props.pr.repo}:${props.pr.number}:${props.pr.headSha ?? ""}`,
  );
  const scope = computed(() =>
    JSON.stringify([
      props.registry.activeEnvironmentId(),
      props.registry.activeThreadId(),
      prIdentity(),
      props.revision,
    ]),
  );

  let previousIdentity = "";
  let previousScope = "";
  let controller: AbortController | undefined;

  cleanup(() => {
    controller?.abort();
    controller = undefined;
  });

  const load = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const key = scope();
    controller?.abort();
    controller = undefined;
    if (envId === null || threadId === null) {
      loading.set(false);
      return;
    }
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    loading.set(true);
    error.set(null);
    try {
      const response = await props.registry.fetchPullRequestDiff(
        envId,
        threadId,
        props.pr,
        request.signal,
      );
      if (!valid()) return;
      diff.set(response);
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
    const identity = prIdentity();
    const key = scope();
    if (identity !== previousIdentity) {
      previousIdentity = identity;
      diff.set(null);
      filterQuery.set("");
      collapsedKeys.set(new Set());
    }
    if (key !== previousScope) {
      previousScope = key;
      error.set(null);
    }
    untracked(() => void load());
  });

  const allFiles = computed(() => diff()?.files ?? []);
  const filteredFiles = computed(() => filterDiffFiles(allFiles(), filterQuery()));
  const totalAdditions = computed(() => diff()?.totalAdditions ?? 0);
  const totalDeletions = computed(() => diff()?.totalDeletions ?? 0);
  const diffLayout = computed<DiffLayout>(() => (splitView() ? "split" : "unified"));
  const fileCountLabel = computed(() => {
    const count = allFiles().length;
    return `${count} ${count === 1 ? "file" : "files"}`;
  });

  const allCollapsed = computed(() => {
    const visible = filteredFiles();
    if (visible.length === 0) return false;
    const collapsed = collapsedKeys();
    return visible.every((file) => collapsed.has(diffFileKey(file)));
  });

  const toggleFile = (file: PullRequestDiffFile) => {
    const key = diffFileKey(file);
    const next = new Set(collapsedKeys());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    collapsedKeys.set(next);
  };

  const toggleAllFiles = () => {
    const visible = filteredFiles();
    if (visible.length === 0) return;
    const next = new Set(collapsedKeys());
    if (allCollapsed()) {
      for (const file of visible) next.delete(diffFileKey(file));
    } else {
      for (const file of visible) next.add(diffFileKey(file));
    }
    collapsedKeys.set(next);
  };

  return (
    <View class="flex-1 min-h-0 flex-col gap-2" testID="pr-code-tab">
      <View class="shrink-0 gap-2 pb-2">
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <Badge
              variant="secondary"
              label={diff() === null ? "Changed files" : fileCountLabel()}
              class="h-5 px-1.5 text-[11px] font-medium tabular-nums"
            />
            <If when={diff() !== null}>
              <View class="flex-row items-center gap-1.5">
                <Text class="text-[11px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                  {`+${totalAdditions()}`}
                </Text>
                <Text class="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
                  {`-${totalDeletions()}`}
                </Text>
              </View>
            </If>
          </View>
          <View class="flex-row items-center gap-1">
            <Tooltip
              trigger={
                <UiIconButton
                  icon="columns"
                  size="xs"
                  active={splitView()}
                  accessibilityLabel={
                    splitView() ? "Switch to unified diff view" : "Switch to split diff view"
                  }
                  onPress={() => splitView.update((value) => !value)}
                />
              }
            >
              <TooltipContent text={splitView() ? "Unified diff" : "Split diff"} />
            </Tooltip>
            <Button
              size="xs"
              variant="ghost"
              label={allCollapsed() ? "Expand all" : "Collapse all"}
              disabled={filteredFiles().length === 0}
              testID="pr-code-toggle-all"
              onPress={toggleAllFiles}
              class="h-6 px-2 text-xs"
            />
          </View>
        </View>

        <Input
          testID="pr-code-filter"
          value={filterQuery()}
          onChange={({ value }) => filterQuery.set(value)}
          placeholder="Filter files…"
          accessibilityLabel="Filter changed files"
          class="h-7 w-full text-xs"
        />

        <If when={diff()?.truncated === true}>
          <Alert
            variant="default"
            icon="triangle-alert"
            class="border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5"
          >
            <AlertDescription
              description="Diff truncated at 100 changed files. Open on host to view the remaining files."
              class="text-xs text-amber-800 dark:text-amber-300"
            />
          </Alert>
        </If>
      </View>

      <Separator />

      <If when={error() !== null}>
        <View class="shrink-0 gap-2">
          <UiErrorBanner
            message={error()}
            actionLabel="Retry"
            onAction={() => void load()}
          />
        </View>
      </If>

      <Scroll class="flex-1 min-h-0" contentClass="gap-2 pb-4">
        <If when={loading() && diff() === null}>
          <View class="flex-row items-center justify-center gap-2 py-8">
            <Spinner class="size-4 text-muted-foreground" />
            <Text class="text-xs text-muted-foreground">Loading diff…</Text>
          </View>
        </If>

        <If when={!loading() && error() === null && diff() !== null && allFiles().length === 0}>
          <Empty class="py-8">
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="file-code" />
              <EmptyTitle title="No changed files" class="text-xs font-medium" />
              <EmptyDescription
                description="No changed files in this pull request."
                class="text-xs"
              />
            </EmptyHeader>
          </Empty>
        </If>

        <If when={allFiles().length > 0 && filteredFiles().length === 0}>
          <Empty class="py-8">
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="search" />
              <EmptyTitle title="No matching files" class="text-xs font-medium" />
              <EmptyDescription
                description="No files match your filter."
                class="text-xs"
              />
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="xs"
                variant="outline"
                label="Clear filter"
                onPress={() => filterQuery.set("")}
                class="h-6 px-2 text-xs"
              />
            </EmptyContent>
          </Empty>
        </If>

        <Each of={filteredFiles()} key={(file) => diffFileKey(file)}>
          {(file) => (
            <PullRequestDiffFileCard
              file={file}
              collapsed={() => collapsedKeys().has(diffFileKey(file()))}
              layout={diffLayout}
              onToggle={() => toggleFile(file())}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}
