export type TerminalAppearance = "light" | "dark";

export interface TerminalPaletteSpec {
  foreground: string;
  background: string;
  ansi: string[];
}

export const TERMINAL_ANSI_PALETTES: Readonly<Record<TerminalAppearance, readonly string[]>> = {
  light: [
    "#000000",
    "#cd3131",
    "#107c10",
    "#949800",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#555555",
    "#666666",
    "#cd3131",
    "#14ce14",
    "#b5ba00",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#a5a5a5",
  ],
  dark: [
    "#000000",
    "#cd3131",
    "#0dbc79",
    "#e5e510",
    "#2472c8",
    "#bc3fbc",
    "#11a8cd",
    "#e5e5e5",
    "#666666",
    "#f14c4c",
    "#23d18b",
    "#f5f543",
    "#3b8eea",
    "#d670d6",
    "#29b8db",
    "#e5e5e5",
  ],
};

export const TERMINAL_FALLBACK_COLORS: Readonly<
  Record<TerminalAppearance, { foreground: string; background: string }>
> = {
  light: { foreground: "#1c2129", background: "#ffffff" },
  dark: { foreground: "#edf1f7", background: "#0e1218" },
};

export function terminalPaletteForScheme(
  scheme: TerminalAppearance,
  foreground?: string | null,
  background?: string | null,
): TerminalPaletteSpec {
  const fallback = TERMINAL_FALLBACK_COLORS[scheme];
  const normalizedForeground =
    typeof foreground === "string" && foreground.trim() !== ""
      ? foreground.trim()
      : fallback.foreground;
  const normalizedBackground =
    typeof background === "string" && background.trim() !== ""
      ? background.trim()
      : fallback.background;
  return {
    foreground: normalizedForeground,
    background: normalizedBackground,
    ansi: [...TERMINAL_ANSI_PALETTES[scheme]],
  };
}
