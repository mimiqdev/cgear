import type { EnvironmentId, ProjectId, ProjectShell, ThreadShell } from "../contracts";
import {
  activeThreadAnchorTimestampMs,
  compareDescTimestamps,
  parseSortableTimestamp,
} from "./logic";
import {
  isPinnedThread,
  matchesThreadFilter,
  projectIdentityKey,
  safeDomToken,
  threadIdentityKey,
  type SidebarThreadFilter,
  type WebStorageLike,
} from "./sidebarOrganization";

// Upstream reference: /tmp/t3code@ac5b1a90 (earlier baseline @739704f1)
// - packages/client-runtime/src/state/threadList.ts (resolveThreadListSection, filterVisibleThreadListThreads)
// - packages/client-runtime/src/state/threadSort.ts (activeThreadAnchorTimestampMs, sortSettledThreads)
// - packages/client-runtime/src/state/threadInbox.ts (stable order while working)
// - packages/client-runtime/src/state/threadShell.ts (isShownUnderParent)
// - apps/web/src/components/Sidebar.tsx (useSidebarThreads, SETTLED_SHELF_EXPANDED_KEY, settledVisibleCount)

export const SETTLED_SHELF_PAGE_SIZE = 20;
export const SETTLED_SHELF_EXPANDED_STORAGE_KEY = "cgear.ui.sidebar.settledExpanded";

export type SidebarLifecycleSection = "pinned" | "active" | "snoozed" | "settled" | "archived";

export interface SidebarThreadSectionEnvironment {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly projects: readonly ProjectShell[];
  readonly threads: readonly ThreadShell[];
}

export interface UnifiedThreadEntry {
  readonly key: string;
  readonly domId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string;
  readonly scopeKey: string;
  readonly thread: ThreadShell;
  readonly section: SidebarLifecycleSection;
  readonly isSubagentChild: boolean;
  readonly runningSubagentCount: number;
}

export interface PartitionSidebarThreadSectionsInput {
  readonly environments: readonly SidebarThreadSectionEnvironment[];
  readonly snoozedKeys?: ReadonlySet<string>;
  readonly snoozeEntries?: Readonly<Record<string, { readonly snoozedUntil: string }>>;
  readonly scopedProjectKey?: string | null;
  readonly searchQuery?: string;
  readonly threadFilter?: SidebarThreadFilter;
  readonly activeThreadKey?: string | null;
  readonly settledVisibleCount?: number;
  readonly archivedTopicChildKeys?: ReadonlySet<string>;
}

export interface SidebarThreadSectionPartition {
  readonly pinned: UnifiedThreadEntry[];
  readonly active: UnifiedThreadEntry[];
  readonly snoozed: UnifiedThreadEntry[];
  readonly settled: UnifiedThreadEntry[];
  readonly visibleSettled: UnifiedThreadEntry[];
  readonly remainingSettledCount: number;
  readonly archived: UnifiedThreadEntry[];
  readonly filtered: UnifiedThreadEntry[];
}

function defaultWebStorage(): WebStorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: unknown }).localStorage;
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      typeof (candidate as WebStorageLike).getItem === "function" &&
      typeof (candidate as WebStorageLike).setItem === "function"
    ) {
      return candidate as WebStorageLike;
    }
  } catch {
    // Storage access can throw in restricted browser contexts.
  }
  return null;
}

