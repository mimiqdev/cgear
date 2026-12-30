// Directory tree state, loading, expansion and view-state snapshots for FilesTab.
//
// FilesTab creates one controller for its lifetime and wires it into FilesTreePanel
// and the cross-controller reveal/refresh flows.

import { computed, signal, type Accessor, type Signal } from "nsh";
import type { TreeItem, TreeRef } from "nsh/base";

import type { FileEntry } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";

export const TREE_NOTE_PREFIX = "note:";
export const TREE_NOTE_LOADING = `${TREE_NOTE_PREFIX}loading:`;
export const TREE_NOTE_ERROR = `${TREE_NOTE_PREFIX}error:`;
export const TREE_NOTE_EMPTY = `${TREE_NOTE_PREFIX}empty:`;

export type FilesTreeRegistry = Pick<ClientRegistry, "listFiles">;

export interface FilesTreeViewSnapshot {
  readonly expandedDirs: string[];
  readonly selectedTreeId: string | null;
}

export interface CreateFilesTreeControllerOptions {
  registry: FilesTreeRegistry;
  environmentId: Accessor<string | null>;
  threadId: Accessor<string | null>;
  needsBoundProject: Accessor<boolean>;
  isCurrentContext: (env: string, tid: string, epoch: number) => boolean;
  getContextEpoch: () => number;
  onOpenFile: (path: string) => void;
  onClearSearch: () => void;
}

export interface FilesTreeController {
  childrenByDir: Signal<Record<string, FileEntry[]>>;
  expandedDirs: Signal<Record<string, boolean>>;
  loadingDirs: Signal<Record<string, boolean>>;
  dirErrors: Signal<Record<string, string>>;
  selectedTreeId: Signal<string | null>;
  rootEntries: Accessor<FileEntry[] | null>;
  rootError: Accessor<string | null>;
  rootLoading: Accessor<boolean>;
  treeLoading: Accessor<boolean>;
  expandedDirList: Accessor<string[]>;
  treeItems: Accessor<TreeItem[]>;
  setTreeRef: (ref: TreeRef | null) => void;
  reset: () => void;
  abort: () => void;
  dispose: () => void;
  /** `restored` marks a folder reopened from saved view state: if it no longer lists, collapse it quietly. */
  loadDirectory: (env: string, tid: string, dir: string | null, restored?: boolean) => Promise<void>;
  ensureDirectoryLoaded: (dir: string) => void;
  handleExpandedChange: (nextExpanded: string[]) => void;
  expandAncestors: (path: string) => void;
  handleActivate: (id: string) => void;
  refresh: () => void;
  revealDirectory: (dirPath: string) => void;
  restoreView: (
    env: string,
    tid: string,
    expanded: readonly string[],
    selectedId: string | null,
  ) => void;
  knownFileSizeBytes: (path: string) => number | undefined;
  /** Reads signals directly so unmount cleanup after a thread switch never sees stale computeds (#178). */
  snapshotViewState: () => FilesTreeViewSnapshot;
}

export function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  const next = entries.slice();
  next.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

export function buildTreeItems(
  cache: Record<string, FileEntry[]>,
  loading: Record<string, boolean>,
  errors: Record<string, string>,
  dirKey: string,
): TreeItem[] {
  const entries = cache[dirKey];
  if (entries === undefined) {
    if (dirKey === "") return [];
    if (loading[dirKey] === true) {
      return [
        { id: `${TREE_NOTE_LOADING}${dirKey}`, label: "Loading…", disabled: true },
      ];
    }
    if (errors[dirKey] !== undefined) {
      return [
        {
          id: `${TREE_NOTE_ERROR}${dirKey}`,
          label: errors[dirKey] ?? "Could not list folder.",
          disabled: true,
        },
      ];
    }
    return [];
  }
  if (entries.length === 0) {
    if (dirKey === "") return [];
    return [
      { id: `${TREE_NOTE_EMPTY}${dirKey}`, label: "Empty folder", disabled: true },
    ];
  }
  return entries.map((entry): TreeItem => {
    if (entry.isDir) {
      return {
        id: entry.path,
        label: entry.name,
        expandable: true,
        children: buildTreeItems(cache, loading, errors, entry.path),
      };
    }
    return {
      id: entry.path,
      label: entry.name,
    };
  });
}

export function isTreeDirectoryId(
  cache: Record<string, FileEntry[]>,
  id: string,
): boolean {
  if (id.startsWith(TREE_NOTE_PREFIX)) return false;
  const slash = id.lastIndexOf("/");
  const parent = slash === -1 ? "" : id.slice(0, slash);
  const siblings = cache[parent];
  const found = siblings?.find((entry) => entry.path === id);
  return found?.isDir === true;
}

