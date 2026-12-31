import { expect, test } from "nsh/test";

import {
  applyPinchZoom,
  applyWheelZoom,
  applyZoomAtPoint,
  canPanImage,
  clampImagePan,
  clampImageZoom,
  formatImageZoomPercent,
  IMAGE_VIEWPORT_DEFAULT_ZOOM,
  IMAGE_VIEWPORT_MAX_ZOOM,
  IMAGE_VIEWPORT_MIN_ZOOM,
  stepImageZoom,
} from "./imageViewportMath";

const VIEWPORT = {
  baseWidth: 600,
  baseHeight: 400,
  viewportWidth: 600,
  viewportHeight: 400,
};

test("clampImageZoom, stepImageZoom, and formatImageZoomPercent cover 25%-500% range", () => {
  expect(clampImageZoom(Number.NaN)).toBe(IMAGE_VIEWPORT_DEFAULT_ZOOM);
  expect(clampImageZoom(0.05)).toBe(IMAGE_VIEWPORT_MIN_ZOOM);
  expect(clampImageZoom(12)).toBe(IMAGE_VIEWPORT_MAX_ZOOM);
  expect(clampImageZoom(2.25)).toBe(2.25);

  expect(stepImageZoom(1, "in")).toBe(1.5);
  expect(stepImageZoom(1.5, "in")).toBe(2.25);
  expect(stepImageZoom(4.5, "in")).toBe(IMAGE_VIEWPORT_MAX_ZOOM);

  expect(stepImageZoom(1, "out")).toBe(0.67);
  expect(stepImageZoom(0.67, "out")).toBe(0.45);
  expect(stepImageZoom(0.3, "out")).toBe(IMAGE_VIEWPORT_MIN_ZOOM);

  expect(stepImageZoom(3.2, "reset")).toBe(IMAGE_VIEWPORT_DEFAULT_ZOOM);
  expect(formatImageZoomPercent(0.25)).toBe("25%");
  expect(formatImageZoomPercent(1)).toBe("100%");
  expect(formatImageZoomPercent(5)).toBe("500%");
});

test("applyWheelZoom zooms smoothly in and out, respects deltaMode, and clamps extremes", () => {
  const zoomedIn = applyWheelZoom({
    ...VIEWPORT,
    zoom: 1,
    panX: 0,
    panY: 0,
    deltaY: -100,
    deltaMode: "points",
  });
  expect(zoomedIn.zoom).toBeGreaterThan(1.2);
  expect(zoomedIn.zoom).toBeLessThan(1.35);

  const zoomedBack = applyWheelZoom({
    ...VIEWPORT,
    ...zoomedIn,
    deltaY: 100,
    deltaMode: "points",
  });
  expect(Math.abs(zoomedBack.zoom - 1)).toBeLessThan(1e-6);

  const lineZoom = applyWheelZoom({
    ...VIEWPORT,
    zoom: 1,
    panX: 0,
    panY: 0,
    deltaY: -3,
    deltaMode: "lines",
  });
  const pointEquivalent = applyWheelZoom({
    ...VIEWPORT,
    zoom: 1,
    panX: 0,
    panY: 0,
    deltaY: -48,
    deltaMode: "points",
  });
  expect(lineZoom.zoom).toBeCloseTo(pointEquivalent.zoom, 6);

  const hugeIn = applyWheelZoom({
    ...VIEWPORT,
    zoom: 1,
    panX: 0,
    panY: 0,
    deltaY: -10000,
  });
  expect(hugeIn.zoom).toBeLessThan(2.5);

  const cappedMax = applyWheelZoom({
    ...VIEWPORT,
    zoom: 4.8,
    panX: 0,
    panY: 0,
    deltaY: -500,
  });
  expect(cappedMax.zoom).toBe(IMAGE_VIEWPORT_MAX_ZOOM);

  const cappedMin = applyWheelZoom({
    ...VIEWPORT,
    zoom: 0.28,
    panX: 0,
    panY: 0,
    deltaY: 500,
  });
  expect(cappedMin.zoom).toBe(IMAGE_VIEWPORT_MIN_ZOOM);

  const unchanged = applyWheelZoom({
    ...VIEWPORT,
    zoom: 1.5,
    panX: 25,
    panY: -10,
    deltaY: 0,
  });
  expect(unchanged).toEqual({ zoom: 1.5, panX: 25, panY: -10 });
});

