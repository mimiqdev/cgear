import { describe, expect, open, test } from "nsh/test";

describe("AppearanceSection", () => {
  test("renders compact Color mode row and hero Theme cards without redundant chrome", async () => {
    const app = await open("./appearanceSection.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 760,
    });
    try {
      await app.waitFor("id:settings-section-appearance");

      const texts = app.texts();
      expect(texts).toContain("Appearance");
      expect(texts).toContain("Color mode");
      expect(texts).toContain("Theme");
      expect(texts).toContain("Clean");
      expect(texts).toContain("C-Gear");
      expect(texts).not.toContain("Theme & Style");
      expect(texts).not.toContain("Style");
      expect(texts).not.toContain("Device");

      // Duplicate dropdowns are removed.
      expect(app.count("id:settings-theme")).toBe(0);
      expect(app.count("id:settings-theme-style")).toBe(0);

      // Compact Color mode control is a single horizontal band and smaller than Theme cards.
      const colorModeRow = app.layout("id:settings-row-theme");
      const autoSeg = app.layout("id:settings-theme-tile-system");
      const lightSeg = app.layout("id:settings-theme-tile-light");
      const darkSeg = app.layout("id:settings-theme-tile-dark");
      const cleanCard = app.layout("id:settings-theme-style-clean");
      const cgearCard = app.layout("id:settings-theme-style-cgear");

      expect(colorModeRow).not.toBeNull();
      expect(autoSeg).not.toBeNull();
      expect(lightSeg).not.toBeNull();
      expect(darkSeg).not.toBeNull();
      expect(cleanCard).not.toBeNull();
      expect(cgearCard).not.toBeNull();

      if (colorModeRow && autoSeg && lightSeg && darkSeg && cleanCard && cgearCard) {
        expect(cleanCard.y).toBeLessThan(colorModeRow.y);
        expect(colorModeRow.height).toBeLessThan(100);
        expect(Math.abs(autoSeg.y - lightSeg.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(lightSeg.y - darkSeg.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(cleanCard.y - cgearCard.y)).toBeLessThanOrEqual(2);
        expect(cleanCard.height).toBeGreaterThan(colorModeRow.height);
        expect(Math.abs(cleanCard.width - cgearCard.width)).toBeLessThanOrEqual(2);
      }
    } finally {
      app.dispose();
    }
  });

  test("switches preview split/light/dark with Color mode, selects themes, and retries errors", async () => {
    const app = await open("./appearanceSection.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 760,
    });
    try {
      await app.waitFor("id:settings-theme-style-split-clean");
      expect(app.shows("id:settings-theme-style-split-clean")).toBe(true);
      expect(app.shows("id:settings-theme-style-split-cgear")).toBe(true);
      expect(app.texts("id:settings-theme-style-clean")[0]).toContain("Active");
      expect(app.texts("id:settings-theme-style-cgear")[0]).not.toContain("Active");

      // Light mode replaces split previews with full light previews.
      await app.press("id:settings-theme-tile-light");
      await app.waitFor("id:settings-theme-style-split-clean", { state: "gone" });
      expect(app.count("id:settings-theme-style-split-cgear")).toBe(0);
      expect(app.shows("id:settings-theme-style-pane-clean-light")).toBe(true);
      expect(app.shows("id:settings-theme-style-pane-cgear-light")).toBe(true);
      expect(app.texts("id:fixture-color-mode")).toContain("light");
      expect(app.texts("id:settings-theme-style-cgear")[0]).toContain("Light");

      // Dark mode replaces previews directly with full dark previews.
      await app.press("id:settings-theme-tile-dark");
      await app.waitFor("id:settings-theme-style-pane-clean-dark");
      expect(app.shows("id:settings-theme-style-pane-cgear-dark")).toBe(true);
      expect(app.count("id:settings-theme-style-pane-clean-light")).toBe(0);
      expect(app.count("id:settings-theme-style-split-clean")).toBe(0);
      expect(app.texts("id:fixture-color-mode")).toContain("dark");
      expect(app.texts("id:settings-theme-style-cgear")[0]).toContain("Dark");

      // Auto mode restores 50/50 split light/dark previews.
      await app.press("id:settings-theme-tile-system");
      await app.waitFor("id:settings-theme-style-split-clean");
      expect(app.shows("id:settings-theme-style-split-cgear")).toBe(true);
      expect(app.shows("id:settings-theme-style-pane-clean-light")).toBe(true);
      expect(app.shows("id:settings-theme-style-pane-clean-dark")).toBe(true);
      expect(app.shows("id:settings-theme-style-pane-cgear-light")).toBe(true);
      expect(app.shows("id:settings-theme-style-pane-cgear-dark")).toBe(true);
      expect(app.texts("id:settings-theme-style-cgear")[0]).toContain("Light & Dark");

      // Clicking C-Gear card switches the active theme immediately.
      await app.press("id:settings-theme-style-cgear");
      await app.waitFor("id:fixture-theme-style");
      expect(app.texts("id:fixture-theme-style")).toContain("cgear");
      expect(app.texts("id:settings-theme-style-cgear")[0]).toContain("Active");
      expect(app.texts("id:settings-theme-style-clean")[0]).not.toContain("Active");

      // Save error banner renders inline and Retry re-applies the failed mode.
      await app.press("id:fixture-trigger-error");
      await app.waitFor("text:Storage unavailable");
      await app.press("text:Retry");
      expect(app.texts("id:fixture-color-mode")).toContain("dark");
      expect(app.texts("id:fixture-retry-count")).toContain("1");
    } finally {
      app.dispose();
    }
  });
});
