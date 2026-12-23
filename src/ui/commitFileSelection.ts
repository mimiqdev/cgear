import type {
  GitChangeEntry,
  GitChangeStatus,
  GitStackedActionRequest,
  GitStatusSnapshot,
} from "../contracts";

export interface SelectableCommitFile {
  readonly path: string;
  readonly status: GitChangeStatus;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly oldPath?: string;
}

export interface StackedRetrySelection {
  readonly branch: string;
  readonly step: "push" | "pull_request";
  readonly commit: string;
}

/** Files from Git status that can be selected for an explicit partial commit. */
export function selectableCommitFiles(
  snapshot: GitStatusSnapshot | null,
): SelectableCommitFile[] {
  if (snapshot === null) return [];
  const grouped = new Map<string, GitChangeEntry[]>();
  for (const entry of snapshot.entries) {
    // Git reports untracked trees with a trailing slash; the commit contract
    // accepts exact file paths, never directory pathspecs.
    if (entry.path === "" || entry.path.endsWith("/")) continue;
    const existing = grouped.get(entry.path);
    if (existing === undefined) grouped.set(entry.path, [entry]);
    else existing.push(entry);
  }
  const result: SelectableCommitFile[] = [];
  for (const [path, entries] of grouped) {
    if (entries.some((entry) => entry.status === "conflicted")) continue;
    const first = entries[0]!;
    const oldPath = entries.find((entry) => entry.oldPath !== undefined)?.oldPath;
    result.push({
      path,
      status: first.status,
      staged: entries.some((entry) => entry.staged),
      unstaged: entries.some((entry) => entry.unstaged),
      ...(oldPath !== undefined ? { oldPath } : {}),
    });
  }
  return result;
}

/** Selected repository-relative paths, in Git status order. */
export function orderedSelectedCommitPaths(
  selected: ReadonlySet<string>,
  candidates: readonly SelectableCommitFile[],
): string[] {
  return candidates
    .filter((candidate) => selected.has(candidate.path))
    .map((candidate) => candidate.path);
}

/** Removes selected paths that are no longer selectable without adding new ones. */
export function pruneCommitFileSelection(
  selected: ReadonlySet<string>,
  candidates: readonly SelectableCommitFile[],
): ReadonlySet<string> {
  const available = new Set(candidates.map((candidate) => candidate.path));
  let changed = false;
  const next = new Set<string>();
  for (const path of selected) {
    if (available.has(path)) next.add(path);
    else changed = true;
  }
  return changed ? next : selected;
}

export function toggleCommitFileSelection(
  selected: ReadonlySet<string>,
  path: string,
  include: boolean,
): ReadonlySet<string> {
  if (selected.has(path) === include) return selected;
  const next = new Set(selected);
  if (include) next.add(path);
  else next.delete(path);
  return next;
}

export function setAllCommitFileSelection(
  selected: ReadonlySet<string>,
  candidates: readonly SelectableCommitFile[],
  include: boolean,
): ReadonlySet<string> {
  if (!include) return selected.size === 0 ? selected : new Set<string>();
  if (
    selected.size === candidates.length &&
    candidates.every((candidate) => selected.has(candidate.path))
  ) {
    return selected;
  }
  return new Set(candidates.map((candidate) => candidate.path));
}

/** Builds a resume request from the original request without carrying committed file selection. */
export function retryStackedActionRequest(
  request: GitStackedActionRequest,
  retry: StackedRetrySelection,
): GitStackedActionRequest {
  const { filePaths: _committedFilePaths, ...rest } = request;
  return {
    ...rest,
    featureBranch: false,
    stageAll: false,
    expectedBranch: retry.branch,
    resume: { step: retry.step, commit: retry.commit },
  };
}
