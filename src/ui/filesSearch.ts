import type {
  FileEntryMatch,
  FileEntryFilter,
  FileSearchMatch,
  FileSearchMatchRange,
  IgnoredFileEntry,
} from "../contracts";

export type FilesSearchMode = "files" | "content" | "ignored";

export interface FilesSearchOptions {
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

export type EntryFilterMode = "all" | "file" | "directory" | "image";

export interface FilesSearchRequest {
  readonly entryFilter?: FileEntryFilter;
  readonly mode: FilesSearchMode;
  readonly query: string;
  readonly key: string;
  readonly contentOptions: FilesSearchOptions;
}

export type FilesSearchOutcome =
  | {
      readonly kind: "files";
      readonly requestKey: string;
      readonly query: string;
      readonly matches: readonly FileEntryMatch[];
      readonly truncated: boolean;
    }
  | {
      readonly kind: "content";
      readonly requestKey: string;
      readonly query: string;
      readonly matches: readonly FileSearchMatch[];
      readonly regexFallbackError?: string;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "ignored";
      readonly requestKey: string;
      readonly query: string;
      readonly files: readonly IgnoredFileEntry[];
      readonly truncated: boolean;
    };

export interface SearchPreviewSegment {
  readonly text: string;
  readonly highlighted: boolean;
  readonly start: number;
  readonly end: number;
}

/** A file path as content search groups it: the file name, then its folder. */
export function splitSearchPath(path: string): {
  readonly name: string;
  readonly directory: string;
} {
  const separator = path.lastIndexOf("/");
  return separator === -1
    ? { name: path, directory: "" }
    : { name: path.slice(separator + 1), directory: path.slice(0, separator) };
}

export interface ContentSearchGroup<A> {
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly matches: ReadonlyArray<{
    readonly match: A;
    readonly resultIndex: number;
  }>;
}

/** Full result-set match counts by file, independent of the visible window. */
export function contentMatchCountsByPath<A extends { readonly path: string }>(
  matches: ReadonlyArray<A>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const match of matches) {
    counts.set(match.path, (counts.get(match.path) ?? 0) + 1);
  }
  return counts;
}

/** Matches grouped under their file, files in first-match order. */
export function groupContentMatches<A extends { readonly path: string }>(
  matches: ReadonlyArray<A>,
): ReadonlyArray<ContentSearchGroup<A>> {
  const groups = new Map<
    string,
    Array<{ readonly match: A; readonly resultIndex: number }>
  >();
  matches.forEach((match, resultIndex) => {
    const group = groups.get(match.path);
    if (group !== undefined) group.push({ match, resultIndex });
    else groups.set(match.path, [{ match, resultIndex }]);
  });
  return [...groups].map(([path, grouped]) => ({
    path,
    ...splitSearchPath(path),
    matches: grouped,
  }));
}

export interface LineSelection {
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

export const ENTRY_SEARCH_LIMIT = 80;
export const IGNORED_FILES_LIMIT = 200;
export const VISIBLE_MATCH_WINDOW = 100;
export const SEARCH_LOAD_MORE_THRESHOLD = 80;
export const MIN_LINE_NUMBER_COLUMN_WIDTH = 40;
export const LINE_NUMBER_DIGIT_WIDTH = 7;
export const LINE_NUMBER_COLUMN_PADDING = 4;
// Matches the preview lengths the server returns; longer lines stay unhighlighted.
export const MAX_HIGHLIGHTED_PREVIEW_CHARS = 1_000;
export const MAX_HIGHLIGHT_RANGES = 50;

export function normalizeSearchQuery(query: string): string {
  return query.trim();
}

export function buildFilesSearchRequest(input: {
  readonly mode: FilesSearchMode;
  readonly query: string;
  readonly options: FilesSearchOptions;
  readonly entryMode?: EntryFilterMode;
}): FilesSearchRequest | null {
  const query = normalizeSearchQuery(input.query);
  if (query === "" && input.mode !== "ignored") return null;
  const contentOptions: FilesSearchOptions = {
    caseSensitive: input.mode === "content" ? input.options.caseSensitive : false,
    wholeWord: input.mode === "content" ? input.options.wholeWord : false,
    regex: input.mode === "content" ? input.options.regex : false,
  };
  const mode = input.mode === "files" ? input.entryMode : undefined;
  const entryFilter: FileEntryFilter | null = mode === "image" ? { imageOnly: true }
    : mode === "file" || mode === "directory" ? { kind: mode } : null;
  const key = JSON.stringify([
    input.mode,
    query,
    input.mode === "content"
      ? [
          contentOptions.caseSensitive,
          contentOptions.wholeWord,
          contentOptions.regex,
        ]
      : entryFilter,
  ]);
  return { mode: input.mode, query, key, contentOptions, ...(entryFilter ? { entryFilter } : {}) };
}

// Wire ranges are UTF-16 offsets within the returned preview, including ellipses.
export function buildSearchPreviewSegments(
  preview: string,
  ranges: readonly FileSearchMatchRange[] | undefined,
): SearchPreviewSegment[] {
  if (preview === "") return [];
  const plain = (): SearchPreviewSegment[] => [
    { text: preview, highlighted: false, start: 0, end: preview.length },
  ];
  if (
    ranges === undefined ||
    ranges.length === 0 ||
    preview.length > MAX_HIGHLIGHTED_PREVIEW_CHARS
  ) {
    return plain();
  }

  const splitsPair = (index: number) =>
    preview.charCodeAt(index - 1) >= 0xd800 && preview.charCodeAt(index - 1) <= 0xdbff &&
    preview.charCodeAt(index) >= 0xdc00 && preview.charCodeAt(index) <= 0xdfff;
  const normalized: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    if (normalized.length >= MAX_HIGHLIGHT_RANGES) break;
    if (range === null || range === undefined) continue;
    const rawStart = range.start;
    const rawEnd = range.end;
    if (
      typeof rawStart !== "number" ||
      typeof rawEnd !== "number" ||
      !Number.isFinite(rawStart) ||
      !Number.isFinite(rawEnd)
    ) {
      continue;
    }
    let start = Math.trunc(rawStart);
    let end = Math.trunc(rawEnd);
    if (start < 0) start = 0;
    if (end > preview.length) end = preview.length;
    if (start >= end || end <= 0 || start >= preview.length) continue;
    if (!splitsPair(start) && !splitsPair(end)) normalized.push({ start, end });
  }
  if (normalized.length === 0) return plain();

