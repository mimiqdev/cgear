// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestCodeTab.tsx & DiffFileTree.tsx)
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  DiffView,
  ResizablePanel,
  ResizablePanelGroup,
  Tree,
  type DiffFile,
  type DiffLayout,
  type DiffViewRef,
  type TreeEntry,
  type TreeItem,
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
  buildPrDiffTree,
  filterDiffFiles,
  formatDiffFileStatus,
  parseUnifiedPatch,
  type PrDiffTreeNode,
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

function toNshTreeItems(nodes: readonly PrDiffTreeNode[]): TreeItem[] {
  return nodes.map((node) => ({
    id: node.id,
    label: node.label,
    ...(node.children && node.children.length > 0
      ? { children: toNshTreeItems(node.children) }
      : {}),
  }));
}

export function PullRequestCodeTab(props: PullRequestCodeTabProps) {
  const diff = signal<PullRequestDiffResponse | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const filterQuery = signal("");
  const splitView = signal(false);
  const wordWrapOverride = signal<boolean | null>(null);
  const collapsedPaths = signal<ReadonlySet<string>>(new Set());
  const fileTreeOpen = signal(false);
  const collapsedTreeDirs = signal<ReadonlySet<string>>(new Set());
  const selectedTreeId = signal<string | null>(null);
  const diffPaneSize = signal(660);
  const treePaneSize = signal(220);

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
      collapsedTreeDirs.set(new Set());
      selectedTreeId.set(null);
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
  const builtTree = computed(() => buildPrDiffTree(filteredFiles()));
  const treeItems = computed(() => toNshTreeItems(builtTree().items));
  const expandedTreeDirList = computed(() => {
    const collapsed = collapsedTreeDirs();
    return builtTree().dirIds.filter((id) => !collapsed.has(id));
  });
  const allTreeDirsCollapsed = computed(() => {
    const dirs = builtTree().dirIds;
    if (dirs.length === 0) return false;
    const collapsed = collapsedTreeDirs();
    return dirs.every((id) => collapsed.has(id));
  });

  const totalAdditions = computed(() => diff()?.totalAdditions ?? 0);
  const totalDeletions = computed(() => diff()?.totalDeletions ?? 0);
  const diffLayout = computed<DiffLayout>(() => (splitView() ? "split" : "unified"));
  const effectiveWordWrap = computed(() => {
    const override = wordWrapOverride();
    return override !== null ? override : !splitView();
  });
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

  const toggleAllTreeDirs = () => {
    const dirs = builtTree().dirIds;
    if (dirs.length === 0) return;
    if (allTreeDirsCollapsed()) {
      collapsedTreeDirs.set(new Set());
    } else {
      collapsedTreeDirs.set(new Set(dirs));
    }
  };

  const handleTreeExpandedChange = (expanded: string[]) => {
    const expandedSet = new Set(expanded);
    const nextCollapsed = new Set<string>();
    for (const id of builtTree().dirIds) {
      if (!expandedSet.has(id)) nextCollapsed.add(id);
    }
    collapsedTreeDirs.set(nextCollapsed);
  };

  const jumpToFile = (filePath: string) => {
    selectedTreeId.set(`file:${filePath}`);
    if (collapsedPaths().has(filePath)) {
      const next = new Set(collapsedPaths());
      next.delete(filePath);
      collapsedPaths.set(next);
      diffViewRef?.expandFile(filePath);
    }
    diffViewRef?.scrollToFile(filePath);
  };

  const handleTreeActivate = (id: string) => {
    if (id.startsWith("file:")) {
      jumpToFile(id.slice("file:".length));
      return;
    }
    if (id.startsWith("dir:")) {
      const next = new Set(collapsedTreeDirs());
      if (next.has(id)) next.delete(id);
      else next.add(id);
      collapsedTreeDirs.set(next);
    }
  };

  const renderTreeItem = (entry: TreeEntry) => {
    const isFile = entry.id.startsWith("file:");
    const filePath = isFile ? entry.id.slice("file:".length) : null;
    const fileMeta = filePath !== null ? filesByPath().get(filePath) : undefined;
    const status = fileMeta ? formatDiffFileStatus(fileMeta.status) : null;
    const isDirCollapsed = !isFile && collapsedTreeDirs().has(entry.id);
    const indentPx = entry.depth * 12;

    return (
      <View
        testID={filePath !== null ? `pr-code-tree-file-${filePath}` : undefined}
        style={{ paddingLeft: 6 + indentPx }}
        class="h-7 w-full flex-row items-center gap-1.5 pr-2"
      >
        <If
          when={isFile}
          else={
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <UiIcon
                name={isDirCollapsed ? "chevronRight" : "chevronDown"}
                class="size-3 shrink-0 tint-muted-foreground/70"
              />
              <UiIcon
                name={isDirCollapsed ? "folder" : "folderOpen"}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
              <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {entry.label}
              </Text>
            </View>
          }
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <If when={status !== null}>
              <UiBadge label={status!.badge} tone={status!.tone} mono />
            </If>
            <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
              {entry.label}
            </Text>
            <If when={fileMeta !== undefined}>
              <View class="shrink-0 flex-row items-center gap-1">
                <If when={fileMeta!.additions > 0}>
                  <Text class="font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400">
                    {`+${fileMeta!.additions}`}
                  </Text>
                </If>
                <If when={fileMeta!.deletions > 0}>
                  <Text class="font-mono text-[10px] tabular-nums text-rose-600 dark:text-rose-400">
                    {`-${fileMeta!.deletions}`}
                  </Text>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>
    );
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
        onPress={() => {
          selectedTreeId.set(`file:${diffFile.path}`);
          diffViewRef?.toggleFile(diffFile.path);
        }}
        class="h-8 w-full flex-row items-center gap-2 border-y border-border/60 bg-muted/35 px-3 py-0 transition hover:bg-muted/55 active:opacity-80"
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
    <View class="flex-1 min-h-0 flex-col bg-background" testID="pr-code-tab">
      {/* T3 single-row Code toolbar */}
      <View class="h-9 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-3">
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class="shrink-0 text-xs text-muted-foreground tabular-nums">
            {diff() === null ? "Changed files" : fileCountLabel()}
          </Text>
          <If when={diff() !== null}>
            <View class="flex-row items-center gap-1.5">
              <Text class="text-xs font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                {`+${totalAdditions()}`}
              </Text>
              <Text class="text-xs font-mono tabular-nums text-rose-600 dark:text-rose-400">
                {`-${totalDeletions()}`}
              </Text>
            </View>
          </If>
          <If when={filterQuery().trim() !== ""}>
            <Badge
              variant="secondary"
              label={`${filteredFiles().length} shown`}
              class="h-4 shrink-0 px-1.5 text-[10px] tabular-nums"
            />
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-0.5">
          <UiTooltip
            text={splitView() ? "Unified diff" : "Split diff"}
            side="bottom"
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
          <UiTooltip
            text={effectiveWordWrap() ? "Disable line wrapping" : "Enable line wrapping"}
            side="bottom"
            trigger={
              <UiIconButton
                icon="wrapText"
                size="xs"
                active={effectiveWordWrap()}
                accessibilityLabel={
                  effectiveWordWrap() ? "Disable diff line wrapping" : "Enable diff line wrapping"
                }
                onPress={() => wordWrapOverride.set(!effectiveWordWrap())}
                testID="pr-code-wrap-toggle"
              />
            }
          />
          <If when={filteredFiles().length > 0}>
            <UiTooltip
              text={allCollapsed() ? "Expand all files" : "Collapse all files"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon={allCollapsed() ? "chevronsUpDown" : "chevronsDownUp"}
                  size="xs"
                  accessibilityLabel={allCollapsed() ? "Expand all files" : "Collapse all files"}
                  onPress={toggleAllFiles}
                  testID="pr-code-toggle-all"
                />
              }
            />
          </If>
          <If when={allFiles().length > 0}>
            <UiTooltip
              text={fileTreeOpen() ? "Hide file tree" : "Show file tree"}
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="folderTree"
                  size="xs"
                  active={fileTreeOpen()}
                  accessibilityLabel={fileTreeOpen() ? "Hide file tree" : "Show file tree"}
                  onPress={() => fileTreeOpen.update((open) => !open)}
                  testID="pr-code-tree-toggle"
                />
              }
            />
          </If>
        </View>
      </View>

      <If when={diff()?.truncated === true}>
        <View class="shrink-0 border-b border-border/60 px-3 py-1.5">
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
        </View>
      </If>

      <If when={error() !== null}>
        <View class="shrink-0 border-b border-border/60 px-3 py-2">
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

      {/* Main split: single unified virtualized DiffView + T3 toggleable resizable File Tree */}
      <If when={allFiles().length > 0}>
        <ResizablePanelGroup
          axis="horizontal"
          class="flex-1 min-h-0"
          handleClass="bg-border/70 group-hover:bg-ring group-active:bg-primary"
          onResize={({ sizes }) => {
            if (sizes[0] !== undefined) diffPaneSize.set(sizes[0]);
            if (sizes[1] !== undefined) treePaneSize.set(sizes[1]);
          }}
        >
          <ResizablePanel size={diffPaneSize()} minSize={240} class="min-w-0 flex-col">
            <If when={filteredFiles().length === 0}>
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

            <If when={filteredFiles().length > 0}>
              <View
                testID="pr-code-diff-surface"
                class="flex-1 min-h-0 flex-col bg-background"
              >
                <DiffView
                  ref={(ref) => {
                    diffViewRef = ref;
                  }}
                  patch={combinedPatch()}
                  layout={diffLayout()}
                  inline="wordAlt"
                  indicators="classic"
                  softWrap={effectiveWordWrap()}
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
          </ResizablePanel>

          <ResizablePanel
            size={treePaneSize()}
            minSize={180}
            visible={fileTreeOpen()}
            class="min-w-0 flex-col border-l border-border/60 bg-background"
          >
            <View class="h-8 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-2.5">
              <Text class="text-xs font-medium text-muted-foreground">Files</Text>
              <If when={builtTree().dirIds.length > 0}>
                <UiTooltip
                  text={allTreeDirsCollapsed() ? "Expand folders" : "Collapse folders"}
                  side="bottom"
                  align="end"
                  trigger={
                    <UiIconButton
                      icon={allTreeDirsCollapsed() ? "chevronsUpDown" : "chevronsDownUp"}
                      size="xs"
                      accessibilityLabel={
                        allTreeDirsCollapsed() ? "Expand folders" : "Collapse folders"
                      }
                      onPress={toggleAllTreeDirs}
                    />
                  }
                />
              </If>
            </View>
            <View class="shrink-0 border-b border-border/50 px-2 py-1.5">
              <Input
                testID="pr-code-filter"
                value={filterQuery()}
                onChange={({ value }) => filterQuery.set(value)}
                placeholder="Filter files…"
                accessibilityLabel="Filter changed files"
                class="h-7 w-full text-xs"
              />
            </View>
            <Tree
              items={treeItems()}
              expanded={expandedTreeDirList()}
              selected={selectedTreeId()}
              onExpandedChange={({ expanded }) => handleTreeExpandedChange(expanded)}
              onSelectedChange={({ selected }) => selectedTreeId.set(selected)}
              onItemPress={({ id, clicks }) => {
                if (clicks < 2) handleTreeActivate(id);
              }}
              onAction={({ id }) => handleTreeActivate(id)}
              accessibilityLabel={`Pull request #${props.pr.number} changed files`}
              testID="pr-code-file-tree"
              class="flex-1 min-h-0"
              listClass="p-1"
              itemClass="rounded-md transition hover:bg-accent/60 selected:bg-accent/80 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              renderItem={renderTreeItem}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      </If>
    </View>
  );
}
