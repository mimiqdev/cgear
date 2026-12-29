import { describe, expect, open, test } from "nsh/test";

import { MULTILINE_COMMAND } from "./approvalCard.fixture";

type LayoutBox = { x: number; y: number; width: number; height: number };

function assertNonOverlappingHeader(
  left: LayoutBox | null,
  right: LayoutBox | null,
  context: string,
) {
  expect(left).not.toBeNull();
  expect(right).not.toBeNull();
  if (!left || !right) return;
  const sameRowClear = left.x + left.width <= right.x + 0.5;
  const wrappedCleanly = right.y >= left.y + left.height - 0.5;
  if (!sameRowClear && !wrappedCleanly) {
    throw new Error(
      `${context} overlapped: left=${JSON.stringify(left)} right=${JSON.stringify(right)}`,
    );
  }
}

async function openFixture(width = 960, height = 760) {
  return open("./approvalCard.fixture.tsx", { platform: "linux", width, height });
}

describe("ApprovalBar unified card redesign", () => {
  test("collapses redundant switcher bar into card header and renders multiline command once with collapsed parameters", async () => {
    const app = await openFixture(960, 760);
    try {
      await app.waitFor("id:approval-card-req-cmd-1");
      // Unified single-surface card: no stacked outer switcher bar.
      expect(app.shows("id:approval-topic-switcher")).toBe(false);
      // Queue switcher controls live right inside the unified header.
      expect(app.texts("id:approval-switcher-counter")[0]).toBe("1 / 2");
      expect(app.shows("id:approval-switcher-prev")).toBe(true);
      expect(app.shows("id:approval-switcher-next")).toBe(true);
      // Raw multiline command toolName is never rendered as a header pill.
      expect(app.shows("id:approval-tool-badge-req-cmd-1")).toBe(false);

      // Zero command duplication: summary once, command once, parameters collapsed by default.
      expect(app.texts("id:approval-summary-req-cmd-1")[0]).toBe(
        "Verify git status, server tests, and NSH types",
      );
      expect(app.texts("id:approval-command-req-cmd-1")[0]).toBe(MULTILINE_COMMAND);
      expect(app.shows("id:approval-parameters-req-cmd-1")).toBe(false);

      const cardTexts = app.texts("id:approval-card-req-cmd-1");
      const commandOccurrences = cardTexts.filter((t) => t.includes("cargo test --offline")).length;
      expect(commandOccurrences).toBe(1);

      // Expand and collapse raw JSON parameters via disclosure toggle.
      await app.press("id:approval-parameters-toggle-req-cmd-1");
      await app.waitFor("id:approval-parameters-req-cmd-1");
      expect(app.texts("id:approval-parameters-req-cmd-1").join("\n")).toContain(
        '"WaitMsBeforeAsync": 10000',
      );
      await app.press("id:approval-parameters-toggle-req-cmd-1");
      await app.waitFor("id:approval-parameters-req-cmd-1", { state: "gone" });

      // Queue navigation advances to the second request in the unified card.
      await app.press("id:approval-switcher-next");
      await app.waitFor("id:approval-card-req-perm-2");
      expect(app.shows("id:approval-topic-switcher")).toBe(false);
      expect(app.texts("id:approval-switcher-counter")[0]).toBe("2 / 2");
      expect(app.texts("id:approval-tool-badge-req-perm-2")[0]).toBe(
        "mcp_cgear_pull_request_create",
      );

      // Primary approve button dispatches accept decision.
      await app.press("id:approve-req-perm-2");
      await app.waitUntil(() => app.texts("id:last-decision")[0] === "accept");
    } finally {
      app.dispose();
    }
  });

  test("unifies delegated child card on Topic Lead without duplicate switcher or Open child chrome", async () => {
    const app = await openFixture(960, 760);
    try {
      await app.press("id:scenario-child-on-lead");
      await app.waitFor("id:approval-card-req-cmd-1");
      expect(app.shows("id:approval-topic-switcher")).toBe(false);
      expect(app.shows("id:approval-open-child")).toBe(false);
      expect(app.texts("id:approval-thread-name-req-cmd-1")[0]).toBe("UI Redesign Worker");
      expect(app.texts("id:approval-switcher-counter")[0]).toBe("1 / 2");
      expect(app.shows("id:approval-switcher-open-context")).toBe(true);

      await app.press("id:approval-switcher-open-context");
      await app.waitUntil(() => app.texts("id:context-clicks")[0] === "1");
    } finally {
      app.dispose();
    }
  });

  test("renders cohesive standalone attention banner for Summary interrupted / Re-summarize", async () => {
    const app = await openFixture(960, 760);
    try {
      await app.press("id:scenario-summary-interrupted");
      await app.waitFor("id:approval-topic-switcher");
      expect(app.texts("id:approval-topic-switcher").join(" ")).toContain("Summary interrupted");
      expect(app.shows("id:approval-bar-resummarize")).toBe(true);
      expect(app.texts("id:approval-switcher-counter")[0]).toBe("1 / 1");

      await app.press("id:approval-bar-resummarize");
      await app.waitUntil(() => app.texts("id:last-decision")[0] === "leadResummarize");
    } finally {
      app.dispose();
    }
  });

  test("shows both source and target Topic names plus question preview for cross-Topic ask approval", async () => {
    const app = await openFixture(960, 760);
    try {
      await app.press("id:scenario-topic-ask-approval");
      await app.waitFor("id:approval-topic-switcher");
      expect(app.texts("id:approval-topic-switcher-title")[0]).toBe("Alpha → Beta");
      const preview = app.texts("id:approval-bar-ask-preview").join(" ");
      expect(preview).toContain("What API contract did Beta finalize for pagination?");
      expect(preview).toContain("Target Topic is paused");

      await app.press("id:approval-bar-ask-allow-once");
      await app.waitUntil(() => app.texts("id:last-decision")[0] === "ask:allow_once");
    } finally {
      app.dispose();
    }
  });

  test("fits cleanly without horizontal overflow at 390px and 320px across C-Gear and Clean themes", async () => {
    for (const width of [390, 320]) {
      const app = await openFixture(width, 760);
      try {
        for (const themeBtn of [
          "theme-cgear-dark",
          "theme-cgear-light",
          "theme-clean-dark",
          "theme-clean-light",
        ]) {
          await app.press(`id:${themeBtn}`);

          await app.press("id:scenario-child-on-lead");
          await app.waitFor("id:approval-card-req-cmd-1");
          for (const id of [
            "approval-card-req-cmd-1",
            "approval-header-left-req-cmd-1",
            "approval-kind-req-cmd-1",
            "approval-header-actions-req-cmd-1",
            "approve-req-cmd-1",
            "deny-req-cmd-1",
            "feedback-toggle-req-cmd-1",
            "approval-more-req-cmd-1",
            "approval-switcher-counter",
            "approval-switcher-open-context",
          ]) {
            const box = app.layout(`id:${id}`);
            expect(box).not.toBeNull();
            if (box) {
              expect(box.x).toBeGreaterThanOrEqual(-1);
              expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
            }
          }
          assertNonOverlappingHeader(
            app.layout("id:approval-header-left-req-cmd-1"),
            app.layout("id:approval-header-actions-req-cmd-1"),
            `approval card header groups (${width}px ${themeBtn})`,
          );
          assertNonOverlappingHeader(
            app.layout("id:approval-kind-req-cmd-1"),
            app.layout("id:approval-header-actions-req-cmd-1"),
            `approval card kind label vs actions (${width}px ${themeBtn})`,
          );
          assertNonOverlappingHeader(
            app.layout("id:approval-thread-name-req-cmd-1"),
            app.layout("id:approval-header-actions-req-cmd-1"),
            `approval card thread name vs actions (${width}px ${themeBtn})`,
          );

          await app.press("id:scenario-summary-interrupted");
          await app.waitFor("id:approval-topic-switcher");
          for (const id of [
            "approval-topic-switcher",
            "approval-topic-switcher-left",
            "approval-topic-switcher-kind",
            "approval-topic-switcher-title",
            "approval-topic-switcher-actions",
            "approval-bar-resummarize",
          ]) {
            const box = app.layout(`id:${id}`);
            expect(box).not.toBeNull();
            if (box) {
              expect(box.x).toBeGreaterThanOrEqual(-1);
              expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
            }
          }
          assertNonOverlappingHeader(
            app.layout("id:approval-topic-switcher-left"),
            app.layout("id:approval-topic-switcher-actions"),
            `standalone switcher header groups (${width}px ${themeBtn})`,
          );
          assertNonOverlappingHeader(
            app.layout("id:approval-topic-switcher-kind"),
            app.layout("id:approval-topic-switcher-actions"),
            `standalone switcher kind label vs actions (${width}px ${themeBtn})`,
          );
          assertNonOverlappingHeader(
            app.layout("id:approval-topic-switcher-title"),
            app.layout("id:approval-topic-switcher-actions"),
            `standalone switcher title vs actions (${width}px ${themeBtn})`,
          );
          assertNonOverlappingHeader(
            app.layout("id:approval-topic-switcher-kind"),
            app.layout("id:approval-bar-resummarize"),
            `standalone switcher kind label vs Re-summarize (${width}px ${themeBtn})`,
          );
        }
      } finally {
        app.dispose();
      }
    }
  });
});
