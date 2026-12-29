import { expect, test } from "nsh/test";
import { signal } from "nsh";
import type { DiffViewRef } from "nsh/base";

import type {
  GitFilePatch,
  VcsDiffSnapshot,
} from "../contracts";
import type { OrchestrationCommandInput } from "../runtime";
import type { ChangesDiffFileEntry } from "./changesDiffModel";
import {
  buildDiffViewIndex,
  createChangesReviewController,
  resolvedAnnotationLocation,
  type ChangesReviewRegistry,
} from "./changesReviewController";
import {
  parseReviewPatchSections,
  resolveReviewAnnotations,
  type ReviewAnnotationContext,
} from "./reviewDiff";

const SAMPLE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " const d = 5;",
].join("\n");

function makeContext(overrides: Partial<ReviewAnnotationContext> = {}): ReviewAnnotationContext {
  return {
    key: '["review-v1","env-1","thread-1","/repo","working","feat/a",false]',
    environmentId: "env-1",
    threadId: "thread-1",
    scope: "working",
    label: "Uncommitted",
    targetRef: null,
    baseRef: null,
    repositoryKey: null,
    repositoryName: null,
    repositoryRelativePath: null,
    ...overrides,
  };
}

function setup(options: {
  onOpenFile?: (path: string, line?: number) => void;
  readFile?: ChangesReviewRegistry["readFile"];
  dispatchCommand?: (env: string, command: OrchestrationCommandInput) => Promise<void>;
  threadBusy?: boolean;
} = {}) {
  const dispatched: Array<{ env: string; command: OrchestrationCommandInput }> = [];
  const scrolled: Array<{ index: number; options?: { viewPosition?: number; animated?: boolean } }> = [];
  const diffLines = parseReviewPatchSections([{ patch: SAMPLE_PATCH, fallbackPath: "src/app.ts" }]);
  const entry: ChangesDiffFileEntry = {
    path: "src/app.ts",
    status: "modified",
    additions: 2,
    deletions: 1,
    binary: false,
    isTest: false,
    patch: SAMPLE_PATCH,
    repositoryKey: null,
    repositoryName: null,
    repositoryRelativePath: null,
  };

  const environmentId = signal<string | null>("env-1");
  const threadId = signal<string | null>("thread-1");
  const threadBusy = signal(options.threadBusy ?? false);
  const actionError = signal<string | null>(null);
  const activeReviewContext = signal<ReviewAnnotationContext | null>(makeContext());
  const diff = signal<GitFilePatch | VcsDiffSnapshot | null>(null);
  const diffLoadedKey = signal<string | null>("diff-1");
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);
  const diffIsCurrent = signal(true);
  const hasDiffSelection = signal(true);
  const expandedPaths = signal<ReadonlySet<string>>(new Set());
  const reviewListKey = signal("list-1");
  const entriesMap = new Map<string, ChangesDiffFileEntry>([[entry.path, entry]]);
  const refs = new Map<string, DiffViewRef>();
  let mounted = true;

  const controller = createChangesReviewController({
    registry: {
      readFile: options.readFile ?? (async () => ({
        path: "src/app.ts",
        exists: true,
        content: "const a = 1;\nconst b = 3;\nconst c = 4;\nconst d = 5;\n",
        truncated: false,
        binary: false,
        sizeBytes: 52,
        sha256: "deadbeef",
      })),
    },
    dispatchCommand: options.dispatchCommand ?? (async (env, command) => {
      dispatched.push({ env, command });
    }),
    environmentId,
    threadId,
    threadBusy,
    actionError,
    activeReviewContext,
    diff,
    diffLoadedKey,
    diffLoading,
    diffError,
    diffIsCurrent,
    hasDiffSelection,
    reviewDiffLines: () => diffLines,
    diffEntriesByPath: () => entriesMap,
    visibleEntries: () => [entry],
    expandedPaths,
    reviewListKey,
    isMounted: () => mounted,
    onOpenFile: options.onOpenFile,
    scrollToFileIndex: (index, opts) => scrolled.push({ index, options: opts }),
    getDiffViewRef: (path) => refs.get(path),
    getAllDiffViewRefs: () => refs.values(),
  });

  return {
    controller,
    diffLines,
    dispatched,
    scrolled,
    actionError,
    threadBusy,
    environmentId,
    threadId,
    unmount: () => {
      mounted = false;
      controller.dispose();
    },
  };
}

