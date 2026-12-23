import { describe, expect, test } from "nsh/test";

import type { TurnItem } from "../contracts";
import {
  buildTimelineMinimapMarks,
  deriveTimelineMinimapItems,
  estimateTimelineVisibleRange,
  isTimelineMinimapTurnInView,
  markdownToPreviewText,
  moveTimelineMinimapActiveIndex,
  resolveTimelineMinimapCurrentIndex,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHeight,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapMarkInView,
  resolveTimelineMinimapNavigationTargets,
  resolveTimelineMinimapPreview,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./timelineMinimap";

function makeUser(id: string, text: string, attachments?: Array<{ id: string; name: string }>): TurnItem {
  return {
    type: "user_message",
    id,
    threadId: "t-1",
    runId: `r-${id}`,
    createdBy: "user",
    creationSource: "client",
    text,
    ...(attachments !== undefined
      ? {
          attachments: attachments.map((att) => ({
            id: att.id,
            name: att.name,
            mimeType: "text/plain",
          })),
        }
      : {}),
    createdAt: "2026-12-23T00:00:00Z",
  };
}

function makeAssistant(id: string, text: string): TurnItem {
  return {
    type: "assistant_message",
    id,
    threadId: "t-1",
    runId: `r-${id}`,
    text,
    streaming: false,
    createdAt: "2026-12-23T00:00:01Z",
    updatedAt: "2026-12-23T00:00:01Z",
  };
}

function makeReasoning(id: string, text: string): TurnItem {
  return {
    type: "reasoning",
    id,
    threadId: "t-1",
    runId: `r-${id}`,
    text,
    streaming: false,
    createdAt: "2026-12-23T00:00:01Z",
    updatedAt: "2026-12-23T00:00:01Z",
  };
}

describe("timelineMinimap", () => {
  test("matches upstream minimum turn count threshold", () => {
    expect(TIMELINE_MINIMAP_MIN_ITEMS).toBe(2);
  });

  test("derives one turn entry per user message with final non-empty assistant reply", () => {
    const items: TurnItem[] = [
      makeUser("u1", "First prompt"),
      makeReasoning("rs1", "thinking"),
      makeAssistant("a1", "Draft reply"),
      makeAssistant("a1-final", "Final **reply**"),
      makeAssistant("a1-empty", "   "),
      makeUser("u2", "", [{ id: "att-1", name: "report.pdf" }]),
      makeUser("u3", "", [
        { id: "att-2", name: "a.png" },
        { id: "att-3", name: "b.png" },
      ]),
      makeAssistant("a3", "Analyzed both images"),
    ];

    const turns = deriveTimelineMinimapItems(items);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toEqual({
      id: "u1",
      itemIndex: 0,
      userText: "First prompt",
      assistantText: "Final **reply**",
    });
    expect(turns[1]).toEqual({
      id: "u2",
      itemIndex: 5,
      userText: "report.pdf",
      assistantText: null,
    });
    expect(turns[2]).toEqual({
      id: "u3",
      itemIndex: 6,
      userText: "2 attachments",
      assistantText: "Analyzed both images",
    });
  });

  test("formats compact markdown previews and preserves surrogate pairs when truncating", () => {
    expect(
      markdownToPreviewText(
        "## Title\n> [!NOTE]\n> Run `nsh test` for **coverage** and see [docs](https://example.com) ![badge](https://x/b.svg).\n\n```ts\nconst x = 1;\n```",
      ),
    ).toBe("Title Run nsh test for coverage and see docs badge . const x = 1;");

    const longWithEmoji = `${"a".repeat(1499)}😀tail`;
    const preview = markdownToPreviewText(longWithEmoji, 1500);
    expect(preview).toBe("a".repeat(1499));

    expect(
      resolveTimelineMinimapPreview({
        id: "u1",
        itemIndex: 0,
        userText: "   ",
        assistantText: "**Done**",
      }),
    ).toEqual({
      id: "u1",
      userText: "User message",
      assistantText: "Done",
    });
  });

  test("computes rail height, grouped marks, and preserves all turn IDs for long histories", () => {
    expect(resolveTimelineMinimapHeight(2, 800)).toBe(8);
    expect(resolveTimelineMinimapHeight(100, 500)).toBe(264);
    expect(resolveTimelineMinimapHeight(100, 200)).toBe(64);
    expect(resolveTimelineMinimapTopPercent(0, 1)).toBe(0);
    expect(resolveTimelineMinimapTopPercent(2, 5)).toBe(50);

    // 100 items on a 100px rail fit floor(100/5)+1 = 21 marks.
    const markCount = resolveTimelineMinimapMarkCount(100, 100);
    expect(markCount).toBe(21);
    expect(resolveTimelineMinimapMarkIndex(0, 100, markCount)).toBe(0);
    expect(resolveTimelineMinimapMarkIndex(99, 100, markCount)).toBe(20);

    const longItems = deriveTimelineMinimapItems(
      Array.from({ length: 80 }, (_, idx) => makeUser(`u-${idx}`, `Prompt ${idx}`)),
    );
    const marks = buildTimelineMinimapMarks(longItems, 100);
    expect(marks.length).toBeLessThan(longItems.length);
    expect(marks.length).toBe(21);
    expect(marks.some((mark) => mark.count > 1)).toBe(true);
    const totalIds = marks.reduce((sum, mark) => sum + mark.itemIds.length, 0);
    expect(totalIds).toBe(80);
    expect(marks[0]!.itemIds[0]).toBe("u-0");
    expect(marks[marks.length - 1]!.itemIds.at(-1)).toBe("u-79");
  });

  test("maps pointer Y to clamped turn index", () => {
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 0,
        railTop: 100,
        railHeight: 200,
        pointerY: 150,
      }),
    ).toBeNull();
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 200,
        pointerY: 50,
      }),
    ).toBe(0);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 200,
        pointerY: 200,
      }),
    ).toBe(2);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 200,
        pointerY: 400,
      }),
    ).toBe(4);
  });

  test("resolves in-view marks, current turn, prev/next targets, and keyboard movement", () => {
    const turns = deriveTimelineMinimapItems([
      makeUser("u0", "Turn 0"),
      makeAssistant("a0", "Reply 0"),
      makeUser("u1", "Turn 1"),
      makeAssistant("a1", "Reply 1"),
      makeUser("u2", "Turn 2"),
      makeAssistant("a2", "Reply 2"),
    ]);

    expect(isTimelineMinimapTurnInView(0, 2, 1, 1)).toBe(true);
    expect(isTimelineMinimapTurnInView(0, 2, 2, 3)).toBe(false);
    expect(isTimelineMinimapTurnInView(4, undefined, 5, 5)).toBe(true);

    expect(
      resolveTimelineMinimapCurrentIndex({
        items: turns,
        visibleStartIndex: 1,
        visibleEndIndex: 1,
      }),
    ).toBe(0);
    expect(
      resolveTimelineMinimapCurrentIndex({
        items: turns,
        visibleStartIndex: 1,
        visibleEndIndex: 3,
      }),
    ).toBe(1);
    expect(
      resolveTimelineMinimapCurrentIndex({
        items: turns,
        visibleStartIndex: 5,
        visibleEndIndex: 5,
      }),
    ).toBe(2);

    const marks = buildTimelineMinimapMarks(turns, 200);
    expect(resolveTimelineMinimapMarkInView(marks[0]!, turns, 1, 1)).toBe(true);
    expect(resolveTimelineMinimapMarkInView(marks[1]!, turns, 1, 1)).toBe(false);

    expect(resolveTimelineMinimapNavigationTargets(turns, 0, false)).toEqual({
      previous: null,
      next: turns[1],
    });
    expect(resolveTimelineMinimapNavigationTargets(turns, 1, false)).toEqual({
      previous: turns[0],
      next: turns[2],
    });
    expect(resolveTimelineMinimapNavigationTargets(turns, 1, true)).toEqual({
      previous: turns[0],
      next: null,
    });
    expect(resolveTimelineMinimapNavigationTargets(turns, 2, false)).toEqual({
      previous: turns[1],
      next: null,
    });

    expect(moveTimelineMinimapActiveIndex(null, 1, 3, 1)).toBe(2);
    expect(moveTimelineMinimapActiveIndex(2, 0, 3, 1)).toBe(2);
    expect(moveTimelineMinimapActiveIndex(0, 2, 3, -1)).toBe(0);
    expect(moveTimelineMinimapActiveIndex(null, null, 0, 1)).toBeNull();

    expect(resolveTimelineMinimapHasPersistentGutter(47)).toBe(false);
    expect(resolveTimelineMinimapHasPersistentGutter(48)).toBe(true);
  });

  test("estimates visible item range from scroll metrics", () => {
    expect(
      estimateTimelineVisibleRange({
        itemCount: 0,
        scrollY: 0,
        viewportHeight: 400,
        contentHeight: 1000,
      }),
    ).toEqual({ start: null, end: null });

    expect(
      estimateTimelineVisibleRange({
        itemCount: 10,
        scrollY: 0,
        viewportHeight: 500,
        contentHeight: 400,
      }),
    ).toEqual({ start: 0, end: 9 });

    expect(
      estimateTimelineVisibleRange({
        itemCount: 10,
        scrollY: 0,
        viewportHeight: 200,
        contentHeight: 1000,
      }),
    ).toEqual({ start: 0, end: 1 });

    expect(
      estimateTimelineVisibleRange({
        itemCount: 10,
        scrollY: 800,
        viewportHeight: 200,
        contentHeight: 1000,
      }),
    ).toEqual({ start: 8, end: 9 });
  });
});
