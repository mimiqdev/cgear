// File, content and ignored-file search state, keyboard navigation and view-state
// snapshots for FilesTab.
//
// FilesTab creates one controller for its lifetime and wires it into FilesSearchHeader,
// FilesSearchResults and the keymap effects.

import {
  computed,
  signal,
  type Accessor,
  type InputRef,
  type ScrollEvent,
  type Signal,
  type ViewRef,
} from "nsh";
import type { SelectItem } from "nsh/base";

import type { FileSearchMatch } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  buildFilesSearchRequest,
  contentLineNumberColumnWidth,
  contentMatchCountsByPath,
  contentSearchFileCount,
  ENTRY_SEARCH_LIMIT,
  groupContentMatches,
  IGNORED_FILES_LIMIT,
  MIN_LINE_NUMBER_COLUMN_WIDTH,
  moveSearchHighlight,
  nextVisibleMatchWindow,
  normalizeSearchQuery,
  resolveSearchHighlightIndex,
  shouldLoadMoreContentMatches,
  visibleMatchWindowForSelection,
  VISIBLE_MATCH_WINDOW,
  type ContentSearchGroup,
  type EntryFilterMode,
  type FilesSearchMode,
  type FilesSearchOutcome,
  type FilesSearchRequest,
} from "./filesSearch";
import type { FilesViewState } from "./filesViewState";
import { describeError } from "./logic";

export const ENTRY_MODE_ITEMS: SelectItem[] = [
  { value: "all", title: "All" },
  { value: "file", title: "Files only" },
  { value: "directory", title: "Folders" },
  { value: "image", title: "Images" },
];

export const NARROW_CONTENT_GROUP_WIDTH = 300;

export type FilesSearchRegistry = Pick<
  ClientRegistry,
  "searchFileEntries" | "searchFiles" | "listIgnoredFiles"
>;

export interface FilesSearchViewSnapshot {
  readonly searchQuery: string;
  readonly searchMode: FilesSearchMode;
  readonly entryMode: EntryFilterMode;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
  readonly searchShown: boolean;
  readonly highlightKey: string | null;
  readonly highlightIndex: number | null;
  readonly collapsedSearchGroups: string[];
  readonly visibleMatchCount: number;
}

export interface SearchResultKeyEvent {
  readonly key?: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly preventDefault?: () => void;
}

export interface CreateFilesSearchControllerOptions {
  registry: FilesSearchRegistry;
  environmentId: Accessor<string | null>;
  threadId: Accessor<string | null>;
  needsBoundProject: Accessor<boolean>;
  isCurrentContext: (env: string, tid: string, epoch: number) => boolean;
  getContextEpoch: () => number;
  onOpenFile: (path: string, line?: number | null) => void;
  onRevealDirectory: (dirPath: string) => void;
}

