import type { MotionSpec } from "nsh";

/**
 * Shared entrance choreography for newly appended chat messages in Timeline.
 * Uses NSH 0.12.0 `createMotion` specs (`ignoreReduceMotion` intentionally unset
 * so native reduced-motion preferences land immediately at the resting state).
 */
export const USER_MESSAGE_ENTRANCE_INITIAL = {
  opacity: 0,
  translateY: 10,
  scale: 0.98,
} as const;

export const USER_MESSAGE_ENTRANCE_SPEC: MotionSpec = {
  keyframes: {
    opacity: [0, 1],
    translateY: [10, 0],
    scale: [0.98, 1],
  },
  duration: 200,
  easing: "easeOut",
};

export const ASSISTANT_MESSAGE_ENTRANCE_INITIAL = {
  opacity: 0,
  translateY: 6,
} as const;

export const ASSISTANT_MESSAGE_ENTRANCE_SPEC: MotionSpec = {
  keyframes: {
    opacity: [0, 1],
    translateY: [6, 0],
  },
  duration: 190,
  easing: "easeOut",
};

/** Fast base reveal pace (~120 chars/sec at 60 fps). */
export const STREAM_REVEAL_BASE_STEP = 2;

/** Adaptive catch-up divisor keeping large bursts within ~80-100ms of the model. */
export const STREAM_REVEAL_CATCHUP_DIVISOR = 5;

/** Target frame interval when falling back to `setTimeout`. */
export const STREAM_REVEAL_FRAME_MS = 16;

const MAX_PENDING_ENTRANCE_IDS = 32;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Avoids slicing between a UTF-16 high surrogate and its paired low surrogate
 * so emojis and supplementary-plane CJK characters never render half-formed.
 */
export function clampSurrogateBoundary(text: string, index: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.trunc(index)));
  if (
    clamped > 0 &&
    clamped < text.length &&
    isHighSurrogate(text.charCodeAt(clamped - 1)) &&
    isLowSurrogate(text.charCodeAt(clamped))
  ) {
    return clamped + 1;
  }
  return clamped;
}

/**
 * Pure per-frame cursor stepper for streaming assistant replies.
 * - Immediately flushes to `targetText.length` when `streaming` is false or
 *   when `targetText` shrinks/resets.
 * - Advances at `Math.max(2, Math.ceil(backlog / 5))` UTF-16 code units per
 *   frame, nudging past surrogate-pair boundaries when needed.
 */
export function advanceStreamingReveal(
  targetText: string,
  revealedLength: number,
  streaming = true,
): number {
  const targetLen = targetText.length;
  if (!streaming) return targetLen;
  if (targetLen === 0) return 0;

  const current = Math.max(0, Math.trunc(revealedLength));
  if (current >= targetLen) return targetLen;

  const backlog = targetLen - current;
  const step = Math.max(
    STREAM_REVEAL_BASE_STEP,
    Math.ceil(backlog / STREAM_REVEAL_CATCHUP_DIVISOR),
  );
  return clampSurrogateBoundary(targetText, Math.min(targetLen, current + step));
}

/**
 * Slices `targetText` safely for display at `revealedLength`, returning
 * `targetText` verbatim when non-streaming, reduced motion is active, or
 * reveal has already caught up.
 */
export function resolveRevealedStreamingText(
  targetText: string,
  revealedLength: number,
  streaming: boolean,
  reducedMotion = false,
): string {
  if (!streaming || reducedMotion || revealedLength >= targetText.length) {
    return targetText;
  }
  if (revealedLength <= 0) return "";
  return targetText.slice(0, clampSurrogateBoundary(targetText, revealedLength));
}

export interface TimelineEntranceItem {
  readonly id: string;
  readonly type: string;
  readonly runId?: string | null;
}

