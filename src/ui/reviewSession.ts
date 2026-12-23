import { Storage, signal, type Signal } from "nsh";

import type { GitDiffScope } from "../contracts";
import { onEnvironmentForgotten } from "../runtime/storage";
import type { ReviewAnnotation, ReviewAnnotationContext } from "./reviewDiff";

/**
 * Local review state for the Changes tab.
 *
 * Confirmed annotations and still-open composer drafts are kept in memory for
 * fast interaction and mirrored to device-local NSH `Storage` so they survive a
 * page reload. Only structured anchors and notes are stored; never full diffs,
 * patches or source files. Each environment has its own key, and every record
 * carries its environment/thread/context (plus repository scope) identity.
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

export interface PersistedReviewThreadState {
  readonly annotations: readonly ReviewAnnotation[];
  readonly drafts: readonly ReviewSessionDraft[];
}

export interface PersistedReviewEnvironmentState {
  readonly version: typeof REVIEW_SESSION_STORAGE_VERSION;
  readonly threads: Readonly<Record<string, PersistedReviewThreadState>>;
}

export const REVIEW_SESSION_STORAGE_VERSION = 1;
export const MAX_REVIEW_THREADS_PER_ENVIRONMENT = 16;
export const MAX_REVIEW_ANNOTATIONS_PER_THREAD = 100;
export const MAX_REVIEW_DRAFTS_PER_THREAD = 20;
export const MAX_REVIEW_COMMENT_CHARS = 16_384;
export const MAX_REVIEW_DRAFT_TEXT_CHARS = 16_384;
export const MAX_REVIEW_ANNOTATION_JSON_CHARS = 32_768;
export const MAX_REVIEW_DRAFT_JSON_CHARS = 65_536;
export const MAX_REVIEW_ENVIRONMENT_JSON_CHARS = 262_144;

const MAX_REVIEW_DELETION_TOMBSTONES_PER_ENVIRONMENT =
  MAX_REVIEW_THREADS_PER_ENVIRONMENT * MAX_REVIEW_ANNOTATIONS_PER_THREAD;

const MAX_REVIEW_CONTEXT_LINES = 4;
const REVIEW_STORAGE_KEY_PREFIX = "cgear.review.session.";

const DIFF_SCOPES: ReadonlySet<string> = new Set<GitDiffScope>([
  "working",
  "staged",
  "unstaged",
  "branch_base",
  "commit",
  "checkpoint",
]);
const LINE_KINDS: ReadonlySet<string> = new Set(["add", "del", "context"]);
const ANCHOR_SIDES: ReadonlySet<string> = new Set(["old", "new"]);

function threadStoreKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

function parseThreadStoreKey(key: string): readonly [string, string] | null {
  try {
    const decoded: unknown = JSON.parse(key);
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      typeof decoded[0] !== "string" ||
      typeof decoded[1] !== "string" ||
      decoded[0] === "" ||
      decoded[1] === ""
    ) {
      return null;
    }
    return [decoded[0], decoded[1]];
  } catch {
    return null;
  }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_REVIEW_CONTEXT_LINES) {
    return null;
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    result.push(entry);
  }
  return result;
}

function parseAnnotationContext(value: unknown): ReviewAnnotationContext | null {
  if (!isRecord(value)) return null;
  if (
    !isNonEmptyString(value.key) ||
    typeof value.label !== "string" ||
    !isNonEmptyString(value.environmentId) ||
    !isNonEmptyString(value.threadId) ||
    typeof value.scope !== "string" ||
    !DIFF_SCOPES.has(value.scope) ||
    !isNullableString(value.targetRef) ||
    !isNullableString(value.baseRef) ||
    !isNullableString(value.repositoryKey) ||
    !isNullableString(value.repositoryName) ||
    !isNullableString(value.repositoryRelativePath)
  ) {
    return null;
  }
  return {
    key: value.key,
    label: value.label,
    environmentId: value.environmentId,
    threadId: value.threadId,
    scope: value.scope as GitDiffScope,
    targetRef: value.targetRef,
    baseRef: value.baseRef,
    repositoryKey: value.repositoryKey,
    repositoryName: value.repositoryName,
    repositoryRelativePath: value.repositoryRelativePath,
  };
}

function parseAnnotationLine(value: unknown): ReviewAnnotation["lines"][number] | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.kind !== "string" ||
    !LINE_KINDS.has(value.kind) ||
    typeof value.lineText !== "string" ||
    !isPositiveInteger(value.lineNumber) ||
    !(
      value.oldLineNumber === null ||
      isPositiveInteger(value.oldLineNumber)
    ) ||
    !(
      value.newLineNumber === null ||
      isPositiveInteger(value.newLineNumber)
    )
  ) {
    return null;
  }
  const contextBefore = parseStringArray(value.contextBefore);
  const contextAfter = parseStringArray(value.contextAfter);
  if (contextBefore === null || contextAfter === null) return null;
  return {
    kind: value.kind as ReviewAnnotation["lineKind"],
    lineText: value.lineText,
    lineNumber: value.lineNumber,
    oldLineNumber: value.oldLineNumber as number | null,
    newLineNumber: value.newLineNumber as number | null,
    contextBefore,
    contextAfter,
  };
}

function parseReviewAnnotationValue(value: unknown): ReviewAnnotation | null {
  if (!isRecord(value)) return null;
  const context = parseAnnotationContext(value.context);
  if (context === null) return null;
  if (
    !isNonEmptyString(value.id) ||
    value.id.length > 512 ||
    !isNonEmptyString(value.contextKey) ||
    value.contextKey !== context.key ||
    typeof value.contextLabel !== "string" ||
    value.contextLabel !== context.label ||
    !isNullableString(value.repositoryKey) ||
    !isNullableString(value.repositoryName) ||
    !isNullableString(value.repositoryRelativePath) ||
    typeof value.filePath !== "string" ||
    value.filePath === "" ||
    !isNullableString(value.previousPath) ||
    typeof value.side !== "string" ||
    !ANCHOR_SIDES.has(value.side) ||
    !isPositiveInteger(value.lineNumber) ||
    typeof value.lineKind !== "string" ||
    !LINE_KINDS.has(value.lineKind) ||
    typeof value.lineText !== "string" ||
    typeof value.comment !== "string" ||
    value.comment.length > MAX_REVIEW_COMMENT_CHARS ||
    !isPositiveInteger(value.startLineNumber) ||
    typeof value.rangeLabel !== "string" ||
    !Array.isArray(value.lines) ||
    value.lines.length === 0
  ) {
    return null;
  }
  const contextBefore = parseStringArray(value.contextBefore);
  const contextAfter = parseStringArray(value.contextAfter);
  if (contextBefore === null || contextAfter === null) return null;
  const lines = [];
  for (const candidate of value.lines) {
    const parsed = parseAnnotationLine(candidate);
    if (parsed === null) return null;
    lines.push(parsed);
  }
  const firstLine = lines[0]!;
  const lastLine = lines[lines.length - 1]!;
  if (
    firstLine.lineNumber !== value.startLineNumber ||
    lastLine.lineNumber !== value.lineNumber ||
    lastLine.kind !== value.lineKind ||
    lastLine.lineText !== value.lineText
  ) {
    return null;
  }
  const annotation: ReviewAnnotation = {
    id: value.id,
    contextKey: value.contextKey,
    contextLabel: value.contextLabel,
    context,
    repositoryKey: value.repositoryKey,
    repositoryName: value.repositoryName,
    repositoryRelativePath: value.repositoryRelativePath,
    filePath: value.filePath,
    previousPath: value.previousPath,
    side: value.side as ReviewAnnotation["side"],
    lineNumber: value.lineNumber,
    lineKind: value.lineKind as ReviewAnnotation["lineKind"],
    lineText: value.lineText,
    contextBefore,
    contextAfter,
    comment: value.comment,
    startLineNumber: value.startLineNumber,
    rangeLabel: value.rangeLabel,
    lines,
  };
  if (JSON.stringify(annotation).length > MAX_REVIEW_ANNOTATION_JSON_CHARS) {
    return null;
  }
  return annotation;
}

function parseReviewSessionDraftValue(value: unknown): ReviewSessionDraft | null {
  if (!isRecord(value)) return null;
  if (
    !isNonEmptyString(value.environmentId) ||
    !isNonEmptyString(value.threadId) ||
    !isNonEmptyString(value.contextKey) ||
    !isNullableString(value.repositoryScopeKey) ||
    typeof value.text !== "string" ||
    value.text.length > MAX_REVIEW_DRAFT_TEXT_CHARS
  ) {
    return null;
  }
  const anchor = parseReviewAnnotationValue(value.anchor);
  if (
    anchor === null ||
    anchor.contextKey !== value.contextKey ||
    anchor.context.environmentId !== value.environmentId ||
    anchor.context.threadId !== value.threadId
  ) {
    return null;
  }
  const draft: ReviewSessionDraft = {
    environmentId: value.environmentId,
    threadId: value.threadId,
    contextKey: value.contextKey,
    repositoryScopeKey: value.repositoryScopeKey,
    anchor,
    text: value.text,
  };
  if (JSON.stringify(draft).length > MAX_REVIEW_DRAFT_JSON_CHARS) {
    return null;
  }
  return draft;
}

export function emptyReviewEnvironmentState(): PersistedReviewEnvironmentState {
  return { version: REVIEW_SESSION_STORAGE_VERSION, threads: {} };
}

export function reviewSessionStorageKey(environmentId: string): string {
  return `${REVIEW_STORAGE_KEY_PREFIX}${encodeURIComponent(environmentId)}`;
}

/** Caps count and serialized size, dropping the oldest records first. */
export function pruneReviewEnvironmentState(
  state: PersistedReviewEnvironmentState,
): PersistedReviewEnvironmentState {
  const entries: Array<[string, PersistedReviewThreadState]> = [];
  for (const [key, thread] of Object.entries(state.threads)) {
    const annotations = thread.annotations.slice(-MAX_REVIEW_ANNOTATIONS_PER_THREAD);
    const drafts = thread.drafts.slice(-MAX_REVIEW_DRAFTS_PER_THREAD);
    if (annotations.length === 0 && drafts.length === 0) continue;
    entries.push([key, { annotations, drafts }]);
  }
  const capped = entries.slice(-MAX_REVIEW_THREADS_PER_ENVIRONMENT);
  let threads: Record<string, PersistedReviewThreadState> = {};
  for (const [key, thread] of capped) threads[key] = thread;

  const serializedLength = () =>
    JSON.stringify({ version: REVIEW_SESSION_STORAGE_VERSION, threads }).length;
  while (serializedLength() > MAX_REVIEW_ENVIRONMENT_JSON_CHARS) {
    let dropped = false;
    for (const key of Object.keys(threads)) {
      const thread = threads[key]!;
      if (thread.annotations.length > 0) {
        const nextThread = {
          annotations: thread.annotations.slice(1),
          drafts: thread.drafts,
        };
        const nextThreads = { ...threads };
        if (nextThread.annotations.length === 0 && nextThread.drafts.length === 0) {
          delete nextThreads[key];
        } else {
          nextThreads[key] = nextThread;
        }
        threads = nextThreads;
        dropped = true;
        break;
      }
      if (thread.drafts.length > 0) {
        const nextThread = {
          annotations: thread.annotations,
          drafts: thread.drafts.slice(1),
        };
        const nextThreads = { ...threads };
        if (nextThread.annotations.length === 0 && nextThread.drafts.length === 0) {
          delete nextThreads[key];
        } else {
          nextThreads[key] = nextThread;
        }
        threads = nextThreads;
        dropped = true;
        break;
      }
    }
    if (!dropped) break;
  }
  return { version: REVIEW_SESSION_STORAGE_VERSION, threads };
}

