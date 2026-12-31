import { expect, test } from "nsh/test";
import { signal } from "nsh";

import type { FileContent, FileWriteRequest, FileWriteResult } from "../contracts";
import {
  createFilesEditorController,
  editorPositionToOffset,
  formatFileQuoteSnippet,
  isValidSelectionPageBounds,
  offsetToEditorPosition,
  selectionSnapshotFromOffsets,
} from "./filesEditorController";

function fileContent(overrides: Partial<FileContent> = {}): FileContent {
  return {
    path: "src/app.ts",
    exists: true,
    content: "line 1\nline 2\nline 3",
    sha256: "sha-1",
    sizeBytes: 20,
    binary: false,
    truncated: false,
    ...overrides,
  };
}

function setup(overrides: { needsBoundProject?: boolean; pinned?: boolean } = {}) {
  const environmentId = signal<string | null>("env-1");
  const threadId = signal<string | null>("thread-1");
  const needsBoundProject = signal(overrides.needsBoundProject ?? false);
  const draftRevision = signal(0);
  let draft = "";
  let epoch = 1;
  const selectedTreeIds: string[] = [];
  const expandedAncestors: string[] = [];
  const readCalls: Array<{ path: string; signal: AbortSignal | undefined }> = [];
  const writeCalls: FileWriteRequest[] = [];
  let nextRead: (path: string, abortSignal?: AbortSignal) => Promise<FileContent> = async (path) =>
    fileContent({ path });
  let nextWrite: (request: FileWriteRequest) => Promise<FileWriteResult> = async (request) => ({
    path: request.path,
    sha256: "sha-2",
    conflict: false,
    missing: false,
  });

  const editor = createFilesEditorController({
    registry: {
      activeStore: () => null,
      getConnection: () =>
        overrides.pinned === true
          ? {
              saved: {
                host: "host.local",
                port: 443,
                useTls: true,
                serverPublicKey: "pinned-key",
              },
            }
          : null,
      fetchAttachmentBytes: async () => {
        throw new Error("unused");
      },
      fetchWorkspaceRawFileBytes: async () => ({
        contentType: "image/svg+xml",
        bytes: new Uint8Array([60, 115, 118, 103, 47, 62]),
      }),
      attachmentUrl: () => null,
      workspaceRawFileUrl: (_env, _tid, path) => `https://host.local/raw/${path}`,
      readFile: (_env, _tid, path, abortSignal) => {
        readCalls.push({ path, signal: abortSignal });
        return nextRead(path, abortSignal);
      },
      writeFile: (_env, _tid, request) => {
        writeCalls.push(request);
        return nextWrite(request);
      },
      getDraft: () => draft,
      setDraft: async (_env, _tid, next) => {
        draft = next;
        draftRevision.update((r) => r + 1);
      },
      draftRevision,
    },
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext: (env, tid, e) =>
      e === epoch && environmentId() === env && threadId() === tid,
    getContextEpoch: () => epoch,
    onSelectTreeId: (path) => selectedTreeIds.push(path),
    onExpandAncestors: (path) => expandedAncestors.push(path),
    knownFileSizeBytes: (path) => (path.endsWith(".png") ? 2048 : 0),
  });

  editor.beginContext("env-1", "thread-1");

  return {
    editor,
    environmentId,
    threadId,
    needsBoundProject,
    selectedTreeIds,
    expandedAncestors,
    readCalls,
    writeCalls,
    setNextRead: (fn: typeof nextRead) => {
      nextRead = fn;
    },
    setNextWrite: (fn: typeof nextWrite) => {
      nextWrite = fn;
    },
    getDraft: () => draft,
    bumpEpoch: () => {
      epoch += 1;
    },
  };
}

test("editor position helpers round-trip offsets and clamp out-of-range inputs", () => {
  const text = "alpha\nbeta\ngamma";
  expect(offsetToEditorPosition(text, 0)).toEqual({ line: 0, column: 0 });
  expect(offsetToEditorPosition(text, 7)).toEqual({ line: 1, column: 1 });
  expect(offsetToEditorPosition(text, 999)).toEqual({ line: 2, column: 5 });
  expect(editorPositionToOffset(text, { line: 1, column: 1 })).toBe(7);
  expect(editorPositionToOffset(text, { line: 1, column: 99 })).toBe(10);
  expect(editorPositionToOffset(text, { line: 99, column: 0 })).toBe(text.length);
});

