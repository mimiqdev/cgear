import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
} from "../contracts";
import type { ConnectionState } from "../runtime";
import { normalizeWorkspacePath } from "./AddProjectDialog";
import {
  activeThreadAnchorTimestampMs,
  compareDescTimestamps,
  parseSortableTimestamp,
  type ThreadTreeRow,
} from "./logic";
import { uiStorage } from "./nshPersistence";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/sidebarProjectGrouping.ts (PROJECT_GROUPING_MODE_LABELS, withProjectGroupingOverride, buildSidebarProjectSnapshots)
// - packages/client-runtime/src/state/projectGrouping.ts (resolveProjectGroupingMode, derivePhysicalProjectKey, buildProjectGroups)
// - packages/contracts/src/settings.ts (SidebarProjectGroupingMode, SidebarProjectSortOrder)
// - apps/web/src/hooks/useSidebarProjectGroups.ts (projectSortRanksAtomFamily, sortLogicalProjectsByRanks)
// - apps/web/src/uiStateStore.ts (reorderProjects preserving offline/hidden slots)

export const SIDEBAR_ORGANIZATION_STORAGE_KEY = "cgear.ui.sidebar.organization";

export type SidebarProjectGroupingMode = "repository" | "repository_path" | "separate";

export type SidebarProjectSortOrder = "updated_at" | "created_at" | "manual";

export type SidebarThreadFilter = "all" | "running" | "pinned" | "snoozed" | "settled" | "archived";

export type SidebarThreadListMode = "unified" | "projects";

export const THREAD_LIST_MODE_LABELS: Record<SidebarThreadListMode, string> = {
  unified: "Threads",
  projects: "By project",
};

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  repository: "Group by repository",
  repository_path: "Group by path",
  separate: "Keep separate",
};

export const PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: "Recent",
  created_at: "Created",
  manual: "Manual",
};

export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface SidebarOrganizationPreferences {
  threadListMode: SidebarThreadListMode;
  projectGroupingMode: SidebarProjectGroupingMode;
  projectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
  projectSortOrder: SidebarProjectSortOrder;
  manualProjectOrder: string[];
  collapsedGroups: Record<string, boolean>;
}

export const DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES: SidebarOrganizationPreferences = {
  threadListMode: "unified",
  projectGroupingMode: "separate",
  projectGroupingOverrides: {},
  projectSortOrder: "updated_at",
  manualProjectOrder: [],
  collapsedGroups: {},
};

export interface SidebarProjectEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly connectionState: ConnectionState;
  readonly project: ProjectShell;
  readonly identityKey: string;
  readonly normalizedPath: string;
}

export interface SidebarProjectGroup {
  readonly groupKey: string;
  readonly displayName: string;
  readonly representative: SidebarProjectEntry;
  readonly members: readonly SidebarProjectEntry[];
  readonly spansEnvironments: boolean;
  readonly pathHint: string | null;
  readonly sameTitleCount: number;
  readonly effectiveGroupingMode: SidebarProjectGroupingMode;
  readonly hasOverride: boolean;
  readonly domId: string;
}

export interface SidebarGroupedThreadRow extends ThreadTreeRow {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly threadKey: string;
}

interface SidebarThreadTreeNode {
  readonly thread: ThreadShell;
  readonly children: SidebarThreadTreeNode[];
}

const VALID_THREAD_LIST_MODES: ReadonlySet<string> = new Set<SidebarThreadListMode>([
  "unified",
  "projects",
]);

const VALID_GROUPING_MODES: ReadonlySet<string> = new Set<SidebarProjectGroupingMode>([
  "repository",
  "repository_path",
  "separate",
]);

const VALID_SORT_ORDERS: ReadonlySet<string> = new Set<SidebarProjectSortOrder>([
  "updated_at",
  "created_at",
  "manual",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultWebStorage(): WebStorageLike {
  return uiStorage;
}

/**
 * Collision-free identity key for a project instance across environments.
 * Uses JSON tuple encoding so delimiters inside `environmentId` or `projectId`
 * and duplicate titles/paths never collide.
 */
export function projectIdentityKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return JSON.stringify([environmentId, projectId]);
}

/**
 * Collision-free identity key for a thread instance across environments.
 */
export function threadIdentityKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return JSON.stringify([environmentId, threadId]);
}