export function parseReviewEnvironmentState(
  environmentId: string,
  raw: string | null,
): PersistedReviewEnvironmentState {
  const empty = emptyReviewEnvironmentState();
  if (environmentId === "" || typeof raw !== "string" || raw === "") return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== REVIEW_SESSION_STORAGE_VERSION ||
    !isRecord(parsed.threads)
  ) {
    return empty;
  }
  const threads: Record<string, PersistedReviewThreadState> = {};
  for (const [threadKey, threadValue] of Object.entries(parsed.threads)) {
    const decoded = parseThreadStoreKey(threadKey);
    if (decoded === null || decoded[0] !== environmentId || !isRecord(threadValue)) {
      continue;
    }
    const threadId = decoded[1];
    const annotationById = new Map<string, ReviewAnnotation>();
    if (Array.isArray(threadValue.annotations)) {
      for (const candidate of threadValue.annotations) {
        const annotation = parseReviewAnnotationValue(candidate);
        if (
          annotation === null ||
          annotation.context.environmentId !== environmentId ||
          annotation.context.threadId !== threadId
        ) {
          continue;
        }
        annotationById.set(annotation.id, annotation);
      }
    }
    const draftByKey = new Map<string, ReviewSessionDraft>();
    if (Array.isArray(threadValue.drafts)) {
      for (const candidate of threadValue.drafts) {
        const draft = parseReviewSessionDraftValue(candidate);
        if (
          draft === null ||
          draft.environmentId !== environmentId ||
          draft.threadId !== threadId
        ) {
          continue;
        }
        const key = draftStoreKey(draft);
        draftByKey.delete(key);
        draftByKey.set(key, draft);
      }
    }
    const annotations = [...annotationById.values()].slice(
      -MAX_REVIEW_ANNOTATIONS_PER_THREAD,
    );
    const drafts = [...draftByKey.values()].slice(-MAX_REVIEW_DRAFTS_PER_THREAD);
    if (annotations.length === 0 && drafts.length === 0) continue;
    threads[threadKey] = { annotations, drafts };
  }
  return pruneReviewEnvironmentState({
    version: REVIEW_SESSION_STORAGE_VERSION,
    threads,
  });
}

