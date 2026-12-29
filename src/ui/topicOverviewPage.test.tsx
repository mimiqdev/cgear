import { describe, expect, open, test } from "nsh/test";

describe("TopicOverviewPage layout and interactions", () => {
  test("renders cohesive header, flat sections, brief optimistic locking, memory list, and bound projects", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 1100,
    });
    try {
      await app.waitFor("id:topic-overview-header");
      await app.waitFor("id:topic-memory-row-flat-hairline-layout");

      // Header includes Back to Lead Chat, title, live status, compact metadata, and page actions.
      const headerText = app.texts("id:topic-overview-header").join(" ");
      expect(headerText).toContain("Unify C-Gear Workspace Surfaces");
      expect(headerText).toContain("Back to Lead Chat");
      expect(headerText).toContain("Epoch 2");
      expect(headerText).toContain("rev 7");
      expect(headerText).toContain("2 projects");
      expect(app.shows("id:topic-overview-status")).toBe(true);
      expect(app.shows("id:topic-rollover-session")).toBe(true);
      expect(app.shows("id:topic-overview-export-md")).toBe(true);

      // Back to Lead Chat routes cleanly from the page header.
      await app.press("id:topic-overview-back");
      await app.waitUntil(() => app.texts("id:overview-page-events")[0]?.includes("back"));

      // Archived state reveals Restore Topic in the header.
      expect(app.shows("id:topic-overview-restore")).toBe(false);
      await app.press("id:fixture-toggle-archive");
      await app.waitFor("id:topic-overview-restore");
      await app.press("id:fixture-toggle-archive");
      await app.waitUntil(() => !app.shows("id:topic-overview-restore"));

      // Memory list renders active flat entries with lock icon and hides superseded by default.
      expect(app.shows("id:topic-memory-row-flat-hairline-layout")).toBe(true);
      expect(app.shows("id:topic-memory-locked-flat-hairline-layout")).toBe(true);
      expect(app.shows("id:topic-memory-row-legacy-card-grid")).toBe(false);

      // Topic Brief conflict handling preserves reload and rebase controls.
      await app.type("id:topic-brief-textarea", " Local draft edit.");
      await app.waitFor("id:topic-brief-unsaved");
      await app.press("id:fixture-bump-remote-brief");
      await app.waitFor("id:topic-brief-reload");
      expect(app.shows("id:topic-brief-rebase")).toBe(true);
      await app.press("id:topic-brief-reload");
      await app.waitUntil(() => !app.shows("id:topic-brief-reload"));

      // Bound projects and coordination settings render without old disconnected footer text.
      expect(app.shows("id:topic-bound-projects-list")).toBe(true);
      expect(app.shows("id:topic-overview-set-primary-proj-b")).toBe(true);
      expect(app.shows("id:topic-overview-project-note-proj-a")).toBe(true);
      expect(app.shows("id:topic-coordination-settings")).toBe(true);
      const scopeTexts = app.texts("id:topic-scope-section");
      expect(scopeTexts.some((t) => t.includes("Topic Revision:"))).toBe(false);
      expect(scopeTexts.some((t) => t.includes("Lead Session Epoch:"))).toBe(false);

      // Switching to C-Gear theme keeps header and sections aligned without overflow.
      await app.press("id:fixture-toggle-cgear");
      const pageBox = app.layout("id:topic-overview-page");
      const headerBox = app.layout("id:topic-overview-header");
      const briefBox = app.layout("id:topic-brief-section");
      const memoryBox = app.layout("id:topic-memory-section");
      expect(pageBox && headerBox && briefBox && memoryBox).toBeTruthy();
      if (pageBox && headerBox && briefBox && memoryBox) {
        expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(briefBox.x + briefBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(memoryBox.x + memoryBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
      }
    } finally {
      app.dispose();
    }
  });
});