/**
 * Produces a stable, URL/testID-safe identifier derived from an arbitrary key.
 */
export function safeDomToken(raw: string): string {
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Mirrors upstream `withProjectGroupingOverride`: setting `"inherit"` removes
 * the per-project override so it follows the global grouping mode again.
 */
export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next: Record<string, SidebarProjectGroupingMode> = { ...overrides };
  if (selection === "inherit") {
    delete next[overrideKey];
  } else {
    next[overrideKey] = selection;
  }
  return next;
}

export function resolveProjectGroupingMode(
  projectKey: string,
  globalMode: SidebarProjectGroupingMode,
  overrides?: Readonly<Record<string, SidebarProjectGroupingMode>>,
): SidebarProjectGroupingMode {
  return overrides?.[projectKey] ?? globalMode;
}

function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "" || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

function sanitizeGroupingOverrides(
  value: unknown,
): Record<string, SidebarProjectGroupingMode> {
  if (!isRecord(value)) return {};
  const result: Record<string, SidebarProjectGroupingMode> = {};
  for (const [key, mode] of Object.entries(value)) {
    if (key === "" || typeof mode !== "string" || !VALID_GROUPING_MODES.has(mode)) continue;
    result[key] = mode as SidebarProjectGroupingMode;
  }
  return result;
}

function sanitizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) return {};
  const result: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (key === "" || typeof flag !== "boolean") continue;
    if (flag) result[key] = true;
  }
  return result;
}

export function sanitizeSidebarOrganizationPreferences(
  raw: unknown,
): SidebarOrganizationPreferences {
  if (!isRecord(raw)) {
    return {
      ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
      projectGroupingOverrides: {},
      manualProjectOrder: [],
      collapsedGroups: {},
    };
  }
  const threadListMode =
    typeof raw.threadListMode === "string" &&
    VALID_THREAD_LIST_MODES.has(raw.threadListMode)
      ? (raw.threadListMode as SidebarThreadListMode)
      : DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES.threadListMode;
  const mode =
    typeof raw.projectGroupingMode === "string" &&
    VALID_GROUPING_MODES.has(raw.projectGroupingMode)
      ? (raw.projectGroupingMode as SidebarProjectGroupingMode)
      : DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES.projectGroupingMode;
  const sortOrder =
    typeof raw.projectSortOrder === "string" && VALID_SORT_ORDERS.has(raw.projectSortOrder)
      ? (raw.projectSortOrder as SidebarProjectSortOrder)
      : DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES.projectSortOrder;
  return {
    threadListMode,
    projectGroupingMode: mode,
    projectGroupingOverrides: sanitizeGroupingOverrides(raw.projectGroupingOverrides),
    projectSortOrder: sortOrder,
    manualProjectOrder: sanitizeStringArray(raw.manualProjectOrder),
    collapsedGroups: sanitizeBooleanRecord(raw.collapsedGroups),
  };
}

