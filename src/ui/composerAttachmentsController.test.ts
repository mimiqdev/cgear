import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { ChatAttachment, EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  MAX_ATTACHMENT_BYTES,
  PICKER_UNAVAILABLE_FILES_MESSAGE,
  PICKER_UNAVAILABLE_IMAGES_MESSAGE,
  formatTooLargeFileError,
} from "./composerAttachments";
import {
  createComposerAttachmentsController,
  hasImagePreview,
  parseImageAttachmentInput,
  toAttachmentState,
  type WebFileInputLike,
} from "./composerAttachmentsController";
import { composerContextKey, getComposerSnapshot } from "./composerDraftState";

function createTestRegistry(options: {
  envId?: EnvironmentId | null;
  threadId?: ThreadId | null;
  uploadAttachment?: ClientRegistry["uploadAttachment"];
} = {}) {
  const envId = options.envId === undefined ? ("env-att" as EnvironmentId) : options.envId;
  const threadId = options.threadId === undefined ? ("th-att" as ThreadId) : options.threadId;
  const registry = {
    activeEnvironmentId: () => envId,
    activeThreadId: () => threadId,
    environments: () => [],
    attachmentUrl: () => null,
    getConnection: () => ({ id: "conn-1" }),
    uploadAttachment:
      options.uploadAttachment ??
      (async (_env, payload) => ({
        id: "uploaded-1",
        name: payload.name,
        mimeType: payload.mimeType,
        sizeBytes: 12,
      })),
  };
  return registry as unknown as ClientRegistry;
}

describe("composerAttachmentsController helpers", () => {
  test("parseImageAttachmentInput validates empty and malformed data URLs", () => {
    expect(parseImageAttachmentInput("   ", "")).toEqual({
      error: "Paste an image data URL or base64 payload.",
    });
    expect(parseImageAttachmentInput("data:image/png;base64", "")).toEqual({
      error: "Invalid data URL. Expected data:image/png;base64,…",
    });
  });

  test("parseImageAttachmentInput parses PNG data URL and custom name", () => {
    const parsed = parseImageAttachmentInput("data:image/png;base64,iVBORw0KGgo=", "shot.png");
    expect("error" in parsed).toBe(false);
    if (!("error" in parsed)) {
      expect(parsed.isNativeRaster).toBe(true);
      expect(parsed.attachment.name).toBe("shot.png");
      expect(parsed.attachment.mimeType).toBe("image/png");
      expect(parsed.attachment.dataBase64).toBe("iVBORw0KGgo=");
    }
  });

  test("hasImagePreview and toAttachmentState map attachment state accurately", () => {
    const raster: ChatAttachment = {
      id: "a1",
      name: "img.png",
      mimeType: "image/png",
      dataBase64: "AQID",
    };
    expect(hasImagePreview(raster)).toBe(true);
    expect(hasImagePreview({ ...raster, dataBase64: "   " })).toBe(false);
    expect(hasImagePreview({ ...raster, mimeType: "application/pdf" })).toBe(false);

    expect(toAttachmentState(undefined)).toBe("idle");
    expect(toAttachmentState({ status: "uploading" })).toBe("uploading");
    expect(toAttachmentState({ status: "failed", reason: "boom" })).toBe("error");
    expect(toAttachmentState({ status: "ready", source: "uploaded" })).toBe("done");
  });
});

