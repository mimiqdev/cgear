import { Storage } from "nsh";
import { draftKey, draftPrefix, type FollowUpBehavior } from "../runtime/storage";

import type { ChatAttachment, EnvironmentId, ThreadId } from "../contracts";
import { formatPromptPreviewWithCitations } from "./assistantCitations";
import {
  type AttachmentUploadStatus,
  MAX_COMPOSER_ATTACHMENTS,
  type WebFileLike,
  isSupportedRasterImageMimeType,
  sanitizeAttachmentName,
} from "./composerAttachments";

export const MAX_SENT_HISTORY = 50;
/** Matches upstream `MAX_STASH_ENTRIES` (`739704f1`). */
export const MAX_STASH_ENTRIES = 100;
/** Matches upstream `MAX_STASH_ENTRY_ATTACHMENT_CHARS` (`739704f1`). */
export const MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000;
/** Matches upstream `SNIPPET_MAX_CHARS` (`739704f1`). */
export const STASH_SNIPPET_MAX_CHARS = 90;

export type ComposerStorageKind = "stash" | "history" | "selection";

export interface SelectionRange {
  start: number;
  end: number;
}

export interface StashedAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  kind: "image" | "document" | "workspace-file";
  filePath?: string;
  /** Inline raster payload kept only when upload fell back to inline mode. */
  dataBase64?: string;
  /** True when `id` refers to an attachment persisted on `entry.environmentId`. */
  uploaded?: boolean;
}

export interface ComposerStashEntry {
  id: string;
  createdAt: string;
  prompt: string;
  environmentId?: EnvironmentId;
  attachments: StashedAttachment[];
  droppedImageNames: string[];
  unreadableImageNames: string[];
  pendingImageCount?: number;
}

export interface StashNotice {
  tone: "info" | "warning" | "error";
  title: string;
  description?: string;
}

export interface PendingUploadSource {
  file?: WebFileLike;
  dataBase64?: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface KeyEventLike {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
}

export interface CompositionEventLike {
  composing: boolean;
  text: string;
}

export interface ComposerContextSnapshot {
  stashedDrafts: ComposerStashEntry[];
  stashLoaded: boolean;
  stashDirty: boolean;
  stashNotice: StashNotice | null;
  sentHistory: string[];
  historyLoaded: boolean;
  historyDirty: boolean;
  selection: SelectionRange | null;
  selectionLoaded: boolean;
  selectionDirty: boolean;
  focused: boolean;
  historyIndex: number;
  historyDraft: string;
  attachments: ChatAttachment[];
  attachmentStatuses: Record<string, AttachmentUploadStatus>;
  pendingUploadSources: Map<string, PendingUploadSource>;
  pendingImages: number;
  attachmentGeneration: number;
  lastUploadErrorMessage: string | null;
  lastSendBlockError: string | null;
  attachError: string | null;
  attachPanelOpen: boolean;
  attachTab: "file" | "image";
  attachFilePath: string;
  attachImageName: string;
  attachImageData: string;
  stashPanelOpen: boolean;
  runningSendMode: FollowUpBehavior | null;
  runningSendModeBase: FollowUpBehavior | null;
}

/**
 * Collision-free key for composer state scoped to (environmentId, threadId).
 * Avoids separator collisions when IDs contain ':' or '\0' and keeps
 * identically named projects across environments strictly isolated.
 */
export function composerContextKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return draftKey(environmentId, threadId);
}

export function composerStorageKey(
  kind: ComposerStorageKind,
  contextKey: string,
): string {
  return `cgear.composer.${kind}.${contextKey}`;
}

export function parseComposerList(raw: string | null): string[] {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const values: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === "string" && entry !== "") values.push(entry);
    }
    return values;
  } catch {
    return [];
  }
}