export function loadSidebarOrganizationPreferences(
  storage?: WebStorageLike | null,
): SidebarOrganizationPreferences {
  const target = storage === undefined ? defaultWebStorage() : storage;
  if (target === null) return sanitizeSidebarOrganizationPreferences(null);
  try {
    const raw = target.getItem(SIDEBAR_ORGANIZATION_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return sanitizeSidebarOrganizationPreferences(null);
    return sanitizeSidebarOrganizationPreferences(JSON.parse(raw) as unknown);
  } catch {
    return sanitizeSidebarOrganizationPreferences(null);
  }
}

export function saveSidebarOrganizationPreferences(
  preferences: SidebarOrganizationPreferences,
  storage?: WebStorageLike | null,
): boolean {
  const target = storage === undefined ? defaultWebStorage() : storage;
  if (target === null) return false;
  try {
    target.setItem(
      SIDEBAR_ORGANIZATION_STORAGE_KEY,
      JSON.stringify(sanitizeSidebarOrganizationPreferences(preferences)),
    );
    return true;
  } catch {
    return false;
  }
}

function splitPathSegments(rawPath: string): string[] {
  return normalizeWorkspacePath(rawPath).split(/[\\/]+/).filter(Boolean);
}

function toTimestamp(iso: string | null | undefined): number {
  if (typeof iso !== "string" || iso === "") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareTextStable(a: string, b: string): number {
  const cmp = a.localeCompare(b, undefined, { sensitivity: "base" });
  if (cmp !== 0) return cmp;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function makeSidebarProjectEntry(
  environmentId: EnvironmentId,
  environmentName: string,
  connectionState: ConnectionState,
  project: ProjectShell,
): SidebarProjectEntry {
  return {
    environmentId,
    environmentName,
    connectionState,
    project,
    identityKey: projectIdentityKey(environmentId, project.id),
    normalizedPath: normalizeWorkspacePath(project.workspaceRoot),
  };
}

function deriveProjectGroupKey(
  entry: SidebarProjectEntry,
  effectiveMode: SidebarProjectGroupingMode,
  repositoryIdentityByProjectKey?: ReadonlyMap<string, string | null | undefined>,
): string {
  if (effectiveMode === "separate") {
    return `proj:${entry.identityKey}`;
  }
  if (effectiveMode === "repository") {
    const repoId = repositoryIdentityByProjectKey?.get(entry.identityKey)?.trim();
    if (repoId !== undefined && repoId !== "") {
      return `repo:${repoId}`;
    }
    // `ProjectShell` does not yet carry `repositoryIdentity`; keep isolated
    // instead of merging unrelated projects by title.
    return `proj:${entry.identityKey}`;
  }
  if (entry.normalizedPath === "") {
    return `proj:${entry.identityKey}`;
  }
  return `path:${entry.normalizedPath}`;
}

function pickGroupRepresentative(
  members: readonly SidebarProjectEntry[],
  activeEnvironmentId: EnvironmentId | null,
): SidebarProjectEntry {
  if (members.length === 1) return members[0]!;
  const active =
    activeEnvironmentId !== null
      ? members.find((member) => member.environmentId === activeEnvironmentId)
      : undefined;
  if (active !== undefined) return active;
  const connected = members.find((member) => member.connectionState === "connected");
  if (connected !== undefined) return connected;
  return members[0]!;
}

function computeGroupTitle(members: readonly SidebarProjectEntry[], representative: SidebarProjectEntry): string {
  const uniqueTitles = new Set(
    members.map((member) => member.project.title.trim()).filter((title) => title !== ""),
  );
  if (uniqueTitles.size === 1) return representative.project.title;
  return representative.project.title;
}

/**
 * Computes unambiguous distinguishing path/environment/id hints for groups
 * sharing the same trimmed case-insensitive title. Never collapses distinct
 * projects or paths just because their titles match.
 */
export function buildCrossGroupSameTitleHints(
  groups: ReadonlyArray<{
    readonly groupKey: string;
    readonly displayName: string;
    readonly representative: SidebarProjectEntry;
    readonly spansEnvironments: boolean;
  }>,
): Map<string, { hint: string; count: number }> {
  const byTitle = new Map<string, typeof groups[number][]>();
  for (const group of groups) {
    const key = group.displayName.trim().toLowerCase();
    const list = byTitle.get(key);
    if (list !== undefined) list.push(group);
    else byTitle.set(key, [group]);
  }
  const result = new Map<string, { hint: string; count: number }>();
  for (const siblings of byTitle.values()) {
    if (siblings.length < 2) continue;
    const segmentLists = siblings.map((g) => splitPathSegments(g.representative.project.workspaceRoot));
    const maxLen = Math.max(1, ...segmentLists.map((s) => s.length));
    for (let i = 0; i < siblings.length; i += 1) {
      const group = siblings[i]!;
      const mine = segmentLists[i]!;
      const sep = group.representative.project.workspaceRoot.includes("\\") ? "\\" : "/";
      let label: string | null = null;
      for (let take = Math.min(2, mine.length); take <= maxLen; take += 1) {
        const candidate = mine.slice(-take).join(sep);
        if (candidate === "") continue;
        const collides = segmentLists.some(
          (other, j) => j !== i && other.slice(-take).join(sep) === candidate,
        );
        if (!collides) {
          label = candidate;
          break;
        }
      }
      if (label === null) {
        const sameEnvCollision = siblings.some(
          (other, j) =>
            j !== i &&
            other.representative.environmentId === group.representative.environmentId &&
            other.representative.normalizedPath === group.representative.normalizedPath,
        );
        const base =
          mine.slice(-2).join(sep) ||
          group.representative.normalizedPath ||
          group.representative.project.workspaceRoot;
        if (!group.spansEnvironments && !sameEnvCollision) {
          label = `${base} · ${group.representative.environmentName}`;
        } else {
          const myId = group.representative.project.id;
          let tag = myId.slice(0, 6);
          for (let len = 6; len <= myId.length; len += 1) {
            const candidate = myId.slice(0, len);
            const tagCollides = siblings.some(
              (other, j) =>
                j !== i &&
                other.representative.environmentId === group.representative.environmentId &&
                other.representative.project.id.slice(0, len) === candidate,
            );
            if (!tagCollides) {
              tag = candidate;
              break;
            }
            tag = myId;
          }
          label = `${base} (#${tag})`;
        }
      }
      result.set(group.groupKey, { hint: label, count: siblings.length });
    }
  }
  return result;
}

function isThreadRunningOrWaiting(thread: ThreadShell): boolean {
  return (
    thread.status === "running" ||
    thread.status === "waiting_approval" ||
    thread.pendingRequestCount > 0
  );
}

export type ThreadsByProjectByEnv = ReadonlyMap<
  EnvironmentId,
  ReadonlyMap<ProjectId, readonly ThreadShell[]>
>;

/** Pre-indexes threads by `projectId` once per environment for O(1) per-project lookups. */
export function indexThreadsByProjectIdByEnv(
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
): Map<EnvironmentId, Map<ProjectId, ThreadShell[]>> {
  const result = new Map<EnvironmentId, Map<ProjectId, ThreadShell[]>>();
  for (const [envId, threads] of threadsByEnv) {
    const byProject = new Map<ProjectId, ThreadShell[]>();
    for (const thread of threads) {
      if (thread.projectId === null) continue;
      const list = byProject.get(thread.projectId);
      if (list !== undefined) list.push(thread);
      else byProject.set(thread.projectId, [thread]);
    }
    result.set(envId, byProject);
  }
  return result;
}

function projectActivityTimestamp(
  entry: SidebarProjectEntry,
  threadsByProjectByEnv: ThreadsByProjectByEnv,
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  const threads = threadsByProjectByEnv.get(entry.environmentId)?.get(entry.project.id) ?? [];
  let maxThreadTs = Number.NEGATIVE_INFINITY;
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      continue;
    }
    const ts =
      sortOrder === "created_at"
        ? toTimestamp(thread.createdAt)
        : isThreadRunningOrWaiting(thread)
          ? activeThreadAnchorTimestampMs(thread)
          : toTimestamp(thread.updatedAt);
    if (ts > maxThreadTs) maxThreadTs = ts;
  }
  if (Number.isFinite(maxThreadTs)) return maxThreadTs;
  return sortOrder === "created_at"
    ? toTimestamp(entry.project.createdAt)
    : Math.max(toTimestamp(entry.project.updatedAt), toTimestamp(entry.project.createdAt));
}

function compareProjectEntriesTieBreak(a: SidebarProjectEntry, b: SidebarProjectEntry): number {
  return (
    compareTextStable(a.project.title, b.project.title) ||
    compareTextStable(a.environmentName, b.environmentName) ||
    compareTextStable(a.normalizedPath, b.normalizedPath) ||
    compareTextStable(a.project.id, b.project.id) ||
    compareTextStable(a.environmentId, b.environmentId)
  );
}

function manualIndexMap(order: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const key = order[i]!;
    if (!map.has(key)) map.set(key, i);
  }
  return map;
}

