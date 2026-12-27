import type { Accessor, InputRef, JSX, ListRef, PressEvent } from "nsh";
import { batch, cleanup, Clipboard, computed, effect, keymap, lifecycle, List, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  DiffView,
  type DiffAnnotation,
  type DiffLayout,
  type DiffLine,
  type DiffLineRange,
  type DiffSide,
  type DiffViewRef,
  Input as BaseInput,
  ResizablePanel,
  ResizablePanelGroup,
  Tree,
  type TreeEntry,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Separator,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
} from "nsh-shadcn";

import type {
  CheckpointRecord,
  GitActionErrorKind,
  GitBranchesSnapshot,
  GitChangeStatus,
  GitCommitSummary,
  GitDiffScope,
  GitFilePatch,
  ReviewDiffFileContentsInput,
  GitStackedAction,
  GitStackedActionResult,
  GitStackedActionRequest,
  GitStatusSnapshot,
  ThreadShell,
  ThreadTurnDiff,
  VcsDiffSnapshot,
  VcsStatusSnapshot,
} from "../contracts";
import { RpcHttpError, type ClientRegistry } from "../runtime";
import { expandReviewPatch } from "./reviewContents";
import { completeReviewMetadata, readReviewWindow, ReviewPatchCache, type ReviewFileWindow } from "./reviewFileWindow";
import { resolveChevronRotateDeg } from "./iconMotion";
import { UiIcon, UiIconButton } from "./icons";
import {
  canStartBackgroundChangesRefresh,
  CHANGES_AUTO_REFRESH_INTERVAL_MS,
  isChangesRefreshVisible,
  nextChangesAutoRefreshDelay,
  sameCheckpoints,
  sameGitBranches,
  sameGitStatus,
  type ChangesLifecycleState,
  type ChangesRefreshMode,
} from "./changesRefresh";
import {
  orderedSelectedCommitPaths,
  pruneCommitFileSelection,
  retryStackedActionRequest,
  selectableCommitFiles,
  setAllCommitFileSelection,
  toggleCommitFileSelection,
} from "./commitFileSelection";
import {
  ALL_REPOSITORIES_KEY,
  checkpointRepositoryDiffView,
  checkpointRepositoryItems,
  checkpointRepositoryTriggerLabel,
  checkpointRepositoryTruncationMessage,
  checkpointRootFolderName,
  reconcileCheckpointRepositoryKey,
} from "./checkpointDiffRepositories";
import {
  checkpointStatusMeta,
  describeError,
  dispatchChecked,
  formatClock,
  shortCommit,
  vcsEntryRows,
  type VcsEntryRow,
} from "./logic";
import {
  createReviewAnnotation,
  parseReviewPatchSections,
  reviewWorkspacePaths,
  resolveReviewAnnotations,
  reviewLocationLabel,
  reviewSourceJumpForResolved,
  reviewSourceJumpForTarget,
  reviewSourceJumpReasonMessage,
  reviewSourceSnapshotsFromResolved,
  reviewSourceSnapshotsFromTarget,
  selectReviewLineRange,
  verifyReviewSourceContent,
  type ResolvedReviewAnnotation,
  type ReviewAnnotation,
  type ReviewAnnotationContext,
  type ReviewDiffLine,
  type ReviewSourceJump,
  type ReviewSourceSnapshot,
} from "./reviewDiff";
import {
  addLocalDiffComment,
  clearLocalDiffComments,
  clearStoredLocalDiffComments,
  countLocalDiffCommentsByFile,
  extractDiffLineSnippet,
  firstPatchLineRange,
  formatLocalDiffReviewPrompt,
  loadLocalDiffComments,
  localDiffCommentRangeLabel,
  parseLineRangeInput,
  removeLocalDiffComment,
  saveLocalDiffComments,
  sendReviewButtonLabel,
  updateLocalDiffComment,
  type LocalDiffComment,
  type LocalDiffCommentSide,
} from "./localDiffComments";
import {
  hydrateReviewSession,
  listReviewSessionAnnotations,
  loadReviewSessionDraft,
  removeReviewSessionAnnotations,
  removeReviewSessionDraft,
  reviewDiffSourceKey,
  reviewWriteStatus,
  saveReviewSessionAnnotation,
  saveReviewSessionDraft,
  subscribeReviewSessionAnnotations,
  type ReviewSessionDraft,
} from "./reviewSession";
import {
  buildChangesDiffModel,
  fileDisplayPath,
  toNshTreeItems,
  type ChangesDiffFileEntry,
  type RawPatchSectionInput,
} from "./changesDiffModel";
import {
  buildPrDiffTree,
  formatDiffFileStatus,
} from "./pullRequestDiff";
import { isTopicLeadScratchThread } from "./topicUiLogic";
import {
  COMPACT_INPUT_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  CompactSelect,
  GHOST_TOOLBAR_BUTTON_CLASS,
  PRIMARY_ACTION_BUTTON_CLASS,
  UiBadge,
  UiErrorBanner,
  UiTooltip,
} from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
  onChangedFileCount?: (count: number) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenTopicOverview?: () => void;
}

const DRAFT_ANNOTATION_ID = "__cgear_review_draft__";
const TRAILING_TRUNCATED_MARKER_RE = /(?:\r?\n){1,2}\[truncated\]\s*$/;

const WORKING_TREE_COMPARE_VALUE = "__working__";
const AUTOMATIC_BASE_REF_VALUE = "__automatic__";
const REVIEW_COMMITS_LIMIT = 100;

type CheckpointDiffMode = "full_thread" | "turn_range" | "refs";

const CHECKPOINT_MODE_ITEMS: ReadonlyArray<{ value: CheckpointDiffMode; label: string; testID: string }> = [
  { value: "full_thread", label: "Full thread", testID: "checkpoint-mode-full-thread" },
  { value: "turn_range", label: "Turn range", testID: "checkpoint-mode-turn-range" },
  { value: "refs", label: "Ref compare", testID: "checkpoint-mode-refs" },
];

const DIFF_SCOPE_ITEMS: ReadonlyArray<{ value: GitDiffScope; title: string }> = [
  { value: "working", title: "Uncommitted" },
  { value: "branch_base", title: "Changes" },
  { value: "staged", title: "Staged" },
  { value: "unstaged", title: "Unstaged" },
  { value: "commit", title: "Commits" },
  { value: "checkpoint", title: "Checkpoints" },
];

const STACKED_ACTION_ITEMS: ReadonlyArray<{ value: GitStackedAction; title: string }> = [
  { value: "commit", title: "Commit" },
  { value: "commit_push", title: "Commit & Push" },
  { value: "commit_push_pr", title: "Commit, Push & PR" },
];

function diffScopeLabel(scope: GitDiffScope): string {
  switch (scope) {
    case "working":
      return "Uncommitted";
    case "staged":
      return "Staged";
    case "unstaged":
      return "Unstaged";
    case "branch_base":
      return "Changes";
    case "commit":
      return "Commits";
    case "checkpoint":
      return "Checkpoints";
  }
}

function stackedActionLabel(action: GitStackedAction, busy: boolean): string {
  if (busy) {
    switch (action) {
      case "commit":
        return "Committing…";
      case "commit_push":
        return "Pushing…";
      case "commit_push_pr":
        return "Creating PR…";
    }
  }
  switch (action) {
    case "commit":
      return "Commit";
    case "commit_push":
      return "Commit & Push";
    case "commit_push_pr":
      return "Commit, Push & PR";
  }
}

function stackedStepLabel(step: string): string {
  switch (step) {
    case "branch":
      return "Branch";
    case "stage":
      return "Stage";
    case "commit":
      return "Commit";
    case "push":
      return "Push";
    case "pr":
    case "pull_request":
      return "PR";
    default:
      return step;
  }
}

function isFileListScope(scope: GitDiffScope): boolean {
  return scope === "working" || scope === "staged" || scope === "unstaged";
}

function isNotAGitRepoError(message: string | null | undefined): boolean {
  if (message === null || message === undefined) return false;
  return /not_a_git_repo|not a git repository/i.test(message);
}

function isStatusNotRepo(snapshot: GitStatusSnapshot | null): boolean {
  if (snapshot === null) return false;
  const raw = snapshot as unknown as { isRepo?: boolean; errorKind?: string };
  return raw.isRepo === false || raw.errorKind === "not_a_git_repo";
}

function sanitizeGitMessage(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("at "));
  const first = lines[0] ?? "";
  return first.length > 200 ? `${first.slice(0, 197)}…` : first;
}

function classifyGitErrorMessage(
  errorKind: GitActionErrorKind | undefined,
  rawMessage?: string | null,
): string {
  const detail = sanitizeGitMessage(rawMessage);
  switch (errorKind) {
    case "hook_failed":
      return detail !== ""
        ? `Git hook failed: ${detail}`
        : "Git hook failed. Check your hook output and fix the reported issue.";
    case "remote_rejected":
      return detail !== ""
        ? `Remote rejected: ${detail}`
        : "Remote rejected the update. Pull latest changes or verify branch permissions.";
    case "no_upstream":
      return "No upstream branch is configured for this branch.";
    case "nothing_to_commit":
      return "Nothing to commit. Stage changes or enable Stage all.";
    case "not_a_git_repo":
      return "This workspace is not a Git repository.";
    case "other":
    case undefined:
      return detail !== "" ? detail : "Git command failed.";
  }
}

function vcsStatusLetter(status: GitChangeStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
    case "conflicted":
      return "!";
  }
}

function vcsStatusClassList(status: GitChangeStatus): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": status === "added" || status === "untracked",
    "text-red-600 dark:text-red-400": status === "deleted" || status === "conflicted",
    "text-sky-600 dark:text-sky-400": status === "modified",
    "text-amber-600 dark:text-amber-400": status === "renamed",
  };
}

function stripTruncatedMarker(patch: string): string {
  return patch.replace(TRAILING_TRUNCATED_MARKER_RE, "");
}

interface DiffViewIndex {
  readonly oldByDiffLine: ReadonlyMap<number, ReviewDiffLine>;
  readonly newByDiffLine: ReadonlyMap<number, ReviewDiffLine>;
  readonly keyToDiffCoord: ReadonlyMap<string, { readonly side: DiffSide; readonly line: number }>;
}

function buildDiffViewIndex(lines: readonly ReviewDiffLine[]): DiffViewIndex {
  const oldByDiffLine = new Map<number, ReviewDiffLine>();
  const newByDiffLine = new Map<number, ReviewDiffLine>();
  const keyToDiffCoord = new Map<string, { readonly side: DiffSide; readonly line: number }>();
  let oldIdx = 0;
  let newIdx = 0;
  for (const line of lines) {
    if (line.kind === "del" && line.oldLineNumber !== null) {
      oldByDiffLine.set(oldIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "old", line: oldIdx });
      }
      oldIdx += 1;
    } else if (line.kind === "add" && line.newLineNumber !== null) {
      newByDiffLine.set(newIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "new", line: newIdx });
      }
      newIdx += 1;
    } else if (
      line.kind === "context" &&
      line.oldLineNumber !== null &&
      line.newLineNumber !== null
    ) {
      oldByDiffLine.set(oldIdx, line);
      newByDiffLine.set(newIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "new", line: newIdx });
      }
      oldIdx += 1;
      newIdx += 1;
    }
  }
  return { oldByDiffLine, newByDiffLine, keyToDiffCoord };
}

interface ScopedDiffLineRange {
  readonly filePath: string;
  readonly range: DiffLineRange;
}

interface ChangesFileDiffBodyProps {
  filePath: string;
  patch: string;
  section: RawPatchSectionInput | null;
  layout: Accessor<DiffLayout>;
  ignoreWhitespace: Accessor<boolean>;
  softWrap: Accessor<boolean>;
  resolvedAnnotations: Accessor<readonly ResolvedReviewAnnotation[]>;
  commentTarget: Accessor<ReviewCommentTarget | null>;
  activeContextKey: Accessor<string | null>;
  renderAnnotation: (value: DiffAnnotation) => JSX.Element;
  onRegisterRef: (filePath: string, ref: DiffViewRef) => void;
  onUnregisterRef: (filePath: string) => void;
  onOpenComposerFromRange: (index: DiffViewIndex, range: DiffLineRange) => void;
  onOpenComposerFromDiffLine: (filePath: string, index: DiffViewIndex, diffLine: DiffLine) => void;
  onLineSelectionChange: (filePath: string, range: DiffLineRange | null) => void;
}

function ChangesFileDiffBody(props: ChangesFileDiffBodyProps) {
  const fileIndex = computed(() => {
    const section = props.section ?? { patch: props.patch, fallbackPath: props.filePath };
    return buildDiffViewIndex(parseReviewPatchSections([section]));
  });
  const annotations = computed<DiffAnnotation[]>(() => {
    const index = fileIndex();
    const list: DiffAnnotation[] = [];
    for (const entry of props.resolvedAnnotations()) {
      if (entry.status === "unresolved" || entry.annotation.filePath !== props.filePath) continue;
      const key = entry.line?.annotationKey ?? entry.anchorKey;
      if (!key) continue;
      const coord = index.keyToDiffCoord.get(key);
      if (!coord) continue;
      list.push({
        id: entry.annotation.id,
        side: coord.side,
        line: coord.line,
      });
    }
    const target = props.commentTarget();
    const contextKey = props.activeContextKey();
    if (
      target !== null &&
      contextKey !== null &&
      target.contextKey === contextKey &&
      target.line.filePath === props.filePath &&
      target.line.annotationKey !== null
    ) {
      const coord = index.keyToDiffCoord.get(target.line.annotationKey);
      if (coord) {
        list.push({
          id: DRAFT_ANNOTATION_ID,
          side: coord.side,
          line: coord.line,
        });
      }
    }
    return list;
  });

  cleanup(() => props.onUnregisterRef(props.filePath));

  return (
    <DiffView
      ref={(ref) => props.onRegisterRef(props.filePath, ref)}
      patch={props.patch}
      layout={props.layout()}
      ignoreWhitespace={props.ignoreWhitespace()}
      inline="wordAlt"
      indicators="classic"
      softWrap={props.softWrap()}
      selectLineOnPress
      fontSize={11}
      lineHeight={20}
      annotations={annotations()}
      renderAnnotation={props.renderAnnotation}
      renderAddAnnotation={(range) => (
        <BaseButton
          onPress={() => props.onOpenComposerFromRange(fileIndex(), range)}
          accessibilityLabel="Add review comment"
          class="size-4 items-center justify-center rounded bg-primary shadow-xs active:opacity-80"
        >
          <Text class="text-[11px] font-semibold leading-none text-primary-foreground">
            +
          </Text>
        </BaseButton>
      )}
      onLineNumberPress={({ line }) => props.onOpenComposerFromDiffLine(props.filePath, fileIndex(), line)}
      onLineSelectionChange={({ range }) => props.onLineSelectionChange(props.filePath, range)}
      class="w-full max-h-[600px] border-t border-border/40"
    />
  );
}

interface ChangesDiffListRowProps {
  entry: Accessor<ChangesDiffFileEntry>;
  reviewSection: Accessor<RawPatchSectionInput | null>;
  isExpanded: Accessor<boolean>;
  diffScope: Accessor<GitDiffScope>;
  matchingRows: Accessor<readonly VcsEntryRow[]>;
  commentCount: Accessor<number>;
  confirmDiscardKey: Accessor<string | null>;
  discardingKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  hasOnOpenFile: Accessor<boolean>;
  diffViewLayout: Accessor<DiffLayout>;
  ignoreWhitespace: Accessor<boolean>;
  softWrap: Accessor<boolean>;
  resolvedAnnotations: Accessor<readonly ResolvedReviewAnnotation[]>;
  commentTarget: Accessor<ReviewCommentTarget | null>;
  activeContextKey: Accessor<string | null>;
  renderAnnotation: (value: DiffAnnotation) => JSX.Element;
  onToggleFile: (filePath: string) => void;
  onCommentFile: (filePath: string) => void;
  onCopyPath: (filePath: string) => void;
  onOpenFile: (filePath: string) => void;
  onOpenCommentsDrawer: (filePath: string) => void;
  onToggleStage: (row: VcsEntryRow) => void;
  onRequestDiscard: (row: VcsEntryRow) => void;
  onConfirmDiscard: (row: VcsEntryRow) => void;
  onCancelDiscard: () => void;
  onRegisterDiffView: (filePath: string, ref: DiffViewRef) => void;
  onUnregisterDiffView: (filePath: string) => void;
  onOpenComposerFromRange: (index: DiffViewIndex, range: DiffLineRange) => void;
  onOpenComposerFromDiffLine: (filePath: string, index: DiffViewIndex, diffLine: DiffLine) => void;
  onLineSelectionChange: (filePath: string, range: DiffLineRange | null) => void;
}

function ChangesDiffListRow(props: ChangesDiffListRowProps) {
  const hovered = signal(false);
  effect(() => {
    props.entry().path;
    hovered.set(false);
  });

  const meta = computed(() => props.entry());
  const statusMeta = computed(() => formatDiffFileStatus(meta().status));
  const additions = computed(() => meta().additions);
  const deletions = computed(() => meta().deletions);
  const displayPath = computed(() => fileDisplayPath(meta().path, meta().previousPath));
  const isBinary = computed(() => meta().binary === true);
  const filePatch = computed(() => props.reviewSection()?.patch ?? meta().patch ?? "");
  const hasTextDiff = computed(() => !isBinary() && filePatch().trim() !== "");
  const primaryRow = computed(() => {
    const rows = props.matchingRows();
    if (rows.length === 0) return null;
    return props.diffScope() === "staged"
      ? (rows.find((r) => r.staged) ?? rows[0] ?? null)
      : (rows.find((r) => !r.staged) ?? rows[0] ?? null);
  });
  const hasStaged = computed(() => props.matchingRows().some((r) => r.staged));
  const rowConfirmingDiscard = computed(() => {
    const row = primaryRow();
    return row !== null && props.confirmDiscardKey() === row.key;
  });
  const rowOtherActionBusy = computed(() => {
    const row = primaryRow();
    if (row === null) return false;
    return (
      props.discardingKey() !== null ||
      (props.stagingKey() !== null && props.stagingKey() !== row.key)
    );
  });
  const showActions = computed(
    () => hovered() || props.isExpanded() || rowConfirmingDiscard(),
  );

  return (
    <View class="w-full flex-col border-b border-border/50">
      <View
        class="h-8 w-full flex-row items-center gap-2 bg-muted/35 px-2.5"
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onFocusIn={() => hovered.set(true)}
        onFocusOut={() => hovered.set(false)}
      >
        <BaseButton
          testID={`vcs-diff-file-toggle-${meta().path}`}
          accessibilityLabel={`${props.isExpanded() ? "Collapse" : "Expand"} diff for ${meta().path}`}
          onPress={() => props.onToggleFile(meta().path)}
          class="min-w-0 flex-1 flex-row items-center gap-2 py-1 transition hover:opacity-80"
        >
          <UiIcon
            name={props.isExpanded() ? "chevronDown" : "chevronRight"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <UiBadge label={statusMeta().badge} tone={statusMeta().tone} mono />
          <Text
            testID={`vcs-diff-file-${meta().path}`}
            class="min-w-0 flex-1 truncate font-mono text-xs text-foreground select-text"
          >
            {displayPath()}
          </Text>
        </BaseButton>

        <If when={hasStaged() && props.diffScope() === "working"}>
          <Badge
            variant="outline"
            label="Staged"
            class="h-4 shrink-0 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[10px] font-normal text-emerald-700 dark:text-emerald-300"
          />
        </If>

        <If when={isBinary()}>
          <Badge
            variant="outline"
            label="Binary"
            class="h-4 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
          />
        </If>

        <If when={props.commentCount() > 0}>
          <BaseButton
            testID={`vcs-diff-file-comments-badge-${meta().path}`}
            accessibilityLabel={`${props.commentCount()} review comments on ${meta().path}`}
            onPress={() => props.onOpenCommentsDrawer(meta().path)}
            class="shrink-0 rounded active:opacity-80"
          >
            <Badge
              variant="secondary"
              label={`${props.commentCount()} ${props.commentCount() === 1 ? "comment" : "comments"}`}
              class="h-4 border border-primary/30 bg-primary/10 px-1.5 font-mono text-[10px] font-medium text-primary"
            />
          </BaseButton>
        </If>

        <If when={showActions()}>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <UiTooltip
              text="Add review comment"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="messageSquare"
                  size="xs"
                  accessibilityLabel={`Add review comment on ${meta().path}`}
                  onPress={() => props.onCommentFile(meta().path)}
                  testID={`vcs-diff-comment-file-${meta().path}`}
                />
              }
            />

            <UiTooltip
              text="Copy file path"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="copy"
                  size="xs"
                  accessibilityLabel={`Copy path ${meta().path}`}
                  onPress={() => props.onCopyPath(meta().path)}
                  testID={`vcs-diff-copy-path-${meta().path}`}
                />
              }
            />

            <If when={props.hasOnOpenFile()}>
              <UiTooltip
                text="Open in Files"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="fileCode"
                    size="xs"
                    accessibilityLabel={`Open ${meta().path} in Files`}
                    onPress={() => props.onOpenFile(meta().path)}
                    testID={`vcs-diff-open-file-${meta().path}`}
                  />
                }
              />
            </If>

            <If when={primaryRow() !== null && !rowConfirmingDiscard()}>
              <UiTooltip
                text={primaryRow()!.staged ? "Unstage file" : "Stage file"}
                side="bottom"
                trigger={
                  <UiIconButton
                    icon={primaryRow()!.staged ? "check" : "plus"}
                    size="xs"
                    active={primaryRow()!.staged}
                    accessibilityLabel={`${primaryRow()!.staged ? "Unstage" : "Stage"} ${primaryRow()!.path}`}
                    disabled={rowOtherActionBusy()}
                    onPress={() => props.onToggleStage(primaryRow()!)}
                    testID={`vcs-${primaryRow()!.staged ? "unstage" : "stage"}-${primaryRow()!.path}`}
                  />
                }
              />
              <UiTooltip
                text="Discard changes"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="rotateCcw"
                    size="xs"
                    tone="danger"
                    accessibilityLabel={`Discard changes to ${primaryRow()!.path}`}
                    disabled={rowOtherActionBusy()}
                    onPress={() => props.onRequestDiscard(primaryRow()!)}
                    testID={`vcs-discard-${primaryRow()!.path}`}
                  />
                }
              />
            </If>

            <If when={primaryRow() !== null && rowConfirmingDiscard()}>
              <Text class="shrink-0 text-[11px] text-red-600 dark:text-red-400">Discard?</Text>
              <UiIconButton
                icon="check"
                size="xs"
                tone="danger"
                accessibilityLabel={`Confirm discard changes to ${primaryRow()!.path}`}
                disabled={props.discardingKey() !== null}
                onPress={() => props.onConfirmDiscard(primaryRow()!)}
                testID={`vcs-discard-${primaryRow()!.path}`}
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel={`Cancel discard for ${primaryRow()!.path}`}
                disabled={props.discardingKey() === primaryRow()!.key}
                onPress={props.onCancelDiscard}
                testID={`vcs-cancel-discard-${primaryRow()!.path}`}
              />
            </If>
          </View>
        </If>

        <View class="shrink-0 flex-row items-center gap-1.5 pl-0.5">
          <If when={additions() > 0 || (deletions() === 0 && !isBinary())}>
            <Text class="font-mono text-[11px] tabular-nums text-emerald-600 dark:text-emerald-400">
              {`+${additions()}`}
            </Text>
          </If>
          <If when={deletions() > 0}>
            <Text class="font-mono text-[11px] tabular-nums text-rose-600 dark:text-rose-400">
              {`-${deletions()}`}
            </Text>
          </If>
        </View>
      </View>

      <If when={props.isExpanded()}>
        <Each of={[meta().path]} key={(path) => path}>
          {(path) => (
            <If
              when={hasTextDiff()}
              else={
                <View class="border-t border-border/40 bg-background px-3 py-2.5">
                  <Text class="text-xs text-muted-foreground">
                    {isBinary()
                      ? "Binary file changed — no textual diff available."
                      : "No textual diff available."}
                  </Text>
                </View>
              }
            >
              <ChangesFileDiffBody
                filePath={path()}
                patch={filePatch()}
                section={props.reviewSection()}
                layout={props.diffViewLayout}
                ignoreWhitespace={props.ignoreWhitespace}
                softWrap={props.softWrap}
                resolvedAnnotations={props.resolvedAnnotations}
                commentTarget={props.commentTarget}
                activeContextKey={props.activeContextKey}
                renderAnnotation={props.renderAnnotation}
                onRegisterRef={props.onRegisterDiffView}
                onUnregisterRef={props.onUnregisterDiffView}
                onOpenComposerFromRange={props.onOpenComposerFromRange}
                onOpenComposerFromDiffLine={props.onOpenComposerFromDiffLine}
                onLineSelectionChange={props.onLineSelectionChange}
              />
            </If>
          )}
        </Each>
      </If>
    </View>
  );
}

interface ReviewCommentTarget {
  readonly line: ReviewDiffLine;
  readonly lines: readonly ReviewDiffLine[];
  readonly contextKey: string;
}

interface GitOpFeedback {
  readonly tone: "success" | "warning" | "error" | "info";
  readonly message: string;
  readonly action?: "push_set_upstream";
}

interface PendingCheckpointRollback {
  readonly checkpoint: CheckpointRecord;
  readonly environmentId: string;
  readonly threadId: string;
}

interface RollbackThreadGate {
  readonly badge: string;
  readonly reason: string;
}

function threadRollbackGate(
  thread: ThreadShell | null,
  hasActiveRun: boolean,
): RollbackThreadGate | null {
  if (thread === null) {
    return {
      badge: "No thread",
      reason: "Select a thread before rolling back a checkpoint.",
    };
  }
  if (thread.archivedAt !== null) {
    return {
      badge: "Archived",
      reason: "Unarchive this thread before rolling back a checkpoint.",
    };
  }
  const handoff = thread.handoff;
  if (handoff !== undefined) {
    if (handoff.status === "released") {
      return {
        badge: "Read-only",
        reason: `Rollback is disabled because this thread was handed off to ${handoff.targetEnvironmentId} and is read-only here.`,
      };
    }
    if (handoff.status === "offered") {
      return {
        badge: "Handoff pending",
        reason: `Rollback is disabled while a handoff to ${handoff.targetEnvironmentId} is pending. Cancel the handoff first.`,
      };
    }
    if (handoff.status === "transferring") {
      return {
        badge: "Handoff active",
        reason: `Rollback is disabled while this thread is being handed off to ${handoff.targetEnvironmentId}.`,
      };
    }
  }
  if (
    thread.status === "running" ||
    thread.status === "waiting_approval" ||
    thread.activeRunId !== null ||
    hasActiveRun
  ) {
    return {
      badge: "Turn running",
      reason: "Wait for the current or queued turn to settle before rolling back.",
    };
  }
  return null;
}