export function parseSelectionRange(raw: string | null): SelectionRange | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const candidate = parsed as { start?: unknown; end?: unknown };
    if (
      typeof candidate.start !== "number" ||
      !Number.isFinite(candidate.start) ||
      candidate.start < 0
    ) {
      return null;
    }
    const start = Math.trunc(candidate.start);
    const end =
      typeof candidate.end === "number" && Number.isFinite(candidate.end)
        ? Math.max(start, Math.trunc(candidate.end))
        : start;
    return { start, end };
  } catch {
    return null;
  }
}

export function clampSelectionRange(
  range: SelectionRange | null,
  textLength: number,
): SelectionRange {
  const max = Math.max(0, Math.trunc(textLength));
  if (range === null) return { start: max, end: max };
  const start = Math.max(0, Math.min(max, Math.trunc(range.start)));
  const end = Math.max(start, Math.min(max, Math.trunc(range.end)));
  return { start, end };
}

/**
 * Returns true when a key event belongs to an active IME composition.
 * Combines the tracked `onCompositionChange` state (guards browsers such as
 * Safari that clear `isComposing` early) with `event.isComposing`, legacy
 * `keyCode === 229`, and `key === "Process"`.
 */
export function isImeComposingKeyEvent(
  event: KeyEventLike,
  trackedComposing: boolean,
): boolean {
  if (trackedComposing) return true;
  if (event.isComposing === true) return true;
  if (event.keyCode === 229) return true;
  return event.key === "Process";
}

export interface ImeCompositionTracker {
  isComposing(): boolean;
  text(): string;
  update(event: CompositionEventLike): { ended: boolean };
  reset(): void;
}

export function createImeCompositionTracker(): ImeCompositionTracker {
  let composing = false;
  let compositionText = "";
  return {
    isComposing: () => composing,
    text: () => compositionText,
    update(event) {
      if (event.composing) {
        composing = true;
        compositionText = event.text;
        return { ended: false };
      }
      const ended = composing;
      composing = false;
      compositionText = "";
      return { ended };
    },
    reset() {
      composing = false;
      compositionText = "";
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() !== "") result.push(item);
  }
  return result;
}

function parseStashedAttachment(raw: unknown): StashedAttachment | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id === "") return null;
  if (typeof raw.name !== "string" || raw.name === "") return null;
  if (typeof raw.mimeType !== "string" || raw.mimeType === "") return null;
  const kind = raw.kind;
  if (kind !== "image" && kind !== "document" && kind !== "workspace-file") return null;

  const sizeBytes =
    typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0
      ? raw.sizeBytes
      : undefined;
  const filePath =
    typeof raw.filePath === "string" && raw.filePath.trim() !== "" ? raw.filePath : undefined;
  const dataBase64 =
    typeof raw.dataBase64 === "string" && raw.dataBase64.trim() !== ""
      ? raw.dataBase64
      : undefined;
  const uploaded = raw.uploaded === true ? true : undefined;

  if (kind === "workspace-file" && filePath === undefined) return null;
  if (kind === "document" && uploaded !== true) return null;
  if (kind === "image" && uploaded !== true && dataBase64 === undefined) return null;

  return {
    id: raw.id,
    name: sanitizeAttachmentName(raw.name),
    mimeType: raw.mimeType,
    kind,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(dataBase64 !== undefined ? { dataBase64 } : {}),
    ...(uploaded ? { uploaded: true } : {}),
  };
}

/**
 * Mirrors upstream `clearOrphanedPendingImages` (`promptStashStore.ts`):
 * clears orphaned encoding counts after reload so entries stay restorable.
 */
export function clearOrphanedPendingImages(entry: ComposerStashEntry): ComposerStashEntry {
  const pending =
    typeof entry.pendingImageCount === "number" &&
    Number.isFinite(entry.pendingImageCount) &&
    entry.pendingImageCount > 0
      ? Math.trunc(entry.pendingImageCount)
      : 0;
  if (pending === 0) return entry;
  return {
    ...entry,
    pendingImageCount: 0,
    unreadableImageNames: [
      ...entry.unreadableImageNames,
      ...Array.from(
        { length: pending },
        (_, index) => `image ${index + 1} (not saved before reload)`,
      ),
    ],
  };
}

