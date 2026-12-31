// Attachments state, upload lifecycle, file picker, drag-drop/paste normalization,
// and media preview state controller for ChatComposer.

import {
  computed,
  Picker,
  signal,
  untracked,
  type Accessor,
  type PickFilesOptions,
  type PickImagesOptions,
  type PickedFile,
  type PickedImage,
  type Signal,
} from "nsh";
import type { AttachmentState } from "nsh-shadcn";

import type { ChatAttachment, EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { resolveAttachmentImageUrl } from "./attachmentMedia";
import {
  buildMediaPreviewItemFromAttachment,
  type MediaPreviewItem,
} from "./AttachmentPreviewDialog";
import {
  MAX_ATTACHMENT_BYTES,
  PICKER_UNAVAILABLE_FILES_MESSAGE,
  PICKER_UNAVAILABLE_IMAGES_MESSAGE,
  type AttachmentUploadStatus,
  type NormalizedAttachmentEvent,
  type WebFileLike,
  attachmentSendBlockReason,
  basenameOf,
  classifyAttachmentFile,
  decodeFileUriToPath,
  describeUploadFailure,
  failedUploadBanner,
  formatAttachmentRejectionSummary,
  guessMimeTypeForName,
  isSupportedRasterImageMimeType,
  normalizePickedFiles,
  parseDataUrlBase64,
  readLocalFileUris,
  resolveFileAttachmentMimeType,
  sanitizeAttachmentName,
  stripInlineBinary,
  validatePickedFile,
} from "./composerAttachments";
import {
  type ComposerStashEntry,
  type StashNotice,
  type StashedAttachment,
  getComposerSnapshot,
} from "./composerDraftState";
import { formatBytes } from "./logic";

export interface WebFileReaderLike {
  result?: string | ArrayBuffer | null;
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
  readAsDataURL(blob: WebFileLike): void;
}

export interface WebFileReaderConstructor {
  new (): WebFileReaderLike;
}

export interface WebFileInputLike {
  type: string;
  accept: string;
  multiple: boolean;
  files?: ArrayLike<WebFileLike> | null;
  style?: Record<string, string>;
  onchange?: ((event: unknown) => void) | null;
  click?: () => void;
  remove?: () => void;
}

export interface WebElementLike {
  appendChild?: (child: unknown) => void;
}

export interface WebDocumentLike {
  createElement?: (tagName: string) => unknown;
  body?: WebElementLike | null;
}

export interface WebHostGlobals {
  document?: WebDocumentLike;
  FileReader?: WebFileReaderConstructor;
}

export type ImagePreviewState =
  | { contextKey: string; source: "composer"; index: number }
  | { contextKey: string; source: "queued"; runId: string; index: number }
  | null;

export interface QueuedAttachmentEntryRef {
  run: { id: string };
  attachments: readonly ChatAttachment[];
}

export function parseImageAttachmentInput(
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

export function hasImagePreview(attachment: ChatAttachment): boolean {
  return (
    isSupportedRasterImageMimeType(attachment.mimeType) &&
    attachment.dataBase64 !== undefined &&
    attachment.dataBase64.trim() !== ""
  );
}

export function toAttachmentState(status: AttachmentUploadStatus | undefined): AttachmentState {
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

export function readFileAsDataUrl(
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

export type ComposerAttachmentsRegistry = Pick<
  ClientRegistry,
  "activeEnvironmentId" | "activeThreadId" | "uploadAttachment" | "getConnection"
>;

export interface ComposerFilePickerLike {
  pickFiles?: (options?: PickFilesOptions | null) => Promise<readonly PickedFile[]>;
  pickImages?: (options?: PickImagesOptions | null) => Promise<readonly PickedImage[]>;
}

export interface CreateComposerAttachmentsControllerOptions {
  registry: ComposerAttachmentsRegistry;
  threadIdProp: () => ThreadId | null | undefined;
  activeContextKey: Accessor<string | null>;
  currentComposerKey: () => string | null;
  error: Signal<string | null>;
  queuedEntries: Accessor<readonly QueuedAttachmentEntryRef[]>;
  setSnapshotStashNotice: (contextKey: string, value: StashNotice | null) => void;
  webHost?: WebHostGlobals;
  picker?: ComposerFilePickerLike | null;
}

export interface ComposerAttachmentsController {
  attachments: Signal<ChatAttachment[]>;
  attachmentStatuses: Signal<Record<string, AttachmentUploadStatus>>;
  attachPanelOpen: Signal<boolean>;
  attachTab: Signal<"file" | "image">;
  attachFilePath: Signal<string>;
  attachImageData: Signal<string>;
  attachImageName: Signal<string>;
  attachError: Signal<string | null>;
  fileDragOver: Signal<boolean>;
  pendingImages: Signal<number>;
  imagePreviewState: Signal<ImagePreviewState>;
  composerAttachmentBlockReason: Accessor<string | null>;
  uploadErrorBanner: Accessor<string | null>;
  previewItems: Accessor<MediaPreviewItem[]>;
  activeImagePreview: Accessor<{ contextKey: string; index: number } | null>;
  setSnapshotAttachError: (contextKey: string, value: string | null) => void;
  setSnapshotAttachments: (contextKey: string, value: ChatAttachment[]) => void;
  setSnapshotStatuses: (contextKey: string, value: Record<string, AttachmentUploadStatus>) => void;
  setAttachmentStatusFor: (contextKey: string, id: string, status: AttachmentUploadStatus) => void;
  replaceAttachmentStatusFor: (
    contextKey: string,
    oldId: string,
    newId: string,
    status: AttachmentUploadStatus,
  ) => void;
  removeAttachmentStatusFor: (contextKey: string, id: string) => void;
  trackImages: (contextKey: string, work: () => Promise<void>) => Promise<void>;
  saveContextState: (contextKey: string) => void;
  restoreFromSnapshot: (contextKey: string) => void;
  resetEmpty: () => void;
  clearForContext: (contextKey: string | null, isCurrent: boolean) => void;
  addFileAttachment: () => void;
  attachmentImageSrc: (attachment: ChatAttachment) => string | null;
  stashAttachmentImageSrc: (entry: ComposerStashEntry, att: StashedAttachment) => string | null;
  resolveAttachmentPreviewSrc: (attachment: ChatAttachment) => string | null;
  openImagePreview: (attachmentId: string) => void;
  openQueuedImagePreview: (runId: string, attachmentId: string) => void;
  clearResolvedUploadErrors: (originKey: string) => void;
  uploadPendingAttachment: (
    originKey: string,
    envId: EnvironmentId | null,
    localId: string,
  ) => Promise<void>;
  retryAttachmentUpload: (id: string) => void;
  stageDocumentAttachment: (
    originKey: string,
    envId: EnvironmentId | null,
    input: {
      file?: WebFileLike;
      dataBase64?: string;
      name: string;
      mimeType: string;
      sizeBytes?: number;
    },
  ) => void;
  stageImageAttachment: (
    originKey: string,
    envId: EnvironmentId | null,
    attachment: ChatAttachment,
  ) => void;
  addImageAttachment: () => void;
  addImageFiles: (
    originKey: string,
    envId: EnvironmentId | null,
    files: readonly WebFileLike[],
  ) => Promise<void>;
  addPickedFiles: (
    originKey: string,
    envId: EnvironmentId | null,
    files: readonly WebFileLike[],
    extraErrors?: readonly string[],
  ) => Promise<void>;
  handleNormalizedAttachmentEvent: (
    originKey: string,
    envId: EnvironmentId | null,
    normalized: NormalizedAttachmentEvent,
  ) => Promise<void>;
  pickFiles: () => void;
  pickImageFiles: () => void;
  removeAttachment: (id: string) => void;
  cleanupPicker: () => void;
}

export function createComposerAttachmentsController(
  options: CreateComposerAttachmentsControllerOptions,
): ComposerAttachmentsController {
  const {
    registry,
    threadIdProp,
    activeContextKey,
    currentComposerKey,
    error,
    queuedEntries,
    setSnapshotStashNotice,
  } = options;
  const webHost = options.webHost ?? (globalThis as unknown as WebHostGlobals);
  const filePicker = options.picker === undefined ? Picker : options.picker;
  let filePickerInput: WebFileInputLike | null = null;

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
  const pendingImages = signal(0);
  const imagePreviewState = signal<ImagePreviewState>(null);

  const setSnapshotAttachError = (contextKey: string, value: string | null) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    snapshot.attachError = value;
    if (currentComposerKey() === contextKey) attachError.set(value);
  };

  const setSnapshotAttachments = (contextKey: string, value: ChatAttachment[]) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    snapshot.attachments = value;
    if (currentComposerKey() === contextKey) attachments.set(value);
  };

  const setSnapshotStatuses = (
    contextKey: string,
    value: Record<string, AttachmentUploadStatus>,
  ) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    snapshot.attachmentStatuses = value;
    if (currentComposerKey() === contextKey) attachmentStatuses.set(value);
  };

  const setAttachmentStatusFor = (
    contextKey: string,
    id: string,
    status: AttachmentUploadStatus,
  ) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    const next = { ...snapshot.attachmentStatuses, [id]: status };
    setSnapshotStatuses(contextKey, next);
  };

  const replaceAttachmentStatusFor = (
    contextKey: string,
    oldId: string,
    newId: string,
    status: AttachmentUploadStatus,
  ) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    const next = { ...snapshot.attachmentStatuses };
    if (oldId !== newId) delete next[oldId];
    next[newId] = status;
    setSnapshotStatuses(contextKey, next);
  };

  const removeAttachmentStatusFor = (contextKey: string, id: string) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    if (!(id in snapshot.attachmentStatuses)) return;
    const next = { ...snapshot.attachmentStatuses };
    delete next[id];
    setSnapshotStatuses(contextKey, next);
  };

  const trackImages = async (contextKey: string, work: () => Promise<void>) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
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

  const saveContextState = (contextKey: string) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    snapshot.attachPanelOpen = untracked(() => attachPanelOpen());
    snapshot.attachTab = untracked(() => attachTab());
    snapshot.attachFilePath = untracked(() => attachFilePath());
    snapshot.attachImageName = untracked(() => attachImageName());
    snapshot.attachImageData = untracked(() => attachImageData());
    snapshot.attachError = untracked(() => attachError());
  };

  const restoreFromSnapshot = (contextKey: string) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, contextKey);
    attachments.set(snapshot.attachments.slice());
    attachmentStatuses.set({ ...snapshot.attachmentStatuses });
    pendingImages.set(snapshot.pendingImages);
    attachError.set(snapshot.attachError);
    attachPanelOpen.set(snapshot.attachPanelOpen);
    attachTab.set(snapshot.attachTab);
    attachFilePath.set(snapshot.attachFilePath);
    attachImageName.set(snapshot.attachImageName);
    attachImageData.set(snapshot.attachImageData);
  };

  const resetEmpty = () => {
    attachments.set([]);
    attachmentStatuses.set({});
    pendingImages.set(0);
    attachError.set(null);
    attachPanelOpen.set(false);
    attachTab.set("file");
    attachFilePath.set("");
    attachImageName.set("");
    attachImageData.set("");
  };

  const clearForContext = (contextKey: string | null, isCurrent: boolean) => {
    const snapshot =
      contextKey !== null ? getComposerSnapshot(registry as ClientRegistry, contextKey) : null;
    if (snapshot !== null && contextKey !== null) {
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
      pendingImages.set(0);
      attachments.set([]);
      attachmentStatuses.set({});
      attachPanelOpen.set(false);
      if (contextKey !== null) {
        getComposerSnapshot(registry as ClientRegistry, contextKey).attachPanelOpen = false;
      }
    }
  };

  const composerAttachmentBlockReason = computed(() => {
    const list = attachments();
    return list.length === 0 ? null : attachmentSendBlockReason(list, attachmentStatuses());
  });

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
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
    const envId = registry.activeEnvironmentId();
    if (envId === null) return null;
    return resolveAttachmentImageUrl(
      registry as ClientRegistry,
      envId,
      attachment.id,
      attachment.mimeType,
    );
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
    const envId = entry.environmentId ?? registry.activeEnvironmentId();
    if (envId === null) return null;
    return resolveAttachmentImageUrl(
      registry as ClientRegistry,
      envId,
      att.id,
      att.mimeType,
    );
  };

  const resolveAttachmentPreviewSrc = (attachment: ChatAttachment): string | null =>
    attachmentImageSrc(attachment) ??
    (hasImagePreview(attachment)
      ? `data:${attachment.mimeType};base64,${attachment.dataBase64 ?? ""}`
      : null);

  const previewItems = computed<MediaPreviewItem[]>(() => {
    const state = imagePreviewState();
    const key = activeContextKey();
    const envId = registry.activeEnvironmentId();
    const propTid = threadIdProp();
    const tid = propTid !== undefined ? propTid : registry.activeThreadId();
    if (state !== null && key !== null && state.contextKey === key && state.source === "queued") {
      const entry = queuedEntries().find((candidate) => candidate.run.id === state.runId);
      if (entry === undefined) return [];
      return entry.attachments.map((att) =>
        buildMediaPreviewItemFromAttachment(att, {
          registry: registry as ClientRegistry,
          environmentId: envId,
          threadId: tid,
        }),
      );
    }
    return attachments().map((attachment) => {
      const item = buildMediaPreviewItemFromAttachment(attachment, {
        registry: registry as ClientRegistry,
        environmentId: envId,
        threadId: tid,
      });
      const pendingSource =
        key !== null
          ? getComposerSnapshot(registry as ClientRegistry, key).pendingUploadSources.get(
              attachment.id,
            )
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

  const clearResolvedUploadErrors = (originKey: string) => {
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
        await registry.uploadAttachment(envId, {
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
    const envId = registry.activeEnvironmentId();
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
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
    const envId = registry.activeEnvironmentId();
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
      const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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

  const openFilePicker = (pickerOptions: {
    accept?: string;
    tab: "file" | "image";
    fallbackMessage: string;
    onSelect: (
      originKey: string,
      envId: EnvironmentId | null,
      files: WebFileLike[],
      extraErrors?: readonly string[],
    ) => void;
  }) => {
    const originKey = currentComposerKey();
    const envId = registry.activeEnvironmentId();
    if (originKey === null) return;
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
    const generation = snapshot.attachmentGeneration;
    const openFallback = () => {
      if (currentComposerKey() === originKey) {
        attachPanelOpen.set(true);
        attachTab.set(pickerOptions.tab);
      }
      snapshot.attachPanelOpen = true;
      snapshot.attachTab = pickerOptions.tab;
      setSnapshotAttachError(originKey, pickerOptions.fallbackMessage);
    };

    if (pickerOptions.tab === "image" && typeof filePicker?.pickImages === "function") {
      void filePicker
        .pickImages({
          multiple: true,
          format: "compatible",
        })
        .then((picked) => {
          if (generation !== snapshot.attachmentGeneration || picked.length === 0) return;
          const files: WebFileLike[] = [];
          for (const item of picked) {
            if (item?.file !== null && item?.file !== undefined) {
              files.push(item.file);
            }
          }
          if (files.length === 0) return;
          pickerOptions.onSelect(originKey, envId, files);
        })
        .catch(() => {
          if (generation === snapshot.attachmentGeneration) openFallback();
        });
      return;
    }

    if (pickerOptions.tab === "file" && typeof filePicker?.pickFiles === "function") {
      void filePicker
        .pickFiles({
          multiple: true,
          maxSize: MAX_ATTACHMENT_BYTES,
        })
        .then((picked) => {
          if (generation !== snapshot.attachmentGeneration || picked.length === 0) return;
          const { files, errors } = normalizePickedFiles(picked);
          if (files.length === 0 && errors.length === 0) return;
          pickerOptions.onSelect(originKey, envId, files, errors);
        })
        .catch(() => {
          if (generation === snapshot.attachmentGeneration) openFallback();
        });
      return;
    }

    const doc = webHost.document;
    if (doc === undefined || typeof doc.createElement !== "function") {
      openFallback();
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
    input.accept = pickerOptions.accept ?? "";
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
      pickerOptions.onSelect(originKey, envId, selected);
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
      onSelect: (originKey, envId, selected, extraErrors) => {
        void addPickedFiles(originKey, envId, selected, extraErrors);
      },
    });
  };

  const pickImageFiles = () => {
    openFilePicker({
      accept: "image/png,image/jpeg,image/gif,image/webp",
      tab: "image",
      fallbackMessage: PICKER_UNAVAILABLE_IMAGES_MESSAGE,
      onSelect: (originKey, envId, selected, extraErrors = []) => {
        const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
        const images: WebFileLike[] = [];
        const errors: string[] = [...extraErrors];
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

  const removeAttachment = (id: string) => {
    const originKey = currentComposerKey();
    if (originKey === null) return;
    const snapshot = getComposerSnapshot(registry as ClientRegistry, originKey);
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

  const cleanupPicker = () => {
    filePickerInput?.remove?.();
    filePickerInput = null;
  };

  return {
    attachments,
    attachmentStatuses,
    attachPanelOpen,
    attachTab,
    attachFilePath,
    attachImageData,
    attachImageName,
    attachError,
    fileDragOver,
    pendingImages,
    imagePreviewState,
    composerAttachmentBlockReason,
    uploadErrorBanner,
    previewItems,
    activeImagePreview,
    setSnapshotAttachError,
    setSnapshotAttachments,
    setSnapshotStatuses,
    setAttachmentStatusFor,
    replaceAttachmentStatusFor,
    removeAttachmentStatusFor,
    trackImages,
    saveContextState,
    restoreFromSnapshot,
    resetEmpty,
    clearForContext,
    addFileAttachment,
    attachmentImageSrc,
    stashAttachmentImageSrc,
    resolveAttachmentPreviewSrc,
    openImagePreview,
    openQueuedImagePreview,
    clearResolvedUploadErrors,
    uploadPendingAttachment,
    retryAttachmentUpload,
    stageDocumentAttachment,
    stageImageAttachment,
    addImageAttachment,
    addImageFiles,
    addPickedFiles,
    handleNormalizedAttachmentEvent,
    pickFiles,
    pickImageFiles,
    removeAttachment,
    cleanupPicker,
  };
}