/**
 * Sorts individual projects (used by per-environment `"separate"` view)
 * according to the active `projectSortOrder` and persisted manual order.
 */
export function sortSidebarProjectEntries(
  entries: readonly SidebarProjectEntry[],
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
  sortOrder: SidebarProjectSortOrder,
  manualProjectOrder: readonly string[],
  threadsByProjectByEnv?: ThreadsByProjectByEnv,
): SidebarProjectEntry[] {
  if (entries.length < 2) return [...entries];
  const originalOrder = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 1) {
    originalOrder.set(entries[i]!.identityKey, i);
  }
  const tieBreak = (a: SidebarProjectEntry, b: SidebarProjectEntry): number =>
    compareTextStable(a.project.title, b.project.title) ||
    (originalOrder.get(a.identityKey) ?? 0) - (originalOrder.get(b.identityKey) ?? 0) ||
    compareProjectEntriesTieBreak(a, b);
  if (sortOrder === "manual") {
    const indices = manualIndexMap(manualProjectOrder);
    return [...entries].sort((a, b) => {
      const aIdx = indices.get(a.identityKey);
      const bIdx = indices.get(b.identityKey);
      if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
      if (aIdx !== undefined) return -1;
      if (bIdx !== undefined) return 1;
      return tieBreak(a, b);
    });
  }
  const byProject = threadsByProjectByEnv ?? indexThreadsByProjectIdByEnv(threadsByEnv);
  const decorated = entries.map((entry) => ({
    entry,
    score: projectActivityTimestamp(entry, byProject, sortOrder),
  }));
  decorated.sort((a, b) => {
    const diff = b.score - a.score;
    if (diff !== 0) return diff;
    return tieBreak(a.entry, b.entry);
  });
  return decorated.map((item) => item.entry);
}

