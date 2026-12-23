import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Select } from "nsh/base";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitChangeStatus,
  GitFilePatch,
  GitStatusSnapshot,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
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

type DiffScope = "all" | "staged" | "unstaged";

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
  readonly lineText: string;
  readonly annotationKey: string | null;
}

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
  side: ReviewSide,
): ReviewDiffLine[] {
  let oldLine = 1;
  let newLine = 1;
  return lines.map((line) => {
    if (line.kind === "hunk") {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line.text);
      if (match !== null) {
        oldLine = Number(match[1]);
        newLine = Number(match[3]);
      }
      return {
        text: line.text,
        kind: line.kind,
        filePath,
        side: null,
        lineNumber: null,
        lineText: line.text,
        annotationKey: null,
      };
    }
    if (!isReviewLineKind(line.kind)) {
      return {
        text: line.text,
        kind: line.kind,
        filePath,
        side: null,
        lineNumber: null,
        lineText: line.text,
        annotationKey: null,
      };
    }
    let lineNumber: number;
    let lineText: string;
    if (line.kind === "del") {
      lineNumber = oldLine;
      oldLine += 1;
      lineText = line.text.startsWith("-") ? line.text.slice(1) : line.text;
    } else if (line.kind === "add") {
      lineNumber = newLine;
      newLine += 1;
      lineText = line.text.startsWith("+") ? line.text.slice(1) : line.text;
    } else {
      lineNumber = newLine;
      oldLine += 1;
      newLine += 1;
      lineText = line.text.startsWith(" ") ? line.text.slice(1) : line.text;
    }
    return {
      text: line.text,
      kind: line.kind,
      filePath,
      side,
      lineNumber,
      lineText,
      annotationKey: reviewAnnotationKey(filePath, side, lineNumber, line.kind),
    };
  });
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

  const status = signal<GitStatusSnapshot | null>(null);
  const checkpoints = signal<CheckpointRecord[]>([]);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const branchError = signal<string | null>(null);
  const branchBusy = signal(false);
  const newBranchOpen = signal(false);
  const newBranchName = signal("");

  const commitMessage = signal("");
  const commitBusy = signal(false);
  const commitResult = signal<string | null>(null);

  const diffScope = signal<DiffScope>("all");
  const wrapText = signal(true);
  const filesOpen = signal(true);

  const selectedKey = signal<string | null>(null);
  const diff = signal<GitFilePatch | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);

  const annotations = signal<ReviewAnnotation[]>([]);
  const commentTarget = signal<ReviewCommentTarget | null>(null);
  const commentDraft = signal("");
  const reviewBusy = signal(false);

  const stagingKey = signal<string | null>(null);
  const discardingKey = signal<string | null>(null);
  const confirmDiscardKey = signal<string | null>(null);
  const rollingBackId = signal<string | null>(null);

  let generation = 0;
  let diffGeneration = 0;
  let reviewGeneration = 0;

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
  const diffLines = computed(() => {
    const patch = diff();
    if (patch === null) return [];
    return classifyDiffLines(patch.patch);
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
  const reviewDiffLines = computed(() => {
    const patch = diff();
    if (patch === null) return [];
    const side: ReviewSide = patch.staged ? "staged" : "unstaged";
    return annotateDiffLines(diffLines(), patch.path, side);
  });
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

  const clearSelectedDiff = () => {
    selectedKey.set(null);
    diff.set(null);
    diffError.set(null);
    commentTarget.set(null);
    commentDraft.set("");
    diffGeneration += 1;
    diffLoading.set(false);
  };

  const setScope = (next: DiffScope) => {
    if (diffScope() === next) return;
    diffScope.set(next);
    const key = selectedKey();
    if (key === null) return;
    const staged = key.startsWith("staged:");
    if ((next === "staged" && !staged) || (next === "unstaged" && staged)) {
      clearSelectedDiff();
    }
  };

  const refresh = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++generation;
    loading.set(true);
    error.set(null);
    let branchFetchError: string | null = null;
    const branchesPromise = Promise.resolve()
      .then(() => props.registry.listVcsBranches(env, tid))
      .catch((fetchError) => {
        branchFetchError = describeError(fetchError);
        return null;
      });
    try {
      const [nextStatus, nextCheckpoints, nextBranches] = await Promise.all([
        props.registry.fetchVcsStatus(env, tid),
        props.registry.fetchCheckpoints(env, tid),
        branchesPromise,
      ]);
      if (mine !== generation) return;
      status.set(nextStatus);
      checkpoints.set(nextCheckpoints);
      branches.set(nextBranches);
      branchError.set(branchFetchError);
      const selected = selectedKey();
      if (
        selected !== null &&
        !vcsEntryRows(nextStatus).some((row) => row.key === selected)
      ) {
        clearSelectedDiff();
      }
    } catch (fetchError) {
      if (mine !== generation) return;
      error.set(describeError(fetchError));
    } finally {
      if (mine === generation) loading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    generation += 1;
    diffGeneration += 1;
    reviewGeneration += 1;
    status.set(null);
    checkpoints.set([]);
    branches.set(null);
    loading.set(false);
    error.set(null);
    actionError.set(null);
    branchError.set(null);
    branchBusy.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    commitMessage.set("");
    commitResult.set(null);
    diffScope.set("all");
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
    rollingBackId.set(null);
    if (env !== null && tid !== null) {
      void refresh();
    }
  });

  effect(() => {
    const count = status()?.entries.length ?? 0;
    props.onChangedFileCount?.(count);
  });

  const selectFile = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++diffGeneration;
    confirmDiscardKey.set(null);
    selectedKey.set(row.key);
    diff.set(null);
    diffError.set(null);
    commentTarget.set(null);
    commentDraft.set("");
    diffLoading.set(true);
    try {
      const patch = await props.registry.fetchVcsDiff(env, tid, row.path, row.staged);
      if (mine !== diffGeneration) return;
      diff.set(patch);
    } catch (fetchError) {
      if (mine !== diffGeneration) return;
      diffError.set(describeError(fetchError));
    } finally {
      if (mine === diffGeneration) diffLoading.set(false);
    }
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
      const remainingSelected = selectedKey();
      if (remainingSelected !== null) {
        const selectedRow = rows().find((entry) => entry.key === remainingSelected);
        if (selectedRow !== undefined) {
          await selectFile(selectedRow);
        } else {
          clearSelectedDiff();
        }
      }
    } catch (discardError) {
      actionError.set(describeError(discardError));
    } finally {
      discardingKey.set(null);
    }
  };

  const commit = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || commitBusy()) return;
    const message = commitMessage().trim();
    if (message === "") {
      actionError.set("Enter a commit message.");
      return;
    }
    commitBusy.set(true);
    actionError.set(null);
    commitResult.set(null);
    try {
      const result = await props.registry.commitChanges(env, tid, message);
      commitMessage.set("");
      commitResult.set(`${shortCommit(result.commitSha)} — ${result.summary}`);
      await refresh();
    } catch (commitError) {
      actionError.set(describeError(commitError));
    } finally {
      commitBusy.set(false);
    }
  };

  const rollback = async (checkpoint: CheckpointRecord) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (checkpoint.status !== "captured" || threadBusy() || rollingBackId() !== null) {
      return;
    }
    rollingBackId.set(checkpoint.id);
    actionError.set(null);
    try {
      await props.registry.rollbackCheckpoint(env, tid, checkpoint.runId);
      await refresh();
    } catch (rollbackError) {
      actionError.set(describeError(rollbackError));
    } finally {
      rollingBackId.set(null);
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

  return (
    <View class="h-full min-h-0 flex-col">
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
                minWidth={88}
                maxWidth={170}
                mono
              />
            }
            testID="vcs-branch-select"
            popupClass="rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="h-7 flex-row items-center rounded-md px-2 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />
        </View>
        <Text class="shrink-0 text-xs font-mono text-muted-foreground/70">
          {`↑${status()?.ahead ?? 0} ↓${status()?.behind ?? 0}`}
        </Text>
        <View class="flex-1" />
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

      <If when={branchError() !== null}>
        <View class="shrink-0 px-2 pt-1.5">
          <UiErrorBanner message={branchError()} />
        </View>
      </If>

      <View
        class="shrink-0 h-9 border-b border-border/60 px-2 flex-row items-center gap-1.5"
        testID="vcs-diff-toolbar"
      >
        <View
          class="flex-row items-center gap-0.5 rounded-md bg-muted/60 p-0.5"
          testID="vcs-scope-toggle"
        >
          <Button
            selected={diffScope() === "all"}
            onPress={() => setScope("all")}
            accessibilityLabel="Show all changes"
            testID="vcs-scope-all"
            class="h-6 flex-row items-center rounded px-1.5 transition active:opacity-80"
            classList={{
              "bg-background text-foreground": diffScope() === "all",
              "text-muted-foreground hover:text-foreground": diffScope() !== "all",
            }}
          >
            <Text class="text-xs font-medium">All</Text>
          </Button>
          <Button
            selected={diffScope() === "staged"}
            onPress={() => setScope("staged")}
            accessibilityLabel="Show staged changes"
            testID="vcs-scope-staged"
            class="h-6 flex-row items-center rounded px-1.5 transition active:opacity-80"
            classList={{
              "bg-background text-foreground": diffScope() === "staged",
              "text-muted-foreground hover:text-foreground": diffScope() !== "staged",
            }}
          >
            <Text class="text-xs font-medium">Staged</Text>
          </Button>
          <Button
            selected={diffScope() === "unstaged"}
            onPress={() => setScope("unstaged")}
            accessibilityLabel="Show unstaged changes"
            testID="vcs-scope-unstaged"
            class="h-6 flex-row items-center rounded px-1.5 transition active:opacity-80"
            classList={{
              "bg-background text-foreground": diffScope() === "unstaged",
              "text-muted-foreground hover:text-foreground": diffScope() !== "unstaged",
            }}
          >
            <Text class="text-xs font-medium">Unstaged</Text>
          </Button>
        </View>
        <View class="flex-1" />
        <If when={diff() !== null && diff()?.binary !== true}>
          <View
            class="flex-row items-center gap-1"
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

      <If when={error() !== null || actionError() !== null}>
        <View class="shrink-0 gap-1 px-2 pt-1.5">
          <UiErrorBanner message={error()} />
          <UiErrorBanner message={actionError()} />
        </View>
      </If>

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
              <Text class="px-1 py-1 text-xs text-muted-foreground">No uncommitted changes.</Text>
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

      <View class="flex-1 min-h-0 flex-col" testID="vcs-diff-viewer">
        <If when={selectedKey() === null}>
          <View class="flex-1 items-center justify-center px-4">
            <Text class="text-center text-xs text-muted-foreground/70">
              Select a changed file to view its diff.
            </Text>
          </View>
        </If>

        <If when={selectedKey() !== null}>
          <View
            class="shrink-0 h-8 border-b border-border/60 px-2 flex-row items-center gap-1.5"
            testID="vcs-diff-header"
          >
            <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
              {selectedPath() ?? ""}
            </Text>
            <Text class="shrink-0 text-xs text-muted-foreground/70">
              {selectedStaged() ? "Staged" : "Unstaged"}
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
          <If when={!diffLoading() && diff() !== null}>
            <If when={diff()?.binary === true}>
              <View class="flex-1 items-center justify-center px-4">
                <Text class="text-center text-xs text-muted-foreground">
                  Binary file cannot be shown as text.
                </Text>
              </View>
            </If>
            <If when={diff()?.binary !== true}>
              <If when={diff()?.truncated === true}>
                <View class="shrink-0 px-2 pt-1.5">
                  <UiErrorBanner
                    tone="warning"
                    message="This diff is truncated by the server."
                  />
                </View>
              </If>
              <If when={diffLines().length === 0}>
                <View class="flex-1 items-center justify-center px-4">
                  <Text class="text-center text-xs text-muted-foreground">No diff output.</Text>
                </View>
              </If>
              <If when={reviewDiffLines().length > 0}>
                <Scroll class="flex-1 min-h-0" contentClass="py-1">
                      <View class="min-w-full">
                        <Each of={reviewDiffLines()} key="index">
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
                                  <View
                                    class="gap-1.5 border-l-2 border-primary/60 bg-primary/5 px-2 py-2"
                                    testID="vcs-review-composer"
                                  >
                                    <View class="flex-row items-center gap-1.5">
                                      <UiIcon name="quote" class="size-3 shrink-0 tint-primary" />
                                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground">
                                        {`${commentTarget()?.filePath ?? ""}:${commentTarget()?.lineNumber ?? ""}`}
                                      </Text>
                                    </View>
                                    <Input
                                      value={commentDraft()}
                                      onChange={({ value }) => commentDraft.set(value)}
                                      onSubmit={() => addAnnotation()}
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
                                        onPress={cancelComment}
                                        testID="vcs-review-comment-cancel"
                                      />
                                      <UiButton
                                        size="xs"
                                        variant="primary"
                                        label="Add comment"
                                        disabled={commentDraft().trim() === ""}
                                        onPress={addAnnotation}
                                        testID="vcs-review-comment-submit"
                                      />
                                    </View>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    </Scroll>
              </If>
            </If>
          </If>
        </If>
      </View>

      <Scroll
        class="shrink-0 border-t border-border/60"
        style={{ maxHeight: 230 }}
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
              Click a line in a diff to add a review comment.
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
            <Text class="text-xs font-medium text-muted-foreground">Commit</Text>
            <View class="flex-row items-center gap-1.5">
              <Input
                value={commitMessage()}
                onChange={({ value }) => commitMessage.set(value)}
                onSubmit={() => void commit()}
                placeholder="Commit message"
                submitBehavior="submit"
                testID="vcs-commit-input"
                class="h-7 flex-1 min-w-0 rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <UiButton
                size="xs"
                variant="primary"
                label={commitBusy() ? "Committing…" : "Commit"}
                busy={commitBusy()}
                disabled={commitBusy() || commitMessage().trim() === ""}
                onPress={() => void commit()}
                testID="vcs-commit-submit"
              />
            </View>
            <If when={commitResult() !== null}>
              <Text class="text-xs text-emerald-700 dark:text-emerald-300 select-text">
                {commitResult()}
              </Text>
            </If>
          </View>
        </If>

        <View class="gap-0.5">
          <View class="flex-row items-center gap-2 px-1">
            <Text class="flex-1 text-xs font-medium text-muted-foreground">
              {`Checkpoints (${checkpoints().length})`}
            </Text>
            <If when={threadBusy()}>
              <Text class="text-xs text-amber-700 dark:text-amber-300">Turn running</Text>
            </If>
          </View>
          <If when={checkpoints().length === 0}>
            <Text class="px-1 text-xs text-muted-foreground/70">
              No checkpoints captured yet.
            </Text>
          </If>
          <Each of={checkpoints()} key={(checkpoint) => checkpoint.id}>
            {(checkpoint) => {
              const meta = computed(() => checkpointStatusMeta(checkpoint().status));
              const busy = computed(() => rollingBackId() === checkpoint().id);
              const rollbackDisabled = computed(
                () =>
                  checkpoint().status !== "captured" ||
                  threadBusy() ||
                  rollingBackId() !== null,
              );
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
                      accessibilityLabel={`Rollback checkpoint ${checkpoint().gitRef}`}
                      disabled={rollbackDisabled()}
                      onPress={() => void rollback(checkpoint())}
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
                  <If when={checkpoint().status === "pending"}>
                    <Text class="pl-3.5 text-xs text-muted-foreground/60">
                      Rollback is disabled while this checkpoint is still pending.
                    </Text>
                  </If>
                  <If
                    when={
                      checkpoint().status === "captured" && threadBusy() && !busy()
                    }
                  >
                    <Text class="pl-3.5 text-xs text-muted-foreground/60">
                      Wait for the current turn to settle before rolling back.
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
