import { platform as nshPlatform } from "nsh";

import type { EnvironmentId, ProjectId, ThreadId, ThreadShell } from "../contracts";
import type { ConnectionState } from "../runtime";
import {
  buildGroupedThreadRows,
  buildSidebarProjectGroups,
  buildSidebarThreadRows,
  isPinnedThread,
  makeSidebarProjectEntry,
  projectIdentityKey,
  safeDomToken,
  sortSidebarProjectEntries,
  threadIdentityKey,
  type SidebarOrganizationPreferences,
  type SidebarProjectEntry,
  type SidebarProjectGroup,
  type SidebarThreadFilter,
} from "./sidebarOrganization";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/threadSelectionStore.ts (useThreadSelectionStore, getThreadKeysToDeselectAfterDelete)
// - apps/web/src/components/Sidebar.tsx (handleThreadClick, handleMultiSelectContextMenu)
// - apps/web/src/components/Sidebar.shiftGuard.ts (MOVED_ROW_PRESS_DELAY_MS, OWN_INPUT_WINDOW_MS)

export const MOVED_ROW_PRESS_DELAY_MS = 500;
export const OWN_INPUT_WINDOW_MS = 500;

export interface PressModifiersLike {
  readonly control?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
  readonly platform?: boolean;
}

export interface SidebarVisibleThreadEntry {
  readonly key: string;
  readonly domId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly projectId: ProjectId | null;
  readonly scopeKey: string;
  readonly thread: ThreadShell;
}

export interface ThreadSelectionState {
  readonly selectedKeys: ReadonlySet<string>;
  readonly anchorKey: string | null;
}

export const EMPTY_THREAD_SELECTION: ThreadSelectionState = {
  selectedKeys: new Set<string>(),
  anchorKey: null,
};

export type BulkThreadAction =
  | "settle"
  | "unsettle"
  | "pin"
  | "unpin"
  | "archive"
  | "unarchive"
  | "fork"
  | "delete"
  | "copyIds";

export interface BulkActionSummary {
  readonly total: number;
  readonly settleCount: number;
  readonly unsettleCount: number;
  readonly unpinnedCount: number;
  readonly pinnedCount: number;
  readonly archivableCount: number;
  readonly restorableCount: number;
  readonly snoozedCount: number;
  readonly snoozableCount: number;
  readonly forkableCount: number;
  readonly deletableCount: number;
  readonly environmentCount: number;
  readonly hasDuplicateRawIds: boolean;
}

export interface BulkOperationProgress {
  readonly action: BulkThreadAction;
  readonly label: string;
  readonly completed: number;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly cancelRequested: boolean;
}

export interface BulkOperationFailure {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly error: string;
}

export interface BulkOperationResult {
  readonly action: BulkThreadAction;
  readonly total: number;
  readonly succeededKeys: readonly string[];
  readonly failedItems: readonly BulkOperationFailure[];
  readonly skippedKeys: readonly string[];
  readonly cancelledKeys: readonly string[];
}

export interface BulkFeedbackBanner {
  readonly tone: "info" | "success" | "warning" | "error";
  readonly message: string;
}

export interface BulkCancelToken {
  readonly isCancelled: boolean;
  cancel(): void;
}

export function createBulkCancelToken(): BulkCancelToken {
  let cancelled = false;
  return {
    get isCancelled(): boolean {
      return cancelled;
    },
    cancel(): void {
      cancelled = true;
    },
  };
}

export function isMacPlatform(platformOverride?: string): boolean {
  if (platformOverride !== undefined) {
    return /mac|iphone|ipad|ipod/i.test(platformOverride);
  }
  const nativeOs =
    typeof nshPlatform === "object" && nshPlatform !== null ? nshPlatform.os : undefined;
  if (nativeOs === "macos") return true;
  // On Web, NSH reports `platform.os === "web"`; fall through to navigator so Mac browsers keep ⌘.
  if (typeof nativeOs === "string" && nativeOs.trim() !== "" && nativeOs !== "web") {
    return false;
  }
  const value = (globalThis as { navigator?: { platform?: string } }).navigator?.platform ?? "";
  return /mac|iphone|ipad|ipod/i.test(value);
}