test("buildDiffViewIndex maps old, new, and context lines to DiffView coordinates", () => {
  const lines = parseReviewPatchSections([{ patch: SAMPLE_PATCH, fallbackPath: "src/app.ts" }]);
  const index = buildDiffViewIndex(lines);
  expect(index.oldByDiffLine.get(0)?.lineText).toBe("const a = 1;");
  expect(index.oldByDiffLine.get(1)?.lineText).toBe("const b = 2;");
  expect(index.newByDiffLine.get(1)?.lineText).toBe("const b = 3;");
  expect(index.newByDiffLine.get(2)?.lineText).toBe("const c = 4;");
  const added = lines.find((line) => line.lineText === "const b = 3;");
  expect(added?.annotationKey).not.toBeNull();
  expect(index.keyToDiffCoord.get(added!.annotationKey!)).toEqual({ side: "new", line: 1 });
});

test("inline comment composer adds anchored annotations and supports quotes and edits", () => {
  const ctx = setup();
  const addedLine = ctx.diffLines.find((line) => line.lineText === "const b = 3;")!;

  ctx.controller.openCommentComposer(addedLine);
  expect(ctx.controller.commentTarget()?.line.lineNumber).toBe(2);
  expect(ctx.controller.totalReviewCount()).toBe(0);

  ctx.controller.changeCommentDraft("Check this constant");
  ctx.controller.addAnnotation(false);
  expect(ctx.controller.annotations().length).toBe(1);
  expect(ctx.controller.commentTarget()).toBeNull();
  expect(ctx.controller.totalReviewCount()).toBe(1);
  expect(ctx.controller.hasReviewBar()).toBe(true);
  expect(ctx.controller.fileCommentCounts().get("src/app.ts")).toBe(1);

  const ann = ctx.controller.annotations()[0]!;
  const resolved = resolveReviewAnnotations([ann], ctx.diffLines)[0]!;
  expect(resolvedAnnotationLocation(resolved)).toBe("src/app.ts:2");

  ctx.controller.startEditAnnotation(ann.id, ann.comment);
  ctx.controller.editingCommentDraft.set("   ");
  ctx.controller.saveEditComment();
  expect(ctx.controller.editingCommentId()).toBe(ann.id);

  ctx.controller.editingCommentDraft.set("Updated note");
  ctx.controller.saveEditComment();
  expect(ctx.controller.annotations()[0]?.comment).toBe("Updated note");
  expect(ctx.controller.editingCommentId()).toBeNull();

  ctx.controller.openCommentComposer(addedLine);
  ctx.controller.addAnnotation(true);
  expect(ctx.controller.annotations().length).toBe(2);
  expect(ctx.controller.annotations()[1]?.comment).toBe("");

  ctx.controller.removeAnnotation(ann.id);
  expect(ctx.controller.annotations().length).toBe(1);
});

