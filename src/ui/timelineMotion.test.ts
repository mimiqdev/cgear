import { describe, expect, test } from "nsh/test";
import {
  advanceStreamingReveal,
  ASSISTANT_MESSAGE_ENTRANCE_INITIAL,
  ASSISTANT_MESSAGE_ENTRANCE_SPEC,
  clampSurrogateBoundary,
  createTimelineEntranceTracker,
  resolveRevealedStreamingText,
  STREAM_REVEAL_BASE_STEP,
  STREAM_REVEAL_CATCHUP_DIVISOR,
  STREAM_REVEAL_FRAME_MS,
  USER_MESSAGE_ENTRANCE_INITIAL,
  USER_MESSAGE_ENTRANCE_SPEC,
} from "./timelineMotion";

describe("timeline message entrance specs", () => {
  test("user and assistant specs respect reduced motion and use crisp easeOut timing", () => {
    expect(USER_MESSAGE_ENTRANCE_SPEC.ignoreReduceMotion).not.toBe(true);
    expect(USER_MESSAGE_ENTRANCE_SPEC.duration).toBe(200);
    expect(USER_MESSAGE_ENTRANCE_SPEC.easing).toBe("easeOut");
    expect(USER_MESSAGE_ENTRANCE_INITIAL).toEqual({
      opacity: 0,
      translateY: 10,
      scale: 0.98,
    });
    expect(USER_MESSAGE_ENTRANCE_SPEC.keyframes).toEqual({
      opacity: [0, 1],
      translateY: [10, 0],
      scale: [0.98, 1],
    });

    expect(ASSISTANT_MESSAGE_ENTRANCE_SPEC.ignoreReduceMotion).not.toBe(true);
    expect(ASSISTANT_MESSAGE_ENTRANCE_SPEC.duration).toBe(190);
    expect(ASSISTANT_MESSAGE_ENTRANCE_SPEC.easing).toBe("easeOut");
    expect(ASSISTANT_MESSAGE_ENTRANCE_INITIAL).toEqual({
      opacity: 0,
      translateY: 6,
    });
    expect(ASSISTANT_MESSAGE_ENTRANCE_SPEC.keyframes).toEqual({
      opacity: [0, 1],
      translateY: [6, 0],
    });
  });
});

describe("advanceStreamingReveal", () => {
  test("steps at fast base pace for small backlogs", () => {
    expect(STREAM_REVEAL_BASE_STEP).toBe(2);
    expect(STREAM_REVEAL_CATCHUP_DIVISOR).toBe(5);
    expect(STREAM_REVEAL_FRAME_MS).toBe(16);

    const text = "Hello!";
    expect(advanceStreamingReveal(text, 0)).toBe(2);
    expect(advanceStreamingReveal(text, 2)).toBe(4);
    expect(advanceStreamingReveal(text, 4)).toBe(6);
    expect(advanceStreamingReveal(text, 6)).toBe(6);
  });

  test("accelerates adaptively on large bursts", () => {
    const burst = "x".repeat(100);
    const next = advanceStreamingReveal(burst, 0);
    expect(next).toBe(Math.ceil(100 / 5));

    // Stepping repeatedly converges quickly within a short burst of frames.
    let cursor = 0;
    let frames = 0;
    while (cursor < burst.length && frames < 40) {
      cursor = advanceStreamingReveal(burst, cursor);
      frames += 1;
    }
    expect(cursor).toBe(burst.length);
    expect(frames).toBeLessThanOrEqual(20);
  });

  test("never splits UTF-16 emoji surrogate pairs", () => {
    const withEmoji = "a😀b🚀c";
    // Indices: 'a'=0, 😀=1..2, 'b'=3, 🚀=4..5, 'c'=6 (length 7)
    expect(clampSurrogateBoundary(withEmoji, 2)).toBe(3);
    expect(clampSurrogateBoundary(withEmoji, 5)).toBe(6);

    // Base step 2 from 0 would land at 2 (middle of 😀); must advance to 3.
    expect(advanceStreamingReveal(withEmoji, 0)).toBe(3);
    expect(withEmoji.slice(0, advanceStreamingReveal(withEmoji, 0))).toBe("a😀");

    // Next step 2 from 3 would land at 5 (middle of 🚀); must advance to 6.
    expect(advanceStreamingReveal(withEmoji, 3)).toBe(6);
    expect(withEmoji.slice(0, advanceStreamingReveal(withEmoji, 3))).toBe("a😀b🚀");

    // Final step finishes cleanly at length 7.
    expect(advanceStreamingReveal(withEmoji, 6)).toBe(7);

    // Handles lone dangling high surrogate safely without jumping past unrelated text.
    const loneHigh = "a\uD83Db";
    expect(clampSurrogateBoundary(loneHigh, 2)).toBe(2);
    expect(advanceStreamingReveal(loneHigh, 0)).toBe(2);
  });

  test("flushes immediately when non-streaming or text shrinks/resets", () => {
    expect(advanceStreamingReveal("Completed reply", 0, false)).toBe(15);
    expect(advanceStreamingReveal("short", 42, true)).toBe(5);
    expect(advanceStreamingReveal("", 5, true)).toBe(0);
    expect(advanceStreamingReveal("abc", -4, true)).toBe(2);
  });
});

