import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitStatusSnapshot,
} from "../contracts";

// A60 batch 1: C-Gear does not expose a server-pushed VCS status/branch stream yet
// (no `vcsSubscribeStatus` / `vcsSubscribeBranch` in the shared contracts or server).
// ChangesTab uses this bounded, visibility-aware polling fallback against the existing
// HTTP read APIs; do not label it as push or real-time subscription.
export const CHANGES_AUTO_REFRESH_INTERVAL_MS = 1_500;

export type ChangesRefreshMode = "manual" | "background";
export type ChangesLifecycleState = "active" | "inactive" | "background";

export function gitStatusFingerprint(snapshot: GitStatusSnapshot | null): string {
  if (snapshot === null) return "null";
  return JSON.stringify([
    snapshot.rootPath,
    snapshot.branch ?? null,
    snapshot.headCommit ?? null,
    snapshot.ahead,
    snapshot.behind,
    snapshot.entries.map((entry) => [
      entry.path,
      entry.oldPath ?? null,
      entry.staged,
      entry.unstaged,
      entry.status,
    ]),
  ]);
}

export function gitBranchesFingerprint(snapshot: GitBranchesSnapshot | null): string {
  if (snapshot === null) return "null";
  return JSON.stringify([
    snapshot.isRepo, snapshot.hasPrimaryRemote, snapshot.isAtRepositoryRoot ?? null,
    snapshot.current ?? null,
    snapshot.hasMore ?? null,
    snapshot.nextCursor ?? null,
    snapshot.totalCount ?? null,
    snapshot.branches.map((branch) => [
      branch.name,
      branch.current,
      branch.isDefault,
      branch.worktreePath,
      branch.upstreamRef ?? null,
      branch.headSha ?? null,
      branch.isRemote ?? false,
      branch.remoteName ?? null,
    ]),
  ]);
}

export function checkpointsFingerprint(checkpoints: readonly CheckpointRecord[]): string {
  return JSON.stringify(
    checkpoints.map((checkpoint) => [
      checkpoint.id,
      checkpoint.threadId,
      checkpoint.runId,
      checkpoint.gitRef,
      checkpoint.treeSha ?? null,
      checkpoint.status,
      checkpoint.error ?? null,
      checkpoint.createdAt,
    ]),
  );
}

export function sameGitStatus(
  previous: GitStatusSnapshot | null,
  next: GitStatusSnapshot | null,
): boolean {
  return gitStatusFingerprint(previous) === gitStatusFingerprint(next);
}

export function sameGitBranches(
  previous: GitBranchesSnapshot | null,
  next: GitBranchesSnapshot | null,
): boolean {
  return gitBranchesFingerprint(previous) === gitBranchesFingerprint(next);
}

export function sameCheckpoints(
  previous: readonly CheckpointRecord[],
  next: readonly CheckpointRecord[],
): boolean {
  return checkpointsFingerprint(previous) === checkpointsFingerprint(next);
}

export function statusEntrySignature(
  snapshot: GitStatusSnapshot | null,
  path: string,
): string | null {
  if (snapshot === null) return null;
  const entry = snapshot.entries.find((candidate) => candidate.path === path);
  if (entry === undefined) return null;
  return JSON.stringify([
    entry.path,
    entry.oldPath ?? null,
    entry.status,
    entry.staged,
    entry.unstaged,
  ]);
}

export function isChangesRefreshVisible(state: ChangesLifecycleState): boolean {
  return state !== "background";
}

export interface ChangesBackgroundRefreshGuard {
  readonly lifecycle: ChangesLifecycleState;
  readonly refreshInFlight: boolean;
  readonly mutationBusy: boolean;
}

export function canStartBackgroundChangesRefresh(
  input: ChangesBackgroundRefreshGuard,
): boolean {
  return (
    isChangesRefreshVisible(input.lifecycle) &&
    !input.refreshInFlight &&
    !input.mutationBusy
  );
}

export function nextChangesAutoRefreshDelay(input: {
  readonly now: number;
  readonly lastCompletedAt: number;
  readonly intervalMs?: number;
}): number {
  const intervalMs = input.intervalMs ?? CHANGES_AUTO_REFRESH_INTERVAL_MS;
  if (input.lastCompletedAt <= 0) return 0;
  const elapsed = input.now - input.lastCompletedAt;
  if (elapsed >= intervalMs) return 0;
  return Math.max(0, intervalMs - elapsed);
}