test("formatFileQuoteSnippet escalates backtick fences and handles optional notes", () => {
  expect(formatFileQuoteSnippet("a.ts", 3, 3, "const x = 1;", "")).toBe(
    "> `a.ts:L3`\n```\nconst x = 1;\n```",
  );
  expect(formatFileQuoteSnippet("a.ts", 3, 5, "```ts\ncode\n```", "check this")).toBe(
    "> `a.ts:L3-L5`\n````\n```ts\ncode\n```\n````\ncheck this",
  );
});

test("selectionSnapshotFromOffsets and isValidSelectionPageBounds validate inputs", () => {
  expect(selectionSnapshotFromOffsets("hello\nworld", 0, 5)).toEqual({
    text: "hello",
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 5,
  });
  expect(selectionSnapshotFromOffsets("   ", 0, 3)).toBeNull();
  expect(isValidSelectionPageBounds({ origin: { x: 0, y: 0 }, size: { width: 10, height: 0 } })).toBe(true);
  expect(isValidSelectionPageBounds({ origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } })).toBe(false);
});

test("openFile skips readFile for binary images and keeps SVG readable with inline preview", async () => {
  const { editor, readCalls, setNextRead } = setup();

  await editor.openFile("assets/logo.png");
  expect(readCalls).toHaveLength(0);
  expect(editor.openedFile()?.binary).toBe(true);
  expect(editor.openedFile()?.sizeBytes).toBe(2048);
  expect(editor.isPureBinaryPreview()).toBe(true);

  setNextRead(async (path) => fileContent({ path, content: "<svg viewBox='0 0 1 1'/>" }));
  await editor.openFile("assets/icon.svg");
  expect(readCalls).toHaveLength(1);
  expect(editor.currentPreviewResolution()?.category).toBe("svg");
  expect(editor.activePreviewMode()).toBe("preview");
  expect(editor.isPureBinaryPreview()).toBe(false);

  editor.handlePreviewModeChange("source");
  expect(editor.activePreviewMode()).toBe("source");
  editor.handlePreviewModeChange("table");
  expect(editor.activePreviewMode()).toBe("source");
});

test("edit, save, conflict and discard flow preserves revisions and draft", async () => {
  const { editor, writeCalls, setNextWrite } = setup();
  await editor.openFile("src/app.ts");
  expect(editor.draftDirty()).toBe(false);

  editor.handleEditorChange("line 1\nedited");
  expect(editor.draftDirty()).toBe(true);
  expect(editor.canSave()).toBe(true);

  setNextWrite(async (req) => ({
    path: req.path,
    sha256: "sha-disk",
    conflict: true,
    missing: false,
    diskContent: "line 1\ndisk change",
  }));
  await editor.save();
  expect(writeCalls[0]).toEqual({
    path: "src/app.ts",
    content: "line 1\nedited",
    ifRevisions: ["sha-1"],
  });
  expect(editor.conflict()?.conflict).toBe(true);
  expect(editor.conflictDiff()).not.toBeNull();

  editor.requestConflictDiscard();
  expect(editor.conflictDiscardConfirm()).toBe(true);
  editor.cancelConflictDiscard();
  expect(editor.conflictDiscardConfirm()).toBe(false);

  setNextWrite(async (req) => ({
    path: req.path,
    sha256: "sha-overwritten",
    conflict: false,
    missing: false,
  }));
  await editor.save("overwrite");
  expect(writeCalls[1]?.ifRevisions).toEqual(["sha-disk"]);
  expect(editor.conflict()).toBeNull();
  expect(editor.draftDirty()).toBe(false);
  expect(editor.openedFile()?.sha256).toBe("sha-overwritten");
});

test("insertQuoteRange clamps reversed bounds and writes snippet to composer draft", async () => {
  const { editor, getDraft } = setup();
  await editor.openFile("src/app.ts");
  editor.quoteStartLine.set("3");
  editor.quoteEndLine.set("1");
  editor.quoteNote.set("Look here");

  editor.insertQuoteRange();
  await Promise.resolve();
  await Promise.resolve();

  expect(getDraft()).toContain("> `src/app.ts:L1-L3`");
  expect(getDraft()).toContain("line 1\nline 2\nline 3");
  expect(getDraft()).toContain("Look here");
});

test("handleMarkdownFileLink rejects unsafe URLs and resolves relative file links with line numbers", async () => {
  const { editor, readCalls, expandedAncestors } = setup();
  await editor.openFile("docs/guide.md");
  readCalls.length = 0;

  editor.handleMarkdownFileLink("javascript:alert(1)");
  expect(readCalls).toHaveLength(0);

  editor.handleMarkdownFileLink("../src/app.ts#L2");
  await Promise.resolve();
  expect(expandedAncestors).toContain("src/app.ts");
  expect(readCalls[0]?.path).toBe("src/app.ts");
});

