import { describe, expect, test } from "nsh/test";

import type { GlobalIssueEntry, GlobalPullRequestEntry } from "../contracts";
import {
  ALL_PROJECTS_SENTINEL,
  buildIssueThreadPrompt,
  buildPullRequestThreadPrompt,
  filterAndSortIssues,
  filterAndSortPullRequests,
  formatInboxEmptyMessage,
  formatInboxErrorsSummary,
  formatInboxRelativeTime,
  groupIssues,
  groupPullRequests,
  mergeAndDedupeIssues,
  mergeAndDedupePullRequests,
  parseProjectFilterValue,
  projectFilterSelectValue,
} from "./inboxLogic";

function makePr(overrides: Partial<GlobalPullRequestEntry> = {}): GlobalPullRequestEntry {
  return {
    projectId: "proj-a",
    projectTitle: "Alpha",
    forge: "github",
    host: "github.com",
    repository: "acme/alpha",
    number: 1,
    title: "Fix login redirect",
    url: "https://github.com/acme/alpha/pull/1",
    state: "open",
    headBranch: "fix/login",
    baseBranch: "main",
    reviewState: "none",
    ciStatus: "passing",
    checksPassed: 2,
    checksFailed: 0,
    checksPending: 0,
    author: "alice",
    updatedAt: "2026-12-25T10:00:00Z",
    linkedThreads: [],
    ...overrides,
  };
}

function makeIssue(overrides: Partial<GlobalIssueEntry> = {}): GlobalIssueEntry {
  return {
    projectId: "proj-a",
    projectTitle: "Alpha",
    forge: "github",
    host: "github.com",
    repository: "acme/alpha",
    number: 10,
    url: "https://github.com/acme/alpha/issues/10",
    displayKey: "#10",
    title: "Crash on empty config",
    state: "open",
    labels: ["bug"],
    assignees: ["alice"],
    author: "bob",
    updatedAt: "2026-12-25T10:00:00Z",
    commentCount: 3,
    linkedThreads: [],
    ...overrides,
  };
}

