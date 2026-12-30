import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { ChatAttachment, EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  createComposerAttachmentsController,
  hasImagePreview,
  parseImageAttachmentInput,
  toAttachmentState,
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
});