export function serializeReviewEnvironmentState(
  state: PersistedReviewEnvironmentState,
): string | null {
  const pruned = pruneReviewEnvironmentState(state);
  if (Object.keys(pruned.threads).length === 0) return null;
  return JSON.stringify(pruned);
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
const threadRecency = new Map<string, number>();
const environmentListeners = new Map<string, Set<() => void>>();
let threadRecencyCounter = 0;
let storageSubscription: (() => void) | null = null;
let storageSubscriptionActive = false;

interface EnvironmentPersistence {
  readonly environmentId: string;
  baseline: PersistedReviewEnvironmentState;
  clearPending: boolean;
  forgotten: boolean;
  hydrated: boolean;
  hydrating: Promise<void> | null;
  generation: number;
  revision: number;
  persistedRevision: number;
  persisting: boolean;
  writeChain: Promise<void>;
  writeStatus: Signal<ReviewWriteStatus>;
  readonly removedAnnotations: Set<string>;
  readonly removedDrafts: Set<string>;
}

const environmentPersistences = new Map<string, EnvironmentPersistence>();

function getEnvironmentPersistence(environmentId: string): EnvironmentPersistence {
  let state = environmentPersistences.get(environmentId);
  if (state === undefined) {
    state = {
      environmentId,
      baseline: emptyReviewEnvironmentState(),
      clearPending: false,
      forgotten: false,
      hydrated: false,
      hydrating: null,
      generation: 0,
      revision: 0,
      persistedRevision: 0,
      persisting: false,
      writeChain: Promise.resolve(),
      writeStatus: signal<ReviewWriteStatus>("idle"),
      removedAnnotations: new Set(),
      removedDrafts: new Set(),
    };
    environmentPersistences.set(environmentId, state);
  }
  return state;
}

function touchThread(threadKey: string): void {
  threadRecencyCounter += 1;
  threadRecency.set(threadKey, threadRecencyCounter);
}

function threadRecencyValue(threadKey: string): number {
  return threadRecency.get(threadKey) ?? 0;
}

function clearEnvironmentMemory(environmentId: string): void {
  for (const key of [...annotationsByThread.keys()]) {
    const entries = annotationsByThread.get(key);
    if (
      key.startsWith(`[${JSON.stringify(environmentId)},`) ||
      entries?.some((entry) => entry.context.environmentId === environmentId)
    ) {
      annotationsByThread.delete(key);
    }
  }
  for (const [key, draft] of [...draftsByScope]) {
    if (draft.environmentId === environmentId) draftsByScope.delete(key);
  }
  for (const key of [...threadRecency.keys()]) {
    const decoded = parseThreadStoreKey(key);
    if (decoded?.[0] === environmentId) threadRecency.delete(key);
  }
}

function buildEnvironmentState(
  environmentId: string,
): PersistedReviewEnvironmentState {
  const threadKeys = new Set<string>();
  for (const [key, entries] of annotationsByThread) {
    if (entries.some((entry) => entry.context.environmentId === environmentId)) {
      threadKeys.add(key);
    }
  }
  for (const draft of draftsByScope.values()) {
    if (draft.environmentId === environmentId) {
      threadKeys.add(threadStoreKey(environmentId, draft.threadId));
    }
  }
  const ordered = [...threadKeys].sort((left, right) => {
    const delta = threadRecencyValue(left) - threadRecencyValue(right);
    return delta !== 0 ? delta : left.localeCompare(right);
  });
  const threads: Record<string, PersistedReviewThreadState> = {};
  for (const key of ordered) {
    const decoded = parseThreadStoreKey(key);
    if (decoded === null || decoded[0] !== environmentId) continue;
    const threadId = decoded[1];
    const annotations = (annotationsByThread.get(key) ?? [])
      .filter((entry) => entry.context.environmentId === environmentId)
      .map(cloneAnnotation);
    const drafts: ReviewSessionDraft[] = [];
    for (const draft of draftsByScope.values()) {
      if (draft.environmentId === environmentId && draft.threadId === threadId) {
        drafts.push(cloneDraft(draft));
      }
    }
    if (annotations.length === 0 && drafts.length === 0) continue;
    threads[key] = { annotations, drafts };
  }
  return { version: REVIEW_SESSION_STORAGE_VERSION, threads };
}

function annotationToken(threadKey: string, id: string): string {
  return `${threadKey}\u0000${id}`;
}

function rememberDeletedAnnotation(
  state: EnvironmentPersistence,
  token: string,
): void {
  state.removedAnnotations.delete(token);
  state.removedAnnotations.add(token);
  while (
    state.removedAnnotations.size >
    MAX_REVIEW_DELETION_TOMBSTONES_PER_ENVIRONMENT
  ) {
    const oldest = state.removedAnnotations.values().next().value;
    if (oldest === undefined) break;
    state.removedAnnotations.delete(oldest);
  }
}

function environmentIdFromReviewSessionStorageKey(key: string): string | null {
  if (!key.startsWith(REVIEW_STORAGE_KEY_PREFIX)) return null;
  const encoded = key.slice(REVIEW_STORAGE_KEY_PREFIX.length);
  if (encoded === "") return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded !== "" && reviewSessionStorageKey(decoded) === key
      ? decoded
      : null;
  } catch {
    return null;
  }
}

