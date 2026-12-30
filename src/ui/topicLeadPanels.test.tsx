import { describe, expect, open, test } from "nsh/test";

describe("Topic Lead PR and Issue panels", () => {
  test("resolves bound primary project for PR and Issue panels, browses all bound repos with drill-down and back navigation, keeps ordinary threads unchanged, and shows guidance when unbound", async () => {
    const app = await open("./topicLeadPanels.fixture.tsx", {
      platform: "linux",
      width: 720,
      height: 800,
    });
    try {
      // Bound Topic Lead PR #198 loads via primary project without touching topic_scratch.
      await app.waitUntil(() => app.texts().includes("Redesign TopicOverviewPage"));
      expect(
        app.texts().some((t) =>
          t.includes("Topic scratch projects cannot be accessed directly via project endpoints."),
        ),
      ).toBe(false);
      await app.waitUntil(() => {
        const calls = app.texts("id:recorded-calls")[0] ?? "";
        return (
          calls.includes("fetchThreadPullRequests:th-lead-panels") &&
          calls.includes("resolveProjectPullRequest:proj-user-primary:#198") &&
          calls.includes("fetchProjectPullRequestDiscussions:proj-user-primary") &&
          calls.includes("fetchProjectPullRequestActivity:proj-user-primary:comments")
        );
      });
      const prCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(prCalls.includes("proj-scratch-panels")).toBe(false);

      // Primary bound-project PR exposes Merge, floating Review/Comment composer, and accurate Watch state.
      expect(app.shows("id:pr-merge-submit")).toBe(true);
      expect(app.shows("id:pr-floating-composer")).toBe(true);

      // PR actions menu exposes Stop watching PR (loaded from fetchThreadPullRequests) and Merge method options.
      await app.press("id:pr-actions-menu");
      await app.waitUntil(() => app.texts().includes("Copy PR link"));
      expect(app.texts()).toContain("Stop watching PR");
      expect(app.texts()).toContain("Merge method");
      await app.keyboard.press("escape");

      // Clicking Back to Pull Requests clears chat-linked targetPullRequest and reveals the Topic PR list.
      await app.press("id:pr-back-to-list");
      await app.waitFor("id:topic-prs-list");
      expect(app.texts("id:cleared-pr")[0]).toBe("1");
      // Single bound project hides the project filter dropdown.
      expect(app.shows("id:topic-prs-project-filter")).toBe(false);
      await app.waitUntil(() => app.shows("id:topic-pr-row-proj-user-primary-198"));

      // Bind a second repository and verify multi-repo PR browser fetches all bound repos in parallel.
      await app.press("id:set-multi-bound");
      await app.waitFor("id:topic-prs-project-filter");
      await app.waitUntil(() => {
        const calls = app.texts("id:recorded-calls")[0] ?? "";
        return (
          calls.includes("listGlobalPullRequests:proj-user-primary:open") &&
          calls.includes("listGlobalPullRequests:proj-user-secondary:open")
        );
      });
      await app.waitUntil(
        () =>
          app.shows("id:topic-pr-row-proj-user-primary-198") &&
          app.shows("id:topic-pr-row-proj-user-secondary-301"),
      );

      // Switching PR state toggle to Merged fetches merged PRs across bound repos.
      await app.press("id:topic-prs-state-merged");
      await app.waitUntil(() => app.shows("id:topic-pr-row-proj-user-primary-180"));
      await app.press("id:topic-prs-state-open");
      await app.waitUntil(() => app.shows("id:topic-pr-row-proj-user-secondary-301"));

      // Clicking a primary bound-repo PR from the Topic list also enables Merge & Review composer.
      await app.press("id:topic-pr-row-proj-user-primary-198");
      await app.waitUntil(() => app.texts().includes("Redesign TopicOverviewPage"));
      expect(app.shows("id:pr-merge-submit")).toBe(true);
      expect(app.shows("id:pr-floating-composer")).toBe(true);
      await app.press("id:pr-back-to-list");
      await app.waitFor("id:topic-prs-list");

      // Clicking a non-primary bound-repo PR loads its detail using that repo's projectId
      // and stays read-only (since backend merge/review endpoints run against the primary root).
      await app.press("id:topic-pr-row-proj-user-secondary-301");
      await app.waitUntil(() => app.texts().includes("Update architecture guide"));
      await app.waitUntil(() => {
        const calls = app.texts("id:recorded-calls")[0] ?? "";
        return (
          calls.includes("resolveProjectPullRequest:proj-user-secondary:#301") &&
          calls.includes("fetchProjectPullRequestDiscussions:proj-user-secondary") &&
          calls.includes("fetchProjectPullRequestActivity:proj-user-secondary:comments")
        );
      });
      expect(app.shows("id:pr-merge-submit")).toBe(false);
      expect(app.shows("id:pr-floating-composer")).toBe(false);
      await app.press("id:pr-back-to-list");
      await app.waitFor("id:topic-prs-list");

      // Multi-repo Topic Lead Issues tab fetches all bound repos, deduplicates, filters, drills into non-primary repo, and returns.
      await app.press("id:tab-issue-direct");
      await app.waitFor("id:topic-issues-list");
      await app.waitFor("id:topic-issues-project-filter");
      await app.waitUntil(() => {
        const calls = app.texts("id:recorded-calls")[0] ?? "";
        return (
          calls.includes("listGlobalIssues:proj-user-primary:open") &&
          calls.includes("listGlobalIssues:proj-user-secondary:open")
        );
      });
      await app.waitUntil(
        () =>
          app.shows("id:topic-issue-row-proj-user-primary-196") &&
          app.shows("id:topic-issue-row-proj-user-secondary-210"),
      );
      // Duplicate cgear#196 from secondary project is deduplicated.
      expect(app.shows("id:topic-issue-row-proj-user-secondary-196")).toBe(false);

      // State toggle to Closed shows closed issues.
      await app.press("id:topic-issues-state-closed");
      await app.waitUntil(() => app.shows("id:topic-issue-row-proj-user-primary-150"));
      await app.press("id:topic-issues-state-open");
      await app.waitUntil(() => app.shows("id:topic-issue-row-proj-user-secondary-210"));

      // Drill into non-primary bound-repo issue #210 and navigate back to list.
      await app.press("id:topic-issue-row-proj-user-secondary-210");
      await app.waitUntil(() => app.texts().includes("Fix broken docs nav link"));
      const secondaryIssueCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(secondaryIssueCalls.includes("readProjectIssue:proj-user-secondary:210")).toBe(true);
      await app.press("id:issue-back-to-list");
      await app.waitFor("id:topic-issues-list");

      // Bound Topic Lead chat-linked Issue #196 loads via primary project, allows commenting, and navigates back cleanly.
      await app.press("id:set-bound");
      await app.press("id:tab-issue");
      await app.waitUntil(() => app.texts().includes("Topic Lead panel resolution"));
      expect(app.shows("id:issue-comment-input")).toBe(true);
      const issueCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(issueCalls.includes("readProjectIssue:proj-user-primary:196")).toBe(true);
      expect(issueCalls.includes("proj-scratch-panels")).toBe(false);
      await app.press("id:issue-back-to-list");
      await app.waitFor("id:topic-issues-list");
      expect(app.texts("id:cleared-issue")[0]).toBe("1");

      // Ordinary thread keeps single-branch PR and empty linked-issue behavior without calling global list endpoints.
      await app.press("id:set-ordinary");
      await app.press("id:tab-pr-direct");
      await app.waitUntil(() => app.texts().includes("No pull request linked"));
      expect(app.shows("id:topic-prs-list")).toBe(false);
      expect((app.texts("id:recorded-calls")[0] ?? "").includes("listGlobalPullRequests")).toBe(false);

      await app.press("id:tab-issue-direct");
      await app.waitUntil(() => app.texts().includes("No issue selected"));
      expect(app.shows("id:topic-issues-list")).toBe(false);
      expect((app.texts("id:recorded-calls")[0] ?? "").includes("listGlobalIssues")).toBe(false);

      // Bound Topic Lead Timeline routes Issue links to onOpenIssue.
      await app.press("id:set-bound");
      await app.press("id:tab-timeline");
      await app.waitFor("id:proposed-plan-msg-lead-plan-0-card");
      await app.press("text:Issue #196");
      await app.waitUntil(
        () => app.texts("id:opened-issues")[0] === "github.com/mimiqdev/cgear#196",
      );

      // Bound Topic Lead quick preview loads via primary project.
      await app.press("id:tab-preview");
      await app.waitFor("id:file-quick-preview-editor");
      expect(app.texts("id:recorded-calls")[0]).toBe("readProjectFile:proj-user-primary:README.md");
      await app.press("id:file-quick-preview-close");

      // Unbound Topic Lead shows clean guidance states and makes zero requests.
      await app.press("id:set-unbound");
      await app.press("id:tab-issue-direct");
      await app.waitFor("id:issue-topic-unbound-empty");
      expect(app.texts()).toContain("Bind a project to this Topic to view issues.");
      await app.press("id:issue-topic-unbound-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "1");

      await app.press("id:tab-pr-direct");
      await app.waitFor("id:pr-topic-unbound-empty");
      expect(app.texts()).toContain("Bind a project to this Topic to view pull requests.");
      await app.press("id:pr-topic-unbound-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "2");
      expect(app.texts("id:recorded-calls")[0]).toBe("NONE");

      // Unbound Topic Lead quick preview shows binding guidance with Open Overview and no error/retry/open-in-panel.
      await app.press("id:tab-preview");
      await app.waitFor("id:file-quick-preview-topic-unbound-empty");
      expect(app.texts()).toContain("Bind a project to this Topic to preview files.");
      expect(app.shows("id:file-quick-preview-error")).toBe(false);
      expect(app.shows("id:file-quick-preview-retry")).toBe(false);
      expect(app.shows("id:file-quick-preview-open-panel")).toBe(false);
      expect(app.texts("id:recorded-calls")[0]).toBe("NONE");
      await app.press("id:file-quick-preview-topic-unbound-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "3");
    } finally {
      app.dispose();
    }
  });
});
