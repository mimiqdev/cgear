import { describe, expect, test } from "nsh/test";

import {
  canUndoTheme,
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  formatThemeDeviceScopeNote,
  formatThemeStatusSummary,
  formatThemeUndoFeedback,
  markThemeSaving,
  nextThemeOption,
  shouldApplyThemeResult,
  shouldCommitThemeSelection,
  shouldShowThemeReset,
  syncSavedTheme,
} from "./appearanceSettingsLogic";

describe("appearanceSettingsLogic", () => {
  test("initializes saved theme without preview state", () => {
    const state = createAppearanceState("light");
    expect(state).toEqual({
      savedTheme: "light",
      undoTheme: null,
      lastAction: null,
      saving: false,
      error: null,
      failedTheme: null,
      failedKind: null,
    });
    expect(formatThemeStatusSummary(state)).toBe("Saved: Light");
    expect(formatThemeUndoFeedback(state)).toBeNull();
    expect(canUndoTheme(state)).toBe(false);
    expect(shouldShowThemeReset(state)).toBe(true);
  });

  test("guards no-op and in-flight theme selections", () => {
    const idle = createAppearanceState("light");
    expect(shouldCommitThemeSelection(idle, "light")).toBe(false);
    expect(shouldCommitThemeSelection(idle, "dark")).toBe(true);
    expect(shouldCommitThemeSelection(idle, "system")).toBe(true);

    const saving = markThemeSaving(idle);
    expect(shouldCommitThemeSelection(saving, "dark")).toBe(false);
    expect(canUndoTheme({ ...saving, undoTheme: "dark" })).toBe(false);
  });

  test("applies immediately, supports single-step undo, and resets to Auto", () => {
    const initial = createAppearanceState("light");
    const saving = markThemeSaving(initial);
    const applied = completeThemeSave(saving, "dark", "apply");

    expect(applied.savedTheme).toBe("dark");
    expect(applied.undoTheme).toBe("light");
    expect(applied.lastAction).toBe("applied");
    expect(applied.saving).toBe(false);
    expect(canUndoTheme(applied)).toBe(true);
    expect(formatThemeStatusSummary(applied)).toBe("Saved: Dark");
    expect(formatThemeUndoFeedback(applied)).toBe("Applied Dark. Previous: Light.");

    const undone = completeThemeSave(markThemeSaving(applied), "light", "undo");
    expect(undone.savedTheme).toBe("light");
    expect(undone.undoTheme).toBeNull();
    expect(undone.lastAction).toBe("undone");
    expect(canUndoTheme(undone)).toBe(false);
    expect(formatThemeUndoFeedback(undone)).toBe("Reverted to Light.");

    const reset = completeThemeSave(markThemeSaving(applied), "system", "reset");
    expect(reset.savedTheme).toBe("system");
    expect(reset.undoTheme).toBe("dark");
    expect(reset.lastAction).toBe("reset");
    expect(shouldShowThemeReset(reset)).toBe(false);
    expect(formatThemeStatusSummary(reset, "dark")).toBe("Saved: Auto (Dark)");
    expect(formatThemeUndoFeedback(reset)).toBe("Reset to Auto. Previous: Dark.");
  });

  test("preserves saved theme on save failure and supports retry", () => {
    const initial = createAppearanceState("light");
    const failed = failThemeSave(
      markThemeSaving(initial),
      "Storage unavailable",
      "dark",
      "apply",
    );

    expect(failed.savedTheme).toBe("light");
    expect(failed.saving).toBe(false);
    expect(failed.error).toBe("Storage unavailable");
    expect(failed.failedTheme).toBe("dark");
    expect(failed.failedKind).toBe("apply");
    expect(shouldCommitThemeSelection(failed, "dark")).toBe(true);

    const retried = completeThemeSave(
      markThemeSaving(failed),
      failed.failedTheme!,
      failed.failedKind!,
    );
    expect(retried.savedTheme).toBe("dark");
    expect(retried.undoTheme).toBe("light");
    expect(retried.error).toBeNull();
    expect(retried.failedTheme).toBeNull();
    expect(retried.failedKind).toBeNull();
  });

  test("syncs external saved theme changes and clears stale undo target", () => {
    const applied = completeThemeSave(
      markThemeSaving(createAppearanceState("light")),
      "dark",
      "apply",
    );
    expect(syncSavedTheme(applied, "dark")).toBe(applied);

    const synced = syncSavedTheme(applied, "light");
    expect(synced.savedTheme).toBe("light");
    expect(synced.undoTheme).toBeNull();
    expect(synced.lastAction).toBeNull();
  });

  test("checks sequence ordering, keyboard cycling, and device scope notes", () => {
    expect(shouldApplyThemeResult(2, 2)).toBe(true);
    expect(shouldApplyThemeResult(3, 2)).toBe(false);

    expect(nextThemeOption("system", "ArrowRight")).toBe("light");
    expect(nextThemeOption("light", "ArrowRight")).toBe("dark");
    expect(nextThemeOption("dark", "ArrowRight")).toBe("system");
    expect(nextThemeOption("system", "ArrowLeft")).toBe("dark");
    expect(nextThemeOption("dark", "Home")).toBe("system");
    expect(nextThemeOption("system", "End")).toBe("dark");
    expect(nextThemeOption("system", "Enter")).toBeNull();

    expect(formatThemeDeviceScopeNote(null, null)).toBe(
      "Stored on this device only. Works offline without a server.",
    );
    expect(formatThemeDeviceScopeNote("Studio Mac", "cgear")).toBe(
      "Stored on this device only — “cgear” and Studio Mac do not override Theme.",
    );
    expect(formatThemeDeviceScopeNote("Studio Mac", null)).toBe(
      "Stored on this device only — switching environments or projects does not affect Theme.",
    );
  });
});