export function createFilesTreeController(
  options: CreateFilesTreeControllerOptions,
): FilesTreeController {
  const {
    registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onOpenFile,
    onClearSearch,
  } = options;

  const childrenByDir = signal<Record<string, FileEntry[]>>({});
  const expandedDirs = signal<Record<string, boolean>>({});
  const loadingDirs = signal<Record<string, boolean>>({});
  const dirErrors = signal<Record<string, string>>({});
  const selectedTreeId = signal<string | null>(null);

  const rootEntries = computed(() => childrenByDir()[""] ?? null);
  const rootError = computed(() => dirErrors()[""] ?? null);
  const rootLoading = computed(() => loadingDirs()[""] === true);
  const treeLoading = computed(() =>
    Object.values(loadingDirs()).some((loading) => loading === true),
  );
  const expandedDirList = computed(() =>
    Object.keys(expandedDirs()).filter((dir) => expandedDirs()[dir] === true),
  );
  const treeItems = computed(() =>
    buildTreeItems(childrenByDir(), loadingDirs(), dirErrors(), ""),
  );

  let treeGeneration = 0;
  let treeRef: TreeRef | null = null;
  const treeControllers = new Map<string, AbortController>();

  const abort = () => {
    for (const controller of treeControllers.values()) controller.abort();
    treeControllers.clear();
  };

  const reset = () => {
    treeGeneration += 1;
    abort();
    childrenByDir.set({});
    expandedDirs.set({});
    loadingDirs.set({});
    dirErrors.set({});
    selectedTreeId.set(null);
  };

  const dispose = () => {
    abort();
    treeRef = null;
  };

  const clearDirectoryError = (key: string) => {
    dirErrors.update((errors) => {
      if (errors[key] === undefined) return errors;
      const next = { ...errors };
      delete next[key];
      return next;
    });
  };

  const setDirectoryLoading = (key: string, loading: boolean) => {
    loadingDirs.update((current) => {
      if (loading) return { ...current, [key]: true };
      if (current[key] !== true) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const loadDirectory = async (
    env: string,
    tid: string,
    dir: string | null,
    restored = false,
  ) => {
    if (needsBoundProject()) return;
    const key = dir ?? "";
    const epoch = getContextEpoch();
    const generation = treeGeneration;
    treeControllers.get(key)?.abort();
    const controller = new AbortController();
    treeControllers.set(key, controller);
    setDirectoryLoading(key, true);
    clearDirectoryError(key);
    try {
      const list = await registry.listFiles(
        env,
        tid,
        dir ?? undefined,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        generation !== treeGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      childrenByDir.update((cache) => ({ ...cache, [key]: sortEntries(list) }));
    } catch (listError) {
      if (
        controller.signal.aborted ||
        generation !== treeGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      if (restored && key !== "") {
        expandedDirs.update((current) => {
          if (current[key] !== true) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        return;
      }
      const message = describeError(listError);
      dirErrors.update((errors) => ({ ...errors, [key]: message }));
      if (key === "") {
        childrenByDir.update((cache) => ({ ...cache, [key]: [] }));
      }
    } finally {
      if (treeControllers.get(key) === controller) treeControllers.delete(key);
      if (
        !controller.signal.aborted &&
        generation === treeGeneration &&
        isCurrentContext(env, tid, epoch)
      ) {
        setDirectoryLoading(key, false);
      }
    }
  };

  const ensureDirectoryLoaded = (dir: string) => {
    if (childrenByDir()[dir] !== undefined || loadingDirs()[dir] === true) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    void loadDirectory(env, tid, dir);
  };

  const handleExpandedChange = (nextExpanded: string[]) => {
    const prev = expandedDirs();
    const next: Record<string, boolean> = {};
    for (const id of nextExpanded) {
      next[id] = true;
      if (prev[id] !== true) ensureDirectoryLoaded(id);
    }
    expandedDirs.set(next);
  };

  const expandAncestors = (path: string) => {
    const segments = path.split("/").filter((segment) => segment !== "");
    if (segments.length <= 1) return;
    const nextExpanded = { ...expandedDirs() };
    let ancestor = "";
    for (const segment of segments.slice(0, -1)) {
      ancestor = ancestor === "" ? segment : `${ancestor}/${segment}`;
      nextExpanded[ancestor] = true;
      ensureDirectoryLoaded(ancestor);
    }
    expandedDirs.set(nextExpanded);
  };

  const handleActivate = (id: string) => {
    if (id.startsWith(TREE_NOTE_PREFIX)) return;
    if (isTreeDirectoryId(childrenByDir(), id)) return;
    onOpenFile(id);
  };

  const refresh = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    treeGeneration += 1;
    abort();
    const expanded = expandedDirList();
    childrenByDir.set({});
    loadingDirs.set({});
    dirErrors.set({});
    void loadDirectory(env, tid, null);
    for (const dir of expanded) void loadDirectory(env, tid, dir);
  };

  const revealDirectory = (dirPath: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    onClearSearch();
    expandAncestors(`${dirPath}/_`);
    selectedTreeId.set(dirPath);
    queueMicrotask(() => {
      treeRef?.revealItem(dirPath);
    });
  };

  const restoreView = (
    env: string,
    tid: string,
    expanded: readonly string[],
    selectedId: string | null,
  ) => {
    expandedDirs.set(Object.fromEntries(expanded.map((dir) => [dir, true])));
    selectedTreeId.set(selectedId);
    for (const dir of expanded) void loadDirectory(env, tid, dir, true);
  };

  const knownFileSizeBytes = (path: string): number | undefined => {
    const slash = path.lastIndexOf("/");
    const parent = slash === -1 ? "" : path.slice(0, slash);
    const siblings = childrenByDir()[parent];
    return siblings?.find((entry) => entry.path === path)?.sizeBytes;
  };

  const snapshotViewState = (): FilesTreeViewSnapshot => {
    const expanded = expandedDirs();
    return {
      expandedDirs: Object.keys(expanded).filter((dir) => expanded[dir] === true),
      selectedTreeId: selectedTreeId(),
    };
  };

  return {
    childrenByDir,
    expandedDirs,
    loadingDirs,
    dirErrors,
    selectedTreeId,
    rootEntries,
    rootError,
    rootLoading,
    treeLoading,
    expandedDirList,
    treeItems,
    setTreeRef: (ref) => {
      treeRef = ref;
    },
    reset,
    abort,
    dispose,
    loadDirectory,
    ensureDirectoryLoaded,
    handleExpandedChange,
    expandAncestors,
    handleActivate,
    refresh,
    revealDirectory,
    restoreView,
    knownFileSizeBytes,
    snapshotViewState,
  };
}
