import { signal, type Theme } from "nsh";

import type { ThemeStyle } from "../runtime";
import { formatTokenCount } from "./tokenUsageFormat";

/**
 * The C-Gear theme: an homage to the Pokémon Black/White handheld's menu (roadmap A11).
 * It borrows the visual language (neon hexagon clusters, LCD readouts, a chamfered frame)
 * and uses only c-gear's own mark and generic shapes, never the console's artwork or logo.
 * Keys mirror nsh.json `theme.cssVars`, because `setTheme` replaces that theme whole.
 */
export const CGEAR_THEME: Theme = {
  cssVars: {
    theme: {
      radius: "0.5625rem",
      "radius-sm": "0.3125rem",
      "radius-md": "0.4375rem",
      "radius-lg": "0.5625rem",
      "radius-xl": "0.8125rem",
      "font-sans": "\"IBM Plex Sans\", \"IBM Plex Sans SC\", \"PingFang SC\", \"Hiragino Sans GB\", \"Noto Sans SC\", -apple-system, BlinkMacSystemFont, sans-serif",
      "font-mono": "\"Maple Mono\", ui-monospace, \"SF Mono\", \"JetBrains Mono\", Menlo, monospace",
    },
    light: {
      background: "#f5f8fa",
      foreground: "#0e1a23",
      card: "#ffffff",
      "card-foreground": "#0e1a23",
      popover: "#ffffff",
      "popover-foreground": "#0e1a23",
      primary: "#0a6f9f",
      "primary-foreground": "#ffffff",
      secondary: "#e7eef3",
      "secondary-foreground": "#0e1a23",
      muted: "#eaf0f4",
      "muted-foreground": "#4e5f6b",
      accent: "#e1ecf3",
      "accent-foreground": "#0e1a23",
      destructive: "#c43a2f",
      border: "#d3e0e8",
      input: "#c9d8e2",
      ring: "#0a6f9f",
      "message-surface": "#e6eef4",
      "message-foreground": "#0e1a23",
      sidebar: "#edf3f7",
      "sidebar-foreground": "#0e1a23",
      "sidebar-primary": "#0a6f9f",
      "sidebar-primary-foreground": "#ffffff",
      "sidebar-accent": "#dce8f0",
      "sidebar-accent-foreground": "#0e1a23",
      "sidebar-border": "#d3e0e8",
      "sidebar-ring": "#0a6f9f",
    },
    dark: {
      background: "#07090c",
      foreground: "#e6edf2",
      card: "#10151b",
      "card-foreground": "#e6edf2",
      popover: "#10151b",
      "popover-foreground": "#e6edf2",
      primary: "#3db8ff",
      "primary-foreground": "#04121b",
      secondary: "#18212a",
      "secondary-foreground": "#e6edf2",
      muted: "#141a21",
      "muted-foreground": "#93a3ae",
      accent: "#16212b",
      "accent-foreground": "#f2f7fa",
      destructive: "#cf3b35",
      border: "rgb(110 190 240 / 16%)",
      input: "rgb(110 190 240 / 22%)",
      ring: "#3db8ff",
      "message-surface": "#141c25",
      "message-foreground": "#e6edf2",
      sidebar: "#05070a",
      "sidebar-foreground": "#e6edf2",
      "sidebar-primary": "#3db8ff",
      "sidebar-primary-foreground": "#04121b",
      "sidebar-accent": "#121b24",
      "sidebar-accent-foreground": "#f2f7fa",
      "sidebar-border": "rgb(110 190 240 / 16%)",
      "sidebar-ring": "#3db8ff",
    },
  },
};

/** The theme `setTheme` should show for a style: `null` restores nsh.json's Clean theme. */
export function themeForStyle(style: ThemeStyle): Theme | null {
  return style === "cgear" ? CGEAR_THEME : null;
}

const _activeThemeStyle = signal<ThemeStyle>("clean");

/** Reactive active theme style mirrored from the app shell for shared UI primitives. */
export function activeThemeStyle(): ThemeStyle {
  return _activeThemeStyle();
}

/** Updates the reactive active theme style mirrored by shared UI primitives. */
export function setActiveThemeStyle(style: ThemeStyle): void {
  if (_activeThemeStyle() !== style) _activeThemeStyle.set(style);
}

