import type { TopicLeadMeta, TopicTreeRowResult } from "./sidebarListRows";

export interface TopicNeedsYouBadge {
  readonly count: number;
  readonly label: string;
  readonly tooltip: string;
  readonly accessibilityLabel: string;
}

/**
 * Formats an active Topic run duration into a compact single-line string:
 * `0s`, `45s`, `3m 05s`, `1h 12m`.
 * Intentionally avoids bare `Nm`/`Nh` forms so elapsed time stays distinct from
 * relative chat timestamps (which match `/^\d+[mhd]$|^now$/`).
 */
export function formatTopicElapsed(
  startedAtMs: number | null | undefined,
  nowMs: number,
): string | null {
  if (
    startedAtMs === null ||
    startedAtMs === undefined ||
    !Number.isFinite(startedAtMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

/**
 * Resolves the highest-priority `Needs You` pill for a Topic row.
 * Excludes non-actionable `automation_paused` items when `actionableAttentionCount`
 * is provided so normal paused Topics stay distinct from user-blocking requests.
 */
export function resolveTopicNeedsYouBadge(
  meta: Pick<TopicLeadMeta, "attentionCount" | "actionableAttentionCount">,
): TopicNeedsYouBadge | null {
  const count = meta.actionableAttentionCount ?? meta.attentionCount;
  if (count <= 0) return null;
  return {
    count,
    label: String(count),
    tooltip: count === 1 ? "Needs You (1 item)" : `Needs You (${count} items)`,
    accessibilityLabel: count === 1 ? "Needs You: 1 item" : `Needs You: ${count} items`,
  };
}

/** Returns true when a Topic Lead row should display an independent unread dot. */
export function shouldShowTopicUnreadDot(
  meta: Pick<TopicLeadMeta, "hasUnread">,
): boolean {
  return meta.hasUnread === true;
}

/** Returns true when at least one visible Topic row is running with a valid elapsed timestamp. */
export function hasAnyRunningTopicWithElapsed(
  rows: readonly TopicTreeRowResult[],
): boolean {
  for (const item of rows) {
    const meta = item.topicLead;
    if (
      meta !== undefined &&
      meta.isRunning &&
      meta.runningStartedAtMs !== null &&
      Number.isFinite(meta.runningStartedAtMs)
    ) {
      return true;
    }
  }
  return false;
}

export interface TopicElapsedTicker {
  readonly isActive: () => boolean;
  setActive(active: boolean): void;
  dispose(): void;
}

export interface CreateTopicElapsedTickerOptions {
  readonly onTick: (nowMs: number) => void;
  readonly intervalMs?: number;
  readonly immediate?: "sync" | "microtask" | "none";
  readonly now?: () => number;
  readonly setIntervalFn?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

/**
 * Single shared 1s timer controller for visible running Topic elapsed readouts.
 * Creates no interval while idle and clears automatically when deactivated or disposed.
 */
export function createTopicElapsedTicker(
  options: CreateTopicElapsedTickerOptions,
): TopicElapsedTicker {
  const intervalMs = options.intervalMs ?? 1_000;
  const immediate = options.immediate ?? "sync";
  const now = options.now ?? (() => Date.now());
  const setIntervalFn =
    options.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
  const clearIntervalFn =
    options.clearIntervalFn ?? ((id) => clearInterval(id));

  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stop = () => {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  };

  return {
    isActive: () => timer !== null,
    setActive(active: boolean) {
      if (disposed) return;
      if (!active) {
        stop();
        return;
      }
      if (timer !== null) return;
      if (immediate === "sync") {
        options.onTick(now());
      } else if (immediate === "microtask") {
        queueMicrotask(() => {
          if (!disposed && timer !== null) {
            options.onTick(now());
          }
        });
      }
      timer = setIntervalFn(() => {
        if (disposed) {
          stop();
          return;
        }
        options.onTick(now());
      }, intervalMs);
    },
    dispose() {
      disposed = true;
      stop();
    },
  };
}
