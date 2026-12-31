// Pure zoom and pan geometry helpers for the interactive Files image preview viewport.

export const IMAGE_VIEWPORT_MIN_ZOOM = 0.25;
export const IMAGE_VIEWPORT_MAX_ZOOM = 5.0;
export const IMAGE_VIEWPORT_DEFAULT_ZOOM = 1;
export const IMAGE_VIEWPORT_ZOOM_STEP = 1.5;

const WHEEL_LINE_PX = 16;
const WHEEL_MAX_ABS_DELTA = 300;
const WHEEL_ZOOM_SENSITIVITY = 0.0025;
const MIN_PINCH_SCALE_FACTOR = 0.1;
const PAN_EPSILON = 0.5;

export interface ImageViewportState {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

export interface ImagePanBoundsInput {
  readonly panX: number;
  readonly panY: number;
  readonly scaledWidth: number;
  readonly scaledHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface ImageZoomAnchorInput {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly cursorX?: number;
  readonly cursorY?: number;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface ImageWheelZoomInput extends ImageZoomAnchorInput {
  readonly deltaY: number;
  readonly deltaMode?: "points" | "lines";
}

export interface ImagePinchZoomInput extends ImageZoomAnchorInput {
  readonly scaleDelta: number;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function clampImageZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return IMAGE_VIEWPORT_DEFAULT_ZOOM;
  return Math.min(IMAGE_VIEWPORT_MAX_ZOOM, Math.max(IMAGE_VIEWPORT_MIN_ZOOM, zoom));
}

export function stepImageZoom(zoom: number, direction: "in" | "out" | "reset"): number {
  if (direction === "reset") return IMAGE_VIEWPORT_DEFAULT_ZOOM;
  const current = clampImageZoom(zoom);
  const next =
    direction === "in"
      ? current * IMAGE_VIEWPORT_ZOOM_STEP
      : current / IMAGE_VIEWPORT_ZOOM_STEP;
  return clampImageZoom(Math.round(next * 100) / 100);
}

export function formatImageZoomPercent(zoom: number): string {
  return `${Math.round(clampImageZoom(zoom) * 100)}%`;
}

function maxPanAxis(scaledSize: number, viewportSize: number): number {
  if (
    !Number.isFinite(scaledSize) ||
    !Number.isFinite(viewportSize) ||
    scaledSize <= 0 ||
    viewportSize <= 0
  ) {
    return 0;
  }
  // Larger than viewport: pan edge-to-edge without losing the image off-screen.
  // Smaller than viewport: allow moving freely inside the canvas bounds.
  return Math.abs(scaledSize - viewportSize) / 2;
}

export function canPanImage(params: {
  readonly scaledWidth: number;
  readonly scaledHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): boolean {
  return (
    maxPanAxis(params.scaledWidth, params.viewportWidth) > PAN_EPSILON ||
    maxPanAxis(params.scaledHeight, params.viewportHeight) > PAN_EPSILON
  );
}

export function clampImagePan(params: ImagePanBoundsInput): {
  readonly panX: number;
  readonly panY: number;
} {
  const maxPanX = maxPanAxis(params.scaledWidth, params.viewportWidth);
  const maxPanY = maxPanAxis(params.scaledHeight, params.viewportHeight);
  const rawX = finiteOrZero(params.panX);
  const rawY = finiteOrZero(params.panY);
  const clampedX = Math.max(-maxPanX, Math.min(maxPanX, rawX));
  const clampedY = Math.max(-maxPanY, Math.min(maxPanY, rawY));
  return {
    panX: Math.abs(clampedX) < 1e-6 ? 0 : clampedX,
    panY: Math.abs(clampedY) < 1e-6 ? 0 : clampedY,
  };
}

export function applyZoomAtPoint(
  params: ImageZoomAnchorInput & { readonly nextZoom: number },
): ImageViewportState {
  const currentZoom = clampImageZoom(params.zoom);
  const targetZoom = clampImageZoom(params.nextZoom);
  const currentPanX = finiteOrZero(params.panX);
  const currentPanY = finiteOrZero(params.panY);

  if (targetZoom === currentZoom) {
    const clamped = clampImagePan({
      panX: currentPanX,
      panY: currentPanY,
      scaledWidth: params.baseWidth * currentZoom,
      scaledHeight: params.baseHeight * currentZoom,
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight,
    });
    return { zoom: currentZoom, ...clamped };
  }

  const ratio = targetZoom / currentZoom;
  let rawPanX = currentPanX * ratio;
  let rawPanY = currentPanY * ratio;

  if (
    params.cursorX !== undefined &&
    params.cursorY !== undefined &&
    Number.isFinite(params.cursorX) &&
    Number.isFinite(params.cursorY) &&
    Number.isFinite(params.viewportWidth) &&
    Number.isFinite(params.viewportHeight) &&
    params.viewportWidth > 0 &&
    params.viewportHeight > 0
  ) {
    const offsetX = params.cursorX - params.viewportWidth / 2;
    const offsetY = params.cursorY - params.viewportHeight / 2;
    rawPanX = offsetX - ratio * (offsetX - currentPanX);
    rawPanY = offsetY - ratio * (offsetY - currentPanY);
  }

  const clamped = clampImagePan({
    panX: rawPanX,
    panY: rawPanY,
    scaledWidth: params.baseWidth * targetZoom,
    scaledHeight: params.baseHeight * targetZoom,
    viewportWidth: params.viewportWidth,
    viewportHeight: params.viewportHeight,
  });

  return { zoom: targetZoom, ...clamped };
}

export function applyWheelZoom(params: ImageWheelZoomInput): ImageViewportState {
  const currentZoom = clampImageZoom(params.zoom);
  const rawDeltaY = finiteOrZero(params.deltaY);
  if (rawDeltaY === 0) {
    const clamped = clampImagePan({
      panX: params.panX,
      panY: params.panY,
      scaledWidth: params.baseWidth * currentZoom,
      scaledHeight: params.baseHeight * currentZoom,
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight,
    });
    return { zoom: currentZoom, ...clamped };
  }

  const unitScale = params.deltaMode === "lines" ? WHEEL_LINE_PX : 1;
  const normalizedDeltaY = Math.max(
    -WHEEL_MAX_ABS_DELTA,
    Math.min(WHEEL_MAX_ABS_DELTA, rawDeltaY * unitScale),
  );
  const factor = Math.exp(-normalizedDeltaY * WHEEL_ZOOM_SENSITIVITY);

  return applyZoomAtPoint({
    ...params,
    zoom: currentZoom,
    nextZoom: currentZoom * factor,
  });
}

export function applyPinchZoom(params: ImagePinchZoomInput): ImageViewportState {
  const currentZoom = clampImageZoom(params.zoom);
  const delta = finiteOrZero(params.scaleDelta);
  if (delta === 0) {
    const clamped = clampImagePan({
      panX: params.panX,
      panY: params.panY,
      scaledWidth: params.baseWidth * currentZoom,
      scaledHeight: params.baseHeight * currentZoom,
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight,
    });
    return { zoom: currentZoom, ...clamped };
  }

  const factor = Math.max(MIN_PINCH_SCALE_FACTOR, 1 + delta);
  return applyZoomAtPoint({
    ...params,
    zoom: currentZoom,
    nextZoom: currentZoom * factor,
  });
}