/**
 * Mirrors upstream `const isModClick = isMac ? event.metaKey : event.ctrlKey`.
 */
export function isSelectionModPress(
  modifiers: PressModifiersLike | undefined,
  platform?: string,
): boolean {
  if (modifiers === undefined) return false;
  return isMacPlatform(platform) ? modifiers.platform === true : modifiers.control === true;
}

/**
 * Toggles a thread identity key in the selection set.
 * When `seedOpenThread` is true (Cmd/Ctrl+click), mirrors upstream
 * `threadSelectionStore.ts::toggleThread` by starting the selection with the
 * currently open visible thread too. Touch checkboxes pass `seedOpenThread: false`.
 */
export function toggleThreadSelection(
  state: ThreadSelectionState,
  threadKey: string,
  options?: {
    openThreadKey?: string | null;
    seedOpenThread?: boolean;
  },
): ThreadSelectionState {
  const openThreadKey = options?.openThreadKey ?? null;
  const seedOpenThread = options?.seedOpenThread ?? false;
  const next = new Set(state.selectedKeys);
  if (
    seedOpenThread &&
    next.size === 0 &&
    openThreadKey !== null &&
    openThreadKey !== threadKey
  ) {
    next.add(openThreadKey);
    next.add(threadKey);
  } else if (next.has(threadKey)) {
    next.delete(threadKey);
  } else {
    next.add(threadKey);
  }
  const keptAnchor = state.anchorKey === threadKey ? null : state.anchorKey;
  return {
    selectedKeys: next,
    anchorKey: next.has(threadKey) ? threadKey : keptAnchor,
  };
}

/**
 * Range-selects from the anchor key to `targetKey` strictly along
 * `orderedVisibleKeys` (already filtered, scoped, and excluding collapsed groups).
 * Never selects invisible keys even if an earlier anchor became hidden.
 */
export function rangeSelectThread(
  state: ThreadSelectionState,
  targetKey: string,
  orderedVisibleKeys: readonly string[],
  options?: {
    openThreadKey?: string | null;
    seedOpenThread?: boolean;
  },
): ThreadSelectionState {
  const targetIndex = orderedVisibleKeys.indexOf(targetKey);
  if (targetIndex === -1) return state;

  const openThreadKey = options?.openThreadKey ?? null;
  const seedOpenThread = options?.seedOpenThread ?? false;
  const rawAnchor =
    state.selectedKeys.size === 0
      ? seedOpenThread
        ? openThreadKey
        : null
      : state.anchorKey;

  if (rawAnchor === null) {
    const next = new Set(state.selectedKeys);
    next.add(targetKey);
    return { selectedKeys: next, anchorKey: targetKey };
  }

  const anchorIndex = orderedVisibleKeys.indexOf(rawAnchor);
  if (anchorIndex === -1) {
    const next = new Set(state.selectedKeys);
    next.add(targetKey);
    return { selectedKeys: next, anchorKey: targetKey };
  }

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const next = new Set(state.selectedKeys);
  for (let i = start; i <= end; i += 1) {
    const key = orderedVisibleKeys[i];
    if (key !== undefined) next.add(key);
  }
  return { selectedKeys: next, anchorKey: rawAnchor };
}

export function selectAllVisibleThreads(
  orderedVisibleKeys: readonly string[],
): ThreadSelectionState {
  if (orderedVisibleKeys.length === 0) return EMPTY_THREAD_SELECTION;
  return {
    selectedKeys: new Set(orderedVisibleKeys),
    anchorKey: orderedVisibleKeys[0] ?? null,
  };
}

