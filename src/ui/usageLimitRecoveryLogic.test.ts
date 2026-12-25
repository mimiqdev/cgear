import { describe, expect, test } from "nsh/test";

import {
  MAX_OVERDUE_ARM_MS,
  computeUsageLimitRecoveryBannerState,
  formatLimitRecoveryCountdown,
  isLimitRecoveryOverdue,
} from "./usageLimitRecoveryLogic";

describe("usageLimitRecoveryLogic", () => {
  const nowMs = Date.parse("2026-12-25T10:00:00Z");

  test("formats countdown durations cleanly", () => {
    expect(formatLimitRecoveryCountdown(0)).toBe("now");
    expect(formatLimitRecoveryCountdown(-5000)).toBe("now");
    expect(formatLimitRecoveryCountdown(5_200)).toBe("6s");
    expect(formatLimitRecoveryCountdown(90_000)).toBe("1m 30s");
    expect(formatLimitRecoveryCountdown(3_600_000)).toBe("1h");
    expect(formatLimitRecoveryCountdown(5_400_000)).toBe("1h 30m");
  });

  test("computes upcoming recovery banner state", () => {
    const state = computeUsageLimitRecoveryBannerState(
      {
        failedRunId: "run-1",
        resumeAt: "2026-12-25T10:05:30Z",
        retryCount: 1,
        reason: "429 rate limit exceeded",
      },
      nowMs,
    );
    expect(state.title).toBe("Usage limit reached");
    expect(state.reason).toBe("429 rate limit exceeded");
    expect(state.countdownLabel).toBe("in 5m 30s");
    expect(state.retryBadge).toBe("Retry #1");
    expect(state.readyToResume).toBe(false);
    expect(state.overdue).toBe(false);
    expect(state.canRetryNow).toBe(true);
    expect(state.canCancel).toBe(true);
  });

  test("computes ready-to-retry banner state", () => {
    const state = computeUsageLimitRecoveryBannerState(
      {
        failedRunId: "run-1",
        resumeAt: "2026-12-25T09:59:30Z",
        retryCount: 2,
        reason: "Quota exhausted",
      },
      nowMs,
    );
    expect(state.readyToResume).toBe(true);
    expect(state.overdue).toBe(false);
    expect(state.resumeLabel).toBe("Waiting to retry");
    expect(state.countdownLabel).toBe("now");
    expect(state.retryBadge).toBe("Retry #2");
    expect(state.canRetryNow).toBe(true);
    expect(state.canCancel).toBe(true);
  });

  test("flags overdue recoveries beyond MAX_OVERDUE_ARM_MS", () => {
    const justUnder = new Date(nowMs - MAX_OVERDUE_ARM_MS).toISOString();
    const justOver = new Date(nowMs - MAX_OVERDUE_ARM_MS - 1_000).toISOString();
    expect(isLimitRecoveryOverdue(justUnder, nowMs)).toBe(false);
    expect(isLimitRecoveryOverdue(justOver, nowMs)).toBe(true);

    const state = computeUsageLimitRecoveryBannerState(
      {
        failedRunId: "run-old",
        resumeAt: justOver,
        retryCount: 0,
        reason: "",
      },
      nowMs,
    );
    expect(state.overdue).toBe(true);
    expect(state.resumeLabel).toBe("Auto-resume expired");
    expect(state.countdownLabel).toBe("");
    expect(state.retryBadge).toBeNull();
    expect(state.canRetryNow).toBe(true);
    expect(state.canCancel).toBe(false);
  });
});
