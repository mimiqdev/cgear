import { Storage } from "nsh";
import { draftKey, draftPrefix } from "../runtime/storage";

import type { EnvironmentId, ThreadId } from "../contracts";

export const MAX_SENT_HISTORY = 50;

export type ComposerStorageKind = "stash" | "history" | "selection";

export interface SelectionRange {
  start: number;
  end: number;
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
  stashedDrafts: string[];
  stashLoaded: boolean;
  stashDirty: boolean;
  sentHistory: string[];
  historyLoaded: boolean;
  historyDirty: boolean;
  selection: SelectionRange | null;
  selectionLoaded: boolean;
  selectionDirty: boolean;
  focused: boolean;
  historyIndex: number;
  historyDraft: string;
  attachPanelOpen: boolean;
  attachTab: "file" | "image";
  attachFilePath: string;
  attachImageName: string;
  attachImageData: string;
  stashPanelOpen: boolean;
  runningSendMode: "steer" | "queue";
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

function createEmptySnapshot(): ComposerContextSnapshot {
  return {
    stashedDrafts: [],
    stashLoaded: false,
    stashDirty: false,
    sentHistory: [],
    historyLoaded: false,
    historyDirty: false,
    selection: null,
    selectionLoaded: false,
    selectionDirty: false,
    focused: false,
    historyIndex: -1,
    historyDraft: "",
    attachPanelOpen: false,
    attachTab: "file",
    attachFilePath: "",
    attachImageName: "",
    attachImageData: "",
    stashPanelOpen: false,
    runningSendMode: "steer",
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
  kind: "stash" | "history",
  contextKey: string,
  values: readonly string[],
): void {
  const snapshot = getComposerSnapshot(registry, contextKey);
  const copy = values.slice();
  if (kind === "stash") {
    snapshot.stashedDrafts = copy;
    snapshot.stashLoaded = true;
    snapshot.stashDirty = true;
  } else {
    snapshot.sentHistory = copy;
    snapshot.historyLoaded = true;
    snapshot.historyDirty = true;
  }
  writeStorageItem(
    composerStorageKey(kind, contextKey),
    copy.length === 0 ? null : JSON.stringify(copy),
  );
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
        snapshot.stashedDrafts = parseComposerList(raw);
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
