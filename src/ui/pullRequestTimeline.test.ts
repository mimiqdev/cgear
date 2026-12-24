import { expect, test } from "nsh/test";

import type {
  PullRequestActivityEntry,
  PullRequestCheck,
  PullRequestReviewThread,
} from "../contracts";
import {
  buildPullRequestConversations,
  buildPullRequestTimelineEvents,
  filterAndSortPullRequestConversations,
  groupPullRequestChecks,
  isBotAuthor,
} from "./pullRequestTimeline";

test("isBotAuthor identifies bot logins cleanly", () => {
  expect(isBotAuthor("github-actions[bot]")).toBe(true);
  expect(isBotAuthor("dependabot")).toBe(true);
  expect(isBotAuthor("codecov")).toBe(true);
  expect(isBotAuthor("mrtoniliu")).toBe(false);
  expect(isBotAuthor("")).toBe(false);
});

test("buildPullRequestConversations merges threads, comments, and reviews and filters bots/resolved", () => {
  const threads: PullRequestReviewThread[] = [
    {
      id: "rt_1",
      path: "src/app.ts",
      line: 12,
      side: "right",
      isResolved: true,
      isOutdated: false,
      comments: [
        {
          id: "c_rt1",
          author: "reviewer",
          text: "Fixed now",
          truncated: false,
          occurredAt: "2026-12-24T10:00:00Z",
        },
      ],
      nextCommentsCursor: null,
    },
    {
      id: "rt_2",
      path: "src/app.ts",
      line: 25,
      side: "right",
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c_rt2",
          author: "alice",
          text: "Please rename this helper",
          truncated: false,
          occurredAt: "2026-12-24T12:00:00Z",
        },
      ],
      nextCommentsCursor: null,
    },
  ];
  const comments: PullRequestActivityEntry[] = [
    {
      id: "c_bot",
      author: "vercel[bot]",
      text: "Preview deployed",
      truncated: false,
      occurredAt: "2026-12-24T11:00:00Z",
    },
    {
      id: "c_human",
      author: "bob",
      text: "Looks solid overall",
      truncated: false,
      occurredAt: "2026-12-24T13:00:00Z",
    },
  ];
  const reviews: PullRequestActivityEntry[] = [
    {
      id: "r_1",
      author: "carol",
      text: "Ship it!",
      truncated: false,
      occurredAt: "2026-12-24T14:00:00Z",
      reviewState: "APPROVED",
    },
  ];

  const all = buildPullRequestConversations({ threads, comments, reviews });
  expect(all).toHaveLength(5);

  const filteredDefault = filterAndSortPullRequestConversations(
    all,
    { showBots: false, showResolved: false },
    "newest",
  );
  expect(filteredDefault.hiddenCount).toBe(2);
  expect(filteredDefault.visible.map((item) => item.id)).toEqual([
    "review:r_1",
    "comment:c_human",
    "thread:rt_2",
  ]);

  const filteredAllOldest = filterAndSortPullRequestConversations(
    all,
    { showBots: true, showResolved: true },
    "oldest",
  );
  expect(filteredAllOldest.hiddenCount).toBe(0);
  expect(filteredAllOldest.visible.map((item) => item.id)).toEqual([
    "thread:rt_1",
    "comment:c_bot",
    "thread:rt_2",
    "comment:c_human",
    "review:r_1",
  ]);
});

test("buildPullRequestTimelineEvents interleaves commits, reviews, and comments by timestamp", () => {
  const events = buildPullRequestTimelineEvents({
    commits: [
      {
        id: "abc1234",
        author: "dev",
        text: "feat: initial commit",
        truncated: false,
        occurredAt: "2026-12-24T09:00:00Z",
      },
    ],
    reviews: [
      {
        id: "rev1",
        author: "lead",
        text: "LGTM",
        truncated: false,
        occurredAt: "2026-12-24T11:00:00Z",
        reviewState: "APPROVED",
      },
    ],
    comments: [
      {
        id: "com1",
        author: "dev",
        text: "Ready for review",
        truncated: false,
        occurredAt: "2026-12-24T10:00:00Z",
      },
    ],
    order: "oldest",
  });

  expect(events.map((e) => `${e.kind}:${e.id}`)).toEqual([
    "commit:commit:abc1234",
    "comment:comment:com1",
    "review:review:rev1",
  ]);
});

test("groupPullRequestChecks partitions failing, pending, and completed checks", () => {
  const checks: PullRequestCheck[] = [
    { name: "lint", status: "passing" },
    { name: "unit", status: "failing" },
    { name: "e2e", status: "pending" },
    { name: "docs", status: "neutral" },
  ];
  const grouped = groupPullRequestChecks(checks);
  expect(grouped.attention.map((c) => c.name)).toEqual(["unit"]);
  expect(grouped.running.map((c) => c.name)).toEqual(["e2e"]);
  expect(grouped.completed.map((c) => c.name)).toEqual(["lint", "docs"]);
});