describe("createComposerAttachmentsController", () => {
  test("addFileAttachment stages workspace file and validates blank path", () => {
    const envId = "env-att-file" as EnvironmentId;
    const threadId = `th-att-file-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    const registry = createTestRegistry({ envId, threadId });
    const error = signal<string | null>(null);
    const ctrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error,
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
    });

    ctrl.addFileAttachment();
    expect(ctrl.attachError()).toBe("Enter a workspace file path.");

    ctrl.attachFilePath.set("src/ui/ChatComposer.tsx");
    ctrl.addFileAttachment();
    expect(ctrl.attachError()).toBeNull();
    expect(ctrl.attachFilePath()).toBe("");
    expect(ctrl.attachments().length).toBe(1);
    const staged = ctrl.attachments()[0]!;
    expect(staged.filePath).toBe("src/ui/ChatComposer.tsx");
    expect(ctrl.attachmentStatuses()[staged.id]).toEqual({
      status: "ready",
      source: "workspace",
    });

    ctrl.removeAttachment(staged.id);
    expect(ctrl.attachments()).toEqual([]);
  });

  test("upload failure sets error banner and retry clears it after success", async () => {
    const envId = "env-att-retry" as EnvironmentId;
    const threadId = `th-att-retry-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    let shouldFail = true;
    const registry = createTestRegistry({
      envId,
      threadId,
      uploadAttachment: async (_env, payload) => {
        if (shouldFail) throw new Error("network down");
        return {
          id: "server-att-99",
          name: payload.name,
          mimeType: payload.mimeType,
          sizeBytes: 3,
        };
      },
    });
    const error = signal<string | null>(null);
    const notices: Array<unknown> = [];
    const ctrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error,
      queuedEntries: () => [],
      setSnapshotStashNotice: (_k, v) => notices.push(v),
    });

    ctrl.stageDocumentAttachment(key, envId, {
      name: "notes.txt",
      mimeType: "text/plain",
      dataBase64: "SGVsbG8=",
      sizeBytes: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const failedId = ctrl.attachments()[0]!.id;
    expect(ctrl.attachmentStatuses()[failedId]?.status).toBe("failed");
    expect(ctrl.uploadErrorBanner()).not.toBeNull();

    shouldFail = false;
    ctrl.retryAttachmentUpload(failedId);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ctrl.attachments()[0]?.id).toBe("server-att-99");
    expect(ctrl.attachmentStatuses()["server-att-99"]).toEqual({
      status: "ready",
      source: "uploaded",
    });
    expect(ctrl.uploadErrorBanner()).toBeNull();
    expect(ctrl.attachError()).toBeNull();
    expect(getComposerSnapshot(registry, key).lastUploadErrorMessage).toBeNull();
    expect(notices.length).toBeGreaterThanOrEqual(0);
  });

  test("saveContextState, restoreFromSnapshot, and clearForContext isolate state", () => {
    const envId = "env-att-ctx" as EnvironmentId;
    const threadId = `th-att-ctx-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    const registry = createTestRegistry({ envId, threadId });
    const ctrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error: signal<string | null>(null),
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
    });

    ctrl.attachPanelOpen.set(true);
    ctrl.attachTab.set("image");
    ctrl.attachImageName.set("demo.png");
    ctrl.attachFilePath.set("README.md");
    ctrl.saveContextState(key);

    ctrl.resetEmpty();
    expect(ctrl.attachPanelOpen()).toBe(false);
    expect(ctrl.attachTab()).toBe("file");
    expect(ctrl.attachImageName()).toBe("");

    ctrl.restoreFromSnapshot(key);
    expect(ctrl.attachPanelOpen()).toBe(true);
    expect(ctrl.attachTab()).toBe("image");
    expect(ctrl.attachImageName()).toBe("demo.png");
    expect(ctrl.attachFilePath()).toBe("README.md");

    ctrl.clearForContext(key, true);
    expect(ctrl.attachments()).toEqual([]);
    expect(ctrl.attachPanelOpen()).toBe(false);
    expect(ctrl.pendingImages()).toBe(0);
  });

  test("pickFiles prefers NSH Picker.pickFiles over DOM input, handles read, cancel, tooLarge, and rejection", async () => {
    const envId = "env-att-picker-files" as EnvironmentId;
    const threadId = `th-att-picker-files-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    const uploaded: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
    const registry = createTestRegistry({
      envId,
      threadId,
      uploadAttachment: async (_env, payload) => {
        uploaded.push(payload);
        return {
          id: `server-${uploaded.length}`,
          name: payload.name,
          mimeType: payload.mimeType,
          sizeBytes: 5,
        };
      },
    });
    const textBytes = new TextEncoder().encode("hello");
    const sampleFile = {
      name: "notes.txt",
      type: "text/plain",
      size: textBytes.byteLength,
      arrayBuffer: async () => textBytes.slice().buffer,
    } as unknown as File;

    let domCreateCalls = 0;
    const pickCalls: Array<unknown> = [];
    let nextPick: () => Promise<Array<{ file: File | null; name: string; type: string; size: number; status: "read" | "tooLarge" }>> = async () => [];

    const ctrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error: signal<string | null>(null),
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
      webHost: {
        document: {
          createElement: () => {
            domCreateCalls += 1;
            return { type: "", accept: "", multiple: false, click: () => undefined };
          },
        },
      },
      picker: {
        pickFiles: async (opts) => {
          pickCalls.push(opts);
          return nextPick();
        },
      },
    });

    // Cancel returns []: no error, no panel opened, DOM not touched.
    ctrl.pickFiles();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pickCalls[0]).toEqual({ multiple: true, maxSize: MAX_ATTACHMENT_BYTES });
    expect(domCreateCalls).toBe(0);
    expect(ctrl.attachError()).toBeNull();
    expect(ctrl.attachPanelOpen()).toBe(false);
    expect(ctrl.attachments()).toEqual([]);

    // Mixed valid + tooLarge: stages valid file and shows size error.
    nextPick = async () => [
      { file: sampleFile, name: "notes.txt", type: "text/plain", size: textBytes.byteLength, status: "read" },
      {
        file: null,
        name: "huge.zip",
        type: "application/zip",
        size: MAX_ATTACHMENT_BYTES + 10,
        status: "tooLarge",
      },
    ];
    ctrl.pickFiles();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(domCreateCalls).toBe(0);
    expect(uploaded.length).toBe(1);
    expect(uploaded[0]?.name).toBe("notes.txt");
    expect(ctrl.attachments().length).toBe(1);
    expect(ctrl.attachments()[0]?.id).toBe("server-1");
    expect(ctrl.attachError()).toBe(
      formatTooLargeFileError({ name: "huge.zip", size: MAX_ATTACHMENT_BYTES + 10 }),
    );

    // Rejection opens fallback panel on file tab with unavailable message.
    nextPick = async () => {
      throw new Error("ERR_ACCESS_DENIED");
    };
    ctrl.pickFiles();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctrl.attachPanelOpen()).toBe(true);
    expect(ctrl.attachTab()).toBe("file");
    expect(ctrl.attachError()).toBe(PICKER_UNAVAILABLE_FILES_MESSAGE);
  });

  test("pickImageFiles prefers NSH Picker.pickImages over DOM input and handles cancel and rejection", async () => {
    const envId = "env-att-picker-img" as EnvironmentId;
    const threadId = `th-att-picker-img-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    const uploaded: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
    const registry = createTestRegistry({
      envId,
      threadId,
      uploadAttachment: async (_env, payload) => {
        uploaded.push(payload);
        return {
          id: `img-${uploaded.length}`,
          name: payload.name,
          mimeType: payload.mimeType,
          sizeBytes: 8,
        };
      },
    });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageFile = {
      name: "shot.png",
      type: "image/png",
      size: pngBytes.byteLength,
      arrayBuffer: async () => pngBytes.slice().buffer,
    } as unknown as File;

    let domCreateCalls = 0;
    const pickCalls: Array<unknown> = [];
    let nextPick: () => Promise<Array<{ file: File; size: { width: number; height: number } }>> =
      async () => [];

    const ctrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error: signal<string | null>(null),
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
      webHost: {
        document: {
          createElement: () => {
            domCreateCalls += 1;
            return { type: "", accept: "", multiple: false, click: () => undefined };
          },
        },
      },
      picker: {
        pickImages: async (opts) => {
          pickCalls.push(opts);
          return nextPick();
        },
      },
    });

    // Cancel returns []: no error and no panel opened.
    ctrl.pickImageFiles();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pickCalls[0]).toEqual({ multiple: true, format: "compatible" });
    expect(domCreateCalls).toBe(0);
    expect(ctrl.attachError()).toBeNull();
    expect(ctrl.attachPanelOpen()).toBe(false);

    // Normal selection stages and uploads image.
    nextPick = async () => [{ file: imageFile, size: { width: 100, height: 80 } }];
    ctrl.pickImageFiles();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(domCreateCalls).toBe(0);
    expect(uploaded.length).toBe(1);
    expect(uploaded[0]?.name).toBe("shot.png");
    expect(uploaded[0]?.mimeType).toBe("image/png");
    expect(ctrl.attachments()[0]?.id).toBe("img-1");

    // Rejection opens fallback panel on image tab with unavailable message.
    nextPick = async () => {
      throw new Error("picker failed");
    };
    ctrl.pickImageFiles();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctrl.attachPanelOpen()).toBe(true);
    expect(ctrl.attachTab()).toBe("image");
    expect(ctrl.attachError()).toBe(PICKER_UNAVAILABLE_IMAGES_MESSAGE);
  });

  test("falls back to DOM input when Picker methods are unavailable, and shows error when both are absent", async () => {
    const envId = "env-att-fallback" as EnvironmentId;
    const threadId = `th-att-fallback-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key = composerContextKey(envId, threadId);
    const registry = createTestRegistry({ envId, threadId });

    let createdInput: WebFileInputLike | null = null;
    const domCtrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId,
      activeContextKey: () => key,
      currentComposerKey: () => key,
      error: signal<string | null>(null),
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
      picker: null,
      webHost: {
        document: {
          createElement: () => {
            const bytes = new TextEncoder().encode("dom");
            const input: WebFileInputLike = {
              type: "",
              accept: "",
              multiple: false,
              files: [
                {
                  name: "from-dom.txt",
                  type: "text/plain",
                  size: bytes.byteLength,
                  arrayBuffer: async () => bytes.slice().buffer,
                },
              ],
              click: () => {
                input.onchange?.({});
              },
            };
            createdInput = input;
            return input;
          },
        },
      },
    });

    domCtrl.pickFiles();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createdInput).not.toBeNull();
    expect(domCtrl.attachments()[0]?.name).toBe("from-dom.txt");

    const threadId2 = `th-att-nopicker-${Math.random().toString(36).slice(2)}` as ThreadId;
    const key2 = composerContextKey(envId, threadId2);
    const noneCtrl = createComposerAttachmentsController({
      registry,
      threadIdProp: () => threadId2,
      activeContextKey: () => key2,
      currentComposerKey: () => key2,
      error: signal<string | null>(null),
      queuedEntries: () => [],
      setSnapshotStashNotice: () => undefined,
      picker: {},
      webHost: {},
    });

    noneCtrl.pickFiles();
    expect(noneCtrl.attachPanelOpen()).toBe(true);
    expect(noneCtrl.attachTab()).toBe("file");
    expect(noneCtrl.attachError()).toBe(PICKER_UNAVAILABLE_FILES_MESSAGE);
  });
});
