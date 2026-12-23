// Upstream reference: /tmp/t3code @ 739704f1
// - packages/contracts/src/settings.ts:212-218,564-566 (TerminalFontSize 8..20, default 12)
// - apps/web/src/components/settings/TypographySettings.tsx:185-223,544-558 (reset to default)
// - apps/web/src/clientPersistenceStorage.ts:5-30 (device-local client preference)
// - apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:159-183,804-810
// - apps/mobile/src/features/terminal/terminalPreferences.ts:1-13 (step/clamp/default 10.5)
// C-Gear keeps its existing effective 13pt baseline (T3's non-advanced default resolves
// terminal size through the 13pt code default) and adopts T3's integer terminal bounds.

import type { TerminalStorageLike } from "./terminalPanes";

export const TERMINAL_FONT_SIZE_STORAGE_KEY = "cgear.ui.terminalFontSize";
export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const TERMINAL_FONT_SIZE_STEP = 1;
export const DEFAULT_TERMINAL_LINE_HEIGHT = 18;

export function normalizeTerminalFontSize(value: unknown): number {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_TERMINAL_FONT_SIZE;
  const snapped =
    Math.round(numeric / TERMINAL_FONT_SIZE_STEP) * TERMINAL_FONT_SIZE_STEP;
  return Math.min(
    MAX_TERMINAL_FONT_SIZE,
    Math.max(MIN_TERMINAL_FONT_SIZE, snapped),
  );
}

export function stepTerminalFontSize(
  current: number,
  direction: -1 | 1,
): number {
  const normalized = normalizeTerminalFontSize(current);
  return normalizeTerminalFontSize(
    normalized + direction * TERMINAL_FONT_SIZE_STEP,
  );
}

export function terminalLineHeightForFontSize(size: number): number {
  const normalized = normalizeTerminalFontSize(size);
  return Math.max(
    1,
    Math.round(
      (normalized * DEFAULT_TERMINAL_LINE_HEIGHT) /
        DEFAULT_TERMINAL_FONT_SIZE,
    ),
  );
}

export function readTerminalFontSize(
  storage: TerminalStorageLike | undefined,
): number {
  if (storage === undefined) return DEFAULT_TERMINAL_FONT_SIZE;
  try {
    const raw = storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return DEFAULT_TERMINAL_FONT_SIZE;
    return normalizeTerminalFontSize(raw);
  } catch {
    return DEFAULT_TERMINAL_FONT_SIZE;
  }
}

export function writeTerminalFontSize(
  storage: TerminalStorageLike | undefined,
  size: unknown,
): number {
  const normalized = normalizeTerminalFontSize(size);
  if (storage === undefined) return normalized;
  try {
    storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, String(normalized));
  } catch {
    // Local preference failures stay in memory for this session.
  }
  return normalized;
}