function parseRemoteReviewState(
  environmentId: string,
  raw: string | null,
): PersistedReviewEnvironmentState | null {
  if (raw === null) return emptyReviewEnvironmentState();
  if (raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== REVIEW_SESSION_STORAGE_VERSION ||
    !isRecord(parsed.threads)
  ) {
    return null;
  }
  return parseReviewEnvironmentState(environmentId, raw);
}

function notifyReviewEnvironmentChanged(environmentId: string): void {
  const listeners = environmentListeners.get(environmentId);
  if (listeners === undefined) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A subscriber must not prevent the remaining page state updates.
    }
  }
}

// Merge confirmed annotations from another page in the same environment.
// Drafts stay local so a remote annotation event cannot overwrite an open edit.
function applyRemoteEnvironmentState(
  state: EnvironmentPersistence,
  raw: string | null,
): void {
  if (state.forgotten) return;
  const environmentId = state.environmentId;
  const remote = parseRemoteReviewState(environmentId, raw);
  if (remote === null) return;

  const localState = buildEnvironmentState(environmentId);
  const baseline = state.baseline;
  const threadKeys = new Set<string>([
    ...Object.keys(baseline.threads),
    ...Object.keys(localState.threads),
    ...Object.keys(remote.threads),
  ]);
  const nextAnnotations = new Map<string, ReviewAnnotation[]>();
  const nextBaselineThreads: Record<string, PersistedReviewThreadState> = {};
  for (const [threadKey, thread] of Object.entries(baseline.threads)) {
    nextBaselineThreads[threadKey] = {
      annotations: [...thread.annotations],
      drafts: [...thread.drafts],
    };
  }
  const newTombstones: string[] = [];
  const changedThreads = new Set<string>();

  for (const threadKey of threadKeys) {
    const decoded = parseThreadStoreKey(threadKey);
    if (decoded === null || decoded[0] !== environmentId) continue;
    const baselineThread = baseline.threads[threadKey];
    const localThread = localState.threads[threadKey];
    const remoteThread = remote.threads[threadKey];
    const baselineAnnotations = baselineThread?.annotations ?? [];
    const localAnnotations = localThread?.annotations ?? [];
    const remoteAnnotations = remoteThread?.annotations ?? [];
    const baselineById = new Map(
      baselineAnnotations.map((entry) => [entry.id, entry] as const),
    );
    const localById = new Map(
      localAnnotations.map((entry) => [entry.id, entry] as const),
    );
    const remoteById = new Map(
      remoteAnnotations.map((entry) => [entry.id, entry] as const),
    );
    const ids = new Set<string>([
      ...baselineById.keys(),
      ...localById.keys(),
      ...remoteById.keys(),
    ]);
    const nextLocalById = new Map<string, ReviewAnnotation>();
    const nextBaselineById = new Map<string, ReviewAnnotation>();

    for (const id of ids) {
      const token = annotationToken(threadKey, id);
      const before = baselineById.get(id);
      const local = localById.get(id);
      const incoming = remoteById.get(id);
      const beforeJson = before === undefined ? undefined : JSON.stringify(before);
      const localJson = local === undefined ? undefined : JSON.stringify(local);
      const incomingJson =
        incoming === undefined ? undefined : JSON.stringify(incoming);
      const localChanged = localJson !== beforeJson;
      const tombstoned =
        local === undefined && state.removedAnnotations.has(token);
      if (tombstoned) {
        if (before !== undefined) nextBaselineById.set(id, before);
        continue;
      }
      if (localChanged) {
        if (
          local !== undefined &&
          incoming !== undefined &&
          localJson === incomingJson
        ) {
          nextLocalById.set(id, incoming);
          nextBaselineById.set(id, incoming);
        } else {
          if (local !== undefined) nextLocalById.set(id, local);
          if (before !== undefined) nextBaselineById.set(id, before);
        }
        continue;
      }
      if (incoming !== undefined) {
        nextLocalById.set(id, incoming);
        nextBaselineById.set(id, incoming);
      } else {
        if (before !== undefined || local !== undefined) {
          newTombstones.push(token);
        }
      }
    }

    const orderedLocal: ReviewAnnotation[] = [];
    const seenLocal = new Set<string>();
    for (const entry of [...localAnnotations, ...remoteAnnotations]) {
      const resolved = nextLocalById.get(entry.id);
      if (resolved === undefined || seenLocal.has(entry.id)) continue;
      seenLocal.add(entry.id);
      orderedLocal.push(cloneAnnotation(resolved));
    }
    const boundedLocal = orderedLocal.slice(-MAX_REVIEW_ANNOTATIONS_PER_THREAD);
    const orderedBaseline: ReviewAnnotation[] = [];
    const seenBaseline = new Set<string>();
    for (const entry of [...baselineAnnotations, ...remoteAnnotations]) {
      const resolved = nextBaselineById.get(entry.id);
      if (resolved === undefined || seenBaseline.has(entry.id)) continue;
      seenBaseline.add(entry.id);
      orderedBaseline.push(cloneAnnotation(resolved));
    }
    const boundedBaseline = orderedBaseline.slice(
      -MAX_REVIEW_ANNOTATIONS_PER_THREAD,
    );
    const localDiffers =
      localAnnotations.length !== boundedLocal.length ||
      localAnnotations.some(
        (entry, index) =>
          JSON.stringify(entry) !== JSON.stringify(boundedLocal[index]),
      );
    if (localDiffers) {
      changedThreads.add(threadKey);
      if (boundedLocal.length > 0) nextAnnotations.set(threadKey, boundedLocal);
      else nextAnnotations.delete(threadKey);
    }
    // Keep local drafts as pending edits so a remote annotation event never
    // makes a saved-but-unsent draft disappear on the next local write.
    const localDraftKeys = new Set(
      (localThread?.drafts ?? []).map((entry) => draftStoreKey(entry)),
    );
    const drafts = (nextBaselineThreads[threadKey]?.drafts ?? []).filter(
      (entry) => !localDraftKeys.has(draftStoreKey(entry)),
    );
    if (boundedBaseline.length === 0 && drafts.length === 0) {
      delete nextBaselineThreads[threadKey];
    } else {
      nextBaselineThreads[threadKey] = {
        annotations: boundedBaseline,
        drafts,
      };
    }
  }

  for (const token of newTombstones) rememberDeletedAnnotation(state, token);
  state.baseline = pruneReviewEnvironmentState({
    version: REVIEW_SESSION_STORAGE_VERSION,
    threads: nextBaselineThreads,
  });
  if (changedThreads.size === 0) return;
  for (const threadKey of changedThreads) {
    const entries = nextAnnotations.get(threadKey);
    if (entries !== undefined && entries.length > 0) {
      annotationsByThread.set(threadKey, entries);
      touchThread(threadKey);
    } else {
      annotationsByThread.delete(threadKey);
    }
  }
  notifyReviewEnvironmentChanged(environmentId);
}