export function parseComposerStashEntries(raw: string | null): ComposerStashEntry[] {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: ComposerStashEntry[] = [];
    for (const candidate of parsed) {
      if (!isRecord(candidate)) continue;
      if (typeof candidate.id !== "string" || candidate.id === "") continue;
      if (typeof candidate.createdAt !== "string" || candidate.createdAt === "") continue;
      if (typeof candidate.prompt !== "string") continue;
      const environmentId =
        typeof candidate.environmentId === "string" && candidate.environmentId !== ""
          ? candidate.environmentId
          : undefined;
      const attachments: StashedAttachment[] = [];
      if (Array.isArray(candidate.attachments)) {
        for (const att of candidate.attachments) {
          const parsedAtt = parseStashedAttachment(att);
          if (parsedAtt !== null) attachments.push(parsedAtt);
        }
      }
      const droppedImageNames = parseStringArray(candidate.droppedImageNames);
      const unreadableImageNames = parseStringArray(candidate.unreadableImageNames);
      const pendingImageCount =
        typeof candidate.pendingImageCount === "number" &&
        Number.isFinite(candidate.pendingImageCount) &&
        candidate.pendingImageCount > 0
          ? Math.trunc(candidate.pendingImageCount)
          : undefined;
      if (
        candidate.prompt.trim() === "" &&
        attachments.length === 0 &&
        droppedImageNames.length === 0 &&
        unreadableImageNames.length === 0 &&
        pendingImageCount === undefined
      ) {
        continue;
      }
      const entry = clearOrphanedPendingImages({
        id: candidate.id,
        createdAt: candidate.createdAt,
        prompt: candidate.prompt,
        ...(environmentId !== undefined ? { environmentId } : {}),
        attachments,
        droppedImageNames,
        unreadableImageNames,
        ...(pendingImageCount !== undefined ? { pendingImageCount } : {}),
      });
      entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}

export function stashEntryMissingImageCount(entry: ComposerStashEntry): number {
  return entry.droppedImageNames.length + entry.unreadableImageNames.length;
}

export function hasUploadedStashAttachment(entry: ComposerStashEntry): boolean {
  return entry.attachments.some((att) => att.uploaded === true);
}

export function stashEntryFileCount(entry: ComposerStashEntry): number {
  return entry.attachments.filter((att) => att.kind !== "image").length;
}

export function stashEntryImageCount(entry: ComposerStashEntry): number {
  return entry.attachments.filter((att) => att.kind === "image").length;
}

export function stashEntrySnippet(entry: ComposerStashEntry): string {
  const summary = formatPromptPreviewWithCitations(entry.prompt, STASH_SNIPPET_MAX_CHARS, "");
  if (summary.length > 0) return summary;
  const imageCount =
    stashEntryImageCount(entry) +
    stashEntryMissingImageCount(entry) +
    (entry.pendingImageCount ?? 0);
  const fileCount = stashEntryFileCount(entry);
  const total = imageCount + fileCount;
  if (total === 0) return "(empty)";
  if (imageCount > 0 && fileCount > 0) {
    return total === 1 ? "(1 attachment)" : `(${total} attachments)`;
  }
  if (fileCount > 0) {
    return fileCount === 1 ? "(1 file)" : `(${fileCount} files)`;
  }
  return imageCount === 1 ? "(1 image)" : `(${imageCount} images)`;
}

export function partitionStashAttachments(
  attachments: readonly StashedAttachment[],
  maxChars: number = MAX_STASH_ENTRY_ATTACHMENT_CHARS,
): {
  kept: StashedAttachment[];
  droppedImageNames: string[];
} {
  const kept: StashedAttachment[] = [];
  const droppedImageNames: string[] = [];
  let usedChars = 0;
  for (const attachment of attachments) {
    const payloadLen = attachment.dataBase64?.length ?? 0;
    if (payloadLen > 0 && usedChars + payloadLen > maxChars) {
      droppedImageNames.push(attachment.name);
      continue;
    }
    usedChars += payloadLen;
    kept.push(attachment);
  }
  return { kept, droppedImageNames };
}

export function canStashComposerAttachments(
  attachments: readonly ChatAttachment[],
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
  pendingImages: number,
): { ok: true } | { ok: false; notice: StashNotice } {
  if (pendingImages > 0) {
    return {
      ok: false,
      notice: {
        tone: "info",
        title: "Wait for images to finish preparing before stashing.",
      },
    };
  }
  for (const attachment of attachments) {
    const status = statuses[attachment.id];
    if (status?.status === "uploading") {
      return {
        ok: false,
        notice: {
          tone: "info",
          title: "Wait for attachments to finish uploading before stashing this prompt.",
        },
      };
    }
  }
  for (const attachment of attachments) {
    const status = statuses[attachment.id];
    if (status?.status === "failed") {
      return {
        ok: false,
        notice: {
          tone: "error",
          title: "Retry or remove failed uploads before stashing this prompt.",
        },
      };
    }
  }
  for (const attachment of attachments) {
    if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") continue;
    if (isSupportedRasterImageMimeType(attachment.mimeType)) continue;
    const status = statuses[attachment.id];
    if (
      status?.status !== "ready" ||
      status.source !== "uploaded" ||
      (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "")
    ) {
      return {
        ok: false,
        notice: {
          tone: "error",
          title: "Wait for document uploads to finish before stashing this prompt.",
        },
      };
    }
  }
  return { ok: true };
}

export function toStashedAttachment(
  attachment: ChatAttachment,
  status: AttachmentUploadStatus | undefined,
): StashedAttachment | null {
  const name = sanitizeAttachmentName(attachment.name);
  const sizeBytes =
    typeof attachment.sizeBytes === "number" &&
    Number.isFinite(attachment.sizeBytes) &&
    attachment.sizeBytes >= 0
      ? attachment.sizeBytes
      : undefined;
  const base = {
    id: attachment.id,
    name,
    mimeType: attachment.mimeType,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };

  if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") {
    return { ...base, kind: "workspace-file", filePath: attachment.filePath };
  }

  if (isSupportedRasterImageMimeType(attachment.mimeType)) {
    if (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "") {
      return { ...base, kind: "image", dataBase64: attachment.dataBase64 };
    }
    if (status?.status === "ready" && status.source === "uploaded") {
      return { ...base, kind: "image", uploaded: true };
    }
    return null;
  }

  if (status?.status === "ready" && status.source === "uploaded") {
    return { ...base, kind: "document", uploaded: true };
  }

  return null;
}

