import { expect, test } from "nsh/test";
import type { TurnItemId } from "../contracts";
import {
  buildTimelineItemIndexMap,
  findTimelineRowIndexForItem,
  findTimelineRowIndexForKey,
  firstItemIdOfRow,
  resolveVisibleTurnItemRange,
  verticalToViewPosition,
  type TimelineSegmentLocator,
} from "./timelineListRows";

const id = (value: string): TurnItemId => value as TurnItemId;

const sampleSegments: TimelineSegmentLocator[] = [
  { kind: "item", key: "u1", item: { id: id("u1") } },
  {
    kind: "work_group",
    key: "wg:r1",
    items: [{ id: id("r1") }, { id: id("t1") }],
  },
  {
    kind: "delegation_notifications",
    key: "dg:d1",
    notifications: [{ id: id("d1") }, { id: id("d2") }],
  },
  { kind: "item", key: "a1", item: { id: id("a1") } },
];

test("returns the first item id of each row kind", () => {
  expect(sampleSegments.map(firstItemIdOfRow)).toEqual([id("u1"), id("r1"), id("d1"), id("a1")]);
});

test("finds timeline list row index by segment key", () => {
  expect(findTimelineRowIndexForKey(sampleSegments, "u1")).toBe(0);
  expect(findTimelineRowIndexForKey(sampleSegments, "wg:r1")).toBe(1);
  expect(findTimelineRowIndexForKey(sampleSegments, "a1")).toBe(3);
  expect(findTimelineRowIndexForKey(sampleSegments, "missing")).toBe(-1);
});

test("finds timeline list row index for direct, work group, and delegation items", () => {
  expect(findTimelineRowIndexForItem(sampleSegments, id("u1"))).toBe(0);
  expect(findTimelineRowIndexForItem(sampleSegments, id("r1"))).toBe(1);
  expect(findTimelineRowIndexForItem(sampleSegments, id("t1"))).toBe(1);
  expect(findTimelineRowIndexForItem(sampleSegments, id("d2"))).toBe(2);
  expect(findTimelineRowIndexForItem(sampleSegments, id("a1"))).toBe(3);
  expect(findTimelineRowIndexForItem(sampleSegments, id("unknown"))).toBe(-1);
});

test("maps vertical alignment to List viewPosition", () => {
  expect(verticalToViewPosition("start")).toBe(0);
  expect(verticalToViewPosition("center")).toBe(0.5);
  expect(verticalToViewPosition("end")).toBe(1);
});

test("resolves exact visible turn item range from viewable list segment indices", () => {
  const indexById = buildTimelineItemIndexMap([
    { id: id("u1") },
    { id: id("r1") },
    { id: id("t1") },
    { id: id("d1") },
    { id: id("d2") },
    { id: id("a1") },
  ]);

  expect(resolveVisibleTurnItemRange(sampleSegments, [1, 2], indexById)).toEqual({
    start: 1,
    end: 4,
  });
  expect(resolveVisibleTurnItemRange(sampleSegments, [0], indexById)).toEqual({
    start: 0,
    end: 0,
  });
  expect(resolveVisibleTurnItemRange(sampleSegments, [], indexById)).toBeNull();
  expect(resolveVisibleTurnItemRange(sampleSegments, [99], indexById)).toBeNull();
});
