import { describe, expect, open, test } from "nsh/test";

describe("Topic Lead PR and Issue panels", () => {
  test("resolves bound primary project for PR and Issue panels and shows guidance when unbound", async () => {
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
      expect(app.shows("id:pr-merge-submit")).toBe(false);
      await app.waitUntil(() => {
        const calls = app.texts("id:recorded-calls")[0] ?? "";
        return (
          calls.includes("resolveProjectPullRequest:proj-user-primary:#198") &&
          calls.includes("fetchProjectPullRequestDiscussions:proj-user-primary") &&
          calls.includes("fetchProjectPullRequestActivity:proj-user-primary:comments")
        );
      });
      const prCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(prCalls.includes("BAD:")).toBe(false);
      expect(prCalls.includes("proj-scratch-panels")).toBe(false);

      // PR actions menu hides watch/unwatch on Topic Lead threads.
      await app.press("id:pr-actions-menu");
      await app.waitUntil(() => app.texts().includes("Copy PR link"));
      expect(app.texts()).not.toContain("Watch PR until merged");
      expect(app.texts()).not.toContain("Stop watching PR");
      await app.keyboard.press("escape");

      // Bound Topic Lead opening Pull Request tab directly (no target PR) shows clean empty state with zero scratch errors.
      await app.press("id:tab-pr-direct");
      await app.waitFor("id:pr-topic-lead-empty");
      expect(app.texts()).toContain("No pull request selected");
      expect(app.texts().some((t) => t.includes("topic_scratch_private"))).toBe(false);
      expect(app.texts("id:recorded-calls")[0]).toBe("NONE");

      // Cold-load race: if topics hydrate after PullRequestPanel mounts, any stale scratch error and PR cache entry are cleared.
      await app.press("id:tab-pr-delayed-topic");
      await app.waitUntil(() => app.texts().some((t) => t.includes("topic_scratch_private")));
      await app.press("id:set-bound");
      await app.waitFor("id:pr-topic-lead-empty");
      expect(app.texts().some((t) => t.includes("topic_scratch_private"))).toBe(false);
      await app.waitUntil(() =>
        (app.texts("id:recorded-calls")[0] ?? "").includes("clearThreadPullRequest:th-lead-panels"),
      );

      // Bound Topic Lead Issue #196 loads read-only via primary project.
      await app.press("id:tab-issue");
      await app.waitUntil(() => app.texts().includes("Topic Lead panel resolution"));
      expect(app.shows("id:issue-comment-input")).toBe(false);
      expect(app.shows("id:issue-unlink")).toBe(false);
      const issueCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(issueCalls.includes("readProjectIssue:proj-user-primary:196")).toBe(true);
      expect(issueCalls.includes("BAD:")).toBe(false);
      expect(issueCalls.includes("proj-scratch-panels")).toBe(false);

      // Bound Topic Lead Timeline hides proposed-plan Save button and routes Issue links to onOpenIssue.
      await app.press("id:tab-timeline");
      await app.waitFor("id:proposed-plan-msg-lead-plan-0-card");
      expect(app.shows("id:proposed-plan-msg-lead-plan-0-save")).toBe(false);
      await app.press("text:Issue #196");
      await app.waitUntil(
        () => app.texts("id:opened-issues")[0] === "github.com/mimiqdev/cgear#196",
      );

      // Bound Topic Lead quick preview loads via primary project and hides Open in panel.
      await app.press("id:tab-preview");
      await app.waitFor("id:file-quick-preview-editor");
      expect(app.shows("id:file-quick-preview-open-panel")).toBe(false);
      expect(app.texts("id:recorded-calls")[0]).toBe("readProjectFile:proj-user-primary:README.md");
      await app.press("id:file-quick-preview-close");

      // Unbound Topic Lead shows clean guidance states and makes zero requests.
      await app.press("id:set-unbound");
      await app.press("id:tab-issue");
      await app.waitFor("id:issue-topic-unbound-empty");
      expect(app.texts()).toContain("Bind a project to this Topic to view issues.");
      await app.press("id:issue-topic-unbound-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "1");

      await app.press("id:tab-pr");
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