/** Colors of the frame, the LCD rows and the neon clusters, which no theme token covers. */
export interface CGearChromePalette {
  readonly bezel: string;
  readonly edgeLight: string;
  readonly edgeBlue: string;
  /** The top and bottom rows stay dark in both modes, like the device's screen bands. */
  readonly chrome: string;
  readonly chromeForeground: string;
  readonly chromeMuted: string;
  readonly chromeLine: string;
  readonly lcd: string;
  readonly red: string;
  readonly blue: string;
  readonly amber: string;
  readonly green: string;
  readonly callout: string;
}

export const CGEAR_CHROME: Readonly<Record<"light" | "dark", CGearChromePalette>> = {
  dark: {
    bezel: "#15314b",
    edgeLight: "#eaf6ff",
    edgeBlue: "#39b6f0",
    chrome: "#020304",
    chromeForeground: "#e6edf2",
    chromeMuted: "#9fb0bb",
    chromeLine: "rgb(61 184 255 / 30%)",
    lcd: "#42e88f",
    red: "#ff4d5e",
    blue: "#3db8ff",
    amber: "#ff9b2f",
    green: "#42e88f",
    callout: "#f2f7fa",
  },
  light: {
    bezel: "#d9e3eb",
    edgeLight: "#ffffff",
    edgeBlue: "#2aa7d9",
    chrome: "#0a1016",
    chromeForeground: "#e6edf2",
    chromeMuted: "#9fb0bb",
    chromeLine: "rgb(61 184 255 / 30%)",
    lcd: "#42e88f",
    red: "#e5484d",
    blue: "#1597d6",
    amber: "#e08a1e",
    green: "#14a366",
    callout: "#0e1a23",
  },
};

/** A flat-topped hexagon as a `clipPath`, for status marks under the C-Gear theme. */
export const HEXAGON_CLIP_PATH = "polygon(25% 6.7%, 75% 6.7%, 100% 50%, 75% 93.3%, 25% 93.3%, 0 50%)";

/**
 * High-contrast monochrome primary action for C-Gear controls (Send, Save, Approve):
 * crisp dark-on-light and light-on-dark ink without clashing sky-blue fills.
 */
export const CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS =
  "border border-transparent bg-foreground text-background shadow-none hover:bg-foreground/90 active:opacity-85 disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100";

/** Drop shadows that follow a chamfered `clipPath` silhouette on floating C-Gear surfaces. */
export const CGEAR_POPOVER_DROP_SHADOW = "drop-shadow(0 8px 20px rgb(0 0 0 / 26%))";
export const CGEAR_DIALOG_DROP_SHADOW = "drop-shadow(0 14px 32px rgb(0 0 0 / 34%))";

/**
 * Diagonal 45-degree chamfer `clipPath` (top-left + bottom-right cut, crisp 90-degree
 * top-right and bottom-left corners) matching C-Gear's open-notch chrome language.
 */
export function chamferClipPath(insetPx: number): string {
  const inset = round1(Math.max(0, insetPx));
  const c = `${inset}px`;
  const far = `calc(100% - ${c})`;
  return `polygon(${c} 0, 100% 0, 100% ${far}, ${far} 100%, 0 100%, 0 ${c})`;
}

/**
 * Outer/inner style pair for a C-Gear open-notch chamfered frame.
 * Applies the straight `borderPx` border directly on `outer` (with no `padding` wrapper
 * or shrunken inner clip), so the top-left and bottom-right 45-degree `clipPath` cuts
 * slice the border open into two crisp L-brackets with no closed diagonal strokes.
 * Under Clean, returns empty style objects so Clean's rounded surfaces stay untouched.
 */
export function cgearChamferFrameStyles(
  style: ThemeStyle,
  insetPx: number,
  borderPx = 1,
): {
  readonly outer: { borderWidth?: number; borderRadius?: number; clipPath?: string };
  readonly inner: { borderRadius?: number };
} {
  if (style !== "cgear") return { outer: {}, inner: {} };
  return {
    outer: { borderWidth: borderPx, borderRadius: 0, clipPath: chamferClipPath(insetPx) },
    inner: { borderRadius: 0 },
  };
}

/** Single-layer C-Gear chamfer style for solid-fill buttons/keycaps. Under Clean, returns `{}`. */
export function cgearChamferStyle(
  style: ThemeStyle,
  insetPx: number,
): { borderRadius?: number; clipPath?: string } {
  if (style !== "cgear") return {};
  return { borderRadius: 0, clipPath: chamferClipPath(insetPx) };
}

/** Turns a round status dot into a hexagon `height` points tall under C-Gear; Clean keeps the dot. */
export function statusMarkStyle(
  style: ThemeStyle,
  height = 9,
): { width?: number; height?: number; borderRadius?: number; clipPath?: string } {
  return style === "cgear"
    ? { width: Math.round(height * 1.15), height, borderRadius: 0, clipPath: HEXAGON_CLIP_PATH }
    : {};
}