export function removeFromSelection(
  state: ThreadSelectionState,
  keysToRemove: readonly string[],
): ThreadSelectionState {
  if (keysToRemove.length === 0 || state.selectedKeys.size === 0) return state;
  const toRemove = new Set(keysToRemove);
  let changed = false;
  const next = new Set<string>();
  for (const key of state.selectedKeys) {
    if (toRemove.has(key)) changed = true;
    else next.add(key);
  }
  const nextAnchor =
    state.anchorKey !== null && toRemove.has(state.anchorKey) ? null : state.anchorKey;
  if (!changed && nextAnchor === state.anchorKey) return state;
  return {
    selectedKeys: next,
    anchorKey: nextAnchor,
  };
}

/**
 * Mirrors upstream `getThreadKeysToDeselectAfterDelete`.
 */
export function getThreadKeysToDeselectAfterDelete(
  selectedThreadKeys: readonly string[],
  deletedThreadKeys: ReadonlySet<string>,
  hasThread: (threadKey: string) => boolean,
): string[] {
  return selectedThreadKeys.filter((key) => deletedThreadKeys.has(key) || !hasThread(key));
}

/**
 * Intersects selection and anchor with currently visible thread keys so
 * collapsed, filtered, out-of-scope, or deleted threads can never remain
 * silently targeted by bulk actions or range selection.
 */
export function reconcileSelectionWithVisible(
  state: ThreadSelectionState,
  visibleKeys: ReadonlySet<string>,
): {
  readonly state: ThreadSelectionState;
  readonly removedKeys: readonly string[];
  readonly anchorCleared: boolean;
} {
  if (state.selectedKeys.size === 0 && state.anchorKey === null) {
    return { state, removedKeys: [], anchorCleared: false };
  }
  const removedKeys: string[] = [];
  const nextSelected = new Set<string>();
  for (const key of state.selectedKeys) {
    if (visibleKeys.has(key)) {
      nextSelected.add(key);
    } else {
      removedKeys.push(key);
    }
  }
  const anchorCleared = state.anchorKey !== null && !visibleKeys.has(state.anchorKey);
  if (removedKeys.length === 0 && !anchorCleared) {
    return { state, removedKeys, anchorCleared: false };
  }
  return {
    state: {
      selectedKeys: nextSelected,
      anchorKey: anchorCleared ? null : state.anchorKey,
    },
    removedKeys,
    anchorCleared,
  };
}

/**
 * Resolves visible targets in exact display order and reports any selected
 * keys that are missing or hidden.
 */
export function resolveVisibleBulkTargets(
  selectedKeys: ReadonlySet<string>,
  orderedVisibleEntries: readonly SidebarVisibleThreadEntry[],
): {
  readonly targets: SidebarVisibleThreadEntry[];
  readonly skippedKeys: string[];
} {
  if (selectedKeys.size === 0) return { targets: [], skippedKeys: [] };
  const targets: SidebarVisibleThreadEntry[] = [];
  const matched = new Set<string>();
  for (const entry of orderedVisibleEntries) {
    if (selectedKeys.has(entry.key)) {
      targets.push(entry);
      matched.add(entry.key);
    }
  }
  const skippedKeys: string[] = [];
  for (const key of selectedKeys) {
    if (!matched.has(key)) skippedKeys.push(key);
  }
  return { targets, skippedKeys };
}

export function filterTargetsForBulkAction(
  action: BulkThreadAction,
  targets: readonly SidebarVisibleThreadEntry[],
): SidebarVisibleThreadEntry[] {
  switch (action) {
    case "settle":
    case "unsettle":
      return targets.filter(({ thread }) => thread.archivedAt === null &&
        (thread.settledOverride === "settled") === (action === "unsettle"));
    case "pin":
      return targets.filter((entry) => !isPinnedThread(entry.thread));
    case "unpin":
      return targets.filter((entry) => isPinnedThread(entry.thread));
    case "archive":
      return targets.filter((entry) => entry.thread.archivedAt === null);
    case "unarchive":
      return targets.filter((entry) => entry.thread.archivedAt !== null);
    case "fork":
    case "delete":
    case "copyIds":
      return [...targets];
  }
}