function handleReviewStorageChange(change: {
  readonly key?: string | null;
  readonly value?: string | null;
}): void {
  if (change.key === null) {
    for (const state of [...environmentPersistences.values()]) {
      applyRemoteEnvironmentState(state, null);
    }
    return;
  }
  if (typeof change.key !== "string") return;
  const environmentId = environmentIdFromReviewSessionStorageKey(change.key);
  if (environmentId === null) return;
  const state = environmentPersistences.get(environmentId);
  if (state === undefined) return;
  applyRemoteEnvironmentState(
    state,
    typeof change.value === "string" ? change.value : null,
  );
}

function ensureStorageSubscription(): void {
  if (storageSubscriptionActive) return;
  if (typeof Storage.on !== "function") return;
  storageSubscriptionActive = true;
  try {
    const unsubscribe = Storage.on("change", (change) => {
      handleReviewStorageChange(change);
    });
    storageSubscription = typeof unsubscribe === "function" ? unsubscribe : null;
  } catch {
    storageSubscription = null;
  }
}

function releaseStorageSubscription(): void {
  if (storageSubscription !== null) {
    try {
      storageSubscription();
    } catch {
      // Best effort cleanup for a host whose listener is already gone.
    }
  }
  storageSubscription = null;
  storageSubscriptionActive = false;
}

/** Subscribes to live confirmed-annotation changes for one environment. */
export function subscribeReviewSessionAnnotations(
  environmentId: string,
  listener: () => void,
): () => void {
  if (environmentId === "") return () => undefined;
  ensureStorageSubscription();
  let listeners = environmentListeners.get(environmentId);
  if (listeners === undefined) {
    listeners = new Set();
    environmentListeners.set(environmentId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = environmentListeners.get(environmentId);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) environmentListeners.delete(environmentId);
  };
}

// Apply only edits made by this page. Replaying an entire stale thread would
// resurrect comments removed elsewhere or erase a sibling draft.
function mergeReviewEntries<T>(
  stored: readonly T[], baseline: readonly T[], local: readonly T[], keyOf: (value: T) => string,
): T[] | null {
  const index = (items: readonly T[]) => new Map(items.map(item => [keyOf(item), item] as const));
  const before = index(baseline);
  const current = index(local);
  const merged = index(stored);
  let changed = false;
  for (const key of new Set([...before.keys(), ...current.keys()])) {
    const value = current.get(key);
    if (JSON.stringify(before.get(key)) === JSON.stringify(value)) continue;
    changed = true;
    merged.delete(key);
    if (value !== undefined) merged.set(key, value);
  }
  return changed ? [...merged.values()] : null;
}

