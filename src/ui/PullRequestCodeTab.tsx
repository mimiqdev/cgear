// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestCodeTab.tsx & DiffFileTree.tsx)
import { Clipboard, cleanup, computed, effect, Scroll, signal, Storage, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  DiffView,
  ResizablePanel,
  ResizablePanelGroup,
  Tree,
  type DiffAnnotation,
  type DiffFile,
  type DiffLayout,
  type DiffViewRef,
  type TreeEntry,
  type TreeItem,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  ProjectId,
  PullRequestDiffFile,
  PullRequestDiffFileStatus,
  PullRequestDiffResponse,
  PullRequestInfo,
  PullRequestReviewThread,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { HoverBaseButton, HoverCollapsibleTrigger, UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import {
  COMPACT_INPUT_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  UiBadge,
  UiErrorBanner,
  UiTooltip,
} from "./primitives";
import {
  buildCombinedPatchLineMap,
  buildCombinedPullRequestPatch,
  buildPrDiffTree,
  filterDiffFiles,
  formatDiffFileStatus,
  isTestChangedFile,
  parseUnifiedPatch,
  type PrDiffTreeNode,
} from "./pullRequestDiff";

export interface PullRequestCodeTabProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
  projectId?: ProjectId | null;
  linked?: boolean;
  onLinkPress?: (url: string) => void;
  onScrollTopChange?: (scrollTop: number) => void;
}

const DIFF_ROW_HEIGHT = 20;
const VIEWED_STORAGE_PREFIX = "cgear:pr-viewed-files:v1:";

async function readViewedSet(storageKey: string): Promise<ReadonlySet<string>> {
  try {
    const raw = await Storage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

async function writeViewedSet(storageKey: string, paths: ReadonlySet<string>): Promise<void> {
  try {
    if (paths.size === 0) await Storage.removeItem(storageKey);
    else await Storage.setItem(storageKey, JSON.stringify([...paths]));
  } catch {
    // Ignore storage quota or restricted environments.
  }
}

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
  const reviewThreads = signal<PullRequestReviewThread[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const filterQuery = signal("");
  const splitView = signal(false);
  const wordWrapOverride = signal<boolean | null>(null);
  const ignoreWhitespace = signal(false);
  const hideTestFiles = signal(false);
  const orphansOpen = signal(false);
  const expandedPaths = signal<ReadonlySet<string>>(new Set());
  const viewedPaths = signal<ReadonlySet<string>>(new Set());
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
  const viewedStorageKey = computed(
    () => `${VIEWED_STORAGE_PREFIX}${props.pr.url}:${props.pr.headSha ?? ""}`,
  );
  const scope = computed(() =>
    JSON.stringify([
      props.registry.activeEnvironmentId(),
      props.projectId ?? null,
      props.registry.activeThreadId(),
      prIdentity(),
      props.revision,
      props.linked === true,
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
    const projectId = props.projectId ?? null;
    const threadId = props.registry.activeThreadId();
    const key = scope();
    controller?.abort();
    controller = undefined;
    if (envId === null || (projectId === null && threadId === null)) {
      loading.set(false);
      return;
    }
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    loading.set(true);
    error.set(null);
    try {
      const threadsPromise =
        props.pr.forge === "github"
          ? (projectId !== null
              ? props.registry.fetchProjectPullRequestDiscussions(
                  envId,
                  projectId,
                  props.pr,
                  request.signal,
                  undefined,
                  undefined,
                  props.linked,
                )
              : props.registry.fetchPullRequestDiscussions(
                  envId,
                  threadId!,
                  props.pr,
                  request.signal,
                  undefined,
                  undefined,
                  props.linked,
                )
            ).catch(() => null)
          : Promise.resolve(null);

      const [response, discussionsPage] = await Promise.all([
        projectId !== null
          ? props.registry.fetchProjectPullRequestDiff(envId, projectId, props.pr, request.signal)
          : props.registry.fetchPullRequestDiff(envId, threadId!, props.pr, request.signal),
        threadsPromise,
      ]);
      if (!valid()) return;
      diff.set(response);
      if (discussionsPage && discussionsPage.kind === "threads") {
        reviewThreads.set(discussionsPage.threads);
      } else {
        reviewThreads.set([]);
      }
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
      reviewThreads.set([]);
      filterQuery.set("");
      expandedPaths.set(new Set());
      collapsedTreeDirs.set(new Set());
      selectedTreeId.set(null);
      viewedPaths.set(new Set());
      const storageKey = viewedStorageKey();
      untracked(() => {
        void readViewedSet(storageKey).then((stored) => {
          if (viewedStorageKey() !== storageKey || stored.size === 0) return;
          viewedPaths.set(stored);
          const nextExpanded = new Set(expandedPaths());
          let changed = false;
          for (const filePath of stored) {
            if (nextExpanded.delete(filePath)) changed = true;
            diffViewRef?.collapseFile(filePath);
          }
          if (changed) expandedPaths.set(nextExpanded);
        });
      });
    }
    if (key !== previousScope) {
      previousScope = key;
      error.set(null);
    }
    untracked(() => void load());
  });

  const allFiles = computed(() => diff()?.files ?? []);
  const testFileCount = computed(
    () => allFiles().filter((file) => isTestChangedFile(file.path)).length,
  );
  const nonTestFiles = computed(() =>
    hideTestFiles() ? allFiles().filter((file) => !isTestChangedFile(file.path)) : allFiles(),
  );
  const hiddenTestFileCount = computed(() =>
    hideTestFiles() ? allFiles().length - nonTestFiles().length : 0,
  );
  const filteredFiles = computed(() => filterDiffFiles(nonTestFiles(), filterQuery()));
  const filesByPath = computed(() => {
    const map = new Map<string, PullRequestDiffFile>();
    for (const file of filteredFiles()) {
      map.set(file.path, file);
    }
    return map;
  });
  const combinedPatch = computed(() => buildCombinedPullRequestPatch(filteredFiles()));
  const combinedLineMap = computed(() => buildCombinedPatchLineMap(filteredFiles()));

  const anchoredAndOrphanThreads = computed(() => {
    const lineMap = combinedLineMap();
    const annotations: DiffAnnotation[] = [];
    const threadsByAnnotationId = new Map<string, PullRequestReviewThread[]>();
    const orphans: PullRequestReviewThread[] = [];

    for (const thread of reviewThreads()) {
      if (thread.isOutdated || !thread.line) {
        orphans.push(thread);
        continue;
      }
      const key = `${thread.path}:${thread.side}:${thread.line}`;
      const diffLine = lineMap.get(key);
      if (diffLine === undefined) {
        orphans.push(thread);
        continue;
      }
      const diffSide = thread.side === "left" ? "old" : "new";
      const annId = `${diffSide}:${diffLine}`;
      const existing = threadsByAnnotationId.get(annId);
      if (existing) {
        existing.push(thread);
      } else {
        threadsByAnnotationId.set(annId, [thread]);
        annotations.push({ id: annId, side: diffSide, line: diffLine });
      }
    }

    return { annotations, threadsByAnnotationId, orphans };
  });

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
  const viewedCount = computed(() => {
    const viewed = viewedPaths();
    return nonTestFiles().filter((file) => viewed.has(file.path)).length;
  });
  const diffLayout = computed<DiffLayout>(() => (splitView() ? "split" : "unified"));
  const effectiveWordWrap = computed(() => {
    const override = wordWrapOverride();
    return override !== null ? override : !splitView();
  });
  const fileCountLabel = computed(() => {
    const count = nonTestFiles().length;
    return `${count} ${count === 1 ? "file" : "files"}`;
  });

  const allCollapsed = computed(() => {
    const visible = filteredFiles();
    if (visible.length === 0) return false;
    const expanded = expandedPaths();
    return visible.every((file) => !expanded.has(file.path));
  });

  const applyCollapsedFiles = (ref: DiffViewRef | null) => {
    if (!ref) return;
    const expanded = untracked(() => expandedPaths());
    for (const file of untracked(() => filteredFiles())) {
      if (!expanded.has(file.path)) {
        ref.collapseFile(file.path);
      }
    }
  };

  effect(() => {
    const patch = combinedPatch();
    if (!patch) return;
    queueMicrotask(() => applyCollapsedFiles(diffViewRef));
  });

  const setFileViewed = (filePath: string, nextViewed: boolean) => {
    const next = new Set(viewedPaths());
    if (nextViewed) next.add(filePath);
    else next.delete(filePath);
    viewedPaths.set(next);
    void writeViewedSet(viewedStorageKey(), next);

    // Match T3 Code: marking a file Viewed automatically collapses it; unmarking expands it.
    const nextExpanded = new Set(expandedPaths());
    if (nextViewed) {
      nextExpanded.delete(filePath);
      diffViewRef?.collapseFile(filePath);
    } else {
      nextExpanded.add(filePath);
      diffViewRef?.expandFile(filePath);
    }
    expandedPaths.set(nextExpanded);
  };

  const copyFilePath = (path: string) => {
    void Clipboard.writeText(path).then(
      () => toast.success("File path copied"),
      () => toast.error("Failed to copy file path."),
    );
  };

  const toggleAllFiles = () => {
    const visible = filteredFiles();
    if (visible.length === 0) return;
    const shouldExpand = allCollapsed();
    const next = new Set(expandedPaths());
    for (const file of visible) {
      if (shouldExpand) {
        next.add(file.path);
        diffViewRef?.expandFile(file.path);
      } else {
        next.delete(file.path);
        diffViewRef?.collapseFile(file.path);
      }
    }
    expandedPaths.set(next);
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
    if (!expandedPaths().has(filePath)) {
      const next = new Set(expandedPaths());
      next.add(filePath);
      expandedPaths.set(next);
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

  const renderAnnotation = (annotation: DiffAnnotation) => {
    const threads = anchoredAndOrphanThreads().threadsByAnnotationId.get(annotation.id) ?? [];
    if (threads.length === 0) return <View />;
    return (
      <View class="gap-2 bg-muted/20 px-3 py-2">
        <Each of={threads} key={(thread) => thread.id}>
          {(thread) => (
            <Card
              testID={`pr-code-inline-thread-${thread().id}`}
              class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none"
            >
              <View class="flex-row items-center justify-between gap-2 bg-muted/30 px-2.5 py-1.5">
                <View class="min-w-0 flex-row items-center gap-1.5">
                  <Text class="text-xs font-medium text-foreground">
                    {`@${thread().comments[0]?.author ?? "Unknown"}`}
                  </Text>
                  <If when={thread().isResolved}>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <View class="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                      <Text class="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                        Resolved
                      </Text>
                    </View>
                  </If>
                </View>
                <Text class="font-mono text-[10px] text-muted-foreground">
                  {thread().line ? `L${thread().line}` : ""}
                </Text>
              </View>
              <CardContent class="gap-2 px-2.5 py-2">
                <Each of={thread().comments} key={(comment) => comment.id}>
                  {(comment) => (
                    <View class="gap-0.5">
                      <If when={comment().id !== thread().comments[0]?.id}>
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {`@${comment().author}`}
                        </Text>
                      </If>
                      <TimelineMarkdown
                        markdown={comment().text}
                        streaming={false}
                        compact
                        defaultRepo={props.pr.repo}
                        onLinkPress={(url) => props.onLinkPress?.(url)}
                      />
                    </View>
                  )}
                </Each>
              </CardContent>
            </Card>
          )}
        </Each>
      </View>
    );
  };

  const renderTreeItem = (entry: TreeEntry) => {
    const isFile = entry.id.startsWith("file:");
    const filePath = isFile ? entry.id.slice("file:".length) : null;
    const fileMeta = filePath !== null ? filesByPath().get(filePath) : undefined;
    const status = fileMeta ? formatDiffFileStatus(fileMeta.status) : null;
    const isViewed = filePath !== null && viewedPaths().has(filePath);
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
            <Text
              class={`min-w-0 flex-1 truncate font-mono text-xs ${
                isViewed ? "text-muted-foreground line-through" : "text-foreground"
              }`}
            >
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
    const isViewed = viewedPaths().has(diffFile.path);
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
      <View
        class="group h-8 w-full flex-row items-center gap-2 border-b border-border/60 px-2.5 font-sans transition"
        classList={{
          "bg-background hover:bg-muted/40": diffFile.collapsed,
          "bg-muted/35": !diffFile.collapsed,
        }}
      >
        <HoverBaseButton
          testID={`pr-code-file-toggle-${diffFile.path}`}
          accessibilityLabel={`${diffFile.collapsed ? "Expand" : "Collapse"} diff for ${diffFile.path}`}
          onPress={() => {
            selectedTreeId.set(`file:${diffFile.path}`);
            diffViewRef?.toggleFile(diffFile.path);
          }}
          class="min-w-0 flex-1 flex-row items-center gap-2 py-1 transition hover:opacity-80"
        >
          <UiIcon
            name={diffFile.collapsed ? "chevronRight" : "chevronDown"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <UiBadge label={status.badge} tone={status.tone} mono />
          <Text
            testID={`pr-code-file-${diffFile.path}`}
            class="min-w-0 flex-1 truncate text-xs font-mono text-foreground select-text"
            classList={{ "text-muted-foreground": isViewed }}
          >
            {displayPath}
          </Text>
        </HoverBaseButton>

        <View class="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <UiTooltip
            text="Copy file path"
            side="bottom"
            trigger={
              <UiIconButton
                icon="copy"
                size="xs"
                accessibilityLabel={`Copy path ${diffFile.path}`}
                onPress={() => copyFilePath(diffFile.path)}
                testID={`pr-code-copy-path-${diffFile.path}`}
              />
            }
          />
        </View>

        <If when={omittedLabel !== null}>
          <Text class="shrink-0 font-sans text-[11px] text-muted-foreground/80">
            {omittedLabel!}
          </Text>
        </If>

        <View
          class="shrink-0 flex-row items-center justify-end gap-1.5"
          style={{ minWidth: 54 }}
        >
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

        {/* T3 FileViewedToggle */}
        <View
          class="shrink-0 flex-row items-center justify-end gap-1.5 pl-1"
          style={{ width: 68 }}
        >
          <Checkbox
            testID={`pr-code-file-viewed-${diffFile.path}`}
            checked={isViewed}
            onCheckedChange={({ checked }) => setFileViewed(diffFile.path, checked === true)}
            accessibilityLabel={`Mark ${diffFile.path} as viewed`}
            class="size-3.5 rounded-[4px] border-border shadow-none"
          />
          <BaseButton
            accessibilityLabel={`Toggle ${diffFile.path} viewed`}
            onPress={() => setFileViewed(diffFile.path, !isViewed)}
            class="py-0.5 transition hover:opacity-80"
          >
            <Text class="font-sans text-[11px] text-muted-foreground">Viewed</Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  return (
    <View class="flex-1 min-h-0 flex-col bg-background" testID="pr-code-tab">
      {/* T3 single-row Code toolbar */}
      <View class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-4">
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
          <If when={nonTestFiles().length > 0}>
            <Text class="shrink-0 text-xs text-muted-foreground/60">·</Text>
            <Text
              testID="pr-code-viewed-count"
              class="shrink-0 text-xs text-muted-foreground tabular-nums"
            >
              {`${viewedCount()} / ${nonTestFiles().length} viewed`}
            </Text>
          </If>
          <If when={hiddenTestFileCount() > 0}>
            <Button
              testID="pr-code-hidden-tests"
              size="xs"
              variant="ghost"
              label={`${hiddenTestFileCount()} test ${hiddenTestFileCount() === 1 ? "file" : "files"} hidden`}
              class="h-6 px-1.5 text-xs text-primary hover:underline"
              onPress={() => hideTestFiles.set(false)}
            />
          </If>
          <If when={filterQuery().trim() !== ""}>
            <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
              {`· ${filteredFiles().length} shown`}
            </Text>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1">
          <UiTooltip
            text={ignoreWhitespace() ? "Show whitespace changes" : "Hide whitespace changes"}
            side="bottom"
            trigger={
              <UiIconButton
                icon="pilcrow"
                size="xs"
                active={ignoreWhitespace()}
                accessibilityLabel={
                  ignoreWhitespace() ? "Show whitespace changes" : "Hide whitespace changes"
                }
                onPress={() => ignoreWhitespace.update((v) => !v)}
                testID="pr-code-whitespace-toggle"
              />
            }
          />

          {/* T3 Stacked | Split segmented toggle */}
          <View class={COMPACT_SEGMENT_TRACK_CLASS}>
            <UiTooltip
              text="Stacked diff view"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="rows3"
                  size="xs"
                  segment
                  active={!splitView()}
                  accessibilityLabel="Stacked diff view"
                  onPress={() => splitView.set(false)}
                  testID="pr-code-layout-unified"
                />
              }
            />
            <UiTooltip
              text="Split diff view"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="columns"
                  size="xs"
                  segment
                  active={splitView()}
                  accessibilityLabel="Split diff view"
                  onPress={() => splitView.set(true)}
                  testID="pr-code-layout-split"
                />
              }
            />
          </View>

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

          <If when={testFileCount() > 0}>
            <UiTooltip
              text={hideTestFiles() ? "Show test files" : "Hide test files"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="flaskConicalOff"
                  size="xs"
                  active={hideTestFiles()}
                  accessibilityLabel={hideTestFiles() ? "Show test files" : "Hide test files"}
                  onPress={() => hideTestFiles.update((v) => !v)}
                  testID="pr-code-hide-tests-toggle"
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

      {/* Unanchored / outdated review threads banner (T3 style) */}
      <If when={anchoredAndOrphanThreads().orphans.length > 0}>
        <View class="shrink-0 border-b border-border/60">
          <Collapsible open={orphansOpen()} onOpenChange={({ open }) => orphansOpen.set(open)}>
            <HoverCollapsibleTrigger
              testID="pr-code-orphans-toggle"
              class="w-full flex-row items-center gap-1.5 px-4 py-2 text-xs text-muted-foreground transition hover:bg-muted/30"
            >
              <Text class="text-xs text-muted-foreground">
                Conversations not on the current diff
              </Text>
              <UiIcon
                name={orphansOpen() ? "chevronDown" : "chevronRight"}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
              <Text class="text-xs tabular-nums text-muted-foreground">
                {String(anchoredAndOrphanThreads().orphans.length)}
              </Text>
            </HoverCollapsibleTrigger>
            <CollapsibleContent>
              <Scroll style={{ maxHeight: 200 }} contentClass="gap-2 px-4 pb-3">
                <Each of={anchoredAndOrphanThreads().orphans} key={(thread) => thread.id}>
                  {(thread) => (
                    <Card class="gap-0 overflow-hidden rounded-lg border-border/60 bg-background py-0 shadow-none">
                      <View class="flex-row items-center justify-between gap-2 bg-muted/25 px-2.5 py-1.5">
                        <Text class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                          {thread().path}
                        </Text>
                        <If when={thread().isOutdated}>
                          <UiBadge label="Outdated" tone="warning" />
                        </If>
                      </View>
                      <CardContent class="px-2.5 py-2">
                        <Text class="text-xs text-foreground">
                          {thread().comments[0]?.text ?? ""}
                        </Text>
                      </CardContent>
                    </Card>
                  )}
                </Each>
              </Scroll>
            </CollapsibleContent>
          </Collapsible>
        </View>
      </If>

      <If when={diff()?.truncated === true}>
        <View class="shrink-0 border-b border-border/60 px-4 py-1.5">
          <Alert
            variant="default"
            class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5"
          >
            <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription
              description="Diff truncated at 100 changed files. Open on host to view the remaining files."
              class="text-xs text-amber-800 dark:text-amber-300"
            />
          </Alert>
        </View>
      </If>

      <If when={error() !== null}>
        <View class="shrink-0 border-b border-border/60 px-4 py-2">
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
            <EmptyMedia variant="icon"><UiIcon name="fileCode" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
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
                  <EmptyMedia variant="icon"><UiIcon name="search" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                  <EmptyTitle title="No matching files" class="text-xs font-medium" />
                  <EmptyDescription
                    description={
                      hiddenTestFileCount() > 0 && filterQuery().trim() === ""
                        ? "All changed files are hidden test files."
                        : "No files match your filter."
                    }
                    class="text-xs"
                  />
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    size="xs"
                    variant="outline"
                    label={filterQuery().trim() !== "" ? "Clear filter" : "Show test files"}
                    onPress={() => {
                      if (filterQuery().trim() !== "") filterQuery.set("");
                      else hideTestFiles.set(false);
                    }}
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
                    applyCollapsedFiles(ref);
                  }}
                  patch={combinedPatch()}
                  layout={diffLayout()}
                  ignoreWhitespace={ignoreWhitespace()}
                  inline="wordAlt"
                  indicators="classic"
                  softWrap={effectiveWordWrap()}
                  fontSize={11}
                  lineHeight={DIFF_ROW_HEIGHT}
                  annotations={anchoredAndOrphanThreads().annotations}
                  renderAnnotation={renderAnnotation}
                  renderFileHeader={renderFileHeader}
                  onStatsChange={() => applyCollapsedFiles(diffViewRef)}
                  onScroll={({ offset }) => props.onScrollTopChange?.(offset.y)}
                  onFileToggle={({ file }) => {
                    const current = expandedPaths();
                    const currentlyExpanded = current.has(file.path);
                    const nextExpanded = !file.collapsed;
                    if (currentlyExpanded === nextExpanded) return;
                    const next = new Set(current);
                    if (nextExpanded) next.add(file.path);
                    else next.delete(file.path);
                    expandedPaths.set(next);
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
                class={`w-full ${COMPACT_INPUT_CLASS}`}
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
