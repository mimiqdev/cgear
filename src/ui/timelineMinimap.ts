import type { TurnItem, TurnItemId } from "../contracts";

export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_MARK_SPACING = 5;
export const TIMELINE_MINIMAP_TARGET_OFFSET = 24;
export const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;
export const TIMELINE_MINIMAP_MIN_HEIGHT = 64;
export const TIMELINE_MINIMAP_DEFAULT_MAX_HEIGHT = 360;
// Matches upstream `calc(100% - 14.75rem)` so endpoint previews stay inside the timeline pane.
export const TIMELINE_MINIMAP_VERTICAL_CHROME = 236;
export const TIMELINE_MINIMAP_MAX_PREVIEW_CHARS = 1500;

export interface TimelineMinimapItem {
  readonly id: TurnItemId;
  readonly itemIndex: number;
  readonly userText: string;
  readonly assistantText: string | null;
}

export interface TimelineMinimapPreview {
  readonly id: TurnItemId;
  readonly userText: string;
  readonly assistantText: string | null;
}

export interface TimelineMinimapMark {
  readonly index: number;
  readonly key: string;
  readonly topPercent: number;
  readonly itemIndices: readonly number[];
  readonly itemIds: readonly TurnItemId[];
  readonly primaryItemIndex: number;
  readonly count: number;
}

export interface TimelineVisibleRange {
  readonly start: number | null;
  readonly end: number | null;
}

function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function boundPreviewText(text: string, maxChars = TIMELINE_MINIMAP_MAX_PREVIEW_CHARS): string {
  if (text.length <= maxChars) return text;
  const cut = splitsSurrogatePair(text, maxChars) ? maxChars - 1 : maxChars;
  return text.slice(0, cut);
}

/**
 * Strip common Markdown formatting into a compact single-line preview without pulling in
 * a DOM or full remark/hast parser. Bounded before scanning so huge replies stay cheap.
 */
export function markdownToPreviewText(
  markdown: string | null,
  maxChars = TIMELINE_MINIMAP_MAX_PREVIEW_CHARS,
): string | null {
  if (markdown === null) return null;
  let text = boundPreviewText(markdown, maxChars);
  // Remove fenced code block markers while keeping their content readable.
  text = text.replace(/```[^\r\n]*/g, " ");
  text = text.replace(/~~~[^\r\n]*/g, " ");
  // Strip GitHub alert callout markers at line starts (e.g. `> [!NOTE]`).
  text = text.replace(/(^|\r?\n)[ \t]*>[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?=\r?\n|$)/gi, "$1");
  // Unwrap Markdown images and links to their readable labels.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Drop blockquote markers, heading prefixes, horizontal rules, and list bullets.
  text = text.replace(/(^|\r?\n)[ \t]*>+[ \t]?/g, "$1");
  text = text.replace(/(^|\r?\n)[ \t]*#{1,6}[ \t]+/g, "$1");
  text = text.replace(/(^|\r?\n)[ \t]*(?:[-*+]|(?:\d+\.))[ \t]+/g, "$1");
  // Keep inline code text without backticks and unwrap emphasis/strikethrough.
  text = text.replace(/`([^`]*)`/g, "$1");
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/~~(.*?)~~/g, "$1");
  text = text.replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/g, "$1$2");
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
  // Collapse whitespace.
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? boundPreviewText(collapsed, maxChars) : null;
}

function summarizeUserItemText(item: Extract<TurnItem, { type: "user_message" }>): string {
  const trimmed = item.text.trim();
  if (trimmed !== "") return item.text;
  const attachments = item.attachments ?? [];
  if (attachments.length === 1) return attachments[0]!.name;
  if (attachments.length > 1) return `${attachments.length} attachments`;
  return "";
}

function resolveFinalAssistantTextForTurn(
  items: readonly TurnItem[],
  userItemIndex: number,
): string | null {
  let finalAssistantText: string | null = null;
  for (let index = userItemIndex + 1; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    if (item.type === "user_message") break;
    if (item.type === "assistant_message" && /\S/.test(item.text)) {
      finalAssistantText = item.text;
    }
  }
  return finalAssistantText;
}

