import { Storage } from "nsh";

import type { ChatAttachment } from "../contracts";
import { isImageAttachment } from "./composerAttachments";
import type { ImagePreviewItem } from "./AttachmentPreviewDialog";

/** Matches upstream `QueuedRunsControl.tsx::QUEUE_VISIBLE_ROWS` (`739704f1`). */
export const QUEUE_VISIBLE_ROWS = 3;
/** Matches upstream `PROVIDER_SEND_TURN_MAX_INPUT_CHARS` (`739704f1`). */
export const PROMPT_MAX_INPUT_CHARS = 120_000;
/** Early advisory warning threshold before hitting `PROMPT_MAX_INPUT_CHARS`. */
export const PROMPT_WARN_INPUT_CHARS = 100_000;
/** Human-readable shortcut matching `SettingsDialog.tsx::KEYBINDINGS`. */
export const QUEUE_PROMOTE_SHORTCUT_LABEL = "⌘/Ctrl+Shift+Enter";

export interface QueuedEditDraft {
  runId: string;
  originalText: string;
  text: string;
  updatedAt: string;
}

export interface QueuedEditUndoOffer {
  id: string;
  runId: string;
  previousText: string;
  savedText: string;
  createdAt: string;
}

export type QueuedEditRecoveryNotice =
  | {
      kind: "moved-to-composer";
      tone: "info";
      runId: string;
      title: string;
      description: string;
    }
  | {
      kind: "draft-conflict";
      tone: "warning";
      runId: string;
      text: string;
      title: string;
      description: string;
    }
  | {
      kind: "saved-while-typing";
      tone: "info";
      runId: string;
      title: string;
      description: string;
    }
  | {
      kind: "undo-unavailable";
      tone: "warning";
      runId: string;
      title: string;
      description: string;
    };

export interface QueuedContextState {
  editingRunId: string | null;
  editingOriginalText: string;
  editingText: string;
  busyRunId: string | null;
  queueError: string | null;
  undoOffer: QueuedEditUndoOffer | null;
  recoveryNotice: QueuedEditRecoveryNotice | null;
  savedEditDrafts: Record<string, QueuedEditDraft>;
  hydrated: boolean;
  dirty: boolean;
  showAll: boolean;
}

export interface PromptLengthValidation {
  level: "ok" | "warning" | "error";
  length: number;
  excess: number;
  message: string | null;
}

export interface ComposerSendHint {
  placeholder: string;
  primaryAction: "send" | "steer" | "queue";
  primaryLabel: string;
  modeHint: string | null;
  blockedReason: string | null;
  canSteerWithCurrentContent: boolean;
}

export interface QueueRowEntryLike {
  run: { id: string };
}

export interface QueuedRunClassificationLike {
  createdBy: string;
  creationSource: string;
}

/**
 * Matches upstream QueuedRunOrder automatic completion/notification runs for
 * C-Gear's persisted actor/source fields: only agent + server deliveries are
 * automatic and must stay out of the user-editable queue.
 */
export function isAutomaticQueuedRun(run: QueuedRunClassificationLike): boolean {
  return run.createdBy === "agent" && run.creationSource === "server";
}

export interface QueuedRunOrderEntryLike {
  run: QueuedRunClassificationLike & { id: string };
}

/** Upstream `getUserQueuedThreadRuns`: automatic deliveries never join the user queue. */
export function getUserQueuedEntries<T extends QueuedRunOrderEntryLike>(
  entries: readonly T[],
): T[] {
  return entries.filter((entry) => !isAutomaticQueuedRun(entry.run));
}

/**
 * Moves one user queued run by one user-queue slot while keeping automatic
 * runs at their fixed positions in the full `run_ids` reorder contract.
 * Returns null when the target is automatic, missing, or out of bounds.
 */
