import { describe, expect, open, test } from "nsh/test";

function expectInViewport(
  box: { x: number; y: number; width: number; height: number } | null,
  viewportWidth: number,
  label: string,
) {
  expect(box).not.toBeNull();
  if (!box) throw new Error(`${label}: missing layout bounds`);
  expect({
    label,
    leftOk: box.x >= -1,
    rightOk: box.x + box.width <= viewportWidth + 1,
    hasArea: box.width > 0 && box.height > 0,
  }).toEqual({
    label,
    leftOk: true,
    rightOk: true,
    hasArea: true,
  });
}

describe("ChatComposer C-Gear and Clean theme geometry", () => {
  test("fits cleanly without overflow across 960px, 390px, and 320px in C-Gear and Clean Dark/Light modes", async () => {
    for (const width of [960, 390, 320]) {
      const app = await open("./chatComposerTheme.fixture.tsx", {
        platform: "linux",
        width,
        height: 760,
      });
      try {
        await app.waitFor("id:composer-frame");
        for (const themeBtn of [
          "theme-cgear-dark",
          "theme-cgear-light",
          "theme-clean-dark",
          "theme-clean-light",
        ]) {
          await app.press(`id:${themeBtn}`);

          // Idle mode: outer chamfer frame, attachments, quote preview, model picker, send button.
          await app.press("id:mode-idle");
          await app.waitFor("id:composer-send");

          const frameBox = app.layout("id:composer-frame");
          const surfaceBox = app.layout("id:composer-surface");
          expectInViewport(frameBox, width, `composer-frame (${width}px ${themeBtn})`);
          expectInViewport(surfaceBox, width, `composer-surface (${width}px ${themeBtn})`);
          if (frameBox && surfaceBox) {
            if (themeBtn.startsWith("theme-cgear")) {
              // C-Gear outer open-notch chamfer frame applies a direct 1px border on each side.
              expect(frameBox.width - surfaceBox.width).toBeGreaterThanOrEqual(1);
            } else {
              // Clean theme uses direct CSS border on composer-frame (2px total border inset or equal).
              expect(frameBox.width).toBeGreaterThanOrEqual(surfaceBox.width);
            }
          }

          for (const id of [
            "composer-attachments",
            "composer-quote-preview",
            "composer-toolbar",
            "composer-attach",
            "model-picker-trigger",
            "composer-send",
          ]) {
            expectInViewport(app.layout(`id:${id}`), width, `${id} (${width}px ${themeBtn})`);
          }

          // Running mode with content: unified Steer/Queue submit button + compact mode switcher (no Stop while typing).
          await app.press("id:mode-running");
          await app.waitFor("id:composer-steer");
          await app.waitFor("id:composer-run-mode-toggle");
          expect(app.shows("id:composer-stop")).toBe(false);

          for (const id of [
            "composer-toolbar",
            "composer-attach",
            "model-picker-trigger",
            "composer-steer",
            "composer-run-mode-toggle",
          ]) {
            expectInViewport(app.layout(`id:${id}`), width, `${id} running (${width}px ${themeBtn})`);
          }
          const steerBox = app.layout("id:composer-steer");
          const toggleBox = app.layout("id:composer-run-mode-toggle");
          expect(steerBox).not.toBeNull();
          expect(toggleBox).not.toBeNull();
          if (steerBox && toggleBox) {
            expect(Math.abs(steerBox.height - toggleBox.height)).toBeLessThanOrEqual(1);
            expect(steerBox.x + steerBox.width).toBeLessThanOrEqual(toggleBox.x + 1);
          }

          // Running mode without content: Stop IS shown, Steer/Queue controls are hidden.
          await app.press("id:mode-running-empty");
          await app.waitFor("id:composer-stop");
          expect(app.shows("id:composer-steer")).toBe(false);
          expect(app.shows("id:composer-queue")).toBe(false);
          expect(app.shows("id:composer-run-mode-toggle")).toBe(false);
          expectInViewport(app.layout("id:composer-stop"), width, `composer-stop running-empty (${width}px ${themeBtn})`);
        }
      } finally {
        app.dispose();
      }
    }
  });

  test("preserves Steer/Queue toggle, Cite popover theme forwarding, and send actions in C-Gear mode", async () => {
    const app = await open("./chatComposerTheme.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 760,
    });
    try {
      await app.waitFor("id:composer-frame");
      await app.press("id:theme-cgear-dark");

      // Toggle Steer -> Queue -> Steer while running (Stop stays hidden while typing).
      await app.press("id:mode-running");
      await app.waitFor("id:composer-steer");
      await app.waitFor("id:composer-run-mode-toggle");
      expect(app.shows("id:composer-stop")).toBe(false);
      expect(app.texts("id:composer-steer")).toContain("Steer");
      expect(app.shows("id:composer-steer")).toBe(true);

      await app.press("id:composer-run-mode-toggle");
      await app.waitFor("id:composer-queue");
      expect(app.shows("id:composer-stop")).toBe(false);
      expect(app.texts("id:composer-queue")).toContain("Queue");

      await app.press("id:composer-run-mode-toggle");
      await app.waitFor("id:composer-steer");
      expect(app.shows("id:composer-stop")).toBe(false);
      expect(app.texts("id:composer-steer")).toContain("Steer");

      // Empty draft while running restores Stop.
      await app.press("id:mode-running-empty");
      await app.waitFor("id:composer-stop");
      expect(app.shows("id:composer-steer")).toBe(false);
      expect(app.shows("id:composer-queue")).toBe(false);
      expect(app.shows("id:composer-run-mode-toggle")).toBe(false);

      // Open Cite popover via ChatComposer and verify C-Gear chamfer frame is forwarded.
      await app.press("id:mode-idle");
      await app.press("id:open-cite-popover");
      await app.waitFor("id:citation-comment-overlay");
      const frameBox = app.layout("id:citation-comment-frame");
      const editorBox = app.layout("id:citation-comment-editor");
      expect(frameBox).not.toBeNull();
      expect(editorBox).not.toBeNull();
      if (frameBox && editorBox) {
        expect(frameBox.width - editorBox.width).toBeGreaterThanOrEqual(1);
      }

      // Save and send from Cite popover dispatches message through composer.
      await app.type("id:citation-comment-input", "Check chamfer");
      await app.press("id:citation-comment-send");
      await app.waitFor("id:citation-comment-overlay", { state: "gone" });
      await app.waitUntil(() =>
        (app.texts("id:dispatched-events")[0] ?? "").includes("runSendMessage:"),
      );
      const sentEvent = app.texts("id:dispatched-events")[0] ?? "";
      expect(sentEvent).toContain("cgear-citation://v1/env-composer-theme/th-composer-theme/msg-assistant-1");
      expect(sentEvent).toContain("Verify C-Gear cut-corner composer layout");
    } finally {
      app.dispose();
    }
  });

  test("does not focus composer when insertCitation opens the comment editor, focuses composer otherwise", async () => {
    const app = await open("./chatComposerTheme.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 700,
    });
    try {
      await app.waitFor("id:composer-frame");
      const beforeOpen = Number(app.texts("id:composer-focus-count")[0] ?? "0");

      await app.press("id:open-cite-popover");
      await app.waitFor("id:citation-comment-overlay");
      await app.wait(25);

      const duringOpen = Number(app.texts("id:composer-focus-count")[0] ?? "0");
      expect(duringOpen).toBe(beforeOpen);

      await app.keyboard.press("h");
      await app.keyboard.press("i");
      expect(app.value("id:citation-comment-input")).toBe("hi");

      await app.press("id:citation-comment-save");
      await app.waitFor("id:citation-comment-overlay", { state: "gone" });
      await app.waitUntil(
        () => Number(app.texts("id:composer-focus-count")[0] ?? "0") > duringOpen,
      );

      const beforeNoComment = Number(app.texts("id:composer-focus-count")[0] ?? "0");
      await app.press("id:open-cite-no-comment");
      await app.waitUntil(
        () => Number(app.texts("id:composer-focus-count")[0] ?? "0") > beforeNoComment,
      );
      expect(app.shows("id:citation-comment-overlay")).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
