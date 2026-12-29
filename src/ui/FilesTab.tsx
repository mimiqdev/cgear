import {
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  Overlay,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type Bounds,
  type InputRef,
  type ScrollEvent,
  type ScrollRef,
  type ViewRef,
} from "nsh";
import {
  Button as BaseButton,
  DataTable,
  DiffView,
  Editor,
  Input as BaseInput,
  ResizablePanel,
  ResizablePanelGroup,
  Tree,
  type DataTableSort,
  type EditorPosition,
  type EditorRef,
  type EditorSelection,
  type SelectItem,
  type TreeEntry,
  type TreeItem,
  type TreeRef,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  ButtonGroup,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import type {
  FileContent,
  FileEntry,
  FileWriteRequest,
  FileWriteResult,
} from "../contracts";
import { onEnvironmentForgotten } from "../runtime/storage";
import type { ClientRegistry } from "../runtime";
import {
  bytesToBase64,
  isEnvironmentPinned,
  resolveWorkspaceRawFileUrlState,
  type MediaUrlState,
} from "./attachmentMedia";
import {
  AttachmentPreviewDialog,
  DELIMITED_TABLE_CLASSES,
  buildAudioPlayerHtml,
  buildDelimitedDataTable,
  buildHtmlDataUri,
  buildVideoPlayerHtml,
  parseDelimitedRows,
  triggerBrowserDownload,
  type MediaPreviewItem,
} from "./AttachmentPreviewDialog";
import { copyTextToClipboard } from "./commandPaletteLogic";
import {
  delimitedSeparatorForPath,
  fileBaseName,
  fileExtension,
  fileParentDirectory,
  mimeTypeForPreviewPath,
  previewCategoryIconName,
  previewCategoryLabel,
  previewModeLabel,
  resolveFilePreview,
  resolveMarkdownRelativePath,
  shouldSkipTextRead,
  type FilePreviewMode,
} from "./filesPreviewMode";
import {
  IMAGE_PREVIEW_MAX_ZOOM,
  IMAGE_PREVIEW_MIN_ZOOM,
  clampPreviewZoom,
  computeFittedImageSize,
  formatPreviewZoomPercent,
  stepPreviewZoom,
} from "./AttachmentPreviewDialog";
import { HtmlPreviewDialog, TimelineMarkdown } from "./MarkdownExtensions";
import {
  isSafeMarkdownLinkUrl,
  resolveMarkdownImageTarget,
  type HtmlPreviewRequest,
} from "./markdownExtensionsLogic";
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
  type EntryFilterMode,
  type FilesSearchMode,
  type FilesSearchOutcome,
  type FilesSearchRequest,
} from "./filesSearch";
import { recallFilesViewState, rememberFilesViewState } from "./filesViewState";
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
import { UiIcon } from "./icons";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  CompactSelect,
  UiTooltip,
} from "./primitives";
import { describeError } from "./logic";
import { isTopicLeadScratchThread } from "./topicUiLogic";

export interface FilesTabProps {
  registry: ClientRegistry;
  requestedFilePath?: string | null;
  requestedFileLine?: number;
  onFileOpened?: () => void;
  onOpenTopicOverview?: () => void;
}

interface OpenFileOptions {
  readonly targetRange?: { readonly startLine: number; readonly endLine: number } | null;
  readonly referenceRange?: boolean;
  readonly focusEditor?: boolean;
  readonly fromRestore?: boolean;
  readonly discardDraft?: boolean;
  readonly clampSelection?: FileSelectionRange | null;
}

const MAX_FILES_TABLE_ROWS = 500;
const CHECKER_BG_SVG =
  "data:image/svg+xml," +
  encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='64' height='64' viewBox='0 0 64 64'>" +
      "<defs><pattern id='c' width='16' height='16' patternUnits='userSpaceOnUse'>" +
      "<rect width='16' height='16' fill='#e4e4e7'/>" +
      "<rect width='8' height='8' fill='#f4f4f5'/>" +
      "<rect x='8' y='8' width='8' height='8' fill='#f4f4f5'/>" +
      "</pattern></defs>" +
      "<rect width='64' height='64' fill='url(#c)'/>" +
      "</svg>",
  );

const ENTRY_MODE_ITEMS: SelectItem[] = [
  { value: "all", title: "All" },
  { value: "file", title: "Files only" },
  { value: "directory", title: "Folders" },
  { value: "image", title: "Images" },
];

const NARROW_CONTENT_GROUP_WIDTH = 300;
const TREE_NOTE_PREFIX = "note:";
const TREE_NOTE_LOADING = `${TREE_NOTE_PREFIX}loading:`;
const TREE_NOTE_ERROR = `${TREE_NOTE_PREFIX}error:`;
const TREE_NOTE_EMPTY = `${TREE_NOTE_PREFIX}empty:`;

function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  const next = entries.slice();
  next.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

function offsetToEditorPosition(text: string, rawOffset: number): EditorPosition {
  const offset = Math.max(0, Math.min(text.length, Math.trunc(rawOffset)));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart };
}