export interface FilesSearchController {
  searchQuery: Signal<string>;
  searchMode: Signal<FilesSearchMode>;
  entryMode: Signal<EntryFilterMode>;
  searchCaseSensitive: Signal<boolean>;
  searchWholeWord: Signal<boolean>;
  searchRegex: Signal<boolean>;
  searchOutcome: Signal<FilesSearchOutcome | null>;
  searchHighlight: Signal<number | null>;
  visibleMatchCount: Signal<number>;
  contentResultsWidth: Signal<number>;
  collapsedSearchGroups: Signal<Record<string, boolean>>;
  searching: Signal<boolean>;
  searchError: Signal<string | null>;
  searchInputFocused: Signal<boolean>;
  searchImeComposing: Signal<boolean>;
  currentSearchRequest: Accessor<FilesSearchRequest | null>;
  searchActive: Accessor<boolean>;
  searchResultCount: Accessor<number>;
  resolvedSearchHighlight: Accessor<number | null>;
  hasCurrentSearchOutcome: Accessor<boolean>;
  fileOutcome: Accessor<Extract<FilesSearchOutcome, { kind: "files" }> | null>;
  contentOutcome: Accessor<Extract<FilesSearchOutcome, { kind: "content" }> | null>;
  contentMatchCounts: Accessor<ReadonlyMap<string, number>>;
  visibleContentMatchGroups: Accessor<readonly ContentSearchGroup<FileSearchMatch>[]>;
  contentLineNumberWidth: Accessor<number>;
  compactContentGroupHeader: Accessor<boolean>;
  regexWarning: Accessor<string | undefined>;
  ignoredOutcome: Accessor<Extract<FilesSearchOutcome, { kind: "ignored" }> | null>;
  searchHeaderLabel: Accessor<string>;
  searchCountLabel: Accessor<string>;
  searchEmptyLabel: Accessor<string>;
  searchTruncatedNote: Accessor<string | null>;
  searchPlaceholder: Accessor<string>;
  setSearchInputRef: (ref: InputRef | null) => void;
  setResultRowRef: (key: string, ref: ViewRef | null | undefined) => void;
  setGroupHeaderRef: (path: string, ref: ViewRef | null | undefined) => void;
  reset: () => void;
  abort: () => void;
  dispose: () => void;
  clearSearchResults: () => void;
  clearSearch: () => void;
  showMoreContentMatches: () => void;
  handleFilesScroll: (event: ScrollEvent) => void;
  toggleSearchGroup: (path: string, focusHeader: boolean) => void;
  expandSearchGroup: (path: string) => void;
  performSearch: (
    request: FilesSearchRequest,
    restoreHighlight?: { readonly key: string | null; readonly index: number | null },
  ) => Promise<void>;
  runSearch: () => Promise<void>;
  setSearchMode: (mode: FilesSearchMode) => void;
  handleSearchModeChange: (value: string) => void;
  handleEntryModeChange: (value: string | null) => void;
  toggleCaseSensitive: () => void;
  toggleWholeWord: () => void;
  toggleRegex: () => void;
  rerunContentSearch: () => void;
  handleSearchQueryChange: (value: string) => void;
  activateSearchResultAt: (index: number | null) => void;
  moveResultHighlight: (delta: number, focusRow?: boolean) => void;
  handleSearchEscape: () => void;
  handleSearchResultKeyDown: (event: SearchResultKeyEvent) => void;
  handleSearchSubmit: () => void;
  restoreView: (saved: FilesViewState) => void;
  knownIgnoredFileSizeBytes: (path: string) => number | undefined;
  /** Reads signals directly so unmount cleanup after a thread switch never sees stale computeds (#178). */
  snapshotViewState: () => FilesSearchViewSnapshot;
}

export function searchOutcomeRowKey(
  outcome: FilesSearchOutcome,
  index: number,
): string | null {
  if (outcome.kind === "files") {
    const entry = outcome.matches[index];
    return entry === undefined ? null : `files:${entry.path}`;
  }
  if (outcome.kind === "content") {
    const match = outcome.matches[index];
    return match === undefined ? null : `content:${match.path}:${match.line}:${index}`;
  }
  const file = outcome.files[index];
  return file === undefined ? null : `ignored:${file.path}`;
}

