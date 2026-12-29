// Review annotations, inline composer drafts, local diff comments, source-jump
// verification, and review sending controller for ChangesTab.
//
// ChangesTab creates one controller for its lifetime and binds its effects after
// the thread-switch reset effect so hydration, draft restoration, and Escape
// handling run in the same order.

import { batch, cleanup, computed, effect, keymap, signal, untracked, type Accessor, type PressEvent, type Signal } from "nsh";
import type { DiffLine, DiffLineRange, DiffSide, DiffViewRef } from "nsh/base";
import { toast } from "nsh-shadcn";

import type { GitFilePatch, VcsDiffSnapshot } from "../contracts";
import type { ClientRegistry, OrchestrationCommandInput } from "../runtime";
import type { ChangesDiffFileEntry } from "./changesDiffModel";
import {
  addLocalDiffComment,
  clearLocalDiffComments,
  clearStoredLocalDiffComments,
  countLocalDiffCommentsByFile,
  extractDiffLineSnippet,
  firstPatchLineRange,
  formatLocalDiffReviewPrompt,
  loadLocalDiffComments,
  parseLineRangeInput,
  removeLocalDiffComment,
  saveLocalDiffComments,
  updateLocalDiffComment,
  type LocalDiffComment,
  type LocalDiffCommentSide,
} from "./localDiffComments";
import { describeError } from "./logic";
import {
  createReviewAnnotation,
  resolveReviewAnnotations,
  reviewLocationLabel,
  reviewSourceJumpForResolved,
  reviewSourceJumpForTarget,
  reviewSourceJumpReasonMessage,
  reviewSourceSnapshotsFromResolved,
  reviewSourceSnapshotsFromTarget,
  selectReviewLineRange,
  verifyReviewSourceContent,
  type ResolvedReviewAnnotation,
  type ReviewAnnotation,
  type ReviewAnnotationContext,
  type ReviewDiffLine,
  type ReviewSourceJump,
  type ReviewSourceSnapshot,
} from "./reviewDiff";
import {
  hydrateReviewSession,
  listReviewSessionAnnotations,
  loadReviewSessionDraft,
  removeReviewSessionAnnotations,
  removeReviewSessionDraft,
  reviewWriteStatus,
  saveReviewSessionAnnotation,
  saveReviewSessionDraft,
  subscribeReviewSessionAnnotations,
  type ReviewSessionDraft,
} from "./reviewSession";

export const DRAFT_ANNOTATION_ID = "__cgear_review_draft__";

export interface DiffViewIndex {
  readonly oldByDiffLine: ReadonlyMap<number, ReviewDiffLine>;
  readonly newByDiffLine: ReadonlyMap<number, ReviewDiffLine>;
  readonly keyToDiffCoord: ReadonlyMap<string, { readonly side: DiffSide; readonly line: number }>;
}

export function buildDiffViewIndex(lines: readonly ReviewDiffLine[]): DiffViewIndex {
  const oldByDiffLine = new Map<number, ReviewDiffLine>();
  const newByDiffLine = new Map<number, ReviewDiffLine>();
  const keyToDiffCoord = new Map<string, { readonly side: DiffSide; readonly line: number }>();
  let oldIdx = 0;
  let newIdx = 0;
  for (const line of lines) {
    if (line.kind === "del" && line.oldLineNumber !== null) {
      oldByDiffLine.set(oldIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "old", line: oldIdx });
      }
      oldIdx += 1;
    } else if (line.kind === "add" && line.newLineNumber !== null) {
      newByDiffLine.set(newIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "new", line: newIdx });
      }
      newIdx += 1;
    } else if (
      line.kind === "context" &&
      line.oldLineNumber !== null &&
      line.newLineNumber !== null
    ) {
      oldByDiffLine.set(oldIdx, line);
      newByDiffLine.set(newIdx, line);
      if (line.annotationKey !== null) {
        keyToDiffCoord.set(line.annotationKey, { side: "new", line: newIdx });
      }
      oldIdx += 1;
      newIdx += 1;
    }
  }
  return { oldByDiffLine, newByDiffLine, keyToDiffCoord };
}

export interface ScopedDiffLineRange {
  readonly filePath: string;
  readonly range: DiffLineRange;
}

export interface ReviewCommentTarget {
  readonly line: ReviewDiffLine;
  readonly lines: readonly ReviewDiffLine[];
  readonly contextKey: string;
}

export interface FileCommentDraft {
  readonly filePath: string;
  readonly side: LocalDiffCommentSide;
  readonly startLine: string;
  readonly endLine: string;
  readonly body: string;
}

export function resolvedAnnotationLocation(entry: ResolvedReviewAnnotation): string {
  return reviewLocationLabel({
    filePath: entry.annotation.filePath,
    lineNumber: entry.startLineNumber,
    endLineNumber: entry.lineNumber,
    repositoryName: entry.annotation.repositoryName,
    repositoryRelativePath: entry.annotation.repositoryRelativePath,
  });
}

export type ChangesReviewRegistry = Pick<ClientRegistry, "readFile">;

