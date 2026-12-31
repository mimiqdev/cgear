import { FileQuoteLinks } from "./FileQuoteLinks";
import type { Bounds } from "nsh";
import { batch, cleanup, computed, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Alert, AlertDescription, Card, CardContent, Spinner } from "nsh-shadcn";

import type { EnvironmentId, ProjectId, RuntimeMode, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { AssistantCitationCommentEditor } from "./AssistantCitation";
import type { AssistantCitation } from "./assistantCitations";
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";
import { BranchToolbar } from "./BranchToolbar";
import { cgearChamferFrameStyles, cgearChamferStyle } from "./cgearTheme";
import { normalizeNativeFileDropEvent } from "./composerAttachments";
import { createComposerAttachmentsController } from "./composerAttachmentsController";
import { ComposerAttachPanel, ComposerAttachmentsStrip } from "./ComposerAttachmentPanels";
import { createComposerCompletionController } from "./composerCompletionController";
import { ComposerCompletionMenu } from "./ComposerCompletionMenu";
import {
  MAX_SENT_HISTORY,
  type SelectionRange,
  composerContextKey,
  getComposerSnapshot,
  hydrateComposerSnapshot,
  isImeComposingKeyEvent,
  persistComposerSelection,
} from "./composerDraftState";
import { hydrateQueuedEditDrafts } from "./composerQueue";
import { createComposerQueueController } from "./composerQueueController";
import { ComposerQueuedStrip } from "./ComposerQueuedStrip";
import {
  ComposerRichEditorRow,
  type ComposerEditorHandle,
  type ComposerRowBindings,
  type ComposerVimHandle,
  type InlineCitationEditorState,
} from "./ComposerRichEditorRow";
import { createComposerSendController, type ClearComposerTarget } from "./composerSendController";
import { createComposerStashController } from "./composerStashController";
import { ComposerStashNoticeBanner, ComposerStashPanel } from "./ComposerStashPanel";
import { ComposerToolbar } from "./ComposerToolbar";
import { UiIcon, UiIconButton } from "./icons";
import {
  RUNTIME_MODES,
  currentEffortValue,
  describeError,
  effectiveRuntimeModeCeiling,
  environmentById,
  findModelInfoForSelection,
  runtimeModeAllowed,
} from "./logic";
import { PastedSecretChips } from "./PastedSecretChips";
import { UiErrorBanner } from "./primitives";
import { findPasteRedirectSecretRequest } from "./secretRequest";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import type { TerminalContextChip } from "./terminalContextChips";
import { TopicRecipientBar } from "./TopicRecipientBar";
import {
  DEFAULT_TOPIC_RECIPIENT,
  normalizeTopicRecipient,
  resolveEligibleTopicWorkers,
  type TopicRecipient,
} from "./topicRecipientLogic";

export type { ComposerVimHandle };

export interface CitationInsertRequest {
  citation: AssistantCitation;
  openComment?: boolean;
  sourceBounds?: Bounds;
  nonce: number;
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
  onChangeThreadServer?: (nextEnvironmentId: EnvironmentId) => void;
  onChangeThreadProject?: (nextProjectId: ProjectId | null) => void;
  retargetingThread?: boolean;
  /**
   * Show the TopicRecipientBar switcher above the composer for eligible workers.
   * Defaults to `false` in single-Lead Topics where delegated Workers are ephemeral
   * subagents; kept for future Bot Mode / multi-Agent group chats.
   */
  enableTopicRecipientBar?: boolean;
}

export function ChatComposer(props: ChatComposerProps) {
  const draft = signal("");
  const draftKey = signal<string | null>(null);
  const error = signal<string | null>(null);
  const composerFocusWithin = signal(false);
  const editorFocused = signal(false);
  const imeComposing = signal(false);
  const inlineCitationEditor = signal<InlineCitationEditorState | null>(null);
  const recipientByContext = signal<Record<string, TopicRecipient>>({});

  let hydrationGeneration = 0;
  let lastMentionContext: string | null = null;
  let composerInput: ComposerEditorHandle | undefined;
  let activeRowKey: string | null = null;
  let activeRowSyncSelection: ((range: SelectionRange | null) => void) | null = null;
  let activeRowSetDraft: ((value: string) => void) | null = null;

  effect(() => {
    props.onCitationEditorOpenChange?.(inlineCitationEditor() !== null);
  });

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
  const currentComposerKey = (): string | null => untracked(() => activeContextKey());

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
  const topicRecipientBarEnabled = computed(() => props.enableTopicRecipientBar === true);
  const activeTopicWorkers = computed(() =>
    topicRecipientBarEnabled()
      ? resolveEligibleTopicWorkers({
          topic: activeTopicInfo()?.topic ?? null,
          threads: threads(),
          delegatedTasks: detail()?.delegatedTasks ?? [],
        })
      : [],
  );
  const effectiveTopicRecipient = computed(() => {
    if (!topicRecipientBarEnabled()) return DEFAULT_TOPIC_RECIPIENT;
    const key = activeContextKey();
    const raw = (key !== null ? recipientByContext()[key] : undefined) ?? DEFAULT_TOPIC_RECIPIENT;
    return normalizeTopicRecipient(raw, activeTopicWorkers());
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

  const changeDraft = (value: string) => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = targetThreadId();
    const key =
      environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null;
    batch(() => {
      draft.set(value);
      draftKey.set(key);
      if (environmentId !== null && threadId !== null) {
        void props.registry
          .setDraft(environmentId, threadId, value, { debounce: true, notifySync: false })
          .catch((persistError) => error.set(describeError(persistError)));
      }
    });
    activeRowSetDraft?.(value);
    if (environmentId !== null && threadId !== null && value.length > 0) {
      props.onUserInputActivity?.(environmentId, threadId);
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

  const restorePreviewFocus = (originKey: string) => {
    if (currentComposerKey() !== originKey) return;
    const snapshot = getComposerSnapshot(props.registry, originKey);
    snapshot.focused = true;
    queueMicrotask(() => {
      if (currentComposerKey() !== originKey) return;
      composerInput?.focus();
    });
  };

  // Forward-declared late-bound references so controllers stay decoupled without circular deps.
  let attachmentsCtrl!: ReturnType<typeof createComposerAttachmentsController>;
  let stashCtrl!: ReturnType<typeof createComposerStashController>;
  let completionCtrl!: ReturnType<typeof createComposerCompletionController>;
  let queueCtrl!: ReturnType<typeof createComposerQueueController>;
  let sendCtrl!: ReturnType<typeof createComposerSendController>;

  const clearComposer = (clearAttachments: boolean, target?: ClearComposerTarget) => {
    const environmentId = target?.environmentId ?? props.registry.activeEnvironmentId();
    const threadId = target?.threadId ?? targetThreadId();
    const contextKey =
      target?.contextKey ??
      (environmentId !== null && threadId !== null
        ? composerContextKey(environmentId, threadId)
        : null);
    const shouldClearDraftText = target?.clearDraftText ?? true;
    const isCurrent = contextKey !== null && currentComposerKey() === contextKey;

    if (clearAttachments) {
      attachmentsCtrl.clearForContext(contextKey, isCurrent);
    }

    if (isCurrent) {
      if (shouldClearDraftText) {
        activeRowSetDraft?.("");
        draft.set("");
        completionCtrl.composerSelection.set({ start: 0, end: 0 });
        completionCtrl.dismissedCompletionKey.set(null);
        stashCtrl.resetHistoryNavigation();
        if (contextKey !== null) {
          persistComposerSelection(props.registry, contextKey, { start: 0, end: 0 });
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

    if (environmentId !== null && threadId !== null) {
      if (shouldClearDraftText) {
        void props.registry.clearDraft(environmentId, threadId).catch(() => undefined);
      } else {
        void props.registry.flushDrafts().catch(() => undefined);
      }
    }
  };

  attachmentsCtrl = createComposerAttachmentsController({
    registry: props.registry,
    threadIdProp: () => props.threadId,
    activeContextKey,
    currentComposerKey,
    error,
    queuedEntries: () => queueCtrl.queuedEntries(),
    setSnapshotStashNotice: (contextKey, value) =>
      stashCtrl.setSnapshotStashNotice(contextKey, value),
  });

  queueCtrl = createComposerQueueController({
    registry: props.registry,
    store,
    activeContextKey,
    currentComposerKey,
    activeThread,
    detail,
    modelSelection,
    draft,
    error,
    busyAction: () => sendCtrl.busyAction(),
    setContextBusy: (contextKey, action) => sendCtrl.setContextBusy(contextKey, action),
    setPreparingWorktree: (contextKey, active) =>
      sendCtrl.setPreparingWorktree(contextKey, active),
    changeDraft,
    setRowDraft: (value) => activeRowSetDraft?.(value),
    focusComposerAtEnd,
    restorePreviewFocus,
  });

  completionCtrl = createComposerCompletionController({
    registry: props.registry,
    currentComposerKey,
    targetThreadId,
    draft,
    threads,
    activeThread,
    detail,
    attachmentCount: () => attachmentsCtrl.attachments().length,
    getPendingQuote: () => props.pendingQuote,
    effectiveRunningMode: queueCtrl.effectiveRunningMode,
    getSideChatAvailable: () => props.sideChatAvailable,
    getSideChatDisabledReason: () => props.sideChatDisabledReason,
    composerFocusWithin,
    changeDraft,
    setRowDraft: (value) => activeRowSetDraft?.(value),
    getActiveRowKey: () => activeRowKey,
    replaceRangeWithContextChip: (start, end, chip, trailingSpace) =>
      composerInput?.replaceRangeWithContextChip(start, end, chip, trailingSpace),
    setEditorSelection: (start, end) => composerInput?.setSelection(start, end),
    focusEditor: () => composerInput?.focus(),
  });

  stashCtrl = createComposerStashController({
    registry: props.registry,
    currentComposerKey,
    targetThreadId,
    draft,
    getPendingQuote: () => props.pendingQuote,
    mentionMenuOpen: completionCtrl.mentionMenuOpen,
    imeComposing,
    composerFocusWithin,
    changeDraft,
    clearComposer,
    dismissCompletion: completionCtrl.dismissCompletion,
    focusComposer: () => composerInput?.focus(),
    commitComposition: () => composerInput?.commitComposition(),
    focusComposerAtEnd,
    setRowDraft: (value) => activeRowSetDraft?.(value),
    setComposerSelection: (range) => completionCtrl.composerSelection.set(range),
    setDismissedCompletionKey: (token) => completionCtrl.dismissedCompletionKey.set(token),
    setSnapshotAttachments: (contextKey, value) =>
      attachmentsCtrl.setSnapshotAttachments(contextKey, value),
    setSnapshotStatuses: (contextKey, value) =>
      attachmentsCtrl.setSnapshotStatuses(contextKey, value),
  });

  sendCtrl = createComposerSendController({
    registry: props.registry,
    store,
    activeContextKey,
    currentComposerKey,
    targetThreadId,
    activeThread,
    detail,
    draft,
    error,
    attachments: attachmentsCtrl.attachments,
    attachmentStatuses: attachmentsCtrl.attachmentStatuses,
    pendingImages: attachmentsCtrl.pendingImages,
    composerAttachmentBlockReason: attachmentsCtrl.composerAttachmentBlockReason,
    effortState,
    supportsActiveSteering: queueCtrl.supportsActiveSteering,
    effectiveRunningMode: queueCtrl.effectiveRunningMode,
    getRunningSendMode: () => queueCtrl.runningSendMode(),
    queueHeld: queueCtrl.queueHeld,
    queuedCount: () => queueCtrl.queuedEntries().length,
    canPromoteHeadQueued: queueCtrl.canPromoteHeadQueued,
    imeComposing,
    mentionMenuOpen: completionCtrl.mentionMenuOpen,
    acceptMention: completionCtrl.acceptMention,
    getPendingQuote: () => props.pendingQuote,
    getPendingTerminalContexts: () => props.pendingTerminalContexts,
    getOnSideChat: () => props.onSideChat,
    getSideChatDisabledReason: () => props.sideChatDisabledReason,
    onUserInputActivity: props.onUserInputActivity,
    getTopicId: () => activeTopicInfo()?.topic.id ?? null,
    getTopicRecipient: () => effectiveTopicRecipient(),
    getTopicWorkers: () => activeTopicWorkers(),
    clearComposer,
    recordSentHistoryForContext: stashCtrl.recordSentHistoryForContext,
    setRowDraft: (value) => activeRowSetDraft?.(value),
  });

  const saveCurrentContextUiState = (contextKey: string) => {
    stashCtrl.saveContextState(contextKey);
    attachmentsCtrl.saveContextState(contextKey);
    queueCtrl.saveContextState(contextKey);
  };

  // Preserve exact effect and cleanup registration order from before the split.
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
      completionCtrl.resetForContext();
      stashCtrl.resetScroll();
      queueCtrl.resetForContext();
      imeComposing.set(false);
      composerFocusWithin.set(false);
      editorFocused.set(false);
      attachmentsCtrl.imagePreviewState.set(null);
      inlineCitationEditor.set(null);
      if (contextKey !== null) {
        const snapshot = getComposerSnapshot(props.registry, contextKey);
        stashCtrl.restoreFromSnapshot(contextKey);
        attachmentsCtrl.restoreFromSnapshot(contextKey);
        queueCtrl.restoreFromSnapshot(contextKey);
        if (snapshot.lastSendBlockError !== null) {
          error.set(snapshot.lastSendBlockError);
        }
        void hydrateQueuedEditDrafts(props.registry, contextKey).then((result) => {
          if (myHydration !== hydrationGeneration || lastMentionContext !== contextKey) {
            return;
          }
          if (result.updated) {
            queueCtrl.queueSavedEditDrafts.set({ ...result.state.savedEditDrafts });
          }
          queueCtrl.queueHydratedForKey.set(contextKey);
        });
        void hydrateComposerSnapshot(props.registry, contextKey, {
          maxHistory: MAX_SENT_HISTORY,
        }).then((result) => {
          if (myHydration !== hydrationGeneration || lastMentionContext !== contextKey) {
            return;
          }
          stashCtrl.applyHydratedResult(result);
          if (result.updatedSelection && !result.snapshot.selectionDirty) {
            if (activeRowKey === contextKey) {
              activeRowSyncSelection?.(result.snapshot.selection);
            }
          }
        });
      } else {
        stashCtrl.resetEmpty();
        attachmentsCtrl.resetEmpty();
        queueCtrl.resetEmpty();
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
    props.registry.draftSyncRevision();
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
      completionCtrl.composerSelection.set(null);
    }
  });

  effect(() => {
    const dispose = completionCtrl.runMentionSearch();
    if (dispose !== undefined) cleanup(dispose);
  });

  effect(() => {
    queueCtrl.reconcileDepartedRuns();
  });

  effect(() => {
    queueCtrl.syncFollowUpBehavior();
  });

  effect(() => {
    const key = completionCtrl.currentCompletionSearchKey();
    if (key === null) return;
    if (untracked(() => completionCtrl.activeTrigger()?.kind) === "slash-command") {
      completionCtrl.resetMentionScroll();
    }
  });

  // When a completion trigger (@ or /) activates, yield to A28 completion cleanly.
  effect(() => {
    if (completionCtrl.activeTrigger() !== null && untracked(() => stashCtrl.stashPanelOpen())) {
      stashCtrl.stashPanelOpen.set(false);
    }
  });

  effect(() => {
    if (!composerFocusWithin()) return;
    cleanup(
      keymap.bind(
        "mod+s",
        () => {
          if (imeComposing()) return;
          if (sendCtrl.busyAction() !== null) return;
          if (
            draft().trim() !== "" ||
            !!props.pendingQuote?.text.trim() ||
            attachmentsCtrl.attachments().length > 0 ||
            attachmentsCtrl.pendingImages() > 0
          ) {
            void stashCtrl.stashDraft();
          } else if (
            stashCtrl.stashedDrafts().length === 1 &&
            !stashCtrl.stashedDrafts()[0]?.pendingImageCount
          ) {
            void stashCtrl.restoreStashedDraft(0);
          } else {
            stashCtrl.toggleStashPanel();
          }
        },
        { when: "always", repeat: false },
      ),
    );
  });

  effect(() => {
    if (!stashCtrl.stashMenuOpen() || imeComposing()) return;
    cleanup(
      keymap.bind(
        {
          up: () => {
            if (stashCtrl.stashedDrafts().length > 0) stashCtrl.moveStashHighlight(-1);
          },
          down: () => {
            if (stashCtrl.stashedDrafts().length > 0) stashCtrl.moveStashHighlight(1);
          },
          enter: () => {
            const idx = stashCtrl.activeStashIndex();
            if (idx >= 0) void stashCtrl.restoreStashedDraft(idx);
          },
          "mod+backspace": () => {
            const idx = stashCtrl.activeStashIndex();
            if (idx >= 0) void stashCtrl.deleteStashedDraft(idx);
          },
          escape: () => {
            stashCtrl.closeStashPanel(true);
          },
        },
        { when: "always", overFocused: true, repeat: false },
      ),
    );
  });

  // Intercept plain Enter while the RichEditor itself is focused so Enter sends
  // instead of splitting a paragraph; Shift+Enter / Alt+Enter still insert newlines.
  // NSH 0.11.0's RichEditorPlugin.captureKeys does not intercept Enter before splitBlock.
  effect(() => {
    if (
      !editorFocused() ||
      imeComposing() ||
      stashCtrl.stashMenuOpen() ||
      completionCtrl.mentionMenuOpen() ||
      inlineCitationEditor() !== null ||
      queueCtrl.editingQueuedRunId() !== null ||
      attachmentsCtrl.activeImagePreview() !== null
    ) {
      return;
    }
    cleanup(
      keymap.bind(
        "enter",
        () => {
          sendCtrl.submitFromKeyboard();
        },
        { when: "always", overFocused: true, repeat: false },
      ),
    );
  });

  effect(() => {
    if (!stashCtrl.historyUpArmed()) return;
    const unbind = keymap.bind(
      "up",
      () => {
        stashCtrl.navigateHistory("up");
      },
      { when: "always" },
    );
    cleanup(unbind);
  });

  effect(() => {
    if (!stashCtrl.historyDownArmed()) return;
    const unbind = keymap.bind(
      "down",
      () => {
        stashCtrl.navigateHistory("down");
      },
      { when: "always" },
    );
    cleanup(unbind);
  });

  effect(() => {
    // Unbind during IME composition so arrow/Tab/Enter/Escape reach the IME candidate window.
    if (!composerFocusWithin() || !completionCtrl.mentionMenuOpen() || imeComposing()) return;
    cleanup(
      keymap.bind(
        {
          up: () => completionCtrl.moveMention(-1),
          down: () => completionCtrl.moveMention(1),
          tab: () => completionCtrl.acceptMention(),
          enter: () => completionCtrl.acceptMention(),
          escape: () => completionCtrl.dismissCompletion(),
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  cleanup(() => {
    attachmentsCtrl.cleanupPicker();
  });

  effect(() => {
    if (
      !composerFocusWithin() ||
      imeComposing() ||
      completionCtrl.mentionMenuOpen() ||
      stashCtrl.stashMenuOpen() ||
      attachmentsCtrl.activeImagePreview() !== null ||
      queueCtrl.editingQueuedRunId() !== null ||
      !queueCtrl.canPromoteHeadQueued()
    ) {
      return;
    }
    cleanup(
      keymap.bind(
        "mod+shift+enter",
        () => {
          queueCtrl.promoteHeadQueuedFromKeyboard();
        },
        { when: "always", repeat: false },
      ),
    );
  });

  effect(() => {
    queueCtrl.reconcileStopRequest();
  });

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
    if (!sendCtrl.canSend()) return;
    void sendCtrl.runAction(sendCtrl.resolveSubmitAction());
  });

  const rowBindings: ComposerRowBindings = {
    registerHandle: (rowKey, handle, syncSelection, setDraftContent) => {
      composerInput = handle;
      activeRowKey = rowKey;
      activeRowSyncSelection = syncSelection;
      activeRowSetDraft = setDraftContent;
    },
    unregisterHandle: (rowKey, handle) => {
      if (composerInput === handle) {
        props.onEditorFocus?.(null);
        props.onVimHandle?.(null);
        composerInput = undefined;
      }
      if (activeRowKey === rowKey) {
        activeRowKey = null;
        activeRowSyncSelection = null;
        activeRowSetDraft = null;
        completionCtrl.cursorAfterContextChip.set(false);
        imeComposing.set(false);
        composerFocusWithin.set(false);
        editorFocused.set(false);
      }
    },
    isCurrentHandle: (handle) => composerInput === handle,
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
        <ComposerCompletionMenu controller={completionCtrl} isCGear={isCGear()} />

        <ComposerAttachPanel controller={attachmentsCtrl} isCGear={isCGear()} />

        <If when={!attachmentsCtrl.attachPanelOpen() && attachmentsCtrl.attachError() !== null}>
          <View role="alert" testID="composer-attach-error">
            <UiErrorBanner message={attachmentsCtrl.attachError()} />
          </View>
        </If>

        <If when={error()}>
          {(err) => (
            <View role="alert" testID="composer-error">
              <UiErrorBanner message={err()} />
            </View>
          )}
        </If>

        <If when={attachmentsCtrl.uploadErrorBanner()}>
          {(banner) => (
            <View role="alert" testID="composer-upload-error">
              <UiErrorBanner message={banner()} />
            </View>
          )}
        </If>

        <ComposerQueuedStrip
          registry={props.registry}
          queue={queueCtrl}
          attachments={attachmentsCtrl}
          currentComposerKey={currentComposerKey}
          isCGear={isCGear()}
          queuedAttachmentClass={queuedAttachmentClass()}
          cgearAttachmentMediaClass={cgearAttachmentMediaClass()}
        />

        <ComposerStashNoticeBanner
          registry={props.registry}
          stash={stashCtrl}
          currentComposerKey={currentComposerKey}
          focusComposer={() => composerInput?.focus()}
        />

        <ComposerStashPanel
          registry={props.registry}
          stash={stashCtrl}
          attachments={attachmentsCtrl}
          canStashCurrent={
            draft().trim() !== "" ||
            !!props.pendingQuote?.text.trim() ||
            attachmentsCtrl.attachments().length > 0 ||
            attachmentsCtrl.pendingImages() > 0
          }
          isCGear={isCGear()}
        />

        <If
          when={
            topicRecipientBarEnabled() &&
            activeTopicInfo() !== null &&
            activeTopicWorkers().length > 0
          }
        >
          <TopicRecipientBar
            workers={activeTopicWorkers()}
            recipient={effectiveTopicRecipient()}
            themeStyle={themeStyle()}
            onSelect={(next) => {
              const key = currentComposerKey();
              if (key !== null) {
                recipientByContext.update((map) => ({ ...map, [key]: next }));
              }
            }}
          />
        </If>

        <View
          testID="composer-frame"
          class={
            isCGear()
              ? "flex-col border bg-card text-card-foreground transition-colors"
              : props.embedded === true
                ? "flex-col rounded-xl border border-border/80 bg-card text-card-foreground shadow-sm"
                : "flex-col rounded-2xl border border-border/80 bg-card text-card-foreground shadow-sm"
          }
          classList={{
            "border-input": isCGear() && !composerFocusWithin() && !attachmentsCtrl.fileDragOver(),
            "border-foreground/35":
              isCGear() && composerFocusWithin() && !attachmentsCtrl.fileDragOver(),
            "border-foreground/65": isCGear() && attachmentsCtrl.fileDragOver(),
            "ring-2 ring-primary/60 bg-primary/5": !isCGear() && attachmentsCtrl.fileDragOver(),
          }}
          style={composerFrameChamfer().outer}
        >
          <View
            testID="composer-surface"
            class={
              props.embedded === true
                ? "px-3 pt-2.5 pb-2"
                : "px-4 pt-3.5 pb-2.5"
            }
            classList={{
              "bg-accent/30": isCGear() && attachmentsCtrl.fileDragOver(),
            }}
            style={composerFrameChamfer().inner}
            onFocusIn={() => composerFocusWithin.set(true)}
            onFocusOut={() => composerFocusWithin.set(false)}
            onFileDragEnter={(event) => {
              const hasLinksOnly =
                event.links.length > 0 &&
                event.uris.length === 0 &&
                event.mimeTypes.length === 0;
              if (!hasLinksOnly) attachmentsCtrl.fileDragOver.set(true);
            }}
            onFileDragLeave={() => {
              attachmentsCtrl.fileDragOver.set(false);
            }}
            onFileDrop={(event) => {
              attachmentsCtrl.fileDragOver.set(false);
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
              void attachmentsCtrl.handleNormalizedAttachmentEvent(originKey, envId, normalized);
            }}
            onKeyDown={(event) => {
              if (isImeComposingKeyEvent(event, imeComposing())) return;
              if (event.key === "ArrowUp") stashCtrl.navigateHistory("up");
              else if (event.key === "ArrowDown") stashCtrl.navigateHistory("down");
            }}
          >
            <FileQuoteLinks
              text={draft()}
              testPrefix="composer-file-quote"
              onOpenFile={props.onOpenFile}
            />
            <If
              when={
                (props.pendingQuote ?? null) !== null ||
                (props.pendingTerminalContexts?.length ?? 0) > 0 ||
                attachmentsCtrl.attachments().length > 0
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

                <ComposerAttachmentsStrip
                  controller={attachmentsCtrl}
                  composerAttachmentClass={composerAttachmentClass()}
                  cgearAttachmentMediaClass={cgearAttachmentMediaClass()}
                  cgearAttachmentActionClass={cgearAttachmentActionClass()}
                />
              </View>
            </If>

            <If when={sendCtrl.detectedSecrets().length > 0}>
              <PastedSecretChips
                registry={props.registry}
                environmentId={props.registry.activeEnvironmentId()}
                secrets={sendCtrl.detectedSecrets()}
                pendingSecretRequest={findPasteRedirectSecretRequest(detail()?.items ?? [])}
                onRedact={sendCtrl.handleRedactSecrets}
              />
            </If>

            <Each of={activeContextRows()} key={(row) => row.key}>
              {(row) => (
                <ComposerRichEditorRow
                  rowMeta={untracked(() => row())}
                  registry={props.registry}
                  draft={draft}
                  draftKey={draftKey}
                  error={error}
                  composerFocusWithin={composerFocusWithin}
                  editorFocused={editorFocused}
                  imeComposing={imeComposing}
                  inlineCitationEditor={inlineCitationEditor}
                  cursorAfterContextChip={completionCtrl.cursorAfterContextChip}
                  composerSelection={completionCtrl.composerSelection}
                  dismissedCompletionKey={completionCtrl.dismissedCompletionKey}
                  stashPanelOpen={stashCtrl.stashPanelOpen}
                  stashMenuOpen={stashCtrl.stashMenuOpen}
                  activeStashIndex={stashCtrl.activeStashIndex}
                  mentionMenuOpen={completionCtrl.mentionMenuOpen}
                  historyIndex={stashCtrl.historyIndex}
                  historyUpArmed={stashCtrl.historyUpArmed}
                  historyDownArmed={stashCtrl.historyDownArmed}
                  editingQueuedRunId={queueCtrl.editingQueuedRunId}
                  activeImagePreview={attachmentsCtrl.activeImagePreview}
                  placeholder={() => sendCtrl.sendHint().placeholder}
                  themeStyle={themeStyle}
                  isCGear={isCGear}
                  threads={threads}
                  currentComposerKey={currentComposerKey}
                  bindings={rowBindings}
                  resetHistoryNavigation={stashCtrl.resetHistoryNavigation}
                  restoreStashedDraft={stashCtrl.restoreStashedDraft}
                  moveStashHighlight={stashCtrl.moveStashHighlight}
                  closeStashPanel={stashCtrl.closeStashPanel}
                  acceptMention={completionCtrl.acceptMention}
                  moveMention={completionCtrl.moveMention}
                  dismissCompletion={completionCtrl.dismissCompletion}
                  navigateHistory={stashCtrl.navigateHistory}
                  submitFromKeyboard={sendCtrl.submitFromKeyboard}
                  handleNormalizedAttachmentEvent={attachmentsCtrl.handleNormalizedAttachmentEvent}
                  onOpenFile={props.onOpenFile}
                  onEditorFocus={props.onEditorFocus}
                  onVimHandle={props.onVimHandle}
                  onUserInputActivity={props.onUserInputActivity}
                />
              )}
            </Each>

            <ComposerToolbar
              registry={props.registry}
              attachments={attachmentsCtrl}
              stash={stashCtrl}
              queue={queueCtrl}
              send={sendCtrl}
              draft={draft()}
              isCGear={isCGear()}
              composerKeycapChamfer={composerKeycapChamfer()}
              showRuntimeWarning={
                activeTopicInfo() === null || activeTopicInfo()!.topic.leadMode === "full"
              }
              runtimeWarningLabel={runtimeWarningLabel()}
              modelSelection={modelSelection()}
              modelPickerDisabled={activeThread() === null}
              effortOptionId={effortState()?.optionId}
              effortValues={effortState()?.values}
              effortValue={effortState()?.value}
              modelOptions={modelOptions().length > 0 ? modelOptions() : undefined}
              selectedOptions={selectedOptionsMap()}
              runtimeMode={runtimeValue()}
              allowedRuntimeModes={allowedRuntimeModes()}
              onSelectModel={sendCtrl.changeModel}
              onSelectEffort={sendCtrl.changeThinking}
              onChangeModelOption={sendCtrl.changeModelOption}
              onSelectRuntimeMode={sendCtrl.changeRuntimeMode}
            />

            <If when={sendCtrl.promptLengthValidation().message !== null}>
              <If when={sendCtrl.promptLengthValidation().level === "error"}>
                <Alert
                  variant="destructive"
                  role="alert"
                  testID="composer-prompt-length-validation"
                  class="mt-1.5 rounded-md border-red-500/30 bg-red-500/10 px-2 py-1"
                >
                  <AlertDescription
                    description={sendCtrl.promptLengthValidation().message ?? ""}
                    class="text-xs text-red-700 dark:text-red-300"
                  />
                </Alert>
              </If>
              <If when={sendCtrl.promptLengthValidation().level !== "error"}>
                <View
                  role="status"
                  testID="composer-prompt-length-validation"
                  class="mt-1.5 flex-row items-center gap-1.5"
                >
                  <Text class="text-xs text-amber-800 dark:text-amber-300">
                    {sendCtrl.promptLengthValidation().message ?? ""}
                  </Text>
                </View>
              </If>
            </If>

            <If when={sendCtrl.preparingWorktree()}>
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
                sendCtrl.promptLengthValidation().level !== "error" &&
                (sendCtrl.sendHint().blockedReason !== null ||
                  sendCtrl.sendHint().modeHint !== null)
              }
            >
              <View testID="composer-send-hint" class="mt-1 flex-row items-center gap-1.5">
                <Text
                  class={
                    sendCtrl.sendHint().blockedReason !== null
                      ? "text-xs text-amber-800 dark:text-amber-300"
                      : "text-xs text-muted-foreground"
                  }
                >
                  {sendCtrl.sendHint().blockedReason ?? sendCtrl.sendHint().modeHint ?? ""}
                </Text>
              </View>
            </If>
          </View>
        </View>

        <If when={props.embedded !== true}>
          <BranchToolbar
            registry={props.registry}
            onChangeServer={props.onChangeThreadServer}
            onChangeProject={props.onChangeThreadProject}
            retargeting={props.retargetingThread}
          />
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
              queueMicrotask(() => sendCtrl.submitFromKeyboard(editorState().contextKey));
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
        open={attachmentsCtrl.activeImagePreview() !== null}
        items={attachmentsCtrl.previewItems()}
        initialIndex={attachmentsCtrl.activeImagePreview()?.index ?? 0}
        registry={props.registry}
        onOpenFile={props.onOpenFile}
        onClose={() => attachmentsCtrl.imagePreviewState.set(null)}
      />
    </View>
  );
}
