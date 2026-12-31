// Pure state machine and geometry helpers for two-stage left-swipe row actions.

export const SWIPE_DIRECTION_LOCK_PX = 10;
export const SWIPE_HORIZONTAL_RATIO = 1.5;
export const SWIPE_REVEAL_WIDTH = 76;
export const SWIPE_COMMIT_RATIO = 0.45;
export const SWIPE_COMMIT_MIN_PX = 120;

const SWIPE_RUBBER_BAND_FACTOR = 0.35;
const SWIPE_MAX_OVERDRAG_PX = 56;
const SWIPE_VELOCITY_THRESHOLD = 0.35;
const SWIPE_FLICK_MIN_OFFSET_PX = 16;

export type SwipeReleaseOutcome = "commit" | "reveal" | "close";

export interface SwipeGestureGuardState {
  rowId: string | null;
  invalidated: boolean;
}

export function createSwipeGestureGuardState(): SwipeGestureGuardState {
  return { rowId: null, invalidated: false };
}

export function invalidateSwipeGesture(state: SwipeGestureGuardState): void {
  state.invalidated = true;
  state.rowId = null;
}

export function beginSwipeGesture(
  state: SwipeGestureGuardState,
  rowId: string,
  disabled: boolean,
): boolean {
  if (disabled) {
    invalidateSwipeGesture(state);
    return false;
  }
  state.rowId = rowId;
  state.invalidated = false;
  return true;
}

export function canContinueSwipeGesture(
  state: SwipeGestureGuardState,
  currentRowId: string,
  disabled: boolean,
): boolean {
  return !state.invalidated && state.rowId !== null && state.rowId === currentRowId && !disabled;
}

export function endSwipeGesture(
  state: SwipeGestureGuardState,
  currentRowId: string,
  disabled: boolean,
): boolean {
  if (!canContinueSwipeGesture(state, currentRowId, disabled)) {
    invalidateSwipeGesture(state);
    return false;
  }
  state.rowId = null;
  state.invalidated = false;
  return true;
}

export function resolveSwipeCommitThreshold(rowWidth: number): number {
  const safeWidth = Number.isFinite(rowWidth) && rowWidth > 0 ? rowWidth : 0;
  return Math.max(SWIPE_COMMIT_MIN_PX, safeWidth * SWIPE_COMMIT_RATIO);
}

/**
 * Claims horizontal gesture ownership only after passing the direction lock.
 * Allows dragging left from any state, and dragging right only to close an open row.
 */
export function shouldClaimHorizontalSwipe(
  dx: number,
  dy: number,
  currentlyOpen: boolean,
): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  if (absDx < SWIPE_DIRECTION_LOCK_PX) return false;
  if (absDx <= absDy * SWIPE_HORIZONTAL_RATIO) return false;
  if (dx < 0) return true;
  return currentlyOpen && dx > 0;
}

/**
 * Computes the clamped translateX offset for a left-swipe drag, applying gentle
 * rubber-band resistance beyond the full-swipe commit threshold.
 */
export function computeSwipeOffset(
  startOffset: number,
  dx: number,
  rowWidth: number,
  maxReveal: number = SWIPE_REVEAL_WIDTH,
): number {
  const safeStart = Number.isFinite(startOffset) ? startOffset : 0;
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeMaxReveal =
    Number.isFinite(maxReveal) && maxReveal > 0 ? maxReveal : SWIPE_REVEAL_WIDTH;

  const raw = safeStart + safeDx;
  if (raw >= 0) return 0;

  const commitThreshold = resolveSwipeCommitThreshold(rowWidth);
  const maxDrag = Math.max(commitThreshold + SWIPE_MAX_OVERDRAG_PX, safeMaxReveal);
  const absRaw = Math.abs(raw);

  if (absRaw <= commitThreshold) {
    return raw;
  }

  const excess = absRaw - commitThreshold;
  const damped = commitThreshold + excess * SWIPE_RUBBER_BAND_FACTOR;
  return -Math.min(maxDrag, damped);
}

/**
 * Returns true once the swipe offset has crossed the full-swipe commit threshold.
 */
export function isSwipePastCommitThreshold(offset: number, rowWidth: number): boolean {
  if (!Number.isFinite(offset)) return false;
  return Math.abs(offset) >= resolveSwipeCommitThreshold(rowWidth);
}

/**
 * Decides the resting state when a swipe gesture is released.
 */
export function resolveSwipeReleaseOutcome(
  offset: number,
  vx: number,
  rowWidth: number,
): SwipeReleaseOutcome {
  if (!Number.isFinite(offset) || offset >= 0) return "close";
  if (isSwipePastCommitThreshold(offset, rowWidth)) return "commit";

  const velocity = Number.isFinite(vx) ? vx : 0;
  if (velocity >= SWIPE_VELOCITY_THRESHOLD) return "close";

  const absOffset = Math.abs(offset);
  if (velocity <= -SWIPE_VELOCITY_THRESHOLD && absOffset >= SWIPE_FLICK_MIN_OFFSET_PX) {
    return "reveal";
  }
  if (absOffset >= SWIPE_REVEAL_WIDTH * 0.5) {
    return "reveal";
  }
  return "close";
}
