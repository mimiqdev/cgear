import { expect, test } from "nsh/test";
import { computed, signal } from "nsh";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitStackedActionRequest,
  GitStackedActionResult,
  GitStatusSnapshot,
  ThreadShell,
} from "../contracts";
import { RpcHttpError } from "../runtime";
import {
  checkpointRollbackBlockReason,
  classifyGitErrorMessage,
  createChangesGitActions,
  describeRollbackError,
  sanitizeGitMessage,
  stackedActionLabel,
  stackedStepLabel,
  threadRollbackGate,
  type ChangesGitRegistry,
} from "./changesGitActions";
import { vcsEntryRows } from "./logic";

function makeStatus(overrides: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot {
  return {
    rootPath: "/repo",
    branch: "feat/test",
    headCommit: "abcdef1234567890",
    hasPrimaryRemote: true,
    isDefaultRef: false,
    hasUpstream: true,
    upstreamRef: "origin/feat/test",
    aheadOfDefaultCount: 1,
    ahead: 1,
    behind: 0,
    entries: [
      { path: "src/a.ts", status: "modified", staged: false, unstaged: true },
      { path: "src/b.ts", status: "added", staged: true, unstaged: false },
    ],
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id: "thread-1",
    projectId: "proj-1",
    title: "Test thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "prov-1",
    modelSelection: { instanceId: "prov-1", model: "test-model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { rootThreadId: "thread-1", parentThreadId: null, relationshipToParent: null },
    status: "idle",
    activeRunId: null,
    latestRunId: "run-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: "cp-1",
    threadId: "thread-1",
    runId: "run-1",
    gitRef: "refs/cgear/checkpoints/run-1",
    status: "captured",
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

interface Call {
  method: string;
  args: unknown[];
}

function setup(options: {
  status?: GitStatusSnapshot | null;
  thread?: ThreadShell | null;
  checkpoints?: CheckpointRecord[];
  notAGitRepo?: boolean;
  overrides?: Partial<ChangesGitRegistry>;
} = {}) {
  const calls: Call[] = [];
  let refreshCount = 0;
  let resetCommitsCount = 0;
  let clearDiffCount = 0;
  let mounted = true;

  const environmentId = signal<string | null>("env-1");
  const threadId = signal<string | null>("thread-1");
  const status = signal<GitStatusSnapshot | null>(options.status === undefined ? makeStatus() : options.status);
  const notAGitRepo = signal(options.notAGitRepo ?? false);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const checkpoints = signal<CheckpointRecord[]>(options.checkpoints ?? []);
  const activeThread = signal<ThreadShell | null>(options.thread === undefined ? makeThread() : options.thread);
  const threadHasActiveRun = signal(false);
  const selectedKey = signal<string | null>("review-all");
  const actionError = signal<string | null>(null);
  const rows = computed(() => vcsEntryRows(status()));
  const stagedRows = computed(() => rows().filter((r) => r.staged));
  const currentBranch = computed(() => {
    const b = status()?.branch;
    return b && b !== "" ? b : null;
  });
  const workspaceRoot = computed(() => status()?.rootPath ?? "");

  const registry: ChangesGitRegistry = {
    gitInit: async (...args) => {
      calls.push({ method: "gitInit", args });
      return { ok: true, summary: "Initialized empty Git repo", stdout: "", stderr: "" };
    },
    gitPull: async (...args) => {
      calls.push({ method: "gitPull", args });
      return { ok: true, summary: "Already up to date.", stdout: "", stderr: "" };
    },
    gitPush: async (...args) => {
      calls.push({ method: "gitPush", args });
      return { ok: true, summary: "Pushed to origin/feat/test", stdout: "", stderr: "" };
    },
    stageFile: async (...args) => {
      calls.push({ method: "stageFile", args });
      return makeStatus({
        entries: [
          { path: "src/a.ts", status: "modified", staged: true, unstaged: false },
          { path: "src/b.ts", status: "added", staged: true, unstaged: false },
        ],
      });
    },
    unstageFile: async (...args) => {
      calls.push({ method: "unstageFile", args });
      return makeStatus({
        entries: [
          { path: "src/a.ts", status: "modified", staged: false, unstaged: true },
          { path: "src/b.ts", status: "added", staged: false, unstaged: true },
        ],
      });
    },
    checkoutVcsBranch: async (...args) => {
      calls.push({ method: "checkoutVcsBranch", args });
      return makeStatus({ branch: args[2] });
    },
    discardVcsFile: async (...args) => {
      calls.push({ method: "discardVcsFile", args });
      return makeStatus({ entries: [] });
    },
    gitStackedAction: async (...args) => {
      calls.push({ method: "gitStackedAction", args: args.slice(0, 3) });
      return { ok: true, steps: [{ step: "commit", ok: true, summary: "Committed abcdef" }], commit: "abcdef1234", branch: "feat/test" };
    },
    rollbackCheckpoint: async (...args) => {
      calls.push({ method: "rollbackCheckpoint", args });
      return { ok: true } as Awaited<ReturnType<ChangesGitRegistry["rollbackCheckpoint"]>>;
    },
    ...options.overrides,
  };

  const controller = createChangesGitActions({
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
    isMounted: () => mounted,
    refresh: async () => {
      refreshCount += 1;
      return true;
    },
    resetCommits: () => {
      resetCommitsCount += 1;
    },
    clearSelectedDiff: () => {
      clearDiffCount += 1;
    },
  });

  return {
    controller,
    calls,
    status,
    notAGitRepo,
    checkpoints,
    activeThread,
    threadHasActiveRun,
    selectedKey,
    actionError,
    environmentId,
    threadId,
    getRefreshCount: () => refreshCount,
    getResetCommitsCount: () => resetCommitsCount,
    getClearDiffCount: () => clearDiffCount,
    unmount: () => {
      mounted = false;
      controller.dispose();
    },
  };
}

test("git message helpers sanitize, classify, and label actions and steps", () => {
  expect(sanitizeGitMessage("  first line\n  at stack.ts:1:1\nsecond")).toBe("first line");
  expect(sanitizeGitMessage("x".repeat(250)).length).toBe(198);
  expect(classifyGitErrorMessage("hook_failed", "lint error")).toBe("Git hook failed: lint error");
  expect(classifyGitErrorMessage("no_upstream")).toBe("No upstream branch is configured for this branch.");
  expect(classifyGitErrorMessage("nothing_to_commit")).toBe("Nothing to commit. Stage changes or enable Stage all.");
  expect(stackedActionLabel("commit_push", false)).toBe("Commit & Push");
  expect(stackedActionLabel("commit_push_pr", true)).toBe("Creating PR…");
  expect(stackedStepLabel("pull_request")).toBe("PR");
});

test("rollback gate and block reason cover thread lifecycle and checkpoint status", () => {
  expect(threadRollbackGate(null, false)?.badge).toBe("No thread");
  expect(threadRollbackGate(makeThread({ archivedAt: "2026-12-01T00:00:00Z" }), false)?.badge).toBe("Archived");
  expect(
    threadRollbackGate(
      makeThread({
        handoff: {
          status: "released",
          targetEnvironmentId: "env-remote",
        } as ThreadShell["handoff"],
      }),
      false,
    )?.badge,
  ).toBe("Read-only");
  expect(threadRollbackGate(makeThread({ status: "running" }), false)?.badge).toBe("Turn running");
  expect(threadRollbackGate(makeThread(), true)?.badge).toBe("Turn running");
  expect(threadRollbackGate(makeThread(), false)).toBeNull();

  expect(checkpointRollbackBlockReason(makeCheckpoint({ status: "pending" }), null, null)).toContain("pending");
  expect(checkpointRollbackBlockReason(makeCheckpoint({ status: "failed" }), null, null)).toContain("failed");
  expect(checkpointRollbackBlockReason(makeCheckpoint({ id: "cp-2" }), null, "cp-1")).toContain("Wait for the active");
  expect(checkpointRollbackBlockReason(makeCheckpoint(), "busy", null)).toBe("busy");
  expect(checkpointRollbackBlockReason(makeCheckpoint(), null, null)).toBeNull();

  expect(describeRollbackError(new RpcHttpError(403, "Forbidden", { code: "forbidden", message: "Forbidden", retryable: false }))).toContain("403");
  expect(describeRollbackError(new RpcHttpError(409, "Conflict", { code: "conflict", message: "Conflict", retryable: false }))).toContain("409");
  expect(describeRollbackError(new RpcHttpError(404, "Missing", { code: "not_found", message: "Missing", retryable: false }))).toContain("404");
  expect(describeRollbackError(new Error("boom"))).toBe("boom");
});

test("handleGitInit clears notAGitRepo and refreshes on success", async () => {
  const ctx = setup({ status: null, notAGitRepo: true });
  await ctx.controller.handleGitInit();
  expect(ctx.notAGitRepo()).toBe(false);
  expect(ctx.controller.gitOpFeedback()).toEqual({
    tone: "success",
    message: "Initialized empty Git repo",
  });
  expect(ctx.getRefreshCount()).toBe(1);
  expect(ctx.controller.gitOpBusy()).toBeNull();
});

test("handleGitPush guards default branch and offers push_set_upstream on no_upstream", async () => {
  const ctx = setup({
    status: makeStatus({ branch: "main", isDefaultRef: true, hasUpstream: false }),
    overrides: {
      gitPush: async (...args) => {
        ctx.calls.push({ method: "gitPush", args });
        return { ok: false, summary: "", stdout: "", stderr: "", errorKind: "no_upstream" };
      },
    },
  });

  await ctx.controller.handleGitPush(false);
  expect(ctx.calls.length).toBe(0);
  expect(ctx.controller.pendingPush()?.label).toBe("Push");
  expect(ctx.controller.pendingPush()?.branch).toBe("main");

  ctx.controller.confirmDefaultPush();
  await Promise.resolve();
  await Promise.resolve();
  expect(ctx.calls).toEqual([{ method: "gitPush", args: ["env-1", "thread-1", false, "main"] }]);
  expect(ctx.controller.gitOpFeedback()).toEqual({
    tone: "warning",
    message: "No upstream branch is configured for this branch.",
    action: "push_set_upstream",
  });
});

test("toggleStage, switchBranch, and createBranch update state and clear stale diff selections", async () => {
  const ctx = setup();
  const unstagedRow = vcsEntryRows(ctx.status())[0]!;
  ctx.selectedKey.set(unstagedRow.key);

  await ctx.controller.toggleStage(unstagedRow);
  expect(ctx.calls[0]?.method).toBe("stageFile");
  expect(ctx.getClearDiffCount()).toBe(1);

  await ctx.controller.switchBranch("feat/test");
  expect(ctx.calls.length).toBe(1);

  await ctx.controller.switchBranch("feat/other");
  expect(ctx.calls[1]).toEqual({
    method: "checkoutVcsBranch",
    args: ["env-1", "thread-1", "feat/other", false],
  });
  expect(ctx.getResetCommitsCount()).toBe(1);
  expect(ctx.getRefreshCount()).toBe(1);

  ctx.controller.newBranchName.set("   ");
  await ctx.controller.createBranch();
  expect(ctx.controller.branchError()).toBe("Enter a new branch name.");

  ctx.controller.newBranchOpen.set(true);
  ctx.controller.newBranchName.set("feat/new");
  await ctx.controller.createBranch();
  expect(ctx.calls[2]).toEqual({
    method: "checkoutVcsBranch",
    args: ["env-1", "thread-1", "feat/new", true],
  });
  expect(ctx.controller.newBranchOpen()).toBe(false);
  expect(ctx.controller.newBranchName()).toBe("");
});

test("runStackedAction validates empty selection, stores retry state on push failure, and clears on retry", async () => {
  const stackedResults: GitStackedActionResult[] = [
    {
      ok: false,
      commit: "1234567890abcdef",
      branch: "feat/test",
      steps: [
        { step: "commit", ok: true, summary: "Committed" },
        { step: "push", ok: false, summary: "rejected", errorKind: "remote_rejected" },
      ],
    },
    {
      ok: true,
      commit: "1234567890abcdef",
      branch: "feat/test",
      steps: [{ step: "push", ok: true, summary: "Pushed" }],
    },
  ];
  let idx = 0;
  const ctx = setup({
    overrides: {
      gitStackedAction: async (...args) => {
        ctx.calls.push({ method: "gitStackedAction", args: args.slice(0, 3) });
        return stackedResults[idx++]!;
      },
    },
  });

  ctx.controller.toggleFileSelection();
  ctx.controller.commitMessage.set("feat: split");
  await ctx.controller.runStackedAction();
  expect(ctx.actionError()).toBe("Select at least one file to commit.");
  expect(ctx.calls.length).toBe(0);

  ctx.controller.toggleFileSelection();
  ctx.controller.stackedAction.set("commit_push");
  await ctx.controller.runStackedAction();
  expect(ctx.controller.commitMessage()).toBe("");
  const retry = ctx.controller.retryAction();
  expect(retry?.expectedBranch).toBe("feat/test");
  expect(retry?.resume).toEqual({
    step: "push",
    commit: "1234567890abcdef",
  });

  await ctx.controller.runStackedAction(true);
  expect(ctx.controller.retryAction()).toBeNull();
  expect(ctx.getRefreshCount()).toBe(2);
  const sentRetry = ctx.calls[1]?.args[2] as GitStackedActionRequest;
  expect(sentRetry.resume?.step).toBe("push");
});

test("rollback confirmation blocks while busy and ignores stale completion after thread switch", async () => {
  let resolveRollback!: () => void;
  const cp = makeCheckpoint();
  const ctx = setup({
    checkpoints: [cp],
    overrides: {
      rollbackCheckpoint: (...args) => {
        ctx.calls.push({ method: "rollbackCheckpoint", args });
        return new Promise((resolve) => {
          resolveRollback = () => resolve({ ok: true } as Awaited<ReturnType<ChangesGitRegistry["rollbackCheckpoint"]>>);
        });
      },
    },
  });

  ctx.controller.requestRollback(cp);
  expect(ctx.controller.pendingRollback()?.checkpoint.id).toBe("cp-1");
  expect(ctx.controller.mutationBusy()).toBe(true);

  const pending = ctx.controller.confirmRollback();
  expect(ctx.controller.rollingBackId()).toBe("cp-1");
  expect(ctx.controller.pendingRollbackBusy()).toBe(true);

  ctx.controller.resetForThreadSwitch();
  resolveRollback();
  await pending;

  expect(ctx.controller.rollbackSuccess()).toBeNull();
  expect(ctx.controller.pendingRollback()).toBeNull();
  expect(ctx.getRefreshCount()).toBe(0);
});
