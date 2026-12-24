import {
  cleanup,
  computed,
  effect,
  keymap,
  Overlay,
  Scroll,
  signal,
  Text,
  View,
  type Bounds,
  type InputRef,
  type ScrollEvent,
  type ViewRef,
} from "nsh";
import { Button, Input, Select } from "nsh/base";

import type {
  FileContent,
  FileEntry,
  FileWriteRequest,
  FileWriteResult,
} from "../contracts";
import { onEnvironmentForgotten } from "../runtime/storage";
import type { ClientRegistry } from "../runtime";
import {
  buildFilesSearchRequest,
  contentLineNumberColumnWidth,
  contentMatchCountsByPath,
  contentSearchFileCount,
  countTextLines,
  ENTRY_SEARCH_LIMIT,
  formatByteLength,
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
  type FilesSearchMode,
  type FilesSearchOutcome,
  type EntryFilterMode,
  type FilesSearchRequest,
} from "./filesSearch";
import {
  buildSearchLineHighlight,
  syntaxTokenClass,
} from "./filesHighlight";
import {
  clampFileSelection,
  emptyFilesContextState,
  extractFileLineReferences,
  loadFilesContextState,
  parseFileLineReference,
  resolveLineRangeSelection,
  resolveReferenceLineRange,
  saveFilesContextState,
  selectionLineRange,
  upsertStoredFileView,
  type FileLineReference,
  type FileSelectionRange,
  type FilesContextState,
  type StoredFileView,
} from "./filesSelection";
import {
  computeFileConflictDiff,
  formatFileConflictDiffSummary,
} from "./filesConflict";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { SelectTrigger, UiButton, UiErrorBanner } from "./primitives";

export interface FilesTabProps {
  registry: ClientRegistry;
  requestedFilePath?: string | null;
  requestedFileLine?: number;
  onFileOpened?: () => void;
}