export function summarizeBulkSelection(
  targets: readonly SidebarVisibleThreadEntry[],
  snoozedKeys?: ReadonlySet<string>,
): BulkActionSummary {
  let unpinnedCount = 0;
  let pinnedCount = 0;
  let archivableCount = 0;
  let restorableCount = 0;
  let snoozedCount = 0;
  let snoozableCount = 0;
  const envs = new Set<EnvironmentId>();
  const rawIds = new Set<ThreadId>();
  let hasDuplicateRawIds = false;

  for (const entry of targets) {
    if (isPinnedThread(entry.thread)) pinnedCount += 1;
    else unpinnedCount += 1;
    if (entry.thread.archivedAt === null) archivableCount += 1;
    else restorableCount += 1;
    if (snoozedKeys?.has(entry.key) === true) snoozedCount += 1;
    if (
      entry.thread.archivedAt === null &&
      entry.thread.lineage.relationshipToParent !== "subagent" &&
      entry.thread.status !== "waiting_approval"
    ) {
      snoozableCount += 1;
    }
    envs.add(entry.environmentId);
    if (rawIds.has(entry.thread.id)) hasDuplicateRawIds = true;
    else rawIds.add(entry.thread.id);
  }

  return {
    total: targets.length,
    settleCount: filterTargetsForBulkAction("settle", targets).length,
    unsettleCount: filterTargetsForBulkAction("unsettle", targets).length,
    unpinnedCount,
    pinnedCount,
    archivableCount,
    restorableCount,
    snoozedCount,
    snoozableCount,
    forkableCount: targets.length,
    deletableCount: targets.length,
    environmentCount: envs.size,
    hasDuplicateRawIds,
  };
}

/**
 * Formats selected thread IDs for clipboard copy. Uses `${environmentId}:${threadId}`
 * when duplicate raw IDs exist across environments so pasted output stays unambiguous.
 */
export function formatThreadIdsForClipboard(
  targets: readonly SidebarVisibleThreadEntry[],
): string {
  const { hasDuplicateRawIds } = summarizeBulkSelection(targets);
  return targets
    .map((entry) =>
      hasDuplicateRawIds ? `${entry.environmentId}:${entry.thread.id}` : entry.thread.id,
    )
    .join("\n");
}

function actionVerbs(action: BulkThreadAction): {
  readonly active: string;
  readonly past: string;
  readonly infinitive: string;
} {
  switch (action) {
    case "settle":
      return { active: "Settling", past: "Settled", infinitive: "settle" };
    case "unsettle":
      return { active: "Un-settling", past: "Un-settled", infinitive: "un-settle" };
    case "pin":
      return { active: "Pinning", past: "Pinned", infinitive: "pin" };
    case "unpin":
      return { active: "Unpinning", past: "Unpinned", infinitive: "unpin" };
    case "archive":
      return { active: "Archiving", past: "Archived", infinitive: "archive" };
    case "unarchive":
      return { active: "Restoring", past: "Restored", infinitive: "restore" };
    case "fork":
      return { active: "Forking", past: "Forked", infinitive: "fork" };
    case "delete":
      return { active: "Deleting", past: "Deleted", infinitive: "delete" };
    case "copyIds":
      return { active: "Copying", past: "Copied", infinitive: "copy" };
  }
}

function threadNoun(count: number): string {
  return count === 1 ? "thread" : "threads";
}

export function formatHiddenDeselectedNotice(removedCount: number): string {
  return `Deselected ${removedCount} ${threadNoun(removedCount)} hidden by the current filter or collapsed project.`;
}

