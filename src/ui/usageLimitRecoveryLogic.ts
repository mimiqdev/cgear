import type { LimitRecoveryState } from "../contracts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export interface UsageLimitRecoveryBannerState {
  readonly title: string;
  readonly reason: string;
  readonly resumeLabel: string;
  readonly countdownLabel: string;
  readonly retryBadge: string | null;
  readonly readyToResume: boolean;
  readonly overdue: boolean;
  readonly canRetryNow: boolean;
  readonly canCancel: boolean;
}

export function formatLimitRecoveryCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  if (totalSeconds === 0) return "now";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

export function isLimitRecoveryOverdue(
  resumeAt: string,
  nowMs: number = Date.now(),
): boolean {
  const resumeAtMs = Date.parse(resumeAt);
  if (!Number.isFinite(resumeAtMs)) return false;
  return nowMs - resumeAtMs > MAX_OVERDUE_ARM_MS;
}

export function computeUsageLimitRecoveryBannerState(
  recovery: LimitRecoveryState,
  nowMs: number = Date.now(),
): UsageLimitRecoveryBannerState {
  const resumeAtMs = Date.parse(recovery.resumeAt);
  const validResume = Number.isFinite(resumeAtMs);
  const remainingMs = validResume ? resumeAtMs - nowMs : 0;
  const readyToResume = validResume && remainingMs <= 0;
  const overdue = validResume && nowMs - resumeAtMs > MAX_OVERDUE_ARM_MS;

  let resumeLabel = recovery.resumeAt;
  if (validResume) {
    const resumeDate = new Date(resumeAtMs);
    const sameDay = new Date(nowMs).toDateString() === resumeDate.toDateString();
    try {
      resumeLabel = sameDay
        ? resumeDate.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : resumeDate.toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
    } catch {
      resumeLabel = recovery.resumeAt;
    }
  }

  return {
    title: "Usage limit reached",
    reason:
      recovery.reason.trim() !== ""
        ? recovery.reason.trim()
        : "Waiting for provider usage limit reset before retrying.",
    resumeLabel: overdue
      ? "Auto-resume expired"
      : readyToResume
        ? "Waiting to retry"
        : validResume
          ? `Resumes at ${resumeLabel}`
          : "Reset time unavailable; retry manually",
    countdownLabel:
      !validResume || overdue
        ? ""
        : readyToResume
          ? "now"
          : `in ${formatLimitRecoveryCountdown(remainingMs)}`,
    retryBadge: recovery.retryCount > 0 ? `Retry #${recovery.retryCount}` : null,
    readyToResume,
    overdue,
    canRetryNow: true,
    canCancel: !overdue,
  };
}
