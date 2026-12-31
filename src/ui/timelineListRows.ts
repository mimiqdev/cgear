import type { TurnItemId } from "../contracts";

export type TimelineSegmentLocator =
  | {
      readonly kind: "work_group";
      readonly key: string;
      readonly items: readonly { readonly id: TurnItemId }[];
    }
  | {
      readonly kind: "delegation_notifications";
      readonly key: string;
      readonly notifications: readonly { readonly id: TurnItemId }[];
    }
  | {
      readonly kind: "topic_handoff";
      readonly key: string;
      readonly card: { readonly itemId: TurnItemId };
    }
  | {
      readonly kind: "item";
      readonly key: string;
      readonly item: { readonly id: TurnItemId };
    };

export function findTimelineRowIndexForKey(
  segments: readonly TimelineSegmentLocator[],
  key: string,
): number {
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]!.key === key) return i;
  }
  return -1;
}

export function findTimelineRowIndexForItem(
  segments: readonly TimelineSegmentLocator[],
  itemId: TurnItemId,
): number {
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.kind === "item") {
      if (seg.item.id === itemId) return i;
    } else if (seg.kind === "topic_handoff") {
      if (seg.card.itemId === itemId) return i;
    } else if (seg.kind === "work_group") {
      if (seg.items.some((entry) => entry.id === itemId)) return i;
    } else if (seg.notifications.some((entry) => entry.id === itemId)) {
      return i;
    }
  }
  return -1;
}

export function firstItemIdOfRow(segment: TimelineSegmentLocator): TurnItemId {
  if (segment.kind === "item") return segment.item.id;
  if (segment.kind === "topic_handoff") return segment.card.itemId;
  return segment.kind === "work_group" ? segment.items[0]!.id : segment.notifications[0]!.id;
}

export function verticalToViewPosition(vertical: "start" | "center" | "end"): number {
  switch (vertical) {
    case "start":
      return 0;
    case "center":
      return 0.5;
    case "end":
      return 1;
  }
}

export function buildTimelineItemIndexMap(
  items: readonly { readonly id: TurnItemId }[],
): Map<TurnItemId, number> {
  const indexById = new Map<TurnItemId, number>();
  for (let i = 0; i < items.length; i += 1) {
    indexById.set(items[i]!.id, i);
  }
  return indexById;
}

export function resolveVisibleTurnItemRange(
  segments: readonly TimelineSegmentLocator[],
  viewableSegmentIndices: readonly number[],
  itemIndexById: ReadonlyMap<TurnItemId, number>,
): { start: number; end: number } | null {
  let minIdx = Number.POSITIVE_INFINITY;
  let maxIdx = Number.NEGATIVE_INFINITY;

  for (const segIndex of viewableSegmentIndices) {
    const seg = segments[segIndex];
    if (seg === undefined) continue;
    if (seg.kind === "item") {
      const idx = itemIndexById.get(seg.item.id);
      if (idx !== undefined) {
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }
    } else if (seg.kind === "topic_handoff") {
      const idx = itemIndexById.get(seg.card.itemId);
      if (idx !== undefined) {
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }
    } else if (seg.kind === "work_group") {
      for (const entry of seg.items) {
        const idx = itemIndexById.get(entry.id);
        if (idx !== undefined) {
          if (idx < minIdx) minIdx = idx;
          if (idx > maxIdx) maxIdx = idx;
        }
      }
    } else {
      for (const entry of seg.notifications) {
        const idx = itemIndexById.get(entry.id);
        if (idx !== undefined) {
          if (idx < minIdx) minIdx = idx;
          if (idx > maxIdx) maxIdx = idx;
        }
      }
    }
  }

  if (minIdx === Number.POSITIVE_INFINITY || maxIdx === Number.NEGATIVE_INFINITY) {
    return null;
  }
  return { start: minIdx, end: maxIdx };
}
