import { describe, expect, test } from "nsh/test";

import {
  beginSwipeGesture,
  canContinueSwipeGesture,
  computeSwipeOffset,
  createSwipeGestureGuardState,
  endSwipeGesture,
  invalidateSwipeGesture,
  isSwipePastCommitThreshold,
  resolveSwipeCommitThreshold,
  resolveSwipeReleaseOutcome,
  shouldClaimHorizontalSwipe,
  SWIPE_COMMIT_MIN_PX,
  SWIPE_COMMIT_RATIO,
  SWIPE_DIRECTION_LOCK_PX,
  SWIPE_HORIZONTAL_RATIO,
  SWIPE_REVEAL_WIDTH,
} from "./swipeActionLogic";

describe("swipeActionLogic", () => {
  test("exports expected swipe constants", () => {
    expect(SWIPE_DIRECTION_LOCK_PX).toBe(10);
    expect(SWIPE_HORIZONTAL_RATIO).toBe(1.5);
    expect(SWIPE_REVEAL_WIDTH).toBe(76);
    expect(SWIPE_COMMIT_RATIO).toBe(0.45);
    expect(SWIPE_COMMIT_MIN_PX).toBe(120);
  });

  test("shouldClaimHorizontalSwipe enforces direction lock, ratio, and open state", () => {
    // Below lock distance.
    expect(shouldClaimHorizontalSwipe(-9.9, 0, false)).toBe(false);
    expect(shouldClaimHorizontalSwipe(9.9, 0, true)).toBe(false);

    // Exactly at lock distance with vertical movement inside ratio.
    expect(shouldClaimHorizontalSwipe(-10, 0, false)).toBe(true);
    expect(shouldClaimHorizontalSwipe(-10, 6, false)).toBe(true); // 10 > 9
    expect(shouldClaimHorizontalSwipe(-15, 10, false)).toBe(false); // 15 <= 15
    expect(shouldClaimHorizontalSwipe(-15, -12, false)).toBe(false); // diagonal

    // Right swipe only claimed when row is already open.
    expect(shouldClaimHorizontalSwipe(24, 0, false)).toBe(false);
    expect(shouldClaimHorizontalSwipe(24, 0, true)).toBe(true);
    expect(shouldClaimHorizontalSwipe(24, 18, true)).toBe(false);

    // Left swipe still claimed when row is open (to continue toward commit).
    expect(shouldClaimHorizontalSwipe(-12, 0, true)).toBe(true);

    // Non-finite inputs never claim.
    expect(shouldClaimHorizontalSwipe(Number.NaN, 0, false)).toBe(false);
    expect(shouldClaimHorizontalSwipe(-20, Number.POSITIVE_INFINITY, false)).toBe(false);
  });

  test("computeSwipeOffset clamps right bound to 0 and applies rubber-band past commit", () => {
    const rowWidth = 280; // threshold = max(120, 126) = 126
    expect(resolveSwipeCommitThreshold(rowWidth)).toBe(126);

    // Never overshoots right of 0.
    expect(computeSwipeOffset(0, 40, rowWidth)).toBe(0);
    expect(computeSwipeOffset(-76, 120, rowWidth)).toBe(0);

    // 1:1 tracking up to the commit threshold.
    expect(computeSwipeOffset(0, -50, rowWidth)).toBe(-50);
    expect(computeSwipeOffset(0, -126, rowWidth)).toBe(-126);
    expect(computeSwipeOffset(-76, -24, rowWidth)).toBe(-100);

    // Rubber-band resistance beyond threshold, strictly past commit and bounded.
    const slightOverdrag = computeSwipeOffset(0, -166, rowWidth);
    expect(slightOverdrag).toBeLessThan(-126);
    expect(slightOverdrag).toBeGreaterThan(-166);
    expect(slightOverdrag).toBeCloseTo(-140, 5); // 126 + 40 * 0.35

    const extremeOverdrag = computeSwipeOffset(0, -1000, rowWidth);
    expect(extremeOverdrag).toBe(-182); // 126 + 56
    expect(isSwipePastCommitThreshold(extremeOverdrag, rowWidth)).toBe(true);

    // Narrow row still lets users reach minimum commit threshold.
    const narrowOffset = computeSwipeOffset(0, -200, 100);
    expect(narrowOffset).toBeLessThanOrEqual(-SWIPE_COMMIT_MIN_PX);
    expect(isSwipePastCommitThreshold(narrowOffset, 100)).toBe(true);

    // Non-finite inputs are handled cleanly.
    expect(computeSwipeOffset(Number.NaN, -30, rowWidth)).toBe(-30);
    expect(computeSwipeOffset(0, Number.NaN, rowWidth)).toBe(0);
  });

  test("isSwipePastCommitThreshold uses max of minimum px and width ratio", () => {
    // Narrow row (100 * 0.45 = 45 < 120) -> 120px minimum applies.
    expect(isSwipePastCommitThreshold(-119, 100)).toBe(false);
    expect(isSwipePastCommitThreshold(-120, 100)).toBe(true);

    // Wide row (400 * 0.45 = 180 > 120) -> ratio applies.
    expect(isSwipePastCommitThreshold(-179, 400)).toBe(false);
    expect(isSwipePastCommitThreshold(-180, 400)).toBe(true);

    // Zero or invalid width falls back to minimum px.
    expect(isSwipePastCommitThreshold(-119, 0)).toBe(false);
    expect(isSwipePastCommitThreshold(-120, 0)).toBe(true);
    expect(isSwipePastCommitThreshold(Number.NaN, 280)).toBe(false);
  });

  test("resolveSwipeReleaseOutcome chooses commit, reveal, or close", () => {
    const rowWidth = 280; // commit threshold = 126

    // Closed / positive offsets always close.
    expect(resolveSwipeReleaseOutcome(0, 0, rowWidth)).toBe("close");
    expect(resolveSwipeReleaseOutcome(10, -2, rowWidth)).toBe("close");
    expect(resolveSwipeReleaseOutcome(Number.NaN, 0, rowWidth)).toBe("close");

    // Past commit threshold always commits regardless of velocity.
    expect(resolveSwipeReleaseOutcome(-126, 0, rowWidth)).toBe("commit");
    expect(resolveSwipeReleaseOutcome(-140, 0.8, rowWidth)).toBe("commit");

    // Mid-drag settles to reveal at >= half reveal width.
    expect(resolveSwipeReleaseOutcome(-38, 0, rowWidth)).toBe("reveal");
    expect(resolveSwipeReleaseOutcome(-80, 0, rowWidth)).toBe("reveal");
    expect(resolveSwipeReleaseOutcome(-37, 0, rowWidth)).toBe("close");

    // Fast right flick closes even past half reveal width.
    expect(resolveSwipeReleaseOutcome(-76, 0.6, rowWidth)).toBe("close");

    // Fast left flick reveals even before half reveal width (past small minimum).
    expect(resolveSwipeReleaseOutcome(-20, -0.6, rowWidth)).toBe("reveal");
    expect(resolveSwipeReleaseOutcome(-10, -0.6, rowWidth)).toBe("close");
  });

  test("gesture guard invalidates recycled rows and never commits on the replacement row", () => {
    const guard = createSwipeGestureGuardState();
    let actions = 0;

    // Cannot move/release before grant.
    expect(canContinueSwipeGesture(guard, "row-a", false)).toBe(false);
    expect(endSwipeGesture(guard, "row-a", false)).toBe(false);

    // Normal gesture for row-a commits cleanly.
    expect(beginSwipeGesture(guard, "row-a", false)).toBe(true);
    expect(canContinueSwipeGesture(guard, "row-a", false)).toBe(true);
    if (endSwipeGesture(guard, "row-a", false)) {
      actions += 1;
    }
    expect(actions).toBe(1);

    // Recycling rowId mid-swipe before effect invalidation blocks move/release.
    expect(beginSwipeGesture(guard, "row-a", false)).toBe(true);
    expect(canContinueSwipeGesture(guard, "row-b", false)).toBe(false);
    if (endSwipeGesture(guard, "row-b", false)) {
      actions += 1;
    }
    expect(actions).toBe(1);
    expect(guard.invalidated).toBe(true);
    expect(guard.rowId).toBe(null);

    // Flipping rowId back to row-a mid-gesture stays invalidated until a new grant.
    expect(canContinueSwipeGesture(guard, "row-a", false)).toBe(false);
    if (endSwipeGesture(guard, "row-a", false)) {
      actions += 1;
    }
    expect(actions).toBe(1);

    // Explicit invalidation (rowId effect or disabled effect) blocks subsequent move/release.
    expect(beginSwipeGesture(guard, "row-a", false)).toBe(true);
    invalidateSwipeGesture(guard);
    expect(canContinueSwipeGesture(guard, "row-a", false)).toBe(false);
    if (endSwipeGesture(guard, "row-a", false)) {
      actions += 1;
    }
    expect(actions).toBe(1);

    // Disabled becoming true mid-swipe blocks move/release even before re-enabling.
    expect(beginSwipeGesture(guard, "row-a", false)).toBe(true);
    expect(canContinueSwipeGesture(guard, "row-a", true)).toBe(false);
    if (endSwipeGesture(guard, "row-a", true)) {
      actions += 1;
    }
    expect(actions).toBe(1);
    expect(canContinueSwipeGesture(guard, "row-a", false)).toBe(false);

    // Grant while disabled fails and leaves guard invalidated.
    expect(beginSwipeGesture(guard, "row-b", true)).toBe(false);
    expect(guard.invalidated).toBe(true);
    expect(guard.rowId).toBe(null);

    // Fresh grant on replacement row-b works normally again.
    expect(beginSwipeGesture(guard, "row-b", false)).toBe(true);
    expect(canContinueSwipeGesture(guard, "row-b", false)).toBe(true);
    if (endSwipeGesture(guard, "row-b", false)) {
      actions += 1;
    }
    expect(actions).toBe(2);
  });
});