function applyPageChanges(
  stored: PersistedReviewEnvironmentState,
  baseline: PersistedReviewEnvironmentState,
  local: PersistedReviewEnvironmentState,
): PersistedReviewEnvironmentState {
  const threads = { ...stored.threads };
  for (const key of new Set([...Object.keys(baseline.threads), ...Object.keys(local.threads)])) {
    const old = baseline.threads[key];
    const next = local.threads[key];
    const disk = threads[key];
    const annotations = mergeReviewEntries(
      disk?.annotations ?? [], old?.annotations ?? [], next?.annotations ?? [], item => item.id,
    );
    const drafts = mergeReviewEntries<ReviewSessionDraft>(
      disk?.drafts ?? [], old?.drafts ?? [], next?.drafts ?? [], draftStoreKey,
    );
    if (annotations === null && drafts === null) continue;
    delete threads[key];
    threads[key] = {
      annotations: annotations ?? disk?.annotations ?? [],
      drafts: drafts ?? disk?.drafts ?? [],
    };
  }
  return { version: REVIEW_SESSION_STORAGE_VERSION, threads };
}

// Keep concurrent remote updates while recording only what this page wrote.
function applyWrittenChanges(
  current: PersistedReviewEnvironmentState,
  before: PersistedReviewEnvironmentState,
  after: PersistedReviewEnvironmentState,
): PersistedReviewEnvironmentState {
  const threads: Record<string, PersistedReviewThreadState> = {};
  for (const [key, thread] of Object.entries(current.threads)) {
    threads[key] = {
      annotations: [...thread.annotations],
      drafts: [...thread.drafts],
    };
  }
  const threadKeys = new Set([
    ...Object.keys(before.threads),
    ...Object.keys(after.threads),
  ]);
  for (const key of threadKeys) {
    const oldThread = before.threads[key];
    const newThread = after.threads[key];
    const currentThread = threads[key];
    const annotations = new Map(
      (currentThread?.annotations ?? []).map((entry) => [entry.id, entry] as const),
    );
    const oldAnnotations = new Map(
      (oldThread?.annotations ?? []).map((entry) => [entry.id, entry] as const),
    );
    const newAnnotations = new Map(
      (newThread?.annotations ?? []).map((entry) => [entry.id, entry] as const),
    );
    const annotationIds = new Set([
      ...oldAnnotations.keys(),
      ...newAnnotations.keys(),
    ]);
    let annotationsChanged = false;
    for (const id of annotationIds) {
      const previous = oldAnnotations.get(id);
      const next = newAnnotations.get(id);
      if (JSON.stringify(previous) === JSON.stringify(next)) continue;
      annotationsChanged = true;
      if (next === undefined) annotations.delete(id);
      else annotations.set(id, next);
    }
    const drafts = new Map(
      (currentThread?.drafts ?? []).map((entry) => [draftStoreKey(entry), entry] as const),
    );
    const oldDrafts = new Map(
      (oldThread?.drafts ?? []).map((entry) => [draftStoreKey(entry), entry] as const),
    );
    const newDrafts = new Map(
      (newThread?.drafts ?? []).map((entry) => [draftStoreKey(entry), entry] as const),
    );
    const draftKeys = new Set([...oldDrafts.keys(), ...newDrafts.keys()]);
    let draftsChanged = false;
    for (const draftKey of draftKeys) {
      const previous = oldDrafts.get(draftKey);
      const next = newDrafts.get(draftKey);
      if (JSON.stringify(previous) === JSON.stringify(next)) continue;
      draftsChanged = true;
      if (next === undefined) drafts.delete(draftKey);
      else drafts.set(draftKey, next);
    }
    if (!annotationsChanged && !draftsChanged) continue;
    const nextAnnotations = [...annotations.values()];
    const nextDrafts = [...drafts.values()];
    if (nextAnnotations.length === 0 && nextDrafts.length === 0) {
      delete threads[key];
    } else {
      threads[key] = { annotations: nextAnnotations, drafts: nextDrafts };
    }
  }
  return pruneReviewEnvironmentState({
    version: REVIEW_SESSION_STORAGE_VERSION,
    threads,
  });
}

function filterDeletedAnnotations(
  state: EnvironmentPersistence,
  input: PersistedReviewEnvironmentState,
): PersistedReviewEnvironmentState {
  if (state.removedAnnotations.size === 0) return input;
  const threads: Record<string, PersistedReviewThreadState> = {};
  for (const [threadKey, thread] of Object.entries(input.threads)) {
    const annotations = thread.annotations.filter(
      (entry) =>
        !state.removedAnnotations.has(annotationToken(threadKey, entry.id)),
    );
    if (annotations.length === 0 && thread.drafts.length === 0) continue;
    threads[threadKey] = { annotations, drafts: thread.drafts };
  }
  return { version: REVIEW_SESSION_STORAGE_VERSION, threads };
}

async function writeReviewChanges(state: EnvironmentPersistence): Promise<void> {
  const { environmentId, generation, clearPending } = state;
  const key = reviewSessionStorageKey(environmentId);
  const baseline = state.baseline;
  const local = pruneReviewEnvironmentState(buildEnvironmentState(environmentId));
  const current = () => environmentPersistences.get(environmentId) === state &&
    generation === state.generation;
  const write = async () => {
    if (!current()) return;
    const merged = clearPending ? local : applyPageChanges(
      parseReviewEnvironmentState(environmentId, await Storage.getItem(key)),
      baseline, local,
    );
    if (!current()) return;
    const filtered = filterDeletedAnnotations(state, merged);
    const payload = serializeReviewEnvironmentState(filtered);
    if (payload === null) await Storage.removeItem(key);
    else await Storage.setItem(key, payload);
    if (current()) {
      if (clearPending) state.baseline = local;
      else state.baseline = applyWrittenChanges(state.baseline, baseline, local);
      state.clearPending = false;
    }
  };
  const locks = (globalThis as {
    navigator?: { locks?: { request(name: string, fn: () => Promise<void>): Promise<void> } };
  }).navigator?.locks;
  if (locks?.request) await locks.request(key, write);
  else await write();
}

