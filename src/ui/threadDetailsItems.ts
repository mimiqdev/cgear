import { resolveWebStorage, type WebStorageLike } from "./workspaceLayout";

export const THREAD_DETAILS_STORAGE_KEY = "cgear.ui.threadDetailsItems";

export type ThreadDetailsGroupId = "workspace" | "versionControl";

export const THREAD_DETAILS_GROUP_TITLES: Readonly<Record<ThreadDetailsGroupId, string>> = {
  workspace: "Workspace",
  versionControl: "Version Control",
};

/**
 * Configurable sections for the Thread Details popover.
 * IDs are persisted in localStorage, so keep them stable.
 */
export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: "Environment", group: "workspace", defaultVisible: true },
  { id: "workspace", label: "Local checkout or worktree", group: "workspace", defaultVisible: true },
  { id: "scripts", label: "Project scripts", group: "workspace", defaultVisible: true },
  { id: "branch", label: "Branch and pull request", group: "versionControl", defaultVisible: true },
  { id: "changes", label: "Changes", group: "versionControl", defaultVisible: true },
  { id: "repositories", label: "Repositories", group: "versionControl", defaultVisible: true },
  { id: "automations", label: "Automations", group: null, defaultVisible: true },
  { id: "lineage", label: "Lineage", group: null, defaultVisible: true },
  { id: "tasks", label: "Agent tasks", group: null, defaultVisible: false },
  { id: "context", label: "Context window", group: null, defaultVisible: false },
] as const;

export type ThreadDetailsItemDefinition = (typeof THREAD_DETAILS_ITEMS)[number];
export type ThreadDetailsItemId = ThreadDetailsItemDefinition["id"];
export type ThreadDetailsVisibility = Readonly<Record<ThreadDetailsItemId, boolean>>;
export type ThreadDetailsStoredVisibility = Partial<Record<ThreadDetailsItemId, boolean>>;

export interface ThreadDetailsSectionGroup {
  readonly key: string;
  readonly group: ThreadDetailsGroupId | null;
  readonly title: string;
  readonly items: readonly ThreadDetailsItemDefinition[];
}

const ITEM_BY_ID: ReadonlyMap<string, ThreadDetailsItemDefinition> = new Map(
  THREAD_DETAILS_ITEMS.map((item) => [item.id, item]),
);

const DEFAULT_VISIBILITY: ThreadDetailsVisibility = Object.freeze(
  Object.fromEntries(THREAD_DETAILS_ITEMS.map((item) => [item.id, item.defaultVisible])) as Record<
    ThreadDetailsItemId,
    boolean
  >,
);

function sanitizeOverrides(raw: unknown): ThreadDetailsStoredVisibility {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const source = raw as Record<string, unknown>;
  const cleaned: ThreadDetailsStoredVisibility = {};
  for (const item of THREAD_DETAILS_ITEMS) {
    const value = source[item.id];
    if (typeof value === "boolean") {
      cleaned[item.id] = value;
    }
  }
  return cleaned;
}

/** Resolves full visibility map from stored sparse overrides and item defaults. */
export function resolveThreadDetailsVisibility(
  overrides?: ThreadDetailsStoredVisibility | null,
): ThreadDetailsVisibility {
  if (!overrides) return DEFAULT_VISIBILITY;
  const resolved = {} as Record<ThreadDetailsItemId, boolean>;
  for (const item of THREAD_DETAILS_ITEMS) {
    const value = overrides[item.id];
    resolved[item.id] = typeof value === "boolean" ? value : item.defaultVisible;
  }
  return resolved;
}

/**
 * Updates one item's visibility in the sparse override map.
 * Only choices differing from the item's default are stored.
 */
export function setThreadDetailsItem(
  current: ThreadDetailsStoredVisibility | null | undefined,
  id: ThreadDetailsItemId,
  visible: boolean,
): ThreadDetailsStoredVisibility {
  const item = ITEM_BY_ID.get(id);
  if (item === undefined) return current ? { ...current } : {};
  const next: ThreadDetailsStoredVisibility = {};
  if (current) {
    for (const candidate of THREAD_DETAILS_ITEMS) {
      if (candidate.id === id) continue;
      const value = current[candidate.id];
      if (typeof value === "boolean" && value !== candidate.defaultVisible) {
        next[candidate.id] = value;
      }
    }
  }
  if (visible !== item.defaultVisible) {
    next[id] = visible;
  }
  return next;
}

/** Returns true when every item matches its default visibility. */
export function isDefaultThreadDetailsVisibility(visibility: ThreadDetailsVisibility): boolean {
  return THREAD_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);
}

/** Reads sparse visibility overrides from localStorage, falling back to `{}` on invalid data. */
export function readThreadDetailsVisibility(
  storage?: WebStorageLike,
): ThreadDetailsStoredVisibility {
  const target = storage ?? resolveWebStorage();
  if (!target) return {};
  try {
    const raw = target.getItem(THREAD_DETAILS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeOverrides(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** Persists sparse visibility overrides to localStorage, removing the key when all default. */
export function writeThreadDetailsVisibility(
  overrides: ThreadDetailsStoredVisibility,
  storage?: WebStorageLike,
): void {
  const target = storage ?? resolveWebStorage();
  if (!target) return;
  const compact: ThreadDetailsStoredVisibility = {};
  for (const item of THREAD_DETAILS_ITEMS) {
    const value = overrides[item.id];
    if (typeof value === "boolean" && value !== item.defaultVisible) {
      compact[item.id] = value;
    }
  }
  try {
    if (Object.keys(compact).length === 0) {
      if (typeof target.removeItem === "function") {
        target.removeItem(THREAD_DETAILS_STORAGE_KEY);
      } else {
        target.setItem(THREAD_DETAILS_STORAGE_KEY, "{}");
      }
      return;
    }
    target.setItem(THREAD_DETAILS_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // Storage may be full or restricted.
  }
}

/** Clears persisted overrides and returns the default visibility map. */
export function resetThreadDetailsVisibility(
  storage?: WebStorageLike,
): ThreadDetailsVisibility {
  writeThreadDetailsVisibility({}, storage);
  return resolveThreadDetailsVisibility();
}

/**
 * Groups consecutive items sharing a non-null `group` into one visual section.
 * Standalone items (`group: null`) each occupy their own section.
 */
export function groupThreadDetailsItems(
  items: readonly ThreadDetailsItemDefinition[] = THREAD_DETAILS_ITEMS,
): ThreadDetailsSectionGroup[] {
  const groups: ThreadDetailsSectionGroup[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (item.group !== null && last !== undefined && last.group === item.group) {
      groups[groups.length - 1] = {
        ...last,
        items: [...last.items, item],
      };
      continue;
    }
    groups.push({
      key: item.group !== null ? `${item.group}:${item.id}` : item.id,
      group: item.group,
      title: item.group !== null ? THREAD_DETAILS_GROUP_TITLES[item.group] : item.label,
      items: [item],
    });
  }
  return groups;
}

/**
 * Returns visual sections containing only the provided visible/non-empty item IDs,
 * preserving canonical order so dividers only appear between rendered sections.
 */
export function groupVisibleThreadDetailsSections(
  activeIds: ReadonlySet<ThreadDetailsItemId> | readonly ThreadDetailsItemId[],
): ThreadDetailsSectionGroup[] {
  const set = activeIds instanceof Set ? activeIds : new Set(activeIds);
  const filtered = THREAD_DETAILS_ITEMS.filter((item) => set.has(item.id));
  return groupThreadDetailsItems(filtered);
}
