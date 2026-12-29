import { expect, test } from "nsh/test";

import {
  DEFAULT_THREAD_DETAILS_VISIBILITY,
  THREAD_DETAILS_CARD_CLEARANCE,
  THREAD_DETAILS_CARD_GAP,
  THREAD_DETAILS_CARD_WIDTH,
  THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH,
  THREAD_DETAILS_MIN_CARD_HEIGHT,
  THREAD_DETAILS_VISIBILITY_STORAGE_KEY,
  estimateChatCanvasWidth,
  promotePopoverToInline,
  readPersistedThreadDetailsVisibility,
  resolveThreadDetailsLayout,
  selectThreadDetailsVisibility,
  setThreadDetailsOpen,
  syncThreadDetailsWithInspectorTransition,
  threadDetailsContextKey,
  toggleThreadDetailsOpen,
  writePersistedThreadDetailsVisibility,
} from "./threadDetailsLayout";
import type { WebStorageLike } from "./workspaceLayout";

function createMemoryStorage(): WebStorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

test("thread details switches between inline docked and popover at T3 canvas threshold", () => {
  expect(THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH).toBe(1012);

  const narrow = resolveThreadDetailsLayout({
    canvasWidth: THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH - 1,
    canvasHeight: 720,
    inlineOpen: true,
  });
  expect(narrow.mode).toBe("popover");
  expect(narrow.inlineVisible).toBe(false);
  expect(narrow.chatLanePaddingRight).toBe(0);

  const atThreshold = resolveThreadDetailsLayout({
    canvasWidth: THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH,
    canvasHeight: 720,
    inlineOpen: true,
  });
  expect(atThreshold.mode).toBe("inline");
  expect(atThreshold.inlineVisible).toBe(true);
  expect(atThreshold.cardWidth).toBe(THREAD_DETAILS_CARD_WIDTH);
  expect(atThreshold.cardGap).toBe(THREAD_DETAILS_CARD_GAP);
  expect(atThreshold.cardMaxHeight).toBe(720 - THREAD_DETAILS_CARD_GAP * 2);
  expect(atThreshold.chatLanePaddingRight).toBe(
    THREAD_DETAILS_CARD_WIDTH + THREAD_DETAILS_CARD_GAP + THREAD_DETAILS_CARD_CLEARANCE,
  );

  const shortCanvas = resolveThreadDetailsLayout({
    canvasWidth: 1400,
    canvasHeight: THREAD_DETAILS_MIN_CARD_HEIGHT + THREAD_DETAILS_CARD_GAP * 2 - 1,
    inlineOpen: true,
  });
  expect(shortCanvas.mode).toBe("popover");
  expect(shortCanvas.inlineVisible).toBe(false);
});

test("thread details reserves full inline lane across all inline widths so timeline scrollbar never overlaps card", () => {
  const reserve =
    THREAD_DETAILS_CARD_WIDTH + THREAD_DETAILS_CARD_GAP + THREAD_DETAILS_CARD_CLEARANCE;

  for (const canvasWidth of [
    THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH,
    1060,
    1092,
    1160,
    1200,
    1232,
    1320,
    1372,
    1384,
    1500,
  ]) {
    const layout = resolveThreadDetailsLayout({
      canvasWidth,
      canvasHeight: 800,
      inlineOpen: true,
    });
    expect(layout.mode).toBe("inline");
    expect(layout.inlineVisible).toBe(true);
    expect(layout.chatLanePaddingRight).toBe(reserve);

    const timelineRight = canvasWidth - layout.chatLanePaddingRight;
    const cardLeft = canvasWidth - layout.cardGap - layout.cardWidth;
    expect(timelineRight).toBeLessThanOrEqual(cardLeft - THREAD_DETAILS_CARD_CLEARANCE);
  }

  // Closed inline card reserves zero lane padding.
  const closed = resolveThreadDetailsLayout({
    canvasWidth: 1100,
    canvasHeight: 800,
    inlineOpen: false,
  });
  expect(closed.mode).toBe("inline");
  expect(closed.inlineVisible).toBe(false);
  expect(closed.chatLanePaddingRight).toBe(0);
});

test("thread details estimates chat canvas width from viewport, sidebar, and inline inspector", () => {
  expect(
    estimateChatCanvasWidth({
      viewportWidth: 1440,
      sidebarOccupiedWidth: 280,
      inlineInspectorVisible: false,
      displayedInspectorWidth: 540,
    }),
  ).toBe(1160);
  expect(
    estimateChatCanvasWidth({
      viewportWidth: 1440,
      sidebarOccupiedWidth: 280,
      inlineInspectorVisible: true,
      displayedInspectorWidth: 540,
    }),
  ).toBe(620);
  expect(
    estimateChatCanvasWidth({
      viewportWidth: null,
      sidebarOccupiedWidth: 280,
      inlineInspectorVisible: false,
      displayedInspectorWidth: 0,
    }),
  ).toBeNull();
});

test("thread details visibility defaults inlineOpen true, persists closed threads, and promotes popover on widen", () => {
  const storage = createMemoryStorage();
  const keyA = threadDetailsContextKey("env-1", "thread-a");
  const keyB = threadDetailsContextKey("env-1", "thread-b");

  let map = readPersistedThreadDetailsVisibility(storage);
  expect(selectThreadDetailsVisibility(map, keyA)).toEqual(DEFAULT_THREAD_DETAILS_VISIBILITY);

  // Toggling inline off on thread A persists only thread A; thread B stays default true.
  map = toggleThreadDetailsOpen(map, keyA, "inline");
  expect(selectThreadDetailsVisibility(map, keyA).inlineOpen).toBe(false);
  expect(selectThreadDetailsVisibility(map, keyB).inlineOpen).toBe(true);

  // Ephemeral popover state on thread B is not persisted.
  map = setThreadDetailsOpen(map, keyB, "popover", true);
  writePersistedThreadDetailsVisibility(map, storage);

  const rehydrated = readPersistedThreadDetailsVisibility(storage);
  expect(selectThreadDetailsVisibility(rehydrated, keyA).inlineOpen).toBe(false);
  expect(selectThreadDetailsVisibility(rehydrated, keyB).inlineOpen).toBe(true);
  expect(selectThreadDetailsVisibility(rehydrated, keyB).popoverOpen).toBe(false);

  // Opening popover in narrow mode and widening to inline promotes popover -> inline.
  let promoted = setThreadDetailsOpen(rehydrated, keyA, "popover", true);
  promoted = promotePopoverToInline(promoted, keyA);
  expect(selectThreadDetailsVisibility(promoted, keyA).inlineOpen).toBe(true);
  expect(selectThreadDetailsVisibility(promoted, keyA).popoverOpen).toBe(false);

  // Opening inspector dismisses a transient popover.
  let synced = setThreadDetailsOpen(rehydrated, keyA, "popover", true);
  synced = syncThreadDetailsWithInspectorTransition(synced, keyA, false, true);
  expect(selectThreadDetailsVisibility(synced, keyA).popoverOpen).toBe(false);

  // Re-opening inline on thread A returns everything to default and clears storage key.
  writePersistedThreadDetailsVisibility(promoted, storage);
  expect(storage.getItem(THREAD_DETAILS_VISIBILITY_STORAGE_KEY)).toBeNull();
});