function attachmentDedupKey(att: {
  kind: "image" | "document" | "workspace-file";
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  filePath?: string;
  dataBase64?: string;
  uploaded?: boolean;
}): string {
  if (att.kind === "workspace-file" && att.filePath !== undefined) {
    return `path:${att.filePath}`;
  }
  if (att.uploaded) {
    return `srv:${att.id}`;
  }
  if (att.dataBase64 !== undefined) {
    return `inline:${att.mimeType}:${att.name}:${att.sizeBytes ?? 0}:${att.dataBase64.length}:${att.dataBase64.slice(0, 64)}`;
  }
  return `id:${att.id}`;
}

function chatAttachmentDedupKey(
  att: ChatAttachment,
  status: AttachmentUploadStatus | undefined,
): string {
  if (att.filePath !== undefined && att.filePath.trim() !== "") {
    return `path:${att.filePath}`;
  }
  if (att.dataBase64 !== undefined && att.dataBase64.trim() !== "") {
    return `inline:${att.mimeType}:${sanitizeAttachmentName(att.name)}:${att.sizeBytes ?? 0}:${att.dataBase64.length}:${att.dataBase64.slice(0, 64)}`;
  }
  if (status?.status === "ready" && status.source === "uploaded") {
    return `srv:${att.id}`;
  }
  return `id:${att.id}`;
}

