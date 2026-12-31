// Thread selection and bulk actions for the Sidebar: which rows are selected, selection and
// range modes, modifier and long presses, select all, and running, cancelling and reporting a
// bulk action (settle, pin, archive, fork, delete, copy IDs) over the visible rows.
//
// Sidebar creates one controller for its lifetime and wires it into the thread rows, the
// selection bar, the bulk menu, the delete confirmation and the Vim controller.

import type { Accessor, PressEvent, Signal } from "nsh";
import { computed, effect, signal } from "nsh";
import { toast } from "nsh-shadcn";
import { describeError, dispatchChecked } from "./logic";
import { threadIdentityKey } from "./sidebarOrganization";
import { copyTextToClipboard } from "./sidebarRows";
import {
  createBulkCancelToken,
  EMPTY_THREAD_SELECTION,
  executeBulkThreadAction,
  formatBulkOperationFeedback,
  formatHiddenDeselectedNotice,
  formatThreadIdsForClipboard,
  getThreadKeysToDeselectAfterDelete,
  isSelectionModPress,
  rangeSelectThread,
  reconcileSelectionWithVisible,
  removeFromSelection,
  resolveVisibleBulkTargets,
  selectAllVisibleThreads,
  summarizeBulkSelection,
  toggleThreadSelection,
  type BulkActionSummary,
  type BulkCancelToken,
  type BulkFeedbackBanner,
  type BulkOperationProgress,
  type BulkThreadAction,
  type PressModifiersLike,
  type SidebarVisibleThreadEntry,
  type RowMoveGuard,
  type ThreadSelectionState,
} from "./sidebarSelection";
import type { SidebarProps } from "./Sidebar";

/** Thread selection and bulk actions over the Sidebar's visible thread rows. */
export interface SidebarBulkSelection {
  selectionState: Signal<ThreadSelectionState>;
  /** Selection mode: plain presses toggle rows instead of opening them. */
  selectionMode: Signal<boolean>;
  /** The next press selects the range from the anchor instead of toggling one row. */
  rangeMode: Signal<boolean>;
  /** Progress of the running bulk action, or null when none runs. */
  bulkProgress: Signal<BulkOperationProgress | null>;
  /** The banner under the selection bar reporting the last bulk action or skipped rows. */
  bulkFeedback: Signal<BulkFeedbackBanner | null>;
  /** Keys of the visible thread rows, in list order. */
  orderedVisibleKeys: Accessor<string[]>;
  /** Selected rows that are still visible. */
  selectedVisibleTargets: Accessor<SidebarVisibleThreadEntry[]>;
  bulkSummary: Accessor<BulkActionSummary>;
  selectedCount: Accessor<number>;
  selectionBarVisible: Accessor<boolean>;
  clearSelection: (exitMode?: boolean) => void;
  enterSelectionMode: (initialKey?: string) => void;
  /** Opens the row's thread, or selects with a modifier press or in selection mode. */
  handleThreadPress: (
    entry: SidebarVisibleThreadEntry,
    event?: PressEvent | { modifiers?: PressModifiersLike },
  ) => void;
  handleThreadToggleSelect: (entry: SidebarVisibleThreadEntry) => void;
  handleThreadLongPressSelect: (entry: SidebarVisibleThreadEntry) => void;
  selectAllVisible: () => void;
  toggleRangeMode: () => void;
  cancelBulkOperation: () => void;
  /** Runs the action on the explicit keys, or on the selection when none are given. */
  executeBulkAction: (action: BulkThreadAction, explicitKeys?: readonly string[]) => Promise<void>;
  /** Opens the delete confirmation for the visible targets among the keys or the selection. */
  requestBulkDelete: (explicitKeys?: readonly string[]) => void;
}