test("file comment composer validates input and computes diff line snippets", () => {
  const ctx = setup();
  ctx.controller.openFileCommentComposer("src/app.ts");
  expect(ctx.controller.reviewDrawerOpen()).toBe(true);
  expect(ctx.controller.fileCommentDraft()?.filePath).toBe("src/app.ts");

  ctx.controller.fileCommentDraft.update((cur) => cur && { ...cur, startLine: "0", body: "Bad line" });
  ctx.controller.submitFileComment();
  expect(ctx.controller.fileCommentError()).toBe("Enter valid positive line numbers.");

  ctx.controller.fileCommentDraft.update((cur) => cur && { ...cur, startLine: "2", endLine: "3", body: "   " });
  ctx.controller.submitFileComment();
  expect(ctx.controller.fileCommentError()).toBe("Enter a review comment.");

  ctx.controller.fileCommentDraft.update((cur) => cur && { ...cur, body: "Extract helper" });
  ctx.controller.submitFileComment();
  expect(ctx.controller.fileCommentDraft()).toBeNull();
  expect(ctx.controller.localComments().length).toBe(1);
  expect(ctx.controller.localComments()[0]?.lineSnippet).toContain("const b = 3;");
  expect(ctx.controller.fileCommentCounts().get("src/app.ts")).toBe(1);

  const localId = ctx.controller.localComments()[0]!.id;
  ctx.controller.startEditLocalComment(localId, "Extract helper");
  ctx.controller.editingCommentDraft.set("Inline helper");
  ctx.controller.saveEditComment();
  expect(ctx.controller.localComments()[0]?.body).toBe("Inline helper");

  ctx.controller.removeLocalComment(localId);
  expect(ctx.controller.localComments().length).toBe(0);
});

test("sendReview dispatches combined prompt and clears comments only on success", async () => {
  let shouldFail = true;
  const ctx = setup({
    threadBusy: true,
    dispatchCommand: async (env, command) => {
      ctx.dispatched.push({ env, command });
      if (shouldFail) throw new Error("server offline");
    },
  });

  const addedLine = ctx.diffLines.find((line) => line.lineText === "const b = 3;")!;
  ctx.controller.openCommentComposer(addedLine);
  ctx.controller.changeCommentDraft("Anchored note");
  ctx.controller.addAnnotation(false);

  ctx.controller.openFileCommentComposer("src/app.ts");
  ctx.controller.fileCommentDraft.update((cur) => cur && { ...cur, startLine: "2", endLine: "2", body: "Local note" });
  ctx.controller.submitFileComment();

  expect(ctx.controller.canSendReview()).toBe(true);
  await ctx.controller.sendReview();
  expect(ctx.actionError()).toBe("server offline");
  expect(ctx.controller.annotations().length).toBe(1);
  expect(ctx.controller.localComments().length).toBe(1);

  shouldFail = false;
  await ctx.controller.sendReview();
  expect(ctx.actionError()).toBeNull();
  expect(ctx.controller.annotations().length).toBe(0);
  expect(ctx.controller.localComments().length).toBe(0);
  const cmd = ctx.dispatched[1]!.command;
  expect(cmd.type).toBe("runSendMessage");
  if (cmd.type === "runSendMessage") {
    expect(cmd.queueIfRunning).toBe(true);
    expect(cmd.text).toContain("Anchored note");
    expect(cmd.text).toContain("Local note");
  }
});

test("openAnnotationSource reports missing handler and opens verified source lines", async () => {
  const withoutOpen = setup();
  const addedLine = withoutOpen.diffLines.find((line) => line.lineText === "const b = 3;")!;
  withoutOpen.controller.openCommentComposer(addedLine);
  withoutOpen.controller.changeCommentDraft("Note");
  withoutOpen.controller.addAnnotation(false);
  const annId = withoutOpen.controller.annotations()[0]!.id;
  withoutOpen.controller.openAnnotationSource(annId);
  await Promise.resolve();
  expect(withoutOpen.controller.reviewOpenNotice()).toBe("Opening workspace files is unavailable in this view.");

  const opened: Array<{ path: string; line?: number }> = [];
  const withOpen = setup({
    onOpenFile: (path, line) => opened.push({ path, line }),
  });
  withOpen.controller.openCommentComposer(addedLine);
  withOpen.controller.changeCommentDraft("Note");
  withOpen.controller.addAnnotation(false);
  const id2 = withOpen.controller.annotations()[0]!.id;
  withOpen.controller.openAnnotationSource(id2);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(opened).toEqual([{ path: "src/app.ts", line: 2 }]);
  expect(withOpen.controller.reviewOpenNotice()).toBeNull();
});
