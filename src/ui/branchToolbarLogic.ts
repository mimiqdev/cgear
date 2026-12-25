import type { SelectItem } from "nsh/base";

import type { GitBranchInfo, GitBranchesSnapshot, GitRefKind } from "../contracts";

export const BRANCH_PAGE_LIMIT = 50;

export interface BranchListRequestOptions {
  readonly refKind: GitRefKind;
  readonly cursor: number;
  readonly limit: number;
  readonly query?: string;
}

export function branchRefKey(branch: Pick<GitBranchInfo, "name" | "isRemote">): string {
  return `${branch.isRemote === true ? "remote" : "local"}:${branch.name}`;
}

function normalizeBranchName(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function foldRefSearchText(value: string): string {
  return value.toLowerCase().replace(/ς/g, "σ");
}

/**
 * Mirrors the upstream ref search normalization: case folding, NFD decomposition
 * and final-sigma folding for non-ASCII ref names, without changing an ASCII
 * query's matching rules.
 */
export function createBranchSearchMatcher(query: string): (name: string) => boolean {
  const trimmed = query.trim();
  if (trimmed === "") return () => true;
  const literal = foldRefSearchText(trimmed);
  const decomposed = foldRefSearchText(trimmed.normalize("NFD"));
  const ascii = /^[\x00-\x7f]*$/;
  const asciiFolds = [...new Set([literal, decomposed])].filter((fold) => ascii.test(fold));
  return (name) => {
    if (ascii.test(name)) {
      if (asciiFolds.length === 0) return false;
      const lower = name.toLowerCase();
      return asciiFolds.some((fold) => lower.includes(fold));
    }
    return (
      foldRefSearchText(name).includes(literal) ||
      foldRefSearchText(name.normalize("NFD")).includes(decomposed)
    );
  };
}

export function filterBranchesForView(
  branches: readonly GitBranchInfo[],
  input: { readonly refKind: GitRefKind; readonly query: string },
): GitBranchInfo[] {
  const matches = createBranchSearchMatcher(input.query);
  return branches.filter((branch) => {
    const remote = branch.isRemote === true;
    if (input.refKind === "local" && remote) return false;
    if (input.refKind === "remote" && !remote) return false;
    return matches(branch.name);
  });
}

export function isCurrentLocalBranch(
  branch: Pick<GitBranchInfo, "name" | "isRemote" | "current">,
  currentBranch: string | null,
): boolean {
  if (branch.isRemote === true) return false;
  const current = normalizeBranchName(currentBranch);
  return branch.current === true || (current !== null && branch.name === current);
}

// Keep the server's mixed ordering, including default remotes ahead of ordinary locals.
export function sortBranchesForDisplay(
  branches: readonly GitBranchInfo[],
  currentBranch: string | null,
): GitBranchInfo[] {
  const ordered = [...branches];
  const index = ordered.findIndex((branch) => isCurrentLocalBranch(branch, currentBranch));
  if (index > 0) ordered.unshift(...ordered.splice(index, 1));
  return ordered;
}

export function snapshotCurrentBranchName(snapshot: GitBranchesSnapshot): string | null {
  const explicit = normalizeBranchName(snapshot.current);
  if (explicit !== null) return explicit;
  const marked = snapshot.branches.find(
    (branch) => branch.current === true && branch.isRemote !== true,
  );
  return marked !== undefined ? normalizeBranchName(marked.name) : null;
}

export function resolveCurrentBranchName(input: {
  readonly snapshot: GitBranchesSnapshot | null;
  readonly threadBranch: string | undefined;
}): string | null {
  // A successful detached-HEAD snapshot overrides historical thread metadata.
  return input.snapshot === null
    ? normalizeBranchName(input.threadBranch)
    : snapshotCurrentBranchName(input.snapshot);
}

export interface MergedBranchSnapshot extends GitBranchesSnapshot {
  readonly branches: GitBranchInfo[];
}

export function mergeBranchSnapshot(
  existing: GitBranchesSnapshot | null,
  incoming: GitBranchesSnapshot,
): MergedBranchSnapshot {
  if (existing === null) {
    return { ...incoming, branches: incoming.branches.slice() };
  }
  const seen = new Set(existing.branches.map(branchRefKey));
  const branches = existing.branches.slice();
  for (const branch of incoming.branches) {
    const key = branchRefKey(branch);
    if (seen.has(key)) continue;
    seen.add(key);
    branches.push(branch);
  }
  return { ...incoming, branches };
}

export function branchListQueryKey(refKind: GitRefKind, query: string): string {
  return JSON.stringify([refKind, query.trim()]);
}

/** Refresh reads local refs. Network updates belong to the separate remote refresh flow. */
export function buildBranchListRequestOptions(input: {
  readonly refKind: GitRefKind;
  readonly query: string;
  readonly cursor?: number;
  readonly limit?: number;
}): BranchListRequestOptions {
  const query = input.query.trim();
  const cursor =
    input.cursor !== undefined && Number.isFinite(input.cursor) && input.cursor >= 0
      ? Math.floor(input.cursor)
      : 0;
  const limit = input.limit ?? BRANCH_PAGE_LIMIT;
  return {
    refKind: input.refKind,
    cursor,
    limit,
    ...(query !== "" ? { query } : {}),
  };
}

export interface BranchRefBadge {
  readonly kind: "current" | "local" | "remote" | "default" | "worktree";
  readonly label: string;
  readonly tone: "accent" | "neutral" | "info";
}

export function branchRefBadge(
  branch: Pick<GitBranchInfo, "name" | "isRemote" | "current" | "remoteName" | "worktreePath" | "isDefault">,
  currentBranch: string | null,
): BranchRefBadge {
  if (isCurrentLocalBranch(branch, currentBranch)) {
    return { kind: "current", label: "current", tone: "accent" };
  }
  if (branch.isRemote === true) {
    const remoteName = normalizeBranchName(branch.remoteName);
    return {
      kind: "remote",
      label: remoteName !== null ? `${remoteName} · remote` : "remote",
      tone: "info",
    };
  }
  if (branch.worktreePath) return { kind: "worktree", label: "worktree", tone: "info" };
  if (branch.isDefault) return { kind: "default", label: "default", tone: "neutral" };
  return { kind: "local", label: "local", tone: "neutral" };
}

export function branchRefUpstreamLabel(
  branch: Pick<GitBranchInfo, "upstreamRef">,
): string | null {
  return normalizeBranchName(branch.upstreamRef);
}

export function branchRefAccessibilityLabel(
  branch: Pick<GitBranchInfo, "name" | "isRemote" | "current" | "remoteName" | "upstreamRef" | "headSha" | "isDefault" | "worktreePath">,
  currentBranch: string | null,
): string {
  const parts = [`Branch ${branch.name}`];
  if (isCurrentLocalBranch(branch, currentBranch)) {
    parts.push("current branch");
  } else if (branch.isRemote === true) {
    parts.push("remote branch");
  } else {
    parts.push("local branch");
  }
  const remoteName = normalizeBranchName(branch.remoteName);
  if (branch.isRemote === true && remoteName !== null) {
    parts.push(`remote ${remoteName}`);
  }
  if (branch.isDefault) parts.push("default branch");
  if (branch.worktreePath) parts.push(`checked out at ${branch.worktreePath}`);
  const upstream = branchRefUpstreamLabel(branch);
  if (upstream !== null) parts.push(`tracks ${upstream}`);
  const headSha = normalizeBranchName(branch.headSha);
  if (headSha !== null) parts.push(`head ${headSha}`);
  return parts.join(", ");
}

export function initialBranchHighlightIndex(
  branches: readonly GitBranchInfo[],
  currentBranch: string | null,
): number {
  if (branches.length === 0) return -1;
  const current = normalizeBranchName(currentBranch);
  if (current !== null) {
    const index = branches.findIndex(
      (branch) => branch.isRemote !== true && branch.name === current,
    );
    if (index !== -1) return index;
  }
  const marked = branches.findIndex((branch) => branch.current === true && branch.isRemote !== true);
  return marked !== -1 ? marked : 0;
}

export function resolveBranchHighlightIndex(input: {
  readonly requested: number | null;
  readonly branches: readonly GitBranchInfo[];
  readonly currentBranch: string | null;
}): number {
  const length = input.branches.length;
  if (length === 0) return -1;
  if (input.requested === null || !Number.isFinite(input.requested)) {
    return initialBranchHighlightIndex(input.branches, input.currentBranch);
  }
  return Math.max(0, Math.min(length - 1, Math.trunc(input.requested)));
}

export function moveBranchHighlightIndex(
  currentIndex: number,
  delta: number,
  count: number,
): number {
  if (count <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= count) {
    return delta >= 0 ? 0 : count - 1;
  }
  return ((currentIndex + delta) % count + count) % count;
}

export function canRequestBranchLoadMore(input: {
  readonly snapshot: GitBranchesSnapshot | null;
  readonly loadedKey: string | null;
  readonly currentKey: string;
  readonly loadError: string | null;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly busy: boolean;
}): boolean {
  return (
    input.loadError === null &&
    !input.loading &&
    !input.loadingMore &&
    !input.busy &&
    input.loadedKey === input.currentKey &&
    input.snapshot?.hasMore === true &&
    input.snapshot.nextCursor !== undefined
  );
}

export function shouldRestoreBranchTriggerFocus(
  reason: string | null | undefined,
): boolean {
  return reason !== "pressOutside" && reason !== "backdropPress" && reason !== "focus";
}

export function formatBranchLoadError(error: unknown): string {
  const detail =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const trimmed = detail.trim();
  return trimmed === "" ? "Failed to load branches." : `Failed to load branches: ${trimmed}`;
}

export function canSwitchThreadWorkspaceMode(input: {
  readonly thread: {
    readonly workspace?: { readonly mode?: string | null } | null;
    readonly itemCount?: number;
    readonly activeRunId?: string | null;
    readonly latestRunId?: string | null;
    readonly sideChat?: boolean;
  } | null;
  readonly detail: {
    readonly thread: { readonly id: string };
    readonly runs: readonly unknown[];
    readonly items: readonly unknown[];
  } | null;
  readonly activeThreadId: string | null;
}): boolean {
  const { thread, detail, activeThreadId } = input;
  if (thread === null || activeThreadId === null) return false;
  if (thread.sideChat === true) return false;
  if (thread.activeRunId != null || thread.latestRunId != null) return false;
  if ((thread.itemCount ?? 0) > 0) return false;
  if (
    detail !== null &&
    detail.thread.id === activeThreadId &&
    (detail.runs.length > 0 || detail.items.length > 0)
  ) {
    return false;
  }
  return true;
}

// --- Native NSH Combobox adapter ---

export const BRANCH_COMBOBOX_GROUP = "Branches";

export interface BranchComboboxMappedList {
  readonly items: SelectItem[];
  readonly byKey: Map<string, GitBranchInfo>;
}

export function buildBranchComboboxItems(
  branches: readonly GitBranchInfo[],
  group: string | null = BRANCH_COMBOBOX_GROUP,
): BranchComboboxMappedList {
  const items: SelectItem[] = [];
  const byKey = new Map<string, GitBranchInfo>();
  for (const branch of branches) {
    const key = branchRefKey(branch);
    if (byKey.has(key)) continue;
    byKey.set(key, branch);
    items.push({
      value: key,
      title: branch.name,
      ...(group !== null ? { group } : {}),
    });
  }
  return { items, byKey };
}

export function resolveSelectedBranchKeys(
  branches: readonly GitBranchInfo[],
  currentBranch: string | null,
): string[] {
  const match = branches.find((branch) => isCurrentLocalBranch(branch, currentBranch));
  return match !== undefined ? [branchRefKey(match)] : [];
}

export function resolveSelectedBaseBranchKeys(
  branches: readonly GitBranchInfo[],
  baseRef: string | null,
): string[] {
  const normalized = normalizeBranchName(baseRef);
  if (normalized === null) return [];
  if (normalized.startsWith("refs/remotes/")) {
    const shortName = normalized.slice("refs/remotes/".length);
    const match = branches.find(
      (branch) => branch.isRemote === true && branch.name === shortName,
    );
    return match !== undefined ? [branchRefKey(match)] : [];
  }
  if (normalized.startsWith("refs/heads/")) {
    const shortName = normalized.slice("refs/heads/".length);
    const match = branches.find(
      (branch) => branch.isRemote !== true && branch.name === shortName,
    );
    return match !== undefined ? [branchRefKey(match)] : [];
  }
  const match =
    branches.find((branch) => branch.isRemote !== true && branch.name === normalized) ??
    branches.find((branch) => branch.name === normalized);
  return match !== undefined ? [branchRefKey(match)] : [];
}

export function shouldKeepBranchComboboxOpenOnSelect(
  branch: Pick<GitBranchInfo, "name" | "isRemote" | "current">,
  currentBranch: string | null,
): boolean {
  return !isCurrentLocalBranch(branch, currentBranch);
}