export function formatBulkOperationFeedback(result: BulkOperationResult): BulkFeedbackBanner {
  const verbs = actionVerbs(result.action);
  const succeeded = result.succeededKeys.length;
  const failed = result.failedItems.length;
  const skipped = result.skippedKeys.length;
  const cancelled = result.cancelledKeys.length;

  const failureSnippet =
    failed > 0
      ? result.failedItems
          .slice(0, 2)
          .map((item) => `${item.title}: ${item.error}`)
          .join("; ") + (failed > 2 ? ` (+${failed - 2} more)` : "")
      : "";

  if (result.total === 0 && skipped === 0) {
    return { tone: "info", message: `No visible threads to ${verbs.infinitive}.` };
  }

  if (result.total === 0 && skipped > 0) {
    return {
      tone: "warning",
      message: `Skipped ${skipped} hidden or missing ${threadNoun(skipped)}. No threads were modified.`,
    };
  }

  const parts: string[] = [];
  if (cancelled > 0) {
    parts.push(
      `Cancelled ${verbs.infinitive}: ${succeeded} succeeded, ${cancelled} remaining${
        failed > 0 ? `, ${failed} failed` : ""
      }${skipped > 0 ? `, ${skipped} skipped` : ""}.`,
    );
    if (failureSnippet !== "") parts.push(failureSnippet);
    return { tone: failed > 0 ? "error" : "warning", message: parts.join(" ") };
  }

  if (failed > 0 && succeeded === 0) {
    parts.push(
      `Failed to ${verbs.infinitive} ${failed} ${threadNoun(failed)}${
        skipped > 0 ? ` (${skipped} skipped)` : ""
      }: ${failureSnippet}`,
    );
    return { tone: "error", message: parts.join(" ") };
  }

  if (failed > 0) {
    parts.push(
      `${verbs.past} ${succeeded} of ${result.total} ${threadNoun(result.total)}; ${failed} failed${
        skipped > 0 ? `, ${skipped} skipped` : ""
      }: ${failureSnippet}`,
    );
    return { tone: "warning", message: parts.join(" ") };
  }

  if (skipped > 0) {
    return {
      tone: "warning",
      message: `${verbs.past} ${succeeded} ${threadNoun(succeeded)}; skipped ${skipped} hidden or missing ${threadNoun(skipped)}.`,
    };
  }

  return {
    tone: "success",
    message: `${verbs.past} ${succeeded} ${threadNoun(succeeded)}.`,
  };
}

export interface ExecuteBulkThreadActionOptions {
  readonly action: BulkThreadAction;
  readonly candidateKeys: readonly string[];
  readonly getVisibleByKey: () => ReadonlyMap<string, SidebarVisibleThreadEntry>;
  readonly executeOne: (entry: SidebarVisibleThreadEntry) => Promise<void>;
  readonly cancelToken: BulkCancelToken;
  readonly onProgress?: (progress: BulkOperationProgress) => void;
  readonly describeError?: (error: unknown) => string;
}

/**
 * Sequentially executes a bulk thread action against strictly visible targets.
 * Re-validates each item against `getVisibleByKey()` right before dispatch so
 * collapsing a project, changing a filter, or deleting a thread mid-batch
 * skips that target instead of mutating an invisible item.
 */
