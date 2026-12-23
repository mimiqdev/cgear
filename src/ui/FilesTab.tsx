import {
  cleanup,
  computed,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  View,
  type InputRef,
  type ViewRef,
} from "nsh";
import { Button, Input } from "nsh/base";

import type {
  FileContent,
  FileEntry,
  FileWriteRequest,
  FileWriteResult,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  buildFilesSearchRequest,
  buildSearchPreviewSegments,
  contentSearchFileCount,
  countTextLines,
  ENTRY_SEARCH_LIMIT,
  formatByteLength,
  IGNORED_FILES_LIMIT,
  moveSearchHighlight,
  normalizeSearchQuery,
  resolveLineSelection,
  resolveSearchHighlightIndex,
  type FilesSearchMode,
  type FilesSearchOutcome,
  type FilesSearchRequest,
} from "./filesSearch";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

export interface FilesTabProps {
  registry: ClientRegistry;
  requestedFilePath?: string | null;
  requestedFileLine?: number;
  onFileOpened?: () => void;
}

const CODE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "rs",
  "js",
  "json",
  "css",
  "md",
  "toml",
]);

function fileIconName(name: string): "fileCode" | "file" {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "file";
  const extension = name.slice(dot + 1).toLowerCase();
  return CODE_FILE_EXTENSIONS.has(extension) ? "fileCode" : "file";
}

function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  const next = entries.slice();
  next.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