function applyEnvironmentState(
  environmentId: string,
  state: PersistedReviewEnvironmentState,
): void {
  for (const key of [...annotationsByThread.keys()]) {
    const decoded = parseThreadStoreKey(key);
    if (decoded?.[0] === environmentId) annotationsByThread.delete(key);
  }
  for (const [key, draft] of [...draftsByScope]) {
    if (draft.environmentId === environmentId) draftsByScope.delete(key);
  }
  for (const key of [...threadRecency.keys()]) {
    if (parseThreadStoreKey(key)?.[0] === environmentId) threadRecency.delete(key);
  }
  for (const [threadKey, thread] of Object.entries(state.threads)) {
    const decoded = parseThreadStoreKey(threadKey);
    if (decoded === null || decoded[0] !== environmentId) continue;
    touchThread(threadKey);
    if (thread.annotations.length > 0) {
      annotationsByThread.set(
        threadKey,
        thread.annotations.map(cloneAnnotation),
      );
    }
    for (const draft of thread.drafts) {
      draftsByScope.set(draftStoreKey(draft), cloneDraft(draft));
    }
  }
}

function mergeEnvironmentStates(
  persisted: PersistedReviewEnvironmentState,
  local: PersistedReviewEnvironmentState,
): PersistedReviewEnvironmentState {
  const threads: Record<string, PersistedReviewThreadState> = {};
  for (const [key, thread] of Object.entries(persisted.threads)) {
    threads[key] = {
      annotations: [...thread.annotations],
      drafts: [...thread.drafts],
    };
  }
  for (const [key, thread] of Object.entries(local.threads)) {
    const existing = threads[key];
    if (existing === undefined) {
      threads[key] = {
        annotations: [...thread.annotations],
        drafts: [...thread.drafts],
      };
      continue;
    }
    const annotationsById = new Map(
      existing.annotations.map((entry) => [entry.id, entry] as const),
    );
    for (const entry of thread.annotations) annotationsById.set(entry.id, entry);
    const draftsByKey = new Map(
      existing.drafts.map((entry) => [draftStoreKey(entry), entry] as const),
    );
    for (const entry of thread.drafts) {
      const keyOfDraft = draftStoreKey(entry);
      draftsByKey.delete(keyOfDraft);
      draftsByKey.set(keyOfDraft, entry);
    }
    threads[key] = {
      annotations: [...annotationsById.values()],
      drafts: [...draftsByKey.values()],
    };
  }
  return pruneReviewEnvironmentState({
    version: REVIEW_SESSION_STORAGE_VERSION,
    threads,
  });
}

function hydrateEnvironment(state: EnvironmentPersistence): Promise<void> {
  if (state.hydrated) return Promise.resolve();
  if (state.hydrating !== null) return state.hydrating;
  const environmentId = state.environmentId;
  const generation = state.generation;
  let promise: Promise<void>;
  promise = (async () => {
    let raw: string | null = null;
    try {
      raw = await Storage.getItem(reviewSessionStorageKey(environmentId));
    } catch {
      raw = null;
    }
    if (
      environmentPersistences.get(environmentId) !== state ||
      state.generation !== generation ||
      state.hydrated
    ) {
      return;
    }
    let persisted = emptyReviewEnvironmentState();
    try {
      persisted = parseReviewEnvironmentState(environmentId, raw);
    } catch {
      persisted = emptyReviewEnvironmentState();
    }
    const threads: Record<string, PersistedReviewThreadState> = {};
    state.baseline = persisted;
    for (const [threadKey, thread] of Object.entries(persisted.threads)) {
      const annotations = thread.annotations.filter(
        (entry) =>
          !state.removedAnnotations.has(`${threadKey}\u0000${entry.id}`),
      );
      const drafts = thread.drafts.filter(
        (entry) => !state.removedDrafts.has(draftStoreKey(entry)),
      );
      if (annotations.length === 0 && drafts.length === 0) continue;
      threads[threadKey] = { annotations, drafts };
    }
    state.removedDrafts.clear();
    const filtered = pruneReviewEnvironmentState({
      version: REVIEW_SESSION_STORAGE_VERSION,
      threads,
    });
    const local = buildEnvironmentState(environmentId);
    applyEnvironmentState(
      environmentId,
      mergeEnvironmentStates(filtered, local),
    );
    state.hydrated = true;
  })().finally(() => {
    if (state.hydrating === promise) state.hydrating = null;
  });
  state.hydrating = promise;
  return promise;
}

type ReviewWriteStatus = "idle" | "saving" | "failed";

export function reviewWriteStatus(environmentId: string | null): ReviewWriteStatus {
  return environmentId ? getEnvironmentPersistence(environmentId).writeStatus() : "idle";
}

function persistEnvironment(environmentId: string): Promise<void> {
  ensureStorageSubscription();
  const state = getEnvironmentPersistence(environmentId);
  state.revision += 1;
  if (state.persisting) return state.writeChain;
  state.persisting = true;
  state.writeStatus.set("saving");
  const chain = state.writeChain
    .catch(() => undefined)
    .then(async () => {
      let failed = false;
      try {
        await hydrateEnvironment(state);
        while (
          environmentPersistences.get(environmentId) === state &&
          state.persistedRevision !== state.revision
        ) {
          const targetRevision = state.revision;
          try {
            await writeReviewChanges(state);
            failed = false;
          } catch {
            failed = true;
          }
          state.persistedRevision = targetRevision;
        }
      } catch {
        failed = true;
      } finally {
        state.persisting = false;
        state.writeStatus.set(failed ? "failed" : "idle");
      }
    });
  state.writeChain = chain;
  return chain;
}

