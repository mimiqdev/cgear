// Queued messages, steer-vs-queue mode, inline edit/save/undo/recovery, reorder,
// and stop/force-stop controller for ChatComposer.

import { computed, signal, untracked, type Accessor, type Signal } from "nsh";

import type {
  ChatAttachment,
  ModelSelection,
  RunRecord,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore, FollowUpBehavior } from "../runtime";
import { formatPromptPreviewWithCitations } from "./assistantCitations";
import {
  composerContextKey,
  createImeCompositionTracker,
  getComposerSnapshot,
} from "./composerDraftState";
import {
  type QueuedEditDraft,
  type QueuedEditRecoveryNotice,
  type QueuedEditUndoOffer,
  appendRecoveredEditToDraft,
  computeVisibleQueuedRows,
  getPromptLengthValidation,
  getQueuedContextState,
  getUserQueuedEntries,
  isAutomaticQueuedRun,
  isResultRecoveryInput,
  persistQueuedEditDrafts,
  queuedEditChanged,
  reorderQueuedRunIdsForMove,
  resolveQueuedEditDeparture,
  resolveQueuedPromotion,
} from "./composerQueue";
import { describeError, dispatchChecked, encodeModelValue, modelLabelForSelection, modelSelectItems } from "./logic";

export interface QueuedRunEntry {
  run: RunRecord;
  rawText: string;
  preview: string;
  attachments: ChatAttachment[];
  resultRecovery: boolean;
}

export interface QueuedSavedDraftEntry {
  runId: string;
  preview: string;
  saved: QueuedEditDraft;
}

export interface CreateComposerQueueControllerOptions {
  registry: ClientRegistry;
  store: Accessor<EnvironmentStore | null>;
  activeContextKey: Accessor<string | null>;
  currentComposerKey: () => string | null;
  activeThread: Accessor<ThreadShell | null>;
  detail: Accessor<ThreadDetail | null>;
  modelSelection: Accessor<ModelSelection | null>;
  draft: Signal<string>;
  error: Signal<string | null>;
  busyAction: Accessor<string | null>;
  setContextBusy: (contextKey: string, action: string | null) => void;
  setPreparingWorktree: (contextKey: string, active: boolean) => void;
  changeDraft: (value: string) => void;
  setRowDraft: (value: string) => void;
  focusComposerAtEnd: (originKey: string, pos: number) => void;
  restorePreviewFocus: (originKey: string) => void;
}

export interface ComposerQueueController {
  runningSendMode: Signal<FollowUpBehavior>;
  editingQueuedRunId: Signal<string | null>;
  editingQueuedOriginalText: Signal<string>;
  editingQueuedText: Signal<string>;
  editingQueuedOriginalFollowsThread: Signal<boolean>;
  editingQueuedOriginalModel: Signal<ModelSelection | null>;
  editingQueuedModelSelection: Signal<ModelSelection | null>;
  stopRequestedForRunId: Signal<string | null>;
  forceStopping: Signal<boolean>;
  queueError: Signal<string | null>;
  queueUndoOffer: Signal<QueuedEditUndoOffer | null>;
  queueRecoveryNotice: Signal<QueuedEditRecoveryNotice | null>;
  queueSavedEditDrafts: Signal<Record<string, QueuedEditDraft>>;
  queueShowAll: Signal<boolean>;
  queueHydratedForKey: Signal<string | null>;
  queuedEditIme: ReturnType<typeof createImeCompositionTracker>;
  busyQueuedRunId: Accessor<string | null>;
  supportsActiveSteering: Accessor<boolean>;
  effectiveRunningMode: Accessor<"steer" | "queue">;
  activeRunningRunId: Accessor<string | null>;
  queueHeld: Accessor<boolean>;
  allQueuedEntries: Accessor<QueuedRunEntry[]>;
  queuedEntries: Accessor<QueuedRunEntry[]>;
  queuedVisible: Accessor<ReturnType<typeof computeVisibleQueuedRows<QueuedRunEntry>>>;
  queuedSavedDraftEntries: Accessor<QueuedSavedDraftEntry[]>;
  headQueuedEntry: Accessor<QueuedRunEntry | null>;
  canPromoteHeadQueued: Accessor<boolean>;
  queuedEditModelSelectItems: Accessor<Array<{ value: string; title: string; disabled: boolean }>>;
  queuedEditModelValue: Accessor<string>;
  queuedEditModelLabel: Accessor<string>;
  setQueueBusy: (contextKey: string, action: string | null) => void;
  setQueueError: (contextKey: string, message: string | null) => void;
  setQueueUndoOffer: (contextKey: string, offer: QueuedEditUndoOffer | null) => void;
  setQueueRecoveryNotice: (contextKey: string, notice: QueuedEditRecoveryNotice | null) => void;
  syncSavedQueuedEditDraft: (
    contextKey: string,
    runId: string,
    entry: QueuedEditDraft | null,
  ) => void;
  saveContextState: (contextKey: string) => void;
  restoreFromSnapshot: (contextKey: string) => void;
  syncFollowUpBehavior: () => void;
  resetForContext: () => void;
  resetEmpty: () => void;
  reconcileDepartedRuns: () => void;
  reconcileStopRequest: () => void;
  cancelQueuedRun: (runId: string) => Promise<void>;
  resumeQueuedRuns: () => Promise<void>;
  startQueuedNow: (runId: string) => Promise<void>;
  steerQueuedNow: (runId: string) => Promise<void>;
  startEditQueuedRun: (runId: string, rawText: string) => void;
  updateEditingQueuedText: (runId: string, value: string) => void;
  cancelEditQueuedRun: () => void;
  discardSavedQueuedEdit: (runId: string) => void;
  appendRecoveredQueuedEdit: () => void;
  saveEditQueuedRun: (runId: string) => Promise<void>;
  undoQueuedEdit: () => Promise<void>;
  moveQueuedRun: (runId: string, delta: -1 | 1) => Promise<void>;
  promoteHeadQueuedFromKeyboard: () => void;
  stopRun: () => Promise<void>;
  forceStopRun: () => Promise<void>;
}