export function reorderQueuedRunIdsForMove(
  entries: readonly QueuedRunOrderEntryLike[],
  runId: string,
  delta: -1 | 1,
): string[] | null {
  const target = entries.find((entry) => entry.run.id === runId);
  if (target === undefined || isAutomaticQueuedRun(target.run)) return null;
  const userIds = getUserQueuedEntries(entries).map((entry) => entry.run.id);
  const fromIndex = userIds.indexOf(runId);
  const toIndex = fromIndex + delta;
  if (fromIndex === -1 || toIndex < 0 || toIndex >= userIds.length) return null;
  const nextUserIds = userIds.slice();
  const moved = nextUserIds[fromIndex]!;
  nextUserIds[fromIndex] = nextUserIds[toIndex]!;
  nextUserIds[toIndex] = moved;
  let userIndex = 0;
  return entries.map((entry) =>
    isAutomaticQueuedRun(entry.run) ? entry.run.id : nextUserIds[userIndex++]!,
  );
}

export function queuedEditsStorageKey(contextKey: string): string {
  return `cgear.composer.queuedEdits.${contextKey}`;
}

function createEmptyQueuedContextState(): QueuedContextState {
  return {
    editingRunId: null,
    editingOriginalText: "",
    editingText: "",
    busyRunId: null,
    queueError: null,
    undoOffer: null,
    recoveryNotice: null,
    savedEditDrafts: {},
    hydrated: false,
    dirty: false,
    showAll: false,
  };
}

const registryQueueCaches = new WeakMap<object, Map<string, QueuedContextState>>();

export function getQueuedContextState(
  registry: object,
  contextKey: string,
): QueuedContextState {
  let map = registryQueueCaches.get(registry);
  if (map === undefined) {
    map = new Map<string, QueuedContextState>();
    registryQueueCaches.set(registry, map);
  }
  let state = map.get(contextKey);
  if (state === undefined) {
    state = createEmptyQueuedContextState();
    map.set(contextKey, state);
  }
  return state;
}

export function queuedEditChanged(originalText: string, editedText: string): boolean {
  return editedText.trim() !== originalText.trim();
}

export function resolveQueuedEditDeparture(input: {
  originalText: string;
  editedText: string;
  composerDraft: string;
}): "clean" | "moved-to-composer" | "draft-conflict" {
  if (!queuedEditChanged(input.originalText, input.editedText)) {
    return "clean";
  }
  if (input.composerDraft.trim() === "") {
    return "moved-to-composer";
  }
  return "draft-conflict";
}

export function appendRecoveredEditToDraft(
  currentDraft: string,
  recoveredText: string,
): string {
  const cleanRecovered = recoveredText.trim();
  if (cleanRecovered === "") return currentDraft;
  if (currentDraft.trim() === "") return cleanRecovered;
  return `${currentDraft.trimEnd()}\n\n${cleanRecovered}`;
}

export function computeVisibleQueuedRows<T extends QueueRowEntryLike>(
  entries: readonly T[],
  options: { showAll: boolean; pinnedRunId?: string | null },
): {
  visible: T[];
  hiddenCount: number;
  collapsible: boolean;
  effectiveShowAll: boolean;
} {
  const collapsible = entries.length > QUEUE_VISIBLE_ROWS;
  if (!collapsible) {
    return {
      visible: entries.slice(),
      hiddenCount: 0,
      collapsible: false,
      effectiveShowAll: false,
    };
  }
  const collapsedCount = QUEUE_VISIBLE_ROWS - 1;
  const pinnedIndex =
    options.pinnedRunId !== undefined && options.pinnedRunId !== null
      ? entries.findIndex((entry) => entry.run.id === options.pinnedRunId)
      : -1;
  const effectiveShowAll = options.showAll || pinnedIndex >= collapsedCount;
  if (effectiveShowAll) {
    return {
      visible: entries.slice(),
      hiddenCount: 0,
      collapsible: true,
      effectiveShowAll: true,
    };
  }
  const visible = entries.slice(0, collapsedCount);
  return {
    visible,
    hiddenCount: Math.max(0, entries.length - visible.length),
    collapsible: true,
    effectiveShowAll: false,
  };
}