/** The six corners of a flat-topped hexagon centered at (cx, cy) with circumradius r, as SVG points. */
export function hexagonPoints(cx: number, cy: number, r: number): string {
  const h = (r * Math.sqrt(3)) / 2;
  const corners: Array<[number, number]> = [
    [cx + r, cy],
    [cx + r / 2, cy + h],
    [cx - r / 2, cy + h],
    [cx - r, cy],
    [cx - r / 2, cy - h],
    [cx + r / 2, cy - h],
  ];
  return corners.map(([x, y]) => `${round1(x)},${round1(y)}`).join(" ");
}

/** The center of axial cell (q, r) in a flat-topped hexagon grid of circumradius `size`, with `gap` spacing. */
export function hexagonCellCenter(
  originX: number,
  originY: number,
  size: number,
  q: number,
  r: number,
  gap = 1.14,
): [number, number] {
  return [
    originX + size * 1.5 * q * gap,
    originY + size * Math.sqrt(3) * (r + q / 2) * gap,
  ];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export type CGearStatusKind = "running" | "needs" | "failed" | "done" | "idle";

export interface CGearThreadCounts {
  readonly running: number;
  readonly needs: number;
  readonly failed: number;
  readonly idle: number;
  readonly total: number;
}

/** Counts active (unarchived, unsettled) threads by status. `needs` is waiting approval. */
export function countThreadStatuses(
  threads: ReadonlyArray<{
    status: string;
    archivedAt?: string | null;
    settledOverride?: "settled" | "active" | null;
  }>,
): CGearThreadCounts {
  let running = 0;
  let needs = 0;
  let failed = 0;
  let idle = 0;
  let total = 0;
  for (const thread of threads) {
    if (thread.archivedAt) continue;
    if (thread.settledOverride === "settled") continue;
    total += 1;
    if (thread.status === "running") running += 1;
    else if (thread.status === "waiting_approval") needs += 1;
    else if (thread.status === "error" || thread.status === "interrupted") failed += 1;
    else idle += 1;
  }
  return { running, needs, failed, idle, total };
}

/** Concise hover breakdown for the bottom-row active thread pie chart. */
export function formatThreadCountsTooltip(counts: CGearThreadCounts): string {
  return `${counts.running} running · ${counts.needs} waiting · ${counts.failed} failed · ${counts.idle} idle`;
}

/** Meter color for context window usage: red at >= 90%, amber at >= 75%, LCD green otherwise. */
export function contextMeterColor(
  palette: CGearChromePalette,
  usedPercent: number | null,
): string {
  if (usedPercent === null) return palette.lcd;
  if (usedPercent >= 90) return palette.red;
  if (usedPercent >= 75) return palette.amber;
  return palette.lcd;
}

/** Hover tooltip text for the bottom-row context window usage meter. */
export function formatContextMeterTooltip(
  usedTokens: number | null,
  maxTokens: number | null,
  usedPercent: number | null,
): string {
  if (usedTokens === null) return "No active context usage";
  if (maxTokens !== null && usedPercent !== null) {
    return `${formatTokenCount(usedTokens)} / ${formatTokenCount(maxTokens)} tokens (${usedPercent}%)`;
  }
  return `${formatTokenCount(usedTokens)} tokens used (context window unknown)`;
}

/** How many of `segments` meter cells light up for `value` of `total`; any nonzero value lights one. */
export function litSegments(value: number, total: number, segments: number): number {
  if (total <= 0 || value <= 0) return 0;
  return Math.min(segments, Math.max(1, Math.round((value / total) * segments)));
}

/** Formats the LCD clock as `4:13` with its `PM` suffix kept separate for the smaller type. */
export function formatLcdClock(date: Date): { time: string; meridiem: "AM" | "PM" } {
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const twelve = hours % 12 === 0 ? 12 : hours % 12;
  return {
    time: `${twelve}:${minutes.toString().padStart(2, "0")}`,
    meridiem: hours < 12 ? "AM" : "PM",
  };
}

/** `#rrggbb` with an alpha in 0..1, as `rgb()` so NSH reads it in every appearance. */
export function withAlpha(hex: string, alpha: number): string {
  if (!hex.startsWith("#") || hex.length !== 7) return hex;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgb(${r} ${g} ${b} / ${Math.round(alpha * 100)}%)`;
}