export interface ChangesReviewControllerOptions {
  registry: ChangesReviewRegistry;
  dispatchCommand: (environmentId: string, command: OrchestrationCommandInput) => Promise<void>;
  environmentId: Accessor<string | null>;
  threadId: Accessor<string | null>;
  threadBusy: Accessor<boolean>;
  actionError: Signal<string | null>;
  activeReviewContext: Accessor<ReviewAnnotationContext | null>;
  diff: Accessor<GitFilePatch | VcsDiffSnapshot | null>;
  diffLoadedKey: Accessor<string | null>;
  diffLoading: Accessor<boolean>;
  diffError: Accessor<string | null>;
  diffIsCurrent: Accessor<boolean>;
  hasDiffSelection: Accessor<boolean>;
  reviewDiffLines: Accessor<readonly ReviewDiffLine[]>;
  diffEntriesByPath: Accessor<ReadonlyMap<string, ChangesDiffFileEntry>>;
  visibleEntries: Accessor<readonly ChangesDiffFileEntry[]>;
  expandedPaths: Signal<ReadonlySet<string>>;
  reviewListKey: Accessor<string>;
  isMounted: () => boolean;
  onOpenFile?: (path: string, line?: number) => void;
  scrollToFileIndex: (index: number, options?: { viewPosition?: number; animated?: boolean }) => void;
  getDiffViewRef: (filePath: string) => DiffViewRef | undefined;
  getAllDiffViewRefs: () => Iterable<DiffViewRef>;
}