describe("inboxLogic", () => {
  test("filters and sorts pull requests by state, project, query, and updated timestamp", () => {
    const prs = [
      makePr({ number: 1, updatedAt: "2026-12-24T10:00:00Z", state: "open" }),
      makePr({ number: 2, updatedAt: "2026-12-25T12:00:00Z", state: "draft", title: "Draft work" }),
      makePr({ number: 3, updatedAt: "2026-12-25T14:00:00Z", state: "merged", projectId: "proj-b", projectTitle: "Beta" }),
      makePr({ number: 4, updatedAt: "2026-12-25T09:00:00Z", state: "closed", title: "Old login" }),
    ];

    const openOnly = filterAndSortPullRequests(prs, {
      state: "open",
      projectId: null,
      query: "",
    });
    expect(openOnly.map((p) => p.number)).toEqual([2, 1]);

    const mergedBeta = filterAndSortPullRequests(prs, {
      state: "merged",
      projectId: "proj-b",
      query: "beta",
    });
    expect(mergedBeta.map((p) => p.number)).toEqual([3]);

    const byNumber = filterAndSortPullRequests(prs, {
      state: "all",
      projectId: null,
      query: "",
      sort: "number",
    });
    expect(byNumber.map((p) => p.number)).toEqual([4, 3, 2, 1]);
  });

  test("groups pull requests by project and by status order", () => {
    const prs = [
      makePr({ number: 1, state: "merged", projectId: "proj-b", projectTitle: "Zeta" }),
      makePr({ number: 2, state: "open", projectId: "proj-a", projectTitle: "Alpha" }),
      makePr({ number: 3, state: "draft", projectId: "proj-a", projectTitle: "Alpha" }),
    ];

    const byProject = groupPullRequests(prs, "project");
    expect(byProject.map((g) => g.label)).toEqual(["Alpha", "Zeta"]);
    expect(byProject[0]?.items.map((p) => p.number)).toEqual([2, 3]);

    const byStatus = groupPullRequests(prs, "status");
    expect(byStatus.map((g) => g.key)).toEqual(["open", "draft", "merged"]);
  });

  test("filters, searches, and groups issues", () => {
    const issues = [
      makeIssue({ number: 10, labels: ["bug", "urgent"], updatedAt: "2026-12-25T10:00:00Z" }),
      makeIssue({
        number: 11,
        state: "closed",
        title: "Resolved item",
        projectId: "proj-b",
        projectTitle: "Beta",
        labels: ["docs"],
        updatedAt: "2026-12-25T11:00:00Z",
      }),
    ];

    const openBugs = filterAndSortIssues(issues, {
      state: "open",
      projectId: null,
      query: "urgent #10",
    });
    expect(openBugs.map((i) => i.number)).toEqual([10]);

    const byStatus = groupIssues(issues, "status");
    expect(byStatus.map((g) => g.key)).toEqual(["open", "closed"]);

    const byProject = groupIssues(issues, "project");
    expect(byProject.map((g) => g.label)).toEqual(["Alpha", "Beta"]);
  });

  test("formats relative times, empty messages, errors, prompts, and project filter sentinel", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    expect(formatInboxRelativeTime("2026-12-25T11:59:30Z", now)).toBe("just now");
    expect(formatInboxRelativeTime("2026-12-25T11:45:00Z", now)).toBe("15m ago");
    expect(formatInboxRelativeTime("2026-12-25T09:00:00Z", now)).toBe("3h ago");
    expect(formatInboxRelativeTime("2026-12-23T12:00:00Z", now)).toBe("2d ago");

    expect(
      formatInboxEmptyMessage({
        kind: "pull-requests",
        state: "open",
        query: "oauth",
        projectTitle: null,
        hasErrors: false,
      }).title,
    ).toBe("No matching pull requests");

    expect(
      formatInboxErrorsSummary([
        { projectId: "p1", projectTitle: "Alpha", message: "gh missing" },
      ]),
    ).toBe("Alpha: gh missing");

    expect(buildPullRequestThreadPrompt(makePr({ number: 7, title: "Add tests" }))).toContain(
      "acme/alpha#7: Add tests",
    );
    expect(buildIssueThreadPrompt(makeIssue({ number: 42, displayKey: "#42", title: "Fix crash" }))).toContain(
      "acme/alpha#42: Fix crash",
    );

    expect(parseProjectFilterValue(ALL_PROJECTS_SENTINEL)).toBeNull();
    expect(parseProjectFilterValue("proj-a")).toBe("proj-a");
    expect(projectFilterSelectValue(null)).toBe(ALL_PROJECTS_SENTINEL);
    expect(projectFilterSelectValue("proj-a")).toBe("proj-a");
  });

  test("merges, deduplicates by host/repository/number, and sorts multi-repo issues and pull requests", () => {
    const mergedIssues = mergeAndDedupeIssues([
      {
        issues: [
          makeIssue({
            projectId: "proj-a",
            host: "github.com",
            repository: "acme/shared",
            number: 10,
            title: "Older copy",
            updatedAt: "2026-12-25T10:00:00Z",
          }),
          makeIssue({
            projectId: "proj-a",
            host: "github.com",
            repository: "acme/alpha",
            number: 12,
            title: "Alpha latest",
            updatedAt: "2026-12-25T15:00:00Z",
          }),
        ],
        errors: [{ projectId: "proj-c", projectTitle: "Gamma", message: "timeout" }],
        truncated: false,
      },
      {
        issues: [
          makeIssue({
            projectId: "proj-b",
            host: "GitHub.com",
            repository: "Acme/Shared",
            number: 10,
            title: "Newer copy",
            updatedAt: "2026-12-25T13:00:00Z",
          }),
        ],
        errors: [],
        truncated: true,
      },
    ]);
    expect(mergedIssues.issues.map((i) => i.title)).toEqual(["Alpha latest", "Newer copy"]);
    expect(mergedIssues.errors.length).toBe(1);
    expect(mergedIssues.truncated).toBe(true);

    const mergedPrs = mergeAndDedupePullRequests([
      {
        pullRequests: [
          makePr({
            projectId: "proj-a",
            host: "github.com",
            repository: "acme/shared",
            number: 5,
            title: "Older PR",
            updatedAt: "2026-12-25T08:00:00Z",
          }),
          makePr({
            projectId: "proj-a",
            host: "github.com",
            repository: "acme/alpha",
            number: 8,
            title: "Alpha PR",
            updatedAt: "2026-12-25T14:00:00Z",
          }),
        ],
        errors: [],
        truncated: false,
      },
      {
        pullRequests: [
          makePr({
            projectId: "proj-b",
            host: "github.com",
            repository: "acme/shared",
            number: 5,
            title: "Newer PR",
            updatedAt: "2026-12-25T12:00:00Z",
          }),
        ],
        errors: [{ projectId: "proj-d", projectTitle: "Delta", message: "auth failed" }],
        truncated: false,
      },
    ]);
    expect(mergedPrs.pullRequests.map((p) => p.title)).toEqual(["Alpha PR", "Newer PR"]);
    expect(mergedPrs.errors.length).toBe(1);
    expect(mergedPrs.truncated).toBe(false);
  });
});