function formatFileQuoteSnippet(
  path: string,
  startLine: number,
  endLine: number,
  excerpt: string,
  note: string,
): string {
  const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  const ticks = excerpt.match(/`+/g) ?? [];
  let maxTicks = 2;
  for (const run of ticks) {
    if (run.length > maxTicks) maxTicks = run.length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const header = `> \`${path}:${rangeLabel}\``;
  const trimmedNote = note.trim();
  if (trimmedNote === "") {
    return `${header}\n${fence}\n${excerpt}\n${fence}`;
  }
  return `${header}\n${fence}\n${excerpt}\n${fence}\n${trimmedNote}`;
}

function locateExcerptLineRange(
  content: string,
  selected: string,
): { startLine: number; endLine: number } | null {
  if (selected === "") return null;
  const index = content.indexOf(selected);
  if (index === -1) return null;
  const before = content.slice(0, index);
  const startLine = before.split("\n").length;
  const endLine = startLine + selected.split("\n").length - 1;
  return { startLine, endLine };
}

interface FilesBrowserSelectionLike {
  toString?: () => string;
}

interface FilesActiveElementLike {
  tagName?: string;
  value?: unknown;
  selectionStart?: unknown;
  selectionEnd?: unknown;
}

interface FilesBrowserGlobal {
  document?: { activeElement?: FilesActiveElementLike | null } | null;
  getSelection?: () => FilesBrowserSelectionLike | string | null | undefined;
}

function readFileSelection(
  content: string,
): { text: string; startLine: number; endLine: number } | null {
  try {
    const host = globalThis as unknown as FilesBrowserGlobal;
    const active = host.document?.activeElement ?? null;
    const tag = active?.tagName?.toUpperCase() ?? "";
    if (
      (tag === "TEXTAREA" || tag === "INPUT") &&
      typeof active?.value === "string" &&
      active.value === content &&
      typeof active.selectionStart === "number" &&
      typeof active.selectionEnd === "number" &&
      active.selectionEnd > active.selectionStart
    ) {
      const selected = content.slice(active.selectionStart, active.selectionEnd);
      if (selected.trim() !== "") {
        const before = content.slice(0, active.selectionStart);
        const startLine = before.split("\n").length;
        const endLine = startLine + selected.split("\n").length - 1;
        return { text: selected, startLine, endLine };
      }
    }
    if (tag === "INPUT" || tag === "TEXTAREA") return null;
    const selection = host.getSelection?.();
    if (selection === null || selection === undefined) return null;
    const raw =
      typeof selection === "string"
        ? selection
        : typeof selection.toString === "function"
          ? selection.toString()
          : "";
    if (typeof raw !== "string" || raw.trim() === "") return null;
    const range = locateExcerptLineRange(content, raw);
    if (range === null) return null;
    return { text: raw, startLine: range.startLine, endLine: range.endLine };
  } catch {
    return null;
  }
}

interface TreeRow {
  readonly key: string;
  readonly kind: "entry" | "note";
  readonly name: string;
  readonly path: string;
  readonly depth: number;
  readonly isDir: boolean;
  readonly expanded: boolean;
  readonly isError: boolean;
  readonly isCode: boolean;
}

function searchOutcomeRowKey(outcome: FilesSearchOutcome, index: number): string | null {
  if (outcome.kind === "files") {
    const entry = outcome.matches[index];
    return entry === undefined ? null : `files:${entry.path}`;
  }
  if (outcome.kind === "content") {
    const match = outcome.matches[index];
    return match === undefined
      ? null
      : `content:${match.path}:${match.line}:${index}`;
  }
  const file = outcome.files[index];
  return file === undefined ? null : `ignored:${file.path}`;
}

export function FilesTab(props: FilesTabProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());

  // Directory contents are cached per workspace-relative directory path.
  // The workspace root uses the empty string as its key.
  const childrenByDir = signal<Record<string, FileEntry[]>>({});
  const expandedDirs = signal<Record<string, boolean>>({});
  const loadingDirs = signal<Record<string, boolean>>({});
  const dirErrors = signal<Record<string, string>>({});

  const rootEntries = computed(() => childrenByDir()[""] ?? null);
  const rootError = computed(() => dirErrors()[""] ?? null);
  const rootLoading = computed(() => loadingDirs()[""] === true);
  const treeLoading = computed(() =>
    Object.values(loadingDirs()).some((loading) => loading === true),
  );

  const searchQuery = signal("");
  const searchMode = signal<FilesSearchMode>("files");
  const searchCaseSensitive = signal(false);
  const searchWholeWord = signal(false);
  const searchRegex = signal(false);
  const searchOutcome = signal<FilesSearchOutcome | null>(null);
  const searchHighlight = signal<number | null>(null);
  const searching = signal(false);
  const searchError = signal<string | null>(null);
  const searchInputFocused = signal(false);
  const searchImeComposing = signal(false);

  const currentSearchRequest = computed(() =>
    buildFilesSearchRequest({
      mode: searchMode(),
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

  const openedFile = signal<FileContent | null>(null);
  const editorValue = signal("");
  const fileLoading = signal(false);
  const fileError = signal<string | null>(null);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  const saveStatus = signal<string | null>(null);
  const conflict = signal<FileWriteResult | null>(null);
  const revealLine = signal<number | null>(null);
  const quoteOpen = signal(false);
  const quoteStartLine = signal("1");
  const quoteEndLine = signal("1");
  const quoteNote = signal("");
  const quoting = signal(false);

  let contextEpoch = 0;
  let mounted = true;
  let treeGeneration = 0;
  let searchGeneration = 0;
  let fileGeneration = 0;
  let saveGeneration = 0;
  let quoteGeneration = 0;
  let lastContext = "";
  let lastRequestedPath: string | null = null;
  let searchController: AbortController | null = null;
  let fileController: AbortController | null = null;
  let searchInputRef: InputRef | null = null;
  let editorInputRef: InputRef | null = null;
  const treeControllers = new Map<string, AbortController>();
  const resultRowRefs = new Map<string, ViewRef>();

  const isCurrentContext = (env: string, tid: string, epoch: number) =>
    mounted && epoch === contextEpoch && environmentId() === env && threadId() === tid;
  const abortTreeRequests = () => {
    for (const controller of treeControllers.values()) controller.abort();
    treeControllers.clear();
  };
  const abortSearchRequest = () => {
    searchController?.abort();
    searchController = null;
  };
  const abortFileRequest = () => {
    fileController?.abort();
    fileController = null;
  };

  cleanup(() => {
    mounted = false;
    abortTreeRequests();
    abortSearchRequest();
    abortFileRequest();
    resultRowRefs.clear();
    searchInputRef = null;
    editorInputRef = null;
  });

  const resetFileState = () => {
    fileGeneration += 1;
    saveGeneration += 1;
    quoteGeneration += 1;
    abortFileRequest();
    openedFile.set(null);
    editorValue.set("");
    fileLoading.set(false);
    fileError.set(null);
    saving.set(false);
    saveError.set(null);
    saveStatus.set(null);
    conflict.set(null);
    revealLine.set(null);
    quoteOpen.set(false);
    quoteStartLine.set("1");
    quoteEndLine.set("1");
    quoteNote.set("");
    quoting.set(false);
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

  const loadDirectory = async (env: string, tid: string, dir: string | null) => {
    const key = dir ?? "";
    const epoch = contextEpoch;
    const generation = treeGeneration;
    treeControllers.get(key)?.abort();
    const controller = new AbortController();
    treeControllers.set(key, controller);
    setDirectoryLoading(key, true);
    clearDirectoryError(key);
    try {
      const list = await props.registry.listFiles(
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
      const message = describeError(listError);
      dirErrors.update((errors) => ({ ...errors, [key]: message }));
      if (key === "") {
        childrenByDir.update((cache) => ({ ...cache, [key]: [] }));
      }
    } finally {
      if (treeControllers.get(key) === controller) {
        treeControllers.delete(key);
      }
      if (
        !controller.signal.aborted &&
        generation === treeGeneration &&
        isCurrentContext(env, tid, epoch)
      ) {
        setDirectoryLoading(key, false);
      }
    }
  };

  const toggleDirectory = (dir: string) => {
    const wasExpanded = expandedDirs()[dir] === true;
    expandedDirs.update((current) => ({ ...current, [dir]: !wasExpanded }));
    if (wasExpanded) return;
    if (childrenByDir()[dir] !== undefined) return;
    if (loadingDirs()[dir] === true) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    void loadDirectory(env, tid, dir);
  };

  const expandAncestors = (path: string) => {
    const segments = path.split("/").filter((segment) => segment !== "");
    if (segments.length <= 1) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const nextExpanded = { ...expandedDirs() };
    const cache = childrenByDir();
    const loading = loadingDirs();
    let ancestor = "";
    for (const segment of segments.slice(0, -1)) {
      ancestor = ancestor === "" ? segment : `${ancestor}/${segment}`;
      nextExpanded[ancestor] = true;
      if (cache[ancestor] === undefined && loading[ancestor] !== true) {
        void loadDirectory(env, tid, ancestor);
      }
    }
    expandedDirs.set(nextExpanded);
  };

  const clearSearchResults = () => {
    searchGeneration += 1;
    abortSearchRequest();
    searchOutcome.set(null);
    searchHighlight.set(null);
    searchError.set(null);
    searching.set(false);
  };

  const performSearch = async (request: FilesSearchRequest) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = contextEpoch;
    const mine = ++searchGeneration;
    abortSearchRequest();
    const controller = new AbortController();
    searchController = controller;
    const sameRequest = searchOutcome()?.requestKey === request.key;
    if (!sameRequest) {
      searchOutcome.set(null);
      searchHighlight.set(null);
    }
    searching.set(true);
    searchError.set(null);
    try {
      if (request.mode === "files") {
        const result = await props.registry.searchFileEntries(
          env,
          tid,
          request.query,
          ENTRY_SEARCH_LIMIT,
          controller.signal,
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
        searchHighlight.set(outcome.matches.length > 0 ? 0 : null);
      } else if (request.mode === "content") {
        const result = await props.registry.searchFiles(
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
          requestKey: request.key,
          query: request.query,
          matches: result.matches,
          truncated: result.truncated,
        };
        searchOutcome.set(outcome);
        searchHighlight.set(outcome.matches.length > 0 ? 0 : null);
      } else {
        const ignoredQuery = request.query === "" ? undefined : request.query;
        const result = await props.registry.listIgnoredFiles(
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
        searchHighlight.set(outcome.files.length > 0 ? 0 : null);
      }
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

  const rerunContentSearch = () => {
    searchHighlight.set(null);
    if (searchMode() === "content" && normalizeSearchQuery(searchQuery()) !== "") {
      void runSearch();
    }
  };

  const toggleCaseSensitive = () => {
    searchCaseSensitive.update((current) => !current);
    rerunContentSearch();
  };

  const toggleWholeWord = () => {
    searchWholeWord.update((current) => !current);
    rerunContentSearch();
  };

  const toggleRegex = () => {
    searchRegex.update((current) => !current);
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
      if (searchMode() === "ignored") {
        void runSearch();
      } else {
        clearSearchResults();
      }
    }
  };

  const openFile = async (path: string, targetLine: number | null = null) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = contextEpoch;
    const mine = ++fileGeneration;
    abortFileRequest();
    const controller = new AbortController();
    fileController = controller;
    saveGeneration += 1;
    saving.set(false);
    fileLoading.set(true);
    fileError.set(null);
    saveError.set(null);
    saveStatus.set(null);
    conflict.set(null);
    revealLine.set(null);
    quoteOpen.set(false);
    quoteNote.set("");
    try {
      const file = await props.registry.readFile(env, tid, path, controller.signal);
      if (
        controller.signal.aborted ||
        mine !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      openedFile.set(file);
      editorValue.set(file.content);
      const totalLines = countTextLines(file.content);
      quoteStartLine.set("1");
      quoteEndLine.set(String(Math.min(totalLines, 20)));
      if (
        targetLine !== null &&
        file.binary !== true &&
        Number.isFinite(targetLine)
      ) {
        if (file.truncated && targetLine > totalLines) {
          fileError.set("Match is beyond the first 1 MiB of this file.");
          return;
        }
        const selection = resolveLineSelection(file.content, targetLine);
        revealLine.set(selection.line);
        queueMicrotask(() => {
          if (
            mine !== fileGeneration ||
            controller.signal.aborted ||
            !isCurrentContext(env, tid, epoch)
          ) {
            return;
          }
          const current = openedFile();
          if (current === null || current.path !== file.path || current.binary) return;
          const currentSelection = resolveLineSelection(editorValue(), selection.line);
          editorInputRef?.setSelection(currentSelection.start, currentSelection.end);
          editorInputRef?.focus();
          editorInputRef?.reveal({ vertical: "nearest", animated: false });
        });
      }
    } catch (readError) {
      if (
        controller.signal.aborted ||
        mine !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      fileError.set(describeError(readError));
    } finally {
      if (fileController === controller) fileController = null;
      if (
        !controller.signal.aborted &&
        mine === fileGeneration &&
        isCurrentContext(env, tid, epoch)
      ) {
        fileLoading.set(false);
      }
    }
  };

  const activateSearchResultAt = (index: number | null) => {
    const outcome = searchOutcome();
    if (outcome === null || index === null) return;
    if (outcome.kind === "files") {
      const entry = outcome.matches[index];
      if (entry === undefined) return;
      if (entry.isDir) revealDirectory(entry.path);
      else void openFile(entry.path);
      return;
    }
    if (outcome.kind === "content") {
      const match = outcome.matches[index];
      if (match === undefined) return;
      void openFile(match.path, match.line);
      return;
    }
    const file = outcome.files[index];
    if (file !== undefined) void openFile(file.path);
  };

  const moveResultHighlight = (delta: number) => {
    if (searchImeComposing()) return;
    if (!hasCurrentSearchOutcome()) return;
    const count = searchResultCount();
    if (count <= 0) return;
    const next = moveSearchHighlight(resolvedSearchHighlight(), delta, count);
    if (next === null) return;
    searchHighlight.set(next);
    const outcome = searchOutcome();
    const key = outcome === null ? null : searchOutcomeRowKey(outcome, next);
    if (key === null) return;
    queueMicrotask(() => {
      if (!hasCurrentSearchOutcome()) return;
      resultRowRefs.get(key)?.reveal({ vertical: "nearest", animated: false });
    });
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

  const handleSearchEscape = () => {
    if (searchImeComposing()) return;
    searchQuery.set("");
    clearSearchResults();
    searchImeComposing.set(false);
    searchInputRef?.blur();
  };

  const revealDirectory = (dirPath: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    clearSearch();
    expandAncestors(`${dirPath}/_`);
  };

  const refreshCurrent = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (searchActive()) {
      if (currentSearchRequest() !== null) {
        void runSearch();
        return;
      }
      clearSearchResults();
    }
    treeGeneration += 1;
    abortTreeRequests();
    const expanded = Object.keys(expandedDirs()).filter(
      (dir) => expandedDirs()[dir] === true,
    );
    childrenByDir.set({});
    loadingDirs.set({});
    dirErrors.set({});
    void loadDirectory(env, tid, null);
    for (const dir of expanded) {
      void loadDirectory(env, tid, dir);
    }
  };

  const save = async (confirmConflict = false) => {
    const env = environmentId();
    const tid = threadId();
    const file = openedFile();
    if (env === null || tid === null || file === null || file.binary || file.truncated || saving()) {
      return;
    }
    const epoch = contextEpoch;
    const mineFile = fileGeneration;
    const mineSave = ++saveGeneration;
    const content = editorValue();
    saving.set(true);
    saveError.set(null);
    saveStatus.set(null);
    try {
      // Confirmation only covers the disk snapshot shown in this editor.
      const reviewed = conflict();
      if (confirmConflict && (reviewed?.path !== file.path || reviewed.diskContent == null)) return;
      const expectedSha256 = confirmConflict ? reviewed?.sha256 : file.sha256;
      if (!expectedSha256) throw new Error("Reload the file before saving. Disk revision missing.");
      const request: FileWriteRequest = { path: file.path, content, expectedSha256 };
      const result = await props.registry.writeFile(env, tid, request);
      if (
        mineSave !== saveGeneration ||
        mineFile !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      if (result.conflict) {
        conflict.set(result);
        return;
      }
      conflict.set(null);
      openedFile.set({ ...file, content, sha256: result.sha256 });
      saveStatus.set(editorValue() === content ? `Saved ${result.path}` : "Newer edits are still unsaved.");
    } catch (writeError) {
      if (
        mineSave !== saveGeneration ||
        mineFile !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      saveError.set(describeError(writeError));
    } finally {
      if (
        mineSave === saveGeneration &&
        mineFile === fileGeneration &&
        isCurrentContext(env, tid, epoch)
      ) {
        saving.set(false);
      }
    }
  };

  const reloadFromDisk = () => {
    const file = openedFile();
    if (file === null) return;
    conflict.set(null);
    void openFile(file.path);
  };

  const appendQuoteToDraft = async (
    path: string,
    startLine: number,
    endLine: number,
    excerpt: string,
    note: string,
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || quoting()) return;
    const epoch = contextEpoch;
    const mineQuote = ++quoteGeneration;
    const snippet = formatFileQuoteSnippet(path, startLine, endLine, excerpt, note);
    const existing = props.registry.getDraft(env, tid);
    const nextDraft =
      existing.trim() === ""
        ? `${snippet}\n\n`
        : `${existing.trimEnd()}\n\n${snippet}\n\n`;
    quoting.set(true);
    saveError.set(null);
    try {
      await props.registry.setDraft(env, tid, nextDraft);
      if (mineQuote !== quoteGeneration || !isCurrentContext(env, tid, epoch)) {
        return;
      }
      saveStatus.set("Quoted to composer");
      quoteOpen.set(false);
      quoteNote.set("");
    } catch (quoteError) {
      if (mineQuote !== quoteGeneration || !isCurrentContext(env, tid, epoch)) {
        return;
      }
      saveError.set(describeError(quoteError));
    } finally {
      if (mineQuote === quoteGeneration && isCurrentContext(env, tid, epoch)) {
        quoting.set(false);
      }
    }
  };

  const handleQuoteButton = () => {
    const file = openedFile();
    if (file === null || file.binary) return;
    const content = editorValue();
    const selected = readFileSelection(content);
    if (selected !== null) {
      void appendQuoteToDraft(
        file.path,
        selected.startLine,
        selected.endLine,
        selected.text,
        "",
      );
      return;
    }
    const nextOpen = !quoteOpen();
    if (nextOpen) {
      const totalLines = countTextLines(content);
      const parsedStart = Number.parseInt(quoteStartLine().trim(), 10);
      const parsedEnd = Number.parseInt(quoteEndLine().trim(), 10);
      if (!Number.isFinite(parsedStart) || parsedStart < 1 || parsedStart > totalLines) {
        quoteStartLine.set("1");
      }
      if (!Number.isFinite(parsedEnd) || parsedEnd < 1 || parsedEnd > totalLines) {
        quoteEndLine.set(String(Math.min(totalLines, 20)));
      }
    }
    quoteOpen.set(nextOpen);
  };

  const insertQuoteRange = () => {
    const file = openedFile();
    if (file === null || file.binary) return;
    const lines = editorValue().split("\n");
    const totalLines = Math.max(1, lines.length);
    const rawStart = Number.parseInt(quoteStartLine().trim(), 10);
    const rawEnd = Number.parseInt(quoteEndLine().trim(), 10);
    let startLine = Number.isFinite(rawStart) ? Math.min(totalLines, Math.max(1, rawStart)) : 1;
    let endLine = Number.isFinite(rawEnd) ? Math.min(totalLines, Math.max(1, rawEnd)) : startLine;
    if (startLine > endLine) {
      const swap = startLine;
      startLine = endLine;
      endLine = swap;
    }
    const excerpt = lines.slice(startLine - 1, endLine).join("\n");
    void appendQuoteToDraft(file.path, startLine, endLine, excerpt, quoteNote());
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const contextKey = `${env ?? ""}:${tid ?? ""}`;
    if (contextKey === lastContext) return;
    lastContext = contextKey;
    contextEpoch += 1;
    treeGeneration += 1;
    searchGeneration += 1;
    abortTreeRequests();
    abortSearchRequest();
    abortFileRequest();
    childrenByDir.set({});
    expandedDirs.set({});
    loadingDirs.set({});
    dirErrors.set({});
    searchQuery.set("");
    searchMode.set("files");
    searchCaseSensitive.set(false);
    searchWholeWord.set(false);
    searchRegex.set(false);
    searchOutcome.set(null);
    searchHighlight.set(null);
    searching.set(false);
    searchError.set(null);
    searchImeComposing.set(false);
    resultRowRefs.clear();
    lastRequestedPath = null;
    resetFileState();
    if (env !== null && tid !== null) {
      void loadDirectory(env, tid, null);
    }
  });

  effect(() => {
    const requested = props.requestedFilePath ?? null;
    if (requested === null) {
      lastRequestedPath = null;
      return;
    }
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const target = JSON.stringify([requested, props.requestedFileLine]);
    if (target === lastRequestedPath) return;
    lastRequestedPath = target;
    const epoch = contextEpoch;
    expandAncestors(requested);
    void openFile(requested, props.requestedFileLine ?? null).finally(() => {
      if (lastRequestedPath === target && contextEpoch === epoch) {
        props.onFileOpened?.();
      }
    });
  });

  effect(() => {
    if (!searchInputFocused()) return;
    const unbinders = [
      keymap.bind("down", () => moveResultHighlight(1), {
        when: "always",
        overFocused: true,
      }),
      keymap.bind("up", () => moveResultHighlight(-1), {
        when: "always",
        overFocused: true,
      }),
      keymap.bind("escape", handleSearchEscape, {
        when: "always",
        overFocused: true,
      }),
    ];
    cleanup(() => {
      for (const unbind of unbinders) unbind();
    });
  });

  const treeRows = computed<TreeRow[]>(() => {
    const cache = childrenByDir();
    const expanded = expandedDirs();
    const loading = loadingDirs();
    const errors = dirErrors();
    const rows: TreeRow[] = [];

    const appendDirectory = (dirKey: string, depth: number) => {
      const entries = cache[dirKey];
      if (entries === undefined) {
        if (loading[dirKey] === true) {
          if (depth > 0) {
            rows.push({
              key: `note:loading:${dirKey}`,
              kind: "note",
              name: "Loading…",
              path: dirKey,
              depth,
              isDir: false,
              expanded: false,
              isError: false,
              isCode: false,
            });
          }
        } else if (errors[dirKey] !== undefined) {
          rows.push({
            key: `note:error:${dirKey}`,
            kind: "note",
            name: errors[dirKey] ?? "Could not list folder.",
            path: dirKey,
            depth,
            isDir: false,
            expanded: false,
            isError: true,
            isCode: false,
          });
        }
        return;
      }
      if (entries.length === 0) {
        if (dirKey !== "") {
          rows.push({
            key: `note:empty:${dirKey}`,
            kind: "note",
            name: "Empty folder",
            path: dirKey,
            depth,
            isDir: false,
            expanded: false,
            isError: false,
            isCode: false,
          });
        }
        return;
      }
      for (const entry of entries) {
        const isExpanded = entry.isDir && expanded[entry.path] === true;
        rows.push({
          key: `${entry.isDir ? "d" : "f"}:${entry.path}`,
          kind: "entry",
          name: entry.name,
          path: entry.path,
          depth,
          isDir: entry.isDir,
          expanded: isExpanded,
          isError: false,
          isCode: !entry.isDir && fileIconName(entry.name) === "fileCode",
        });
        if (isExpanded) appendDirectory(entry.path, depth + 1);
      }
    };

    appendDirectory("", 0);
    return rows;
  });

  const openConflictContent = computed(() => conflict()?.diskContent ?? null);

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 border-b border-border/60 px-2 py-1.5 gap-1">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Input
            ref={(el) => {
              searchInputRef = el;
            }}
            value={searchQuery()}
            onChange={({ value }) => handleSearchQueryChange(value)}
            onSubmit={handleSearchSubmit}
            onFocus={() => searchInputFocused.set(true)}
            onBlur={() => {
              searchInputFocused.set(false);
              searchImeComposing.set(false);
            }}
            onCompositionChange={({ composing }) => searchImeComposing.set(composing)}
            placeholder={searchPlaceholder()}
            accessibilityLabel="Search workspace files"
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            testID="files-search-input"
            class="h-7 flex-1 min-w-0 bg-transparent px-0 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <If when={searchActive() || searchQuery() !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear search"
              onPress={clearSearch}
              testID="files-search-clear"
            />
          </If>
          <UiIconButton
            icon="search"
            size="xs"
            accessibilityLabel={
              searching()
                ? "Searching files"
                : searchMode() === "ignored"
                  ? "List ignored files"
                  : "Search files"
            }
            disabled={
              searching() ||
              (searchQuery().trim() === "" && searchMode() !== "ignored")
            }
            onPress={() => void runSearch()}
            testID="files-search-submit"
          />
          <UiIconButton
            icon="refresh"
            size="xs"
            accessibilityLabel={
              treeLoading() || searching() ? "Refreshing files" : "Refresh files"
            }
            disabled={treeLoading() || searching()}
            onPress={refreshCurrent}
            testID="files-refresh"
          />
        </View>
        <View class="flex-row items-center gap-1">
          <Button
            onPress={() => setSearchMode("files")}
            selected={searchMode() === "files"}
            accessibilityLabel="Search filenames"
            testID="files-search-mode-files"
            class="h-5 rounded px-1.5 items-center justify-center transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": searchMode() === "files",
              "text-muted-foreground hover:bg-accent/50": searchMode() !== "files",
            }}
          >
            <Text
              class="text-[11px] font-medium"
              classList={{
                "text-foreground": searchMode() === "files",
                "text-muted-foreground": searchMode() !== "files",
              }}
            >
              Files
            </Text>
          </Button>
          <Button
            onPress={() => setSearchMode("content")}
            selected={searchMode() === "content"}
            accessibilityLabel="Search file contents"
            testID="files-search-mode-content"
            class="h-5 rounded px-1.5 items-center justify-center transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": searchMode() === "content",
              "text-muted-foreground hover:bg-accent/50": searchMode() !== "content",
            }}
          >
            <Text
              class="text-[11px] font-medium"
              classList={{
                "text-foreground": searchMode() === "content",
                "text-muted-foreground": searchMode() !== "content",
              }}
            >
              Content
            </Text>
          </Button>
          <Button
            onPress={() => setSearchMode("ignored")}
            selected={searchMode() === "ignored"}
            accessibilityLabel="List git-ignored files"
            testID="files-search-mode-ignored"
            class="h-5 rounded px-1.5 items-center justify-center transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": searchMode() === "ignored",
              "text-muted-foreground hover:bg-accent/50": searchMode() !== "ignored",
            }}
          >
            <Text
              class="text-[11px] font-medium"
              classList={{
                "text-foreground": searchMode() === "ignored",
                "text-muted-foreground": searchMode() !== "ignored",
              }}
            >
              Ignored
            </Text>
          </Button>
          <View class="flex-1" />
          <If when={searchMode() === "content"}>
            <View class="flex-row items-center gap-1">
              <Button
                onPress={toggleCaseSensitive}
                selected={searchCaseSensitive()}
                accessibilityLabel="Case sensitive"
                testID="files-search-case"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchCaseSensitive(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchCaseSensitive(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchCaseSensitive(),
                    "text-muted-foreground": !searchCaseSensitive(),
                  }}
                >
                  Aa
                </Text>
              </Button>
              <Button
                onPress={toggleWholeWord}
                selected={searchWholeWord()}
                accessibilityLabel="Whole word"
                testID="files-search-word"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchWholeWord(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchWholeWord(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchWholeWord(),
                    "text-muted-foreground": !searchWholeWord(),
                  }}
                >
                  W
                </Text>
              </Button>
              <Button
                onPress={toggleRegex}
                selected={searchRegex()}
                accessibilityLabel="Use regular expression"
                testID="files-search-regex"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchRegex(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchRegex(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchRegex(),
                    "text-muted-foreground": !searchRegex(),
                  }}
                >
                  .*
                </Text>
              </Button>
            </View>
          </If>
        </View>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="gap-0.5 p-1.5">
        <UiErrorBanner message={rootError()} />

        <If when={searchActive()}>
          <View class="gap-0.5">
            <View class="flex-row items-center justify-between gap-2 px-2 pb-0.5 pt-1">
              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-muted-foreground">
                {searchHeaderLabel()}
              </Text>
              <If when={searchCountLabel() !== ""}>
                <Text
                  testID="files-search-count"
                  class="shrink-0 text-[11px] font-mono text-muted-foreground/60"
                >
                  {searchCountLabel()}
                </Text>
              </If>
            </View>

            <If when={searchError() !== null}>
              <View
                testID="files-search-error"
                role="alert"
                class="mx-0.5 flex-row items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-red-700 dark:border-red-400/30 dark:text-red-300"
              >
                <Text class="flex-1 text-xs leading-relaxed">{searchError() ?? ""}</Text>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Retry"
                  disabled={searching()}
                  onPress={() => void runSearch()}
                  testID="files-search-retry"
                />
              </View>
            </If>

            <If when={searching() && searchOutcome() === null}>
              <Text
                testID="files-search-loading"
                class="px-2 py-1 text-xs text-muted-foreground"
              >
                Searching…
              </Text>
            </If>

            <If
              when={
                searchOutcome() !== null &&
                !searching() &&
                searchResultCount() === 0 &&
                searchError() === null
              }
            >
              <Text
                testID="files-search-empty"
                class="px-2 py-1 text-xs text-muted-foreground"
              >
                {searchEmptyLabel()}
              </Text>
            </If>

            <If when={fileOutcome()}>
              {(outcome) => (
                <Each of={outcome().matches} key={(entry) => `files:${entry.path}`}>
                  {(entry, index) => {
                    const rowKey = () => `files:${entry().path}`;
                    const highlighted = () =>
                      hasCurrentSearchOutcome() &&
                      resolvedSearchHighlight() === index();
                    return (
                      <Button
                        ref={(el) => {
                          if (el === null || el === undefined) {
                            resultRowRefs.delete(rowKey());
                          } else {
                            resultRowRefs.set(rowKey(), el);
                          }
                        }}
                        selected={highlighted()}
                        onPress={() => {
                          const current = entry();
                          if (current.isDir) revealDirectory(current.path);
                          else void openFile(current.path);
                        }}
                        onMouseEnter={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        onFocusIn={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        accessibilityLabel={
                          entry().isDir
                            ? `Open folder ${entry().path}`
                            : `Open ${entry().path}`
                        }
                        testID={`files-entry-result-${entry().path}`}
                        class="flex-row items-center gap-2 rounded-md px-2 py-1 transition active:opacity-80"
                        classList={{
                          "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                          "hover:bg-accent/60": !highlighted(),
                        }}
                      >
                        <UiIcon
                          name={entry().isDir ? "folder" : fileIconName(entry().name)}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="shrink-0 text-xs font-medium text-foreground">
                          {entry().name}
                        </Text>
                        <If when={entry().path !== entry().name}>
                          <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground/70">
                            {entry().path}
                          </Text>
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              )}
            </If>

            <If when={contentOutcome()}>
              {(outcome) => (
                <Each
                  of={outcome().matches}
                  key={(match, index) => `${match.path}:${match.line}:${index}`}
                >
                  {(match, index) => {
                    const rowKey = () =>
                      `content:${match().path}:${match().line}:${index()}`;
                    const highlighted = () =>
                      hasCurrentSearchOutcome() &&
                      resolvedSearchHighlight() === index();
                    const segments = computed(() =>
                      buildSearchPreviewSegments(match().preview, match().matchRanges),
                    );
                    return (
                      <Button
                        ref={(el) => {
                          if (el === null || el === undefined) {
                            resultRowRefs.delete(rowKey());
                          } else {
                            resultRowRefs.set(rowKey(), el);
                          }
                        }}
                        selected={highlighted()}
                        onPress={() => void openFile(match().path, match().line)}
                        onMouseEnter={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        onFocusIn={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        accessibilityLabel={`Open ${match().path}, line ${match().line}`}
                        testID={`files-search-result-${match().path}:${match().line}`}
                        class="gap-0.5 rounded-md px-2 py-1 transition active:opacity-80"
                        classList={{
                          "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                          "hover:bg-accent/60": !highlighted(),
                        }}
                      >
                        <View class="flex-row items-center gap-2">
                          <UiIcon
                            name={fileIconName(match().path)}
                            class="size-3.5 shrink-0 tint-muted-foreground"
                          />
                          <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                            {match().path}
                          </Text>
                          <Text class="shrink-0 text-xs font-mono text-muted-foreground/60">
                            {`L${match().line}`}
                          </Text>
                        </View>
                        <Text
                          testID={`files-search-preview-${index()}`}
                          class="pl-5 text-xs text-muted-foreground truncate"
                        >
                          <Each
                            of={segments()}
                            key={(segment, partIndex) =>
                              `${segment.start}:${segment.end}:${partIndex}`
                            }
                          >
                            {(segment, partIndex) =>
                              segment().highlighted ? (
                                <Text
                                  testID={`files-search-highlight-${index()}-${partIndex()}`}
                                  class="rounded-xs bg-primary/20 text-foreground"
                                >
                                  {segment().text}
                                </Text>
                              ) : (
                                <Text>{segment().text}</Text>
                              )
                            }
                          </Each>
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              )}
            </If>

            <If when={ignoredOutcome()}>
              {(outcome) => (
                <Each of={outcome().files} key={(file) => `ignored:${file.path}`}>
                  {(file, index) => {
                    const rowKey = () => `ignored:${file().path}`;
                    const highlighted = () =>
                      hasCurrentSearchOutcome() &&
                      resolvedSearchHighlight() === index();
                    return (
                      <Button
                        ref={(el) => {
                          if (el === null || el === undefined) {
                            resultRowRefs.delete(rowKey());
                          } else {
                            resultRowRefs.set(rowKey(), el);
                          }
                        }}
                        selected={highlighted()}
                        onPress={() => void openFile(file().path)}
                        onMouseEnter={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        onFocusIn={() => {
                          if (hasCurrentSearchOutcome()) searchHighlight.set(index());
                        }}
                        accessibilityLabel={`Open ignored file ${file().path}, ${formatByteLength(
                          file().byteLength,
                        )}`}
                        testID={`files-ignored-result-${file().path}`}
                        class="flex-row items-center gap-2 rounded-md px-2 py-1 transition active:opacity-80"
                        classList={{
                          "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                          "hover:bg-accent/60": !highlighted(),
                        }}
                      >
                        <UiIcon
                          name={fileIconName(file().path)}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                          {file().path}
                        </Text>
                        <Text class="shrink-0 text-[11px] font-mono text-muted-foreground/60">
                          {formatByteLength(file().byteLength)}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              )}
            </If>

            <If when={searchTruncatedNote() !== null}>
              <Text
                testID="files-search-truncated"
                class="px-2 pt-1 text-[11px] text-muted-foreground/70"
              >
                {searchTruncatedNote() ?? ""}
              </Text>
            </If>
          </View>
        </If>

        <If when={!searchActive()}>
          <View class="gap-0.5">
            <If
              when={
                rootEntries() !== null &&
                rootEntries()?.length === 0 &&
                rootError() === null
              }
            >
              <Text class="px-2 py-1 text-xs text-muted-foreground">
                This folder is empty.
              </Text>
            </If>
            <If when={rootLoading() && rootEntries() === null && rootError() === null}>
              <Text class="px-2 py-1 text-xs text-muted-foreground">Loading files…</Text>
            </If>
            <Each of={treeRows()} key={(row) => row.key}>
              {(row) => (
                <View class="flex-col">
                  <If when={row().kind === "entry"}>
                    <Button
                      onPress={() => {
                        if (row().isDir) toggleDirectory(row().path);
                        else void openFile(row().path);
                      }}
                      accessibilityLabel={
                        row().isDir
                          ? `${row().expanded ? "Collapse" : "Expand"} folder ${row().name}`
                          : `Open file ${row().path}`
                      }
                      testID={`files-entry-${row().path}`}
                      class="h-7 w-full flex-row items-center gap-1.5 rounded-md transition hover:bg-accent/60 active:opacity-80"
                      classList={{
                        "bg-accent/70": openedFile()?.path === row().path,
                      }}
                      style={{ paddingLeft: 8 + row().depth * 12, paddingRight: 8 }}
                    >
                      <If when={row().isDir}>
                        <UiIcon
                          name={row().expanded ? "chevronDown" : "chevronRight"}
                          class="size-3 shrink-0 tint-muted-foreground/70"
                        />
                        <UiIcon
                          name={row().expanded ? "folderOpen" : "folder"}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                      </If>
                      <If when={!row().isDir}>
                        <View class="size-3 shrink-0" />
                        <UiIcon
                          name={row().isCode ? "fileCode" : "file"}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                      </If>
                      <Text
                        class="flex-1 min-w-0 truncate text-xs text-foreground"
                        classList={{
                          "font-medium": row().isDir || openedFile()?.path === row().path,
                        }}
                      >
                        {row().name}
                      </Text>
                      <If when={row().isDir && loadingDirs()[row().path] === true}>
                        <Text class="shrink-0 text-xs text-muted-foreground/60">…</Text>
                      </If>
                    </Button>
                  </If>
                  <If when={row().kind === "note"}>
                    <View
                      class="h-6 flex-row items-center"
                      style={{ paddingLeft: 8 + row().depth * 12, paddingRight: 8 }}
                    >
                      <Text
                        class="flex-1 min-w-0 truncate text-xs"
                        classList={{
                          "text-red-700 dark:text-red-300 select-text": row().isError,
                          "text-muted-foreground/70": !row().isError,
                        }}
                        testID={`files-tree-note-${row().key}`}
                      >
                        {row().name}
                      </Text>
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </Scroll>

      <If when={fileLoading() || fileError() !== null || openedFile() !== null}>
        <View
          class="shrink-0 gap-1.5 border-t border-border/60 bg-background p-2"
          style={{ maxHeight: 380 }}
        >
          <UiErrorBanner message={fileError()} />

          <If when={fileLoading() && openedFile() === null}>
            <Text class="text-xs text-muted-foreground">Opening file…</Text>
          </If>

          <If when={openedFile() !== null}>
            <View class="flex-row items-center gap-1.5">
              <UiIcon
                name={fileIconName(openedFile()?.path ?? "")}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
              <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                {openedFile()?.path}
              </Text>
              <If when={openedFile()?.binary === true}>
                <Text class="shrink-0 text-xs text-muted-foreground">binary</Text>
              </If>
              <If when={openedFile()?.binary !== true}>
                <UiIconButton
                  icon="quote"
                  size="xs"
                  active={quoteOpen()}
                  disabled={quoting()}
                  accessibilityLabel="Quote file excerpt to chat"
                  onPress={handleQuoteButton}
                  testID="files-quote-to-chat"
                />
              </If>
              <UiButton
                size="xs"
                variant="primary"
                label={saving() ? "Saving…" : "Save"}
                busy={saving()}
                disabled={saving() || openedFile()?.binary === true || openedFile()?.truncated === true}
                onPress={() => void save()}
                testID="files-save"
              />
            </View>

            <If when={quoteOpen() && openedFile()?.binary !== true}>
              <View
                testID="files-quote-strip"
                class="gap-1.5 rounded-md border border-border/60 bg-muted/30 p-2"
              >
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-[11px] text-muted-foreground">Lines</Text>
                  <Input
                    value={quoteStartLine()}
                    onChange={({ value }) => quoteStartLine.set(value)}
                    placeholder="Start"
                    accessibilityLabel="Start line"
                    testID="files-quote-start"
                    class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <Text class="text-[11px] text-muted-foreground">–</Text>
                  <Input
                    value={quoteEndLine()}
                    onChange={({ value }) => quoteEndLine.set(value)}
                    placeholder="End"
                    accessibilityLabel="End line"
                    testID="files-quote-end"
                    class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <View class="flex-1" />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Close quote strip"
                    onPress={() => quoteOpen.set(false)}
                  />
                </View>
                <View class="flex-row items-center gap-1.5">
                  <Input
                    value={quoteNote()}
                    onChange={({ value }) => quoteNote.set(value)}
                    onSubmit={insertQuoteRange}
                    placeholder="Optional note…"
                    accessibilityLabel="Quote note"
                    testID="files-quote-note"
                    submitBehavior="submit"
                    class="h-6 flex-1 min-w-0 rounded border border-input bg-background px-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label={quoting() ? "Inserting…" : "Insert into composer"}
                    busy={quoting()}
                    disabled={quoting()}
                    onPress={insertQuoteRange}
                    testID="files-quote-insert"
                  />
                </View>
              </View>
            </If>

            <UiErrorBanner message={saveError()} />
            <If when={saveStatus() !== null}>
              <Text class="text-xs text-emerald-700 dark:text-emerald-300">
                {saveStatus()}
              </Text>
            </If>

            <If when={conflict() !== null}>
              <View
                testID="files-conflict"
                class="gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 p-2"
              >
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-xs font-medium text-amber-800 dark:text-amber-200">
                    External edit conflict
                  </Text>
                  <Text class="flex-1 text-xs text-amber-800/90 dark:text-amber-200/90">
                    This file changed on disk after it was opened. Your save was not written.
                  </Text>
                </View>
                <View class="gap-1">
                  <Text class="text-xs font-medium text-amber-800 dark:text-amber-200">
                    Disk content
                  </Text>
                  <Scroll
                    style={{ maxHeight: 120 }}
                    contentClass="rounded-md border border-border/60 bg-background p-2"
                  >
                    <Text class="text-xs font-mono select-text text-foreground">
                      {openConflictContent() ?? "(disk content unavailable)"}
                    </Text>
                  </Scroll>
                </View>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Reload disk version"
                    onPress={reloadFromDisk}
                    testID="files-conflict-reload"
                  />
                  <UiButton
                    size="xs"
                    variant="danger"
                    label="Overwrite disk"
                    disabled={saving() || openConflictContent() === null}
                    onPress={() => void save(true)}
                    testID="files-conflict-overwrite"
                  />
                </View>
              </View>
            </If>

            <If when={openedFile()?.binary === true}>
              <Text class="text-xs text-muted-foreground">
                {`Binary file (${openedFile()?.sizeBytes ?? 0} bytes) cannot be edited as text.`}
              </Text>
            </If>

            <If when={openedFile()?.truncated === true && !openedFile()?.binary}>
              <Text role="status" testID="files-preview-truncated" class="text-xs text-muted-foreground">
                First 1 MiB only. This preview is read-only.
              </Text>
            </If>
            <If when={openedFile()?.binary !== true}>
              <Input
                ref={(el) => {
                  editorInputRef = el;
                }}
                readonly={openedFile()?.truncated === true}
                value={editorValue()}
                onChange={({ value }) => {
                  editorValue.set(value);
                  saveStatus.set(null);
                }}
                accessibilityLabel={
                  revealLine() !== null
                    ? `File editor: ${openedFile()?.path ?? ""}, line ${revealLine()}`
                    : `File editor: ${openedFile()?.path ?? ""}`
                }
                multiline
                submitBehavior="newline"
                autoCapitalize="none"
                autoCorrect={false}
                testID="files-editor"
                class="w-full rounded-md bg-muted/30 px-2.5 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:ring-2 focus:ring-ring"
                style={{ minHeight: 160, maxHeight: 240 }}
              />
            </If>
          </If>
        </View>
      </If>
    </View>
  );
}