export function createChangesReviewController(options: ChangesReviewControllerOptions) {
  const {
    registry,
    dispatchCommand,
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
    reviewDiffLines,
    diffEntriesByPath,
    visibleEntries,
    expandedPaths,
    reviewListKey,
    isMounted,
    onOpenFile,
    scrollToFileIndex,
    getDiffViewRef,
    getAllDiffViewRefs,
  } = options;

  const reviewDrawerOpen = signal(false);
  const annotations = signal<ReviewAnnotation[]>([]);
  const localComments = signal<LocalDiffComment[]>([]);
  const fileCommentDraft = signal<FileCommentDraft | null>(null);
  const fileCommentError = signal<string | null>(null);
  const editingCommentId = signal<string | null>(null);
  const editingCommentKind = signal<"annotation" | "local" | null>(null);
  const editingCommentDraft = signal("");
  const reviewHydratedKey = signal<string | null>(null);
  const commentTarget = signal<ReviewCommentTarget | null>(null);
  const commentDraft = signal("");
  const composerAutoFocus = signal(true);
  const composerFocusRequest = signal(0);
  const detachedDraft = signal<ReviewSessionDraft | null>(null);
  const reviewOpenNotice = signal<string | null>(null);
  const localReviewWrite = computed(() => reviewWriteStatus(environmentId()));
  const reviewBusy = signal(false);
  const selectedDiffRange = signal<ScopedDiffLineRange | null>(null);

  let reviewGeneration = 0;
  let reviewHydrationGeneration = 0;
  let sourceOpenGeneration = 0;
  let activeSourceOpenController: AbortController | null = null;
  let commentOriginKey: string | null = null;
  let rangeAnchorLine: ReviewDiffLine | null = null;
  let rangeAnchorContextKey: string | null = null;
  let rangeEndpointLine: ReviewDiffLine | null = null;
  let rangeEndpointContextKey: string | null = null;
  let pendingLineFocusKey: string | null = null;
  let reviewContextInitialized = false;
  let lastReviewContextKey: string | null = null;
  let activeDraftAnchor: ReviewAnnotation | null = null;
  let lastDraftRestoreState: {
    readonly scopeKey: string;
    readonly diff: GitFilePatch | VcsDiffSnapshot | null;
    readonly loadedKey: string | null;
    readonly loading: boolean;
    readonly error: string | null;
    readonly current: boolean;
    readonly hasSelection: boolean;
  } | null = null;

  const activeReviewAnnotations = computed(() => {
    const context = activeReviewContext();
    if (context === null) return [];
    const selectedRepository = context.repositoryKey;
    return annotations().filter((annotation) => {
      if (
        annotation.contextKey !== context.key ||
        annotation.context.environmentId !== context.environmentId ||
        annotation.context.threadId !== context.threadId
      ) {
        return false;
      }
      if (selectedRepository !== null && annotation.repositoryKey !== selectedRepository) {
        return false;
      }
      return true;
    });
  });

  const resolvedActiveAnnotations = computed(() => {
    const active = activeReviewAnnotations();
    if (active.length === 0) return [];
    return resolveReviewAnnotations(active, reviewDiffLines());
  });

  const resolvedAnnotationById = computed(() => {
    const map = new Map<string, ResolvedReviewAnnotation>();
    for (const entry of resolvedActiveAnnotations()) {
      map.set(entry.annotation.id, entry);
    }
    return map;
  });

  const totalReviewCount = computed(
    () => activeReviewAnnotations().length + localComments().length,
  );

  const fileCommentCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const annotation of activeReviewAnnotations()) {
      counts.set(
        annotation.filePath,
        (counts.get(annotation.filePath) ?? 0) + 1,
      );
    }
    for (const [filePath, count] of countLocalDiffCommentsByFile(localComments())) {
      counts.set(filePath, (counts.get(filePath) ?? 0) + count);
    }
    return counts;
  });

  const fileCommentPreviewSnippet = computed(() => {
    const draft = fileCommentDraft();
    if (draft === null) return "";
    const parsedRange = parseLineRangeInput(draft.startLine, draft.endLine);
    if (parsedRange === null) return "";
    const entry = diffEntriesByPath().get(draft.filePath);
    if (!entry || entry.binary || entry.patch.trim() === "") return "";
    return extractDiffLineSnippet(
      entry.patch,
      draft.side,
      parsedRange.startLine,
      parsedRange.endLine,
    );
  });

  const canSendReview = computed(() => {
    const hasAnchored = activeReviewAnnotations().length > 0;
    const hasLocal = localComments().length > 0;
    if (!hasAnchored && !hasLocal) return false;
    if (environmentId() === null || threadId() === null || reviewBusy()) return false;
    if (diffLoading() || diffError() !== null) return false;
    if (hasAnchored && !diffIsCurrent()) return false;
    return true;
  });

  const detachedDraftLocation = computed(() => {
    const draft = detachedDraft();
    if (draft === null) return "";
    const anchor = draft.anchor;
    return reviewLocationLabel({
      filePath: anchor.filePath,
      lineNumber: anchor.lines[0]?.lineNumber ?? anchor.lineNumber,
      endLineNumber: anchor.lineNumber,
      repositoryName: anchor.repositoryName,
      repositoryRelativePath: anchor.repositoryRelativePath,
    });
  });

  const hasReviewBar = computed(
    () =>
      totalReviewCount() > 0 ||
      fileCommentDraft() !== null ||
      detachedDraft() !== null ||
      reviewOpenNotice() !== null ||
      localReviewWrite() === "failed" ||
      localReviewWrite() === "saving",
  );

  const revealDraft = () => {
    const target = commentTarget();
    if (!target || !target.line.filePath || target.line.lineNumber === null) return;
    const key = target.line.annotationKey;
    const side: DiffSide = target.line.side ?? "new";
    const lineZero = Math.max(0, target.line.lineNumber - 1);
    const filePath = target.line.filePath;
    const context = reviewListKey();
    const index = visibleEntries().findIndex((entry) => entry.path === filePath);
    if (index !== -1) {
      if (!untracked(() => expandedPaths()).has(filePath)) {
        const next = new Set(untracked(() => expandedPaths()));
        next.add(filePath);
        expandedPaths.set(next);
      }
      scrollToFileIndex(index, { viewPosition: 0, animated: false });
    }
    queueMicrotask(() => {
      if (
        !isMounted() ||
        context !== reviewListKey() ||
        commentTarget()?.line.annotationKey !== key
      ) {
        return;
      }
      getDiffViewRef(filePath)?.revealLine(side, lineZero, {
        vertical: "center",
        animated: false,
      });
    });
  };

  const resetCommentTarget = () => {
    commentTarget.set(null);
    commentDraft.set("");
    selectedDiffRange.set(null);
    for (const ref of getAllDiffViewRefs()) {
      ref.setSelectedLines(null);
    }
    commentOriginKey = null;
    rangeAnchorLine = null;
    rangeAnchorContextKey = null;
    rangeEndpointLine = null;
    rangeEndpointContextKey = null;
    pendingLineFocusKey = null;
    activeDraftAnchor = null;
  };

  const abortSourceOpen = () => {
    sourceOpenGeneration += 1;
    if (activeSourceOpenController !== null) {
      activeSourceOpenController.abort();
      activeSourceOpenController = null;
    }
    reviewOpenNotice.set(null);
  };

  const draftScopeKeyFor = (context: ReviewAnnotationContext) => ({
    environmentId: context.environmentId,
    threadId: context.threadId,
    contextKey: context.key,
    repositoryScopeKey: context.repositoryKey,
  });

  const createDraftAnchor = (
    context: ReviewAnnotationContext,
    target: ReviewCommentTarget,
  ): ReviewAnnotation | null =>
    createReviewAnnotation({
      id: "review-draft",
      context,
      line: target.line,
      selection: target.lines,
      comment: "",
      allowEmptyComment: true,
    });

  const persistOpenDraft = (
    context: ReviewAnnotationContext,
    target: ReviewCommentTarget,
    text: string,
  ) => {
    if (activeDraftAnchor === null) {
      activeDraftAnchor = createDraftAnchor(context, target);
    }
    if (activeDraftAnchor === null) return;
    saveReviewSessionDraft({
      ...draftScopeKeyFor(context),
      anchor: activeDraftAnchor,
      text,
    });
  };

  const persistCurrentDraftText = (text: string) => {
    const context = activeReviewContext();
    const target = commentTarget();
    if (context === null || target === null || target.contextKey !== context.key) {
      return;
    }
    persistOpenDraft(context, target, text);
  };

  const changeCommentDraft = (value: string) => {
    commentDraft.set(value);
    persistCurrentDraftText(value);
  };

  const discardCommentDraft = () => {
    const context = activeReviewContext();
    if (context !== null) {
      removeReviewSessionDraft(draftScopeKeyFor(context));
    }
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const copyReviewLine = (line: ReviewDiffLine): ReviewDiffLine => ({
    ...line,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  });

  const focusComposerInput = () => {
    composerFocusRequest.update((value) => value + 1);
  };

  const resolveReviewLineFromDiff = (
    index: DiffViewIndex,
    side: DiffSide,
    diffLineIndex: number,
  ): ReviewDiffLine | null => {
    const map = side === "old" ? index.oldByDiffLine : index.newByDiffLine;
    return map.get(diffLineIndex) ?? null;
  };

  const openComposerFromRange = (index: DiffViewIndex, range: DiffLineRange) => {
    const context = activeReviewContext();
    if (context === null) return;
    const startLine = resolveReviewLineFromDiff(index, range.side, range.start);
    const endLine = resolveReviewLineFromDiff(index, range.side, range.end);
    if (startLine === null || endLine === null) {
      const fallback = endLine ?? startLine;
      if (fallback !== null) openCommentComposer(fallback);
      return;
    }
    const selection = selectReviewLineRange(reviewDiffLines(), startLine, endLine);
    if (selection === null || selection.length === 0) {
      openCommentComposer(endLine);
      return;
    }
    const targetLine = selection[selection.length - 1]!;
    const current = commentTarget();
    const hadOpenTarget = current !== null && current.contextKey === context.key;
    rangeAnchorLine = copyReviewLine(selection[0]!);
    rangeAnchorContextKey = context.key;
    rangeEndpointLine = copyReviewLine(targetLine);
    rangeEndpointContextKey = context.key;
    commentOriginKey = targetLine.annotationKey;
    const nextTarget: ReviewCommentTarget = {
      contextKey: context.key,
      line: copyReviewLine(targetLine),
      lines: selection.map(copyReviewLine),
    };
    commentTarget.set(nextTarget);
    const text = hadOpenTarget ? commentDraft() : "";
    if (!hadOpenTarget) commentDraft.set("");
    activeDraftAnchor = createDraftAnchor(context, nextTarget);
    persistOpenDraft(context, nextTarget, text);
    detachedDraft.set(null);
    composerAutoFocus.set(true);
    focusComposerInput();
  };

  const openComposerFromDiffLine = (
    filePath: string,
    index: DiffViewIndex,
    diffLine: DiffLine,
  ) => {
    const scoped = selectedDiffRange();
    const range = scoped?.filePath === filePath ? scoped.range : null;
    if (
      range !== null &&
      range.side === diffLine.side &&
      range.start !== range.end &&
      diffLine.line >= range.start &&
      diffLine.line <= range.end
    ) {
      openComposerFromRange(index, range);
      return;
    }
    const resolved = resolveReviewLineFromDiff(index, diffLine.side, diffLine.line);
    if (resolved !== null) {
      openCommentComposer(resolved);
    }
  };

  const handleFileLineSelectionChange = (filePath: string, range: DiffLineRange | null) => {
    if (range === null) {
      if (selectedDiffRange()?.filePath === filePath) {
        selectedDiffRange.set(null);
      }
      return;
    }
    selectedDiffRange.set({ filePath, range });
  };

  const openReviewSourceTarget = async (
    plan: ReviewSourceJump,
    snapshots: readonly ReviewSourceSnapshot[],
    contextKey: string,
  ) => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    if (env === null || tid === null || context === null || context.key !== contextKey) {
      return;
    }
    if (plan.target === null) {
      abortSourceOpen();
      reviewOpenNotice.set(reviewSourceJumpReasonMessage(plan.reason));
      return;
    }
    if (onOpenFile === undefined) {
      abortSourceOpen();
      reviewOpenNotice.set("Opening workspace files is unavailable in this view.");
      return;
    }
    abortSourceOpen();
    const target = plan.target;
    const loadedKey = diffLoadedKey();
    const mine = ++sourceOpenGeneration;
    const controller = new AbortController();
    activeSourceOpenController = controller;
    try {
      const file = await registry.readFile(
        env,
        tid,
        target.path,
        controller.signal,
      );
      if (
        !isMounted() ||
        mine !== sourceOpenGeneration ||
        controller.signal.aborted ||
        environmentId() !== env ||
        threadId() !== tid ||
        activeReviewContext()?.key !== contextKey ||
        diffLoadedKey() !== loadedKey
      ) {
        return;
      }
      const drift = verifyReviewSourceContent({ target, snapshots, file });
      if (drift !== null) {
        reviewOpenNotice.set(reviewSourceJumpReasonMessage(drift, target));
        return;
      }
      onOpenFile(target.path, target.startLine);
    } catch {
      if (
        !isMounted() ||
        mine !== sourceOpenGeneration ||
        controller.signal.aborted ||
        environmentId() !== env ||
        threadId() !== tid ||
        activeReviewContext()?.key !== contextKey
      ) {
        return;
      }
      reviewOpenNotice.set(
        `Could not verify ${target.path}; the line was not opened.`,
      );
    } finally {
      if (activeSourceOpenController === controller) {
        activeSourceOpenController = null;
      }
    }
  };

  const openAnnotationSource = (annotationId: string) => {
    const context = activeReviewContext();
    if (context === null) return;
    const entry = resolvedActiveAnnotations().find(
      (candidate) => candidate.annotation.id === annotationId,
    );
    if (entry === undefined) return;
    void openReviewSourceTarget(
      reviewSourceJumpForResolved(context.scope, entry),
      reviewSourceSnapshotsFromResolved(entry),
      context.key,
    );
  };

  const openComposerSource = () => {
    const context = activeReviewContext();
    const target = commentTarget();
    if (
      context === null ||
      target === null ||
      target.contextKey !== context.key
    ) {
      return;
    }
    void openReviewSourceTarget(
      reviewSourceJumpForTarget(context.scope, target),
      reviewSourceSnapshotsFromTarget(target),
      context.key,
    );
  };

  const openCommentComposer = (line: ReviewDiffLine, event?: PressEvent) => {
    const context = activeReviewContext();
    if (
      context === null ||
      line.annotationKey === null ||
      !line.annotatable ||
      line.filePath === null ||
      line.side === null ||
      line.lineNumber === null
    ) {
      return;
    }
    const current = commentTarget();
    const keyboardActivation = event !== undefined && event.clickCount === 0;
    if (
      keyboardActivation &&
      current !== null &&
      current.contextKey === context.key &&
      current.lines.some((entry) => entry.annotationKey === line.annotationKey)
    ) {
      focusComposerInput();
      return;
    }
    if (
      !keyboardActivation &&
      event?.modifiers.shift === true &&
      rangeAnchorLine !== null &&
      rangeAnchorContextKey === context.key
    ) {
      const selection = selectReviewLineRange(
        reviewDiffLines(),
        rangeAnchorLine,
        line,
      );
      if (selection !== null && selection.length > 0) {
        const targetLine = selection[selection.length - 1]!;
        const hadOpenTarget = current !== null && current.contextKey === context.key;
        commentOriginKey = line.annotationKey;
        rangeEndpointLine = copyReviewLine(line);
        rangeEndpointContextKey = context.key;
        const nextTarget: ReviewCommentTarget = {
          contextKey: context.key,
          line: copyReviewLine(targetLine),
          lines: selection.map(copyReviewLine),
        };
        commentTarget.set(nextTarget);
        const text = hadOpenTarget ? commentDraft() : "";
        if (!hadOpenTarget) commentDraft.set("");
        activeDraftAnchor = createDraftAnchor(context, nextTarget);
        persistOpenDraft(context, nextTarget, text);
        detachedDraft.set(null);
        composerAutoFocus.set(false);
        return;
      }
    }
    rangeAnchorLine = copyReviewLine(line);
    rangeAnchorContextKey = context.key;
    rangeEndpointLine = copyReviewLine(line);
    rangeEndpointContextKey = context.key;
    if (
      current !== null &&
      current.contextKey === context.key &&
      current.line.annotationKey === line.annotationKey &&
      current.lines.length === 1
    ) {
      if (keyboardActivation) focusComposerInput();
      return;
    }
    commentOriginKey = line.annotationKey;
    const nextTarget: ReviewCommentTarget = {
      contextKey: context.key,
      line: copyReviewLine(line),
      lines: [copyReviewLine(line)],
    };
    commentTarget.set(nextTarget);
    commentDraft.set("");
    activeDraftAnchor = createDraftAnchor(context, nextTarget);
    persistOpenDraft(context, nextTarget, "");
    detachedDraft.set(null);
    composerAutoFocus.set(true);
    focusComposerInput();
  };

  const cancelComment = () => {
    discardCommentDraft();
  };

  const discardDetachedDraft = () => {
    const context = activeReviewContext();
    if (context !== null) {
      removeReviewSessionDraft(draftScopeKeyFor(context));
    }
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const addAnnotation = (allowEmpty: boolean) => {
    const target = commentTarget();
    const context = activeReviewContext();
    const comment = commentDraft().trim();
    if (
      target === null ||
      context === null ||
      target.contextKey !== context.key ||
      (!allowEmpty && comment === "")
    ) {
      return;
    }
    const annotation = createReviewAnnotation({
      id: crypto.randomUUID(),
      context,
      line: target.line,
      selection: target.lines,
      comment,
      allowEmptyComment: allowEmpty,
    });
    if (annotation === null) return;
    annotations.update((list) => [...list, annotation]);
    saveReviewSessionAnnotation(annotation);
    removeReviewSessionDraft(draftScopeKeyFor(context));
    resetCommentTarget();
    detachedDraft.set(null);
  };

  const openFileCommentComposer = (filePath: string) => {
    const entry = diffEntriesByPath().get(filePath);
    const defaultRange =
      entry && !entry.binary && entry.patch.trim() !== ""
        ? firstPatchLineRange(entry.patch, "new")
        : { startLine: 1, endLine: 1 };
    fileCommentError.set(null);
    fileCommentDraft.set({
      filePath,
      side: "new",
      startLine: String(defaultRange.startLine),
      endLine: String(defaultRange.endLine),
      body: "",
    });
    reviewDrawerOpen.set(true);
  };

  const cancelFileCommentComposer = () => {
    fileCommentDraft.set(null);
    fileCommentError.set(null);
  };

  const submitFileComment = () => {
    const env = environmentId();
    const tid = threadId();
    const draft = fileCommentDraft();
    if (env === null || tid === null || draft === null) return;
    const range = parseLineRangeInput(draft.startLine, draft.endLine);
    if (range === null) {
      fileCommentError.set("Enter valid positive line numbers.");
      return;
    }
    const body = draft.body.trim();
    if (body === "") {
      fileCommentError.set("Enter a review comment.");
      return;
    }
    const entry = diffEntriesByPath().get(draft.filePath);
    const lineSnippet =
      entry && !entry.binary && entry.patch.trim() !== ""
        ? extractDiffLineSnippet(entry.patch, draft.side, range.startLine, range.endLine)
        : "";
    const next = addLocalDiffComment(localComments(), {
      id: crypto.randomUUID(),
      filePath: draft.filePath,
      side: draft.side,
      startLine: range.startLine,
      endLine: range.endLine,
      lineSnippet,
      body,
    });
    localComments.set(next);
    void saveLocalDiffComments(env, tid, next);
    fileCommentDraft.set(null);
    fileCommentError.set(null);
    reviewDrawerOpen.set(true);
  };

  const startEditAnnotation = (id: string, currentText: string) => {
    editingCommentKind.set("annotation");
    editingCommentId.set(id);
    editingCommentDraft.set(currentText);
  };

  const startEditLocalComment = (id: string, currentText: string) => {
    editingCommentKind.set("local");
    editingCommentId.set(id);
    editingCommentDraft.set(currentText);
  };

  const cancelEditComment = () => {
    editingCommentId.set(null);
    editingCommentKind.set(null);
    editingCommentDraft.set("");
  };

  const saveEditComment = () => {
    const id = editingCommentId();
    const kind = editingCommentKind();
    const nextText = editingCommentDraft().trim();
    if (id === null || kind === null || nextText === "") return;
    if (kind === "annotation") {
      let updated: ReviewAnnotation | null = null;
      annotations.update((list) =>
        list.map((entry) => {
          if (entry.id !== id) return entry;
          updated = { ...entry, comment: nextText };
          return updated;
        }),
      );
      if (updated !== null) {
        void saveReviewSessionAnnotation(updated);
      }
    } else {
      const env = environmentId();
      const tid = threadId();
      const next = updateLocalDiffComment(localComments(), id, { body: nextText });
      localComments.set(next);
      if (env !== null && tid !== null) {
        void saveLocalDiffComments(env, tid, next);
      }
    }
    cancelEditComment();
  };

  const removeLocalComment = (id: string) => {
    const env = environmentId();
    const tid = threadId();
    const next = removeLocalDiffComment(localComments(), id);
    localComments.set(next);
    if (editingCommentId() === id && editingCommentKind() === "local") {
      cancelEditComment();
    }
    if (env !== null && tid !== null) {
      void saveLocalDiffComments(env, tid, next);
    }
  };

  const removeAnnotation = (id: string) => {
    annotations.update((list) => list.filter((annotation) => annotation.id !== id));
    if (editingCommentId() === id && editingCommentKind() === "annotation") {
      cancelEditComment();
    }
    const env = environmentId();
    const tid = threadId();
    if (env !== null && tid !== null) {
      removeReviewSessionAnnotations(env, tid, [id]);
    }
  };

  const clearAnnotations = () => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    if (context !== null) {
      const activeIds = new Set(
        activeReviewAnnotations().map((annotation) => annotation.id),
      );
      if (activeIds.size > 0) {
        annotations.update((list) =>
          list.filter((annotation) => !activeIds.has(annotation.id)),
        );
        removeReviewSessionAnnotations(
          context.environmentId,
          context.threadId,
          activeIds,
        );
      }
    }
    localComments.set(clearLocalDiffComments());
    if (env !== null && tid !== null) {
      void clearStoredLocalDiffComments(env, tid);
    }
    cancelFileCommentComposer();
    cancelEditComment();
    discardCommentDraft();
  };

  const toLocalCommentFromResolved = (entry: ResolvedReviewAnnotation): LocalDiffComment => {
    const annotation = entry.annotation;
    const isRange = entry.lines.length > 1;
    const lineSnippet = isRange
      ? entry.lines
          .map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.lineText}`)
          .join("\n")
      : annotation.lineText;
    const note =
      entry.status === "unresolved"
        ? `${annotation.comment}${annotation.comment !== "" ? "\n\n" : ""}_Line not found in current diff; anchored to the original quoted line._`
        : annotation.comment !== ""
          ? annotation.comment
          : "(Quoted line)";
    return {
      id: annotation.id,
      filePath: annotation.filePath,
      side: annotation.side,
      startLine: entry.startLineNumber,
      endLine: entry.lineNumber,
      lineSnippet,
      body: note,
      createdAt: "",
    };
  };

  const sendReview = async () => {
    const env = environmentId();
    const tid = threadId();
    const context = activeReviewContext();
    const pendingAnchored = activeReviewAnnotations();
    const pendingLocal = localComments();
    if (
      env === null ||
      tid === null ||
      (pendingAnchored.length === 0 && pendingLocal.length === 0) ||
      reviewBusy() ||
      diffLoading() ||
      diffError() !== null ||
      (pendingAnchored.length > 0 && (context === null || !diffIsCurrent()))
    ) {
      return;
    }
    const contextKey = context?.key ?? null;
    const pendingIds = new Set(pendingAnchored.map((annotation) => annotation.id));
    const sentLocalIds = new Set(pendingLocal.map((comment) => comment.id));
    const resolvedPending =
      pendingAnchored.length > 0
        ? resolveReviewAnnotations(pendingAnchored, reviewDiffLines())
        : [];
    const batchItems: LocalDiffComment[] = [
      ...resolvedPending.map(toLocalCommentFromResolved),
      ...pendingLocal,
    ];
    const prompt = formatLocalDiffReviewPrompt(batchItems, {
      contextLabel: context?.label ?? null,
    });
    if (prompt === "") return;
    const mine = ++reviewGeneration;
    reviewBusy.set(true);
    actionError.set(null);
    try {
      await dispatchCommand(env, {
        type: "runSendMessage",
        threadId: tid,
        runId: crypto.randomUUID(),
        text: prompt,
        createdBy: "user",
        creationSource: "client",
        queueIfRunning: threadBusy(),
      });
      if (
        mine !== reviewGeneration ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      if (contextKey !== null && pendingIds.size > 0) {
        annotations.update((list) =>
          list.filter(
            (annotation) =>
              !(annotation.contextKey === contextKey && pendingIds.has(annotation.id)),
          ),
        );
        removeReviewSessionAnnotations(env, tid, pendingIds);
      }
      if (sentLocalIds.size > 0) {
        const remainingLocal = localComments().filter(
          (comment) => !sentLocalIds.has(comment.id),
        );
        localComments.set(remainingLocal);
        void saveLocalDiffComments(env, tid, remainingLocal);
      }
      cancelFileCommentComposer();
      cancelEditComment();
      toast.success(
        batchItems.length === 1
          ? "Sent 1 review comment"
          : `Sent ${batchItems.length} review comments`,
      );
    } catch (sendError) {
      if (
        mine === reviewGeneration &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionError.set(describeError(sendError));
      }
    } finally {
      if (mine === reviewGeneration) reviewBusy.set(false);
    }
  };

  const resetForThreadSwitch = (env: string | null, tid: string | null) => {
    abortSourceOpen();
    reviewGeneration += 1;
    reviewHydrationGeneration += 1;
    reviewContextInitialized = false;
    lastReviewContextKey = null;
    commentOriginKey = null;
    rangeAnchorLine = null;
    rangeAnchorContextKey = null;
    rangeEndpointLine = null;
    rangeEndpointContextKey = null;
    pendingLineFocusKey = null;
    activeDraftAnchor = null;
    lastDraftRestoreState = null;
    const nextAnnotations =
      env !== null && tid !== null
        ? listReviewSessionAnnotations(env, tid)
        : [];
    return () => {
      if (!untracked(composerAutoFocus)) composerAutoFocus.set(true);
      if (untracked(reviewOpenNotice) !== null) reviewOpenNotice.set(null);
      if (untracked(reviewDrawerOpen)) reviewDrawerOpen.set(false);
      if (untracked(reviewHydratedKey) !== null) reviewHydratedKey.set(null);
      if (nextAnnotations.length > 0 || untracked(annotations).length > 0) {
        annotations.set(nextAnnotations);
      }
      if (untracked(localComments).length > 0) localComments.set([]);
      if (untracked(fileCommentDraft) !== null) fileCommentDraft.set(null);
      if (untracked(fileCommentError) !== null) fileCommentError.set(null);
      if (untracked(editingCommentId) !== null) editingCommentId.set(null);
      if (untracked(editingCommentKind) !== null) editingCommentKind.set(null);
      if (untracked(editingCommentDraft) !== "") editingCommentDraft.set("");
      if (untracked(commentTarget) !== null) commentTarget.set(null);
      if (untracked(commentDraft) !== "") commentDraft.set("");
      if (untracked(detachedDraft) !== null) detachedDraft.set(null);
      if (untracked(reviewBusy)) reviewBusy.set(false);
    };
  };

  const hydrateForThread = (env: string, tid: string) => {
    const hydrationGeneration = reviewHydrationGeneration;
    const markHydrated = () => {
      if (
        !isMounted() ||
        hydrationGeneration !== reviewHydrationGeneration ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      batch(() => {
        const refreshed = listReviewSessionAnnotations(env, tid);
        if (refreshed.length > 0 || untracked(annotations).length > 0) {
          annotations.set(refreshed);
        }
        reviewHydratedKey.set(JSON.stringify([env, tid]));
      });
    };
    void hydrateReviewSession(env).then(markHydrated, markHydrated);
    void loadLocalDiffComments(env, tid).then((loaded) => {
      if (
        !isMounted() ||
        hydrationGeneration !== reviewHydrationGeneration ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      if (loaded.length > 0 || untracked(localComments).length > 0) {
        localComments.set(loaded);
      }
    });
  };

  const dispose = () => {
    abortSourceOpen();
    reviewGeneration += 1;
    reviewHydrationGeneration += 1;
    pendingLineFocusKey = null;
  };

  // Remote storage events update confirmed annotations only; an open composer
  // draft, selection and detached draft stay exactly where this page left them.
  const bindSubscriptionEffect = () => {
    effect(() => {
      const env = environmentId();
      const tid = threadId();
      if (env === null || tid === null) return;
      const syncAnnotations = () => {
        if (!isMounted() || environmentId() !== env || threadId() !== tid) return;
        annotations.set(listReviewSessionAnnotations(env, tid));
      };
      const unsubscribe = subscribeReviewSessionAnnotations(env, syncAnnotations);
      syncAnnotations();
      cleanup(() => unsubscribe());
    });
  };

  const bindContextEffects = () => {
    effect(() => {
      const key = activeReviewContext()?.key ?? null;
      if (!reviewContextInitialized) {
        reviewContextInitialized = true;
        lastReviewContextKey = key;
        return;
      }
      if (lastReviewContextKey === key) return;
      lastReviewContextKey = key;
      untracked(() => {
        abortSourceOpen();
        resetCommentTarget();
        detachedDraft.set(null);
      });
    });

    effect(() => {
      const context = activeReviewContext();
      const currentDiff = diff();
      const loadedKey = diffLoadedKey();
      const loading = diffLoading();
      const error = diffError();
      const current = diffIsCurrent();
      const selection = hasDiffSelection();
      const lines = reviewDiffLines();
      const env = environmentId();
      const tid = threadId();
      const hydratedKey = reviewHydratedKey();
      if (
        context === null ||
        env === null ||
        tid === null ||
        hydratedKey !== JSON.stringify([env, tid])
      ) {
        return;
      }
      const scopeKey = JSON.stringify([
        env,
        tid,
        hydratedKey,
        context.key,
        context.repositoryKey,
      ]);
      const previous = lastDraftRestoreState;
      if (
        previous !== null &&
        previous.scopeKey === scopeKey &&
        previous.diff === currentDiff &&
        previous.loadedKey === loadedKey &&
        previous.loading === loading &&
        previous.error === error &&
        previous.current === current &&
        previous.hasSelection === selection
      ) {
        return;
      }
      lastDraftRestoreState = {
        scopeKey,
        diff: currentDiff,
        loadedKey,
        loading,
        error,
        current,
        hasSelection: selection,
      };
      const draftScope = {
        environmentId: context.environmentId,
        threadId: context.threadId,
        contextKey: context.key,
        repositoryScopeKey: context.repositoryKey,
      };
      untracked(() => {
        const stored = loadReviewSessionDraft(draftScope);
        if (stored === null) {
          detachedDraft.set(null);
          return;
        }
        if (loading || !selection) {
          detachedDraft.set(null);
          return;
        }
        if (!current || lines.length === 0) {
          detachedDraft.set(stored);
          if (commentTarget() !== null) resetCommentTarget();
          return;
        }
        const resolved = resolveReviewAnnotations([stored.anchor], lines)[0];
        if (
          resolved !== undefined &&
          resolved.status !== "unresolved" &&
          resolved.line !== null &&
          resolved.resolvedLines.length > 0
        ) {
          const targetLine =
            resolved.resolvedLines[resolved.resolvedLines.length - 1]!;
          const firstResolved = resolved.resolvedLines[0]!;
          activeDraftAnchor = stored.anchor;
          rangeAnchorLine = copyReviewLine(firstResolved);
          rangeAnchorContextKey = context.key;
          rangeEndpointLine = copyReviewLine(targetLine);
          rangeEndpointContextKey = context.key;
          commentOriginKey = targetLine.annotationKey;
          composerAutoFocus.set(true);
          commentTarget.set({
            contextKey: context.key,
            line: copyReviewLine(targetLine),
            lines: resolved.resolvedLines.map(copyReviewLine),
          });
          commentDraft.set(stored.text);
          revealDraft();
          detachedDraft.set(null);
        } else {
          detachedDraft.set(stored);
          if (commentTarget() !== null) resetCommentTarget();
        }
      });
    });
  };

  const bindEscapeEffect = () => {
    effect(() => {
      if (
        commentTarget() === null &&
        fileCommentDraft() === null &&
        editingCommentId() === null
      ) {
        return;
      }
      const unbind = keymap.bind(
        "escape",
        () => {
          if (editingCommentId() !== null) {
            cancelEditComment();
            return;
          }
          if (fileCommentDraft() !== null) {
            cancelFileCommentComposer();
            return;
          }
          cancelComment();
        },
        { when: "always", overFocused: true, repeat: false },
      );
      cleanup(() => unbind());
    });
  };

  return {
    reviewDrawerOpen,
    annotations,
    localComments,
    fileCommentDraft,
    fileCommentError,
    editingCommentId,
    editingCommentKind,
    editingCommentDraft,
    reviewHydratedKey,
    commentTarget,
    commentDraft,
    composerAutoFocus,
    composerFocusRequest,
    detachedDraft,
    reviewOpenNotice,
    localReviewWrite,
    reviewBusy,
    selectedDiffRange,
    activeReviewAnnotations,
    resolvedActiveAnnotations,
    resolvedAnnotationById,
    totalReviewCount,
    fileCommentCounts,
    fileCommentPreviewSnippet,
    canSendReview,
    detachedDraftLocation,
    hasReviewBar,
    revealDraft,
    resetCommentTarget,
    abortSourceOpen,
    draftScopeKeyFor,
    createDraftAnchor,
    persistOpenDraft,
    persistCurrentDraftText,
    changeCommentDraft,
    discardCommentDraft,
    copyReviewLine,
    focusComposerInput,
    resolveReviewLineFromDiff,
    openComposerFromRange,
    openComposerFromDiffLine,
    handleFileLineSelectionChange,
    openReviewSourceTarget,
    openAnnotationSource,
    openComposerSource,
    openCommentComposer,
    cancelComment,
    discardDetachedDraft,
    addAnnotation,
    openFileCommentComposer,
    cancelFileCommentComposer,
    submitFileComment,
    startEditAnnotation,
    startEditLocalComment,
    cancelEditComment,
    saveEditComment,
    removeLocalComment,
    removeAnnotation,
    clearAnnotations,
    toLocalCommentFromResolved,
    sendReview,
    resetForThreadSwitch,
    hydrateForThread,
    dispose,
    bindSubscriptionEffect,
    bindContextEffects,
    bindEscapeEffect,
  };
}

export type ChangesReviewController = ReturnType<typeof createChangesReviewController>;