function checkpointRollbackBlockReason(
  checkpoint: CheckpointRecord,
  threadReason: string | null,
  rollingBackCheckpointId: string | null,
): string | null {
  if (checkpoint.status === "pending") {
    return "Rollback is disabled while this checkpoint is still pending.";
  }
  if (checkpoint.status === "failed") {
    return "Rollback is disabled because this checkpoint failed.";
  }
  if (
    rollingBackCheckpointId !== null &&
    rollingBackCheckpointId !== checkpoint.id
  ) {
    return "Wait for the active checkpoint rollback to finish.";
  }
  return threadReason;
}

function describeRollbackError(error: unknown): string {
  if (error instanceof RpcHttpError) {
    const detail = sanitizeGitMessage(error.message) || error.code || "Request rejected.";
    if (error.status === 403) {
      return `Rollback rejected (${error.status}): ${detail}. Operate permission is required.`;
    }
    if (error.status === 409) {
      return `Rollback blocked (${error.status}): ${detail}`;
    }
    if (error.status === 404) {
      return `Rollback target not found (${error.status}): ${detail}`;
    }
    return `Rollback failed (${error.status}): ${detail}`;
  }
  return sanitizeGitMessage(describeError(error)) || "Checkpoint rollback failed.";
}

function resolvedAnnotationLocation(entry: ResolvedReviewAnnotation): string {
  return reviewLocationLabel({
    filePath: entry.annotation.filePath,
    lineNumber: entry.startLineNumber,
    endLineNumber: entry.lineNumber,
    repositoryName: entry.annotation.repositoryName,
    repositoryRelativePath: entry.annotation.repositoryRelativePath,
  });
}

interface VcsFileRowProps {
  row: Accessor<VcsEntryRow>;
  selectedKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  discardingKey: Accessor<string | null>;
  confirmDiscardKey: Accessor<string | null>;
  onSelect: (row: VcsEntryRow) => void;
  onToggleStage: (row: VcsEntryRow) => void;
  onDiscardRequest: (row: VcsEntryRow) => void;
  onDiscardConfirm: (row: VcsEntryRow) => void;
  onDiscardCancel: () => void;
}

function VcsFileRow(props: VcsFileRowProps) {
  const selected = computed(() => props.selectedKey() === props.row().key);
  const staging = computed(() => props.stagingKey() === props.row().key);
  const discarding = computed(() => props.discardingKey() === props.row().key);
  const confirmingDiscard = computed(
    () => props.confirmDiscardKey() === props.row().key,
  );
  const side = computed(() => (props.row().staged ? "staged" : "unstaged"));
  const otherActionBusy = computed(
    () => props.discardingKey() !== null || (props.stagingKey() !== null && !staging()),
  );

  return (
    <View
      class="h-7 rounded-md flex-row items-center gap-1 px-2 transition"
      classList={{
        "bg-accent/70": selected(),
        "hover:bg-accent/50": !selected(),
      }}
    >
      <BaseButton
        onPress={() => props.onSelect(props.row())}
        accessibilityLabel={`View diff for ${props.row().path}`}
        testID={`vcs-file-${side()}-${props.row().path}`}
        class="flex-1 min-w-0 h-7 flex-row items-center gap-2 rounded-md active:opacity-80"
      >
        <Text
          class="w-3 shrink-0 text-xs font-mono font-semibold"
          classList={vcsStatusClassList(props.row().status)}
        >
          {vcsStatusLetter(props.row().status)}
        </Text>
        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
          {props.row().path}
        </Text>
        <If when={props.row().oldPath !== undefined}>
          <Text
            class="shrink-0 truncate text-xs font-mono text-muted-foreground/70"
            style={{ maxWidth: 88 }}
          >
            {`← ${props.row().oldPath ?? ""}`}
          </Text>
        </If>
      </BaseButton>

      <If when={!confirmingDiscard()}>
        <UiIconButton
          icon={props.row().staged ? "check" : "plus"}
          size="xs"
          active={props.row().staged}
          accessibilityLabel={`${props.row().staged ? "Unstage" : "Stage"} ${props.row().path}`}
          disabled={otherActionBusy()}
          onPress={() => props.onToggleStage(props.row())}
          testID={`vcs-${props.row().staged ? "unstage" : "stage"}-${props.row().path}`}
        />
        <UiIconButton
          icon="rotateCcw"
          size="xs"
          tone="danger"
          accessibilityLabel={`Discard changes to ${props.row().path}`}
          disabled={otherActionBusy()}
          onPress={() => props.onDiscardRequest(props.row())}
          testID={`vcs-discard-${props.row().path}`}
        />
      </If>

      <If when={confirmingDiscard()}>
        <Text class="shrink-0 text-xs text-red-600 dark:text-red-400">Discard?</Text>
        <UiIconButton
          icon="check"
          size="xs"
          tone="danger"
          accessibilityLabel={`Confirm discard changes to ${props.row().path}`}
          disabled={props.discardingKey() !== null}
          onPress={() => props.onDiscardConfirm(props.row())}
          testID={`vcs-discard-${props.row().path}`}
        />
        <UiIconButton
          icon="x"
          size="xs"
          accessibilityLabel={`Cancel discard for ${props.row().path}`}
          disabled={discarding()}
          onPress={props.onDiscardCancel}
          testID={`vcs-cancel-discard-${props.row().path}`}
        />
      </If>
    </View>
  );
}

interface ReviewComposerProps {
  target: Accessor<ReviewCommentTarget | null>;
  draft: Accessor<string>;
  autoFocus: Accessor<boolean>;
  focusRequest: Accessor<number>;
  onDraftChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  onQuote: () => void;
  onOpenSource: () => void;
}

function ReviewComposer(props: ReviewComposerProps) {
  let inputRef: InputRef | null = null;
  let observedFocusRequest = props.focusRequest();
  effect(() => {
    const request = props.focusRequest();
    if (request === observedFocusRequest) return;
    observedFocusRequest = request;
    queueMicrotask(() => {
      if (request !== props.focusRequest()) return;
      inputRef?.focus();
    });
  });
  const targetLabel = computed(() => {
    const target = props.target();
    if (target === null) return "";
    return reviewLocationLabel({
      filePath: target.line.filePath ?? "",
      lineNumber: target.lines[0]?.lineNumber ?? target.line.lineNumber,
      endLineNumber: target.line.lineNumber,
      repositoryName: target.line.repositoryName,
      repositoryRelativePath: target.line.repositoryRelativePath,
    });
  });
  return (
    <View
      class="gap-1.5 border-l-2 border-primary/60 bg-primary/5 px-2 py-2"
      testID="vcs-review-composer"
    >
      <View class="flex-row items-center gap-1.5">
        <BaseButton
          onPress={props.onOpenSource}
          accessibilityLabel={`Open ${targetLabel() || "review location"} in Files`}
          testID="vcs-review-composer-open"
          class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
        >
          <UiIcon name="quote" class="size-3 shrink-0 tint-primary" />
          <Text
            class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground"
            testID="vcs-review-composer-target"
          >
            {targetLabel()}
          </Text>
        </BaseButton>
      </View>
      <BaseInput
        ref={(el) => {
          inputRef = el;
        }}
        value={props.draft()}
        onChange={({ value }) => props.onDraftChange(value)}
        onSubmit={props.onSubmit}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          if (event.key === "Escape") {
            props.onCancel();
          }
        }}
        placeholder="Add a review comment…"
        autoFocus={props.autoFocus()}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        testID="vcs-review-comment-input"
        class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
      />
      <View class="flex-row items-center justify-end gap-1.5">
        <Button
          size="xs"
          variant="ghost"
          label="Cancel"
          onPress={props.onCancel}
          testID="vcs-review-comment-cancel"
          class="h-6 px-2 text-xs"
        />
        <Button
          size="xs"
          variant="ghost"
          label="Quote"
          onPress={props.onQuote}
          testID="vcs-review-comment-quote"
          class="h-6 px-2 text-xs"
        />
        <Button
          size="xs"
          variant="default"
          label="Add comment"
          disabled={props.draft().trim() === ""}
          onPress={props.onSubmit}
          testID="vcs-review-comment-submit"
          class="h-6 px-2 text-xs"
        />
      </View>
    </View>
  );
}

