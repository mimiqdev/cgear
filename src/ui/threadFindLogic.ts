// Upstream reference: /tmp/t3code@739704f1
// - apps/server/src/orchestration-v2/ThreadFind.ts
// - apps/web/src/components/chat/ThreadFindBar.tsx

import type { TurnItem, TurnItemId } from "../contracts";

export interface ThreadFindEntry {
  readonly itemId: TurnItemId;
  readonly segmentKey: string;
  readonly role: TurnItem["type"];
  readonly text: string;
  readonly normalizedText: string;
}

export interface ThreadFindMatch {
  readonly itemId: TurnItemId;
  readonly segmentKey: string;
  readonly occurrenceCount: number;
  readonly firstOffset: number;
  readonly matchLength: number;
}

export interface ThreadFindState {
  readonly query: string;
  readonly matches: readonly ThreadFindMatch[];
  readonly totalOccurrences: number;
  readonly activeIndex: number;
}

function safeFormatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractToolInputText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const preferred: string[] = [];
    for (const key of ["title", "summary", "description", "command", "cmd", "path", "file_path", "filePath", "pattern", "query"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") {
        preferred.push(value);
      }
    }
    if (preferred.length > 0) {
      return `${preferred.join("\n")}\n${safeFormatValue(input)}`;
    }
  }
  return safeFormatValue(input);
}

const searchTextCache = new WeakMap<TurnItem, string>();
const normalizedTextCache = new WeakMap<TurnItem, { text: string; normalizedText: string }>();

/**
 * Extracts searchable plain text from a visible `TurnItem` (user prompts, assistant replies,
 * reasoning, tool call titles/summaries/inputs/outputs, runtime requests, plans/notes, errors).
 * Cached by `TurnItem` object reference so streaming updates never re-stringify unchanged items.
 */
export function extractTurnItemSearchText(item: TurnItem): string {
  const cached = searchTextCache.get(item);
  if (cached !== undefined) return cached;
  let text: string;
  switch (item.type) {
    case "user_message":
      text = [item.text, ...(item.attachments ?? []).map((att) => att.name)].join("\n");
      break;
    case "assistant_message":
    case "reasoning":
      text = item.text;
      break;
    case "tool_call":
      text = [
        item.toolName,
        extractToolInputText(item.input),
        item.output === undefined ? "" : safeFormatValue(item.output),
      ].join("\n");
      break;
    case "runtime_request": {
      const parts = [item.prompt ?? "", item.reason ?? ""];
      for (const question of item.questions ?? []) {
        parts.push(question.header, question.question);
        for (const option of question.options) {
          parts.push(option.label, option.description);
        }
      }
      if (item.answers !== undefined) parts.push(safeFormatValue(item.answers));
      text = parts.join("\n");
      break;
    }
    case "error":
      text = [item.message, item.code ?? ""].join("\n");
      break;
    case "system_note":
      text = item.message;
      break;
    case "secret_request":
      text = [item.label, item.reason, item.kind ?? ""].join("\n");
      break;
  }
  searchTextCache.set(item, text);
  return text;
}

/** Maps each `TurnItemId` to the timeline `List` segment key that contains it. */
export function buildSegmentKeyByItemId(
  segments: readonly {
    readonly key: string;
    readonly items?: readonly { readonly id: TurnItemId }[];
    readonly item?: { readonly id: TurnItemId };
    readonly notifications?: readonly { readonly id: TurnItemId }[];
  }[],
): Map<TurnItemId, string> {
  const map = new Map<TurnItemId, string>();
  for (const segment of segments) {
    if (segment.item !== undefined) {
      map.set(segment.item.id, segment.key);
    }
    if (segment.items !== undefined) {
      for (const item of segment.items) {
        map.set(item.id, segment.key);
      }
    }
    if (segment.notifications !== undefined) {
      for (const notification of segment.notifications) {
        map.set(notification.id, segment.key);
      }
    }
  }
  return map;
}

export interface IndexTurnItemsOptions {
  readonly segmentKeyByItemId?: ReadonlyMap<TurnItemId, string>;
  readonly getItemText?: (item: TurnItem) => string;
}

