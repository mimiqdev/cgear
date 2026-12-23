import type { InputRef, ScrollRef } from "nsh";
import { cleanup, computed, effect, Image, keymap, Picker, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  ChatAttachment,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { BranchToolbar } from "./BranchToolbar";
import { ModelPicker } from "./ModelPicker";
import { UiIcon, UiIconButton } from "./icons";
import {
  RUNTIME_MODES,
  currentEffortValue,
  describeError,
  dispatchChecked,
  effectiveRuntimeModeCeiling,
  environmentById,
  findModelInfo,
  findModelInfoForSelection,
  formatBytes,
  primaryEffortOption,
  runtimeModeAllowed,
  withModelOption,
} from "./logic";
import {
  MAX_ATTACHMENT_BYTES,
  PICKER_UNAVAILABLE_FILES_MESSAGE,
  PICKER_UNAVAILABLE_IMAGES_MESSAGE,
  type AttachmentUploadStatus,
  type WebFileLike,
  attachmentSendBlockReason,
  attachmentStatusLabel,
  basenameOf,
  classifyAttachmentFile,
  describeUploadFailure,
  failedDocumentUploadBanner,
  formatAttachmentRejectionSummary,
  guessMimeTypeForName,
  isSupportedRasterImageMimeType,
  parseDataUrlBase64,
  resolveFileAttachmentMimeType,
  sanitizeAttachmentName,
  stripInlineBinary,
  validatePickedFile,
} from "./composerAttachments";
import {
  type ComposerSlashCommandItem,
  applyComposerCompletion,
  completionSearchKey,
  computeCompletionScrollOffset,
  detectComposerCompletionTrigger,
  dismissedCompletionToken,
  getAvailableSlashCommands,
  inferCursorAfterTextChange,
  resolveCompletionActiveIndex,
} from "./composerCompletion";
import {
  MAX_SENT_HISTORY,
  type SelectionRange,
  appendSentHistory,
  clampSelectionRange,
  composerContextKey,
  createImeCompositionTracker,
  getComposerSnapshot,
  hydrateComposerSnapshot,
  isImeComposingKeyEvent,
  persistComposerList,
  persistComposerSelection,
} from "./composerDraftState";
import { UiButton, UiErrorBanner } from "./primitives";

export interface ChatComposerProps {
  registry: ClientRegistry;
  threadId?: ThreadId | null;
  embedded?: boolean;
  pendingQuote?: { text: string; author: string } | null;
  onClearQuote?: () => void;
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

type CompletionEntry =
  | { id: string; kind: "slash-command"; item: ComposerSlashCommandItem }
  | { id: string; kind: "path"; item: MentionSuggestion };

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

interface WebClipboardItemLike {
  type?: string;
  getAsFile?: () => WebFileLike | null;
}

interface WebClipboardDataLike {
  items?: ArrayLike<WebClipboardItemLike> | null;
  files?: ArrayLike<WebFileLike> | null;
}

interface WebPasteEventLike {
  clipboardData?: WebClipboardDataLike | null;
  preventDefault?: () => void;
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
  addEventListener?: (type: string, fn: (event: unknown) => void) => void;
  removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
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

function extractClipboardImageFiles(event: WebPasteEventLike): WebFileLike[] {
  const files: WebFileLike[] = [];
  const seen = new Set<WebFileLike>();
  const push = (file: WebFileLike | null | undefined) => {
    if (file === null || file === undefined) return;
    if (classifyAttachmentFile(file) !== "image") return;
    if (seen.has(file)) return;
    seen.add(file);
    files.push(file);
  };

  const items = event.clipboardData?.items;
  if (items !== null && items !== undefined) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === null || item === undefined) continue;
      if (classifyAttachmentFile({ type: item.type }) !== "image") continue;
      push(item.getAsFile?.());
    }
  }

  if (files.length === 0) {
    const clipboardFiles = event.clipboardData?.files;
    if (clipboardFiles !== null && clipboardFiles !== undefined) {
      for (let index = 0; index < clipboardFiles.length; index += 1) {
        push(clipboardFiles[index]);
      }
    }
  }

  return files;
}