  normalized.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of normalized) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && range.start <= previous.end) {
      if (range.end > previous.end) previous.end = range.end;
    } else {
      merged.push({ ...range });
    }
  }

  const segments: SearchPreviewSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({
        text: preview.slice(cursor, range.start),
        highlighted: false,
        start: cursor,
        end: range.start,
      });
    }
    segments.push({
      text: preview.slice(range.start, range.end),
      highlighted: true,
      start: range.start,
      end: range.end,
    });
    cursor = range.end;
  }
  if (cursor < preview.length) {
    segments.push({
      text: preview.slice(cursor),
      highlighted: false,
      start: cursor,
      end: preview.length,
    });
  }
  return segments;
}

export function countTextLines(text: string): number {
  if (text === "") return 1;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

export function resolveLineSelection(text: string, requestedLine: number): LineSelection {
  const totalLines = countTextLines(text);
  const parsed = Number.isFinite(requestedLine) ? Math.trunc(requestedLine) : 1;
  const line = Math.min(totalLines, Math.max(1, parsed));
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf("\n", start);
    start = next === -1 ? text.length : next + 1;
  }
  const nextNewline = text.indexOf("\n", start);
  let end = nextNewline === -1 ? text.length : nextNewline;
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
  return { line, start, end };
}

export function nextVisibleMatchWindow(current: number): number {
  const base = Number.isFinite(current)
    ? Math.max(VISIBLE_MATCH_WINDOW, Math.trunc(current))
    : VISIBLE_MATCH_WINDOW;
  return base + VISIBLE_MATCH_WINDOW;
}

export function visibleMatchWindowForSelection(
  current: number,
  selectedIndex: number,
): number {
  const base = Number.isFinite(current)
    ? Math.max(VISIBLE_MATCH_WINDOW, Math.trunc(current))
    : VISIBLE_MATCH_WINDOW;
  const selected = Number.isFinite(selectedIndex)
    ? Math.max(0, Math.trunc(selectedIndex))
    : 0;
  return selected >= base ? selected + VISIBLE_MATCH_WINDOW : base;
}

export function shouldLoadMoreContentMatches(input: {
  readonly offsetY: number;
  readonly viewportHeight: number;
  readonly contentHeight: number;
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly threshold?: number;
}): boolean {
  if (input.totalCount <= input.visibleCount) return false;
  if (
    !Number.isFinite(input.offsetY) ||
    !Number.isFinite(input.viewportHeight) ||
    !Number.isFinite(input.contentHeight) ||
    input.viewportHeight <= 0 ||
    input.contentHeight <= 0
  ) {
    return false;
  }
  const threshold = input.threshold ?? SEARCH_LOAD_MORE_THRESHOLD;
  return input.contentHeight - (input.offsetY + input.viewportHeight) <= threshold;
}

export function moveSearchHighlight(
  current: number | null,
  delta: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  if (
    current === null ||
    !Number.isFinite(current) ||
    current < 0 ||
    current >= count
  ) {
    return step < 0 ? count - 1 : 0;
  }
  return ((Math.trunc(current) + step) % count + count) % count;
}

export function resolveSearchHighlightIndex(
  current: number | null,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (current === null || !Number.isFinite(current)) return 0;
  return Math.min(count - 1, Math.max(0, Math.trunc(current)));
}

export function contentLineNumberColumnWidth(
  matches: ReadonlyArray<{ readonly line: number }>,
): number {
  let maxDigits = 1;
  for (const match of matches) {
    const line = Number.isFinite(match.line)
      ? Math.max(1, Math.trunc(match.line))
      : 1;
    const digits = String(line).length;
    if (digits > maxDigits) maxDigits = digits;
  }
  return Math.max(
    MIN_LINE_NUMBER_COLUMN_WIDTH,
    maxDigits * LINE_NUMBER_DIGIT_WIDTH + LINE_NUMBER_COLUMN_PADDING,
  );
}

export function contentSearchFileCount<
  A extends { readonly path: string },
>(matches: ReadonlyArray<A>): number {
  const paths = new Set<string>();
  for (const match of matches) paths.add(match.path);
  return paths.size;
}

export function formatByteLength(bytes: number): string {
  const value = Number.isFinite(bytes) ? Math.max(0, Math.trunc(bytes)) : 0;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let amount = value;
  let unitIndex = 0;
  while (amount >= 1024 && unitIndex < units.length) {
    amount /= 1024;
    unitIndex += 1;
  }
  const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  const fixed = amount.toFixed(digits);
  const rounded = digits === 0 ? fixed : fixed.replace(/\.?0+$/, "");
  return `${rounded} ${units[unitIndex - 1] ?? "TB"}`;
}
