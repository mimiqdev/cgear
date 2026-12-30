import { onEnvironmentForgotten } from "../runtime/storage";
import type { EntryFilterMode, FilesSearchMode } from "./filesSearch";

/**
 * What the user set up in the Files tab tree and search, kept outside the
 * component so switching right-panel tabs, closing the panel, or moving between
 * inline and overlay layouts does not lose it. Only intent is kept: directory
 * listings and search results are fetched again on restore.
 */
export interface FilesViewState {
  readonly expandedDirs: readonly string[];
  readonly selectedTreeId: string | null;
  readonly searchQuery: string;
  readonly searchMode: FilesSearchMode;
  readonly entryMode: EntryFilterMode;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
  /** Whether results (or an error) were showing, so restore runs the search again. */
  readonly searchShown: boolean;
  readonly highlightKey: string | null;
  readonly highlightIndex: number | null;
  readonly collapsedSearchGroups: readonly string[];
  readonly visibleMatchCount: number;
}

export const FILES_VIEW_STATE_LIMIT = 32;

interface Entry {
  readonly environmentId: string;
  readonly state: FilesViewState;
}

// Insertion order is recency order: the oldest entry is evicted first.
const entries = new Map<string, Entry>();

function entryKey(
  environmentId: string,
  threadId: string,
  projectId?: string | null,
): string {
  const parts =
    projectId !== undefined && projectId !== null && projectId !== ""
      ? [environmentId, threadId, projectId]
      : [environmentId, threadId];
  return JSON.stringify(parts);
}

export function isDefaultFilesViewState(state: FilesViewState): boolean {
  return (
    state.expandedDirs.length === 0 &&
    state.selectedTreeId === null &&
    state.searchQuery === "" &&
    state.searchMode === "files" &&
    state.entryMode === "all" &&
    !state.caseSensitive &&
    !state.wholeWord &&
    !state.regex &&
    !state.searchShown
  );
}

export function rememberFilesViewState(
  environmentId: string,
  threadId: string,
  state: FilesViewState,
  projectId?: string | null,
): void {
  if (environmentId === "" || threadId === "") return;
  const key = entryKey(environmentId, threadId, projectId);
  entries.delete(key);
  if (isDefaultFilesViewState(state)) return;
  entries.set(key, { environmentId, state });
  while (entries.size > FILES_VIEW_STATE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function recallFilesViewState(
  environmentId: string,
  threadId: string,
  projectId?: string | null,
): FilesViewState | null {
  return entries.get(entryKey(environmentId, threadId, projectId))?.state ?? null;
}

export function forgetFilesViewEnvironment(environmentId: string): void {
  for (const [key, entry] of entries) {
    if (entry.environmentId === environmentId) entries.delete(key);
  }
}

onEnvironmentForgotten((environmentId) => {
  forgetFilesViewEnvironment(environmentId);
});
