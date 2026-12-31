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

export interface AppearanceDraftState {
  /** Last persisted theme preference (device-local `Storage`). */
  readonly savedTheme: ThemePreference;
  /** True while persisting `savedTheme` via `registry.setTheme`. */
  readonly saving: boolean;
  /** Last save error message, if persistence failed. */
  readonly error: string | null;
  /** Target theme for Retry after a failed persistence write. */
  readonly failedTheme: ThemePreference | null;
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

export type ThemePreviewMode = "split" | ResolvedAppearance;

export function resolveThemePreviewMode(colorMode: ThemePreference): ThemePreviewMode {
  return colorMode === "system" ? "split" : colorMode;
}

export function themePreviewCaption(colorMode: ThemePreference): string {
  switch (colorMode) {
    case "system":
      return "Light & Dark";
    case "light":
      return "Light";
    case "dark":
      return "Dark";
  }
}

export function createAppearanceState(savedTheme: ThemePreference): AppearanceDraftState {
  return {
    savedTheme,
    saving: false,
    error: null,
    failedTheme: null,
  };
}

export function syncSavedTheme(
  state: AppearanceDraftState,
  nextSaved: ThemePreference,
): AppearanceDraftState {
  if (state.savedTheme === nextSaved) return state;
  return {
    ...state,
    savedTheme: nextSaved,
  };
}

export function shouldCommitThemeSelection(
  state: AppearanceDraftState,
  mode: ThemePreference,
): boolean {
  return !state.saving && mode !== state.savedTheme;
}

export function markThemeSaving(state: AppearanceDraftState): AppearanceDraftState {
  return {
    ...state,
    saving: true,
    error: null,
    failedTheme: null,
  };
}

export function completeThemeSave(
  appliedTheme: ThemePreference,
): AppearanceDraftState {
  return {
    savedTheme: appliedTheme,
    saving: false,
    error: null,
    failedTheme: null,
  };
}

export function failThemeSave(
  state: AppearanceDraftState,
  errorMessage: string,
  failedTheme: ThemePreference,
): AppearanceDraftState {
  return {
    ...state,
    saving: false,
    error: errorMessage,
    failedTheme,
  };
}

export function shouldApplyThemeResult(currentSeq: number, capturedSeq: number): boolean {
  return currentSeq === capturedSeq;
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

export function themeTileTestId(mode: ThemePreference): string {
  return `settings-theme-tile-${mode}`;
}
