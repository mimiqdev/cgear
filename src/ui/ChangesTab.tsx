import type { Accessor } from "nsh";
import { cleanup, computed, effect, lifecycle, List, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog, Input, Select, Switch } from "nsh/base";

import type {
  CheckpointRecord,
  GitActionErrorKind,
  GitBranchesSnapshot,
  GitChangeStatus,
  GitCommitSummary,
  GitDiffScope,
  GitFilePatch,
  GitStackedAction,
  GitStackedActionResult,
  GitStatusSnapshot,
  ThreadShell,
  ThreadTurnDiff,
  VcsDiffSnapshot,
} from "../contracts";
import { RpcHttpError, type ClientRegistry } from "../runtime";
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
  classifyDiffLines,
  describeError,
  dispatchChecked,
  formatClock,
  shortCommit,
  vcsEntryRows,
  type DiffDisplayLine,
  type VcsEntryRow,
} from "./logic";
import { SelectTrigger, UiButton, UiErrorBanner } from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
  onChangedFileCount?: (count: number) => void;
}

const SELECT_POPUP_CLASS =
  "rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-md";
const SELECT_ITEM_CLASS =
  "h-7 flex-row items-center rounded-md px-2 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50";

const WORKING_TREE_COMPARE_VALUE = "__working__";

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

type ReviewSide = "staged" | "unstaged";
type ReviewLineKind = "add" | "del" | "context";

interface ReviewDiffLine {
  readonly text: string;
  readonly kind: DiffDisplayLine["kind"];
  readonly filePath: string;
  readonly side: ReviewSide | null;
  readonly lineNumber: number | null;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly lineText: string;
  readonly annotationKey: string | null;
}

type SplitDiffRow =
  | { readonly kind: "full"; readonly line: ReviewDiffLine }
  | {
      readonly kind: "pair";
      readonly left: ReviewDiffLine | null;
      readonly right: ReviewDiffLine | null;
    };

interface ReviewAnnotation {
  readonly id: string;
  readonly filePath: string;
  readonly side: ReviewSide;
  readonly lineNumber: number;
  readonly lineKind: ReviewLineKind;
  readonly lineText: string;
  readonly comment: string;
}

