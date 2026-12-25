import type { ThemePreference } from "../runtime";

export const THEME_PREFERENCE_ORDER: readonly ThemePreference[] = [
  "system",
  "light",
  "dark",
];

export interface ThemeModeOption {
  readonly value: ThemePreference;
  readonly label: string;
  readonly description: string;
  readonly accessibilityLabel: string;
  readonly icon: "monitor" | "sun" | "moon";
}

export const THEME_MODE_OPTIONS: readonly ThemeModeOption[] = [
  {
    value: "system",
    label: "Auto",
    description: "Follow system",
    accessibilityLabel: "Follow the system appearance",
    icon: "monitor",
  },
  {
    value: "light",
    label: "Light",
    description: "Always light",
    accessibilityLabel: "Use light mode",
    icon: "sun",
  },
  {
    value: "dark",
    label: "Dark",
    description: "Always dark",
    accessibilityLabel: "Use dark mode",
    icon: "moon",
  },
];

export type ResolvedAppearance = "light" | "dark";

export interface WireframePalette {
  readonly canvas: string;
  readonly sidebar: string;
  readonly surface: string;
  readonly accentSurface: string;
  readonly messageSurface: string;
  readonly messageAction: string;
  readonly border: string;
  readonly line: string;
  readonly lineSoft: string;
  readonly statusOk: string;
  readonly statusWarn: string;
}

/**
 * Preview wireframe colors derived directly from `nsh.json` light/dark theme tokens.
 * Uses sRGB hex fallbacks for oklch primary accents so previews match across web and native Linux.
 */
export const WIREFRAME_PALETTES: Readonly<Record<ResolvedAppearance, WireframePalette>> = {
  light: {
    canvas: "#ffffff",
    sidebar: "#fafafa",
    surface: "#ffffff",
    accentSurface: "#ececef",
    messageSurface: "#f1f2f4",
    messageAction: "#18181b",
    border: "#e4e4e7",
    line: "rgba(24, 24, 27, 0.22)",
    lineSoft: "rgba(24, 24, 27, 0.12)",
    statusOk: "#10b981",
    statusWarn: "#f59e0b",
  },
  dark: {
    canvas: "#000000",
    sidebar: "#070709",
    surface: "#0e0e10",
    accentSurface: "#1e1e22",
    messageSurface: "#1c1c20",
    messageAction: "#fafafa",
    border: "rgba(255, 255, 255, 0.12)",
    line: "rgba(245, 245, 245, 0.22)",
    lineSoft: "rgba(245, 245, 245, 0.12)",
    statusOk: "#34d399",
    statusWarn: "#fbbf24",
  },
};

export type AppearanceSaveKind = "apply" | "undo" | "reset";
export type AppearanceLastAction = "applied" | "undone" | "reset" | null;

export interface AppearanceDraftState {
  /** Last persisted theme preference (device-local `Storage`). */
  readonly savedTheme: ThemePreference;
  /** Live-previewed theme preference not yet persisted; null when idle. */
  readonly previewTheme: ThemePreference | null;
  /** Previous persisted theme enabling single-step Undo after apply/reset. */
  readonly undoTheme: ThemePreference | null;
  /** Action label shown alongside Undo feedback. */
  readonly lastAction: AppearanceLastAction;
  /** True while persisting `savedTheme` via `registry.setTheme`. */
  readonly saving: boolean;
  /** Last save error message, if persistence failed. */
  readonly error: string | null;
  /** Target theme for Retry after a failed persistence write. */
  readonly failedTheme: ThemePreference | null;
  /** Kind of the failed persistence write so Retry preserves undo semantics. */
  readonly failedKind: AppearanceSaveKind | null;
}

export function themeModeLabel(mode: ThemePreference): string {
  switch (mode) {
    case "dark":
      return "Dark";
    case "light":
      return "Light";
    case "system":
      return "Auto";
  }
}

export function resolveEffectiveAppearance(
  mode: ThemePreference,
  systemScheme: ResolvedAppearance,
): ResolvedAppearance {
  return mode === "system" ? systemScheme : mode;
}

export function createAppearanceState(savedTheme: ThemePreference): AppearanceDraftState {
  return {
    savedTheme,
    previewTheme: null,
    undoTheme: null,
    lastAction: null,
    saving: false,
    error: null,
    failedTheme: null,
    failedKind: null,
  };
}

export function syncSavedTheme(
  state: AppearanceDraftState,
  nextSaved: ThemePreference,
): AppearanceDraftState {
  if (state.savedTheme === nextSaved) return state;
  const previewTheme = state.previewTheme === nextSaved ? null : state.previewTheme;
  const undoTheme = state.undoTheme === nextSaved ? null : state.undoTheme;
  return {
    ...state,
    savedTheme: nextSaved,
    previewTheme,
    undoTheme,
    lastAction: undoTheme === null && state.lastAction !== "undone" ? null : state.lastAction,
  };
}

export function beginThemePreview(
  state: AppearanceDraftState,
  candidate: ThemePreference,
): AppearanceDraftState {
  const previewTheme = candidate === state.savedTheme ? null : candidate;
  if (
    state.previewTheme === previewTheme &&
    state.error === null &&
    state.failedTheme === null
  ) {
    return state;
  }
  return {
    ...state,
    previewTheme,
    error: null,
    failedTheme: null,
    failedKind: null,
  };
}