export async function executeBulkThreadAction(
  options: ExecuteBulkThreadActionOptions,
): Promise<BulkOperationResult> {
  const {
    action,
    candidateKeys,
    getVisibleByKey,
    executeOne,
    cancelToken,
    onProgress,
    describeError = (error) => (error instanceof Error ? error.message : String(error)),
  } = options;
  const verbs = actionVerbs(action);

  const uniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of candidateKeys) {
    if (!seen.has(key)) {
      seen.add(key);
      uniqueKeys.push(key);
    }
  }

  const initialMap = getVisibleByKey();
  const initialTargets: SidebarVisibleThreadEntry[] = [];
  const skippedKeys: string[] = [];
  for (const key of uniqueKeys) {
    const entry = initialMap.get(key);
    if (entry === undefined) skippedKeys.push(key);
    else initialTargets.push(entry);
  }

  const actionableTargets = filterTargetsForBulkAction(action, initialTargets);
  const total = actionableTargets.length;
  const succeededKeys: string[] = [];
  const failedItems: BulkOperationFailure[] = [];
  const cancelledKeys: string[] = [];

  const emitProgress = (completed: number) => {
    onProgress?.({
      action,
      label: `${verbs.active} ${completed}/${total}`,
      completed,
      total,
      succeeded: succeededKeys.length,
      failed: failedItems.length,
      skipped: skippedKeys.length,
      cancelled: cancelledKeys.length,
      cancelRequested: cancelToken.isCancelled,
    });
  };

  emitProgress(0);

  for (let i = 0; i < actionableTargets.length; i += 1) {
    const snapshotEntry = actionableTargets[i]!;
    if (cancelToken.isCancelled) {
      for (let j = i; j < actionableTargets.length; j += 1) {
        cancelledKeys.push(actionableTargets[j]!.key);
      }
      emitProgress(i);
      break;
    }

    const liveEntry = getVisibleByKey().get(snapshotEntry.key);
    if (liveEntry === undefined || filterTargetsForBulkAction(action, [liveEntry]).length === 0) {
      skippedKeys.push(snapshotEntry.key);
      emitProgress(i + 1);
      continue;
    }

    try {
      await executeOne(liveEntry);
      succeededKeys.push(liveEntry.key);
    } catch (error) {
      failedItems.push({
        key: liveEntry.key,
        environmentId: liveEntry.environmentId,
        environmentName: liveEntry.environmentName,
        threadId: liveEntry.thread.id,
        title: liveEntry.thread.title,
        error: describeError(error),
      });
    }
    emitProgress(i + 1);
  }

  return {
    action,
    total,
    succeededKeys,
    failedItems,
    skippedKeys,
    cancelledKeys,
  };
}

export interface RowMoveGuard {
  recordUserInput(): void;
  updateOrder(orderedKeys: readonly string[]): void;
  shouldIgnorePress(key: string): boolean;
  reset(): void;
}

/**
 * Mirrors upstream `Sidebar.shiftGuard.ts`: ignores presses on rows whose list
 * position just shifted without recent user input, so a background reorder
 * cannot hand an incoming click to the wrong thread row.
 */
export function createRowMoveGuard(options?: {
  now?: () => number;
  movedDelayMs?: number;
  ownInputWindowMs?: number;
}): RowMoveGuard {
  const now = options?.now ?? (() => Date.now());
  const movedDelayMs = options?.movedDelayMs ?? MOVED_ROW_PRESS_DELAY_MS;
  const ownInputWindowMs = options?.ownInputWindowMs ?? OWN_INPUT_WINDOW_MS;

  let previousIndices = new Map<string, number>();
  const movedAt = new Map<string, number>();
  let lastInputAt = Number.NEGATIVE_INFINITY;

  return {
    recordUserInput(): void {
      lastInputAt = now();
    },
    updateOrder(orderedKeys: readonly string[]): void {
      const currentTime = now();
      const nextIndices = new Map<string, number>();
      for (let i = 0; i < orderedKeys.length; i += 1) {
        const key = orderedKeys[i];
        if (key !== undefined && !nextIndices.has(key)) nextIndices.set(key, i);
      }
      const ownMove =
        previousIndices.size === 0 || currentTime - lastInputAt < ownInputWindowMs;
      for (const [key, nextIndex] of nextIndices) {
        const prevIndex = previousIndices.get(key);
        if (prevIndex === undefined || prevIndex === nextIndex) continue;
        if (ownMove) movedAt.delete(key);
        else movedAt.set(key, currentTime);
      }
      for (const key of Array.from(movedAt.keys())) {
        if (!nextIndices.has(key)) movedAt.delete(key);
      }
      previousIndices = nextIndices;
    },
    shouldIgnorePress(key: string): boolean {
      const markedAt = movedAt.get(key);
      if (markedAt === undefined) return false;
      const elapsed = now() - markedAt;
      if (elapsed >= movedDelayMs) {
        movedAt.delete(key);
        return false;
      }
      return elapsed >= 0;
    },
    reset(): void {
      previousIndices.clear();
      movedAt.clear();
      lastInputAt = Number.NEGATIVE_INFINITY;
    },
  };
}