function readFileAsDataUrl(
  globals: WebHostGlobals,
  file: WebFileLike,
  failureLabel: string,
): Promise<string> {
  if (!globals.FileReader && file.arrayBuffer) {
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

export function ChatComposer(props: ChatComposerProps) {
  const draft = signal("");
  const draftKey = signal<string | null>(null);
  const busyByContext = signal<Record<string, string | null>>({});
  const error = signal<string | null>(null);
  const stashedDrafts = signal<string[]>([]);
  const stashPanelOpen = signal(false);
  const runningSendMode = signal<"steer" | "queue">("steer");
  const sentHistory = signal<string[]>([]);
  const historyIndex = signal<number>(-1);
  const historyDraft = signal("");
  const composerFocusWithin = signal(false);
  const imeComposing = signal(false);
  const queuedEditIme = createImeCompositionTracker();

  // Attachments state
  const attachments = signal<ChatAttachment[]>([]);
  const attachmentStatuses = signal<Record<string, AttachmentUploadStatus>>({});
  const attachPanelOpen = signal(false);
  const attachTab = signal<"file" | "image">("file");
  const attachFilePath = signal("");
  const attachImageData = signal("");
  const attachImageName = signal("");
  const attachError = signal<string | null>(null);
  const pendingUploadSources = new Map<
    string,
    { file?: WebFileLike; dataBase64?: string; name: string; mimeType: string; sizeBytes?: number }
  >();
  let attachmentContextGeneration = 0;
  let hydrationGeneration = 0;
  const pendingImages = signal(0);
  const trackImages = async (work: () => Promise<void>) => {
    const generation = attachmentContextGeneration;
    pendingImages.update((count) => count + 1);
    try {
      await work();
    } finally {
      if (generation === attachmentContextGeneration) pendingImages.update((count) => count - 1);
    }
  };
  let lastUploadErrorMessage: string | null = null;
  let lastSendBlockError: string | null = null;

  // Inline queued-run editing state
  const editingQueuedRunId = signal<string | null>(null);
  const editingQueuedText = signal("");
  const busyQueuedRunId = signal<string | null>(null);

  // @ file mention and / command completion state
  let mentionScroll: ScrollRef | undefined;
  let mentionScrollOffset = 0;
  const composerSelection = signal<SelectionRange | null>(null);
  const highlightedCompletionId = signal<string | null>(null);
  const highlightedCompletionSearchKey = signal<string | null>(null);
  const mentionSuggestions = signal<MentionSuggestion[]>([]);
  const mentionLoading = signal(false);
  const dismissedCompletionKey = signal<string | null>(null);
  const cachedDirEntries = new Map<string, MentionSuggestion[]>();
  let mentionGeneration = 0;
  let lastMentionContext: string | null = null;
  let historyKeyGate = false;
  let composerInput: InputRef | undefined;
  let activeRowKey: string | null = null;
  let activeRowSyncSelection: ((range: SelectionRange | null) => void) | null = null;
  let activeRowSetDraft: ((value: string) => void) | null = null;
  const webHost = globalThis as unknown as WebHostGlobals;
  let filePickerInput: WebFileInputLike | null = null;

  const store = computed(() => props.registry.activeStore());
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
  const environments = computed(() => props.registry.environments());
  const savedEnvironment = computed(() =>
    environmentById(environments(), props.registry.activeEnvironmentId()),
  );

  const saveCurrentContextUiState = (contextKey: string) => {
    const snapshot = getComposerSnapshot(props.registry, contextKey);
    snapshot.historyIndex = untracked(() => historyIndex());
    snapshot.historyDraft = untracked(() => historyDraft());
    snapshot.attachPanelOpen = untracked(() => attachPanelOpen());
    snapshot.attachTab = untracked(() => attachTab());
    snapshot.attachFilePath = untracked(() => attachFilePath());
    snapshot.attachImageName = untracked(() => attachImageName());
    snapshot.attachImageData = untracked(() => attachImageData());
    snapshot.stashPanelOpen = untracked(() => stashPanelOpen());
    snapshot.runningSendMode = untracked(() => runningSendMode());
  };

  effect(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    const contextKey =
      environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null;
    error.set(null);
    attachError.set(null);
    if (contextKey !== lastMentionContext) {
      if (lastMentionContext !== null) {
        saveCurrentContextUiState(lastMentionContext);
      }
      lastMentionContext = contextKey;
      hydrationGeneration += 1;
      const myHydration = hydrationGeneration;
      cachedDirEntries.clear();
      mentionScrollOffset = 0;
      composerSelection.set(null);
      highlightedCompletionId.set(null);
      highlightedCompletionSearchKey.set(null);
      mentionSuggestions.set([]);
      mentionLoading.set(false);
      dismissedCompletionKey.set(null);
      attachmentContextGeneration += 1;
      pendingImages.set(0);
      pendingUploadSources.clear();
      attachments.set([]);
      attachmentStatuses.set({});
      lastUploadErrorMessage = null;
      lastSendBlockError = null;
      queuedEditIme.reset();
      imeComposing.set(false);
      composerFocusWithin.set(false);
      editingQueuedRunId.set(null);
      editingQueuedText.set("");
      busyQueuedRunId.set(null);
      if (contextKey !== null) {
        const snapshot = getComposerSnapshot(props.registry, contextKey);
        stashedDrafts.set(snapshot.stashedDrafts.slice());
        sentHistory.set(snapshot.sentHistory.slice());
        historyIndex.set(snapshot.historyIndex);
        historyDraft.set(snapshot.historyDraft);
        attachPanelOpen.set(snapshot.attachPanelOpen);
        attachTab.set(snapshot.attachTab);
        attachFilePath.set(snapshot.attachFilePath);
        attachImageName.set(snapshot.attachImageName);
        attachImageData.set(snapshot.attachImageData);
        stashPanelOpen.set(snapshot.stashPanelOpen);
        runningSendMode.set(snapshot.runningSendMode);
        void hydrateComposerSnapshot(props.registry, contextKey, {
          maxHistory: MAX_SENT_HISTORY,
        }).then((result) => {
          if (myHydration !== hydrationGeneration || lastMentionContext !== contextKey) {
            return;
          }
          if (result.updatedStash && !result.snapshot.stashDirty) {
            stashedDrafts.set(result.snapshot.stashedDrafts.slice());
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
        sentHistory.set([]);
        historyIndex.set(-1);
        historyDraft.set("");
        attachPanelOpen.set(false);
        attachTab.set("file");
        attachFilePath.set("");
        attachImageName.set("");
        attachImageData.set("");
        stashPanelOpen.set(false);
        runningSendMode.set("steer");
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
    if (dismissedCompletionKey() === dismissedCompletionToken(currentDraft, cursor, trigger)) {
      return null;
    }
    return trigger;
  });

  const activePathMention = computed(() => {
    const trigger = activeTrigger();
    return trigger !== null && trigger.kind === "path" ? trigger : null;
  });

  effect(() => {
    const mention = activePathMention();
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (mention === null || environmentId === null || threadId === null) {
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
    () => draft().trim() !== "" || attachments().length > 0,
  );
  const canSend = computed(() => busyAction() === null && pendingImages() === 0 && hasContent());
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
  const queuedEntries = computed(() => {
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
        return { run, rawText, preview, attachments };
      });
  });

  effect(() => {
    const editingId = editingQueuedRunId();
    if (editingId === null) return;
    if (!queuedEntries().some((entry) => entry.run.id === editingId)) {
      editingQueuedRunId.set(null);
      editingQueuedText.set("");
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
        hasPendingQuote: pendingQuote !== null && pendingQuote.text.trim() !== "",
        effectiveRunningMode: effectiveRunningMode(),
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
    if (environmentId !== null && threadId !== null) {
      void props.registry
        .setDraft(environmentId, threadId, value)
        .catch((persistError) => error.set(describeError(persistError)));
    }
  };

  const currentComposerKey = (): string | null => activeContextKey();

  const persistStashedDrafts = (contextKey: string, values: string[]) => {
    persistComposerList(props.registry, "stash", contextKey, values);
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

  const navigateHistory = (direction: "up" | "down"): boolean => {
    if (historyKeyGate) return true;
    if (imeComposing() || mentionMenuOpen()) return false;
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

  const stashDraft = () => {
    const key = currentComposerKey();
    if (key === null) return;
    const text = draft();
    if (text.trim() === "") return;
    resetHistoryNavigation();
    const next = [...stashedDrafts(), text];
    stashedDrafts.set(next);
    persistStashedDrafts(key, next);
    changeDraft("");
    composerSelection.set({ start: 0, end: 0 });
    dismissedCompletionKey.set(null);
    persistComposerSelection(props.registry, key, { start: 0, end: 0 });
    composerInput?.commitComposition();
  };

  const restoreStashedDraft = (index: number) => {
    const key = currentComposerKey();
    if (key === null) return;
    const list = stashedDrafts();
    const text = list[index];
    if (text === undefined) return;
    const next = list.filter((_, entryIndex) => entryIndex !== index);
    stashedDrafts.set(next);
    persistStashedDrafts(key, next);
    if (next.length === 0) stashPanelOpen.set(false);
    resetHistoryNavigation();
    const current = draft().trimEnd();
    const merged = current ? `${current}\n\n${text}` : text;
    changeDraft(merged);
    const endPos = merged.length;
    composerSelection.set({ start: endPos, end: endPos });
    dismissedCompletionKey.set(null);
    persistComposerSelection(props.registry, key, { start: endPos, end: endPos });
    composerInput?.setSelection(endPos, endPos);
  };

  const deleteStashedDraft = (index: number) => {
    const key = currentComposerKey();
    if (key === null) return;
    const list = stashedDrafts();
    if (index < 0 || index >= list.length) return;
    const next = list.filter((_, entryIndex) => entryIndex !== index);
    stashedDrafts.set(next);
    persistStashedDrafts(key, next);
    if (next.length === 0) stashPanelOpen.set(false);
  };

  effect(() => {
    if (!composerFocusWithin()) return;
    cleanup(keymap.bind("mod+s", () => {
      if (imeComposing()) return;
      if (busyAction() !== null) return;
      if (draft().trim()) stashDraft();
      else if (stashedDrafts().length === 1) restoreStashedDraft(0);
      else stashPanelOpen.update((open) => !open);
    }, { when: "always", repeat: false }));
  });

  const historyUpArmed = computed(() => {
    if (!composerFocusWithin() || imeComposing() || mentionMenuOpen()) return false;
    const index = historyIndex();
    if (index >= 0) return true;
    return draft().trim() === "" && sentHistory().length > 0;
  });
  const historyDownArmed = computed(
    () => composerFocusWithin() && !imeComposing() && !mentionMenuOpen() && historyIndex() >= 0,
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
    const currentDraft = draft();
    const insertText =
      entry.kind === "slash-command"
        ? entry.item.insertText
        : entry.item.source === "dir"
          ? `@${entry.item.path}/`
          : `@${entry.item.path} `;
    const result = applyComposerCompletion(currentDraft, trigger, insertText);
    const isDirDrilldown = entry.kind === "path" && entry.item.source === "dir";

    activeRowSetDraft?.(result.text);
    composerSelection.set({ start: result.cursor, end: result.cursor });
    highlightedCompletionId.set(null);
    highlightedCompletionSearchKey.set(null);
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
      if (entry.kind === "path") {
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

  const setAttachmentStatus = (id: string, status: AttachmentUploadStatus) => {
    attachmentStatuses.update((current) => ({ ...current, [id]: status }));
  };

  const replaceAttachmentStatus = (
    oldId: string,
    newId: string,
    status: AttachmentUploadStatus,
  ) => {
    attachmentStatuses.update((current) => {
      const next = { ...current };
      if (oldId !== newId) delete next[oldId];
      next[newId] = status;
      return next;
    });
  };

  const removeAttachmentStatus = (id: string) => {
    attachmentStatuses.update((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const uploadErrorBanner = computed(() =>
    failedDocumentUploadBanner(attachments(), attachmentStatuses()),
  );

  const addFileAttachment = () => {
    const path = attachFilePath().trim();
    if (path === "") {
      attachError.set("Enter a workspace file path.");
      return;
    }
    const id = crypto.randomUUID();
    const name = sanitizeAttachmentName(basenameOf(path));
    attachError.set(null);
    attachments.update((list) => [
      ...list,
      {
        id,
        name,
        mimeType: guessMimeTypeForName(path),
        filePath: path,
      },
    ]);
    setAttachmentStatus(id, { status: "ready", source: "workspace" });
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
    return props.registry.attachmentUrl(envId, attachment.id);
  };

  const persistImageAttachment = async (
    attachment: ChatAttachment,
  ): Promise<{ attachment: ChatAttachment; status: AttachmentUploadStatus }> => {
    const envId = props.registry.activeEnvironmentId();
    if (
      envId === null ||
      attachment.dataBase64 === undefined ||
      attachment.dataBase64.trim() === ""
    ) {
      return {
        attachment,
        status: { status: "ready", source: "inline-image" },
      };
    }
    try {
      const stored = await props.registry.uploadAttachment(envId, {
        name: attachment.name,
        mimeType: attachment.mimeType,
        dataBase64: attachment.dataBase64,
      });
      return {
        attachment: stripInlineBinary(stored),
        status: { status: "ready", source: "uploaded" },
      };
    } catch {
      // Preserve existing inline preview/send fallback for raster images.
      return {
        attachment,
        status: { status: "ready", source: "inline-image" },
      };
    }
  };

  const uploadDocumentAttachment = async (localId: string) => {
    const source = pendingUploadSources.get(localId);
    if (source === undefined) {
      const reason = `File data for this attachment is unavailable. Remove and attach it again.`;
      setAttachmentStatus(localId, { status: "failed", reason });
      lastUploadErrorMessage = reason;
      attachError.set(reason);
      return;
    }

    const generation = attachmentContextGeneration;
    const envId = props.registry.activeEnvironmentId();
    if (envId === null) {
      const reason = `Failed to upload '${source.name}': no environment is connected.`;
      setAttachmentStatus(localId, { status: "failed", reason });
      lastUploadErrorMessage = reason;
      attachError.set(reason);
      return;
    }

    setAttachmentStatus(localId, { status: "uploading" });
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
        generation !== attachmentContextGeneration ||
        !untracked(() => attachments().some((entry) => entry.id === localId))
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
        generation !== attachmentContextGeneration ||
        !untracked(() => attachments().some((entry) => entry.id === localId))
      ) {
        return;
      }

      const normalizedStored: ChatAttachment = {
        ...stored,
        name: sanitizeAttachmentName(stored.name || source.name, source.name),
        mimeType: stored.mimeType || source.mimeType,
        sizeBytes: stored.sizeBytes ?? source.sizeBytes,
      };
      pendingUploadSources.delete(localId);
      attachments.update((list) =>
        list.map((entry) => (entry.id === localId ? normalizedStored : entry)),
      );
      replaceAttachmentStatus(localId, normalizedStored.id, {
        status: "ready",
        source: "uploaded",
      });
      if (
        failedDocumentUploadBanner(
          untracked(() => attachments()),
          untracked(() => attachmentStatuses()),
        ) === null
      ) {
        if (lastUploadErrorMessage !== null && attachError() === lastUploadErrorMessage) {
          attachError.set(null);
        }
        lastUploadErrorMessage = null;
        if (lastSendBlockError !== null && error() === lastSendBlockError) {
          error.set(null);
        }
        lastSendBlockError = null;
      }
    } catch (uploadError) {
      if (
        generation !== attachmentContextGeneration ||
        !untracked(() => attachments().some((entry) => entry.id === localId))
      ) {
        return;
      }
      const reason = describeUploadFailure(uploadError, source.name);
      setAttachmentStatus(localId, { status: "failed", reason });
      lastUploadErrorMessage = reason;
      attachError.set(reason);
    }
  };

  const retryAttachmentUpload = (id: string) => {
    void uploadDocumentAttachment(id);
  };

  const stageDocumentAttachment = (input: {
    file?: WebFileLike;
    dataBase64?: string;
    name: string;
    mimeType: string;
    sizeBytes?: number;
  }) => {
    const localId = crypto.randomUUID();
    const safeName = sanitizeAttachmentName(input.name);
    const placeholder: ChatAttachment = {
      id: localId,
      name: safeName,
      mimeType: input.mimeType,
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    };
    pendingUploadSources.set(localId, {
      ...(input.file !== undefined ? { file: input.file } : {}),
      ...(input.dataBase64 !== undefined ? { dataBase64: input.dataBase64 } : {}),
      name: safeName,
      mimeType: input.mimeType,
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    });
    attachments.update((list) => [...list, placeholder]);
    setAttachmentStatus(localId, { status: "uploading" });
    void uploadDocumentAttachment(localId);
  };

  const addImageAttachment = () => {
    const parsed = parseImageAttachmentInput(attachImageData(), attachImageName());
    if ("error" in parsed) {
      attachError.set(parsed.error);
      return;
    }
    attachError.set(null);
    attachImageData.set("");
    attachImageName.set("");
    if (!parsed.isNativeRaster) {
      stageDocumentAttachment({
        name: parsed.attachment.name,
        mimeType: parsed.attachment.mimeType,
        dataBase64: parsed.attachment.dataBase64,
        sizeBytes: parsed.attachment.sizeBytes,
      });
      return;
    }
    const generation = attachmentContextGeneration;
    void trackImages(async () => {
      const { attachment, status } = await persistImageAttachment(parsed.attachment);
      if (generation !== attachmentContextGeneration) return;
      attachments.update((list) => [...list, attachment]);
      setAttachmentStatus(attachment.id, status);
    });
  };

  const addImageFiles = (files: readonly WebFileLike[]) => trackImages(async () => {
    if (files.length === 0) return;
    const generation = attachmentContextGeneration;
    const accepted: Array<{ attachment: ChatAttachment; status: AttachmentUploadStatus }> = [];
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
        if (generation !== attachmentContextGeneration) return;
        accepted.push(await persistImageAttachment(attachment));
      } catch {
        errors.push(`Could not read '${safeName}'.`);
      }
    }
    if (generation !== attachmentContextGeneration) return;
    if (accepted.length > 0) {
      attachments.update((list) => [...list, ...accepted.map((entry) => entry.attachment)]);
      attachmentStatuses.update((current) => {
        const next = { ...current };
        for (const entry of accepted) next[entry.attachment.id] = entry.status;
        return next;
      });
    }
    const summary = formatAttachmentRejectionSummary(errors);
    if (summary !== null) {
      attachError.set(summary);
    } else if (accepted.length > 0) {
      attachError.set(null);
    }
  });

  const addPickedFiles = async (files: readonly WebFileLike[]) => {
    if (files.length === 0) return;
    let reservedCount = untracked(() => attachments().length);
    const images: WebFileLike[] = [];
    const errors: string[] = [];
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
      stageDocumentAttachment({
        file,
        name: safeName,
        mimeType,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      });
    }

    const rejectionSummary = formatAttachmentRejectionSummary(errors);
    if (rejectionSummary !== null) {
      attachError.set(rejectionSummary);
    } else if (stagedDocuments > 0 || images.length > 0) {
      attachError.set(null);
    }

    if (images.length > 0) {
      await addImageFiles(images);
      if (rejectionSummary !== null) {
        attachError.set(rejectionSummary);
      }
    }
  };

  const openFilePicker = (options: {
    accept?: string;
    tab: "file" | "image";
    fallbackMessage: string;
    onSelect: (files: WebFileLike[]) => void;
  }) => {
    const openFallback = () => {
      attachPanelOpen.set(true);
      attachTab.set(options.tab);
      attachError.set(options.fallbackMessage);
    };
    const generation = attachmentContextGeneration;
    const doc = webHost.document;
    if (doc === undefined || typeof doc.createElement !== "function") {
      void Picker.pickFiles({
        multiple: true,
        maxSize: MAX_ATTACHMENT_BYTES,
        ...(options.tab === "image" ? {
          filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"] }],
        } : {}),
      }).then((picked) => {
        if (generation !== attachmentContextGeneration || picked.length === 0) return;
        options.onSelect(picked.map((item) => item.file ?? item));
      }).catch(() => {
        if (generation === attachmentContextGeneration) openFallback();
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
      if (generation !== attachmentContextGeneration || selected.length === 0) return;
      options.onSelect(selected);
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
      onSelect: (selected) => {
        void addPickedFiles(selected);
      },
    });
  };

  const pickImageFiles = () => {
    openFilePicker({
      accept: "image/png,image/jpeg,image/gif,image/webp",
      tab: "image",
      fallbackMessage: PICKER_UNAVAILABLE_IMAGES_MESSAGE,
      onSelect: (selected) => {
        const images: WebFileLike[] = [];
        const errors: string[] = [];
        let reservedCount = untracked(() => attachments().length);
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
          if (summary !== null) attachError.set(summary);
          return;
        }
        void addImageFiles(images).then(() => {
          if (summary !== null) attachError.set(summary);
        });
      },
    });
  };

  if (
    props.embedded !== true &&
    typeof webHost.addEventListener === "function" &&
    typeof webHost.removeEventListener === "function"
  ) {
    const onPaste = (raw: unknown) => {
      const event = raw as WebPasteEventLike;
      const files = extractClipboardImageFiles(event);
      if (files.length === 0) return;
      event.preventDefault?.();
      void addImageFiles(files);
    };
    webHost.addEventListener("paste", onPaste);
    cleanup(() => webHost.removeEventListener?.("paste", onPaste));
  }
  cleanup(() => {
    attachmentContextGeneration += 1;
    filePickerInput?.remove?.();
    filePickerInput = null;
  });

  const removeAttachment = (id: string) => {
    pendingUploadSources.delete(id);
    removeAttachmentStatus(id);
    attachments.update((list) => list.filter((entry) => entry.id !== id));
    if (
      failedDocumentUploadBanner(
        untracked(() => attachments()),
        untracked(() => attachmentStatuses()),
      ) === null
    ) {
      if (lastUploadErrorMessage !== null && attachError() === lastUploadErrorMessage) {
        attachError.set(null);
      }
      lastUploadErrorMessage = null;
    }
    if (
      attachmentSendBlockReason(
        untracked(() => attachments()),
        untracked(() => attachmentStatuses()),
      ) === null
    ) {
      if (lastSendBlockError !== null && error() === lastSendBlockError) {
        error.set(null);
      }
      lastSendBlockError = null;
    }
  };

  const clearComposer = (clearAttachments: boolean, target?: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    contextKey: string;
    clearDraftText: boolean;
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

    if (isCurrent) {
      if (shouldClearDraftText) {
        draft.set("");
        composerSelection.set({ start: 0, end: 0 });
        dismissedCompletionKey.set(null);
        resetHistoryNavigation();
        if (contextKey !== null) {
          persistComposerSelection(props.registry, contextKey, { start: 0, end: 0 });
        }
      }
      if (clearAttachments) {
        attachmentContextGeneration += 1;
        pendingImages.set(0);
        pendingUploadSources.clear();
        attachments.set([]);
        attachmentStatuses.set({});
        lastUploadErrorMessage = null;
        lastSendBlockError = null;
        attachPanelOpen.set(false);
        if (contextKey !== null) {
          getComposerSnapshot(props.registry, contextKey).attachPanelOpen = false;
        }
      }
      composerInput?.commitComposition();
      props.onClearQuote?.();
    } else if (contextKey !== null && shouldClearDraftText) {
      const snapshot = getComposerSnapshot(props.registry, contextKey);
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
      persistComposerSelection(props.registry, contextKey, { start: 0, end: 0 });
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
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadUpdate",
        threadId: thread.id,
        ...patch,
      });
    } catch (updateError) {
      error.set(describeError(updateError));
    }
  };

  const changeModel = (instanceId: ProviderInstanceId, modelId: string) => {
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (thread === null) return;
    const info = findModelInfo(store(), instanceId, modelId);
    const nextOption = primaryEffortOption(info, instanceId);
    const previousValue = effortState()?.value ?? null;
    let selection: ModelSelection = { instanceId, model: modelId };
    if (nextOption !== null) {
      const nextLevel =
        previousValue !== null && nextOption.values.includes(previousValue)
          ? previousValue
          : nextOption.defaultValue;
      if (nextLevel !== null) {
        selection = withModelOption(selection, nextOption.id, nextLevel);
      }
    }
    if (environmentId !== null) {
      void props.registry
        .recordModelUsage(environmentId, thread.projectId, selection)
        .catch(() => undefined);
    }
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
    const environmentId = props.registry.activeEnvironmentId();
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
    if (environmentId !== null) {
      void props.registry
        .recordModelUsage(environmentId, thread.projectId, nextSelection)
        .catch(() => undefined);
    }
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
    if (kind === "steer" && text === "") return;
    if (kind !== "steer" && text === "" && currentAttachments.length === 0) return;

    if (kind === "steer" && currentAttachments.length > 0) {
      lastSendBlockError = "Steering only sends text. Queue the message to include attachments.";
      error.set(lastSendBlockError);
      return;
    }
    if (currentAttachments.length > 0) {
      const blockReason = attachmentSendBlockReason(
        currentAttachments,
        attachmentStatuses(),
      );
      if (blockReason !== null) {
        lastSendBlockError = blockReason;
        error.set(blockReason);
        return;
      }
    }
    lastSendBlockError = null;

    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    const originDraftRaw = draft();
    const pendingQuote = props.pendingQuote ?? null;
    const quotePrefix =
      pendingQuote !== null && pendingQuote.text.trim() !== ""
        ? formatQuotedPrefix(pendingQuote.text)
        : "";
    const outgoingText = `${quotePrefix}${text}`;
    error.set(null);
    setContextBusy(originKey, kind);
    try {
      if (kind === "send") {
        await dispatchChecked(props.registry, environmentId, {
          type: "runSendMessage",
          threadId: thread.id,
          runId: crypto.randomUUID(),
          text: outgoingText,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: false,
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
        });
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
        });
      }
    } catch (actionError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(actionError));
      }
    } finally {
      setContextBusy(originKey, null);
    }
  };

  const cancelQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    busyQueuedRunId.set(runId);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runCancelQueued",
        threadId: thread.id,
        runId,
      });
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedText.set("");
        queuedEditIme.reset();
      }
    } catch (cancelError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(cancelError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === runId) {
        busyQueuedRunId.set(null);
      }
    }
  };

  const resumeQueuedRuns = async () => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    busyQueuedRunId.set("__resume__");
    try {
      const receipt = await props.registry.resumeQueue(environmentId, thread.id);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected resuming the queue.");
      }
    } catch (resumeError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(resumeError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === "__resume__") {
        busyQueuedRunId.set(null);
      }
    }
  };

  const startQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    busyQueuedRunId.set(runId);
    try {
      const receipt = await props.registry.startQueuedRun(
        environmentId,
        thread.id,
        runId,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected starting the queued message.");
      }
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedText.set("");
        queuedEditIme.reset();
      }
    } catch (startError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(startError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === runId) {
        busyQueuedRunId.set(null);
      }
    }
  };

  const steerQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    busyQueuedRunId.set(runId);
    try {
      const receipt = await props.registry.promoteQueuedRunToSteer(
        environmentId,
        thread.id,
        runId,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected promoting the queued message.");
      }
      if (currentComposerKey() === originKey && editingQueuedRunId() === runId) {
        editingQueuedRunId.set(null);
        editingQueuedText.set("");
        queuedEditIme.reset();
      }
    } catch (steerError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(steerError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === runId) {
        busyQueuedRunId.set(null);
      }
    }
  };

  const startEditQueuedRun = (runId: string, rawText: string) => {
    if (busyQueuedRunId() !== null) return;
    error.set(null);
    queuedEditIme.reset();
    editingQueuedRunId.set(runId);
    editingQueuedText.set(rawText);
  };

  const cancelEditQueuedRun = () => {
    if (busyQueuedRunId() !== null) return;
    queuedEditIme.reset();
    editingQueuedRunId.set(null);
    editingQueuedText.set("");
  };

  const saveEditQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null) return;
    if (queuedEditIme.isComposing()) return;
    const trimmed = editingQueuedText().trim();
    if (trimmed === "") return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    busyQueuedRunId.set(runId);
    try {
      const receipt = await props.registry.editQueuedRun(
        environmentId,
        thread.id,
        runId,
        trimmed,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected editing the queued message.");
      }
      if (currentComposerKey() === originKey) {
        editingQueuedRunId.set(null);
        editingQueuedText.set("");
        queuedEditIme.reset();
      }
    } catch (editError) {
      if (currentComposerKey() === originKey) {
        error.set(describeError(editError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === runId) {
        busyQueuedRunId.set(null);
      }
    }
  };

  const moveQueuedRun = async (runId: string, delta: -1 | 1) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    const ids = queuedEntries().map((entry) => entry.run.id);
    const fromIndex = ids.indexOf(runId);
    if (fromIndex === -1) return;
    const toIndex = fromIndex + delta;
    if (toIndex < 0 || toIndex >= ids.length) return;
    const nextIds = ids.slice();
    const moved = nextIds[fromIndex]!;
    nextIds[fromIndex] = nextIds[toIndex]!;
    nextIds[toIndex] = moved;
    error.set(null);
    busyQueuedRunId.set(runId);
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
      if (currentComposerKey() === originKey) {
        error.set(describeError(reorderError));
      }
    } finally {
      if (currentComposerKey() === originKey && busyQueuedRunId() === runId) {
        busyQueuedRunId.set(null);
      }
    }
  };

  const stopRun = async () => {
    if (busyAction() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId = activeRunningRunId();
    if (runId === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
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
      setContextBusy(originKey, null);
    }
  };

  const submitFromKeyboard = (originKey?: string | null) => {
    if (originKey !== undefined && originKey !== currentComposerKey()) return;
    if (imeComposing()) return;
    if (mentionMenuOpen()) return acceptMention();
    if (!canSend()) return;
    if (running()) {
      const mode = effectiveRunningMode();
      if (mode === "steer" && draft().trim() !== "") {
        void runAction("steer");
      } else {
        void runAction("queue");
      }
    } else {
      void runAction("send");
    }
  };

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
          <View
            testID="composer-mention-list"
            class="gap-0.5 rounded-xl border border-border/80 bg-popover p-1 shadow-md"
          >
            <View class="flex-row items-center gap-2 px-2 py-1">
              <Text class="text-xs font-medium text-muted-foreground">
                {activeTrigger()?.kind === "slash-command"
                  ? "Commands"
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
            <Scroll ref={mentionScroll} style={{ maxHeight: 176 }} contentClass="gap-0.5">
              <Each of={completionItems()} key={(entry) => entry.id}>
                {(entry, index) => (
                  <View
                    role="button"
                    accessibilityLabel={(() => {
                      const current = entry();
                      return current.kind === "path" ? current.item.path : current.item.label;
                    })()}
                    accessibilityState={{ selected: activeCompletionIndex() === index() }}
                    testID={(() => {
                      const current = entry();
                      return current.kind === "slash-command"
                        ? `composer-command-${current.item.id}`
                        : undefined;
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
                              <View class="shrink-0 rounded bg-muted px-1.5 py-0.5">
                                <Text class="text-[10px] font-medium text-muted-foreground">
                                  {cmd.item.scopeHint ?? ""}
                                </Text>
                              </View>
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
                  </View>
                )}
              </Each>
            </Scroll>
          </View>
        </If>

        <If when={attachPanelOpen()}>
          <View
            testID="composer-attach-panel"
            class="gap-2 rounded-xl border border-border/80 bg-popover p-2.5 shadow-sm"
          >
            <View class="flex-row items-center gap-1">
              <Button
                selected={attachTab() === "file"}
                onPress={() => {
                  attachTab.set("file");
                  attachError.set(null);
                }}
                class="h-6 rounded-md px-2 text-xs font-medium transition"
                classList={{
                  "bg-accent text-foreground": attachTab() === "file",
                  "text-muted-foreground hover:bg-accent/60 hover:text-foreground":
                    attachTab() !== "file",
                }}
              >
                <Text class="text-xs font-medium">Workspace file</Text>
              </Button>
              <Button
                selected={attachTab() === "image"}
                onPress={() => {
                  attachTab.set("image");
                  attachError.set(null);
                }}
                class="h-6 rounded-md px-2 text-xs font-medium transition"
                classList={{
                  "bg-accent text-foreground": attachTab() === "image",
                  "text-muted-foreground hover:bg-accent/60 hover:text-foreground":
                    attachTab() !== "image",
                }}
              >
                <Text class="text-xs font-medium">Image data URL / base64</Text>
              </Button>
              <View class="flex-1" />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close attach panel"
                onPress={() => attachPanelOpen.set(false)}
              />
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
          </View>
        </If>

        <UiErrorBanner message={error()} />

        <If when={uploadErrorBanner()}>
          {(banner) => (
            <View testID="composer-upload-error">
              <UiErrorBanner message={banner()} />
            </View>
          )}
        </If>

        <If when={queuedEntries().length > 0}>
          <View
            testID="composer-queued-strip"
            class="gap-1.5 rounded-xl border border-border/70 bg-muted/30 px-2.5 py-2"
          >
            <If when={queueHeld()}>
              <View
                testID="composer-queue-paused-banner"
                class="flex-row items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2 py-1"
              >
                <View class="flex-row items-center gap-1.5">
                  <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
                  <Text class="text-xs font-medium text-foreground">Queue paused</Text>
                </View>
                <Button
                  accessibilityLabel="Resume queue"
                  disabled={busyQueuedRunId() !== null}
                  testID="queued-resume-all"
                  onPress={() => void resumeQueuedRuns()}
                  class="h-6 flex-row items-center gap-1 rounded-md border border-border/70 bg-background/80 px-2 text-xs text-foreground transition hover:bg-accent active:opacity-80 disabled:opacity-40"
                >
                  <UiIcon name="play" class="size-3 shrink-0 tint-foreground" />
                  <Text class="text-xs font-medium">Resume queue</Text>
                </Button>
              </View>
            </If>
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="listPlus" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="text-xs font-medium text-muted-foreground">
                {`Queued (${queuedEntries().length})`}
              </Text>
            </View>
            <View class="gap-0.5">
              <Each of={queuedEntries()} key={(entry) => entry.run.id}>
                {(entry, index) => (
                  <View class="gap-1 rounded-lg px-1.5 py-1 hover:bg-accent/40">
                    <View class="flex-row items-center gap-1.5">
                      <If when={editingQueuedRunId() === entry().run.id}>
                        <Input
                          value={editingQueuedText()}
                          onChange={({ value }) => editingQueuedText.set(value)}
                          onCompositionChange={({ composing, text }) => {
                            queuedEditIme.update({ composing, text });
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
                        <If when={queuedEntries().length >= 2}>
                          <UiIconButton
                            icon="chevronUp"
                            size="xs"
                            accessibilityLabel="Move queued message up"
                            disabled={busyQueuedRunId() !== null || index() === 0}
                            testID={`queued-up-${entry().run.id}`}
                            onPress={() => void moveQueuedRun(entry().run.id, -1)}
                          />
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
                        </If>
                        <If when={activeRunningRunId() === null}>
                          <UiIconButton
                            icon="play"
                            size="xs"
                            accessibilityLabel="Start now"
                            disabled={busyQueuedRunId() !== null}
                            testID={`queued-start-${entry().run.id}`}
                            onPress={() => void startQueuedNow(entry().run.id)}
                          />
                        </If>
                        <If
                          when={
                            activeRunningRunId() !== null &&
                            supportsActiveSteering() &&
                            entry().rawText.trim() !== ""
                          }
                        >
                          <Button
                            accessibilityLabel="Steer now"
                            disabled={busyQueuedRunId() !== null}
                            testID={`queued-steer-${entry().run.id}`}
                            onPress={() => void steerQueuedNow(entry().run.id)}
                            class="h-6 flex-row items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground active:opacity-80 disabled:opacity-35"
                          >
                            <UiIcon
                              name="cornerUpRight"
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                            <Text class="text-xs font-medium">Steer now</Text>
                          </Button>
                        </If>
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
                        <UiIconButton
                          icon="x"
                          size="xs"
                          accessibilityLabel="Cancel queued message"
                          disabled={busyQueuedRunId() !== null}
                          testID={`composer-cancel-queued-${entry().run.id}`}
                          onPress={() => void cancelQueuedRun(entry().run.id)}
                        />
                      </If>
                    </View>
                    <If when={entry().attachments.length > 0}>
                      <View class="flex-row flex-wrap items-center gap-1.5 pl-0.5">
                        <Each of={entry().attachments} key={(att) => att.id}>
                          {(att) => (
                            <View class="flex-row items-center gap-1 rounded-md border border-border/60 bg-background/70 px-1.5 py-0.5">
                              <If when={attachmentImageSrc(att()) !== null}>
                                <Image
                                  src={attachmentImageSrc(att()) ?? ""}
                                  accessibilityLabel={att().name}
                                  class="size-5 shrink-0 rounded-sm bg-muted/40 object-cover"
                                />
                              </If>
                              <If when={attachmentImageSrc(att()) === null}>
                                <UiIcon
                                  name="paperclip"
                                  class="size-3 shrink-0 tint-muted-foreground"
                                />
                              </If>
                              <Text class="max-w-36 truncate text-xs text-muted-foreground">
                                {att().name}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={stashPanelOpen() && (stashedDrafts().length > 0 || draft().trim() !== "")}>
          <View
            testID="composer-stashed-drafts"
            class="gap-1.5 rounded-xl border border-border/70 bg-muted/30 px-2.5 py-2"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="bookmark" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="text-xs font-medium text-muted-foreground">
                  {`Stashed drafts (${stashedDrafts().length})`}
                </Text>
              </View>
              <View class="flex-row items-center gap-1">
                <If when={draft().trim() !== ""}>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Stash current"
                    onPress={stashDraft}
                    testID="composer-stash-current"
                  />
                </If>
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Close stash panel"
                  onPress={() => stashPanelOpen.set(false)}
                />
              </View>
            </View>
            <If when={stashedDrafts().length > 0}>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each of={stashedDrafts()} key={(text, index) => `${index}:${text}`}>
                  {(text, index) => (
                    <View class="max-w-56 flex-row items-center gap-1 rounded-full border border-border/70 bg-background/70 pl-2 pr-0.5">
                      <Button
                        onPress={() => restoreStashedDraft(index())}
                        accessibilityLabel={`Restore stashed draft: ${text()}`}
                        testID={`composer-stashed-draft-${index()}`}
                        class="min-w-0 flex-1 rounded-sm py-0.5 hover:opacity-80"
                      >
                        <Text class="truncate text-xs text-foreground">{text()}</Text>
                      </Button>
                      <UiIconButton
                        icon="x"
                        size="xs"
                        accessibilityLabel="Delete stashed draft"
                        testID={`composer-delete-stashed-${index()}`}
                        onPress={() => deleteStashedDraft(index())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>

        <View
          class="rounded-2xl border border-border/80 bg-card px-3.5 pb-2.5 pt-3 shadow-sm"
          onFocusIn={() => composerFocusWithin.set(true)}
          onFocusOut={() => composerFocusWithin.set(false)}
          onKeyDown={(event) => {
            if (isImeComposingKeyEvent(event, imeComposing())) return;
            if (event.key === "ArrowUp") navigateHistory("up");
            else if (event.key === "ArrowDown") navigateHistory("down");
          }}
        >
          <If when={(props.pendingQuote ?? null) !== null || attachments().length > 0}>
            <View class="mb-2 gap-1.5">
              <If when={props.pendingQuote ?? null}>
                {(quote) => (
                  <View
                    testID="composer-quote-preview"
                    class="flex-row items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5"
                  >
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
                  </View>
                )}
              </If>

              <If when={attachments().length > 0}>
                <View class="flex-row flex-wrap items-center gap-2" testID="composer-attachments">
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
                            <View class="h-11 flex-row items-center gap-2 rounded-lg border border-border/70 bg-muted/40 p-1 pr-1.5">
                              <Image
                                src={src()}
                                class="size-9 shrink-0 rounded-md object-cover"
                              />
                              <View class="min-w-0 max-w-40 gap-0.5">
                                <Text class="truncate text-xs font-medium text-foreground">
                                  {item().name}
                                </Text>
                                <If when={item().sizeBytes !== undefined}>
                                  <Text class="text-xs font-mono text-muted-foreground">
                                    {formatBytes(item().sizeBytes ?? 0)}
                                  </Text>
                                </If>
                              </View>
                              <UiIconButton
                                icon="x"
                                size="xs"
                                accessibilityLabel={`Remove ${item().name}`}
                                onPress={() => removeAttachment(item().id)}
                              />
                            </View>
                          )}
                        </If>
                        <If
                          when={
                            attachmentImageSrc(item()) === null &&
                            !hasImagePreview(item())
                          }
                        >
                          <View
                            class="h-9 max-w-full flex-row items-center gap-2 rounded-lg border px-2 pr-1"
                            classList={{
                              "border-red-500/40 bg-red-500/10":
                                attachmentStatuses()[item().id]?.status === "failed",
                              "border-border/70 bg-muted/40":
                                attachmentStatuses()[item().id]?.status !== "failed",
                            }}
                          >
                            <View class="size-6 shrink-0 items-center justify-center rounded-md bg-background/80">
                              <UiIcon
                                name={
                                  attachmentStatuses()[item().id]?.status === "failed"
                                    ? "alertCircle"
                                    : item().filePath !== undefined
                                      ? "fileCode"
                                      : "file"
                                }
                                class={
                                  attachmentStatuses()[item().id]?.status === "failed"
                                    ? "size-3.5 shrink-0 tint-red-600 dark:tint-red-400"
                                    : "size-3.5 shrink-0 tint-muted-foreground"
                                }
                              />
                            </View>
                            <View class="min-w-0 max-w-44 gap-0.5">
                              <Text class="truncate text-xs font-mono text-foreground">
                                {item().name}
                              </Text>
                              <If
                                when={attachmentStatusLabel(
                                  attachmentStatuses()[item().id],
                                  item().sizeBytes,
                                )}
                              >
                                {(label) => (
                                  <Text
                                    class="truncate text-xs font-mono"
                                    classList={{
                                      "text-red-700 dark:text-red-300":
                                        attachmentStatuses()[item().id]?.status === "failed",
                                      "text-muted-foreground":
                                        attachmentStatuses()[item().id]?.status !== "failed",
                                    }}
                                  >
                                    {label()}
                                  </Text>
                                )}
                              </If>
                            </View>
                            <If when={attachmentStatuses()[item().id]?.status === "failed"}>
                              <UiIconButton
                                icon="refresh"
                                size="xs"
                                accessibilityLabel={`Retry upload for ${item().name}`}
                                onPress={() => retryAttachmentUpload(item().id)}
                                testID={`composer-retry-attachment-${item().id}`}
                              />
                            </If>
                            <UiIconButton
                              icon="x"
                              size="xs"
                              accessibilityLabel={`Remove ${item().name}`}
                              onPress={() => removeAttachment(item().id)}
                            />
                          </View>
                        </If>
                      </>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>

          <Each of={activeContextRows()} key={(row) => row.key}>
            {(row) => {
              const rowMeta = untracked(() => row());
              const rowKey = rowMeta.key;
              const rowEnvId = rowMeta.environmentId;
              const rowThreadId = rowMeta.threadId;
              const rowIme = createImeCompositionTracker();
              let rowInput: InputRef | undefined;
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
              const applyRowSelection = (range: SelectionRange | null) => {
                if (disposed || rowInput === undefined || range === null) return;
                const currentText =
                  currentComposerKey() === rowKey ? untracked(() => draft()) : latestRowDraft;
                const clamped = clampSelectionRange(range, currentText.length);
                if (currentComposerKey() === rowKey) {
                  composerSelection.set(clamped);
                }
                rowInput.setSelection(clamped.start, clamped.end);
              };
              activeRowKey = rowKey;
              activeRowSyncSelection = applyRowSelection;
              activeRowSetDraft = (value: string) => {
                latestRowDraft = value;
              };
              queueMicrotask(() => {
                if (disposed) return;
                if (rowSnapshot !== null) {
                  if (rowSnapshot.selection !== null) {
                    applyRowSelection(rowSnapshot.selection);
                  }
                  if (pendingRestoreFocus && currentComposerKey() === rowKey) {
                    pendingRestoreFocus = false;
                    rowInput?.focus();
                  }
                }
                selectionReady = true;
              });
              cleanup(() => {
                disposed = true;
                rowIme.reset();
                if (composerInput === rowInput) {
                  composerInput = undefined;
                }
                if (activeRowKey === rowKey) {
                  activeRowKey = null;
                  activeRowSyncSelection = null;
                  activeRowSetDraft = null;
                  imeComposing.set(false);
                  composerFocusWithin.set(false);
                }
              });

              return (
                <Input
                  ref={(el) => {
                    rowInput = el;
                    if (!disposed) composerInput = el;
                  }}
                  onFocus={() => {
                    if (disposed) return;
                    if (rowSnapshot !== null) rowSnapshot.focused = true;
                    if (currentComposerKey() === rowKey) composerFocusWithin.set(true);
                  }}
                  onBlur={() => {
                    if (!disposed && rowSnapshot !== null && currentComposerKey() === rowKey) {
                      rowSnapshot.focused = false;
                    }
                    if (currentComposerKey() === rowKey) composerFocusWithin.set(false);
                  }}
                  onSelectionChange={({ start, end }) => {
                    if (disposed || rowSnapshot === null) return;
                    if (!selectionReady) return;
                    if (
                      !rowSnapshot.selectionLoaded &&
                      !rowSnapshot.selectionDirty &&
                      start === 0 &&
                      end === 0
                    ) {
                      return;
                    }
                    if (currentComposerKey() === rowKey) {
                      composerSelection.set({ start, end });
                    }
                    persistComposerSelection(props.registry, rowKey, { start, end });
                  }}
                  value={
                    rowEnvId === null || rowThreadId === null
                      ? ""
                      : currentComposerKey() === rowKey && draftKey() === rowKey
                        ? draft()
                        : latestRowDraft
                  }
                  onChange={({ value }) => {
                    if (disposed || rowEnvId === null || rowThreadId === null) return;
                    const inferredCursor = inferCursorAfterTextChange(
                      latestRowDraft,
                      value,
                      currentComposerKey() === rowKey
                        ? untracked(() => composerSelection())
                        : null,
                    );
                    latestRowDraft = value;
                    if (currentComposerKey() === rowKey) {
                      dismissedCompletionKey.set(null);
                      if (historyIndex() !== -1) {
                        resetHistoryNavigation();
                      }
                      composerSelection.set({ start: inferredCursor, end: inferredCursor });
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
                  }}
                  onCompositionChange={({ composing, text }) => {
                    if (disposed) return;
                    const { ended } = rowIme.update({ composing, text });
                    if (currentComposerKey() === rowKey) {
                      imeComposing.set(rowIme.isComposing());
                    }
                    if (ended && rowEnvId !== null && rowThreadId !== null) {
                      void props.registry
                        .setDraft(rowEnvId, rowThreadId, latestRowDraft)
                        .catch((persistError) => {
                          if (currentComposerKey() === rowKey) {
                            error.set(describeError(persistError));
                          }
                        });
                    }
                  }}
                  onSubmit={() => {
                    if (disposed || rowIme.isComposing() || imeComposing()) return;
                    submitFromKeyboard(rowKey);
                  }}
                  onKeyDown={(event) => {
                    if (disposed || isImeComposingKeyEvent(event, rowIme.isComposing())) return;
                    if (event.key === "ArrowUp") navigateHistory("up");
                    else if (event.key === "ArrowDown") navigateHistory("down");
                  }}
                  placeholder={
                    running()
                      ? "Queue a follow-up, @ to mention files…"
                      : "Ask anything, @ to mention files, /goal or /compact…"
                  }
                  multiline
                  submitBehavior="submit"
                  autoCapitalize="sentences"
                  autoCorrect={false}
                  testID="composer-input"
                  class="w-full bg-transparent text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
                  style={{ minHeight: 40, maxHeight: 160 }}
                />
              );
            }}
          </Each>

          <View class="mt-2 flex-row items-center gap-1.5">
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
              testID="composer-attach"
            />
            <If when={stashedDrafts().length > 0 || stashPanelOpen()}>
              <UiIconButton
                icon="bookmark"
                size="sm"
                active={stashPanelOpen()}
                accessibilityLabel={
                  stashPanelOpen() ? "Hide stashed drafts" : "Show stashed drafts"
                }
                onPress={() => stashPanelOpen.update((open) => !open)}
                testID="composer-stash-draft"
              />
            </If>
            <If when={runtimeWarningLabel()}>
              {(label) => (
                <View
                  testID="composer-permission-pill"
                  class="h-6 flex-row items-center gap-1 rounded-full bg-amber-500/10 px-2"
                >
                  <UiIcon
                    name="shield"
                    class="size-3 shrink-0 tint-amber-700 dark:tint-amber-400"
                  />
                  <Text class="text-xs font-medium text-amber-800 dark:text-amber-300">
                    {label()}
                  </Text>
                </View>
              )}
            </If>

            <View class="flex-1" />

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
              <Button
                accessibilityLabel={
                  effectiveRunningMode() === "steer"
                    ? "Switch to queue mode"
                    : "Switch to steer mode"
                }
                onPress={() =>
                  runningSendMode.update((m) => (m === "steer" ? "queue" : "steer"))
                }
                testID="composer-run-mode-toggle"
                class="h-6 flex-row items-center gap-1 rounded-full border border-border/70 bg-muted/50 px-2 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
              >
                <UiIcon
                  name={effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                  class="size-3 shrink-0 tint-muted-foreground"
                />
                <Text class="text-xs font-medium">
                  {effectiveRunningMode() === "steer" ? "Steer" : "Queue"}
                </Text>
              </Button>
            </If>

            <If when={running() && hasContent()}>
              <UiIconButton
                icon="square"
                size="sm"
                tone="danger"
                accessibilityLabel="Stop generation"
                disabled={busyAction() !== null}
                onPress={() => void stopRun()}
                testID="composer-stop"
              />
              <Button
                disabled={
                  busyAction() !== null ||
                  pendingImages() > 0 ||
                  (effectiveRunningMode() === "steer" ? draft().trim() === "" : !hasContent())
                }
                accessibilityLabel={
                  effectiveRunningMode() === "steer" ? "Steer message" : "Queue message"
                }
                onPress={() =>
                  void runAction(effectiveRunningMode() === "steer" ? "steer" : "queue")
                }
                testID={
                  effectiveRunningMode() === "steer" ? "composer-steer" : "composer-queue"
                }
                class="size-8 shrink-0 items-center justify-center rounded-full bg-primary shadow-sm transition hover:bg-primary/90 active:opacity-80 disabled:opacity-35"
              >
                <View class="items-center justify-center">
                  <UiIcon
                    name={effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                    class="size-4 shrink-0 tint-primary-foreground"
                  />
                </View>
              </Button>
            </If>

            <If when={running() && !hasContent()}>
              <Button
                disabled={busyAction() !== null}
                accessibilityLabel="Stop generation"
                onPress={() => void stopRun()}
                testID="composer-stop"
                class="size-8 shrink-0 items-center justify-center rounded-full bg-red-600/90 shadow-sm transition hover:bg-red-600 active:opacity-80 disabled:opacity-40 dark:bg-red-500/90 dark:hover:bg-red-500"
              >
                <View class="items-center justify-center">
                  <UiIcon name="square" class="size-3 shrink-0 tint-white" />
                </View>
              </Button>
            </If>

            <If when={!running()}>
              <Button
                disabled={!canSend()}
                busy={busyAction() === "send"}
                accessibilityLabel="Send message"
                onPress={() => void runAction("send")}
                testID="composer-send"
                class="size-8 shrink-0 items-center justify-center rounded-full bg-primary shadow-sm transition hover:bg-primary/90 active:opacity-80 disabled:opacity-35"
              >
                <View class="items-center justify-center">
                  <UiIcon name="arrowUp" class="size-4 shrink-0 tint-primary-foreground" />
                </View>
              </Button>
            </If>
          </View>
        </View>

        <If when={props.embedded !== true}>
          <BranchToolbar registry={props.registry} />
        </If>
      </View>
    </View>
  );
}