export interface StashRestorePlan {
  mergedPrompt: string;
  promptChanged: boolean;
  attachmentsToAdd: ChatAttachment[];
  statusesToAdd: Record<string, AttachmentUploadStatus>;
  expiredNames: string[];
  overflowNames: string[];
  duplicateNames: string[];
  droppedNames: string[];
  unreadableNames: string[];
}

/**
 * Computes the merged prompt and deduplicated attachment list when restoring a stash
 * entry into an existing composer draft without overwriting text or losing existing
 * ready, uploading, or failed attachments.
 */
export function planStashRestore(input: {
  entry: ComposerStashEntry;
  currentDraft: string;
  currentAttachments: readonly ChatAttachment[];
  currentStatuses: Readonly<Record<string, AttachmentUploadStatus>>;
  pendingImages: number;
  expiredAttachmentIds?: ReadonlySet<string>;
  maxAttachments?: number;
}): StashRestorePlan {
  const {
    entry,
    currentDraft,
    currentAttachments,
    currentStatuses,
    pendingImages,
    expiredAttachmentIds,
    maxAttachments = MAX_COMPOSER_ATTACHMENTS,
  } = input;

  const trimmedCurrent = currentDraft.trimEnd();
  const mergedPrompt =
    entry.prompt.length === 0
      ? currentDraft
      : trimmedCurrent.length > 0
        ? `${trimmedCurrent}\n\n${entry.prompt}`
        : entry.prompt;
  const promptChanged = mergedPrompt !== currentDraft;

  const existingIds = new Set(currentAttachments.map((att) => att.id));
  const existingKeys = new Set(
    currentAttachments.map((att) => chatAttachmentDedupKey(att, currentStatuses[att.id])),
  );
  const expiredIds = expiredAttachmentIds ?? new Set<string>();

  const candidates: Array<{ attachment: ChatAttachment; status: AttachmentUploadStatus }> = [];
  const expiredNames: string[] = [];
  const duplicateNames: string[] = [];

  for (const stashed of entry.attachments) {
    if (stashed.uploaded && expiredIds.has(stashed.id)) {
      expiredNames.push(stashed.name);
      continue;
    }
    const key = attachmentDedupKey(stashed);
    if (existingIds.has(stashed.id) || existingKeys.has(key)) {
      duplicateNames.push(stashed.name);
      continue;
    }
    existingIds.add(stashed.id);
    existingKeys.add(key);

    if (stashed.kind === "workspace-file" && stashed.filePath !== undefined) {
      candidates.push({
        attachment: {
          id: stashed.id,
          name: stashed.name,
          mimeType: stashed.mimeType,
          filePath: stashed.filePath,
          ...(stashed.sizeBytes !== undefined ? { sizeBytes: stashed.sizeBytes } : {}),
        },
        status: { status: "ready", source: "workspace" },
      });
    } else if (stashed.kind === "image" && stashed.dataBase64 !== undefined) {
      candidates.push({
        attachment: {
          id: stashed.id,
          name: stashed.name,
          mimeType: stashed.mimeType,
          dataBase64: stashed.dataBase64,
          ...(stashed.sizeBytes !== undefined ? { sizeBytes: stashed.sizeBytes } : {}),
        },
        status: { status: "ready", source: "inline-image" },
      });
    } else if (stashed.uploaded) {
      candidates.push({
        attachment: {
          id: stashed.id,
          name: stashed.name,
          mimeType: stashed.mimeType,
          ...(stashed.sizeBytes !== undefined ? { sizeBytes: stashed.sizeBytes } : {}),
        },
        status: { status: "ready", source: "uploaded" },
      });
    }
  }

  const remaining = Math.max(0, maxAttachments - (currentAttachments.length + pendingImages));
  const accepted = candidates.slice(0, remaining);
  const overflow = candidates.slice(remaining);

  const attachmentsToAdd: ChatAttachment[] = [];
  const statusesToAdd: Record<string, AttachmentUploadStatus> = {};
  for (const item of accepted) {
    attachmentsToAdd.push(item.attachment);
    statusesToAdd[item.attachment.id] = item.status;
  }

  return {
    mergedPrompt,
    promptChanged,
    attachmentsToAdd,
    statusesToAdd,
    expiredNames,
    overflowNames: overflow.map((item) => item.attachment.name),
    duplicateNames,
    droppedNames: entry.droppedImageNames.slice(),
    unreadableNames: entry.unreadableImageNames.slice(),
  };
}

