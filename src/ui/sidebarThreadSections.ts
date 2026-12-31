import type { EnvironmentId, ProjectId, ProjectShell, ThreadShell } from "../contracts";
import {
  compareDescTimestamps,
  parseSortableTimestamp,
} from "./logic";
import { uiStorage } from "./nshPersistence";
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

function defaultWebStorage(): WebStorageLike {
  return uiStorage;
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

function sortEntriesByTimestamp(
  entries: UnifiedThreadEntry[],
  resolvePrimaryMs: (entry: UnifiedThreadEntry, createdMs: number | null) => number | null,
): void {
  if (entries.length < 2) return;
  const decorated = entries.map((entry) => {
    const createdMs = parseSortableTimestamp(entry.thread.createdAt);
    return {
      entry,
      primaryMs: resolvePrimaryMs(entry, createdMs),
      createdMs,
    };
  });
  decorated.sort((a, b) => {
    const primaryCmp = compareDescTimestamps(a.primaryMs, b.primaryMs);
    if (primaryCmp !== 0) return primaryCmp;
    const createdCmp = compareDescTimestamps(a.createdMs, b.createdMs);
    if (createdCmp !== 0) return createdCmp;
    return a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0;
  });
  for (let i = 0; i < decorated.length; i += 1) {
    entries[i] = decorated[i]!.entry;
  }
}

function sortEntriesByAnchor(entries: UnifiedThreadEntry[]): void {
  sortEntriesByTimestamp(entries, (entry, createdMs) =>
    Math.max(createdMs ?? 0, parseSortableTimestamp(entry.thread.unsettledAt) ?? 0),
  );
}

function sortEntriesSettled(entries: UnifiedThreadEntry[]): void {
  sortEntriesByTimestamp(entries, (entry, createdMs) =>
    parseSortableTimestamp(entry.thread.settledAt) ?? createdMs,
  );
}

function sortEntriesArchived(entries: UnifiedThreadEntry[]): void {
  sortEntriesByTimestamp(entries, (entry, createdMs) =>
    parseSortableTimestamp(entry.thread.archivedAt) ?? createdMs,
  );
}

function sortEntriesSnoozed(
  entries: UnifiedThreadEntry[],
  snoozeEntries?: Readonly<Record<string, { readonly snoozedUntil: string }>>,
): void {
  if (entries.length < 2) return;
  const decorated = entries.map((entry) => {
    const wake = Date.parse(
      entry.thread.snoozedUntil ?? snoozeEntries?.[entry.key]?.snoozedUntil ?? "",
    );
    return {
      entry,
      wakeMs: Number.isFinite(wake) ? wake : Number.POSITIVE_INFINITY,
    };
  });
  decorated.sort((a, b) => {
    if (a.wakeMs !== b.wakeMs) return a.wakeMs - b.wakeMs;
    const titleCmp = a.entry.thread.title.localeCompare(b.entry.thread.title);
    if (titleCmp !== 0) return titleCmp;
    return a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0;
  });
  for (let i = 0; i < decorated.length; i += 1) {
    entries[i] = decorated[i]!.entry;
  }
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

  sortEntriesByAnchor(pinned);
  sortEntriesByAnchor(active);
  sortEntriesSnoozed(snoozed, snoozeEntries);
  sortEntriesSettled(settled);
  sortEntriesArchived(archived);

  if (threadFilter === "snoozed") {
    sortEntriesSnoozed(filtered, snoozeEntries);
  } else if (threadFilter === "settled") {
    sortEntriesSettled(filtered);
  } else if (threadFilter === "archived") {
    sortEntriesArchived(filtered);
  } else if (threadFilter !== "all") {
    sortEntriesByAnchor(filtered);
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
