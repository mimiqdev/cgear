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
});