import { filesContextStorageKey } from "./filesSelection";

test("filesContextStorageKey preserves 2-part keys for ordinary threads and scopes Topic Leads by projectId", () => {
  const keyA = filesContextStorageKey("env-1", "th-lead", "proj-a");
  const keyB = filesContextStorageKey("env-1", "th-lead", "proj-b");
  const keyNull = filesContextStorageKey("env-1", "th-lead", null);
  const keyLegacy = filesContextStorageKey("env-1", "th-lead");
  expect(keyNull).toBe(keyLegacy);
  expect(keyNull).toBe('cgear.files.session.["env-1","th-lead"]');
  expect(keyA).not.toBe(keyB);
  expect(keyA).not.toBe(keyLegacy);
  expect(keyB).not.toBe(keyLegacy);
});

test("needsBoundProject suppresses openFile and forgetEnvironment resets only matching environment", async () => {
  const topic = setup({ needsBoundProject: true });
  await topic.editor.openFile("src/app.ts");
  expect(topic.readCalls).toHaveLength(0);

  const normal = setup();
  await normal.editor.openFile("src/app.ts");
  expect(normal.editor.openedFile()?.path).toBe("src/app.ts");

  normal.editor.forgetEnvironment("other-env");
  expect(normal.editor.openedFile()?.path).toBe("src/app.ts");

  normal.editor.forgetEnvironment("env-1");
  expect(normal.editor.openedFile()).toBeNull();
});

test("closeFile closes clean and error states immediately and guards unsaved drafts", async () => {
  const { editor, writeCalls, setNextRead, setNextWrite } = setup();

  await editor.openFile("src/app.ts");
  expect(editor.hasEditorPane()).toBe(true);
  editor.closeFile();
  expect(editor.hasEditorPane()).toBe(false);
  expect(editor.openedFile()).toBeNull();
  expect(editor.closeConfirmOpen()).toBe(false);

  setNextRead(async () => {
    throw new Error("missing");
  });
  await editor.openFile("src/missing.ts");
  expect(editor.fileError()).not.toBeNull();
  expect(editor.hasEditorPane()).toBe(true);
  editor.closeFile();
  expect(editor.hasEditorPane()).toBe(false);
  expect(editor.fileError()).toBeNull();

  setNextRead(async (path) => fileContent({ path }));
  await editor.openFile("src/app.ts");
  editor.handleEditorChange("line 1\nmodified");
  expect(editor.draftDirty()).toBe(true);

  editor.floatingSelection.set({
    path: "src/app.ts",
    text: "line 1",
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 6,
    pageBounds: { origin: { x: 10, y: 10 }, size: { width: 40, height: 16 } },
  });
  editor.closeFile();
  expect(editor.floatingSelection()).toBeNull();
  expect(editor.closeConfirmOpen()).toBe(false);
  expect(editor.hasEditorPane()).toBe(true);

  editor.closeFile();
  expect(editor.closeConfirmOpen()).toBe(true);
  expect(editor.hasEditorPane()).toBe(true);

  editor.closeFile();
  expect(editor.closeConfirmOpen()).toBe(false);
  expect(editor.hasEditorPane()).toBe(true);

  editor.closeFile();
  expect(editor.closeConfirmOpen()).toBe(true);
  await editor.saveAndClose();
  expect(writeCalls).toHaveLength(1);
  expect(editor.hasEditorPane()).toBe(false);
  expect(editor.closeConfirmOpen()).toBe(false);

  await editor.openFile("src/app.ts");
  editor.handleEditorChange("line 1\nconflict");
  setNextWrite(async (req) => ({
    path: req.path,
    sha256: "sha-disk",
    conflict: true,
    missing: false,
    diskContent: "line 1\ndisk",
  }));
  editor.closeFile();
  expect(editor.closeConfirmOpen()).toBe(true);
  await editor.saveAndClose();
  expect(editor.hasEditorPane()).toBe(true);
  expect(editor.closeConfirmOpen()).toBe(false);
  expect(editor.conflict()?.conflict).toBe(true);

  editor.requestConflictDiscard();
  expect(editor.conflictDiscardConfirm()).toBe(true);
  editor.closeFile();
  expect(editor.conflictDiscardConfirm()).toBe(false);
  expect(editor.hasEditorPane()).toBe(true);

  editor.discardDraftAndClose();
  expect(editor.hasEditorPane()).toBe(false);
  expect(editor.draftDirty()).toBe(false);
  expect(editor.conflict()).toBeNull();

  await editor.openFile("src/app.ts");
  editor.handleEditorChange("line 1\nsaving");
  let resolveWrite!: (result: FileWriteResult) => void;
  setNextWrite(
    () =>
      new Promise<FileWriteResult>((resolve) => {
        resolveWrite = resolve;
      }),
  );
  editor.closeFile();
  expect(editor.closeConfirmOpen()).toBe(true);
  const savePromise = editor.saveAndClose();
  expect(editor.saving()).toBe(true);
  editor.closeFile();
  editor.cancelClose();
  editor.discardDraftAndClose();
  expect(editor.hasEditorPane()).toBe(true);
  expect(editor.closeConfirmOpen()).toBe(true);
  resolveWrite({
    path: "src/app.ts",
    sha256: "sha-saved",
    conflict: false,
    missing: false,
  });
  await savePromise;
  expect(editor.saving()).toBe(false);
  expect(editor.hasEditorPane()).toBe(false);
  expect(editor.closeConfirmOpen()).toBe(false);
});

