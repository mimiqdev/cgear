// Prompt stash and sent-history navigation controller for ChatComposer.

import { computed, signal, untracked, type Accessor, type ScrollRef, type Signal } from "nsh";
import { toast } from "nsh-shadcn";

import type { ChatAttachment, EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { AttachmentUploadStatus } from "./composerAttachments";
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
  formatStashRestoreNotice,
  getComposerSnapshot,
  hasUploadedStashAttachment,
  partitionStashAttachments,
  persistComposerList,
  persistComposerSelection,
  persistComposerStash,
  planStashRestore,
  toStashedAttachment,
} from "./composerDraftState";
import { sanitizeAttachmentName } from "./composerAttachments";

export const STASH_ROW_HEIGHT = 40;
export const STASH_VIEWPORT_HEIGHT = 192;

export function computeStashScrollOffset(index: number, currentOffset: number): number {
  const top = index * STASH_ROW_HEIGHT;
  const bottom = top + STASH_ROW_HEIGHT;
  if (top < currentOffset) return top;
  if (bottom > currentOffset + STASH_VIEWPORT_HEIGHT) {
    return bottom - STASH_VIEWPORT_HEIGHT;
  }
  return currentOffset;
}

export function formatQuotedPrefix(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `${lines}\n\n`;
}

export interface CreateComposerStashControllerOptions {
  registry: ClientRegistry;
  currentComposerKey: () => string | null;
  targetThreadId: Accessor<ThreadId | null>;
  draft: Signal<string>;
  getPendingQuote: () => { text: string; author: string; onConsumed?: () => void } | null | undefined;
  mentionMenuOpen: Accessor<boolean>;
  imeComposing: Signal<boolean>;
  composerFocusWithin: Signal<boolean>;
  changeDraft: (value: string) => void;
  clearComposer: (
    clearAttachments: boolean,
    target?: {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      contextKey: string;
      clearDraftText: boolean;
      consumedQuote: { text: string; author: string; onConsumed?: () => void } | null | undefined;
      consumedTerminalContextIds?: readonly string[];
    },
  ) => void;
  dismissCompletion: () => void;
  focusComposer: () => void;
  commitComposition: () => void;
  focusComposerAtEnd: (originKey: string, pos: number) => void;
  setRowDraft: (value: string) => void;
  setComposerSelection: (range: SelectionRange | null) => void;
  setDismissedCompletionKey: (token: string | null) => void;
  setSnapshotAttachments: (contextKey: string, value: ChatAttachment[]) => void;
  setSnapshotStatuses: (contextKey: string, value: Record<string, AttachmentUploadStatus>) => void;
}

export interface ComposerStashController {
  stashedDrafts: Signal<ComposerStashEntry[]>;
  stashNotice: Signal<StashNotice | null>;
  stashPanelOpen: Signal<boolean>;
  highlightedStashId: Signal<string | null>;
  sentHistory: Signal<string[]>;
  historyIndex: Signal<number>;
  historyDraft: Signal<string>;
  stashMenuOpen: Accessor<boolean>;
  activeStashIndex: Accessor<number>;
  historyUpArmed: Accessor<boolean>;
  historyDownArmed: Accessor<boolean>;
  setStashScroll: (ref: ScrollRef | undefined) => void;
  setSnapshotStashNotice: (contextKey: string, value: StashNotice | null) => void;
  persistSentHistoryForContext: (contextKey: string, values: string[]) => void;
  resetHistoryNavigation: () => void;
  navigateHistory: (direction: "up" | "down") => boolean;
  recordSentHistoryForContext: (contextKey: string, text: string) => void;
  closeStashPanel: (restoreFocus?: boolean) => void;
  toggleStashPanel: () => void;
  moveStashHighlight: (delta: number) => void;
  stashDraft: () => Promise<void>;
  restoreStashedDraft: (indexOrId: number | string) => Promise<void>;
  deleteStashedDraft: (indexOrId: number | string) => Promise<void>;
  saveContextState: (contextKey: string) => void;
  restoreFromSnapshot: (contextKey: string) => void;
  applyHydratedResult: (result: {
    updatedStash: boolean;
    updatedHistory: boolean;
    snapshot: ReturnType<typeof getComposerSnapshot>;
  }) => void;
  resetEmpty: () => void;
  resetScroll: () => void;
}

