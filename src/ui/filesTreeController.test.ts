import { expect, test } from "nsh/test";
import { signal } from "nsh";

import type { FileEntry } from "../contracts";
import {
  buildTreeItems,
  createFilesTreeController,
  isTreeDirectoryId,
  sortEntries,
  TREE_NOTE_EMPTY,
  TREE_NOTE_ERROR,
  TREE_NOTE_LOADING,
} from "./filesTreeController";

function fileEntry(path: string, isDir: boolean, sizeBytes = 10): FileEntry {
  const slash = path.lastIndexOf("/");
  const name = slash === -1 ? path : path.slice(slash + 1);
  return { path, name, isDir, sizeBytes };
}

function setup(overrides: { needsBoundProject?: boolean } = {}) {
  const environmentId = signal<string | null>("env-1");
  const threadId = signal<string | null>("thread-1");
  const needsBoundProject = signal(overrides.needsBoundProject ?? false);
  let epoch = 1;
  const openedFiles: string[] = [];
  let clearSearchCount = 0;
  const listCalls: Array<{
    env: string;
    tid: string;
    dir: string | undefined;
    signal: AbortSignal | undefined;
    resolve: (entries: FileEntry[]) => void;
    reject: (err: unknown) => void;
  }> = [];

  const tree = createFilesTreeController({
    registry: {
      listFiles: (env, tid, dir, abortSignal) =>
        new Promise<FileEntry[]>((resolve, reject) => {
          listCalls.push({ env, tid, dir, signal: abortSignal, resolve, reject });
        }),
    },
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext: (env, tid, e) =>
      e === epoch && environmentId() === env && threadId() === tid,
    getContextEpoch: () => epoch,
    onOpenFile: (path) => openedFiles.push(path),
    onClearSearch: () => {
      clearSearchCount += 1;
    },
  });

  return {
    tree,
    environmentId,
    threadId,
    needsBoundProject,
    bumpEpoch: () => {
      epoch += 1;
    },
    openedFiles,
    getClearSearchCount: () => clearSearchCount,
    listCalls,
  };
}

test("sortEntries puts directories before files and sorts alphabetically", () => {
  const sorted = sortEntries([
    fileEntry("z.ts", false),
    fileEntry("src", true),
    fileEntry("a.ts", false),
    fileEntry("docs", true),
  ]);
  expect(sorted.map((entry) => entry.path)).toEqual(["docs", "src", "a.ts", "z.ts"]);
});

test("buildTreeItems renders loading, error and empty notes for nested directories", () => {
  const cache: Record<string, FileEntry[]> = {
    "": [
      fileEntry("loading", true),
      fileEntry("broken", true),
      fileEntry("empty", true),
      fileEntry("README.md", false),
    ],
    empty: [],
  };
  const items = buildTreeItems(
    cache,
    { loading: true },
    { broken: "Permission denied" },
    "",
  );
  expect(items.map((item) => item.id)).toEqual(["loading", "broken", "empty", "README.md"]);
  expect(items[0]?.children?.[0]?.id).toBe(`${TREE_NOTE_LOADING}loading`);
  expect(items[1]?.children?.[0]?.id).toBe(`${TREE_NOTE_ERROR}broken`);
  expect(items[1]?.children?.[0]?.label).toBe("Permission denied");
  expect(items[2]?.children?.[0]?.id).toBe(`${TREE_NOTE_EMPTY}empty`);
});

test("isTreeDirectoryId distinguishes notes, files and directories", () => {
  const cache: Record<string, FileEntry[]> = {
    "": [fileEntry("src", true), fileEntry("a.ts", false)],
    src: [fileEntry("src/index.ts", false)],
  };
  expect(isTreeDirectoryId(cache, `${TREE_NOTE_EMPTY}src`)).toBe(false);
  expect(isTreeDirectoryId(cache, "src")).toBe(true);
  expect(isTreeDirectoryId(cache, "a.ts")).toBe(false);
  expect(isTreeDirectoryId(cache, "src/index.ts")).toBe(false);
});

test("loadDirectory collapses missing restored folders silently and reports regular errors", async () => {
  const { tree, listCalls } = setup();
  tree.expandedDirs.set({ gone: true, bad: true });

  const restoredPromise = tree.loadDirectory("env-1", "thread-1", "gone", true);
  listCalls[0]!.reject(new Error("ENOENT"));
  await restoredPromise;

  expect(tree.expandedDirs()["gone"]).toBeUndefined();
  expect(tree.dirErrors()["gone"]).toBeUndefined();

  const normalPromise = tree.loadDirectory("env-1", "thread-1", "bad", false);
  listCalls[1]!.reject(new Error("EACCES"));
  await normalPromise;

  expect(tree.expandedDirs()["bad"]).toBe(true);
  expect(tree.dirErrors()["bad"]).toBe("EACCES");
});

test("loadDirectory ignores stale responses after reset", async () => {
  const { tree, listCalls } = setup();
  const pending = tree.loadDirectory("env-1", "thread-1", null);
  tree.reset();
  listCalls[0]!.resolve([fileEntry("stale.ts", false)]);
  await pending;

  expect(tree.childrenByDir()[""]).toBeUndefined();
  expect(listCalls[0]!.signal?.aborted).toBe(true);
});

test("expandAncestors, handleActivate, revealDirectory and knownFileSizeBytes coordinate tree state", async () => {
  const { tree, listCalls, openedFiles, getClearSearchCount } = setup();
  const rootLoad = tree.loadDirectory("env-1", "thread-1", null);
  listCalls[0]!.resolve([fileEntry("src", true), fileEntry("app.ts", false, 42)]);
  await rootLoad;

  expect(tree.knownFileSizeBytes("app.ts")).toBe(42);
  tree.handleActivate("src");
  tree.handleActivate(`${TREE_NOTE_LOADING}src`);
  expect(openedFiles).toEqual([]);
  tree.handleActivate("app.ts");
  expect(openedFiles).toEqual(["app.ts"]);

  tree.revealDirectory("src/ui");
  expect(getClearSearchCount()).toBe(1);
  expect(tree.selectedTreeId()).toBe("src/ui");
  expect(tree.snapshotViewState()).toEqual({
    expandedDirs: ["src", "src/ui"],
    selectedTreeId: "src/ui",
  });
});

test("needsBoundProject suppresses directory listing", async () => {
  const { tree, listCalls } = setup({ needsBoundProject: true });
  await tree.loadDirectory("env-1", "thread-1", null);
  expect(listCalls).toHaveLength(0);
});

test("snapshotViewState reads raw signals immediately after reset", () => {
  const { tree } = setup();
  tree.expandedDirs.set({ src: true, docs: true });
  tree.selectedTreeId.set("src/main.ts");
  expect(tree.expandedDirList()).toEqual(["src", "docs"]);

  tree.reset();
  expect(tree.snapshotViewState()).toEqual({
    expandedDirs: [],
    selectedTreeId: null,
  });
});