export function revertThemePreview(state: AppearanceDraftState): AppearanceDraftState {
  if (
    state.previewTheme === null &&
    state.error === null &&
    state.failedTheme === null
  ) {
    return state;
  }
  return {
    ...state,
    previewTheme: null,
    error: null,
    failedTheme: null,
    failedKind: null,
  };
}

export function markThemeSaving(state: AppearanceDraftState): AppearanceDraftState {
  return {
    ...state,
    saving: true,
    error: null,
    failedTheme: null,
    failedKind: null,
  };
}

export function completeThemeSave(
  state: AppearanceDraftState,
  appliedTheme: ThemePreference,
  kind: AppearanceSaveKind,
): AppearanceDraftState {
  const previousSaved = state.savedTheme;
  if (kind === "undo") {
    return {
      savedTheme: appliedTheme,
      previewTheme: null,
      undoTheme: null,
      lastAction: "undone",
      saving: false,
      error: null,
      failedTheme: null,
      failedKind: null,
    };
  }
  const changed = appliedTheme !== previousSaved;
  return {
    savedTheme: appliedTheme,
    previewTheme: null,
    undoTheme: changed ? previousSaved : state.undoTheme,
    lastAction: changed ? (kind === "reset" ? "reset" : "applied") : state.lastAction,
    saving: false,
    error: null,
    failedTheme: null,
    failedKind: null,
  };
}

export function failThemeSave(
  state: AppearanceDraftState,
  errorMessage: string,
  failedTheme: ThemePreference,
  failedKind: AppearanceSaveKind,
): AppearanceDraftState {
  return {
    ...state,
    saving: false,
    error: errorMessage,
    failedTheme,
    failedKind,
  };
}

export function activeAppearanceTheme(state: AppearanceDraftState): ThemePreference {
  return state.previewTheme ?? state.savedTheme;
}

export function hasActiveThemePreview(state: AppearanceDraftState): boolean {
  return state.previewTheme !== null && state.previewTheme !== state.savedTheme;
}

export function canUndoTheme(state: AppearanceDraftState): boolean {
  return (
    state.undoTheme !== null &&
    state.undoTheme !== state.savedTheme &&
    !state.saving
  );
}

export function shouldShowThemeReset(state: AppearanceDraftState): boolean {
  return state.savedTheme !== "system" && !hasActiveThemePreview(state);
}

export function shouldApplyThemeResult(currentSeq: number, capturedSeq: number): boolean {
  return currentSeq === capturedSeq;
}

export function shouldRevertThemeOnEscape(
  state: AppearanceDraftState,
  searchQuery: string,
  section: string,
  projectEscapeGuard: boolean,
): boolean {
  if (section === "projects" && projectEscapeGuard) return false;
  if (searchQuery.trim() !== "") return false;
  return hasActiveThemePreview(state);
}

export function nextThemeOption(
  current: ThemePreference,
  key: string,
): ThemePreference | null {
  const index = THEME_PREFERENCE_ORDER.indexOf(current);
  if (index === -1) return null;
  const count = THEME_PREFERENCE_ORDER.length;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return THEME_PREFERENCE_ORDER[(index + 1) % count]!;
    case "ArrowLeft":
    case "ArrowUp":
      return THEME_PREFERENCE_ORDER[(index - 1 + count) % count]!;
    case "Home":
      return THEME_PREFERENCE_ORDER[0]!;
    case "End":
      return THEME_PREFERENCE_ORDER[count - 1]!;
    default:
      return null;
  }
}

export function formatThemeDeviceScopeNote(
  environmentName: string | null,
  scopedProjectTitle: string | null,
): string {
  if (environmentName === null) {
    return "Stored on this device only. Works offline without a server.";
  }
  if (scopedProjectTitle !== null) {
    return `Stored on this device only — “${scopedProjectTitle}” and ${environmentName} do not override Theme.`;
  }
  return `Stored on this device only — switching environments or projects does not affect Theme.`;
}

export function formatThemeStatusSummary(
  state: AppearanceDraftState,
  systemScheme?: ResolvedAppearance,
): string {
  const savedLabel = themeModeLabel(state.savedTheme);
  const savedResolved =
    state.savedTheme === "system" && systemScheme !== undefined
      ? ` (${themeModeLabel(systemScheme)})`
      : "";
  if (hasActiveThemePreview(state) && state.previewTheme !== null) {
    const previewLabel = themeModeLabel(state.previewTheme);
    const previewResolved =
      state.previewTheme === "system" && systemScheme !== undefined
        ? ` (${themeModeLabel(systemScheme)})`
        : "";
    return `Previewing ${previewLabel}${previewResolved} · Saved: ${savedLabel}${savedResolved}`;
  }
  return `Saved: ${savedLabel}${savedResolved}`;
}

export function formatThemeUndoFeedback(state: AppearanceDraftState): string | null {
  if (hasActiveThemePreview(state)) return null;
  if (canUndoTheme(state) && state.undoTheme !== null) {
    const verb = state.lastAction === "reset" ? "Reset to" : "Applied";
    return `${verb} ${themeModeLabel(state.savedTheme)}. Previous: ${themeModeLabel(state.undoTheme)}.`;
  }
  if (state.lastAction === "undone") {
    return `Reverted to ${themeModeLabel(state.savedTheme)}.`;
  }
  return null;
}

export function themeTileTestId(mode: ThemePreference): string {
  return `settings-theme-tile-${mode}`;
}