export function deriveTimelineMinimapItems(
  items: readonly TurnItem[],
): TimelineMinimapItem[] {
  const turns: TimelineMinimapItem[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined || item.type !== "user_message") continue;
    turns.push({
      id: item.id,
      itemIndex: index,
      userText: summarizeUserItemText(item),
      assistantText: resolveFinalAssistantTextForTurn(items, index),
    });
  }
  return turns;
}

export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
): TimelineMinimapPreview | null {
  if (item === null) return null;
  const userPreview = markdownToPreviewText(item.userText);
  return {
    id: item.id,
    userText: userPreview ?? "User message",
    assistantText: markdownToPreviewText(item.assistantText),
  };
}

export function resolveTimelineMinimapHeight(
  itemCount: number,
  containerHeight = 0,
): number {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  const maxHeight =
    Number.isFinite(containerHeight) && containerHeight > 0
      ? Math.max(TIMELINE_MINIMAP_MIN_HEIGHT, containerHeight - TIMELINE_MINIMAP_VERTICAL_CHROME)
      : TIMELINE_MINIMAP_DEFAULT_MAX_HEIGHT;
  return Math.min(naturalHeight, maxHeight);
}

export function resolveTimelineMinimapTopPercent(index: number, count: number): number {
  if (count <= 1) return 0;
  return (Math.max(0, Math.min(index, count - 1)) / (count - 1)) * 100;
}

/** Strips that fit the measured rail; past that, neighbouring turns share one strip. */
export function resolveTimelineMinimapMarkCount(
  itemCount: number,
  railHeight: number,
): number {
  if (itemCount <= 0) return 0;
  if (itemCount === 1) return 1;
  if (!Number.isFinite(railHeight) || railHeight <= 0) return itemCount;
  const capacity = Math.floor(railHeight / TIMELINE_MINIMAP_MIN_MARK_SPACING) + 1;
  return Math.min(itemCount, Math.max(2, capacity));
}

/** The strip index nearest an item's position along the rail. */
export function resolveTimelineMinimapMarkIndex(
  itemPosition: number,
  itemCount: number,
  markCount: number,
): number {
  if (itemCount <= 1 || markCount <= 1) return 0;
  if (markCount >= itemCount) return Math.max(0, Math.min(itemCount - 1, itemPosition));
  const clamped = Math.max(0, Math.min(itemCount - 1, itemPosition));
  return Math.round((clamped / (itemCount - 1)) * (markCount - 1));
}

export function buildTimelineMinimapMarks(
  items: readonly TimelineMinimapItem[],
  railHeight: number,
): TimelineMinimapMark[] {
  const itemCount = items.length;
  const markCount = resolveTimelineMinimapMarkCount(itemCount, railHeight);
  if (markCount === 0) return [];

  const buckets: Array<{ indices: number[]; ids: TurnItemId[] }> = Array.from(
    { length: markCount },
    () => ({ indices: [], ids: [] }),
  );
  for (let i = 0; i < itemCount; i += 1) {
    const item = items[i]!;
    const markIndex = resolveTimelineMinimapMarkIndex(i, itemCount, markCount);
    const bucket = buckets[markIndex];
    if (bucket !== undefined) {
      bucket.indices.push(i);
      bucket.ids.push(item.id);
    }
  }

  const marks: TimelineMinimapMark[] = [];
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    if (bucket.indices.length === 0) continue;
    const mid = Math.floor((bucket.indices.length - 1) / 2);
    marks.push({
      index,
      key: bucket.ids[0]!,
      topPercent: resolveTimelineMinimapTopPercent(index, markCount),
      itemIndices: bucket.indices,
      itemIds: bucket.ids,
      primaryItemIndex: bucket.indices[mid]!,
      count: bucket.indices.length,
    });
  }
  return marks;
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || !Number.isFinite(input.railHeight) || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) return 0;
  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

