import { expect, test } from "nsh/test";

import {
  IMAGE_PREVIEW_MAX_ZOOM,
  IMAGE_PREVIEW_MIN_ZOOM,
  clampPreviewZoom,
  computeFittedImageSize,
  formatPreviewZoomPercent,
  navigatePreviewIndex,
  stepPreviewZoom,
} from "./ImagePreviewDialog";

test("clamps, steps, and formats image preview zoom values safely", () => {
  expect(clampPreviewZoom(0.2)).toBe(IMAGE_PREVIEW_MIN_ZOOM);
  expect(clampPreviewZoom(12)).toBe(IMAGE_PREVIEW_MAX_ZOOM);
  expect(clampPreviewZoom(Number.NaN)).toBe(IMAGE_PREVIEW_MIN_ZOOM);
  expect(clampPreviewZoom(Number.POSITIVE_INFINITY)).toBe(IMAGE_PREVIEW_MIN_ZOOM);

  expect(stepPreviewZoom(1, "in")).toBe(1.5);
  expect(stepPreviewZoom(1.5, "in")).toBe(2.25);
  expect(stepPreviewZoom(6, "in")).toBe(IMAGE_PREVIEW_MAX_ZOOM);
  expect(stepPreviewZoom(2.25, "out")).toBe(1.5);
  expect(stepPreviewZoom(1, "out")).toBe(IMAGE_PREVIEW_MIN_ZOOM);
  expect(stepPreviewZoom(3.5, "reset")).toBe(IMAGE_PREVIEW_MIN_ZOOM);

  expect(formatPreviewZoomPercent(1)).toBe("100%");
  expect(formatPreviewZoomPercent(1.5)).toBe("150%");
  expect(formatPreviewZoomPercent(9)).toBe("800%");
});

test("computes fitted preview dimensions without upscaling raster images", () => {
  // Small raster image stays at natural size.
  expect(
    computeFittedImageSize({ width: 200, height: 100 }, { width: 720, height: 480 }, "image/png"),
  ).toEqual({ width: 200, height: 100 });

  // Large raster image scales down proportionally to fit viewport.
  expect(
    computeFittedImageSize({ width: 1600, height: 800 }, { width: 800, height: 600 }, "image/jpeg"),
  ).toEqual({ width: 800, height: 400 });

  // Vector SVG can scale up to fill viewport.
  expect(
    computeFittedImageSize({ width: 100, height: 50 }, { width: 800, height: 600 }, "image/svg+xml"),
  ).toEqual({ width: 800, height: 400 });

  // Unknown natural size falls back to viewport bounds.
  expect(computeFittedImageSize(null, { width: 720, height: 480 }, "image/png")).toEqual({
    width: 720,
    height: 480,
  });

  // Gallery navigation wraps both ways.
  expect(navigatePreviewIndex(0, 3, -1)).toBe(2);
  expect(navigatePreviewIndex(2, 3, 1)).toBe(0);
  expect(navigatePreviewIndex(0, 0, 1)).toBe(0);
});
