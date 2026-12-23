import type { Accessor, InputRef, KeyEvent, PressEvent } from "nsh";
import { cleanup, computed, effect, keymap, lifecycle, List, Scroll, signal, Text, untracked, View } from "nsh";
import type { ListRef, ViewRef } from "nsh";
import { Button, Checkbox, Dialog, Input, Select, Switch } from "nsh/base";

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
  type DiffDisplayLine,
  type VcsEntryRow,
} from "./logic";
import {
  adjacentReviewLine,
  createReviewAnnotation,
  formatReviewMessage,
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
import { SelectTrigger, UiButton, UiErrorBanner } from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
  onChangedFileCount?: (count: number) => void;
  onOpenFile?: (path: string, line?: number) => void;
}

const SELECT_POPUP_CLASS =
  "rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-md";
const SELECT_ITEM_CLASS =
  "h-7 flex-row items-center rounded-md px-2 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50";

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
  { value: "working", title: "Working Tree" },
  { value: "staged", title: "Staged" },
  { value: "unstaged", title: "Unstaged" },
  { value: "branch_base", title: "Branch vs Base" },
  { value: "commit", title: "Commit" },
  { value: "checkpoint", title: "Checkpoint" },
];

const STACKED_ACTION_ITEMS: ReadonlyArray<{ value: GitStackedAction; title: string }> = [
  { value: "commit", title: "Commit" },
  { value: "commit_push", title: "Commit & Push" },
  { value: "commit_push_pr", title: "Commit, Push & PR" },
];

function diffScopeLabel(scope: GitDiffScope): string {
  switch (scope) {
    case "working":
      return "Working Tree";
    case "staged":
      return "Staged";
    case "unstaged":
      return "Unstaged";
    case "branch_base":
      return "Branch vs Base";
    case "commit":
      return "Commit";
    case "checkpoint":
      return "Checkpoint";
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

function diffLineClassList(
  kind: DiffDisplayLine["kind"],
  highlighted = false,
): Record<string, boolean> {
  return {
    "bg-emerald-500/10": kind === "add" && !highlighted,
    "bg-red-500/10": kind === "del" && !highlighted,
    "bg-sky-500/10": kind === "hunk" && !highlighted,
    "bg-primary/10": highlighted,
    "text-emerald-700 dark:text-emerald-300": kind === "add",
    "text-red-700 dark:text-red-300": kind === "del",
    "text-sky-700 dark:text-sky-300": kind === "hunk",
    "text-muted-foreground": kind === "meta",
    "text-foreground": kind === "context",
  };
}

type SplitDiffRow =
  | { readonly kind: "full"; readonly line: ReviewDiffLine }
  | {
      readonly kind: "pair";
      readonly left: ReviewDiffLine | null;
      readonly right: ReviewDiffLine | null;
    };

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

function buildSplitDiffRows(lines: readonly ReviewDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let dels: ReviewDiffLine[] = [];
  let adds: ReviewDiffLine[] = [];

  const flushChanges = () => {
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i += 1) {
      rows.push({
        kind: "pair",
        left: dels[i] ?? null,
        right: adds[i] ?? null,
      });
    }
    dels = [];
    adds = [];
  };

  for (const line of lines) {
    if (line.kind === "del") {
      dels.push(line);
      continue;
    }
    if (line.kind === "add") {
      adds.push(line);
      continue;
    }
    flushChanges();
    if (line.kind === "context") {
      rows.push({ kind: "pair", left: line, right: line });
    } else {
      rows.push({ kind: "full", line });
    }
  }
  flushChanges();
  return rows;
}

function reviewLineHighlightClassList(
  annotated: boolean,
  commenting: boolean,
): Record<string, boolean> {
  return {
    "ring-1 ring-inset ring-primary/30": annotated && !commenting,
    "ring-1 ring-inset ring-primary/60": commenting,
  };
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
      <Button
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
      </Button>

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
        <Button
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
        </Button>
      </View>
      <Input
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
        <UiButton
          size="xs"
          variant="ghost"
          label="Cancel"
          onPress={props.onCancel}
          testID="vcs-review-comment-cancel"
        />
        <UiButton
          size="xs"
          variant="ghost"
          label="Quote"
          onPress={props.onQuote}
          testID="vcs-review-comment-quote"
        />
        <UiButton
          size="xs"
          variant="primary"
          label="Add comment"
          disabled={props.draft().trim() === ""}
          onPress={props.onSubmit}
          testID="vcs-review-comment-submit"
        />
      </View>
    </View>
  );
}

