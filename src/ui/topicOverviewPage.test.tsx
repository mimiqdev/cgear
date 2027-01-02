import { describe, expect, open, test } from "nsh/test";

describe("TopicOverviewPage 4-tab layout and interactions", () => {
  for (const action of ["accept", "dismiss"]) {
    test(`consolidates once and lets a human ${action} the suggestion`, async () => {
      const app = await open("./topicOverviewPage.fixture.tsx", { platform: "linux", width: 1100, height: 920 });
      try {
        const events = () => app.texts("id:overview-page-events").join(" ");
        await app.press("id:topic-tab-settings");
        await app.press("id:topic-settings-auto-dream");
        await app.waitUntil(() => events().includes("automatic-false"));
        await app.press("id:topic-tab-memory");
        expect(app.texts("id:topic-memory-last-dream")).toEqual(["Never consolidated"]);
        await app.press("id:topic-memory-dream");
        await app.waitFor("text:Consolidating…");
        expect(events().split("cmd:topicDreamNow").length).toBe(2);
        await app.host.send("finishDream");
        await app.waitFor("text:Promote to Always + Locked");
        expect(app.texts("id:topic-memory-last-dream").join(" ")).toContain("Last consolidated:");
        await app.press(`id:topic-promotion-${action}-mem-3`);
        await app.waitUntil(() => !app.shows("text:Promote to Always + Locked"));
        expect(events()).toContain(`${action}ed`);
      } finally {
        app.dispose();
      }
    });
  }

  test("Memory finishes loading independently of grants and Arena discovery", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 920,
      host: { params: { deferRequests: true } },
    });
    try {
      await app.press("id:topic-tab-memory");
      expect(app.shows("role:progressbar[Loading]")).toBe(true);
      const requests = () => app.texts("id:overview-page-events")[0]!.split(",").sort();
      expect(requests()).toEqual(["detail", "grants", "usage"]);
      await app.host.send("detail");
      await app.waitFor("id:topic-memory-row-flat-hairline-layout");
      expect(app.shows("role:progressbar[Loading]")).toBe(false);

      await app.press("id:fixture-toggle-active-worker");
      expect(app.texts("id:topic-overview-header").join(" ")).toContain("1 active worker");
      await app.press("id:fixture-toggle-active-worker");
      expect(app.texts("id:topic-overview-header").join(" ")).toContain("0 active workers");
      expect(requests()).toEqual(["detail", "grants", "usage"]);
      await app.press("id:topic-tab-settings");
      expect(app.shows("id:topic-ask-grant-row-topic-other")).toBe(false);
      await app.host.send("grants");
      await app.waitFor("id:topic-ask-grant-row-topic-other");

      // Switch back to Memory while the Overview-only Arena lookup is still pending.
      await app.press("id:topic-tab-overview");
      await app.press("id:fixture-toggle-active-worker");
      await app.waitUntil(() => requests().length === 4);
      expect(requests()).toEqual(["detail", "detail", "grants", "usage"]);
      await app.press("id:topic-tab-memory");
      expect(app.shows("id:topic-memory-row-flat-hairline-layout")).toBe(true);
      expect(app.shows("role:progressbar[Loading]")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("edits summary and injection scope and preserves both when locking", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 920,
    });
    try {
      await app.press("id:topic-tab-memory");
      await app.waitFor("id:topic-memory-row-api-theme-parity");
      await app.press("id:topic-memory-row-api-theme-parity");
      await app.press("id:topic-memory-detail-edit");
      await app.type("id:topic-memory-summary-input", "Theme agreement");
      await app.press("id:topic-memory-injection-scope");
      await app.press("text:Always");
      await app.press("id:topic-memory-save");
      await app.waitUntil(() =>
        app.texts("id:topic-memory-row-api-theme-parity").join(" ").includes("Always · Lead + normal Workers"),
      );
      await app.press("id:topic-memory-detail-lock");
      await app.waitUntil(() =>
        app.texts("id:topic-memory-row-api-theme-parity").join(" ").includes("incl. blind"),
      );
      expect(app.texts("id:topic-memory-detail-summary").join(" ")).toContain("Theme agreement");
    } finally {
      app.dispose();
    }
  });

  test("opens with cached Memory and revalidates without a loading spinner", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 920,
      host: { params: { deferRequests: true, cached: true } },
    });
    try {
      await app.press("id:topic-tab-memory");
      expect(app.shows("id:topic-memory-row-flat-hairline-layout")).toBe(true);
      expect(app.shows("id:topic-memory-row-api-theme-parity")).toBe(false);
      expect(app.shows("role:progressbar[Loading]")).toBe(false);
      await app.host.send("detail");
      await app.waitFor("id:topic-memory-row-api-theme-parity");
    } finally {
      app.dispose();
    }
  });

  test("renders compact header, 4 tabs, Overview Brief Markdown + Quick Controls, live strip gating, Master-Detail Memory, Workers & Usage, and Settings", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1100,
    });
    try {
      await app.waitFor("id:topic-overview-header");
      await app.waitFor("id:topic-pinned-rule-flat-hairline-layout");
      await app.waitFor("id:topic-usage-snapshot-total");

      // Header includes title, Active status pill, primary project chip, concise meta, and Pause (no redundant Return to Lead).
      const headerText = app.texts("id:topic-overview-header").join(" ");
      expect(headerText).toContain("Unify C-Gear Workspace Surfaces");
      expect(headerText).toContain("Active");
      expect(headerText).toContain("cgear-web");
      expect(headerText).toContain("0 active workers");
      expect(headerText).toContain("3 memories");
      expect(headerText).toContain("1.5k 7d");
      expect(headerText).toContain("Epoch 2");
      expect(headerText).toContain("rev 7");
      expect(headerText).not.toContain("Return to Lead");
      expect(app.shows("id:topic-overview-back")).toBe(false);
      expect(app.shows("id:topic-overview-pause-toggle")).toBe(true);
      expect(app.shows("id:topic-tab-overview")).toBe(true);
      expect(app.shows("id:topic-tab-memory")).toBe(true);
      expect(app.shows("id:topic-tab-workers")).toBe(true);
      expect(app.shows("id:topic-tab-settings")).toBe(true);

      // Archived state reveals Restore Topic in the header.
      expect(app.shows("id:topic-overview-restore")).toBe(false);
      await app.press("id:fixture-toggle-archive");
      await app.waitFor("id:topic-overview-restore");
      expect(app.texts("id:topic-overview-status").join(" ")).toContain("Archived");
      await app.press("id:fixture-toggle-archive");
      await app.waitUntil(() => !app.shows("id:topic-overview-restore"));

      // Paused Topic displays Paused status pill.
      await app.press("id:fixture-toggle-paused-attention");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Paused"));
      await app.press("id:fixture-toggle-paused-attention");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Active"));

      // Lead waiting-for-approval surfaces Waiting status and Live strip with quick jump to Lead.
      await app.press("id:fixture-toggle-lead-waiting");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Waiting"));
      await app.waitFor("id:topic-live-strip-lead-waiting");
      await app.press("id:topic-live-strip-lead-waiting");
      await app.waitUntil(() => app.texts("id:overview-page-events")[0]?.includes("back"));
      await app.press("id:fixture-toggle-lead-waiting");
      await app.waitUntil(() => app.texts("id:topic-overview-status").join(" ").includes("Active"));
      await app.waitUntil(() => !app.shows("id:topic-overview-live-strip"));

      // Live / Needs Attention Strip is hidden when idle and shown when a Worker is running.
      expect(app.shows("id:topic-overview-live-strip")).toBe(false);
      await app.press("id:fixture-toggle-active-worker");
      await app.waitFor("id:topic-overview-live-strip");
      expect(app.texts("id:topic-overview-live-strip").join(" ")).toContain("1 running");
      await app.press("id:fixture-toggle-active-worker");
      await app.waitUntil(() => !app.shows("id:topic-overview-live-strip"));

      // Container width drives responsive breakpoints even inside a wide window (1100px window, 458px pane).
      await app.press("id:fixture-toggle-constrain-width");
      await app.waitUntil(() => {
        const briefBox = app.layout("id:topic-brief-section");
        const quickBox = app.layout("id:topic-quick-controls");
        return Boolean(briefBox && quickBox && quickBox.y >= briefBox.y + briefBox.height - 2);
      });
      await app.press("id:fixture-toggle-constrain-width");
      await app.waitUntil(() => {
        const briefBox = app.layout("id:topic-brief-section");
        const quickBox = app.layout("id:topic-quick-controls");
        return Boolean(briefBox && quickBox && Math.abs(quickBox.y - briefBox.y) < 120 && quickBox.x > briefBox.x + 100);
      });

      // Overview Brief renders Markdown by default and toggles into editor with conflict handling.
      expect(app.shows("id:topic-brief-rendered")).toBe(true);
      expect(app.shows("id:topic-brief-textarea")).toBe(false);
      await app.press("id:topic-brief-edit");
      await app.waitFor("id:topic-brief-textarea");
      await app.type("id:topic-brief-textarea", " Local draft edit.");
      await app.waitFor("id:topic-brief-unsaved");
      await app.press("id:fixture-bump-remote-brief");
      await app.waitFor("id:topic-brief-reload");
      expect(app.shows("id:topic-brief-rebase")).toBe(true);
      await app.press("id:topic-brief-reload");
      await app.waitUntil(() => !app.shows("id:topic-brief-reload"));
      await app.waitFor("id:topic-brief-rendered");

      // Quick Controls & Usage Snapshot (7d) live on the Overview first screen.
      expect(app.shows("id:topic-quick-controls")).toBe(true);
      expect(app.shows("id:topic-quick-lead-mode-read_only")).toBe(true);
      expect(app.shows("id:topic-quick-lead-mode-full")).toBe(true);
      expect(app.shows("id:topic-quick-worker-ceiling")).toBe(true);
      expect(app.shows("id:topic-quick-auto-budget")).toBe(true);
      expect(app.shows("id:topic-quick-automation-paused")).toBe(true);
      expect(app.shows("id:topic-overview-projects-card")).toBe(true);
      expect(app.texts("id:topic-usage-snapshot-total").join(" ")).toContain("1.5k");

      // Clicking Lead Mode Full dispatches topicUpdate.
      await app.press("id:topic-quick-lead-mode-full");
      await app.waitUntil(() => app.texts("id:overview-page-events")[0]?.includes("cmd:topicUpdate"));

      // Clicking a Pinned Rule jumps directly to the Memory tab with that entry selected.
      await app.press("id:topic-pinned-rule-flat-hairline-layout");
      await app.waitFor("id:topic-memory-detail");
      expect(app.shows("id:topic-memory-master-pane")).toBe(true);
      expect(app.shows("id:topic-memory-detail-pane")).toBe(true);
      expect(app.shows("id:topic-memory-detail-markdown")).toBe(true);
      expect(app.texts("id:topic-memory-detail-slug").join(" ")).toContain("flat-hairline-layout");
      expect(app.shows("id:topic-memory-locked-flat-hairline-layout")).toBe(true);
      const row = app.texts("id:topic-memory-row-flat-hairline-layout").join(" ");
      expect(row).toContain("Use hairline borders in the Overview");
      expect(row).toContain("Always · Lead + all Workers (incl. blind)");
      expect(row).toContain("Needs review");
      expect(row).toContain("Injected in 7 tasks");
      expect(app.texts("id:topic-memory-row-api-theme-parity").join(" ")).toContain("Index · On demand");
      expect(app.shows("id:topic-memory-row-legacy-card-grid")).toBe(false);

      // Source anchor in detail footer routes to Lead message.
      await app.press("id:topic-memory-anchor-item-anchor-1");
      await app.waitUntil(() =>
        app.texts("id:overview-page-events")[0]?.includes("lead-msg:item-anchor-1"),
      );

      // Kind filter pills narrow the Master list and sync detail selection automatically.
      await app.press("id:topic-memory-filter-fact");
      await app.waitUntil(() => app.shows("id:topic-memory-row-api-theme-parity"));
      expect(app.shows("id:topic-memory-row-flat-hairline-layout")).toBe(false);
      await app.waitUntil(() =>
        app.texts("id:topic-memory-detail-slug").join(" ").includes("api-theme-parity"),
      );
      await app.press("id:topic-memory-filter-all");
      await app.waitFor("id:topic-memory-row-flat-hairline-layout");

      // Search filters by slug/content; unmatched search shows empty-filter state instead of stale detail.
      await app.type("id:topic-memory-search", "860px");
      await app.waitUntil(() => !app.shows("id:topic-memory-row-flat-hairline-layout"));
      expect(app.shows("id:topic-memory-row-memory-split-breakpoint")).toBe(true);
      await app.waitUntil(() =>
        app.texts("id:topic-memory-detail-slug").join(" ").includes("memory-split-breakpoint"),
      );
      await app.type("id:topic-memory-search", "zzzz-no-match");
      await app.waitUntil(() => app.shows("id:topic-memory-detail-empty"));
      expect(app.shows("id:topic-memory-detail")).toBe(false);

      // Creating a new Memory entry clears active filters and selects the newly created entry.
      await app.press("id:topic-memory-add");
      await app.waitFor("id:topic-memory-editor");
      await app.type("id:topic-memory-slug-input", "fresh-decision");
      await app.type("id:topic-memory-summary-input", "Container layout");
      await app.press("id:topic-memory-injection-scope");
      await app.press("text:Lead only");
      await app.type("id:topic-memory-content-input", "Keep breakpoints container-driven.");
      await app.press("id:topic-memory-save");
      await app.waitFor("id:topic-memory-detail");
      await app.waitUntil(() =>
        app.texts("id:topic-memory-detail-slug").join(" ").includes("fresh-decision"),
      );

      expect(app.texts("id:topic-memory-detail-summary").join(" ")).toContain("Container layout");
      expect(app.texts("id:topic-memory-detail").join(" ")).toContain("Index · Lead only");
      await app.press("id:topic-memory-toggle-superseded");
      await app.waitUntil(() => app.texts("id:topic-memory-toggle-superseded").join(" ").includes("Active / Superseded"));

      // Re-clicking the active row or another row while editing with unsaved changes preserves the draft.
      await app.press("id:topic-memory-detail-edit");
      await app.waitFor("id:topic-memory-editor");
      expect(app.texts("id:topic-memory-injection-scope").join(" ")).toContain("Lead only");
      await app.type("id:topic-memory-summary-input", "Changed summary");
      await app.press("id:topic-memory-row-fresh-decision");
      expect(app.shows("id:topic-memory-editor")).toBe(true);
      await app.press("id:topic-memory-row-api-theme-parity");
      expect(app.shows("id:topic-memory-editor")).toBe(true);
      await app.waitUntil(() =>
        app.texts("id:topic-memory-editor").join(" ").includes("unsaved changes"),
      );
      await app.press("id:topic-memory-cancel-edit");
      await app.waitFor("id:topic-memory-detail");

      // Switch to Tab 3 — Workers & Usage.
      await app.press("id:topic-tab-workers");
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

      // Switching range to a failing query clears stale totals.
      await app.press("id:topic-usage-range-90d");
      await app.waitUntil(() =>
        app.texts("id:topic-usage-error").join(" ").includes("90d usage failed"),
      );
      expect(app.shows("id:topic-usage-total-tokens")).toBe(false);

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

      // Unknown-only auto bucket displays "—" and omits 0%.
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

      // Switch to Tab 4 — Settings.
      await app.press("id:topic-tab-settings");
      await app.waitFor("id:topic-scope-section");
      expect(app.shows("id:topic-bound-projects-list")).toBe(true);
      expect(app.shows("id:topic-overview-set-primary-proj-b")).toBe(true);
      expect(app.shows("id:topic-overview-project-note-proj-a")).toBe(true);
      expect(app.shows("id:topic-coordination-settings")).toBe(true);
      expect(app.shows("id:topic-settings-strict-enforcement")).toBe(true);
      expect(app.shows("id:topic-rollover-session")).toBe(true);
      expect(app.shows("id:topic-overview-export-md")).toBe(true);
      expect(app.shows("id:topic-overview-archive")).toBe(true);

      // Rollover uses the Topic's saved defaultModelSelection.
      await app.press("id:fixture-set-default-model");
      await app.waitUntil(() => !app.shows("text:Memory added"));
      await app.press("id:topic-rollover-session");
      await app.waitUntil(() =>
        app.texts("id:overview-page-events")[0]?.includes("rollover:gpt-6.3-astra"),
      );

      // Unsaved bound-project note draft survives switching tabs away and back.
      await app.type("id:topic-overview-project-note-proj-a", " Updated");
      await app.waitFor("id:topic-overview-save-note-proj-a");
      await app.press("id:topic-tab-overview");
      await app.waitFor("id:topic-overview-summary-tab");
      await app.press("id:topic-tab-settings");
      await app.waitFor("id:topic-overview-save-note-proj-a");

      // Cross-Topic ask grants render and revoke cleanly.
      await app.waitFor("id:topic-ask-grants-section");
      await app.waitFor("id:topic-ask-grant-row-topic-other");
      await app.press("id:topic-ask-grant-revoke-tqag_fixture_1");
      await app.waitUntil(() =>
        app.texts("id:overview-page-events")[0]?.includes("grant:revoke:tqag_fixture_1"),
      );
      await app.waitUntil(() => !app.shows("id:topic-ask-grant-row-topic-other"));

      // Switching to C-Gear theme keeps header and tabs aligned without overflow.
      await app.press("id:fixture-toggle-cgear");
      const pageBox = app.layout("id:topic-overview-page");
      const headerBox = app.layout("id:topic-overview-header");
      const scopeBox = app.layout("id:topic-scope-section");
      expect(pageBox && headerBox && scopeBox).toBeTruthy();
      if (pageBox && headerBox && scopeBox) {
        expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
        expect(scopeBox.x + scopeBox.width).toBeLessThanOrEqual(pageBox.x + pageBox.width + 1);
      }
    } finally {
      app.dispose();
    }
  });

  for (const width of [390, 320]) {
    test(`wraps header actions and stacks tabs cleanly without overflowing a ${width}px viewport`, async () => {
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
        const restoreBox = app.layout("id:topic-overview-restore");
        expect(app.shows("id:topic-overview-back")).toBe(false);
        expect(pageBox && restoreBox).toBeTruthy();
        if (pageBox && restoreBox) {
          const rightBound = Math.min(width, pageBox.x + pageBox.width) + 1;
          expect(restoreBox.x + restoreBox.width).toBeLessThanOrEqual(rightBound);
        }

        // Unarchive so Pinned Rules are active, then jump from Pinned Rule directly into narrow Memory detail.
        await app.press("id:fixture-toggle-archive");
        await app.waitFor("id:topic-pinned-rule-flat-hairline-layout");
        await app.press("id:topic-pinned-rule-flat-hairline-layout");
        await app.waitFor("id:topic-memory-detail");
        const slugBox = app.layout("id:topic-memory-detail-slug");
        expect(slugBox).not.toBeNull();
        if (slugBox) {
          expect(slugBox.width).toBeGreaterThan(120);
        }

        // Clicking Back to Memory list while in edit mode exits edit mode cleanly.
        await app.press("id:topic-memory-detail-edit");
        await app.waitFor("id:topic-memory-editor");
        await app.press("id:topic-memory-back-to-list");
        await app.waitFor("id:topic-memory-master-pane");
        expect(app.shows("id:topic-memory-editor")).toBe(false);
      } finally {
        app.dispose();
      }
    });
  }

  test("collapses DelegatedResultCard by default, expands on toggle, dismisses failed rows/Clear failed, and dismisses usage error banner", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 920,
    });
    try {
      await app.waitFor("id:topic-overview-header");

      // Show a DelegatedResultCard inside Live & Needs Attention strip.
      await app.press("id:fixture-toggle-result-card");
      await app.waitFor("id:topic-worker-result-th-worker-result-1");
      // Collapsed by default: summary and outcome show, details/evidence/requirements stay hidden.
      expect(app.shows("id:topic-worker-result-th-worker-result-1-summary")).toBe(true);
      expect(
        app.texts("id:topic-worker-result-th-worker-result-1-summary").join(" "),
      ).toContain("1 requirement · 1 file · 1 check · 1 unverified");
      expect(app.shows("id:topic-worker-result-th-worker-result-1-details")).toBe(false);
      expect(app.shows("id:topic-worker-result-th-worker-result-1-evidence")).toBe(false);
      expect(app.shows("id:topic-worker-result-th-worker-result-1-requirements")).toBe(false);
      // Decision buttons remain accessible while collapsed.
      expect(app.shows("id:topic-worker-result-th-worker-result-1-accept")).toBe(true);

      // Expand details on toggle click.
      await app.press("id:topic-worker-result-th-worker-result-1-details-toggle");
      await app.waitFor("id:topic-worker-result-th-worker-result-1-details");
      expect(app.shows("id:topic-worker-result-th-worker-result-1-evidence")).toBe(true);
      expect(app.shows("id:topic-worker-result-th-worker-result-1-requirements")).toBe(true);

      // Dismiss the result card and confirm strip hides cleanly when empty.
      await app.press("id:topic-worker-result-th-worker-result-1-dismiss");
      await app.waitUntil(() => !app.shows("id:topic-overview-live-strip"));

      // Show failed workers; dismissing one row removes only that row without navigating.
      await app.press("id:fixture-toggle-failed-workers");
      await app.waitFor("id:topic-live-strip-worker-th-worker-failed-1");
      await app.waitFor("id:topic-live-strip-worker-th-worker-failed-2");
      expect(app.shows("id:topic-live-strip-clear-failed")).toBe(true);
      await app.press("id:topic-live-strip-dismiss-th-worker-failed-1");
      await app.waitUntil(() => !app.shows("id:topic-live-strip-worker-th-worker-failed-1"));
      expect(app.shows("id:topic-live-strip-worker-th-worker-failed-2")).toBe(true);
      expect(app.texts("id:overview-page-events")[0]).toBe("NONE");

      // Clear failed removes the remaining failed row and hides the strip.
      await app.press("id:topic-live-strip-clear-failed");
      await app.waitUntil(() => !app.shows("id:topic-overview-live-strip"));

      // Active running workers never show a dismiss button.
      await app.press("id:fixture-toggle-active-worker");
      await app.waitFor("id:topic-live-strip-worker-th-worker-live");
      expect(app.shows("id:topic-live-strip-dismiss-th-worker-live")).toBe(false);
      expect(app.shows("id:topic-live-strip-clear-failed")).toBe(false);

      // Switching to a topic whose 7d usage request fails shows a dismissible banner.
      await app.press("id:fixture-switch-topic");
      await app.waitFor("id:topic-usage7d-error-dismiss");
      await app.press("id:topic-usage7d-error-dismiss");
      await app.waitUntil(() => !app.shows("id:topic-usage7d-error-dismiss"));
    } finally {
      app.dispose();
    }
  });

  test("bounds TopicMemoryCandidatesPanel and diff preview so existing Memory panes stay visible", async () => {
    const app = await open("./topicOverviewPage.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 920,
    });
    try {
      await app.waitFor("id:topic-overview-header");
      await app.press("id:fixture-toggle-long-candidates");
      await app.press("id:topic-tab-memory");
      await app.waitFor("id:topic-memory-candidates-panel");
      await app.waitFor("id:topic-memory-candidates-scroll");
      await app.waitFor("id:topic-memory-candidate-diff-scroll-tmemc-long");
      await app.waitFor("id:topic-memory-master-pane");
      await app.waitFor("id:topic-memory-detail-pane");

      const pageBox = app.layout("id:topic-overview-page");
      const scrollBox = app.layout("id:topic-memory-candidates-scroll");
      const diffScrollBox = app.layout("id:topic-memory-candidate-diff-scroll-tmemc-long");
      const masterBox = app.layout("id:topic-memory-master-pane");
      const detailBox = app.layout("id:topic-memory-detail-pane");

      expect(pageBox && scrollBox && diffScrollBox && masterBox && detailBox).toBeTruthy();
      if (pageBox && scrollBox && diffScrollBox && masterBox && detailBox) {
        expect(scrollBox.height).toBeLessThanOrEqual(321);
        expect(diffScrollBox.height).toBeLessThanOrEqual(161);
        expect(masterBox.height).toBeGreaterThan(200);
        expect(detailBox.height).toBeGreaterThan(200);
        expect(masterBox.y).toBeLessThan(pageBox.y + pageBox.height);
      }
    } finally {
      app.dispose();
    }
  });
});