export interface CreateSidebarBulkSelectionOptions {
  props: Pick<SidebarProps, "registry" | "onOpenPage">;
  rowMoveGuard: RowMoveGuard;
  orderedVisibleThreads: Accessor<SidebarVisibleThreadEntry[]>;
  effectiveSnoozedKeys: Accessor<ReadonlySet<string>>;
  /** Threads that woke from snooze and still show the woke marker; opening one clears it. */
  wokeByKey: Signal<Record<string, string>>;
  /** Clears local snoozes, called when a bulk settle reaches a snoozed thread. */
  unsnoozeLocalKeys: (keys: readonly string[]) => void;
  /** The delete confirmation's targets. */
  deleteThreadsTarget: Signal<SidebarVisibleThreadEntry[] | null>;
}
export function createSidebarBulkSelection(
  options: CreateSidebarBulkSelectionOptions,
): SidebarBulkSelection {
  const {
    props,
    rowMoveGuard,
    orderedVisibleThreads,
    effectiveSnoozedKeys,
    wokeByKey,
    unsnoozeLocalKeys,
    deleteThreadsTarget,
  } = options;
  const selectionState = signal<ThreadSelectionState>(EMPTY_THREAD_SELECTION);
  const selectionMode = signal(false);
  const rangeMode = signal(false);
  const bulkProgress = signal<BulkOperationProgress | null>(null);
  const bulkFeedback = signal<BulkFeedbackBanner | null>(null);
  let activeBulkCancelToken: BulkCancelToken | null = null;
  const orderedVisibleKeys = computed<string[]>(() =>
    orderedVisibleThreads().map((item) => item.key),
  );
  const visibleThreadByKey = computed<Map<string, SidebarVisibleThreadEntry>>(() => {
    const map = new Map<string, SidebarVisibleThreadEntry>();
    for (const item of orderedVisibleThreads()) map.set(item.key, item);
    return map;
  });
  const selectedVisibleTargets = computed<SidebarVisibleThreadEntry[]>(() =>
    resolveVisibleBulkTargets(selectionState().selectedKeys, orderedVisibleThreads()).targets,
  );
  const bulkSummary = computed(() =>
    summarizeBulkSelection(selectedVisibleTargets(), effectiveSnoozedKeys()),
  );
  const selectedCount = computed(() => selectedVisibleTargets().length);
  const hasSelectionAnchor = computed(() => {
    const anchor = selectionState().anchorKey;
    return anchor !== null && visibleThreadByKey().has(anchor);
  });
  const selectionBarVisible = computed(
    () => selectionMode() || selectedCount() > 0 || bulkProgress() !== null,
  );

  effect(() => {
    const keys = orderedVisibleKeys();
    rowMoveGuard.updateOrder(keys);
    const visibleSet = new Set(keys);
    const current = selectionState();
    const reconciled = reconcileSelectionWithVisible(current, visibleSet);
    if (reconciled.removedKeys.length > 0 || reconciled.anchorCleared) {
      selectionState.set(reconciled.state);
      if (reconciled.anchorCleared || reconciled.state.anchorKey === null) {
        rangeMode.set(false);
      }
      if (reconciled.removedKeys.length > 0 && bulkProgress() === null) {
        bulkFeedback.set({
          tone: "warning",
          message: formatHiddenDeselectedNotice(reconciled.removedKeys.length),
        });
      }
    }
  });

  const visibleOpenThreadKey = (): string | null => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    const key = threadIdentityKey(envId, threadId);
    return visibleThreadByKey().has(key) ? key : null;
  };

  const clearSelection = (exitMode = true) => {
    selectionState.set(EMPTY_THREAD_SELECTION);
    rangeMode.set(false);
    if (exitMode) selectionMode.set(false);
  };

  const enterSelectionMode = (initialKey?: string) => {
    rowMoveGuard.recordUserInput();
    selectionMode.set(true);
    rangeMode.set(false);
    if (initialKey !== undefined && visibleThreadByKey().has(initialKey)) {
      const current = selectionState();
      if (!current.selectedKeys.has(initialKey)) {
        selectionState.set(
          toggleThreadSelection(current, initialKey, { seedOpenThread: false }),
        );
      } else {
        selectionState.set({
          selectedKeys: current.selectedKeys,
          anchorKey: initialKey,
        });
      }
    }
  };

  const handleThreadPress = (
    entry: SidebarVisibleThreadEntry,
    event?: PressEvent | { modifiers?: PressModifiersLike },
  ) => {
    if (rowMoveGuard.shouldIgnorePress(entry.key)) return;
    rowMoveGuard.recordUserInput();

    const modifiers = event?.modifiers;
    if (isSelectionModPress(modifiers)) {
      const next = toggleThreadSelection(selectionState(), entry.key, {
        openThreadKey: visibleOpenThreadKey(),
        seedOpenThread: true,
      });
      selectionState.set(next);
      selectionMode.set(next.selectedKeys.size > 0);
      rangeMode.set(false);
      return;
    }

    if (modifiers?.shift === true) {
      const next = rangeSelectThread(
        selectionState(),
        entry.key,
        orderedVisibleKeys(),
        {
          openThreadKey: visibleOpenThreadKey(),
          seedOpenThread: true,
        },
      );
      selectionState.set(next);
      selectionMode.set(next.selectedKeys.size > 0);
      rangeMode.set(false);
      return;
    }

    if (selectionMode()) {
      if (rangeMode() && hasSelectionAnchor()) {
        const next = rangeSelectThread(
          selectionState(),
          entry.key,
          orderedVisibleKeys(),
          { seedOpenThread: false },
        );
        selectionState.set(next);
        rangeMode.set(false);
      } else {
        selectionState.set(
          toggleThreadSelection(selectionState(), entry.key, { seedOpenThread: false }),
        );
      }
      return;
    }

    if (selectionState().selectedKeys.size > 0) {
      clearSelection(true);
    }
    if (wokeByKey()[entry.key] !== undefined) {
      const nextWoke = { ...wokeByKey() };
      delete nextWoke[entry.key];
      wokeByKey.set(nextWoke);
    }
    props.registry.navigate({
      page: "chat",
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      threadId: entry.thread.id,
    });
    props.onOpenPage?.("chat");
  };

  const handleThreadToggleSelect = (entry: SidebarVisibleThreadEntry) => {
    rowMoveGuard.recordUserInput();
    if (rangeMode() && hasSelectionAnchor()) {
      const next = rangeSelectThread(
        selectionState(),
        entry.key,
        orderedVisibleKeys(),
        { seedOpenThread: false },
      );
      selectionState.set(next);
      rangeMode.set(false);
      return;
    }
    selectionMode.set(true);
    selectionState.set(
      toggleThreadSelection(selectionState(), entry.key, { seedOpenThread: false }),
    );
  };

  const handleThreadLongPressSelect = (entry: SidebarVisibleThreadEntry) => {
    if (rowMoveGuard.shouldIgnorePress(entry.key)) return;
    enterSelectionMode(entry.key);
  };

  const selectAllVisible = () => {
    rowMoveGuard.recordUserInput();
    const keys = orderedVisibleKeys();
    if (keys.length === 0) return;
    selectionState.set(selectAllVisibleThreads(keys));
    selectionMode.set(true);
    rangeMode.set(false);
  };

  const toggleRangeMode = () => {
    rowMoveGuard.recordUserInput();
    if (rangeMode()) {
      rangeMode.set(false);
      return;
    }
    if (!hasSelectionAnchor()) {
      const fallbackAnchor = selectedVisibleTargets()[0]?.key ?? null;
      if (fallbackAnchor === null) {
        rangeMode.set(false);
        return;
      }
      selectionState.set({
        selectedKeys: selectionState().selectedKeys,
        anchorKey: fallbackAnchor,
      });
    }
    rangeMode.set(true);
  };

  const cancelBulkOperation = () => {
    rowMoveGuard.recordUserInput();
    if (activeBulkCancelToken === null) return;
    activeBulkCancelToken.cancel();
    const current = bulkProgress();
    if (current !== null) {
      bulkProgress.set({ ...current, cancelRequested: true });
    }
  };

  const copyBulkThreadIds = async (explicitKeys?: readonly string[]) => {
    const keys = explicitKeys ?? Array.from(selectionState().selectedKeys);
    const { targets, skippedKeys } = resolveVisibleBulkTargets(
      new Set(keys),
      orderedVisibleThreads(),
    );
    if (targets.length === 0) {
      bulkFeedback.set({
        tone: "warning",
        message:
          skippedKeys.length > 0
            ? `Skipped ${skippedKeys.length} hidden or missing ${skippedKeys.length === 1 ? "thread" : "threads"}. Nothing copied.`
            : "No visible threads selected to copy.",
      });
      return;
    }
    const text = formatThreadIdsForClipboard(targets);
    const ok = await copyTextToClipboard(text);
    if (!ok) {
      const errMessage = "Clipboard is unavailable in this environment.";
      bulkFeedback.set({
        tone: "error",
        message: errMessage,
      });
      toast.error(errMessage);
      return;
    }
    try {
      const summary = summarizeBulkSelection(targets);
      const dupNote = summary.hasDuplicateRawIds
        ? " Prefixed with environment ID to avoid duplicate IDs."
        : "";
      const skipNote =
        skippedKeys.length > 0
          ? ` Skipped ${skippedKeys.length} hidden or missing ${skippedKeys.length === 1 ? "thread" : "threads"}.`
          : "";
      const copyMessage = `Copied ${targets.length} thread ${targets.length === 1 ? "ID" : "IDs"}.${dupNote}${skipNote}`;
      bulkFeedback.set({
        tone: skippedKeys.length > 0 ? "warning" : "success",
        message: copyMessage,
      });
      if (skippedKeys.length > 0) toast.warning(copyMessage);
      else toast.success(copyMessage);
    } catch (error) {
      const errMessage = `Failed to copy thread IDs: ${describeError(error)}`;
      bulkFeedback.set({
        tone: "error",
        message: errMessage,
      });
      toast.error(errMessage);
    }
  };

  const executeBulkAction = async (
    action: BulkThreadAction,
    explicitKeys?: readonly string[],
  ) => {
    rowMoveGuard.recordUserInput();
    if (action === "copyIds") {
      await copyBulkThreadIds(explicitKeys);
      return;
    }
    if (bulkProgress() !== null) return;

    const candidateKeys = explicitKeys ?? Array.from(selectionState().selectedKeys);
    const token = createBulkCancelToken();
    activeBulkCancelToken = token;
    bulkFeedback.set(null);

    try {
      const result = await executeBulkThreadAction({
        action,
        candidateKeys,
        getVisibleByKey: () => visibleThreadByKey(),
        cancelToken: token,
        describeError,
        onProgress: (progress) => bulkProgress.set(progress),
        executeOne: async (entry) => {
          switch (action) {
            case "settle":
            case "unsettle": {
              await dispatchChecked(props.registry, entry.environmentId, {
                type: action === "settle" ? "threadSettle" : "threadUnsettle",
                threadId: entry.thread.id,
              });
              if (action === "settle" && effectiveSnoozedKeys().has(entry.key)) unsnoozeLocalKeys([entry.key]);
              return;
            }
            case "pin": {
              const receipt = await props.registry.togglePinThread(
                entry.environmentId,
                entry.thread.id,
                true,
              );
              if (receipt.status !== "accepted") {
                throw new Error(receipt.error ?? "The server rejected the pin update.");
              }
              return;
            }
            case "unpin": {
              const receipt = await props.registry.togglePinThread(
                entry.environmentId,
                entry.thread.id,
                false,
              );
              if (receipt.status !== "accepted") {
                throw new Error(receipt.error ?? "The server rejected the unpin update.");
              }
              return;
            }
            case "archive": {
              await dispatchChecked(props.registry, entry.environmentId, {
                type: "threadArchive",
                threadId: entry.thread.id,
              });
              return;
            }
            case "unarchive": {
              await dispatchChecked(props.registry, entry.environmentId, {
                type: "threadUnarchive",
                threadId: entry.thread.id,
              });
              return;
            }
            case "fork": {
              await dispatchChecked(props.registry, entry.environmentId, {
                type: "threadFork",
                sourceThreadId: entry.thread.id,
                newThreadId: crypto.randomUUID(),
              });
              return;
            }
            case "delete": {
              await dispatchChecked(props.registry, entry.environmentId, {
                type: "threadDelete",
                threadId: entry.thread.id,
              });
              return;
            }
          }
        },
      });

      const hasProblems =
        result.failedItems.length > 0 ||
        result.cancelledKeys.length > 0 ||
        result.skippedKeys.length > 0;

      if (action === "delete") {
        const deletedSet = new Set(result.succeededKeys);
        const currentKeys = Array.from(selectionState().selectedKeys);
        const toRemove = getThreadKeysToDeselectAfterDelete(
          currentKeys,
          deletedSet,
          (key) => visibleThreadByKey().has(key),
        );
        const nextSelection = removeFromSelection(selectionState(), toRemove);
        selectionState.set(nextSelection);
        if (!hasProblems && nextSelection.selectedKeys.size === 0) {
          selectionMode.set(false);
        } else if (nextSelection.selectedKeys.size > 0) {
          selectionMode.set(true);
        }
      } else if (!hasProblems) {
        clearSelection(true);
      } else {
        const nextSelection = removeFromSelection(selectionState(), [
          ...result.succeededKeys,
          ...result.skippedKeys,
        ]);
        selectionState.set(nextSelection);
        if (nextSelection.selectedKeys.size === 0) {
          selectionMode.set(false);
        } else {
          selectionMode.set(true);
        }
      }

      bulkFeedback.set(formatBulkOperationFeedback(result));
    } finally {
      activeBulkCancelToken = null;
      bulkProgress.set(null);
    }
  };

  const requestBulkDelete = (explicitKeys?: readonly string[]) => {
    rowMoveGuard.recordUserInput();
    if (bulkProgress() !== null) return;
    const keys = explicitKeys ?? Array.from(selectionState().selectedKeys);
    const { targets, skippedKeys } = resolveVisibleBulkTargets(
      new Set(keys),
      orderedVisibleThreads(),
    );
    if (targets.length === 0) {
      bulkFeedback.set({
        tone: "warning",
        message:
          skippedKeys.length > 0
            ? `Skipped ${skippedKeys.length} hidden or missing ${skippedKeys.length === 1 ? "thread" : "threads"}. Nothing to delete.`
            : "No visible threads selected to delete.",
      });
      return;
    }
    if (skippedKeys.length > 0) {
      bulkFeedback.set({
        tone: "warning",
        message: `Excluded ${skippedKeys.length} hidden or missing ${skippedKeys.length === 1 ? "thread" : "threads"} from deletion.`,
      });
    }
    deleteThreadsTarget.set(targets);
  };

  return {
    selectionState,
    selectionMode,
    rangeMode,
    bulkProgress,
    bulkFeedback,
    orderedVisibleKeys,
    selectedVisibleTargets,
    bulkSummary,
    selectedCount,
    selectionBarVisible,
    clearSelection,
    enterSelectionMode,
    handleThreadPress,
    handleThreadToggleSelect,
    handleThreadLongPressSelect,
    selectAllVisible,
    toggleRangeMode,
    cancelBulkOperation,
    executeBulkAction,
    requestBulkDelete,
  };
}