export function parseQueuedEditDrafts(
  raw: string | null,
): Record<string, QueuedEditDraft> {
  if (raw === null || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, QueuedEditDraft> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        continue;
      }
      const candidate = value as Record<string, unknown>;
      if (typeof candidate.runId !== "string" || candidate.runId === "" || candidate.runId !== key) {
        continue;
      }
      if (typeof candidate.originalText !== "string" || typeof candidate.text !== "string") {
        continue;
      }
      if (!queuedEditChanged(candidate.originalText, candidate.text)) {
        continue;
      }
      const updatedAt =
        typeof candidate.updatedAt === "string" && candidate.updatedAt !== ""
          ? candidate.updatedAt
          : new Date(0).toISOString();
      result[key] = {
        runId: candidate.runId,
        originalText: candidate.originalText,
        text: candidate.text,
        updatedAt,
      };
    }
    return result;
  } catch {
    return {};
  }
}

export async function persistQueuedEditDrafts(
  registry: object,
  contextKey: string,
  drafts: Readonly<Record<string, QueuedEditDraft>>,
): Promise<{ written: boolean; durable: boolean }> {
  const copy: Record<string, QueuedEditDraft> = {};
  for (const [runId, entry] of Object.entries(drafts)) {
    if (queuedEditChanged(entry.originalText, entry.text)) {
      copy[runId] = { ...entry };
    }
  }
  const state = getQueuedContextState(registry, contextKey);
  state.savedEditDrafts = copy;
  state.hydrated = true;
  state.dirty = true;
  const key = queuedEditsStorageKey(contextKey);
  try {
    if (Object.keys(copy).length === 0) {
      await Storage.removeItem(key);
    } else {
      await Storage.setItem(key, JSON.stringify(copy));
    }
    return { written: true, durable: true };
  } catch {
    return { written: false, durable: false };
  }
}

export async function hydrateQueuedEditDrafts(
  registry: object,
  contextKey: string,
): Promise<{ state: QueuedContextState; updated: boolean }> {
  const state = getQueuedContextState(registry, contextKey);
  if (state.hydrated || state.dirty) {
    return { state, updated: false };
  }
  let raw: string | null = null;
  try {
    raw = await Storage.getItem(queuedEditsStorageKey(contextKey));
  } catch {
    raw = null;
  }
  if (state.dirty) {
    return { state, updated: false };
  }
  state.savedEditDrafts = parseQueuedEditDrafts(raw);
  state.hydrated = true;
  return { state, updated: true };
}

export function buildQueuedImagePreviewItems(
  attachments: readonly ChatAttachment[],
  resolveSrc: (attachment: ChatAttachment) => string | null,
): ImagePreviewItem[] {
  const items: ImagePreviewItem[] = [];
  for (const attachment of attachments) {
    if (!isImageAttachment(attachment)) continue;
    items.push({
      id: attachment.id,
      src: resolveSrc(attachment),
      name: attachment.name,
      mimeType: attachment.mimeType,
      ...(attachment.sizeBytes !== undefined ? { sizeBytes: attachment.sizeBytes } : {}),
    });
  }
  return items;
}

export function getPromptLengthValidation(
  prompt: string,
  maxChars: number = PROMPT_MAX_INPUT_CHARS,
  warnChars: number = PROMPT_WARN_INPUT_CHARS,
): PromptLengthValidation {
  const length = prompt.trim().length;
  const excess = length - maxChars;
  if (excess > 0) {
    const unit = excess === 1 ? "character" : "characters";
    return {
      level: "error",
      length,
      excess,
      message: `Prompt is ${excess.toLocaleString("en-US")} ${unit} over the ${maxChars.toLocaleString("en-US")}-character limit. Shorten or split it before sending.`,
    };
  }
  if (length >= warnChars) {
    return {
      level: "warning",
      length,
      excess: 0,
      message: `Approaching the ${maxChars.toLocaleString("en-US")}-character limit (${length.toLocaleString("en-US")} / ${maxChars.toLocaleString("en-US")}).`,
    };
  }
  return { level: "ok", length, excess: 0, message: null };
}

/**
 * A queued re-summarize request is written by the server: it can be started or
 * cancelled, but not edited, steered or reordered from its own row.
 */
export function isResultRecoveryInput(
  message: { notification?: { kind: string } } | undefined,
): boolean {
  return message?.notification?.kind === "result_recovery";
}