/** Indexes visible turn items into normalized entries for fast repeated substring search. */
export function indexTurnItems(
  items: readonly TurnItem[],
  options?: IndexTurnItemsOptions,
): ThreadFindEntry[] {
  const segmentKeys = options?.segmentKeyByItemId;
  const getText = options?.getItemText ?? extractTurnItemSearchText;
  const entries: ThreadFindEntry[] = [];
  for (const item of items) {
    const text = getText(item);
    let cached = normalizedTextCache.get(item);
    if (cached === undefined || cached.text !== text) {
      cached = { text, normalizedText: text.toLowerCase() };
      normalizedTextCache.set(item, cached);
    }
    entries.push({
      itemId: item.id,
      segmentKey: segmentKeys?.get(item.id) ?? item.id,
      role: item.type,
      text: cached.text,
      normalizedText: cached.normalizedText,
    });
  }
  return entries;
}

function countOccurrences(haystack: string, needle: string): { count: number; firstOffset: number } {
  if (needle === "") return { count: 0, firstOffset: -1 };
  let count = 0;
  let firstOffset = -1;
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) break;
    if (firstOffset < 0) firstOffset = found;
    count += 1;
    cursor = found + Math.max(needle.length, 1);
  }
  return { count, firstOffset };
}

/** Case-insensitive substring search over indexed thread entries. */
export function findMatches(
  entries: readonly ThreadFindEntry[],
  rawQuery: string,
): ThreadFindMatch[] {
  const needle = rawQuery.trim().toLowerCase();
  if (needle === "") return [];
  const matches: ThreadFindMatch[] = [];
  for (const entry of entries) {
    const { count, firstOffset } = countOccurrences(entry.normalizedText, needle);
    if (count > 0) {
      matches.push({
        itemId: entry.itemId,
        segmentKey: entry.segmentKey,
        occurrenceCount: count,
        firstOffset,
        matchLength: needle.length,
      });
    }
  }
  return matches;
}

export function clampMatchIndex(index: number, matchCount: number): number {
  if (matchCount <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), matchCount - 1);
}

export function nextMatchIndex(currentIndex: number, matchCount: number): number {
  if (matchCount <= 0) return 0;
  return (clampMatchIndex(currentIndex, matchCount) + 1) % matchCount;
}

export function prevMatchIndex(currentIndex: number, matchCount: number): number {
  if (matchCount <= 0) return 0;
  return (clampMatchIndex(currentIndex, matchCount) - 1 + matchCount) % matchCount;
}

export function nextMatch(state: ThreadFindState): ThreadFindState {
  if (state.matches.length === 0) return state;
  return {
    ...state,
    activeIndex: nextMatchIndex(state.activeIndex, state.matches.length),
  };
}

export function prevMatch(state: ThreadFindState): ThreadFindState {
  if (state.matches.length === 0) return state;
  return {
    ...state,
    activeIndex: prevMatchIndex(state.activeIndex, state.matches.length),
  };
}

export function createThreadFindState(
  query: string,
  entries: readonly ThreadFindEntry[],
  requestedIndex: number = 0,
): ThreadFindState {
  const matches = findMatches(entries, query);
  const totalOccurrences = matches.reduce((sum, match) => sum + match.occurrenceCount, 0);
  return {
    query,
    matches,
    totalOccurrences,
    activeIndex: clampMatchIndex(requestedIndex, matches.length),
  };
}

export function activeMatch(state: ThreadFindState): ThreadFindMatch | null {
  if (state.matches.length === 0) return null;
  return state.matches[clampMatchIndex(state.activeIndex, state.matches.length)] ?? null;
}

export function resolveTargetSegmentKey(
  match: ThreadFindMatch | null,
  segmentKeyByItemId: ReadonlyMap<TurnItemId, string>,
): string | null {
  if (match === null) return null;
  return segmentKeyByItemId.get(match.itemId) ?? match.segmentKey;
}

/** Formats the compact counter shown inside `ThreadFindBar` (`"3 / 12"`, `"0 results"`, or `""`). */
export function formatThreadFindCount(
  activeIndex: number,
  matchCount: number,
  hasQuery: boolean,
): string {
  if (!hasQuery) return "";
  if (matchCount <= 0) return "0 results";
  return `${clampMatchIndex(activeIndex, matchCount) + 1} / ${matchCount}`;
}