/** A turn spans its user message up to the next one, so a long reply keeps its strip lit. */
export function isTimelineMinimapTurnInView(
  turnStartItemIndex: number,
  nextTurnStartItemIndex: number | undefined,
  visibleStartIndex: number | null,
  visibleEndIndex: number | null,
): boolean {
  return (
    visibleStartIndex !== null &&
    visibleEndIndex !== null &&
    turnStartItemIndex <= visibleEndIndex &&
    (nextTurnStartItemIndex === undefined || nextTurnStartItemIndex > visibleStartIndex)
  );
}

export function resolveTimelineMinimapMarkInView(
  mark: TimelineMinimapMark,
  items: readonly TimelineMinimapItem[],
  visibleStartIndex: number | null,
  visibleEndIndex: number | null,
): boolean {
  if (visibleStartIndex === null || visibleEndIndex === null) return false;
  for (const pos of mark.itemIndices) {
    const item = items[pos];
    if (item === undefined) continue;
    const nextItem = items[pos + 1];
    if (
      isTimelineMinimapTurnInView(
        item.itemIndex,
        nextItem?.itemIndex,
        visibleStartIndex,
        visibleEndIndex,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function resolveTimelineMinimapCurrentIndex(input: {
  readonly items: readonly TimelineMinimapItem[];
  readonly visibleStartIndex: number | null;
  readonly visibleEndIndex: number | null;
}): number | null {
  const { items, visibleStartIndex, visibleEndIndex } = input;
  if (items.length === 0 || visibleStartIndex === null || visibleEndIndex === null) {
    return null;
  }
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle]!.itemIndex < visibleStartIndex) low = middle + 1;
    else high = middle;
  }
  if (low < items.length && items[low]!.itemIndex <= visibleEndIndex) return low;
  return low > 0 ? low - 1 : null;
}

export function resolveTimelineMinimapNavigationTargets(
  items: readonly TimelineMinimapItem[],
  currentIndex: number | null,
  atEnd: boolean,
): { previous: TimelineMinimapItem | null; next: TimelineMinimapItem | null } {
  const resolved =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length
      ? currentIndex
      : null;
  if (resolved === null) {
    return { previous: null, next: null };
  }
  return {
    previous: items[resolved - 1] ?? null,
    next: atEnd ? null : (items[resolved + 1] ?? null),
  };
}

export function moveTimelineMinimapActiveIndex(
  current: number | null,
  fallback: number | null,
  itemCount: number,
  delta: number,
): number | null {
  if (itemCount <= 0) return null;
  const base = current ?? fallback ?? 0;
  return Math.max(0, Math.min(itemCount - 1, base + delta));
}

export function resolveTimelineMinimapHasPersistentGutter(sideGutter: number): boolean {
  return Number.isFinite(sideGutter) && sideGutter >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
}

/**
 * Estimate visible item index range from scroll metrics when per-row DOM bounds are not
 * exposed by the cross-platform NSH scroll view.
 */
export function estimateTimelineVisibleRange(input: {
  readonly itemCount: number;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly contentHeight: number;
}): TimelineVisibleRange {
  const { itemCount, scrollY, viewportHeight, contentHeight } = input;
  if (itemCount <= 0) return { start: null, end: null };
  if (
    !Number.isFinite(contentHeight) ||
    contentHeight <= 0 ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0
  ) {
    return { start: null, end: null };
  }
  if (viewportHeight >= contentHeight - 1) {
    return { start: 0, end: itemCount - 1 };
  }
  const safeScroll = Math.max(0, Math.min(contentHeight - viewportHeight, scrollY));
  const startRatio = safeScroll / contentHeight;
  const endRatio = (safeScroll + viewportHeight) / contentHeight;
  const start = Math.max(0, Math.min(itemCount - 1, Math.floor(startRatio * itemCount)));
  const end = Math.max(start, Math.min(itemCount - 1, Math.ceil(endRatio * itemCount) - 1));
  return { start, end };
}