export function createComposerStashController(
  options: CreateComposerStashControllerOptions,
): ComposerStashController {
  const {
    registry,
    currentComposerKey,
    targetThreadId,
    draft,
    getPendingQuote,
    mentionMenuOpen,
    imeComposing,
    composerFocusWithin,
    changeDraft,
    clearComposer,
    dismissCompletion,
    focusComposer,
    commitComposition,
    focusComposerAtEnd,
    setRowDraft,
    setComposerSelection,
    setDismissedCompletionKey,
    setSnapshotAttachments,
    setSnapshotStatuses,
  } = options;

  const stashedDrafts = signal<ComposerStashEntry[]>([]);
  const stashNotice = signal<StashNotice | null>(null);
  const stashPanelOpen = signal(false);
  const highlightedStashId = signal<string | null>(null);
  const stashInFlightKeys = new Set<string>();
  const restoringEntries = new Set<string>();
  let stashScroll: ScrollRef | undefined;
  let stashScrollOffset = 0;

  const sentHistory = signal<string[]>([]);
  const historyIndex = signal<number>(-1);
  const historyDraft = signal("");
  let historyKeyGate = false;

  const setSnapshotStashNotice = (contextKey: string, value: StashNotice | null) => {
    const snapshot = getComposerSnapshot(registry, contextKey);
    snapshot.stashNotice = value;
    if (currentComposerKey() === contextKey) stashNotice.set(value);
  };

  const persistSentHistoryForContext = (contextKey: string, values: string[]) => {
    persistComposerList(registry, "history", contextKey, values);
  };

  const resetHistoryNavigation = () => {
    historyIndex.set(-1);
    historyDraft.set("");
    const key = currentComposerKey();
    if (key !== null) {
      const snapshot = getComposerSnapshot(registry, key);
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
    const snapshot = getComposerSnapshot(registry, contextKey);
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

  const closeStashPanel = (restoreFocus = false) => {
    const key = currentComposerKey();
    stashPanelOpen.set(false);
    if (key !== null) {
      getComposerSnapshot(registry, key).stashPanelOpen = false;
    }
    if (restoreFocus && key !== null) {
      const snapshot = getComposerSnapshot(registry, key);
      snapshot.focused = true;
      queueMicrotask(() => {
        if (currentComposerKey() !== key) return;
        focusComposer();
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
        getComposerSnapshot(registry, key).stashPanelOpen = true;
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
    const originEnvId = registry.activeEnvironmentId();
    const originThreadId = targetThreadId();
    if (originKey === null || originEnvId === null || originThreadId === null) return;

    const snapshot = getComposerSnapshot(registry, originKey);
    const rawPrompt = untracked(() => draft());
    // Preserve leading code indentation; drop trailing whitespace only (mirrors upstream).
    const quote = getPendingQuote();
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
      const { written } = await persistComposerStash(registry, originKey, nextEntries, {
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
          : registry.getDraft(originEnvId, originThreadId);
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
        commitComposition();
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

  const restoreEntry = async (entryId: string) => {
    const originKey = currentComposerKey();
    const originEnvId = registry.activeEnvironmentId();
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
      const connection = registry.getConnection(originEnvId);
      const results = await Promise.all(
        uploadedToVerify.map((att) => registry.verifyAttachment(originEnvId, att.id)),
      );
      results.forEach((result, idx) => {
        if (result === "missing") {
          expiredAttachmentIds.add(uploadedToVerify[idx]!.id);
        }
      });

      // Abort if user switched thread/environment during verification; entry stays intact.
      if (
        currentComposerKey() !== originKey ||
        registry.activeEnvironmentId() !== originEnvId ||
        registry.getConnection(originEnvId) !== connection
      ) {
        return;
      }
    }

    const snapshot = getComposerSnapshot(registry, originKey);
    const currentEntries =
      currentComposerKey() === originKey ? untracked(() => stashedDrafts()) : snapshot.stashedDrafts;
    const latestEntry = currentEntries.find((candidate) => candidate.id === entry.id);
    if (latestEntry === undefined) return;

    const nextEntries = currentEntries.filter((candidate) => candidate.id !== latestEntry.id);
    const { durable } = await persistComposerStash(registry, originKey, nextEntries, {
      commitOnFailure: true,
    });

    const isCurrent = currentComposerKey() === originKey;
    const existingDraft = isCurrent
      ? untracked(() => draft())
      : registry.getDraft(originEnvId, originThreadId);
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
        setRowDraft(plan.mergedPrompt);
        changeDraft(plan.mergedPrompt);
        setComposerSelection({ start: endPos, end: endPos });
        setDismissedCompletionKey(null);
        persistComposerSelection(registry, originKey, { start: endPos, end: endPos });
      }
      focusComposerAtEnd(originKey, endPos);
    } else {
      if (nextEntries.length === 0) snapshot.stashPanelOpen = false;
      snapshot.historyIndex = -1;
      snapshot.historyDraft = "";
      if (plan.promptChanged) {
        void registry
          .setDraft(originEnvId, originThreadId, plan.mergedPrompt)
          .catch(() => undefined);
        persistComposerSelection(registry, originKey, { start: endPos, end: endPos });
      }
    }

    const notice = formatStashRestoreNotice(plan, { nonDurable: !durable });
    setSnapshotStashNotice(originKey, notice);
  };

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
    const { durable } = await persistComposerStash(registry, originKey, nextEntries, {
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
      getComposerSnapshot(registry, originKey).stashPanelOpen = false;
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

  const saveContextState = (contextKey: string) => {
    const snapshot = getComposerSnapshot(registry, contextKey);
    snapshot.historyIndex = untracked(() => historyIndex());
    snapshot.historyDraft = untracked(() => historyDraft());
    snapshot.stashPanelOpen = untracked(() => stashPanelOpen());
    snapshot.stashNotice = untracked(() => stashNotice());
  };

  const restoreFromSnapshot = (contextKey: string) => {
    const snapshot = getComposerSnapshot(registry, contextKey);
    stashedDrafts.set(snapshot.stashedDrafts.slice());
    stashNotice.set(snapshot.stashNotice);
    highlightedStashId.set(snapshot.stashedDrafts[0]?.id ?? null);
    sentHistory.set(snapshot.sentHistory.slice());
    historyIndex.set(snapshot.historyIndex);
    historyDraft.set(snapshot.historyDraft);
    stashPanelOpen.set(snapshot.stashPanelOpen);
  };

  const applyHydratedResult = (result: {
    updatedStash: boolean;
    updatedHistory: boolean;
    snapshot: ReturnType<typeof getComposerSnapshot>;
  }) => {
    if (result.updatedStash && !result.snapshot.stashDirty) {
      stashedDrafts.set(result.snapshot.stashedDrafts.slice());
      highlightedStashId.set(result.snapshot.stashedDrafts[0]?.id ?? null);
    }
    if (result.updatedHistory && !result.snapshot.historyDirty) {
      sentHistory.set(result.snapshot.sentHistory.slice());
    }
  };

  const resetEmpty = () => {
    stashedDrafts.set([]);
    stashNotice.set(null);
    highlightedStashId.set(null);
    sentHistory.set([]);
    historyIndex.set(-1);
    historyDraft.set("");
    stashPanelOpen.set(false);
  };

  const resetScroll = () => {
    stashScrollOffset = 0;
  };

  return {
    stashedDrafts,
    stashNotice,
    stashPanelOpen,
    highlightedStashId,
    sentHistory,
    historyIndex,
    historyDraft,
    stashMenuOpen,
    activeStashIndex,
    historyUpArmed,
    historyDownArmed,
    setStashScroll: (ref) => {
      stashScroll = ref;
    },
    setSnapshotStashNotice,
    persistSentHistoryForContext,
    resetHistoryNavigation,
    navigateHistory,
    recordSentHistoryForContext,
    closeStashPanel,
    toggleStashPanel,
    moveStashHighlight,
    stashDraft,
    restoreStashedDraft,
    deleteStashedDraft,
    saveContextState,
    restoreFromSnapshot,
    applyHydratedResult,
    resetEmpty,
    resetScroll,
  };
}
