import { describe, expect, open, test } from "nsh/test";

describe("AssistantCitationCommentEditor", () => {
  test("renders unified popover card, single-row footer actions, shortcut states, discard flow, and dialog mode", async () => {
    const app = await open("./AssistantCitation.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 700,
    });
    try {
      // Popover overlay mode with Save & Send.
      await app.waitFor("id:citation-comment-overlay");
      expect(app.shows("id:citation-comment-excerpt")).toBe(true);
      expect(app.shows("id:citation-comment-input")).toBe(true);
      expect(app.shows("id:citation-comment-cancel")).toBe(true);
      expect(app.shows("id:citation-comment-save")).toBe(true);
      expect(app.shows("id:citation-comment-send")).toBe(true);
      expect(app.texts("id:citation-comment-overlay").some((t) => t.includes("↵ Save") && t.includes("Send"))).toBe(true);

      // Single-row footer alignment: Cancel, Save, and Send share the same vertical band inside overlay.
      const overlayBox = app.layout("id:citation-comment-overlay");
      const cancelBox = app.layout("id:citation-comment-cancel");
      const saveBox = app.layout("id:citation-comment-save");
      const sendBox = app.layout("id:citation-comment-send");
      expect(overlayBox).not.toBeNull();
      expect(cancelBox).not.toBeNull();
      expect(saveBox).not.toBeNull();
      expect(sendBox).not.toBeNull();
      if (overlayBox && cancelBox && saveBox && sendBox) {
        expect(Math.abs(cancelBox.y - saveBox.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(saveBox.y - sendBox.y)).toBeLessThanOrEqual(2);
        expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(overlayBox.x + overlayBox.width + 1);
      }

      // Typing a comment then clicking Cancel triggers inline discard confirmation in-place.
      await app.type("id:citation-comment-input", "Check this part");
      await app.press("id:citation-comment-cancel");
      await app.waitFor("id:citation-comment-discard-prompt");
      expect(app.shows("id:citation-comment-discard")).toBe(true);
      expect(app.shows("id:citation-comment-keep")).toBe(true);
      expect(app.texts("id:citation-comment-overlay").some((t) => t.includes("↵ Save"))).toBe(false);

      // Keep editing restores action buttons and hint.
      await app.press("id:citation-comment-keep");
      await app.waitFor("id:citation-comment-discard-prompt", { state: "gone" });
      expect(app.shows("id:citation-comment-save")).toBe(true);

      // Send fires onSaveAndSend and closes.
      await app.press("id:citation-comment-send");
      await app.waitFor("id:citation-comment-overlay", { state: "gone" });
      expect(app.texts("id:fixture-events")[0]).toContain("send:Check this part");

      // Without onSaveAndSend, hint shows Esc Cancel and Send button is hidden.
      await app.press("id:fixture-mode-popover-no-send");
      await app.waitFor("id:citation-comment-overlay");
      expect(app.shows("id:citation-comment-send")).toBe(false);
      expect(app.texts("id:citation-comment-overlay").some((t) => t.includes("Esc Cancel"))).toBe(true);
      await app.type("id:citation-comment-input", "Saved note");
      await app.press("id:citation-comment-save");
      await app.waitFor("id:citation-comment-overlay", { state: "gone" });
      expect(app.texts("id:fixture-events")[0]).toContain("save:Saved note");

      // Near-limit replaces hint with monospace counter.
      await app.press("id:fixture-near-limit");
      await app.waitFor("id:citation-comment-count");
      expect(app.texts("id:citation-comment-count")[0]).toBe("7900 / 8000");
      expect(app.texts("id:citation-comment-overlay").some((t) => t.includes("↵ Save"))).toBe(false);

      // Over-limit shows inline validation error + counter and disables Save ("Shorten comment").
      await app.press("id:fixture-over-limit");
      await app.waitFor("id:citation-comment-error");
      expect(app.shows("id:citation-comment-count")).toBe(true);
      expect(app.texts("id:citation-comment-save")).toContain("Shorten comment");
      expect(app.shows("id:citation-comment-send")).toBe(false);

      // Dialog mode renders title header, close button, excerpt strip, and footer cleanly.
      await app.press("id:fixture-mode-dialog");
      await app.waitFor("id:citation-comment-dialog");
      expect(app.texts()).toContain("Edit citation comment");
      expect(app.shows("id:citation-comment-close")).toBe(true);
      expect(app.shows("id:citation-comment-excerpt")).toBe(true);
      expect(app.value("id:citation-comment-input")).toBe("Existing note");
      await app.press("id:citation-comment-close");
      await app.waitFor("id:citation-comment-dialog", { state: "gone" });
      expect(app.texts("id:fixture-events")[0]).toContain("cancel");
    } finally {
      app.dispose();
    }
  });

  test("focuses citation comment input automatically on open in popover and dialog modes", async () => {
    const app = await open("./AssistantCitation.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 700,
    });
    try {
      await app.waitFor("id:citation-comment-overlay");
      await app.wait(25);
      await app.keyboard.press("o");
      await app.keyboard.press("k");
      expect(app.value("id:citation-comment-input")).toBe("ok");

      await app.press("id:citation-comment-save");
      await app.waitFor("id:citation-comment-overlay", { state: "gone" });

      await app.press("id:fixture-mode-dialog");
      await app.waitFor("id:citation-comment-dialog");
      await app.wait(25);
      await app.keyboard.press("x");
      expect(app.value("id:citation-comment-input")).toBe("Existing notex");
    } finally {
      app.dispose();
    }
  });

  test("fits cleanly at 390px and 320px across C-Gear and Clean Dark/Light themes with preserved Send/Save behavior", async () => {
    for (const width of [390, 320]) {
      const app = await open("./AssistantCitation.fixture.tsx", {
        platform: "linux",
        width,
        height: 700,
      });
      try {
        for (const themeBtn of [
          "theme-cgear-dark",
          "theme-cgear-light",
          "theme-clean-dark",
          "theme-clean-light",
        ]) {
          await app.press(`id:${themeBtn}`);
          await app.press("id:fixture-mode-popover");
          await app.waitFor("id:citation-comment-overlay");

          const overlayBox = app.layout("id:citation-comment-overlay");
          const frameBox = app.layout("id:citation-comment-frame");
          const editorBox = app.layout("id:citation-comment-editor");
          const cancelBox = app.layout("id:citation-comment-cancel");
          const saveBox = app.layout("id:citation-comment-save");
          const sendBox = app.layout("id:citation-comment-send");
          expect(overlayBox).not.toBeNull();
          expect(frameBox).not.toBeNull();
          expect(editorBox).not.toBeNull();
          expect(cancelBox).not.toBeNull();
          expect(saveBox).not.toBeNull();
          expect(sendBox).not.toBeNull();

          if (overlayBox && frameBox && editorBox && cancelBox && saveBox && sendBox) {
            // Strictly within viewport width with zero horizontal clipping.
            expect(overlayBox.x).toBeGreaterThanOrEqual(-1);
            expect(overlayBox.x + overlayBox.width).toBeLessThanOrEqual(width + 1);
            // Under C-Gear the clipped 1px open-notch border insets the inner editor by ~2px total.
            if (themeBtn.startsWith("theme-cgear")) {
              expect(frameBox.width - editorBox.width).toBeGreaterThanOrEqual(1);
            } else {
              expect(Math.abs(frameBox.width - editorBox.width)).toBeLessThanOrEqual(0.5);
            }
            // Single-row footer alignment inside overlay.
            expect(Math.abs(cancelBox.y - saveBox.y)).toBeLessThanOrEqual(2);
            expect(Math.abs(saveBox.y - sendBox.y)).toBeLessThanOrEqual(2);
            expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(
              overlayBox.x + overlayBox.width + 1,
            );
          }

          await app.press("id:fixture-mode-dialog");
          await app.waitFor("id:citation-comment-dialog");
          const dialogBox = app.layout("id:citation-comment-dialog");
          expect(dialogBox).not.toBeNull();
          if (dialogBox) {
            expect(dialogBox.x).toBeGreaterThanOrEqual(-1);
            expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(width + 1);
          }
          await app.press("id:citation-comment-close");
          await app.waitFor("id:citation-comment-dialog", { state: "gone" });
        }

        // Verify C-Gear Send action still dispatches cleanly.
        await app.press("id:theme-cgear-dark");
        await app.press("id:fixture-mode-popover");
        await app.waitFor("id:citation-comment-overlay");
        await app.type("id:citation-comment-input", "C-Gear sharp send");
        await app.press("id:citation-comment-send");
        await app.waitFor("id:citation-comment-overlay", { state: "gone" });
        expect(app.texts("id:fixture-events")[0]).toContain("send:C-Gear sharp send");
      } finally {
        app.dispose();
      }
    }
  });
});