export interface TimelineEntranceTracker {
  /**
   * Synchronizes the tracker with the active thread context's current items.
   * - While `isLoaded` is false (initial fetch, cached-thread catch-up, or
   *   reconnect), hydration is paused so delayed history and catch-up items
   *   never trigger entrance animations.
   * - The first loaded snapshot after entering an unhydrated state marks all
   *   current item IDs and `(user_message, runId)` keys as seen.
   * - Subsequent unseen IDs inserted before the last seen item (e.g.
   *   `loadEarlier` prepends) are silently marked seen.
   * - Optimistic user messages replaced by their server-acked counterpart with
   *   the same `runId` do not replay the entrance animation. If the optimistic
   *   entry was never consumed yet, eligibility transfers to the acked ID.
   * - Only unseen tail items are queued to animate once.
   */
  sync: (
    contextKey: string,
    items: readonly TimelineEntranceItem[],
    isLoaded: boolean,
  ) => void;
  /** Returns `true` at most once for a newly appended item in the active context. */
  consume: (contextKey: string, itemId: string) => boolean;
  /** Non-consuming check useful for diagnostics and unit tests. */
  peek: (contextKey: string, itemId: string) => boolean;
  /** Clears tracker state (e.g. on unmount or thread reset). */
  reset: (contextKey?: string) => void;
}

function userMessageRunKey(item: TimelineEntranceItem): string | null {
  if (item.type !== "user_message" || item.runId === null || item.runId === undefined) {
    return null;
  }
  return `${item.type}\u0000${item.runId}`;
}

export function createTimelineEntranceTracker(): TimelineEntranceTracker {
  let activeContext: string | null = null;
  let hydrated = false;
  const seenIds = new Set<string>();
  const seenRunKeys = new Set<string>();
  const pendingAnimateIds = new Set<string>();
  const pendingIdByRunKey = new Map<string, string>();

  const resetState = (nextContext: string | null) => {
    activeContext = nextContext;
    hydrated = false;
    seenIds.clear();
    seenRunKeys.clear();
    pendingAnimateIds.clear();
    pendingIdByRunKey.clear();
  };

  const sync = (
    contextKey: string,
    items: readonly TimelineEntranceItem[],
    isLoaded: boolean,
  ) => {
    if (contextKey !== activeContext) {
      resetState(contextKey);
    }
    if (!isLoaded) {
      hydrated = false;
      pendingAnimateIds.clear();
      pendingIdByRunKey.clear();
      return;
    }

    if (!hydrated) {
      hydrated = true;
      for (const item of items) {
        seenIds.add(item.id);
        const key = userMessageRunKey(item);
        if (key !== null) seenRunKeys.add(key);
      }
      pendingAnimateIds.clear();
      pendingIdByRunKey.clear();
      return;
    }

    let lastSeenIndex = -1;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item === undefined) continue;
      const key = userMessageRunKey(item);
      if (seenIds.has(item.id) || (key !== null && seenRunKeys.has(key))) {
        lastSeenIndex = i;
      }
    }

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item === undefined || seenIds.has(item.id)) continue;
      const key = userMessageRunKey(item);
      const seenByRun = key !== null && seenRunKeys.has(key);
      seenIds.add(item.id);
      if (key !== null) seenRunKeys.add(key);

      if (seenByRun && key !== null) {
        // Transfer an unconsumed optimistic animation slot to the server-acked ID;
        // if already consumed, stay silent so the replacement does not animate twice.
        const prevPendingId = pendingIdByRunKey.get(key);
        if (prevPendingId !== undefined && pendingAnimateIds.delete(prevPendingId)) {
          pendingAnimateIds.add(item.id);
          pendingIdByRunKey.set(key, item.id);
        }
        continue;
      }

      if (i > lastSeenIndex) {
        pendingAnimateIds.add(item.id);
        if (key !== null) pendingIdByRunKey.set(key, item.id);
        if (pendingAnimateIds.size > MAX_PENDING_ENTRANCE_IDS) {
          const oldest = pendingAnimateIds.values().next().value;
          if (oldest !== undefined) {
            pendingAnimateIds.delete(oldest);
            for (const [k, v] of pendingIdByRunKey) {
              if (v === oldest) {
                pendingIdByRunKey.delete(k);
                break;
              }
            }
          }
        }
      }
    }
  };

  const consume = (contextKey: string, itemId: string): boolean => {
    if (contextKey !== activeContext) return false;
    return pendingAnimateIds.delete(itemId);
  };

  const peek = (contextKey: string, itemId: string): boolean => {
    if (contextKey !== activeContext) return false;
    return pendingAnimateIds.has(itemId);
  };

  const reset = (contextKey?: string) => {
    if (contextKey === undefined || contextKey === activeContext) {
      resetState(contextKey === undefined ? null : activeContext);
    }
  };

  return { sync, consume, peek, reset };
}
