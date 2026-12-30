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

          // Running mode with content: Steer/Queue toggle, Stop, and Steer/Queue submit button.
          await app.press("id:mode-running");
          await app.waitFor("id:composer-run-mode-toggle");
          await app.waitFor("id:composer-steer");

          for (const id of [
            "composer-toolbar",
            "composer-attach",
            "model-picker-trigger",
            "composer-run-mode-toggle",
            "composer-stop",
            "composer-steer",
          ]) {
            expectInViewport(app.layout(`id:${id}`), width, `${id} running (${width}px ${themeBtn})`);
          }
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

      // Toggle Steer -> Queue -> Steer while running.
      await app.press("id:mode-running");
      await app.waitFor("id:composer-run-mode-toggle");
      expect(app.texts("id:composer-run-mode-toggle")).toContain("Steer");
      expect(app.shows("id:composer-steer")).toBe(true);

      await app.press("id:composer-run-mode-toggle");
      await app.waitFor("id:composer-queue");
      expect(app.texts("id:composer-run-mode-toggle")).toContain("Queue");

      await app.press("id:composer-run-mode-toggle");
      await app.waitFor("id:composer-steer");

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
});