export interface BuildSidebarProjectGroupsInput {
  readonly entries: readonly SidebarProjectEntry[];
  readonly threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>;
  readonly threadsByProjectByEnv?: ThreadsByProjectByEnv;
  readonly preferences: Pick<
    SidebarOrganizationPreferences,
    "projectGroupingMode" | "projectGroupingOverrides" | "projectSortOrder" | "manualProjectOrder"
  >;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly repositoryIdentityByProjectKey?: ReadonlyMap<string, string | null | undefined>;
}

/**
 * Builds logical sidebar project groups respecting per-project grouping
 * overrides, strict same-name isolation (never merges by title), and the
 * active sort mode (`updated_at` | `created_at` | `manual`).
 */
export function buildSidebarProjectGroups(
  input: BuildSidebarProjectGroupsInput,
): SidebarProjectGroup[] {
  const {
    entries,
    threadsByEnv,
    threadsByProjectByEnv,
    preferences,
    activeEnvironmentId,
    repositoryIdentityByProjectKey,
  } = input;
  const orderIndices = manualIndexMap(preferences.manualProjectOrder);
  const preSorted =
    preferences.projectSortOrder === "manual"
      ? [...entries].sort((a, b) => {
          const aIdx = orderIndices.get(a.identityKey);
          const bIdx = orderIndices.get(b.identityKey);
          if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
          if (aIdx !== undefined) return -1;
          if (bIdx !== undefined) return 1;
          return compareProjectEntriesTieBreak(a, b);
        })
      : [...entries];

  const buckets = new Map<
    string,
    {
      members: SidebarProjectEntry[];
      effectiveMode: SidebarProjectGroupingMode;
      hasOverride: boolean;
    }
  >();

  for (const entry of preSorted) {
    const hasOverride =
      preferences.projectGroupingOverrides[entry.identityKey] !== undefined;
    const effectiveMode = resolveProjectGroupingMode(
      entry.identityKey,
      preferences.projectGroupingMode,
      preferences.projectGroupingOverrides,
    );
    const groupKey = deriveProjectGroupKey(entry, effectiveMode, repositoryIdentityByProjectKey);
    const existing = buckets.get(groupKey);
    if (existing !== undefined) {
      existing.members.push(entry);
      if (hasOverride) existing.hasOverride = true;
    } else {
      buckets.set(groupKey, {
        members: [entry],
        effectiveMode,
        hasOverride,
      });
    }
  }

  const rawGroups = Array.from(buckets.entries()).map(([groupKey, bucket]) => {
    const representative = pickGroupRepresentative(bucket.members, activeEnvironmentId);
    const envSet = new Set(bucket.members.map((m) => m.environmentId));
    return {
      groupKey,
      displayName: computeGroupTitle(bucket.members, representative),
      representative,
      members: bucket.members,
      spansEnvironments: envSet.size > 1,
      effectiveGroupingMode: bucket.effectiveMode,
      hasOverride: bucket.hasOverride,
      domId: safeDomToken(groupKey),
    };
  });

  const hintMap = buildCrossGroupSameTitleHints(rawGroups);
  const groups: SidebarProjectGroup[] = rawGroups.map((group) => {
    const hintInfo = hintMap.get(group.groupKey);
    return {
      ...group,
      pathHint: hintInfo?.hint ?? null,
      sameTitleCount: hintInfo?.count ?? 1,
    };
  });

  if (preferences.projectSortOrder === "manual") {
    const decorated = groups.map((group) => {
      let minIdx = Number.POSITIVE_INFINITY;
      for (const m of group.members) {
        const idx = orderIndices.get(m.identityKey);
        if (idx !== undefined && idx < minIdx) minIdx = idx;
      }
      return { group, minIdx };
    });
    decorated.sort((a, b) => {
      if (Number.isFinite(a.minIdx) && Number.isFinite(b.minIdx)) return a.minIdx - b.minIdx;
      if (Number.isFinite(a.minIdx)) return -1;
      if (Number.isFinite(b.minIdx)) return 1;
      return compareProjectEntriesTieBreak(a.group.representative, b.group.representative);
    });
    return decorated.map((item) => item.group);
  }

  const sortOrder = preferences.projectSortOrder;
  const byProject = threadsByProjectByEnv ?? indexThreadsByProjectIdByEnv(threadsByEnv);
  const decorated = groups.map((group) => {
    let best = Number.NEGATIVE_INFINITY;
    for (const member of group.members) {
      const ts = projectActivityTimestamp(member, byProject, sortOrder);
      if (ts > best) best = ts;
    }
    return { group, score: best };
  });
  decorated.sort((a, b) => {
    const diff = b.score - a.score;
    if (diff !== 0) return diff;
    return compareProjectEntriesTieBreak(a.group.representative, b.group.representative);
  });
  return decorated.map((item) => item.group);
}

