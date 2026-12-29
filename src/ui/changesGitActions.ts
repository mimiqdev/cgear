// Git operations, branch management, stacked commit/push/PR, file stage/discard,
// and checkpoint rollback controller for ChangesTab.
//
// ChangesTab creates one controller for its lifetime so branch drafts, commit
// messages, retry state, and in-flight mutation guards stay owned in one place.

import { cleanup, computed, effect, signal, untracked, type Accessor, type Signal } from "nsh";

import type {
  CheckpointRecord,
  GitActionErrorKind,
  GitBranchesSnapshot,
  GitStackedAction,
  GitStackedActionRequest,
  GitStackedActionResult,
  GitStatusSnapshot,
  ThreadShell,
} from "../contracts";
import { RpcHttpError, type ClientRegistry } from "../runtime";
import {
  orderedSelectedCommitPaths,
  pruneCommitFileSelection,
  retryStackedActionRequest,
  selectableCommitFiles,
  setAllCommitFileSelection,
  toggleCommitFileSelection,
} from "./commitFileSelection";
import { describeError, type VcsEntryRow } from "./logic";

export interface GitOpFeedback {
  readonly tone: "success" | "warning" | "error" | "info";
  readonly message: string;
  readonly action?: "push_set_upstream";
}

export interface PendingCheckpointRollback {
  readonly checkpoint: CheckpointRecord;
  readonly environmentId: string;
  readonly threadId: string;
}

export interface PendingDefaultPush {
  env: string;
  tid: string;
  branch: string;
  label: string;
  proceed: () => void;
  feature?: () => void;
}

export interface RollbackThreadGate {
  readonly badge: string;
  readonly reason: string;
}

export const STACKED_ACTION_ITEMS: ReadonlyArray<{ value: GitStackedAction; title: string }> = [
  { value: "commit", title: "Commit" },
  { value: "commit_push", title: "Commit & Push" },
  { value: "commit_push_pr", title: "Commit, Push & PR" },
];

