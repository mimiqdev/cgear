import { FileQuoteLinks } from "./FileQuoteLinks";
import type { Bounds, ScrollRef } from "nsh";
import { cleanup, computed, effect, Image, keymap, Picker, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Input,
  RichEditor,
  RichEditorPlugin,
  command,
  createRichEditor,
  deleteRange,
  insertContentAt,
  keymap as richKeymap,
  setNodeAttribute,
  setTextSelection,
  type RichEditorRef,
  type RichNodeJSON,
  type RichNodeViewProps,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Kbd,
  Separator,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  toast,
  type AttachmentState,
} from "nsh-shadcn";

import type {
  ChatAttachment,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  classifyMediaKind,
  mediaKindIconName,
  resolveAttachmentImageUrl,
} from "./attachmentMedia";
import {
  AttachmentPreviewDialog,
  buildMediaPreviewItemFromAttachment,
  type MediaPreviewItem,
} from "./AttachmentPreviewDialog";
import { BranchToolbar } from "./BranchToolbar";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import {
  formatTerminalContextsForPrompt,
  type TerminalContextChip,
} from "./terminalContextChips";
import { canSwitchThreadWorkspaceMode } from "./branchToolbarLogic";
import { selectionForModelSwitch } from "./modelPickerOptions";
import { ModelPicker } from "./ModelPicker";
import { UiIcon, UiIconButton } from "./icons";
import {
  RUNTIME_MODES,
  currentEffortValue,
  decodeModelValue,
  describeError,
  dispatchChecked,
  effectiveRuntimeModeCeiling,
  encodeModelValue,
  environmentById,
  findModelInfo,
  findModelInfoForSelection,
  formatBytes,
  modelLabelForSelection,
  modelSelectItems,
  resolvePiModelSelection,
  resolveQueuedRunModelDisplay,
  runtimeModeAllowed,
  withModelOption,
} from "./logic";
import {
  buildDeferredWorktreeThreadCreateCommand,
  clearPendingWorktree,
  getPendingWorktree,
} from "./pendingWorktree";
import {
  MAX_ATTACHMENT_BYTES,
  PICKER_UNAVAILABLE_FILES_MESSAGE,
  PICKER_UNAVAILABLE_IMAGES_MESSAGE,
  type AttachmentUploadStatus,
  type NormalizedAttachmentEvent,
  type WebFileLike,
  attachmentSendBlockReason,
  attachmentStatusLabel,
  basenameOf,
  classifyAttachmentFile,
  decodeFileUriToPath,
  describeUploadFailure,
  failedUploadBanner,
  formatAttachmentRejectionSummary,
  guessMimeTypeForName,
  isImageAttachment,
  isSupportedRasterImageMimeType,
  normalizeNativeFileDropEvent,
  parseDataUrlBase64,
  readLocalFileUris,
  resolveFileAttachmentMimeType,
  sanitizeAttachmentName,
  stripInlineBinary,
  validatePickedFile,
} from "./composerAttachments";
import {
  QUEUE_PROMOTE_SHORTCUT_LABEL,
  type QueuedEditDraft,
  type QueuedEditRecoveryNotice,
  type QueuedEditUndoOffer,
  appendRecoveredEditToDraft,
  buildQueuedImagePreviewItems,
  canSteerQueuedRun,
  isResultRecoveryInput,
  resolveQueuedPromotion,
  computeVisibleQueuedRows,
  getPromptLengthValidation,
  getQueuedContextState,
  getUserQueuedEntries,
  hydrateQueuedEditDrafts,
  isAutomaticQueuedRun,
  persistQueuedEditDrafts,
  queuedEditChanged,
  reorderQueuedRunIdsForMove,
  resolveComposerSendHint,
  resolveQueuedEditDeparture,
} from "./composerQueue";
import {
  type ComposerSlashCommandItem,
  applyComposerCompletion,
  completionSearchKey,
  computeCompletionScrollOffset,
  detectComposerCompletionTrigger,
  dismissedCompletionToken,
  getAvailableSlashCommands,
  resolveCompletionActiveIndex,
} from "./composerCompletion";
import {
  MAX_SENT_HISTORY,
  MAX_STASH_ENTRIES,
  MAX_STASH_ENTRY_ATTACHMENT_CHARS,
  type ComposerStashEntry,
  type SelectionRange,
  type StashNotice,
  type StashedAttachment,
  appendSentHistory,
  canStashComposerAttachments,
  clampSelectionRange,
  composerContextKey,
  createImeCompositionTracker,
  formatStashRestoreNotice,
  getComposerSnapshot,
  hasUploadedStashAttachment,
  hydrateComposerSnapshot,
  isImeComposingKeyEvent,
  partitionStashAttachments,
  persistComposerList,
  persistComposerSelection,
  persistComposerStash,
  planStashRestore,
  stashEntryFileCount,
  stashEntryMissingImageCount,
  stashEntrySnippet,
  toStashedAttachment,
} from "./composerDraftState";
import { AssistantCitationCommentEditor } from "./AssistantCitation";
import {
  assistantCitationLabel,
  type AssistantCitation,
} from "./assistantCitations";
import {
  CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS,
  cgearChamferFrameStyles,
  cgearChamferStyle,
  statusMarkStyle,
} from "./cgearTheme";
import {
  createAssistantCitationNode,
  createComposerExtensions,
  createContextChipNode,
  deserializeDraftToComposerDoc,
  extractComposerDocCitations,
  getComposerDocEndPos,
  hasComposerDocContent,
  isPosImmediatelyAfterContextChip,
  middleTruncateChipLabel,
  nodeAttrsToAssistantCitation,
  nodeAttrsToContextChip,
  normalizeRichEditorPasteFiles,
  selectionPosToTextOffset,
  serializeComposerDocToDraft,
  serializeComposerDocToWireText,
  shouldInsertLeadingSpaceBeforeCitation,
  textOffsetToSelectionPos,
  type ContextChipSpec,
} from "./composerRichEditor";
import { PastedSecretChips } from "./PastedSecretChips";
import { findPasteRedirectSecretRequest } from "./secretRequest";
import {
  detectPastedSecrets,
  hasAnySecretRemaining,
  redactSecretOccurrences,
  type DetectedPastedSecret,
} from "./pastedSecretDetection";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  CompactSelect,
  UiButton,
  UiErrorBanner,
} from "./primitives";
import { parseSideChatCommand } from "./sideChat";

export interface CitationInsertRequest {
  citation: AssistantCitation;
  openComment?: boolean;
  sourceBounds?: Bounds;
  nonce: number;
}

interface ComposerEditorHandle {
  focus(): void;
  blur(): void;
  setSelection(start: number, end: number): void;
  commitComposition(): void;
  insertCitation(
    citation: AssistantCitation,
    options?: { openComment?: boolean; sourceBounds?: Bounds },
  ): void;
  replaceRangeWithContextChip(
    rangeStart: number,
    rangeEnd: number,
    chip: ContextChipSpec,
    trailingSpace?: boolean,
  ): boolean;
}

interface InlineCitationEditorState {
  contextKey: string;
  citation: AssistantCitation;
  anchorBounds: Bounds | null;
  removeOnCancel: boolean;
  updateAttributes: (attrs: Record<string, unknown>) => void;
  deleteNode: () => void;
}

export interface ComposerVimHandle {
  focus: () => void;
  blur: () => void;
  hasActiveMenu: () => boolean;
  isComposing: () => boolean;
}

export interface ChatComposerProps {
  onOpenFile?: (path: string) => void;
  registry: ClientRegistry;
  threadId?: ThreadId | null;
  embedded?: boolean;
  pendingQuote?: { text: string; author: string; onConsumed?: () => void } | null;
  onClearQuote?: () => void;
  pendingTerminalContexts?: readonly TerminalContextChip[];
  onRemoveTerminalContext?: (chipId: string) => void;
  onClearTerminalContexts?: (consumedIds?: readonly string[]) => void;
  citationInsertRequest?: CitationInsertRequest | null;
  onCitationEditorOpenChange?: (open: boolean) => void;
  onJumpToCitation?: (citation: AssistantCitation) => void;
  onSideChat?: (input: {
    prompt: string;
    citations?: readonly AssistantCitation[];
  }) => Promise<boolean>;
  sideChatAvailable?: boolean;
  sideChatDisabledReason?: string | null;
  sendRequestNonce?: number;
  onEditorFocus?: (editor: { focus: () => void; blur?: () => void } | null) => void;
  onVimHandle?: (handle: ComposerVimHandle | null) => void;
  onUserInputActivity?: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}

function formatQuotedPrefix(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `${lines}\n\n`;
}

interface MentionSuggestion {
  path: string;
  source: "file" | "dir" | "match";
}

interface ThreadMentionSuggestion {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  title: string;
}

type CompletionEntry =
  | { id: string; kind: "slash-command"; item: ComposerSlashCommandItem }
  | { id: string; kind: "path"; item: MentionSuggestion }
  | { id: string; kind: "thread"; item: ThreadMentionSuggestion };

function parseImageAttachmentInput(
  raw: string,
  customName: string,
): { attachment: ChatAttachment; isNativeRaster: boolean } | { error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { error: "Paste an image data URL or base64 payload." };
  }

  let hasDataPrefix = false;
  if (trimmed.startsWith("data:")) {
    hasDataPrefix = true;
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) {
      return { error: "Invalid data URL. Expected data:image/png;base64,…" };
    }
  }

  const parsed = parseDataUrlBase64(trimmed, "image/png");
  if ("error" in parsed) {
    return {
      error: hasDataPrefix ? "Image payload is empty." : parsed.error,
    };
  }

  const { mimeType, dataBase64, sizeBytes } = parsed;
  const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
  const name =
    customName.trim() !== ""
      ? sanitizeAttachmentName(customName, `image-${Date.now()}.${ext}`)
      : `image-${Date.now()}.${ext}`;

  return {
    attachment: {
      id: crypto.randomUUID(),
      name,
      mimeType,
      dataBase64,
      sizeBytes,
    },
    isNativeRaster: isSupportedRasterImageMimeType(mimeType),
  };
}

interface WebFileReaderLike {
  result?: string | ArrayBuffer | null;
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
  readAsDataURL(blob: WebFileLike): void;
}

interface WebFileReaderConstructor {
  new (): WebFileReaderLike;
}

interface WebFileInputLike {
  type: string;
  accept: string;
  multiple: boolean;
  files?: ArrayLike<WebFileLike> | null;
  style?: Record<string, string>;
  onchange?: ((event: unknown) => void) | null;
  click?: () => void;
  remove?: () => void;
}

interface WebElementLike {
  appendChild?: (child: unknown) => void;
}

interface WebDocumentLike {
  createElement?: (tagName: string) => unknown;
  body?: WebElementLike | null;
}

interface WebHostGlobals {
  document?: WebDocumentLike;
  FileReader?: WebFileReaderConstructor;
}

function hasImagePreview(attachment: ChatAttachment): boolean {
  return (
    isSupportedRasterImageMimeType(attachment.mimeType) &&
    attachment.dataBase64 !== undefined &&
    attachment.dataBase64.trim() !== ""
  );
}

function toAttachmentState(status: AttachmentUploadStatus | undefined): AttachmentState {
  switch (status?.status) {
    case "uploading":
      return "uploading";
    case "failed":
      return "error";
    case "ready":
      return "done";
    default:
      return "idle";
  }
}

function readFileAsDataUrl(
  globals: WebHostGlobals,
  file: WebFileLike,
  failureLabel: string,
): Promise<string> {
  const isBlob = typeof Blob !== "undefined" && file instanceof Blob;
  if ((!globals.FileReader || !isBlob) && file.arrayBuffer) {
    return file.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      // Encode complete triples in bounded chunks so only the last chunk has padding.
      const parts: string[] = [];
      const chunk = 3 * 1024;
      for (let i = 0; i < bytes.length; i += chunk) {
        parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunk))));
      }
      return `data:${file.type || "application/octet-stream"};base64,${parts.join("")}`;
    });
  }
  return new Promise((resolve, reject) => {
    const Reader = globals.FileReader;
    if (Reader === undefined) {
      reject(new Error("FileReader is unavailable."));
      return;
    }
    const reader = new Reader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error(failureLabel));
      }
    };
    reader.onerror = () => reject(new Error(failureLabel));
    reader.readAsDataURL(file);
  });
}

const STASH_ROW_HEIGHT = 40;
const STASH_VIEWPORT_HEIGHT = 192;

function computeStashScrollOffset(index: number, currentOffset: number): number {
  const top = index * STASH_ROW_HEIGHT;
  const bottom = top + STASH_ROW_HEIGHT;
  if (top < currentOffset) return top;
  if (bottom > currentOffset + STASH_VIEWPORT_HEIGHT) {
    return bottom - STASH_VIEWPORT_HEIGHT;
  }
  return currentOffset;
}