test("cursor-anchored zoom keeps the hovered point stationary and never drifts at bounds", () => {
  // Cursor at (450, 100): offset = (+150, -100) from center (300, 200).
  const anchored = applyZoomAtPoint({
    ...VIEWPORT,
    zoom: 1,
    nextZoom: 2,
    panX: 0,
    panY: 0,
    cursorX: 450,
    cursorY: 100,
  });
  expect(anchored.zoom).toBe(2);
  expect(anchored.panX).toBeCloseTo(-150, 6);
  expect(anchored.panY).toBeCloseTo(100, 6);

  const clampedAtMax = applyZoomAtPoint({
    ...VIEWPORT,
    zoom: IMAGE_VIEWPORT_MAX_ZOOM,
    nextZoom: 9,
    panX: 120,
    panY: -80,
    cursorX: 550,
    cursorY: 350,
  });
  expect(clampedAtMax).toEqual({ zoom: IMAGE_VIEWPORT_MAX_ZOOM, panX: 120, panY: -80 });
});

test("applyPinchZoom scales multiplicatively with cursor anchoring and guards invalid deltas", () => {
  const pinchedIn = applyPinchZoom({
    ...VIEWPORT,
    zoom: 1,
    panX: 0,
    panY: 0,
    scaleDelta: 0.25,
    cursorX: 400,
    cursorY: 200,
  });
  expect(pinchedIn.zoom).toBeCloseTo(1.25, 6);
  expect(pinchedIn.panX).toBeCloseTo(-25, 6);
  expect(pinchedIn.panY).toBe(0);

  const pinchedOut = applyPinchZoom({
    ...VIEWPORT,
    ...pinchedIn,
    scaleDelta: -0.2,
    cursorX: 300,
    cursorY: 200,
  });
  expect(pinchedOut.zoom).toBeCloseTo(1, 6);
  expect(pinchedOut.panX).toBe(0);
  expect(pinchedOut.panY).toBe(0);

  const guarded = applyPinchZoom({
    ...VIEWPORT,
    zoom: 2,
    panX: 40,
    panY: -20,
    scaleDelta: -5,
  });
  expect(guarded.zoom).toBe(IMAGE_VIEWPORT_MIN_ZOOM);

  const noop = applyPinchZoom({
    ...VIEWPORT,
    zoom: 2,
    panX: 40,
    panY: -20,
    scaleDelta: 0,
  });
  expect(noop).toEqual({ zoom: 2, panX: 40, panY: -20 });
});

test("clampImagePan and canPanImage keep images within canvas bounds", () => {
  // Exact fit: no panning room.
  expect(
    canPanImage({ scaledWidth: 600, scaledHeight: 400, viewportWidth: 600, viewportHeight: 400 }),
  ).toBe(false);
  expect(
    clampImagePan({
      panX: 120,
      panY: -80,
      scaledWidth: 600,
      scaledHeight: 400,
      viewportWidth: 600,
      viewportHeight: 400,
    }),
  ).toEqual({ panX: 0, panY: 0 });

  // Zoomed in (2x): image is 1200x800 in 600x400 -> maxPan is (300, 200).
  expect(
    canPanImage({ scaledWidth: 1200, scaledHeight: 800, viewportWidth: 600, viewportHeight: 400 }),
  ).toBe(true);
  expect(
    clampImagePan({
      panX: 450,
      panY: -260,
      scaledWidth: 1200,
      scaledHeight: 800,
      viewportWidth: 600,
      viewportHeight: 400,
    }),
  ).toEqual({ panX: 300, panY: -200 });

  // Zoomed out (0.5x): image is 300x200 in 600x400 -> draggable inside canvas up to (150, 100).
  expect(
    canPanImage({ scaledWidth: 300, scaledHeight: 200, viewportWidth: 600, viewportHeight: 400 }),
  ).toBe(true);
  expect(
    clampImagePan({
      panX: 250,
      panY: -180,
      scaledWidth: 300,
      scaledHeight: 200,
      viewportWidth: 600,
      viewportHeight: 400,
    }),
  ).toEqual({ panX: 150, panY: -100 });
});
