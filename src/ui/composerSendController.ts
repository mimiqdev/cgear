// Send / steer / queue / side-chat / deferred-worktree execution flow,
// secret redaction, and thread model/runtime update controller for ChatComposer.

import { computed, signal, type Accessor, type Signal } from "nsh";
import { toast } from "nsh-shadcn";

import type {
  ChatAttachment,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  TopicId,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import type { AssistantCitation } from "./assistantCitations";
import { canSwitchThreadWorkspaceMode } from "./branchToolbarLogic";
import { type AttachmentUploadStatus, attachmentSendBlockReason } from "./composerAttachments";
import {
  composerContextKey,
  getComposerSnapshot,
} from "./composerDraftState";
import { getPromptLengthValidation, resolveComposerSendHint } from "./composerQueue";
import {
  deserializeDraftToComposerDoc,
  extractComposerDocCitations,
  hasComposerDocContent,
  serializeComposerDocToWireText,
} from "./composerRichEditor";
import { formatQuotedPrefix } from "./composerStashController";
import {
  RUNTIME_MODES,
  describeError,
  dispatchChecked,
  findModelInfo,
  resolvePiModelSelection,
  withModelOption,
} from "./logic";
import { selectionForModelSwitch } from "./modelPickerOptions";
import {
  detectPastedSecrets,
  hasAnySecretRemaining,
  redactSecretOccurrences,
  type DetectedPastedSecret,
} from "./pastedSecretDetection";
import {
  buildDeferredWorktreeThreadCreateCommand,
  clearPendingWorktree,
  getPendingWorktree,
} from "./pendingWorktree";
import { parseSideChatCommand } from "./sideChat";
import {
  formatTerminalContextsForPrompt,
  type TerminalContextChip,
} from "./terminalContextChips";
import {
  DEFAULT_TOPIC_RECIPIENT,
  resolveTopicRecipientPlaceholder,
  resolveTopicRecipientPrimaryLabel,
  type TopicRecipient,
  type TopicRecipientWorkerOption,
} from "./topicRecipientLogic";

export interface ClearComposerTarget {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  contextKey: string;
  clearDraftText: boolean;
  consumedQuote: { text: string; author: string; onConsumed?: () => void } | null | undefined;
  consumedTerminalContextIds?: readonly string[];
}

export interface CreateComposerSendControllerOptions {
  registry: ClientRegistry;
  store: Accessor<EnvironmentStore | null>;
  activeContextKey: Accessor<string | null>;
  currentComposerKey: () => string | null;
  targetThreadId: Accessor<ThreadId | null>;
  activeThread: Accessor<ThreadShell | null>;
  detail: Accessor<ThreadDetail | null>;
  draft: Signal<string>;
  error: Signal<string | null>;
  attachments: Signal<ChatAttachment[]>;
  attachmentStatuses: Signal<Record<string, AttachmentUploadStatus>>;
  pendingImages: Signal<number>;
  composerAttachmentBlockReason: Accessor<string | null>;
  effortState: Accessor<{ optionId: string; values: string[]; value: string | null } | null>;
  supportsActiveSteering: Accessor<boolean>;
  effectiveRunningMode: Accessor<"steer" | "queue">;
  getRunningSendMode?: () => "steer" | "queue";
  queueHeld: Accessor<boolean>;
  queuedCount: Accessor<number>;
  canPromoteHeadQueued: Accessor<boolean>;
  imeComposing: Signal<boolean>;
  mentionMenuOpen: Accessor<boolean>;
  acceptMention: () => void;
  getPendingQuote: () =>
    | { text: string; author: string; onConsumed?: () => void }
    | null
    | undefined;
  getPendingTerminalContexts: () => readonly TerminalContextChip[] | undefined;
  getOnSideChat: () =>
    | ((input: { prompt: string; citations?: readonly AssistantCitation[] }) => Promise<boolean>)
    | undefined;
  getSideChatDisabledReason: () => string | null | undefined;
  onUserInputActivity?: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  getTopicId?: () => TopicId | null;
  getTopicRecipient?: () => TopicRecipient;
  getTopicWorkers?: () => readonly TopicRecipientWorkerOption[];
  clearComposer: (clearAttachments: boolean, target?: ClearComposerTarget) => void;
  recordSentHistoryForContext: (contextKey: string, text: string) => void;
  setRowDraft: (value: string) => void;
}

export interface ComposerSendController {
  busyByContext: Signal<Record<string, string | null>>;
  preparingWorktreeByContext: Signal<Record<string, boolean>>;
  busyAction: Accessor<string | null>;
  preparingWorktree: Accessor<boolean>;
  detectedSecrets: Accessor<DetectedPastedSecret[]>;
  running: Accessor<boolean>;
  isLeadRecipient: Accessor<boolean>;
  targetRunning: Accessor<boolean>;
  targetSupportsActiveSteering: Accessor<boolean>;
  targetRunningMode: Accessor<"steer" | "queue">;
  resolveSubmitAction: () => "send" | "steer" | "queue";
  hasContent: Accessor<boolean>;
  promptLengthValidation: Accessor<ReturnType<typeof getPromptLengthValidation>>;
  canSend: Accessor<boolean>;
  sendHint: Accessor<ReturnType<typeof resolveComposerSendHint>>;
  setContextBusy: (contextKey: string, action: string | null) => void;
  setPreparingWorktree: (contextKey: string, active: boolean) => void;
  handleRedactSecrets: (
    targets: readonly DetectedPastedSecret[],
    replacementFor: (secret: DetectedPastedSecret) => string,
  ) => boolean;
  updateThread: (patch: {
    modelSelection?: ModelSelection;
    runtimeMode?: RuntimeMode;
  }) => Promise<void>;
  changeModel: (instanceId: ProviderInstanceId, modelId: string) => void;
  changeThinking: (value: string | null) => void;
  changeModelOption: (optionId: string, value: unknown) => void;
  changeRuntimeMode: (value: string | null) => void;
  runAction: (kind: "send" | "steer" | "queue") => Promise<void>;
  submitFromKeyboard: (originKey?: string | null) => void;
}

export function createComposerSendController(
  options: CreateComposerSendControllerOptions,
): ComposerSendController {
  const {
    registry,
    store,
    activeContextKey,
    currentComposerKey,
    targetThreadId,
    activeThread,
    detail,
    draft,
    error,
    attachments,
    attachmentStatuses,
    pendingImages,
    composerAttachmentBlockReason,
    effortState,
    supportsActiveSteering,
    effectiveRunningMode,
    getRunningSendMode,
    queueHeld,
    queuedCount,
    canPromoteHeadQueued,
    imeComposing,
    mentionMenuOpen,
    acceptMention,
    getPendingQuote,
    getPendingTerminalContexts,
    getOnSideChat,
    getSideChatDisabledReason,
    onUserInputActivity,
    getTopicId,
    getTopicRecipient,
    getTopicWorkers,
    clearComposer,
    recordSentHistoryForContext,
    setRowDraft,
  } = options;

  const busyByContext = signal<Record<string, string | null>>({});
  const preparingWorktreeByContext = signal<Record<string, boolean>>({});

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

  const detectedSecrets = computed(() => detectPastedSecrets(draft()));

  const handleRedactSecrets = (
    targets: readonly DetectedPastedSecret[],
    replacementFor: (secret: DetectedPastedSecret) => string,
  ): boolean => {
    const current = draft();
    const next = redactSecretOccurrences(current, targets, replacementFor);
    if (next === current) return false;
    draft.set(next);
    setRowDraft(next);
    const envId = registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (envId !== null && threadId !== null) {
      void registry.setDraft(envId, threadId, next).catch((persistError) => {
        error.set(describeError(persistError));
      });
    }
    return !hasAnySecretRemaining(next, targets);
  };

  const running = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return thread.status === "running" || thread.status === "waiting_approval";
  });

  const isLeadRecipient = computed(
    () => (getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT).kind === "lead",
  );

  const selectedWorkerThread = computed<ThreadShell | null>(() => {
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind !== "worker") return null;
    return store()?.threads().find((t) => t.id === recipient.threadId) ?? null;
  });

  const selectedWorkerOption = computed<TopicRecipientWorkerOption | null>(() => {
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind !== "worker") return null;
    return (getTopicWorkers?.() ?? []).find((w) => w.threadId === recipient.threadId) ?? null;
  });

  const targetRunning = computed(() => {
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind === "lead") return running();
    if (recipient.kind === "all") return false;
    const workerThread = selectedWorkerThread();
    if (workerThread !== null) {
      return (
        workerThread.activeRunId !== null ||
        workerThread.status === "running" ||
        workerThread.status === "waiting_approval"
      );
    }
    return selectedWorkerOption()?.isRunning === true;
  });

  const targetSupportsActiveSteering = computed(() => {
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind === "lead") return supportsActiveSteering();
    if (recipient.kind === "all") return false;
    const workerThread = selectedWorkerThread();
    if (workerThread === null || workerThread.activeRunId === null) return false;
    const providerId =
      workerThread.modelSelection?.instanceId ??
      workerThread.providerInstanceId ??
      selectedWorkerOption()?.providerId ??
      null;
    if (providerId === null) return false;
    const provider = (store()?.providers() ?? []).find(
      (entry) => entry.instanceId === providerId,
    );
    return provider?.capabilities?.turns?.supportsActiveSteering === true;
  });

  const targetRunningMode = computed<"steer" | "queue">(() => {
    if (!targetSupportsActiveSteering()) return "queue";
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind === "lead") return effectiveRunningMode();
    return getRunningSendMode ? getRunningSendMode() : effectiveRunningMode();
  });

  const resolveSubmitAction = (): "send" | "steer" | "queue" => {
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind === "all") return "send";
    if (
      recipient.kind === "lead" &&
      attachments().length === 0 &&
      parseSideChatCommand(draft().trim()) !== null
    ) {
      return "send";
    }
    if (targetRunning()) {
      const mode = targetRunningMode();
      if (
        mode === "steer" &&
        hasComposerDocContent(deserializeDraftToComposerDoc(draft()))
      ) {
        return "steer";
      }
      return "queue";
    }
    return "send";
  };

  const hasContent = computed(
    () =>
      attachments().length > 0 ||
      (getPendingTerminalContexts()?.length ?? 0) > 0 ||
      hasComposerDocContent(deserializeDraftToComposerDoc(draft())),
  );

  const promptLengthValidation = computed(() => {
    const quote = getPendingQuote()?.text;
    const baseText = (quote?.trim() ? formatQuotedPrefix(quote) : "") + draft().trim();
    const withTerminals = formatTerminalContextsForPrompt(
      getPendingTerminalContexts() ?? [],
      baseText,
    );
    return getPromptLengthValidation(withTerminals);
  });

  const canSend = computed(
    () =>
      busyAction() === null &&
      pendingImages() === 0 &&
      hasContent() &&
      promptLengthValidation().level !== "error",
  );

  const sendHint = computed(() => {
    const base = resolveComposerSendHint({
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
      queuedCount: queuedCount(),
      canPromoteHead: canPromoteHeadQueued(),
    });
    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    if (recipient.kind === "lead") {
      if (base.primaryAction === "steer" && resolveSubmitAction() === "queue") {
        return {
          ...base,
          primaryAction: "queue" as const,
          primaryLabel: "Queue message (Enter)",
        };
      }
      return base;
    }
    const workers = getTopicWorkers?.() ?? [];
    const placeholder = resolveTopicRecipientPlaceholder(recipient, workers);
    const targetAction = resolveSubmitAction();
    const primaryLabel = resolveTopicRecipientPrimaryLabel(recipient, workers, targetAction);
    if (placeholder === null && primaryLabel === null) return base;
    return {
      ...base,
      ...(placeholder !== null ? { placeholder } : {}),
      ...(primaryLabel !== null ? { primaryLabel } : {}),
    };
  });

  const updateThread = async (patch: {
    modelSelection?: ModelSelection;
    runtimeMode?: RuntimeMode;
  }) => {
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const connection = registry.getConnection(environmentId);
    error.set(null);
    try {
      await dispatchChecked(registry, environmentId, {
        type: "threadUpdate",
        threadId: thread.id,
        ...patch,
      });
      if (
        patch.modelSelection &&
        thread.projectId !== null &&
        connection === registry.getConnection(environmentId)
      ) {
        void registry
          .recordModelUsage(environmentId, thread.projectId, patch.modelSelection)
          .catch(() => undefined);
      }
    } catch (updateError) {
      if (
        environmentId === registry.activeEnvironmentId() &&
        activeThread()?.id === thread.id
      ) {
        error.set(describeError(updateError));
      }
    }
  };

  const changeModel = (instanceId: ProviderInstanceId, modelId: string) => {
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (thread === null || environmentId === null) return;
    const selection = selectionForModelSwitch(
      instanceId,
      modelId,
      findModelInfo(store(), instanceId, modelId),
      thread.modelSelection,
      registry.getModelPreference(environmentId, instanceId, modelId),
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
    const environmentId = registry.activeEnvironmentId();
    if (environmentId !== null) {
      void registry.setPreferredRuntimeMode(environmentId, mode).catch(() => undefined);
    }
    void updateThread({ runtimeMode: mode });
  };

  const runAction = async (kind: "send" | "steer" | "queue") => {
    if (busyAction() !== null) return;
    const text = draft().trim();
    if (pendingImages() > 0) return;
    const currentAttachments = attachments();
    const currentTerminalContexts = (getPendingTerminalContexts() ?? []).slice();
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

    const recipient = getTopicRecipient?.() ?? DEFAULT_TOPIC_RECIPIENT;
    const sideChatCommand =
      recipient.kind === "lead" && currentAttachments.length === 0
        ? parseSideChatCommand(text)
        : null;
    if (sideChatCommand !== null) {
      const environmentId = registry.activeEnvironmentId();
      const thread = activeThread();
      if (environmentId === null || thread === null) return;
      const sideChatDisabledReason = getSideChatDisabledReason();
      if (sideChatDisabledReason !== undefined && sideChatDisabledReason !== null) {
        error.set(sideChatDisabledReason);
        return;
      }
      const onSideChat = getOnSideChat();
      if (onSideChat !== undefined) {
        const originKey = composerContextKey(environmentId, thread.id);
        const originDraftRaw = draft();
        const pendingQuote = getPendingQuote() ?? null;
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
          const started = await onSideChat({
            prompt: sidePrompt,
            ...(sideCitations.length > 0 ? { citations: sideCitations } : {}),
          });
          if (started) {
            const draftUnchanged =
              (currentComposerKey() === originKey
                ? draft()
                : registry.getDraft(environmentId, thread.id)) === originDraftRaw;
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

    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    onUserInputActivity?.(environmentId, thread.id);
    const originKey = composerContextKey(environmentId, thread.id);
    const originSnapshot = getComposerSnapshot(registry, originKey);

    const topicWorkers = getTopicWorkers?.() ?? [];
    const activeTopicId = getTopicId?.() ?? null;
    if (recipient.kind !== "lead") {
      if (recipient.kind === "worker" && kind === "steer" && currentAttachments.length > 0) {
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
      const pendingQuote = getPendingQuote() ?? null;
      const quotePrefix =
        pendingQuote !== null && pendingQuote.text.trim() !== ""
          ? formatQuotedPrefix(pendingQuote.text)
          : "";
      const outgoingText = formatTerminalContextsForPrompt(
        currentTerminalContexts,
        `${quotePrefix}${serializeComposerDocToWireText(deserializeDraftToComposerDoc(text))}`,
      );
      const restoreOriginDraft = (savedAttachmentStatuses: Record<string, AttachmentUploadStatus>) => {
        const currentDraftNow =
          currentComposerKey() === originKey
            ? draft()
            : registry.getDraft(environmentId, thread.id);
        if (currentDraftNow === "" && originDraftRaw !== "") {
          if (currentComposerKey() === originKey) {
            setRowDraft(originDraftRaw);
            draft.set(originDraftRaw);
          } else {
            void registry
              .setDraft(environmentId, thread.id, originDraftRaw)
              .catch(() => undefined);
          }
        }
        if (currentAttachments.length > 0) {
          const snap = getComposerSnapshot(registry, originKey);
          if (snap.attachments.length === 0) {
            snap.attachments = currentAttachments.slice();
            snap.attachmentStatuses = savedAttachmentStatuses;
            if (currentComposerKey() === originKey) {
              attachments.set(currentAttachments.slice());
              attachmentStatuses.set(savedAttachmentStatuses);
            }
          }
        }
      };

      error.set(null);
      setContextBusy(originKey, "send");
      try {
        if (recipient.kind === "all") {
          if (activeTopicId === null) {
            throw new Error("No active Topic found for broadcast.");
          }
          const runId = crypto.randomUUID();
          const envStore = store();
          const insertedOptimistic =
            envStore !== null
              ? envStore.addOptimisticUserMessage(thread.id, runId, outgoingText, currentAttachments) !==
                null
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
            await dispatchChecked(registry, environmentId, {
              type: "topicBroadcastMessage",
              topicId: activeTopicId,
              runId,
              text: outgoingText,
              queueIfRunning: true,
              ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
            });
            toast.success(
              `Broadcast sent to Lead & ${topicWorkers.length} worker${topicWorkers.length === 1 ? "" : "s"}`,
            );
          } catch (sendError) {
            if (insertedOptimistic) {
              envStore?.removeOptimisticUserMessage(thread.id, runId);
            }
            restoreOriginDraft(savedAttachmentStatuses);
            throw sendError;
          }
        } else {
          const targetWorker = topicWorkers.find((w) => w.threadId === recipient.threadId);
          if (targetWorker === undefined) {
            throw new Error("Selected worker is no longer active.");
          }
          const runId = crypto.randomUUID();
          const envStore = store();
          const workerThread =
            envStore?.threads().find((t) => t.id === targetWorker.threadId) ?? null;
          const shouldSteer =
            kind === "steer" &&
            currentAttachments.length === 0 &&
            Boolean(workerThread?.activeRunId);
          const insertedOptimistic =
            !shouldSteer && envStore !== null
              ? envStore.addOptimisticUserMessage(
                  targetWorker.threadId,
                  runId,
                  outgoingText,
                  currentAttachments,
                ) !== null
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
            if (shouldSteer && workerThread?.activeRunId) {
              await dispatchChecked(registry, environmentId, {
                type: "runSteer",
                threadId: targetWorker.threadId,
                targetRunId: workerThread.activeRunId,
                text: outgoingText,
                createdBy: "user",
                creationSource: "client",
              });
            } else {
              await dispatchChecked(registry, environmentId, {
                type: "runSendMessage",
                threadId: targetWorker.threadId,
                runId,
                text: outgoingText,
                createdBy: "user",
                creationSource: "client",
                queueIfRunning: true,
                ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
              });
            }
            toast.success(
              shouldSteer
                ? `Steered @${targetWorker.label}`
                : `Sent to @${targetWorker.label}`,
            );
          } catch (sendError) {
            if (insertedOptimistic) {
              envStore?.removeOptimisticUserMessage(targetWorker.threadId, runId);
            }
            restoreOriginDraft(savedAttachmentStatuses);
            throw sendError;
          }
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
    const pendingQuote = getPendingQuote() ?? null;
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
            ? registry.getPreferredModelForProject(environmentId, thread.projectId)
            : null) ??
          resolvePiModelSelection(store());
        await dispatchChecked(
          registry,
          environmentId,
          buildDeferredWorktreeThreadCreateCommand({
            thread,
            threadId: nextThreadId,
            modelSelection,
            pending: pendingWorktree,
          }),
        );
        clearPendingWorktree(environmentId, thread.id);
        const createdThreadId = nextThreadId;
        const targetContextKey = composerContextKey(environmentId, createdThreadId);
        try {
          await dispatchChecked(registry, environmentId, {
            type: "runSendMessage",
            threadId: createdThreadId,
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
              : registry.getDraft(environmentId, thread.id);
          const fallbackDraft = currentDraft !== "" ? currentDraft : originDraftRaw;
          if (fallbackDraft !== "") {
            void registry
              .setDraft(environmentId, createdThreadId, fallbackDraft)
              .catch(() => undefined);
          }
          const targetSnapshot = getComposerSnapshot(registry, targetContextKey);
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
            registry.selectEnvironmentProjectThread(
              environmentId,
              thread.projectId,
              createdThreadId,
            );
          }
          void registry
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
            : registry.getDraft(environmentId, thread.id);
        const draftUnchanged = latestDraft === originDraftRaw;
        if (!draftUnchanged && latestDraft !== "") {
          void registry
            .setDraft(environmentId, createdThreadId, latestDraft)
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
          registry.selectEnvironmentProjectThread(
            environmentId,
            thread.projectId,
            createdThreadId,
          );
        }
        void registry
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
        const insertedOptimistic =
          !isSlashSystemCommand && envStore !== null
            ? envStore.addOptimisticUserMessage(thread.id, runId, outgoingText, currentAttachments) !==
              null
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
          await dispatchChecked(registry, environmentId, {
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
              : registry.getDraft(environmentId, thread.id);
          if (currentDraftNow === "" && originDraftRaw !== "") {
            if (currentComposerKey() === originKey) {
              setRowDraft(originDraftRaw);
              draft.set(originDraftRaw);
            } else {
              void registry
                .setDraft(environmentId, thread.id, originDraftRaw)
                .catch(() => undefined);
            }
          }
          if (currentAttachments.length > 0) {
            const snap = getComposerSnapshot(registry, originKey);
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
        await dispatchChecked(registry, environmentId, {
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
            : registry.getDraft(environmentId, thread.id)) === originDraftRaw;
        clearComposer(false, {
          environmentId,
          threadId: thread.id,
          contextKey: originKey,
          clearDraftText: draftUnchanged,
          consumedQuote: pendingQuote,
          consumedTerminalContextIds,
        });
      } else {
        await dispatchChecked(registry, environmentId, {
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
            : registry.getDraft(environmentId, thread.id)) === originDraftRaw;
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

  const submitFromKeyboard = (originKey?: string | null) => {
    if (originKey !== undefined && originKey !== currentComposerKey()) return;
    if (imeComposing()) return;
    if (mentionMenuOpen()) return acceptMention();
    if (!canSend()) return;
    void runAction(resolveSubmitAction());
  };

  return {
    busyByContext,
    preparingWorktreeByContext,
    busyAction,
    preparingWorktree,
    detectedSecrets,
    running,
    isLeadRecipient,
    targetRunning,
    targetSupportsActiveSteering,
    targetRunningMode,
    resolveSubmitAction,
    hasContent,
    promptLengthValidation,
    canSend,
    sendHint,
    setContextBusy,
    setPreparingWorktree,
    handleRedactSecrets,
    updateThread,
    changeModel,
    changeThinking,
    changeModelOption,
    changeRuntimeMode,
    runAction,
    submitFromKeyboard,
  };
}
