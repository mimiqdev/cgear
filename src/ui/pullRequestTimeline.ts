// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/pullRequestDetail.logic.ts)
import type {
  PullRequestActivityEntry,
  PullRequestCheck,
  PullRequestReviewThread,
} from "../contracts";

export type PullRequestSortOrder = "newest" | "oldest";

export interface PullRequestCommentFilter {
  readonly showBots: boolean;
  readonly showResolved: boolean;
}

export type PullRequestConversationItem =
  | {
      readonly kind: "thread";
      readonly id: string;
      readonly thread: PullRequestReviewThread;
      readonly author: string;
      readonly occurredAt: string | undefined;
      readonly sortMs: number;
      readonly isResolved: boolean;
    }
  | {
      readonly kind: "comment";
      readonly id: string;
      readonly entry: PullRequestActivityEntry;
      readonly author: string;
      readonly occurredAt: string | undefined;
      readonly sortMs: number;
      readonly isReview: boolean;
    };

export interface PullRequestTimelineEvent {
  readonly kind: "commit" | "review" | "comment";
  readonly id: string;
  readonly author: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly occurredAt: string | undefined;
  readonly sortMs: number;
  readonly reviewState?: string;
}

export interface GroupedPullRequestChecks {
  readonly attention: PullRequestCheck[];
  readonly running: PullRequestCheck[];
  readonly completed: PullRequestCheck[];
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isBotAuthor(author: string): boolean {
  const lower = author.trim().toLowerCase();
  if (lower === "") return false;
  return (
    lower.endsWith("[bot]") ||
    lower.endsWith("-bot") ||
    lower === "dependabot" ||
    lower === "renovate" ||
    lower === "github-actions" ||
    lower === "codecov" ||
    lower === "vercel"
  );
}

export function buildPullRequestConversations(input: {
  readonly threads: readonly PullRequestReviewThread[];
  readonly comments: readonly PullRequestActivityEntry[];
  readonly reviews: readonly PullRequestActivityEntry[];
}): PullRequestConversationItem[] {
  const items: PullRequestConversationItem[] = [];

  for (const thread of input.threads) {
    const first = thread.comments[0];
    const occurredAt = first?.occurredAt;
    items.push({
      kind: "thread",
      id: `thread:${thread.id}`,
      thread,
      author: first?.author ?? "Unknown",
      occurredAt,
      sortMs: parseTimestampMs(occurredAt),
      isResolved: thread.isResolved,
    });
  }

  for (const entry of input.comments) {
    items.push({
      kind: "comment",
      id: `comment:${entry.id}`,
      entry,
      author: entry.author,
      occurredAt: entry.occurredAt,
      sortMs: parseTimestampMs(entry.occurredAt),
      isReview: false,
    });
  }

  for (const entry of input.reviews) {
    const hasBody = entry.text.trim().length > 0;
    const hasState = Boolean(entry.reviewState && entry.reviewState.trim() !== "");
    if (!hasBody && !hasState) continue;
    items.push({
      kind: "comment",
      id: `review:${entry.id}`,
      entry,
      author: entry.author,
      occurredAt: entry.occurredAt,
      sortMs: parseTimestampMs(entry.occurredAt),
      isReview: true,
    });
  }

  return items;
}

export function filterAndSortPullRequestConversations(
  items: readonly PullRequestConversationItem[],
  filter: PullRequestCommentFilter,
  order: PullRequestSortOrder,
): {
  readonly visible: PullRequestConversationItem[];
  readonly hiddenCount: number;
} {
  const visible: PullRequestConversationItem[] = [];
  let hiddenCount = 0;

  for (const item of items) {
    const isBot = isBotAuthor(item.author);
    const isResolved = item.kind === "thread" && item.isResolved;
    if (!filter.showBots && isBot) {
      hiddenCount += 1;
      continue;
    }
    if (!filter.showResolved && isResolved) {
      hiddenCount += 1;
      continue;
    }
    visible.push(item);
  }

  visible.sort((a, b) => {
    const delta = order === "newest" ? b.sortMs - a.sortMs : a.sortMs - b.sortMs;
    return delta !== 0 ? delta : a.id.localeCompare(b.id);
  });

  return { visible, hiddenCount };
}

export function buildPullRequestTimelineEvents(input: {
  readonly commits: readonly PullRequestActivityEntry[];
  readonly reviews: readonly PullRequestActivityEntry[];
  readonly comments: readonly PullRequestActivityEntry[];
  readonly order: PullRequestSortOrder;
}): PullRequestTimelineEvent[] {
  const events: PullRequestTimelineEvent[] = [];

  for (const commit of input.commits) {
    events.push({
      kind: "commit",
      id: `commit:${commit.id}`,
      author: commit.author,
      text: commit.text,
      truncated: commit.truncated,
      occurredAt: commit.occurredAt,
      sortMs: parseTimestampMs(commit.occurredAt),
    });
  }

  for (const review of input.reviews) {
    events.push({
      kind: "review",
      id: `review:${review.id}`,
      author: review.author,
      text: review.text,
      truncated: review.truncated,
      occurredAt: review.occurredAt,
      sortMs: parseTimestampMs(review.occurredAt),
      ...(review.reviewState ? { reviewState: review.reviewState } : {}),
    });
  }

  for (const comment of input.comments) {
    events.push({
      kind: "comment",
      id: `comment:${comment.id}`,
      author: comment.author,
      text: comment.text,
      truncated: comment.truncated,
      occurredAt: comment.occurredAt,
      sortMs: parseTimestampMs(comment.occurredAt),
    });
  }

  events.sort((a, b) => {
    const delta = input.order === "newest" ? b.sortMs - a.sortMs : a.sortMs - b.sortMs;
    return delta !== 0 ? delta : a.id.localeCompare(b.id);
  });

  return events;
}

export function groupPullRequestChecks(
  checks: readonly PullRequestCheck[],
): GroupedPullRequestChecks {
  const attention: PullRequestCheck[] = [];
  const running: PullRequestCheck[] = [];
  const completed: PullRequestCheck[] = [];

  for (const check of checks) {
    if (check.status === "failing") {
      attention.push(check);
    } else if (check.status === "pending") {
      running.push(check);
    } else {
      completed.push(check);
    }
  }

  return { attention, running, completed };
}
