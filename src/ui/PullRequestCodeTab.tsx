import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  DiffView,
  type DiffFile,
  type DiffLayout,
  type DiffViewRef,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Separator,
  Spinner,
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
import { UiBadge, UiErrorBanner, UiTooltip } from "./primitives";
import {
  buildCombinedPullRequestPatch,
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

function diffFileStatusFallback(status: DiffFile["status"]): PullRequestDiffFileStatus {
  switch (status) {
    case "added":
      return "added";
    case "deleted":
      return "removed";
    case "renamed":
      return "renamed";
    case "copied":
      return "copied";
    case "modified":
      return "modified";
  }
}

function fileDisplayPath(path: string, previousPath?: string | null): string {
  return previousPath && previousPath !== path ? `${previousPath} → ${path}` : path;
}

export function PullRequestCodeTab(props: PullRequestCodeTabProps) {
  const diff = signal<PullRequestDiffResponse | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const filterQuery = signal("");
  const splitView = signal(false);
  const collapsedPaths = signal<ReadonlySet<string>>(new Set());

  let diffViewRef: DiffViewRef | null = null;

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
    diffViewRef = null;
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
      collapsedPaths.set(new Set());
    }
    if (key !== previousScope) {
      previousScope = key;
      error.set(null);
    }
    untracked(() => void load());
  });

  const allFiles = computed(() => diff()?.files ?? []);
  const filteredFiles = computed(() => filterDiffFiles(allFiles(), filterQuery()));
  const filesByPath = computed(() => {
    const map = new Map<string, PullRequestDiffFile>();
    for (const file of filteredFiles()) {
      map.set(file.path, file);
    }
    return map;
  });
  const combinedPatch = computed(() => buildCombinedPullRequestPatch(filteredFiles()));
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
    const collapsed = collapsedPaths();
    return visible.every((file) => collapsed.has(file.path));
  });

  const toggleAllFiles = () => {
    const visible = filteredFiles();
    if (visible.length === 0) return;
    const shouldExpand = allCollapsed();
    const next = new Set(collapsedPaths());
    for (const file of visible) {
      if (shouldExpand) {
        next.delete(file.path);
        diffViewRef?.expandFile(file.path);
      } else {
        next.add(file.path);
        diffViewRef?.collapseFile(file.path);
      }
    }
    collapsedPaths.set(next);
  };

  const renderFileHeader = (diffFile: DiffFile) => {
    const meta = filesByPath().get(diffFile.path);
    const status = formatDiffFileStatus(
      meta?.status ?? diffFileStatusFallback(diffFile.status),
    );
    const additions = meta?.additions ?? diffFile.added;
    const deletions = meta?.deletions ?? diffFile.deleted;
    const omittedLabel =
      meta?.patchOmitted === true
        ? "Diff omitted"
        : meta && (!meta.patch || parseUnifiedPatch(meta.patch).length === 0)
          ? "No text changes"
          : diffFile.binary
            ? "Binary"
            : null;
    const displayPath = fileDisplayPath(
      diffFile.path,
      meta?.previousPath ?? diffFile.oldPath,
    );

    return (
      <BaseButton
        testID={`pr-code-file-toggle-${diffFile.path}`}
        accessibilityLabel={`${diffFile.collapsed ? "Expand" : "Collapse"} diff for ${diffFile.path}`}
        onPress={() => diffViewRef?.toggleFile(diffFile.path)}
        class="h-8 w-full flex-row items-center gap-2 border-y border-border/60 bg-muted/35 px-2.5 py-0 transition hover:bg-muted/55 active:opacity-80"
      >
        <UiIcon
          name={diffFile.collapsed ? "chevronRight" : "chevronDown"}
          class="size-3.5 shrink-0 tint-muted-foreground"
        />
        <UiBadge label={status.badge} tone={status.tone} mono />
        <Text
          testID={`pr-code-file-${diffFile.path}`}
          class="flex-1 min-w-0 truncate text-xs font-mono text-foreground select-text"
        >
          {displayPath}
        </Text>
        <If when={omittedLabel !== null}>
          <Badge
            variant="outline"
            label={omittedLabel!}
            class="h-4 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
          />
        </If>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={additions > 0 || deletions === 0}>
            <Text class="text-[11px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
              {`+${additions}`}
            </Text>
          </If>
          <If when={deletions > 0}>
            <Text class="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
              {`-${deletions}`}
            </Text>
          </If>
        </View>
      </BaseButton>
    );
  };

  return (
    <View class="flex-1 min-h-0 flex-col gap-2" testID="pr-code-tab">
      <View class="shrink-0 gap-2">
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
            <UiTooltip
              text={splitView() ? "Unified diff" : "Split diff"}
              side="bottom"
              align="end"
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
            />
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

      <If when={loading() && diff() === null}>
        <View class="flex-1 flex-row items-center justify-center gap-2 py-8">
          <Spinner class="size-4 text-muted-foreground" />
          <Text class="text-xs text-muted-foreground">Loading diff…</Text>
        </View>
      </If>

      <If when={!loading() && error() === null && diff() !== null && allFiles().length === 0}>
        <Empty class="flex-1 py-8">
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
        <Empty class="flex-1 py-8">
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

      {/* Single unified virtualized DiffView across all filtered files: zero nested vertical scrollbars */}
      <If when={filteredFiles().length > 0}>
        <View
          testID="pr-code-diff-surface"
          class="flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-background"
        >
          <DiffView
            ref={(ref) => {
              diffViewRef = ref;
            }}
            patch={combinedPatch()}
            layout={diffLayout()}
            inline="wordAlt"
            indicators="classic"
            softWrap={diffLayout() === "unified"}
            fontSize={11}
            lineHeight={DIFF_ROW_HEIGHT}
            renderFileHeader={renderFileHeader}
            onFileToggle={({ file }) => {
              const next = new Set(collapsedPaths());
              if (file.collapsed) next.add(file.path);
              else next.delete(file.path);
              collapsedPaths.set(next);
            }}
            class="flex-1 min-h-0 w-full"
          />
        </View>
      </If>
    </View>
  );
}