function editorPositionToOffset(text: string, position: EditorPosition): number {
  const targetLine = Math.max(0, Math.trunc(position.line));
  let line = 0;
  let lineStart = 0;
  while (line < targetLine && lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    if (nl === -1) return text.length;
    lineStart = nl + 1;
    line += 1;
  }
  const nextNl = text.indexOf("\n", lineStart);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  const column = Math.max(0, Math.trunc(position.column));
  return Math.min(lineEnd, lineStart + column);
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
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset) || endOffset <= startOffset) {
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

function searchOutcomeRowKey(outcome: FilesSearchOutcome, index: number): string | null {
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

function buildTreeItems(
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

function isTreeDirectoryId(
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

export function FilesTab(props: FilesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const isTopicLead = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return false;
    const thread = currentStore.threads().find((entry) => entry.id === tid) ?? null;
    const project =
      thread !== null
        ? (currentStore.projects().find((entry) => entry.id === thread.projectId) ?? null)
        : null;
    return isTopicLeadScratchThread({
      threadId: tid,
      project,
      topicByLeadThread: currentStore.getTopicByLeadThreadId(tid),
    });
  });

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

  const openedFile = signal<FileContent | null>(null);
  const editorValue = signal("");
  const activePreviewMode = signal<FilePreviewMode>("source");
  const tableSort = signal<DataTableSort | null>(null);
  const imageZoom = signal(IMAGE_PREVIEW_MIN_ZOOM);
  const imageBgTone = signal<"checker" | "dark" | "light">("checker");
  const imageFailedUrl = signal<string | null>(null);
  const imageNaturalSize = signal<{ width: number; height: number } | null>(null);
  const imageViewportSize = signal({ width: 560, height: 320 });
  const mediaViewportSize = signal({ width: 560, height: 360 });
  const markdownPreviewImage = signal<MediaPreviewItem | null>(null);
  const markdownHtmlPreview = signal<HtmlPreviewRequest | null>(null);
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
  const treePaneSize = signal(320);
  const editorPaneSize = signal(680);
  const hasEditorPane = computed(
    () => fileLoading() || fileError() !== null || openedFile() !== null,
  );
  const currentPreviewResolution = computed(() => {
    const file = openedFile();
    if (file === null) return null;
    return resolveFilePreview(file.path, { binary: file.binary });
  });
  const isPureBinaryPreview = computed(() => {
    const resolution = currentPreviewResolution();
    return (
      resolution !== null &&
      resolution.modes.length === 1 &&
      resolution.modes[0] !== "source"
    );
  });
  const hasMultiplePreviewModes = computed(
    () => (currentPreviewResolution()?.modes.length ?? 0) > 1,
  );
  const rawFileState = computed<MediaUrlState>(() => {
    const file = openedFile();
    const env = environmentId();
    const tid = threadId();
    const category = currentPreviewResolution()?.category;
    if (file === null || env === null || tid === null || category === undefined || category === "text") {
      return { status: "unavailable", url: null };
    }
    const pinned = isEnvironmentPinned(props.registry, env);
    const needsInlinePreview =
      category === "image" ||
      category === "svg" ||
      category === "audio" ||
      category === "video" ||
      category === "pdf";
    // Avoid eagerly tunneling full raw bytes for binary/markdown/table files until downloaded.
    if (pinned && !needsInlinePreview) {
      return { status: "unavailable", url: null };
    }
    return resolveWorkspaceRawFileUrlState(props.registry, env, tid, file.path);
  });
  const rawFileUrl = computed<string | null>(() => rawFileState().url);
  const rawFileLoading = computed<boolean>(() => rawFileState().status === "loading");
  const canDownloadRawFile = computed<boolean>(() => {
    if (rawFileUrl() !== null) return true;
    const env = environmentId();
    const tid = threadId();
    const file = openedFile();
    return (
      env !== null &&
      tid !== null &&
      file !== null &&
      isEnvironmentPinned(props.registry, env)
    );
  });
  const workspaceRoot = computed<string | null>(() => {
    const store = props.registry.activeStore();
    const tid = threadId();
    if (store === null || tid === null) return null;
    const thread = store.threads().find((entry) => entry.id === tid) ?? null;
    if (thread === null) return null;
    if (thread.workspace?.rootPath) return thread.workspace.rootPath;
    return (
      store.projects().find((project) => project.id === thread.projectId)?.workspaceRoot ??
      null
    );
  });
  const imageUnavailable = computed(() => {
    const url = rawFileUrl();
    return url === null || imageFailedUrl() === url;
  });
  const imageFittedSize = computed(() =>
    computeFittedImageSize(
      imageNaturalSize(),
      imageViewportSize(),
      mimeTypeForPreviewPath(openedFile()?.path ?? ""),
    ),
  );
  const imageZoomLabel = computed(() => formatPreviewZoomPercent(imageZoom()));
  const delimitedTable = computed(() => {
    const file = openedFile();
    const resolution = currentPreviewResolution();
    if (file === null || resolution?.category !== "table" || activePreviewMode() !== "table") {
      return null;
    }
    return parseDelimitedRows(
      editorValue(),
      delimitedSeparatorForPath(file.path),
      MAX_FILES_TABLE_ROWS,
    );
  });
  const delimitedDataTable = computed(() => {
    const table = delimitedTable();
    if (table === null) return null;
    return buildDelimitedDataTable(table, tableSort());
  });
  const canSave = computed(
    () =>
      draftDirty() &&
      !saving() &&
      !fileLoading() &&
      !isPureBinaryPreview() &&
      openedFile() !== null &&
      openedFile()?.binary !== true &&
      openedFile()?.truncated !== true,
  );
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
  let treeRef: TreeRef | null = null;
  let searchInputRef: InputRef | null = null;
  let editorRef: EditorRef | null = null;
  let imageScrollRef: ScrollRef | undefined;
  let quoteNoteInputRef: InputRef | null = null;
  let conflictReloadCancelRef: ViewRef | null = null;
  let sessionState: FilesContextState = emptyFilesContextState();
  let sessionEnv = "";
  let sessionTid = "";
  let sessionTopicLead = false;
  // The saved highlight while a restored search is still loading.
  let restoringHighlight: { readonly key: string | null; readonly index: number | null } | null =
    null;
  let hydrationKey = "";
  let hydrationPromise: Promise<FilesContextState> | null = null;
  let hasExplicitFileActivity = false;
  let currentSelection: FileSelectionRange | null = null;
  let suppressSelectionCapture = false;
  let editorFocused = false;
  let lastEditorCaretPageBounds: Bounds | null = null;
  let selectionBoundsRequest = 0;
  let fileToolbarPointerInside = false;
  let fileToolbarClearTimer: ReturnType<typeof setTimeout> | null = null;

  const treeControllers = new Map<string, AbortController>();
  const resultRowRefs = new Map<string, ViewRef>();
  const groupHeaderRefs = new Map<string, ViewRef>();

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
    if (file === null || file.binary === true || currentSelection === null) return;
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
    floatingSelection.set({ path: file.path, ...snap, pageBounds });
  };

  const refreshEditorSelectionBounds = (selection: FileSelectionRange) => {
    const editor = editorRef;
    if (editor === null || selection.end <= selection.start) return;
    const mineFile = fileGeneration;
    const mineReq = ++selectionBoundsRequest;
    void editor.caretBounds().then((caret) => {
      if (
        !mounted ||
        mineFile !== fileGeneration ||
        mineReq !== selectionBoundsRequest ||
        currentSelection === null ||
        currentSelection.end <= currentSelection.start
      ) {
        return;
      }
      if (caret !== null) {
        lastEditorCaretPageBounds = caret.pageBounds;
        syncFloatingSelection(caret.pageBounds);
      }
    }).catch(() => {});
  };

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
  cleanup(onEnvironmentForgotten((env) => {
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

  // Reads signals, not computeds: this runs from cleanup, and when the panel closes
  // during a thread switch a computed such as expandedDirList can still hold the
  // previous thread's value after the switch reset its signal, saving it under
  // the new thread.
  const rememberCurrentView = () => {
    if (sessionEnv === "" || sessionTid === "" || sessionTopicLead) return;
    const outcome = searchOutcome();
    const count =
      outcome === null ? 0 : outcome.kind === "ignored" ? outcome.files.length : outcome.matches.length;
    const highlight =
      outcome === null ? null : resolveSearchHighlightIndex(searchHighlight(), count);
    const pending = outcome === null ? restoringHighlight : null;
    const expanded = expandedDirs();
    const collapsed = collapsedSearchGroups();
    rememberFilesViewState(sessionEnv, sessionTid, {
      expandedDirs: Object.keys(expanded).filter((dir) => expanded[dir] === true),
      selectedTreeId: selectedTreeId(),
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
    });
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
      draft = value !== file.content ? { content: value, baseSha256: file.sha256 } : undefined;
      selection =
        currentSelection !== null
          ? clampFileSelection(currentSelection, value.length) ?? undefined
          : undefined;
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

  const handleEditorSelections = (selections: EditorSelection[]) => {
    if (suppressSelectionCapture) return;
    const file = openedFile();
    if (file === null) return;
    const primary = selections[selections.length - 1];
    if (primary === undefined) return;
    const text = editorValue();
    const a = editorPositionToOffset(text, primary.anchor);
    const b = editorPositionToOffset(text, primary.head);
    const normalized = a <= b ? { start: a, end: b } : { start: b, end: a };
    const clamped = clampFileSelection(normalized, text.length);
    if (clamped === null) {
      if (normalized.start === normalized.end) scheduleFloatingSelectionClear();
      return;
    }
    currentSelection = clamped;
    if (clamped.end <= clamped.start) {
      scheduleFloatingSelectionClear();
    } else if (editorFocused) {
      refreshEditorSelectionBounds(clamped);
    }
    const lines = selectionLineRange(text, clamped);
    if (lines !== null) {
      revealLine.set(lines.startLine);
      revealEndLine.set(lines.endLine !== lines.startLine ? lines.endLine : null);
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
    if (hydrationKey === key) return hydrationPromise ?? Promise.resolve(sessionState);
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
      if (!mounted || generation !== fileGeneration || openedFile()?.path !== file.path) return;
      const editor = editorRef;
      if (editor === null) return;
      const text = editorValue();
      if (selection !== null) {
        const clamped = clampFileSelection(selection, text.length);
        if (clamped !== null) {
          const anchor = offsetToEditorPosition(text, clamped.start);
          const head = offsetToEditorPosition(text, clamped.end);
          editor.setSelections([{ anchor, head }]);
          editor.revealPosition(anchor, false);
        }
      }
      editor.focus();
    });
  };

  cleanup(() => {
    captureCurrentFileState();
    persistCurrentSession();
    rememberCurrentView();
    mounted = false;
    abortTreeRequests();
    abortSearchRequest();
    abortFileRequest();
    resultRowRefs.clear();
    groupHeaderRefs.clear();
    clearFileToolbarTimer();
    treeRef = null;
    searchInputRef = null;
    editorRef = null;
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
    activePreviewMode.set("source");
    tableSort.set(null);
    imageZoom.set(IMAGE_PREVIEW_MIN_ZOOM);
    imageFailedUrl.set(null);
    imageNaturalSize.set(null);
    markdownPreviewImage.set(null);
    markdownHtmlPreview.set(null);
    imageScrollRef?.zoomTo({ scale: IMAGE_PREVIEW_MIN_ZOOM, animated: false });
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

  /** `restored` marks a folder reopened from saved view state: if it no longer lists, collapse it quietly. */
  const loadDirectory = async (
    env: string,
    tid: string,
    dir: string | null,
    restored = false,
  ) => {
    if (isTopicLead()) return;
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

  const handleTreeExpandedChange = (nextExpanded: string[]) => {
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

  const clearSearchResults = () => {
    restoringHighlight = null;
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

  /**
   * `restoreHighlight` reruns a search reopened from saved view state: it keeps
   * the restored group collapse and match window, and highlights the saved row
   * (by key, else by clamped index) instead of the first result.
   */
  const performSearch = async (
    request: FilesSearchRequest,
    restoreHighlight?: { readonly key: string | null; readonly index: number | null },
  ) => {
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = contextEpoch;
    const mine = ++searchGeneration;
    abortSearchRequest();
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
        searchHighlight.set(initialHighlight(outcome, outcome.matches.length));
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
        if (restoreHighlight === undefined) visibleMatchCount.set(VISIBLE_MATCH_WINDOW);
        searchOutcome.set(outcome);
        searchHighlight.set(initialHighlight(outcome, outcome.matches.length));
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

  const rerunContentSearch = () => {
    searchHighlight.set(null);
    if (searchMode() === "content" && normalizeSearchQuery(searchQuery()) !== "") {
      void runSearch();
    }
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

  const resetImagePreviewState = () => {
    imageZoom.set(IMAGE_PREVIEW_MIN_ZOOM);
    imageFailedUrl.set(null);
    imageNaturalSize.set(null);
    markdownPreviewImage.set(null);
    markdownHtmlPreview.set(null);
    imageScrollRef?.zoomTo({ scale: IMAGE_PREVIEW_MIN_ZOOM, animated: false });
    imageScrollRef?.scrollTo({ x: 0, y: 0, animated: false });
  };

  const applyImageZoom = (direction: "in" | "out" | "reset") => {
    if (imageUnavailable()) return;
    const next = stepPreviewZoom(imageZoom(), direction);
    imageZoom.set(next);
    imageScrollRef?.zoomTo({ scale: next, animated: false });
    if (next === IMAGE_PREVIEW_MIN_ZOOM) {
      imageScrollRef?.scrollTo({ x: 0, y: 0, animated: false });
    }
  };

  const knownFileSizeBytes = (path: string): number => {
    const parent = fileParentDirectory(path);
    const siblings = childrenByDir()[parent];
    const fromTree = siblings?.find((entry) => entry.path === path);
    if (fromTree !== undefined) return fromTree.sizeBytes;
    const outcome = searchOutcome();
    if (outcome?.kind === "ignored") {
      const fromIgnored = outcome.files.find((entry) => entry.path === path);
      if (fromIgnored !== undefined) return fromIgnored.byteLength;
    }
    return 0;
  };

  const openOrDownloadRawFile = async (path: string) => {
    let url = rawFileUrl();
    if (url === null) {
      const env = environmentId();
      const tid = threadId();
      if (env !== null && tid !== null && isEnvironmentPinned(props.registry, env)) {
        try {
          const res = await props.registry.fetchWorkspaceRawFileBytes(env, tid, path);
          const mime =
            res.contentType.split(";", 1)[0]?.trim() ||
            mimeTypeForPreviewPath(path) ||
            "application/octet-stream";
          url = `data:${mime};base64,${bytesToBase64(res.bytes)}`;
        } catch {
          toast.error("Could not load file for download.");
          return;
        }
      }
    }
    if (url === null) {
      toast.error("Raw file URL is unavailable for this connection.");
      return;
    }
    if (!triggerBrowserDownload(url, fileBaseName(path))) {
      toast.info("Open this file in the web client to download.");
    }
  };

  const openFile = async (
    path: string,
    targetLine: number | null = null,
    options: OpenFileOptions = {},
  ) => {
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = contextEpoch;
    if (options.fromRestore !== true) hasExplicitFileActivity = true;
    const previous = openedFile();
    if (previous !== null && (previous.path !== path || options.discardDraft !== true)) {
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
    selectedTreeId.set(path);
    resetImagePreviewState();

    // Pure binary media/documents render via raw URL or binary card without UTF-8 readFile.
    if (shouldSkipTextRead(path)) {
      try {
        await hydrateContext(env, tid, epoch);
        if (
          controller.signal.aborted ||
          mine !== fileGeneration ||
          !isCurrentContext(env, tid, epoch)
        ) {
          return;
        }
        const synthetic: FileContent = {
          path,
          exists: true,
          content: "",
          sha256: "",
          sizeBytes: knownFileSizeBytes(path),
          binary: true,
          truncated: false,
        };
        const resolution = resolveFilePreview(path, { binary: true });
        activePreviewMode.set(resolution.defaultMode);
        openedFile.set(synthetic);
        editorValue.set("");
        draftRestored.set(false);
        draftDirty.set(false);
        quoteOpen.set(false);
        sessionState = upsertStoredFileView(sessionState, {
          path,
          updatedAt: Date.now(),
        });
        persistCurrentSession();
        suppressSelectionCapture = false;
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
      return;
    }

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
      if (editable && options.discardDraft !== true && stored?.draft !== undefined) {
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
        targetLine !== null && Number.isFinite(targetLine) ? Math.trunc(targetLine) : null;
      const effectiveRange =
        options.targetRange !== undefined && options.targetRange !== null
          ? options.targetRange
          : requestedLine !== null
            ? { startLine: requestedLine, endLine: requestedLine }
            : null;
      const resolution = resolveFilePreview(path, {
        binary: file.binary,
        requestedLine: effectiveRange?.startLine ?? requestedLine,
      });
      const currentMode = activePreviewMode();
      const nextMode =
        options.discardDraft === true &&
        previous?.path === path &&
        resolution.modes.includes(currentMode)
          ? currentMode
          : resolution.defaultMode;
      activePreviewMode.set(nextMode);
      if (previous?.path !== path) {
        tableSort.set(null);
      }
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
        } else if (options.clampSelection !== undefined && options.clampSelection !== null) {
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
      const quoteState =
        (file.binary !== true ? stored?.quote : undefined) ?? {
          open: false,
          startLine: "1",
          endLine: String(Math.min(totalLines, 20)),
          note: "",
        };
      openedFile.set({ ...file, sha256: baseSha });
      editorValue.set(value);
      currentSelection = selection;
      revealLine.set(labelStart);
      revealEndLine.set(
        labelStart !== null && labelEnd !== null && labelEnd !== labelStart ? labelEnd : null,
      );
      draftRestored.set(restoredDraft);
      draftDirty.set(editable && value !== file.content);
      quoteOpen.set(file.binary !== true && quoteState.open === true);
      quoteStartLine.set(quoteState.startLine);
      quoteEndLine.set(quoteState.endLine);
      quoteNote.set(quoteState.note);
      fileError.set(targetLineError);
      const existingAfter = sessionState.files[path];
      const nextDraft = editable
        ? restoredDraft
          ? { content: value, baseSha256: baseSha }
          : undefined
        : existingAfter?.draft;
      const nextQuote =
        file.binary === true
          ? existingAfter?.quote
          : {
              open: quoteOpen(),
              startLine: quoteStartLine(),
              endLine: quoteEndLine(),
              note: quoteNote(),
            };
      sessionState = upsertStoredFileView(sessionState, {
        path,
        updatedAt: Date.now(),
        ...(nextDraft !== undefined ? { draft: nextDraft } : {}),
        ...(selection !== null ? { selection } : {}),
        ...(nextQuote !== undefined ? { quote: nextQuote } : {}),
      });
      persistCurrentSession();
      const focusRequested =
        nextMode === "source" &&
        targetLineError === null &&
        (options.focusEditor ?? options.fromRestore !== true);
      const mineSelection = selection;
      const mineLine = targetStartLine;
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
        const editor = editorRef;
        if (editor !== null && activePreviewMode() === "source") {
          if (mineSelection !== null) {
            const anchor = offsetToEditorPosition(value, mineSelection.start);
            const head = offsetToEditorPosition(value, mineSelection.end);
            editor.setSelections([{ anchor, head }]);
            if (mineLine !== null) {
              editor.revealPosition(anchor, true);
            } else if (mineSelection.end > mineSelection.start) {
              editor.revealPosition(anchor, false);
            }
          }
          if (focusRequested) editor.focus();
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
          sessionState = { version: 1, lastPath: null, files: sessionState.files };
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

  const handleTreeActivate = (id: string) => {
    if (id.startsWith(TREE_NOTE_PREFIX)) return;
    if (isTreeDirectoryId(childrenByDir(), id)) return;
    void openFile(id);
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

  const handleSearchResultKeyDown = (event: {
    readonly key?: string;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
    readonly preventDefault?: () => void;
  }) => {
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

  const revealDirectory = (dirPath: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    clearSearch();
    expandAncestors(`${dirPath}/_`);
    selectedTreeId.set(dirPath);
    queueMicrotask(() => {
      treeRef?.revealItem(dirPath);
    });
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
    const expanded = expandedDirList();
    childrenByDir.set({});
    loadingDirs.set({});
    dirErrors.set({});
    void loadDirectory(env, tid, null);
    for (const dir of expanded) void loadDirectory(env, tid, dir);
  };

  const save = async (intent: "save" | "overwrite" | "recreate" = "save") => {
    const env = environmentId();
    const tid = threadId();
    const file = openedFile();
    if (
      env === null ||
      tid === null ||
      file === null ||
      file.binary ||
      file.truncated ||
      saving() ||
      fileLoading()
    ) {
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
      const reviewed = conflict();
      if (intent !== "save" && reviewed?.path !== file.path) return;
      if (intent === "overwrite" && (reviewed?.missing || reviewed?.diskContent == null)) return;
      if (intent === "recreate" && !reviewed?.missing) return;
      const revision = intent === "overwrite" ? reviewed?.sha256 : file.sha256;
      if (!revision) throw new Error("Reload the file before saving. Disk revision missing.");
      const request: FileWriteRequest =
        intent === "recreate"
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
      sessionState = upsertStoredFileView(sessionState, {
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
      });
      persistCurrentSession();
      const statusText = stillDirty
        ? "Newer edits are still unsaved."
        : `Saved ${result.path}`;
      saveStatus.set(statusText);
      toast.success(statusText);
      restoreEditorFocusAndSelection(file.path);
    } catch (writeError) {
      if (
        mineSave !== saveGeneration ||
        mineFile !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      const message = describeError(writeError);
      saveError.set(message);
      toast.error(message);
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
    if (openedFile() === null || conflict() === null) return;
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

  const copyOpenedFilePath = async () => {
    const file = openedFile();
    if (file === null) return;
    const ok = await copyTextToClipboard(file.path);
    if (ok) toast.success("Path copied");
    else toast.error("Clipboard unavailable");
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
      if (mineQuote !== quoteGeneration || !isCurrentContext(env, tid, epoch)) return;
      saveStatus.set("Quoted to composer");
      toast.success("Quoted to composer");
      quoteOpen.set(false);
      quoteNote.set("");
      recordQuoteState();
      restoreEditorFocusAndSelection();
    } catch (quoteError) {
      if (mineQuote !== quoteGeneration || !isCurrentContext(env, tid, epoch)) return;
      const message = describeError(quoteError);
      saveError.set(message);
      toast.error(message);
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
    if (currentSelection !== null && currentSelection.end > currentSelection.start) {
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

  /** Reapplies the saved tree and search intent, then fetches listings and results again. */
  const restoreView = (env: string, tid: string) => {
    const saved = recallFilesViewState(env, tid);
    if (saved === null) return;
    expandedDirs.set(Object.fromEntries(saved.expandedDirs.map((dir) => [dir, true])));
    selectedTreeId.set(saved.selectedTreeId);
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
    for (const dir of saved.expandedDirs) void loadDirectory(env, tid, dir, true);
    const request = currentSearchRequest();
    if (saved.searchShown && request !== null) {
      void performSearch(request, { key: saved.highlightKey, index: saved.highlightIndex });
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const topicLead = isTopicLead();
    const contextKey = JSON.stringify([env, tid, topicLead]);
    if (contextKey === lastContext) return;
    const focusWasEditor = editorFocused;
    captureCurrentFileState();
    persistCurrentSession();
    untracked(rememberCurrentView);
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
    selectedTreeId.set(null);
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
    lastRequestedPath = null;
    resetFileState();
    sessionState = emptyFilesContextState();
    sessionEnv = env ?? "";
    sessionTid = tid ?? "";
    sessionTopicLead = topicLead;
    hydrated = false;
    hydrationKey = "";
    hydrationPromise = null;
    hasExplicitFileActivity = false;
    if (env !== null && tid !== null && !topicLead) {
      void loadDirectory(env, tid, null);
      untracked(() => restoreView(env, tid));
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
    if (isTopicLead()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const target = JSON.stringify([requested, props.requestedFileLine]);
    if (target === lastRequestedPath) return;
    lastRequestedPath = target;
    const epoch = contextEpoch;
    const reference =
      props.requestedFileLine === undefined ? parseFileLineReference(requested) : null;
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

  const openConflictContent = computed(() => conflict()?.diskContent ?? null);
  const conflictDiff = computed(() => {
    const disk = openConflictContent();
    if (disk === null) return null;
    return computeFileConflictDiff(editorValue(), disk);
  });
  const conflictDiffSummary = computed(() => {
    const diff = conflictDiff();
    return diff === null ? "" : formatFileConflictDiffSummary(diff);
  });
  const conflictDiffActive = computed(
    () => conflict() !== null && conflictDiffOpen() && conflictDiff() !== null,
  );

  const resolveMarkdownImage = (target: string) => {
    const file = openedFile();
    const isDirect =
      /^(?:https?:|data:|blob:|javascript:|vbscript:|file:)/i.test(target.trim());
    const resolvedTarget =
      !isDirect && file !== null
        ? resolveMarkdownRelativePath(file.path, target) ?? target
        : target;
    return resolveMarkdownImageTarget(resolvedTarget, {
      workspaceRoot: workspaceRoot(),
      resolveWorkspaceFileState: (relativePath) => {
        const env = environmentId();
        const tid = threadId();
        if (env === null || tid === null) return { status: "unavailable", url: null };
        return resolveWorkspaceRawFileUrlState(props.registry, env, tid, relativePath);
      },
    });
  };

  const openMarkdownImagePreview = (image: { url: string; alt: string; path?: string }) => {
    markdownPreviewImage.set({
      id: `files-md-img:${image.path ?? image.url}`,
      name: image.alt || (image.path ? fileBaseName(image.path) : "Image"),
      ...(image.path !== undefined ? { mimeType: mimeTypeForPreviewPath(image.path) } : {}),
      src: image.url,
      downloadUrl: image.url,
      ...(image.path !== undefined ? { filePath: image.path } : {}),
      environmentId: environmentId(),
      threadId: threadId(),
    });
  };

  const handleMarkdownFileLink = (url: string) => {
    const trimmed = url.trim();
    if (trimmed === "" || !isSafeMarkdownLinkUrl(trimmed)) return;
    if (/^https?:\/\//i.test(trimmed)) {
      const win = (
        globalThis as { open?: (u: string, target?: string, features?: string) => unknown }
      ).open;
      if (typeof win === "function") {
        win(trimmed, "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (trimmed.startsWith("#") || /^mailto:/i.test(trimmed)) return;
    const file = openedFile();
    const withoutScheme = trimmed.replace(/^file:\/\//i, "");
    const hashLineMatch = /#L(\d+)$/i.exec(withoutScheme);
    const cleaned = hashLineMatch ? withoutScheme.slice(0, hashLineMatch.index) : withoutScheme;
    const reference = parseFileLineReference(cleaned);
    const rawTarget = reference?.path ?? cleaned;
    const resolved =
      file !== null ? resolveMarkdownRelativePath(file.path, rawTarget) : rawTarget;
    if (resolved === null) return;
    const line =
      reference?.startLine ??
      (hashLineMatch !== null ? Number.parseInt(hashLineMatch[1]!, 10) : null);
    expandAncestors(resolved);
    void openFile(resolved, line, {
      ...(reference !== null
        ? { targetRange: { startLine: reference.startLine, endLine: reference.endLine } }
        : {}),
      focusEditor: true,
    });
  };

  const renderTreeItem = (entry: TreeEntry) => {
    if (entry.id.startsWith(TREE_NOTE_PREFIX)) {
      const isError = entry.id.startsWith(TREE_NOTE_ERROR);
      return (
        <View
          testID={`files-tree-note-${entry.id}`}
          class="h-6 w-full flex-row items-center"
          style={{ paddingLeft: 8 + entry.depth * 12, paddingRight: 8 }}
        >
          <Text
            class="flex-1 min-w-0 truncate text-xs"
            classList={{
              "text-destructive select-text": isError,
              "text-muted-foreground/70": !isError,
            }}
          >
            {entry.label}
          </Text>
        </View>
      );
    }
    return (
      <View
        testID={`files-entry-${entry.id}`}
        accessibilityLabel={entry.folder ? `Folder ${entry.label}` : `Open file ${entry.id}`}
        class="h-6 w-full flex-row items-center gap-1.5"
        style={{ paddingLeft: 6 + entry.depth * 12, paddingRight: 8 }}
      >
        <If when={entry.folder}>
          <UiIcon
            name="chevronRight"
            class="size-3 shrink-0 tint-muted-foreground/70 transition-transform group-aria-expanded:rotate-90"
          />
          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
        </If>
        <If when={!entry.folder}>
          <View class="size-3 shrink-0" />
          <UiIcon
            name={previewCategoryIconName(entry.id)}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
        </If>
        <Text
          class="flex-1 min-w-0 truncate text-xs text-foreground"
          classList={{
            "font-medium": entry.folder,
          }}
        >
          {entry.label}
        </Text>
        <If when={entry.folder && loadingDirs()[entry.id] === true}>
          <Spinner class="size-3 shrink-0 text-muted-foreground" />
        </If>
      </View>
    );
  };

  return (
    <If
      when={!isTopicLead()}
      else={
        <View
          class="h-full min-h-0 flex-1 items-center justify-center bg-background px-6 py-8"
          testID="files-topic-lead-empty"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="folder" />
              <EmptyTitle title="No workspace files in Topic Lead" class="text-sm font-medium" />
              <EmptyDescription
                description="Topic Lead runs in read-only coordination mode with no local code directory. Open Overview or a Worker thread to browse and edit files."
                class="text-xs"
              />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  onPress={() => props.onOpenTopicOverview?.()}
                  testID="files-topic-lead-open-overview"
                  class="h-7 px-3 text-xs"
                />
              </EmptyContent>
            </If>
          </Empty>
        </View>
      }
    >
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 gap-1 border-b border-border/60 px-2 py-1.5">
        <View class="flex-row items-center gap-1">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <BaseInput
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
            class="h-6 flex-1 min-w-0 bg-transparent px-0 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <If when={searchActive() || searchQuery() !== ""}>
            <Tooltip
              trigger={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  icon="x"
                  accessibilityLabel="Clear search"
                  onPress={clearSearch}
                  testID="files-search-clear"
                />
              }
            >
              <TooltipContent text="Clear search" />
            </Tooltip>
          </If>
          <If when={searchQuery().trim() !== "" || searchMode() === "ignored"}>
            <Button
              variant="ghost"
              size="xs"
              label={searching() ? "…" : searchMode() === "ignored" ? "List" : "Search"}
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
              class="h-5 shrink-0 px-1.5 text-[11px]"
            />
          </If>
          <UiTooltip
            text="Refresh files"
            side="bottom"
            align="end"
            trigger={
              <Button
                variant="ghost"
                size="icon-xs"
                icon="refresh-cw"
                accessibilityLabel={
                  treeLoading() || searching() ? "Refreshing files" : "Refresh files"
                }
                disabled={treeLoading() || searching()}
                onPress={refreshCurrent}
                testID="files-refresh"
              />
            }
          />
        </View>

        <View class="flex-row items-center gap-1">
          <Tabs
            value={searchMode()}
            onValueChange={({ value }) => {
              if (value === "files" || value === "content" || value === "ignored") {
                setSearchMode(value);
              }
            }}
          >
            <TabsList accessibilityLabel="Search mode" class={COMPACT_TABS_LIST_CLASS}>
              <TabsTrigger
                value="files"
                label="Files"
                accessibilityLabel="Search filenames"
                testID="files-search-mode-files"
                class={COMPACT_TABS_TRIGGER_CLASS}
              />
              <TabsTrigger
                value="content"
                label="Content"
                accessibilityLabel="Search file contents"
                testID="files-search-mode-content"
                class={COMPACT_TABS_TRIGGER_CLASS}
              />
              <TabsTrigger
                value="ignored"
                label="Ignored"
                accessibilityLabel="List git-ignored files"
                testID="files-search-mode-ignored"
                class={COMPACT_TABS_TRIGGER_CLASS}
              />
            </TabsList>
          </Tabs>
          <View class="flex-1" />
          <If when={searchMode() === "files"}>
            <CompactSelect
              testID="files-entry-filter"
              accessibilityLabel="Filter names by type"
              items={ENTRY_MODE_ITEMS}
              value={entryMode()}
              size="xs"
              onValueChange={({ value }) => {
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
              }}
              class="min-w-[64px] max-w-[100px]"
            />
          </If>
          <If when={searchMode() === "content"}>
            <View class="flex-row items-center gap-0.5">
              <Tooltip
                trigger={
                  <Button
                    variant={searchCaseSensitive() ? "secondary" : "ghost"}
                    size="xs"
                    label="Aa"
                    accessibilityLabel="Case sensitive"
                    onPress={() => {
                      searchCaseSensitive.update((c) => !c);
                      rerunContentSearch();
                    }}
                    testID="files-search-case"
                    class="h-5 min-w-6 px-1 font-mono text-[11px]"
                  />
                }
              >
                <TooltipContent text="Case sensitive" />
              </Tooltip>
              <Tooltip
                trigger={
                  <Button
                    variant={searchWholeWord() ? "secondary" : "ghost"}
                    size="xs"
                    label="W"
                    accessibilityLabel="Whole word"
                    onPress={() => {
                      searchWholeWord.update((c) => !c);
                      rerunContentSearch();
                    }}
                    testID="files-search-word"
                    class="h-5 min-w-6 px-1 font-mono text-[11px]"
                  />
                }
              >
                <TooltipContent text="Whole word" />
              </Tooltip>
              <Tooltip
                trigger={
                  <Button
                    variant={searchRegex() ? "secondary" : "ghost"}
                    size="xs"
                    label=".*"
                    accessibilityLabel="Use regular expression"
                    onPress={() => {
                      searchRegex.update((c) => !c);
                      rerunContentSearch();
                    }}
                    testID="files-search-regex"
                    class="h-5 min-w-6 px-1 font-mono text-[11px]"
                  />
                }
              >
                <TooltipContent text="Regular expression" />
              </Tooltip>
            </View>
          </If>
        </View>
      </View>

      <If when={draftReferences().length > 0}>
        <View
          testID="files-draft-references"
          class="shrink-0 gap-0.5 border-b border-border/60 bg-muted/30 px-2 py-1.5"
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
                <BaseButton
                  onPress={() => openFileLineReference(ref)}
                  accessibilityLabel={`Open ${ref.path} ${range} from draft`}
                  testID={`files-draft-reference-${ref.path}:${ref.startLine}-${ref.endLine}`}
                  class="h-6 flex-row items-center gap-1.5 rounded px-1 transition hover:bg-accent/60 active:opacity-80"
                >
                  <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                    {`${ref.path}:${range}`}
                  </Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={!searchActive() && rootError() !== null}>
        <View class="shrink-0 px-2 pt-2">
          <Alert variant="destructive" icon="circle-alert" class="py-1.5">
            <AlertDescription description={rootError()} />
          </Alert>
        </View>
      </If>

      <ResizablePanelGroup
        axis="vertical"
        class="flex-1 min-h-0 w-full"
        handleClass="bg-border group-hover:bg-ring group-active:bg-primary"
        handleAccessibilityLabel="Resize file tree and editor"
        onResize={({ sizes }) => {
          if (!hasEditorPane() || sizes.length !== 2) return;
          const top = sizes[0];
          const bottom = sizes[1];
          if (
            top !== undefined &&
            bottom !== undefined &&
            top > 0 &&
            bottom > 0
          ) {
            treePaneSize.set(Math.round(top));
            editorPaneSize.set(Math.round(bottom));
          }
        }}
      >
        <ResizablePanel
          size={hasEditorPane() ? treePaneSize() : undefined}
          minSize={120}
          class="w-full min-h-0 flex-col"
        >
      <If when={searchActive()}>
        <Scroll
          class="flex-1 min-h-0"
          contentClass="gap-0.5 p-1.5"
          onScroll={handleFilesScroll}
          scrollEventThrottle={80}
          testID="files-scroll"
        >
          <View class="gap-0.5">
            <View class="flex-row items-center justify-between gap-2 px-1.5 pb-0.5 pt-0.5">
              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-muted-foreground">
                {searchHeaderLabel()}
              </Text>
              <If when={searchCountLabel() !== ""}>
                <Text
                  testID="files-search-count"
                  class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80"
                >
                  {searchCountLabel()}
                </Text>
              </If>
            </View>

            <If when={!!regexWarning()}>
              <Alert icon="triangle-alert" class="my-0.5 py-1.5">
                <AlertDescription
                  description={`Searching as literal text. ${regexWarning()}`}
                  testID="files-search-regex-warning"
                />
              </Alert>
            </If>

            <If when={searchError() !== null}>
              <Alert
                variant="destructive"
                icon="circle-alert"
                testID="files-search-error"
                class="my-0.5 py-1.5"
              >
                <AlertDescription description={searchError() ?? ""} />
                <View class="pt-1">
                  <Button
                    size="xs"
                    variant="outline"
                    label="Retry"
                    disabled={searching()}
                    onPress={() => void runSearch()}
                    testID="files-search-retry"
                  />
                </View>
              </Alert>
            </If>

            <If when={searching() && searchOutcome() === null}>
              <View
                testID="files-search-loading"
                class="flex-row items-center gap-1.5 px-2 py-2"
              >
                <Spinner class="size-3.5 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground">Searching…</Text>
              </View>
            </If>

            <If
              when={
                searchOutcome() !== null &&
                !searching() &&
                searchResultCount() === 0 &&
                searchError() === null
              }
            >
              <Empty testID="files-search-empty" class="py-6">
                <EmptyHeader>
                  <EmptyMedia variant="icon" icon="search" />
                  <EmptyTitle title={searchEmptyLabel()} />
                  <EmptyDescription description="Try a different query or search mode." />
                </EmptyHeader>
              </Empty>
            </If>

            <If when={fileOutcome()}>
              {(outcome) => (
                <Each of={outcome().matches} key={(entry) => `files:${entry.path}`}>
                  {(entry, index) => {
                    const rowKey = () => `files:${entry().path}`;
                    const highlighted = () =>
                      hasCurrentSearchOutcome() && resolvedSearchHighlight() === index();
                    return (
                      <BaseButton
                        ref={(el) => {
                          if (el === null || el === undefined) resultRowRefs.delete(rowKey());
                          else resultRowRefs.set(rowKey(), el);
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
                          name={entry().isDir ? "folder" : previewCategoryIconName(entry().path)}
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
                      </BaseButton>
                    );
                  }}
                </Each>
              )}
            </If>

            <If when={contentOutcome()}>
              {(outcome) => (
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
                      const collapsed = () => collapsedSearchGroups()[group().path] === true;
                      const matchCount = () =>
                        contentMatchCounts().get(group().path) ?? group().matches.length;
                      return (
                        <View class="gap-0.5">
                          <BaseButton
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
                            onPress={() => toggleSearchGroup(group().path, true)}
                            testID={`files-search-group-${group().path}`}
                            class="sticky top-0 z-10 min-h-7 w-full min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md px-1.5 py-0.5 backdrop-blur-sm transition focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:opacity-80"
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
                              name={previewCategoryIconName(group().path)}
                              class="size-3.5 shrink-0 tint-muted-foreground"
                            />
                            <View
                              testID={`files-search-group-path-${group().path}`}
                              class="min-w-0 flex-1"
                              classList={{
                                "flex-row items-center gap-1.5": !compactContentGroupHeader(),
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
                                      ? { writingDirection: "ltr", textOverflow: "ellipsis-middle" }
                                      : { writingDirection: "ltr", textOverflow: "ellipsis" }
                                  }
                                >
                                  {group().directory}
                                </Text>
                              </If>
                              <If when={group().directory === "" && !compactContentGroupHeader()}>
                                <View class="flex-1" />
                              </If>
                            </View>
                            <Text
                              testID={`files-search-group-count-${group().path}`}
                              class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/75"
                            >
                              {`${matchCount()}`}
                            </Text>
                          </BaseButton>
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
                                  <BaseButton
                                    ref={(el) => {
                                      if (el === null || el === undefined) {
                                        resultRowRefs.delete(rowKey());
                                      } else {
                                        resultRowRefs.set(rowKey(), el);
                                        if (pendingResultReveal?.key === rowKey()) {
                                          const focus = pendingResultReveal.focus;
                                          pendingResultReveal = null;
                                          queueMicrotask(() => {
                                            if (!hasCurrentSearchOutcome()) return;
                                            const row = resultRowRefs.get(rowKey());
                                            row?.reveal({ vertical: "nearest", animated: false });
                                            if (focus) row?.focus();
                                          });
                                        }
                                      }
                                    }}
                                    selected={highlighted()}
                                    onPress={() => void openFile(match().path, match().line)}
                                    onMouseEnter={() => {
                                      if (hasCurrentSearchOutcome()) {
                                        searchHighlight.set(resultIndex());
                                      }
                                    }}
                                    onFocusIn={() => {
                                      if (hasCurrentSearchOutcome()) {
                                        searchHighlight.set(resultIndex());
                                      }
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
                                      "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                                      "hover:bg-accent/60": !highlighted(),
                                    }}
                                  >
                                    <Text
                                      testID={`files-search-line-${resultIndex()}`}
                                      class="shrink-0 text-right text-[11px] font-mono tabular-nums text-muted-foreground/70"
                                      style={{ width: contentLineNumberWidth() }}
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
                                  </BaseButton>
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
                      variant="outline"
                      size="xs"
                      label={`Show more matches (${Math.min(
                        visibleMatchCount(),
                        outcome().matches.length,
                      )} of ${outcome().matches.length})`}
                      onPress={showMoreContentMatches}
                      testID="files-search-load-more"
                      class="w-full"
                    />
                  </If>
                </View>
              )}
            </If>

            <If when={ignoredOutcome()}>
              {(outcome) => (
                <Each of={outcome().files} key={(file) => `ignored:${file.path}`}>
                  {(file, index) => {
                    const rowKey = () => `ignored:${file().path}`;
                    const highlighted = () =>
                      hasCurrentSearchOutcome() && resolvedSearchHighlight() === index();
                    return (
                      <BaseButton
                        ref={(el) => {
                          if (el === null || el === undefined) resultRowRefs.delete(rowKey());
                          else resultRowRefs.set(rowKey(), el);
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
                          name={previewCategoryIconName(file().path)}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                          {file().path}
                        </Text>
                        <Text class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/75">
                          {formatByteLength(file().byteLength)}
                        </Text>
                      </BaseButton>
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
        </Scroll>
      </If>

      <If when={!searchActive()}>
        <Tree
          ref={(el) => {
            treeRef = el;
          }}
          items={treeItems()}
          expanded={expandedDirList()}
          selected={selectedTreeId()}
          onExpandedChange={({ expanded }) => handleTreeExpandedChange(expanded)}
          onSelectedChange={({ selected }) => selectedTreeId.set(selected)}
          onItemPress={({ id, clicks }) => {
            if (clicks < 2) handleTreeActivate(id);
          }}
          onAction={({ id }) => handleTreeActivate(id)}
          accessibilityLabel="Workspace files"
          testID="files-scroll"
          class="flex-1 min-h-0"
          listClass="p-1.5"
          itemClass="group rounded-md transition hover:bg-accent/60 selected:bg-accent/80 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-100"
          renderItem={renderTreeItem}
          empty={
            <View class="w-full">
              <If when={rootLoading() && rootEntries() === null && rootError() === null}>
                <View class="flex-row items-center justify-center gap-2 py-8">
                  <Spinner class="size-3.5 text-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">Loading files…</Text>
                </View>
              </If>
              <If when={rootEntries() !== null && rootEntries()?.length === 0 && rootError() === null}>
                <Empty class="py-8">
                  <EmptyHeader>
                    <EmptyMedia variant="icon" icon="folder" />
                    <EmptyTitle title="This folder is empty." />
                    <EmptyDescription description="No files found in the workspace root." />
                  </EmptyHeader>
                </Empty>
              </If>
            </View>
          }
        />
      </If>
        </ResizablePanel>

        <ResizablePanel
          size={editorPaneSize()}
          minSize={120}
          visible={hasEditorPane()}
          class="w-full min-h-0 flex-col"
        >
      <If when={hasEditorPane()}>
        <View class="flex-1 min-h-0 flex-col gap-1.5 bg-background p-2">
          <If when={fileError() !== null}>
            <Alert variant="destructive" icon="circle-alert" testID="files-file-error" class="py-1.5">
              <AlertDescription description={fileError()} />
            </Alert>
          </If>

          <If when={fileLoading() && openedFile() === null}>
            <View class="flex-row items-center gap-1.5 py-1">
              <Spinner class="size-3.5 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Opening file…</Text>
            </View>
          </If>

          <If when={openedFile() !== null}>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <UiIcon
                name={previewCategoryIconName(openedFile()?.path ?? "", openedFile()?.binary)}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
              <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                {openedFile()?.path}
              </Text>
              <If when={hasMultiplePreviewModes() && currentPreviewResolution() !== null}>
                <Tabs
                  value={activePreviewMode()}
                  onValueChange={({ value }) => {
                    const modes = currentPreviewResolution()?.modes ?? [];
                    if (
                      (value === "preview" ||
                        value === "table" ||
                        value === "source" ||
                        value === "binary") &&
                      modes.includes(value)
                    ) {
                      activePreviewMode.set(value);
                      if (value !== "source") dismissFloatingSelection();
                    }
                  }}
                >
                  <TabsList
                    accessibilityLabel="File preview mode"
                    testID="files-preview-mode-toggle"
                    class={`${COMPACT_TABS_LIST_CLASS} shrink-0`}
                  >
                    <Each
                      of={currentPreviewResolution()!.modes}
                      key={(mode) => `mode-${mode}`}
                    >
                      {(mode) => (
                        <TabsTrigger
                          value={mode()}
                          label={previewModeLabel(mode())}
                          accessibilityLabel={`Switch to ${previewModeLabel(mode())} view`}
                          testID={`files-preview-mode-${mode()}`}
                          class={`${COMPACT_TABS_TRIGGER_CLASS} gap-1`}
                        />
                      )}
                    </Each>
                  </TabsList>
                </Tabs>
              </If>
              <If when={currentPreviewResolution()?.category === "binary"}>
                <Text class="shrink-0 font-mono text-[11px] text-muted-foreground/80">
                  {previewCategoryLabel("binary", openedFile()?.path)}
                </Text>
              </If>
              <If when={openedFile()?.truncated === true && !openedFile()?.binary}>
                <Text class="shrink-0 text-[11px] text-muted-foreground/80">read-only</Text>
              </If>
              <If when={draftDirty()}>
                <View class="shrink-0 flex-row items-center gap-1">
                  <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
                  <Text class="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    modified
                  </Text>
                </View>
              </If>
              <Tooltip
                trigger={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    icon="copy"
                    accessibilityLabel="Copy file path"
                    onPress={() => void copyOpenedFilePath()}
                    testID="files-copy-path"
                  />
                }
              >
                <TooltipContent text="Copy path" />
              </Tooltip>
              <If when={canDownloadRawFile() && currentPreviewResolution()?.category !== "text"}>
                <Tooltip
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      icon="download"
                      accessibilityLabel="Open or download raw file"
                      onPress={() => {
                        const path = openedFile()?.path;
                        if (path) void openOrDownloadRawFile(path);
                      }}
                      testID="files-open-raw"
                    />
                  }
                >
                  <TooltipContent text="Open / Download raw" />
                </Tooltip>
              </If>
              <If when={openedFile()?.binary !== true && !isPureBinaryPreview()}>
                <Tooltip
                  trigger={
                    <Button
                      variant={quoteOpen() ? "secondary" : "ghost"}
                      size="icon-xs"
                      icon="message-square"
                      disabled={quoting()}
                      accessibilityLabel="Quote file excerpt to chat"
                      onPress={handleQuoteButton}
                      testID="files-quote-to-chat"
                    />
                  }
                >
                  <TooltipContent text="Quote to composer" />
                </Tooltip>
              </If>
              <If when={openedFile()?.binary !== true && !isPureBinaryPreview()}>
                <Button
                  size="xs"
                  variant="default"
                  label={saving() ? "Saving…" : "Save"}
                  disabled={!canSave()}
                  onPress={() => void save()}
                  testID="files-save"
                  class="h-6 px-2.5 text-xs font-medium border border-transparent bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100"
                />
              </If>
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
                <Button
                  size="xs"
                  variant="outline"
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
                    class="h-6 w-14 px-1.5 font-mono text-xs"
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
                    class="h-6 w-14 px-1.5 font-mono text-xs"
                  />
                  <View class="flex-1" />
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    icon="x"
                    accessibilityLabel="Close quote strip"
                    onPress={() => {
                      quoteOpen.set(false);
                      recordQuoteState();
                      restoreEditorFocusAndSelection();
                    }}
                  />
                </View>
                <View class="flex-row items-center gap-1.5">
                  <BaseInput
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
                  <Button
                    size="xs"
                    variant="secondary"
                    label={quoting() ? "Inserting…" : "Insert into composer"}
                    disabled={quoting()}
                    onPress={insertQuoteRange}
                    testID="files-quote-insert"
                  />
                </View>
              </View>
            </If>

            <If when={saveError() !== null}>
              <Alert variant="destructive" icon="circle-alert" class="py-1.5">
                <AlertDescription description={saveError()} />
              </Alert>
            </If>

            <If when={saveStatus() !== null}>
              <Text class="text-xs text-emerald-700 dark:text-emerald-300">
                {saveStatus()}
              </Text>
            </If>

            <If when={conflict() !== null}>
              <View
                class="min-h-0 flex-col"
                classList={{
                  "flex-1": conflictDiffActive(),
                  "shrink-0": !conflictDiffActive(),
                }}
              >
                <Scroll
                  class="min-h-0"
                  classList={{
                    "flex-1": conflictDiffActive(),
                  }}
                  style={conflictDiffActive() ? undefined : { maxHeight: 240 }}
                >
                  <Alert
                    icon="triangle-alert"
                    testID="files-conflict"
                    class="gap-1.5 border-amber-500/30 bg-amber-500/10 py-2"
                  >
                <AlertTitle title="External edit conflict" class="text-xs text-amber-800 dark:text-amber-200" />
                <AlertDescription
                  description={
                    conflict()?.missing
                      ? "File deleted on disk. Your draft is still here."
                      : "This file changed on disk after it was opened. Your save was not written."
                  }
                  class="text-xs text-amber-800/90 dark:text-amber-200/90"
                />
                <View class="gap-1 pt-1">
                  <Text class="text-[11px] font-medium text-amber-800 dark:text-amber-200">
                    Disk content
                  </Text>
                  <Scroll
                    style={{ maxHeight: 72 }}
                    contentClass="rounded-md border border-border/60 bg-background p-1.5"
                  >
                    <Text class="text-xs font-mono select-text text-foreground">
                      {openConflictContent() ?? "(disk content unavailable)"}
                    </Text>
                  </Scroll>
                </View>
                <If when={!conflictDiscardConfirm()}>
                  <View class="flex-row flex-wrap items-center gap-1.5 pt-1">
                    <Button
                      size="xs"
                      variant="outline"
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
                      onPress={() => conflictDiffOpen.update((open) => !open)}
                      testID="files-conflict-diff-toggle"
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      label="Reload disk version"
                      disabled={conflict()?.missing === true || saving()}
                      onPress={requestConflictDiscard}
                      testID="files-conflict-reload"
                    />
                    <Button
                      size="xs"
                      variant="destructive"
                      label="Overwrite disk"
                      disabled={saving() || openConflictContent() === null}
                      onPress={() => void save("overwrite")}
                      testID="files-conflict-overwrite"
                    />
                    <If when={conflict()?.missing === true}>
                      <Button
                        size="xs"
                        variant="default"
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
                      if (event.key === "Escape") cancelConflictDiscard();
                    }}
                    class="mt-1 gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 p-2"
                  >
                    <Text
                      testID="files-conflict-discard-message"
                      role="status"
                      class="text-xs text-red-700 dark:text-red-300"
                    >
                      Discard your local draft and load the disk version? This cannot be undone.
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="destructive"
                        label="Discard draft and load disk"
                        disabled={saving() || fileLoading()}
                        onPress={confirmConflictDiscard}
                        testID="files-conflict-reload-confirm"
                      />
                      <BaseButton
                        ref={(el) => {
                          conflictReloadCancelRef = el ?? null;
                        }}
                        onPress={cancelConflictDiscard}
                        accessibilityLabel="Keep draft and cancel reloading disk"
                        testID="files-conflict-reload-cancel"
                        class="h-6 flex-row items-center justify-center rounded-md border border-border/70 bg-background px-2 text-xs font-medium text-foreground transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <Text class="text-xs">Keep draft</Text>
                      </BaseButton>
                    </View>
                  </View>
                </If>
                <If when={conflictDiffOpen() && conflictDiff() !== null}>
                  <View
                    testID="files-conflict-diff"
                    role="region"
                    accessibilityLabel="Draft and disk differences"
                    class="mt-1 gap-1 rounded-md border border-border/60 bg-background p-1.5"
                  >
                    <View class="flex-row items-center justify-between gap-2 px-1">
                      <Text class="text-[11px] font-medium text-foreground">
                        Disk vs draft
                      </Text>
                      <Text
                        testID="files-conflict-diff-summary"
                        class="text-[11px] text-muted-foreground"
                      >
                        {conflictDiffSummary()}
                      </Text>
                    </View>
                    <DiffView
                      oldValue={openConflictContent() ?? ""}
                      newValue={editorValue()}
                      language={openedFile()?.path ?? null}
                      layout="unified"
                      fontSize={11}
                      lineHeight={18}
                      style={{ height: 160 }}
                      class="w-full rounded border border-border/50"
                    />
                    <If when={conflictDiff()?.truncated === true}>
                      <Text
                        testID="files-conflict-diff-truncated"
                        class="px-1 text-[10px] text-muted-foreground/70"
                      >
                        {conflictDiff()?.tooLarge === true
                          ? "Line comparison is limited for this file. Use the disk content above or reload to inspect it."
                          : "Diff preview limited. Only the first differing section is shown."}
                      </Text>
                    </If>
                  </View>
                </If>
                  </Alert>
                </Scroll>
              </View>
            </If>

            {/* IMAGE / SVG PREVIEW */}
            <If
              when={
                (currentPreviewResolution()?.category === "image" ||
                  currentPreviewResolution()?.category === "svg") &&
                activePreviewMode() === "preview"
              }
            >
              <View
                testID="files-image-preview"
                class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
              >
                <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-1.5 border-b border-border/50 bg-muted/30 px-2 py-1">
                  <ButtonGroup accessibilityLabel="Image zoom controls">
                    <Button
                      variant="outline"
                      size="icon-xs"
                      icon="minus"
                      accessibilityLabel="Zoom out"
                      disabled={imageUnavailable() || imageZoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                      onPress={() => applyImageZoom("out")}
                      testID="files-image-zoom-out"
                    />
                    <Badge
                      variant="secondary"
                      label={imageZoomLabel()}
                      testID="files-image-zoom-level"
                      class="h-6 min-w-12 justify-center px-2 font-mono text-[11px] tabular-nums"
                    />
                    <Button
                      variant="outline"
                      size="icon-xs"
                      icon="plus"
                      accessibilityLabel="Zoom in"
                      disabled={imageUnavailable() || imageZoom() >= IMAGE_PREVIEW_MAX_ZOOM}
                      onPress={() => applyImageZoom("in")}
                      testID="files-image-zoom-in"
                    />
                    <Button
                      variant="ghost"
                      size="xs"
                      label="Reset"
                      accessibilityLabel="Reset zoom"
                      disabled={imageUnavailable() || imageZoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                      onPress={() => applyImageZoom("reset")}
                      testID="files-image-zoom-reset"
                      class="h-6 px-1.5 text-[11px]"
                    />
                  </ButtonGroup>

                  <View class="flex-row items-center gap-1.5">
                    <ButtonGroup accessibilityLabel="Image background tone">
                      <Button
                        variant={imageBgTone() === "checker" ? "secondary" : "ghost"}
                        size="xs"
                        label="Checker"
                        accessibilityLabel="Checker background"
                        onPress={() => imageBgTone.set("checker")}
                        testID="files-image-bg-checker"
                        class="h-6 px-1.5 text-[11px]"
                      />
                      <Button
                        variant={imageBgTone() === "dark" ? "secondary" : "ghost"}
                        size="xs"
                        label="Dark"
                        accessibilityLabel="Dark background"
                        onPress={() => imageBgTone.set("dark")}
                        testID="files-image-bg-dark"
                        class="h-6 px-1.5 text-[11px]"
                      />
                      <Button
                        variant={imageBgTone() === "light" ? "secondary" : "ghost"}
                        size="xs"
                        label="Light"
                        accessibilityLabel="Light background"
                        onPress={() => imageBgTone.set("light")}
                        testID="files-image-bg-light"
                        class="h-6 px-1.5 text-[11px]"
                      />
                    </ButtonGroup>
                    <If when={canDownloadRawFile()}>
                      <Button
                        variant="outline"
                        size="xs"
                        icon="download"
                        label="Open raw"
                        onPress={() => {
                          const path = openedFile()?.path;
                          if (path) void openOrDownloadRawFile(path);
                        }}
                        testID="files-image-open-raw"
                        class="h-6 px-1.5 text-[11px]"
                      />
                    </If>
                  </View>
                </View>

                <If when={currentPreviewResolution()?.category === "svg" && draftDirty()}>
                  <View class="shrink-0 border-b border-border/50 bg-amber-500/10 px-2 py-1">
                    <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                      Showing saved SVG. Save your edits to refresh the preview.
                    </Text>
                  </View>
                </If>

                <View
                  class="relative flex-1 min-h-0 w-full items-center justify-center overflow-hidden"
                  classList={{
                    "bg-zinc-950": imageBgTone() === "dark",
                    "bg-white": imageBgTone() === "light",
                    "bg-zinc-200": imageBgTone() === "checker",
                  }}
                  onLayout={({ bounds }) => {
                    if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
                    const nextW = Math.max(120, Math.round(bounds.size.width - 16));
                    const nextH = Math.max(
                      120,
                      Math.round(bounds.size.height > 16 ? bounds.size.height - 16 : 260),
                    );
                    const current = untracked(() => imageViewportSize());
                    if (current.width !== nextW || current.height !== nextH) {
                      imageViewportSize.set({ width: nextW, height: nextH });
                    }
                  }}
                >
                  <If when={imageBgTone() === "checker"}>
                    <Image
                      src={CHECKER_BG_SVG}
                      accessibilityLabel=""
                      class="pointer-events-none absolute inset-0 h-full w-full object-cover"
                    />
                  </If>
                  <If
                    when={!rawFileLoading()}
                    else={
                      <View
                        testID="files-image-loading"
                        class="flex-row items-center gap-2 p-6"
                      >
                        <Spinner class="size-4 text-muted-foreground" />
                        <Text class="text-xs text-muted-foreground">Loading image…</Text>
                      </View>
                    }
                  >
                    <If
                      when={!imageUnavailable()}
                      else={
                        <Alert
                          variant="destructive"
                          icon="circle-alert"
                          testID="files-image-error"
                          class="m-4 max-w-sm"
                        >
                          <AlertDescription
                            description={
                              rawFileUrl() === null
                                ? "Image preview is unavailable for this connection."
                                : "Unable to load image. The file may be missing or unreadable."
                            }
                            class="text-xs"
                          />
                        </Alert>
                      }
                    >
                      <Scroll
                        ref={(el) => {
                          imageScrollRef = el;
                        }}
                        minimumZoomScale={IMAGE_PREVIEW_MIN_ZOOM}
                        maximumZoomScale={IMAGE_PREVIEW_MAX_ZOOM}
                        zoomScale={imageZoom()}
                        onScroll={({ zoomScale }) => {
                          if (Number.isFinite(zoomScale)) {
                            imageZoom.set(clampPreviewZoom(zoomScale));
                          }
                        }}
                        zoomable
                        centerContent
                        style={{
                          width: imageViewportSize().width,
                          height: imageViewportSize().height,
                        }}
                        testID="files-image-scroll"
                      >
                        <View
                          style={{
                            width: imageViewportSize().width,
                            height: imageViewportSize().height,
                          }}
                          class="items-center justify-center p-2"
                        >
                          <Image
                            src={rawFileUrl() ?? ""}
                            accessibilityLabel={fileBaseName(openedFile()?.path ?? "")}
                            onLoad={({ size }) => {
                              if (size.width > 0 && size.height > 0) {
                                imageNaturalSize.set({ width: size.width, height: size.height });
                              }
                            }}
                            onError={() => imageFailedUrl.set(rawFileUrl())}
                            style={{
                              width: imageFittedSize().width,
                              height: imageFittedSize().height,
                            }}
                            class="object-contain"
                            testID="files-image-img"
                          />
                        </View>
                      </Scroll>
                    </If>
                  </If>
                </View>
              </View>
            </If>

            {/* AUDIO PREVIEW */}
            <If when={currentPreviewResolution()?.category === "audio"}>
              <View
                testID="files-audio-preview"
                class="flex-1 min-h-0 flex-col items-center justify-center gap-3 overflow-hidden rounded-md border border-border/60 bg-muted/20 p-4"
                onLayout={({ bounds }) => {
                  if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
                  const nextW = Math.max(200, Math.round(bounds.size.width - 32));
                  const nextH = Math.max(160, Math.round(bounds.size.height > 32 ? bounds.size.height - 32 : 240));
                  const current = untracked(() => mediaViewportSize());
                  if (current.width !== nextW || current.height !== nextH) {
                    mediaViewportSize.set({ width: nextW, height: nextH });
                  }
                }}
              >
                <If
                  when={!rawFileLoading()}
                  else={
                    <View
                      testID="files-audio-loading"
                      class="flex-row items-center gap-2 p-6"
                    >
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-xs text-muted-foreground">Loading audio…</Text>
                    </View>
                  }
                >
                  <If
                    when={rawFileUrl() !== null}
                    else={
                      <Empty class="py-6">
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <UiIcon name="music" class="size-5 tint-muted-foreground" />
                          </EmptyMedia>
                          <EmptyTitle title="Audio preview unavailable" />
                          <EmptyDescription description="Direct audio streaming is unavailable for this connection." />
                        </EmptyHeader>
                      </Empty>
                    }
                  >
                    <View
                      class="overflow-hidden rounded-lg border border-border/70 bg-black"
                      style={{ width: Math.min(mediaViewportSize().width, 620), height: 180 }}
                    >
                      <WebView
                        testID="files-audio-webview"
                        style={{ width: Math.min(mediaViewportSize().width, 620), height: 180 }}
                        incognito
                        src={buildHtmlDataUri(
                          buildAudioPlayerHtml(
                            rawFileUrl()!,
                            fileBaseName(openedFile()?.path ?? ""),
                            mimeTypeForPreviewPath(openedFile()?.path ?? ""),
                          ),
                        )}
                      />
                    </View>
                    <Button
                      variant="outline"
                      size="xs"
                      icon="download"
                      label="Open / Download raw"
                      onPress={() => {
                        const path = openedFile()?.path;
                        if (path) void openOrDownloadRawFile(path);
                      }}
                      testID="files-audio-open-raw"
                    />
                  </If>
                </If>
              </View>
            </If>

            {/* VIDEO PREVIEW */}
            <If when={currentPreviewResolution()?.category === "video"}>
              <View
                testID="files-video-preview"
                class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
              >
                <View class="shrink-0 flex-row items-center justify-between border-b border-border/50 bg-muted/30 px-2 py-1">
                  <Text class="truncate font-mono text-[11px] text-muted-foreground">
                    {fileBaseName(openedFile()?.path ?? "")}
                  </Text>
                  <If when={canDownloadRawFile()}>
                    <Button
                      variant="outline"
                      size="xs"
                      icon="download"
                      label="Open raw"
                      onPress={() => {
                        const path = openedFile()?.path;
                        if (path) void openOrDownloadRawFile(path);
                      }}
                      testID="files-video-open-raw"
                      class="h-6 px-1.5 text-[11px]"
                    />
                  </If>
                </View>
                <View
                  class="flex-1 min-h-0 items-center justify-center bg-black"
                  onLayout={({ bounds }) => {
                    if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
                    const nextW = Math.max(160, Math.round(bounds.size.width));
                    const nextH = Math.max(120, Math.round(bounds.size.height > 0 ? bounds.size.height : 280));
                    const current = untracked(() => mediaViewportSize());
                    if (current.width !== nextW || current.height !== nextH) {
                      mediaViewportSize.set({ width: nextW, height: nextH });
                    }
                  }}
                >
                  <If
                    when={!rawFileLoading()}
                    else={
                      <View
                        testID="files-video-loading"
                        class="flex-row items-center gap-2 p-6"
                      >
                        <Spinner class="size-4 text-muted-foreground" />
                        <Text class="text-xs text-muted-foreground">Loading video…</Text>
                      </View>
                    }
                  >
                    <If
                      when={rawFileUrl() !== null}
                      else={
                        <Empty class="py-6">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <UiIcon name="film" class="size-5 tint-muted-foreground" />
                            </EmptyMedia>
                            <EmptyTitle title="Video preview unavailable" />
                            <EmptyDescription description="Direct video streaming is unavailable for this connection." />
                          </EmptyHeader>
                        </Empty>
                      }
                    >
                      <WebView
                        testID="files-video-webview"
                        style={{
                          width: mediaViewportSize().width,
                          height: mediaViewportSize().height,
                        }}
                        incognito
                        src={buildHtmlDataUri(
                          buildVideoPlayerHtml(
                            rawFileUrl()!,
                            fileBaseName(openedFile()?.path ?? ""),
                            mimeTypeForPreviewPath(openedFile()?.path ?? ""),
                          ),
                        )}
                      />
                    </If>
                  </If>
                </View>
              </View>
            </If>

            {/* PDF PREVIEW */}
            <If when={currentPreviewResolution()?.category === "pdf"}>
              <View
                testID="files-pdf-preview"
                class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
              >
                <View class="shrink-0 flex-row items-center justify-between border-b border-border/50 bg-muted/30 px-2 py-1">
                  <Text class="truncate font-mono text-[11px] text-muted-foreground">
                    {fileBaseName(openedFile()?.path ?? "")}
                  </Text>
                  <If when={canDownloadRawFile()}>
                    <Button
                      variant="outline"
                      size="xs"
                      icon="download"
                      label="Open raw"
                      onPress={() => {
                        const path = openedFile()?.path;
                        if (path) void openOrDownloadRawFile(path);
                      }}
                      testID="files-pdf-open-raw"
                      class="h-6 px-1.5 text-[11px]"
                    />
                  </If>
                </View>
                <View
                  class="flex-1 min-h-0 items-center justify-center bg-muted/20"
                  onLayout={({ bounds }) => {
                    if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
                    const nextW = Math.max(160, Math.round(bounds.size.width));
                    const nextH = Math.max(120, Math.round(bounds.size.height > 0 ? bounds.size.height : 320));
                    const current = untracked(() => mediaViewportSize());
                    if (current.width !== nextW || current.height !== nextH) {
                      mediaViewportSize.set({ width: nextW, height: nextH });
                    }
                  }}
                >
                  <If
                    when={!rawFileLoading()}
                    else={
                      <View
                        testID="files-pdf-loading"
                        class="flex-row items-center gap-2 p-6"
                      >
                        <Spinner class="size-4 text-muted-foreground" />
                        <Text class="text-xs text-muted-foreground">Loading PDF…</Text>
                      </View>
                    }
                  >
                    <If
                      when={rawFileUrl() !== null}
                      else={
                        <Empty class="py-6">
                          <EmptyHeader>
                            <EmptyMedia variant="icon" icon="file-text" />
                            <EmptyTitle title="PDF preview unavailable" />
                            <EmptyDescription description="Direct PDF viewing is unavailable for this connection." />
                          </EmptyHeader>
                        </Empty>
                      }
                    >
                      <WebView
                        testID="files-pdf-webview"
                        style={{
                          width: mediaViewportSize().width,
                          height: mediaViewportSize().height,
                        }}
                        incognito
                        src={rawFileUrl()!}
                      />
                    </If>
                  </If>
                </View>
              </View>
            </If>

            {/* BINARY FILE CARD */}
            <If when={currentPreviewResolution()?.category === "binary"}>
              <View
                testID="files-binary-card"
                class="flex-1 min-h-0 items-center justify-center rounded-md border border-border/60 bg-muted/20 p-6"
              >
                <View class="w-full max-w-sm items-center gap-3 rounded-xl border border-border/70 bg-background p-6">
                  <View class="size-12 items-center justify-center rounded-xl bg-muted/60">
                    <UiIcon
                      name={previewCategoryIconName(openedFile()?.path ?? "", true)}
                      class="size-6 tint-muted-foreground"
                    />
                  </View>
                  <View class="w-full items-center gap-1">
                    <Text class="text-center text-sm font-semibold text-foreground">
                      {fileBaseName(openedFile()?.path ?? "")}
                    </Text>
                    <Text class="w-full truncate text-center font-mono text-[11px] text-muted-foreground">
                      {openedFile()?.path ?? ""}
                    </Text>
                    <View class="flex-row items-center gap-1.5 pt-1">
                      <Badge
                        variant="secondary"
                        label={
                          fileExtension(openedFile()?.path ?? "") !== ""
                            ? `.${fileExtension(openedFile()?.path ?? "").toUpperCase()}`
                            : "BINARY"
                        }
                        class="font-mono text-[10px]"
                      />
                      <If when={(openedFile()?.sizeBytes ?? 0) > 0}>
                        <Badge
                          variant="outline"
                          label={formatByteLength(openedFile()?.sizeBytes ?? 0)}
                          class="font-mono text-[10px]"
                        />
                      </If>
                    </View>
                  </View>
                  <Text class="text-center text-xs text-muted-foreground">
                    Binary file cannot be edited as text or previewed inline.
                  </Text>
                  <If when={canDownloadRawFile()}>
                    <Button
                      variant="default"
                      size="sm"
                      icon="download"
                      label="Open / Download"
                      onPress={() => {
                        const path = openedFile()?.path;
                        if (path) void openOrDownloadRawFile(path);
                      }}
                      testID="files-binary-download"
                    />
                  </If>
                </View>
              </View>
            </If>

            {/* MARKDOWN PREVIEW */}
            <If
              when={
                currentPreviewResolution()?.category === "markdown" &&
                activePreviewMode() === "preview" &&
                openedFile()?.binary !== true
              }
            >
              <View
                testID="files-markdown-preview"
                class="flex-1 min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background"
              >
                <If when={draftDirty()}>
                  <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-amber-500/10 px-2.5 py-1">
                    <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                      Previewing unsaved edits.
                    </Text>
                  </View>
                </If>
                <Scroll
                  class="flex-1 min-h-0"
                  contentClass="p-4"
                  testID="files-markdown-scroll"
                >
                  <View class="mx-auto w-full max-w-3xl">
                    <TimelineMarkdown
                      markdown={editorValue()}
                      streaming={false}
                      onLinkPress={handleMarkdownFileLink}
                      onOpenHtmlPreview={(req) => markdownHtmlPreview.set(req)}
                      onCopyText={copyTextToClipboard}
                      resolveImageUrl={resolveMarkdownImage}
                      onPreviewImage={openMarkdownImagePreview}
                    />
                  </View>
                </Scroll>
              </View>
            </If>

            {/* CSV / TSV TABLE PREVIEW */}
            <If
              when={
                currentPreviewResolution()?.category === "table" &&
                activePreviewMode() === "table" &&
                openedFile()?.binary !== true
              }
            >
              <View
                testID="files-table-preview"
                class="flex-1 min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background"
              >
                <If when={draftDirty()}>
                  <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-amber-500/10 px-2.5 py-1">
                    <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                      Previewing unsaved edits.
                    </Text>
                  </View>
                </If>
                <If when={delimitedTable() !== null}>
                  <If
                    when={
                      delimitedTable()!.headers.length > 0 ||
                      delimitedTable()!.rows.length > 0
                    }
                    else={
                      <Empty class="py-8">
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <UiIcon name="table" class="size-5 tint-muted-foreground" />
                          </EmptyMedia>
                          <EmptyTitle title="Empty table" />
                          <EmptyDescription description="No rows found in this delimited file." />
                        </EmptyHeader>
                      </Empty>
                    }
                  >
                    <View class="flex-1 min-h-0 flex-col">
                      <DataTable
                        testID="files-table-scroll"
                        accessibilityLabel={openedFile()?.path ? `${openedFile()!.path} table` : "Table preview"}
                        columns={delimitedDataTable()?.columns ?? []}
                        data={delimitedDataTable()?.data ?? []}
                        sort={tableSort()}
                        onSortChange={({ sort }) => tableSort.set(sort)}
                        rowHeader
                        stripe
                        resizableColumns
                        cellSelectable
                        cellRangeSelectable
                        fontSize={12}
                        rowHeight={26}
                        headerHeight={28}
                        classes={DELIMITED_TABLE_CLASSES}
                        class="flex-1 min-h-0 w-full"
                      />
                      <If when={delimitedTable()!.truncated}>
                        <Text
                          testID="files-table-truncated"
                          class="shrink-0 border-t border-border/50 px-3 py-1.5 text-xs text-muted-foreground"
                        >
                          {`Showing first ${MAX_FILES_TABLE_ROWS} rows. Switch to Source to view or edit the full file.`}
                        </Text>
                      </If>
                    </View>
                  </If>
                </If>
              </View>
            </If>

            <If when={openedFile()?.truncated === true && !openedFile()?.binary}>
              <Alert icon="info" testID="files-preview-truncated" class="py-1.5">
                <AlertDescription description="First 1 MiB only. This preview is read-only." />
              </Alert>
            </If>

            <If when={openedFile()?.binary !== true && activePreviewMode() === "source"}>
              <Editor
                ref={(el) => {
                  editorRef = el;
                }}
                value={editorValue()}
                language={openedFile()?.path ?? null}
                readOnly={fileLoading() || openedFile()?.truncated === true}
                lineNumbers
                folding
                activeLine
                indentGuides
                fontSize={12}
                lineHeight={18}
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
                onSelectionChange={({ selections }) => handleEditorSelections(selections)}
                onFocus={() => {
                  editorFocused = true;
                }}
                onBlur={() => {
                  editorFocused = false;
                  scheduleFloatingSelectionClear();
                }}
                accessibilityLabel={editorLabel()}
                testID="files-editor"
                class="flex-1 min-h-0 w-full rounded-md border border-border/60 bg-background"
              />
            </If>
          </If>
        </View>
      </If>
        </ResizablePanel>
      </ResizablePanelGroup>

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
              <Button
                size="xs"
                variant="ghost"
                icon="message-square"
                label="Quote"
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
              />
              <Button
                size="xs"
                variant="ghost"
                icon="message-square"
                label="Comment"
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
              />
            </View>
          </Overlay>
        )}
      </If>
      <AttachmentPreviewDialog
        open={markdownPreviewImage() !== null}
        items={markdownPreviewImage() !== null ? [markdownPreviewImage()!] : []}
        registry={props.registry}
        onOpenFile={(path) => {
          expandAncestors(path);
          void openFile(path);
        }}
        onClose={() => markdownPreviewImage.set(null)}
      />

      <HtmlPreviewDialog
        request={markdownHtmlPreview()}
        onClose={() => markdownHtmlPreview.set(null)}
        onCopyText={copyTextToClipboard}
      />
    </View>
    </If>
  );
}
