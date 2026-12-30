import { expect, test } from "nsh/test";
import { signal } from "nsh";

import type {
  FileEntry,
  FileEntryFilter,
  FileSearchMatch,
  IgnoredFileEntry,
} from "../contracts";
import {
  createFilesSearchController,
  searchOutcomeRowKey,
} from "./filesSearchController";
import type { FilesSearchOutcome } from "./filesSearch";

function entry(path: string, isDir = false): FileEntry {
  const slash = path.lastIndexOf("/");
  return { path, name: slash === -1 ? path : path.slice(slash + 1), isDir, sizeBytes: 12 };
}

function contentMatch(path: string, line: number, preview = "needle"): FileSearchMatch {
  return {
    path,
    line,
    preview,
    matchRanges: [{ start: 0, end: preview.length }],
  };
}

function ignored(path: string, byteLength = 128): IgnoredFileEntry {
  return { path, byteLength };
}

function setup(overrides: { needsBoundProject?: boolean } = {}) {
  const environmentId = signal<string | null>("env-1");
  const threadId = signal<string | null>("thread-1");
  const needsBoundProject = signal(overrides.needsBoundProject ?? false);
  let epoch = 1;
  const opened: Array<{ path: string; line: number | null | undefined }> = [];
  const revealedDirs: string[] = [];

  const fileSearchCalls: Array<{
    query: string;
    filter: FileEntryFilter | undefined;
    signal: AbortSignal | undefined;
    resolve: (res: { query: string; matches: FileEntry[]; truncated: boolean }) => void;
    reject: (err: unknown) => void;
  }> = [];
  const contentSearchCalls: Array<{
    query: string;
    options: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean } | undefined;
    signal: AbortSignal | undefined;
    resolve: (res: {
      matches: FileSearchMatch[];
      truncated: boolean;
      regexFallbackError?: string;
    }) => void;
    reject: (err: unknown) => void;
  }> = [];
  const ignoredCalls: Array<{
    query: string | undefined;
    signal: AbortSignal | undefined;
    resolve: (res: { files: IgnoredFileEntry[]; truncated: boolean }) => void;
    reject: (err: unknown) => void;
  }> = [];

  const search = createFilesSearchController({
    registry: {
      searchFileEntries: (_env, _tid, query, _limit, abortSignal, entryFilter) =>
        new Promise((resolve, reject) => {
          fileSearchCalls.push({ query, filter: entryFilter, signal: abortSignal, resolve, reject });
        }),
      searchFiles: (_env, _tid, query, abortSignal, options) =>
        new Promise((resolve, reject) => {
          contentSearchCalls.push({ query, options, signal: abortSignal, resolve, reject });
        }),
      listIgnoredFiles: (_env, _tid, query, _limit, abortSignal) =>
        new Promise((resolve, reject) => {
          ignoredCalls.push({ query, signal: abortSignal, resolve, reject });
        }),
    },
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext: (env, tid, e) =>
      e === epoch && environmentId() === env && threadId() === tid,
    getContextEpoch: () => epoch,
    onOpenFile: (path, line) => opened.push({ path, line }),
    onRevealDirectory: (dirPath) => revealedDirs.push(dirPath),
  });

  return {
    search,
    environmentId,
    threadId,
    needsBoundProject,
    bumpEpoch: () => {
      epoch += 1;
    },
    opened,
    revealedDirs,
    fileSearchCalls,
    contentSearchCalls,
    ignoredCalls,
  };
}

test("searchOutcomeRowKey formats keys per outcome kind", () => {
  const files: FilesSearchOutcome = {
    kind: "files",
    requestKey: "files:all:a",
    query: "a",
    matches: [entry("src/a.ts")],
    truncated: false,
  };
  const content: FilesSearchOutcome = {
    kind: "content",
    requestKey: "content:needle",
    query: "needle",
    matches: [contentMatch("src/a.ts", 9)],
    truncated: false,
  };
  const ignoredOutcome: FilesSearchOutcome = {
    kind: "ignored",
    requestKey: "ignored:",
    query: "",
    files: [ignored("dist/app.js")],
    truncated: false,
  };

  expect(searchOutcomeRowKey(files, 0)).toBe("files:src/a.ts");
  expect(searchOutcomeRowKey(files, 1)).toBeNull();
  expect(searchOutcomeRowKey(content, 0)).toBe("content:src/a.ts:9:0");
  expect(searchOutcomeRowKey(ignoredOutcome, 0)).toBe("ignored:dist/app.js");
});

