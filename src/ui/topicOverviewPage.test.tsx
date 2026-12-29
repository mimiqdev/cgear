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
      expect(app.texts("id:topic-coordination-settings").join(" ")).toContain(
        "Worker Execution Ceiling",
      );
      expect(app.texts()).toContain("Worker Execution Ceiling");
      const scopeTexts = app.texts("id:topic-scope-section");
      expect(scopeTexts.some((t) => t.includes("Topic Revision:"))).toBe(false);
      expect(scopeTexts.some((t) => t.includes("Lead Session Epoch:"))).toBe(false);

      // Cross-Topic ask grants render and revoke cleanly.
      await app.waitFor("id:topic-ask-grants-section");
      await app.waitFor("id:topic-ask-grant-row-topic-other");
      await app.press("id:topic-ask-grant-revoke-tqag_fixture_1");
      await app.waitUntil(() => app.texts("id:overview-page-events")[0]?.includes("grant:revoke:tqag_fixture_1"));
      await app.waitUntil(() => !app.shows("id:topic-ask-grant-row-topic-other"));

      // Topic usage summary renders inside Scope & Sessions with honest boundaries and reactive range switching.
      await app.waitFor("id:topic-usage-total-tokens");
      expect(app.texts("id:topic-usage-total-tokens").join(" ")).toContain("12.0k");
      expect(app.texts("id:topic-usage-worker-count").join(" ")).toContain("2");
      expect(app.texts("id:topic-usage-lead-worker-split").join(" ")).toContain("Lead 4.0k");
      expect(app.texts("id:topic-usage-lead-worker-split").join(" ")).toContain("Workers 8.0k");
      expect(app.texts("id:topic-usage-human-auto-split").join(" ")).toContain("Human 2.5k");
      expect(app.texts("id:topic-usage-human-auto-split").join(" ")).toContain("Auto 9.5k");
      expect(app.texts("id:topic-usage-human-auto-split").join(" ")).toContain("Lead auto-wakes: 1.5k");
      expect(app.shows("id:topic-usage-unknown-metric")).toBe(true);
      expect(app.texts("id:topic-usage-models-list").join(" ")).toContain("gpt-5.4");
      expect(app.texts("id:topic-usage-models-list").join(" ")).toContain("claude-sonnet-4-6");
      const boundaryText = app.texts("id:topic-usage-boundaries").join(" ");
      expect(boundaryText).toContain("2 runs with unknown usage (not counted as 0)");
      expect(boundaryText).toContain("Excludes 1 archived Worker.");
      expect(boundaryText).toContain("Excludes 1 remote delegation");

      await app.press("id:topic-usage-range-7d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("1.5k"),
      );
      expect(app.shows("id:topic-usage-unknown-metric")).toBe(false);
      await app.press("id:topic-usage-range-30d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("12.0k"),
      );

      // Same-query manual refresh error preserves previously loaded totals.
      await app.press("id:fixture-fail-next-usage");
      await app.press("id:topic-usage-refresh-btn");
      await app.waitFor("id:topic-usage-error");
      expect(app.texts("id:topic-usage-error").join(" ")).toContain("Manual refresh failed");
      expect(app.texts("id:topic-usage-total-tokens").join(" ")).toContain("12.0k");

      // Switching range to a failing query clears stale totals from the previous range.
      await app.press("id:topic-usage-range-90d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-error").join(" ").includes("90d usage failed"),
      );
      expect(app.shows("id:topic-usage-total-tokens")).toBe(false);

      // Recover back to 30d, then verify switching Topics to a failing Topic also clears stale totals.
      await app.press("id:topic-usage-range-30d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("12.0k"),
      );
      await app.press("id:fixture-switch-topic");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-error").join(" ").includes("Topic usage unavailable"),
      );
      expect(app.shows("id:topic-usage-total-tokens")).toBe(false);
      await app.press("id:fixture-switch-topic");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("12.0k"),
      );

      // Unknown-only auto bucket displays "—" and omits 0% instead of showing 0.
      await app.press("id:topic-usage-range-all");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("100"),
      );
      const allHumanAutoText = app.texts("id:topic-usage-human-auto-split").join(" ");
      expect(allHumanAutoText).toContain("Auto —");
      expect(allHumanAutoText).toContain("(0r · 1?)");
      expect(allHumanAutoText).not.toContain("Auto 0");
      expect(allHumanAutoText).not.toContain("(0% · 0r · 1?)");
      expect(allHumanAutoText).toContain("Lead auto-wakes: — (1 unknown run)");
      await app.press("id:topic-usage-range-30d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-total-tokens").join(" ").includes("12.0k"),
      );

      // Paused Topic with an automation_paused attention item displays Paused (not Waiting).
      await app.press("id:fixture-toggle-paused-attention");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Paused"));
      expect(app.texts("id:topic-overview-status").join(" ")).not.toContain("Waiting");
      await app.press("id:fixture-toggle-paused-attention");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Idle"));

      // Switching to C-Gear theme keeps header and sections aligned without overflow.
      await app.press("id:fixture-toggle-cgear");
      const pageBox = app.layout("id:topic-overview-page");
      const headerBox = app.layout("id:topic-overview-header");
      const briefBox = app.layout("id:topic-brief-section");
      const memoryBox = app.layout("id:topic-memory-section");
      const usageBox = app.layout("id:topic-usage-section");
      expect(pageBox && headerBox && briefBox && memoryBox && usageBox).toBeTruthy();
      if (pageBox && headerBox && briefBox && memoryBox && usageBox) {
        expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(briefBox.x + briefBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(memoryBox.x + memoryBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(usageBox.x + usageBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
      }
    } finally {
      app.dispose();
    }
  });

  for (const width of [390, 320]) {
    test(`wraps archived header actions cleanly without overflowing a ${width}px viewport`, async () => {
      const app = await open("./topicOverviewPage.fixture.tsx", {
        platform: "linux",
        width,
        height: 920,
      });
      try {
        await app.waitFor("id:topic-overview-header");
        await app.press("id:fixture-toggle-archive");
        await app.waitFor("id:topic-overview-restore");

        const pageBox = app.layout("id:topic-overview-page");
        const backBox = app.layout("id:topic-overview-back");
        const restoreBox = app.layout("id:topic-overview-restore");
        const rolloverBox = app.layout("id:topic-rollover-session");
        const exportBox = app.layout("id:topic-overview-export-md");
        expect(pageBox && backBox && restoreBox && rolloverBox && exportBox).toBeTruthy();
        if (pageBox && backBox && restoreBox && rolloverBox && exportBox) {
          const rightBound = Math.min(width, pageBox.x + pageBox.width) + 1;
          expect(backBox.x + backBox.width).toBeLessThanOrEqual(rightBound);
          expect(restoreBox.x + restoreBox.width).toBeLessThanOrEqual(rightBound);
          expect(rolloverBox.x + rolloverBox.width).toBeLessThanOrEqual(rightBound);
          expect(exportBox.x + exportBox.width).toBeLessThanOrEqual(rightBound);
        }
      } finally {
        app.dispose();
      }
    });
  }
});