interface ReviewCommentTarget {
  readonly annotationKey: string;
  readonly filePath: string;
  readonly side: ReviewSide;
  readonly lineNumber: number;
  readonly lineKind: ReviewLineKind;
  readonly lineText: string;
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

function isReviewLineKind(kind: DiffDisplayLine["kind"]): kind is ReviewLineKind {
  return kind === "add" || kind === "del" || kind === "context";
}

function reviewAnnotationKey(
  filePath: string,
  side: ReviewSide,
  lineNumber: number,
  lineKind: ReviewLineKind,
): string {
  return JSON.stringify([side, filePath, lineNumber, lineKind]);
}

function annotationKeyOf(annotation: ReviewAnnotation): string {
  return reviewAnnotationKey(
    annotation.filePath,
    annotation.side,
    annotation.lineNumber,
    annotation.lineKind,
  );
}

function annotateDiffLines(
  lines: readonly DiffDisplayLine[],
  filePath: string,
  side: ReviewSide | null,
): ReviewDiffLine[] {
  let oldLine = 1;
  let newLine = 1;
  let currentFile = filePath;
  return lines.map((line) => {
    if (line.kind === "meta") {
      const gitMatch = /^diff --git a\/.+ b\/(.+)$/.exec(line.text);
      if (gitMatch !== null && gitMatch[1] !== undefined) {
        currentFile = gitMatch[1];
      } else if (line.text.startsWith("+++ b/")) {
        currentFile = line.text.slice(6);
      }
      return {
        text: line.text,
        kind: line.kind,
        filePath: currentFile,
        side: null,
        lineNumber: null,
        oldLineNumber: null,
        newLineNumber: null,
        lineText: line.text,
        annotationKey: null,
      };
    }
    if (line.kind === "hunk") {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line.text);
      if (match !== null) {
        oldLine = Number(match[1]);
        newLine = Number(match[3]);
      }
      return {
        text: line.text,
        kind: line.kind,
        filePath: currentFile,
        side: null,
        lineNumber: null,
        oldLineNumber: null,
        newLineNumber: null,
        lineText: line.text,
        annotationKey: null,
      };
    }
    if (!isReviewLineKind(line.kind)) {
      return {
        text: line.text,
        kind: line.kind,
        filePath: currentFile,
        side: null,
        lineNumber: null,
        oldLineNumber: null,
        newLineNumber: null,
        lineText: line.text,
        annotationKey: null,
      };
    }
    let lineNumber: number;
    let oldLineNumber: number | null = null;
    let newLineNumber: number | null = null;
    let lineText: string;
    if (line.kind === "del") {
      lineNumber = oldLine;
      oldLineNumber = oldLine;
      oldLine += 1;
      lineText = line.text.startsWith("-") ? line.text.slice(1) : line.text;
    } else if (line.kind === "add") {
      lineNumber = newLine;
      newLineNumber = newLine;
      newLine += 1;
      lineText = line.text.startsWith("+") ? line.text.slice(1) : line.text;
    } else {
      lineNumber = newLine;
      oldLineNumber = oldLine;
      newLineNumber = newLine;
      oldLine += 1;
      newLine += 1;
      lineText = line.text.startsWith(" ") ? line.text.slice(1) : line.text;
    }
    const effectiveSide = side;
    const annotationKey =
      effectiveSide !== null && currentFile !== ""
        ? reviewAnnotationKey(currentFile, effectiveSide, lineNumber, line.kind)
        : null;
    return {
      text: line.text,
      kind: line.kind,
      filePath: currentFile,
      side: effectiveSide,
      lineNumber,
      oldLineNumber,
      newLineNumber,
      lineText,
      annotationKey,
    };
  });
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

function markdownFence(contents: string): string {
  let longest = 0;
  for (const match of contents.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function formatReviewMessage(annotations: readonly ReviewAnnotation[]): string {
  const sections = annotations.map((annotation) => {
    const fence = markdownFence(annotation.lineText);
    const kindLabel =
      annotation.lineKind === "add"
        ? "added"
        : annotation.lineKind === "del"
          ? "deleted"
          : "context";
    const snippet = annotation.lineText === "" ? " " : annotation.lineText;
    return [
      `### \`${annotation.filePath}:${annotation.lineNumber}\` · ${annotation.side} · ${kindLabel}`,
      `${fence}\n${snippet}\n${fence}`,
      annotation.comment,
    ].join("\n\n");
  });
  return ["## Review annotations", ...sections].join("\n\n");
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
  onDraftChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

function ReviewComposer(props: ReviewComposerProps) {
  return (
    <View
      class="gap-1.5 border-l-2 border-primary/60 bg-primary/5 px-2 py-2"
      testID="vcs-review-composer"
    >
      <View class="flex-row items-center gap-1.5">
        <UiIcon name="quote" class="size-3 shrink-0 tint-primary" />
        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground">
          {`${props.target()?.filePath ?? ""}:${props.target()?.lineNumber ?? ""}`}
        </Text>
      </View>
      <Input
        value={props.draft()}
        onChange={({ value }) => props.onDraftChange(value)}
        onSubmit={props.onSubmit}
        placeholder="Add a review comment…"
        autoFocus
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
  const stackedAction = signal<GitStackedAction>("commit");
  const stageAll = signal(false);
  const prTitle = signal("");
  const prBase = signal("");
  const stackedResult = signal<GitStackedActionResult | null>(null);

  const diffScope = signal<GitDiffScope>("working");
  const ignoreWhitespace = signal(false);
  const splitView = signal(false);
  const wrapText = signal(true);
  const filesOpen = signal(true);

  const commits = signal<GitCommitSummary[]>([]);
  const commitsLoading = signal(false);
  const commitsError = signal<string | null>(null);
  const selectedCommitSha = signal<string | null>(null);

  const checkpointMode = signal<CheckpointDiffMode>("full_thread");
  const checkpointFromTurn = signal<number>(0);
  const checkpointToTurn = signal<number>(0);
  const selectedCheckpointRef = signal<string | null>(null);
  const checkpointCompareRef = signal<string>(WORKING_TREE_COMPARE_VALUE);
  const checkpointTurnDiff = signal<ThreadTurnDiff | null>(null);
  const checkpointRepositoryKey = signal<string | null>(null);

  const selectedKey = signal<string | null>(null);
  const diff = signal<GitFilePatch | VcsDiffSnapshot | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);

  const annotations = signal<ReviewAnnotation[]>([]);
  const commentTarget = signal<ReviewCommentTarget | null>(null);
  const commentDraft = signal("");
  const reviewBusy = signal(false);

  const stagingKey = signal<string | null>(null);
  const discardingKey = signal<string | null>(null);
  const confirmDiscardKey = signal<string | null>(null);
  const pendingRollback = signal<PendingCheckpointRollback | null>(null);
  const rollingBackId = signal<string | null>(null);
  const rollbackError = signal<string | null>(null);
  const rollbackSuccess = signal<string | null>(null);

  let generation = 0;
  let diffGeneration = 0;
  let activeDiffController: AbortController | null = null;
  let commitsGeneration = 0;
  let reviewGeneration = 0;
  let rollbackGeneration = 0;
  let rollbackInFlight = false;

  let mounted = true;
  let lifecycleState: ChangesLifecycleState = lifecycle();
  let autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRefresh: {
    readonly mode: ChangesRefreshMode;
    readonly controller: AbortController;
  } | null = null;
  let lastRefreshCompletedAt = 0;

  const rows = computed(() => vcsEntryRows(status()));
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
  const displayDiff = computed<GitFilePatch | VcsDiffSnapshot | null>(() => {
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
  const diffLines = computed(() => {
    const patch = displayDiff();
    if (patch === null) return [];
    return classifyDiffLines(patch.patch);
  });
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
    for (const line of diffLines()) {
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
  const reviewDiffLines = computed(() => {
    const patch = displayDiff();
    if (patch === null) return [];
    const scope = diffScope();
    const path = patch.path ?? "";
    const canComment = isFileListScope(scope) && path !== "";
    const side: ReviewSide | null = canComment
      ? patch.staged
        ? "staged"
        : "unstaged"
      : null;
    return annotateDiffLines(diffLines(), path, side);
  });
  const splitRows = computed(() => buildSplitDiffRows(reviewDiffLines()));
  const annotationKeys = computed(
    () => new Set(annotations().map(annotationKeyOf)),
  );
  const canSendReview = computed(
    () =>
      annotations().length > 0 &&
      environmentId() !== null &&
      threadId() !== null &&
      !reviewBusy(),
  );
  const currentBranch = computed(() => {
    const fromStatus = status()?.branch;
    if (fromStatus !== undefined && fromStatus !== "") return fromStatus;
    const fromBranches = branches()?.current;
    if (fromBranches !== undefined && fromBranches !== "") return fromBranches;
    return null;
  });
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
    if (isFileListScope(scope)) return selectedPath() ?? "";
    if (scope === "branch_base") {
      const base = diffBaseRef();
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
      if (scope === "working") return selectedStaged() ? "Staged · Working" : "Unstaged · Working";
      return selectedStaged() ? "Staged" : "Unstaged";
    }
    return diffScopeLabel(scope);
  });

  const abortActiveDiffRequest = () => {
    if (activeDiffController !== null) {
      activeDiffController.abort();
      activeDiffController = null;
    }
  };

  const clearSelectedDiff = () => {
    abortActiveDiffRequest();
    selectedKey.set(null);
    diff.set(null);
    checkpointTurnDiff.set(null);
    checkpointRepositoryKey.set(null);
    diffError.set(null);
    commentTarget.set(null);
    commentDraft.set("");
    diffGeneration += 1;
    diffLoading.set(false);
  };

  const loadScopedDiff = async (
    scope: GitDiffScope,
    options?: {
      path?: string;
      staged?: boolean;
      targetRef?: string;
      baseRef?: string;
    },
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    diff.set(null);
    diffError.set(null);
    commentTarget.set(null);
    commentDraft.set("");
    diffLoading.set(true);
    try {
      const patch = await props.registry.fetchVcsDiff(
        env,
        tid,
        options?.path ?? "",
        options?.staged ?? false,
        controller.signal,
        {
          scope,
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
        threadId() !== tid
      ) {
        return;
      }
      diff.set(patch);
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
      if (mine === diffGeneration) diffLoading.set(false);
    }
  };

  const loadCheckpointTurnDiff = async (
    mode: "full_thread" | "turn_range",
    range?: { fromTurnCount: number; toTurnCount: number },
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    diff.set(null);
    diffError.set(null);
    commentTarget.set(null);
    commentDraft.set("");
    diffLoading.set(true);
    try {
      const turnDiff = await props.registry.fetchCheckpointTurnDiff(
        env,
        tid,
        mode === "full_thread"
          ? { fullThread: true, ignoreWhitespace: ignoreWhitespace() }
          : {
              fromTurnCount: range?.fromTurnCount ?? checkpointFromTurn(),
              toTurnCount: range?.toTurnCount ?? checkpointToTurn(),
              ignoreWhitespace: ignoreWhitespace(),
            },
        controller.signal,
      );
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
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
      void loadScopedDiff("branch_base");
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

  const loadCommits = async (autoLoadDiff: boolean) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++commitsGeneration;
    commitsLoading.set(true);
    commitsError.set(null);
    try {
      const snapshot = await props.registry.listVcsCommits(env, tid, 30);
      if (mine !== commitsGeneration) return;
      commits.set(snapshot.commits);
      const currentSha = selectedCommitSha();
      const stillValid =
        currentSha !== null && snapshot.commits.some((entry) => entry.sha === currentSha);
      const nextSha = stillValid ? currentSha : (snapshot.commits[0]?.sha ?? null);
      selectedCommitSha.set(nextSha);
      if (autoLoadDiff && diffScope() === "commit") {
        if (nextSha !== null) {
          void loadScopedDiff("commit", { targetRef: nextSha });
        } else {
          diff.set(null);
          diffError.set(null);
        }
      }
    } catch (fetchError) {
      if (mine !== commitsGeneration) return;
      commitsError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (mine === commitsGeneration) commitsLoading.set(false);
    }
  };

  const setScope = (next: GitDiffScope) => {
    if (diffScope() === next) return;
    diffScope.set(next);
    commentTarget.set(null);
    commentDraft.set("");
    diffError.set(null);

    if (isFileListScope(next)) {
      const key = selectedKey();
      if (key === null) {
        diff.set(null);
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
      void loadScopedDiff("branch_base");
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
    selectedCommitSha.set(sha);
    if (diffScope() === "commit") {
      void loadScopedDiff("commit", { targetRef: sha });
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
    if (!mounted || autoRefreshTimer !== null || activeRefresh !== null) return;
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

  async function refresh(mode: ChangesRefreshMode = "manual"): Promise<boolean> {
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
    const branchesPromise = Promise.resolve()
      .then(() => props.registry.listVcsBranches(env, tid, controller.signal))
      .catch((fetchError) => {
        if (controller.signal.aborted) return null;
        const msg = describeError(fetchError);
        if (!isNotAGitRepoError(msg)) branchFetchError = msg;
        return null;
      });
    try {
      const [nextStatus, nextCheckpoints, nextBranches] = await Promise.all([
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
      if (wasNotAGitRepo || !sameGitStatus(previousStatus, nextStatus)) {
        status.set(nextStatus);
      }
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
          selected !== null &&
          !vcsEntryRows(nextStatus).some((row) => row.key === selected)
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
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    lastRefreshCompletedAt = 0;
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    reviewGeneration += 1;
    rollbackGeneration += 1;
    rollbackInFlight = false;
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
    commitMessage.set("");
    commitBusy.set(false);
    stackedAction.set("commit");
    stageAll.set(false);
    prTitle.set("");
    prBase.set("");
    stackedResult.set(null);
    diffScope.set("working");
    commits.set([]);
    commitsLoading.set(false);
    commitsError.set(null);
    selectedCommitSha.set(null);
    checkpointMode.set("full_thread");
    checkpointFromTurn.set(0);
    checkpointToTurn.set(0);
    selectedCheckpointRef.set(null);
    checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    checkpointTurnDiff.set(null);
    checkpointRepositoryKey.set(null);
    filesOpen.set(true);
    selectedKey.set(null);
    diff.set(null);
    diffError.set(null);
    diffLoading.set(false);
    annotations.set([]);
    commentTarget.set(null);
    commentDraft.set("");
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

  cleanup(() => {
    mounted = false;
    clearAutoRefreshTimer();
    abortActiveDiffRequest();
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    reviewGeneration += 1;
    rollbackGeneration += 1;
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
  });

  // Polling fallback only: C-Gear has no server-pushed VCS status stream yet.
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

  const handleGitPush = async (setUpstream = false) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || gitOpBusy() !== null) return;
    gitOpBusy.set("push");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await props.registry.gitPush(env, tid, setUpstream);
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
      gitOpFeedback.set({
        tone: "error",
        message: sanitizeGitMessage(describeError(pushError)),
      });
    } finally {
      gitOpBusy.set(null);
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

  const runStackedAction = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || commitBusy()) return;
    const message = commitMessage().trim();
    if (message === "") {
      actionError.set("Enter a commit message.");
      return;
    }
    const action = stackedAction();
    const title = prTitle().trim();
    const base = prBase().trim();
    commitBusy.set(true);
    actionError.set(null);
    stackedResult.set(null);
    try {
      const result = await props.registry.gitStackedAction(env, tid, {
        action,
        message,
        stageAll: stageAll(),
        ...(action === "commit_push_pr" && title !== "" ? { prTitle: title } : {}),
        ...(action === "commit_push_pr" && base !== "" ? { prBase: base } : {}),
      });
      stackedResult.set(result);
      if (result.ok) {
        commitMessage.set("");
        if (action === "commit_push_pr") {
          prTitle.set("");
        }
        await refresh();
      }
    } catch (commitError) {
      actionError.set(sanitizeGitMessage(describeError(commitError)));
    } finally {
      commitBusy.set(false);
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

  const openCommentComposer = (line: ReviewDiffLine) => {
    if (
      line.annotationKey === null ||
      line.side === null ||
      line.lineNumber === null ||
      !isReviewLineKind(line.kind)
    ) {
      return;
    }
    const current = commentTarget();
    if (current !== null && current.annotationKey === line.annotationKey) return;
    commentTarget.set({
      annotationKey: line.annotationKey,
      filePath: line.filePath,
      side: line.side,
      lineNumber: line.lineNumber,
      lineKind: line.kind,
      lineText: line.lineText,
    });
    commentDraft.set("");
  };

  const cancelComment = () => {
    commentTarget.set(null);
    commentDraft.set("");
  };

  const addAnnotation = () => {
    const target = commentTarget();
    const comment = commentDraft().trim();
    if (target === null || comment === "") return;
    annotations.update((list) => [
      ...list,
      {
        id: crypto.randomUUID(),
        filePath: target.filePath,
        side: target.side,
        lineNumber: target.lineNumber,
        lineKind: target.lineKind,
        lineText: target.lineText,
        comment,
      },
    ]);
    commentTarget.set(null);
    commentDraft.set("");
  };

  const removeAnnotation = (id: string) => {
    annotations.update((list) => list.filter((annotation) => annotation.id !== id));
  };

  const clearAnnotations = () => {
    annotations.set([]);
    commentTarget.set(null);
    commentDraft.set("");
  };

  const sendReview = async () => {
    const env = environmentId();
    const tid = threadId();
    const pending = annotations();
    if (env === null || tid === null || pending.length === 0 || reviewBusy()) return;
    const mine = ++reviewGeneration;
    reviewBusy.set(true);
    actionError.set(null);
    try {
      await dispatchChecked(props.registry, env, {
        type: "runSendMessage",
        threadId: tid,
        runId: crypto.randomUUID(),
        text: formatReviewMessage(pending),
        createdBy: "user",
        creationSource: "client",
        queueIfRunning: threadBusy(),
      });
      if (mine === reviewGeneration) {
        annotations.set([]);
        commentTarget.set(null);
        commentDraft.set("");
      }
    } catch (sendError) {
      if (mine === reviewGeneration) {
        actionError.set(describeError(sendError));
      }
    } finally {
      if (mine === reviewGeneration) reviewBusy.set(false);
    }
  };

  const renderSplitSide = (line: ReviewDiffLine | null, side: "old" | "new") => {
    if (line === null) {
      return <View class="flex-1 min-w-0 min-h-5 bg-muted/15 px-1.5" />;
    }
    const lineNum = side === "old" ? line.oldLineNumber : line.newLineNumber;
    const clickable =
      line.annotationKey !== null &&
      line.side !== null &&
      line.lineNumber !== null;
    const annotated =
      line.annotationKey !== null && annotationKeys().has(line.annotationKey);
    const target = commentTarget();
    const commenting =
      target !== null &&
      line.annotationKey !== null &&
      target.annotationKey === line.annotationKey;
    const highlighted = annotated || commenting;
    const colorClasses = {
      ...diffLineClassList(line.kind, highlighted),
      ...reviewLineHighlightClassList(annotated, commenting),
    };
    const display = line.text === "" ? " " : line.text;

    if (clickable) {
      return (
        <Button
          onPress={() => openCommentComposer(line)}
          accessibilityLabel={
            lineNum === null
              ? "Add review comment"
              : `Add review comment on ${side} line ${lineNum}`
          }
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
        </Button>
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
          <Text class="shrink-0 text-xs font-mono text-muted-foreground/70">
            {`↑${status()?.ahead ?? 0} ↓${status()?.behind ?? 0}`}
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
                        commitsLoading()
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
            <Button
              onPress={() => filesOpen.update((open) => !open)}
              accessibilityLabel={filesOpen() ? "Collapse changed files" : "Expand changed files"}
              expanded={filesOpen()}
              testID="vcs-files-toggle"
              class="h-8 w-full flex-row items-center gap-1.5 px-2 transition hover:bg-accent/40 active:opacity-80"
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
                    diffLines().length === 0 ||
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
                {/* Each repository has its own row identities and scroll position. */}
                <Each of={reviewDiffLines().length ? [checkpointRepositoryKey() ?? ALL_REPOSITORIES_KEY] : []} key={(key) => key}>
                  {() => (
                    <View class="flex-1 min-h-0">
                      <If when={!splitView()}>
                        <List
                          class="flex-1 min-h-0"
                          contentClass="py-1"
                          testID="vcs-diff-unified-rows"
                          each={reviewDiffLines()}
                          estimatedItemSize={20}
                        >
                          {(line) => {
                            const clickable = computed(
                              () =>
                                line().annotationKey !== null &&
                                line().side !== null &&
                                line().lineNumber !== null,
                            );
                            const annotated = computed(() => {
                              const key = line().annotationKey;
                              return key !== null && annotationKeys().has(key);
                            });
                            const commenting = computed(() => {
                              const target = commentTarget();
                              return (
                                target !== null &&
                                line().annotationKey !== null &&
                                target.annotationKey === line().annotationKey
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
                                  <Button
                                    onPress={() => openCommentComposer(line())}
                                    accessibilityLabel={
                                      line().lineNumber === null
                                        ? "Add review comment"
                                        : `Add review comment on line ${line().lineNumber}`
                                    }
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
                                  </Button>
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
                                <If when={commenting()}>
                                  <ReviewComposer
                                    target={commentTarget}
                                    draft={commentDraft}
                                    onDraftChange={(value) => commentDraft.set(value)}
                                    onCancel={cancelComment}
                                    onSubmit={addAnnotation}
                                  />
                                </If>
                              </View>
                            );
                          }}
                        </List>
                      </If>
                      <If when={splitView()}>
                        <List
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
                                  current.left.annotationKey === target.annotationKey) ||
                                (current.right !== null &&
                                  current.right.annotationKey === target.annotationKey)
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
                                    onDraftChange={(value) => commentDraft.set(value)}
                                    onCancel={cancelComment}
                                    onSubmit={addAnnotation}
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
              <Text class="flex-1 min-w-0 text-xs font-medium text-muted-foreground">
                {`Review annotations (${annotations().length})`}
              </Text>
              <If when={annotations().length > 0}>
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
            <If when={annotations().length === 0}>
              <Text class="px-0.5 text-xs text-muted-foreground/70">
                Click a line in a file diff to add a review comment.
              </Text>
            </If>
            <If when={annotations().length > 0}>
              <View class="gap-1" testID="vcs-review-annotations">
                <Each of={annotations()} key={(annotation) => annotation.id}>
                  {(annotation) => (
                    <View class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5">
                      <View class="flex-row items-center gap-1.5">
                        <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                        <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                          {`${annotation().filePath}:${annotation().lineNumber}`}
                        </Text>
                        <Text class="shrink-0 text-xs text-muted-foreground/60">
                          {`${annotation().side} · ${
                            annotation().lineKind === "add"
                              ? "added"
                              : annotation().lineKind === "del"
                                ? "deleted"
                                : "context"
                          }`}
                        </Text>
                        <UiIconButton
                          icon="trash"
                          size="xs"
                          tone="danger"
                          accessibilityLabel={`Delete review comment on ${annotation().filePath}:${annotation().lineNumber}`}
                          onPress={() => removeAnnotation(annotation().id)}
                          testID={`vcs-review-annotation-delete-${annotation().id}`}
                        />
                      </View>
                      <Text class="truncate text-xs font-mono text-muted-foreground">
                        {annotation().lineText === "" ? " " : annotation().lineText}
                      </Text>
                      <Text class="text-xs text-foreground select-text">
                        {annotation().comment}
                      </Text>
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
                    onChange={({ checked }) => stageAll.set(checked)}
                    accessibilityLabel="Stage all changes before committing"
                    testID="vcs-commit-stage-all"
                    trackClass="h-4 w-7 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
                    thumbClass="size-3 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-3 transition-transform"
                  />
                  <Text class="text-xs text-muted-foreground">Stage all</Text>
                </View>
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
                  disabled={commitBusy() || commitMessage().trim() === ""}
                  onPress={() => void runStackedAction()}
                  testID="vcs-commit-submit"
                />
              </View>
              <If when={stackedResult() !== null}>
                <View
                  class="gap-1 rounded-md border px-2 py-1.5"
                  classList={{
                    "border-emerald-500/30 bg-emerald-500/10": stackedResult()?.ok === true,
                    "border-red-500/30 bg-red-500/10": stackedResult()?.ok === false,
                  }}
                  testID="vcs-stacked-result"
                >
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