export function formatStashRestoreNotice(
  plan: Pick<
    StashRestorePlan,
    "droppedNames" | "unreadableNames" | "overflowNames" | "expiredNames"
  >,
  options: { maxAttachments?: number; nonDurable?: boolean } = {},
): StashNotice | null {
  const maxAttachments = options.maxAttachments ?? MAX_COMPOSER_ATTACHMENTS;
  const reasons: string[] = [];
  if (plan.droppedNames.length > 0) {
    reasons.push(
      `${plan.droppedNames.join(", ")} exceeded the stash size limit when this prompt was saved.`,
    );
  }
  if (plan.unreadableNames.length > 0) {
    reasons.push(
      `${plan.unreadableNames.join(", ")} could not be saved or read when this prompt was stashed.`,
    );
  }
  if (plan.overflowNames.length > 0) {
    reasons.push(
      `${plan.overflowNames.join(", ")} could not be restored: the composer is at its ${maxAttachments}-attachment limit.`,
    );
  }
  if (plan.expiredNames.length > 0) {
    reasons.push(
      `${plan.expiredNames.join(", ")} expired or was removed on the server. Attach it again.`,
    );
  }
  if (options.nonDurable) {
    reasons.push(
      "Storage rejected updating the stash, so this entry could reappear after a reload.",
    );
  }
  if (reasons.length === 0) return null;
  return {
    tone: "warning",
    title:
      reasons.length === 1 && options.nonDurable
        ? "Restored prompt may reappear in the stash"
        : "Some attachments were not restored",
    description: reasons.join(" "),
  };
}

function createEmptySnapshot(): ComposerContextSnapshot {
  return {
    stashedDrafts: [],
    stashLoaded: false,
    stashDirty: false,
    stashNotice: null,
    sentHistory: [],
    historyLoaded: false,
    historyDirty: false,
    selection: null,
    selectionLoaded: false,
    selectionDirty: false,
    focused: false,
    historyIndex: -1,
    historyDraft: "",
    attachments: [],
    attachmentStatuses: {},
    pendingUploadSources: new Map<string, PendingUploadSource>(),
    pendingImages: 0,
    attachmentGeneration: 0,
    lastUploadErrorMessage: null,
    lastSendBlockError: null,
    attachError: null,
    attachPanelOpen: false,
    attachTab: "file",
    attachFilePath: "",
    attachImageName: "",
    attachImageData: "",
    stashPanelOpen: false,
    runningSendMode: null,
    runningSendModeBase: null,
  };
}

const registryCaches = new WeakMap<object, Map<string, ComposerContextSnapshot>>();

export function clearComposerCache(registry: object, environmentId: EnvironmentId): void {
  const cache = registryCaches.get(registry);
  if (!cache) return;
  const prefix = draftPrefix(environmentId);
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

export function getComposerSnapshot(
  registry: object,
  contextKey: string,
): ComposerContextSnapshot {
  let map = registryCaches.get(registry);
  if (map === undefined) {
    map = new Map<string, ComposerContextSnapshot>();
    registryCaches.set(registry, map);
  }
  let snapshot = map.get(contextKey);
  if (snapshot === undefined) {
    snapshot = createEmptySnapshot();
    map.set(contextKey, snapshot);
  }
  return snapshot;
}

export function appendSentHistory(
  existing: readonly string[],
  text: string,
  maxEntries: number = MAX_SENT_HISTORY,
): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [...existing];
  const next = [...existing, trimmed];
  if (next.length > maxEntries) {
    next.splice(0, next.length - maxEntries);
  }
  return next;
}