test("performSearch restores highlight by row key and expands collapsed group when moving", async () => {
  const { search, contentSearchCalls } = setup();
  search.restoreView({
    expandedDirs: [],
    selectedTreeId: null,
    searchQuery: "needle",
    searchMode: "content",
    entryMode: "all",
    caseSensitive: true,
    wholeWord: false,
    regex: false,
    searchShown: true,
    highlightKey: "content:b.ts:20:1",
    highlightIndex: 0,
    collapsedSearchGroups: ["b.ts"],
    visibleMatchCount: 200,
  });

  expect(contentSearchCalls).toHaveLength(1);
  expect(contentSearchCalls[0]!.options?.caseSensitive).toBe(true);
  contentSearchCalls[0]!.resolve({
    matches: [contentMatch("a.ts", 10), contentMatch("b.ts", 20)],
    truncated: false,
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(search.searchHighlight()).toBe(1);
  expect(search.collapsedSearchGroups()["b.ts"]).toBe(true);

  search.moveResultHighlight(0);
  expect(search.collapsedSearchGroups()["b.ts"]).toBeUndefined();
});

test("performSearch discards stale responses after reset", async () => {
  const { search, fileSearchCalls } = setup();
  search.searchQuery.set("app");
  const pending = search.runSearch();
  search.reset();
  fileSearchCalls[0]!.resolve({ query: "app", matches: [entry("app.ts")], truncated: false });
  await pending;

  expect(fileSearchCalls[0]!.signal?.aborted).toBe(true);
  expect(search.searchOutcome()).toBeNull();
  expect(search.searching()).toBe(false);
});

test("ignored mode runs on empty query and exposes byte length lookup", async () => {
  const { search, ignoredCalls, opened } = setup();
  search.setSearchMode("ignored");
  expect(ignoredCalls).toHaveLength(1);
  expect(ignoredCalls[0]!.query).toBeUndefined();
  ignoredCalls[0]!.resolve({
    files: [ignored("dist/bundle.js", 4096)],
    truncated: false,
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(search.knownIgnoredFileSizeBytes("dist/bundle.js")).toBe(4096);
  search.handleSearchSubmit();
  expect(opened).toEqual([{ path: "dist/bundle.js", line: undefined }]);
});

test("handleSearchResultKeyDown ignores IME composition and supports ArrowDown/Escape", async () => {
  const { search, fileSearchCalls, revealedDirs } = setup();
  search.searchQuery.set("src");
  const pending = search.runSearch();
  fileSearchCalls[0]!.resolve({
    query: "src",
    matches: [entry("a.ts"), entry("src", true)],
    truncated: false,
  });
  await pending;

  expect(search.searchHighlight()).toBe(0);
  search.handleSearchResultKeyDown({ key: "ArrowDown", isComposing: true });
  expect(search.searchHighlight()).toBe(0);
  search.handleSearchResultKeyDown({ key: "ArrowDown", keyCode: 229 });
  expect(search.searchHighlight()).toBe(0);

  search.handleSearchResultKeyDown({ key: "ArrowDown" });
  expect(search.searchHighlight()).toBe(1);
  search.handleSearchSubmit();
  expect(revealedDirs).toEqual(["src"]);

  search.handleSearchResultKeyDown({ key: "Escape" });
  expect(search.searchQuery()).toBe("");
  expect(search.searchOutcome()).toBeNull();
});

test("content option toggles rerun active content search and snapshot reads raw signals", async () => {
  const { search, contentSearchCalls } = setup();
  search.searchQuery.set("foo");
  search.setSearchMode("content");
  expect(contentSearchCalls).toHaveLength(1);
  contentSearchCalls[0]!.resolve({ matches: [], truncated: false });
  await Promise.resolve();

  search.toggleCaseSensitive();
  expect(contentSearchCalls).toHaveLength(2);
  expect(contentSearchCalls[1]!.options?.caseSensitive).toBe(true);

  const snapshot = search.snapshotViewState();
  expect(snapshot.searchMode).toBe("content");
  expect(snapshot.caseSensitive).toBe(true);
  expect(snapshot.searchShown).toBe(true);

  search.reset();
  expect(search.snapshotViewState().searchShown).toBe(false);
  expect(search.snapshotViewState().searchQuery).toBe("");
});

test("needsBoundProject suppresses search requests", async () => {
  const { search, fileSearchCalls } = setup({ needsBoundProject: true });
  search.searchQuery.set("readme");
  await search.runSearch();
  expect(fileSearchCalls).toHaveLength(0);
});
