// File viewer, editor, persistence, conflict handling, quoting, floating selection
// toolbar and preview state for FilesTab.
//
// FilesTab creates one controller for its lifetime and wires it into FilesEditorPane,
// FilesPreviewViews, the floating selection toolbar and the preview dialogs.

import {
  computed,
  signal,
  type Accessor,
  type Bounds,
  type InputRef,
  type PinchEvent,
  type Signal,
  type ViewRef,
  type WheelEvent,
} from "nsh";
import type {
  DataTableSort,
  EditorPosition,
  EditorRef,
  EditorSelection,
} from "nsh/base";
import { toast } from "nsh-shadcn";

import type {
  FileContent,
  FileWriteRequest,
  FileWriteResult,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  bytesToBase64,
  inferAttachmentMimeFromId,
  isEnvironmentPinned,
  resolveAttachmentImageUrlState,
  resolveWorkspaceRawFileUrlState,
  type AttachmentMediaRegistry,
  type MediaUrlState,
} from "./attachmentMedia";
import {
  buildDelimitedDataTable,
  computeFittedImageSize,
  parseDelimitedRows,
  triggerBrowserDownload,
  type MediaPreviewItem,
} from "./AttachmentPreviewDialog";
import {
  applyPinchZoom,
  applyWheelZoom,
  applyZoomAtPoint,
  canPanImage,
  clampImagePan,
  formatImageZoomPercent,
  IMAGE_VIEWPORT_DEFAULT_ZOOM,
  stepImageZoom,
} from "./imageViewportMath";
import { copyTextToClipboard } from "./commandPaletteLogic";
import {
  computeFileConflictDiff,
  formatFileConflictDiffSummary,
  type FileConflictDiff,
} from "./filesConflict";
import {
  delimitedSeparatorForPath,
  fileBaseName,
  mimeTypeForPreviewPath,
  resolveFilePreview,
  resolveMarkdownRelativePath,
  shouldSkipTextRead,
  type FilePreviewMode,
  type FilePreviewResolution,
} from "./filesPreviewMode";
import { countTextLines } from "./filesSearch";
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
  isAttachmentApiPath,
  isSafeMarkdownLinkUrl,
  parseAttachmentApiPath,
  resolveMarkdownImageTarget,
  type HtmlPreviewRequest,
} from "./markdownExtensionsLogic";
import { describeError } from "./logic";
import { resolveEffectiveProjectId } from "./topicUiLogic";

export const MAX_FILES_TABLE_ROWS = 500;

export interface OpenFileOptions {
  readonly targetRange?: { readonly startLine: number; readonly endLine: number } | null;
  readonly referenceRange?: boolean;
  readonly focusEditor?: boolean;
  readonly fromRestore?: boolean;
  readonly discardDraft?: boolean;
  readonly clampSelection?: FileSelectionRange | null;
}

export interface FloatingFileSelection {
  readonly path: string;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly pageBounds: Bounds;
}