export function stackedActionLabel(action: GitStackedAction, busy: boolean): string {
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

export function stackedStepLabel(step: string): string {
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

export function sanitizeGitMessage(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("at "));
  const first = lines[0] ?? "";
  return first.length > 200 ? `${first.slice(0, 197)}…` : first;
}

export function classifyGitErrorMessage(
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

export function threadRollbackGate(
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

export function checkpointRollbackBlockReason(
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

export function describeRollbackError(error: unknown): string {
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

export type ChangesGitRegistry = Pick<
  ClientRegistry,
  | "gitInit"
  | "gitPull"
  | "gitPush"
  | "stageFile"
  | "unstageFile"
  | "checkoutVcsBranch"
  | "discardVcsFile"
  | "gitStackedAction"
  | "rollbackCheckpoint"
>;

export interface ChangesGitActionsOptions {
  registry: ChangesGitRegistry;
  environmentId: Accessor<string | null>;
  threadId: Accessor<string | null>;
  status: Signal<GitStatusSnapshot | null>;
  notAGitRepo: Signal<boolean>;
  branches: Accessor<GitBranchesSnapshot | null>;
  checkpoints: Accessor<CheckpointRecord[]>;
  activeThread: Accessor<ThreadShell | null>;
  threadHasActiveRun: Accessor<boolean>;
  rows: Accessor<readonly VcsEntryRow[]>;
  stagedRows: Accessor<readonly VcsEntryRow[]>;
  currentBranch: Accessor<string | null>;
  workspaceRoot: Accessor<string>;
  selectedKey: Accessor<string | null>;
  actionError: Signal<string | null>;
  isMounted: () => boolean;
  refresh: () => Promise<boolean>;
  resetCommits: () => void;
  clearSelectedDiff: () => void;
}

export function createChangesGitActions(options: ChangesGitActionsOptions) {
  const {
    registry,
    environmentId,
    threadId,
    status,
    notAGitRepo,
    branches,
    checkpoints,
    activeThread,
    threadHasActiveRun,
    rows,
    stagedRows,
    currentBranch,
    workspaceRoot,
    selectedKey,
    actionError,
    isMounted,
    refresh,
    resetCommits,
    clearSelectedDiff,
  } = options;

  const rollbackGate = computed(() =>
    threadRollbackGate(activeThread(), threadHasActiveRun()),
  );
  const rollbackThreadReason = computed(() => rollbackGate()?.reason ?? null);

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

  const stagingKey = signal<string | null>(null);
  const discardingKey = signal<string | null>(null);
  const confirmDiscardKey = signal<string | null>(null);
  const pendingPush = signal<PendingDefaultPush | null>(null);
  let pushGeneration = 0;
  const pendingRollback = signal<PendingCheckpointRollback | null>(null);
  const rollingBackId = signal<string | null>(null);
  const rollbackError = signal<string | null>(null);
  const rollbackSuccess = signal<string | null>(null);
  let rollbackGeneration = 0;
  let rollbackInFlight = false;
  let lastCommitFileContext: string | null = null;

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

  const mutationBusy = (): boolean =>
    gitOpBusy() !== null ||
    commitBusy() ||
    branchBusy() ||
    stagingKey() !== null ||
    discardingKey() !== null ||
    rollingBackId() !== null ||
    rollbackInFlight ||
    pendingRollback() !== null;

  const resetForThreadSwitch = () => {
    rollbackGeneration += 1;
    rollbackInFlight = false;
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
    if (untracked(stagingKey) !== null) stagingKey.set(null);
    if (untracked(discardingKey) !== null) discardingKey.set(null);
    if (untracked(confirmDiscardKey) !== null) confirmDiscardKey.set(null);
    if (untracked(pendingRollback) !== null) pendingRollback.set(null);
    if (untracked(rollingBackId) !== null) rollingBackId.set(null);
    if (untracked(rollbackError) !== null) rollbackError.set(null);
    if (untracked(rollbackSuccess) !== null) rollbackSuccess.set(null);
  };

  const bumpGenerations = () => {
    pushGeneration += 1;
    stackedGeneration += 1;
  };

  const dispose = () => {
    rollbackGeneration += 1;
  };

  const bindEffects = () => {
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
  };

  const handleGitInit = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || gitOpBusy() !== null) return;
    gitOpBusy.set("init");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await registry.gitInit(env, tid);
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
      const result = await registry.gitPull(env, tid);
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
    const active = () => isMounted() && mine === pushGeneration && env === environmentId() && tid === threadId();
    gitOpBusy.set("push");
    gitOpFeedback.set(null);
    actionError.set(null);
    try {
      const result = await registry.gitPush(env, tid, setUpstream, branch);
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

  const toggleStage = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || stagingKey() !== null) return;
    stagingKey.set(row.key);
    actionError.set(null);
    try {
      const next = row.staged
        ? await registry.unstageFile(env, tid, row.path)
        : await registry.stageFile(env, tid, row.path);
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
      const next = await registry.checkoutVcsBranch(env, tid, branch, false);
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
      const next = await registry.checkoutVcsBranch(env, tid, name, true);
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
      await registry.discardVcsFile(env, tid, row.path);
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
    const active = () => isMounted() && mine === stackedGeneration &&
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
      const result = await registry.gitStackedAction(env, tid, request, (phase, hook) => {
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
      await registry.rollbackCheckpoint(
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

  return {
    rollbackGate,
    rollbackThreadReason,
    branchError,
    branchBusy,
    newBranchOpen,
    newBranchName,
    gitOpBusy,
    gitOpFeedback,
    commitMessage,
    commitBusy,
    gitProgress,
    hookLine,
    elapsedSeconds,
    stackedAction,
    stageAll,
    fileSelectionOpen,
    chosenCommitPaths,
    prTitle,
    prBase,
    retryAction,
    stackedResult,
    stagingKey,
    discardingKey,
    confirmDiscardKey,
    pendingPush,
    pendingRollback,
    rollingBackId,
    rollbackError,
    rollbackSuccess,
    commitFileCandidates,
    selectedCommitPaths,
    explicitCommitFilePaths,
    explicitCommitSelectionEmpty,
    allCommitFilesSelected,
    hasFeatureSelection,
    pendingRollbackLiveCheckpoint,
    pendingRollbackBusy,
    pendingRollbackBlockReason,
    mutationBusy,
    resetForThreadSwitch,
    bumpGenerations,
    dispose,
    bindEffects,
    handleGitInit,
    handleGitPull,
    confirmDefaultPush,
    handleGitPush,
    toggleStage,
    switchBranch,
    createBranch,
    requestDiscard,
    cancelDiscard,
    confirmDiscard,
    toggleFileSelection,
    setCommitFileSelected,
    toggleAllCommitFiles,
    runStackedAction,
    requestRollback,
    cancelRollback,
    confirmRollback,
  };
}

export type ChangesGitActions = ReturnType<typeof createChangesGitActions>;
