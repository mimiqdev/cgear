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

      // Bound Topic Lead Issue #196 loads read-only via primary project.
      await app.press("id:tab-issue");
      await app.waitUntil(() => app.texts().includes("Topic Lead panel resolution"));
      expect(app.shows("id:issue-comment-input")).toBe(false);
      expect(app.shows("id:issue-unlink")).toBe(false);
      const issueCalls = app.texts("id:recorded-calls")[0] ?? "";
      expect(issueCalls.includes("readProjectIssue:proj-user-primary:196")).toBe(true);
      expect(issueCalls.includes("BAD:")).toBe(false);
      expect(issueCalls.includes("proj-scratch-panels")).toBe(false);

      // Unbound Topic Lead shows clean guidance states and makes zero requests.
      await app.press("id:set-unbound");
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
    } finally {
      app.dispose();
    }
  });
});