/** Loads persisted annotations and drafts for one environment into memory. */
export function hydrateReviewSession(environmentId: string): Promise<void> {
  if (environmentId === "") return Promise.resolve();
  ensureStorageSubscription();
  return hydrateEnvironment(getEnvironmentPersistence(environmentId));
}

/** Returns confirmed annotations belonging to exactly this environment and thread. */
export function listReviewSessionAnnotations(
  environmentId: string,
  threadId: string,
): ReviewAnnotation[] {
  const annotations = annotationsByThread.get(
    threadStoreKey(environmentId, threadId),
  );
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
export function saveReviewSessionAnnotation(
  annotation: ReviewAnnotation,
): Promise<void> {
  const copy = parseReviewAnnotationValue(annotation);
  if (copy === null) return Promise.resolve();
  const environmentId = copy.context.environmentId;
  const threadId = copy.context.threadId;
  if (environmentId === "" || threadId === "") return Promise.resolve();
  const key = threadStoreKey(environmentId, threadId);
  const existing = annotationsByThread.get(key) ?? [];
  const index = existing.findIndex((entry) => entry.id === copy.id);
  let next: ReviewAnnotation[];
  if (index >= 0) {
    next = existing.slice();
    next[index] = copy;
  } else {
    next = [...existing, copy];
  }
  if (next.length > MAX_REVIEW_ANNOTATIONS_PER_THREAD) {
    next = next.slice(-MAX_REVIEW_ANNOTATIONS_PER_THREAD);
  }
  annotationsByThread.set(key, next);
  touchThread(key);
  const state = getEnvironmentPersistence(environmentId);
  state.forgotten = false;
  state.removedAnnotations.delete(annotationToken(key, copy.id));
  return persistEnvironment(environmentId);
}

/** Removes only the listed confirmed annotations from one environment/thread bucket. */
export function removeReviewSessionAnnotations(
  environmentId: string,
  threadId: string,
  ids: Iterable<string>,
): Promise<void> {
  const removed = new Set(ids);
  if (environmentId === "" || threadId === "" || removed.size === 0) {
    return Promise.resolve();
  }
  const key = threadStoreKey(environmentId, threadId);
  const existing = annotationsByThread.get(key);
  if (existing !== undefined) {
    const next = existing.filter((annotation) => !removed.has(annotation.id));
    if (next.length === 0) annotationsByThread.delete(key);
    else annotationsByThread.set(key, next);
  }
  const state = getEnvironmentPersistence(environmentId);
  state.forgotten = false;
  for (const id of removed) {
    rememberDeletedAnnotation(state, annotationToken(key, id));
  }
  return persistEnvironment(environmentId);
}

/**
 * Saves draft text plus its quoted-line anchor for one context/repository scope.
 * Replaces only the matching scope; other threads, contexts and repository filters
 * keep their own drafts.
 */
export function saveReviewSessionDraft(
  draft: ReviewSessionDraft,
): Promise<void> {
  const copy = parseReviewSessionDraftValue(draft);
  if (copy === null) return Promise.resolve();
  const environmentId = copy.environmentId;
  const threadId = copy.threadId;
  const key = draftStoreKey(copy);
  draftsByScope.delete(key);
  draftsByScope.set(key, copy);
  let count = 0;
  const matchingKeys: string[] = [];
  for (const draftKey of draftsByScope.keys()) {
    const entry = draftsByScope.get(draftKey);
    if (entry === undefined) continue;
    if (entry.environmentId === environmentId && entry.threadId === threadId) {
      matchingKeys.push(draftKey);
      count += 1;
    }
  }
  if (count > MAX_REVIEW_DRAFTS_PER_THREAD) {
    for (const oldKey of matchingKeys.slice(0, count - MAX_REVIEW_DRAFTS_PER_THREAD)) {
      draftsByScope.delete(oldKey);
    }
  }
  touchThread(threadStoreKey(environmentId, threadId));
  const state = getEnvironmentPersistence(environmentId);
  state.forgotten = false;
  state.removedDrafts.delete(key);
  return persistEnvironment(environmentId);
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
export function removeReviewSessionDraft(
  key: ReviewSessionDraftKey,
): Promise<void> {
  const storeKey = draftStoreKey(key);
  draftsByScope.delete(storeKey);
  if (key.environmentId === "" || key.threadId === "") return Promise.resolve();
  const state = getEnvironmentPersistence(key.environmentId);
  state.forgotten = false;
  if (!state.hydrated) state.removedDrafts.add(storeKey);
  return persistEnvironment(key.environmentId);
}

export function forgetReviewEnvironment(environmentId: string): Promise<void> {
  if (environmentId === "") return Promise.resolve();
  clearEnvironmentMemory(environmentId);
  const state = getEnvironmentPersistence(environmentId);
  state.generation += 1;
  state.clearPending = true;
  state.forgotten = true;
  state.hydrated = true;
  state.hydrating = null;
  state.removedAnnotations.clear();
  state.removedDrafts.clear();
  return persistEnvironment(environmentId);
}

/** Test-only reset of the in-memory store; persisted Storage entries remain. */
export function resetReviewSessionStore(): void {
  releaseStorageSubscription();
  for (const state of environmentPersistences.values()) {
    state.generation += 1;
    state.hydrated = true;
    state.hydrating = null;
  }
  environmentPersistences.clear();
  environmentListeners.clear();
  annotationsByThread.clear();
  draftsByScope.clear();
  threadRecency.clear();
  threadRecencyCounter = 0;
}

// The persistence listeners outlive the inspector and its tabs.
onEnvironmentForgotten((environmentId) => {
  void forgetReviewEnvironment(environmentId);
});