describe("resolveRevealedStreamingText", () => {
  test("returns full text when non-streaming, reduced motion, or caught up", () => {
    expect(resolveRevealedStreamingText("Hello 😀 world", 0, false, false)).toBe("Hello 😀 world");
    expect(resolveRevealedStreamingText("Hello 😀 world", 0, true, true)).toBe("Hello 😀 world");
    expect(resolveRevealedStreamingText("Hello 😀 world", 99, true, false)).toBe("Hello 😀 world");
  });

  test("slices safely while actively streaming", () => {
    expect(resolveRevealedStreamingText("a😀b", 0, true, false)).toBe("");
    expect(resolveRevealedStreamingText("a😀b", 2, true, false)).toBe("a😀");
    expect(resolveRevealedStreamingText("a😀b", 1, true, false)).toBe("a");
  });
});

describe("createTimelineEntranceTracker", () => {
  test("never animates items from initial load even if detail loads asynchronously", () => {
    const tracker = createTimelineEntranceTracker();
    const ctx = "env-1:thread-a";

    // Before ThreadDetail finishes loading: empty & unloaded must NOT hydrate.
    tracker.sync(ctx, [], false);
    // Initial history arrives.
    tracker.sync(ctx, ["m1", "m2", "m3"], true);

    expect(tracker.consume(ctx, "m1")).toBe(false);
    expect(tracker.consume(ctx, "m2")).toBe(false);
    expect(tracker.consume(ctx, "m3")).toBe(false);
  });

  test("animates first message in a genuinely empty hydrated thread", () => {
    const tracker = createTimelineEntranceTracker();
    const ctx = "env-1:thread-new";

    tracker.sync(ctx, [], true);
    tracker.sync(ctx, ["u1"], true);

    expect(tracker.peek(ctx, "u1")).toBe(true);
    expect(tracker.consume(ctx, "u1")).toBe(true);
    expect(tracker.consume(ctx, "u1")).toBe(false);
  });

  test("animates newly appended live items exactly once", () => {
    const tracker = createTimelineEntranceTracker();
    const ctx = "env-1:thread-a";

    tracker.sync(ctx, ["m1", "m2"], true);
    // Two new items appended (e.g. user prompt + streaming assistant reply).
    tracker.sync(ctx, ["m1", "m2", "u3", "a3"], true);

    expect(tracker.consume(ctx, "u3")).toBe(true);
    expect(tracker.consume(ctx, "u3")).toBe(false);
    expect(tracker.consume(ctx, "a3")).toBe(true);
    expect(tracker.consume(ctx, "a3")).toBe(false);

    // Subsequent syncs (e.g. streaming deltas or re-render) never re-queue seen items.
    tracker.sync(ctx, ["m1", "m2", "u3", "a3"], true);
    expect(tracker.consume(ctx, "u3")).toBe(false);
    expect(tracker.consume(ctx, "a3")).toBe(false);
  });

  test("does not animate prepended earlier history items from loadEarlier", () => {
    const tracker = createTimelineEntranceTracker();
    const ctx = "env-1:thread-a";

    tracker.sync(ctx, ["m10", "m11"], true);
    tracker.sync(ctx, ["m8", "m9", "m10", "m11"], true);

    expect(tracker.consume(ctx, "m8")).toBe(false);
    expect(tracker.consume(ctx, "m9")).toBe(false);
    expect(tracker.consume(ctx, "m10")).toBe(false);
    expect(tracker.consume(ctx, "m11")).toBe(false);

    // Appending after pagination still animates the new tail message.
    tracker.sync(ctx, ["m8", "m9", "m10", "m11", "u12"], true);
    expect(tracker.consume(ctx, "u12")).toBe(true);
  });

  test("resets cleanly on thread switch and ignores stale context checks", () => {
    const tracker = createTimelineEntranceTracker();

    tracker.sync("env-1:thread-a", ["a1"], true);
    tracker.sync("env-1:thread-a", ["a1", "a2"], true);
    expect(tracker.peek("env-1:thread-a", "a2")).toBe(true);

    // Switch to thread B: thread A's pending animation is discarded and B's items do not animate.
    tracker.sync("env-1:thread-b", ["b1", "b2"], true);
    expect(tracker.consume("env-1:thread-a", "a2")).toBe(false);
    expect(tracker.consume("env-1:thread-b", "b1")).toBe(false);
    expect(tracker.consume("env-1:thread-b", "b2")).toBe(false);

    // Switching back to thread A re-hydrates cleanly (no replay even if new items arrived while away).
    tracker.sync("env-1:thread-a", ["a1", "a2", "a3"], true);
    expect(tracker.consume("env-1:thread-a", "a2")).toBe(false);
    expect(tracker.consume("env-1:thread-a", "a3")).toBe(false);
  });

  test("bounds pending entrance IDs on huge bursts", () => {
    const tracker = createTimelineEntranceTracker();
    const ctx = "env-1:thread-burst";

    tracker.sync(ctx, ["base"], true);
    const ids = ["base", ...Array.from({ length: 40 }, (_, i) => `m${i}`)];
    tracker.sync(ctx, ids, true);

    // Oldest entries trimmed, most recent entries remain eligible.
    expect(tracker.consume(ctx, "m0")).toBe(false);
    expect(tracker.consume(ctx, "m7")).toBe(false);
    expect(tracker.consume(ctx, "m8")).toBe(true);
    expect(tracker.consume(ctx, "m39")).toBe(true);
  });
});
