import { onEnvironmentForgotten } from "../runtime/storage";
import type { ReviewAnnotation } from "./reviewDiff";

/**
 * In-session review state for the Changes tab.
 *
 * Mirrors T3 Code's composer draft recovery for review comments, but stays strictly
 * in this page's JS memory: no localStorage, sessionStorage, IndexedDB, backend
 * writes or source-file persistence. Removing or switching tabs/threads restores the
 * matching record; a full page reload starts a new session.
 */
export interface ReviewSessionDraftKey {
  readonly environmentId: string;
  readonly threadId: string;
  readonly contextKey: string;
  readonly repositoryScopeKey: string | null;
}

export interface ReviewSessionDraft extends ReviewSessionDraftKey {
  readonly anchor: ReviewAnnotation;
  readonly text: string;
}

export interface ReviewDiffSourceIdentity {
  readonly environmentId: string;
  readonly threadId: string;
  readonly scope: string;
  readonly path?: string | null;
  readonly staged?: boolean;
  readonly targetRef?: string | null;
  readonly baseRef?: string | null;
  readonly checkpointMode?: string | null;
  readonly branch?: string | null;
  readonly fromTurnCount?: number | null;
  readonly toTurnCount?: number | null;
  readonly ignoreWhitespace?: boolean;
}

function threadStoreKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

function draftStoreKey(input: ReviewSessionDraftKey): string {
  return JSON.stringify([
    "review-draft-v1",
    input.environmentId,
    input.threadId,
    input.contextKey,
    input.repositoryScopeKey,
  ]);
}

function cloneAnnotation(annotation: ReviewAnnotation): ReviewAnnotation {
  return {
    ...annotation,
    context: { ...annotation.context },
    contextBefore: [...annotation.contextBefore],
    contextAfter: [...annotation.contextAfter],
    lines: annotation.lines.map((line) => ({
      ...line,
      contextBefore: [...line.contextBefore],
      contextAfter: [...line.contextAfter],
    })),
  };
}

function cloneDraft(draft: ReviewSessionDraft): ReviewSessionDraft {
  return {
    environmentId: draft.environmentId,
    threadId: draft.threadId,
    contextKey: draft.contextKey,
    repositoryScopeKey: draft.repositoryScopeKey,
    anchor: cloneAnnotation(draft.anchor),
    text: draft.text,
  };
}

/** Stable identity for one fetched diff source; all fields isolate overlapping scopes. */
export function reviewDiffSourceKey(input: ReviewDiffSourceIdentity): string {
  return JSON.stringify([
    "review-diff-v1",
    input.environmentId,
    input.threadId,
    input.scope,
    input.path ?? "",
    input.staged === true,
    input.targetRef ?? null,
    input.baseRef ?? null,
    input.checkpointMode ?? null,
    input.branch ?? null,
    input.fromTurnCount ?? null,
    input.toTurnCount ?? null,
    input.ignoreWhitespace === true,
  ]);
}

const annotationsByThread = new Map<string, ReviewAnnotation[]>();
const draftsByScope = new Map<string, ReviewSessionDraft>();

/** Returns confirmed annotations belonging to exactly this environment and thread. */
export function listReviewSessionAnnotations(
  environmentId: string,
  threadId: string,
): ReviewAnnotation[] {
  const annotations = annotationsByThread.get(threadStoreKey(environmentId, threadId));
  if (annotations === undefined) return [];
  return annotations
    .filter(
      (annotation) =>
        annotation.context.environmentId === environmentId &&
        annotation.context.threadId === threadId,
    )
    .map(cloneAnnotation);
}

/** Saves or replaces a confirmed annotation in its environment/thread bucket. */
export function saveReviewSessionAnnotation(annotation: ReviewAnnotation): void {
  const { environmentId, threadId } = annotation.context;
  if (environmentId === "" || threadId === "") return;
  const key = threadStoreKey(environmentId, threadId);
  const existing = annotationsByThread.get(key) ?? [];
  const index = existing.findIndex((entry) => entry.id === annotation.id);
  const next = existing.slice();
  const copied = cloneAnnotation(annotation);
  if (index >= 0) next[index] = copied;
  else next.push(copied);
  annotationsByThread.set(key, next);
}

/** Removes only the listed confirmed annotations from one environment/thread bucket. */
export function removeReviewSessionAnnotations(
  environmentId: string,
  threadId: string,
  ids: Iterable<string>,
): void {
  const removed = new Set(ids);
  if (removed.size === 0) return;
  const key = threadStoreKey(environmentId, threadId);
  const existing = annotationsByThread.get(key);
  if (existing === undefined) return;
  const next = existing.filter((annotation) => !removed.has(annotation.id));
  if (next.length === 0) annotationsByThread.delete(key);
  else annotationsByThread.set(key, next);
}

/**
 * Saves draft text plus its quoted-line anchor for one context/repository scope.
 * Replaces only the matching scope; other threads, contexts and repository filters
 * keep their own drafts.
 */
export function saveReviewSessionDraft(draft: ReviewSessionDraft): void {
  if (
    draft.environmentId === "" ||
    draft.threadId === "" ||
    draft.contextKey === "" ||
    draft.anchor.contextKey !== draft.contextKey ||
    draft.anchor.context.environmentId !== draft.environmentId ||
    draft.anchor.context.threadId !== draft.threadId
  ) {
    return;
  }
  draftsByScope.set(draftStoreKey(draft), cloneDraft(draft));
}

/** Returns the stored draft for exactly this scope, or null when none exists. */
export function loadReviewSessionDraft(
  key: ReviewSessionDraftKey,
): ReviewSessionDraft | null {
  const draft = draftsByScope.get(draftStoreKey(key));
  if (draft === undefined) return null;
  if (
    draft.environmentId !== key.environmentId ||
    draft.threadId !== key.threadId ||
    draft.contextKey !== key.contextKey ||
    draft.repositoryScopeKey !== key.repositoryScopeKey ||
    draft.anchor.contextKey !== key.contextKey ||
    draft.anchor.context.environmentId !== key.environmentId ||
    draft.anchor.context.threadId !== key.threadId
  ) {
    return null;
  }
  return cloneDraft(draft);
}

/** Clears the draft only for the given scope. */
export function removeReviewSessionDraft(key: ReviewSessionDraftKey): void {
  draftsByScope.delete(draftStoreKey(key));
}

export function forgetReviewEnvironment(environmentId: string): void {
  for (const [key, entries] of annotationsByThread) {
    if (entries[0]?.context.environmentId === environmentId) annotationsByThread.delete(key);
  }
  for (const [key, draft] of draftsByScope) {
    if (draft.environmentId === environmentId) draftsByScope.delete(key);
  }
}

/** Test-only reset of the in-session store. */
export function resetReviewSessionStore(): void {
  annotationsByThread.clear();
  draftsByScope.clear();
}

// The session maps outlive the inspector and its tabs.
onEnvironmentForgotten(forgetReviewEnvironment);
