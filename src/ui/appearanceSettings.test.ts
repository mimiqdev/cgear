import { describe, expect, test } from "nsh/test";

import {
  THEME_MODE_OPTIONS,
  THEME_PREFERENCE_ORDER,
  WIREFRAME_PALETTES,
  activeAppearanceTheme,
  beginThemePreview,
  canUndoTheme,
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  formatThemeDeviceScopeNote,
  formatThemeStatusSummary,
  formatThemeUndoFeedback,
  hasActiveThemePreview,
  markThemeSaving,
  nextThemeOption,
  resolveEffectiveAppearance,
  revertThemePreview,
  shouldApplyThemeResult,
  shouldRevertThemeOnEscape,
  shouldShowThemeReset,
  syncSavedTheme,
  themeModeLabel,
  themeTileTestId,
} from "./appearanceSettings";

describe("appearanceSettings", () => {
  test("exports ordered modes, labels, testIDs and light/dark palettes", () => {
    expect(THEME_PREFERENCE_ORDER).toEqual(["system", "light", "dark"]);
    expect(THEME_MODE_OPTIONS.map((item) => item.value)).toEqual(["system", "light", "dark"]);
    expect(themeModeLabel("system")).toBe("Auto");
    expect(themeModeLabel("light")).toBe("Light");
    expect(themeModeLabel("dark")).toBe("Dark");
    expect(themeTileTestId("system")).toBe("settings-theme-tile-system");
    expect(WIREFRAME_PALETTES.light.canvas).toBe("#fcfcfd");
    expect(WIREFRAME_PALETTES.dark.canvas).toBe("#000000");
    expect(resolveEffectiveAppearance("system", "dark")).toBe("dark");
    expect(resolveEffectiveAppearance("system", "light")).toBe("light");
    expect(resolveEffectiveAppearance("light", "dark")).toBe("light");
    expect(resolveEffectiveAppearance("dark", "light")).toBe("dark");
  });

  test("preview, revert, apply, undo and reset state machine", () => {
    let state = createAppearanceState("system");
    expect(activeAppearanceTheme(state)).toBe("system");
    expect(hasActiveThemePreview(state)).toBe(false);
    expect(canUndoTheme(state)).toBe(false);
    expect(shouldShowThemeReset(state)).toBe(false);

    // Selecting saved theme does not create a preview.
    expect(beginThemePreview(state, "system")).toBe(state);

    // Preview dark while saved is system.
    state = beginThemePreview(state, "dark");
    expect(hasActiveThemePreview(state)).toBe(true);
    expect(activeAppearanceTheme(state)).toBe("dark");
    expect(state.savedTheme).toBe("system");
    expect(formatThemeStatusSummary(state, "light")).toBe(
      "Previewing Dark · Saved: Auto (Light)",
    );
    expect(shouldShowThemeReset(state)).toBe(false);

    // Revert returns cleanly to saved.
    const reverted = revertThemePreview(state);
    expect(hasActiveThemePreview(reverted)).toBe(false);
    expect(activeAppearanceTheme(reverted)).toBe("system");

    // Apply dark records undoTheme = system.
    state = markThemeSaving(state);
    expect(canUndoTheme(state)).toBe(false);
    state = completeThemeSave(state, "dark", "apply");
    expect(state.savedTheme).toBe("dark");
    expect(state.previewTheme).toBeNull();
    expect(state.undoTheme).toBe("system");
    expect(canUndoTheme(state)).toBe(true);
    expect(shouldShowThemeReset(state)).toBe(true);
    expect(formatThemeUndoFeedback(state)).toBe("Applied Dark. Previous: Auto.");

    // Reset to Auto records undoTheme = dark and Reset label.
    state = completeThemeSave(markThemeSaving(state), "system", "reset");
    expect(state.savedTheme).toBe("system");
    expect(state.undoTheme).toBe("dark");
    expect(formatThemeUndoFeedback(state)).toBe("Reset to Auto. Previous: Dark.");

    // Undo restores dark and clears undoTheme.
    state = completeThemeSave(markThemeSaving(state), "dark", "undo");
    expect(state.savedTheme).toBe("dark");
    expect(state.undoTheme).toBeNull();
    expect(canUndoTheme(state)).toBe(false);
    expect(formatThemeUndoFeedback(state)).toBe("Reverted to Dark.");
  });

  test("failed save keeps previous savedTheme and records retry metadata", () => {
    let state = beginThemePreview(createAppearanceState("light"), "dark");
    state = markThemeSaving(state);
    state = failThemeSave(state, "QuotaExceededError", "dark", "apply");
    expect(state.saving).toBe(false);
    expect(state.savedTheme).toBe("light");
    expect(state.previewTheme).toBe("dark");
    expect(state.error).toBe("QuotaExceededError");
    expect(state.failedTheme).toBe("dark");
    expect(state.failedKind).toBe("apply");

    // Previewing a new theme clears stale error.
    state = beginThemePreview(state, "system");
    expect(state.error).toBeNull();
    expect(state.failedTheme).toBeNull();
  });

  test("syncSavedTheme handles external updates and clears matching preview/undo", () => {
    let state = beginThemePreview(createAppearanceState("system"), "dark");
    state = syncSavedTheme(state, "dark");
    expect(state.savedTheme).toBe("dark");
    expect(state.previewTheme).toBeNull();

    state = completeThemeSave(state, "light", "apply");
    expect(state.undoTheme).toBe("dark");
    state = syncSavedTheme(state, "dark");
    expect(state.undoTheme).toBeNull();
  });

  test("keyboard navigation wraps across Auto / Light / Dark and respects Home/End", () => {
    expect(nextThemeOption("system", "ArrowRight")).toBe("light");
    expect(nextThemeOption("light", "ArrowRight")).toBe("dark");
    expect(nextThemeOption("dark", "ArrowRight")).toBe("system");
    expect(nextThemeOption("system", "ArrowLeft")).toBe("dark");
    expect(nextThemeOption("dark", "ArrowUp")).toBe("light");
    expect(nextThemeOption("light", "ArrowDown")).toBe("dark");
    expect(nextThemeOption("light", "Home")).toBe("system");
    expect(nextThemeOption("system", "End")).toBe("dark");
    expect(nextThemeOption("system", "Enter")).toBeNull();
  });

  test("Escape precedence: A05 dirty title > A10 search > A11 preview revert > close", () => {
    const previewing = beginThemePreview(createAppearanceState("system"), "dark");
    expect(shouldRevertThemeOnEscape(previewing, "", "general", false)).toBe(true);
    expect(shouldRevertThemeOnEscape(previewing, "theme", "general", false)).toBe(false);
    expect(shouldRevertThemeOnEscape(previewing, "", "projects", true)).toBe(false);
    expect(shouldRevertThemeOnEscape(previewing, "", "projects", false)).toBe(true);
    expect(shouldRevertThemeOnEscape(createAppearanceState("system"), "", "general", false)).toBe(
      false,
    );
  });

  test("stale async save guard and A10 device scope notes", () => {
    expect(shouldApplyThemeResult(2, 2)).toBe(true);
    expect(shouldApplyThemeResult(3, 2)).toBe(false);

    expect(formatThemeDeviceScopeNote(null, null)).toContain("Works offline");
    expect(formatThemeDeviceScopeNote("Alpha", null)).toContain(
      "switching environments or projects does not affect Theme",
    );
    expect(formatThemeDeviceScopeNote("Alpha", "Override Repo")).toContain(
      "“Override Repo” and Alpha do not override Theme",
    );
  });
});