async function readStorageItem(key: string): Promise<string | null> {
  try {
    return await Storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string | null): void {
  try {
    if (value === null) {
      void Storage.removeItem(key).catch(() => undefined);
    } else {
      void Storage.setItem(key, value).catch(() => undefined);
    }
  } catch {
    // Storage may be unavailable or full; in-memory state stays intact.
  }
}

export function persistComposerList(
  registry: object,
  kind: "history",
  contextKey: string,
  values: readonly string[],
): void {
  const snapshot = getComposerSnapshot(registry, contextKey);
  const copy = values.slice();
  snapshot.sentHistory = copy;
  snapshot.historyLoaded = true;
  snapshot.historyDirty = true;
  writeStorageItem(
    composerStorageKey(kind, contextKey),
    copy.length === 0 ? null : JSON.stringify(copy),
  );
}

/**
 * Persists structured stash entries via NSH `Storage`.
 * Returns `{ written: false, durable: false }` when storage rejects the write.
 * Callers creating a stash leave `commitOnFailure: false` so the composer stays intact;
 * callers removing/restoring may pass `commitOnFailure: true` and warn the user.
 */
export async function persistComposerStash(
  registry: object,
  contextKey: string,
  entries: readonly ComposerStashEntry[],
  options: { commitOnFailure?: boolean } = {},
): Promise<{ written: boolean; durable: boolean }> {
  const copy = entries.slice();
  const snapshot = getComposerSnapshot(registry, contextKey);
  const storageKey = composerStorageKey("stash", contextKey);
  try {
    if (copy.length === 0) {
      await Storage.removeItem(storageKey);
    } else {
      await Storage.setItem(storageKey, JSON.stringify(copy));
    }
    snapshot.stashedDrafts = copy;
    snapshot.stashLoaded = true;
    snapshot.stashDirty = true;
    return { written: true, durable: true };
  } catch {
    if (options.commitOnFailure) {
      snapshot.stashedDrafts = copy;
      snapshot.stashLoaded = true;
      snapshot.stashDirty = true;
    }
    return { written: false, durable: false };
  }
}

export function persistComposerSelection(
  registry: object,
  contextKey: string,
  selection: SelectionRange | null,
): void {
  const snapshot = getComposerSnapshot(registry, contextKey);
  const normalized =
    selection === null
      ? null
      : { start: selection.start, end: selection.end };
  snapshot.selection = normalized;
  snapshot.selectionLoaded = true;
  snapshot.selectionDirty = true;
  writeStorageItem(
    composerStorageKey("selection", contextKey),
    normalized === null ? null : JSON.stringify(normalized),
  );
}

export function hasStagedAttachments(
  snapshot: Pick<ComposerContextSnapshot, "attachments" | "pendingImages">,
): boolean {
  return snapshot.attachments.length > 0 || snapshot.pendingImages > 0;
}

export function hasInFlightAttachmentWork(
  snapshot: Pick<ComposerContextSnapshot, "pendingImages" | "attachmentStatuses">,
): boolean {
  if (snapshot.pendingImages > 0) return true;
  return Object.values(snapshot.attachmentStatuses).some(
    (status) => status.status === "uploading",
  );
}

export function hasWorkspaceRelativeAttachments(
  snapshot: Pick<ComposerContextSnapshot, "attachments" | "attachmentStatuses">,
): boolean {
  return snapshot.attachments.some((attachment) => {
    if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") {
      return true;
    }
    const status = snapshot.attachmentStatuses[attachment.id];
    return status?.status === "ready" && status.source === "workspace";
  });
}

/**
 * Hydrates and copies stashed drafts from `sourceContextKey` to `targetContextKey`
 * before retargeting an empty thread. On cross-server retargets, pins entries with
 * uploaded attachments to `sourceEnvironmentId` so their server reference stays valid.
 */
