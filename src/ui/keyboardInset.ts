export const MIN_VISIBLE_HEIGHT = 160;

export interface KeyboardFrameLike {
  height: number;
  duration?: number;
}

export interface ViewportSizeLike {
  width: number;
  height: number;
}

/**
 * Returns whether an on-screen software keyboard currently covers part of the viewport.
 */
export function isSoftwareKeyboardOpen(
  keyboard: { height: number } | null | undefined,
): boolean {
  return keyboard != null && Number.isFinite(keyboard.height) && keyboard.height > 0;
}

/**
 * Computes the root bottom padding inset (in points) that keeps the workspace and
 * composer above the software keyboard while guaranteeing at least
 * `MIN_VISIBLE_HEIGHT` points remain visible when the viewport height is known.
 */
export function resolveKeyboardBottomInset(
  keyboard: KeyboardFrameLike | null | undefined,
  viewport: ViewportSizeLike | null | undefined,
): number {
  if (!isSoftwareKeyboardOpen(keyboard)) return 0;
  const rounded = Math.round(keyboard!.height);
  if (rounded <= 0) return 0;
  if (viewport != null && Number.isFinite(viewport.height) && viewport.height > 0) {
    const maxInset = Math.max(0, Math.round(viewport.height) - MIN_VISIBLE_HEIGHT);
    return Math.min(rounded, maxInset);
  }
  return rounded;
}