export function ChangesTab(props: ChangesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const isTopicLead = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return false;
    const thread = currentStore.threads().find((entry) => entry.id === tid) ?? null;
    const project =
      thread !== null
        ? (currentStore.projects().find((entry) => entry.id === thread.projectId) ?? null)
        : null;
    return isTopicLeadScratchThread({
      threadId: tid,
      project,
      topicByLeadThread: currentStore.getTopicByLeadThreadId(tid),
    });
  });
  const activeThread = computed(() => {
    const id = threadId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === id) ?? null;
  });
  const threadBusy = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return (
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.activeRunId !== null
    );
  });
  const threadHasActiveRun = computed(() => {
    const id = threadId();
    const currentStore = store();
    if (id === null || currentStore === null) return false;
    const detail = currentStore.activeThreadDetail();
    if (detail === null || detail.thread.id !== id) return false;
    return detail.runs.some((run) => run.status === "queued" || run.status === "running");
  });
  const rollbackGate = computed(() =>
    threadRollbackGate(activeThread(), threadHasActiveRun()),
  );
  const rollbackThreadReason = computed(() => rollbackGate()?.reason ?? null);

  const status = signal<GitStatusSnapshot | null>(null);
  const notAGitRepo = signal(false);
  const checkpoints = signal<CheckpointRecord[]>([]);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const branchError = signal<string | null>(null);
  const branchBusy = signal(false);
  const newBranchOpen = signal(false);
  const newBranchName = signal("");

  const gitOpBusy = signal<"init" | "pull" | "push" | null>(null);
  const gitOpFeedback = signal<GitOpFeedback | null>(null);

  const commitMessage = signal("");
  const commitBusy = signal(false);
  const gitProgress = signal("");
  const hookLine = signal("");
  const elapsedSeconds = signal(0);
  effect(() => {
    if (!commitBusy()) return;
    const started = Date.now();
    elapsedSeconds.set(0);
    const timer = setInterval(() => elapsedSeconds.set(Math.floor((Date.now() - started) / 1000)), 1000);
    cleanup(() => clearInterval(timer));
  });
  const stackedAction = signal<GitStackedAction>("commit");
  const stageAll = signal(false);
  const fileSelectionOpen = signal(false);
  const chosenCommitPaths = signal<ReadonlySet<string>>(new Set<string>());
  const prTitle = signal("");
  const prBase = signal("");
  let stackedGeneration = 0;
  const retryAction = signal<GitStackedActionRequest | null>(null);
  const stackedResult = signal<GitStackedActionResult | null>(null);

  const diffScope = signal<GitDiffScope>("working");
  const ignoreWhitespace = signal(false);
  const splitView = signal(false);
  const wrapText = signal(true);
  const splitWrapText = signal(false);
  const effectiveWrapText = computed(() =>
    splitView() ? splitWrapText() : wrapText(),
  );
  const hideTestFiles = signal(false);
  const expandedPaths = signal<ReadonlySet<string>>(new Set());
  const fileTreeOpen = signal(false);
  const fileTreeFilterQuery = signal("");
  const collapsedTreeDirs = signal<ReadonlySet<string>>(new Set());
  const selectedTreeId = signal<string | null>(null);
  const diffPaneSize = signal(660);
  const treePaneSize = signal(220);
  const gitDrawerOpen = signal(false);
  const reviewDrawerOpen = signal(false);

  const commits = signal<GitCommitSummary[]>([]);
  const commitsLoading = signal(false);
  const commitsError = signal<string | null>(null);
  const commitsTruncated = signal(false);
  const selectedCommitSha = signal<string | null>(null);
  const branchBaseRef = signal<string | null>(null);
  const branchBaseRefs = signal<GitBranchesSnapshot | null>(null);
  const branchBaseRefsLoading = signal(false);

  const checkpointMode = signal<CheckpointDiffMode>("full_thread");
  const checkpointFromTurn = signal<number>(0);
  const checkpointToTurn = signal<number>(0);
  const selectedCheckpointRef = signal<string | null>(null);
  const checkpointCompareRef = signal<string>(WORKING_TREE_COMPARE_VALUE);
  const checkpointTurnDiff = signal<ThreadTurnDiff | null>(null);
  const checkpointRepositoryKey = signal<string | null>(null);

  const allFilesKey = "review-all";
  const completingReview = signal(false);
  const selectedKey = signal<string | null>(allFilesKey);
  const patchCache = new ReviewPatchCache();
  const reviewWindow = signal<ReviewFileWindow | null>(null);
  const diff = signal<GitFilePatch | VcsDiffSnapshot | null>(null);
  const diffLoadedKey = signal<string | null>(null);
  const loadedWorkingDiffRepo = signal<string | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);
  const detectedBaseRef = signal<string | null>(null);

  const annotations = signal<ReviewAnnotation[]>([]);
  const localComments = signal<LocalDiffComment[]>([]);
  const fileCommentDraft = signal<{
    readonly filePath: string;
    readonly side: LocalDiffCommentSide;
    readonly startLine: string;
    readonly endLine: string;
    readonly body: string;
  } | null>(null);
  const fileCommentError = signal<string | null>(null);
  const editingCommentId = signal<string | null>(null);
  const editingCommentKind = signal<"annotation" | "local" | null>(null);
  const editingCommentDraft = signal("");
  const reviewHydratedKey = signal<string | null>(null);
  const commentTarget = signal<ReviewCommentTarget | null>(null);
  const commentDraft = signal("");
  const composerAutoFocus = signal(true);
  const composerFocusRequest = signal(0);
  const detachedDraft = signal<ReviewSessionDraft | null>(null);
  const reviewOpenNotice = signal<string | null>(null);
  const localReviewWrite = computed(() => reviewWriteStatus(environmentId()));
  const reviewBusy = signal(false);

  const stagingKey = signal<string | null>(null);
  const discardingKey = signal<string | null>(null);
  const confirmDiscardKey = signal<string | null>(null);
  const pendingPush = signal<{
    env: string; tid: string; branch: string; label: string; proceed: () => void;
    feature?: () => void;
  } | null>(null);
  let pushGeneration = 0;
  const pendingRollback = signal<PendingCheckpointRollback | null>(null);
  const rollingBackId = signal<string | null>(null);
  const rollbackError = signal<string | null>(null);
  const rollbackSuccess = signal<string | null>(null);

  let generation = 0;
  let diffGeneration = 0;
  let activeDiffController: AbortController | null = null;
  let activeDiffKeyBox: { key: string; readonly originalKey: string; provisionalBranch: boolean } | null = null;
  let commitsGeneration = 0;
  let activeCommitsController: AbortController | null = null;
  let branchBaseRefsGeneration = 0;
  let reviewGeneration = 0;
  let reviewHydrationGeneration = 0;
  let sourceOpenGeneration = 0;
  let activeSourceOpenController: AbortController | null = null;
  let rollbackGeneration = 0;
  let rollbackInFlight = false;
  let commentOriginKey: string | null = null;
  let rangeAnchorLine: ReviewDiffLine | null = null;
  let rangeAnchorContextKey: string | null = null;
  let rangeEndpointLine: ReviewDiffLine | null = null;
  let rangeEndpointContextKey: string | null = null;
  let pendingLineFocusKey: string | null = null;
  let reviewContextInitialized = false;
  let lastReviewContextKey: string | null = null;
  let lastCommitFileContext: string | null = null;
  let activeDraftAnchor: ReviewAnnotation | null = null;
  const selectedDiffRange = signal<ScopedDiffLineRange | null>(null);
  let lastDraftRestoreState: {
    readonly scopeKey: string;
    readonly diff: GitFilePatch | VcsDiffSnapshot | null;
    readonly loadedKey: string | null;
    readonly loading: boolean;
    readonly error: string | null;
    readonly current: boolean;
    readonly hasSelection: boolean;
  } | null = null;
  let diffListRef: ListRef | null = null;
  const diffViewRefsByPath = new Map<string, DiffViewRef>();

  let mounted = true;
  let lifecycleState: ChangesLifecycleState = lifecycle();
  let autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRefresh: {
    readonly mode: ChangesRefreshMode;
    readonly controller: AbortController;
  } | null = null;
  let lastRefreshCompletedAt = 0;
  let receivingVcs = false;
  let lastRepoScopeKey: string | null = null;
  let switchSettling = false;
  let pendingSwitchSnapshot: VcsStatusSnapshot | null = null;
  const CHANGES_THREAD_SWITCH_REFRESH_DELAY_MS = 120;

  const repoScopeKeyForThread = (env: string | null, tid: string | null): string | null => {
    if (env === null || tid === null) return null;
    const currentStore = untracked(() => store());
    const thread = currentStore?.threads().find((entry) => entry.id === tid);
    const threadRoot = thread?.workspace?.rootPath;
    if (typeof threadRoot === "string" && threadRoot !== "") {
      return JSON.stringify([env, threadRoot]);
    }
    if (thread !== undefined) {
      const project = currentStore?.projects().find((entry) => entry.id === thread.projectId);
      if (project !== undefined && project.workspaceRoot !== "") {
        return JSON.stringify([env, project.workspaceRoot]);
      }
    }
    return null;
  };

  const rows = computed(() => vcsEntryRows(status()));
  const commitFileCandidates = computed(() => selectableCommitFiles(status()));
  const selectedCommitPaths = computed(() =>
    orderedSelectedCommitPaths(chosenCommitPaths(), commitFileCandidates()),
  );
  const explicitCommitFilePaths = computed(() =>
    fileSelectionOpen() ? selectedCommitPaths() : undefined,
  );
  const explicitCommitSelectionEmpty = computed(
    () => fileSelectionOpen() && selectedCommitPaths().length === 0,
  );
  const allCommitFilesSelected = computed(
    () =>
      commitFileCandidates().length > 0 &&
      selectedCommitPaths().length === commitFileCandidates().length,
  );
  const unstagedRows = computed(() => rows().filter((row) => !row.staged));
  const stagedRows = computed(() => rows().filter((row) => row.staged));
  const visibleUnstagedRows = computed(() =>
    diffScope() === "staged" ? [] : unstagedRows(),
  );
  const visibleStagedRows = computed(() =>
    diffScope() === "unstaged" ? [] : stagedRows(),
  );
  const visibleRows = computed(() =>
    diffScope() === "staged"
      ? visibleStagedRows()
      : diffScope() === "unstaged"
        ? visibleUnstagedRows()
        : rows(),
  );
  const showingFileList = computed(() => isFileListScope(diffScope()));
  const workspaceRoot = computed(() => {
    const fromThread = activeThread()?.workspace?.rootPath;
    if (typeof fromThread === "string" && fromThread !== "") return fromThread;
    return status()?.rootPath ?? "";
  });
  const currentBranchName = (): string | null => {
    const fromStatus = status()?.branch;
    if (fromStatus !== undefined && fromStatus !== "") return fromStatus;
    const fromBranches = branches()?.current;
    if (fromBranches !== undefined && fromBranches !== "") return fromBranches;
    return null;
  };
  const currentBranch = computed(currentBranchName);
  const checkpointRepositoryView = computed(() =>
    checkpointRepositoryDiffView(
      checkpointTurnDiff(),
      checkpointRepositoryKey(),
      checkpointRootFolderName(status()?.rootPath ?? null),
    ),
  );
  const checkpointRepositoryOptions = computed(() =>
    checkpointRepositoryItems(checkpointRepositoryView()),
  );
  const checkpointRepositoryLabel = computed(() =>
    checkpointRepositoryTriggerLabel(checkpointRepositoryView()),
  );
  const buildDiffRequestKey = (
    scope: GitDiffScope,
    options: {
      readonly path?: string;
      readonly staged?: boolean;
      readonly targetRef?: string;
      readonly baseRef?: string;
      readonly checkpointSegment?: "full_thread" | "turn_range" | "refs";
      readonly fromTurnCount?: number;
      readonly toTurnCount?: number;
    } = {},
  ): string | null => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return null;
    const turnRange = options.checkpointSegment === "turn_range";
    return reviewDiffSourceKey({
      environmentId: env,
      threadId: tid,
      scope,
      path: options.path ?? null,
      staged: options.staged === true,
      targetRef: options.targetRef ?? null,
      baseRef: options.baseRef ?? null,
      checkpointMode:
        scope === "checkpoint" ? (options.checkpointSegment ?? null) : null,
      branch:
        scope === "branch_base" || isFileListScope(scope)
          ? currentBranchName()
          : null,
      fromTurnCount: turnRange ? (options.fromTurnCount ?? null) : null,
      toTurnCount: turnRange ? (options.toTurnCount ?? null) : null,
      ignoreWhitespace: ignoreWhitespace(),
    });
  };
  const expectedDiffKey = computed(() => {
    const scope = diffScope();
    if (environmentId() === null || threadId() === null) return null;
    if (isFileListScope(scope)) {
      const key = selectedKey();
      if (key === null) return null;
      if (key === allFilesKey) return buildDiffRequestKey(scope, {});
      const separator = key.indexOf(":");
      const path = separator === -1 ? key : key.slice(separator + 1);
      return buildDiffRequestKey(scope, {
        path,
        staged: key.startsWith("staged:"),
      });
    }
    if (scope === "branch_base") {
      const base = branchBaseRef();
      return buildDiffRequestKey(scope, base !== null ? { baseRef: base } : {});
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      if (sha === null) return null;
      return buildDiffRequestKey(scope, { targetRef: sha });
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      return buildDiffRequestKey("checkpoint", { checkpointSegment: "full_thread" });
    }
    if (mode === "turn_range") {
      return buildDiffRequestKey("checkpoint", {
        checkpointSegment: "turn_range",
        fromTurnCount: checkpointFromTurn(),
        toTurnCount: checkpointToTurn(),
      });
    }
    const target = selectedCheckpointRef();
    if (target === null) return null;
    const compare = checkpointCompareRef();
    return buildDiffRequestKey("checkpoint", {
      checkpointSegment: "refs",
      targetRef: target,
      ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== target
        ? { baseRef: compare }
        : {}),
    });
  });
  const diffIsCurrent = computed(() => {
    const current = diff();
    const loadedKey = diffLoadedKey();
    if (current === null || loadedKey === null) return false;
    if (loadedKey === expectedDiffKey()) return true;
    if (diffScope() !== "working" || selectedKey() !== allFilesKey) return false;
    const loadedRepo = loadedWorkingDiffRepo();
    if (loadedRepo === null) return false;
    const currentRepo = repoScopeKeyForThread(environmentId(), threadId());
    return currentRepo !== null && currentRepo === loadedRepo;
  });
  const displayDiff = computed<GitFilePatch | VcsDiffSnapshot | null>(() => {
    if (!diffIsCurrent()) return null;
    const base = diff();
    if (base === null) return null;
    if (diffScope() === "checkpoint" && checkpointMode() !== "refs") {
      const turnDiff = checkpointTurnDiff();
      if (turnDiff === null) return base;
      const view = checkpointRepositoryView();
      return {
        scope: "checkpoint",
        staged: false,
        ignoreWhitespace: ignoreWhitespace(),
        patch: view.patch,
        truncated: view.truncated,
        binary: false,
      };
    }
    return base;
  });
  const expandedPatch = signal<string | null>(null);
  const expanding = signal(false);
  const expansionError = signal<string | null>(null);
  let expansionController: AbortController | null = null;
  const expandableFile = computed<ReviewDiffFileContentsInput | null>(() => {
    const base = displayDiff();
    if (!base || base.truncated || base.binary) return null;
    const scope = diffScope();
    if (isFileListScope(scope) && selectedKey() !== allFilesKey) {
      const paths = reviewWorkspacePaths(base.patch);
      if (!paths || (base.path !== paths.newPath && base.path !== paths.oldPath)) return null;
      return { ...paths, scope, headRef: null, baseRef: null,
        changeType: paths.oldPath === paths.newPath ? "change" : "rename-changed" };
    }
    const w = reviewWindow();
    if (!w || w.key !== expectedDiffKey() || completingReview() ||
        !/^@@ /m.test(base.patch.split("\ndiff --git ", 1)[0] ?? "")) return null;
    const file = w.metadata.files?.[w.start];
    if (!file || file.binary || file.changeType === "new" || file.changeType === "deleted") return null;
    return {
      scope: w.metadata.scope, headRef: w.metadata.headRef ?? null, baseRef: w.metadata.mergeBase ?? null,
      oldPath: file.previousPath ?? file.path, newPath: file.path, changeType: file.changeType,
    };
  });
  const toggleExpansion = async () => {
    if (expandedPatch() !== null) {
      expandedPatch.set(null);
      return;
    }
    const env = environmentId(), tid = threadId(), w = reviewWindow();
    const file = expandableFile(), base = displayDiff();
    if (!env || !tid || !file || !base || expanding()) return;
    const controller = new AbortController();
    expansionController = controller;
    expansionError.set(null);
    expanding.set(true);
    const current = () => mounted && !controller.signal.aborted && w === reviewWindow() &&
      base === displayDiff() && env === environmentId() && tid === threadId();
    try {
      const contents = await props.registry.fetchReviewFileContents(env, tid, file, controller.signal);
      if (current()) expandedPatch.set(expandReviewPatch(base.patch, contents,
        "ignoreWhitespace" in base ? base.ignoreWhitespace : false));
    } catch (error) {
      if (current()) expansionError.set(sanitizeGitMessage(describeError(error)));
    } finally {
      if (expansionController === controller) {
        expansionController = null;
        expanding.set(false);
      }
    }
  };
  const rawReviewPatchSections = computed(() => {
    if (!diffIsCurrent()) return [];
    const base = diff();
    if (base === null) return [];
    if (diffScope() === "checkpoint" && checkpointMode() !== "refs") {
      const turnDiff = checkpointTurnDiff();
      if (turnDiff === null) {
        return [{ patch: base.patch, fallbackPath: base.path ?? null }];
      }
      return checkpointRepositoryView().shownSections.map((section) => ({
        patch: section.diff,
        repositoryKey: section.key,
        repositoryName: section.name,
        repositoryRelativePath: section.relativePath,
      }));
    }
    return [{ patch: expandedPatch() ?? base.patch, fallbackPath: base.path ?? null }];
  });
  const changesModel = computed(() => {
    const scope = diffScope();
    const currentDiff = diffIsCurrent() ? (diff() as Partial<VcsDiffSnapshot> | null) : null;
    const w = reviewWindow();
    const windowFiles =
      w?.key === expectedDiffKey()
        ? (w.metadata.files ?? currentDiff?.files ?? null)
        : (currentDiff?.files ?? null);
    const statusRowsForList =
      isFileListScope(scope) && selectedKey() === allFilesKey && !diffLoading()
        ? visibleRows()
        : null;
    return buildChangesDiffModel({
      sections: rawReviewPatchSections(),
      metadataFiles: windowFiles,
      statusRows: statusRowsForList,
      hideTestFiles: hideTestFiles(),
      filterQuery: fileTreeFilterQuery(),
      includeCombinedPatch: false,
    });
  });
  const reviewPatchSections = computed(() => changesModel().reviewSections);
  const reviewDiffLines = computed(() =>
    parseReviewPatchSections(reviewPatchSections()),
  );
  const showDiffStats = computed(() => {
    if (changesModel().visibleEntries.length === 0) return false;
    if (
      diffScope() === "checkpoint" &&
      checkpointMode() !== "refs" &&
      checkpointRepositoryView().isEmpty
    ) {
      return false;
    }
    return true;
  });
  const diffStats = computed(() => ({
    additions: changesModel().totalAdditions,
    deletions: changesModel().totalDeletions,
  }));
  const diffEntriesByPath = computed(() => {
    const map = new Map<string, ChangesDiffFileEntry>();
    for (const entry of changesModel().visibleEntries) {
      map.set(entry.path, entry);
    }
    return map;
  });
  const statusRowsByPath = computed(() => {
    const map = new Map<string, VcsEntryRow[]>();
    for (const row of visibleRows()) {
      const list = map.get(row.path);
      if (list) list.push(row);
      else map.set(row.path, [row]);
    }
    return map;
  });
  const builtTree = computed(() => buildPrDiffTree(changesModel().treeFiles));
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
  const allDiffFilesCollapsed = computed(() => {
    const visible = changesModel().visibleEntries;
    if (visible.length === 0) return false;
    const expanded = expandedPaths();
    return visible.every((entry) => !expanded.has(entry.path));
  });
  const selectedStaged = computed(
    () => selectedKey()?.startsWith("staged:") === true,
  );
  const selectedPath = computed(() => {
    const key = selectedKey();
    if (key === null) return null;
    const separator = key.indexOf(":");
    return separator === -1 ? key : key.slice(separator + 1);
  });
  const diffBaseRef = computed(() => {
    const patch = diff();
    if (patch === null) return null;
    const snapshot = patch as Partial<VcsDiffSnapshot>;
    return typeof snapshot.baseRef === "string" && snapshot.baseRef !== ""
      ? snapshot.baseRef
      : null;
  });
  const reviewSectionByPath = computed(() => {
    const map = new Map<string, RawPatchSectionInput>();
    const entries = changesModel().visibleEntries;
    const sections = changesModel().reviewSections;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const section = sections[i];
      if (entry && section) map.set(entry.path, section);
    }
    return map;
  });
  const diffViewLayout = computed<DiffLayout>(() => (splitView() ? "split" : "unified"));
  const branchItems = computed(() => {
    const snapshot = branches();
    const items = (snapshot?.branches ?? []).map((branch) => ({
      value: branch.name,
      title: branch.name,
    }));
    const current = currentBranch();
    if (current !== null && !items.some((item) => item.value === current)) {
      items.unshift({ value: current, title: current });
    }
    return items;
  });
  const branchBaseRefItems = computed(() => {
    const snapshot = branchBaseRefs() ?? branches();
    const current = currentBranch();
    const items: Array<{ value: string; title: string }> = [
      { value: AUTOMATIC_BASE_REF_VALUE, title: "Automatic" },
    ];
    const seen = new Set<string>();
    for (const branch of snapshot?.branches ?? []) {
      if (branch.name === "" || seen.has(branch.name)) continue;
      if (branch.name === current && !branch.isRemote) continue;
      seen.add(branch.name);
      items.push({ value: branch.name, title: branch.name });
    }
    const selected = branchBaseRef();
    if (selected !== null && !seen.has(selected)) {
      items.push({ value: selected, title: selected });
    }
    return items;
  });
  const commitItems = computed(() =>
    commits().map((entry) => ({
      value: entry.sha,
      title: `${entry.shortSha} — ${entry.subject}`,
    })),
  );
  const selectedCommit = computed(() => {
    const sha = selectedCommitSha();
    if (sha === null) return null;
    return commits().find((entry) => entry.sha === sha) ?? null;
  });
  const capturedCheckpoints = computed(() =>
    checkpoints().filter((entry) => entry.status === "captured"),
  );
  const checkpointItems = computed(() =>
    capturedCheckpoints().map((entry) => ({
      value: entry.gitRef,
      title: `${entry.gitRef} (${formatClock(entry.createdAt)})`,
    })),
  );
  // The server indexes checkpoints by terminal run ordinal. Missing captures
  // leave holes and must never renumber a later run.
  const checkpointTurns = computed(() => {
    const detail = store()?.activeThreadDetail();
    if (!detail || detail.thread.id !== threadId()) return [];
    const byRun = new Map(capturedCheckpoints().map((cp) => [cp.runId, cp] as const));
    return detail.runs.flatMap((run) => {
      const cp = byRun.get(run.id);
      if (!cp || run.ordinal <= 0 || run.status === "queued" || run.status === "running") return [];
      return [{ ordinal: run.ordinal, createdAt: cp.createdAt }];
    }).sort((a, b) => a.ordinal - b.ordinal);
  });
  const lastCheckpointTurn = computed(() => {
    const turns = checkpointTurns();
    return turns[turns.length - 1]?.ordinal ?? 0;
  });
  const checkpointTurnItems = computed(() => [
    { value: "0", title: "Turn 0 (base)" },
    ...checkpointTurns().map(({ ordinal, createdAt }) => ({
      value: String(ordinal),
      title: `Turn ${ordinal} (${formatClock(createdAt)})`,
    })),
  ]);
  const checkpointCompareItems = computed(() => {
    const target = selectedCheckpointRef();
    return [
      { value: WORKING_TREE_COMPARE_VALUE, title: "Working Tree" },
      ...capturedCheckpoints()
        .filter((entry) => entry.gitRef !== target)
        .map((entry) => ({
          value: entry.gitRef,
          title: `${entry.gitRef} (${formatClock(entry.createdAt)})`,
        })),
    ];
  });
  const hasDiffSelection = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) return selectedKey() !== null;
    if (scope === "branch_base") return true;
    if (scope === "commit") return selectedCommitSha() !== null;
    if (checkpointMode() === "refs") return selectedCheckpointRef() !== null;
    return capturedCheckpoints().length > 0;
  });
  const diffHeaderTitle = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) return selectedKey() === allFilesKey ? "All changes" : selectedPath() ?? "";
    if (scope === "branch_base") {
      const base = branchBaseRef() ?? detectedBaseRef() ?? diffBaseRef();
      return base !== null ? `HEAD vs ${base}` : "Branch vs Base";
    }
    if (scope === "commit") {
      const commit = selectedCommit();
      return commit !== null
        ? `${commit.shortSha} — ${commit.subject}`
        : shortCommit(selectedCommitSha());
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      const td = checkpointTurnDiff();
      const total = lastCheckpointTurn();
      const to = td !== null ? td.toTurnCount : total;
      return `Full thread (turns 0 → ${to})`;
    }
    if (mode === "turn_range") {
      return `Turns ${checkpointFromTurn()} → ${checkpointToTurn()}`;
    }
    const target = selectedCheckpointRef() ?? "";
    const compare = checkpointCompareRef();
    return compare !== WORKING_TREE_COMPARE_VALUE
      ? `${compare} → ${target}`
      : `${target} vs Working Tree`;
  });
  const diffHeaderBadge = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) {
      if (selectedKey() === allFilesKey) return diffScopeLabel(scope);
      if (scope === "working") return selectedStaged() ? "Staged · Working" : "Unstaged · Working";
      return selectedStaged() ? "Staged" : "Unstaged";
    }
    return diffScopeLabel(scope);
  });

  const activeReviewContext = computed<ReviewAnnotationContext | null>(() => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return null;
    const scope = diffScope();
    const checkpointRepositoryFilterActive =
      scope === "checkpoint" && checkpointMode() !== "refs";
    const selectedSection = checkpointRepositoryFilterActive
      ? checkpointRepositoryView().selectedSection
      : null;
    const repositoryKey = selectedSection?.key ?? null;
    const repositoryName = selectedSection?.name ?? null;
    const repositoryRelativePath = selectedSection?.relativePath ?? null;
    const root = workspaceRoot();
    const whitespace = ignoreWhitespace();
    const branch = currentBranch() ?? "";
    const baseContext = {
      environmentId: env,
      threadId: tid,
      scope,
      repositoryKey,
      repositoryName,
      repositoryRelativePath,
    };
    if (scope === "working" || scope === "staged" || scope === "unstaged") {
      return {
        ...baseContext,
        key: JSON.stringify(["review-v1", env, tid, root, scope, branch, whitespace]),
        label: diffScopeLabel(scope),
        targetRef: null,
        baseRef: null,
      };
    }
    if (scope === "branch_base") {
      const chosenBase = branchBaseRef() ?? "";
      const base = branchBaseRef() ?? detectedBaseRef() ?? "";
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          scope,
          branch,
          chosenBase,
          base,
          whitespace,
        ]),
        label: base === "" ? "Branch vs Base" : `Branch vs Base · ${base}`,
        targetRef: branch === "" ? null : branch,
        baseRef: base === "" ? null : base,
      };
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      const commit = selectedCommit();
      const label =
        commit !== null
          ? `Commit ${commit.shortSha} — ${commit.subject}`
          : sha !== null
            ? `Commit ${shortCommit(sha)}`
            : "Commit";
      return {
        ...baseContext,
        key: JSON.stringify(["review-v1", env, tid, root, scope, sha ?? "", whitespace]),
        label,
        targetRef: sha,
        baseRef: null,
      };
    }
    const mode = checkpointMode();
    if (mode === "refs") {
      const target = selectedCheckpointRef() ?? "";
      const compare = checkpointCompareRef();
      const compareLabel =
        compare === WORKING_TREE_COMPARE_VALUE ? "Working Tree" : compare;
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          "checkpoint",
          "refs",
          target,
          compare,
          whitespace,
        ]),
        label: `Checkpoint · ${target === "" ? "None" : target} vs ${compareLabel}`,
        targetRef: target === "" ? null : target,
        baseRef: compare === WORKING_TREE_COMPARE_VALUE ? null : compare,
      };
    }
    if (mode === "turn_range") {
      const from = checkpointFromTurn();
      const to = checkpointToTurn();
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          "checkpoint",
          "turn_range",
          from,
          to,
          whitespace,
        ]),
        label: `Checkpoint · Turns ${from} → ${to}`,
        targetRef: `${from}..${to}`,
        baseRef: null,
      };
    }
    const to = checkpointTurnDiff()?.toTurnCount ?? lastCheckpointTurn();
    return {
      ...baseContext,
      key: JSON.stringify([
        "review-v1",
        env,
        tid,
        root,
        "checkpoint",
        "full_thread",
        to,
        whitespace,
      ]),
      label: `Checkpoint · Full thread (turns 0 → ${to})`,
      targetRef: null,
      baseRef: null,
    };
  });
  const activeReviewAnnotations = computed(() => {
    const context = activeReviewContext();
    if (context === null) return [];
    const selectedRepository =
      diffScope() === "checkpoint" && checkpointMode() !== "refs"
        ? checkpointRepositoryView().selectedKey
        : null;
    return annotations().filter((annotation) => {
      if (
        annotation.contextKey !== context.key ||
        annotation.context.environmentId !== context.environmentId ||
        annotation.context.threadId !== context.threadId
      ) {
        return false;
      }
      if (selectedRepository !== null && annotation.repositoryKey !== selectedRepository) {
        return false;
      }
      return true;
    });
  });
  const resolvedActiveAnnotations = computed(() => {
    const active = activeReviewAnnotations();
    if (active.length === 0) return [];
    return resolveReviewAnnotations(active, reviewDiffLines());
  });
  const resolvedAnnotationById = computed(() => {
    const map = new Map<string, ResolvedReviewAnnotation>();
    for (const entry of resolvedActiveAnnotations()) {
      map.set(entry.annotation.id, entry);
    }
    return map;
  });
  const totalReviewCount = computed(
    () => activeReviewAnnotations().length + localComments().length,
  );
  const fileCommentCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const annotation of activeReviewAnnotations()) {
      counts.set(
        annotation.filePath,
        (counts.get(annotation.filePath) ?? 0) + 1,
      );
    }
    for (const [filePath, count] of countLocalDiffCommentsByFile(localComments())) {
      counts.set(filePath, (counts.get(filePath) ?? 0) + count);
    }
    return counts;
  });
  const fileCommentPreviewSnippet = computed(() => {
    const draft = fileCommentDraft();
    if (draft === null) return "";
    const parsedRange = parseLineRangeInput(draft.startLine, draft.endLine);
    if (parsedRange === null) return "";
    const entry = diffEntriesByPath().get(draft.filePath);
    if (!entry || entry.binary || entry.patch.trim() === "") return "";
    return extractDiffLineSnippet(
      entry.patch,
      draft.side,
      parsedRange.startLine,
      parsedRange.endLine,
    );
  });
  const canSendReview = computed(() => {
    const hasAnchored = activeReviewAnnotations().length > 0;
    const hasLocal = localComments().length > 0;
    if (!hasAnchored && !hasLocal) return false;
    if (environmentId() === null || threadId() === null || reviewBusy()) return false;
    if (diffLoading() || diffError() !== null) return false;
    if (hasAnchored && !diffIsCurrent()) return false;
    return true;
  });
  const detachedDraftLocation = computed(() => {
    const draft = detachedDraft();
    if (draft === null) return "";
    const anchor = draft.anchor;
    return reviewLocationLabel({
      filePath: anchor.filePath,
      lineNumber: anchor.lines[0]?.lineNumber ?? anchor.lineNumber,
      endLineNumber: anchor.lineNumber,
      repositoryName: anchor.repositoryName,
      repositoryRelativePath: anchor.repositoryRelativePath,
    });
  });
  const reviewListKey = computed(
    () =>
      `${activeReviewContext()?.key ?? ""}\u0000${checkpointRepositoryKey() ?? ""}\u0000${selectedKey() ?? ""}`,
  );
  // Key the virtualized List on repo/scope/selection rather than threadId so
  // switching threads inside the same working tree reuses the existing List
  // instance instead of tearing down and remounting every visible row.
  const changesListKey = computed(() =>
    JSON.stringify([
      environmentId(),
      workspaceRoot(),
      diffScope(),
      checkpointRepositoryKey() ?? "",
      selectedKey() ?? "",
    ]),
  );

  const revealDraft = () => {
    const target = commentTarget();
    if (!target || !target.line.filePath || target.line.lineNumber === null) return;
    const key = target.line.annotationKey;
    const side: DiffSide = target.line.side ?? "new";
    const lineZero = Math.max(0, target.line.lineNumber - 1);
    const filePath = target.line.filePath;
    const context = reviewListKey();
    const index = changesModel().visibleEntries.findIndex((entry) => entry.path === filePath);
    if (index !== -1) {
      if (!untracked(() => expandedPaths()).has(filePath)) {
        const next = new Set(untracked(() => expandedPaths()));
        next.add(filePath);
        expandedPaths.set(next);
      }
      diffListRef?.scrollToIndex({ index, viewPosition: 0, animated: false });
    }
    queueMicrotask(() => {
      if (
        !mounted ||
        context !== reviewListKey() ||
        commentTarget()?.line.annotationKey !== key
      ) {
        return;
      }
      diffViewRefsByPath.get(filePath)?.revealLine(side, lineZero, {
        vertical: "center",
        animated: false,
      });
    });
  };

  const registerFileDiffView = (filePath: string, ref: DiffViewRef) => {
    diffViewRefsByPath.set(filePath, ref);
    if (commentTarget()?.line.filePath === filePath) {
      untracked(revealDraft);
    }
  };

  const unregisterFileDiffView = (filePath: string) => {
    diffViewRefsByPath.delete(filePath);
  };

  const toggleDiffFileExpanded = (filePath: string) => {
    selectedTreeId.set(`file:${filePath}`);
    const next = new Set(expandedPaths());
    if (next.has(filePath)) next.delete(filePath);
    else next.add(filePath);
    expandedPaths.set(next);
  };

  const toggleAllDiffFiles = () => {
    const visible = changesModel().visibleEntries;
    if (visible.length === 0) return;
    if (allDiffFilesCollapsed()) {
      expandedPaths.set(new Set(visible.map((entry) => entry.path)));
    } else {
      expandedPaths.set(new Set());
    }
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
    }
    const index = changesModel().visibleEntries.findIndex((entry) => entry.path === filePath);
    if (index !== -1) {
      diffListRef?.scrollToIndex({ index, viewPosition: 0 });
    }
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

  const copyFilePath = (path: string) => {
    void Clipboard.writeText(path).then(
      () => toast.success("File path copied"),
      () => toast.error("Failed to copy file path."),
    );
  };

  const abortActiveDiffRequest = () => {
    completingReview.set(false);
    expansionController?.abort();
    expansionController = null;
    expanding.set(false);
    expandedPatch.set(null);
    expansionError.set(null);
    if (activeDiffController !== null) {
      activeDiffController.abort();
      activeDiffController = null;
    }
  };

  const resetCommentTarget = () => {
    commentTarget.set(null);
    commentDraft.set("");
    selectedDiffRange.set(null);
    for (const ref of diffViewRefsByPath.values()) {
      ref.setSelectedLines(null);
    }
    commentOriginKey = null;
    rangeAnchorLine = null;
    rangeAnchorContextKey = null;
    rangeEndpointLine = null;
    rangeEndpointContextKey = null;
    pendingLineFocusKey = null;
    activeDraftAnchor = null;
  };

  const abortSourceOpen = () => {
    sourceOpenGeneration += 1;
    if (activeSourceOpenController !== null) {
      activeSourceOpenController.abort();
      activeSourceOpenController = null;
    }
    reviewOpenNotice.set(null);
  };

  const draftScopeKeyFor = (context: ReviewAnnotationContext) => ({
    environmentId: context.environmentId,
    threadId: context.threadId,
    contextKey: context.key,
    repositoryScopeKey: context.repositoryKey,
  });

  const createDraftAnchor = (
    context: ReviewAnnotationContext,
    target: ReviewCommentTarget,
  ): ReviewAnnotation | null =>
    createReviewAnnotation({
      id: "review-draft",
      context,
      line: target.line,
      selection: target.lines,
      comment: "",
      allowEmptyComment: true,
    });

  const persistOpenDraft = (
    context: ReviewAnnotationContext,
    target: ReviewCommentTarget,
    text: string,
  ) => {
    if (activeDraftAnchor === null) {
      activeDraftAnchor = createDraftAnchor(context, target);
    }
    if (activeDraftAnchor === null) return;
    saveReviewSessionDraft({
      ...draftScopeKeyFor(context),
      anchor: activeDraftAnchor,
      text,
    });
  };

  const persistCurrentDraftText = (text: string) => {
    const context = activeReviewContext();
    const target = commentTarget();
    if (context === null || target === null || target.contextKey !== context.key) {
      return;
    }
    persistOpenDraft(context, target, text);
  };

  const changeCommentDraft = (value: string) => {
    commentDraft.set(value);
    persistCurrentDraftText(value);
  };

  const discardCommentDraft = () => {
    const context = activeReviewContext();
    if (context !== null) {
      removeReviewSessionDraft(draftScopeKeyFor(context));
    }
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const clearSelectedDiff = () => {
    abortActiveDiffRequest();
    selectedKey.set(null);
    reviewWindow.set(null);
    diff.set(null);
    diffLoadedKey.set(null);
    checkpointTurnDiff.set(null);
    checkpointRepositoryKey.set(null);
    diffError.set(null);
    resetCommentTarget();
    diffGeneration += 1;
    diffLoading.set(false);
  };

  const resetCommits = () => {
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    commitsGeneration += 1;
    commits.set([]);
    commitsLoading.set(false);
    commitsError.set(null);
    commitsTruncated.set(false);
    selectedCommitSha.set(null);
  };

  const loadBranchBaseRefs = async () => {
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++branchBaseRefsGeneration;
    branchBaseRefsLoading.set(true);
    try {
      const snapshot = await props.registry.listVcsBranches(env, tid, undefined, {
        refKind: "all",
        limit: 500,
      });
      if (
        mine !== branchBaseRefsGeneration ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      branchBaseRefs.set(snapshot);
    } catch {
      // Automatic base comparison remains usable when ref listing fails.
    } finally {
      if (mine === branchBaseRefsGeneration) branchBaseRefsLoading.set(false);
    }
  };

  const loadScopedDiff = async (
    scope: GitDiffScope,
    options?: {
      path?: string;
      staged?: boolean;
      targetRef?: string;
      baseRef?: string;
      provisionalBranch?: boolean;
    },
    page?: { window: ReviewFileWindow; start: number; previous: number[] },
  ) => {
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const requestKey = buildDiffRequestKey(scope, {
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.staged !== undefined ? { staged: options.staged } : {}),
      ...(options?.targetRef !== undefined ? { targetRef: options.targetRef } : {}),
      ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
      ...(scope === "checkpoint" ? { checkpointSegment: "refs" as const } : {}),
    });
    const allFiles = isFileListScope(scope) && options?.path === undefined;
    const trackedFirst = allFiles && scope !== "staged" && !page;
    const deferred = allFiles || scope === "commit" || scope === "branch_base";
    const prior = untracked(() => reviewWindow());
    if (page && (prior !== page.window || page.window.key !== requestKey)) return;
    if (prior?.key !== requestKey) reviewWindow.set(null);
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    const keyBox =
      requestKey !== null
        ? {
            key: requestKey,
            originalKey: requestKey,
            provisionalBranch: options?.provisionalBranch === true,
          }
        : null;
    activeDiffKeyBox = keyBox;
    diff.set(null);
    diffLoadedKey.set(null);
    diffError.set(null);
    abortSourceOpen();
    resetCommentTarget();
    diffLoading.set(true);
    try {
      let patch = page?.window.metadata ?? await props.registry.fetchVcsDiff(
        env,
        tid,
        options?.path ?? "",
        options?.staged ?? false,
        controller.signal,
        {
          scope,
          metadataOnly: deferred,
          trackedOnly: trackedFirst,
          includeFileFingerprints: deferred,
          ...(options?.targetRef !== undefined ? { targetRef: options.targetRef } : {}),
          ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
          ignoreWhitespace: ignoreWhitespace(),
        },
      );
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid ||
        keyBox === null ||
        expectedDiffKey() !== keyBox.key
      ) {
        return;
      }
      if (deferred) {
        const metadata = patch;
        const priorPath = prior?.key === keyBox.key ? prior.metadata.files?.[prior.start]?.path : undefined;
        const start = page?.start ?? (priorPath ? Math.max(0, metadata.files?.findIndex(f => f.path === priorPath) ?? 0) : 0);
        const result = await readReviewWindow(props.registry, env, tid, metadata, start, controller.signal, patchCache);
        if (mine !== diffGeneration || controller.signal.aborted || !mounted ||
            environmentId() !== env || threadId() !== tid || expectedDiffKey() !== keyBox.key) return;
        patch = result.snapshot;
        reviewWindow.set({ key: keyBox.key, metadata, start, end: result.end, previous: page?.previous ?? [] });
        if (trackedFirst && metadata.incomplete) {
          completingReview.set(true);
          if (result.end > start) {
            diff.set(patch);
            diffLoadedKey.set(keyBox.key);
            loadedWorkingDiffRepo.set(
              scope === "working" && selectedKey() === allFilesKey
                ? repoScopeKeyForThread(env, tid)
                : null,
            );
            diffLoading.set(false);
          }
          const current = () => mine === diffGeneration && !controller.signal.aborted && mounted &&
            environmentId() === env && threadId() === tid && expectedDiffKey() === keyBox.key;
          const response = await props.registry.fetchVcsDiff(env, tid, "", false, controller.signal, {
            scope, metadataOnly: true, includeFileFingerprints: true,
            completionToken: metadata.completionToken, completionDelta: true,
            ignoreWhitespace: metadata.ignoreWhitespace,
          });
          if (!current()) return;
          const full = completeReviewMetadata(metadata, response);
          if (response.completionMode === "unchanged" && result.end > start) {
            reviewWindow.set({ key: keyBox.key, metadata: full, start, end: result.end, previous: [] });
            return;
          }
          const fullStart = priorPath ? Math.max(0, full.files?.findIndex(f => f.path === priorPath) ?? 0) : 0;
          const replacement = await readReviewWindow(props.registry, env, tid, full, fullStart, controller.signal, patchCache);
          if (!current()) return;
          patch = replacement.snapshot;
          reviewWindow.set({ key: keyBox.key, metadata: full, start: fullStart, end: replacement.end, previous: [] });
        }
      }
      if (scope === "branch_base") {
        const snapshot = page?.window.metadata ?? reviewWindow()?.metadata ?? patch;
        detectedBaseRef.set(
          typeof snapshot.baseRef === "string" && snapshot.baseRef !== ""
            ? snapshot.baseRef
            : null,
        );
      }
      diff.set(patch);
      diffLoadedKey.set(keyBox.key);
      loadedWorkingDiffRepo.set(
        scope === "working" && selectedKey() === allFilesKey
          ? repoScopeKeyForThread(env, tid)
          : null,
      );
    } catch (fetchError) {
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      diffError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeDiffController === controller) {
        activeDiffController = null;
        activeDiffKeyBox = null;
      }
      if (mine === diffGeneration) {
        completingReview.set(false);
        diffLoading.set(false);
      }
    }
  };

  const visibleWindow = computed(() => {
    const w = reviewWindow();
    return w?.key === expectedDiffKey() && (w?.metadata.files?.length ?? 0) > 1 ? w : null;
  });
  const windowItems = computed(() => (visibleWindow()?.metadata.files ?? []).map((file, index) => ({
    value: String(index),
    title: file.path + (file.binary ? " · binary" : `  +${file.additions} −${file.deletions}`),
  })));
  const moveWindow = (start: number, back = false) => {
    const w = visibleWindow();
    if (!w || diffLoading() || completingReview() || start < 0 || start >= windowItems().length || w.start === start) return;
    const previous = back ? w.previous.slice(0, -1) : [...w.previous.slice(-63), w.start];
    const options = w.metadata.scope === "commit"
      ? { targetRef: w.metadata.targetRef }
      : w.metadata.scope === "branch_base" ? { baseRef: branchBaseRef() ?? undefined } : undefined;
    void loadScopedDiff(w.metadata.scope, options, { window: w, start, previous });
  };

  const loadCheckpointTurnDiff = async (
    mode: "full_thread" | "turn_range",
    range?: { fromTurnCount: number; toTurnCount: number },
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const fromTurnCount =
      mode === "turn_range" ? (range?.fromTurnCount ?? checkpointFromTurn()) : null;
    const toTurnCount =
      mode === "turn_range" ? (range?.toTurnCount ?? checkpointToTurn()) : null;
    const requestKey = buildDiffRequestKey("checkpoint", {
      checkpointSegment: mode,
      ...(mode === "turn_range"
        ? {
            fromTurnCount: fromTurnCount ?? 0,
            toTurnCount: toTurnCount ?? 0,
          }
        : {}),
    });
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    diff.set(null);
    diffLoadedKey.set(null);
    diffError.set(null);
    abortSourceOpen();
    resetCommentTarget();
    diffLoading.set(true);
    try {
      const turnDiff = await props.registry.fetchCheckpointTurnDiff(
        env,
        tid,
        mode === "full_thread"
          ? { fullThread: true, ignoreWhitespace: ignoreWhitespace() }
          : {
              fromTurnCount: fromTurnCount ?? 0,
              toTurnCount: toTurnCount ?? 0,
              ignoreWhitespace: ignoreWhitespace(),
            },
        controller.signal,
      );
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid ||
        requestKey === null ||
        expectedDiffKey() !== requestKey
      ) {
        return;
      }
      checkpointTurnDiff.set(turnDiff);
      checkpointRepositoryKey.set(
        reconcileCheckpointRepositoryKey(
          turnDiff,
          checkpointRepositoryKey(),
          checkpointRootFolderName(status()?.rootPath ?? null),
        ),
      );
      diff.set({
        scope: "checkpoint",
        staged: false,
        ignoreWhitespace: ignoreWhitespace(),
        patch: turnDiff.diff,
        truncated: turnDiff.truncated,
        binary: false,
      });
      diffLoadedKey.set(requestKey);
    } catch (fetchError) {
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      diffError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeDiffController === controller) activeDiffController = null;
      if (mine === diffGeneration) diffLoading.set(false);
    }
  };

  const reloadActiveDiff = () => {
    const scope = diffScope();
    if (isFileListScope(scope)) {
      if (visibleRows().length === 0) {
        abortActiveDiffRequest();
        reviewWindow.set(null);
        diff.set(null);
        diffLoadedKey.set(null);
        diffError.set(null);
        diffLoading.set(false);
        return;
      }
      if (selectedKey() !== allFilesKey) {
        selectedKey.set(allFilesKey);
      }
      void loadScopedDiff(scope);
      return;
    }
    if (scope === "branch_base") {
      const base = branchBaseRef();
      void loadScopedDiff("branch_base", base !== null ? { baseRef: base } : undefined);
      return;
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      if (sha !== null) {
        void loadScopedDiff("commit", { targetRef: sha });
      }
      return;
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      if (capturedCheckpoints().length > 0) {
        void loadCheckpointTurnDiff("full_thread");
      }
      return;
    }
    if (mode === "turn_range") {
      if (capturedCheckpoints().length > 0) {
        void loadCheckpointTurnDiff("turn_range", {
          fromTurnCount: checkpointFromTurn(),
          toTurnCount: checkpointToTurn(),
        });
      }
      return;
    }
    const cpRef = selectedCheckpointRef();
    if (cpRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: cpRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== cpRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const loadCommits = async (reloadDiff: boolean) => {
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    const mine = ++commitsGeneration;
    const controller = new AbortController();
    activeCommitsController = controller;
    commitsLoading.set(true);
    commitsError.set(null);
    try {
      const snapshot = await props.registry.listVcsCommits(
        env,
        tid,
        REVIEW_COMMITS_LIMIT + 1,
        controller.signal,
      );
      if (
        mine !== commitsGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      const truncated = snapshot.commits.length > REVIEW_COMMITS_LIMIT;
      const visibleCommits = truncated
        ? snapshot.commits.slice(0, REVIEW_COMMITS_LIMIT)
        : snapshot.commits;
      commitsTruncated.set(truncated);
      commits.set(visibleCommits);
      const currentSha = selectedCommitSha();
      const stillValid =
        currentSha !== null &&
        visibleCommits.some((entry) => entry.sha === currentSha);
      const nextSha = stillValid ? currentSha : (visibleCommits[0]?.sha ?? null);
      selectedCommitSha.set(nextSha);
      if (diffScope() === "commit") {
        if (nextSha !== null && (reloadDiff || nextSha !== currentSha)) {
          void loadScopedDiff("commit", { targetRef: nextSha });
        } else if (nextSha === null) {
          abortActiveDiffRequest();
          diff.set(null);
          diffLoadedKey.set(null);
          diffError.set(null);
          diffGeneration += 1;
          diffLoading.set(false);
        }
      }
    } catch (fetchError) {
      if (
        mine !== commitsGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      commitsError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeCommitsController === controller) activeCommitsController = null;
      if (mine === commitsGeneration) commitsLoading.set(false);
    }
  };

  const setScope = (next: GitDiffScope) => {
    if (diffScope() === next) return;
    diffScope.set(next);
    expandedPaths.set(new Set());
    fileTreeFilterQuery.set("");
    collapsedTreeDirs.set(new Set());
    selectedTreeId.set(null);
    resetCommentTarget();
    diffError.set(null);

    if (isFileListScope(next)) {
      selectedKey.set(allFilesKey);
      const nextRows =
        next === "staged"
          ? stagedRows()
          : next === "unstaged"
            ? unstagedRows()
            : rows();
      if (nextRows.length === 0) {
        abortActiveDiffRequest();
        reviewWindow.set(null);
        diff.set(null);
        diffLoadedKey.set(null);
        diffLoading.set(false);
        return;
      }
      void loadScopedDiff(next);
      return;
    }

    if (next === "branch_base") {
      void loadBranchBaseRefs();
      const base = branchBaseRef();
      void loadScopedDiff("branch_base", base !== null ? { baseRef: base } : undefined);
      return;
    }

    if (next === "commit") {
      if (commits().length > 0) {
        const nextSha = selectedCommitSha() ?? commits()[0]?.sha ?? null;
        selectedCommitSha.set(nextSha);
        if (nextSha !== null) {
          void loadScopedDiff("commit", { targetRef: nextSha });
        }
      }
      void loadCommits(commits().length === 0);
      return;
    }

    const available = capturedCheckpoints();
    const currentRef = selectedCheckpointRef();
    const stillValid =
      currentRef !== null && available.some((entry) => entry.gitRef === currentRef);
    const nextRef = stillValid ? currentRef : (available[0]?.gitRef ?? null);
    selectedCheckpointRef.set(nextRef);
    if (checkpointCompareRef() === nextRef) {
      checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    }
    const count = lastCheckpointTurn();
    if (checkpointToTurn() === 0 || checkpointToTurn() > count) {
      checkpointToTurn.set(count);
    }
    if (checkpointFromTurn() > checkpointToTurn()) {
      checkpointFromTurn.set(0);
    }
    if (available.length === 0) {
      diff.set(null);
      diffLoadedKey.set(null);
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      return;
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      void loadCheckpointTurnDiff("full_thread");
    } else if (mode === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", {
        fromTurnCount: checkpointFromTurn(),
        toTurnCount: checkpointToTurn(),
      });
    } else if (nextRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: nextRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== nextRef
          ? { baseRef: compare }
          : {}),
      });
    } else {
      diff.set(null);
      diffLoadedKey.set(null);
    }
  };

  const setCheckpointMode = (next: CheckpointDiffMode) => {
    if (checkpointMode() === next) return;
    checkpointMode.set(next);
    diffError.set(null);
    if (diffScope() !== "checkpoint") return;
    const available = capturedCheckpoints();
    if (available.length === 0) {
      diff.set(null);
      diffLoadedKey.set(null);
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      return;
    }
    if (next === "full_thread") {
      void loadCheckpointTurnDiff("full_thread");
      return;
    }
    if (next === "turn_range") {
      const count = lastCheckpointTurn();
      const to = checkpointToTurn() === 0 || checkpointToTurn() > count ? count : checkpointToTurn();
      const from = checkpointFromTurn() > to ? 0 : checkpointFromTurn();
      checkpointFromTurn.set(from);
      checkpointToTurn.set(to);
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: from, toTurnCount: to });
      return;
    }
    const currentRef = selectedCheckpointRef() ?? available[0]?.gitRef ?? null;
    selectedCheckpointRef.set(currentRef);
    if (currentRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: currentRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== currentRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const selectCheckpointFromTurn = (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    checkpointFromTurn.set(parsed);
    let to = checkpointToTurn();
    if (parsed > to) {
      to = parsed;
      checkpointToTurn.set(to);
    }
    if (diffScope() === "checkpoint" && checkpointMode() === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: parsed, toTurnCount: to });
    }
  };

  const selectCheckpointToTurn = (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    checkpointToTurn.set(parsed);
    let from = checkpointFromTurn();
    if (from > parsed) {
      from = parsed;
      checkpointFromTurn.set(from);
    }
    if (diffScope() === "checkpoint" && checkpointMode() === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: from, toTurnCount: parsed });
    }
  };

  const toggleIgnoreWhitespace = () => {
    ignoreWhitespace.update((value) => !value);
    if (hasDiffSelection()) {
      reloadActiveDiff();
    }
  };

  const selectCommit = (sha: string) => {
    if (selectedCommitSha() === sha) return;
    if (!commits().some((entry) => entry.sha === sha)) return;
    selectedCommitSha.set(sha);
    if (diffScope() === "commit") {
      void loadScopedDiff("commit", { targetRef: sha });
    }
  };

  const selectBranchBaseRef = (value: string) => {
    const next = value === AUTOMATIC_BASE_REF_VALUE ? null : value;
    if (branchBaseRef() === next) return;
    branchBaseRef.set(next);
    if (diffScope() === "branch_base") {
      void loadScopedDiff("branch_base", next !== null ? { baseRef: next } : undefined);
    }
  };

  const selectCheckpoint = (gitRef: string) => {
    if (selectedCheckpointRef() === gitRef) return;
    selectedCheckpointRef.set(gitRef);
    if (checkpointCompareRef() === gitRef) {
      checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    }
    if (diffScope() === "checkpoint") {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: gitRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== gitRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const selectCheckpointCompare = (compareRef: string) => {
    if (checkpointCompareRef() === compareRef) return;
    checkpointCompareRef.set(compareRef);
    const target = selectedCheckpointRef();
    if (diffScope() === "checkpoint" && target !== null) {
      void loadScopedDiff("checkpoint", {
        targetRef: target,
        ...(compareRef !== WORKING_TREE_COMPARE_VALUE && compareRef !== target
          ? { baseRef: compareRef }
          : {}),
      });
    }
  };

  const selectCheckpointRepository = (value: string) => {
    const next = value === ALL_REPOSITORIES_KEY ? null : value;
    if (checkpointRepositoryKey() === next) return;
    if (
      next !== null &&
      !checkpointRepositoryView().repositorySections.some(
        (section) => section.key === next,
      )
    ) {
      return;
    }
    checkpointRepositoryKey.set(next);
    abortSourceOpen();
    resetCommentTarget();
    detachedDraft.set(null);
    diffError.set(null);
  };

  const refreshKeyOf = (env: string, tid: string) => `${env}\u0000${tid}`;

  function clearAutoRefreshTimer() {
    if (autoRefreshTimer !== null) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function backgroundRefreshMutationBusy(): boolean {
    return (
      gitOpBusy() !== null ||
      commitBusy() ||
      branchBusy() ||
      stagingKey() !== null ||
      discardingKey() !== null ||
      rollingBackId() !== null ||
      rollbackInFlight ||
      pendingRollback() !== null
    );
  }

  function ensureAutoRefreshScheduled(delay = CHANGES_AUTO_REFRESH_INTERVAL_MS) {
    if (!mounted || isTopicLead() || receivingVcs || autoRefreshTimer !== null || activeRefresh !== null) return;
    if (!isChangesRefreshVisible(lifecycleState)) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const key = refreshKeyOf(env, tid);
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if (!mounted || !isChangesRefreshVisible(lifecycleState)) return;
      const currentEnv = environmentId();
      const currentTid = threadId();
      if (currentEnv === null || currentTid === null) return;
      if (refreshKeyOf(currentEnv, currentTid) !== key) return;
      void refresh("background");
    }, Math.max(0, delay));
  }

  async function refresh(mode: ChangesRefreshMode = "manual", pushed?: VcsStatusSnapshot): Promise<boolean> {
    if (!mounted || isTopicLead()) return false;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return false;
    if (
      mode === "background" &&
      !canStartBackgroundChangesRefresh({
        lifecycle: lifecycleState,
        refreshInFlight: activeRefresh !== null,
        mutationBusy: backgroundRefreshMutationBusy(),
      })
    ) {
      ensureAutoRefreshScheduled(CHANGES_AUTO_REFRESH_INTERVAL_MS);
      return false;
    }
    clearAutoRefreshTimer();
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
    }
    const mine = ++generation;
    const controller = new AbortController();
    const active = { mode, controller } as const;
    activeRefresh = active;
    if (mode === "manual") {
      loading.set(true);
      error.set(null);
    }
    const parallelDiffBox = untracked((): { provisionalBranch: boolean } | null => {
      if (mode !== "manual" || pushed) return null;
      const scope = diffScope();
      const provisionalBranch = currentBranchName() === null;
      if (isFileListScope(scope)) {
        if (selectedKey() !== allFilesKey) selectedKey.set(allFilesKey);
        void loadScopedDiff(scope, { provisionalBranch });
        return { provisionalBranch };
      }
      if (scope === "branch_base") {
        const base = branchBaseRef();
        void loadScopedDiff("branch_base", {
          ...(base !== null ? { baseRef: base } : {}),
          provisionalBranch,
        });
        return { provisionalBranch };
      }
      return null;
    });
    const startDiffInParallel = parallelDiffBox !== null;
    const provisionalDiffKey =
      parallelDiffBox?.provisionalBranch === true ? activeDiffKeyBox?.originalKey ?? null : null;
    let branchFetchError: string | null = null;
    const branchesPromise = pushed ? Promise.resolve(pushed.branches) : Promise.resolve()
      .then(() => props.registry.listVcsBranches(env, tid, controller.signal))
      .catch((fetchError) => {
        if (controller.signal.aborted) return null;
        const msg = describeError(fetchError);
        if (!isNotAGitRepoError(msg)) branchFetchError = msg;
        return null;
      });
    try {
      const [nextStatus, nextCheckpoints, nextBranches] = pushed
        ? [pushed.status, pushed.checkpoints, pushed.branches] as const
        : await Promise.all([
        props.registry.fetchVcsStatus(env, tid, controller.signal),
        props.registry.fetchCheckpoints(env, tid, controller.signal),
        branchesPromise,
      ]);
      if (
        mine !== generation ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return false;
      }
      // A mutation or rollback confirmation may have started after this poll.
      if (mode === "background" && backgroundRefreshMutationBusy()) return false;
      if (pushed) props.registry.observeVcsBranch(env, tid, nextStatus);
      lastRefreshCompletedAt = Date.now();
      if (isStatusNotRepo(nextStatus)) {
        if (startDiffInParallel) {
          abortActiveDiffRequest();
          diff.set(null);
          diffLoadedKey.set(null);
          diffLoading.set(false);
        }
        const hadRepo = status() !== null || !notAGitRepo();
        if (hadRepo) status.set(null);
        if (!notAGitRepo()) notAGitRepo.set(true);
        if (mode === "manual" || !sameCheckpoints(checkpoints(), nextCheckpoints)) {
          checkpoints.set(nextCheckpoints);
        }
        if (branches() !== null) branches.set(null);
        branchError.set(null);
        if (mode === "manual" || error() !== null) error.set(null);
        return true;
      }
      const wasNotAGitRepo = notAGitRepo();
      if (wasNotAGitRepo) notAGitRepo.set(false);
      const previousStatus = status();
      const branchHeadChanged =
        previousStatus !== null &&
        (previousStatus.branch !== nextStatus.branch ||
          previousStatus.headCommit !== nextStatus.headCommit);
      if (wasNotAGitRepo || !sameGitStatus(previousStatus, nextStatus)) {
        status.set(nextStatus);
      }
      if (provisionalDiffKey !== null && previousStatus === null) {
        const resolvedKey = expectedDiffKey();
        if (resolvedKey !== null && resolvedKey !== provisionalDiffKey) {
          if (activeDiffKeyBox?.key === provisionalDiffKey && activeDiffKeyBox.provisionalBranch) {
            activeDiffKeyBox.key = resolvedKey;
            activeDiffKeyBox.provisionalBranch = false;
          }
          const currentWindow = reviewWindow();
          if (currentWindow?.key === provisionalDiffKey) {
            reviewWindow.set({ ...currentWindow, key: resolvedKey });
          }
          if (diffLoadedKey() === provisionalDiffKey) {
            diffLoadedKey.set(resolvedKey);
          }
        }
      }
      const refsMoved = nextBranches?.refsRevision !== undefined &&
        nextBranches.refsRevision !== branches()?.refsRevision;
      const checkpointsChanged = !sameCheckpoints(checkpoints(), nextCheckpoints);
      if (mode === "manual" || checkpointsChanged) {
        checkpoints.set(nextCheckpoints);
      }
      if (mode === "manual") {
        branches.set(nextBranches);
        branchError.set(branchFetchError);
      } else if (
        nextBranches !== null &&
        (branches() === null || !sameGitBranches(branches(), nextBranches))
      ) {
        branches.set(nextBranches);
      }
      if (error() !== null) error.set(null);

      if (diffScope() === "commit") {
        if (mode === "manual") {
          void loadCommits(true);
        } else if (branchHeadChanged && !commitsLoading() && commits().length > 0) {
          resetCommits();
          clearSelectedDiff();
        }
      } else if (diffScope() === "branch_base") {
        if (mode === "manual") {
          void loadBranchBaseRefs();
          if (!startDiffInParallel) reloadActiveDiff();
        } else if (refsMoved) {
          void loadBranchBaseRefs();
        }
      } else if (diffScope() === "checkpoint") {
        const captured = nextCheckpoints.filter((entry) => entry.status === "captured");
        const currentRef = selectedCheckpointRef();
        const nextRef =
          currentRef !== null && captured.some((entry) => entry.gitRef === currentRef)
            ? currentRef
            : (captured[0]?.gitRef ?? null);
        if (nextRef !== currentRef) {
          selectedCheckpointRef.set(nextRef);
          if (mode === "background") clearSelectedDiff();
        }
        if (checkpointToTurn() > lastCheckpointTurn()) {
          checkpointToTurn.set(lastCheckpointTurn());
        }
        if (checkpointFromTurn() > checkpointToTurn()) {
          checkpointFromTurn.set(0);
        }
        if (mode === "manual" && captured.length > 0) {
          reloadActiveDiff();
        }
      } else if (mode === "manual") {
        if (!startDiffInParallel) {
          reloadActiveDiff();
        } else if (isFileListScope(diffScope()) && visibleRows().length === 0) {
          abortActiveDiffRequest();
          reviewWindow.set(null);
          diff.set(null);
          diffLoadedKey.set(null);
          diffError.set(null);
          diffLoading.set(false);
        }
      }

      if (mode === "background" && isFileListScope(diffScope())) {
        if (branchHeadChanged || !sameGitStatus(previousStatus, nextStatus)) {
          reloadActiveDiff();
        }
      }
      return true;
    } catch (fetchError) {
      if (
        mine !== generation ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return false;
      }
      if (mode === "manual") {
        const msg = describeError(fetchError);
        if (isNotAGitRepoError(msg)) {
          if (status() !== null) status.set(null);
          if (!notAGitRepo()) notAGitRepo.set(true);
          branches.set(null);
          branchError.set(null);
          error.set(null);
        } else {
          error.set(msg);
        }
      }
      return false;
    } finally {
      if (mine === generation) {
        if (activeRefresh === active) activeRefresh = null;
        if (mode === "manual") loading.set(false);
        if (mounted) ensureAutoRefreshScheduled(CHANGES_AUTO_REFRESH_INTERVAL_MS);
      }
    }
  }

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const topicLead = isTopicLead();
    clearAutoRefreshTimer();
    abortActiveDiffRequest();
    abortSourceOpen();
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    const nextRepoScopeKey = topicLead ? null : repoScopeKeyForThread(env, tid);
    const sameWorkingRepo =
      !topicLead &&
      nextRepoScopeKey !== null &&
      lastRepoScopeKey !== null &&
      nextRepoScopeKey === lastRepoScopeKey &&
      untracked(diffScope) === "working" &&
      untracked(status) !== null;
    lastRepoScopeKey = nextRepoScopeKey;
    pendingSwitchSnapshot = null;
    switchSettling = !topicLead && env !== null && tid !== null;
    lastRefreshCompletedAt = 0;
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    branchBaseRefsGeneration += 1;
    reviewGeneration += 1;
    reviewHydrationGeneration += 1;
    rollbackGeneration += 1;
    rollbackInFlight = false;
    reviewContextInitialized = false;
    lastReviewContextKey = null;
    commentOriginKey = null;
    rangeAnchorLine = null;
    rangeAnchorContextKey = null;
    rangeEndpointLine = null;
    rangeEndpointContextKey = null;
    pendingLineFocusKey = null;
    const nextAnnotations =
      env !== null && tid !== null
        ? listReviewSessionAnnotations(env, tid)
        : [];
    batch(() => {
      if (!untracked(composerAutoFocus)) composerAutoFocus.set(true);
      if (untracked(reviewOpenNotice) !== null) reviewOpenNotice.set(null);
      if (!sameWorkingRepo) {
        if (untracked(status) !== null) status.set(null);
        if (untracked(notAGitRepo)) notAGitRepo.set(false);
        if (untracked(branches) !== null) branches.set(null);
        if (untracked(commits).length > 0) commits.set([]);
        if (untracked(commitsTruncated)) commitsTruncated.set(false);
        if (untracked(diff) !== null) diff.set(null);
        if (untracked(diffLoadedKey) !== null) diffLoadedKey.set(null);
        if (untracked(loadedWorkingDiffRepo) !== null) loadedWorkingDiffRepo.set(null);
        if (untracked(detectedBaseRef) !== null) detectedBaseRef.set(null);
      } else if (
        untracked(selectedKey) === allFilesKey &&
        untracked(diff) !== null &&
        untracked(diffLoadedKey) !== null
      ) {
        // Re-key the cached working-tree diff onto the new thread in the same
        // repo so diffIsCurrent() stays true and changesModel() does not
        // recompute 2,000+ entries synchronously during the click frame.
        const nextWorkingKey = untracked(() => buildDiffRequestKey("working", {}));
        if (nextWorkingKey !== null && untracked(diffLoadedKey) !== nextWorkingKey) {
          diffLoadedKey.set(nextWorkingKey);
        }
        if (untracked(loadedWorkingDiffRepo) !== nextRepoScopeKey) {
          loadedWorkingDiffRepo.set(nextRepoScopeKey);
        }
      }
      if (untracked(checkpoints).length > 0) checkpoints.set([]);
      if (untracked(loading)) loading.set(false);
      if (untracked(error) !== null) error.set(null);
      if (untracked(actionError) !== null) actionError.set(null);
      if (untracked(branchError) !== null) branchError.set(null);
      if (untracked(branchBusy)) branchBusy.set(false);
      if (untracked(newBranchOpen)) newBranchOpen.set(false);
      if (untracked(newBranchName) !== "") newBranchName.set("");
      if (untracked(gitOpBusy) !== null) gitOpBusy.set(null);
      if (untracked(gitOpFeedback) !== null) gitOpFeedback.set(null);
      if (untracked(pendingPush) !== null) pendingPush.set(null);
      if (untracked(retryAction) !== null) retryAction.set(null);
      if (untracked(commitMessage) !== "") commitMessage.set("");
      if (untracked(commitBusy)) commitBusy.set(false);
      if (untracked(stackedAction) !== "commit") stackedAction.set("commit");
      if (untracked(stageAll)) stageAll.set(false);
      if (untracked(fileSelectionOpen)) fileSelectionOpen.set(false);
      if (untracked(chosenCommitPaths).size > 0) chosenCommitPaths.set(new Set());
      if (untracked(prTitle) !== "") prTitle.set("");
      if (untracked(prBase) !== "") prBase.set("");
      if (untracked(stackedResult) !== null) stackedResult.set(null);
      if (untracked(diffScope) !== "working") diffScope.set("working");
      if (untracked(commitsLoading)) commitsLoading.set(false);
      if (untracked(commitsError) !== null) commitsError.set(null);
      if (untracked(selectedCommitSha) !== null) selectedCommitSha.set(null);
      if (untracked(branchBaseRef) !== null) branchBaseRef.set(null);
      if (untracked(branchBaseRefs) !== null) branchBaseRefs.set(null);
      if (untracked(branchBaseRefsLoading)) branchBaseRefsLoading.set(false);
      if (untracked(checkpointMode) !== "full_thread") checkpointMode.set("full_thread");
      if (untracked(checkpointFromTurn) !== 0) checkpointFromTurn.set(0);
      if (untracked(checkpointToTurn) !== 0) checkpointToTurn.set(0);
      if (untracked(selectedCheckpointRef) !== null) selectedCheckpointRef.set(null);
      if (untracked(checkpointCompareRef) !== WORKING_TREE_COMPARE_VALUE) {
        checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
      }
      if (untracked(checkpointTurnDiff) !== null) checkpointTurnDiff.set(null);
      if (untracked(checkpointRepositoryKey) !== null) checkpointRepositoryKey.set(null);
      if (untracked(hideTestFiles)) hideTestFiles.set(false);
      if (untracked(expandedPaths).size > 0) expandedPaths.set(new Set());
      if (untracked(fileTreeOpen)) fileTreeOpen.set(false);
      if (untracked(fileTreeFilterQuery) !== "") fileTreeFilterQuery.set("");
      if (untracked(collapsedTreeDirs).size > 0) collapsedTreeDirs.set(new Set());
      if (untracked(selectedTreeId) !== null) selectedTreeId.set(null);
      if (untracked(gitDrawerOpen)) gitDrawerOpen.set(false);
      if (untracked(reviewDrawerOpen)) reviewDrawerOpen.set(false);
      if (untracked(selectedKey) !== allFilesKey) selectedKey.set(allFilesKey);
      if (untracked(reviewWindow) !== null) reviewWindow.set(null);
      if (untracked(diffError) !== null) diffError.set(null);
      if (untracked(diffLoading)) diffLoading.set(false);
      if (untracked(reviewHydratedKey) !== null) reviewHydratedKey.set(null);
      if (nextAnnotations.length > 0 || untracked(annotations).length > 0) {
        annotations.set(nextAnnotations);
      }
      if (untracked(localComments).length > 0) localComments.set([]);
      if (untracked(fileCommentDraft) !== null) fileCommentDraft.set(null);
      if (untracked(fileCommentError) !== null) fileCommentError.set(null);
      if (untracked(editingCommentId) !== null) editingCommentId.set(null);
      if (untracked(editingCommentKind) !== null) editingCommentKind.set(null);
      if (untracked(editingCommentDraft) !== "") editingCommentDraft.set("");
      if (untracked(commentTarget) !== null) commentTarget.set(null);
      if (untracked(commentDraft) !== "") commentDraft.set("");
      if (untracked(detachedDraft) !== null) detachedDraft.set(null);
      if (untracked(reviewBusy)) reviewBusy.set(false);
      if (untracked(stagingKey) !== null) stagingKey.set(null);
      if (untracked(discardingKey) !== null) discardingKey.set(null);
      if (untracked(confirmDiscardKey) !== null) confirmDiscardKey.set(null);
      if (untracked(pendingRollback) !== null) pendingRollback.set(null);
      if (untracked(rollingBackId) !== null) rollingBackId.set(null);
      if (untracked(rollbackError) !== null) rollbackError.set(null);
      if (untracked(rollbackSuccess) !== null) rollbackSuccess.set(null);
    });
    pushGeneration += 1;
    stackedGeneration += 1;
    patchCache.clear();
    activeDraftAnchor = null;
    lastDraftRestoreState = null;
    const hydrationGeneration = reviewHydrationGeneration;
    if (env !== null && tid !== null && !topicLead) {
      const switchGen = generation;
      const markHydrated = () => {
        if (
          !mounted ||
          hydrationGeneration !== reviewHydrationGeneration ||
          environmentId() !== env ||
          threadId() !== tid
        ) {
          return;
        }
        batch(() => {
          const refreshed = listReviewSessionAnnotations(env, tid);
          if (refreshed.length > 0 || untracked(annotations).length > 0) {
            annotations.set(refreshed);
          }
          reviewHydratedKey.set(JSON.stringify([env, tid]));
        });
      };
      void hydrateReviewSession(env).then(markHydrated, markHydrated);
      void loadLocalDiffComments(env, tid).then((loaded) => {
        if (
          !mounted ||
          hydrationGeneration !== reviewHydrationGeneration ||
          environmentId() !== env ||
          threadId() !== tid
        ) {
          return;
        }
        if (loaded.length > 0 || untracked(localComments).length > 0) {
          localComments.set(loaded);
        }
      });
      // Defer the thread-switch VCS refresh slightly so Timeline and Sidebar
      // paint first without competing with a large repository diff rebuild.
      const switchRefreshTimer = setTimeout(() => {
        switchSettling = false;
        const buffered = pendingSwitchSnapshot;
        pendingSwitchSnapshot = null;
        if (
          !mounted ||
          generation !== switchGen ||
          environmentId() !== env ||
          threadId() !== tid
        ) {
          return;
        }
        if (buffered !== null) {
          void refresh("background", buffered);
        } else {
          void refresh(sameWorkingRepo ? "background" : "manual");
        }
      }, CHANGES_THREAD_SWITCH_REFRESH_DELAY_MS);
      cleanup(() => {
        clearTimeout(switchRefreshTimer);
      });
    }
  });

  // Remote storage events update confirmed annotations only; an open composer
  // draft, selection and detached draft stay exactly where this page left them.
  effect(() => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const refresh = () => {
      if (!mounted || environmentId() !== env || threadId() !== tid) return;
      annotations.set(listReviewSessionAnnotations(env, tid));
    };
    const unsubscribe = subscribeReviewSessionAnnotations(env, refresh);
    refresh();
    cleanup(() => unsubscribe());
  });

  cleanup(() => {
    mounted = false;
    clearAutoRefreshTimer();
    abortActiveDiffRequest();
    abortSourceOpen();
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    branchBaseRefsGeneration += 1;
    reviewGeneration += 1;
    rollbackGeneration += 1;
    reviewHydrationGeneration += 1;
    pendingLineFocusKey = null;
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
  });

  effect(() => {
    const candidates = commitFileCandidates();
    const current = untracked(() => chosenCommitPaths());
    const next = pruneCommitFileSelection(current, candidates);
    if (next !== current) {
      untracked(() => chosenCommitPaths.set(next));
    }
  });

  effect(() => {
    const contextKey = JSON.stringify([
      environmentId(),
      threadId(),
      workspaceRoot(),
      status()?.branch ?? branches()?.current ?? null,
    ]);
    if (lastCommitFileContext === null) {
      lastCommitFileContext = contextKey;
      return;
    }
    if (lastCommitFileContext === contextKey) return;
    lastCommitFileContext = contextKey;
    untracked(() => {
      fileSelectionOpen.set(false);
      chosenCommitPaths.set(new Set());
    });
  });

  effect(() => {
    const key = activeReviewContext()?.key ?? null;
    if (!reviewContextInitialized) {
      reviewContextInitialized = true;
      lastReviewContextKey = key;
      return;
    }
    if (lastReviewContextKey === key) return;
    lastReviewContextKey = key;
    untracked(() => {
      abortSourceOpen();
      resetCommentTarget();
      detachedDraft.set(null);
    });
  });

  effect(() => {
    const context = activeReviewContext();
    const currentDiff = diff();
    const loadedKey = diffLoadedKey();
    const loading = diffLoading();
    const error = diffError();
    const current = diffIsCurrent();
    const selection = hasDiffSelection();
    const lines = reviewDiffLines();
    const env = environmentId();
    const tid = threadId();
    const hydratedKey = reviewHydratedKey();
    if (
      context === null ||
      env === null ||
      tid === null ||
      hydratedKey !== JSON.stringify([env, tid])
    ) {
      return;
    }
    const scopeKey = JSON.stringify([
      env,
      tid,
      hydratedKey,
      context.key,
      context.repositoryKey,
    ]);
    const previous = lastDraftRestoreState;
    if (
      previous !== null &&
      previous.scopeKey === scopeKey &&
      previous.diff === currentDiff &&
      previous.loadedKey === loadedKey &&
      previous.loading === loading &&
      previous.error === error &&
      previous.current === current &&
      previous.hasSelection === selection
    ) {
      return;
    }
    lastDraftRestoreState = {
      scopeKey,
      diff: currentDiff,
      loadedKey,
      loading,
      error,
      current,
      hasSelection: selection,
    };
    const draftScope = {
      environmentId: context.environmentId,
      threadId: context.threadId,
      contextKey: context.key,
      repositoryScopeKey: context.repositoryKey,
    };
    untracked(() => {
      const stored = loadReviewSessionDraft(draftScope);
      if (stored === null) {
        detachedDraft.set(null);
        return;
      }
      if (loading || !selection) {
        detachedDraft.set(null);
        return;
      }
      if (!current || lines.length === 0) {
        detachedDraft.set(stored);
        if (commentTarget() !== null) resetCommentTarget();
        return;
      }
      const resolved = resolveReviewAnnotations([stored.anchor], lines)[0];
      if (
        resolved !== undefined &&
        resolved.status !== "unresolved" &&
        resolved.line !== null &&
        resolved.resolvedLines.length > 0
      ) {
        const targetLine =
          resolved.resolvedLines[resolved.resolvedLines.length - 1]!;
        const copyLine = (line: ReviewDiffLine): ReviewDiffLine => ({
          ...line,
          contextBefore: [...line.contextBefore],
          contextAfter: [...line.contextAfter],
        });
        const firstResolved = resolved.resolvedLines[0]!;
        activeDraftAnchor = stored.anchor;
        rangeAnchorLine = copyLine(firstResolved);
        rangeAnchorContextKey = context.key;
        rangeEndpointLine = copyLine(targetLine);
        rangeEndpointContextKey = context.key;
        commentOriginKey = targetLine.annotationKey;
        composerAutoFocus.set(true);
        commentTarget.set({
          contextKey: context.key,
          line: copyLine(targetLine),
          lines: resolved.resolvedLines.map(copyLine),
        });
        commentDraft.set(stored.text);
        revealDraft();
        detachedDraft.set(null);
      } else {
        detachedDraft.set(stored);
        if (commentTarget() !== null) resetCommentTarget();
      }
    });
  });

  // Resubscribe after foreground mutations and confirmation dialogs so the
  // first snapshot cannot overwrite a newer manual read with pre-action state.
  effect(() => {
    const current = store();
    const tid = threadId();
    const env = environmentId();
    if (!current || !tid || !env || isTopicLead() || !isChangesRefreshVisible(lifecycle()) ||
        loading() || backgroundRefreshMutationBusy()) return;
    const release = untracked(() => current.vcsStatusStreams.watch(tid, snapshot => {
      if (!mounted || tid !== threadId() || env !== environmentId() || store() !== current) return;
      if (!snapshot) {
        receivingVcs = false;
        ensureAutoRefreshScheduled();
        return;
      }
      if (loading() || backgroundRefreshMutationBusy() || !isChangesRefreshVisible(lifecycleState)) return;
      receivingVcs = true;
      clearAutoRefreshTimer();
      if (switchSettling) {
        pendingSwitchSnapshot = snapshot;
        return;
      }
      if (activeRefresh?.mode === "background") {
        generation += 1;
        activeRefresh.controller.abort();
        activeRefresh = null;
      }
      void refresh("background", snapshot);
    }));
    return () => {
      receivingVcs = false;
      release();
      untracked(() => ensureAutoRefreshScheduled());
    };
  });

  // Keep HTTP recovery active until the first snapshot and during disconnects.
  effect(() => {
    const state = lifecycle();
    const wasHidden = lifecycleState === "background";
    lifecycleState = state;
    if (state === "background") {
      untracked(() => {
        clearAutoRefreshTimer();
        if (activeRefresh !== null && activeRefresh.mode === "background") {
          generation += 1;
          activeRefresh.controller.abort();
          activeRefresh = null;
        }
      });
      return;
    }
    if (!wasHidden) return;
    untracked(() => {
      if (!mounted) return;
      const env = environmentId();
      const tid = threadId();
      if (env === null || tid === null || isTopicLead()) return;
      const delay = nextChangesAutoRefreshDelay({
        now: Date.now(),
        lastCompletedAt: lastRefreshCompletedAt,
        intervalMs: CHANGES_AUTO_REFRESH_INTERVAL_MS,
      });
      if (delay === 0 && activeRefresh === null) {
        clearAutoRefreshTimer();
        void refresh("background");
      } else {
        ensureAutoRefreshScheduled(delay);
      }
    });
  });

  effect(() => {
    const count = status()?.entries.length ?? 0;
    props.onChangedFileCount?.(count);
  });

  const handleGitInit = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || gitOpBusy() !== null) return;
    gitOpBusy.set("init");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await props.registry.gitInit(env, tid);
      if (result.ok) {
        notAGitRepo.set(false);
        gitOpFeedback.set({
          tone: "success",
          message: result.summary !== "" ? result.summary : "Initialized Git repository.",
        });
        await refresh();
      } else {
        gitOpFeedback.set({
          tone: "error",
          message: classifyGitErrorMessage(result.errorKind, result.stderr || result.summary),
        });
      }
    } catch (initError) {
      gitOpFeedback.set({
        tone: "error",
        message: sanitizeGitMessage(describeError(initError)),
      });
    } finally {
      gitOpBusy.set(null);
    }
  };

  const handleGitPull = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || gitOpBusy() !== null) return;
    gitOpBusy.set("pull");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await props.registry.gitPull(env, tid);
      if (result.ok) {
        gitOpFeedback.set({
          tone: "success",
          message: result.summary !== "" ? result.summary : "Pulled latest changes.",
        });
        await refresh();
      } else {
        gitOpFeedback.set({
          tone: result.errorKind === "no_upstream" ? "warning" : "error",
          message: classifyGitErrorMessage(result.errorKind, result.stderr || result.summary),
        });
      }
    } catch (pullError) {
      gitOpFeedback.set({
        tone: "error",
        message: sanitizeGitMessage(describeError(pullError)),
      });
    } finally {
      gitOpBusy.set(null);
    }
  };

  const confirmDefaultPush = (feature = false) => {
    const pending = pendingPush();
    if (!pending) return;
    pendingPush.set(null);
    if (pending.env !== environmentId() || pending.tid !== threadId() ||
        pending.branch !== currentBranch() || !status()?.isDefaultRef) return;
    if (feature) pending.feature?.();
    else pending.proceed();
  };

  const handleGitPush = async (setUpstream = false, confirmed = false) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || gitOpBusy() !== null) return;
    const branch = currentBranch();
    if (!branch) {
      actionError.set("Check out a branch before pushing.");
      return;
    }
    if (!confirmed && status()?.isDefaultRef) {
      pendingPush.set({ env, tid, branch, label: setUpstream ? "Push and set upstream" : "Push",
        proceed: () => void handleGitPush(setUpstream, true) });
      return;
    }
    const mine = ++pushGeneration;
    const active = () => mounted && mine === pushGeneration && env === environmentId() && tid === threadId();
    gitOpBusy.set("push");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await props.registry.gitPush(env, tid, setUpstream, branch);
      if (!active() || branch !== currentBranch()) return;
      if (result.ok) {
        gitOpFeedback.set({
          tone: "success",
          message: result.summary !== "" ? result.summary : "Pushed changes to remote.",
        });
        await refresh();
      } else {
        gitOpFeedback.set({
          tone: result.errorKind === "no_upstream" ? "warning" : "error",
          message: classifyGitErrorMessage(result.errorKind, result.stderr || result.summary),
          ...(result.errorKind === "no_upstream" && !setUpstream
            ? { action: "push_set_upstream" as const }
            : {}),
        });
      }
    } catch (pushError) {
      if (!active() || branch !== currentBranch()) return;
      gitOpFeedback.set({
        tone: "error",
        message: sanitizeGitMessage(describeError(pushError)),
      });
    } finally {
      if (active()) gitOpBusy.set(null);
    }
  };

  const selectFile = async (row: VcsEntryRow) => {
    const scope = diffScope();
    if (!isFileListScope(scope)) return;
    confirmDiscardKey.set(null);
    selectedKey.set(row.key);
    await loadScopedDiff(scope, { path: row.path, staged: row.staged });
  };

  const toggleStage = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || stagingKey() !== null) return;
    stagingKey.set(row.key);
    actionError.set(null);
    try {
      const next = row.staged
        ? await props.registry.unstageFile(env, tid, row.path)
        : await props.registry.stageFile(env, tid, row.path);
      status.set(next);
      confirmDiscardKey.set(null);
      if (selectedKey() !== null && selectedKey()?.endsWith(`:${row.path}`) === true) {
        clearSelectedDiff();
      }
    } catch (stageError) {
      actionError.set(describeError(stageError));
    } finally {
      stagingKey.set(null);
    }
  };

  const switchBranch = async (branch: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || branchBusy()) return;
    if (branch === currentBranch()) return;
    branchBusy.set(true);
    branchError.set(null);
    actionError.set(null);
    try {
      const next = await props.registry.checkoutVcsBranch(env, tid, branch, false);
      status.set(next);
      resetCommits();
      clearSelectedDiff();
      confirmDiscardKey.set(null);
      await refresh();
    } catch (checkoutError) {
      branchError.set(describeError(checkoutError));
    } finally {
      branchBusy.set(false);
    }
  };

  const createBranch = async () => {
    const env = environmentId();
    const tid = threadId();
    const name = newBranchName().trim();
    if (env === null || tid === null || branchBusy()) return;
    if (name === "") {
      branchError.set("Enter a new branch name.");
      return;
    }
    branchBusy.set(true);
    branchError.set(null);
    actionError.set(null);
    try {
      const next = await props.registry.checkoutVcsBranch(env, tid, name, true);
      status.set(next);
      newBranchOpen.set(false);
      newBranchName.set("");
      resetCommits();
      clearSelectedDiff();
      confirmDiscardKey.set(null);
      await refresh();
    } catch (checkoutError) {
      branchError.set(describeError(checkoutError));
    } finally {
      branchBusy.set(false);
    }
  };

  const requestDiscard = (row: VcsEntryRow) => {
    if (discardingKey() !== null || stagingKey() !== null) return;
    confirmDiscardKey.set(row.key);
  };

  const cancelDiscard = () => {
    confirmDiscardKey.set(null);
  };

  const confirmDiscard = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || discardingKey() !== null) return;
    discardingKey.set(row.key);
    actionError.set(null);
    try {
      await props.registry.discardVcsFile(env, tid, row.path);
      if (confirmDiscardKey() === row.key) confirmDiscardKey.set(null);
      await refresh();
    } catch (discardError) {
      actionError.set(describeError(discardError));
    } finally {
      discardingKey.set(null);
    }
  };

  const featureSelection = (all: boolean) => all ? rows().length > 0 : stagedRows().length > 0;
  const requestHasChanges = (request: GitStackedActionRequest) =>
    request.filePaths !== undefined
      ? request.filePaths.length > 0
      : featureSelection(request.stageAll);
  const hasFeatureSelection = computed(() =>
    fileSelectionOpen() ? selectedCommitPaths().length > 0 : featureSelection(stageAll()),
  );
  const toggleFileSelection = () => {
    if (fileSelectionOpen()) {
      fileSelectionOpen.set(false);
      chosenCommitPaths.set(new Set());
      return;
    }
    stageAll.set(false);
    fileSelectionOpen.set(true);
  };
  const setCommitFileSelected = (path: string, checked: boolean) => {
    chosenCommitPaths.update((current) =>
      toggleCommitFileSelection(current, path, checked),
    );
  };
  const toggleAllCommitFiles = () => {
    chosenCommitPaths.update((current) =>
      setAllCommitFileSelection(
        current,
        commitFileCandidates(),
        !allCommitFilesSelected(),
      ),
    );
  };
  const runStackedAction = async (retry = false, confirmed?: GitStackedActionRequest, feature = false) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || commitBusy()) return;
    if (!confirmed && !retry && explicitCommitSelectionEmpty()) {
      actionError.set("Select at least one file to commit.");
      return;
    }
    const action = stackedAction();
    const branch = currentBranch();
    const title = prTitle().trim();
    const base = prBase().trim();
    const filePaths = explicitCommitFilePaths();
    const request: GitStackedActionRequest | null = confirmed ?? (retry ? retryAction() : {
      action,
      message: commitMessage().trim(),
      ...(feature ? { featureBranch: true } : {}),
      stageAll: filePaths === undefined ? stageAll() : false,
      ...(branch ? { expectedBranch: branch } : {}),
      ...(filePaths !== undefined ? { filePaths: [...filePaths] } : {}),
      ...(action === "commit_push_pr" && title ? { prTitle: title } : {}),
      ...(action === "commit_push_pr" && base ? { prBase: base } : {}),
    });
    if (!request) return;
    if (!request.message) {
      actionError.set("Enter a commit message.");
      return;
    }
    if (request.featureBranch && (!requestHasChanges(request) ||
        (request.expectedBranch ?? null) !== branch)) {
      actionError.set("Check the starting branch and select changes before creating a feature branch.");
      return;
    }
    if (!request.featureBranch && request.action !== "commit" && (!branch || request.expectedBranch !== branch)) {
      actionError.set("Check out the intended branch and refresh before pushing.");
      return;
    }
    if (!confirmed && !request.featureBranch && request.action !== "commit" && branch && status()?.isDefaultRef) {
      pendingPush.set({ env, tid, branch,
        label: retry ? "Retry " + stackedStepLabel(request.resume?.step ?? "push") : stackedActionLabel(request.action, false),
        feature: !retry && requestHasChanges(request)
          ? () => void runStackedAction(false, { ...request, featureBranch: true })
          : undefined,
        proceed: () => void runStackedAction(retry, request) });
      return;
    }
    const mine = ++stackedGeneration;
    const active = () => mounted && mine === stackedGeneration &&
      env === environmentId() && tid === threadId();
    hookLine.set("");
    gitProgress.set("Working…");
    commitBusy.set(true);
    actionError.set(null);
    if (!retry) {
      stackedResult.set(null);
      retryAction.set(null);
    }
    try {
      const result = await props.registry.gitStackedAction(env, tid, request, (phase, hook) => {
        if (!active()) return;
        if (hook?.kind === "hook_output") {
          hookLine.set(hook.text);
          return;
        }
        hookLine.set("");
        if (hook?.kind === "hook_started") {
          gitProgress.set(`Running ${hook.hookName}…`);
          return;
        }
        switch (phase) {
          case "branch": gitProgress.set("Preparing feature branch…"); break;
          case "prepare": gitProgress.set("Checking branch…"); break;
          case "stage": gitProgress.set("Staging changes…"); break;
          case "commit": gitProgress.set("Committing…"); break;
          case "push": gitProgress.set("Pushing…"); break;
          case "pull_request": gitProgress.set("Checking or creating PR…"); break;
        }
      });
      if (!active()) return;
      hookLine.set("");
      gitProgress.set("Refreshing…");
      stackedResult.set(result);
      const failed = result.steps.find(step => !step.ok)?.step;
      if (result.ok) retryAction.set(null);
      if (result.commit && result.branch && (failed === "push" || failed === "pull_request")) {
        retryAction.set(
          retryStackedActionRequest(request, {
            branch: result.branch,
            step: failed,
            commit: result.commit,
          }),
        );
      }
      if (!retry && (result.ok || result.commit) && commitMessage().trim() === request.message) {
        commitMessage.set("");
      }
      if (result.ok && request.action === "commit_push_pr" && prTitle().trim() === (request.prTitle ?? "")) {
        prTitle.set("");
      }
      await refresh();
    } catch (commitError) {
      if (active()) actionError.set(sanitizeGitMessage(describeError(commitError)));
    } finally {
      if (active()) commitBusy.set(false);
    }
  };

  const pendingRollbackLiveCheckpoint = computed(() => {
    const pending = pendingRollback();
    if (pending === null) return null;
    if (pending.environmentId !== environmentId() || pending.threadId !== threadId()) {
      return null;
    }
    return (
      checkpoints().find((entry) => entry.id === pending.checkpoint.id) ??
      pending.checkpoint
    );
  });
  const pendingRollbackBusy = computed(() => {
    const pending = pendingRollback();
    return pending !== null && rollingBackId() === pending.checkpoint.id;
  });
  const pendingRollbackBlockReason = computed(() => {
    const pending = pendingRollback();
    if (pending === null) return null;
    if (pending.environmentId !== environmentId() || pending.threadId !== threadId()) {
      return "The active thread or environment changed. Close this dialog and retry.";
    }
    const live = checkpoints().find((entry) => entry.id === pending.checkpoint.id);
    if (live === undefined) {
      return "This checkpoint is no longer listed for the current thread.";
    }
    return checkpointRollbackBlockReason(live, rollbackThreadReason(), rollingBackId());
  });

  const requestRollback = (checkpoint: CheckpointRecord) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (rollbackInFlight || rollingBackId() !== null || pendingRollback() !== null) return;
    const reason = checkpointRollbackBlockReason(
      checkpoint,
      rollbackThreadReason(),
      rollingBackId(),
    );
    if (reason !== null) return;
    rollbackError.set(null);
    rollbackSuccess.set(null);
    pendingRollback.set({
      checkpoint,
      environmentId: env,
      threadId: tid,
    });
  };

  const cancelRollback = () => {
    if (rollbackInFlight || rollingBackId() !== null) return;
    pendingRollback.set(null);
    rollbackError.set(null);
  };

  const confirmRollback = async () => {
    const pending = pendingRollback();
    if (pending === null || rollbackInFlight || rollingBackId() !== null) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || pending.environmentId !== env || pending.threadId !== tid) {
      pendingRollback.set(null);
      rollbackError.set(null);
      return;
    }
    const live = checkpoints().find((entry) => entry.id === pending.checkpoint.id);
    const reason =
      live === undefined
        ? "This checkpoint is no longer listed for the current thread."
        : checkpointRollbackBlockReason(live, rollbackThreadReason(), rollingBackId());
    if (reason !== null) {
      rollbackError.set(reason);
      return;
    }
    rollbackInFlight = true;
    const mine = ++rollbackGeneration;
    rollingBackId.set(pending.checkpoint.id);
    rollbackError.set(null);
    rollbackSuccess.set(null);
    actionError.set(null);
    try {
      await props.registry.rollbackCheckpoint(
        pending.environmentId,
        pending.threadId,
        pending.checkpoint.runId,
      );
      if (
        mine !== rollbackGeneration ||
        environmentId() !== pending.environmentId ||
        threadId() !== pending.threadId
      ) {
        return;
      }
      pendingRollback.set(null);
      rollbackSuccess.set(
        `Rolled back to ${pending.checkpoint.gitRef}. Local timeline history was preserved.`,
      );
      await refresh();
    } catch (err) {
      if (
        mine !== rollbackGeneration ||
        environmentId() !== pending.environmentId ||
        threadId() !== pending.threadId
      ) {
        return;
      }
      rollbackError.set(describeRollbackError(err));
    } finally {
      if (mine === rollbackGeneration) {
        rollbackInFlight = false;
        rollingBackId.set(null);
      }
    }
  };

  const copyReviewLine = (line: ReviewDiffLine): ReviewDiffLine => ({
    ...line,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  });

  const focusComposerInput = () => {
    composerFocusRequest.update((value) => value + 1);
  };

  const resolveReviewLineFromDiff = (
    index: DiffViewIndex,
    side: DiffSide,
    diffLineIndex: number,
  ): ReviewDiffLine | null => {
    const map = side === "old" ? index.oldByDiffLine : index.newByDiffLine;
    return map.get(diffLineIndex) ?? null;
  };

  const openComposerFromRange = (index: DiffViewIndex, range: DiffLineRange) => {
    const context = activeReviewContext();
    if (context === null) return;
    const startLine = resolveReviewLineFromDiff(index, range.side, range.start);
    const endLine = resolveReviewLineFromDiff(index, range.side, range.end);
    if (startLine === null || endLine === null) {
      const fallback = endLine ?? startLine;
      if (fallback !== null) openCommentComposer(fallback);
      return;
    }
    const selection = selectReviewLineRange(reviewDiffLines(), startLine, endLine);
    if (selection === null || selection.length === 0) {
      openCommentComposer(endLine);
      return;
    }
    const targetLine = selection[selection.length - 1]!;
    const current = commentTarget();
    const hadOpenTarget = current !== null && current.contextKey === context.key;
    rangeAnchorLine = copyReviewLine(selection[0]!);
    rangeAnchorContextKey = context.key;
    rangeEndpointLine = copyReviewLine(targetLine);
    rangeEndpointContextKey = context.key;
    commentOriginKey = targetLine.annotationKey;
    const nextTarget: ReviewCommentTarget = {
      contextKey: context.key,
      line: copyReviewLine(targetLine),
      lines: selection.map(copyReviewLine),
    };
    commentTarget.set(nextTarget);
    const text = hadOpenTarget ? commentDraft() : "";
    if (!hadOpenTarget) commentDraft.set("");
    activeDraftAnchor = createDraftAnchor(context, nextTarget);
    persistOpenDraft(context, nextTarget, text);
    detachedDraft.set(null);
    composerAutoFocus.set(true);
    focusComposerInput();
  };

  const openComposerFromDiffLine = (
    filePath: string,
    index: DiffViewIndex,
    diffLine: DiffLine,
  ) => {
    const scoped = selectedDiffRange();
    const range = scoped?.filePath === filePath ? scoped.range : null;
    if (
      range !== null &&
      range.side === diffLine.side &&
      range.start !== range.end &&
      diffLine.line >= range.start &&
      diffLine.line <= range.end
    ) {
      openComposerFromRange(index, range);
      return;
    }
    const resolved = resolveReviewLineFromDiff(index, diffLine.side, diffLine.line);
    if (resolved !== null) {
      openCommentComposer(resolved);
    }
  };

  const handleFileLineSelectionChange = (filePath: string, range: DiffLineRange | null) => {
    if (range === null) {
      if (selectedDiffRange()?.filePath === filePath) {
        selectedDiffRange.set(null);
      }
      return;
    }
    selectedDiffRange.set({ filePath, range });
  };

  const openReviewSourceTarget = async (
    plan: ReviewSourceJump,
    snapshots: readonly ReviewSourceSnapshot[],
    contextKey: string,
  ) => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    if (env === null || tid === null || context === null || context.key !== contextKey) {
      return;
    }
    if (plan.target === null) {
      abortSourceOpen();
      reviewOpenNotice.set(reviewSourceJumpReasonMessage(plan.reason));
      return;
    }
    const onOpenFile = props.onOpenFile;
    if (onOpenFile === undefined) {
      abortSourceOpen();
      reviewOpenNotice.set("Opening workspace files is unavailable in this view.");
      return;
    }
    abortSourceOpen();
    const target = plan.target;
    const loadedKey = diffLoadedKey();
    const mine = ++sourceOpenGeneration;
    const controller = new AbortController();
    activeSourceOpenController = controller;
    try {
      const file = await props.registry.readFile(
        env,
        tid,
        target.path,
        controller.signal,
      );
      if (
        !mounted ||
        mine !== sourceOpenGeneration ||
        controller.signal.aborted ||
        environmentId() !== env ||
        threadId() !== tid ||
        activeReviewContext()?.key !== contextKey ||
        diffLoadedKey() !== loadedKey
      ) {
        return;
      }
      const drift = verifyReviewSourceContent({ target, snapshots, file });
      if (drift !== null) {
        reviewOpenNotice.set(reviewSourceJumpReasonMessage(drift, target));
        return;
      }
      onOpenFile(target.path, target.startLine);
    } catch {
      if (
        !mounted ||
        mine !== sourceOpenGeneration ||
        controller.signal.aborted ||
        environmentId() !== env ||
        threadId() !== tid ||
        activeReviewContext()?.key !== contextKey
      ) {
        return;
      }
      reviewOpenNotice.set(
        `Could not verify ${target.path}; the line was not opened.`,
      );
    } finally {
      if (activeSourceOpenController === controller) {
        activeSourceOpenController = null;
      }
    }
  };

  const openAnnotationSource = (annotationId: string) => {
    const context = activeReviewContext();
    if (context === null) return;
    const entry = resolvedActiveAnnotations().find(
      (candidate) => candidate.annotation.id === annotationId,
    );
    if (entry === undefined) return;
    void openReviewSourceTarget(
      reviewSourceJumpForResolved(context.scope, entry),
      reviewSourceSnapshotsFromResolved(entry),
      context.key,
    );
  };

  const openComposerSource = () => {
    const context = activeReviewContext();
    const target = commentTarget();
    if (
      context === null ||
      target === null ||
      target.contextKey !== context.key
    ) {
      return;
    }
    void openReviewSourceTarget(
      reviewSourceJumpForTarget(context.scope, target),
      reviewSourceSnapshotsFromTarget(target),
      context.key,
    );
  };

  const openCommentComposer = (line: ReviewDiffLine, event?: PressEvent) => {
    const context = activeReviewContext();
    if (
      context === null ||
      line.annotationKey === null ||
      !line.annotatable ||
      line.filePath === null ||
      line.side === null ||
      line.lineNumber === null
    ) {
      return;
    }
    const current = commentTarget();
    const keyboardActivation = event !== undefined && event.clickCount === 0;
    if (
      keyboardActivation &&
      current !== null &&
      current.contextKey === context.key &&
      current.lines.some((entry) => entry.annotationKey === line.annotationKey)
    ) {
      focusComposerInput();
      return;
    }
    if (
      !keyboardActivation &&
      event?.modifiers.shift === true &&
      rangeAnchorLine !== null &&
      rangeAnchorContextKey === context.key
    ) {
      const selection = selectReviewLineRange(
        reviewDiffLines(),
        rangeAnchorLine,
        line,
      );
      if (selection !== null && selection.length > 0) {
        const targetLine = selection[selection.length - 1]!;
        const hadOpenTarget = current !== null && current.contextKey === context.key;
        commentOriginKey = line.annotationKey;
        rangeEndpointLine = copyReviewLine(line);
        rangeEndpointContextKey = context.key;
        const nextTarget: ReviewCommentTarget = {
          contextKey: context.key,
          line: copyReviewLine(targetLine),
          lines: selection.map(copyReviewLine),
        };
        commentTarget.set(nextTarget);
        const text = hadOpenTarget ? commentDraft() : "";
        if (!hadOpenTarget) commentDraft.set("");
        activeDraftAnchor = createDraftAnchor(context, nextTarget);
        persistOpenDraft(context, nextTarget, text);
        detachedDraft.set(null);
        composerAutoFocus.set(false);
        return;
      }
    }
    rangeAnchorLine = copyReviewLine(line);
    rangeAnchorContextKey = context.key;
    rangeEndpointLine = copyReviewLine(line);
    rangeEndpointContextKey = context.key;
    if (
      current !== null &&
      current.contextKey === context.key &&
      current.line.annotationKey === line.annotationKey &&
      current.lines.length === 1
    ) {
      if (keyboardActivation) focusComposerInput();
      return;
    }
    commentOriginKey = line.annotationKey;
    const nextTarget: ReviewCommentTarget = {
      contextKey: context.key,
      line: copyReviewLine(line),
      lines: [copyReviewLine(line)],
    };
    commentTarget.set(nextTarget);
    commentDraft.set("");
    activeDraftAnchor = createDraftAnchor(context, nextTarget);
    persistOpenDraft(context, nextTarget, "");
    detachedDraft.set(null);
    composerAutoFocus.set(true);
    focusComposerInput();
  };

  const cancelComment = () => {
    discardCommentDraft();
  };

  const discardDetachedDraft = () => {
    const context = activeReviewContext();
    if (context !== null) {
      removeReviewSessionDraft(draftScopeKeyFor(context));
    }
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const addAnnotation = (allowEmpty: boolean) => {
    const target = commentTarget();
    const context = activeReviewContext();
    const comment = commentDraft().trim();
    if (
      target === null ||
      context === null ||
      target.contextKey !== context.key ||
      (!allowEmpty && comment === "")
    ) {
      return;
    }
    const annotation = createReviewAnnotation({
      id: crypto.randomUUID(),
      context,
      line: target.line,
      selection: target.lines,
      comment,
      allowEmptyComment: allowEmpty,
    });
    if (annotation === null) return;
    annotations.update((list) => [...list, annotation]);
    saveReviewSessionAnnotation(annotation);
    removeReviewSessionDraft(draftScopeKeyFor(context));
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const openFileCommentComposer = (filePath: string) => {
    const entry = diffEntriesByPath().get(filePath);
    const defaultRange =
      entry && !entry.binary && entry.patch.trim() !== ""
        ? firstPatchLineRange(entry.patch, "new")
        : { startLine: 1, endLine: 1 };
    fileCommentError.set(null);
    fileCommentDraft.set({
      filePath,
      side: "new",
      startLine: String(defaultRange.startLine),
      endLine: String(defaultRange.endLine),
      body: "",
    });
    reviewDrawerOpen.set(true);
  };

  const cancelFileCommentComposer = () => {
    fileCommentDraft.set(null);
    fileCommentError.set(null);
  };

  const submitFileComment = () => {
    const env = environmentId();
    const tid = threadId();
    const draft = fileCommentDraft();
    if (env === null || tid === null || draft === null) return;
    const range = parseLineRangeInput(draft.startLine, draft.endLine);
    if (range === null) {
      fileCommentError.set("Enter valid positive line numbers.");
      return;
    }
    const body = draft.body.trim();
    if (body === "") {
      fileCommentError.set("Enter a review comment.");
      return;
    }
    const entry = diffEntriesByPath().get(draft.filePath);
    const lineSnippet =
      entry && !entry.binary && entry.patch.trim() !== ""
        ? extractDiffLineSnippet(entry.patch, draft.side, range.startLine, range.endLine)
        : "";
    const next = addLocalDiffComment(localComments(), {
      id: crypto.randomUUID(),
      filePath: draft.filePath,
      side: draft.side,
      startLine: range.startLine,
      endLine: range.endLine,
      lineSnippet,
      body,
    });
    localComments.set(next);
    void saveLocalDiffComments(env, tid, next);
    fileCommentDraft.set(null);
    fileCommentError.set(null);
    reviewDrawerOpen.set(true);
  };

  const startEditAnnotation = (id: string, currentText: string) => {
    editingCommentKind.set("annotation");
    editingCommentId.set(id);
    editingCommentDraft.set(currentText);
  };

  const startEditLocalComment = (id: string, currentText: string) => {
    editingCommentKind.set("local");
    editingCommentId.set(id);
    editingCommentDraft.set(currentText);
  };

  const cancelEditComment = () => {
    editingCommentId.set(null);
    editingCommentKind.set(null);
    editingCommentDraft.set("");
  };

  const saveEditComment = () => {
    const id = editingCommentId();
    const kind = editingCommentKind();
    const nextText = editingCommentDraft().trim();
    if (id === null || kind === null || nextText === "") return;
    if (kind === "annotation") {
      let updated: ReviewAnnotation | null = null;
      annotations.update((list) =>
        list.map((entry) => {
          if (entry.id !== id) return entry;
          updated = { ...entry, comment: nextText };
          return updated;
        }),
      );
      if (updated !== null) {
        void saveReviewSessionAnnotation(updated);
      }
    } else {
      const env = environmentId();
      const tid = threadId();
      const next = updateLocalDiffComment(localComments(), id, { body: nextText });
      localComments.set(next);
      if (env !== null && tid !== null) {
        void saveLocalDiffComments(env, tid, next);
      }
    }
    cancelEditComment();
  };

  const removeLocalComment = (id: string) => {
    const env = environmentId();
    const tid = threadId();
    const next = removeLocalDiffComment(localComments(), id);
    localComments.set(next);
    if (editingCommentId() === id && editingCommentKind() === "local") {
      cancelEditComment();
    }
    if (env !== null && tid !== null) {
      void saveLocalDiffComments(env, tid, next);
    }
  };

  const removeAnnotation = (id: string) => {
    annotations.update((list) => list.filter((annotation) => annotation.id !== id));
    if (editingCommentId() === id && editingCommentKind() === "annotation") {
      cancelEditComment();
    }
    const env = environmentId();
    const tid = threadId();
    if (env !== null && tid !== null) {
      removeReviewSessionAnnotations(env, tid, [id]);
    }
  };

  const clearAnnotations = () => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    if (context !== null) {
      const activeIds = new Set(
        activeReviewAnnotations().map((annotation) => annotation.id),
      );
      if (activeIds.size > 0) {
        annotations.update((list) =>
          list.filter((annotation) => !activeIds.has(annotation.id)),
        );
        removeReviewSessionAnnotations(
          context.environmentId,
          context.threadId,
          activeIds,
        );
      }
    }
    localComments.set(clearLocalDiffComments());
    if (env !== null && tid !== null) {
      void clearStoredLocalDiffComments(env, tid);
    }
    cancelFileCommentComposer();
    cancelEditComment();
    discardCommentDraft();
  };

  const toLocalCommentFromResolved = (entry: ResolvedReviewAnnotation): LocalDiffComment => {
    const annotation = entry.annotation;
    const isRange = entry.lines.length > 1;
    const lineSnippet = isRange
      ? entry.lines
          .map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.lineText}`)
          .join("\n")
      : annotation.lineText;
    const note =
      entry.status === "unresolved"
        ? `${annotation.comment}${annotation.comment !== "" ? "\n\n" : ""}_Line not found in current diff; anchored to the original quoted line._`
        : annotation.comment !== ""
          ? annotation.comment
          : "(Quoted line)";
    return {
      id: annotation.id,
      filePath: annotation.filePath,
      side: annotation.side,
      startLine: entry.startLineNumber,
      endLine: entry.lineNumber,
      lineSnippet,
      body: note,
      createdAt: "",
    };
  };

  const sendReview = async () => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    const pendingAnchored = activeReviewAnnotations();
    const pendingLocal = localComments();
    if (
      env === null ||
      tid === null ||
      (pendingAnchored.length === 0 && pendingLocal.length === 0) ||
      reviewBusy() ||
      diffLoading() ||
      diffError() !== null ||
      (pendingAnchored.length > 0 && (context === null || !diffIsCurrent()))
    ) {
      return;
    }
    const contextKey = context?.key ?? null;
    const pendingIds = new Set(pendingAnchored.map((annotation) => annotation.id));
    const sentLocalIds = new Set(pendingLocal.map((comment) => comment.id));
    const resolvedPending =
      pendingAnchored.length > 0
        ? resolveReviewAnnotations(pendingAnchored, reviewDiffLines())
        : [];
    const batch: LocalDiffComment[] = [
      ...resolvedPending.map(toLocalCommentFromResolved),
      ...pendingLocal,
    ];
    const prompt = formatLocalDiffReviewPrompt(batch, {
      contextLabel: context?.label ?? null,
    });
    if (prompt === "") return;
    const mine = ++reviewGeneration;
    reviewBusy.set(true);
    actionError.set(null);
    try {
      await dispatchChecked(props.registry, env, {
        type: "runSendMessage",
        threadId: tid,
        runId: crypto.randomUUID(),
        text: prompt,
        createdBy: "user",
        creationSource: "client",
        queueIfRunning: threadBusy(),
      });
      if (
        mine !== reviewGeneration ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      if (contextKey !== null && pendingIds.size > 0) {
        annotations.update((list) =>
          list.filter(
            (annotation) =>
              !(annotation.contextKey === contextKey && pendingIds.has(annotation.id)),
          ),
        );
        removeReviewSessionAnnotations(env, tid, pendingIds);
      }
      if (sentLocalIds.size > 0) {
        const remainingLocal = localComments().filter(
          (comment) => !sentLocalIds.has(comment.id),
        );
        localComments.set(remainingLocal);
        void saveLocalDiffComments(env, tid, remainingLocal);
      }
      cancelFileCommentComposer();
      cancelEditComment();
      toast.success(
        batch.length === 1
          ? "Sent 1 review comment"
          : `Sent ${batch.length} review comments`,
      );
    } catch (sendError) {
      if (
        mine === reviewGeneration &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionError.set(describeError(sendError));
      }
    } finally {
      if (mine === reviewGeneration) reviewBusy.set(false);
    }
  };

  effect(() => {
    if (
      commentTarget() === null &&
      fileCommentDraft() === null &&
      editingCommentId() === null
    ) {
      return;
    }
    const unbind = keymap.bind(
      "escape",
      () => {
        if (editingCommentId() !== null) {
          cancelEditComment();
          return;
        }
        if (fileCommentDraft() !== null) {
          cancelFileCommentComposer();
          return;
        }
        cancelComment();
      },
      { when: "always", overFocused: true, repeat: false },
    );
    cleanup(() => unbind());
  });

  const renderDiffAnnotation = (value: DiffAnnotation) => {
    if (value.id === DRAFT_ANNOTATION_ID) {
      return (
        <ReviewComposer
          target={commentTarget}
          draft={commentDraft}
          autoFocus={composerAutoFocus}
          focusRequest={composerFocusRequest}
          onDraftChange={changeCommentDraft}
          onCancel={cancelComment}
          onSubmit={() => addAnnotation(false)}
          onQuote={() => addAnnotation(true)}
          onOpenSource={openComposerSource}
        />
      );
    }
    const entry = resolvedAnnotationById().get(value.id);
    if (!entry) return <View />;
    const isEditing = () =>
      editingCommentKind() === "annotation" &&
      editingCommentId() === entry.annotation.id;
    return (
      <View class="gap-1 border-l-2 border-primary/50 bg-background/95 px-2.5 py-1.5 shadow-xs">
        <View class="flex-row items-center gap-1.5">
          <BaseButton
            onPress={() => openAnnotationSource(entry.annotation.id)}
            accessibilityLabel={`Open ${resolvedAnnotationLocation(entry)} in Files`}
            class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
          >
            <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
              {resolvedAnnotationLocation(entry)}
            </Text>
          </BaseButton>
          <If when={entry.statusLabel !== null}>
            <Badge
              variant="outline"
              label={entry.statusLabel ?? ""}
              class="h-4 border-amber-500/30 bg-amber-500/10 px-1 text-[10px] text-amber-700 dark:text-amber-300"
            />
          </If>
          <UiIconButton
            icon="pencil"
            size="xs"
            accessibilityLabel={`Edit review comment on ${resolvedAnnotationLocation(entry)}`}
            onPress={() =>
              startEditAnnotation(entry.annotation.id, entry.annotation.comment)
            }
          />
          <UiIconButton
            icon="trash"
            size="xs"
            tone="danger"
            accessibilityLabel={`Delete review comment on ${reviewLocationLabel({
              filePath: entry.annotation.filePath,
              lineNumber: entry.startLineNumber,
              endLineNumber: entry.lineNumber,
              repositoryName: entry.annotation.repositoryName,
              repositoryRelativePath: entry.annotation.repositoryRelativePath,
            })}`}
            onPress={() => removeAnnotation(entry.annotation.id)}
          />
        </View>
        <If when={isEditing()}>
          <View class="gap-1 pt-0.5">
            <BaseInput
              value={editingCommentDraft()}
              onChange={({ value: next }) => editingCommentDraft.set(next)}
              onSubmit={saveEditComment}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === "Escape") cancelEditComment();
              }}
              autoFocus
              placeholder="Edit review comment…"
              class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
            <View class="flex-row items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                label="Cancel"
                onPress={cancelEditComment}
                class="h-6 px-2 text-xs"
              />
              <Button
                size="xs"
                variant="default"
                label="Save"
                disabled={editingCommentDraft().trim() === ""}
                onPress={saveEditComment}
                class="h-6 px-2 text-xs"
              />
            </View>
          </View>
        </If>
        <If when={!isEditing() && entry.annotation.comment !== ""}>
          <Text class="text-xs text-foreground select-text">
            {entry.annotation.comment}
          </Text>
        </If>
      </View>
    );
  };

  const renderTreeItem = (entry: TreeEntry) => {
    const isFile = entry.id.startsWith("file:");
    const filePath = isFile ? entry.id.slice("file:".length) : null;
    const fileMeta = filePath !== null ? diffEntriesByPath().get(filePath) : undefined;
    const statusMeta = fileMeta ? formatDiffFileStatus(fileMeta.status) : null;
    const isDirCollapsed = !isFile && collapsedTreeDirs().has(entry.id);
    const indentPx = entry.depth * 12;

    return (
      <View
        testID={filePath !== null ? `vcs-tree-file-${filePath}` : undefined}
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
            <If when={statusMeta !== null}>
              <UiBadge label={statusMeta!.badge} tone={statusMeta!.tone} mono />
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

  const showWindowPagination = computed(() => {
    const w = visibleWindow();
    if (w === null) return false;
    return w.end - w.start < windowItems().length;
  });

  const hasReviewBar = computed(
    () =>
      totalReviewCount() > 0 ||
      fileCommentDraft() !== null ||
      detachedDraft() !== null ||
      reviewOpenNotice() !== null ||
      localReviewWrite() === "failed" ||
      localReviewWrite() === "saving",
  );

  const emptyChangesDescription = computed(() => {
    const scope = diffScope();
    if (scope === "staged") return "No staged changes.";
    if (scope === "unstaged") return "No unstaged changes.";
    if (scope === "working") return "No uncommitted changes.";
    if (scope === "commit") {
      return selectedCommitSha() === null
        ? "Select a commit to inspect its diff."
        : "No changes in this commit.";
    }
    if (scope === "checkpoint") {
      return capturedCheckpoints().length === 0
        ? "No captured checkpoints available to diff."
        : "No net changes in this selection.";
    }
    return "No changes compared to base branch.";
  });

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      <If when={isTopicLead()}>
        <View
          class="flex-1 min-h-0 items-center justify-center px-6 py-8"
          testID="vcs-topic-lead-empty"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="git-branch" />
              <EmptyTitle title="No workspace changes in Topic Lead" class="text-sm font-medium" />
              <EmptyDescription
                description="Topic Lead runs in read-only coordination mode with no local Git repository. Open Overview or a Worker thread to inspect changes and diffs."
                class="text-xs"
              />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  onPress={() => props.onOpenTopicOverview?.()}
                  testID="vcs-topic-lead-open-overview"
                  class="h-7 px-3 text-xs"
                />
              </EmptyContent>
            </If>
          </Empty>
        </View>
      </If>

      <If when={!isTopicLead() && notAGitRepo()}>
        <View
          class="flex-1 min-h-0 items-center justify-center px-6 py-8"
          testID="vcs-not-a-repo"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="git-branch" />
              <EmptyTitle title="Not a Git repository" class="text-sm font-medium" />
              <EmptyDescription
                description="Initialize Git in this workspace to track changes, inspect diffs, and commit work."
                class="text-xs"
              />
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="sm"
                variant="default"
                label={gitOpBusy() === "init" ? "Initializing…" : "Initialize Git repository"}
                disabled={gitOpBusy() !== null}
                onPress={() => void handleGitInit()}
                testID="vcs-init-repo"
                class="h-7 px-3 text-xs"
              >
                <If when={gitOpBusy() === "init"}>
                  <Spinner class="size-3" />
                </If>
              </Button>
              <If when={gitOpFeedback() !== null}>
                <View class="w-full" style={{ maxWidth: 320 }} testID="vcs-git-op-feedback">
                  <UiErrorBanner
                    tone={gitOpFeedback()?.tone}
                    message={gitOpFeedback()?.message}
                  />
                </View>
              </If>
            </EmptyContent>
          </Empty>
        </View>
      </If>

      <If when={!isTopicLead() && !notAGitRepo()}>
        {/* T3 DiffPanel single-row top bar */}
        <View
          class="shrink-0 h-10 border-b border-border/60 px-3 flex-row items-center justify-between gap-2"
          testID="vcs-diff-toolbar"
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <CompactSelect
              items={[...DIFF_SCOPE_ITEMS]}
              value={diffScope()}
              size="xs"
              onValueChange={({ value }) => {
                if (value !== null) setScope(value as GitDiffScope);
              }}
              accessibilityLabel="Diff scope"
              testID="vcs-scope-select"
              class="min-w-[96px] max-w-[132px]"
            />
            <If when={diffScope() === "branch_base"}>
              <View
                class="min-w-0 flex-1 flex-row items-center gap-1.5"
                testID="vcs-base-ref-row"
              >
                <If when={currentBranch() !== null}>
                  <Text class="min-w-0 max-w-[100px] truncate font-mono text-xs text-muted-foreground">
                    {currentBranch() ?? ""}
                  </Text>
                  <Text class="shrink-0 text-xs text-muted-foreground/60">→</Text>
                </If>
                <CompactSelect
                  items={[...branchBaseRefItems()]}
                  value={branchBaseRef() ?? AUTOMATIC_BASE_REF_VALUE}
                  size="xs"
                  onValueChange={({ value }) => {
                    if (value !== null) selectBranchBaseRef(value);
                  }}
                  disabled={
                    branchBaseRefsLoading() && branchBaseRefItems().length <= 1
                  }
                  accessibilityLabel={`Base reference: ${branchBaseRef() ?? "Automatic"}`}
                  testID="vcs-base-ref-select"
                  class="min-w-[84px] max-w-[140px] font-mono"
                />
                <If when={diffBaseRef() !== null && branchBaseRef() === null}>
                  <Text
                    testID="vcs-base-ref-detected"
                    class="shrink-0 font-mono text-[11px] text-muted-foreground/75"
                  >
                    {diffBaseRef() ?? ""}
                  </Text>
                </If>
              </View>
            </If>
            <If when={diffScope() !== "branch_base" && changesModel().allEntries.length > 0}>
              <Text
                testID="vcs-file-count"
                class="shrink-0 text-xs text-muted-foreground tabular-nums"
              >
                {`${changesModel().visibleEntries.length} ${changesModel().visibleEntries.length === 1 ? "file" : "files"}`}
              </Text>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1">
            <If when={showDiffStats()}>
              <View
                testID="vcs-diff-stats"
                accessibilityLabel={`${diffStats().additions} additions, ${diffStats().deletions} deletions`}
                class="mr-1 shrink-0 flex-row items-center gap-1.5"
              >
                <Text class="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
                  {`+${diffStats().additions}`}
                </Text>
                <Text class="font-mono text-xs tabular-nums text-rose-600 dark:text-rose-400">
                  {`-${diffStats().deletions}`}
                </Text>
              </View>
            </If>

            <UiTooltip
              text={loading() || diffLoading() ? "Refreshing diff…" : "Refresh diff"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="refresh"
                  iconMotion={loading() || diffLoading() ? "spin" : undefined}
                  size="xs"
                  accessibilityLabel={loading() ? "Refreshing changes" : "Refresh changes"}
                  disabled={loading()}
                  onPress={() => void refresh()}
                  testID="vcs-refresh"
                />
              }
            />

            <If when={changesModel().visibleEntries.length > 0}>
              <UiTooltip
                text={allDiffFilesCollapsed() ? "Expand all files" : "Collapse all files"}
                side="bottom"
                trigger={
                  <UiIconButton
                    icon={allDiffFilesCollapsed() ? "chevronsUpDown" : "chevronsDownUp"}
                    size="xs"
                    accessibilityLabel={
                      allDiffFilesCollapsed() ? "Expand all files" : "Collapse all files"
                    }
                    onPress={toggleAllDiffFiles}
                    testID="vcs-toggle-all-files"
                  />
                }
              />
            </If>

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
                    testID="diff-layout-unified"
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
                    testID="diff-split-toggle"
                  />
                }
              />
            </View>

            <UiTooltip
              text={effectiveWrapText() ? "Disable line wrapping" : "Enable line wrapping"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="wrapText"
                  size="xs"
                  active={effectiveWrapText()}
                  accessibilityLabel={
                    effectiveWrapText() ? "Disable line wrapping" : "Enable line wrapping"
                  }
                  onPress={() => {
                    if (splitView()) splitWrapText.update((value) => !value);
                    else wrapText.update((value) => !value);
                  }}
                  testID="vcs-wrap-toggle"
                />
              }
            />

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
                  onPress={toggleIgnoreWhitespace}
                  testID="diff-ignore-whitespace"
                />
              }
            />

            <If when={changesModel().testFileCount > 0}>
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
                    testID="vcs-hide-tests-toggle"
                  />
                }
              />
            </If>

            <If when={changesModel().allEntries.length > 0}>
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
                    testID="vcs-tree-toggle"
                  />
                }
              />
            </If>

            <UiTooltip
              text={gitDrawerOpen() ? "Hide Git actions" : "Git branch, commit & checkpoints"}
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="gitBranch"
                  size="xs"
                  active={gitDrawerOpen()}
                  accessibilityLabel={
                    gitDrawerOpen() ? "Hide Git actions" : "Show Git actions"
                  }
                  onPress={() => gitDrawerOpen.update((open) => !open)}
                  testID="vcs-git-drawer-toggle"
                />
              }
            />
          </View>
        </View>

        {/* Optional Commit picker */}
        <If when={diffScope() === "commit"}>
          <View class="shrink-0 border-b border-border/60 px-3 py-1.5 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="shrink-0 text-xs text-muted-foreground">Commit</Text>
              <View class="flex-1 min-w-0">
                <CompactSelect
                  items={commitItems()}
                  value={selectedCommitSha()}
                  size="xs"
                  placeholder={
                    commitsLoading() && commitItems().length === 0
                      ? "Loading commits…"
                      : "No commits found"
                  }
                  onValueChange={({ value }) => {
                    if (value !== null) selectCommit(value);
                  }}
                  disabled={commitsLoading() || commitItems().length === 0}
                  accessibilityLabel="Select commit to diff"
                  testID="vcs-commit-select"
                  class="w-full font-mono"
                />
              </View>
            </View>
            <If when={commitsTruncated()}>
              <Text
                class="text-[11px] text-muted-foreground/70"
                testID="vcs-commits-truncated"
              >
                {`Showing the latest ${REVIEW_COMMITS_LIMIT} commits.`}
              </Text>
            </If>
            <If when={commitsError() !== null}>
              <UiErrorBanner message={commitsError()} />
            </If>
          </View>
        </If>

        {/* Optional Checkpoint controls */}
        <If when={diffScope() === "checkpoint"}>
          <View class="shrink-0 border-b border-border/60 px-3 py-1.5 gap-1.5">
            <Tabs
              value={checkpointMode()}
              onValueChange={({ value }) => {
                if (value === "full_thread" || value === "turn_range" || value === "refs") {
                  setCheckpointMode(value);
                }
              }}
            >
              <TabsList accessibilityLabel="Checkpoint diff mode" class={`${COMPACT_TABS_LIST_CLASS} self-start`}>
                <Each of={CHECKPOINT_MODE_ITEMS} key={(item) => item.value}>
                  {(item) => (
                    <TabsTrigger
                      value={item().value}
                      label={item().label}
                      testID={item().testID}
                      class={COMPACT_TABS_TRIGGER_CLASS}
                    />
                  )}
                </Each>
              </TabsList>
            </Tabs>
            <If
              when={
                checkpointMode() !== "refs" &&
                checkpointRepositoryView().selectorVisible
              }
            >
              <View
                class="flex-row items-center gap-1.5"
                testID="vcs-checkpoint-repository-row"
              >
                <Text class="shrink-0 text-xs text-muted-foreground">Repository</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={[...checkpointRepositoryOptions()]}
                    value={
                      checkpointRepositoryView().selectedKey ?? ALL_REPOSITORIES_KEY
                    }
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointRepository(value);
                    }}
                    accessibilityLabel={`Repository: ${checkpointRepositoryLabel()}`}
                    testID="vcs-checkpoint-repository-select"
                    class="w-full"
                  />
                </View>
              </View>
            </If>
            <If when={checkpointMode() === "full_thread"}>
              <Text class="text-xs text-muted-foreground" testID="checkpoint-full-thread-summary">
                {capturedCheckpoints().length === 0
                  ? "No captured checkpoints yet."
                  : `Showing full thread changes through turn ${checkpointTurnDiff()?.toTurnCount ?? lastCheckpointTurn()}.`}
              </Text>
            </If>
            <If when={checkpointMode() === "turn_range"}>
              <View class="flex-row items-center gap-1.5">
                <Text class="shrink-0 text-xs text-muted-foreground">From</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointTurnItems()}
                    value={String(checkpointFromTurn())}
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointFromTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="From turn ordinal"
                    testID="vcs-checkpoint-from-turn"
                    class="w-full font-mono"
                  />
                </View>
                <Text class="shrink-0 text-xs text-muted-foreground">To</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointTurnItems()}
                    value={String(checkpointToTurn())}
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointToTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="To turn ordinal"
                    testID="vcs-checkpoint-to-turn"
                    class="w-full font-mono"
                  />
                </View>
              </View>
            </If>
            <If when={checkpointMode() === "refs"}>
              <View class="flex-row items-center gap-1.5">
                <Text class="shrink-0 text-xs text-muted-foreground">Target</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointItems()}
                    value={selectedCheckpointRef()}
                    size="xs"
                    placeholder="No captured checkpoints"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpoint(value);
                    }}
                    disabled={checkpointItems().length === 0}
                    accessibilityLabel="Select checkpoint to diff"
                    testID="vcs-checkpoint-select"
                    class="w-full font-mono"
                  />
                </View>
              </View>
              <If when={checkpointItems().length > 0}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-xs text-muted-foreground">Compare</Text>
                  <View class="flex-1 min-w-0">
                    <CompactSelect
                      items={checkpointCompareItems()}
                      value={checkpointCompareRef()}
                      size="xs"
                      onValueChange={({ value }) => {
                        if (value !== null) selectCheckpointCompare(value);
                      }}
                      accessibilityLabel="Select checkpoint comparison target"
                      testID="vcs-checkpoint-compare-select"
                      class="w-full"
                    />
                  </View>
                </View>
              </If>
            </If>
          </View>
        </If>

        {/* Collapsible Git Actions & Commit Drawer (closed by default to match T3 DiffPanel) */}
        <If when={gitDrawerOpen()}>
          <View
            testID="vcs-git-drawer"
            class="shrink-0 border-b border-border/60 bg-muted/20"
          >
            <View
              class="h-9 border-b border-border/50 px-3 flex-row items-center gap-1.5"
              testID="vcs-branch-bar"
            >
              <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
              <View testID="vcs-branch" class="min-w-0 flex-row items-center">
                <CompactSelect
                  items={branchItems()}
                  value={currentBranch()}
                  size="xs"
                  placeholder="detached"
                  onValueChange={({ value }) => {
                    if (value !== null) void switchBranch(value);
                  }}
                  disabled={branchBusy() || (loading() && currentBranch() === null)}
                  accessibilityLabel="Current git branch"
                  testID="vcs-branch-select"
                  class="min-w-[72px] max-w-[156px] font-mono"
                />
              </View>
              <Text
                testID="vcs-tracking"
                class="min-w-0 truncate text-[11px] font-mono text-muted-foreground/70"
                accessibilityLabel={status()?.hasUpstream
                  ? `${status()?.upstreamRef}: ${status()?.ahead} ahead, ${status()?.behind} behind`
                  : undefined}
              >
                {!status()?.branch ? "" : status()?.hasUpstream
                  ? `↑${status()?.ahead} ↓${status()?.behind}`
                  : (status()?.aheadOfDefaultCount ?? 0) > 0
                    ? `+${status()?.aheadOfDefaultCount} vs base`
                    : status()?.hasPrimaryRemote ? "No upstream" : "Local"}
              </Text>
              <View class="flex-1" />
              <Button
                size="xs"
                variant="ghost"
                icon={gitOpBusy() === "pull" ? undefined : "arrow-down"}
                label={gitOpBusy() === "pull" ? "Pulling…" : "Pull"}
                accessibilityLabel="Pull latest changes"
                disabled={gitOpBusy() !== null || status() === null}
                onPress={() => void handleGitPull()}
                testID="vcs-pull"
                class={`h-6 px-2 text-xs font-medium ${GHOST_TOOLBAR_BUTTON_CLASS}`}
              >
                <If when={gitOpBusy() === "pull"}>
                  <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                </If>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                icon={gitOpBusy() === "push" ? undefined : "arrow-up"}
                label={gitOpBusy() === "push" ? "Pushing…" : "Push"}
                accessibilityLabel="Push commits to remote"
                disabled={gitOpBusy() !== null || status() === null}
                onPress={() => void handleGitPush(false)}
                testID="vcs-push"
                class={`h-6 px-2 text-xs font-medium ${GHOST_TOOLBAR_BUTTON_CLASS}`}
              >
                <If when={gitOpBusy() === "push"}>
                  <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                </If>
              </Button>
              <UiTooltip
                text={newBranchOpen() ? "Cancel new branch" : "New branch"}
                side="bottom"
                align="end"
                trigger={
                  <UiIconButton
                    icon="plus"
                    size="xs"
                    active={newBranchOpen()}
                    accessibilityLabel={newBranchOpen() ? "Cancel new branch" : "Create a new git branch"}
                    disabled={branchBusy()}
                    onPress={() => {
                      newBranchOpen.update((open) => !open);
                      newBranchName.set("");
                      branchError.set(null);
                    }}
                    testID="vcs-new-branch-toggle"
                  />
                }
              />
            </View>

            <If when={newBranchOpen()}>
              <View class="flex-row items-center gap-1.5 border-b border-border/50 px-3 py-1.5">
                <Input
                  value={newBranchName()}
                  onChange={({ value }) => newBranchName.set(value)}
                  onSubmit={() => void createBranch()}
                  placeholder="New branch name"
                  accessibilityLabel="New branch name"
                  testID="vcs-new-branch-input"
                  class={`flex-1 min-w-0 font-mono ${COMPACT_INPUT_CLASS}`}
                />
                <Button
                  size="xs"
                  variant="default"
                  label={branchBusy() ? "Creating…" : "Create"}
                  disabled={branchBusy() || newBranchName().trim() === ""}
                  onPress={() => void createBranch()}
                  testID="vcs-new-branch-submit"
                  class={`h-7 px-2.5 text-xs font-medium ${PRIMARY_ACTION_BUTTON_CLASS}`}
                />
              </View>
            </If>

            <If when={branchError() !== null}>
              <View class="px-3 pt-1.5">
                <UiErrorBanner message={branchError()} />
              </View>
            </If>

            <If when={gitOpFeedback() !== null}>
              <View class="gap-1 px-3 pt-1.5" testID="vcs-git-op-feedback">
                <UiErrorBanner
                  tone={gitOpFeedback()?.tone}
                  message={gitOpFeedback()?.message}
                  actionLabel={
                    gitOpFeedback()?.action === "push_set_upstream"
                      ? "Push & set upstream"
                      : undefined
                  }
                  onAction={
                    gitOpFeedback()?.action === "push_set_upstream"
                      ? () => void handleGitPush(true)
                      : undefined
                  }
                />
              </View>
            </If>

            <Scroll
              class="shrink-0"
              style={{ maxHeight: 280 }}
              contentClass="gap-2 p-3"
            >
              <If when={status() !== null}>
                <Card class="gap-0 rounded-md border-border/60 bg-background py-0 shadow-none">
                  <CardContent class="gap-1.5 p-2">
                    <View class="flex-row items-center gap-2">
                      <Text class="flex-1 text-xs font-medium text-muted-foreground">Commit & Push</Text>
                      <View class="flex-row items-center gap-1.5">
                        <Switch
                          checked={stageAll()}
                          size="sm"
                          disabled={commitBusy() || fileSelectionOpen()}
                          onCheckedChange={({ checked }) => {
                            if (!fileSelectionOpen()) stageAll.set(checked);
                          }}
                          accessibilityLabel="Stage all changes before committing"
                          testID="vcs-commit-stage-all"
                        />
                        <Text class="text-xs text-muted-foreground">Stage all</Text>
                      </View>
                    </View>
                    <View
                      class="gap-1 rounded-md bg-muted/65 p-1.5"
                      testID="vcs-commit-files"
                    >
                      <Collapsible
                        open={fileSelectionOpen()}
                        onOpenChange={() => toggleFileSelection()}
                      >
                        <View class="flex-row items-center gap-1.5">
                          <CollapsibleTrigger
                            accessibilityLabel={
                              fileSelectionOpen()
                                ? "Hide explicit file selection"
                                : "Select files to commit"
                            }
                            testID="vcs-commit-files-toggle"
                            class="flex-1 min-w-0 h-6 flex-row items-center gap-1.5 rounded-md px-1 transition hover:bg-accent/60 active:opacity-80 disabled:opacity-40"
                          >
                            <UiIcon
                              name="chevronRight"
                              rotateDeg={() => resolveChevronRotateDeg(fileSelectionOpen())}
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                            <Text class="text-xs font-medium text-muted-foreground">
                              Files to commit
                            </Text>
                            <Text
                              class="text-xs font-mono text-muted-foreground/70"
                              testID="vcs-commit-files-count"
                            >
                              {fileSelectionOpen()
                                ? `${selectedCommitPaths().length} of ${commitFileCandidates().length} selected`
                                : `${commitFileCandidates().length} files`}
                            </Text>
                          </CollapsibleTrigger>
                          <If when={fileSelectionOpen() && commitFileCandidates().length > 0}>
                            <Button
                              size="xs"
                              variant="ghost"
                              label={allCommitFilesSelected() ? "Clear" : "Select all"}
                              disabled={commitBusy()}
                              onPress={toggleAllCommitFiles}
                              testID="vcs-commit-files-all"
                              class="h-6 px-2 text-xs"
                            />
                          </If>
                        </View>
                        <CollapsibleContent contentClass="gap-1 pt-1">
                          <Text
                            class="px-1 text-[11px] text-muted-foreground/80"
                            testID="vcs-commit-files-note"
                          >
                            Selected files commit their full working tree version, including staged and unstaged changes. Folders and conflicted files are excluded.
                          </Text>
                          <If when={commitFileCandidates().length === 0}>
                            <Text
                              class="px-1 py-1 text-xs text-muted-foreground"
                              testID="vcs-commit-files-empty"
                            >
                              No selectable files in Git status.
                            </Text>
                          </If>
                          <If when={commitFileCandidates().length > 0}>
                            <Scroll
                              class="shrink-0"
                              style={{ maxHeight: 112 }}
                              contentClass="gap-0.5 py-0.5"
                            >
                              <Each of={commitFileCandidates()} key={(file) => file.path}>
                                {(file) => {
                                  const checked = computed(() =>
                                    selectedCommitPaths().includes(file().path),
                                  );
                                  return (
                                    <View class="h-7 w-full flex-row items-center gap-2 rounded-md px-1 hover:bg-accent/50">
                                      <Checkbox
                                        checked={checked()}
                                        disabled={commitBusy()}
                                        onCheckedChange={({ checked: next }) =>
                                          setCommitFileSelected(file().path, next)
                                        }
                                        accessibilityLabel={`Include ${file().path} in commit`}
                                        testID={`vcs-commit-file-${file().path}`}
                                      />
                                      <BaseButton
                                        disabled={commitBusy()}
                                        onPress={() => setCommitFileSelected(file().path, !checked())}
                                        class="flex-1 min-w-0 flex-row items-center gap-1.5"
                                      >
                                        <Text
                                          class="w-3 shrink-0 text-xs font-mono font-semibold"
                                          classList={vcsStatusClassList(file().status)}
                                        >
                                          {vcsStatusLetter(file().status)}
                                        </Text>
                                        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                                          {file().path}
                                        </Text>
                                        <If when={file().oldPath !== undefined}>
                                          <Text
                                            class="shrink-0 truncate text-xs font-mono text-muted-foreground/70"
                                            style={{ maxWidth: 88 }}
                                          >
                                            {`← ${file().oldPath ?? ""}`}
                                          </Text>
                                        </If>
                                      </BaseButton>
                                    </View>
                                  );
                                }}
                              </Each>
                            </Scroll>
                            <If when={explicitCommitSelectionEmpty()}>
                              <Text
                                class="px-1 text-xs text-amber-700 dark:text-amber-300"
                                testID="vcs-commit-files-required"
                              >
                                Select at least one file to commit.
                              </Text>
                            </If>
                          </If>
                        </CollapsibleContent>
                      </Collapsible>
                    </View>
                    <Input
                      value={commitMessage()}
                      onChange={({ value }) => commitMessage.set(value)}
                      onSubmit={() => void runStackedAction()}
                      placeholder="Commit message"
                      accessibilityLabel="Commit message"
                      testID="vcs-commit-input"
                      class={`w-full min-w-0 ${COMPACT_INPUT_CLASS}`}
                    />
                    <If when={stackedAction() === "commit_push_pr"}>
                      <View class="flex-row items-center gap-1.5">
                        <Input
                          value={prTitle()}
                          onChange={({ value }) => prTitle.set(value)}
                          placeholder="PR title (optional)"
                          accessibilityLabel="Pull request title"
                          testID="vcs-commit-pr-title"
                          class={`flex-1 min-w-0 ${COMPACT_INPUT_CLASS}`}
                        />
                        <Input
                          value={prBase()}
                          onChange={({ value }) => prBase.set(value)}
                          placeholder="Base branch"
                          accessibilityLabel="Pull request base branch"
                          testID="vcs-commit-pr-base"
                          class={`w-28 shrink-0 font-mono ${COMPACT_INPUT_CLASS}`}
                        />
                      </View>
                    </If>
                    <View class="flex-row items-center gap-1.5">
                      <CompactSelect
                        items={[...STACKED_ACTION_ITEMS]}
                        value={stackedAction()}
                        size="xs"
                        onValueChange={({ value }) => {
                          if (value !== null) stackedAction.set(value as GitStackedAction);
                        }}
                        disabled={commitBusy()}
                        accessibilityLabel="Git stacked action"
                        testID="vcs-stacked-action-select"
                        class="min-w-[116px] max-w-[172px]"
                      />
                      <View class="flex-1" />
                      <Button
                        size="xs"
                        variant="default"
                        label={stackedActionLabel(stackedAction(), commitBusy())}
                        disabled={
                          commitBusy() ||
                          commitMessage().trim() === "" ||
                          explicitCommitSelectionEmpty()
                        }
                        onPress={() => void runStackedAction()}
                        testID="vcs-commit-submit"
                        class={`h-6 px-3 text-xs font-medium ${PRIMARY_ACTION_BUTTON_CLASS}`}
                      >
                        <If when={commitBusy()}>
                          <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-primary-foreground" />
                        </If>
                      </Button>
                    </View>
                    <If when={hasFeatureSelection()}>
                      <Button
                        size="xs"
                        variant="secondary"
                        label={stackedActionLabel(stackedAction(), false) + " on new branch"}
                        disabled={commitBusy() || gitOpBusy() !== null || commitMessage().trim() === "" || explicitCommitSelectionEmpty()}
                        onPress={() => void runStackedAction(false, undefined, true)}
                        testID="vcs-commit-feature"
                        class="h-6 px-2 text-xs"
                      />
                    </If>
                    <If when={commitBusy()}>
                      <View class="flex-row items-center gap-2" testID="vcs-stacked-progress">
                        <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                        <Text class="text-xs text-muted-foreground" role="status">{gitProgress()}</Text>
                        <Text class="text-xs font-mono text-muted-foreground">{`${elapsedSeconds()}s`}</Text>
                      </View>
                      <If when={hookLine() !== ""}>
                        <Text testID="vcs-hook-output" class="text-xs text-muted-foreground font-mono truncate">
                          {hookLine()}
                        </Text>
                      </If>
                    </If>
                    <If when={stackedResult() !== null}>
                      <Alert
                        variant={stackedResult()?.ok === false ? "destructive" : "default"}
                        class={
                          stackedResult()?.ok === true
                            ? "border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5"
                            : "border-red-500/30 bg-red-500/10 px-2 py-1.5"
                        }
                        testID="vcs-stacked-result"
                      >
                        <AlertDescription class="gap-1">
                          <If when={retryAction() !== null}>
                            <Text class="text-xs text-foreground">
                              {`Committed ${retryAction()?.resume?.commit.slice(0, 10)} on ${retryAction()?.expectedBranch}. Retry without committing again.`}
                            </Text>
                            <Button
                              testID="vcs-stacked-retry"
                              label={retryAction()?.resume?.step === "push" ? "Retry push" : "Retry PR"}
                              size="xs"
                              variant="secondary"
                              disabled={commitBusy() || currentBranch() !== retryAction()?.expectedBranch}
                              onPress={() => void runStackedAction(true)}
                              class="h-6 self-start px-2 text-xs"
                            />
                          </If>
                          <Each of={stackedResult()?.steps ?? []} key="index">
                            {(step) => (
                              <View class="flex-row items-start gap-1.5">
                                <UiIcon
                                  name={step().ok ? "check" : "x"}
                                  class={`mt-0.5 size-3 shrink-0 ${
                                    step().ok
                                      ? "tint-emerald-600 dark:tint-emerald-400"
                                      : "tint-red-600 dark:tint-red-400"
                                  }`}
                                />
                                <Text class="flex-1 min-w-0 text-xs text-foreground select-text">
                                  {`${stackedStepLabel(step().step)}: ${
                                    step().ok
                                      ? sanitizeGitMessage(step().summary)
                                      : classifyGitErrorMessage(
                                          step().errorKind,
                                          step().stderr || step().summary,
                                        )
                                  }`}
                                </Text>
                              </View>
                            )}
                          </Each>
                          <If when={stackedResult()?.ok === false && (stackedResult()?.steps.length ?? 0) === 0}>
                            <Text class="text-xs text-red-700 dark:text-red-300 select-text">
                              {classifyGitErrorMessage(
                                stackedResult()?.errorKind,
                                stackedResult()?.error,
                              )}
                            </Text>
                          </If>
                          <If when={stackedResult()?.pullRequest !== undefined}>
                            <Text class="text-xs font-mono text-emerald-700 dark:text-emerald-300 select-text">
                              {`PR #${stackedResult()?.pullRequest?.number ?? ""} — ${stackedResult()?.pullRequest?.title ?? ""}`}
                            </Text>
                          </If>
                        </AlertDescription>
                      </Alert>
                    </If>
                  </CardContent>
                </Card>
              </If>

              <View class="gap-0.5">
                <View class="flex-row items-center gap-2 px-1">
                  <Text class="flex-1 text-xs font-medium text-muted-foreground">
                    {`Checkpoints (${checkpoints().length})`}
                  </Text>
                  <If when={rollbackGate() !== null}>
                    <Badge
                      variant="outline"
                      label={rollbackGate()?.badge ?? ""}
                      testID="checkpoints-status-badge"
                      class="h-4 border-amber-500/30 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                    />
                  </If>
                </View>
                <If when={rollbackSuccess() !== null}>
                  <View class="px-1 pt-0.5" testID="checkpoint-rollback-success">
                    <UiErrorBanner tone="success" message={rollbackSuccess()} />
                  </View>
                </If>
                <If when={checkpoints().length === 0}>
                  <Text class="px-1 text-xs text-muted-foreground/70">
                    No checkpoints captured yet.
                  </Text>
                </If>
                <Each of={checkpoints()} key={(checkpoint) => checkpoint.id}>
                  {(checkpoint) => {
                    const meta = computed(() => checkpointStatusMeta(checkpoint().status));
                    const busy = computed(() => rollingBackId() === checkpoint().id);
                    const blockReason = computed(() =>
                      checkpointRollbackBlockReason(
                        checkpoint(),
                        rollbackThreadReason(),
                        rollingBackId(),
                      ),
                    );
                    const rollbackDisabled = computed(() => busy() || blockReason() !== null);
                    const helperReason = computed(() => {
                      if (busy()) return null;
                      return blockReason();
                    });
                    return (
                      <View class="gap-0.5 rounded-md px-1 py-1 hover:bg-accent/40">
                        <View class="flex-row items-center gap-2">
                          <View
                            class="size-1.5 shrink-0 rounded-full"
                            classList={{
                              "bg-emerald-500": checkpoint().status === "captured",
                              "bg-amber-500": checkpoint().status === "pending",
                              "bg-red-500": checkpoint().status === "failed",
                            }}
                          />
                          <UiTooltip
                            text={checkpoint().gitRef}
                            side="top"
                            trigger={
                              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                                {(() => {
                                  const parts = checkpoint().gitRef.split("/").filter(Boolean);
                                  const tail = parts[parts.length - 1] ?? checkpoint().gitRef;
                                  const prev = parts.length >= 2 ? parts[parts.length - 2] : "";
                                  if (/^\d+$/.test(tail)) return `Turn ${tail}`;
                                  return prev ? `${shortCommit(prev)} · ${shortCommit(tail)}` : shortCommit(tail);
                                })()}
                              </Text>
                            }
                          />
                          <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
                            {formatClock(checkpoint().createdAt)}
                          </Text>
                          <UiIconButton
                            icon="rotateCcw"
                            size="xs"
                            accessibilityLabel={
                              blockReason() !== null
                                ? `Rollback checkpoint ${checkpoint().gitRef} disabled: ${blockReason()}`
                                : `Rollback checkpoint ${checkpoint().gitRef}`
                            }
                            disabled={rollbackDisabled()}
                            onPress={() => requestRollback(checkpoint())}
                            testID={`checkpoint-rollback-${checkpoint().id}`}
                          />
                        </View>
                        <Text class="pl-3.5 text-[11px] text-muted-foreground/70">
                          {`${meta().label} · Run ${shortCommit(checkpoint().runId)}`}
                        </Text>
                        <If when={checkpoint().error !== undefined}>
                          <Text class="pl-3.5 text-xs text-red-700 dark:text-red-300 select-text">
                            {checkpoint().error}
                          </Text>
                        </If>
                        <If when={busy()}>
                          <View class="flex-row items-center gap-1.5 pl-3.5">
                            <Spinner class="size-3 text-muted-foreground" />
                            <Text class="text-xs text-muted-foreground/70">Rolling back…</Text>
                          </View>
                        </If>
                        <If when={helperReason() !== null}>
                          <Text
                            class="pl-3.5 text-[11px] text-muted-foreground/60"
                            testID={`checkpoint-rollback-reason-${checkpoint().id}`}
                          >
                            {helperReason() ?? ""}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </If>

        {/* Status / error / pagination / hidden-test notices */}
        <If when={error() !== null || actionError() !== null || diffError() !== null}>
          <View class="shrink-0 gap-1 border-b border-border/60 px-3 py-1.5">
            <UiErrorBanner message={error()} />
            <UiErrorBanner message={actionError()} />
            <UiErrorBanner message={diffError()} />
          </View>
        </If>

        <If when={completingReview()}>
          <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-muted/30 px-3 py-1">
            <Spinner class="size-3 text-muted-foreground" />
            <Text role="status" class="text-[11px] text-muted-foreground" testID="vcs-review-completing">
              Showing tracked changes. Checking untracked files…
            </Text>
          </View>
        </If>

        <If when={displayDiff()?.truncated === true}>
          <View class="shrink-0 border-b border-border/50 px-3 py-1.5" testID="vcs-diff-truncated">
            <Alert
              variant="default"
              icon="triangle-alert"
              class="border-amber-500/30 bg-amber-500/10 px-2.5 py-1"
            >
              <AlertDescription
                description={
                  diffScope() === "checkpoint" && checkpointMode() !== "refs"
                    ? (checkpointRepositoryTruncationMessage(
                        checkpointRepositoryView(),
                      ) ?? "This preview exceeds the size limit. Changes shown are incomplete.")
                    : "This preview exceeds the size limit. Changes shown are incomplete."
                }
                class="text-xs text-amber-800 dark:text-amber-300"
              />
            </Alert>
          </View>
        </If>

        <If when={showWindowPagination()}>
          <View class="shrink-0 flex-row items-center gap-1 border-b border-border/50 px-3 py-1" testID="vcs-review-window">
            <Button
              label="Prev"
              size="xs"
              variant="ghost"
              testID="vcs-review-prev"
              disabled={completingReview() || diffLoading() || !visibleWindow()?.start}
              onPress={() => moveWindow(visibleWindow()?.previous.at(-1) ?? 0, true)}
              class="h-6 px-2 text-xs"
            />
            <View class="flex-1 min-w-0">
              <CompactSelect
                items={windowItems()}
                value={String(visibleWindow()?.start ?? 0)}
                size="xs"
                placeholder={`Files ${(visibleWindow()?.start ?? 0) + 1}–${visibleWindow()?.end} of ${windowItems().length}`}
                onValueChange={({ value }) => {
                  if (value !== null) moveWindow(Number(value));
                }}
                disabled={completingReview() || diffLoading()}
                accessibilityLabel="Choose first file in review"
                testID="vcs-review-file-select"
                class="w-full"
              />
            </View>
            <Button
              label="Next"
              size="xs"
              variant="ghost"
              testID="vcs-review-next"
              disabled={completingReview() || diffLoading() || (visibleWindow()?.end ?? 0) >= windowItems().length}
              onPress={() => moveWindow(visibleWindow()?.end ?? 0)}
              class="h-6 px-2 text-xs"
            />
          </View>
        </If>

        <If when={changesModel().hiddenTestFileCount > 0 && changesModel().visibleEntries.length > 0}>
          <View class="shrink-0 flex-row items-center gap-2 border-b border-border/50 bg-muted/20 px-3 py-1">
            <Text class="text-xs text-muted-foreground">
              {`${changesModel().hiddenTestFileCount} test ${changesModel().hiddenTestFileCount === 1 ? "file" : "files"} hidden`}
            </Text>
            <Button
              testID="vcs-show-hidden-tests"
              size="xs"
              variant="ghost"
              label="Show test files"
              onPress={() => hideTestFiles.set(false)}
              class="h-5 px-1.5 text-xs text-primary hover:underline"
            />
          </View>
        </If>

        {/* Main T3 DiffPanel body: virtualized file list + lazy per-file DiffView + resizable File Tree */}
        <View class="flex-1 min-h-0 flex-col" testID="vcs-diff-viewer">
          <If when={(loading() && status() === null) || (diffLoading() && changesModel().allEntries.length === 0)}>
            <View class="flex-1 flex-row items-center justify-center gap-2 py-8">
              <Spinner class="size-4 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Loading diff…</Text>
            </View>
          </If>

          <If
            when={
              !diffLoading() &&
              !(loading() && status() === null) &&
              changesModel().allEntries.length === 0
            }
          >
            <Empty class="flex-1 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon" icon="file-code" />
                <EmptyDescription
                  description={emptyChangesDescription()}
                  testID={
                    diffScope() === "checkpoint" && checkpointMode() !== "refs"
                      ? "vcs-checkpoint-empty"
                      : "vcs-changes-empty"
                  }
                  class="text-xs"
                />
              </EmptyHeader>
            </Empty>
          </If>

          <If when={changesModel().allEntries.length > 0}>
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
                <If when={changesModel().visibleEntries.length === 0}>
                  <Empty class="flex-1 py-8">
                    <EmptyHeader>
                      <EmptyMedia variant="icon" icon="search" />
                      <EmptyTitle title="No matching files" class="text-xs font-medium" />
                      <EmptyDescription
                        description={
                          changesModel().hiddenTestFileCount > 0 && fileTreeFilterQuery().trim() === ""
                            ? `${changesModel().hiddenTestFileCount} test ${changesModel().hiddenTestFileCount === 1 ? "file" : "files"} hidden.`
                            : "No files match your filter."
                        }
                        class="text-xs"
                      />
                    </EmptyHeader>
                    <EmptyContent>
                      <Button
                        size="xs"
                        variant="outline"
                        label={fileTreeFilterQuery().trim() !== "" ? "Clear filter" : "Show test files"}
                        onPress={() => {
                          if (fileTreeFilterQuery().trim() !== "") fileTreeFilterQuery.set("");
                          else hideTestFiles.set(false);
                        }}
                        class="h-6 px-2 text-xs"
                      />
                    </EmptyContent>
                  </Empty>
                </If>

                <If when={changesModel().visibleEntries.length > 0}>
                  <Each of={[changesListKey()]} key={(key) => key}>
                    {() => (
                      <List
                        ref={(node) => {
                          diffListRef = node;
                        }}
                        each={changesModel().visibleEntries}
                        keyExtractor={(entry) => entry.path}
                        estimatedItemSize={32}
                        contentStyle={{ alignItems: "stretch" }}
                        testID={splitView() ? "vcs-diff-split-rows" : "vcs-diff-unified-rows"}
                        class="flex-1 min-h-0 w-full"
                      >
                        {(entry) => (
                          <ChangesDiffListRow
                            entry={entry}
                            reviewSection={() => reviewSectionByPath().get(entry().path) ?? null}
                            isExpanded={() => expandedPaths().has(entry().path)}
                            diffScope={diffScope}
                            matchingRows={() =>
                              isFileListScope(diffScope())
                                ? (statusRowsByPath().get(entry().path) ?? [])
                                : []
                            }
                            commentCount={() => fileCommentCounts().get(entry().path) ?? 0}
                            confirmDiscardKey={confirmDiscardKey}
                            discardingKey={discardingKey}
                            stagingKey={stagingKey}
                            hasOnOpenFile={() => props.onOpenFile !== undefined}
                            diffViewLayout={diffViewLayout}
                            ignoreWhitespace={ignoreWhitespace}
                            softWrap={effectiveWrapText}
                            resolvedAnnotations={resolvedActiveAnnotations}
                            commentTarget={commentTarget}
                            activeContextKey={() => activeReviewContext()?.key ?? null}
                            renderAnnotation={renderDiffAnnotation}
                            onToggleFile={toggleDiffFileExpanded}
                            onCommentFile={openFileCommentComposer}
                            onCopyPath={copyFilePath}
                            onOpenFile={(filePath) => props.onOpenFile?.(filePath)}
                            onOpenCommentsDrawer={(filePath) => {
                              jumpToFile(filePath);
                              reviewDrawerOpen.set(true);
                            }}
                            onToggleStage={(row) => void toggleStage(row)}
                            onRequestDiscard={requestDiscard}
                            onConfirmDiscard={(row) => void confirmDiscard(row)}
                            onCancelDiscard={cancelDiscard}
                            onRegisterDiffView={registerFileDiffView}
                            onUnregisterDiffView={unregisterFileDiffView}
                            onOpenComposerFromRange={openComposerFromRange}
                            onOpenComposerFromDiffLine={openComposerFromDiffLine}
                            onLineSelectionChange={handleFileLineSelectionChange}
                          />
                        )}
                      </List>
                    )}
                  </Each>
                </If>
              </ResizablePanel>

              <ResizablePanel
                size={treePaneSize()}
                minSize={180}
                visible={fileTreeOpen()}
                class="min-w-0 flex-col border-l border-border/60 bg-background"
              >
                <If when={fileTreeOpen()}>
                  <View class="flex-1 min-h-0 flex-col">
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
                        testID="vcs-tree-filter"
                        value={fileTreeFilterQuery()}
                        onChange={({ value }) => fileTreeFilterQuery.set(value)}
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
                      accessibilityLabel="Changed files tree"
                      testID="vcs-file-tree"
                      class="flex-1 min-h-0"
                      listClass="p-1"
                      itemClass="rounded-md transition hover:bg-accent/60 selected:bg-accent/80 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                      renderItem={renderTreeItem}
                    />
                  </View>
                </If>
              </ResizablePanel>
            </ResizablePanelGroup>
          </If>
        </View>

        {/* Compact Review Comments bar — shown when comments, composer, or notices exist */}
        <If when={hasReviewBar()}>
          <View
            testID="vcs-review-panel"
            class="shrink-0 border-t border-border/60 bg-muted/20 px-3 py-2 gap-1.5"
          >
            <View class="flex-row items-center gap-1.5">
              <BaseButton
                onPress={() => reviewDrawerOpen.update((open) => !open)}
                accessibilityLabel={
                  reviewDrawerOpen() ? "Collapse review comments" : "Expand review comments"
                }
                class="flex-1 min-w-0 flex-row items-center gap-1.5"
              >
                <UiIcon
                  name={reviewDrawerOpen() ? "chevronDown" : "chevronRight"}
                  class="size-3.5 shrink-0 tint-muted-foreground"
                />
                <UiIcon name="messageSquare" class="size-3.5 shrink-0 tint-muted-foreground" />
                <If when={localReviewWrite() === "saving"} else={
                  <View class="flex-row items-center gap-1.5 min-w-0">
                    <Text class="truncate text-xs font-medium text-muted-foreground">
                      Review comments
                    </Text>
                    <Badge
                      variant="secondary"
                      label={`${totalReviewCount()}`}
                      class="h-4 px-1.5 font-mono text-[10px]"
                    />
                  </View>
                }>
                  <Text class="truncate text-xs text-muted-foreground" testID="vcs-review-saving">
                    Saving locally…
                  </Text>
                </If>
              </BaseButton>
              <If when={totalReviewCount() > 0}>
                <Button
                  size="xs"
                  variant="ghost"
                  label="Clear all"
                  onPress={clearAnnotations}
                  testID="vcs-clear-review"
                  class="h-6 px-2 text-xs"
                />
              </If>
              <Button
                size="xs"
                variant="default"
                label={sendReviewButtonLabel(totalReviewCount(), reviewBusy())}
                disabled={!canSendReview()}
                onPress={() => void sendReview()}
                testID="vcs-send-review"
                class="h-6 px-2 text-xs"
              >
                <If when={reviewBusy()}>
                  <Spinner class="size-3" />
                </If>
              </Button>
            </View>

            <If when={fileCommentDraft() !== null}>
              <Card
                class="gap-0 rounded-md border-primary/40 bg-background py-0 shadow-none"
                testID="vcs-file-comment-composer"
              >
                <CardContent class="gap-1.5 p-2">
                  <View class="flex-row items-center gap-1.5">
                    <UiIcon name="messageSquare" class="size-3 shrink-0 tint-primary" />
                    <Text class="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                      {fileCommentDraft()?.filePath ?? ""}
                    </Text>
                    <CompactSelect
                      items={[
                        { value: "new", title: "New" },
                        { value: "old", title: "Old" },
                      ]}
                      value={fileCommentDraft()?.side ?? "new"}
                      size="xs"
                      onValueChange={({ value }) => {
                        if (value !== "old" && value !== "new") return;
                        fileCommentDraft.update((current) =>
                          current === null ? null : { ...current, side: value },
                        );
                      }}
                      accessibilityLabel="Diff side"
                      testID="vcs-file-comment-side"
                      class="w-[68px]"
                    />
                    <BaseInput
                      value={fileCommentDraft()?.startLine ?? ""}
                      onChange={({ value }) => {
                        fileCommentError.set(null);
                        fileCommentDraft.update((current) =>
                          current === null ? null : { ...current, startLine: value },
                        );
                      }}
                      placeholder="Start"
                      accessibilityLabel="Start line"
                      testID="vcs-file-comment-start-line"
                      class="h-6 w-14 rounded-md border border-border/60 bg-background px-1.5 font-mono text-xs text-foreground"
                    />
                    <Text class="text-xs text-muted-foreground">–</Text>
                    <BaseInput
                      value={fileCommentDraft()?.endLine ?? ""}
                      onChange={({ value }) => {
                        fileCommentError.set(null);
                        fileCommentDraft.update((current) =>
                          current === null ? null : { ...current, endLine: value },
                        );
                      }}
                      placeholder="End"
                      accessibilityLabel="End line"
                      testID="vcs-file-comment-end-line"
                      class="h-6 w-14 rounded-md border border-border/60 bg-background px-1.5 font-mono text-xs text-foreground"
                    />
                  </View>
                  <If when={fileCommentPreviewSnippet() !== ""}>
                    <View class="rounded border border-border/50 bg-muted/40 px-2 py-1">
                      <Text
                        class="font-mono text-[11px] text-muted-foreground select-text"
                        testID="vcs-file-comment-snippet"
                      >
                        {fileCommentPreviewSnippet()}
                      </Text>
                    </View>
                  </If>
                  <BaseInput
                    value={fileCommentDraft()?.body ?? ""}
                    onChange={({ value }) => {
                      fileCommentError.set(null);
                      fileCommentDraft.update((current) =>
                        current === null ? null : { ...current, body: value },
                      );
                    }}
                    onSubmit={submitFileComment}
                    onKeyDown={(event) => {
                      if (event.isComposing) return;
                      if (event.key === "Escape") cancelFileCommentComposer();
                    }}
                    autoFocus
                    placeholder="Add a review comment for this line range…"
                    accessibilityLabel="Review comment body"
                    testID="vcs-file-comment-body"
                    class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                  />
                  <If when={fileCommentError() !== null}>
                    <Text class="text-xs text-red-600 dark:text-red-400">
                      {fileCommentError() ?? ""}
                    </Text>
                  </If>
                  <View class="flex-row items-center justify-end gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Cancel"
                      onPress={cancelFileCommentComposer}
                      testID="vcs-file-comment-cancel"
                      class="h-6 px-2 text-xs"
                    />
                    <Button
                      size="xs"
                      variant="default"
                      label="Add comment"
                      disabled={(fileCommentDraft()?.body ?? "").trim() === ""}
                      onPress={submitFileComment}
                      testID="vcs-file-comment-submit"
                      class="h-6 px-2 text-xs"
                    />
                  </View>
                </CardContent>
              </Card>
            </If>

            <If when={localReviewWrite() === "failed"}>
              <Alert variant="destructive" icon="circle-alert" class="px-2 py-1.5" testID="vcs-review-storage-failed">
                <AlertDescription
                  description="Could not save reviews on this device. Recent edits may be lost on reload."
                  class="text-xs"
                />
              </Alert>
            </If>
            <If when={reviewOpenNotice() !== null}>
              <Alert
                variant="default"
                icon="triangle-alert"
                class="border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
                testID="vcs-review-open-notice"
              >
                <AlertDescription
                  description={reviewOpenNotice() ?? ""}
                  class="text-xs text-amber-800 dark:text-amber-300"
                />
              </Alert>
            </If>
            <If when={detachedDraft() !== null}>
              <Alert
                variant="default"
                icon="triangle-alert"
                class="border-amber-500/40 bg-amber-500/10 px-2 py-1.5"
                testID="vcs-review-draft-kept"
              >
                <AlertDescription class="gap-1">
                  <Text
                    class="text-xs text-amber-800 dark:text-amber-300"
                    testID="vcs-review-draft-kept-location"
                  >
                    {`Draft kept — ${detachedDraftLocation()} is not in the current diff.`}
                  </Text>
                  <If when={(detachedDraft()?.text ?? "") !== ""}>
                    <Text
                      class="text-xs font-mono text-foreground select-text"
                      testID="vcs-review-draft-text"
                    >
                      {detachedDraft()?.text ?? ""}
                    </Text>
                  </If>
                  <Button
                    size="xs"
                    variant="ghost"
                    label="Discard draft"
                    onPress={discardDetachedDraft}
                    testID="vcs-review-draft-discard"
                    class="h-6 self-start px-2 text-xs"
                  />
                </AlertDescription>
              </Alert>
            </If>

            <If when={reviewDrawerOpen() && totalReviewCount() > 0}>
              <Scroll style={{ maxHeight: 200 }} contentClass="gap-1" testID="vcs-review-annotations">
                <Each of={resolvedActiveAnnotations()} key={(entry) => entry.annotation.id}>
                  {(entry) => {
                    const isEditing = computed(
                      () =>
                        editingCommentKind() === "annotation" &&
                        editingCommentId() === entry().annotation.id,
                    );
                    return (
                      <View
                        class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5"
                        testID={`vcs-review-annotation-${entry().annotation.id}`}
                      >
                        <View class="flex-row items-center gap-1.5">
                          <BaseButton
                            onPress={() => openAnnotationSource(entry().annotation.id)}
                            accessibilityLabel={`Open ${resolvedAnnotationLocation(entry())} in Files`}
                            testID={`vcs-review-annotation-open-${entry().annotation.id}`}
                            class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
                          >
                            <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                            <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                              {resolvedAnnotationLocation(entry())}
                            </Text>
                          </BaseButton>
                          <Badge
                            variant="secondary"
                            label={`${entry().annotation.side} · ${
                              entry().lines.length > 1
                                ? entry().rangeLabel
                                : entry().annotation.lineKind === "add"
                                  ? "added"
                                  : entry().annotation.lineKind === "del"
                                    ? "deleted"
                                    : "context"
                            }`}
                            class="h-4 shrink-0 px-1.5 text-[10px] font-normal"
                          />
                          <UiIconButton
                            icon="pencil"
                            size="xs"
                            accessibilityLabel={`Edit review comment on ${resolvedAnnotationLocation(entry())}`}
                            onPress={() =>
                              startEditAnnotation(
                                entry().annotation.id,
                                entry().annotation.comment,
                              )
                            }
                            testID={`vcs-review-annotation-edit-${entry().annotation.id}`}
                          />
                          <UiIconButton
                            icon="trash"
                            size="xs"
                            tone="danger"
                            accessibilityLabel={`Delete review comment on ${reviewLocationLabel({
                              filePath: entry().annotation.filePath,
                              lineNumber: entry().startLineNumber,
                              endLineNumber: entry().lineNumber,
                              repositoryName: entry().annotation.repositoryName,
                              repositoryRelativePath:
                                entry().annotation.repositoryRelativePath,
                            })}`}
                            onPress={() => removeAnnotation(entry().annotation.id)}
                            testID={`vcs-review-annotation-delete-${entry().annotation.id}`}
                          />
                        </View>
                        <If when={isEditing()}>
                          <View class="gap-1 pt-0.5">
                            <BaseInput
                              value={editingCommentDraft()}
                              onChange={({ value }) => editingCommentDraft.set(value)}
                              onSubmit={saveEditComment}
                              onKeyDown={(event) => {
                                if (event.isComposing) return;
                                if (event.key === "Escape") cancelEditComment();
                              }}
                              autoFocus
                              placeholder="Edit review comment…"
                              testID={`vcs-review-annotation-edit-input-${entry().annotation.id}`}
                              class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                            />
                            <View class="flex-row items-center justify-end gap-1.5">
                              <Button
                                size="xs"
                                variant="ghost"
                                label="Cancel"
                                onPress={cancelEditComment}
                                class="h-6 px-2 text-xs"
                              />
                              <Button
                                size="xs"
                                variant="default"
                                label="Save"
                                disabled={editingCommentDraft().trim() === ""}
                                onPress={saveEditComment}
                                testID={`vcs-review-annotation-edit-save-${entry().annotation.id}`}
                                class="h-6 px-2 text-xs"
                              />
                            </View>
                          </View>
                        </If>
                        <If when={!isEditing() && entry().annotation.comment !== ""}>
                          <Text class="text-xs text-foreground select-text">
                            {entry().annotation.comment}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>

                <Each of={localComments()} key={(comment) => comment.id}>
                  {(comment) => {
                    const rangeLabel = computed(() =>
                      localDiffCommentRangeLabel(comment()),
                    );
                    const isEditing = computed(
                      () =>
                        editingCommentKind() === "local" &&
                        editingCommentId() === comment().id,
                    );
                    return (
                      <View
                        class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5"
                        testID={`vcs-local-comment-${comment().id}`}
                      >
                        <View class="flex-row items-center gap-1.5">
                          <BaseButton
                            onPress={() => jumpToFile(comment().filePath)}
                            accessibilityLabel={`Jump to ${comment().filePath}:${rangeLabel()}`}
                            testID={`vcs-local-comment-open-${comment().id}`}
                            class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
                          >
                            <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                            <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                              {`${comment().filePath}:${rangeLabel()}`}
                            </Text>
                          </BaseButton>
                          <Badge
                            variant="secondary"
                            label={`${comment().side} · ${rangeLabel()}`}
                            class="h-4 shrink-0 px-1.5 text-[10px] font-normal"
                          />
                          <UiIconButton
                            icon="pencil"
                            size="xs"
                            accessibilityLabel={`Edit review comment on ${comment().filePath}:${rangeLabel()}`}
                            onPress={() =>
                              startEditLocalComment(comment().id, comment().body)
                            }
                            testID={`vcs-local-comment-edit-${comment().id}`}
                          />
                          <UiIconButton
                            icon="trash"
                            size="xs"
                            tone="danger"
                            accessibilityLabel={`Delete review comment on ${comment().filePath}:${rangeLabel()}`}
                            onPress={() => removeLocalComment(comment().id)}
                            testID={`vcs-local-comment-delete-${comment().id}`}
                          />
                        </View>
                        <If when={comment().lineSnippet.trim() !== ""}>
                          <View class="rounded border border-border/40 bg-muted/35 px-2 py-1">
                            <Text class="font-mono text-[11px] text-muted-foreground select-text">
                              {comment().lineSnippet}
                            </Text>
                          </View>
                        </If>
                        <If when={isEditing()}>
                          <View class="gap-1 pt-0.5">
                            <BaseInput
                              value={editingCommentDraft()}
                              onChange={({ value }) => editingCommentDraft.set(value)}
                              onSubmit={saveEditComment}
                              onKeyDown={(event) => {
                                if (event.isComposing) return;
                                if (event.key === "Escape") cancelEditComment();
                              }}
                              autoFocus
                              placeholder="Edit review comment…"
                              testID={`vcs-local-comment-edit-input-${comment().id}`}
                              class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                            />
                            <View class="flex-row items-center justify-end gap-1.5">
                              <Button
                                size="xs"
                                variant="ghost"
                                label="Cancel"
                                onPress={cancelEditComment}
                                class="h-6 px-2 text-xs"
                              />
                              <Button
                                size="xs"
                                variant="default"
                                label="Save"
                                disabled={editingCommentDraft().trim() === ""}
                                onPress={saveEditComment}
                                testID={`vcs-local-comment-edit-save-${comment().id}`}
                                class="h-6 px-2 text-xs"
                              />
                            </View>
                          </View>
                        </If>
                        <If when={!isEditing()}>
                          <Text class="text-xs text-foreground select-text">
                            {comment().body}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </View>
        </If>
      </If>
      <Dialog
        open={pendingPush() !== null}
        accessibilityLabel="Confirm default branch action"
        testID="vcs-default-dialog"
        onOpenChange={({ open }) => { if (!open) pendingPush.set(null); }}
      >
        <DialogContent class="max-w-md gap-3 p-5">
          <DialogHeader>
            <DialogTitle text={`${pendingPush()?.label} on ${pendingPush()?.branch}?`} />
            <DialogDescription
              text={
                pendingPush()?.feature
                  ? "This is the default branch. You can commit on a new branch named from your commit message."
                  : "This is the default branch. To keep changes separate, cancel and switch branches first."
              }
            />
          </DialogHeader>
          <If when={pendingPush()?.feature !== undefined}>
            <Button
              size="sm"
              label="Check out feature branch & continue"
              variant="default"
              testID="vcs-default-feature"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush(true)}
            />
          </If>
          <If when={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef}>
            <Alert variant="destructive" icon="circle-alert">
              <AlertDescription description="Branch changed. Cancel and review the new target." />
            </Alert>
          </If>
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              label="Cancel"
              testID="vcs-default-cancel"
              onPress={() => pendingPush.set(null)}
            />
            <Button
              size="sm"
              label="Continue"
              variant={pendingPush()?.feature ? "secondary" : "default"}
              testID="vcs-default-confirm"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingRollback() !== null}
        testID="checkpoint-rollback-dialog"
        accessibilityLabel="Confirm checkpoint rollback"
        onOpenChange={({ open }) => {
          if (!open) cancelRollback();
        }}
      >
        <DialogContent
          showCloseButton={!pendingRollbackBusy()}
          class="max-w-md gap-3 p-5"
        >
          <DialogHeader>
            <DialogTitle text="Roll back to checkpoint?" />
            <DialogDescription
              text={`${pendingRollback()?.checkpoint.gitRef ?? ""} · Run ${pendingRollback()?.checkpoint.runId ?? ""}`}
              class="font-mono text-xs"
            />
          </DialogHeader>

          <View class="gap-1.5" testID="checkpoint-rollback-warning">
            <Text class="text-xs leading-relaxed text-foreground">
              {`Workspace files will be restored to this checkpoint, which may undo changes made after Run ${pendingRollback()?.checkpoint.runId ?? ""}.`}
            </Text>
            <Text class="text-xs leading-relaxed text-muted-foreground">
              Native session history after this target may also be rolled back if supported by the active provider session. Local timeline history records are preserved.
            </Text>
          </View>

          <If when={!pendingRollbackBusy() && pendingRollbackBlockReason() !== null}>
            <View testID="checkpoint-rollback-blocked-reason">
              <UiErrorBanner
                tone="warning"
                message={pendingRollbackBlockReason()}
              />
            </View>
          </If>

          <If when={rollbackError() !== null}>
            <View testID="checkpoint-rollback-error">
              <UiErrorBanner message={rollbackError()} />
            </View>
          </If>

          <DialogFooter>
            <Button
              size="sm"
              variant="ghost"
              label="Cancel"
              disabled={pendingRollbackBusy()}
              onPress={cancelRollback}
              testID="checkpoint-rollback-cancel"
            />
            <Button
              size="sm"
              variant="destructive"
              label={pendingRollbackBusy() ? "Rolling back…" : "Confirm rollback"}
              disabled={
                pendingRollbackBusy() ||
                pendingRollbackLiveCheckpoint() === null ||
                pendingRollbackBlockReason() !== null
              }
              onPress={() => void confirmRollback()}
              testID="checkpoint-rollback-confirm"
            >
              <If when={pendingRollbackBusy()}>
                <Spinner class="size-3" />
              </If>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