/**
 * Reorders `visibleKeyGroups[fromIndex]` to `toIndex` while keeping saved
 * slots of offline, filtered, or hidden projects intact (mirrors upstream
 * `apps/web/src/uiStateStore.ts::reorderProjects`).
 */
export function reorderManualProjectOrder(
  currentOrder: readonly string[],
  visibleKeyGroups: ReadonlyArray<readonly string[]>,
  fromIndex: number,
  toIndex: number,
): string[] {
  const dragged = visibleKeyGroups[fromIndex];
  if (fromIndex === toIndex || dragged === undefined || visibleKeyGroups[toIndex] === undefined) {
    return [...currentOrder];
  }
  const reorderedRows = [...visibleKeyGroups];
  reorderedRows.splice(fromIndex, 1);
  reorderedRows.splice(toIndex, 0, dragged);

  const orderedVisibleKeys: string[] = [];
  const loadedSet = new Set<string>();
  for (const row of reorderedRows) {
    for (const key of row) {
      if (key === "" || loadedSet.has(key)) continue;
      loadedSet.add(key);
      orderedVisibleKeys.push(key);
    }
  }

  const saved = sanitizeStringArray(currentOrder);
  let cursor = 0;
  const merged = saved.map((key) =>
    loadedSet.has(key) ? orderedVisibleKeys[cursor++]! : key,
  );
  return merged.concat(orderedVisibleKeys.slice(cursor));
}

export function moveProjectInOrder(
  currentOrder: readonly string[],
  visibleKeyGroups: ReadonlyArray<readonly string[]>,
  fromIndex: number,
  direction: "up" | "down",
): string[] | null {
  const toIndex = direction === "up" ? fromIndex - 1 : fromIndex + 1;
  if (fromIndex < 0 || fromIndex >= visibleKeyGroups.length) return null;
  if (toIndex < 0 || toIndex >= visibleKeyGroups.length) return null;
  return reorderManualProjectOrder(currentOrder, visibleKeyGroups, fromIndex, toIndex);
}

/**
 * Seeds a manual order from the currently visible order if empty, so toggling
 * into `"manual"` mode preserves the exact list the user was looking at.
 */
