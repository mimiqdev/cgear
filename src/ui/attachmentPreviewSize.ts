import type { Size } from "nsh";

export const PREVIEW_RESIZE_MIN_WIDTH = 640;

export function previewDialogSize(viewport: Size, custom: Size | null, maximized: boolean): Size {
  const maxWidth = Math.round(viewport.width * 0.96);
  const maxHeight = Math.round(viewport.height * 0.94);
  if (maximized) return { width: maxWidth, height: maxHeight };

  const width = custom?.width ?? viewport.width * 0.86;
  const height = custom?.height ?? viewport.height * 0.86;
  return {
    width: viewport.width < PREVIEW_RESIZE_MIN_WIDTH
      ? Math.round(viewport.width * 0.94)
      : Math.min(maxWidth, Math.max(520, Math.round(width))),
    height: Math.min(maxHeight, Math.max(320, Math.round(height))),
  };
}

export function resizePreviewDialog(viewport: Size, start: Size, dx: number, dy: number): Size {
  // Both edges move equally when the dialog stays centered.
  const requested = { width: start.width + 2 * dx, height: start.height + 2 * dy };
  return previewDialogSize(viewport, requested, false);
}