export function loadSettledShelfExpanded(storage?: WebStorageLike | null): boolean {
  const target = storage === undefined ? defaultWebStorage() : storage;
  if (target === null) return false;
  try {
    return target.getItem(SETTLED_SHELF_EXPANDED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveSettledShelfExpanded(
  expanded: boolean,
  storage?: WebStorageLike | null,
): boolean {
  const target = storage === undefined ? defaultWebStorage() : storage;
  if (target === null) return false;
  try {
    target.setItem(SETTLED_SHELF_EXPANDED_STORAGE_KEY, expanded ? "true" : "false");
    return true;
  } catch {
    return false;
  }
}

/**
 * Matches T3's `isShownUnderParent`: delegated subagent child threads stay
 * nested under their parent instead of cluttering the top-level unified list.
 * Fork threads (`relationshipToParent === "fork"`) remain top-level.
 */
export function isSubagentChildThread(thread: ThreadShell): boolean {
  return (
    thread.lineage.parentThreadId !== null &&
    thread.lineage.relationshipToParent === "subagent"
  );
}

function matchesSearchQuery(
  thread: ThreadShell,
  projectTitle: string,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery === "") return true;
  if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
  if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
  if ((thread.workspace?.branch ?? "").toLowerCase().includes(normalizedQuery)) return true;
  if (projectTitle.toLowerCase().includes(normalizedQuery)) return true;
  return false;
}

function resolveLifecycleSection(
  thread: ThreadShell,
  isSnoozed: boolean,
): SidebarLifecycleSection {
  if (thread.archivedAt !== null) return "archived";
  if (isSnoozed) return "snoozed";
  if (thread.settledOverride === "settled") return "settled";
  if (isPinnedThread(thread)) return "pinned";
  return "active";
}

function compareByAnchor(a: UnifiedThreadEntry, b: UnifiedThreadEntry): number {
  const anchorCmp = compareDescTimestamps(
    activeThreadAnchorTimestampMs(a.thread),
    activeThreadAnchorTimestampMs(b.thread),
  );
  if (anchorCmp !== 0) return anchorCmp;
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.thread.createdAt),
    parseSortableTimestamp(b.thread.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareSettled(a: UnifiedThreadEntry, b: UnifiedThreadEntry): number {
  const settledCmp = compareDescTimestamps(
    parseSortableTimestamp(a.thread.settledAt) ?? parseSortableTimestamp(a.thread.createdAt),
    parseSortableTimestamp(b.thread.settledAt) ?? parseSortableTimestamp(b.thread.createdAt),
  );
  if (settledCmp !== 0) return settledCmp;
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.thread.createdAt),
    parseSortableTimestamp(b.thread.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareArchived(a: UnifiedThreadEntry, b: UnifiedThreadEntry): number {
  const archivedCmp = compareDescTimestamps(
    parseSortableTimestamp(a.thread.archivedAt) ?? parseSortableTimestamp(a.thread.createdAt),
    parseSortableTimestamp(b.thread.archivedAt) ?? parseSortableTimestamp(b.thread.createdAt),
  );
  if (archivedCmp !== 0) return archivedCmp;
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.thread.createdAt),
    parseSortableTimestamp(b.thread.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareSnoozed(
  a: UnifiedThreadEntry,
  b: UnifiedThreadEntry,
  snoozeEntries?: Readonly<Record<string, { readonly snoozedUntil: string }>>,
): number {
  const aWake = Date.parse(
    a.thread.snoozedUntil ?? snoozeEntries?.[a.key]?.snoozedUntil ?? "",
  );
  const bWake = Date.parse(
    b.thread.snoozedUntil ?? snoozeEntries?.[b.key]?.snoozedUntil ?? "",
  );
  const aValid = Number.isFinite(aWake) ? aWake : Number.POSITIVE_INFINITY;
  const bValid = Number.isFinite(bWake) ? bWake : Number.POSITIVE_INFINITY;
  if (aValid !== bValid) return aValid - bValid;
  const titleCmp = a.thread.title.localeCompare(b.thread.title);
  if (titleCmp !== 0) return titleCmp;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function resolveSettledLimit(rawLimit: number | undefined): number {
  if (rawLimit === undefined || !Number.isFinite(rawLimit)) {
    return SETTLED_SHELF_PAGE_SIZE;
  }
  return Math.max(0, Math.floor(rawLimit));
}

/**
 * Partitions threads across environments (or within `scopedProjectKey`) into
 * T3 Code's unified lifecycle sections: `pinned`, `active`, `snoozed`,
 * `settled` (with pagination), and `archived`.
 */
export function partitionSidebarThreadSections(
  input: PartitionSidebarThreadSectionsInput,
): SidebarThreadSectionPartition {
  const {
    environments,
    snoozedKeys,
    snoozeEntries,
    scopedProjectKey = null,
    searchQuery = "",
    threadFilter = "all",
    activeThreadKey = null,
    settledVisibleCount,
    archivedTopicChildKeys,
  } = input;

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedQuery !== "";

  const pinned: UnifiedThreadEntry[] = [];
  const active: UnifiedThreadEntry[] = [];
  const snoozed: UnifiedThreadEntry[] = [];
  const settled: UnifiedThreadEntry[] = [];
  const archived: UnifiedThreadEntry[] = [];
  const filtered: UnifiedThreadEntry[] = [];

  for (const env of environments) {
    const projectTitles = new Map<ProjectId, string>();
    for (const project of env.projects) {
      projectTitles.set(project.id, project.title);
    }

    const runningSubagentsByParent = new Map<string, number>();
    for (const thread of env.threads) {
      if (
        thread.archivedAt === null &&
        thread.status === "running" &&
        isSubagentChildThread(thread) &&
        thread.lineage.parentThreadId !== null
      ) {
        const parentKey = threadIdentityKey(env.environmentId, thread.lineage.parentThreadId);
        runningSubagentsByParent.set(parentKey, (runningSubagentsByParent.get(parentKey) ?? 0) + 1);
      }
    }

    for (const thread of env.threads) {
      const scopeKey =
        thread.projectId !== null
          ? projectIdentityKey(env.environmentId, thread.projectId)
          : `topic-thread:${env.environmentId}:${thread.id}`;
      if (scopedProjectKey !== null && scopeKey !== scopedProjectKey) continue;

      const key = threadIdentityKey(env.environmentId, thread.id);
      const projectTitle =
        thread.projectId !== null ? (projectTitles.get(thread.projectId) ?? "") : "";
      const isSubagentChild = isSubagentChildThread(thread);
      const isCurrentlyActive = activeThreadKey !== null && key === activeThreadKey;
      const matchesQuery = matchesSearchQuery(thread, projectTitle, normalizedQuery);

      const isArchivedTopicChild =
        thread.archivedAt !== null && (archivedTopicChildKeys?.has(key) ?? false);
      if (isSubagentChild && !isArchivedTopicChild) {
        if (!isCurrentlyActive && !(isSearching && matchesQuery)) continue;
      } else if (isSearching && !matchesQuery) {
        continue;
      }

      const isSnoozed = snoozedKeys?.has(key) ?? false;
      const section = resolveLifecycleSection(thread, isSnoozed);
      const entry: UnifiedThreadEntry = {
        key,
        domId: safeDomToken(key),
        environmentId: env.environmentId,
        environmentName: env.environmentName,
        projectId: thread.projectId,
        projectTitle,
        scopeKey,
        thread,
        section,
        isSubagentChild,
        runningSubagentCount: runningSubagentsByParent.get(key) ?? 0,
      };

      switch (section) {
        case "pinned":
          pinned.push(entry);
          break;
        case "active":
          active.push(entry);
          break;
        case "snoozed":
          snoozed.push(entry);
          break;
        case "settled":
          settled.push(entry);
          break;
        case "archived":
          archived.push(entry);
          break;
      }

      if (threadFilter !== "all" && matchesThreadFilter(thread, threadFilter, isSnoozed)) {
        filtered.push(entry);
      }
    }
  }

  pinned.sort(compareByAnchor);
  active.sort(compareByAnchor);
  snoozed.sort((a, b) => compareSnoozed(a, b, snoozeEntries));
  settled.sort(compareSettled);
  archived.sort(compareArchived);

  if (threadFilter === "snoozed") {
    filtered.sort((a, b) => compareSnoozed(a, b, snoozeEntries));
  } else if (threadFilter === "settled") {
    filtered.sort(compareSettled);
  } else if (threadFilter === "archived") {
    filtered.sort(compareArchived);
  } else if (threadFilter !== "all") {
    filtered.sort(compareByAnchor);
  }

  const limit = resolveSettledLimit(settledVisibleCount);
  const visibleSettled = settled.slice(0, limit);
  const remainingSettledCount = Math.max(0, settled.length - visibleSettled.length);

  return {
    pinned,
    active,
    snoozed,
    settled,
    visibleSettled,
    remainingSettledCount,
    archived,
    filtered: threadFilter === "all" ? [...pinned, ...active] : filtered,
  };
}

/**
 * Returns the currently visible unified entries in rendered DOM order for
 * bulk selection, range selection, and keyboard focus reconciliation.
 */
export function getVisibleUnifiedEntries(
  partition: SidebarThreadSectionPartition,
  options: {
    readonly threadFilter: SidebarThreadFilter;
    readonly snoozedExpanded: boolean;
    readonly settledExpanded: boolean;
    readonly archivedExpanded?: boolean;
  },
): UnifiedThreadEntry[] {
  if (options.threadFilter !== "all") return [...partition.filtered];
  const ordered: UnifiedThreadEntry[] = [
    ...partition.pinned,
    ...partition.active,
  ];
  if (options.snoozedExpanded) ordered.push(...partition.snoozed);
  if (options.settledExpanded) ordered.push(...partition.visibleSettled);
  if (options.archivedExpanded === true) ordered.push(...partition.archived);
  return ordered;
}