export function createComposerQueueController(
  options: CreateComposerQueueControllerOptions,
): ComposerQueueController {
  const {
    registry,
    store,
    activeContextKey,
    currentComposerKey,
    activeThread,
    detail,
    modelSelection,
    draft,
    error,
    busyAction,
    setContextBusy,
    setPreparingWorktree,
    changeDraft,
    setRowDraft,
    focusComposerAtEnd,
    restorePreviewFocus,
  } = options;

  let lastFollowUpDefault: FollowUpBehavior = untracked(() => registry.followUpBehavior());
  const runningSendMode = signal<FollowUpBehavior>(lastFollowUpDefault);
  const queuedEditIme = createImeCompositionTracker();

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

  const busyQueuedRunId = computed<string | null>(() => {
    const key = activeContextKey();
    if (key === null) return null;
    return busyQueuedByContext()[key] ?? null;
  });

  const setQueueBusy = (contextKey: string, action: string | null) => {
    const state = getQueuedContextState(registry, contextKey);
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
    const state = getQueuedContextState(registry, contextKey);
    state.queueError = message;
    if (currentComposerKey() === contextKey) queueError.set(message);
  };

  const setQueueUndoOffer = (
    contextKey: string,
    offer: QueuedEditUndoOffer | null,
  ) => {
    const state = getQueuedContextState(registry, contextKey);
    state.undoOffer = offer;
    if (currentComposerKey() === contextKey) queueUndoOffer.set(offer);
  };

  const setQueueRecoveryNotice = (
    contextKey: string,
    notice: QueuedEditRecoveryNotice | null,
  ) => {
    const state = getQueuedContextState(registry, contextKey);
    state.recoveryNotice = notice;
    if (currentComposerKey() === contextKey) queueRecoveryNotice.set(notice);
  };

  const syncSavedQueuedEditDraft = (
    contextKey: string,
    runId: string,
    entry: QueuedEditDraft | null,
  ) => {
    const state = getQueuedContextState(registry, contextKey);
    const next = { ...state.savedEditDrafts };
    if (entry === null || !queuedEditChanged(entry.originalText, entry.text)) {
      delete next[runId];
    } else {
      next[runId] = { ...entry };
    }
    state.savedEditDrafts = next;
    if (currentComposerKey() === contextKey) queueSavedEditDrafts.set(next);
    void persistQueuedEditDrafts(registry, contextKey, next);
  };

  const isAutomaticRunId = (runId: string): boolean => {
    const run = untracked(() => detail())?.runs.find((candidate) => candidate.id === runId);
    return run !== undefined && isAutomaticQueuedRun(run);
  };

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

  const allQueuedEntries = computed<QueuedRunEntry[]>(() => {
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
        const preview = formatPromptPreviewWithCitations(rawText, 120, "Queued message");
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

  const queuedSavedDraftEntries = computed<QueuedSavedDraftEntry[]>(() => {
    const entries = queuedEntries();
    const saved = queueSavedEditDrafts();
    const editingId = editingQueuedRunId();
    const list: QueuedSavedDraftEntry[] = [];
    for (const entry of entries) {
      if (entry.run.id === editingId) continue;
      const draftEntry = saved[entry.run.id];
      if (draftEntry === undefined) continue;
      const preview = formatPromptPreviewWithCitations(draftEntry.text, 80, "Empty draft");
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

  const isResultRecoveryRunId = (runId: string) =>
    untracked(() => queuedEntries()).some(
      (entry) => entry.run.id === runId && entry.resultRecovery,
    );

  const saveContextState = (contextKey: string) => {
    const defaultMode = untracked(() => registry.followUpBehavior());
    const currentMode = untracked(() => runningSendMode());
    const snapshot = getComposerSnapshot(registry, contextKey);
    if (currentMode === defaultMode) {
      snapshot.runningSendMode = null;
      snapshot.runningSendModeBase = null;
    } else {
      snapshot.runningSendMode = currentMode;
      snapshot.runningSendModeBase = defaultMode;
    }
    const qState = getQueuedContextState(registry, contextKey);
    qState.showAll = untracked(() => queueShowAll());
    qState.queueError = untracked(() => queueError());
    qState.undoOffer = untracked(() => queueUndoOffer());
    qState.recoveryNotice = untracked(() => queueRecoveryNotice());
    qState.editingRunId = null;
    qState.editingOriginalText = "";
    qState.editingText = "";
  };

  const resetForContext = () => {
    queuedEditIme.reset();
    editingQueuedRunId.set(null);
    editingQueuedOriginalText.set("");
    editingQueuedText.set("");
    editingQueuedOriginalFollowsThread.set(true);
    editingQueuedOriginalModel.set(null);
    editingQueuedModelSelection.set(null);
    stopRequestedForRunId.set(null);
    forceStopping.set(false);
  };

  const restoreFromSnapshot = (contextKey: string) => {
    const defaultMode = untracked(() => registry.followUpBehavior());
    lastFollowUpDefault = defaultMode;
    const snapshot = getComposerSnapshot(registry, contextKey);
    const qState = getQueuedContextState(registry, contextKey);
    if (snapshot.runningSendMode !== null && snapshot.runningSendModeBase === defaultMode) {
      runningSendMode.set(snapshot.runningSendMode);
    } else {
      snapshot.runningSendMode = null;
      snapshot.runningSendModeBase = null;
      runningSendMode.set(defaultMode);
    }
    queueError.set(qState.queueError);
    queueUndoOffer.set(qState.undoOffer);
    queueRecoveryNotice.set(qState.recoveryNotice);
    queueSavedEditDrafts.set({ ...qState.savedEditDrafts });
    queueShowAll.set(qState.showAll);
    queueHydratedForKey.set(qState.hydrated ? contextKey : null);
  };

  const syncFollowUpBehavior = () => {
    const nextDefault = registry.followUpBehavior();
    if (nextDefault === lastFollowUpDefault) return;
    lastFollowUpDefault = nextDefault;
    runningSendMode.set(nextDefault);
    const key = untracked(() => activeContextKey());
    if (key !== null) {
      const snapshot = getComposerSnapshot(registry, key);
      snapshot.runningSendMode = null;
      snapshot.runningSendModeBase = null;
    }
  };

  const resetEmpty = () => {
    const defaultMode = untracked(() => registry.followUpBehavior());
    lastFollowUpDefault = defaultMode;
    runningSendMode.set(defaultMode);
    queueError.set(null);
    queueUndoOffer.set(null);
    queueRecoveryNotice.set(null);
    queueSavedEditDrafts.set({});
    queueShowAll.set(false);
    queueHydratedForKey.set(null);
  };

  const reconcileDepartedRuns = () => {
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
  };

  const reconcileStopRequest = () => {
    const activeId = activeRunningRunId();
    const requestedId = untracked(() => stopRequestedForRunId());
    if (requestedId !== null && requestedId !== activeId) {
      stopRequestedForRunId.set(null);
    }
  };

  const cancelQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      await dispatchChecked(registry, environmentId, {
        type: "runCancelQueued",
        threadId: thread.id,
        runId,
      });
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(registry, originKey).undoOffer?.runId === runId) {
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
      if (getQueuedContextState(registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const resumeQueuedRuns = async () => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, "__resume__");
    try {
      const receipt = await registry.resumeQueue(environmentId, thread.id);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected resuming the queue.");
      }
    } catch (resumeError) {
      setQueueError(originKey, describeError(resumeError));
    } finally {
      if (getQueuedContextState(registry, originKey).busyRunId === "__resume__") {
        setQueueBusy(originKey, null);
      }
    }
  };

  const startQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await registry.startQueuedRun(environmentId, thread.id, runId);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected starting the queued message.");
      }
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(registry, originKey).undoOffer?.runId === runId) {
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
      if (getQueuedContextState(registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const steerQueuedNow = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    if (isResultRecoveryRunId(runId)) return;
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await registry.promoteQueuedRunToSteer(environmentId, thread.id, runId);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected promoting the queued message.");
      }
      syncSavedQueuedEditDraft(originKey, runId, null);
      if (getQueuedContextState(registry, originKey).undoOffer?.runId === runId) {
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
      if (getQueuedContextState(registry, originKey).busyRunId === runId) {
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
    const qState = getQueuedContextState(registry, originKey);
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
    const qState = getQueuedContextState(registry, originKey);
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
      const qState = getQueuedContextState(registry, originKey);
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
    setRowDraft(nextDraft);
    changeDraft(nextDraft);
    setQueueRecoveryNotice(originKey, null);
    focusComposerAtEnd(originKey, nextDraft.length);
  };

  const saveEditQueuedRun = async (runId: string) => {
    if (busyQueuedRunId() !== null || isAutomaticRunId(runId)) return;
    if (queuedEditIme.isComposing()) return;
    const environmentId = registry.activeEnvironmentId();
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

    const qState = getQueuedContextState(registry, originKey);
    qState.editingRunId = runId;
    qState.editingOriginalText = previousText;
    qState.editingText = rawEdited;
    setQueueError(originKey, null);
    setQueueBusy(originKey, runId);
    try {
      const receipt = await registry.editQueuedRun(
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
      if (getQueuedContextState(registry, originKey).busyRunId === runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const undoQueuedEdit = async () => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = registry.activeEnvironmentId();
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
      const receipt = await registry.editQueuedRun(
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
      if (getQueuedContextState(registry, originKey).busyRunId === offer.runId) {
        setQueueBusy(originKey, null);
      }
    }
  };

  const moveQueuedRun = async (runId: string, delta: -1 | 1) => {
    if (busyQueuedRunId() !== null) return;
    const environmentId = registry.activeEnvironmentId();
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
      const receipt = await registry.reorderQueuedRuns(environmentId, thread.id, nextIds);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected reordering queued messages.");
      }
    } catch (reorderError) {
      setQueueError(originKey, describeError(reorderError));
    } finally {
      if (getQueuedContextState(registry, originKey).busyRunId === runId) {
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

  const stopRun = async () => {
    if (busyAction() !== null) return;
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId = activeRunningRunId();
    if (runId === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    stopRequestedForRunId.set(runId);
    setContextBusy(originKey, "stop");
    try {
      await dispatchChecked(registry, environmentId, {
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
    const environmentId = registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId = activeRunningRunId();
    if (runId === null) return;
    const originKey = composerContextKey(environmentId, thread.id);
    error.set(null);
    forceStopping.set(true);
    try {
      const receipt = await registry.forceStopThread(environmentId, thread.id, runId);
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
    const currentStore = registry.activeStore();
    const baseItems = modelSelectItems(
      currentStore,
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
    return modelLabelForSelection(registry.activeStore(), pinned);
  });

  return {
    runningSendMode,
    editingQueuedRunId,
    editingQueuedOriginalText,
    editingQueuedText,
    editingQueuedOriginalFollowsThread,
    editingQueuedOriginalModel,
    editingQueuedModelSelection,
    stopRequestedForRunId,
    forceStopping,
    queueError,
    queueUndoOffer,
    queueRecoveryNotice,
    queueSavedEditDrafts,
    queueShowAll,
    queueHydratedForKey,
    queuedEditIme,
    busyQueuedRunId,
    supportsActiveSteering,
    effectiveRunningMode,
    activeRunningRunId,
    queueHeld,
    allQueuedEntries,
    queuedEntries,
    queuedVisible,
    queuedSavedDraftEntries,
    headQueuedEntry,
    canPromoteHeadQueued,
    queuedEditModelSelectItems,
    queuedEditModelValue,
    queuedEditModelLabel,
    setQueueBusy,
    setQueueError,
    setQueueUndoOffer,
    setQueueRecoveryNotice,
    syncSavedQueuedEditDraft,
    saveContextState,
    restoreFromSnapshot,
    syncFollowUpBehavior,
    resetForContext,
    resetEmpty,
    reconcileDepartedRuns,
    reconcileStopRequest,
    cancelQueuedRun,
    resumeQueuedRuns,
    startQueuedNow,
    steerQueuedNow,
    startEditQueuedRun,
    updateEditingQueuedText,
    cancelEditQueuedRun,
    discardSavedQueuedEdit,
    appendRecoveredQueuedEdit,
    saveEditQueuedRun,
    undoQueuedEdit,
    moveQueuedRun,
    promoteHeadQueuedFromKeyboard,
    stopRun,
    forceStopRun,
  };
}