export function ChangesTab(props: ChangesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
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
  const filesOpen = signal(true);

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
  const selectedKey = signal<string | null>(null);
  const patchCache = new ReviewPatchCache();
  const reviewWindow = signal<ReviewFileWindow | null>(null);
  const diff = signal<GitFilePatch | VcsDiffSnapshot | null>(null);
  const diffLoadedKey = signal<string | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);
  const detectedBaseRef = signal<string | null>(null);

  const annotations = signal<ReviewAnnotation[]>([]);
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
  let lastDraftRestoreState: {
    readonly scopeKey: string;
    readonly diff: GitFilePatch | VcsDiffSnapshot | null;
    readonly loadedKey: string | null;
    readonly loading: boolean;
    readonly error: string | null;
    readonly current: boolean;
    readonly hasSelection: boolean;
  } | null = null;
  const lineRefs = new Map<string, ViewRef>();

  let mounted = true;
  let lifecycleState: ChangesLifecycleState = lifecycle();
  let autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRefresh: {
    readonly mode: ChangesRefreshMode;
    readonly controller: AbortController;
  } | null = null;
  let lastRefreshCompletedAt = 0;
  let receivingVcs = false;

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
    return (
      current !== null &&
      loadedKey !== null &&
      loadedKey === expectedDiffKey()
    );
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
  const reviewPatchSections = computed(() => {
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
  const reviewDiffLines = computed(() =>
    parseReviewPatchSections(reviewPatchSections()),
  );
  const showDiffStats = computed(() => {
    const current = displayDiff();
    if (current === null || current.binary) return false;
    if (
      diffScope() === "checkpoint" &&
      checkpointMode() !== "refs" &&
      checkpointRepositoryView().isEmpty
    ) {
      return false;
    }
    return true;
  });
  const diffStats = computed(() => {
    let additions = 0;
    let deletions = 0;
    for (const line of reviewDiffLines()) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
    return { additions, deletions };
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
  const splitRows = computed(() => buildSplitDiffRows(reviewDiffLines()));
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
  const resolvedActiveAnnotations = computed(() =>
    resolveReviewAnnotations(activeReviewAnnotations(), reviewDiffLines()),
  );
  const annotationKeys = computed(() => {
    const keys = new Set<string>();
    for (const entry of resolvedActiveAnnotations()) {
      for (const key of entry.anchorKeys) keys.add(key);
    }
    return keys;
  });
  const canSendReview = computed(
    () =>
      activeReviewAnnotations().length > 0 &&
      environmentId() !== null &&
      threadId() !== null &&
      diffIsCurrent() &&
      !diffLoading() &&
      diffError() === null &&
      !reviewBusy(),
  );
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

  // A refreshed virtual list may only mount the first few rows. Reveal the
  // resolved endpoint so its editor can mount even thousands of lines down.
  let reviewList: ListRef | null = null;
  const reviewLineListIndex = (key: string): number =>
    splitView()
      ? splitRows().findIndex(
          (row) =>
            row.kind === "pair" &&
            (row.left?.annotationKey === key || row.right?.annotationKey === key),
        )
      : reviewDiffLines().findIndex((line) => line.annotationKey === key);
  const revealLineKey = (
    key: string | null,
    focus: boolean,
    remaining = 4,
  ) => {
    if (key === null) return;
    const context = activeReviewContext()?.key ?? null;
    const listKey = reviewListKey();
    queueMicrotask(() => {
      if (
        !mounted ||
        (activeReviewContext()?.key ?? null) !== context ||
        reviewListKey() !== listKey ||
        (focus && pendingLineFocusKey !== key)
      ) {
        return;
      }
      const node = lineRefs.get(key);
      if (node !== undefined && node !== null) {
        if (focus) {
          pendingLineFocusKey = null;
          node.focus();
        }
        return;
      }
      if (reviewList !== null) {
        const index = reviewLineListIndex(key);
        if (index >= 0) {
          reviewList.scrollToIndex({ index, viewPosition: 0.5, animated: false });
        }
      }
      if (focus && remaining > 0) {
        revealLineKey(key, true, remaining - 1);
      } else if (focus) {
        pendingLineFocusKey = null;
      }
    });
  };
  const revealDraft = () => {
    const key = commentTarget()?.line.annotationKey;
    if (!key) return;
    const context = reviewListKey();
    queueMicrotask(() => {
      if (
        !mounted ||
        context !== reviewListKey() ||
        commentTarget()?.line.annotationKey !== key
      ) {
        return;
      }
      revealLineKey(key, false);
    });
  };
  const attachReviewList = (list: ListRef | null) => {
    reviewList = list;
    if (list) untracked(revealDraft);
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
    },
    page?: { window: ReviewFileWindow; start: number; previous: number[] },
  ) => {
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
    diff.set(null);
    diffLoadedKey.set(null);
    diffError.set(null);
    lineRefs.clear();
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
        requestKey === null ||
        expectedDiffKey() !== requestKey
      ) {
        return;
      }
      if (deferred) {
        const metadata = patch;
        const priorPath = prior?.key === requestKey ? prior.metadata.files?.[prior.start]?.path : undefined;
        const start = page?.start ?? (priorPath ? Math.max(0, metadata.files?.findIndex(f => f.path === priorPath) ?? 0) : 0);
        const result = await readReviewWindow(props.registry, env, tid, metadata, start, controller.signal, patchCache);
        if (mine !== diffGeneration || controller.signal.aborted || !mounted ||
            environmentId() !== env || threadId() !== tid || expectedDiffKey() !== requestKey) return;
        patch = result.snapshot;
        reviewWindow.set({ key: requestKey, metadata, start, end: result.end, previous: page?.previous ?? [] });
        if (trackedFirst && metadata.incomplete) {
          completingReview.set(true);
          if (result.end > start) {
            diff.set(patch);
            diffLoadedKey.set(requestKey);
            diffLoading.set(false);
          }
          const current = () => mine === diffGeneration && !controller.signal.aborted && mounted &&
            environmentId() === env && threadId() === tid && expectedDiffKey() === requestKey;
          const response = await props.registry.fetchVcsDiff(env, tid, "", false, controller.signal, {
            scope, metadataOnly: true, includeFileFingerprints: true,
            completionToken: metadata.completionToken, completionDelta: true,
            ignoreWhitespace: metadata.ignoreWhitespace,
          });
          if (!current()) return;
          const full = completeReviewMetadata(metadata, response);
          if (response.completionMode && result.end > start) {
            reviewWindow.set({ key: requestKey, metadata: full, start, end: result.end, previous: [] });
            return;
          }
          const fullStart = priorPath ? Math.max(0, full.files?.findIndex(f => f.path === priorPath) ?? 0) : 0;
          const replacement = await readReviewWindow(props.registry, env, tid, full, fullStart, controller.signal, patchCache);
          if (!current()) return;
          patch = replacement.snapshot;
          reviewWindow.set({ key: requestKey, metadata: full, start: fullStart, end: replacement.end, previous: [] });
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
      diffError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeDiffController === controller) activeDiffController = null;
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
    lineRefs.clear();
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
      const key = selectedKey();
      if (key === allFilesKey) {
        void loadScopedDiff(scope);
        return;
      }
      if (key === null) return;
      const row = rows().find((entry) => entry.key === key);
      if (row === undefined) {
        clearSelectedDiff();
        return;
      }
      void loadScopedDiff(scope, { path: row.path, staged: row.staged });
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
    resetCommentTarget();
    diffError.set(null);

    if (isFileListScope(next)) {
      const key = selectedKey();
      if (key === allFilesKey) {
        void loadScopedDiff(next);
        return;
      }
      if (key === null) {
        diff.set(null);
        diffLoadedKey.set(null);
        return;
      }
      const staged = key.startsWith("staged:");
      if ((next === "staged" && !staged) || (next === "unstaged" && staged)) {
        clearSelectedDiff();
        return;
      }
      const row = rows().find((entry) => entry.key === key);
      if (row !== undefined) {
        void loadScopedDiff(next, { path: row.path, staged: row.staged });
      }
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
    lineRefs.clear();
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
    if (!mounted || receivingVcs || autoRefreshTimer !== null || activeRefresh !== null) return;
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
    if (!mounted) return false;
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
          reloadActiveDiff();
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
      } else if (mode === "manual" && hasDiffSelection()) {
        reloadActiveDiff();
      }

      if (mode === "background" && isFileListScope(diffScope())) {
        const selected = selectedKey();
        if (
          selected === allFilesKey ? branchHeadChanged :
          selected !== null && !vcsEntryRows(nextStatus).some((row) => row.key === selected)
        ) {
          clearSelectedDiff();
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
    lastRefreshCompletedAt = 0;
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    branchBaseRefsGeneration += 1;
    reviewGeneration += 1;
    reviewHydrationGeneration += 1;
    rollbackGeneration += 1;
    rollbackInFlight = false;
    lineRefs.clear();
    reviewContextInitialized = false;
    lastReviewContextKey = null;
    commentOriginKey = null;
    rangeAnchorLine = null;
    rangeAnchorContextKey = null;
    rangeEndpointLine = null;
    rangeEndpointContextKey = null;
    pendingLineFocusKey = null;
    composerAutoFocus.set(true);
    reviewOpenNotice.set(null);
    status.set(null);
    notAGitRepo.set(false);
    checkpoints.set([]);
    branches.set(null);
    loading.set(false);
    error.set(null);
    actionError.set(null);
    branchError.set(null);
    branchBusy.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    gitOpBusy.set(null);
    gitOpFeedback.set(null);
    pendingPush.set(null);
    pushGeneration += 1;
    stackedGeneration += 1;
    retryAction.set(null);
    commitMessage.set("");
    commitBusy.set(false);
    stackedAction.set("commit");
    stageAll.set(false);
    fileSelectionOpen.set(false);
    chosenCommitPaths.set(new Set());
    prTitle.set("");
    prBase.set("");
    stackedResult.set(null);
    diffScope.set("working");
    commits.set([]);
    commitsLoading.set(false);
    commitsError.set(null);
    commitsTruncated.set(false);
    selectedCommitSha.set(null);
    branchBaseRef.set(null);
    branchBaseRefs.set(null);
    branchBaseRefsLoading.set(false);
    checkpointMode.set("full_thread");
    checkpointFromTurn.set(0);
    checkpointToTurn.set(0);
    selectedCheckpointRef.set(null);
    checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    checkpointTurnDiff.set(null);
    checkpointRepositoryKey.set(null);
    filesOpen.set(true);
    patchCache.clear();
    selectedKey.set(null);
    reviewWindow.set(null);
    diff.set(null);
    diffLoadedKey.set(null);
    detectedBaseRef.set(null);
    diffError.set(null);
    diffLoading.set(false);
    reviewHydratedKey.set(null);
    annotations.set(
      env !== null && tid !== null
        ? listReviewSessionAnnotations(env, tid)
        : [],
    );
    const hydrationGeneration = reviewHydrationGeneration;
    if (env !== null && tid !== null) {
      const markHydrated = () => {
        if (
          !mounted ||
          hydrationGeneration !== reviewHydrationGeneration ||
          environmentId() !== env ||
          threadId() !== tid
        ) {
          return;
        }
        annotations.set(listReviewSessionAnnotations(env, tid));
        reviewHydratedKey.set(JSON.stringify([env, tid]));
      };
      void hydrateReviewSession(env).then(markHydrated, markHydrated);
    }
    commentTarget.set(null);
    commentDraft.set("");
    detachedDraft.set(null);
    activeDraftAnchor = null;
    lastDraftRestoreState = null;
    reviewBusy.set(false);
    stagingKey.set(null);
    discardingKey.set(null);
    confirmDiscardKey.set(null);
    pendingRollback.set(null);
    rollingBackId.set(null);
    rollbackError.set(null);
    rollbackSuccess.set(null);
    if (env !== null && tid !== null) {
      void refresh("manual");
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
    lineRefs.clear();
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
      lineRefs.clear();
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
    if (!current || !tid || !env || !isChangesRefreshVisible(lifecycle()) ||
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
      if (env === null || tid === null) return;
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

  const registerLineRef = (
    key: string | null,
    node: ViewRef | null | undefined,
  ) => {
    if (key === null) return;
    if (node === null || node === undefined) lineRefs.delete(key);
    else lineRefs.set(key, node);
  };

  const focusLineKey = (key: string | null) => {
    if (key === null) return;
    pendingLineFocusKey = key;
    revealLineKey(key, true);
  };

  const reviewLineAccessibilityLabel = (line: ReviewDiffLine): string => {
    const kindLabel =
      line.kind === "add" ? "added" : line.kind === "del" ? "deleted" : "context";
    const location =
      line.filePath === null
        ? "unknown file"
        : reviewLocationLabel({
            filePath: line.filePath,
            lineNumber: line.lineNumber,
            repositoryName: line.repositoryName,
            repositoryRelativePath: line.repositoryRelativePath,
          });
    return `Add review comment on ${kindLabel} line ${line.lineNumber ?? "?"} in ${location}`;
  };

  const copyReviewLine = (line: ReviewDiffLine): ReviewDiffLine => ({
    ...line,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  });

  const focusComposerInput = () => {
    composerFocusRequest.update((value) => value + 1);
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

  const moveReviewFocus = (line: ReviewDiffLine, direction: -1 | 1) => {
    const context = activeReviewContext();
    if (context === null) return;
    const neighbor = adjacentReviewLine(reviewDiffLines(), line, direction);
    if (neighbor === null) return;
    const current = commentTarget();
    if (current !== null && current.contextKey === context.key) {
      const text = commentDraft();
      const nextTarget: ReviewCommentTarget = {
        contextKey: context.key,
        line: copyReviewLine(neighbor),
        lines: [copyReviewLine(neighbor)],
      };
      rangeAnchorLine = copyReviewLine(neighbor);
      rangeAnchorContextKey = context.key;
      rangeEndpointLine = copyReviewLine(neighbor);
      rangeEndpointContextKey = context.key;
      commentOriginKey = neighbor.annotationKey;
      commentTarget.set(nextTarget);
      activeDraftAnchor = createDraftAnchor(context, nextTarget);
      persistOpenDraft(context, nextTarget, text);
      detachedDraft.set(null);
      composerAutoFocus.set(false);
    }
    focusLineKey(neighbor.annotationKey);
  };

  const extendOrContractReviewRange = (
    line: ReviewDiffLine,
    direction: -1 | 1,
  ) => {
    const context = activeReviewContext();
    if (context === null || line.annotationKey === null) return;
    const lines = reviewDiffLines();
    const hasRange =
      rangeAnchorLine !== null &&
      rangeAnchorContextKey === context.key &&
      rangeEndpointLine !== null &&
      rangeEndpointContextKey === context.key;
    const anchor = hasRange ? rangeAnchorLine! : line;
    const endpoint = hasRange ? rangeEndpointLine! : line;
    const neighbor = adjacentReviewLine(lines, endpoint, direction);
    if (neighbor === null) return;
    const selection = selectReviewLineRange(lines, anchor, neighbor);
    if (selection === null || selection.length === 0) return;
    const activeEndpoint =
      selection.find(
        (entry) => entry.annotationKey === neighbor.annotationKey,
      ) ?? neighbor;
    const targetLine = selection[selection.length - 1]!;
    const current = commentTarget();
    const hadOpenTarget = current !== null && current.contextKey === context.key;
    const text = hadOpenTarget ? commentDraft() : "";
    rangeAnchorLine = copyReviewLine(anchor);
    rangeAnchorContextKey = context.key;
    rangeEndpointLine = copyReviewLine(activeEndpoint);
    rangeEndpointContextKey = context.key;
    commentOriginKey = activeEndpoint.annotationKey;
    const nextTarget: ReviewCommentTarget = {
      contextKey: context.key,
      line: copyReviewLine(targetLine),
      lines: selection.map(copyReviewLine),
    };
    commentTarget.set(nextTarget);
    if (!hadOpenTarget) commentDraft.set("");
    activeDraftAnchor = createDraftAnchor(context, nextTarget);
    persistOpenDraft(context, nextTarget, text);
    detachedDraft.set(null);
    composerAutoFocus.set(false);
    focusLineKey(activeEndpoint.annotationKey);
  };

  const handleReviewLineKeyDown = (line: ReviewDiffLine, event: KeyEvent) => {
    if (event.isComposing || event.defaultPrevented) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const modifiers = event.modifiers;
    if (
      modifiers.control ||
      modifiers.alt ||
      modifiers.platform ||
      modifiers.altGraph
    ) {
      return;
    }
    const direction = event.key === "ArrowUp" ? -1 : 1;
    if (modifiers.shift) {
      extendOrContractReviewRange(line, direction);
    } else {
      moveReviewFocus(line, direction);
    }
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
    const origin = commentOriginKey;
    discardCommentDraft();
    focusLineKey(origin);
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
    const origin = commentOriginKey;
    annotations.update((list) => [...list, annotation]);
    saveReviewSessionAnnotation(annotation);
    removeReviewSessionDraft(draftScopeKeyFor(context));
    resetCommentTarget();
    detachedDraft.set(null);
    focusLineKey(origin);
  };

  const removeAnnotation = (id: string) => {
    annotations.update((list) => list.filter((annotation) => annotation.id !== id));
    const env = environmentId();
    const tid = threadId();
    if (env !== null && tid !== null) {
      removeReviewSessionAnnotations(env, tid, [id]);
    }
  };

  const clearAnnotations = () => {
    const context = activeReviewContext();
    if (context === null) return;
    const activeIds = new Set(
      activeReviewAnnotations().map((annotation) => annotation.id),
    );
    annotations.update((list) =>
      list.filter((annotation) => !activeIds.has(annotation.id)),
    );
    removeReviewSessionAnnotations(
      context.environmentId,
      context.threadId,
      activeIds,
    );
    discardCommentDraft();
  };

  const sendReview = async () => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    const pending = activeReviewAnnotations();
    if (
      env === null ||
      tid === null ||
      context === null ||
      pending.length === 0 ||
      reviewBusy() ||
      !diffIsCurrent() ||
      diffLoading() ||
      diffError() !== null
    ) {
      return;
    }
    const contextKey = context.key;
    const pendingIds = new Set(pending.map((annotation) => annotation.id));
    const resolvedPending = resolveReviewAnnotations(pending, reviewDiffLines());
    const mine = ++reviewGeneration;
    reviewBusy.set(true);
    actionError.set(null);
    try {
      await dispatchChecked(props.registry, env, {
        type: "runSendMessage",
        threadId: tid,
        runId: crypto.randomUUID(),
        text: formatReviewMessage(resolvedPending),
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
      annotations.update((list) =>
        list.filter(
          (annotation) =>
            !(annotation.contextKey === contextKey && pendingIds.has(annotation.id)),
        ),
      );
      removeReviewSessionAnnotations(env, tid, pendingIds);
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
    if (commentTarget() === null) return;
    const unbind = keymap.bind(
      "escape",
      () => {
        cancelComment();
      },
      { when: "always", overFocused: true, repeat: false },
    );
    cleanup(() => unbind());
  });

  const renderSplitSide = (line: ReviewDiffLine | null, side: "old" | "new") => {
    if (line === null) {
      return <View class="flex-1 min-w-0 min-h-5 bg-muted/15 px-1.5" />;
    }
    const lineNum = side === "old" ? line.oldLineNumber : line.newLineNumber;
    const clickable = line.annotatable && line.annotationKey !== null;
    const annotated =
      line.annotationKey !== null && annotationKeys().has(line.annotationKey);
    const target = commentTarget();
    const commenting =
      target !== null &&
      line.annotationKey !== null &&
      target.lines.some((entry) => entry.annotationKey === line.annotationKey);
    const highlighted = annotated || commenting;
    const colorClasses = {
      ...diffLineClassList(line.kind, highlighted),
      ...reviewLineHighlightClassList(annotated, commenting),
    };
    const display = line.text === "" ? " " : line.text;

    if (clickable) {
      return (
        <View
          ref={(node) => {
            if (line.side === side) registerLineRef(line.annotationKey, node);
          }}
          role="button"
          onPress={(event) => openCommentComposer(line, event)}
          onKeyDown={(event) => handleReviewLineKeyDown(line, event)}
          accessibilityLabel={reviewLineAccessibilityLabel(line)}
          class="flex-1 min-w-0 min-h-5 flex-row items-start gap-1 px-1.5 active:opacity-80"
          classList={colorClasses}
        >
          <Text class="w-6 shrink-0 text-right text-xs font-mono text-muted-foreground/60 select-text">
            {lineNum === null ? "" : String(lineNum)}
          </Text>
          <Text
            class="flex-1 min-w-0 text-xs font-mono select-text"
            classList={{
              ...diffLineClassList(line.kind, highlighted),
              "whitespace-nowrap": !wrapText(),
            }}
          >
            {display}
          </Text>
        </View>
      );
    }

    return (
      <View
        class="flex-1 min-w-0 min-h-5 flex-row items-start gap-1 px-1.5"
        classList={diffLineClassList(line.kind)}
      >
        <Text class="w-6 shrink-0 text-right text-xs font-mono text-muted-foreground/60 select-text">
          {lineNum === null ? "" : String(lineNum)}
        </Text>
        <Text
          class="flex-1 min-w-0 text-xs font-mono select-text"
          classList={{
            ...diffLineClassList(line.kind),
            "whitespace-nowrap": !wrapText(),
          }}
        >
          {display}
        </Text>
      </View>
    );
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <If when={notAGitRepo()}>
        <View
          class="flex-1 min-h-0 items-center justify-center gap-3 px-6 py-8"
          testID="vcs-not-a-repo"
        >
          <View class="size-10 items-center justify-center rounded-full border border-border/60 bg-muted/40">
            <UiIcon name="gitBranch" class="size-4 tint-muted-foreground" />
          </View>
          <View class="items-center gap-1">
            <Text class="text-sm font-medium text-foreground">Not a Git repository</Text>
            <Text class="text-center text-xs leading-relaxed text-muted-foreground">
              Initialize Git in this workspace to track changes, inspect diffs, and commit work.
            </Text>
          </View>
          <UiButton
            size="sm"
            variant="primary"
            label={gitOpBusy() === "init" ? "Initializing…" : "Initialize Git repository"}
            busy={gitOpBusy() === "init"}
            disabled={gitOpBusy() !== null}
            onPress={() => void handleGitInit()}
            testID="vcs-init-repo"
          />
          <If when={gitOpFeedback() !== null}>
            <View class="w-full" style={{ maxWidth: 320 }} testID="vcs-git-op-feedback">
              <UiErrorBanner
                tone={gitOpFeedback()?.tone}
                message={gitOpFeedback()?.message}
              />
            </View>
          </If>
        </View>
      </If>

      <If when={!notAGitRepo()}>
        <View
          class="shrink-0 h-10 border-b border-border/60 px-2 flex-row items-center gap-1"
          testID="vcs-branch-bar"
        >
          <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
          <View testID="vcs-branch" class="min-w-0 flex-row items-center">
            <Select
              items={branchItems()}
              value={currentBranch()}
              onChange={({ value }) => {
                if (value !== null) void switchBranch(value);
              }}
              disabled={branchBusy() || (loading() && currentBranch() === null)}
              accessibilityLabel="Current git branch"
              trigger={
                <SelectTrigger
                  label={currentBranch() ?? "detached"}
                  minWidth={72}
                  maxWidth={150}
                  mono
                />
              }
              testID="vcs-branch-select"
              popupClass={SELECT_POPUP_CLASS}
              itemClass={SELECT_ITEM_CLASS}
            />
          </View>
          <Text
            testID="vcs-tracking"
            class="min-w-0 truncate text-xs font-mono text-muted-foreground/70"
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
          <UiButton
            size="xs"
            variant="ghost"
            accessibilityLabel="Pull latest changes"
            disabled={gitOpBusy() !== null || status() === null}
            busy={gitOpBusy() === "pull"}
            onPress={() => void handleGitPull()}
            testID="vcs-pull"
          >
            <UiIcon name="arrowDown" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">
              {gitOpBusy() === "pull" ? "Pulling…" : "Pull"}
            </Text>
          </UiButton>
          <UiButton
            size="xs"
            variant="ghost"
            accessibilityLabel="Push commits to remote"
            disabled={gitOpBusy() !== null || status() === null}
            busy={gitOpBusy() === "push"}
            onPress={() => void handleGitPush(false)}
            testID="vcs-push"
          >
            <UiIcon name="arrowUp" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">
              {gitOpBusy() === "push" ? "Pushing…" : "Push"}
            </Text>
          </UiButton>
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
        </View>

        <If when={newBranchOpen()}>
          <View class="shrink-0 border-b border-border/60 px-2 py-1.5 flex-row items-center gap-1.5">
            <Input
              value={newBranchName()}
              onChange={({ value }) => newBranchName.set(value)}
              onSubmit={() => void createBranch()}
              placeholder="New branch name"
              autoCapitalize="none"
              autoCorrect={false}
              submitBehavior="submit"
              testID="vcs-new-branch-input"
              class="h-7 flex-1 min-w-0 rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
            <UiButton
              size="xs"
              variant="primary"
              label={branchBusy() ? "Creating…" : "Create"}
              busy={branchBusy()}
              disabled={branchBusy() || newBranchName().trim() === ""}
              onPress={() => void createBranch()}
              testID="vcs-new-branch-submit"
            />
          </View>
        </If>

        <If when={branchError() !== null || gitOpFeedback() !== null}>
          <View class="shrink-0 gap-1 px-2 pt-1.5" testID="vcs-git-op-feedback">
            <UiErrorBanner message={branchError()} />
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

        <View
          class="shrink-0 h-9 border-b border-border/60 px-2 flex-row items-center gap-1"
          testID="vcs-diff-toolbar"
        >
          <Select
            items={[...DIFF_SCOPE_ITEMS]}
            value={diffScope()}
            onChange={({ value }) => {
              if (value !== null) setScope(value as GitDiffScope);
            }}
            accessibilityLabel="Diff scope"
            trigger={
              <SelectTrigger
                label={diffScopeLabel(diffScope())}
                minWidth={104}
                maxWidth={150}
              />
            }
            testID="vcs-scope-select"
            popupClass={SELECT_POPUP_CLASS}
            itemClass={SELECT_ITEM_CLASS}
          />
          <View class="flex-1" />
          <If when={showDiffStats()}>
            <View
              class="flex-row items-center gap-1 pr-0.5"
              testID="vcs-diff-stats"
              accessibilityLabel={`${diffStats().additions} additions, ${diffStats().deletions} deletions`}
            >
              <Text class="text-xs font-mono font-medium text-emerald-600 dark:text-emerald-400">
                {`+${diffStats().additions}`}
              </Text>
              <Text class="text-xs font-mono font-medium text-red-600 dark:text-red-400">
                {`-${diffStats().deletions}`}
              </Text>
            </View>
          </If>
          <Button
            selected={ignoreWhitespace()}
            onPress={toggleIgnoreWhitespace}
            accessibilityLabel={
              ignoreWhitespace() ? "Show whitespace changes" : "Ignore whitespace changes"
            }
            testID="diff-ignore-whitespace"
            class="h-6 flex-row items-center justify-center rounded-md px-1.5 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": ignoreWhitespace(),
              "bg-transparent text-muted-foreground hover:bg-accent/80 hover:text-foreground":
                !ignoreWhitespace(),
            }}
          >
            <Text class="text-xs font-mono font-medium">-w</Text>
          </Button>
          <UiIconButton
            icon="columns"
            size="xs"
            active={splitView()}
            accessibilityLabel={
              splitView() ? "Switch to unified diff view" : "Switch to split diff view"
            }
            onPress={() => splitView.update((value) => !value)}
            testID="diff-split-toggle"
          />
          <UiIconButton
            icon="wrapText"
            size="xs"
            active={wrapText()}
            accessibilityLabel={wrapText() ? "Disable line wrapping" : "Enable line wrapping"}
            onPress={() => wrapText.update((value) => !value)}
            testID="vcs-wrap-toggle"
          />
          <UiIconButton
            icon="refresh"
            size="xs"
            accessibilityLabel={loading() ? "Refreshing changes" : "Refresh changes"}
            disabled={loading()}
            onPress={() => void refresh()}
            testID="vcs-refresh"
          />
        </View>

        <If when={diffScope() === "branch_base"}>
          <View
            class="shrink-0 border-b border-border/60 px-2 py-1.5 gap-1"
            testID="vcs-base-ref-row"
          >
            <View class="flex-row items-center gap-1.5">
              <Text class="shrink-0 text-xs text-muted-foreground">Base</Text>
              <View class="flex-1 min-w-0">
                <Select
                  items={[...branchBaseRefItems()]}
                  value={branchBaseRef() ?? AUTOMATIC_BASE_REF_VALUE}
                  onChange={({ value }) => {
                    if (value !== null) selectBranchBaseRef(value);
                  }}
                  disabled={
                    branchBaseRefsLoading() && branchBaseRefItems().length <= 1
                  }
                  accessibilityLabel={`Base reference: ${branchBaseRef() ?? "Automatic"}`}
                  trigger={
                    <SelectTrigger
                      label={branchBaseRef() ?? "Automatic"}
                      minWidth={110}
                      maxWidth={260}
                      mono={branchBaseRef() !== null}
                    />
                  }
                  testID="vcs-base-ref-select"
                  popupClass={SELECT_POPUP_CLASS}
                  itemClass={SELECT_ITEM_CLASS}
                />
              </View>
              <If when={diffBaseRef() !== null && branchBaseRef() === null}>
                <Text
                  class="shrink-0 text-xs font-mono text-muted-foreground/70"
                  testID="vcs-base-ref-detected"
                >
                  {diffBaseRef() ?? ""}
                </Text>
              </If>
            </View>
          </View>
        </If>

        <If when={diffScope() === "commit"}>
          <View class="shrink-0 border-b border-border/60 px-2 py-1.5 gap-1">
            <View class="flex-row items-center gap-1.5">
              <Text class="shrink-0 text-xs text-muted-foreground">Commit</Text>
              <View class="flex-1 min-w-0">
                <Select
                  items={commitItems()}
                  value={selectedCommitSha()}
                  onChange={({ value }) => {
                    if (value !== null) selectCommit(value);
                  }}
                  disabled={commitsLoading() || commitItems().length === 0}
                  accessibilityLabel="Select commit to diff"
                  trigger={
                    <SelectTrigger
                      label={
                        commitsLoading() && commitItems().length === 0
                          ? "Loading commits…"
                          : selectedCommit() !== null
                            ? `${selectedCommit()?.shortSha ?? ""} — ${selectedCommit()?.subject ?? ""}`
                            : "No commits found"
                      }
                      minWidth={120}
                      maxWidth={360}
                      mono
                    />
                  }
                  testID="vcs-commit-select"
                  popupClass={SELECT_POPUP_CLASS}
                  itemClass={SELECT_ITEM_CLASS}
                />
              </View>
            </View>
            <If when={commitsTruncated()}>
              <Text
                class="text-xs text-muted-foreground/70"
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

        <If when={diffScope() === "checkpoint"}>
          <View class="shrink-0 border-b border-border/60 px-2 py-1.5 gap-1.5">
            <View class="flex-row items-center gap-1 rounded-md border border-border/70 p-0.5 self-start">
              <Each of={CHECKPOINT_MODE_ITEMS} key={(item) => item.value}>
                {(item) => {
                  const active = () => checkpointMode() === item().value;
                  return (
                    <Button
                      selected={active()}
                      accessibilityLabel={`Checkpoint diff mode: ${item().label}`}
                      onPress={() => setCheckpointMode(item().value)}
                      testID={item().testID}
                      class="h-5 flex-row items-center rounded px-2 text-xs font-medium transition hover:bg-accent/70 active:opacity-80"
                      classList={{
                        "bg-accent text-foreground": active(),
                        "bg-transparent text-muted-foreground": !active(),
                      }}
                    >
                      <Text class="text-xs font-medium leading-none">{item().label}</Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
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
                  <Select
                    items={[...checkpointRepositoryOptions()]}
                    value={
                      checkpointRepositoryView().selectedKey ?? ALL_REPOSITORIES_KEY
                    }
                    onChange={({ value }) => {
                      if (value !== null) selectCheckpointRepository(value);
                    }}
                    accessibilityLabel={`Repository: ${checkpointRepositoryLabel()}`}
                    trigger={
                      <SelectTrigger
                        label={checkpointRepositoryLabel()}
                        minWidth={110}
                        maxWidth={320}
                      />
                    }
                    testID="vcs-checkpoint-repository-select"
                    popupClass={SELECT_POPUP_CLASS}
                    itemClass={SELECT_ITEM_CLASS}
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
                  <Select
                    items={checkpointTurnItems()}
                    value={String(checkpointFromTurn())}
                    onChange={({ value }) => {
                      if (value !== null) selectCheckpointFromTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="From turn ordinal"
                    trigger={
                      <SelectTrigger
                        label={`Turn ${checkpointFromTurn()}`}
                        minWidth={76}
                        maxWidth={180}
                        mono
                      />
                    }
                    testID="vcs-checkpoint-from-turn"
                    popupClass={SELECT_POPUP_CLASS}
                    itemClass={SELECT_ITEM_CLASS}
                  />
                </View>
                <Text class="shrink-0 text-xs text-muted-foreground">To</Text>
                <View class="flex-1 min-w-0">
                  <Select
                    items={checkpointTurnItems()}
                    value={String(checkpointToTurn())}
                    onChange={({ value }) => {
                      if (value !== null) selectCheckpointToTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="To turn ordinal"
                    trigger={
                      <SelectTrigger
                        label={`Turn ${checkpointToTurn()}`}
                        minWidth={76}
                        maxWidth={180}
                        mono
                      />
                    }
                    testID="vcs-checkpoint-to-turn"
                    popupClass={SELECT_POPUP_CLASS}
                    itemClass={SELECT_ITEM_CLASS}
                  />
                </View>
              </View>
            </If>
            <If when={checkpointMode() === "refs"}>
              <View class="flex-row items-center gap-1.5">
                <Text class="shrink-0 text-xs text-muted-foreground">Target</Text>
                <View class="flex-1 min-w-0">
                  <Select
                    items={checkpointItems()}
                    value={selectedCheckpointRef()}
                    onChange={({ value }) => {
                      if (value !== null) selectCheckpoint(value);
                    }}
                    disabled={checkpointItems().length === 0}
                    accessibilityLabel="Select checkpoint to diff"
                    trigger={
                      <SelectTrigger
                        label={selectedCheckpointRef() ?? "No captured checkpoints"}
                        minWidth={110}
                        maxWidth={320}
                        mono
                      />
                    }
                    testID="vcs-checkpoint-select"
                    popupClass={SELECT_POPUP_CLASS}
                    itemClass={SELECT_ITEM_CLASS}
                  />
                </View>
              </View>
              <If when={checkpointItems().length > 0}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-xs text-muted-foreground">Compare</Text>
                  <View class="flex-1 min-w-0">
                    <Select
                      items={checkpointCompareItems()}
                      value={checkpointCompareRef()}
                      onChange={({ value }) => {
                        if (value !== null) selectCheckpointCompare(value);
                      }}
                      accessibilityLabel="Select checkpoint comparison target"
                      trigger={
                        <SelectTrigger
                          label={
                            checkpointCompareRef() === WORKING_TREE_COMPARE_VALUE
                              ? "Working Tree"
                              : checkpointCompareRef()
                          }
                          minWidth={110}
                          maxWidth={320}
                          mono={checkpointCompareRef() !== WORKING_TREE_COMPARE_VALUE}
                        />
                      }
                      testID="vcs-checkpoint-compare-select"
                      popupClass={SELECT_POPUP_CLASS}
                      itemClass={SELECT_ITEM_CLASS}
                    />
                  </View>
                </View>
              </If>
            </If>
          </View>
        </If>

        <If when={error() !== null || actionError() !== null}>
          <View class="shrink-0 gap-1 px-2 pt-1.5">
            <UiErrorBanner message={error()} />
            <UiErrorBanner message={actionError()} />
          </View>
        </If>

        <If when={showingFileList()}>
          <View class="shrink-0 border-b border-border/60" testID="vcs-files-section">
            <View class="flex-row items-center">
            <Button
              onPress={() => filesOpen.update((open) => !open)}
              accessibilityLabel={filesOpen() ? "Collapse changed files" : "Expand changed files"}
              expanded={filesOpen()}
              testID="vcs-files-toggle"
              class="h-8 flex-1 min-w-0 flex-row items-center gap-1.5 px-2 transition hover:bg-accent/40 active:opacity-80"
            >
              <UiIcon
                name={filesOpen() ? "chevronDown" : "chevronRight"}
                class="size-3 shrink-0 tint-muted-foreground"
              />
              <Text class="text-xs font-medium text-muted-foreground">Changed files</Text>
              <Text class="text-xs font-mono text-muted-foreground/60">
                {`${visibleRows().length}`}
              </Text>
              <View class="flex-1" />
              <If when={loading() && status() === null}>
                <Text class="text-xs text-muted-foreground/60">Loading…</Text>
              </If>
            </Button>
              <UiButton label="Review all" size="xs" variant="ghost" testID="vcs-review-all"
                disabled={diffLoading() || completingReview()}
                onPress={() => {
                  selectedKey.set(allFilesKey);
                  void loadScopedDiff(diffScope());
                }} />
            </View>
            <If when={filesOpen()}>
              <Scroll
                class="shrink-0"
                style={{ maxHeight: 168 }}
                contentClass="gap-0.5 px-1.5 pb-1.5"
              >
                <If when={loading() && status() === null}>
                  <Text class="px-1 py-1 text-xs text-muted-foreground">Loading changes…</Text>
                </If>

                <If when={status() !== null && !loading() && rows().length === 0}>
                  <Text class="px-1 py-1 text-xs text-muted-foreground">
                    No uncommitted changes.
                  </Text>
                </If>

                <If when={status() !== null && rows().length > 0 && visibleRows().length === 0}>
                  <Text class="px-1 py-1 text-xs text-muted-foreground">
                    {diffScope() === "staged" ? "No staged changes." : "No unstaged changes."}
                  </Text>
                </If>

                <If when={visibleUnstagedRows().length > 0}>
                  <View class="gap-0.5">
                    <Text class="px-1 text-xs font-medium text-muted-foreground">
                      {`Unstaged (${visibleUnstagedRows().length})`}
                    </Text>
                    <View class="gap-0.5">
                      <Each of={visibleUnstagedRows()} key={(row) => row.key}>
                        {(row) => (
                          <VcsFileRow
                            row={row}
                            selectedKey={selectedKey}
                            stagingKey={stagingKey}
                            discardingKey={discardingKey}
                            confirmDiscardKey={confirmDiscardKey}
                            onSelect={(entry) => void selectFile(entry)}
                            onToggleStage={(entry) => void toggleStage(entry)}
                            onDiscardRequest={requestDiscard}
                            onDiscardConfirm={(entry) => void confirmDiscard(entry)}
                            onDiscardCancel={cancelDiscard}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </If>

                <If when={visibleStagedRows().length > 0}>
                  <View class="gap-0.5">
                    <Text class="px-1 text-xs font-medium text-muted-foreground">
                      {`Staged (${visibleStagedRows().length})`}
                    </Text>
                    <View class="gap-0.5">
                      <Each of={visibleStagedRows()} key={(row) => row.key}>
                        {(row) => (
                          <VcsFileRow
                            row={row}
                            selectedKey={selectedKey}
                            stagingKey={stagingKey}
                            discardingKey={discardingKey}
                            confirmDiscardKey={confirmDiscardKey}
                            onSelect={(entry) => void selectFile(entry)}
                            onToggleStage={(entry) => void toggleStage(entry)}
                            onDiscardRequest={requestDiscard}
                            onDiscardConfirm={(entry) => void confirmDiscard(entry)}
                            onDiscardCancel={cancelDiscard}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </If>
              </Scroll>
            </If>
          </View>
        </If>

        <View class="flex-1 min-h-0 flex-col" testID="vcs-diff-viewer">
          <If when={!hasDiffSelection()}>
            <View class="flex-1 items-center justify-center px-4">
              <Text class="text-center text-xs text-muted-foreground/70">
                {showingFileList()
                  ? "Select a changed file to view its diff."
                  : diffScope() === "commit"
                    ? "Select a commit to inspect its diff."
                    : "No captured checkpoints available to diff."}
              </Text>
            </View>
          </If>

          <If when={hasDiffSelection()}>
            <View
              class="shrink-0 h-8 border-b border-border/60 px-2 flex-row items-center gap-1.5"
              testID="vcs-diff-header"
            >
              <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                {diffHeaderTitle()}
              </Text>
              <If when={ignoreWhitespace()}>
                <Text class="shrink-0 rounded bg-muted px-1 py-0.5 text-xs font-mono text-muted-foreground">
                  -w
                </Text>
              </If>
              <Text class="shrink-0 text-xs text-muted-foreground/70">
                {diffHeaderBadge()}
              </Text>
            </View>
            <If when={completingReview()}>
              <Text role="status" class="px-2 text-xs text-muted-foreground" testID="vcs-review-completing">Checking untracked files…</Text>
            </If>
            <If when={visibleWindow() !== null}>
              <View class="shrink-0 flex-row items-center gap-1 px-2 py-1" testID="vcs-review-window">
                <UiButton label="Prev" size="xs" variant="ghost" testID="vcs-review-prev"
                  disabled={completingReview() || diffLoading() || !visibleWindow()?.start}
                  onPress={() => moveWindow(visibleWindow()?.previous.at(-1) ?? 0, true)} />
                <View class="flex-1 min-w-0">
                  <Select
                    items={windowItems()}
                    value={String(visibleWindow()?.start ?? 0)}
                    onChange={({ value }) => { if (value !== null) moveWindow(Number(value)); }}
                    disabled={completingReview() || diffLoading()}
                    accessibilityLabel="Choose first file in review"
                    trigger={<SelectTrigger label={`Files ${(visibleWindow()?.start ?? 0) + 1}–${visibleWindow()?.end} of ${windowItems().length}`} minWidth={90} maxWidth={260} />}
                    testID="vcs-review-file-select"
                    popupClass={SELECT_POPUP_CLASS}
                    itemClass={SELECT_ITEM_CLASS}
                  />
                </View>
                <UiButton label="Next" size="xs" variant="ghost" testID="vcs-review-next"
                  disabled={completingReview() || diffLoading() || (visibleWindow()?.end ?? 0) >= windowItems().length}
                  onPress={() => moveWindow(visibleWindow()?.end ?? 0)} />
              </View>
            </If>
            <If when={expandableFile() !== null}>
              <View class="shrink-0 flex-row items-center gap-2 px-2">
                <UiButton size="xs" variant="ghost" testID="vcs-review-expand"
                  label={expanding() ? "Loading…" : expandedPatch() !== null ? "Collapse context" : "Show full file"}
                  disabled={expanding() || commentTarget() !== null}
                  onPress={() => void toggleExpansion()} />
                <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">{expandableFile()?.newPath}</Text>
              </View>
              <If when={expansionError() !== null}>
                <UiErrorBanner message={expansionError()} />
              </If>
            </If>
            <If when={diffError() !== null}>
              <View class="shrink-0 px-2 pt-1.5">
                <UiErrorBanner message={diffError()} />
              </View>
            </If>
            <If when={diffLoading()}>
              <View class="flex-1 items-center justify-center">
                <Text class="text-xs text-muted-foreground">Loading diff…</Text>
              </View>
            </If>
            <If when={!diffLoading() && displayDiff() !== null}>
              <If when={displayDiff()?.binary === true}>
                <View class="flex-1 items-center justify-center px-4">
                  <Text class="text-center text-xs text-muted-foreground">
                    Binary file cannot be shown as text.
                  </Text>
                </View>
              </If>
              <If when={displayDiff()?.binary !== true}>
                <If when={displayDiff()?.truncated === true}>
                  <View class="shrink-0 px-2 pt-1.5" testID="vcs-diff-truncated">
                    <UiErrorBanner
                      tone="warning"
                      message={
                        diffScope() === "checkpoint" && checkpointMode() !== "refs"
                          ? (checkpointRepositoryTruncationMessage(
                              checkpointRepositoryView(),
                            ) ?? "This diff is truncated by the server.")
                          : "This diff is truncated by the server."
                      }
                    />
                  </View>
                </If>
                <If
                  when={
                    reviewDiffLines().length === 0 ||
                    (diffScope() === "checkpoint" &&
                      checkpointMode() !== "refs" &&
                      checkpointRepositoryView().isEmpty)
                  }
                >
                  <View class="flex-1 items-center justify-center px-4">
                    <Text
                      class="text-center text-xs text-muted-foreground"
                      testID={
                        diffScope() === "checkpoint" && checkpointMode() !== "refs"
                          ? "vcs-checkpoint-empty"
                          : undefined
                      }
                    >
                      {diffScope() === "checkpoint" && checkpointMode() !== "refs"
                        ? "No net changes in this selection."
                        : "No diff output."}
                    </Text>
                  </View>
                </If>
                {/* Each scope, file, and repository has its own row identities and scroll position. */}
                <Each of={reviewDiffLines().length ? [reviewListKey()] : []} key={(key) => key}>
                  {() => (
                    <View class="flex-1 min-h-0">
                      <If when={!splitView()}>
                        <List
                          ref={attachReviewList}
                          class="flex-1 min-h-0"
                          contentClass="py-1"
                          testID="vcs-diff-unified-rows"
                          each={reviewDiffLines()}
                          estimatedItemSize={20}
                        >
                          {(line) => {
                            const clickable = computed(
                              () =>
                                line().annotatable &&
                                line().annotationKey !== null,
                            );
                            const annotated = computed(() => {
                              const key = line().annotationKey;
                              return key !== null && annotationKeys().has(key);
                            });
                            const commenting = computed(() => {
                              const target = commentTarget();
                              const key = line().annotationKey;
                              return (
                                target !== null &&
                                key !== null &&
                                target.lines.some((entry) => entry.annotationKey === key)
                              );
                            });
                            const composerOpen = computed(() => {
                              const target = commentTarget();
                              const key = line().annotationKey;
                              return (
                                target !== null &&
                                key !== null &&
                                target.line.annotationKey === key
                              );
                            });
                            const highlighted = () => annotated() || commenting();
                            const rowClassList = () => ({
                              ...diffLineClassList(line().kind, highlighted()),
                              ...reviewLineHighlightClassList(annotated(), commenting()),
                            });
                            return (
                              <View class="flex-col">
                                <If when={clickable()}>
                                  <View
                                    ref={(node) =>
                                      registerLineRef(line().annotationKey, node)
                                    }
                                    role="button"
                                    onPress={(event) => openCommentComposer(line(), event)}
                                    onKeyDown={(event) => handleReviewLineKeyDown(line(), event)}
                                    accessibilityLabel={reviewLineAccessibilityLabel(line())}
                                    testID={
                                      line().lineNumber === null
                                        ? `vcs-diff-line-${line().kind}`
                                        : `vcs-diff-line-${line().kind}-${line().lineNumber}`
                                    }
                                    class="w-full min-h-5 flex-row items-start gap-1.5 px-2 active:opacity-80"
                                    classList={rowClassList()}
                                  >
                                    <Text class="w-8 shrink-0 text-right text-xs font-mono text-muted-foreground/60 select-text">
                                      {line().lineNumber === null
                                        ? ""
                                        : String(line().lineNumber)}
                                    </Text>
                                    <Text
                                      class="flex-1 min-w-0 text-xs font-mono select-text"
                                      classList={{
                                        ...diffLineClassList(line().kind, highlighted()),
                                        "whitespace-nowrap": !wrapText(),
                                      }}
                                    >
                                      {line().text === "" ? " " : line().text}
                                    </Text>
                                  </View>
                                </If>
                                <If when={!clickable()}>
                                  <View class="px-2" classList={diffLineClassList(line().kind)}>
                                    <Text
                                      class="text-xs font-mono select-text"
                                      classList={{
                                        ...diffLineClassList(line().kind),
                                        "whitespace-nowrap": !wrapText(),
                                      }}
                                    >
                                      {line().text === "" ? " " : line().text}
                                    </Text>
                                  </View>
                                </If>
                                <If when={composerOpen()}>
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
                                </If>
                              </View>
                            );
                          }}
                        </List>
                      </If>
                      <If when={splitView()}>
                        <List
                          ref={attachReviewList}
                          class="flex-1 min-h-0"
                          contentClass="py-1"
                          testID="vcs-diff-split-rows"
                          each={splitRows()}
                          estimatedItemSize={20}
                        >
                          {(row) => {
                            const rowCommenting = computed(() => {
                              const target = commentTarget();
                              if (target === null) return false;
                              const current = row();
                              if (current.kind !== "pair") return false;
                              return (
                                (current.left !== null &&
                                  current.left.annotationKey ===
                                    target.line.annotationKey) ||
                                (current.right !== null &&
                                  current.right.annotationKey ===
                                    target.line.annotationKey)
                              );
                            });
                            return (
                              <View class="flex-col">
                                <If when={row().kind === "full"}>
                                  <View
                                    class="px-2 py-0.5"
                                    classList={diffLineClassList(
                                      row().kind === "full"
                                        ? (row() as { kind: "full"; line: ReviewDiffLine }).line.kind
                                        : "meta",
                                    )}
                                  >
                                    <Text
                                      class="text-xs font-mono select-text"
                                      classList={{
                                        ...diffLineClassList(
                                          row().kind === "full"
                                            ? (row() as { kind: "full"; line: ReviewDiffLine }).line
                                                .kind
                                            : "meta",
                                        ),
                                        "whitespace-nowrap": !wrapText(),
                                      }}
                                    >
                                      {row().kind === "full"
                                        ? (row() as { kind: "full"; line: ReviewDiffLine }).line
                                            .text || " "
                                        : " "}
                                    </Text>
                                  </View>
                                </If>
                                <If when={row().kind === "pair"}>
                                  <View class="w-full flex-row items-stretch">
                                    <View class="flex-1 min-w-0 border-r border-border/60">
                                      {renderSplitSide(
                                        row().kind === "pair"
                                          ? (
                                              row() as {
                                                kind: "pair";
                                                left: ReviewDiffLine | null;
                                                right: ReviewDiffLine | null;
                                              }
                                            ).left
                                          : null,
                                        "old",
                                      )}
                                    </View>
                                    <View class="flex-1 min-w-0">
                                      {renderSplitSide(
                                        row().kind === "pair"
                                          ? (
                                              row() as {
                                                kind: "pair";
                                                left: ReviewDiffLine | null;
                                                right: ReviewDiffLine | null;
                                              }
                                            ).right
                                          : null,
                                        "new",
                                      )}
                                    </View>
                                  </View>
                                </If>
                                <If when={rowCommenting()}>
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
                                </If>
                              </View>
                            );
                          }}
                        </List>
                      </If>
                    </View>
                  )}
                </Each>
              </If>
            </If>
          </If>
        </View>

        <Scroll
          class="shrink-0 border-t border-border/60"
          style={{ maxHeight: 260 }}
          contentClass="gap-2 p-2"
        >
          <View
            class="gap-1.5 rounded-md border border-border/60 bg-muted/20 p-2"
            testID="vcs-review-panel"
          >
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="quote" class="size-3.5 shrink-0 tint-muted-foreground" />
              <View class="flex-1 min-w-0">
                <If when={localReviewWrite() === "saving"} else={
                  <Text class="truncate text-xs font-medium text-muted-foreground">
                    {`Review annotations (${activeReviewAnnotations().length})`}
                  </Text>
                }>
                  <Text class="truncate text-xs text-muted-foreground" testID="vcs-review-saving">
                    Saving locally…
                  </Text>
                </If>
              </View>
              <If when={activeReviewAnnotations().length > 0}>
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Clear all"
                  onPress={clearAnnotations}
                  testID="vcs-clear-review"
                />
              </If>
              <UiButton
                size="xs"
                variant="primary"
                label={reviewBusy() ? "Sending…" : "Send review"}
                busy={reviewBusy()}
                disabled={!canSendReview()}
                onPress={() => void sendReview()}
                testID="vcs-send-review"
              />
            </View>
            <Text
              class="px-0.5 text-xs text-muted-foreground/80"
              testID="vcs-review-context"
            >
              {`Context: ${activeReviewContext()?.label ?? "No diff selected"}`}
            </Text>
            <If when={localReviewWrite() === "failed"}>
              <Text class="text-xs text-destructive" role="alert" testID="vcs-review-storage-failed">
                Could not save reviews on this device. Recent edits may be lost on reload.
              </Text>
            </If>
            <If when={reviewOpenNotice() !== null}>
              <Text
                role="status"
                class="px-0.5 text-xs text-amber-700 dark:text-amber-300"
                testID="vcs-review-open-notice"
              >
                {reviewOpenNotice() ?? ""}
              </Text>
            </If>
            <If when={detachedDraft() !== null}>
              <View
                class="gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5"
                testID="vcs-review-draft-kept"
              >
                <Text
                  class="text-xs text-amber-700 dark:text-amber-300"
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
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Discard draft"
                  onPress={discardDetachedDraft}
                  testID="vcs-review-draft-discard"
                />
              </View>
            </If>
            <If when={activeReviewAnnotations().length === 0}>
              <Text class="px-0.5 text-xs text-muted-foreground/70">
                Click a line (Shift-click to extend within the same file and side) in a working tree, branch, commit, or checkpoint diff to add a review comment or quote.
              </Text>
            </If>
            <If when={activeReviewAnnotations().length > 0}>
              <View class="gap-1" testID="vcs-review-annotations">
                <Each of={resolvedActiveAnnotations()} key={(entry) => entry.annotation.id}>
                  {(entry) => (
                    <View
                      class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5"
                      testID={`vcs-review-annotation-${entry().annotation.id}`}
                    >
                      <View class="flex-row items-center gap-1.5">
                        <Button
                          onPress={() => openAnnotationSource(entry().annotation.id)}
                          accessibilityLabel={`Open ${resolvedAnnotationLocation(entry())} in Files`}
                          testID={`vcs-review-annotation-open-${entry().annotation.id}`}
                          class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
                        >
                          <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                          <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                            {resolvedAnnotationLocation(entry())}
                          </Text>
                        </Button>
                        <Text class="shrink-0 text-xs text-muted-foreground/60">
                          {`${entry().annotation.side} · ${
                            entry().lines.length > 1
                              ? entry().rangeLabel
                              : entry().annotation.lineKind === "add"
                                ? "added"
                                : entry().annotation.lineKind === "del"
                                  ? "deleted"
                                  : "context"
                          }`}
                        </Text>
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
                      <If when={entry().statusLabel !== null}>
                        <Text
                          class="text-xs text-amber-700 dark:text-amber-300"
                          testID={`vcs-review-annotation-status-${entry().annotation.id}`}
                        >
                          {entry().statusLabel ?? ""}
                        </Text>
                      </If>
                      <If when={entry().lines.length > 1}>
                        <View class="gap-0.5">
                          <Each of={entry().lines} key="index">
                            {(line) => (
                              <Text class="text-xs font-mono text-muted-foreground select-text">
                                {`${line().kind === "add" ? "+" : line().kind === "del" ? "-" : " "}${line().lineText}`}
                              </Text>
                            )}
                          </Each>
                        </View>
                      </If>
                      <If when={entry().lines.length <= 1}>
                        <Text class="truncate text-xs font-mono text-muted-foreground">
                          {entry().annotation.lineText === ""
                            ? " "
                            : entry().annotation.lineText}
                        </Text>
                      </If>
                      <If when={entry().annotation.comment !== ""}>
                        <Text class="text-xs text-foreground select-text">
                          {entry().annotation.comment}
                        </Text>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>

          <If when={status() !== null}>
            <View class="gap-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-xs font-medium text-muted-foreground">Actions</Text>
                <View class="flex-row items-center gap-1.5">
                  <Switch
                    checked={stageAll()}
                    disabled={commitBusy() || fileSelectionOpen()}
                    onChange={({ checked }) => {
                      if (!fileSelectionOpen()) stageAll.set(checked);
                    }}
                    accessibilityLabel="Stage all changes before committing"
                    testID="vcs-commit-stage-all"
                    trackClass="h-4 w-7 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary disabled:opacity-40"
                    thumbClass="size-3 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-3 transition-transform"
                  />
                  <Text class="text-xs text-muted-foreground">Stage all</Text>
                </View>
              </View>
              <View
                class="gap-1 rounded-md border border-border/60 bg-background/50 p-1.5"
                testID="vcs-commit-files"
              >
                <View class="flex-row items-center gap-1.5">
                  <Button
                    disabled={commitBusy()}
                    onPress={toggleFileSelection}
                    accessibilityLabel={
                      fileSelectionOpen()
                        ? "Hide explicit file selection"
                        : "Select files to commit"
                    }
                    accessibilityState={{ expanded: fileSelectionOpen() }}
                    testID="vcs-commit-files-toggle"
                    class="flex-1 min-w-0 h-6 flex-row items-center gap-1.5 rounded-md px-1 transition hover:bg-accent/60 active:opacity-80 disabled:opacity-40"
                  >
                    <UiIcon
                      name={fileSelectionOpen() ? "chevronDown" : "chevronRight"}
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
                  </Button>
                  <If when={fileSelectionOpen() && commitFileCandidates().length > 0}>
                    <UiButton
                      size="xs"
                      variant="ghost"
                      label={allCommitFilesSelected() ? "Clear" : "Select all"}
                      disabled={commitBusy()}
                      onPress={toggleAllCommitFiles}
                      testID="vcs-commit-files-all"
                    />
                  </If>
                </View>
                <If when={fileSelectionOpen()}>
                  <Text
                    class="px-1 text-xs text-muted-foreground/80"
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
                            <Checkbox
                              checked={checked()}
                              disabled={commitBusy()}
                              onChange={({ checked: next }) =>
                                setCommitFileSelected(file().path, next)
                              }
                              accessibilityLabel={`Include ${file().path} in commit`}
                              testID={`vcs-commit-file-${file().path}`}
                              class="h-7 w-full flex-row items-center gap-2 rounded-md px-1 hover:bg-accent/50"
                              indicatorClass="size-3.5 shrink-0 items-center justify-center rounded border border-muted-foreground/50 bg-background checked:border-primary checked:bg-primary"
                              indicator={
                                <Text class="text-xs leading-none text-primary-foreground">
                                  {checked() ? "✓" : ""}
                                </Text>
                              }
                            >
                              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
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
                              </View>
                            </Checkbox>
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
                </If>
              </View>
              <Input
                value={commitMessage()}
                onChange={({ value }) => commitMessage.set(value)}
                onSubmit={() => void runStackedAction()}
                placeholder="Commit message"
                submitBehavior="submit"
                testID="vcs-commit-input"
                class="h-7 w-full min-w-0 rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <If when={stackedAction() === "commit_push_pr"}>
                <View class="flex-row items-center gap-1.5">
                  <Input
                    value={prTitle()}
                    onChange={({ value }) => prTitle.set(value)}
                    placeholder="PR title (optional)"
                    testID="vcs-commit-pr-title"
                    class="h-7 flex-1 min-w-0 rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                  />
                  <Input
                    value={prBase()}
                    onChange={({ value }) => prBase.set(value)}
                    placeholder="Base branch"
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="vcs-commit-pr-base"
                    class="h-7 w-28 shrink-0 rounded-md border border-border/60 bg-background px-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                  />
                </View>
              </If>
              <View class="flex-row items-center gap-1.5">
                <Select
                  items={[...STACKED_ACTION_ITEMS]}
                  value={stackedAction()}
                  onChange={({ value }) => {
                    if (value !== null) stackedAction.set(value as GitStackedAction);
                  }}
                  disabled={commitBusy()}
                  accessibilityLabel="Git stacked action"
                  trigger={
                    <SelectTrigger
                      label={stackedActionLabel(stackedAction(), false)}
                      minWidth={112}
                      maxWidth={170}
                    />
                  }
                  testID="vcs-stacked-action-select"
                  popupClass={SELECT_POPUP_CLASS}
                  itemClass={SELECT_ITEM_CLASS}
                />
                <View class="flex-1" />
                <UiButton
                  size="xs"
                  variant="primary"
                  label={stackedActionLabel(stackedAction(), commitBusy())}
                  busy={commitBusy()}
                  disabled={
                    commitBusy() ||
                    commitMessage().trim() === "" ||
                    explicitCommitSelectionEmpty()
                  }
                  onPress={() => void runStackedAction()}
                  testID="vcs-commit-submit"
                />
              </View>
              <If when={hasFeatureSelection()}>
                <UiButton size="xs" variant="secondary" label={stackedActionLabel(stackedAction(), false) + " on new branch"}
                  disabled={commitBusy() || gitOpBusy() !== null || commitMessage().trim() === "" || explicitCommitSelectionEmpty()}
                  onPress={() => void runStackedAction(false, undefined, true)}
                  testID="vcs-commit-feature" />
              </If>
              <If when={commitBusy()}>
                <View class="flex-row items-center gap-2" testID="vcs-stacked-progress">
                  <Text class="text-xs text-muted-foreground" role="status">{gitProgress()}</Text>
                  <Text class="text-xs text-muted-foreground">{`${elapsedSeconds()}s`}</Text>
                </View>
                <If when={hookLine() !== ""}>
                  <Text testID="vcs-hook-output" class="text-xs text-muted-foreground font-mono truncate">
                    {hookLine()}
                  </Text>
                </If>
              </If>
              <If when={stackedResult() !== null}>
                <View
                  class="gap-1 rounded-md border px-2 py-1.5"
                  classList={{
                    "border-emerald-500/30 bg-emerald-500/10": stackedResult()?.ok === true,
                    "border-red-500/30 bg-red-500/10": stackedResult()?.ok === false,
                  }}
                  testID="vcs-stacked-result"
                >
                  <If when={retryAction() !== null}>
                    <Text class="text-xs text-foreground">
                      {`Committed ${retryAction()?.resume?.commit.slice(0, 10)} on ${retryAction()?.expectedBranch}. Retry without committing again.`}
                    </Text>
                    <UiButton
                      testID="vcs-stacked-retry"
                      label={retryAction()?.resume?.step === "push" ? "Retry push" : "Retry PR"}
                      size="xs"
                      variant="secondary"
                      disabled={commitBusy() || currentBranch() !== retryAction()?.expectedBranch}
                      onPress={() => void runStackedAction(true)}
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
                </View>
              </If>
            </View>
          </If>

          <View class="gap-0.5">
            <View class="flex-row items-center gap-2 px-1">
              <Text class="flex-1 text-xs font-medium text-muted-foreground">
                {`Checkpoints (${checkpoints().length})`}
              </Text>
              <If when={rollbackGate() !== null}>
                <Text
                  class="text-xs text-amber-700 dark:text-amber-300"
                  testID="checkpoints-status-badge"
                >
                  {rollbackGate()?.badge ?? ""}
                </Text>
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
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                        {checkpoint().gitRef}
                      </Text>
                      <Text class="shrink-0 text-xs text-muted-foreground/60">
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
                    <Text class="pl-3.5 text-xs text-muted-foreground/70">
                      {`${meta().label} · Run ${checkpoint().runId}`}
                    </Text>
                    <If when={checkpoint().error !== undefined}>
                      <Text class="pl-3.5 text-xs text-red-700 dark:text-red-300 select-text">
                        {checkpoint().error}
                      </Text>
                    </If>
                    <If when={busy()}>
                      <Text class="pl-3.5 text-xs text-muted-foreground/70">Rolling back…</Text>
                    </If>
                    <If when={helperReason() !== null}>
                      <Text
                        class="pl-3.5 text-xs text-muted-foreground/60"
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
      </If>

      <Dialog
        open={pendingPush() !== null}
        accessibilityLabel="Confirm default branch action"
        testID="vcs-default-dialog"
        onOpenChange={({ open }) => { if (!open) pendingPush.set(null); }}
        backdropClass="bg-black/40"
        class="m-auto w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-5">
          <Text class="text-base font-semibold">{`${pendingPush()?.label} on ${pendingPush()?.branch}?`}</Text>
          <Text class="text-sm text-muted-foreground">
            {pendingPush()?.feature
              ? "This is the default branch. You can commit on a new branch named from your commit message."
              : "This is the default branch. To keep changes separate, cancel and switch branches first."}
          </Text>
          <If when={pendingPush()?.feature !== undefined}>
            <UiButton label="Check out feature branch & continue" variant="primary" testID="vcs-default-feature"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush(true)} />
          </If>
          <If when={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef}>
            <Text role="alert" class="text-sm text-destructive">Branch changed. Cancel and review the new target.</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <UiButton label="Cancel" testID="vcs-default-cancel" onPress={() => pendingPush.set(null)} />
            <UiButton label="Continue" variant={pendingPush()?.feature ? "secondary" : "primary"} testID="vcs-default-confirm"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush()} />
          </View>
        </View>
      </Dialog>
      <Dialog
        open={pendingRollback() !== null}
        animation="fade"
        role="dialog"
        testID="checkpoint-rollback-dialog"
        accessibilityLabel="Confirm checkpoint rollback"
        onOpenChange={({ open }) => {
          if (!open) cancelRollback();
        }}
        backdropClass="bg-black/40"
        class="m-auto w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-5">
          <View class="flex-row items-start justify-between gap-2">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-semibold text-foreground">
                Roll back to checkpoint?
              </Text>
              <Text class="truncate text-xs font-mono text-muted-foreground">
                {`${pendingRollback()?.checkpoint.gitRef ?? ""} · Run ${pendingRollback()?.checkpoint.runId ?? ""}`}
              </Text>
            </View>
            <UiIconButton
              icon="x"
              size="sm"
              accessibilityLabel="Cancel checkpoint rollback"
              disabled={pendingRollbackBusy()}
              onPress={cancelRollback}
            />
          </View>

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

          <View class="flex-row items-center justify-end gap-2 pt-1">
            <UiButton
              size="sm"
              variant="ghost"
              label="Cancel"
              disabled={pendingRollbackBusy()}
              onPress={cancelRollback}
              testID="checkpoint-rollback-cancel"
            />
            <UiButton
              size="sm"
              variant="danger"
              label={pendingRollbackBusy() ? "Rolling back…" : "Confirm rollback"}
              busy={pendingRollbackBusy()}
              disabled={
                pendingRollbackBusy() ||
                pendingRollbackLiveCheckpoint() === null ||
                pendingRollbackBlockReason() !== null
              }
              onPress={() => void confirmRollback()}
              testID="checkpoint-rollback-confirm"
            />
          </View>
        </View>
      </Dialog>
    </View>
  );
}