export function ChatComposer(props: ChatComposerProps) {
  const draft = signal("");
  const draftKey = signal<string | null>(null);
  const busyByContext = signal<Record<string, string | null>>({});
  const preparingWorktreeByContext = signal<Record<string, boolean>>({});
  const error = signal<string | null>(null);
  const stashedDrafts = signal<ComposerStashEntry[]>([]);
  const stashNotice = signal<StashNotice | null>(null);
  const stashPanelOpen = signal(false);
  const highlightedStashId = signal<string | null>(null);
  const stashInFlightKeys = new Set<string>();
  let stashScroll: ScrollRef | undefined;
  let stashScrollOffset = 0;
  const runningSendMode = signal<"steer" | "queue">("steer");
  const sentHistory = signal<string[]>([]);
  const historyIndex = signal<number>(-1);
  const historyDraft = signal("");
  const composerFocusWithin = signal(false);
  const editorFocused = signal(false);
  const imeComposing = signal(false);
  const queuedEditIme = createImeCompositionTracker();

  // Attachments state (active-context reactive mirror backed by per-context ComposerContextSnapshot)
  const attachments = signal<ChatAttachment[]>([]);
  const attachmentStatuses = signal<Record<string, AttachmentUploadStatus>>({});
  const attachPanelOpen = signal(false);
  const attachTab = signal<"file" | "image">("file");
  const attachFilePath = signal("");
  const attachImageData = signal("");
  const attachImageName = signal("");
  const attachError = signal<string | null>(null);
  const fileDragOver = signal(false);
  let hydrationGeneration = 0;
  const pendingImages = signal(0);
  const imagePreviewState = signal<
    | { contextKey: string; source: "composer"; index: number }
    | { contextKey: string; source: "queued"; runId: string; index: number }
    | null
  >(null);

  // Inline queued-run editing, undo, recovery, and collapse state (mirrored per context)
  const editingQueuedRunId = signal<string | null>(null);
  const editingQueuedOriginalText = signal("");
  const editingQueuedText = signal("");
  const editingQueuedOriginalFollowsThread = signal(true);
  const editingQueuedOriginalModel = signal<ModelSelection | null>(null);
  const editingQueuedModelSelection = signal<ModelSelection | null>(null);
  const stopRequestedForRunId = signal<string | null>(null);
  const forceStopping = signal(false);
  const busyQueuedByContext = signal<Record<string, string | null>>({});
  const queueError = signal<string | null>(null);
  const queueUndoOffer = signal<QueuedEditUndoOffer | null>(null);
  const queueRecoveryNotice = signal<QueuedEditRecoveryNotice | null>(null);
  const queueSavedEditDrafts = signal<Record<string, QueuedEditDraft>>({});
  const queueShowAll = signal(false);
  const queueHydratedForKey = signal<string | null>(null);

  // @ file mention and / command completion state
  let mentionScroll: ScrollRef | undefined;
  let mentionScrollOffset = 0;
  const composerSelection = signal<SelectionRange | null>(null);
  const highlightedCompletionId = signal<string | null>(null);
  const highlightedCompletionSearchKey = signal<string | null>(null);
  const mentionSuggestions = signal<MentionSuggestion[]>([]);
  const mentionLoading = signal(false);
  const cursorAfterContextChip = signal(false);
  const dismissedCompletionKey = signal<string | null>(null);
  const cachedDirEntries = new Map<string, MentionSuggestion[]>();
  let mentionGeneration = 0;
  let lastMentionContext: string | null = null;
  let historyKeyGate = false;
  let composerInput: ComposerEditorHandle | undefined;
  let activeRowKey: string | null = null;
  let activeRowSyncSelection: ((range: SelectionRange | null) => void) | null = null;
  let activeRowSetDraft: ((value: string) => void) | null = null;
  const inlineCitationEditor = signal<InlineCitationEditorState | null>(null);
  effect(() => {
    props.onCitationEditorOpenChange?.(inlineCitationEditor() !== null);
  });
  const webHost = globalThis as unknown as WebHostGlobals;
  let filePickerInput: WebFileInputLike | null = null;

  const store = computed(() => props.registry.activeStore());
  const themeStyle = computed(() => props.registry.themeStyle());
  const isCGear = computed(() => themeStyle() === "cgear");
  const composerFrameChamfer = computed(() =>
    cgearChamferFrameStyles(themeStyle(), props.embedded === true ? 6 : 8),
  );
  const composerKeycapChamfer = computed(() => cgearChamferStyle(themeStyle(), 4));
  const composerAttachmentClass = computed(() =>
    isCGear() ? "max-w-60 rounded-[2px] border-border/85 bg-muted/45 shadow-none" : "max-w-60",
  );
  const queuedAttachmentClass = computed(() =>
    isCGear() ? "max-w-48 rounded-[2px] border-border/85 bg-muted/45 shadow-none" : "max-w-48",
  );
  const cgearAttachmentMediaClass = computed(() => (isCGear() ? "rounded-[1px]" : undefined));
  const cgearAttachmentActionClass = computed(() => (isCGear() ? "rounded-[2px]" : undefined));
  const detectedSecrets = computed(() => detectPastedSecrets(draft()));
  const handleRedactSecrets = (
    targets: readonly DetectedPastedSecret[],
    replacementFor: (secret: DetectedPastedSecret) => string,
  ): boolean => {
    const current = draft();
    const next = redactSecretOccurrences(current, targets, replacementFor);
    if (next === current) return false;
    draft.set(next);
    activeRowSetDraft?.(next);
    const envId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (envId !== null && threadId !== null) {
      void props.registry.setDraft(envId, threadId, next).catch((persistError) => {
        error.set(describeError(persistError));
      });
    }
    return !hasAnySecretRemaining(next, targets);
  };
  const targetThreadId = computed<ThreadId | null>(() =>
    props.threadId !== undefined ? props.threadId : props.registry.activeThreadId(),
  );
  const activeContextKey = computed<string | null>(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (environmentId === null || threadId === null) return null;
    return composerContextKey(environmentId, threadId);
  });
  const activeContextRows = computed<
    Array<{ key: string; environmentId: EnvironmentId | null; threadId: ThreadId | null }>
  >(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (environmentId === null || threadId === null) {
      return [{ key: "__none__", environmentId: null, threadId: null }];
    }
    return [
      {
        key: composerContextKey(environmentId, threadId),
        environmentId,
        threadId,
      },
    ];
  });
  const busyAction = computed<string | null>(() => {
    const key = activeContextKey();
    if (key === null) return null;
    return busyByContext()[key] ?? null;
  });
  const setContextBusy = (contextKey: string, action: string | null) => {
    busyByContext.update((current) => {
      if ((current[contextKey] ?? null) === action) return current;
      const next = { ...current };
      if (action === null) delete next[contextKey];
      else next[contextKey] = action;
      return next;
    });
  };
  const preparingWorktree = computed(() => {
    const key = activeContextKey();
    return key !== null && preparingWorktreeByContext()[key] === true;
  });
  const setPreparingWorktree = (contextKey: string, active: boolean) => {
    preparingWorktreeByContext.update((current) => {
      if ((current[contextKey] === true) === active) return current;
      const next = { ...current };
      if (active) next[contextKey] = true;
      else delete next[contextKey];
      return next;
    });
  };
  const busyQueuedRunId = computed<string | null>(() => {
    const key = activeContextKey();
    if (key === null) return null;
    return busyQueuedByContext()[key] ?? null;
  });
  const setQueueBusy = (contextKey: string, action: string | null) => {
    const state = getQueuedContextState(props.registry, contextKey);
    state.busyRunId = action;
    busyQueuedByContext.update((current) => {
      if ((current[contextKey] ?? null) === action) return current;
      const next = { ...current };
      if (action === null) delete next[contextKey];
      else next[contextKey] = action;
      return next;
    });
  };
  const setQueueError = (contextKey: string, message: string | null) => {
    const state = getQueuedContextState(props.registry, contextKey);
    state.queueError = message;
    if (currentComposerKey() === contextKey) queueError.set(message);
  };
  const setQueueUndoOffer = (
    contextKey: string,
    offer: QueuedEditUndoOffer | null,
  ) => {
    const state = getQueuedContextState(props.registry, contextKey);
    state.undoOffer = offer;
    if (currentComposerKey() === contextKey) queueUndoOffer.set(offer);
  };
  const setQueueRecoveryNotice = (
    contextKey: string,
    notice: QueuedEditRecoveryNotice | null,
  ) => {
    const state = getQueuedContextState(props.registry, contextKey);
    state.recoveryNotice = notice;
    if (currentComposerKey() === contextKey) queueRecoveryNotice.set(notice);
  };
  const syncSavedQueuedEditDraft = (
    contextKey: string,
    runId: string,
    entry: QueuedEditDraft | null,
  ) => {
    const state = getQueuedContextState(props.registry, contextKey);
    const next = { ...state.savedEditDrafts };
    if (entry === null || !queuedEditChanged(entry.originalText, entry.text)) {
      delete next[runId];
    } else {
      next[runId] = { ...entry };
    }
    state.savedEditDrafts = next;
    if (currentComposerKey() === contextKey) queueSavedEditDrafts.set(next);
    void persistQueuedEditDrafts(props.registry, contextKey, next);
  };
  const detail = computed(() => {
    const id = targetThreadId();
    return id !== null ? (store()?.getThreadDetail(id) ?? null) : null;
  });
  const threads = computed(() => store()?.threads() ?? []);
  const activeThread = computed(() => {
    const threadId = targetThreadId();
    if (threadId === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === threadId) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === threadId) ?? null;
  });
  const isAutomaticRunId = (runId: string): boolean => {
    const run = untracked(() => detail())?.runs.find((candidate) => candidate.id === runId);
    return run !== undefined && isAutomaticQueuedRun(run);
  };
  const environments = computed(() => props.registry.environments());
  const savedEnvironment = computed(() =>
    environmentById(environments(), props.registry.activeEnvironmentId()),
  );

  const currentComposerKey = (): string | null => untracked(() => activeContextKey());

  const setSnapshotAttachError = (contextKey: string, value: string | null) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.attachError = value;
    if (currentComposerKey() === contextKey) attachError.set(value);
  };

  const setSnapshotStashNotice = (contextKey: string, value: StashNotice | null) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.stashNotice = value;
    if (currentComposerKey() === contextKey) stashNotice.set(value);
  };

  const setSnapshotAttachments = (contextKey: string, value: ChatAttachment[]) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.attachments = value;
    if (currentComposerKey() === contextKey) attachments.set(value);
  };

  const setSnapshotStatuses = (
    contextKey: string,
    value: Record<string, AttachmentUploadStatus>,
  ) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.attachmentStatuses = value;
    if (currentComposerKey() === contextKey) attachmentStatuses.set(value);
  };

  const trackImages = async (contextKey: string, work: () => Promise<void>) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    const generation = snapshot.attachmentGeneration;
    snapshot.pendingImages += 1;
    if (currentComposerKey() === contextKey) pendingImages.set(snapshot.pendingImages);
    try {
      await work();
    } finally {
      if (snapshot.attachmentGeneration === generation) {
        snapshot.pendingImages = Math.max(0, snapshot.pendingImages - 1);
        if (currentComposerKey() === contextKey) pendingImages.set(snapshot.pendingImages);
      }
    }
  };

  const saveCurrentContextUiState = (contextKey: string) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.historyIndex = untracked(() => historyIndex());
    snapshot.historyDraft = untracked(() => historyDraft());
    snapshot.attachPanelOpen = untracked(() => attachPanelOpen());
    snapshot.attachTab = untracked(() => attachTab());
    snapshot.attachFilePath = untracked(() => attachFilePath());
    snapshot.attachImageName = untracked(() => attachImageName());
    snapshot.attachImageData = untracked(() => attachImageData());
    snapshot.attachError = untracked(() => attachError());
    snapshot.stashPanelOpen = untracked(() => stashPanelOpen());
    snapshot.stashNotice = untracked(() => stashNotice());
    snapshot.runningSendMode = untracked(() => runningSendMode());
    const qState = getQueuedContextState(props.registry, contextKey);
    qState.showAll = untracked(() => queueShowAll());
    qState.queueError = untracked(() => queueError());
    qState.undoOffer = untracked(() => queueUndoOffer());
    qState.recoveryNotice = untracked(() => queueRecoveryNotice());
    qState.editingRunId = null;
    qState.editingOriginalText = "";
    qState.editingText = "";
  };

  effect(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    const contextKey =
      environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null;
    error.set(null);
    if (contextKey !== lastMentionContext) {
      if (lastMentionContext !== null) {
        saveCurrentContextUiState(lastMentionContext);
      }
      lastMentionContext = contextKey;
      hydrationGeneration += 1;
      const myHydration = hydrationGeneration;
      cachedDirEntries.clear();
      mentionScrollOffset = 0;
      stashScrollOffset = 0;
      composerSelection.set(null);
      highlightedCompletionId.set(null);
      highlightedCompletionSearchKey.set(null);
      mentionSuggestions.set([]);
      mentionLoading.set(false);
      dismissedCompletionKey.set(null);
      queuedEditIme.reset();
      imeComposing.set(false);
      composerFocusWithin.set(false);
      editorFocused.set(false);
      editingQueuedRunId.set(null);
      editingQueuedOriginalText.set("");
      editingQueuedText.set("");
      editingQueuedOriginalFollowsThread.set(true);
      editingQueuedOriginalModel.set(null);
      editingQueuedModelSelection.set(null);
      stopRequestedForRunId.set(null);
      forceStopping.set(false);
      imagePreviewState.set(null);
      inlineCitationEditor.set(null);
      if (contextKey !== null) {
        const snapshot = getComposerSnapshot(props.registry, contextKey);
        const qState = getQueuedContextState(props.registry, contextKey);
        stashedDrafts.set(snapshot.stashedDrafts.slice());
        stashNotice.set(snapshot.stashNotice);
        highlightedStashId.set(snapshot.stashedDrafts[0]?.id ?? null);
        sentHistory.set(snapshot.sentHistory.slice());
        historyIndex.set(snapshot.historyIndex);
        historyDraft.set(snapshot.historyDraft);
        attachments.set(snapshot.attachments.slice());
        attachmentStatuses.set({ ...snapshot.attachmentStatuses });
        pendingImages.set(snapshot.pendingImages);
        attachError.set(snapshot.attachError);
        attachPanelOpen.set(snapshot.attachPanelOpen);
        attachTab.set(snapshot.attachTab);
        attachFilePath.set(snapshot.attachFilePath);
        attachImageName.set(snapshot.attachImageName);
        attachImageData.set(snapshot.attachImageData);
        stashPanelOpen.set(snapshot.stashPanelOpen);
        runningSendMode.set(snapshot.runningSendMode);
        queueError.set(qState.queueError);
        queueUndoOffer.set(qState.undoOffer);
        queueRecoveryNotice.set(qState.recoveryNotice);
        queueSavedEditDrafts.set({ ...qState.savedEditDrafts });
        queueShowAll.set(qState.showAll);
        queueHydratedForKey.set(qState.hydrated ? contextKey : null);
        if (snapshot.lastSendBlockError !== null) {
          error.set(snapshot.lastSendBlockError);
        }
        void hydrateQueuedEditDrafts(props.registry, contextKey).then((result) => {
          if (myHydration !== hydrationGeneration || lastMentionContext !== contextKey) {
            return;
          }
          if (result.updated) {
            queueSavedEditDrafts.set({ ...result.state.savedEditDrafts });
          }
          queueHydratedForKey.set(contextKey);
        });
        void hydrateComposerSnapshot(props.registry, contextKey, {
          maxHistory: MAX_SENT_HISTORY,
        }).then((result) => {
          if (myHydration !== hydrationGeneration || lastMentionContext !== contextKey) {
            return;
          }
          if (result.updatedStash && !result.snapshot.stashDirty) {
            stashedDrafts.set(result.snapshot.stashedDrafts.slice());
            highlightedStashId.set(result.snapshot.stashedDrafts[0]?.id ?? null);
          }
          if (result.updatedHistory && !result.snapshot.historyDirty) {
            sentHistory.set(result.snapshot.sentHistory.slice());
          }
          if (result.updatedSelection && !result.snapshot.selectionDirty) {
            if (activeRowKey === contextKey) {
              activeRowSyncSelection?.(result.snapshot.selection);
            }
          }
        });
      } else {
        stashedDrafts.set([]);
        stashNotice.set(null);
        highlightedStashId.set(null);
        sentHistory.set([]);
        historyIndex.set(-1);
        historyDraft.set("");
        attachments.set([]);
        attachmentStatuses.set({});
        pendingImages.set(0);
        attachError.set(null);
        attachPanelOpen.set(false);
        attachTab.set("file");
        attachFilePath.set("");
        attachImageName.set("");
        attachImageData.set("");
        stashPanelOpen.set(false);
        runningSendMode.set("steer");
        queueError.set(null);
        queueUndoOffer.set(null);
        queueRecoveryNotice.set(null);
        queueSavedEditDrafts.set({});
        queueShowAll.set(false);
        queueHydratedForKey.set(null);
      }
    }
    if (environmentId === null || threadId === null) {
      draft.set("");
      draftKey.set(null);
      return;
    }
    draft.set(props.registry.getDraft(environmentId, threadId));
    draftKey.set(contextKey);
  });

  cleanup(() => {
    if (lastMentionContext !== null) {
      saveCurrentContextUiState(lastMentionContext);
    }
  });

  effect(() => {
    props.registry.draftRevision();
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (environmentId === null || threadId === null) return;
    if (untracked(() => imeComposing())) return;
    const key = composerContextKey(environmentId, threadId);
    const stored = props.registry.getDraft(environmentId, threadId);
    if (untracked(() => draftKey()) !== key || stored !== untracked(() => draft())) {
      draft.set(stored);
      draftKey.set(key);
      activeRowSetDraft?.(stored);
      composerSelection.set(null);
    }
  });

  const activeCursor = computed(() => {
    const currentDraft = draft();
    const sel = composerSelection();
    if (sel === null) return currentDraft.length;
    return clampSelectionRange(sel, currentDraft.length).start;
  });

  const activeTrigger = computed(() => {
    const currentDraft = draft();
    const sel = composerSelection();
    const cursor = sel !== null ? clampSelectionRange(sel, currentDraft.length).start : currentDraft.length;
    const trigger = detectComposerCompletionTrigger(currentDraft, cursor, sel);
    if (trigger === null) return null;
    if (trigger.kind === "path" && cursorAfterContextChip()) return null;
    if (dismissedCompletionKey() === dismissedCompletionToken(currentDraft, cursor, trigger)) {
      return null;
    }
    return trigger;
  });

  const activePathMention = computed(() => {
    const trigger = activeTrigger();
    return trigger !== null && trigger.kind === "path" ? trigger : null;
  });

  const isThreadMentionQuery = computed(() => {
    const mention = activePathMention();
    return mention !== null && mention.query.toLowerCase().startsWith("thread:");
  });

  const threadSuggestions = computed<ThreadMentionSuggestion[]>(() => {
    const mention = activePathMention();
    if (mention === null) return [];
    const lowerQuery = mention.query.toLowerCase();
    if (!lowerQuery.startsWith("thread:")) return [];
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) return [];
    const currentId = targetThreadId();
    const filter = lowerQuery.slice("thread:".length).trim();
    const matches: ThreadMentionSuggestion[] = [];
    for (const thread of threads()) {
      if (thread.id === currentId || thread.archivedAt !== null) continue;
      const title = thread.title.trim() || thread.id;
      if (
        filter !== "" &&
        !title.toLowerCase().includes(filter) &&
        !thread.id.toLowerCase().includes(filter)
      ) {
        continue;
      }
      matches.push({ threadId: thread.id, environmentId, title });
      if (matches.length >= 8) break;
    }
    return matches;
  });

  effect(() => {
    const mention = activePathMention();
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (
      mention === null ||
      mention.query.toLowerCase().startsWith("thread:") ||
      environmentId === null ||
      threadId === null
    ) {
      mentionGeneration += 1;
      mentionSuggestions.set([]);
      mentionLoading.set(false);
      return;
    }

    mentionScrollOffset = 0;
    mentionScroll?.scrollTo({ y: 0 });
    mentionSuggestions.set([]);
    const mine = ++mentionGeneration;
    const rawQuery = mention.query;
    const lowerQuery = rawQuery.toLowerCase();
    const slashIdx = rawQuery.lastIndexOf("/");
    const dir = slashIdx === -1 ? "" : rawQuery.slice(0, slashIdx);
    const cacheKey = `${environmentId}:${threadId}:${dir}`;

    const applyLocalFilter = (searchPaths: readonly string[] = []) => {
      const merged: MentionSuggestion[] = [];
      const seen = new Set<string>();
      const push = (item: MentionSuggestion) => {
        if (seen.has(item.path)) return;
        if (lowerQuery !== "" && !item.path.toLowerCase().includes(lowerQuery)) return;
        seen.add(item.path);
        merged.push(item);
      };

      const fromDir = cachedDirEntries.get(cacheKey) ?? [];
      for (const item of fromDir) push(item);
      if (dir !== "") {
        const rootEntries = cachedDirEntries.get(`${environmentId}:${threadId}:`) ?? [];
        for (const item of rootEntries) push(item);
      }
      for (const path of searchPaths) {
        if (seen.has(path)) continue;
        seen.add(path);
        merged.push({ path, source: "match" });
      }
      merged.sort((a, b) => {
        const aNameMatch = basenameOf(a.path).toLowerCase().includes(lowerQuery);
        const bNameMatch = basenameOf(b.path).toLowerCase().includes(lowerQuery);
        if (aNameMatch !== bNameMatch) return aNameMatch ? -1 : 1;
        if (a.source !== b.source) {
          if (a.source === "file") return -1;
          if (b.source === "file") return 1;
        }
        return a.path.localeCompare(b.path);
      });
      mentionSuggestions.set(merged.slice(0, 8));
    };

    if (cachedDirEntries.has(cacheKey)) {
      applyLocalFilter();
    }

    const timer = setTimeout(() => {
      mentionLoading.set(true);
      const tasks: Promise<void>[] = [];
      if (!cachedDirEntries.has(cacheKey)) {
        tasks.push(
          props.registry
            .listFiles(environmentId, threadId, dir !== "" ? dir : undefined)
            .then((entries) => {
              if (mine !== mentionGeneration) return;
              cachedDirEntries.set(
                cacheKey,
                entries.map((entry) => ({
                  path: entry.path,
                  source: entry.isDir ? "dir" : "file",
                })),
              );
            })
            .catch(() => undefined),
        );
      }

      let foundSearchPaths: string[] = [];
      if (rawQuery.length >= 2 && !rawQuery.endsWith("/")) {
        tasks.push(
          props.registry
            .searchFiles(environmentId, threadId, rawQuery)
            .then((result) => {
              if (mine !== mentionGeneration) return;
              foundSearchPaths = result.matches.map((m) => m.path);
            })
            .catch(() => undefined),
        );
      }

      void Promise.all(tasks).finally(() => {
        if (mine !== mentionGeneration) return;
        applyLocalFilter(foundSearchPaths);
        mentionLoading.set(false);
      });
    }, rawQuery === "" ? 0 : 140);

    cleanup(() => {
      clearTimeout(timer);
    });
  });

  const modelSelection = computed(() => activeThread()?.modelSelection ?? null);
  const modelInfo = computed(() => findModelInfoForSelection(store(), modelSelection()));
  const modelOptions = computed(() => modelInfo()?.options ?? []);
  const selectedOptionsMap = computed<Record<string, unknown>>(() => {
    const map: Record<string, unknown> = {};
    for (const entry of modelSelection()?.options ?? []) {
      map[entry.id] = entry.value;
    }
    return map;
  });
  const effortState = computed(() => currentEffortValue(modelInfo(), modelSelection()));
  const runtimeCeiling = computed(() =>
    effectiveRuntimeModeCeiling(savedEnvironment(), activeThread(), threads()),
  );
  const runtimeValue = computed<RuntimeMode>(
    () => activeThread()?.runtimeMode ?? "approval-required",
  );
  const activeTopicInfo = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) return null;
    const topic = store()?.getTopicByLeadThreadId(tid) ?? null;
    if (topic === null) return null;
    return { environmentId: envId, topic };
  });
  const allowedRuntimeModes = computed<RuntimeMode[]>(() => {
    const ceiling = runtimeCeiling();
    return RUNTIME_MODES.filter((mode) => runtimeModeAllowed(mode, ceiling));
  });
  const runtimeWarningLabel = computed(() => {
    switch (runtimeValue()) {
      case "approval-required":
        return "Approval";
      case "auto-accept-edits":
        return "Accept edits";
      case "auto":
        return "Auto";
      case "full-access":
        return null;
    }
  });
  const running = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return thread.status === "running" || thread.status === "waiting_approval";
  });
  const hasContent = computed(
    () =>
      attachments().length > 0 ||
      (props.pendingTerminalContexts?.length ?? 0) > 0 ||
      hasComposerDocContent(deserializeDraftToComposerDoc(draft())),
  );
  const promptLengthValidation = computed(() => {
    const quote = props.pendingQuote?.text;
    const baseText = (quote?.trim() ? formatQuotedPrefix(quote) : "") + draft().trim();
    const withTerminals = formatTerminalContextsForPrompt(
      props.pendingTerminalContexts ?? [],
      baseText,
    );
    return getPromptLengthValidation(withTerminals);
  });
  const composerAttachmentBlockReason = computed(() => {
    const list = attachments();
    return list.length === 0 ? null : attachmentSendBlockReason(list, attachmentStatuses());
  });
  const canSend = computed(
    () =>
      busyAction() === null &&
      pendingImages() === 0 &&
      hasContent() &&
      promptLengthValidation().level !== "error",
  );
  const supportsActiveSteering = computed(() => {
    const selection = activeThread()?.modelSelection ?? modelSelection();
    if (selection === null) return false;
    const provider = (store()?.providers() ?? []).find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    return provider?.capabilities?.turns?.supportsActiveSteering === true;
  });
  const effectiveRunningMode = computed<"steer" | "queue">(() =>
    supportsActiveSteering() ? runningSendMode() : "queue",
  );
  const activeRunningRunId = computed(() => {
    const thread = activeThread();
    if (thread === null) return null;
    return (
      thread.activeRunId ??
      detail()?.runs.find((run) => run.status === "running")?.id ??
      null
    );
  });
  const queueHeld = computed(() => activeThread()?.queueHeld === true);
  const allQueuedEntries = computed(() => {
    const currentDetail = detail();
    if (currentDetail === null) return [];
    const activeRunId = activeThread()?.activeRunId ?? null;
    const items = currentDetail.items;
    return currentDetail.runs
      .filter((run) => run.status === "queued" && run.id !== activeRunId)
      .slice()
      .sort((a, b) => {
        const orderDiff =
          (a.queueOrder ?? Number.MAX_SAFE_INTEGER) -
          (b.queueOrder ?? Number.MAX_SAFE_INTEGER);
        if (orderDiff !== 0) return orderDiff;
        const createdDiff = a.requestedAt.localeCompare(b.requestedAt);
        if (createdDiff !== 0) return createdDiff;
        return a.ordinal - b.ordinal;
      })
      .map((run) => {
        const message = items.find(
          (item) => item.type === "user_message" && item.runId === run.id,
        );
        const rawText =
          message !== undefined && message.type === "user_message" ? message.text : "";
        const collapsed = rawText.replace(/\s+/g, " ").trim();
        const preview =
          collapsed === ""
            ? "Queued message"
            : collapsed.length > 120
              ? `${collapsed.slice(0, 117)}…`
              : collapsed;
        const attachments = run.attachments ?? [];
        const resultRecovery =
          message?.type === "user_message" && isResultRecoveryInput(message);
        return { run, rawText, preview, attachments, resultRecovery };
      });
  });
  const queuedEntries = computed(() => getUserQueuedEntries(allQueuedEntries()));

  const queuedVisible = computed(() =>
    computeVisibleQueuedRows(queuedEntries(), {
      showAll: queueShowAll(),
      pinnedRunId: editingQueuedRunId(),
    }),
  );

  const queuedSavedDraftEntries = computed(() => {
    const entries = queuedEntries();
    const saved = queueSavedEditDrafts();
    const editingId = editingQueuedRunId();
    const list: Array<{
      runId: string;
      preview: string;
      saved: QueuedEditDraft;
    }> = [];
    for (const entry of entries) {
      if (entry.run.id === editingId) continue;
      const draftEntry = saved[entry.run.id];
      if (draftEntry === undefined) continue;
      const collapsed = draftEntry.text.replace(/\s+/g, " ").trim();
      const preview =
        collapsed === ""
          ? "Empty draft"
          : collapsed.length > 80
            ? `${collapsed.slice(0, 77)}…`
            : collapsed;
      list.push({ runId: entry.run.id, preview, saved: draftEntry });
    }
    return list;
  });

  const headQueuedEntry = computed(() => queuedEntries()[0] ?? null);
  const canPromoteHeadQueued = computed(() => {
    if (busyQueuedRunId() !== null) return false;
    return (
      resolveQueuedPromotion({
        head: headQueuedEntry(),
        activeRunningRunId: activeRunningRunId(),
        supportsActiveSteering: supportsActiveSteering(),
      }) !== null
    );
  });

  const sendHint = computed(() =>
    resolveComposerSendHint({
      running: running(),
      effectiveRunningMode: effectiveRunningMode(),
      supportsActiveSteering: supportsActiveSteering(),
      hasText: draft().trim() !== "",
      hasAttachments: attachments().length > 0,
      pendingImages: pendingImages(),
      attachmentBlockReason: composerAttachmentBlockReason(),
      promptLengthError:
        promptLengthValidation().level === "error"
          ? promptLengthValidation().message
          : null,
      queueHeld: queueHeld(),
      queuedCount: queuedEntries().length,
      canPromoteHead: canPromoteHeadQueued(),
    }),
  );

  effect(() => {
    const key = activeContextKey();
    const currentDetail = detail();
    if (key === null || currentDetail === null) return;
    const entries = queuedEntries();
    const queuedIds = new Set(entries.map((entry) => entry.run.id));
    const automaticRunIds = new Set(
      currentDetail.runs.filter(isAutomaticQueuedRun).map((run) => run.id),
    );

    // Drop stale undo offers once their queued run starts or is cancelled.
    const undo = untracked(() => queueUndoOffer());
    if (undo !== null && !queuedIds.has(undo.runId)) {
      setQueueUndoOffer(key, null);
    }

    // Recover unsaved active inline edit if the run left the queue externally.
    const editingId = untracked(() => editingQueuedRunId());
    if (editingId !== null && !queuedIds.has(editingId)) {
      const originalText = untracked(() => editingQueuedOriginalText());
      const editedText = untracked(() => editingQueuedText());
      const composerDraft = untracked(() => draft());
      const automatic = automaticRunIds.has(editingId);
      const outcome = automatic
        ? null
        : resolveQueuedEditDeparture({
            originalText,
            editedText,
            composerDraft,
          });
      syncSavedQueuedEditDraft(key, editingId, null);
      editingQueuedRunId.set(null);
      editingQueuedOriginalText.set("");
      editingQueuedText.set("");
      queuedEditIme.reset();
      if (outcome === null) return;
      if (outcome === "moved-to-composer") {
        changeDraft(editedText);
        setQueueRecoveryNotice(key, {
          kind: "moved-to-composer",
          tone: "info",
          runId: editingId,
          title: "Queued message is no longer queued",
          description: "Your unsaved edit was moved to the composer.",
        });
      } else if (outcome === "draft-conflict") {
        setQueueRecoveryNotice(key, {
          kind: "draft-conflict",
          tone: "warning",
          runId: editingId,
          text: editedText,
          title: "Queued message is no longer queued",
          description:
            "Your composer already has a draft. Append your unsaved edit or dismiss it.",
        });
      }
      return;
    }

    // Recover persisted dirty edit drafts whose runs departed before reload/return.
    if (queueHydratedForKey() !== key) return;
    const saved = untracked(() => queueSavedEditDrafts());
    for (const [runId, savedDraft] of Object.entries(saved)) {
      if (queuedIds.has(runId) || runId === editingId) continue;
      if (automaticRunIds.has(runId)) {
        syncSavedQueuedEditDraft(key, runId, null);
        if (untracked(() => queueRecoveryNotice())?.runId === runId) {
          setQueueRecoveryNotice(key, null);
        }
        continue;
      }
      const composerDraft = untracked(() => draft());
      const outcome = resolveQueuedEditDeparture({
        originalText: savedDraft.originalText,
        editedText: savedDraft.text,
        composerDraft,
      });
      syncSavedQueuedEditDraft(key, runId, null);
      if (outcome === "moved-to-composer") {
        changeDraft(savedDraft.text);
        setQueueRecoveryNotice(key, {
          kind: "moved-to-composer",
          tone: "info",
          runId,
          title: "Queued message is no longer queued",
          description: "Your unsaved edit was moved to the composer.",
        });
      } else if (outcome === "draft-conflict") {
        setQueueRecoveryNotice(key, {
          kind: "draft-conflict",
          tone: "warning",
          runId,
          text: savedDraft.text,
          title: "Queued message is no longer queued",
          description:
            "Your composer already has a draft. Append your unsaved edit or dismiss it.",
        });
      }
    }
  });
  const slashCommandSuggestions = computed<ComposerSlashCommandItem[]>(() => {
    const trigger = activeTrigger();
    if (trigger === null || trigger.kind !== "slash-command") return [];
    const pendingQuote = props.pendingQuote ?? null;
    return getAvailableSlashCommands(
      {
        thread: activeThread(),
        runs: detail()?.runs ?? [],
        attachmentCount: attachments().length,
        hasPendingQuote:
          (pendingQuote !== null && pendingQuote.text.trim() !== "") ||
          extractComposerDocCitations(deserializeDraftToComposerDoc(draft())).length > 0,
        effectiveRunningMode: effectiveRunningMode(),
        sideChatAvailable: props.sideChatAvailable,
        sideChatDisabledReason: props.sideChatDisabledReason,
      },
      trigger,
    );
  });

  const completionItems = computed<CompletionEntry[]>(() => {
    const trigger = activeTrigger();
    if (trigger === null) return [];
    if (trigger.kind === "slash-command") {
      return slashCommandSuggestions().map((item) => ({
        id: `slash:${item.id}`,
        kind: "slash-command",
        item,
      }));
    }
    if (trigger.query.toLowerCase().startsWith("thread:")) {
      return threadSuggestions().map((item) => ({
        id: `thread:${item.environmentId}:${item.threadId}`,
        kind: "thread",
        item,
      }));
    }
    return mentionSuggestions().map((item) => ({
      id: `path:${item.source}:${item.path}`,
      kind: "path",
      item,
    }));
  });

  const currentCompletionSearchKey = computed(() => completionSearchKey(activeTrigger()));

  const activeCompletionIndex = computed(() =>
    resolveCompletionActiveIndex({
      items: completionItems(),
      highlightedId: highlightedCompletionId(),
      currentSearchKey: currentCompletionSearchKey(),
      highlightedSearchKey: highlightedCompletionSearchKey(),
    }),
  );

  const mentionMenuOpen = computed(() => {
    const trigger = activeTrigger();
    if (trigger === null) return false;
    if (trigger.kind === "slash-command") {
      return slashCommandSuggestions().length > 0;
    }
    if (trigger.query.toLowerCase().startsWith("thread:")) {
      return threadSuggestions().length > 0;
    }
    return mentionSuggestions().length > 0 || mentionLoading();
  });

  effect(() => {
    const key = currentCompletionSearchKey();
    if (key === null) return;
    if (untracked(() => activeTrigger()?.kind) === "slash-command") {
      mentionScrollOffset = 0;
      mentionScroll?.scrollTo({ y: 0 });
    }
  });

  const changeDraft = (value: string) => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    const key =
      environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null;
    draft.set(value);
    draftKey.set(key);
    activeRowSetDraft?.(value);
    if (environmentId !== null && threadId !== null) {
      if (value.length > 0) {
        props.onUserInputActivity?.(environmentId, threadId);
      }
      void props.registry
        .setDraft(environmentId, threadId, value)
        .catch((persistError) => error.set(describeError(persistError)));
    }
  };

  const persistSentHistoryForContext = (contextKey: string, values: string[]) => {
    persistComposerList(props.registry, "history", contextKey, values);
  };

  const resetHistoryNavigation = () => {
    historyIndex.set(-1);
    historyDraft.set("");
    const key = currentComposerKey();
    if (key !== null) {
      const snapshot = getComposerSnapshot(props.registry, key);
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
    }
  };

  const stashMenuOpen = computed(() => stashPanelOpen() && !mentionMenuOpen());

  const activeStashIndex = computed(() => {
    const list = stashedDrafts();
    if (list.length === 0) return -1;
    const id = highlightedStashId();
    if (id !== null) {
      const idx = list.findIndex((entry) => entry.id === id);
      if (idx >= 0) return idx;
    }
    return 0;
  });

  // When a completion trigger (@ or /) activates, yield to A28 completion cleanly.
  effect(() => {
    if (activeTrigger() !== null && untracked(() => stashPanelOpen())) {
      stashPanelOpen.set(false);
    }
  });

  const navigateHistory = (direction: "up" | "down"): boolean => {
    if (historyKeyGate) return true;
    if (imeComposing() || mentionMenuOpen() || (stashPanelOpen() && stashedDrafts().length > 0)) {
      return false;
    }
    const list = sentHistory();
    const index = historyIndex();
    if (direction === "up") {
      if (index === -1) {
        if (draft().trim() !== "") return false;
        if (list.length === 0) return false;
        historyKeyGate = true;
        queueMicrotask(() => {
          historyKeyGate = false;
        });
        historyDraft.set(draft());
        const nextIndex = list.length - 1;
        historyIndex.set(nextIndex);
        changeDraft(list[nextIndex] ?? "");
        return true;
      }
      if (index <= 0) return true;
      historyKeyGate = true;
      queueMicrotask(() => {
        historyKeyGate = false;
      });
      const nextIndex = index - 1;
      historyIndex.set(nextIndex);
      changeDraft(list[nextIndex] ?? "");
      return true;
    }
    if (index === -1) return false;
    historyKeyGate = true;
    queueMicrotask(() => {
      historyKeyGate = false;
    });
    if (index >= list.length - 1) {
      const restored = historyDraft();
      historyIndex.set(-1);
      historyDraft.set("");
      changeDraft(restored);
      return true;
    }
    const nextIndex = index + 1;
    historyIndex.set(nextIndex);
    changeDraft(list[nextIndex] ?? "");
    return true;
  };

  const recordSentHistoryForContext = (contextKey: string, text: string) => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    const base = currentComposerKey() === contextKey ? sentHistory() : snapshot.sentHistory;
    const next = appendSentHistory(base, trimmed, MAX_SENT_HISTORY);
    persistSentHistoryForContext(contextKey, next);
    if (currentComposerKey() === contextKey) {
      sentHistory.set(next);
      resetHistoryNavigation();
    } else {
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
    }
  };

  const focusComposerAtEnd = (originKey: string, pos: number) => {
    const snapshot = getComposerSnapshot(props.registry, originKey);
    snapshot.focused = true;
    queueMicrotask(() => {
      if (currentComposerKey() !== originKey) return;
      composerInput?.setSelection(pos, pos);
      composerInput?.focus();
    });
  };

  const closeStashPanel = (restoreFocus = false) => {
    const key = currentComposerKey();
    stashPanelOpen.set(false);
    if (key !== null) {
      getComposerSnapshot(props.registry, key).stashPanelOpen = false;
    }
    if (restoreFocus && key !== null) {
      const snapshot = getComposerSnapshot(props.registry, key);
      snapshot.focused = true;
      queueMicrotask(() => {
        if (currentComposerKey() !== key) return;
        composerInput?.focus();
      });
    }
  };

  const toggleStashPanel = () => {
    const opening = !untracked(() => stashPanelOpen());
    if (opening) {
      if (untracked(() => mentionMenuOpen())) dismissCompletion();
      const list = untracked(() => stashedDrafts());
      highlightedStashId.set(list[0]?.id ?? null);
      stashScrollOffset = 0;
      stashPanelOpen.set(true);
      const key = currentComposerKey();
      if (key !== null) {
        getComposerSnapshot(props.registry, key).stashPanelOpen = true;
      }
      stashScroll?.scrollTo({ y: 0 });
    } else {
      closeStashPanel(true);
    }
  };

  const moveStashHighlight = (delta: number) => {
    const list = stashedDrafts();
    if (list.length === 0) return;
    const current = activeStashIndex();
    const base = current >= 0 ? current : 0;
    const next = (base + delta + list.length) % list.length;
    const item = list[next];
    if (item === undefined) return;
    highlightedStashId.set(item.id);
    stashScrollOffset = computeStashScrollOffset(next, stashScrollOffset);
    stashScroll?.scrollTo({ y: stashScrollOffset });
  };

  const stashDraft = async () => {
    const originKey = currentComposerKey();
    const originEnvId = props.registry.activeEnvironmentId();
    const originThreadId = targetThreadId();
    if (originKey === null || originEnvId === null || originThreadId === null) return;

    const snapshot = getComposerSnapshot(props.registry, originKey);
    const rawPrompt = untracked(() => draft());
    // Preserve leading code indentation; drop trailing whitespace only (mirrors upstream).
    const quote = props.pendingQuote;
    const prefix = quote?.text.trim() ? formatQuotedPrefix(quote.text) : "";
    const prompt = (prefix + rawPrompt).trimEnd();
    const currentAttachments = snapshot.attachments.slice();
    const currentStatuses = { ...snapshot.attachmentStatuses };
    const currentPendingImages = snapshot.pendingImages;

    if (
      prompt.trim() === "" &&
      currentAttachments.length === 0 &&
      currentPendingImages === 0
    ) {
      return;
    }

    const guard = canStashComposerAttachments(
      currentAttachments,
      currentStatuses,
      currentPendingImages,
    );
    if (!guard.ok) {
      setSnapshotStashNotice(originKey, guard.notice);
      return;
    }

    const currentEntries =
      currentComposerKey() === originKey ? untracked(() => stashedDrafts()) : snapshot.stashedDrafts;
    if (currentEntries.length >= MAX_STASH_ENTRIES) {
      setSnapshotStashNotice(originKey, {
        tone: "warning",
        title: "Stash is full",
        description: `The stash holds ${MAX_STASH_ENTRIES} prompts. Restore or delete one to make room; the composer was left as-is.`,
      });
      return;
    }

    const converted: StashedAttachment[] = [];
    const unreadableImageNames: string[] = [];
    for (const att of currentAttachments) {
      const stashed = toStashedAttachment(att, currentStatuses[att.id]);
      if (stashed === null) {
        unreadableImageNames.push(sanitizeAttachmentName(att.name));
        continue;
      }
      converted.push(stashed);
    }
    const { kept, droppedImageNames } = partitionStashAttachments(
      converted,
      MAX_STASH_ENTRY_ATTACHMENT_CHARS,
    );

    const attachmentKey = currentAttachments.map((att) => att.id).join(",");
    const inflightKey = `${originKey}\n${prompt}\n${attachmentKey}`;
    if (stashInFlightKeys.has(inflightKey)) return;
    stashInFlightKeys.add(inflightKey);

    const entry: ComposerStashEntry = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      prompt,
      environmentId: originEnvId,
      attachments: kept,
      droppedImageNames,
      unreadableImageNames,
    };

    try {
      const latestEntries =
        currentComposerKey() === originKey
          ? untracked(() => stashedDrafts())
          : snapshot.stashedDrafts;
      const nextEntries = [entry, ...latestEntries];
      const { written } = await persistComposerStash(props.registry, originKey, nextEntries, {
        commitOnFailure: false,
      });
      if (!written) {
        setSnapshotStashNotice(originKey, {
          tone: "error",
          title: "Could not stash this prompt",
          description:
            "Storage rejected the write, so the composer and attachments were left intact.",
        });
        return;
      }

      if (currentComposerKey() === originKey) {
        stashedDrafts.set(nextEntries);
        highlightedStashId.set(entry.id);
      }

      const currentDraftNow =
        currentComposerKey() === originKey
          ? untracked(() => draft())
          : props.registry.getDraft(originEnvId, originThreadId);
      const draftUnchanged = currentDraftNow === rawPrompt;
      const attachmentsUnchanged =
        snapshot.attachments.length === currentAttachments.length &&
        snapshot.attachments.every((att, idx) => att.id === currentAttachments[idx]?.id);

      clearComposer(attachmentsUnchanged, {
        environmentId: originEnvId,
        threadId: originThreadId,
        contextKey: originKey,
        clearDraftText: draftUnchanged,
        consumedQuote: quote,
      });
      if (currentComposerKey() === originKey) {
        composerInput?.commitComposition();
      }

      const missingReasons: string[] = [];
      if (droppedImageNames.length > 0) {
        missingReasons.push(
          `${droppedImageNames.join(", ")} exceeded the stash size limit and could not be saved.`,
        );
      }
      if (unreadableImageNames.length > 0) {
        missingReasons.push(
          `${unreadableImageNames.join(", ")} could not be saved with the stash.`,
        );
      }
      if (missingReasons.length > 0) {
        setSnapshotStashNotice(originKey, {
          tone: "warning",
          title: "Some attachments were not stashed",
          description: missingReasons.join(" "),
        });
      } else {
        setSnapshotStashNotice(originKey, null);
        toast.success("Draft stashed");
      }
    } finally {
      stashInFlightKeys.delete(inflightKey);
    }
  };

  const restoringEntries = new Set<string>();
  const restoreStashedDraft = async (indexOrId: number | string) => {
    const entryId = typeof indexOrId === "number" ? stashedDrafts()[indexOrId]?.id : indexOrId;
    if (entryId === undefined || restoringEntries.has(entryId)) return;
    restoringEntries.add(entryId);
    try {
      await restoreEntry(entryId);
    } finally {
      restoringEntries.delete(entryId);
    }
  };

  const restoreEntry = async (entryId: string) => {
    const originKey = currentComposerKey();
    const originEnvId = props.registry.activeEnvironmentId();
    const originThreadId = targetThreadId();
    if (originKey === null || originEnvId === null || originThreadId === null) return;

    const list = untracked(() => stashedDrafts());
    const entry = list.find((candidate) => candidate.id === entryId);
    if (entry === undefined) return;

    if (entry.pendingImageCount && entry.pendingImageCount > 0) {
      setSnapshotStashNotice(originKey, {
        tone: "info",
        title: "Restore this prompt once its images finish saving.",
      });
      return;
    }

    if (
      hasUploadedStashAttachment(entry) &&
      entry.environmentId !== undefined &&
      entry.environmentId !== originEnvId
    ) {
      setSnapshotStashNotice(originKey, {
        tone: "error",
        title: "Stashed files belong to another environment",
        description: "Switch to the environment that received these files before restoring.",
      });
      return;
    }

    const uploadedToVerify = entry.attachments.filter((att) => att.uploaded === true);
    const expiredAttachmentIds = new Set<string>();
    if (uploadedToVerify.length > 0) {
      const connection = props.registry.getConnection(originEnvId);
      const results = await Promise.all(
        uploadedToVerify.map((att) =>
          props.registry.verifyAttachment(originEnvId, att.id),
        ),
      );
      results.forEach((result, idx) => {
        if (result === "missing") {
          expiredAttachmentIds.add(uploadedToVerify[idx]!.id);
        }
      });

      // Abort if user switched thread/environment during verification; entry stays intact.
      if (
        currentComposerKey() !== originKey ||
        props.registry.activeEnvironmentId() !== originEnvId ||
        props.registry.getConnection(originEnvId) !== connection
      ) {
        return;
      }
    }

    const snapshot = getComposerSnapshot(props.registry, originKey);
    const currentEntries =
      currentComposerKey() === originKey ? untracked(() => stashedDrafts()) : snapshot.stashedDrafts;
    const latestEntry = currentEntries.find((candidate) => candidate.id === entry.id);
    if (latestEntry === undefined) return;

    const nextEntries = currentEntries.filter((candidate) => candidate.id !== latestEntry.id);
    const { durable } = await persistComposerStash(props.registry, originKey, nextEntries, {
      commitOnFailure: true,
    });

    const isCurrent = currentComposerKey() === originKey;
    const existingDraft = isCurrent
      ? untracked(() => draft())
      : props.registry.getDraft(originEnvId, originThreadId);
    const plan = planStashRestore({
      entry: latestEntry,
      currentDraft: existingDraft,
      currentAttachments: snapshot.attachments,
      currentStatuses: snapshot.attachmentStatuses,
      pendingImages: snapshot.pendingImages,
      expiredAttachmentIds,
    });

    if (plan.attachmentsToAdd.length > 0) {
      const mergedAttachments = [...snapshot.attachments, ...plan.attachmentsToAdd];
      const mergedStatuses = { ...snapshot.attachmentStatuses, ...plan.statusesToAdd };
      setSnapshotAttachments(originKey, mergedAttachments);
      setSnapshotStatuses(originKey, mergedStatuses);
    }

    const endPos = plan.mergedPrompt.length;
    if (isCurrent) {
      stashedDrafts.set(nextEntries);
      if (nextEntries.length === 0) {
        closeStashPanel(false);
        highlightedStashId.set(null);
      } else {
        const currentHighlight = untracked(() => highlightedStashId());
        if (
          currentHighlight === null ||
          !nextEntries.some((candidate) => candidate.id === currentHighlight)
        ) {
          highlightedStashId.set(nextEntries[0]?.id ?? null);
        }
      }
      resetHistoryNavigation();
      if (plan.promptChanged) {
        activeRowSetDraft?.(plan.mergedPrompt);
        changeDraft(plan.mergedPrompt);
        composerSelection.set({ start: endPos, end: endPos });
        dismissedCompletionKey.set(null);
        persistComposerSelection(props.registry, originKey, { start: endPos, end: endPos });
      }
      focusComposerAtEnd(originKey, endPos);
    } else {
      if (nextEntries.length === 0) snapshot.stashPanelOpen = false;
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
      if (plan.promptChanged) {
        void props.registry
          .setDraft(originEnvId, originThreadId, plan.mergedPrompt)
          .catch(() => undefined);
        persistComposerSelection(props.registry, originKey, { start: endPos, end: endPos });
      }
    }

    const notice = formatStashRestoreNotice(plan, { nonDurable: !durable });
    setSnapshotStashNotice(originKey, notice);
  };

  const deleteStashedDraft = async (indexOrId: number | string) => {
    const originKey = currentComposerKey();
    if (originKey === null) return;
    const list = untracked(() => stashedDrafts());
    const target =
      typeof indexOrId === "number"
        ? list[indexOrId]
        : list.find((candidate) => candidate.id === indexOrId);
    if (target === undefined) return;
    const removedIdx = list.findIndex((candidate) => candidate.id === target.id);
    const nextEntries = list.filter((candidate) => candidate.id !== target.id);
    const { durable } = await persistComposerStash(props.registry, originKey, nextEntries, {
      commitOnFailure: true,
    });
    if (currentComposerKey() === originKey) {
      stashedDrafts.set(nextEntries);
      if (nextEntries.length === 0) {
        closeStashPanel(true);
        highlightedStashId.set(null);
      } else {
        const nextIdx = Math.min(removedIdx >= 0 ? removedIdx : 0, nextEntries.length - 1);
        highlightedStashId.set(nextEntries[nextIdx]?.id ?? null);
      }
    } else if (nextEntries.length === 0) {
      getComposerSnapshot(props.registry, originKey).stashPanelOpen = false;
    }
    if (!durable) {
      setSnapshotStashNotice(originKey, {
        tone: "warning",
        title: "Stash entry may come back",
        description:
          "Storage rejected the delete, so this prompt could reappear after a reload.",
      });
    }
  };

  effect(() => {
    if (!composerFocusWithin()) return;
    cleanup(keymap.bind("mod+s", () => {
      if (imeComposing()) return;
      if (busyAction() !== null) return;
      if (draft().trim() !== "" || !!props.pendingQuote?.text.trim() || attachments().length > 0 || pendingImages() > 0) {
        void stashDraft();
      } else if (
        stashedDrafts().length === 1 &&
        !stashedDrafts()[0]?.pendingImageCount
      ) {
        void restoreStashedDraft(0);
      } else {
        toggleStashPanel();
      }
    }, { when: "always", repeat: false }));
  });

  effect(() => {
    if (!stashMenuOpen() || imeComposing()) return;
    cleanup(keymap.bind({
      up: () => {
        if (stashedDrafts().length > 0) moveStashHighlight(-1);
      },
      down: () => {
        if (stashedDrafts().length > 0) moveStashHighlight(1);
      },
      enter: () => {
        const idx = activeStashIndex();
        if (idx >= 0) void restoreStashedDraft(idx);
      },
      "mod+backspace": () => {
        const idx = activeStashIndex();
        if (idx >= 0) void deleteStashedDraft(idx);
      },
      escape: () => {
        closeStashPanel(true);
      },
    }, { when: "always", overFocused: true, repeat: false }));
  });

  // Intercept plain Enter while the RichEditor itself is focused so Enter sends
  // instead of splitting a paragraph; Shift+Enter / Alt+Enter still insert newlines.
  // NSH 0.11.0's RichEditorPlugin.captureKeys does not intercept Enter before splitBlock.
  effect(() => {
    if (
      !editorFocused() ||
      imeComposing() ||
      stashMenuOpen() ||
      mentionMenuOpen() ||
      inlineCitationEditor() !== null ||
      editingQueuedRunId() !== null ||
      activeImagePreview() !== null
    ) {
      return;
    }
    cleanup(
      keymap.bind(
        "enter",
        () => {
          submitFromKeyboard();
        },
        { when: "always", overFocused: true, repeat: false },
      ),
    );
  });

  const historyUpArmed = computed(() => {
    if (
      !composerFocusWithin() ||
      imeComposing() ||
      mentionMenuOpen() ||
      (stashPanelOpen() && stashedDrafts().length > 0)
    ) {
      return false;
    }
    const index = historyIndex();
    if (index >= 0) return true;
    return draft().trim() === "" && sentHistory().length > 0;
  });
  const historyDownArmed = computed(
    () =>
      composerFocusWithin() &&
      !imeComposing() &&
      !mentionMenuOpen() &&
      !(stashPanelOpen() && stashedDrafts().length > 0) &&
      historyIndex() >= 0,
  );

  effect(() => {
    if (!historyUpArmed()) return;
    const unbind = keymap.bind(
      "up",
      () => {
        navigateHistory("up");
      },
      { when: "always" },
    );
    cleanup(unbind);
  });

  effect(() => {
    if (!historyDownArmed()) return;
    const unbind = keymap.bind(
      "down",
      () => {
        navigateHistory("down");
      },
      { when: "always" },
    );
    cleanup(unbind);
  });

  const dismissCompletion = () => {
    const trigger = activeTrigger();
    if (trigger === null) return;
    dismissedCompletionKey.set(dismissedCompletionToken(draft(), activeCursor(), trigger));
  };

  const applyCompletion = (entry: CompletionEntry) => {
    const trigger = activeTrigger();
    if (trigger === null) return;
    highlightedCompletionId.set(null);
    highlightedCompletionSearchKey.set(null);

    if (entry.kind === "thread") {
      mentionSuggestions.set([]);
      dismissedCompletionKey.set(null);
      const inserted = composerInput?.replaceRangeWithContextChip(
        trigger.rangeStart,
        trigger.rangeEnd,
        {
          kind: "thread",
          threadId: entry.item.threadId,
          label: entry.item.title,
          environmentId: entry.item.environmentId,
        },
        true,
      );
      if (inserted === true) {
        return;
      }
    }

    if (entry.kind === "path" && entry.item.source !== "dir") {
      mentionSuggestions.set([]);
      dismissedCompletionKey.set(null);
      const inserted = composerInput?.replaceRangeWithContextChip(
        trigger.rangeStart,
        trigger.rangeEnd,
        {
          kind: "file",
          path: entry.item.path,
        },
        true,
      );
      if (inserted === true) {
        return;
      }
    }

    const currentDraft = draft();
    const insertText =
      entry.kind === "slash-command"
        ? entry.item.insertText
        : entry.kind === "thread"
          ? `@thread:${entry.item.threadId} `
          : entry.item.source === "dir"
            ? `@${entry.item.path}/`
            : `@${entry.item.path} `;
    const result = applyComposerCompletion(currentDraft, trigger, insertText);
    const isDirDrilldown = entry.kind === "path" && entry.item.source === "dir";

    activeRowSetDraft?.(result.text);
    composerSelection.set({ start: result.cursor, end: result.cursor });
    if (isDirDrilldown) {
      dismissedCompletionKey.set(null);
    } else {
      const nextTrigger = detectComposerCompletionTrigger(result.text, result.cursor, {
        start: result.cursor,
        end: result.cursor,
      });
      dismissedCompletionKey.set(
        dismissedCompletionToken(result.text, result.cursor, nextTrigger),
      );
      if (entry.kind === "path" || entry.kind === "thread") {
        mentionSuggestions.set([]);
      }
    }
    changeDraft(result.text);
    const key = currentComposerKey();
    if (key !== null) {
      persistComposerSelection(props.registry, key, {
        start: result.cursor,
        end: result.cursor,
      });
    }
    const targetRowKey = activeRowKey;
    queueMicrotask(() => {
      if (activeRowKey !== targetRowKey) return;
      composerInput?.setSelection(result.cursor, result.cursor);
      if (!untracked(() => composerFocusWithin())) {
        composerInput?.focus();
      }
    });
  };

  const acceptMention = () => {
    const items = completionItems();
    const index = activeCompletionIndex();
    const item = index >= 0 ? items[index] : undefined;
    if (item !== undefined) applyCompletion(item);
  };

  const moveMention = (delta: number) => {
    const items = completionItems();
    const count = items.length;
    if (count === 0) return;
    const current = activeCompletionIndex();
    const base = current >= 0 ? current : 0;
    const next = (base + delta + count) % count;
    const nextItem = items[next];
    if (nextItem === undefined) return;
    highlightedCompletionId.set(nextItem.id);
    highlightedCompletionSearchKey.set(currentCompletionSearchKey());
    mentionScrollOffset = computeCompletionScrollOffset({
      index: next,
      currentOffset: mentionScrollOffset,
    });
    mentionScroll?.scrollTo({ y: mentionScrollOffset });
  };

  effect(() => {
    // Unbind during IME composition so arrow/Tab/Enter/Escape reach the IME candidate window.
    if (!composerFocusWithin() || !mentionMenuOpen() || imeComposing()) return;
    cleanup(keymap.bind({
      up: () => moveMention(-1),
      down: () => moveMention(1),
      tab: () => acceptMention(),
      enter: () => acceptMention(),
      escape: () => dismissCompletion(),
    }, { when: "always", overFocused: true }));
  });

  const setAttachmentStatusFor = (
    contextKey: string,
    id: string,
    status: AttachmentUploadStatus,
  ) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    const next = { ...snapshot.attachmentStatuses, [id]: status };
    setSnapshotStatuses(contextKey, next);
  };

  const replaceAttachmentStatusFor = (
    contextKey: string,
    oldId: string,
    newId: string,
    status: AttachmentUploadStatus,
  ) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    const next = { ...snapshot.attachmentStatuses };
    if (oldId !== newId) delete next[oldId];
    next[newId] = status;
    setSnapshotStatuses(contextKey, next);
  };

  const removeAttachmentStatusFor = (contextKey: string, id: string) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    if (!(id in snapshot.attachmentStatuses)) return;
    const next = { ...snapshot.attachmentStatuses };
    delete next[id];
    setSnapshotStatuses(contextKey, next);
  };

  const uploadErrorBanner = computed(() =>
    failedUploadBanner(attachments(), attachmentStatuses()),
  );

  const addFileAttachment = () => {
    const originKey = currentComposerKey();
    if (originKey === null) return;
    const path = attachFilePath().trim();
    if (path === "") {
      setSnapshotAttachError(originKey, "Enter a workspace file path.");
      return;
    }
    const id = crypto.randomUUID();
    const name = sanitizeAttachmentName(basenameOf(path));
    setSnapshotAttachError(originKey, null);
    const snapshot = getComposerSnapshot(props.registry, originKey);
    setSnapshotAttachments(originKey, [
      ...snapshot.attachments,
      {
        id,
        name,
        mimeType: guessMimeTypeForName(path),
        filePath: path,
      },
    ]);
    setAttachmentStatusFor(originKey, id, { status: "ready", source: "workspace" });
    attachFilePath.set("");
  };

  const attachmentImageSrc = (attachment: ChatAttachment): string | null => {
    if (!isSupportedRasterImageMimeType(attachment.mimeType)) return null;
    if (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "") {
      return `data:${attachment.mimeType};base64,${attachment.dataBase64}`;
    }
    if (attachment.filePath !== undefined) return null;
    const envId = props.registry.activeEnvironmentId();
    if (envId === null) return null;
    return resolveAttachmentImageUrl(props.registry, envId, attachment.id, attachment.mimeType);
  };

  const stashAttachmentImageSrc = (
    entry: ComposerStashEntry,
    att: StashedAttachment,
  ): string | null => {
    if (att.kind !== "image") return null;
    if (att.dataBase64 !== undefined && att.dataBase64.trim() !== "") {
      return `data:${att.mimeType};base64,${att.dataBase64}`;
    }
    if (!att.uploaded) return null;
    const envId = entry.environmentId ?? props.registry.activeEnvironmentId();
    if (envId === null) return null;
    return resolveAttachmentImageUrl(props.registry, envId, att.id, att.mimeType);
  };

  const resolveAttachmentPreviewSrc = (attachment: ChatAttachment): string | null =>
    attachmentImageSrc(attachment) ??
    (hasImagePreview(attachment)
      ? `data:${attachment.mimeType};base64,${attachment.dataBase64 ?? ""}`
      : null);

  const previewItems = computed<MediaPreviewItem[]>(() => {
    const state = imagePreviewState();
    const key = activeContextKey();
    const envId = props.registry.activeEnvironmentId();
    const tid = props.threadId !== undefined ? props.threadId : props.registry.activeThreadId();
    if (state !== null && key !== null && state.contextKey === key && state.source === "queued") {
      const entry = queuedEntries().find((candidate) => candidate.run.id === state.runId);
      if (entry === undefined) return [];
      return entry.attachments.map((att) =>
        buildMediaPreviewItemFromAttachment(att, {
          registry: props.registry,
          environmentId: envId,
          threadId: tid,
        }),
      );
    }
    return attachments().map((attachment) => {
      const item = buildMediaPreviewItemFromAttachment(attachment, {
        registry: props.registry,
        environmentId: envId,
        threadId: tid,
      });
      const pendingSource =
        key !== null
          ? getComposerSnapshot(props.registry, key).pendingUploadSources.get(attachment.id)
          : undefined;
      if (!item.dataBase64 && pendingSource?.dataBase64) {
        const mime = attachment.mimeType.trim() || "application/octet-stream";
        item.dataBase64 = pendingSource.dataBase64;
        if (!item.src) {
          item.src = `data:${mime};base64,${pendingSource.dataBase64}`;
          item.downloadUrl = item.src;
        }
      }
      return item;
    });
  });

  const activeImagePreview = computed<{ contextKey: string; index: number } | null>(() => {
    const state = imagePreviewState();
    const key = activeContextKey();
    if (state === null || key === null || state.contextKey !== key) return null;
    const count = previewItems().length;
    if (count === 0) return null;
    return { contextKey: key, index: Math.max(0, Math.min(count - 1, state.index)) };
  });

  const openImagePreview = (attachmentId: string) => {
    const key = currentComposerKey();
    if (key === null) return;
    const idx = untracked(() => attachments()).findIndex((entry) => entry.id === attachmentId);
    if (idx < 0) return;
    imagePreviewState.set({ contextKey: key, source: "composer", index: idx });
  };

  const openQueuedImagePreview = (runId: string, attachmentId: string) => {
    const key = currentComposerKey();
    if (key === null) return;
    const entry = untracked(() => queuedEntries()).find(
      (candidate) => candidate.run.id === runId,
    );
    if (entry === undefined) return;
    const idx = entry.attachments.findIndex((item) => item.id === attachmentId);
    if (idx < 0) return;
    imagePreviewState.set({ contextKey: key, source: "queued", runId, index: idx });
  };

  const restorePreviewFocus = (originKey: string) => {
    if (currentComposerKey() !== originKey) return;
    const snapshot = getComposerSnapshot(props.registry, originKey);
    snapshot.focused = true;
    queueMicrotask(() => {
      if (currentComposerKey() !== originKey) return;
      composerInput?.focus();
    });
  };

  const clearResolvedUploadErrors = (originKey: string) => {
    const snapshot = getComposerSnapshot(props.registry, originKey);
    if (failedUploadBanner(snapshot.attachments, snapshot.attachmentStatuses) !== null) {
      return;
    }
    if (
      snapshot.lastUploadErrorMessage !== null &&
      snapshot.attachError === snapshot.lastUploadErrorMessage
    ) {
      setSnapshotAttachError(originKey, null);
    }
    snapshot.lastUploadErrorMessage = null;
    if (
      snapshot.lastSendBlockError !== null &&
      currentComposerKey() === originKey &&
      untracked(() => error()) === snapshot.lastSendBlockError
    ) {
      error.set(null);
    }
    snapshot.lastSendBlockError = null;
    if (
      snapshot.stashNotice?.tone === "error" &&
      snapshot.stashNotice.title ===
        "Retry or remove failed uploads before stashing this prompt."
    ) {
      setSnapshotStashNotice(originKey, null);
    }
  };

  const uploadPendingAttachment = async (
    originKey: string,
    envId: EnvironmentId | null,
    localId: string,
  ) => {
    const snapshot = getComposerSnapshot(props.registry, originKey);
    const source = snapshot.pendingUploadSources.get(localId);
    if (source === undefined) {
      const reason = `File data for this attachment is unavailable. Remove and attach it again.`;
      setAttachmentStatusFor(originKey, localId, { status: "failed", reason });
      snapshot.lastUploadErrorMessage = reason;
      setSnapshotAttachError(originKey, reason);
      return;
    }

    const generation = snapshot.attachmentGeneration;
    if (envId === null) {
      const reason = `Failed to upload '${source.name}': no environment is connected.`;
      setAttachmentStatusFor(originKey, localId, { status: "failed", reason });
      snapshot.lastUploadErrorMessage = reason;
      setSnapshotAttachError(originKey, reason);
      return;
    }

    setAttachmentStatusFor(originKey, localId, { status: "uploading" });
    try {
      let dataBase64 = source.dataBase64;
      if (dataBase64 === undefined) {
        if (source.file === undefined) {
          throw new Error("The selected file is unavailable.");
        }
        const dataUrl = await readFileAsDataUrl(
          webHost,
          source.file,
          `Could not read '${source.name}'.`,
        );
        const parsed = parseDataUrlBase64(dataUrl, source.mimeType);
        if ("error" in parsed) {
          throw new Error(parsed.error);
        }
        if (parsed.sizeBytes > MAX_ATTACHMENT_BYTES) {
          throw new Error(
            `'${source.name}' exceeds the ${formatBytes(MAX_ATTACHMENT_BYTES)} upload limit.`,
          );
        }
        dataBase64 = parsed.dataBase64;
      }

      if (
        generation !== snapshot.attachmentGeneration ||
        !snapshot.attachments.some((entry) => entry.id === localId)
      ) {
        return;
      }

      const stored = stripInlineBinary(
        await props.registry.uploadAttachment(envId, {
          name: source.name,
          mimeType: source.mimeType,
          dataBase64,
        }),
      );

      if (
        generation !== snapshot.attachmentGeneration ||
        !snapshot.attachments.some((entry) => entry.id === localId)
      ) {
        return;
      }

      const normalizedStored: ChatAttachment = {
        ...stored,
        name: sanitizeAttachmentName(stored.name || source.name, source.name),
        mimeType: stored.mimeType || source.mimeType,
        sizeBytes: stored.sizeBytes ?? source.sizeBytes,
      };
      snapshot.pendingUploadSources.delete(localId);
      setSnapshotAttachments(
        originKey,
        snapshot.attachments.map((entry) => (entry.id === localId ? normalizedStored : entry)),
      );
      replaceAttachmentStatusFor(originKey, localId, normalizedStored.id, {
        status: "ready",
        source: "uploaded",
      });
      clearResolvedUploadErrors(originKey);
    } catch (uploadError) {
      if (
        generation !== snapshot.attachmentGeneration ||
        !snapshot.attachments.some((entry) => entry.id === localId)
      ) {
        return;
      }
      const reason = describeUploadFailure(uploadError, source.name);
      setAttachmentStatusFor(originKey, localId, { status: "failed", reason });
      snapshot.lastUploadErrorMessage = reason;
      setSnapshotAttachError(originKey, reason);
    }
  };

  const retryAttachmentUpload = (id: string) => {
    const originKey = currentComposerKey();
    const envId = props.registry.activeEnvironmentId();
    if (originKey === null) return;
    void uploadPendingAttachment(originKey, envId, id);
  };

  const stageDocumentAttachment = (
    originKey: string,
    envId: EnvironmentId | null,
    input: {
      file?: WebFileLike;
      dataBase64?: string;
      name: string;
      mimeType: string;
      sizeBytes?: number;
    },
  ) => {
    const snapshot = getComposerSnapshot(props.registry, originKey);
    const localId = crypto.randomUUID();
    const safeName = sanitizeAttachmentName(input.name);
    const placeholder: ChatAttachment = {
      id: localId,
      name: safeName,
      mimeType: input.mimeType,
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    };
    snapshot.pendingUploadSources.set(localId, {
      ...(input.file !== undefined ? { file: input.file } : {}),
      ...(input.dataBase64 !== undefined ? { dataBase64: input.dataBase64 } : {}),
      name: safeName,
      mimeType: input.mimeType,
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    });
    setSnapshotAttachments(originKey, [...snapshot.attachments, placeholder]);
    setAttachmentStatusFor(originKey, localId, { status: "uploading" });
    void uploadPendingAttachment(originKey, envId, localId);
  };

  const stageImageAttachment = (
    originKey: string,
    envId: EnvironmentId | null,
    attachment: ChatAttachment,
  ) => {
    const snapshot = getComposerSnapshot(props.registry, originKey);
    if (
      envId === null ||
      attachment.dataBase64 === undefined ||
      attachment.dataBase64.trim() === ""
    ) {
      setSnapshotAttachments(originKey, [...snapshot.attachments, attachment]);
      setAttachmentStatusFor(originKey, attachment.id, {
        status: "ready",
        source: "inline-image",
      });
      return;
    }
    const safeName = sanitizeAttachmentName(attachment.name, "image.png");
    const staged: ChatAttachment = {
      ...attachment,
      name: safeName,
    };
    snapshot.pendingUploadSources.set(staged.id, {
      dataBase64: staged.dataBase64,
      name: safeName,
      mimeType: staged.mimeType,
      ...(staged.sizeBytes !== undefined ? { sizeBytes: staged.sizeBytes } : {}),
    });
    setSnapshotAttachments(originKey, [...snapshot.attachments, staged]);
    setAttachmentStatusFor(originKey, staged.id, { status: "uploading" });
    void uploadPendingAttachment(originKey, envId, staged.id);
  };

  const addImageAttachment = () => {
    const originKey = currentComposerKey();
    const envId = props.registry.activeEnvironmentId();
    if (originKey === null) return;
    const parsed = parseImageAttachmentInput(attachImageData(), attachImageName());
    if ("error" in parsed) {
      setSnapshotAttachError(originKey, parsed.error);
      return;
    }
    setSnapshotAttachError(originKey, null);
    attachImageData.set("");
    attachImageName.set("");
    if (!parsed.isNativeRaster) {
      stageDocumentAttachment(originKey, envId, {
        name: parsed.attachment.name,
        mimeType: parsed.attachment.mimeType,
        dataBase64: parsed.attachment.dataBase64,
        sizeBytes: parsed.attachment.sizeBytes,
      });
      return;
    }
    stageImageAttachment(originKey, envId, parsed.attachment);
  };

  const addImageFiles = (
    originKey: string,
    envId: EnvironmentId | null,
    files: readonly WebFileLike[],
  ) =>
    trackImages(originKey, async () => {
      if (files.length === 0) return;
      const snapshot = getComposerSnapshot(props.registry, originKey);
      const generation = snapshot.attachmentGeneration;
      const accepted: ChatAttachment[] = [];
      const errors: string[] = [];
      for (const file of files) {
        const safeName = sanitizeAttachmentName(file.name, "image.png");
        try {
          const dataUrl = await readFileAsDataUrl(
            webHost,
            file,
            "The image could not be read.",
          );
          const parsed = parseImageAttachmentInput(dataUrl, safeName);
          if ("error" in parsed) {
            errors.push(`'${safeName}' could not be read as an image.`);
            continue;
          }
          const attachment = parsed.attachment;
          if (!isSupportedRasterImageMimeType(attachment.mimeType)) {
            const guessed = guessMimeTypeForName(safeName);
            if (!isSupportedRasterImageMimeType(guessed)) {
              errors.push(
                `'${safeName}' is not a supported image type. Attach GIF, JPEG, PNG, or WebP images.`,
              );
              continue;
            }
            attachment.mimeType = guessed;
          }
          if (
            typeof file.size === "number" &&
            Number.isFinite(file.size) &&
            file.size >= 0
          ) {
            attachment.sizeBytes = file.size;
          }
          if ((attachment.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES) {
            errors.push(
              `'${safeName}' exceeds the ${formatBytes(MAX_ATTACHMENT_BYTES)} upload limit.`,
            );
            continue;
          }
          if (generation !== snapshot.attachmentGeneration) return;
          accepted.push(attachment);
        } catch {
          errors.push(`Could not read '${safeName}'.`);
        }
      }
      if (generation !== snapshot.attachmentGeneration) return;
      for (const attachment of accepted) {
        stageImageAttachment(originKey, envId, attachment);
      }
      const summary = formatAttachmentRejectionSummary(errors);
      if (summary !== null) {
        setSnapshotAttachError(originKey, summary);
      } else if (accepted.length > 0 && snapshot.lastUploadErrorMessage === null) {
        setSnapshotAttachError(originKey, null);
      }
    });

  const addPickedFiles = async (
    originKey: string,
    envId: EnvironmentId | null,
    files: readonly WebFileLike[],
    extraErrors: readonly string[] = [],
  ) => {
    if (files.length === 0 && extraErrors.length === 0) return;
    const snapshot = getComposerSnapshot(props.registry, originKey);
    let reservedCount = snapshot.attachments.length;
    const images: WebFileLike[] = [];
    const errors: string[] = [...extraErrors];
    let stagedDocuments = 0;

    for (const file of files) {
      const kind = classifyAttachmentFile(file);
      const invalid = validatePickedFile(file, kind, reservedCount);
      if (invalid !== null) {
        errors.push(invalid.error);
        continue;
      }
      reservedCount += 1;
      if (kind === "image") {
        images.push(file);
        continue;
      }
      const safeName = sanitizeAttachmentName(file.name);
      const mimeType = resolveFileAttachmentMimeType(file);
      const sizeBytes =
        typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0
          ? file.size
          : undefined;
      stagedDocuments += 1;
      stageDocumentAttachment(originKey, envId, {
        file,
        name: safeName,
        mimeType,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      });
    }

    const rejectionSummary = formatAttachmentRejectionSummary(errors);
    if (rejectionSummary !== null) {
      setSnapshotAttachError(originKey, rejectionSummary);
    } else if (stagedDocuments > 0 || images.length > 0) {
      setSnapshotAttachError(originKey, null);
    }

    if (images.length > 0) {
      await addImageFiles(originKey, envId, images);
      if (rejectionSummary !== null) {
        setSnapshotAttachError(originKey, rejectionSummary);
      }
    }
  };

  const readDesktopFileUris = async (
    uris: readonly string[],
  ): Promise<{ files: WebFileLike[]; errors: string[] }> => {
    try {
      const fsPromises = await import("fs/promises");
      return await readLocalFileUris(uris, (path) => fsPromises.readFile(path));
    } catch {
      return {
        files: [],
        errors: uris.map((uri) => {
          const decoded = decodeFileUriToPath(uri);
          const name = sanitizeAttachmentName(decoded !== null ? basenameOf(decoded) : uri);
          return `Could not read '${name}' from its local path in this runtime.`;
        }),
      };
    }
  };

  const handleNormalizedAttachmentEvent = async (
    originKey: string,
    envId: EnvironmentId | null,
    normalized: NormalizedAttachmentEvent,
  ) => {
    let files = normalized.files;
    const errors = [...normalized.errors];
    if (normalized.uris.length > 0) {
      const uriResult = await readDesktopFileUris(normalized.uris);
      files = files.length === 0 ? uriResult.files : [...files, ...uriResult.files];
      errors.push(...uriResult.errors);
    }
    if (files.length === 0) {
      const rejectionSummary = formatAttachmentRejectionSummary(errors);
      if (rejectionSummary !== null) setSnapshotAttachError(originKey, rejectionSummary);
      return;
    }
    await addPickedFiles(originKey, envId, files, errors);
  };

  const openFilePicker = (options: {
    accept?: string;
    tab: "file" | "image";
    fallbackMessage: string;
    onSelect: (originKey: string, envId: EnvironmentId | null, files: WebFileLike[]) => void;
  }) => {
    const originKey = currentComposerKey();
    const envId = props.registry.activeEnvironmentId();
    if (originKey === null) return;
    const snapshot = getComposerSnapshot(props.registry, originKey);
    const generation = snapshot.attachmentGeneration;
    const openFallback = () => {
      if (currentComposerKey() === originKey) {
        attachPanelOpen.set(true);
        attachTab.set(options.tab);
      }
      snapshot.attachPanelOpen = true;
      snapshot.attachTab = options.tab;
      setSnapshotAttachError(originKey, options.fallbackMessage);
    };
    const doc = webHost.document;
    if (doc === undefined || typeof doc.createElement !== "function") {
      void Picker.pickFiles({
        multiple: true,
        maxSize: MAX_ATTACHMENT_BYTES,
        ...(options.tab === "image" ? {
          filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"] }],
        } : {}),
      }).then((picked) => {
        if (generation !== snapshot.attachmentGeneration || picked.length === 0) return;
        options.onSelect(
          originKey,
          envId,
          picked.map((item) => item.file ?? item),
        );
      }).catch(() => {
        if (generation === snapshot.attachmentGeneration) openFallback();
      });
      return;
    }
    const created = doc.createElement("input");
    if (created === null || created === undefined) {
      openFallback();
      return;
    }
    const input = created as WebFileInputLike;
    filePickerInput?.remove?.();
    filePickerInput = input;
    input.type = "file";
    input.accept = options.accept ?? "";
    input.multiple = true;
    if (input.style !== undefined) {
      input.style.display = "none";
      input.style.position = "fixed";
    }
    input.onchange = () => {
      const selected: WebFileLike[] = [];
      const selectedFiles = input.files;
      if (selectedFiles !== null && selectedFiles !== undefined) {
        for (let index = 0; index < selectedFiles.length; index += 1) {
          const file = selectedFiles[index];
          if (file !== null && file !== undefined) {
            selected.push(file);
          }
        }
      }
      input.remove?.();
      if (filePickerInput === input) filePickerInput = null;
      if (generation !== snapshot.attachmentGeneration || selected.length === 0) return;
      options.onSelect(originKey, envId, selected);
    };
    const body = doc.body;
    if (body !== null && body !== undefined && typeof body.appendChild === "function") {
      body.appendChild(input);
    }
    if (typeof input.click !== "function") {
      input.remove?.();
      if (filePickerInput === input) filePickerInput = null;
      openFallback();
      return;
    }
    input.click();
  };

  const pickFiles = () => {
    openFilePicker({
      tab: "file",
      fallbackMessage: PICKER_UNAVAILABLE_FILES_MESSAGE,
      onSelect: (originKey, envId, selected) => {
        void addPickedFiles(originKey, envId, selected);
      },
    });
  };

  const pickImageFiles = () => {
    openFilePicker({
      accept: "image/png,image/jpeg,image/gif,image/webp",
      tab: "image",
      fallbackMessage: PICKER_UNAVAILABLE_IMAGES_MESSAGE,
      onSelect: (originKey, envId, selected) => {
        const snapshot = getComposerSnapshot(props.registry, originKey);
        const images: WebFileLike[] = [];
        const errors: string[] = [];
        let reservedCount = snapshot.attachments.length;
        for (const file of selected) {
          const kind = classifyAttachmentFile(file);
          if (kind !== "image") {
            const name = sanitizeAttachmentName(file.name);
            errors.push(
              `'${name}' is not a supported image type. Use Choose files for documents or attach GIF, JPEG, PNG, or WebP images.`,
            );
            continue;
          }
          const invalid = validatePickedFile(file, kind, reservedCount);
          if (invalid !== null) {
            errors.push(invalid.error);
            continue;
          }
          reservedCount += 1;
          images.push(file);
        }
        const summary = formatAttachmentRejectionSummary(errors);
        if (images.length === 0) {
          if (summary !== null) setSnapshotAttachError(originKey, summary);
          return;
        }
        void addImageFiles(originKey, envId, images).then(() => {
          if (summary !== null) setSnapshotAttachError(originKey, summary);
        });
      },
    });
  };

  cleanup(() => {
    filePickerInput?.remove?.();
    filePickerInput = null;
  });

  const removeAttachment = (id: string) => {
    const originKey = currentComposerKey();
    if (originKey === null) return;
    const snapshot = getComposerSnapshot(props.registry, originKey);
    snapshot.pendingUploadSources.delete(id);
    removeAttachmentStatusFor(originKey, id);
    setSnapshotAttachments(
      originKey,
      snapshot.attachments.filter((entry) => entry.id !== id),
    );
    clearResolvedUploadErrors(originKey);
    if (
      attachmentSendBlockReason(snapshot.attachments, snapshot.attachmentStatuses) === null
    ) {
      if (
        snapshot.lastSendBlockError !== null &&
        untracked(() => error()) === snapshot.lastSendBlockError
      ) {
        error.set(null);
      }
      snapshot.lastSendBlockError = null;
    }
  };

  const clearComposer = (clearAttachments: boolean, target?: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    contextKey: string;
    clearDraftText: boolean;
    consumedQuote: ChatComposerProps["pendingQuote"];
    consumedTerminalContextIds?: readonly string[];
  }) => {
    const environmentId = target?.environmentId ?? props.registry.activeEnvironmentId();
    const threadId = target?.threadId ?? targetThreadId();
    const contextKey =
      target?.contextKey ??
      (environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null);
    const shouldClearDraftText = target?.clearDraftText ?? true;
    const isCurrent = contextKey !== null && currentComposerKey() === contextKey;
    const snapshot =
      contextKey !== null ? getComposerSnapshot(props.registry, contextKey) : null;

    if (clearAttachments && snapshot !== null && contextKey !== null) {
      snapshot.attachmentGeneration += 1;
      snapshot.pendingImages = 0;
      snapshot.pendingUploadSources.clear();
      snapshot.attachments = [];
      snapshot.attachmentStatuses = {};
      snapshot.lastUploadErrorMessage = null;
      snapshot.lastSendBlockError = null;
      snapshot.attachPanelOpen = false;
    }

    if (isCurrent) {
      if (shouldClearDraftText) {
        activeRowSetDraft?.("");
        draft.set("");
        composerSelection.set({ start: 0, end: 0 });
        dismissedCompletionKey.set(null);
        resetHistoryNavigation();
        if (contextKey !== null) {
          persistComposerSelection(props.registry, contextKey, { start: 0, end: 0 });
        }
      }
      if (clearAttachments) {
        pendingImages.set(0);
        attachments.set([]);
        attachmentStatuses.set({});
        attachPanelOpen.set(false);
        if (contextKey !== null) {
          getComposerSnapshot(props.registry, contextKey).attachPanelOpen = false;
        }
      }
      composerInput?.commitComposition();

    } else if (contextKey !== null && shouldClearDraftText) {
      const snapshot = getComposerSnapshot(props.registry, contextKey);
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
      persistComposerSelection(props.registry, contextKey, { start: 0, end: 0 });
    }

    const consumed = target?.consumedQuote;
    if (consumed?.onConsumed) consumed.onConsumed();
    else if (isCurrent && consumed && props.pendingQuote === consumed) props.onClearQuote?.();
    if (
      isCurrent &&
      target?.consumedTerminalContextIds &&
      target.consumedTerminalContextIds.length > 0
    ) {
      props.onClearTerminalContexts?.(target.consumedTerminalContextIds);
    }
    if (isCurrent && shouldClearDraftText) {
      inlineCitationEditor.set(null);
    }

    if (shouldClearDraftText && environmentId !== null && threadId !== null) {
      void props.registry.clearDraft(environmentId, threadId).catch(() => undefined);
    }
  };

  const updateThread = async (patch: {
    modelSelection?: ModelSelection;
    runtimeMode?: RuntimeMode;
  }) => {
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const connection = props.registry.getConnection(environmentId);
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadUpdate",
        threadId: thread.id,
        ...patch,
      });
      if (patch.modelSelection && thread.projectId !== null && connection === props.registry.getConnection(environmentId)) {
        void props.registry.recordModelUsage(environmentId, thread.projectId, patch.modelSelection)
          .catch(() => undefined);
      }
    } catch (updateError) {
      if (environmentId === props.registry.activeEnvironmentId() && activeThread()?.id === thread.id) {
        error.set(describeError(updateError));
      }
    }
  };

  const changeModel = (instanceId: ProviderInstanceId, modelId: string) => {
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (thread === null || environmentId === null) return;
    const selection = selectionForModelSwitch(
      instanceId, modelId, findModelInfo(store(), instanceId, modelId), thread.modelSelection,
      props.registry.getModelPreference(environmentId, instanceId, modelId),
    );
    void updateThread({ modelSelection: selection });
  };

  const changeThinking = (value: string | null) => {
    if (value === null) return;
    const thread = activeThread();
    const state = effortState();
    if (thread === null || state === null) return;
    void updateThread({
      modelSelection: withModelOption(thread.modelSelection, state.optionId, value),
    });
  };

  const changeModelOption = (optionId: string, value: unknown) => {
    if (typeof value !== "string" && typeof value !== "boolean") return;
    const thread = activeThread();
    if (thread === null) return;
    const nextOptions = (thread.modelSelection.options ?? []).filter(
      (entry) => entry.id !== optionId,
    );
    nextOptions.push({ id: optionId, value });
    const nextSelection: ModelSelection = {
      ...thread.modelSelection,
      options: nextOptions,
    };
    void updateThread({ modelSelection: nextSelection });
  };

  const changeRuntimeMode = (value: string | null) => {
    if (value === null) return;
    const mode = RUNTIME_MODES.find((entry) => entry === value);
    if (mode === undefined) return;
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId !== null) {
      void props.registry.setPreferredRuntimeMode(environmentId, mode).catch(() => undefined);
    }
    void updateThread({ runtimeMode: mode });
  };

  const runAction = async (kind: "send" | "steer" | "queue") => {
    if (busyAction() !== null) return;
    const text = draft().trim();
    if (pendingImages() > 0) return;
    const currentAttachments = attachments();
    const currentTerminalContexts = (props.pendingTerminalContexts ?? []).slice();
    const consumedTerminalContextIds = currentTerminalContexts.map((chip) => chip.id);
    const docHasContent = hasComposerDocContent(deserializeDraftToComposerDoc(text));
    if (kind === "steer" && !docHasContent && currentTerminalContexts.length === 0) return;
    if (
      kind !== "steer" &&
      !docHasContent &&
      currentAttachments.length === 0 &&
      currentTerminalContexts.length === 0
    ) {
      return;
    }

    const sideChatCommand =
      currentAttachments.length === 0 ? parseSideChatCommand(text) : null;
    if (sideChatCommand !== null) {
      const environmentId = props.registry.activeEnvironmentId();
      const thread = activeThread();
      if (environmentId === null || thread === null) return;
      if (props.sideChatDisabledReason !== undefined && props.sideChatDisabledReason !== null) {
        error.set(props.sideChatDisabledReason);
        return;
      }
      if (props.onSideChat !== undefined) {
        const originKey = composerContextKey(environmentId, thread.id);
        const originDraftRaw = draft();
        const pendingQuote = props.pendingQuote ?? null;
        const quotePrefix =
          pendingQuote !== null && pendingQuote.text.trim() !== ""
            ? formatQuotedPrefix(pendingQuote.text)
            : "";
        const sidePrompt = formatTerminalContextsForPrompt(
          currentTerminalContexts,
          `${quotePrefix}${sideChatCommand.prompt}`.trim(),
        );
        const sideCitations = extractComposerDocCitations(
          deserializeDraftToComposerDoc(sidePrompt),
        );
        error.set(null);
        setContextBusy(originKey, "send");
        try {
          const started = await props.onSideChat({
            prompt: sidePrompt,
            ...(sideCitations.length > 0 ? { citations: sideCitations } : {}),
          });
          if (started) {
            const draftUnchanged =
              (currentComposerKey() === originKey
                ? draft()
                : props.registry.getDraft(environmentId, thread.id)) === originDraftRaw;
            clearComposer(true, {
              environmentId,
              threadId: thread.id,
              contextKey: originKey,
              clearDraftText: draftUnchanged,
              consumedQuote: pendingQuote,
              consumedTerminalContextIds,
            });
          }
        } catch (actionError) {
          if (currentComposerKey() === originKey) {
            error.set(describeError(actionError));
          }
        } finally {
          setContextBusy(originKey, null);
        }
        return;
      }
    }

    const lengthCheck = promptLengthValidation();
    if (lengthCheck.level === "error" && lengthCheck.message !== null) {
      error.set(lengthCheck.message);
      return;
    }

    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    props.onUserInputActivity?.(environmentId, thread.id);
    const originKey = composerContextKey(environmentId, thread.id);
    const originSnapshot = getComposerSnapshot(props.registry, originKey);

    if (kind === "steer" && currentAttachments.length > 0) {
      originSnapshot.lastSendBlockError =
        "Steering only sends text. Queue the message to include attachments.";
      error.set(originSnapshot.lastSendBlockError);
      return;
    }
    if (currentAttachments.length > 0) {
      const blockReason = attachmentSendBlockReason(
        currentAttachments,
        attachmentStatuses(),
      );
      if (blockReason !== null) {
        originSnapshot.lastSendBlockError = blockReason;
        error.set(blockReason);
        return;
      }
    }
    originSnapshot.lastSendBlockError = null;
    const originDraftRaw = draft();
    const pendingQuote = props.pendingQuote ?? null;
    const quotePrefix =
      pendingQuote !== null && pendingQuote.text.trim() !== ""
        ? formatQuotedPrefix(pendingQuote.text)
        : "";
    const outgoingText = formatTerminalContextsForPrompt(
      currentTerminalContexts,
      `${quotePrefix}${serializeComposerDocToWireText(deserializeDraftToComposerDoc(text))}`,
    );
    const pendingWorktree =
      kind !== "steer" &&
      canSwitchThreadWorkspaceMode({
        thread,
        detail: detail(),
        activeThreadId: thread.id,
      }) &&
      thread.workspace?.mode !== "worktree"
        ? getPendingWorktree(environmentId, thread.id)
        : null;
    error.set(null);
    setContextBusy(originKey, kind);
    try {
      if (pendingWorktree !== null) {
        setPreparingWorktree(originKey, true);
        const nextThreadId = crypto.randomUUID();
        const modelSelection =
          thread.modelSelection ??
          (thread.projectId !== null
            ? props.registry.getPreferredModelForProject(environmentId, thread.projectId)
            : null) ??
          resolvePiModelSelection(store());
        await dispatchChecked(
          props.registry,
          environmentId,
          buildDeferredWorktreeThreadCreateCommand({
            thread,
            threadId: nextThreadId,
            modelSelection,
            pending: pendingWorktree,
          }),
        );
        clearPendingWorktree(environmentId, thread.id);
        const targetThreadId = nextThreadId;
        const targetContextKey = composerContextKey(environmentId, targetThreadId);
        try {
          await dispatchChecked(props.registry, environmentId, {
            type: "runSendMessage",
            threadId: targetThreadId,
            runId: crypto.randomUUID(),
            text: outgoingText,
            createdBy: "user",
            creationSource: "client",
            queueIfRunning: kind === "queue",
            ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
          });
        } catch (sendError) {
          const currentDraft =
            currentComposerKey() === originKey
              ? draft()
              : props.registry.getDraft(environmentId, thread.id);
          const fallbackDraft = currentDraft !== "" ? currentDraft : originDraftRaw;
          if (fallbackDraft !== "") {
            void props.registry
              .setDraft(environmentId, targetThreadId, fallbackDraft)
              .catch(() => undefined);
          }
          const targetSnapshot = getComposerSnapshot(props.registry, targetContextKey);
          if (currentAttachments.length > 0) {
            targetSnapshot.attachments = currentAttachments.slice();
            targetSnapshot.attachmentStatuses = { ...attachmentStatuses() };
          }
          const sendErrorMessage = describeError(sendError);
          targetSnapshot.lastSendBlockError = sendErrorMessage;
          const stayedOnOrigin = currentComposerKey() === originKey;
          clearComposer(true, {
            environmentId,
            threadId: thread.id,
            contextKey: originKey,
            clearDraftText: true,
            consumedQuote: null,
          });
          if (stayedOnOrigin) {
            props.registry.selectEnvironmentProjectThread(
              environmentId,
              thread.projectId,
              targetThreadId,
            );
          }
          void props.registry
            .deleteThread(environmentId, thread.id, { onlyIfUnused: true })
            .catch(() => undefined);
          if (stayedOnOrigin || currentComposerKey() === targetContextKey) {
            error.set(sendErrorMessage);
          }
          return;
        }
        recordSentHistoryForContext(targetContextKey, text);
        const latestDraft =
          currentComposerKey() === originKey
            ? draft()
            : props.registry.getDraft(environmentId, thread.id);
        const draftUnchanged = latestDraft === originDraftRaw;
        if (!draftUnchanged && latestDraft !== "") {
          void props.registry
            .setDraft(environmentId, targetThreadId, latestDraft)
            .catch(() => undefined);
        }
        const stayedOnOrigin = currentComposerKey() === originKey;
        clearComposer(true, {
          environmentId,
          threadId: thread.id,
          contextKey: originKey,
          clearDraftText: true,
          consumedQuote: pendingQuote,
          consumedTerminalContextIds,
        });
        if (stayedOnOrigin) {
          props.registry.selectEnvironmentProjectThread(
            environmentId,
            thread.projectId,
            targetThreadId,
          );
        }
        void props.registry
          .deleteThread(environmentId, thread.id, { onlyIfUnused: true })
          .catch(() => undefined);
        return;
      }
      if (kind === "send") {
        const runId = crypto.randomUUID();
        const isSlashSystemCommand =
          currentAttachments.length === 0 &&
          /^\/(?:goal|compact)(?:\s|$)/i.test(outgoingText.trimStart());
        const envStore = store();
        const insertedOptimistic = !isSlashSystemCommand && envStore !== null
          ? envStore.addOptimisticUserMessage(thread.id, runId, outgoingText, currentAttachments) !== null
          : false;
        const savedAttachmentStatuses = { ...attachmentStatuses() };
        recordSentHistoryForContext(originKey, text);
        clearComposer(true, {
          environmentId,
          threadId: thread.id,
          contextKey: originKey,
          clearDraftText: true,
          consumedQuote: pendingQuote,
          consumedTerminalContextIds,
        });
        try {
          await dispatchChecked(props.registry, environmentId, {
            type: "runSendMessage",
            threadId: thread.id,
            runId,
            text: outgoingText,
            createdBy: "user",
            creationSource: "client",
            queueIfRunning: false,
            ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
          });
        } catch (sendError) {
          if (insertedOptimistic) {
            envStore?.removeOptimisticUserMessage(thread.id, runId);
          }
          const currentDraftNow =
            currentComposerKey() === originKey
              ? draft()
              : props.registry.getDraft(environmentId, thread.id);
          if (currentDraftNow === "" && originDraftRaw !== "") {
            if (currentComposerKey() === originKey) {
              activeRowSetDraft?.(originDraftRaw);
              draft.set(originDraftRaw);
            } else {
              void props.registry
                .setDraft(environmentId, thread.id, originDraftRaw)
                .catch(() => undefined);
            }
          }
          if (currentAttachments.length > 0) {
            const snap = getComposerSnapshot(props.registry, originKey);
            if (snap.attachments.length === 0) {
              snap.attachments = currentAttachments.slice();
              snap.attachmentStatuses = savedAttachmentStatuses;
              if (currentComposerKey() === originKey) {
                attachments.set(currentAttachments.slice());
                attachmentStatuses.set(savedAttachmentStatuses);
              }
            }
          }
          throw sendError;
        }
      } else if (kind === "steer") {
        const targetRunId =
          thread.activeRunId ??
          detail()?.runs.find((run) => run.status === "running")?.id ??
          null;
        if (targetRunId === null) {
          throw new Error("There is no active run to steer.");
        }
        await dispatchChecked(props.registry, environmentId, {
          type: "runSteer",
          threadId: thread.id,
          targetRunId,
          text: outgoingText,
          createdBy: "user",
          creationSource: "client",
        });
        recordSentHistoryForContext(originKey, text);
        const draftUnchanged =
          (currentComposerKey() === originKey
            ? draft()
            : props.registry.getDraft(environmentId, thread.id)) === originDraftRaw;
        clearComposer(false, {
          environmentId,
          threadId: thread.id,
          contextKey: originKey,
          clearDraftText: draftUnchanged,
          consumedQuote: pendingQuote,
          consumedTerminalContextIds,
        });
      } else {
        await dispatchChecked(props.registry, environmentId, {
          type: "runSendMessage",
          threadId: thread.id,
          runId: crypto.randomUUID(),
          text: outgoingText,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: true,
          ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
        });
        recordSentHistoryForContext(originKey, text);
        const draftUnchanged =
          (currentComposerKey() === originKey
            ? draft()
            : props.registry.getDraft(environmentId, thread.id)) === originDraftRaw;
        clearComposer(true, {
          environmentId,
          threadId: thread.id,
          contextKey: originKey,
          clearDraftText: draftUnchanged,
          consumedQuote: pendingQuote,
          consumedTerminalContextIds,
        });
      }
    } catch (actionError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(actionError));
      }
    } finally {
      setPreparingWorktree(originKey, false);
      setContextBusy(originKey, null);
    }
  };

  const cancelQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runCancelQueued",
        threadId: thread.id,
        runId,
      });
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(props.registry, originKey).undoOffer?.runId === runId) {
        setQueueUndoOffer(originKey, null);
      }
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedOriginalText.set("");
        editingQueuedText.set("");
        queuedEditIme.reset();
        restorePreviewFocus(originKey);
      }
    } catch (cancelError) {
      setQueueError(originKey, describeError(cancelError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const resumeQueuedRuns = async () => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, "__resume__");
    try {
      const receipt = await props.registry.resumeQueue(environmentId, thread.id);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected resuming the queue.");
      }
    } catch (resumeError) {
      setQueueError(originKey, describeError(resumeError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === "__resume__") {
        setQueueBusy(originKey, null);
      }
    }
  };

  const startQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await props.registry.startQueuedRun(
        environmentId,
        thread.id,
        runId,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected starting the queued message.");
      }
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(props.registry, originKey).undoOffer?.runId === runId) {
        setQueueUndoOffer(originKey, null);
      }
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedOriginalText.set("");
        editingQueuedText.set("");
        queuedEditIme.reset();
        restorePreviewFocus(originKey);
      }
    } catch (startError) {
      setQueueError(originKey, describeError(startError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const isResultRecoveryRunId = (runId: string) =>
    untracked(() => queuedEntries()).some(
      (entry) => entry.run.id === runId && entry.resultRecovery,
    );

  const steerQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    if (isResultRecoveryRunId(runId)) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await props.registry.promoteQueuedRunToSteer(
        environmentId,
        thread.id,
        runId,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected promoting the queued message.");
      }
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(props.registry, originKey).undoOffer?.runId === runId) {
        setQueueUndoOffer(originKey, null);
      }
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedOriginalText.set("");
        editingQueuedText.set("");
        queuedEditIme.reset();
        restorePreviewFocus(originKey);
      }
    } catch (steerError) {
      setQueueError(originKey, describeError(steerError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const startEditQueuedRun = (runId: string, rawText: string) => {
    if (busyQueuedRunId() !== null) return;
    if (
      isAutomaticRunId(runId) ||
      isResultRecoveryRunId(runId) ||
      !untracked(() => queuedEntries()).some((entry) => entry.run.id === runId)
    ) {
      return;
    }
    const originKey = currentComposerKey();
    if (originKey === null) return;
    setQueueError(originKey, null);
    queuedEditIme.reset();
    const saved = untracked(() => queueSavedEditDrafts())[runId];
    const originalText = saved?.originalText ?? rawText;
    const initialText = saved?.text ?? rawText;
    const qState = getQueuedContextState(props.registry, originKey);
    qState.editingRunId = runId;
    qState.editingOriginalText = originalText;
    qState.editingText = initialText;
    const entry = untracked(() => queuedEntries()).find((item) => item.run.id === runId);
    const followsThread = entry?.run.followsThreadSelection !== false;
    const currentModel = entry?.run.modelSelection ?? null;
    editingQueuedRunId.set(runId);
    editingQueuedOriginalText.set(originalText);
    editingQueuedText.set(initialText);
    editingQueuedOriginalFollowsThread.set(followsThread);
    editingQueuedOriginalModel.set(currentModel);
    editingQueuedModelSelection.set(followsThread ? null : currentModel);
    if (saved !== undefined) {
      const notice = untracked(() => queueRecoveryNotice());
      if (notice?.runId === runId) {
        setQueueRecoveryNotice(originKey, null);
      }
    }
  };

  const updateEditingQueuedText = (runId: string, value: string) => {
    if (isAutomaticRunId(runId)) return;
    editingQueuedText.set(value);
    const originKey = currentComposerKey();
    if (originKey === null) return;
    const originalText = untracked(() => editingQueuedOriginalText());
    const qState = getQueuedContextState(props.registry, originKey);
    if (qState.editingRunId === runId) {
      qState.editingText = value;
    }
    if (queuedEditIme.isComposing()) return;
    if (queuedEditChanged(originalText, value)) {
      syncSavedQueuedEditDraft(originKey, runId, {
        runId,
        originalText,
        text: value,
        updatedAt: new Date().toISOString(),
      });
    } else {
      syncSavedQueuedEditDraft(originKey, runId, null);
    }
  };

  const cancelEditQueuedRun = () => {
    if (busyQueuedRunId() !== null) return;
    const originKey = currentComposerKey();
    const runId = untracked(() => editingQueuedRunId());
    queuedEditIme.reset();
    editingQueuedRunId.set(null);
    editingQueuedOriginalText.set("");
    editingQueuedText.set("");
    editingQueuedOriginalFollowsThread.set(true);
    editingQueuedOriginalModel.set(null);
    editingQueuedModelSelection.set(null);
    if (originKey !== null) {
      const qState = getQueuedContextState(props.registry, originKey);
      qState.editingRunId = null;
      qState.editingOriginalText = "";
      qState.editingText = "";
      if (runId !== null) syncSavedQueuedEditDraft(originKey, runId, null);
      restorePreviewFocus(originKey);
    }
  };

  const discardSavedQueuedEdit = (runId: string) => {
    const originKey = currentComposerKey();
    if (originKey === null) return;
    syncSavedQueuedEditDraft(originKey, runId, null);
    const notice = untracked(() => queueRecoveryNotice());
    if (notice?.runId === runId) setQueueRecoveryNotice(originKey, null);
    restorePreviewFocus(originKey);
  };

  const appendRecoveredQueuedEdit = () => {
    const originKey = currentComposerKey();
    const notice = untracked(() => queueRecoveryNotice());
    if (originKey === null || notice === null || notice.kind !== "draft-conflict") return;
    const nextDraft = appendRecoveredEditToDraft(untracked(() => draft()), notice.text);
    activeRowSetDraft?.(nextDraft);
    changeDraft(nextDraft);
    setQueueRecoveryNotice(originKey, null);
    focusComposerAtEnd(originKey, nextDraft.length);
  };

  const saveEditQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    if (queuedEditIme.isComposing()) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    const rawEdited = untracked(() => editingQueuedText());
    const trimmed = rawEdited.trim();
    if (trimmed === "") return;

    const lengthCheck = getPromptLengthValidation(trimmed);
    if (lengthCheck.level === "error" && lengthCheck.message !== null) {
      setQueueError(originKey, lengthCheck.message);
      return;
    }

    const previousText = untracked(() => editingQueuedOriginalText());
    const originalFollowsThread = untracked(() => editingQueuedOriginalFollowsThread());
    const originalModel = untracked(() => editingQueuedOriginalModel());
    const nextPinnedModel = untracked(() => editingQueuedModelSelection());
    const textChanged = queuedEditChanged(previousText, trimmed);
    const modelChanged =
      nextPinnedModel !== null &&
      (originalFollowsThread ||
        originalModel?.instanceId !== nextPinnedModel.instanceId ||
        originalModel?.model !== nextPinnedModel.model);
    if (!textChanged && !modelChanged) {
      cancelEditQueuedRun();
      return;
    }

    const qState = getQueuedContextState(props.registry, originKey);
    qState.editingRunId = runId;
    qState.editingOriginalText = previousText;
    qState.editingText = rawEdited;
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await props.registry.editQueuedRun(
        environmentId,
        thread.id,
        runId,
        trimmed,
        undefined,
        modelChanged ? nextPinnedModel! : undefined,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected editing the queued message.");
      }

      setQueueUndoOffer(originKey, {
        id: crypto.randomUUID(),
        runId,
        previousText,
        savedText: trimmed,
        createdAt: new Date().toISOString(),
      });

      const currentLatestText =
        currentComposerKey() === originKey && untracked(() => editingQueuedRunId()) === runId
          ? untracked(() => editingQueuedText())
          : qState.editingText;
      const changedWhileSaving =
        qState.editingRunId === runId && currentLatestText !== rawEdited;

      if (changedWhileSaving) {
        qState.editingOriginalText = trimmed;
        syncSavedQueuedEditDraft(originKey, runId, {
          runId,
          originalText: trimmed,
          text: currentLatestText,
          updatedAt: new Date().toISOString(),
        });
        setQueueRecoveryNotice(originKey, {
          kind: "saved-while-typing",
          tone: "info",
          runId,
          title: "Earlier edit saved",
          description:
            "Your newer changes are still open in the editor. Review and save again.",
        });
        if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
          editingQueuedOriginalText.set(trimmed);
        }
      } else {
        syncSavedQueuedEditDraft(originKey, runId, null);
        qState.editingRunId = null;
        qState.editingOriginalText = "";
        qState.editingText = "";
        if (qState.recoveryNotice?.runId === runId) {
          setQueueRecoveryNotice(originKey, null);
        }
        if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
          editingQueuedRunId.set(null);
          editingQueuedOriginalText.set("");
          editingQueuedText.set("");
          editingQueuedOriginalFollowsThread.set(true);
          editingQueuedOriginalModel.set(null);
          editingQueuedModelSelection.set(null);
          queuedEditIme.reset();
          restorePreviewFocus(originKey);
        }
      }
    } catch (editError) {
      setQueueError(originKey, describeError(editError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const undoQueuedEdit = async () => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    const offer = untracked(() => queueUndoOffer());
    if (offer === null) return;

    if (isAutomaticRunId(offer.runId)) {
      setQueueUndoOffer(originKey, null);
      return;
    }

    if (!untracked(() => queuedEntries()).some((entry) => entry.run.id === offer.runId)) {
      setQueueUndoOffer(originKey, null);
      setQueueRecoveryNotice(originKey, {
        kind: "undo-unavailable",
        tone: "warning",
        runId: offer.runId,
        title: "Could not undo edit",
        description: "That queued message is no longer in the queue.",
      });
      return;
    }

    setQueueError(originKey, null);
    setQueueBusy(originKey, offer.runId);
    try {
      const receipt = await props.registry.editQueuedRun(
        environmentId,
        thread.id,
        offer.runId,
        offer.previousText,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected undoing the queued edit.");
      }
      setQueueUndoOffer(originKey, null);
      if (currentComposerKey() === originKey) {
        restorePreviewFocus(originKey);
      }
    } catch (undoError) {
      setQueueError(originKey, describeError(undoError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === offer.runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const moveQueuedRun = async (runId: string, delta: -1 | 1) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    const nextIds = reorderQueuedRunIdsForMove(
      untracked(() => allQueuedEntries()),
      runId,
      delta,
    );
    if (nextIds === null) return;
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await props.registry.reorderQueuedRuns(
        environmentId,
        thread.id,
        nextIds,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected reordering queued messages.");
      }
    } catch (reorderError) {
      setQueueError(originKey, describeError(reorderError));
    } finally {
      if (getQueuedContextState(props.registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const promoteHeadQueuedFromKeyboard = () => {
    const head = untracked(() => headQueuedEntry());
    if (head === null || busyQueuedRunId() !== null || isAutomaticQueuedRun(head.run)) return;
    const promotion = resolveQueuedPromotion({
      head,
      activeRunningRunId: untracked(() => activeRunningRunId()),
      supportsActiveSteering: untracked(() => supportsActiveSteering()),
    });
    if (promotion === "start") {
      void startQueuedNow(head.run.id);
    } else if (promotion === "steer") {
      void steerQueuedNow(head.run.id);
    }
  };

  effect(() => {
    if (
      !composerFocusWithin() ||
      imeComposing() ||
      mentionMenuOpen() ||
      stashMenuOpen() ||
      activeImagePreview() !== null ||
      editingQueuedRunId() !== null ||
      !canPromoteHeadQueued()
    ) {
      return;
    }
    cleanup(
      keymap.bind(
        "mod+shift+enter",
        () => {
          promoteHeadQueuedFromKeyboard();
        },
        { when: "always", repeat: false },
      ),
    );
  });

  effect(() => {
    const activeId = activeRunningRunId();
    const requestedId = untracked(() => stopRequestedForRunId());
    if (requestedId !== null && requestedId !== activeId) {
      stopRequestedForRunId.set(null);
    }
  });

  const stopRun = async () => {
    if (busyAction() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId = activeRunningRunId();
    if (runId === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    stopRequestedForRunId.set(runId);
    setContextBusy(originKey, "stop");
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runInterrupt",
        threadId: thread.id,
        runId,
        reason: "Stopped by user.",
      });
    } catch (stopError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(stopError));
      }
    } finally {
      setPreparingWorktree(originKey, false);
      setContextBusy(originKey, null);
    }
  };

  const forceStopRun = async () => {
    if (forceStopping()) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId = activeRunningRunId();
    if (runId === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    forceStopping.set(true);
    try {
      const receipt = await props.registry.forceStopThread(
        environmentId,
        thread.id,
        runId,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected force stopping the run.");
      }
      if (currentComposerKey() === originKey) {
        stopRequestedForRunId.set(null);
      }
    } catch (forceError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(forceError));
      }
    } finally {
      forceStopping.set(false);
    }
  };

  const queuedEditModelSelectItems = computed(() => {
    const store = props.registry.activeStore();
    const baseItems = modelSelectItems(
      store,
      editingQueuedModelSelection() ?? editingQueuedOriginalModel(),
    );
    const items = baseItems.map((item) => ({
      value: item.value,
      title: item.group ? `${item.group} · ${item.title}` : item.title,
      disabled: item.disabled === true,
    }));
    if (editingQueuedOriginalFollowsThread()) {
      return [
        { value: "__follow_thread__", title: "Follows thread", disabled: false },
        ...items,
      ];
    }
    return items;
  });

  const queuedEditModelValue = computed(() => {
    const pinned = editingQueuedModelSelection();
    if (pinned === null) return "__follow_thread__";
    return encodeModelValue(pinned.instanceId, pinned.model);
  });

  const queuedEditModelLabel = computed(() => {
    const pinned = editingQueuedModelSelection();
    if (pinned === null) return "Follows thread";
    return modelLabelForSelection(props.registry.activeStore(), pinned);
  });

  const submitFromKeyboard = (originKey?: string | null) => {
    if (originKey !== undefined && originKey !== currentComposerKey()) return;
    if (imeComposing()) return;
    if (mentionMenuOpen()) return acceptMention();
    if (!canSend()) return;
    if (attachments().length === 0 && parseSideChatCommand(draft().trim()) !== null) {
      void runAction("send");
      return;
    }
    if (running()) {
      const mode = effectiveRunningMode();
      if (mode === "steer" && hasComposerDocContent(deserializeDraftToComposerDoc(draft()))) {
        void runAction("steer");
      } else {
        void runAction("queue");
      }
    } else {
      void runAction("send");
    }
  };

  let lastHandledCitationNonce = props.citationInsertRequest?.nonce ?? 0;
  effect(() => {
    const req = props.citationInsertRequest ?? null;
    if (req === null || req.nonce <= lastHandledCitationNonce) return;
    lastHandledCitationNonce = req.nonce;
    const editor = composerInput;
    if (editor !== undefined) {
      editor.insertCitation(req.citation, {
        openComment: req.openComment,
        sourceBounds: req.sourceBounds,
      });
    } else {
      // Editor ref not yet mounted; wait one microtask so the active row finishes mounting.
      queueMicrotask(() => {
        composerInput?.insertCitation(req.citation, {
          openComment: req.openComment,
          sourceBounds: req.sourceBounds,
        });
      });
    }
  });

  let lastHandledSendNonce = props.sendRequestNonce ?? 0;
  effect(() => {
    const nonce = props.sendRequestNonce ?? 0;
    if (nonce <= lastHandledSendNonce) return;
    lastHandledSendNonce = nonce;
    if (!canSend()) return;
    if (running()) {
      const mode = effectiveRunningMode();
      void runAction(mode === "steer" ? "steer" : "queue");
    } else {
      void runAction("send");
    }
  });

  return (
    <View
      class={
        props.embedded === true
          ? "shrink-0 bg-background px-2.5 pb-2.5 pt-1"
          : "shrink-0 bg-background px-4 pb-3 pt-1"
      }
    >
      <View
        class="w-full self-center gap-1.5"
        style={props.embedded === true ? undefined : { maxWidth: 736 }}
      >
        <If when={mentionMenuOpen()}>
          <Card
            testID="composer-mention-list"
            class={
              isCGear()
                ? "gap-0.5 rounded-[2px] border-border/85 bg-popover p-1 shadow-md"
                : "gap-0.5 rounded-xl border-border/80 bg-popover p-1 shadow-md"
            }
          >
            <View class="flex-row items-center gap-2 px-2 py-1">
              <If when={activeTrigger()?.kind !== "slash-command" && mentionLoading()}>
                <Spinner class="size-3 shrink-0 text-muted-foreground" />
              </If>
              <Text class="text-xs font-medium text-muted-foreground">
                {activeTrigger()?.kind === "slash-command"
                  ? "Commands"
                  : isThreadMentionQuery()
                    ? "Mention thread"
                    : mentionLoading()
                      ? "Searching files…"
                      : "Mention file"}
              </Text>
              <View class="flex-1" />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss mention suggestions"
                onPress={dismissCompletion}
              />
            </View>
            <Separator class="bg-border/50" />
            <Scroll ref={mentionScroll} style={{ maxHeight: 176 }} contentClass="gap-0.5">
              <Each of={completionItems()} key={(entry) => entry.id}>
                {(entry, index) => (
                  <View
                    role="button"
                    accessibilityLabel={(() => {
                      const current = entry();
                      if (current.kind === "path") return current.item.path;
                      if (current.kind === "thread") return current.item.title;
                      return current.item.label;
                    })()}
                    accessibilityState={{ selected: activeCompletionIndex() === index() }}
                    testID={(() => {
                      const current = entry();
                      if (current.kind === "slash-command") {
                        return `composer-command-${current.item.id}`;
                      }
                      if (current.kind === "thread") {
                        return `composer-thread-mention-${current.item.threadId}`;
                      }
                      return undefined;
                    })()}
                    onPress={() => applyCompletion(entry())}
                    class={`h-7 flex-row items-center gap-2 rounded-lg px-2 hover:bg-accent/70 active:opacity-80 ${activeCompletionIndex() === index() ? "bg-accent" : ""}`}
                  >
                    <If when={entry().kind === "slash-command"}>
                      {() => {
                        const cmd = entry();
                        if (cmd.kind !== "slash-command") return null;
                        return (
                          <>
                            <UiIcon
                              name={cmd.item.icon}
                              class="size-3.5 shrink-0 tint-muted-foreground"
                            />
                            <Text class="shrink-0 text-xs font-mono font-medium text-foreground">
                              {cmd.item.label}
                            </Text>
                            <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                              {cmd.item.description}
                            </Text>
                            <If when={cmd.item.scopeHint !== undefined}>
                              <Text class="shrink-0 text-[11px] text-muted-foreground/75">
                                {cmd.item.scopeHint ?? ""}
                              </Text>
                            </If>
                          </>
                        );
                      }}
                    </If>
                    <If when={entry().kind === "path"}>
                      {() => {
                        const file = entry();
                        if (file.kind !== "path") return null;
                        return (
                          <>
                            <UiIcon
                              name={file.item.source === "dir" ? "folder" : "fileCode"}
                              class="size-3.5 shrink-0 tint-muted-foreground"
                            />
                            <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                              {file.item.path}
                            </Text>
                          </>
                        );
                      }}
                    </If>
                    <If when={entry().kind === "thread"}>
                      {() => {
                        const threadEntry = entry();
                        if (threadEntry.kind !== "thread") return null;
                        return (
                          <>
                            <UiIcon
                              name="messageSquare"
                              class="size-3.5 shrink-0 tint-muted-foreground"
                            />
                            <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                              {threadEntry.item.title}
                            </Text>
                          </>
                        );
                      }}
                    </If>
                  </View>
                )}
              </Each>
            </Scroll>
          </Card>
        </If>

        <If when={attachPanelOpen()}>
          <Card
            testID="composer-attach-panel"
            class={
              isCGear()
                ? "gap-2 rounded-[2px] border-border/85 bg-popover p-2.5 shadow-none"
                : "gap-2 rounded-xl border-border/80 bg-popover p-2.5 shadow-sm"
            }
          >
            <View class="flex-row items-center gap-1">
              <Tabs
                value={attachTab()}
                onValueChange={({ value }) => {
                  if (value === "file" || value === "image") {
                    attachTab.set(value);
                    attachError.set(null);
                  }
                }}
              >
                <TabsList class={COMPACT_TABS_LIST_CLASS} accessibilityLabel="Attachment source">
                  <TabsTrigger value="file" label="Workspace file" class={COMPACT_TABS_TRIGGER_CLASS} />
                  <TabsTrigger value="image" label="Image data URL / base64" class={COMPACT_TABS_TRIGGER_CLASS} />
                </TabsList>
              </Tabs>
              <View class="flex-1" />
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Close attach panel"
                    onPress={() => attachPanelOpen.set(false)}
                  />
                }
              >
                <TooltipContent text="Close" />
              </Tooltip>
            </View>

            <If when={attachTab() === "file"}>
              <View class="gap-1.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Choose files"
                    accessibilityLabel="Choose files to attach"
                    onPress={pickFiles}
                    testID="composer-pick-files"
                  />
                  <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                    {`PDF, Office, text, code, or images up to ${formatBytes(MAX_ATTACHMENT_BYTES)}`}
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <Input
                    value={attachFilePath()}
                    onChange={({ value }) => attachFilePath.set(value)}
                    onSubmit={addFileAttachment}
                    placeholder="src/ui/Timeline.tsx"
                    autoCapitalize="none"
                    autoCorrect={false}
                    submitBehavior="submit"
                    testID="composer-attach-file-input"
                    class="flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground placeholder:text-muted-foreground"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Add file"
                    onPress={addFileAttachment}
                    testID="composer-attach-file-add"
                  />
                </View>
              </View>
            </If>

            <If when={attachTab() === "image"}>
              <View class="gap-1.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Choose image"
                    accessibilityLabel="Choose local image files"
                    onPress={pickImageFiles}
                    testID="composer-pick-image"
                  />
                  <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                    Pick PNG, JPEG, GIF, or WebP images, or paste a data URL / base64 string
                  </Text>
                </View>
                <View class="flex-row flex-wrap items-center gap-2">
                  <Input
                    value={attachImageName()}
                    onChange={({ value }) => attachImageName.set(value)}
                    placeholder="screenshot.png (optional)"
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="composer-attach-image-name"
                    class="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground"
                  />
                  <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                    Paste a data:image/...;base64,... URL or raw base64 string
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <Input
                    value={attachImageData()}
                    onChange={({ value }) => attachImageData.set(value)}
                    onSubmit={addImageAttachment}
                    placeholder="data:image/png;base64,iVBORw0KGgo…"
                    autoCapitalize="none"
                    autoCorrect={false}
                    submitBehavior="submit"
                    testID="composer-attach-image-input"
                    class="flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground placeholder:text-muted-foreground"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Add image"
                    onPress={addImageAttachment}
                    testID="composer-attach-image-add"
                  />
                </View>
              </View>
            </If>

            <UiErrorBanner message={attachError()} />
          </Card>
        </If>

        <If when={!attachPanelOpen() && attachError() !== null}>
          <View role="alert" testID="composer-attach-error">
            <UiErrorBanner message={attachError()} />
          </View>
        </If>

        <If when={error()}>
          {(err) => (
            <View role="alert" testID="composer-error">
              <UiErrorBanner message={err()} />
            </View>
          )}
        </If>

        <If when={uploadErrorBanner()}>
          {(banner) => (
            <View role="alert" testID="composer-upload-error">
              <UiErrorBanner message={banner()} />
            </View>
          )}
        </If>

        <If
          when={
            queuedEntries().length > 0 ||
            (queueHeld() && allQueuedEntries().length > 0) ||
            queueUndoOffer() !== null ||
            queueRecoveryNotice() !== null ||
            queueError() !== null
          }
        >
          <Card
            testID="composer-queued-strip"
            class={
              isCGear()
                ? "gap-1.5 rounded-[2px] border-border/85 bg-muted/30 px-2.5 py-2 shadow-none"
                : "gap-1.5 rounded-xl border-border/70 bg-muted/30 px-2.5 py-2 shadow-none"
            }
          >
            <If when={queueError()}>
              {(qErr) => (
                <Alert
                  variant="destructive"
                  icon="circle-alert"
                  testID="composer-queue-error"
                  class="flex-row items-center gap-2 rounded-lg border-red-500/35 bg-red-500/10 px-2 py-1"
                >
                  <AlertDescription
                    description={qErr()}
                    class="flex-1 min-w-0 text-xs text-red-700 dark:text-red-300"
                  />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss queue error"
                    testID="queued-error-dismiss"
                    onPress={() => {
                      const key = currentComposerKey();
                      if (key !== null) setQueueError(key, null);
                    }}
                  />
                </Alert>
              )}
            </If>

            <If when={queueUndoOffer() !== null}>
              <Alert
                role="status"
                icon="check"
                testID="queued-edit-undo-banner"
                class="flex-row items-center gap-2 rounded-lg border-border/70 bg-background/80 px-2 py-1"
              >
                <AlertDescription
                  description="Queued message updated."
                  class="flex-1 min-w-0 text-xs text-foreground"
                />
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Undo"
                  disabled={busyQueuedRunId() !== null}
                  testID="queued-edit-undo"
                  onPress={() => void undoQueuedEdit()}
                />
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Dismiss undo notice"
                  testID="queued-edit-undo-dismiss"
                  onPress={() => {
                    const key = currentComposerKey();
                    if (key !== null) setQueueUndoOffer(key, null);
                  }}
                />
              </Alert>
            </If>

            <If when={queueRecoveryNotice()}>
              {(notice) => (
                <Alert
                  role="status"
                  icon={notice().tone === "warning" ? "triangle-alert" : "info"}
                  testID="queued-recovery-notice"
                  class="flex-row items-start gap-2 rounded-lg px-2 py-1.5"
                  classList={{
                    "border-amber-500/35 bg-amber-500/10": notice().tone === "warning",
                    "border-border/70 bg-background/80": notice().tone === "info",
                  }}
                >
                  <View class="min-w-0 flex-1 gap-0.5">
                    <AlertTitle title={notice().title} class="text-xs font-medium text-foreground" />
                    <AlertDescription
                      description={notice().description}
                      class="text-xs text-muted-foreground"
                    />
                  </View>
                  <If when={notice().kind === "draft-conflict"}>
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Append"
                      testID="queued-recovery-append"
                      onPress={appendRecoveredQueuedEdit}
                    />
                  </If>
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss queue notice"
                    testID="queued-recovery-dismiss"
                    onPress={() => {
                      const key = currentComposerKey();
                      if (key !== null) setQueueRecoveryNotice(key, null);
                    }}
                  />
                </Alert>
              )}
            </If>

            <If when={queueHeld()}>
              <Alert
                testID="composer-queue-paused-banner"
                class="flex-row items-center justify-between gap-2 rounded-lg border-amber-500/25 bg-amber-500/10 px-2 py-1"
              >
                <View class="flex-row items-center gap-1.5">
                  <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
                  <AlertTitle title="Queue paused" class="text-xs font-medium text-foreground" />
                </View>
                <Button
                  variant="outline"
                  size="xs"
                  leading={<UiIcon name="play" class="size-3 shrink-0 tint-foreground" />}
                  label="Resume queue"
                  accessibilityLabel="Resume queue"
                  disabled={busyQueuedRunId() !== null}
                  testID="queued-resume-all"
                  onPress={() => void resumeQueuedRuns()}
                  class="h-6 gap-1 rounded-md border-border/70 bg-background/80 px-2 text-xs font-medium text-foreground"
                />
              </Alert>
            </If>

            <If when={queuedSavedDraftEntries().length > 0}>
              <View class="gap-1">
                <Each of={queuedSavedDraftEntries()} key={(item) => item.runId}>
                  {(item) => (
                    <Alert
                      testID={`queued-saved-draft-${item().runId}`}
                      class="flex-row items-center gap-1.5 rounded-lg border-amber-500/30 bg-amber-500/10 px-2 py-1"
                    >
                      <AlertDescription
                        description={`Unsaved edit: ${item().preview}`}
                        class="min-w-0 flex-1 truncate text-xs text-foreground"
                      />
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label="Resume edit"
                        disabled={busyQueuedRunId() !== null}
                        testID={`queued-resume-edit-${item().runId}`}
                        onPress={() =>
                          startEditQueuedRun(item().runId, item().saved.originalText)
                        }
                      />
                      <UiButton
                        size="xs"
                        variant="ghost"
                        label="Discard"
                        disabled={busyQueuedRunId() !== null}
                        testID={`queued-discard-edit-${item().runId}`}
                        onPress={() => discardSavedQueuedEdit(item().runId)}
                      />
                    </Alert>
                  )}
                </Each>
              </View>
            </If>

            <If when={queuedEntries().length > 0}>
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1.5">
                  <UiIcon name="listPlus" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="text-xs font-medium text-muted-foreground">
                    {`Queued (${queuedEntries().length})`}
                  </Text>
                </View>
                <If when={canPromoteHeadQueued()}>
                  <Kbd key={QUEUE_PROMOTE_SHORTCUT_LABEL} class="h-4 px-1 font-mono text-[10px]" />
                </If>
              </View>
            </If>

            <View class="gap-0.5">
              <Each of={queuedVisible().visible} key={(entry) => entry.run.id}>
                {(entry, index) => (
                  <View class="gap-1 rounded-lg px-1.5 py-1 hover:bg-accent/40">
                    <View class="flex-row items-center gap-1.5">
                      <If when={editingQueuedRunId() === entry().run.id}>
                        <Input
                          value={editingQueuedText()}
                          onChange={({ value }) =>
                            updateEditingQueuedText(entry().run.id, value)
                          }
                          onCompositionChange={({ composing, text }) => {
                            const { ended } = queuedEditIme.update({ composing, text });
                            if (ended) {
                              updateEditingQueuedText(
                                entry().run.id,
                                untracked(() => editingQueuedText()),
                              );
                            }
                          }}
                          onSubmit={() => {
                            if (queuedEditIme.isComposing()) return;
                            void saveEditQueuedRun(entry().run.id);
                          }}
                          onKeyDown={(event) => {
                            if (isImeComposingKeyEvent(event, queuedEditIme.isComposing())) return;
                            if (event.key === "Escape") cancelEditQueuedRun();
                          }}
                          autoFocus
                          autoCapitalize="sentences"
                          autoCorrect={false}
                          submitBehavior="submit"
                          disabled={busyQueuedRunId() !== null}
                          testID={`queued-edit-input-${entry().run.id}`}
                          class="h-6 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                        />
                        <If when={busyQueuedRunId() === entry().run.id}>
                          <View class="shrink-0 flex-row items-center gap-1">
                            <Spinner class="size-3 text-muted-foreground" />
                            <Text class="text-xs text-muted-foreground">Saving…</Text>
                          </View>
                        </If>
                        <UiIconButton
                          icon="check"
                          size="xs"
                          tone="primary"
                          accessibilityLabel="Save queued message"
                          disabled={
                            busyQueuedRunId() !== null || editingQueuedText().trim() === ""
                          }
                          testID={`queued-edit-save-${entry().run.id}`}
                          onPress={() => void saveEditQueuedRun(entry().run.id)}
                        />
                        <UiIconButton
                          icon="x"
                          size="xs"
                          accessibilityLabel="Cancel editing queued message"
                          disabled={busyQueuedRunId() !== null}
                          testID={`queued-edit-cancel-${entry().run.id}`}
                          onPress={cancelEditQueuedRun}
                        />
                      </If>
                      <If when={editingQueuedRunId() !== entry().run.id}>
                        <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                          {entry().preview}
                        </Text>
                        <If when={entry().run.followsThreadSelection === false}>
                          <Text
                            testID={`queued-model-badge-${entry().run.id}`}
                            class="shrink-0 max-w-28 truncate font-mono text-[11px] text-muted-foreground/80"
                          >
                            {resolveQueuedRunModelDisplay(entry().run, props.registry.activeStore()).label}
                          </Text>
                        </If>
                        <If when={busyQueuedRunId() === entry().run.id}>
                          <View class="shrink-0 flex-row items-center gap-1">
                            <Spinner class="size-3 text-muted-foreground" />
                            <Text class="text-xs text-muted-foreground">Working…</Text>
                          </View>
                        </If>
                        <If when={queuedEntries().length >= 2 && !entry().resultRecovery}>
                          <ButtonGroup accessibilityLabel="Reorder queued message">
                            <Tooltip
                              side="top"
                              delayDuration={400}
                              trigger={
                                <UiIconButton
                                  icon="chevronUp"
                                  size="xs"
                                  accessibilityLabel="Move queued message up"
                                  disabled={busyQueuedRunId() !== null || index() === 0}
                                  testID={`queued-up-${entry().run.id}`}
                                  onPress={() => void moveQueuedRun(entry().run.id, -1)}
                                />
                              }
                            >
                              <TooltipContent text="Move up" />
                            </Tooltip>
                            <Tooltip
                              side="top"
                              delayDuration={400}
                              trigger={
                                <UiIconButton
                                  icon="chevronDown"
                                  size="xs"
                                  accessibilityLabel="Move queued message down"
                                  disabled={
                                    busyQueuedRunId() !== null ||
                                    index() === queuedEntries().length - 1
                                  }
                                  testID={`queued-down-${entry().run.id}`}
                                  onPress={() => void moveQueuedRun(entry().run.id, 1)}
                                />
                              }
                            >
                              <TooltipContent text="Move down" />
                            </Tooltip>
                          </ButtonGroup>
                        </If>
                        <If when={activeRunningRunId() === null}>
                          <Tooltip
                            side="top"
                            delayDuration={400}
                            trigger={
                              <UiIconButton
                                icon="play"
                                size="xs"
                                accessibilityLabel="Start now"
                                disabled={busyQueuedRunId() !== null}
                                testID={`queued-start-${entry().run.id}`}
                                onPress={() => void startQueuedNow(entry().run.id)}
                              />
                            }
                          >
                            <TooltipContent text="Start now" />
                          </Tooltip>
                        </If>
                        <If
                          when={canSteerQueuedRun({
                            activeRunningRunId: activeRunningRunId(),
                            supportsActiveSteering: supportsActiveSteering(),
                            rawText: entry().rawText,
                            hasAttachments: entry().attachments.length > 0,
                            resultRecovery: entry().resultRecovery,
                          })}
                        >
                          <Button
                            variant="secondary"
                            size="xs"
                            leading={
                              <UiIcon
                                name="cornerUpRight"
                                class="size-3 shrink-0 tint-foreground"
                              />
                            }
                            label="Steer now"
                            accessibilityLabel="Steer now"
                            disabled={busyQueuedRunId() !== null}
                            testID={`queued-steer-${entry().run.id}`}
                            onPress={() => void steerQueuedNow(entry().run.id)}
                            class="h-6 shrink-0 gap-1 rounded-md border border-border/60 px-2 text-xs font-medium text-foreground hover:bg-accent"
                          />
                        </If>
                        <If when={!entry().resultRecovery}>
                          <Tooltip
                            side="top"
                            delayDuration={400}
                            trigger={
                              <UiIconButton
                                icon="pencil"
                                size="xs"
                                accessibilityLabel="Edit queued message"
                                disabled={busyQueuedRunId() !== null}
                                testID={`queued-edit-${entry().run.id}`}
                                onPress={() =>
                                  startEditQueuedRun(entry().run.id, entry().rawText)
                                }
                              />
                            }
                          >
                            <TooltipContent text="Edit" />
                          </Tooltip>
                        </If>
                        <Tooltip
                          side="top"
                          delayDuration={400}
                          trigger={
                            <UiIconButton
                              icon="x"
                              size="xs"
                              accessibilityLabel="Cancel queued message"
                              disabled={busyQueuedRunId() !== null}
                              testID={`composer-cancel-queued-${entry().run.id}`}
                              onPress={() => void cancelQueuedRun(entry().run.id)}
                            />
                          }
                        >
                          <TooltipContent text="Remove" />
                        </Tooltip>
                      </If>
                    </View>
                    <If when={editingQueuedRunId() === entry().run.id}>
                      <View class="flex-row flex-wrap items-center justify-between gap-2 pl-0.5 pt-0.5">
                        <View class="flex-row items-center gap-1.5 min-w-0">
                          <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                            Model:
                          </Text>
                          <CompactSelect
                            size="xs"
                            items={queuedEditModelSelectItems()}
                            value={queuedEditModelValue()}
                            placeholder={queuedEditModelLabel()}
                            disabled={busyQueuedRunId() !== null}
                            onValueChange={({ value }) => {
                              if (value === null || value === "__follow_thread__") {
                                editingQueuedModelSelection.set(null);
                                return;
                              }
                              const decoded = decodeModelValue(value);
                              if (decoded !== null) {
                                editingQueuedModelSelection.set({
                                  instanceId: decoded.instanceId,
                                  model: decoded.model,
                                });
                              }
                            }}
                            accessibilityLabel="Queued message model"
                            testID={`queued-edit-model-${entry().run.id}`}
                            class="max-w-48"
                          />
                        </View>
                        <Text
                          testID="queued-edit-hint"
                          class="text-[11px] text-muted-foreground"
                        >
                          Enter to save · Esc to cancel
                        </Text>
                      </View>
                    </If>
                    <If when={entry().attachments.length > 0}>
                      <AttachmentGroup class="flex-row flex-wrap items-center gap-1.5 pl-0.5">
                        <Each of={entry().attachments} key={(att) => att.id}>
                          {(att) => (
                            <>
                              <If when={isImageAttachment(att())}>
                                <Attachment size="xs" state="done" class={queuedAttachmentClass()}>
                                  <If when={resolveAttachmentPreviewSrc(att()) !== null}>
                                    <AttachmentMedia
                                      variant="image"
                                      src={resolveAttachmentPreviewSrc(att()) ?? ""}
                                      alt={att().name}
                                      class={cgearAttachmentMediaClass()}
                                    />
                                  </If>
                                  <If when={resolveAttachmentPreviewSrc(att()) === null}>
                                    <AttachmentMedia
                                      variant="icon"
                                      icon="file"
                                      class={cgearAttachmentMediaClass()}
                                    />
                                  </If>
                                  <AttachmentContent>
                                    <AttachmentTitle text={att().name} />
                                  </AttachmentContent>
                                  <AttachmentTrigger
                                    accessibilityLabel={`Preview ${att().name}`}
                                    testID={`queued-preview-image-${entry().run.id}-${att().id}`}
                                    onPress={() =>
                                      openQueuedImagePreview(entry().run.id, att().id)
                                    }
                                  />
                                </Attachment>
                              </If>
                              <If when={!isImageAttachment(att())}>
                                <Attachment size="xs" state="done" class={queuedAttachmentClass()}>
                                  <AttachmentMedia
                                    variant="icon"
                                    icon={null}
                                    class={cgearAttachmentMediaClass()}
                                  >
                                    <UiIcon
                                      name={mediaKindIconName(
                                        classifyMediaKind(att().mimeType, att().name),
                                      )}
                                      class="size-3.5 shrink-0 tint-muted-foreground"
                                    />
                                  </AttachmentMedia>
                                  <AttachmentContent>
                                    <AttachmentTitle text={att().name} />
                                  </AttachmentContent>
                                  <AttachmentTrigger
                                    accessibilityLabel={`Preview ${att().name}`}
                                    testID={`queued-preview-file-${entry().run.id}-${att().id}`}
                                    onPress={() =>
                                      openQueuedImagePreview(entry().run.id, att().id)
                                    }
                                  />
                                </Attachment>
                              </If>
                            </>
                          )}
                        </Each>
                      </AttachmentGroup>
                    </If>
                  </View>
                )}
              </Each>
            </View>

            <If when={queuedVisible().collapsible}>
              <View class="flex-row justify-end">
                <Button
                  variant="ghost"
                  size="xs"
                  label={
                    queuedVisible().effectiveShowAll
                      ? "Show fewer"
                      : `Show all ${queuedEntries().length} queued`
                  }
                  accessibilityLabel={
                    queuedVisible().effectiveShowAll
                      ? "Show fewer queued messages"
                      : `Show all ${queuedEntries().length} queued messages`
                  }
                  testID="queued-toggle-show-all"
                  onPress={() => queueShowAll.update((v) => !v)}
                  class="h-6 px-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                />
              </View>
            </If>
          </Card>
        </If>

        <If when={stashNotice()}>
          {(notice) => (
            <Alert
              variant={notice().tone === "error" ? "destructive" : "default"}
              icon={notice().tone === "info" ? "info" : "triangle-alert"}
              testID="composer-stash-notice"
              class="flex-row items-start gap-2 rounded-lg px-2.5 py-1.5"
              classList={{
                "border-red-500/35 bg-red-500/10": notice().tone === "error",
                "border-amber-500/35 bg-amber-500/10": notice().tone === "warning",
                "border-border/70 bg-muted/40": notice().tone === "info",
              }}
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <AlertTitle
                  title={notice().title}
                  class="text-xs font-medium"
                  classList={{
                    "text-red-700 dark:text-red-300": notice().tone === "error",
                    "text-amber-800 dark:text-amber-300": notice().tone === "warning",
                    "text-foreground": notice().tone === "info",
                  }}
                />
                <If when={notice().description !== undefined}>
                  <AlertDescription
                    description={notice().description ?? ""}
                    class="text-xs"
                    classList={{
                      "text-red-700/90 dark:text-red-300/90": notice().tone === "error",
                      "text-amber-800/90 dark:text-amber-300/90": notice().tone === "warning",
                      "text-muted-foreground": notice().tone === "info",
                    }}
                  />
                </If>
              </View>
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss stash notice"
                testID="composer-stash-notice-dismiss"
                onPress={() => {
                  const key = currentComposerKey();
                  if (key !== null) {
                    setSnapshotStashNotice(key, null);
                    const snapshot = getComposerSnapshot(props.registry, key);
                    snapshot.focused = true;
                    queueMicrotask(() => {
                      if (currentComposerKey() !== key) return;
                      composerInput?.focus();
                    });
                  } else {
                    stashNotice.set(null);
                  }
                }}
              />
            </Alert>
          )}
        </If>

        <If when={stashPanelOpen()}>
          <Card
            testID="composer-stashed-drafts"
            class={
              isCGear()
                ? "gap-1.5 rounded-[2px] border-border/85 bg-muted/30 px-2.5 py-2 shadow-none"
                : "gap-1.5 rounded-xl border-border/70 bg-muted/30 px-2.5 py-2 shadow-none"
            }
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="bookmark" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="text-xs font-medium text-muted-foreground">
                  {`Stashed drafts (${stashedDrafts().length})`}
                </Text>
              </View>
              <View class="flex-row items-center gap-1">
                <If when={draft().trim() !== "" || !!props.pendingQuote?.text.trim() || attachments().length > 0 || pendingImages() > 0}>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Stash current"
                    onPress={() => void stashDraft()}
                    testID="composer-stash-current"
                  />
                </If>
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Close stash panel"
                  onPress={() => closeStashPanel(true)}
                />
              </View>
            </View>
            <If when={stashedDrafts().length === 0}>
              <Empty class="py-2">
                <EmptyHeader>
                  <EmptyDescription description="Nothing stashed yet." class="text-xs" />
                </EmptyHeader>
              </Empty>
            </If>
            <If when={stashedDrafts().length > 0}>
              <Scroll
                ref={stashScroll}
                style={{ maxHeight: STASH_VIEWPORT_HEIGHT }}
                contentClass="gap-1"
              >
                <Each of={stashedDrafts()} key={(entry) => entry.id}>
                  {(entry, index) => (
                    <View
                      class="flex-row items-center gap-1.5 rounded-lg border px-1.5 py-1"
                      classList={{
                        "border-ring/60 bg-accent": activeStashIndex() === index(),
                        "border-border/70 bg-background/70 hover:bg-accent/50":
                          activeStashIndex() !== index(),
                      }}
                    >
                      <Button
                        variant="ghost"
                        size="xs"
                        onPress={() => void restoreStashedDraft(entry().id)}
                        accessibilityLabel={`Restore stashed draft: ${stashEntrySnippet(entry())}`}
                        accessibilityState={{ selected: activeStashIndex() === index() }}
                        testID={`composer-stashed-draft-${index()}`}
                        class="h-6 min-w-0 flex-1 justify-start gap-1.5 rounded-sm px-1 py-0.5 hover:bg-transparent hover:opacity-85"
                      >
                        <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                          {stashEntrySnippet(entry())}
                        </Text>
                        <If when={(entry().pendingImageCount ?? 0) > 0}>
                          <Badge
                            variant="secondary"
                            label={`saving ${entry().pendingImageCount} ${entry().pendingImageCount === 1 ? "image" : "images"}…`}
                            class="shrink-0 px-1.5 py-0 text-[10px]"
                          />
                        </If>
                        <If when={!(entry().pendingImageCount ?? 0) && stashEntryMissingImageCount(entry()) > 0}>
                          <Badge
                            variant="outline"
                            label={`${stashEntryMissingImageCount(entry())} ${stashEntryMissingImageCount(entry()) === 1 ? "image" : "images"} dropped`}
                            class="shrink-0 border-amber-500/30 bg-amber-500/10 px-1.5 py-0 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                          />
                        </If>
                        <If
                          when={
                            hasUploadedStashAttachment(entry()) &&
                            entry().environmentId !== undefined &&
                            entry().environmentId !== props.registry.activeEnvironmentId()
                          }
                        >
                          <Badge
                            variant="destructive"
                            label="Other env"
                            class="shrink-0 px-1.5 py-0 text-[10px] font-medium"
                          />
                        </If>
                        <If when={entry().attachments.some((att) => att.kind === "image")}>
                          <View class="flex-row items-center gap-0.5 shrink-0">
                            <Each
                              of={entry().attachments.filter((att) => att.kind === "image").slice(0, 3)}
                              key={(att) => att.id}
                            >
                              {(att) => (
                                <>
                                  <If when={stashAttachmentImageSrc(entry(), att()) !== null}>
                                    <Image
                                      src={stashAttachmentImageSrc(entry(), att()) ?? ""}
                                      accessibilityLabel={att().name}
                                      class="size-5 shrink-0 rounded-sm border border-border/70 object-cover"
                                    />
                                  </If>
                                  <If when={stashAttachmentImageSrc(entry(), att()) === null}>
                                    <UiIcon
                                      name="file"
                                      class="size-3 shrink-0 tint-muted-foreground"
                                    />
                                  </If>
                                </>
                              )}
                            </Each>
                          </View>
                        </If>
                        <If when={stashEntryFileCount(entry()) > 0}>
                          <Badge
                            variant="secondary"
                            icon="file"
                            label={`${stashEntryFileCount(entry())}`}
                            class="shrink-0 gap-0.5 rounded px-1 py-0 font-mono text-[10px]"
                          />
                        </If>
                      </Button>
                      <Tooltip
                        side="top"
                        delayDuration={400}
                        trigger={
                          <UiIconButton
                            icon="x"
                            size="xs"
                            accessibilityLabel="Delete stashed draft"
                            testID={`composer-delete-stashed-${index()}`}
                            onPress={() => void deleteStashedDraft(entry().id)}
                          />
                        }
                      >
                        <TooltipContent text="Delete" />
                      </Tooltip>
                    </View>
                  )}
                </Each>
              </Scroll>
            </If>
          </Card>
        </If>

        <View
          testID="composer-frame"
          class={
            isCGear()
              ? "flex-col text-card-foreground transition-colors"
              : props.embedded === true
                ? "flex-col rounded-xl border border-border/80 bg-card text-card-foreground shadow-sm"
                : "flex-col rounded-2xl border border-border/80 bg-card text-card-foreground shadow-sm"
          }
          classList={{
            "bg-input": isCGear() && !composerFocusWithin() && !fileDragOver(),
            "bg-foreground/35": isCGear() && composerFocusWithin() && !fileDragOver(),
            "bg-foreground/65": isCGear() && fileDragOver(),
            "ring-2 ring-primary/60 bg-primary/5": !isCGear() && fileDragOver(),
          }}
          style={composerFrameChamfer().outer}
        >
          <View
            testID="composer-surface"
            class={
              isCGear()
                ? props.embedded === true
                  ? "bg-card px-2.5 pb-2 pt-2.5"
                  : "bg-card px-3.5 pb-2.5 pt-3"
                : props.embedded === true
                  ? "px-2.5 pb-2 pt-2.5"
                  : "px-3.5 pb-2.5 pt-3"
            }
            classList={{
              "bg-accent/30": isCGear() && fileDragOver(),
            }}
            style={composerFrameChamfer().inner}
            onFocusIn={() => composerFocusWithin.set(true)}
            onFocusOut={() => composerFocusWithin.set(false)}
            onFileDragEnter={(event) => {
              const hasLinksOnly =
                event.links.length > 0 &&
                event.uris.length === 0 &&
                event.mimeTypes.length === 0;
              if (!hasLinksOnly) fileDragOver.set(true);
            }}
            onFileDragLeave={() => {
              fileDragOver.set(false);
            }}
            onFileDrop={(event) => {
              fileDragOver.set(false);
              const originKey = currentComposerKey();
              if (originKey === null || originKey === "__none__") return;
              const normalized = normalizeNativeFileDropEvent(event);
              if (
                normalized.files.length === 0 &&
                normalized.errors.length === 0 &&
                normalized.uris.length === 0
              ) {
                return;
              }
              const envId = props.registry.activeEnvironmentId();
              void handleNormalizedAttachmentEvent(originKey, envId, normalized);
            }}
            onKeyDown={(event) => {
              if (isImeComposingKeyEvent(event, imeComposing())) return;
              if (event.key === "ArrowUp") navigateHistory("up");
              else if (event.key === "ArrowDown") navigateHistory("down");
            }}
          >
            <FileQuoteLinks text={draft()} testPrefix="composer-file-quote" onOpenFile={props.onOpenFile} />
            <If
              when={
                (props.pendingQuote ?? null) !== null ||
                (props.pendingTerminalContexts?.length ?? 0) > 0 ||
                attachments().length > 0
              }
            >
              <View class="mb-2 gap-1.5">
                <If when={(props.pendingTerminalContexts?.length ?? 0) > 0}>
                  <View
                    testID="composer-terminal-contexts"
                    class="flex-row flex-wrap items-center gap-1.5"
                  >
                    <Each of={props.pendingTerminalContexts ?? []} key={(chip) => chip.id}>
                      {(chip) => (
                        <TerminalContextInlineChip
                          chip={chip()}
                          themeStyle={themeStyle()}
                          onRemove={(chipId) => props.onRemoveTerminalContext?.(chipId)}
                        />
                      )}
                    </Each>
                  </View>
                </If>
                <If when={props.pendingQuote ?? null}>
                  {(quote) => (
                    <Card
                      testID="composer-quote-preview"
                      class={
                        isCGear()
                          ? "gap-0 rounded-[2px] border-border/80 border-l-2 border-l-foreground/50 bg-muted/40 py-0 shadow-none"
                          : "gap-0 rounded-lg border-border/60 bg-muted/40 py-0 shadow-none"
                      }
                    >
                      <CardContent class="flex-row items-center gap-2 px-2.5 py-1.5">
                        <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-xs font-medium text-muted-foreground">
                            {`Quoting ${quote().author}`}
                          </Text>
                          <Text class="truncate text-xs text-foreground">
                            {quote().text.replace(/\s+/g, " ").trim()}
                          </Text>
                        </View>
                        <UiIconButton
                          icon="x"
                          size="xs"
                          accessibilityLabel="Clear quoted text"
                          onPress={() => props.onClearQuote?.()}
                          testID="composer-quote-dismiss"
                        />
                      </CardContent>
                    </Card>
                  )}
                </If>

                <If when={attachments().length > 0}>
                  <AttachmentGroup
                    class="flex-row flex-wrap items-center gap-1.5"
                    testID="composer-attachments"
                  >
                    <Each of={attachments()} key={(item) => item.id}>
                      {(item) => (
                        <>
                          <If
                            when={
                              attachmentImageSrc(item()) ??
                              (hasImagePreview(item())
                                ? `data:${item().mimeType};base64,${item().dataBase64 ?? ""}`
                                : null)
                            }
                          >
                            {(src) => (
                              <Attachment
                                size="sm"
                                state={toAttachmentState(attachmentStatuses()[item().id])}
                                class={composerAttachmentClass()}
                              >
                                <AttachmentMedia
                                  variant="image"
                                  src={src()}
                                  alt={item().name}
                                  class={cgearAttachmentMediaClass()}
                                />
                                <AttachmentContent>
                                  <AttachmentTitle text={item().name} />
                                  <If
                                    when={attachmentStatusLabel(
                                      attachmentStatuses()[item().id],
                                      item().sizeBytes,
                                    )}
                                  >
                                    {(label) => <AttachmentDescription text={label()} />}
                                  </If>
                                </AttachmentContent>
                                <AttachmentActions>
                                  <If when={attachmentStatuses()[item().id]?.status === "failed"}>
                                    <AttachmentAction
                                      icon="refresh-cw"
                                      accessibilityLabel={`Retry upload for ${item().name}`}
                                      onPress={() => retryAttachmentUpload(item().id)}
                                      class={cgearAttachmentActionClass()}
                                      testID={`composer-retry-attachment-${item().id}`}
                                    />
                                  </If>
                                  <AttachmentAction
                                    icon="x"
                                    accessibilityLabel={`Remove ${item().name}`}
                                    onPress={() => removeAttachment(item().id)}
                                    class={cgearAttachmentActionClass()}
                                  />
                                </AttachmentActions>
                                <AttachmentTrigger
                                  accessibilityLabel={`Preview ${item().name}`}
                                  testID={`composer-preview-image-${item().id}`}
                                  onPress={() => openImagePreview(item().id)}
                                />
                              </Attachment>
                            )}
                          </If>
                          <If
                            when={
                              attachmentImageSrc(item()) === null &&
                              !hasImagePreview(item())
                            }
                          >
                            <Attachment
                              size="xs"
                              state={toAttachmentState(attachmentStatuses()[item().id])}
                              class={composerAttachmentClass()}
                            >
                              <AttachmentMedia
                                variant="icon"
                                icon={
                                  attachmentStatuses()[item().id]?.status === "failed"
                                    ? "circle-alert"
                                    : null
                                }
                                class={cgearAttachmentMediaClass()}
                              >
                                <If when={attachmentStatuses()[item().id]?.status === "uploading"}>
                                  <Spinner class="size-3.5 text-muted-foreground" />
                                </If>
                                <If
                                  when={
                                    attachmentStatuses()[item().id]?.status !== "uploading" &&
                                    attachmentStatuses()[item().id]?.status !== "failed"
                                  }
                                >
                                  <UiIcon
                                    name={mediaKindIconName(
                                      classifyMediaKind(item().mimeType, item().name),
                                    )}
                                    motion={
                                      attachmentStatuses()[item().id]?.status === "ready"
                                        ? "pop"
                                        : undefined
                                    }
                                    class="size-3.5 shrink-0 tint-muted-foreground"
                                  />
                                </If>
                              </AttachmentMedia>
                              <AttachmentContent>
                                <AttachmentTitle text={item().name} />
                                <If
                                  when={attachmentStatusLabel(
                                    attachmentStatuses()[item().id],
                                    item().sizeBytes,
                                  )}
                                >
                                  {(label) => <AttachmentDescription text={label()} />}
                                </If>
                              </AttachmentContent>
                              <AttachmentActions>
                                <If when={attachmentStatuses()[item().id]?.status === "failed"}>
                                  <AttachmentAction
                                    icon="refresh-cw"
                                    accessibilityLabel={`Retry upload for ${item().name}`}
                                    onPress={() => retryAttachmentUpload(item().id)}
                                    class={cgearAttachmentActionClass()}
                                    testID={`composer-retry-attachment-${item().id}`}
                                  />
                                </If>
                                <AttachmentAction
                                  icon="x"
                                  accessibilityLabel={`Remove ${item().name}`}
                                  onPress={() => removeAttachment(item().id)}
                                  class={cgearAttachmentActionClass()}
                                />
                              </AttachmentActions>
                              <AttachmentTrigger
                                accessibilityLabel={`Preview ${item().name}`}
                                testID={`composer-preview-attachment-${item().id}`}
                                onPress={() => openImagePreview(item().id)}
                              />
                            </Attachment>
                          </If>
                        </>
                      )}
                    </Each>
                  </AttachmentGroup>
                </If>
              </View>
            </If>

          <If when={detectedSecrets().length > 0}>
            <PastedSecretChips
              registry={props.registry}
              environmentId={props.registry.activeEnvironmentId()}
              secrets={detectedSecrets()}
              pendingSecretRequest={findPasteRedirectSecretRequest(detail()?.items ?? [])}
              onRedact={handleRedactSecrets}
            />
          </If>

          <Each of={activeContextRows()} key={(row) => row.key}>
            {(row) => {
              const rowMeta = untracked(() => row());
              const rowKey = rowMeta.key;
              const rowEnvId = rowMeta.environmentId;
              const rowThreadId = rowMeta.threadId;
              const rowIme = createImeCompositionTracker();
              let rowEditorRef: RichEditorRef | undefined;
              let disposed = false;
              let selectionReady = false;
              let latestRowDraft =
                rowEnvId !== null && rowThreadId !== null
                  ? props.registry.getDraft(rowEnvId, rowThreadId)
                  : "";
              const rowSnapshot =
                rowEnvId !== null && rowThreadId !== null
                  ? getComposerSnapshot(props.registry, rowKey)
                  : null;
              let pendingRestoreFocus = rowSnapshot?.focused === true;

              const renderCitationNodeView = (nodeProps: RichNodeViewProps) => {
                const citation = computed(() =>
                  nodeAttrsToAssistantCitation(nodeProps.node.attrs),
                );
                const label = computed(() => {
                  const current = citation();
                  return current !== null ? assistantCitationLabel(current) : "Quote";
                });
                const hasComment = computed(() =>
                  Boolean(citation()?.comment?.trim()),
                );
                const openEditor = () => {
                  const current = citation();
                  if (current === null) return;
                  inlineCitationEditor.set({
                    contextKey: rowKey,
                    citation: current,
                    anchorBounds: null,
                    removeOnCancel: false,
                    updateAttributes: (attrs) => {
                      nodeProps.updateAttributes(attrs);
                      queueMicrotask(() => syncFromEditor());
                    },
                    deleteNode: () => {
                      nodeProps.deleteNode();
                      queueMicrotask(() => {
                        syncFromEditor();
                        rowEditor.focus();
                      });
                    },
                  });
                };

                return (
                  <View
                    testID="composer-inline-citation"
                    class={
                      isCGear()
                        ? "mx-0.5 inline-flex flex-row items-center gap-1 rounded-[2px] border border-border/85 bg-muted/60 px-1.5 py-0.5 align-middle"
                        : "mx-0.5 inline-flex flex-row items-center gap-1 rounded-md border border-border/70 bg-muted/70 px-1.5 py-0.5 align-middle"
                    }
                    classList={{
                      "ring-2 ring-primary/60 border-primary/50": !isCGear() && nodeProps.selected,
                      "ring-1 ring-foreground/55 border-foreground/60": isCGear() && nodeProps.selected,
                    }}
                  >
                    <View
                      role="button"
                      focusable
                      accessibilityLabel={`Edit citation: ${label()}`}
                      testID="composer-inline-citation-edit"
                      onPress={openEditor}
                      class={
                        isCGear()
                          ? "flex-row items-center gap-1 rounded-[1px] hover:opacity-85 active:opacity-75"
                          : "flex-row items-center gap-1 rounded-sm hover:opacity-85 active:opacity-75"
                      }
                    >
                      <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
                      <Text
                        class="max-w-44 truncate text-xs font-medium text-foreground"
                        testID="composer-inline-citation-label"
                      >
                        {label()}
                      </Text>
                      <If when={hasComment()}>
                        <View
                          class={
                            isCGear()
                              ? "size-1.5 shrink-0 bg-foreground"
                              : "size-1.5 shrink-0 rounded-full bg-primary"
                          }
                          style={statusMarkStyle(themeStyle(), 6)}
                          testID="composer-inline-citation-comment-dot"
                        />
                      </If>
                    </View>
                    <View
                      role="button"
                      focusable
                      accessibilityLabel="Remove citation"
                      testID="composer-inline-citation-remove"
                      onPress={() => {
                        nodeProps.deleteNode();
                        queueMicrotask(() => {
                          syncFromEditor();
                          rowEditor.focus();
                        });
                      }}
                      class={
                        isCGear()
                          ? "ml-0.5 items-center justify-center rounded-[1px] p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                          : "ml-0.5 items-center justify-center rounded-sm p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                      }
                    >
                      <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
                    </View>
                  </View>
                );
              };

              const renderContextChipNodeView = (nodeProps: RichNodeViewProps) => {
                const chip = computed(() =>
                  nodeAttrsToContextChip(nodeProps.node.attrs),
                );
                const isThread = computed(() => chip()?.kind === "thread");
                const fullLabel = computed(() => {
                  const current = chip();
                  if (current === null) return "";
                  return current.label;
                });
                const displayLabel = computed(() =>
                  middleTruncateChipLabel(fullLabel(), 36),
                );
                const activateChip = () => {
                  const current = chip();
                  if (current === null) return;
                  if (current.kind === "file") {
                    props.onOpenFile?.(current.path);
                    return;
                  }
                  const envId = (current.environmentId || props.registry.activeEnvironmentId()) as
                    | EnvironmentId
                    | null;
                  if (envId === null) return;
                  const target = threads().find((t) => t.id === current.threadId);
                  if (target !== undefined) {
                    props.registry.selectEnvironmentProjectThread(
                      envId,
                      target.projectId,
                      target.id,
                    );
                  }
                };
                const removeChip = () => {
                  nodeProps.deleteNode();
                  queueMicrotask(() => {
                    syncFromEditor();
                    rowEditor.focus();
                  });
                };

                return (
                  <View
                    testID="composer-context-chip"
                    class={
                      isCGear()
                        ? "mx-0.5 inline-flex flex-row items-center gap-1 rounded-[2px] border border-border/85 bg-muted/60 px-1.5 py-0.5 align-middle"
                        : "mx-0.5 inline-flex flex-row items-center gap-1 rounded-md border border-border/70 bg-muted/70 px-1.5 py-0.5 align-middle"
                    }
                    classList={{
                      "ring-2 ring-primary/60 border-primary/50": !isCGear() && nodeProps.selected,
                      "ring-1 ring-foreground/55 border-foreground/60": isCGear() && nodeProps.selected,
                    }}
                  >
                    <View
                      role="button"
                      focusable
                      accessibilityLabel={
                        isThread()
                          ? `Open thread: ${fullLabel()}`
                          : `Open file: ${chip()?.path ?? fullLabel()}`
                      }
                      testID={
                        isThread()
                          ? "composer-context-chip-thread"
                          : "composer-context-chip-file"
                      }
                      onPress={activateChip}
                      class="flex-row items-center gap-1 rounded-sm hover:opacity-85 active:opacity-75"
                    >
                      <UiIcon
                        name={isThread() ? "messageSquare" : "fileCode"}
                        class="size-3 shrink-0 tint-muted-foreground"
                      />
                      <Text
                        class="max-w-44 truncate text-xs font-medium text-foreground"
                        testID="composer-context-chip-label"
                      >
                        {displayLabel()}
                      </Text>
                    </View>
                    <View
                      role="button"
                      focusable
                      accessibilityLabel={
                        isThread()
                          ? `Remove thread reference ${fullLabel()}`
                          : `Remove file reference ${fullLabel()}`
                      }
                      testID="composer-context-chip-remove"
                      onPress={removeChip}
                      class="ml-0.5 items-center justify-center rounded-sm p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                    >
                      <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
                    </View>
                  </View>
                );
              };

              const keyPlugin = new RichEditorPlugin("composerKeys");
              keyPlugin.capturing = true;
              keyPlugin.captureKeys(
                ["Enter", "ArrowUp", "ArrowDown", "Tab", "Escape"],
                (key) => {
                  if (disposed || rowIme.isComposing() || untracked(() => imeComposing())) {
                    return false;
                  }
                  if (key === "Enter") {
                    if (untracked(() => stashMenuOpen())) {
                      const idx = untracked(() => activeStashIndex());
                      if (idx >= 0) void restoreStashedDraft(idx);
                      return true;
                    }
                    if (untracked(() => mentionMenuOpen())) {
                      acceptMention();
                      return true;
                    }
                    submitFromKeyboard(rowKey);
                    return true;
                  }
                  if (key === "ArrowUp") {
                    if (untracked(() => stashMenuOpen())) {
                      moveStashHighlight(-1);
                      return true;
                    }
                    if (untracked(() => mentionMenuOpen())) {
                      moveMention(-1);
                      return true;
                    }
                    if (untracked(() => historyUpArmed())) {
                      return navigateHistory("up");
                    }
                    return false;
                  }
                  if (key === "ArrowDown") {
                    if (untracked(() => stashMenuOpen())) {
                      moveStashHighlight(1);
                      return true;
                    }
                    if (untracked(() => mentionMenuOpen())) {
                      moveMention(1);
                      return true;
                    }
                    if (untracked(() => historyDownArmed())) {
                      return navigateHistory("down");
                    }
                    return false;
                  }
                  if (key === "Tab") {
                    if (untracked(() => mentionMenuOpen())) {
                      acceptMention();
                      return true;
                    }
                    return false;
                  }
                  if (key === "Escape") {
                    if (untracked(() => stashMenuOpen())) {
                      closeStashPanel(true);
                      return true;
                    }
                    if (untracked(() => mentionMenuOpen())) {
                      dismissCompletion();
                      return true;
                    }
                    return false;
                  }
                  return false;
                },
              );

              const rowEditor = createRichEditor({
                extensions: createComposerExtensions({
                  renderCitationNodeView,
                  renderContextChipNodeView,
                }),
                plugins: [
                  keyPlugin,
                  richKeymap({ "Shift-Enter": command("splitBlock") }),
                ],
                doc: deserializeDraftToComposerDoc(latestRowDraft),
              });

              const syncFromEditor = () => {
                if (disposed || rowEnvId === null || rowThreadId === null) return;
                const doc = rowEditor.getJSON();
                const value = serializeComposerDocToDraft(doc);
                if (value === latestRowDraft) return;
                const sel = rowEditor.selection;
                const headPos = typeof sel.head === "number" ? sel.head : getComposerDocEndPos(doc);
                const cursorOffset = selectionPosToTextOffset(doc, headPos);
                const afterChip = isPosImmediatelyAfterContextChip(doc, headPos);
                latestRowDraft = value;
                if (value.length > 0) {
                  props.onUserInputActivity?.(rowEnvId, rowThreadId);
                }
                if (currentComposerKey() === rowKey) {
                  if (untracked(() => stashPanelOpen())) {
                    stashPanelOpen.set(false);
                    getComposerSnapshot(props.registry, rowKey).stashPanelOpen = false;
                  }
                  dismissedCompletionKey.set(null);
                  if (untracked(() => historyIndex()) !== -1) {
                    resetHistoryNavigation();
                  }
                  cursorAfterContextChip.set(afterChip);
                  composerSelection.set({ start: cursorOffset, end: cursorOffset });
                  draft.set(value);
                  draftKey.set(rowKey);
                }
                if (!rowIme.isComposing()) {
                  void props.registry
                    .setDraft(rowEnvId, rowThreadId, value)
                    .catch((persistError) => {
                      if (currentComposerKey() === rowKey) {
                        error.set(describeError(persistError));
                      }
                    });
                }
              };

              const applyRowSelection = (range: SelectionRange | null) => {
                if (disposed || range === null) return;
                const doc = rowEditor.getJSON();
                const currentText =
                  currentComposerKey() === rowKey ? untracked(() => draft()) : latestRowDraft;
                const clamped = clampSelectionRange(range, currentText.length);
                if (currentComposerKey() === rowKey) {
                  composerSelection.set(clamped);
                }
                const anchor = textOffsetToSelectionPos(doc, clamped.start);
                const head = textOffsetToSelectionPos(doc, clamped.end);
                rowEditor.run(setTextSelection(anchor, head));
              };

              const setRowDraftContent = (value: string) => {
                if (disposed) return;
                if (value === latestRowDraft) return;
                latestRowDraft = value;
                rowEditor.setContent(deserializeDraftToComposerDoc(value));
              };

              const rowHandle: ComposerEditorHandle = {
                focus: () => {
                  if (!disposed) {
                    rowEditorRef?.focus();
                    rowEditor.focus();
                  }
                },
                blur: () => {
                  if (!disposed) {
                    rowEditorRef?.blur();
                    rowEditor.blur();
                  }
                },
                setSelection: (start, end) => {
                  applyRowSelection({ start, end });
                },
                commitComposition: () => {
                  // NSH RichEditor manages IME commit state natively; clear local tracker.
                  rowIme.reset();
                  if (currentComposerKey() === rowKey) imeComposing.set(false);
                },
                insertCitation: (citation, options) => {
                  if (disposed || rowEnvId === null || rowThreadId === null) return;
                  const beforeDoc = rowEditor.getJSON();
                  const selFrom =
                    typeof rowEditor.selection.from === "number"
                      ? rowEditor.selection.from
                      : getComposerDocEndPos(beforeDoc);
                  const needsLeadingSpace = shouldInsertLeadingSpaceBeforeCitation(
                    beforeDoc,
                    selFrom,
                  );
                  const insertedPos = selFrom + (needsLeadingSpace ? 1 : 0);
                  const nodes: RichNodeJSON[] = [];
                  if (needsLeadingSpace) nodes.push({ type: "text", text: " " });
                  nodes.push(createAssistantCitationNode(citation));
                  nodes.push({ type: "text", text: " " });
                  rowEditor.insertContent(nodes);
                  syncFromEditor();
                  rowEditor.focus();
                  rowEditorRef?.focus();

                  if (options?.openComment === true) {
                    const liveCitation = citation;
                    inlineCitationEditor.set({
                      contextKey: rowKey,
                      citation: liveCitation,
                      anchorBounds: options.sourceBounds ?? null,
                      removeOnCancel: true,
                      updateAttributes: (attrs) => {
                        if (disposed) return;
                        const nextComment =
                          typeof attrs.comment === "string" && attrs.comment.trim() !== ""
                            ? attrs.comment.trim()
                            : null;
                        rowEditor.run(setNodeAttribute(insertedPos, "comment", nextComment));
                        queueMicrotask(() => syncFromEditor());
                      },
                      deleteNode: () => {
                        if (disposed) return;
                        rowEditor.run(deleteRange({ from: insertedPos, to: insertedPos + 1 }));
                        queueMicrotask(() => {
                          syncFromEditor();
                          rowEditor.focus();
                        });
                      },
                    });
                  }
                },
                replaceRangeWithContextChip: (rangeStart, rangeEnd, chip, trailingSpace = true) => {
                  if (disposed || rowEnvId === null || rowThreadId === null) return false;
                  const doc = rowEditor.getJSON();
                  const wireText = serializeComposerDocToWireText(doc);
                  const from = textOffsetToSelectionPos(doc, rangeStart);
                  const hasNextSpace = trailingSpace && wireText[rangeEnd] === " ";
                  const to = textOffsetToSelectionPos(
                    doc,
                    hasNextSpace ? rangeEnd + 1 : rangeEnd,
                  );
                  const nodes: RichNodeJSON[] = [createContextChipNode(chip)];
                  if (trailingSpace) {
                    nodes.push({ type: "text", text: " " });
                  }
                  let ok = rowEditor.run(
                    insertContentAt({ from, to }, nodes, { updateSelection: true }),
                  );
                  if (!ok) {
                    const deleted = rowEditor.run(deleteRange({ from, to }));
                    rowEditor.run(setTextSelection(from, from));
                    ok = deleted && rowEditor.insertContent(nodes);
                  }
                  if (!ok) return false;
                  syncFromEditor();
                  const nextDoc = rowEditor.getJSON();
                  const headPos =
                    typeof rowEditor.selection.head === "number"
                      ? rowEditor.selection.head
                      : getComposerDocEndPos(nextDoc);
                  const cursorOffset = selectionPosToTextOffset(nextDoc, headPos);
                  if (currentComposerKey() === rowKey) {
                    cursorAfterContextChip.set(isPosImmediatelyAfterContextChip(nextDoc, headPos));
                    composerSelection.set({ start: cursorOffset, end: cursorOffset });
                    persistComposerSelection(props.registry, rowKey, {
                      start: cursorOffset,
                      end: cursorOffset,
                    });
                  }
                  rowEditor.focus();
                  rowEditorRef?.focus();
                  return true;
                },
              };

              composerInput = rowHandle;
              props.onVimHandle?.({
                focus: () => rowHandle.focus(),
                blur: () => rowHandle.blur(),
                hasActiveMenu: () =>
                  untracked(
                    () =>
                      mentionMenuOpen() ||
                      stashMenuOpen() ||
                      inlineCitationEditor() !== null ||
                      editingQueuedRunId() !== null ||
                      activeImagePreview() !== null,
                  ),
                isComposing: () => untracked(() => imeComposing()),
              });
              activeRowKey = rowKey;
              activeRowSyncSelection = applyRowSelection;
              activeRowSetDraft = setRowDraftContent;

              queueMicrotask(() => {
                if (disposed) return;
                if (rowSnapshot !== null) {
                  if (rowSnapshot.selection !== null) {
                    applyRowSelection(rowSnapshot.selection);
                  }
                  if (pendingRestoreFocus && currentComposerKey() === rowKey) {
                    pendingRestoreFocus = false;
                    rowHandle.focus();
                  }
                }
                selectionReady = true;
              });

              cleanup(() => {
                disposed = true;
                rowIme.reset();
                keyPlugin.dispose();
                rowEditor.dispose();
                if (composerInput === rowHandle) {
                  props.onEditorFocus?.(null);
                  props.onVimHandle?.(null);
                  composerInput = undefined;
                }
                if (activeRowKey === rowKey) {
                  activeRowKey = null;
                  activeRowSyncSelection = null;
                  activeRowSetDraft = null;
                  cursorAfterContextChip.set(false);
                  imeComposing.set(false);
                  composerFocusWithin.set(false);
                  editorFocused.set(false);
                }
              });

              return (
                <RichEditor
                  ref={(el) => {
                    rowEditorRef = el;
                  }}
                  editor={rowEditor}
                  placeholder={sendHint().placeholder}
                  showOnlyCurrent={false}
                  autoCorrect={false}
                  autoCapitalize="sentences"
                  pasteMaxSize={MAX_ATTACHMENT_BYTES}
                  onFocus={() => {
                    if (disposed) return;
                    props.onEditorFocus?.(rowHandle);
                    if (rowSnapshot !== null) rowSnapshot.focused = true;
                    if (currentComposerKey() === rowKey) {
                      composerFocusWithin.set(true);
                      editorFocused.set(true);
                    }
                  }}
                  onBlur={() => {
                    if (!disposed && composerInput === rowHandle) props.onEditorFocus?.(null);
                    if (!disposed && rowSnapshot !== null && currentComposerKey() === rowKey) {
                      rowSnapshot.focused = false;
                    }
                    if (currentComposerKey() === rowKey) {
                      composerFocusWithin.set(false);
                      editorFocused.set(false);
                    }
                  }}
                  onChange={() => {
                    syncFromEditor();
                  }}
                  onSelectionChange={({ selection }) => {
                    if (disposed || rowSnapshot === null || !selectionReady) return;
                    const doc = rowEditor.getJSON();
                    const start = selectionPosToTextOffset(doc, selection.from);
                    const end = selectionPosToTextOffset(doc, selection.to);
                    if (
                      !rowSnapshot.selectionLoaded &&
                      !rowSnapshot.selectionDirty &&
                      start === 0 &&
                      end === 0
                    ) {
                      return;
                    }
                    if (currentComposerKey() === rowKey) {
                      cursorAfterContextChip.set(
                        selection.from === selection.to &&
                          isPosImmediatelyAfterContextChip(doc, selection.to),
                      );
                      composerSelection.set({ start, end });
                    }
                    persistComposerSelection(props.registry, rowKey, { start, end });
                  }}
                  onCompositionChange={({ composing }) => {
                    if (disposed) return;
                    const { ended } = rowIme.update({ composing, text: "" });
                    if (composing && rowEnvId !== null && rowThreadId !== null) {
                      props.onUserInputActivity?.(rowEnvId, rowThreadId);
                    }
                    if (currentComposerKey() === rowKey) {
                      imeComposing.set(rowIme.isComposing());
                    }
                    if (ended && rowEnvId !== null && rowThreadId !== null) {
                      syncFromEditor();
                      void props.registry
                        .setDraft(rowEnvId, rowThreadId, latestRowDraft)
                        .catch((persistError) => {
                          if (currentComposerKey() === rowKey) {
                            error.set(describeError(persistError));
                          }
                        });
                    }
                  }}
                  onPasteFiles={({ paste }) => {
                    if (disposed) return;
                    const normalized = normalizeRichEditorPasteFiles(paste);
                    if (
                      normalized.files.length === 0 &&
                      normalized.errors.length === 0 &&
                      normalized.uris.length === 0
                    ) {
                      return;
                    }
                    const originKey = rowKey !== "__none__" ? rowKey : currentComposerKey();
                    if (originKey === null || originKey === "__none__") return;
                    const envId = rowEnvId ?? props.registry.activeEnvironmentId();
                    void handleNormalizedAttachmentEvent(originKey, envId, normalized);
                  }}
                  classes={{
                    root: "w-full bg-transparent text-sm leading-relaxed text-foreground focus:outline-none",
                    content: "min-h-10 p-0",
                    placeholder: "text-sm text-muted-foreground",
                    nodes: {
                      paragraph: "m-0 text-sm leading-relaxed text-foreground",
                    },
                  }}
                  style={{ minHeight: 40, maxHeight: 160 }}
                  testID="composer-input"
                />
              );
            }}
          </Each>

          <View class="mt-2 min-w-0 flex-row flex-wrap items-center gap-1.5" testID="composer-toolbar">
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiIconButton
                  icon="paperclip"
                  size="sm"
                  active={attachPanelOpen()}
                  accessibilityLabel={
                    attachments().length > 0
                      ? `Attach files (${attachments().length} attached)`
                      : "Attach files"
                  }
                  onPress={() => attachPanelOpen.update((open) => !open)}
                  style={isCGear() ? { borderRadius: 2 } : undefined}
                  testID="composer-attach"
                />
              }
            >
              <TooltipContent text="Attach files" />
            </Tooltip>
            <If when={stashedDrafts().length > 0 || stashPanelOpen()}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant={stashPanelOpen() ? "secondary" : "ghost"}
                    size="xs"
                    leading={
                      <UiIcon
                        name="bookmark"
                        class={
                          stashPanelOpen()
                            ? "size-3.5 shrink-0 tint-foreground"
                            : "size-3.5 shrink-0 tint-muted-foreground"
                        }
                      />
                    }
                    accessibilityLabel={
                      stashPanelOpen() ? "Hide stashed drafts" : "Show stashed drafts"
                    }
                    accessibilityState={{ selected: stashPanelOpen() }}
                    onPress={toggleStashPanel}
                    testID="composer-stash-draft"
                    class={isCGear() ? "h-7 gap-1 rounded-[2px] px-1.5" : "h-7 gap-1 rounded-md px-1.5"}
                  >
                    <If when={stashedDrafts().length > 0}>
                      <Text
                        testID="composer-stash-count"
                        class="text-xs font-mono tabular-nums"
                        classList={{
                          "text-foreground": stashPanelOpen(),
                          "text-muted-foreground": !stashPanelOpen(),
                        }}
                      >
                        {`${stashedDrafts().length}`}
                      </Text>
                    </If>
                  </Button>
                }
              >
                <TooltipContent text={stashPanelOpen() ? "Hide stashed drafts" : "Stashed drafts"} />
              </Tooltip>
            </If>
            <If when={activeTopicInfo() === null || activeTopicInfo()!.topic.leadMode === "full"}>
              <If when={runtimeWarningLabel()}>
                {(label) => (
                  <View
                    testID="composer-permission-pill"
                    class="h-6 shrink-0 flex-row items-center gap-1 px-1"
                  >
                    <UiIcon
                      name="shield"
                      class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400"
                    />
                    <Text class="text-xs font-medium text-amber-700 dark:text-amber-300">
                      {label()}
                    </Text>
                  </View>
                )}
              </If>
            </If>

            <View class="min-w-0 flex-1" />

            <ModelPicker
              registry={props.registry}
              selection={modelSelection()}
              onSelect={changeModel}
              disabled={activeThread() === null}
              effortOptionId={effortState()?.optionId}
              effortValues={effortState()?.values}
              effortValue={effortState()?.value}
              onSelectEffort={(val) => changeThinking(val)}
              modelOptions={modelOptions().length > 0 ? modelOptions() : undefined}
              selectedOptions={selectedOptionsMap()}
              onChangeModelOption={changeModelOption}
              runtimeMode={runtimeValue()}
              allowedRuntimeModes={allowedRuntimeModes()}
              onSelectRuntimeMode={(mode) => changeRuntimeMode(mode)}
            />

            <If when={running() && hasContent() && supportsActiveSteering()}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant="outline"
                    size="xs"
                    leading={
                      <UiIcon
                        name={effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                        class={
                          isCGear()
                            ? "size-3 shrink-0 tint-foreground"
                            : "size-3 shrink-0 tint-muted-foreground"
                        }
                      />
                    }
                    label={effectiveRunningMode() === "steer" ? "Steer" : "Queue"}
                    accessibilityLabel={
                      effectiveRunningMode() === "steer"
                        ? "Switch to queue mode"
                        : "Switch to steer mode"
                    }
                    onPress={() =>
                      runningSendMode.update((m) => (m === "steer" ? "queue" : "steer"))
                    }
                    testID="composer-run-mode-toggle"
                    class={
                      isCGear()
                        ? "h-6 shrink-0 gap-1 rounded-[2px] border-border/85 bg-muted/45 px-2 text-xs font-medium text-foreground/85 shadow-none hover:bg-accent/75 hover:text-foreground"
                        : "h-6 shrink-0 gap-1 rounded-full border-border/70 bg-muted/50 px-2 text-xs font-medium text-muted-foreground hover:bg-accent/70 hover:text-foreground"
                    }
                  />
                }
              >
                <TooltipContent
                  text={
                    effectiveRunningMode() === "steer"
                      ? "Switch to queue mode"
                      : "Switch to steer mode"
                  }
                />
              </Tooltip>
            </If>

            <If when={running() && hasContent()}>
              <If
                when={
                  activeRunningRunId() !== null &&
                  stopRequestedForRunId() === activeRunningRunId()
                }
              >
                <UiButton
                  size="xs"
                  variant="danger"
                  label={forceStopping() ? "Stopping…" : "Force stop"}
                  disabled={forceStopping()}
                  busy={forceStopping()}
                  accessibilityLabel="Force stop generation"
                  onPress={() => void forceStopRun()}
                  class={isCGear() ? "rounded-[2px] shadow-none" : undefined}
                  testID="composer-force-stop"
                />
              </If>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiIconButton
                    icon="square"
                    iconMotion="pulse"
                    size="sm"
                    tone="danger"
                    accessibilityLabel="Stop generation"
                    disabled={busyAction() !== null}
                    onPress={() => void stopRun()}
                    style={isCGear() ? { borderRadius: 2 } : undefined}
                    testID="composer-stop"
                  />
                }
              >
                <TooltipContent text="Stop generation" />
              </Tooltip>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant="default"
                    size="icon-sm"
                    disabled={
                      busyAction() !== null ||
                      pendingImages() > 0 ||
                      promptLengthValidation().level === "error" ||
                      (effectiveRunningMode() === "steer"
                        ? !hasComposerDocContent(deserializeDraftToComposerDoc(draft()))
                        : !hasContent())
                    }
                    accessibilityLabel={sendHint().primaryLabel}
                    onPress={() => {
                      if (attachments().length === 0 && parseSideChatCommand(draft().trim()) !== null) {
                        void runAction("send");
                        return;
                      }
                      void runAction(effectiveRunningMode() === "steer" ? "steer" : "queue");
                    }}
                    testID={
                      effectiveRunningMode() === "steer" ? "composer-steer" : "composer-queue"
                    }
                    class={
                      isCGear()
                        ? `size-7 shrink-0 rounded-none ${CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS}`
                        : "size-7 shrink-0 rounded-full shadow-sm"
                    }
                    style={composerKeycapChamfer()}
                  >
                    <UiIcon
                      name={effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                      class={
                        isCGear()
                          ? busyAction() !== null ||
                            pendingImages() > 0 ||
                            promptLengthValidation().level === "error" ||
                            (effectiveRunningMode() === "steer"
                              ? !hasComposerDocContent(deserializeDraftToComposerDoc(draft()))
                              : !hasContent())
                            ? "size-3.5 shrink-0 tint-muted-foreground"
                            : "size-3.5 shrink-0 tint-background"
                          : "size-3.5 shrink-0 tint-primary-foreground"
                      }
                    />
                  </Button>
                }
              >
                <TooltipContent text={sendHint().primaryLabel} />
              </Tooltip>
            </If>

            <If when={running() && !hasContent()}>
              <If
                when={
                  activeRunningRunId() !== null &&
                  stopRequestedForRunId() === activeRunningRunId()
                }
              >
                <UiButton
                  size="xs"
                  variant="danger"
                  label={forceStopping() ? "Stopping…" : "Force stop"}
                  disabled={forceStopping()}
                  busy={forceStopping()}
                  accessibilityLabel="Force stop generation"
                  onPress={() => void forceStopRun()}
                  class={isCGear() ? "rounded-[2px] shadow-none" : undefined}
                  testID="composer-force-stop"
                />
              </If>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant="destructive"
                    size="icon-sm"
                    disabled={busyAction() !== null}
                    accessibilityLabel="Stop generation"
                    onPress={() => void stopRun()}
                    testID="composer-stop"
                    class={
                      isCGear()
                        ? "size-7 shrink-0 rounded-none bg-red-600/90 shadow-none hover:bg-red-600 dark:bg-red-500/90 dark:hover:bg-red-500"
                        : "size-7 shrink-0 rounded-full bg-red-600/90 shadow-sm hover:bg-red-600 dark:bg-red-500/90 dark:hover:bg-red-500"
                    }
                    style={composerKeycapChamfer()}
                  >
                    <UiIcon name="square" motion="pulse" class="size-3 shrink-0 tint-white" />
                  </Button>
                }
              >
                <TooltipContent text="Stop generation" />
              </Tooltip>
            </If>

            <If when={!running()}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant="default"
                    size="icon-sm"
                    disabled={!canSend()}
                    accessibilityLabel={sendHint().primaryLabel}
                    accessibilityState={{
                      busy: busyAction() === "send",
                      disabled: !canSend(),
                    }}
                    onPress={() => void runAction("send")}
                    testID="composer-send"
                    class={
                      isCGear()
                        ? `size-7 shrink-0 rounded-none ${CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS}`
                        : "size-7 shrink-0 rounded-full shadow-sm"
                    }
                    style={composerKeycapChamfer()}
                  >
                    <If when={busyAction() === "send"}>
                      <Spinner
                        class={
                          isCGear()
                            ? "size-3.5 text-background"
                            : "size-3.5 text-primary-foreground"
                        }
                      />
                    </If>
                    <If when={busyAction() !== "send"}>
                      <UiIcon
                        name="arrowUp"
                        class={
                          isCGear()
                            ? canSend()
                              ? "size-3.5 shrink-0 tint-background"
                              : "size-3.5 shrink-0 tint-muted-foreground"
                            : "size-3.5 shrink-0 tint-primary-foreground"
                        }
                      />
                    </If>
                  </Button>
                }
              >
                <TooltipContent text={sendHint().primaryLabel} />
              </Tooltip>
            </If>
          </View>

          <If when={promptLengthValidation().message !== null}>
            <If when={promptLengthValidation().level === "error"}>
              <Alert
                variant="destructive"
                role="alert"
                testID="composer-prompt-length-validation"
                class="mt-1.5 rounded-md border-red-500/30 bg-red-500/10 px-2 py-1"
              >
                <AlertDescription
                  description={promptLengthValidation().message ?? ""}
                  class="text-xs text-red-700 dark:text-red-300"
                />
              </Alert>
            </If>
            <If when={promptLengthValidation().level !== "error"}>
              <View
                role="status"
                testID="composer-prompt-length-validation"
                class="mt-1.5 flex-row items-center gap-1.5"
              >
                <Text class="text-xs text-amber-800 dark:text-amber-300">
                  {promptLengthValidation().message ?? ""}
                </Text>
              </View>
            </If>
          </If>

          <If when={preparingWorktree()}>
            <View
              role="status"
              testID="composer-preparing-worktree"
              class="mt-1 flex-row items-center gap-1.5"
            >
              <Spinner class="size-3 shrink-0 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Preparing worktree…</Text>
            </View>
          </If>

          <If
            when={
              promptLengthValidation().level !== "error" &&
              (sendHint().blockedReason !== null || sendHint().modeHint !== null)
            }
          >
            <View testID="composer-send-hint" class="mt-1 flex-row items-center gap-1.5">
              <Text
                class={
                  sendHint().blockedReason !== null
                    ? "text-xs text-amber-800 dark:text-amber-300"
                    : "text-xs text-muted-foreground"
                }
              >
                {sendHint().blockedReason ?? sendHint().modeHint ?? ""}
              </Text>
            </View>
          </If>
          </View>
        </View>

        <If when={props.embedded !== true}>
          <BranchToolbar registry={props.registry} />
        </If>
      </View>

      <If when={inlineCitationEditor()}>
        {(editorState) => (
          <AssistantCitationCommentEditor
            citation={editorState().citation}
            open={true}
            mode={editorState().anchorBounds !== null ? "popover" : "dialog"}
            anchorBounds={editorState().anchorBounds}
            themeStyle={themeStyle()}
            onOpenChange={(open) => {
              if (!open) inlineCitationEditor.set(null);
            }}
            onSave={(comment) => {
              const trimmed = comment.trim();
              editorState().updateAttributes({
                comment: trimmed !== "" ? trimmed : null,
              });
              inlineCitationEditor.set(null);
            }}
            onSaveAndSend={(comment) => {
              const trimmed = comment.trim();
              editorState().updateAttributes({
                comment: trimmed !== "" ? trimmed : null,
              });
              inlineCitationEditor.set(null);
              queueMicrotask(() => submitFromKeyboard(editorState().contextKey));
            }}
            onCancel={
              editorState().removeOnCancel
                ? () => {
                    editorState().deleteNode();
                    inlineCitationEditor.set(null);
                  }
                : undefined
            }
            onRestoreFocus={() => composerInput?.focus()}
          />
        )}
      </If>

      <AttachmentPreviewDialog
        open={activeImagePreview() !== null}
        items={previewItems()}
        initialIndex={activeImagePreview()?.index ?? 0}
        registry={props.registry}
        onOpenFile={props.onOpenFile}
        onClose={() => imagePreviewState.set(null)}
      />
    </View>
  );
}
