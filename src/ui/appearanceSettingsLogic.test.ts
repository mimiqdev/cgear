import { describe, expect, test } from "nsh/test";

import {
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  markThemeSaving,
  nextThemeOption,
  resolveThemePreviewMode,
  shouldApplyThemeResult,
  shouldCommitThemeSelection,
  syncSavedTheme,
  themePreviewCaption,
} from "./appearanceSettingsLogic";

describe("appearanceSettingsLogic", () => {
  test("initializes saved theme without undo or error state", () => {
    const state = createAppearanceState("light");
    expect(state).toEqual({
      savedTheme: "light",
      saving: false,
      error: null,
      failedTheme: null,
    });
  });

  test("guards no-op and in-flight theme selections", () => {
    const idle = createAppearanceState("light");
    expect(shouldCommitThemeSelection(idle, "light")).toBe(false);
    expect(shouldCommitThemeSelection(idle, "dark")).toBe(true);
    expect(shouldCommitThemeSelection(idle, "system")).toBe(true);

    const saving = markThemeSaving(idle);
    expect(shouldCommitThemeSelection(saving, "dark")).toBe(false);
  });

  test("applies selected theme immediately and clears saving state", () => {
    const applied = completeThemeSave("dark");
    expect(applied).toEqual({
      savedTheme: "dark",
      saving: false,
      error: null,
      failedTheme: null,
    });
  });

  test("preserves saved theme on save failure and supports retry", () => {
    const initial = createAppearanceState("light");
    const failed = failThemeSave(
      markThemeSaving(initial),
      "Storage unavailable",
      "dark",
    );

    expect(failed).toEqual({
      savedTheme: "light",
      saving: false,
      error: "Storage unavailable",
      failedTheme: "dark",
    });
    expect(shouldCommitThemeSelection(failed, "dark")).toBe(true);

    const retried = completeThemeSave(failed.failedTheme!);
    expect(retried).toEqual({
      savedTheme: "dark",
      saving: false,
      error: null,
      failedTheme: null,
    });
  });

  test("syncs external saved theme changes", () => {
    const applied = completeThemeSave("dark");
    expect(syncSavedTheme(applied, "dark")).toBe(applied);

    const synced = syncSavedTheme(applied, "light");
    expect(synced).toEqual({
      savedTheme: "light",
      saving: false,
      error: null,
      failedTheme: null,
    });
  });

  test("checks sequence ordering and keyboard cycling", () => {
    expect(shouldApplyThemeResult(2, 2)).toBe(true);
    expect(shouldApplyThemeResult(3, 2)).toBe(false);

    expect(nextThemeOption("system", "ArrowRight")).toBe("light");
    expect(nextThemeOption("light", "ArrowRight")).toBe("dark");
    expect(nextThemeOption("dark", "ArrowRight")).toBe("system");
    expect(nextThemeOption("system", "ArrowLeft")).toBe("dark");
    expect(nextThemeOption("dark", "Home")).toBe("system");
    expect(nextThemeOption("system", "End")).toBe("dark");
    expect(nextThemeOption("system", "Enter")).toBeNull();
  });

  test("resolves theme preview mode and caption from color mode", () => {
    expect(resolveThemePreviewMode("system")).toBe("split");
    expect(resolveThemePreviewMode("light")).toBe("light");
    expect(resolveThemePreviewMode("dark")).toBe("dark");

    expect(themePreviewCaption("system")).toBe("Light & Dark");
    expect(themePreviewCaption("light")).toBe("Light");
    expect(themePreviewCaption("dark")).toBe("Dark");
  });
});