function expectContained(
  inner: { x: number; y: number; width: number; height: number } | null,
  outer: { x: number; y: number; width: number; height: number } | null,
  label: string,
) {
  expect(inner).not.toBeNull();
  expect(outer).not.toBeNull();
  if (!inner || !outer) throw new Error(`${label}: missing layout bounds`);
  expect({
    label,
    leftOk: inner.x >= outer.x - 1,
    rightOk: inner.x + inner.width <= outer.x + outer.width + 1,
    topOk: inner.y >= outer.y - 1,
    bottomOk: inner.y + inner.height <= outer.y + outer.height + 1,
  }).toEqual({
    label,
    leftOk: true,
    rightOk: true,
    topOk: true,
    bottomOk: true,
  });
}

describe("AssistantCitationEmbed", () => {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`wraps long CJK and ASCII citations inside user message bubbles without overflowing (${colorScheme})`, async () => {
      const app = await open("./AssistantCitation.fixture.tsx", {
        platform: "linux",
        width: 960,
        height: 700,
        colorScheme,
      });
      try {
        await app.waitFor("id:fixture-mode-embed");
        await app.press("id:fixture-mode-embed");
        await app.waitFor("id:embed-cjk");

        const lane = app.layout("id:embed-narrow-lane");
        const cjkBubble = app.layout("id:embed-bubble-cjk");
        const cjkEmbed = app.layout("id:embed-cjk");
        const cjkLink = app.layout("id:embed-cjk >> id:assistant-citation-embed-link");
        const cjkText = app.layout("id:embed-cjk >> id:assistant-citation-embed-text");
        const cjkComment = app.layout("id:embed-cjk >> id:assistant-citation-embed-comment");

        expectContained(cjkBubble, lane, "cjk bubble in lane");
        expectContained(cjkEmbed, cjkBubble, "cjk embed in bubble");
        expectContained(cjkLink, cjkBubble, "cjk link in bubble");
        expectContained(cjkText, cjkLink, "cjk text in link");
        expectContained(cjkComment, cjkBubble, "cjk comment in bubble");

        const cjkRendered = app.texts("id:embed-cjk >> id:assistant-citation-embed-text").join("");
        expect(cjkRendered).toContain("Neon");
        expect(cjkRendered).not.toContain("你方便");

        const mixedBubble = app.layout("id:embed-bubble-mixed");
        const mixedEmbed = app.layout("id:embed-mixed");
        const mixedLink = app.layout("id:embed-mixed >> id:assistant-citation-embed-link");
        const mixedText = app.layout("id:embed-mixed >> id:assistant-citation-embed-text");
        const mixedComment = app.layout("id:embed-mixed >> id:assistant-citation-embed-comment");

        expectContained(mixedBubble, lane, "mixed bubble in lane");
        expectContained(mixedEmbed, mixedBubble, "mixed embed in bubble");
        expectContained(mixedLink, mixedBubble, "mixed link in bubble");
        expectContained(mixedText, mixedLink, "mixed text in link");
        expectContained(mixedComment, mixedBubble, "mixed comment in bubble");

        const mixedRendered = app.texts("id:embed-mixed >> id:assistant-citation-embed-text").join("");
        expect(mixedRendered).toContain("min-w-0 max-w-full overflow-hidden");
        expect(mixedRendered).not.toContain("在执行 git rebase");

        const wholeBubble = app.layout("id:embed-bubble-whole");
        const wholeEmbed = app.layout("id:embed-whole");
        const wholeLink = app.layout("id:embed-whole >> id:assistant-citation-embed-link");
        const wholeText = app.layout("id:embed-whole >> id:assistant-citation-embed-text");

        expectContained(wholeBubble, lane, "whole bubble in lane");
        expectContained(wholeEmbed, wholeBubble, "whole embed in bubble");
        expectContained(wholeLink, wholeBubble, "whole link in bubble");
        expectContained(wholeText, wholeLink, "whole text in link");

        // Multi-line wrapping actually occurred inside the narrow bubble.
        if (wholeText) {
          expect(wholeText.height).toBeGreaterThan(24);
        }
        if (mixedText) {
          expect(mixedText.height).toBeGreaterThan(24);
        }

        // Clicking the quote card triggers jump callback.
        await app.press("id:embed-cjk >> id:assistant-citation-embed-link");
        expect(app.texts("id:fixture-events")[0]).toContain("jump:msg-citation-cjk");
      } finally {
        app.dispose();
      }
    });
  }
});
