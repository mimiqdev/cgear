import { describe, expect, open, test } from "nsh/test";

interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function boxesOverlap(a: LayoutBox, b: LayoutBox, tolerance = 0.5): boolean {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX > tolerance && overlapY > tolerance;
}

describe("PullRequestsPage row layout", () => {
  for (const width of [1280, 960, 768, 480, 390]) {
    test(`keeps long PR title and branch metadata from overlapping + Review at ${width}px`, async () => {
      const app = await open("./pullRequestsPage.fixture.tsx", {
        platform: "linux",
        width,
        height: 800,
      });
      try {
        await app.waitFor("id:pr-inbox-row-248");
        expect(app.shows("id:pull-requests-error")).toBe(false);

        const assertRowLayout = () => {
          const rowBox = app.layout("id:pr-inbox-row-248");
          const contentBox = app.layout("id:pr-inbox-row-content-248");
          const titleBox = app.layout("id:pr-inbox-row-title-248");
          const branchBox = app.layout("id:pr-inbox-row-branch-248");
          const actionsBox = app.layout("id:pr-inbox-row-actions-248");
          const openUrlBox = app.layout("id:pr-inbox-open-url-248");
          const reviewBox = app.layout("id:pr-inbox-review-248");

          expect(rowBox).not.toBeNull();
          expect(contentBox).not.toBeNull();
          expect(titleBox).not.toBeNull();
          expect(branchBox).not.toBeNull();
          expect(actionsBox).not.toBeNull();
          expect(openUrlBox).not.toBeNull();
          expect(reviewBox).not.toBeNull();

          if (rowBox && contentBox && titleBox && branchBox && actionsBox && openUrlBox && reviewBox) {
            // Right-side actions stay inside the row border.
            expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
            expect(reviewBox.x + reviewBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);

            // Left content column never crosses into right-side actions.
            expect(contentBox.x + contentBox.width).toBeLessThanOrEqual(actionsBox.x + 1);
            expect(boxesOverlap(contentBox, actionsBox)).toBe(false);

            // Title never overlaps actions or overflows content/row bounds.
            expect(boxesOverlap(titleBox, actionsBox)).toBe(false);
            expect(boxesOverlap(titleBox, openUrlBox)).toBe(false);
            expect(boxesOverlap(titleBox, reviewBox)).toBe(false);
            expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(contentBox.x + contentBox.width + 1);
            // Title height stays bounded even when squeezed next to the side preview.
            expect(titleBox.height).toBeLessThan(60);
            expect(rowBox.height).toBeLessThan(200);

            // Branch metadata never overlaps actions or overflows content/row bounds.
            expect(boxesOverlap(branchBox, actionsBox)).toBe(false);
            expect(boxesOverlap(branchBox, openUrlBox)).toBe(false);
            expect(boxesOverlap(branchBox, reviewBox)).toBe(false);
            expect(branchBox.x + branchBox.width).toBeLessThanOrEqual(contentBox.x + contentBox.width + 1);
          }
        };

        assertRowLayout();

        // Opening the detail preview on desktop, tablet, and narrow widths keeps row height bounded and non-overlapping.
        if (width === 1280 || width === 768 || width === 480 || width === 390) {
          await app.press("id:pr-inbox-row-248");
          await app.waitFor("id:pr-inbox-detail-preview");
          assertRowLayout();
          const previewBox = app.layout("id:pr-inbox-detail-preview");
          const rowBox = app.layout("id:pr-inbox-row-248");
          expect(previewBox).not.toBeNull();
          expect(rowBox).not.toBeNull();
          if (previewBox && rowBox && width < 760) {
            // Narrow viewports stack the preview below the list rather than crushing row width.
            expect(previewBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height - 1);
            expect(previewBox.width).toBeGreaterThanOrEqual(width - 2);
          }
        }
      } finally {
        app.dispose();
      }
    });
  }
});
