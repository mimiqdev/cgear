import { signal } from "nsh";

import type {
  EnvironmentId,
  GitBranchInfo,
  ModelSelection,
  ThreadId,
  ThreadShell,
  WorktreeBranch,
  WorktreePullRequest,
} from "../contracts";
import type { OrchestrationCommandInput } from "../runtime";

export interface PendingWorktreeConfig {
  readonly baseRef: string | null;
  readonly branch?: WorktreeBranch;
  readonly pullRequest?: WorktreePullRequest;
  readonly repositories?: readonly string[];
}

const pendingWorktrees = signal<ReadonlyMap<string, PendingWorktreeConfig>>(new Map());

export function pendingWorktreeKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

export function getPendingWorktree(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): PendingWorktreeConfig | null {
  if (environmentId === null || threadId === null) return null;
  return pendingWorktrees().get(pendingWorktreeKey(environmentId, threadId)) ?? null;
}

export function setPendingWorktree(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  config: PendingWorktreeConfig,
): void {
  const key = pendingWorktreeKey(environmentId, threadId);
  const next = new Map(pendingWorktrees());
  next.set(key, config);
  pendingWorktrees.set(next);
}

export function updatePendingWorktreeBaseRef(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  baseRef: string | null,
): void {
  const key = pendingWorktreeKey(environmentId, threadId);
  const current = pendingWorktrees().get(key);
  const next = new Map(pendingWorktrees());
  // Preserve custom new-branch names and repositories; clear pullRequest and any
  // existing-branch checkout because orchestrator.rs forbids combining them with baseRef.
  const preservedBranch = current?.branch?.kind === "new" ? current.branch : undefined;
  next.set(key, {
    baseRef,
    ...(preservedBranch !== undefined ? { branch: preservedBranch } : {}),
    ...(current?.repositories !== undefined ? { repositories: current.repositories } : {}),
  });
  pendingWorktrees.set(next);
}

export function clearPendingWorktree(environmentId: EnvironmentId, threadId: ThreadId): void {
  const key = pendingWorktreeKey(environmentId, threadId);
  const current = pendingWorktrees();
  if (!current.has(key)) return;
  const next = new Map(current);
  next.delete(key);
  pendingWorktrees.set(next);
}

export function clearAllPendingWorktrees(): void {
  if (pendingWorktrees().size === 0) return;
  pendingWorktrees.set(new Map());
}

export function qualifiedBranchRef(branch: Pick<GitBranchInfo, "name" | "isRemote">): string {
  return `${branch.isRemote === true ? "refs/remotes/" : "refs/heads/"}${branch.name}`;
}

export function normalizeWorktreeBaseRef(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("refs/heads/") || trimmed.startsWith("refs/remotes/")) {
    return trimmed;
  }
  if (trimmed.startsWith("origin/")) {
    return `refs/remotes/${trimmed}`;
  }
  return `refs/heads/${trimmed}`;
}

export function displayBaseRefName(baseRef: string | null): string | null {
  const trimmed = baseRef?.trim() ?? "";
  if (trimmed === "") return null;
  if (trimmed.startsWith("refs/remotes/")) {
    return trimmed.slice("refs/remotes/".length) || null;
  }
  if (trimmed.startsWith("refs/heads/")) {
    return trimmed.slice("refs/heads/".length) || null;
  }
  return trimmed;
}

export function formatPendingPullRequestLabel(pullRequest: WorktreePullRequest): string {
  const match = pullRequest.url.match(/\/(?:pulls?|merge_requests)\/(\d+)(?:[/?#]|$)/i);
  if (match?.[1] !== undefined) {
    return `PR #${match[1]}`;
  }
  const shortSha = pullRequest.headSha.trim().slice(0, 7);
  return shortSha !== "" ? `PR ${shortSha}` : "Pull request";
}

export function buildDeferredWorktreeThreadCreateCommand(input: {
  thread: ThreadShell;
  threadId: ThreadId;
  modelSelection: ModelSelection;
  pending: PendingWorktreeConfig;
}): Extract<OrchestrationCommandInput, { type: "threadCreate" }> {
  const { thread, threadId, modelSelection, pending } = input;
  if (thread.projectId === null) {
    throw new Error("Cannot create a worktree for a thread without a bound project.");
  }
  const baseCommand: Extract<OrchestrationCommandInput, { type: "threadCreate" }> = {
    type: "threadCreate",
    threadId,
    projectId: thread.projectId,
    title: thread.title || "New thread",
    modelSelection,
    runtimeMode: thread.runtimeMode ?? "full-access",
    interactionMode: thread.interactionMode ?? "default",
    createdBy: "user",
    creationSource: "client",
    workspaceMode: "worktree",
  };

  // Match orchestrator.rs mutual-exclusion rules:
  // 1. Existing-branch checkout forbids baseRef, pullRequest, and repositories.
  if (pending.branch?.kind === "existing") {
    return {
      ...baseCommand,
      worktreeBranch: pending.branch,
    };
  }

  // 2. Pull request checkout forbids baseRef and repositories.
  if (pending.pullRequest !== undefined) {
    return {
      ...baseCommand,
      worktreePullRequest: pending.pullRequest,
      ...(pending.branch !== undefined ? { worktreeBranch: pending.branch } : {}),
    };
  }

  const trimmedBaseRef = pending.baseRef?.trim() ?? "";
  return {
    ...baseCommand,
    ...(trimmedBaseRef !== ""
      ? { worktreeBaseRef: normalizeWorktreeBaseRef(trimmedBaseRef) }
      : {}),
    ...(pending.branch !== undefined ? { worktreeBranch: pending.branch } : {}),
    ...(pending.repositories !== undefined && pending.repositories.length > 0
      ? { worktreeRepositories: [...pending.repositories] }
      : {}),
  };
}
