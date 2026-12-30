import { describe, expect, open, test } from "nsh/test";

describe("Topic Lead UI polish", () => {
  test("skips topic_scratch requests, shows empty states, keeps header non-overlapping, and hides Lead approval pill", async () => {
    const app = await open("./topicLeadUi.fixture.tsx", {
      platform: "linux",
      width: 1024,
      height: 800,
    });
    try {
      // Topic Lead Changes empty state + no branch toolbar + no worker ceiling or approval pill.
      await app.waitFor("id:vcs-topic-lead-empty");
      expect(app.texts()).toContain("No workspace changes in Topic Lead");
      expect(app.texts().some((t) => t.includes("topic_scratch_private"))).toBe(false);
      expect(app.texts().some((t) => t.includes("Retry branches"))).toBe(false);
      expect(app.shows("id:header-pr-link")).toBe(false);
      expect(app.shows("id:branch-toolbar")).toBe(false);
      expect(app.shows("id:composer-topic-worker-ceiling")).toBe(false);
      expect(app.shows("id:composer-permission-pill")).toBe(false);
      // Noisy Topic Lead status/mode/count/enforcement badges and header Pause button are removed.
      expect(app.shows("id:topic-lead-mode-badge")).toBe(false);
      expect(app.shows("id:topic-pause-toggle")).toBe(false);
      expect(app.shows("id:header-topic-controls")).toBe(false);
      const leadHeaderTexts = app.texts("id:chat-header-wrapper");
      for (const noisy of ["Running", "2 projects", "1 project", "Read-only", "Full", "Enforced", "Advisory", "Pause", "Resume"]) {
        expect(leadHeaderTexts).not.toContain(noisy);
      }

      // Toggle Lead mode to Full: noisy header badges stay absent, permission pill returns.
      await app.press("id:toggle-lead-mode");
      await app.waitFor("id:composer-permission-pill");
      expect(app.shows("id:topic-lead-mode-badge")).toBe(false);
      expect(app.shows("id:header-topic-controls")).toBe(false);
      expect(app.texts("id:chat-header-wrapper")).not.toContain("Full");
      expect(app.texts("id:chat-header-wrapper")).not.toContain("Enforced");

      // Toggle back to Read-only before checking the remaining empty-state assertions.
      await app.press("id:toggle-lead-mode");
      await app.waitUntil(() => !app.shows("id:composer-permission-pill"));
      expect(app.shows("id:topic-lead-mode-badge")).toBe(false);
      expect(app.shows("id:header-topic-controls")).toBe(false);

      // Open Overview action from empty state works.
      await app.press("id:vcs-topic-lead-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "1");

      // Header narrow width (464px): title truncates cleanly with no overlap against Chat | Overview.
      const titleLayout = app.layout("id:header-title-button");
      const chatToggleLayout = app.layout("id:topic-view-toggle-chat");
      expect(titleLayout).not.toBeNull();
      expect(chatToggleLayout).not.toBeNull();
      if (titleLayout && chatToggleLayout) {
        expect(titleLayout.x + titleLayout.width).toBeLessThanOrEqual(chatToggleLayout.x + 1);
      }

      // Files tab empty state.
      await app.press("id:tab-files");
      await app.waitFor("id:files-topic-lead-empty");
      expect(app.texts()).toContain("No workspace files in Topic Lead");

      // Terminal tab empty state.
      await app.press("id:tab-terminal");
      await app.waitFor("id:terminal-topic-lead-empty");
      expect(app.texts()).toContain("No workspace terminal in Topic Lead");

      // Allow any delayed timers (BranchToolbar 80ms / ChangesTab switch refresh) to fire if unguarded.
      await app.wait(250);
      expect(app.texts("id:recorded-calls")[0]).toBe("NONE");

      // Worker thread restores permission pill, hides worker ceiling, and shows only breadcrumb bar.
      await app.press("id:switch-worker");
      await app.waitUntil(() => app.texts("id:active-mode")[0] === "worker");
      await app.waitFor("id:composer-permission-pill");
      await app.waitFor("id:header-topic-controls");
      await app.waitFor("id:topic-worker-breadcrumb");
      const workerChatToggle = app.layout("id:topic-view-toggle-chat");
      const workerControlsLayout = app.layout("id:header-topic-controls");
      expect(workerControlsLayout).not.toBeNull();
      if (workerChatToggle && workerControlsLayout) {
        expect(workerControlsLayout.y).toBeGreaterThanOrEqual(
          workerChatToggle.y + workerChatToggle.height - 1,
        );
      }
      expect(app.shows("id:topic-lead-mode-badge")).toBe(false);
      expect(app.shows("id:topic-pause-toggle")).toBe(false);
      expect(app.shows("id:composer-topic-worker-ceiling")).toBe(false);
      expect(app.shows("id:branch-toolbar")).toBe(true);

      // Normal thread keeps permission pill and branch toolbar without topic controls bar.
      await app.press("id:switch-normal");
      await app.waitUntil(() => app.texts("id:active-mode")[0] === "normal");
      await app.waitFor("id:composer-permission-pill");
      expect(app.shows("id:header-topic-controls")).toBe(false);
      expect(app.shows("id:composer-topic-worker-ceiling")).toBe(false);
      expect(app.shows("id:branch-toolbar")).toBe(true);
    } finally {
      app.dispose();
    }
  });
});