export interface BuildOrderedVisibleThreadEntriesInput {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
    readonly connectionState: ConnectionState;
    readonly projects: readonly SidebarProjectEntry["project"][];
  }>;
  readonly threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>;
  readonly orgPrefs: SidebarOrganizationPreferences;
  readonly searchQuery: string;
  readonly threadFilter: SidebarThreadFilter;
  readonly scopedProject: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly collapsedProjects: Readonly<Record<string, boolean>>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly groupedProjects?: readonly SidebarProjectGroup[];
  readonly snoozedKeys?: ReadonlySet<string>;
  readonly collapsedThreadKeys?: ReadonlySet<string>;
}

function appendStandaloneVisibleEntries(
  result: SidebarVisibleThreadEntry[],
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
  }>,
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
  searchQuery: string,
  threadFilter: SidebarThreadFilter,
  snoozedKeys: ReadonlySet<string> | undefined,
  collapsedThreadKeys: ReadonlySet<string> | undefined,
): void {
  for (const env of environments) {
    const standaloneThreads = (threadsByEnv.get(env.environmentId) ?? []).filter(
      (thread) => thread.projectId === null,
    );
    if (standaloneThreads.length === 0) continue;
    const isSnoozedInEnv =
      snoozedKeys !== undefined
        ? (thread: ThreadShell) => snoozedKeys.has(threadIdentityKey(env.environmentId, thread.id))
        : undefined;
    const isCollapsedInEnv =
      collapsedThreadKeys !== undefined
        ? (thread: ThreadShell) =>
            collapsedThreadKeys.has(threadIdentityKey(env.environmentId, thread.id))
        : undefined;
    const rows = buildSidebarThreadRows(
      standaloneThreads,
      searchQuery,
      threadFilter,
      "",
      isSnoozedInEnv,
      isCollapsedInEnv,
    );
    const scopeKey = `standalone:${env.environmentId}`;
    for (const row of rows) {
      const key = threadIdentityKey(env.environmentId, row.thread.id);
      result.push({
        key,
        domId: safeDomToken(key),
        environmentId: env.environmentId,
        environmentName: env.environmentName,
        projectId: null,
        scopeKey,
        thread: row.thread,
      });
    }
  }
}

/**
 * Computes the exact list of currently rendered, visible (uncollapsed,
 * filter-matched, search-matched, in-scope) thread rows in sidebar order.
 * Shared by Sidebar rendering, range selection, select-all, and bulk execution.
 */
