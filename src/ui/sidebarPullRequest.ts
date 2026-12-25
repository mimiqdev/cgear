import type {
  CiCheckStatus,
  PullRequestState,
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  ThreadShell,
} from "../contracts";

export interface SidebarThreadPullRequestBadge {
  readonly number: number;
  readonly ciStatus: CiCheckStatus;
  readonly state: PullRequestState;
  readonly linkedCount: number;
}

function isOpenOrDraftState(state: PullRequestState | undefined): boolean {
  return state === undefined || state === "open" || state === "draft";
}

function compareLinkRecency(a: ThreadPullRequestLink, b: ThreadPullRequestLink): number {
  if (a.linkedAt !== b.linkedAt) {
    return a.linkedAt < b.linkedAt ? 1 : -1;
  }
  return b.number - a.number;
}

function pickCurrentLinkedPullRequest(
  links: readonly ThreadPullRequestLink[],
): ThreadPullRequestLink | null {
  if (links.length === 0) return null;
  const ranked = [...links].sort((a, b) => {
    const aWatched = a.watch !== undefined && a.watch !== null ? 1 : 0;
    const bWatched = b.watch !== undefined && b.watch !== null ? 1 : 0;
    if (aWatched !== bWatched) return bWatched - aWatched;

    const aOpen = isOpenOrDraftState(a.snapshot?.state) ? 1 : 0;
    const bOpen = isOpenOrDraftState(b.snapshot?.state) ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;

    return compareLinkRecency(a, b);
  });
  return ranked[0] ?? null;
}

/**
 * Resolves the PR badge to display on a Sidebar thread row.
 *
 * Matches upstream T3 Code (`/tmp/t3code@739704f1`, `SidebarThreadRow.tsx` /
 * `threadPullRequests.ts`):
 * - Always prefers PRs explicitly linked/created/watched on this specific thread
 *   (`thread.pullRequests`).
 * - Falls back to the checkout's branch PR snapshot ONLY when this thread owns
 *   a dedicated git worktree (`thread.workspace?.mode === "worktree"`).
 * - Never leaks a shared local repository's currently checked-out branch PR onto
 *   unrelated local threads.
 */
export function resolveSidebarThreadPullRequest(
  thread: Pick<ThreadShell, "workspace" | "pullRequests">,
  branchPrSnapshot: ThreadPullRequestSnapshot | null | undefined,
): SidebarThreadPullRequestBadge | null {
  const activeLinks = (thread.pullRequests ?? []).filter(
    (link) => link.source !== "stack-dismissed",
  );
  const currentLink = pickCurrentLinkedPullRequest(activeLinks);
  if (currentLink !== null) {
    const branchPr = branchPrSnapshot?.pullRequest ?? null;
    const matchesBranchPr =
      branchPr !== null &&
      branchPr.number === currentLink.number &&
      branchPr.repo.toLowerCase() === currentLink.repository.toLowerCase();
    const effective = matchesBranchPr ? branchPr : currentLink.snapshot ?? null;
    return {
      number: currentLink.number,
      ciStatus: effective?.ciStatus ?? "none",
      state: effective?.state ?? "open",
      linkedCount: activeLinks.length,
    };
  }

  if (thread.workspace?.mode === "worktree") {
    const branchPr = branchPrSnapshot?.pullRequest ?? null;
    if (branchPr !== null) {
      return {
        number: branchPr.number,
        ciStatus: branchPr.ciStatus,
        state: branchPr.state,
        linkedCount: 1,
      };
    }
  }

  return null;
}