/** What the queue shortcut does with the head entry, or null when it does nothing. */
export function resolveQueuedPromotion(input: {
  readonly head: {
    readonly rawText: string;
    readonly attachments: readonly unknown[];
    readonly resultRecovery: boolean;
  } | null;
  readonly activeRunningRunId: string | null;
  readonly supportsActiveSteering: boolean;
}): "start" | "steer" | null {
  const { head } = input;
  if (head === null) return null;
  if (input.activeRunningRunId === null) return "start";
  return canSteerQueuedRun({
    activeRunningRunId: input.activeRunningRunId,
    supportsActiveSteering: input.supportsActiveSteering,
    rawText: head.rawText,
    hasAttachments: head.attachments.length > 0,
    resultRecovery: head.resultRecovery,
  })
    ? "steer"
    : null;
}

export function canSteerQueuedRun(input: {
  readonly activeRunningRunId: string | null;
  readonly supportsActiveSteering: boolean;
  readonly rawText: string;
  readonly hasAttachments?: boolean;
  readonly resultRecovery?: boolean;
}): boolean {
  return (
    input.resultRecovery !== true &&
    input.activeRunningRunId !== null &&
    input.supportsActiveSteering &&
    input.hasAttachments !== true &&
    input.rawText.trim() !== ""
  );
}

export function resolveComposerSendHint(input: {
  running: boolean;
  effectiveRunningMode: "steer" | "queue";
  supportsActiveSteering: boolean;
  hasText: boolean;
  hasAttachments: boolean;
  pendingImages: number;
  attachmentBlockReason: string | null;
  promptLengthError: string | null;
  queueHeld: boolean;
  queuedCount: number;
  canPromoteHead: boolean;
}): ComposerSendHint {
  const primaryAction: "send" | "steer" | "queue" = input.running
    ? input.effectiveRunningMode === "steer" && input.supportsActiveSteering
      ? "steer"
      : "queue"
    : "send";

  const canSteerWithCurrentContent = input.hasText && !input.hasAttachments;

  let placeholder = "Ask anything, @ to mention files, /goal or /compact…";
  if (input.running) {
    if (primaryAction === "steer") {
      placeholder = input.hasAttachments
        ? "Switch to Queue to send attachments, or remove them to steer…"
        : "Steer the active turn, or switch to Queue…";
    } else {
      placeholder = "Queue a follow-up, @ to mention files…";
    }
  }

  const primaryLabel =
    primaryAction === "steer"
      ? "Steer message (Enter)"
      : primaryAction === "queue"
        ? "Queue message (Enter)"
        : "Send message (Enter)";

  let blockedReason: string | null = null;
  if (input.promptLengthError !== null) {
    blockedReason = input.promptLengthError;
  } else if (input.pendingImages > 0) {
    blockedReason =
      input.pendingImages === 1
        ? "Preparing 1 image…"
        : `Preparing ${input.pendingImages} images…`;
  } else if (primaryAction === "steer" && input.hasAttachments) {
    blockedReason = "Steering only sends text. Switch to Queue to include attachments.";
  } else if (input.attachmentBlockReason !== null && input.hasAttachments) {
    blockedReason = input.attachmentBlockReason;
  }

  let modeHint: string | null = null;
  if (input.queueHeld && input.queuedCount > 0) {
    modeHint = `Queue paused · ${QUEUE_PROMOTE_SHORTCUT_LABEL} starts next when resumed`;
  } else if (input.running) {
    if (primaryAction === "steer") {
      modeHint = input.hasAttachments
        ? "Steering sends text only · switch to Queue for attachments"
        : input.canPromoteHead
          ? `Enter steers · ${QUEUE_PROMOTE_SHORTCUT_LABEL} steers next queued`
          : "Enter steers active turn · Shift+Enter newline";
    } else {
      modeHint = input.canPromoteHead
        ? `Enter queues · ${QUEUE_PROMOTE_SHORTCUT_LABEL} promotes next queued`
        : "Enter queues follow-up · Shift+Enter newline";
    }
  } else if (input.canPromoteHead && input.queuedCount > 0) {
    modeHint = `${QUEUE_PROMOTE_SHORTCUT_LABEL} starts next queued`;
  }

  return {
    placeholder,
    primaryAction,
    primaryLabel,
    modeHint,
    blockedReason,
    canSteerWithCurrentContent,
  };
}