test("image viewport supports wheel zoom, pinch zoom, pan clamping, reset, and file-switch reset", async () => {
  const { editor } = setup();
  const mods = {
    shift: false,
    control: false,
    alt: false,
    meta: false,
    platform: false,
    altGraph: false,
  };

  await editor.openFile("assets/logo.png");
  editor.imageViewportSize.set({ width: 648, height: 488 });
  editor.imageNaturalSize.set({ width: 600, height: 400 });

  expect(editor.imageZoom()).toBe(1);
  expect(editor.imagePanX()).toBe(0);
  expect(editor.imagePanY()).toBe(0);
  expect(editor.imageZoomLabel()).toBe("100%");
  expect(editor.imageCanResetViewport()).toBe(false);
  expect(editor.imageFittedSize()).toEqual({ width: 600, height: 400 });

  // Panning at 100% inside viewport margins enables reset even while zoom is 1.
  editor.setImagePan(100, -100);
  expect(editor.imagePanX()).toBe(24);
  expect(editor.imagePanY()).toBe(-44);
  expect(editor.imageCanResetViewport()).toBe(true);

  editor.resetImageViewport();
  expect(editor.imagePanX()).toBe(0);
  expect(editor.imagePanY()).toBe(0);
  expect(editor.imageCanResetViewport()).toBe(false);

  // Wheel zoom in anchored right of center shifts pan left.
  editor.applyImageWheelZoom({
    position: { x: 524, y: 244 },
    pagePosition: { x: 524, y: 244 },
    delta: { x: 0, y: -120 },
    deltaMode: "points",
    modifiers: mods,
  });
  expect(editor.imageZoom()).toBeGreaterThan(1.3);
  expect(editor.imagePanX()).toBeLessThan(0);
  expect(editor.imageCanResetViewport()).toBe(true);

  // Pinch zoom ignores phase="end" and scales on phase="move".
  const beforePinch = editor.imageZoom();
  editor.applyImagePinchZoom({
    position: { x: 324, y: 244 },
    pagePosition: { x: 324, y: 244 },
    delta: 0.2,
    phase: "end",
    modifiers: mods,
  });
  expect(editor.imageZoom()).toBe(beforePinch);

  editor.applyImagePinchZoom({
    position: { x: 324, y: 244 },
    pagePosition: { x: 324, y: 244 },
    delta: 0.2,
    phase: "move",
    modifiers: mods,
  });
  expect(editor.imageZoom()).toBeCloseTo(beforePinch * 1.2, 5);

  // Button zoom out below 100% works down to 25% and updates percentage label.
  editor.resetImageViewport();
  editor.applyImageZoom("out");
  expect(editor.imageZoom()).toBe(0.67);
  expect(editor.imageZoomLabel()).toBe("67%");
  expect(editor.imageCanResetViewport()).toBe(true);

  // Switching files resets zoom and pan back to defaults.
  editor.setImagePan(80, 40);
  await editor.openFile("assets/other.png");
  expect(editor.imageZoom()).toBe(1);
  expect(editor.imagePanX()).toBe(0);
  expect(editor.imagePanY()).toBe(0);
  expect(editor.imageDragging()).toBe(false);
  expect(editor.imageCanResetViewport()).toBe(false);
});
