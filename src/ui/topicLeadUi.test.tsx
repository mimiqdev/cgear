import { describe, expect, open, test } from "nsh/test";

describe("Topic Lead UI polish", () => {
  test("resolves bound project workspace on Topic Lead and shows clean empty states only when unbound", async () => {
    const app = await open("./topicLeadUi.fixture.tsx", {
      platform: "linux",
      width: 1024,
      height: 800,
    });
    try {
      // Bound Topic Lead shows PR link, branch toolbar, and workspace tabs (no scratch empty state).
      await app.waitFor("id:branch-toolbar");
      expect(app.shows("id:vcs-topic-unbound-empty")).toBe(false);
      expect(app.shows("id:header-pr-link")).toBe(true);
      expect(app.shows("id:composer-topic-worker-ceiling")).toBe(false);
      expect(app.shows("id:composer-permission-pill")).toBe(false);
      expect(app.shows("id:topic-recipient-bar")).toBe(false);
      expect(app.texts().some((t) => t.includes("topic_scratch_private"))).toBe(false);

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

      // Toggle back to Read-only.
      await app.press("id:toggle-lead-mode");
      await app.waitUntil(() => !app.shows("id:composer-permission-pill"));

      // Header narrow width (464px): title truncates cleanly with no overlap against Chat | Overview.
      const titleLayout = app.layout("id:header-title-button");
      const chatToggleLayout = app.layout("id:topic-view-toggle-chat");
      expect(titleLayout).not.toBeNull();
      expect(chatToggleLayout).not.toBeNull();
      if (titleLayout && chatToggleLayout) {
        expect(titleLayout.x + titleLayout.width).toBeLessThanOrEqual(chatToggleLayout.x + 1);
      }

      // Bound Topic Lead loads Changes, Files, and Terminal without error.
      await app.press("id:tab-files");
      await app.waitUntil(() => !app.shows("id:files-topic-unbound-empty"));
      await app.waitUntil(() => (app.texts("id:recorded-calls")[0] ?? "").includes("http:listFiles"));
      await app.press("id:tab-terminal");
      await app.waitUntil(() => !app.shows("id:terminal-topic-unbound-empty"));
      await app.waitUntil(() =>
        (app.texts("id:recorded-calls")[0] ?? "").includes("attachTerminal:term-a"),
      );
      expect(app.texts().some((t) => t.includes("topic_scratch_private"))).toBe(false);

      // Switching primary project A -> B resets TerminalTab and never auto-attaches A's PTY.
      await app.press("id:set-primary-b");
      await app.waitUntil(() => (app.texts("id:recorded-calls")[0] ?? "").includes("http:listTerminals"));
      await app.wait(150);
      expect((app.texts("id:recorded-calls")[0] ?? "").includes("attachTerminal:term-a")).toBe(false);

      // Unbound Topic Lead (0 bound projects) hides branch toolbar, shows clean guidance, and makes zero requests.
      await app.press("id:tab-changes");
      await app.press("id:set-lead-unbound");
      await app.waitFor("id:vcs-topic-unbound-empty");
      expect(app.shows("id:branch-toolbar")).toBe(false);
      expect(app.shows("id:header-pr-link")).toBe(false);
      expect(app.texts()).toContain("Bind a project to this Topic");
      await app.press("id:vcs-topic-unbound-open-overview");
      await app.waitUntil(() => app.texts("id:overview-clicks")[0] === "1");

      await app.press("id:tab-files");
      await app.waitFor("id:files-topic-unbound-empty");
      await app.press("id:tab-terminal");
      await app.waitFor("id:terminal-topic-unbound-empty");
      await app.wait(250);
      expect(app.texts("id:recorded-calls")[0]).toBe("NONE");

      // Worker thread restores permission pill, hides worker ceiling, and shows only breadcrumb bar.
      await app.press("id:switch-worker");
      await app.waitUntil(() => app.texts("id:active-mode")[0] === "worker");
      await app.waitFor("id:composer-permission-pill");
      await app.waitFor("id:header-topic-controls");
      await app.waitFor("id:topic-worker-breadcrumb");
      expect(app.shows("id:branch-toolbar")).toBe(true);

      // Normal thread keeps permission pill and branch toolbar without topic controls bar.
      await app.press("id:switch-normal");
      await app.waitUntil(() => app.texts("id:active-mode")[0] === "normal");
      await app.waitFor("id:composer-permission-pill");
      expect(app.shows("id:header-topic-controls")).toBe(false);
      expect(app.shows("id:branch-toolbar")).toBe(true);
    } finally {
      app.dispose();
    }
  });
});