export function ensureManualOrderSeeded(
  currentOrder: readonly string[],
  visibleProjectKeys: readonly string[],
): string[] {
  const saved = sanitizeStringArray(currentOrder);
  const seen = new Set(saved);
  const next = [...saved];
  for (const key of visibleProjectKeys) {
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export function isPinnedThread(thread: ThreadShell): boolean {
  return thread.pinnedAt !== undefined && thread.pinnedAt !== null;
}

export function matchesThreadFilter(
  thread: ThreadShell,
  filter: SidebarThreadFilter,
  isSnoozed = false,
): boolean {
  switch (filter) {
    case "all":
      return thread.archivedAt === null && !isSnoozed;
    case "running":
      return thread.archivedAt === null && !isSnoozed && thread.status === "running";
    case "pinned":
      return thread.archivedAt === null && !isSnoozed && isPinnedThread(thread);
    case "settled":
      return thread.archivedAt === null && !isSnoozed && thread.settledOverride === "settled";
    case "snoozed":
      return thread.archivedAt === null && isSnoozed;
    case "archived":
      return thread.archivedAt !== null;
  }
}

export function compareSidebarThreads(a: ThreadShell, b: ThreadShell): number {
  const aPinned = isPinnedThread(a);
  const bPinned = isPinnedThread(b);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  const aSettled = a.settledOverride === "settled";
  const bSettled = b.settledOverride === "settled";
  if (aSettled !== bSettled) return aSettled ? 1 : -1;
  if (aSettled) {
    const settledCmp = compareDescTimestamps(
      parseSortableTimestamp(a.settledAt) ?? parseSortableTimestamp(a.createdAt),
      parseSortableTimestamp(b.settledAt) ?? parseSortableTimestamp(b.createdAt),
    );
    if (settledCmp !== 0) return settledCmp;
  } else {
    const anchorCmp = compareDescTimestamps(
      activeThreadAnchorTimestampMs(a),
      activeThreadAnchorTimestampMs(b),
    );
    if (anchorCmp !== 0) return anchorCmp;
  }
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.createdAt),
    parseSortableTimestamp(b.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

interface DecoratedSidebarThread {
  readonly pinned: boolean;
  readonly settled: boolean;
  readonly primaryMs: number | null;
  readonly createdMs: number | null;
  readonly id: ThreadId;
}

function decorateSidebarThread(thread: ThreadShell): DecoratedSidebarThread {
  const pinned = isPinnedThread(thread);
  const settled = thread.settledOverride === "settled";
  const createdMs = parseSortableTimestamp(thread.createdAt);
  const primaryMs = settled
    ? (parseSortableTimestamp(thread.settledAt) ?? createdMs)
    : Math.max(createdMs ?? 0, parseSortableTimestamp(thread.unsettledAt) ?? 0);
  return { pinned, settled, primaryMs, createdMs, id: thread.id };
}

function compareDecoratedSidebarThreads(
  a: DecoratedSidebarThread,
  b: DecoratedSidebarThread,
): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.settled !== b.settled) return a.settled ? 1 : -1;
  const primaryCmp = compareDescTimestamps(a.primaryMs, b.primaryMs);
  if (primaryCmp !== 0) return primaryCmp;
  const createdCmp = compareDescTimestamps(a.createdMs, b.createdMs);
  if (createdCmp !== 0) return createdCmp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Flattens threads into parent/child delegation rows with pinned threads
 * first within every project, live-filtering by title, preview, branch, or project.
 */
export function buildSidebarThreadRows(
  threads: readonly ThreadShell[],
  query: string,
  filter: SidebarThreadFilter,
  projectTitle: string,
  isThreadSnoozed?: (thread: ThreadShell) => boolean,
  isThreadCollapsed?: (thread: ThreadShell) => boolean,
): ThreadTreeRow[] {
  const visible = threads.filter(
    (thread) =>
      thread.lineage.relationshipToParent !== "subagent" &&
      matchesThreadFilter(thread, filter, isThreadSnoozed?.(thread) ?? false),
  );
  const nodeById = new Map<string, SidebarThreadTreeNode>();
  for (const thread of visible) {
    nodeById.set(thread.id, { thread, children: [] });
  }
  const roots: SidebarThreadTreeNode[] = [];
  for (const thread of visible) {
    const node = nodeById.get(thread.id);
    if (node === undefined) continue;
    const parentId = thread.lineage.parentThreadId;
    const parent = parentId !== null ? nodeById.get(parentId) : undefined;
    if (parent !== undefined) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: SidebarThreadTreeNode[]): void => {
    if (nodes.length > 1) {
      const decorated = nodes.map((node) => ({
        node,
        key: decorateSidebarThread(node.thread),
      }));
      decorated.sort((a, b) => compareDecoratedSidebarThreads(a.key, b.key));
      for (let i = 0; i < decorated.length; i += 1) {
        nodes[i] = decorated[i]!.node;
      }
    }
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(roots);

  const normalizedQuery = query.trim().toLowerCase();
  const projectMatches =
    normalizedQuery !== "" && projectTitle.toLowerCase().includes(normalizedQuery);
  const matches = (thread: ThreadShell): boolean => {
    if (normalizedQuery === "" || projectMatches) return true;
    if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.workspace?.branch ?? "").toLowerCase().includes(normalizedQuery)) return true;
    return false;
  };

  const included = new Map<SidebarThreadTreeNode, boolean>();
  const computeIncluded = (node: SidebarThreadTreeNode): boolean => {
    let childIncluded = false;
    for (const child of node.children) {
      if (computeIncluded(child)) childIncluded = true;
    }
    const value = matches(node.thread) || childIncluded;
    included.set(node, value);
    return value;
  };
  for (const root of roots) computeIncluded(root);

  const rows: ThreadTreeRow[] = [];
  const walk = (node: SidebarThreadTreeNode, depth: number): void => {
    if (included.get(node) !== true) return;
    const children = node.children.filter((child) => included.get(child) === true);
    rows.push({ thread: node.thread, depth, childCount: children.length });
    const collapsed = normalizedQuery === "" && (isThreadCollapsed?.(node.thread) ?? false);
    if (!collapsed) {
      for (const child of children) walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return rows;
}

/**
 * Builds combined thread rows for a multi-checkout logical project group while
 * keeping each member's parent/child delegation tree strictly isolated by
 * `(environmentId, projectId)` so duplicate thread IDs across environments
 * never collide or cross-parent.
 */
export function buildGroupedThreadRows(
  members: readonly SidebarProjectEntry[],
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
  query: string,
  filter: SidebarThreadFilter,
  groupTitle: string,
  snoozedKeys?: ReadonlySet<string>,
  collapsedThreadKeys?: ReadonlySet<string>,
  threadsByProjectByEnv?: ThreadsByProjectByEnv,
): SidebarGroupedThreadRow[] {
  let localByProject: Map<EnvironmentId, Map<ProjectId, ThreadShell[]>> | undefined;
  if (threadsByProjectByEnv === undefined) {
    localByProject = new Map();
    for (const member of members) {
      if (localByProject.has(member.environmentId)) continue;
      const byProject = new Map<ProjectId, ThreadShell[]>();
      for (const thread of threadsByEnv.get(member.environmentId) ?? []) {
        if (thread.projectId === null) continue;
        const list = byProject.get(thread.projectId);
        if (list !== undefined) list.push(thread);
        else byProject.set(thread.projectId, [thread]);
      }
      localByProject.set(member.environmentId, byProject);
    }
  }
  const projectLookup = threadsByProjectByEnv ?? localByProject!;

  const memberRows: Array<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
    readonly sortKey: DecoratedSidebarThread;
    readonly block: SidebarGroupedThreadRow[];
  }> = [];

  for (const member of members) {
    const memberThreads =
      projectLookup.get(member.environmentId)?.get(member.project.id) ?? [];
    const flat = buildSidebarThreadRows(
      memberThreads,
      query,
      filter,
      groupTitle,
      snoozedKeys !== undefined
        ? (thread) => snoozedKeys.has(threadIdentityKey(member.environmentId, thread.id))
        : undefined,
      collapsedThreadKeys !== undefined
        ? (thread) => collapsedThreadKeys.has(threadIdentityKey(member.environmentId, thread.id))
        : undefined,
    );
    let currentBlock: SidebarGroupedThreadRow[] | null = null;
    for (const row of flat) {
      const decorated: SidebarGroupedThreadRow = {
        ...row,
        environmentId: member.environmentId,
        environmentName: member.environmentName,
        threadKey: threadIdentityKey(member.environmentId, row.thread.id),
      };
      if (row.depth === 0) {
        currentBlock = [decorated];
        memberRows.push({
          environmentId: member.environmentId,
          environmentName: member.environmentName,
          sortKey: decorateSidebarThread(row.thread),
          block: currentBlock,
        });
      } else if (currentBlock !== null) {
        currentBlock.push(decorated);
      }
    }
  }

  memberRows.sort((a, b) => {
    const cmp = compareDecoratedSidebarThreads(a.sortKey, b.sortKey);
    if (cmp !== 0) return cmp;
    return (
      compareTextStable(a.environmentName, b.environmentName) ||
      compareTextStable(a.environmentId, b.environmentId)
    );
  });

  const combined: SidebarGroupedThreadRow[] = [];
  for (const entry of memberRows) {
    for (const row of entry.block) combined.push(row);
  }
  return combined;
}