interface OpenFileOptions {
  readonly targetRange?: { readonly startLine: number; readonly endLine: number } | null;
  readonly referenceRange?: boolean;
  readonly focusEditor?: boolean;
  readonly fromRestore?: boolean;
  readonly discardDraft?: boolean;
  readonly clampSelection?: FileSelectionRange | null;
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

const NARROW_CONTENT_GROUP_WIDTH = 300;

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

interface FloatingFileSelection {
  readonly path: string;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly pageBounds: Bounds;
}

function isValidSelectionPageBounds(bounds: Bounds | null | undefined): bounds is Bounds {
  return (
    bounds !== null &&
    bounds !== undefined &&
    (bounds.size.width > 0 || bounds.size.height > 0)
  );
}

interface FileSelectionSnapshot {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

function selectionSnapshotFromOffsets(
  content: string,
  startOffset: number,
  endOffset: number,
): FileSelectionSnapshot | null {
  if (
    !Number.isFinite(startOffset) ||
    !Number.isFinite(endOffset) ||
    endOffset <= startOffset
  ) {
    return null;
  }
  const start = Math.max(0, Math.min(content.length, Math.trunc(startOffset)));
  const end = Math.max(start, Math.min(content.length, Math.trunc(endOffset)));
  if (end <= start) return null;
  const text = content.slice(start, end);
  if (text.trim() === "") return null;
  const lines = selectionLineRange(content, { start, end });
  if (lines === null) return null;
  return { text, ...lines, startOffset: start, endOffset: end };
}

function readFileSelection(content: string): FileSelectionSnapshot | null {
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
      const snapshot = selectionSnapshotFromOffsets(
        content,
        active.selectionStart,
        active.selectionEnd,
      );
      if (snapshot !== null) return snapshot;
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
    const startOffset = content.indexOf(raw);
    if (startOffset === -1) return null;
    return {
      text: raw,
      startLine: range.startLine,
      endLine: range.endLine,
      startOffset,
      endOffset: startOffset + raw.length,
    };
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
  const entryMode = signal<EntryFilterMode>("all");
  const entryModes: Array<{ value: EntryFilterMode; title: string }> = [
    { value: "all", title: "All" }, { value: "file", title: "Files only" },
    { value: "directory", title: "Folders" }, { value: "image", title: "Images" },
  ];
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
      : contentLineNumberColumnWidth(
          outcome.matches.slice(0, visibleMatchCount()),
        );
  });
  const compactContentGroupHeader = computed(
    () =>
      contentResultsWidth() > 0 &&
      contentResultsWidth() < NARROW_CONTENT_GROUP_WIDTH,
  );
  const regexWarning = computed(() => {
    const result = searchOutcome();
    return result?.kind === "content" && hasCurrentSearchOutcome() && !searchError()
      ? result.regexFallbackError : undefined;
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
  const draftRestored = signal(false);
  const draftDirty = signal(false);
  const fileLoading = signal(false);
  const fileError = signal<string | null>(null);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  const saveStatus = signal<string | null>(null);
  const conflict = signal<FileWriteResult | null>(null);
  const conflictDiffOpen = signal(false);
  const conflictDiscardConfirm = signal(false);
  const revealLine = signal<number | null>(null);
  const revealEndLine = signal<number | null>(null);
  const quoteOpen = signal(false);
  const quoteStartLine = signal("1");
  const quoteEndLine = signal("1");
  const quoteNote = signal("");
  const quoting = signal(false);
  const floatingSelection = signal<FloatingFileSelection | null>(null);
  const draftReferences = computed<FileLineReference[]>(() => {
    props.registry.draftRevision();
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return [];
    return extractFileLineReferences(props.registry.getDraft(env, tid));
  });
  const editorLabel = computed(() => {
    const file = openedFile();
    if (file === null) return "File editor";
    const start = revealLine();
    const end = revealEndLine();
    if (start === null) return `File editor: ${file.path}`;
    if (end !== null && end !== start) {
      return `File editor: ${file.path}, lines ${start}-${end}`;
    }
    return `File editor: ${file.path}, line ${start}`;
  });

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
  let pendingResultReveal: { readonly key: string; readonly focus: boolean } | null = null;
  let searchInputRef: InputRef | null = null;
  let editorInputRef: InputRef | null = null;
  let quoteNoteInputRef: InputRef | null = null;
  let conflictReloadCancelRef: ViewRef | null = null;
  let sessionState: FilesContextState = emptyFilesContextState();
  let sessionEnv = "";
  let sessionTid = "";
  let hydrationKey = "";
  let hydrationPromise: Promise<FilesContextState> | null = null;
  let hasExplicitFileActivity = false;
  let currentSelection: FileSelectionRange | null = null;
  let suppressSelectionCapture = false;
  let editorFocused = false;
  let lastEditorCaretPageBounds: Bounds | null = null;
  let fileToolbarPointerInside = false;
  let fileToolbarClearTimer: ReturnType<typeof setTimeout> | null = null;
  const clearFileToolbarTimer = () => {
    if (fileToolbarClearTimer !== null) {
      clearTimeout(fileToolbarClearTimer);
      fileToolbarClearTimer = null;
    }
  };
  const dismissFloatingSelection = () => {
    clearFileToolbarTimer();
    fileToolbarPointerInside = false;
    floatingSelection.set(null);
  };
  const scheduleFloatingSelectionClear = () => {
    if (floatingSelection() === null) return;
    clearFileToolbarTimer();
    fileToolbarClearTimer = setTimeout(() => {
      fileToolbarClearTimer = null;
      if (!fileToolbarPointerInside) {
        floatingSelection.set(null);
      }
    }, fileToolbarPointerInside ? 180 : 90);
  };
  const syncFloatingSelection = (boundsOverride?: Bounds | null) => {
    const file = openedFile();
    if (file === null || file.binary === true || currentSelection === null) {
      return;
    }
    if (currentSelection.end <= currentSelection.start) {
      scheduleFloatingSelectionClear();
      return;
    }
    const pageBounds =
      boundsOverride !== undefined ? boundsOverride : lastEditorCaretPageBounds;
    if (!isValidSelectionPageBounds(pageBounds)) return;
    const snap = selectionSnapshotFromOffsets(
      editorValue(),
      currentSelection.start,
      currentSelection.end,
    );
    if (snap === null) {
      scheduleFloatingSelectionClear();
      return;
    }
    clearFileToolbarTimer();
    floatingSelection.set({
      path: file.path,
      ...snap,
      pageBounds,
    });
  };
  const treeControllers = new Map<string, AbortController>();
  const resultRowRefs = new Map<string, ViewRef>();
  const groupHeaderRefs = new Map<string, ViewRef>();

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

  let hydrated = false;
  cleanup(onEnvironmentForgotten(env => {
    if (sessionEnv !== env) return;
    sessionEnv = "";
    sessionState = emptyFilesContextState();
    contextEpoch += 1;
    abortFileRequest();
    resetFileState();
  }));

  const persistCurrentSession = () => {
    if (!hydrated || sessionEnv === "" || sessionTid === "") return;
    void saveFilesContextState(sessionEnv, sessionTid, sessionState);
  };

  const captureCurrentFileState = () => {
    const file = openedFile();
    if (file === null || sessionEnv === "" || sessionTid === "") return;
    const existing = sessionState.files[file.path];
    const editable = file.binary !== true && file.truncated !== true;
    let draft = existing?.draft;
    let selection = existing?.selection;
    if (editable) {
      const value = editorValue();
      draft =
        value !== file.content
          ? { content: value, baseSha256: file.sha256 }
          : undefined;
      if (currentSelection !== null) {
        selection = clampFileSelection(currentSelection, value.length) ?? undefined;
      } else {
        selection = undefined;
      }
    } else if (file.binary !== true && currentSelection !== null) {
      selection = clampFileSelection(currentSelection, editorValue().length) ?? undefined;
    }
    const next: StoredFileView = {
      path: file.path,
      updatedAt: Date.now(),
      ...(draft !== undefined ? { draft } : {}),
      ...(selection !== undefined ? { selection } : {}),
      ...(file.binary !== true
        ? {
            quote: {
              open: quoteOpen(),
              startLine: quoteStartLine(),
              endLine: quoteEndLine(),
              note: quoteNote(),
            },
          }
        : {}),
    };
    sessionState = upsertStoredFileView(sessionState, next);
  };

  const recordEditorState = () => {
    if (openedFile() === null || sessionEnv === "" || sessionTid === "") return;
    captureCurrentFileState();
    persistCurrentSession();
  };

  const handleEditorSelectionChange = (start: number, end: number) => {
    if (suppressSelectionCapture) return;
    const file = openedFile();
    if (file === null) return;
    const normalized =
      start <= end ? { start, end } : { start: end, end: start };
    const clamped = clampFileSelection(normalized, editorValue().length);
    if (clamped === null) {
      if (normalized.start === normalized.end) {
        scheduleFloatingSelectionClear();
      }
      return;
    }
    currentSelection = clamped;
    if (clamped.end <= clamped.start) {
      scheduleFloatingSelectionClear();
    } else {
      syncFloatingSelection();
    }
    const lines = selectionLineRange(editorValue(), clamped);
    if (lines !== null) {
      revealLine.set(lines.startLine);
      revealEndLine.set(
        lines.endLine !== lines.startLine ? lines.endLine : null,
      );
    }
    recordEditorState();
  };

  const recordQuoteState = () => {
    const file = openedFile();
    if (file === null || file.binary || sessionEnv === "" || sessionTid === "") return;
    const existing = sessionState.files[file.path];
    const next: StoredFileView = {
      path: file.path,
      updatedAt: Date.now(),
      ...(existing?.draft !== undefined ? { draft: existing.draft } : {}),
      ...(existing?.selection !== undefined ? { selection: existing.selection } : {}),
      quote: {
        open: quoteOpen(),
        startLine: quoteStartLine(),
        endLine: quoteEndLine(),
        note: quoteNote(),
      },
    };
    sessionState = upsertStoredFileView(sessionState, next);
    persistCurrentSession();
  };

  const hydrateContext = (
    env: string,
    tid: string,
    epoch: number,
  ): Promise<FilesContextState> => {
    const key = JSON.stringify([env, tid]);
    if (hydrationKey === key) {
      return hydrationPromise ?? Promise.resolve(sessionState);
    }
    hydrationKey = key;
    const promise = loadFilesContextState(env, tid).then((loaded) => {
      if (hydrationKey === key && isCurrentContext(env, tid, epoch)) {
        hydrated = true;
        sessionState = loaded;
      }
      return loaded;
    });
    hydrationPromise = promise;
    return promise;
  };

  const restoreEditorFocusAndSelection = (expectedPath?: string): void => {
    const file = openedFile();
    if (file === null || file.binary) return;
    if (expectedPath !== undefined && file.path !== expectedPath) return;
    const generation = fileGeneration;
    const selection = currentSelection;
    queueMicrotask(() => {
      if (
        !mounted ||
        generation !== fileGeneration ||
        openedFile()?.path !== file.path
      ) {
        return;
      }
      const input = editorInputRef;
      if (input === null) return;
      if (selection !== null) {
        const clamped = clampFileSelection(selection, editorValue().length);
        if (clamped !== null) {
          input.setSelection(clamped.start, clamped.end);
        }
      }
      input.focus();
      input.reveal({ vertical: "nearest", animated: false });
    });
  };

  cleanup(() => {
    captureCurrentFileState();
    persistCurrentSession();
    mounted = false;
    abortTreeRequests();
    abortSearchRequest();
    abortFileRequest();
    resultRowRefs.clear();
    groupHeaderRefs.clear();
    clearFileToolbarTimer();
    searchInputRef = null;
    editorInputRef = null;
    quoteNoteInputRef = null;
    conflictReloadCancelRef = null;
  });

  const resetFileState = () => {
    fileGeneration += 1;
    saveGeneration += 1;
    quoteGeneration += 1;
    abortFileRequest();
    openedFile.set(null);
    editorValue.set("");
    draftRestored.set(false);
    draftDirty.set(false);
    fileLoading.set(false);
    fileError.set(null);
    saving.set(false);
    saveError.set(null);
    saveStatus.set(null);
    conflict.set(null);
    conflictDiffOpen.set(false);
    conflictDiscardConfirm.set(false);
    conflictReloadCancelRef = null;
    revealLine.set(null);
    revealEndLine.set(null);
    quoteOpen.set(false);
    quoteStartLine.set("1");
    quoteEndLine.set("1");
    quoteNote.set("");
    quoting.set(false);
    currentSelection = null;
    suppressSelectionCapture = false;
    editorFocused = false;
    lastEditorCaretPageBounds = null;
    dismissFloatingSelection();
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
      visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
      collapsedSearchGroups.set({});
      pendingResultReveal = null;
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
          regexFallbackError: result.regexFallbackError,
          requestKey: request.key,
          query: request.query,
          matches: result.matches,
          truncated: result.truncated,
        };
        visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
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

  const openFile = async (
    path: string,
    targetLine: number | null = null,
    options: OpenFileOptions = {},
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = contextEpoch;
    if (options.fromRestore !== true) hasExplicitFileActivity = true;
    const previous = openedFile();
    if (
      previous !== null &&
      (previous.path !== path || options.discardDraft !== true)
    ) {
      captureCurrentFileState();
      persistCurrentSession();
    }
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
    conflictDiffOpen.set(false);
    conflictDiscardConfirm.set(false);
    conflictReloadCancelRef = null;
    revealLine.set(null);
    revealEndLine.set(null);
    quoteOpen.set(false);
    quoteNote.set("");
    currentSelection = null;
    suppressSelectionCapture = true;
    try {
      const [, file] = await Promise.all([
        hydrateContext(env, tid, epoch),
        props.registry.readFile(env, tid, path, controller.signal),
      ]);
      if (
        controller.signal.aborted ||
        mine !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      let stored = sessionState.files[path];
      if (options.discardDraft === true && stored !== undefined) {
        const { draft: _discarded, ...withoutDraft } = stored;
        stored = { ...withoutDraft, updatedAt: Date.now() };
        sessionState = upsertStoredFileView(sessionState, stored);
      }
      const editable = file.binary !== true && file.truncated !== true;
      let value = file.content;
      let baseSha = file.sha256;
      let restoredDraft = false;
      if (
        editable &&
        options.discardDraft !== true &&
        stored?.draft !== undefined
      ) {
        if (stored.draft.content !== file.content) {
          value = stored.draft.content;
          baseSha = stored.draft.baseSha256 || file.sha256;
          restoredDraft = true;
        } else if (stored !== undefined) {
          const { draft: _stale, ...withoutDraft } = stored;
          stored = { ...withoutDraft, updatedAt: Date.now() };
          sessionState = upsertStoredFileView(sessionState, stored);
        }
      }
      const requestedLine =
        targetLine !== null && Number.isFinite(targetLine)
          ? Math.trunc(targetLine)
          : null;
      const effectiveRange =
        options.targetRange !== undefined && options.targetRange !== null
          ? options.targetRange
          : requestedLine !== null
            ? { startLine: requestedLine, endLine: requestedLine }
            : null;
      let targetLineError: string | null = null;
      let targetSelection: FileSelectionRange | null = null;
      let targetStartLine: number | null = null;
      let targetEndLine: number | null = null;
      if (effectiveRange !== null && file.binary !== true) {
        const totalLines = countTextLines(value);
        if (options.referenceRange === true) {
          const resolved = resolveReferenceLineRange(
            value,
            effectiveRange.startLine,
            effectiveRange.endLine,
          );
          if (resolved?.status === "ok") {
            targetSelection = resolved.selection;
            targetStartLine = resolved.startLine;
            targetEndLine = resolved.endLine;
          } else if (resolved?.status === "outOfRange") {
            const rangeLabel =
              resolved.requestedStartLine === resolved.requestedEndLine
                ? `L${resolved.requestedStartLine}`
                : `L${resolved.requestedStartLine}-L${resolved.requestedEndLine}`;
            targetLineError = file.truncated
              ? `The referenced line range ${rangeLabel} is beyond the first 1 MiB of this file.`
              : `The referenced line range ${rangeLabel} is beyond the end of this file (${resolved.totalLines} ${
                  resolved.totalLines === 1 ? "line" : "lines"
                }).`;
          }
        } else if (file.truncated && effectiveRange.startLine > totalLines) {
          targetLineError = "Match is beyond the first 1 MiB of this file.";
        } else {
          const resolved = resolveLineRangeSelection(
            value,
            effectiveRange.startLine,
            effectiveRange.endLine,
          );
          if (resolved !== null) {
            targetSelection = resolved.selection;
            targetStartLine = resolved.startLine;
            targetEndLine = resolved.endLine;
          }
        }
      }
      let selection: FileSelectionRange | null = null;
      if (targetLineError === null) {
        if (targetSelection !== null) {
          selection = targetSelection;
        } else if (
          options.clampSelection !== undefined &&
          options.clampSelection !== null
        ) {
          selection = clampFileSelection(options.clampSelection, value.length);
        } else if (stored?.selection !== undefined) {
          selection = clampFileSelection(stored.selection, value.length);
        }
      }
      let labelStart = targetStartLine;
      let labelEnd = targetEndLine;
      if (selection !== null && labelStart === null) {
        const lines = selectionLineRange(value, selection);
        if (lines !== null) {
          labelStart = lines.startLine;
          labelEnd = lines.endLine;
        }
      }
      const totalLines = countTextLines(value);
      const defaultQuote = {
        open: false,
        startLine: "1",
        endLine: String(Math.min(totalLines, 20)),
        note: "",
      };
      const storedQuote = file.binary !== true ? stored?.quote : undefined;
      const quoteState = storedQuote ?? defaultQuote;
      openedFile.set({ ...file, sha256: baseSha });
      editorValue.set(value);
      currentSelection = selection;
      revealLine.set(labelStart);
      revealEndLine.set(
        labelStart !== null && labelEnd !== null && labelEnd !== labelStart
          ? labelEnd
          : null,
      );
      draftRestored.set(restoredDraft);
      draftDirty.set(editable && value !== file.content);
      quoteOpen.set(file.binary !== true && quoteState.open === true);
      quoteStartLine.set(quoteState.startLine);
      quoteEndLine.set(quoteState.endLine);
      quoteNote.set(quoteState.note);
      fileError.set(targetLineError);
      const existingAfter = sessionState.files[path];
      let nextDraft = existingAfter?.draft;
      if (editable) {
        nextDraft = restoredDraft
          ? { content: value, baseSha256: baseSha }
          : undefined;
      }
      const nextQuote =
        file.binary === true
          ? existingAfter?.quote
          : {
              open: quoteOpen(),
              startLine: quoteStartLine(),
              endLine: quoteEndLine(),
              note: quoteNote(),
            };
      const nextView: StoredFileView = {
        path,
        updatedAt: Date.now(),
        ...(nextDraft !== undefined ? { draft: nextDraft } : {}),
        ...(selection !== null ? { selection } : {}),
        ...(nextQuote !== undefined ? { quote: nextQuote } : {}),
      };
      sessionState = upsertStoredFileView(sessionState, nextView);
      persistCurrentSession();
      const focusRequested =
        targetLineError === null &&
        (options.focusEditor ?? options.fromRestore !== true);
      const mineSelection = selection;
      queueMicrotask(() => {
        if (
          controller.signal.aborted ||
          mine !== fileGeneration ||
          !isCurrentContext(env, tid, epoch)
        ) {
          return;
        }
        const current = openedFile();
        if (current === null || current.path !== path) return;
        const input = editorInputRef;
        if (input !== null) {
          if (mineSelection !== null) {
            input.setSelection(mineSelection.start, mineSelection.end);
          }
          if (focusRequested) {
            input.focus();
            input.reveal({ vertical: "nearest", animated: false });
          } else if (
            mineSelection !== null &&
            mineSelection.end > mineSelection.start
          ) {
            input.reveal({ vertical: "nearest", animated: false });
          }
        }
        queueMicrotask(() => {
          if (mine === fileGeneration) suppressSelectionCapture = false;
        });
      });
    } catch (readError) {
      if (
        controller.signal.aborted ||
        mine !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      suppressSelectionCapture = false;
      if (options.fromRestore === true) {
        if (sessionState.lastPath === path) {
          sessionState = {
            version: 1,
            lastPath: null,
            files: sessionState.files,
          };
          persistCurrentSession();
        }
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

  const revealResultRow = (
    key: string,
    focus: boolean,
    attempts = 0,
  ) => {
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

  const moveResultHighlight = (delta: number, focusRow = false) => {
    if (searchImeComposing()) return;
    if (!hasCurrentSearchOutcome()) return;
    const count = searchResultCount();
    if (count <= 0) return;
    const next = moveSearchHighlight(resolvedSearchHighlight(), delta, count);
    if (next === null) return;
    const outcome = searchOutcome();
    const key = outcome === null ? null : searchOutcomeRowKey(outcome, next);
    if (outcome?.kind === "content") {
      visibleMatchCount.set(
        visibleMatchWindowForSelection(visibleMatchCount(), next),
      );
      const target = outcome.matches[next];
      if (target !== undefined) expandSearchGroup(target.path);
    }
    searchHighlight.set(next);
    if (key === null) return;
    pendingResultReveal = { key, focus: focusRow };
    revealResultRow(key, focusRow);
  };

  const handleSearchResultKeyDown = (event: {
    readonly key?: string;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
    readonly preventDefault?: () => void;
  }) => {
    if (event.isComposing === true || event.keyCode === 229) return;
    if (searchImeComposing()) return;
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

  const save = async (intent: "save" | "overwrite" | "recreate" = "save") => {
    const env = environmentId();
    const tid = threadId();
    const file = openedFile();
    if (env === null || tid === null || file === null || file.binary || file.truncated || saving() || fileLoading()) {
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
      if (intent !== "save" && reviewed?.path !== file.path) return;
      if (intent === "overwrite" && (reviewed?.missing || reviewed?.diskContent == null)) return;
      if (intent === "recreate" && !reviewed?.missing) return;
      const revision = intent === "overwrite" ? reviewed?.sha256 : file.sha256;
      if (!revision) throw new Error("Reload the file before saving. Disk revision missing.");
      const request: FileWriteRequest = intent === "recreate"
        ? { path: file.path, content, createOnly: true }
        : { path: file.path, content, ifRevisions: [revision] };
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
        conflictDiscardConfirm.set(false);
        if (result.diskContent == null) conflictDiffOpen.set(false);
        captureCurrentFileState();
        persistCurrentSession();
        return;
      }
      conflict.set(null);
      conflictDiscardConfirm.set(false);
      conflictDiffOpen.set(false);
      openedFile.set({ ...file, content, sha256: result.sha256 });
      const currentValue = editorValue();
      const stillDirty = currentValue !== content;
      draftRestored.set(false);
      draftDirty.set(stillDirty);
      const existing = sessionState.files[file.path];
      const savedSelection =
        currentSelection !== null
          ? clampFileSelection(currentSelection, currentValue.length)
          : existing?.selection ?? null;
      const nextView: StoredFileView = {
        path: file.path,
        updatedAt: Date.now(),
        ...(stillDirty
          ? { draft: { content: currentValue, baseSha256: result.sha256 } }
          : {}),
        ...(savedSelection !== null ? { selection: savedSelection } : {}),
        ...(existing?.quote !== undefined
          ? { quote: existing.quote }
          : {
              quote: {
                open: quoteOpen(),
                startLine: quoteStartLine(),
                endLine: quoteEndLine(),
                note: quoteNote(),
              },
            }),
      };
      sessionState = upsertStoredFileView(sessionState, nextView);
      persistCurrentSession();
      saveStatus.set(
        stillDirty ? "Newer edits are still unsaved." : `Saved ${result.path}`,
      );
      restoreEditorFocusAndSelection(file.path);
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

  const requestConflictDiscard = () => {
    const file = openedFile();
    if (file === null || conflict() === null) return;
    conflictDiscardConfirm.set(true);
    const generation = fileGeneration;
    queueMicrotask(() => {
      if (
        !mounted ||
        generation !== fileGeneration ||
        conflict() === null ||
        !conflictDiscardConfirm()
      ) {
        return;
      }
      const target = conflictReloadCancelRef;
      if (target === null) return;
      target.focus();
      target.reveal({ vertical: "nearest", animated: false });
    });
  };

  const cancelConflictDiscard = () => {
    if (!conflictDiscardConfirm()) return;
    conflictDiscardConfirm.set(false);
    restoreEditorFocusAndSelection();
  };

  const loadDiskVersionDiscardingDraft = () => {
    const file = openedFile();
    if (file === null) return;
    conflict.set(null);
    conflictDiscardConfirm.set(false);
    conflictDiffOpen.set(false);
    void openFile(file.path, null, {
      discardDraft: true,
      clampSelection: currentSelection,
      focusEditor: true,
    });
  };

  const confirmConflictDiscard = () => {
    if (conflict() === null || saving() || fileLoading()) return;
    loadDiskVersionDiscardingDraft();
  };

  const discardDraft = () => {
    const file = openedFile();
    if (file === null) return;
    if (conflict() !== null) {
      requestConflictDiscard();
      return;
    }
    conflictDiscardConfirm.set(false);
    conflictDiffOpen.set(false);
    void openFile(file.path, null, {
      discardDraft: true,
      clampSelection: currentSelection,
      focusEditor: true,
    });
  };

  const openFileLineReference = (reference: FileLineReference) => {
    expandAncestors(reference.path);
    void openFile(reference.path, null, {
      targetRange: {
        startLine: reference.startLine,
        endLine: reference.endLine,
      },
      referenceRange: true,
      focusEditor: true,
    });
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
      recordQuoteState();
      restoreEditorFocusAndSelection();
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
    const selected = currentSelection === null ? readFileSelection(content) : null;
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
    if (
      currentSelection !== null &&
      currentSelection.end > currentSelection.start
    ) {
      const tracked = selectionSnapshotFromOffsets(
        content,
        currentSelection.start,
        currentSelection.end,
      );
      if (tracked !== null) {
        void appendQuoteToDraft(
          file.path,
          tracked.startLine,
          tracked.endLine,
          tracked.text,
          "",
        );
        return;
      }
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
    recordQuoteState();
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
    const contextKey = JSON.stringify([env, tid]);
    if (contextKey === lastContext) return;
    const focusWasEditor = editorFocused;
    captureCurrentFileState();
    persistCurrentSession();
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
    resultRowRefs.clear();
    groupHeaderRefs.clear();
    lastRequestedPath = null;
    resetFileState();
    sessionState = emptyFilesContextState();
    sessionEnv = env ?? "";
    sessionTid = tid ?? "";
    hydrated = false;
    hydrationKey = "";
    hydrationPromise = null;
    hasExplicitFileActivity = false;
    if (env !== null && tid !== null) {
      void loadDirectory(env, tid, null);
      const epoch = contextEpoch;
      const hydrate = hydrateContext(env, tid, epoch);
      void hydrate.then((loaded) => {
        if (!isCurrentContext(env, tid, epoch)) return;
        if (hasExplicitFileActivity || openedFile() !== null || fileLoading()) return;
        if ((props.requestedFilePath ?? null) !== null) return;
        if (loaded.lastPath === null) return;
        void openFile(loaded.lastPath, null, {
          fromRestore: true,
          focusEditor: focusWasEditor,
        });
      });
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
    const reference = props.requestedFileLine === undefined ? parseFileLineReference(requested) : null;
    const path = reference?.path ?? requested;
    expandAncestors(path);
    void openFile(path, props.requestedFileLine ?? null, {
      ...(reference !== null
        ? {
            targetRange: {
              startLine: reference.startLine,
              endLine: reference.endLine,
            },
          }
        : {}),
      ...(reference !== null || props.requestedFileLine !== undefined
        ? { referenceRange: true }
        : {}),
      focusEditor: true,
    }).finally(() => {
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

  effect(() => {
    if (!searchActive() || searchInputFocused()) return;
    const unbinders = [
      keymap.bind("down", () => moveResultHighlight(1, true), {
        when: "notEditing",
        overFocused: true,
      }),
      keymap.bind("up", () => moveResultHighlight(-1, true), {
        when: "notEditing",
        overFocused: true,
      }),
      keymap.bind("escape", handleSearchEscape, {
        when: "notEditing",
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
  const conflictDiff = computed(() => {
    const disk = openConflictContent();
    if (disk === null) return null;
    return computeFileConflictDiff(editorValue(), disk);
  });
  const conflictDiffRows = computed(() => conflictDiff()?.rows ?? []);
  const conflictDiffSummary = computed(() => {
    const diff = conflictDiff();
    return diff === null ? "" : formatFileConflictDiffSummary(diff);
  });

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
          <If when={searchMode() === "files"}>
            <Select
              testID="files-entry-filter"
              accessibilityLabel="Filter names by type"
              items={entryModes}
              value={entryMode()}
              trigger={<SelectTrigger label={entryModes.find(item => item.value === entryMode())!.title}
                minWidth={56} maxWidth={80} />}
              popupClass="rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-md"
              itemClass="h-7 flex-row items-center rounded-md px-2 text-xs focus:bg-accent"
              onChange={({ value }) => {
                const next = entryModes.find(item => item.value === value);
                if (!next || next.value === entryMode()) return;
                entryMode.set(next.value);
                clearSearchResults();
                void runSearch();
              }}
            />
          </If>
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

      <Scroll
        class="flex-1 min-h-0"
        contentClass="gap-0.5 p-1.5"
        onScroll={handleFilesScroll}
        scrollEventThrottle={80}
        testID="files-scroll"
      >
        <UiErrorBanner message={rootError()} />

        <If when={draftReferences().length > 0}>
          <View
            testID="files-draft-references"
            class="mx-0.5 mb-1 gap-0.5 rounded-md border border-border/60 bg-muted/30 p-1.5"
          >
            <Text class="px-1 text-[11px] font-medium text-muted-foreground">
              Draft references
            </Text>
            <Each
              of={draftReferences()}
              key={(reference) =>
                `${reference.path}:${reference.startLine}-${reference.endLine}`
              }
            >
              {(reference) => {
                const ref = reference();
                const range =
                  ref.startLine === ref.endLine
                    ? `L${ref.startLine}`
                    : `L${ref.startLine}-L${ref.endLine}`;
                return (
                  <Button
                    onPress={() => openFileLineReference(ref)}
                    accessibilityLabel={`Open ${ref.path} ${range} from draft`}
                    testID={`files-draft-reference-${ref.path}:${ref.startLine}-${ref.endLine}`}
                    class="h-6 flex-row items-center gap-1.5 rounded px-1 transition hover:bg-accent/60 active:opacity-80"
                  >
                    <UiIcon
                      name="quote"
                      class="size-3 shrink-0 tint-muted-foreground"
                    />
                    <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                      {`${ref.path}:${range}`}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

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

            <If when={!!regexWarning()}>
              <Text testID="files-search-regex-warning" role="status" class="text-xs text-destructive">
                {`Searching as literal text. ${regexWarning()}`}
              </Text>
            </If>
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
              {(outcome) => {
                return (
                  <View
                    class="gap-0.5"
                    onLayout={({ bounds }) => {
                      const width = bounds.size.width;
                      if (Math.abs(width - contentResultsWidth()) > 0.5) {
                        contentResultsWidth.set(width);
                      }
                    }}
                    onKeyDown={(event) => handleSearchResultKeyDown(event)}
                  >
                    <Each
                      of={visibleContentMatchGroups()}
                      key={(group) => `content-group:${group.path}`}
                    >
                      {(group) => {
                        const collapsed = () =>
                          collapsedSearchGroups()[group().path] === true;
                        const matchCount = () =>
                          contentMatchCounts().get(group().path) ??
                          group().matches.length;
                        return (
                          <View class="gap-0.5">
                            <Button
                              ref={(el) => {
                                if (el === null || el === undefined) {
                                  groupHeaderRefs.delete(group().path);
                                } else {
                                  groupHeaderRefs.set(group().path, el);
                                }
                              }}
                              accessibilityLabel={`${
                                collapsed() ? "Expand" : "Collapse"
                              } ${group().path}, ${matchCount()} ${
                                matchCount() === 1 ? "match" : "matches"
                              }`}
                              accessibilityState={{ expanded: !collapsed() }}
                              onPress={() =>
                                toggleSearchGroup(group().path, true)
                              }
                              testID={`files-search-group-${group().path}`}
                              class="sticky top-0 z-10 shrink-0 min-h-7 w-full min-w-0 flex-row items-center gap-1.5 rounded-md px-1.5 py-0.5 backdrop-blur-sm transition focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:opacity-80"
                              classList={{
                                "bg-muted/95 hover:bg-accent/95": !collapsed(),
                                "bg-popover/95 hover:bg-accent/95": collapsed(),
                              }}
                            >
                              <UiIcon
                                name={collapsed() ? "chevronRight" : "chevronDown"}
                                class="size-3 shrink-0 tint-muted-foreground/70"
                              />
                              <UiIcon
                                name={fileIconName(group().name)}
                                class="size-3.5 shrink-0 tint-muted-foreground"
                              />
                              <View
                                testID={`files-search-group-path-${group().path}`}
                                class="min-w-0 flex-1"
                                classList={{
                                  "flex-row items-center gap-1.5":
                                    !compactContentGroupHeader(),
                                  "flex-col gap-0": compactContentGroupHeader(),
                                }}
                                style={{ direction: "ltr" }}
                              >
                                <Text
                                  testID={`files-search-group-name-${group().path}`}
                                  class="min-w-0 truncate text-xs font-medium text-foreground"
                                  classList={{
                                    "w-full": compactContentGroupHeader(),
                                    shrink: !compactContentGroupHeader(),
                                  }}
                                  style={
                                    compactContentGroupHeader()
                                      ? { width: "100%" }
                                      : { maxWidth: "55%" }
                                  }
                                >
                                  {group().name}
                                </Text>
                                <If when={group().directory !== ""}>
                                  <Text
                                    testID={`files-search-group-directory-${group().path}`}
                                    class="min-w-0 truncate text-[11px] font-mono text-muted-foreground/70"
                                    classList={{
                                      "w-full": compactContentGroupHeader(),
                                      "flex-1": !compactContentGroupHeader(),
                                    }}
                                    style={
                                      compactContentGroupHeader()
                                        ? {
                                            writingDirection: "ltr",
                                            textOverflow: "ellipsis-middle",
                                          }
                                        : {
                                            writingDirection: "ltr",
                                            textOverflow: "ellipsis",
                                          }
                                    }
                                  >
                                    {group().directory}
                                  </Text>
                                </If>
                                <If
                                  when={
                                    group().directory === "" &&
                                    !compactContentGroupHeader()
                                  }
                                >
                                  <View class="flex-1" />
                                </If>
                              </View>
                              <Text
                                testID={`files-search-group-count-${group().path}`}
                                class="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-muted-foreground"
                              >
                                {`${matchCount()}`}
                              </Text>
                            </Button>
                            <If when={!collapsed()}>
                              <Each
                                of={group().matches}
                                key={(entry) =>
                                  `${entry.match.path}:${entry.match.line}:${entry.resultIndex}`
                                }
                              >
                                {(entry) => {
                                  const match = () => entry().match;
                                  const resultIndex = () => entry().resultIndex;
                                  const rowKey = () =>
                                    `content:${match().path}:${match().line}:${resultIndex()}`;
                                  const highlighted = () =>
                                    hasCurrentSearchOutcome() &&
                                    resolvedSearchHighlight() === resultIndex();
                                  const highlightLine = computed(() =>
                                    buildSearchLineHighlight(
                                      match().preview,
                                      match().matchRanges,
                                      match().path,
                                    ),
                                  );
                                  return (
                                    <Button
                                      ref={(el) => {
                                        if (el === null || el === undefined) {
                                          resultRowRefs.delete(rowKey());
                                        } else {
                                          resultRowRefs.set(rowKey(), el);
                                          if (pendingResultReveal?.key === rowKey()) {
                                            const focus =
                                              pendingResultReveal.focus;
                                            pendingResultReveal = null;
                                            queueMicrotask(() => {
                                              if (!hasCurrentSearchOutcome()) return;
                                              const row = resultRowRefs.get(rowKey());
                                              row?.reveal({
                                                vertical: "nearest",
                                                animated: false,
                                              });
                                              if (focus) row?.focus();
                                            });
                                          }
                                        }
                                      }}
                                      selected={highlighted()}
                                      onPress={() =>
                                        void openFile(match().path, match().line)
                                      }
                                      onMouseEnter={() => {
                                        if (hasCurrentSearchOutcome())
                                          searchHighlight.set(resultIndex());
                                      }}
                                      onFocusIn={() => {
                                        if (hasCurrentSearchOutcome())
                                          searchHighlight.set(resultIndex());
                                      }}
                                      accessibilityLabel={`Open ${match().path}, line ${match().line}`}
                                      accessibilityDescription={
                                        match().preview.trim() === ""
                                          ? undefined
                                          : match().preview
                                      }
                                      testID={`files-search-result-${match().path}:${match().line}`}
                                      class="h-7 w-full min-w-0 flex-row items-center gap-2 rounded-md px-1.5 transition active:opacity-80"
                                      classList={{
                                        "bg-accent/80 ring-1 ring-inset ring-ring":
                                          highlighted(),
                                        "hover:bg-accent/60": !highlighted(),
                                      }}
                                    >
                                      <Text
                                        testID={`files-search-line-${resultIndex()}`}
                                        class="shrink-0 text-right text-[11px] font-mono tabular-nums text-muted-foreground/70"
                                        style={{
                                          width: contentLineNumberWidth(),
                                        }}
                                      >
                                        {String(match().line)}
                                      </Text>
                                      <Text
                                        testID={`files-search-preview-${resultIndex()}`}
                                        class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground"
                                        style={{ writingDirection: "ltr" }}
                                      >
                                        <Each
                                          of={highlightLine().segments}
                                          key={(segment, partIndex) =>
                                            `${segment.start}:${segment.end}:${partIndex}`
                                          }
                                        >
                                          {(segment, partIndex) => (
                                            <Text
                                              testID={
                                                segment().highlighted
                                                  ? `files-search-highlight-${resultIndex()}-${partIndex()}`
                                                  : undefined
                                              }
                                              class={
                                                segment().highlighted
                                                  ? "rounded-xs bg-primary/20"
                                                  : ""
                                              }
                                            >
                                              <If when={highlightLine().syntaxEnabled}>
                                                <Each
                                                  of={segment().runs}
                                                  key={(run, runIndex) =>
                                                    `${run.start}:${run.end}:${run.kind}:${runIndex}`
                                                  }
                                                >
                                                  {(run) => (
                                                    <Text
                                                      testID={`files-search-token-${resultIndex()}-${run().start}`}
                                                      class={syntaxTokenClass(run().kind)}
                                                    >
                                                      {run().text}
                                                    </Text>
                                                  )}
                                                </Each>
                                              </If>
                                              <If when={!highlightLine().syntaxEnabled}>
                                                {segment().text}
                                              </If>
                                            </Text>
                                          )}
                                        </Each>
                                      </Text>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                    <If when={outcome().matches.length > visibleMatchCount()}>
                      <Button
                        onPress={showMoreContentMatches}
                        accessibilityLabel={`Show more matches, ${Math.min(
                          visibleMatchCount(),
                          outcome().matches.length,
                        )} of ${outcome().matches.length} shown`}
                        testID="files-search-load-more"
                        class="h-7 w-full flex-row items-center justify-center rounded-md border border-border/60 bg-muted/20 px-2 transition hover:bg-accent/60 active:opacity-80"
                      >
                        <Text class="text-xs text-muted-foreground">
                          {`Show more matches (${Math.min(
                            visibleMatchCount(),
                            outcome().matches.length,
                          )} of ${outcome().matches.length})`}
                        </Text>
                      </Button>
                    </If>
                  </View>
                );
              }}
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
          <If when={fileError() !== null}>
            <View testID="files-file-error" role="alert">
              <UiErrorBanner message={fileError()} />
            </View>
          </If>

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
                disabled={saving() || fileLoading() || openedFile()?.binary === true || openedFile()?.truncated === true}
                onPress={() => void save()}
                testID="files-save"
              />
            </View>

            <If when={draftRestored() || draftDirty()}>
              <View
                testID="files-draft-status"
                class="flex-row items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2 py-1"
              >
                <Text
                  testID="files-draft-restored"
                  class="flex-1 text-[11px] text-muted-foreground"
                >
                  {draftRestored() ? "Restored unsaved draft" : "Unsaved draft"}
                </Text>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Discard draft"
                  onPress={discardDraft}
                  testID="files-discard-draft"
                />
              </View>
            </If>

            <If when={quoteOpen() && openedFile()?.binary !== true}>
              <View
                testID="files-quote-strip"
                class="gap-1.5 rounded-md border border-border/60 bg-muted/30 p-2"
              >
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-[11px] text-muted-foreground">Lines</Text>
                  <Input
                    value={quoteStartLine()}
                    onChange={({ value }) => {
                      quoteStartLine.set(value);
                      recordQuoteState();
                    }}
                    placeholder="Start"
                    accessibilityLabel="Start line"
                    testID="files-quote-start"
                    class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <Text class="text-[11px] text-muted-foreground">–</Text>
                  <Input
                    value={quoteEndLine()}
                    onChange={({ value }) => {
                      quoteEndLine.set(value);
                      recordQuoteState();
                    }}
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
                    onPress={() => {
                      quoteOpen.set(false);
                      recordQuoteState();
                      restoreEditorFocusAndSelection();
                    }}
                  />
                </View>
                <View class="flex-row items-center gap-1.5">
                  <Input
                    ref={(el) => {
                      quoteNoteInputRef = el;
                    }}
                    value={quoteNote()}
                    onChange={({ value }) => {
                      quoteNote.set(value);
                      recordQuoteState();
                    }}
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
                    {conflict()?.missing
                      ? "File deleted on disk. Your draft is still here."
                      : "This file changed on disk after it was opened. Your save was not written."}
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
                <If when={!conflictDiscardConfirm()}>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label={
                        openConflictContent() === null
                          ? "Differences unavailable"
                          : conflictDiffOpen()
                            ? "Hide differences"
                            : "Show differences"
                      }
                      accessibilityLabel={
                        openConflictContent() === null
                          ? "Disk content unavailable for comparison"
                          : conflictDiffOpen()
                            ? "Hide draft and disk differences"
                            : "Show differences between draft and disk"
                      }
                      disabled={openConflictContent() === null}
                      onPress={() =>
                        conflictDiffOpen.update((open) => !open)
                      }
                      testID="files-conflict-diff-toggle"
                    />
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Reload disk version"
                      disabled={conflict()?.missing === true || saving()}
                      onPress={requestConflictDiscard}
                      testID="files-conflict-reload"
                    />
                    <UiButton
                      size="xs"
                      variant="danger"
                      label="Overwrite disk"
                      disabled={saving() || openConflictContent() === null}
                      onPress={() => void save("overwrite")}
                      testID="files-conflict-overwrite"
                    />
                    <If when={conflict()?.missing === true}>
                      <UiButton
                        size="xs"
                        label="Recreate file"
                        disabled={saving() || fileLoading()}
                        onPress={() => void save("recreate")}
                        testID="files-conflict-recreate"
                      />
                    </If>
                  </View>
                </If>
                <If when={conflictDiscardConfirm()}>
                  <View
                    testID="files-conflict-discard-confirm"
                    role="alert"
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        cancelConflictDiscard();
                      }
                    }}
                    class="gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 p-2"
                  >
                    <Text
                      testID="files-conflict-discard-message"
                      role="status"
                      class="text-xs text-red-700 dark:text-red-300"
                    >
                      Discard your local draft and load the disk version? This cannot be undone.
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <UiButton
                        size="xs"
                        variant="danger"
                        label="Discard draft and load disk"
                        disabled={saving() || fileLoading()}
                        onPress={confirmConflictDiscard}
                        testID="files-conflict-reload-confirm"
                      />
                      <Button
                        ref={(el) => {
                          conflictReloadCancelRef = el ?? null;
                        }}
                        onPress={cancelConflictDiscard}
                        accessibilityLabel="Keep draft and cancel reloading disk"
                        testID="files-conflict-reload-cancel"
                        class="h-6 flex-row items-center justify-center rounded-md border border-border/70 bg-background px-2 text-xs font-medium text-foreground transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <Text class="text-xs">Keep draft</Text>
                      </Button>
                    </View>
                  </View>
                </If>
                <If when={conflictDiffOpen() && conflictDiff() !== null}>
                  <View
                    testID="files-conflict-diff"
                    role="region"
                    accessibilityLabel="Draft and disk differences"
                    class="gap-1 rounded-md border border-border/60 bg-background/70 p-2"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[11px] font-medium text-foreground">
                        Draft vs disk
                      </Text>
                      <Text
                        testID="files-conflict-diff-summary"
                        class="text-[11px] text-muted-foreground"
                      >
                        {conflictDiffSummary()}
                      </Text>
                    </View>
                    <View class="flex-row gap-2 rounded bg-muted/50 px-1 py-0.5">
                      <Text class="flex-1 text-[10px] font-medium uppercase text-muted-foreground">
                        Draft
                      </Text>
                      <Text class="flex-1 text-[10px] font-medium uppercase text-muted-foreground">
                        Disk
                      </Text>
                    </View>
                    <Scroll style={{ maxHeight: 140 }} contentClass="gap-0.5">
                      <Each
                        of={conflictDiffRows()}
                        key={(row, index) =>
                          `${row.kind}:${row.draftLine ?? "x"}:${
                            row.diskLine ?? "x"
                          }:${row.skippedRows ?? 0}:${index}`
                        }
                      >
                        {(row, index) => (
                          <View class="flex-col">
                            <If when={row().kind === "gap"}>
                              <Text
                                testID={`files-conflict-diff-gap-${index()}`}
                                class="px-1 py-0.5 text-[10px] text-muted-foreground/70"
                              >
                                {`… ${row().skippedRows ?? 1} unchanged ${
                                  row().skippedRows === 1 ? "line" : "lines"
                                }`}
                              </Text>
                            </If>
                            <If when={row().kind !== "gap"}>
                              <View
                                testID={`files-conflict-diff-row-${index()}`}
                                class="flex-row gap-2 rounded px-1 py-0.5"
                                classList={{
                                  "bg-amber-500/10":
                                    row().kind === "changed" ||
                                    row().kind === "draft-only",
                                  "bg-sky-500/10": row().kind === "disk-only",
                                }}
                              >
                                <View class="flex-1 min-w-0 flex-row gap-1">
                                  <Text class="w-5 shrink-0 text-right text-[10px] font-mono text-muted-foreground/70">
                                    {row().draftLine === null
                                      ? ""
                                      : String(row().draftLine)}
                                  </Text>
                                  <Text
                                    testID={`files-conflict-diff-draft-${index()}`}
                                    class="flex-1 min-w-0 text-[11px] font-mono text-foreground select-text"
                                  >
                                    {row().draftText ?? ""}
                                  </Text>
                                </View>
                                <View class="flex-1 min-w-0 flex-row gap-1">
                                  <Text class="w-5 shrink-0 text-right text-[10px] font-mono text-muted-foreground/70">
                                    {row().diskLine === null
                                      ? ""
                                      : String(row().diskLine)}
                                  </Text>
                                  <Text
                                    testID={`files-conflict-diff-disk-${index()}`}
                                    class="flex-1 min-w-0 text-[11px] font-mono text-foreground select-text"
                                  >
                                    {row().diskText ?? ""}
                                  </Text>
                                </View>
                              </View>
                            </If>
                          </View>
                        )}
                      </Each>
                    </Scroll>
                    <If when={conflictDiff()?.truncated === true}>
                      <Text
                        testID="files-conflict-diff-truncated"
                        class="text-[10px] text-muted-foreground/70"
                      >
                        {conflictDiff()?.tooLarge === true
                          ? "Line comparison is limited for this file. Use the disk content above or reload to inspect it."
                          : "Diff preview limited. Only the first differing section is shown."}
                      </Text>
                    </If>
                  </View>
                </If>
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
                readonly={fileLoading() || openedFile()?.truncated === true}
                value={editorValue()}
                onChange={({ value }) => {
                  dismissFloatingSelection();
                  editorValue.set(value);
                  conflictDiscardConfirm.set(false);
                  saveStatus.set(null);
                  draftRestored.set(false);
                  const file = openedFile();
                  draftDirty.set(
                    file !== null &&
                      file.binary !== true &&
                      file.truncated !== true &&
                      value !== file.content,
                  );
                  recordEditorState();
                }}
                onSelectionChange={({ start, end }) =>
                  handleEditorSelectionChange(start, end)
                }
                onCaretMove={({ pageBounds }) => {
                  lastEditorCaretPageBounds = pageBounds;
                  if (
                    editorFocused &&
                    currentSelection !== null &&
                    currentSelection.end > currentSelection.start
                  ) {
                    syncFloatingSelection(pageBounds);
                  }
                }}
                onFocus={() => {
                  editorFocused = true;
                }}
                onBlur={() => {
                  editorFocused = false;
                  scheduleFloatingSelectionClear();
                }}
                accessibilityLabel={editorLabel()}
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

      <If when={floatingSelection()}>
        {(snap) => (
          <Overlay
            anchor={snap().pageBounds}
            placement="bottom"
            align="end"
            offset={6}
            margin={8}
            onPressOutside={dismissFloatingSelection}
            onCancel={dismissFloatingSelection}
          >
            <View
              role="toolbar"
              accessibilityLabel="File selection actions"
              testID="file-selection-toolbar"
              onMouseEnter={() => {
                fileToolbarPointerInside = true;
              }}
              onMouseLeave={() => {
                fileToolbarPointerInside = false;
              }}
              class="flex-row items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              <UiButton
                size="xs"
                variant="ghost"
                accessibilityLabel="Quote selection in composer"
                disabled={quoting()}
                onPress={() => {
                  const selected = snap();
                  dismissFloatingSelection();
                  void appendQuoteToDraft(
                    selected.path,
                    selected.startLine,
                    selected.endLine,
                    selected.text,
                    "",
                  );
                }}
                testID="file-selection-quote"
              >
                <UiIcon name="quote" class="size-3 shrink-0 tint-foreground" />
                <Text class="text-xs font-medium text-foreground">Quote</Text>
              </UiButton>
              <UiButton
                size="xs"
                variant="ghost"
                accessibilityLabel="Comment on selection"
                disabled={quoting()}
                onPress={() => {
                  const selected = snap();
                  dismissFloatingSelection();
                  quoteStartLine.set(String(selected.startLine));
                  quoteEndLine.set(String(selected.endLine));
                  quoteNote.set("");
                  quoteOpen.set(true);
                  recordQuoteState();
                  queueMicrotask(() => {
                    quoteNoteInputRef?.focus();
                  });
                }}
                testID="file-selection-comment"
              >
                <UiIcon name="messageSquare" class="size-3 shrink-0 tint-foreground" />
                <Text class="text-xs font-medium text-foreground">Comment</Text>
              </UiButton>
            </View>
          </Overlay>
        )}
      </If>
    </View>
  );
}