export function createFilesSearchController(
  options: CreateFilesSearchControllerOptions,
): FilesSearchController {
  const {
    registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onOpenFile,
    onRevealDirectory,
  } = options;

  const searchQuery = signal("");
  const searchMode = signal<FilesSearchMode>("files");
  const entryMode = signal<EntryFilterMode>("all");
  const searchCaseSensitive = signal(false);
  const searchWholeWord = signal(false);
  const searchRegex = signal(false);
  const searchOutcome = signal<FilesSearchOutcome | null>(null);
  const searchHighlight = signal<number | null>(null);
  const visibleMatchCount = signal(VISIBLE_MATCH_WINDOW);
  const contentResultsWidth = signal(0);
  const collapsedSearchGroups = signal<Record<string, boolean>>({});
  const searching = signal(false);
  const searchError = signal<string | null>(null);
  const searchInputFocused = signal(false);
  const searchImeComposing = signal(false);

  const currentSearchRequest = computed(() =>
    buildFilesSearchRequest({
      mode: searchMode(),
      entryMode: entryMode(),
      query: searchQuery(),
      options: {
        caseSensitive: searchCaseSensitive(),
        wholeWord: searchWholeWord(),
        regex: searchRegex(),
      },
    }),
  );
  const searchActive = computed(
    () => searching() || searchError() !== null || searchOutcome() !== null,
  );
  const searchResultCount = computed(() => {
    const outcome = searchOutcome();
    if (outcome === null) return 0;
    return outcome.kind === "ignored" ? outcome.files.length : outcome.matches.length;
  });
  const resolvedSearchHighlight = computed(() =>
    resolveSearchHighlightIndex(searchHighlight(), searchResultCount()),
  );
  const hasCurrentSearchOutcome = computed(() => {
    const outcome = searchOutcome();
    const request = currentSearchRequest();
    return outcome !== null && request !== null && outcome.requestKey === request.key;
  });
  const fileOutcome = computed(() => {
    const outcome = searchOutcome();
    return outcome?.kind === "files" ? outcome : null;
  });
  const contentOutcome = computed(() => {
    const outcome = searchOutcome();
    return outcome?.kind === "content" ? outcome : null;
  });
  const contentMatchCounts = computed(() => {
    const outcome = contentOutcome();
    return outcome === null
      ? new Map<string, number>()
      : contentMatchCountsByPath(outcome.matches);
  });
  const visibleContentMatchGroups = computed(() => {
    const outcome = contentOutcome();
    return outcome === null
      ? []
      : groupContentMatches(outcome.matches.slice(0, visibleMatchCount()));
  });
  const contentLineNumberWidth = computed(() => {
    const outcome = contentOutcome();
    return outcome === null
      ? MIN_LINE_NUMBER_COLUMN_WIDTH
      : contentLineNumberColumnWidth(outcome.matches.slice(0, visibleMatchCount()));
  });
  const compactContentGroupHeader = computed(
    () => contentResultsWidth() > 0 && contentResultsWidth() < NARROW_CONTENT_GROUP_WIDTH,
  );
  const regexWarning = computed(() => {
    const result = searchOutcome();
    return result?.kind === "content" && hasCurrentSearchOutcome() && !searchError()
      ? result.regexFallbackError
      : undefined;
  });
  const ignoredOutcome = computed(() => {
    const outcome = searchOutcome();
    return outcome?.kind === "ignored" ? outcome : null;
  });
  const searchHeaderLabel = computed(() => {
    const outcome = searchOutcome();
    if (outcome !== null) {
      if (outcome.kind === "ignored" && outcome.query === "") return "Ignored files";
      return `Results for “${outcome.query}”`;
    }
    const query = normalizeSearchQuery(searchQuery());
    if (searchMode() === "ignored" && query === "") return "Ignored files";
    return query === "" ? "Search results" : `Results for “${query}”`;
  });
  const searchCountLabel = computed(() => {
    const outcome = searchOutcome();
    if (outcome === null) return "";
    if (outcome.kind === "ignored") {
      const count = outcome.files.length;
      return `${count} ${count === 1 ? "file" : "files"}`;
    }
    if (outcome.kind === "files") {
      const count = outcome.matches.length;
      return `${count} ${count === 1 ? "file" : "files"}`;
    }
    const count = outcome.matches.length;
    const files = contentSearchFileCount(outcome.matches);
    return `${count} ${count === 1 ? "match" : "matches"} in ${files} ${
      files === 1 ? "file" : "files"
    }`;
  });
  const searchEmptyLabel = computed(() => {
    const outcome = searchOutcome();
    if (outcome?.kind === "ignored") {
      return outcome.query === "" ? "No ignored files." : "No matching ignored files.";
    }
    return "No matching files.";
  });
  const searchTruncatedNote = computed(() => {
    const outcome = searchOutcome();
    if (outcome === null || !outcome.truncated) return null;
    return outcome.kind === "ignored"
      ? "Showing first ignored files — refine query to narrow."
      : "Showing first matches — refine query to narrow.";
  });
  const searchPlaceholder = computed(() => {
    switch (searchMode()) {
      case "files":
        return "Find files by name…";
      case "content":
        return "Search file contents…";
      case "ignored":
        return "Filter ignored files…";
    }
  });

  let searchGeneration = 0;
  let searchController: AbortController | null = null;
  let pendingResultReveal: { readonly key: string; readonly focus: boolean } | null = null;
  // The saved highlight while a restored search is still loading.
  let restoringHighlight: { readonly key: string | null; readonly index: number | null } | null =
    null;
  let searchInputRef: InputRef | null = null;
  const resultRowRefs = new Map<string, ViewRef>();
  const groupHeaderRefs = new Map<string, ViewRef>();

  const abort = () => {
    searchController?.abort();
    searchController = null;
  };

  const reset = () => {
    searchGeneration += 1;
    abort();
    searchQuery.set("");
    searchMode.set("files");
    entryMode.set("all");
    searchCaseSensitive.set(false);
    searchWholeWord.set(false);
    searchRegex.set(false);
    searchOutcome.set(null);
    searchHighlight.set(null);
    visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
    collapsedSearchGroups.set({});
    pendingResultReveal = null;
    searching.set(false);
    searchError.set(null);
    searchImeComposing.set(false);
    restoringHighlight = null;
    resultRowRefs.clear();
    groupHeaderRefs.clear();
  };

  const dispose = () => {
    abort();
    resultRowRefs.clear();
    groupHeaderRefs.clear();
    searchInputRef = null;
  };

  const clearSearchResults = () => {
    restoringHighlight = null;
    searchGeneration += 1;
    abort();
    searchOutcome.set(null);
    searchHighlight.set(null);
    visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
    collapsedSearchGroups.set({});
    pendingResultReveal = null;
    searchError.set(null);
    searching.set(false);
  };

  const showMoreContentMatches = () => {
    const outcome = contentOutcome();
    if (outcome === null || visibleMatchCount() >= outcome.matches.length) return;
    visibleMatchCount.set(nextVisibleMatchWindow(visibleMatchCount()));
  };

  const handleFilesScroll = (event: ScrollEvent) => {
    const outcome = contentOutcome();
    if (outcome === null || !hasCurrentSearchOutcome()) return;
    if (
      !shouldLoadMoreContentMatches({
        offsetY: event.offset.y,
        viewportHeight: event.size.height,
        contentHeight: event.contentSize.height,
        visibleCount: visibleMatchCount(),
        totalCount: outcome.matches.length,
      })
    ) {
      return;
    }
    showMoreContentMatches();
  };

  const toggleSearchGroup = (path: string, focusHeader: boolean) => {
    collapsedSearchGroups.update((current) => {
      const next = { ...current };
      if (next[path] === true) delete next[path];
      else next[path] = true;
      return next;
    });
    if (focusHeader) {
      groupHeaderRefs.get(path)?.focus();
      queueMicrotask(() => {
        if (!hasCurrentSearchOutcome()) return;
        groupHeaderRefs.get(path)?.focus();
      });
    }
  };

  const expandSearchGroup = (path: string) => {
    if (collapsedSearchGroups()[path] !== true) return;
    collapsedSearchGroups.update((current) => {
      if (current[path] !== true) return current;
      const next = { ...current };
      delete next[path];
      return next;
    });
  };

  const revealResultRow = (key: string, focus: boolean, attempts = 0) => {
    queueMicrotask(() => {
      if (!hasCurrentSearchOutcome()) return;
      const row = resultRowRefs.get(key);
      if (row !== undefined && row !== null) {
        if (pendingResultReveal?.key === key) pendingResultReveal = null;
        row.reveal({ vertical: "nearest", animated: false });
        if (focus) row.focus();
        return;
      }
      if (pendingResultReveal?.key === key && attempts < 3) {
        revealResultRow(key, focus, attempts + 1);
      }
    });
  };

  /**
   * `restoreHighlight` reruns a search reopened from saved view state: it keeps
   * the restored group collapse and match window, and highlights the saved row
   * (by key, else by clamped index) instead of the first result.
   */
  const performSearch = async (
    request: FilesSearchRequest,
    restoreHighlight?: { readonly key: string | null; readonly index: number | null },
  ) => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = getContextEpoch();
    const mine = ++searchGeneration;
    abort();
    const controller = new AbortController();
    searchController = controller;
    restoringHighlight = restoreHighlight ?? null;
    const initialHighlight = (outcome: FilesSearchOutcome, count: number): number | null => {
      if (count <= 0) return null;
      if (restoreHighlight === undefined) return 0;
      for (let index = 0; index < count; index += 1) {
        if (searchOutcomeRowKey(outcome, index) === restoreHighlight.key) return index;
      }
      return resolveSearchHighlightIndex(restoreHighlight.index, count);
    };
    const sameRequest = searchOutcome()?.requestKey === request.key;
    if (!sameRequest && restoreHighlight === undefined) {
      searchOutcome.set(null);
      searchHighlight.set(null);
      visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
      collapsedSearchGroups.set({});
      pendingResultReveal = null;
    }
    searching.set(true);
    searchError.set(null);
    try {
      if (request.mode === "files") {
        const result = await registry.searchFileEntries(
          env,
          tid,
          request.query,
          ENTRY_SEARCH_LIMIT,
          controller.signal,
          request.entryFilter,
        );
        if (
          controller.signal.aborted ||
          mine !== searchGeneration ||
          !isCurrentContext(env, tid, epoch)
        ) {
          return;
        }
        const query = result.query.trim() === "" ? request.query : result.query.trim();
        const outcome: FilesSearchOutcome = {
          kind: "files",
          requestKey: request.key,
          query,
          matches: result.matches,
          truncated: result.truncated,
        };
        searchOutcome.set(outcome);
        searchHighlight.set(initialHighlight(outcome, outcome.matches.length));
      } else if (request.mode === "content") {
        const result = await registry.searchFiles(
          env,
          tid,
          request.query,
          controller.signal,
          { ...request.contentOptions },
        );
        if (
          controller.signal.aborted ||
          mine !== searchGeneration ||
          !isCurrentContext(env, tid, epoch)
        ) {
          return;
        }
        const outcome: FilesSearchOutcome = {
          kind: "content",
          regexFallbackError: result.regexFallbackError,
          requestKey: request.key,
          query: request.query,
          matches: result.matches,
          truncated: result.truncated,
        };
        if (restoreHighlight === undefined) visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
        searchOutcome.set(outcome);
        searchHighlight.set(initialHighlight(outcome, outcome.matches.length));
      } else {
        const ignoredQuery = request.query === "" ? undefined : request.query;
        const result = await registry.listIgnoredFiles(
          env,
          tid,
          ignoredQuery,
          IGNORED_FILES_LIMIT,
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          mine !== searchGeneration ||
          !isCurrentContext(env, tid, epoch)
        ) {
          return;
        }
        const outcome: FilesSearchOutcome = {
          kind: "ignored",
          requestKey: request.key,
          query: request.query,
          files: result.files,
          truncated: result.truncated,
        };
        searchOutcome.set(outcome);
        searchHighlight.set(initialHighlight(outcome, outcome.files.length));
      }
      if (mine === searchGeneration) restoringHighlight = null;
    } catch (searchFailure) {
      if (
        controller.signal.aborted ||
        mine !== searchGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      if (!sameRequest) {
        searchOutcome.set(null);
        searchHighlight.set(null);
      }
      searchError.set(describeError(searchFailure));
    } finally {
      if (searchController === controller) searchController = null;
      if (
        !controller.signal.aborted &&
        mine === searchGeneration &&
        isCurrentContext(env, tid, epoch)
      ) {
        searching.set(false);
        const restored = searchOutcome();
        const index = searchHighlight();
        if (restoreHighlight !== undefined && restored !== null && index !== null) {
          if (restored.kind === "content") {
            visibleMatchCount.set(visibleMatchWindowForSelection(visibleMatchCount(), index));
          }
          const key = searchOutcomeRowKey(restored, index);
          if (key !== null) {
            pendingResultReveal = { key, focus: false };
            revealResultRow(key, false);
          }
        }
      }
    }
  };

  const runSearch = async () => {
    const request = currentSearchRequest();
    if (request === null) {
      clearSearchResults();
      return;
    }
    await performSearch(request);
  };

  const setSearchMode = (mode: FilesSearchMode) => {
    if (searchMode() === mode) return;
    searchMode.set(mode);
    searchHighlight.set(null);
    clearSearchResults();
    if (normalizeSearchQuery(searchQuery()) !== "" || mode === "ignored") {
      void runSearch();
    }
  };

  const handleSearchModeChange = (value: string) => {
    if (value === "files" || value === "content" || value === "ignored") {
      setSearchMode(value);
    }
  };

  const handleEntryModeChange = (value: string | null) => {
    if (
      value !== "all" &&
      value !== "file" &&
      value !== "directory" &&
      value !== "image"
    ) {
      return;
    }
    if (value === entryMode()) return;
    entryMode.set(value);
    clearSearchResults();
    void runSearch();
  };

  const rerunContentSearch = () => {
    searchHighlight.set(null);
    if (searchMode() === "content" && normalizeSearchQuery(searchQuery()) !== "") {
      void runSearch();
    }
  };

  const toggleCaseSensitive = () => {
    searchCaseSensitive.update((c) => !c);
    rerunContentSearch();
  };

  const toggleWholeWord = () => {
    searchWholeWord.update((c) => !c);
    rerunContentSearch();
  };

  const toggleRegex = () => {
    searchRegex.update((c) => !c);
    rerunContentSearch();
  };

  const clearSearch = () => {
    searchQuery.set("");
    clearSearchResults();
  };

  const handleSearchQueryChange = (value: string) => {
    searchQuery.set(value);
    searchHighlight.set(null);
    if (value.trim() === "") {
      if (searchMode() === "ignored") void runSearch();
      else clearSearchResults();
    }
  };

  const activateSearchResultAt = (index: number | null) => {
    const outcome = searchOutcome();
    if (outcome === null || index === null) return;
    if (outcome.kind === "files") {
      const entry = outcome.matches[index];
      if (entry === undefined) return;
      if (entry.isDir) onRevealDirectory(entry.path);
      else onOpenFile(entry.path);
      return;
    }
    if (outcome.kind === "content") {
      const match = outcome.matches[index];
      if (match === undefined) return;
      onOpenFile(match.path, match.line);
      return;
    }
    const file = outcome.files[index];
    if (file !== undefined) onOpenFile(file.path);
  };

  const moveResultHighlight = (delta: number, focusRow = false) => {
    if (searchImeComposing() || !hasCurrentSearchOutcome()) return;
    const count = searchResultCount();
    if (count <= 0) return;
    const next = moveSearchHighlight(resolvedSearchHighlight(), delta, count);
    if (next === null) return;
    const outcome = searchOutcome();
    const key = outcome === null ? null : searchOutcomeRowKey(outcome, next);
    if (outcome?.kind === "content") {
      visibleMatchCount.set(visibleMatchWindowForSelection(visibleMatchCount(), next));
      const target = outcome.matches[next];
      if (target !== undefined) expandSearchGroup(target.path);
    }
    searchHighlight.set(next);
    if (key === null) return;
    pendingResultReveal = { key, focus: focusRow };
    revealResultRow(key, focusRow);
  };

  const handleSearchEscape = () => {
    if (searchImeComposing()) return;
    searchQuery.set("");
    clearSearchResults();
    searchImeComposing.set(false);
    searchInputRef?.blur();
  };

  const handleSearchResultKeyDown = (event: SearchResultKeyEvent) => {
    if (event.isComposing === true || event.keyCode === 229 || searchImeComposing()) return;
    if (event.key === "ArrowDown") {
      event.preventDefault?.();
      moveResultHighlight(1, true);
    } else if (event.key === "ArrowUp") {
      event.preventDefault?.();
      moveResultHighlight(-1, true);
    } else if (event.key === "Escape") {
      event.preventDefault?.();
      handleSearchEscape();
    }
  };

  const handleSearchSubmit = () => {
    if (searchImeComposing()) return;
    const outcome = searchOutcome();
    const request = currentSearchRequest();
    if (outcome !== null && request !== null && outcome.requestKey === request.key) {
      const index = resolvedSearchHighlight();
      if (index !== null && searchResultCount() > 0) {
        activateSearchResultAt(index);
        return;
      }
    }
    void runSearch();
  };

  const restoreView = (saved: FilesViewState) => {
    searchQuery.set(saved.searchQuery);
    searchMode.set(saved.searchMode);
    entryMode.set(saved.entryMode);
    searchCaseSensitive.set(saved.caseSensitive);
    searchWholeWord.set(saved.wholeWord);
    searchRegex.set(saved.regex);
    collapsedSearchGroups.set(
      Object.fromEntries(saved.collapsedSearchGroups.map((path) => [path, true])),
    );
    visibleMatchCount.set(saved.visibleMatchCount);
    const request = currentSearchRequest();
    if (saved.searchShown && request !== null) {
      void performSearch(request, { key: saved.highlightKey, index: saved.highlightIndex });
    }
  };

  const knownIgnoredFileSizeBytes = (path: string): number | undefined => {
    const outcome = searchOutcome();
    if (outcome?.kind !== "ignored") return undefined;
    return outcome.files.find((entry) => entry.path === path)?.byteLength;
  };

  const snapshotViewState = (): FilesSearchViewSnapshot => {
    const outcome = searchOutcome();
    const count =
      outcome === null
        ? 0
        : outcome.kind === "ignored"
          ? outcome.files.length
          : outcome.matches.length;
    const highlight =
      outcome === null ? null : resolveSearchHighlightIndex(searchHighlight(), count);
    const pending = outcome === null ? restoringHighlight : null;
    const collapsed = collapsedSearchGroups();
    return {
      searchQuery: searchQuery(),
      searchMode: searchMode(),
      entryMode: entryMode(),
      caseSensitive: searchCaseSensitive(),
      wholeWord: searchWholeWord(),
      regex: searchRegex(),
      searchShown: searching() || searchError() !== null || outcome !== null,
      highlightKey:
        pending?.key ??
        (outcome === null || highlight === null ? null : searchOutcomeRowKey(outcome, highlight)),
      highlightIndex: pending?.index ?? highlight,
      collapsedSearchGroups: Object.keys(collapsed).filter((path) => collapsed[path] === true),
      visibleMatchCount: visibleMatchCount(),
    };
  };

  return {
    searchQuery,
    searchMode,
    entryMode,
    searchCaseSensitive,
    searchWholeWord,
    searchRegex,
    searchOutcome,
    searchHighlight,
    visibleMatchCount,
    contentResultsWidth,
    collapsedSearchGroups,
    searching,
    searchError,
    searchInputFocused,
    searchImeComposing,
    currentSearchRequest,
    searchActive,
    searchResultCount,
    resolvedSearchHighlight,
    hasCurrentSearchOutcome,
    fileOutcome,
    contentOutcome,
    contentMatchCounts,
    visibleContentMatchGroups,
    contentLineNumberWidth,
    compactContentGroupHeader,
    regexWarning,
    ignoredOutcome,
    searchHeaderLabel,
    searchCountLabel,
    searchEmptyLabel,
    searchTruncatedNote,
    searchPlaceholder,
    setSearchInputRef: (ref) => {
      searchInputRef = ref;
    },
    setResultRowRef: (key, el) => {
      if (el === null || el === undefined) {
        resultRowRefs.delete(key);
        return;
      }
      resultRowRefs.set(key, el);
      if (pendingResultReveal?.key === key) {
        const focus = pendingResultReveal.focus;
        pendingResultReveal = null;
        queueMicrotask(() => {
          if (!hasCurrentSearchOutcome()) return;
          const row = resultRowRefs.get(key);
          row?.reveal({ vertical: "nearest", animated: false });
          if (focus) row?.focus();
        });
      }
    },
    setGroupHeaderRef: (path, el) => {
      if (el === null || el === undefined) groupHeaderRefs.delete(path);
      else groupHeaderRefs.set(path, el);
    },
    reset,
    abort,
    dispose,
    clearSearchResults,
    clearSearch,
    showMoreContentMatches,
    handleFilesScroll,
    toggleSearchGroup,
    expandSearchGroup,
    performSearch,
    runSearch,
    setSearchMode,
    handleSearchModeChange,
    handleEntryModeChange,
    toggleCaseSensitive,
    toggleWholeWord,
    toggleRegex,
    rerunContentSearch,
    handleSearchQueryChange,
    activateSearchResultAt,
    moveResultHighlight,
    handleSearchEscape,
    handleSearchResultKeyDown,
    handleSearchSubmit,
    restoreView,
    knownIgnoredFileSizeBytes,
    snapshotViewState,
  };
}