export async function persistMigratedComposerStash(
  registry: object,
  sourceContextKey: string,
  targetContextKey: string,
  options: {
    sourceEnvironmentId?: EnvironmentId;
    sameServer: boolean;
  },
): Promise<{ hasStash: boolean; targetPersisted: boolean }> {
  if (sourceContextKey === targetContextKey) {
    return { hasStash: false, targetPersisted: false };
  }
  await hydrateComposerSnapshot(registry, sourceContextKey);
  const source = getComposerSnapshot(registry, sourceContextKey);
  if (source.stashedDrafts.length === 0) {
    return { hasStash: false, targetPersisted: false };
  }
  const targetStash = source.stashedDrafts.map((entry) =>
    !options.sameServer &&
    options.sourceEnvironmentId !== undefined &&
    entry.environmentId === undefined &&
    hasUploadedStashAttachment(entry)
      ? { ...entry, environmentId: options.sourceEnvironmentId }
      : { ...entry },
  );
  const result = await persistComposerStash(registry, targetContextKey, targetStash, {
    commitOnFailure: true,
  });
  return { hasStash: true, targetPersisted: result.written };
}

/**
 * Synchronously moves live composer snapshot state from `sourceContextKey` to
 * `targetContextKey` before selecting the new thread, then clears and bumps the
 * source generation so stale async callbacks cannot mutate it.
 */
export function commitMigratedComposerSnapshot(
  registry: object,
  sourceContextKey: string,
  targetContextKey: string,
  options: { includeAttachments: boolean },
): void {
  if (sourceContextKey === targetContextKey) return;
  const source = getComposerSnapshot(registry, sourceContextKey);
  const target = getComposerSnapshot(registry, targetContextKey);

  if (options.includeAttachments) {
    target.attachments = source.attachments.slice();
    target.attachmentStatuses = { ...source.attachmentStatuses };
    target.pendingUploadSources = new Map(source.pendingUploadSources);
    target.lastUploadErrorMessage = source.lastUploadErrorMessage;
    target.lastSendBlockError = source.lastSendBlockError;
    target.attachError = source.attachError;
  }

  source.attachmentGeneration += 1;
  source.pendingImages = 0;
  source.pendingUploadSources.clear();
  source.attachments = [];
  source.attachmentStatuses = {};
  source.lastUploadErrorMessage = null;
  source.lastSendBlockError = null;
  source.attachError = null;
}

export async function hydrateComposerSnapshot(
  registry: object,
  contextKey: string,
  options: { maxHistory?: number } = {},
): Promise<{
  snapshot: ComposerContextSnapshot;
  updatedStash: boolean;
  updatedHistory: boolean;
  updatedSelection: boolean;
}> {
  const snapshot = getComposerSnapshot(registry, contextKey);
  const maxHistory = options.maxHistory ?? MAX_SENT_HISTORY;
  let updatedStash = false;
  let updatedHistory = false;
  let updatedSelection = false;

  const tasks: Promise<void>[] = [];

  if (!snapshot.stashLoaded && !snapshot.stashDirty) {
    tasks.push(
      readStorageItem(composerStorageKey("stash", contextKey)).then((raw) => {
        if (snapshot.stashDirty) return;
        snapshot.stashedDrafts = parseComposerStashEntries(raw);
        snapshot.stashLoaded = true;
        updatedStash = true;
      }),
    );
  }

  if (!snapshot.historyLoaded && !snapshot.historyDirty) {
    tasks.push(
      readStorageItem(composerStorageKey("history", contextKey)).then((raw) => {
        if (snapshot.historyDirty) return;
        const parsed = parseComposerList(raw);
        snapshot.sentHistory =
          parsed.length > maxHistory ? parsed.slice(-maxHistory) : parsed;
        snapshot.historyLoaded = true;
        updatedHistory = true;
      }),
    );
  }

  if (!snapshot.selectionLoaded && !snapshot.selectionDirty) {
    tasks.push(
      readStorageItem(composerStorageKey("selection", contextKey)).then((raw) => {
        if (snapshot.selectionDirty) return;
        snapshot.selection = parseSelectionRange(raw);
        snapshot.selectionLoaded = true;
        updatedSelection = true;
      }),
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  return { snapshot, updatedStash, updatedHistory, updatedSelection };
}