export function buildOrderedVisibleThreadEntries(
  input: BuildOrderedVisibleThreadEntriesInput,
): SidebarVisibleThreadEntry[] {
  const {
    environments,
    threadsByEnv,
    orgPrefs,
    searchQuery,
    threadFilter,
    scopedProject,
    collapsedProjects,
    activeEnvironmentId,
    snoozedKeys,
    collapsedThreadKeys,
  } = input;
  const trimmedQuery = searchQuery.trim();
  const searching = trimmedQuery !== "";
  const result: SidebarVisibleThreadEntry[] = [];

  if (orgPrefs.projectGroupingMode === "separate") {
    for (const env of environments) {
      if (scopedProject !== null && scopedProject.environmentId !== env.environmentId) {
        continue;
      }
      const envThreads = threadsByEnv.get(env.environmentId) ?? [];
      const isSnoozedInEnv =
        snoozedKeys !== undefined
          ? (thread: ThreadShell) => snoozedKeys.has(threadIdentityKey(env.environmentId, thread.id))
          : undefined;
      const baseProjects =
        scopedProject !== null
          ? env.projects.filter((project) => project.id === scopedProject.projectId)
          : env.projects;
      const filteredProjects = !searching
        ? baseProjects
        : baseProjects.filter(
            (project) =>
              buildSidebarThreadRows(
                envThreads.filter((thread) => thread.projectId === project.id),
                searchQuery,
                threadFilter,
                project.title,
                isSnoozedInEnv,
              ).length > 0,
          );
      const wrapped = filteredProjects.map((project) =>
        makeSidebarProjectEntry(
          env.environmentId,
          env.environmentName,
          env.connectionState,
          project,
        ),
      );
      const sortedProjects = sortSidebarProjectEntries(
        wrapped,
        threadsByEnv,
        orgPrefs.projectSortOrder,
        orgPrefs.manualProjectOrder,
      );

      for (const projectEntry of sortedProjects) {
        const project = projectEntry.project;
        const isCollapsed =
          !searching && collapsedProjects[`${env.environmentId}:${project.id}`] === true;
        if (isCollapsed) continue;
        const rows = buildSidebarThreadRows(
          envThreads.filter((thread) => thread.projectId === project.id),
          searchQuery,
          threadFilter,
          project.title,
          isSnoozedInEnv,
          collapsedThreadKeys !== undefined
            ? (thread) => collapsedThreadKeys.has(threadIdentityKey(env.environmentId, thread.id))
            : undefined,
        );
        const scopeKey = projectIdentityKey(env.environmentId, project.id);
        for (const row of rows) {
          const key = threadIdentityKey(env.environmentId, row.thread.id);
          result.push({
            key,
            domId: safeDomToken(key),
            environmentId: env.environmentId,
            environmentName: env.environmentName,
            projectId: project.id,
            scopeKey,
            thread: row.thread,
          });
        }
      }

      if (scopedProject === null) {
        appendStandaloneVisibleEntries(
          result,
          [env],
          threadsByEnv,
          searchQuery,
          threadFilter,
          snoozedKeys,
          collapsedThreadKeys,
        );
      }
    }
    return result;
  }

  const allEntries: SidebarProjectEntry[] = [];
  for (const env of environments) {
    for (const project of env.projects) {
      allEntries.push(
        makeSidebarProjectEntry(
          env.environmentId,
          env.environmentName,
          env.connectionState,
          project,
        ),
      );
    }
  }
  const groups =
    input.groupedProjects ??
    buildSidebarProjectGroups({
      entries: allEntries,
      threadsByEnv,
      preferences: orgPrefs,
      activeEnvironmentId,
    });

  for (const group of groups) {
    if (
      scopedProject !== null &&
      !group.members.some(
        (member) =>
          member.environmentId === scopedProject.environmentId &&
          member.project.id === scopedProject.projectId,
      )
    ) {
      continue;
    }
    const isCollapsed = !searching && orgPrefs.collapsedGroups[group.groupKey] === true;
    if (isCollapsed) continue;
    const rows = buildGroupedThreadRows(
      group.members,
      threadsByEnv,
      searchQuery,
      threadFilter,
      group.displayName,
      snoozedKeys,
      collapsedThreadKeys,
    );
    if (searching && rows.length === 0) continue;
    for (const row of rows) {
      result.push({
        key: row.threadKey,
        domId: safeDomToken(row.threadKey),
        environmentId: row.environmentId,
        environmentName: row.environmentName,
        projectId: row.thread.projectId,
        scopeKey: group.groupKey,
        thread: row.thread,
      });
    }
  }

  if (scopedProject === null) {
    appendStandaloneVisibleEntries(
      result,
      environments,
      threadsByEnv,
      searchQuery,
      threadFilter,
      snoozedKeys,
      collapsedThreadKeys,
    );
  }

  return result;
}