export interface FileSelectionSnapshot {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export type FilesEditorRegistry = AttachmentMediaRegistry &
  Pick<
    ClientRegistry,
    | "activeStore"
    | "readFile"
    | "writeFile"
    | "getDraft"
    | "setDraft"
    | "draftRevision"
    | "fetchWorkspaceRawFileBytes"
  >;

export interface CreateFilesEditorControllerOptions {
  registry: FilesEditorRegistry;
  environmentId: Accessor<string | null>;
  threadId: Accessor<string | null>;
  needsBoundProject: Accessor<boolean>;
  isCurrentContext: (env: string, tid: string, epoch: number) => boolean;
  getContextEpoch: () => number;
  onSelectTreeId: (path: string) => void;
  onExpandAncestors: (path: string) => void;
  knownFileSizeBytes: (path: string) => number;
}

export interface FilesEditorController {
  openedFile: Signal<FileContent | null>;
  editorValue: Signal<string>;
  activePreviewMode: Signal<FilePreviewMode>;
  tableSort: Signal<DataTableSort | null>;
  imageZoom: Signal<number>;
  imagePanX: Signal<number>;
  imagePanY: Signal<number>;
  imageDragging: Signal<boolean>;
  imageFailedUrl: Signal<string | null>;
  imageNaturalSize: Signal<{ width: number; height: number } | null>;
  imageViewportSize: Signal<{ width: number; height: number }>;
  mediaViewportSize: Signal<{ width: number; height: number }>;
  markdownPreviewImage: Signal<MediaPreviewItem | null>;
  markdownHtmlPreview: Signal<HtmlPreviewRequest | null>;
  draftRestored: Signal<boolean>;
  draftDirty: Signal<boolean>;
  fileLoading: Signal<boolean>;
  fileError: Signal<string | null>;
  saving: Signal<boolean>;
  saveError: Signal<string | null>;
  saveStatus: Signal<string | null>;
  conflict: Signal<FileWriteResult | null>;
  conflictDiffOpen: Signal<boolean>;
  conflictDiscardConfirm: Signal<boolean>;
  closeConfirmOpen: Signal<boolean>;
  revealLine: Signal<number | null>;
  revealEndLine: Signal<number | null>;
  quoteOpen: Signal<boolean>;
  quoteStartLine: Signal<string>;
  quoteEndLine: Signal<string>;
  quoteNote: Signal<string>;
  quoting: Signal<boolean>;
  floatingSelection: Signal<FloatingFileSelection | null>;
  hasEditorPane: Accessor<boolean>;
  currentPreviewResolution: Accessor<FilePreviewResolution | null>;
  isPureBinaryPreview: Accessor<boolean>;
  hasMultiplePreviewModes: Accessor<boolean>;
  rawFileState: Accessor<MediaUrlState>;
  rawFileUrl: Accessor<string | null>;
  rawFileLoading: Accessor<boolean>;
  canDownloadRawFile: Accessor<boolean>;
  workspaceRoot: Accessor<string | null>;
  imageUnavailable: Accessor<boolean>;
  imageFittedSize: Accessor<{ width: number; height: number }>;
  imageZoomLabel: Accessor<string>;
  imageCanResetViewport: Accessor<boolean>;
  imageCanPan: Accessor<boolean>;
  delimitedTable: Accessor<ReturnType<typeof parseDelimitedRows> | null>;
  delimitedDataTable: Accessor<ReturnType<typeof buildDelimitedDataTable> | null>;
  canSave: Accessor<boolean>;
  draftReferences: Accessor<FileLineReference[]>;
  editorLabel: Accessor<string>;
  openConflictContent: Accessor<string | null>;
  conflictDiff: Accessor<FileConflictDiff | null>;
  conflictDiffSummary: Accessor<string>;
  conflictDiffActive: Accessor<boolean>;
  setEditorRef: (ref: EditorRef | null) => void;
  setQuoteNoteInputRef: (ref: InputRef | null) => void;
  setConflictReloadCancelRef: (ref: ViewRef | null) => void;
  focusQuoteNoteInput: () => void;
  setToolbarPointerInside: (inside: boolean) => void;
  isEditorFocused: () => boolean;
  setEditorFocused: (focused: boolean) => void;
  dismissFloatingSelection: () => void;
  scheduleFloatingSelectionClear: () => void;
  beginContext: (env: string, tid: string, projectId?: string | null) => void;
  forgetEnvironment: (env: string) => void;
  abort: () => void;
  dispose: () => void;
  resetFileState: () => void;
  captureCurrentFileState: () => void;
  persistCurrentSession: () => void;
  recordEditorState: () => void;
  recordQuoteState: () => void;
  hydrateContext: (env: string, tid: string, epoch: number) => Promise<FilesContextState>;
  restoreLastOpenedFile: (
    env: string,
    tid: string,
    epoch: number,
    options: { readonly focusEditor: boolean; readonly hasRequestedFile: () => boolean },
  ) => void;
  handleEditorChange: (value: string) => void;
  handleEditorSelections: (selections: EditorSelection[]) => void;
  handlePreviewModeChange: (value: string) => void;
  restoreEditorFocusAndSelection: (expectedPath?: string) => void;
  applyImageZoom: (direction: "in" | "out" | "reset") => void;
  applyImageWheelZoom: (event: WheelEvent) => void;
  applyImagePinchZoom: (event: PinchEvent) => void;
  setImagePan: (panX: number, panY: number) => void;
  clampImageViewport: () => void;
  resetImageViewport: () => void;
  openOrDownloadRawFile: (path: string) => Promise<void>;
  openFile: (
    path: string,
    targetLine?: number | null,
    options?: OpenFileOptions,
  ) => Promise<void>;
  save: (intent?: "save" | "overwrite" | "recreate") => Promise<void>;
  requestConflictDiscard: () => void;
  cancelConflictDiscard: () => void;
  confirmConflictDiscard: () => void;
  discardDraft: () => void;
  closeFile: (force?: boolean) => void;
  cancelClose: () => void;
  saveAndClose: () => Promise<void>;
  discardDraftAndClose: () => void;
  copyOpenedFilePath: () => Promise<void>;
  openFileLineReference: (reference: FileLineReference) => void;
  appendQuoteToDraft: (
    path: string,
    startLine: number,
    endLine: number,
    excerpt: string,
    note: string,
  ) => Promise<void>;
  handleQuoteButton: () => void;
  insertQuoteRange: () => void;
  closeQuoteStrip: () => void;
  resolveMarkdownImage: (target: string) => ReturnType<typeof resolveMarkdownImageTarget>;
  openMarkdownImagePreview: (image: {
    url: string;
    alt: string;
    path?: string;
    attachmentId?: string;
  }) => void;
  handleMarkdownFileLink: (url: string) => void;
}

export function offsetToEditorPosition(text: string, rawOffset: number): EditorPosition {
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

export function editorPositionToOffset(text: string, position: EditorPosition): number {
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

export function formatFileQuoteSnippet(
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

export function isValidSelectionPageBounds(
  bounds: Bounds | null | undefined,
): bounds is Bounds {
  return (
    bounds !== null &&
    bounds !== undefined &&
    (bounds.size.width > 0 || bounds.size.height > 0)
  );
}

export function selectionSnapshotFromOffsets(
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

export function createFilesEditorController(
  options: CreateFilesEditorControllerOptions,
): FilesEditorController {
  const {
    registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onSelectTreeId,
    onExpandAncestors,
    knownFileSizeBytes,
  } = options;

  const openedFile = signal<FileContent | null>(null);
  const editorValue = signal("");
  const activePreviewMode = signal<FilePreviewMode>("source");
  const tableSort = signal<DataTableSort | null>(null);
  const imageZoom = signal(IMAGE_VIEWPORT_DEFAULT_ZOOM);
  const imagePanX = signal(0);
  const imagePanY = signal(0);
  const imageDragging = signal(false);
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
  const closeConfirmOpen = signal(false);
  const revealLine = signal<number | null>(null);
  const revealEndLine = signal<number | null>(null);
  const quoteOpen = signal(false);
  const quoteStartLine = signal("1");
  const quoteEndLine = signal("1");
  const quoteNote = signal("");
  const quoting = signal(false);
  const floatingSelection = signal<FloatingFileSelection | null>(null);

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
    if (
      file === null ||
      env === null ||
      tid === null ||
      category === undefined ||
      category === "text"
    ) {
      return { status: "unavailable", url: null };
    }
    const pinned = isEnvironmentPinned(registry, env);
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
    return resolveWorkspaceRawFileUrlState(registry, env, tid, file.path);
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
      isEnvironmentPinned(registry, env)
    );
  });
  const workspaceRoot = computed<string | null>(() => {
    const store = registry.activeStore();
    const tid = threadId();
    if (store === null || tid === null) return null;
    const thread = store.threads().find((entry) => entry.id === tid) ?? null;
    if (thread === null) return null;
    if (thread.workspace?.rootPath) return thread.workspace.rootPath;
    const effectiveProjectId = resolveEffectiveProjectId({
      thread,
      topicByLeadThread: store.getTopicByLeadThreadId(thread.id),
      projects: store.projects(),
      fallbackProjectId: null,
    });
    if (effectiveProjectId === null) return null;
    return (
      store.projects().find((project) => project.id === effectiveProjectId)?.workspaceRoot ??
      null
    );
  });
  const imageUnavailable = computed(() => {
    const url = rawFileUrl();
    return url === null || imageFailedUrl() === url;
  });
  const imageFittedSize = computed(() => {
    const viewport = imageViewportSize();
    return computeFittedImageSize(
      imageNaturalSize(),
      {
        width: Math.max(120, viewport.width - 48),
        height: Math.max(120, viewport.height - 88),
      },
      mimeTypeForPreviewPath(openedFile()?.path ?? ""),
    );
  });
  const imageZoomLabel = computed(() => formatImageZoomPercent(imageZoom()));
  const imageCanResetViewport = computed(
    () =>
      imageZoom() !== IMAGE_VIEWPORT_DEFAULT_ZOOM ||
      imagePanX() !== 0 ||
      imagePanY() !== 0,
  );
  const imageCanPan = computed(() => {
    const fitted = imageFittedSize();
    const viewport = imageViewportSize();
    const zoom = imageZoom();
    return canPanImage({
      scaledWidth: fitted.width * zoom,
      scaledHeight: fitted.height * zoom,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    });
  });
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
  const draftReferences = computed<FileLineReference[]>(() => {
    registry.draftRevision();
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return [];
    return extractFileLineReferences(registry.getDraft(env, tid));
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

  let mounted = true;
  let fileGeneration = 0;
  let saveGeneration = 0;
  let quoteGeneration = 0;
  let fileController: AbortController | null = null;
  let editorRef: EditorRef | null = null;
  let quoteNoteInputRef: InputRef | null = null;
  let conflictReloadCancelRef: ViewRef | null = null;
  let sessionState: FilesContextState = emptyFilesContextState();
  let sessionEnv = "";
  let sessionTid = "";
  let sessionProjectId: string | null = null;
  let hydrated = false;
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
    void editor
      .caretBounds()
      .then((caret) => {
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
      })
      .catch(() => {});
  };

  const abort = () => {
    fileController?.abort();
    fileController = null;
  };

  const persistCurrentSession = () => {
    if (!hydrated || sessionEnv === "" || sessionTid === "") return;
    void saveFilesContextState(sessionEnv, sessionTid, sessionState, sessionProjectId);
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
    const projectId = sessionProjectId;
    const key = JSON.stringify([env, tid, projectId]);
    if (hydrationKey === key) return hydrationPromise ?? Promise.resolve(sessionState);
    hydrationKey = key;
    const promise = loadFilesContextState(env, tid, projectId).then((loaded) => {
      if (hydrationKey === key && isCurrentContext(env, tid, epoch)) {
        hydrated = true;
        sessionState = loaded;
      }
      return loaded;
    });
    hydrationPromise = promise;
    return promise;
  };

  const resetFileState = () => {
    fileGeneration += 1;
    saveGeneration += 1;
    quoteGeneration += 1;
    abort();
    openedFile.set(null);
    editorValue.set("");
    activePreviewMode.set("source");
    tableSort.set(null);
    imageZoom.set(IMAGE_VIEWPORT_DEFAULT_ZOOM);
    imagePanX.set(0);
    imagePanY.set(0);
    imageDragging.set(false);
    imageFailedUrl.set(null);
    imageNaturalSize.set(null);
    markdownPreviewImage.set(null);
    markdownHtmlPreview.set(null);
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
    closeConfirmOpen.set(false);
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

  const beginContext = (env: string, tid: string, projectId?: string | null) => {
    resetFileState();
    sessionState = emptyFilesContextState();
    sessionEnv = env;
    sessionTid = tid;
    sessionProjectId =
      projectId !== undefined && projectId !== null && projectId !== "" ? projectId : null;
    hydrated = false;
    hydrationKey = "";
    hydrationPromise = null;
    hasExplicitFileActivity = false;
  };

  const forgetEnvironment = (env: string) => {
    if (sessionEnv !== env) return;
    sessionEnv = "";
    sessionState = emptyFilesContextState();
    abort();
    resetFileState();
  };

  const dispose = () => {
    mounted = false;
    abort();
    clearFileToolbarTimer();
    editorRef = null;
    quoteNoteInputRef = null;
    conflictReloadCancelRef = null;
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

  const handleEditorChange = (value: string) => {
    dismissFloatingSelection();
    editorValue.set(value);
    conflictDiscardConfirm.set(false);
    closeConfirmOpen.set(false);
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

  const handlePreviewModeChange = (value: string) => {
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
  };

  const resetImageViewport = () => {
    imageZoom.set(IMAGE_VIEWPORT_DEFAULT_ZOOM);
    imagePanX.set(0);
    imagePanY.set(0);
    imageDragging.set(false);
  };

  const resetImagePreviewState = () => {
    resetImageViewport();
    imageFailedUrl.set(null);
    imageNaturalSize.set(null);
    markdownPreviewImage.set(null);
    markdownHtmlPreview.set(null);
  };

  const setImagePan = (panX: number, panY: number) => {
    const fitted = imageFittedSize();
    const viewport = imageViewportSize();
    const zoom = imageZoom();
    const clamped = clampImagePan({
      panX,
      panY,
      scaledWidth: fitted.width * zoom,
      scaledHeight: fitted.height * zoom,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    });
    imagePanX.set(clamped.panX);
    imagePanY.set(clamped.panY);
  };

  const clampImageViewport = () => {
    setImagePan(imagePanX(), imagePanY());
  };

  const applyImageZoom = (direction: "in" | "out" | "reset") => {
    if (imageUnavailable()) return;
    if (direction === "reset") {
      resetImageViewport();
      return;
    }
    const fitted = imageFittedSize();
    const viewport = imageViewportSize();
    const next = applyZoomAtPoint({
      zoom: imageZoom(),
      nextZoom: stepImageZoom(imageZoom(), direction),
      panX: imagePanX(),
      panY: imagePanY(),
      baseWidth: fitted.width,
      baseHeight: fitted.height,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    });
    imageZoom.set(next.zoom);
    imagePanX.set(next.panX);
    imagePanY.set(next.panY);
  };

  const applyImageWheelZoom = (event: WheelEvent) => {
    if (imageUnavailable() || event.delta.y === 0) return;
    const fitted = imageFittedSize();
    const viewport = imageViewportSize();
    const next = applyWheelZoom({
      zoom: imageZoom(),
      panX: imagePanX(),
      panY: imagePanY(),
      deltaY: event.delta.y,
      deltaMode: event.deltaMode,
      cursorX: event.position.x,
      cursorY: event.position.y,
      baseWidth: fitted.width,
      baseHeight: fitted.height,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    });
    imageZoom.set(next.zoom);
    imagePanX.set(next.panX);
    imagePanY.set(next.panY);
  };

  const applyImagePinchZoom = (event: PinchEvent) => {
    if (imageUnavailable() || event.phase === "end") return;
    const fitted = imageFittedSize();
    const viewport = imageViewportSize();
    const next = applyPinchZoom({
      zoom: imageZoom(),
      panX: imagePanX(),
      panY: imagePanY(),
      scaleDelta: event.delta,
      cursorX: event.position.x,
      cursorY: event.position.y,
      baseWidth: fitted.width,
      baseHeight: fitted.height,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    });
    imageZoom.set(next.zoom);
    imagePanX.set(next.panX);
    imagePanY.set(next.panY);
  };

  const openOrDownloadRawFile = async (path: string) => {
    let url = rawFileUrl();
    if (url === null) {
      const env = environmentId();
      const tid = threadId();
      if (env !== null && tid !== null && isEnvironmentPinned(registry, env)) {
        try {
          const res = await registry.fetchWorkspaceRawFileBytes(env, tid, path);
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
    openOptions: OpenFileOptions = {},
  ) => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const epoch = getContextEpoch();
    if (openOptions.fromRestore !== true) hasExplicitFileActivity = true;
    const previous = openedFile();
    if (previous !== null && (previous.path !== path || openOptions.discardDraft !== true)) {
      captureCurrentFileState();
      persistCurrentSession();
    }
    const mine = ++fileGeneration;
    abort();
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
    closeConfirmOpen.set(false);
    conflictReloadCancelRef = null;
    revealLine.set(null);
    revealEndLine.set(null);
    quoteOpen.set(false);
    quoteNote.set("");
    currentSelection = null;
    suppressSelectionCapture = true;
    onSelectTreeId(path);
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
        registry.readFile(env, tid, path, controller.signal),
      ]);
      if (
        controller.signal.aborted ||
        mine !== fileGeneration ||
        !isCurrentContext(env, tid, epoch)
      ) {
        return;
      }
      let stored = sessionState.files[path];
      if (openOptions.discardDraft === true && stored !== undefined) {
        const { draft: _discarded, ...withoutDraft } = stored;
        stored = { ...withoutDraft, updatedAt: Date.now() };
        sessionState = upsertStoredFileView(sessionState, stored);
      }
      const editable = file.binary !== true && file.truncated !== true;
      let value = file.content;
      let baseSha = file.sha256;
      let restoredDraft = false;
      if (editable && openOptions.discardDraft !== true && stored?.draft !== undefined) {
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
        openOptions.targetRange !== undefined && openOptions.targetRange !== null
          ? openOptions.targetRange
          : requestedLine !== null
            ? { startLine: requestedLine, endLine: requestedLine }
            : null;
      const resolution = resolveFilePreview(path, {
        binary: file.binary,
        requestedLine: effectiveRange?.startLine ?? requestedLine,
      });
      const currentMode = activePreviewMode();
      const nextMode =
        openOptions.discardDraft === true &&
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
        if (openOptions.referenceRange === true) {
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
          openOptions.clampSelection !== undefined &&
          openOptions.clampSelection !== null
        ) {
          selection = clampFileSelection(openOptions.clampSelection, value.length);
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
        (openOptions.focusEditor ?? openOptions.fromRestore !== true);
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
      if (openOptions.fromRestore === true) {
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

  const restoreLastOpenedFile = (
    env: string,
    tid: string,
    epoch: number,
    restoreOptions: { readonly focusEditor: boolean; readonly hasRequestedFile: () => boolean },
  ) => {
    const hydrate = hydrateContext(env, tid, epoch);
    void hydrate.then((loaded) => {
      if (!isCurrentContext(env, tid, epoch)) return;
      if (hasExplicitFileActivity || openedFile() !== null || fileLoading()) return;
      if (restoreOptions.hasRequestedFile()) return;
      if (loaded.lastPath === null) return;
      void openFile(loaded.lastPath, null, {
        fromRestore: true,
        focusEditor: restoreOptions.focusEditor,
      });
    });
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
    const epoch = getContextEpoch();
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
      const result = await registry.writeFile(env, tid, request);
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
      closeConfirmOpen.set(false);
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
    closeConfirmOpen.set(false);
    void openFile(file.path, null, {
      discardDraft: true,
      clampSelection: currentSelection,
      focusEditor: true,
    });
  };

  const closeFile = (force = false) => {
    if (!force) {
      if (saving()) return;
      if (floatingSelection() !== null) {
        dismissFloatingSelection();
        return;
      }
      if (conflictDiscardConfirm()) {
        cancelConflictDiscard();
        return;
      }
      if (closeConfirmOpen()) {
        cancelClose();
        return;
      }
      if (draftDirty()) {
        closeConfirmOpen.set(true);
        return;
      }
      captureCurrentFileState();
      persistCurrentSession();
    }
    resetFileState();
  };

  const cancelClose = () => {
    if (saving() || !closeConfirmOpen()) return;
    closeConfirmOpen.set(false);
    restoreEditorFocusAndSelection();
  };

  const saveAndClose = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || !canSave()) return;
    const epoch = getContextEpoch();
    const mineFile = fileGeneration;
    await save();
    if (!mounted || mineFile !== fileGeneration || !isCurrentContext(env, tid, epoch)) {
      return;
    }
    if (!draftDirty() && conflict() === null && saveError() === null) {
      captureCurrentFileState();
      persistCurrentSession();
      resetFileState();
    } else {
      closeConfirmOpen.set(false);
    }
  };

  const discardDraftAndClose = () => {
    if (saving()) return;
    const file = openedFile();
    if (file !== null && sessionEnv !== "" && sessionTid !== "") {
      const existing = sessionState.files[file.path];
      if (existing !== undefined) {
        const { draft: _discarded, ...withoutDraft } = existing;
        sessionState = upsertStoredFileView(sessionState, {
          ...withoutDraft,
          updatedAt: Date.now(),
        });
        persistCurrentSession();
      }
    }
    resetFileState();
  };

  const copyOpenedFilePath = async () => {
    const file = openedFile();
    if (file === null) return;
    const ok = await copyTextToClipboard(file.path);
    if (ok) toast.success("Path copied");
    else toast.error("Clipboard unavailable");
  };

  const openFileLineReference = (reference: FileLineReference) => {
    onExpandAncestors(reference.path);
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
    const epoch = getContextEpoch();
    const mineQuote = ++quoteGeneration;
    const snippet = formatFileQuoteSnippet(path, startLine, endLine, excerpt, note);
    const existing = registry.getDraft(env, tid);
    const nextDraft =
      existing.trim() === ""
        ? `${snippet}\n\n`
        : `${existing.trimEnd()}\n\n${snippet}\n\n`;
    quoting.set(true);
    saveError.set(null);
    try {
      await registry.setDraft(env, tid, nextDraft);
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

  const closeQuoteStrip = () => {
    quoteOpen.set(false);
    recordQuoteState();
    restoreEditorFocusAndSelection();
  };

  const resolveMarkdownImage = (target: string) => {
    const file = openedFile();
    const isDirect =
      /^(?:https?:|data:|blob:|javascript:|vbscript:|file:)/i.test(target.trim()) ||
      isAttachmentApiPath(target);
    const resolvedTarget =
      !isDirect && file !== null
        ? resolveMarkdownRelativePath(file.path, target) ?? target
        : target;
    return resolveMarkdownImageTarget(resolvedTarget, {
      workspaceRoot: workspaceRoot(),
      resolveAttachmentState: (attachmentId) => {
        const env = environmentId();
        if (env === null) return { status: "unavailable", url: null };
        return resolveAttachmentImageUrlState(
          registry,
          env,
          attachmentId,
          inferAttachmentMimeFromId(attachmentId) ?? "image/png",
        );
      },
      resolveWorkspaceFileState: (relativePath) => {
        const env = environmentId();
        const tid = threadId();
        if (env === null || tid === null) return { status: "unavailable", url: null };
        return resolveWorkspaceRawFileUrlState(registry, env, tid, relativePath);
      },
    });
  };

  const openMarkdownImagePreview = (image: {
    url: string;
    alt: string;
    path?: string;
    attachmentId?: string;
  }) => {
    markdownPreviewImage.set({
      id: `files-md-img:${image.attachmentId ?? image.path ?? image.url}`,
      name: image.alt || (image.path ? fileBaseName(image.path) : image.attachmentId ?? "Image"),
      ...(image.path !== undefined
        ? { mimeType: mimeTypeForPreviewPath(image.path) }
        : image.attachmentId !== undefined
          ? { mimeType: inferAttachmentMimeFromId(image.attachmentId) ?? "image/png" }
          : {}),
      src: image.url,
      downloadUrl: image.url,
      ...(image.path !== undefined ? { filePath: image.path } : {}),
      ...(image.attachmentId !== undefined ? { attachmentId: image.attachmentId } : {}),
      environmentId: environmentId(),
      threadId: threadId(),
    });
  };

  const handleMarkdownFileLink = (url: string) => {
    const trimmed = url.trim();
    if (trimmed === "" || !isSafeMarkdownLinkUrl(trimmed)) return;
    if (isAttachmentApiPath(trimmed)) {
      const attachmentId = parseAttachmentApiPath(trimmed);
      if (attachmentId === null) return;
      const inferredMime = inferAttachmentMimeFromId(attachmentId);
      markdownPreviewImage.set({
        id: `files-md-att:${attachmentId}`,
        name: attachmentId,
        ...(inferredMime !== undefined ? { mimeType: inferredMime } : {}),
        attachmentId,
        environmentId: environmentId(),
        threadId: threadId(),
      });
      return;
    }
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
    onExpandAncestors(resolved);
    void openFile(resolved, line, {
      ...(reference !== null
        ? { targetRange: { startLine: reference.startLine, endLine: reference.endLine } }
        : {}),
      focusEditor: true,
    });
  };

  return {
    openedFile,
    editorValue,
    activePreviewMode,
    tableSort,
    imageZoom,
    imagePanX,
    imagePanY,
    imageDragging,
    imageFailedUrl,
    imageNaturalSize,
    imageViewportSize,
    mediaViewportSize,
    markdownPreviewImage,
    markdownHtmlPreview,
    draftRestored,
    draftDirty,
    fileLoading,
    fileError,
    saving,
    saveError,
    saveStatus,
    conflict,
    conflictDiffOpen,
    conflictDiscardConfirm,
    closeConfirmOpen,
    revealLine,
    revealEndLine,
    quoteOpen,
    quoteStartLine,
    quoteEndLine,
    quoteNote,
    quoting,
    floatingSelection,
    hasEditorPane,
    currentPreviewResolution,
    isPureBinaryPreview,
    hasMultiplePreviewModes,
    rawFileState,
    rawFileUrl,
    rawFileLoading,
    canDownloadRawFile,
    workspaceRoot,
    imageUnavailable,
    imageFittedSize,
    imageZoomLabel,
    imageCanResetViewport,
    imageCanPan,
    delimitedTable,
    delimitedDataTable,
    canSave,
    draftReferences,
    editorLabel,
    openConflictContent,
    conflictDiff,
    conflictDiffSummary,
    conflictDiffActive,
    setEditorRef: (ref) => {
      editorRef = ref;
    },
    setQuoteNoteInputRef: (ref) => {
      quoteNoteInputRef = ref;
    },
    setConflictReloadCancelRef: (ref) => {
      conflictReloadCancelRef = ref;
    },
    focusQuoteNoteInput: () => {
      quoteNoteInputRef?.focus();
    },
    setToolbarPointerInside: (inside) => {
      fileToolbarPointerInside = inside;
    },
    isEditorFocused: () => editorFocused,
    setEditorFocused: (focused) => {
      editorFocused = focused;
    },
    dismissFloatingSelection,
    scheduleFloatingSelectionClear,
    beginContext,
    forgetEnvironment,
    abort,
    dispose,
    resetFileState,
    captureCurrentFileState,
    persistCurrentSession,
    recordEditorState,
    recordQuoteState,
    hydrateContext,
    restoreLastOpenedFile,
    handleEditorChange,
    handleEditorSelections,
    handlePreviewModeChange,
    restoreEditorFocusAndSelection,
    applyImageZoom,
    applyImageWheelZoom,
    applyImagePinchZoom,
    setImagePan,
    clampImageViewport,
    resetImageViewport,
    openOrDownloadRawFile,
    openFile,
    save,
    requestConflictDiscard,
    cancelConflictDiscard,
    confirmConflictDiscard,
    discardDraft,
    closeFile,
    cancelClose,
    saveAndClose,
    discardDraftAndClose,
    copyOpenedFilePath,
    openFileLineReference,
    appendQuoteToDraft,
    handleQuoteButton,
    insertQuoteRange,
    closeQuoteStrip,
    resolveMarkdownImage,
    openMarkdownImagePreview,
    handleMarkdownFileLink,
  };
}
