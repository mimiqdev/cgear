import { expect, test } from "nsh/test";
import {
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT,
  PREVIEW_TOOLBAR_STACK_BREAKPOINT,
  PREVIEW_VIEWPORT_MAX_AREA,
  PREVIEW_VIEWPORT_PRESETS,
  isStackedPreviewToolbar,
  isValidPreviewViewportSize,
  lockedPreviewViewportAspectRatio,
  parsePreviewViewportDimension,
  previewViewportSelectedValue,
  previewViewportSettingKey,
  previewViewportTriggerLabel,
  resolvePreviewViewport,
  resolvePreviewViewportDraft,
  resolvePreviewViewportLayout,
  resizePreviewFreeformViewport,
  rotatePreviewViewport,
  showPreviewToolbarDimensionsLabel,
  type PreviewViewportPresetId,
} from "./previewViewport";

test("matches the upstream device preset catalog, order and details", () => {
  expect(PREVIEW_VIEWPORT_PRESETS.map((preset) => preset.id)).toEqual([
    "iphone-se",
    "iphone-xr",
    "iphone-12-pro",
    "iphone-14-pro-max",
    "pixel-7",
    "samsung-galaxy-s8-plus",
    "samsung-galaxy-s20-ultra",
    "ipad-mini",
    "ipad-air",
    "ipad-pro",
    "surface-pro-7",
    "surface-duo",
    "galaxy-z-fold-5",
    "asus-zenbook-fold",
    "samsung-galaxy-a51-71",
    "nest-hub",
    "nest-hub-max",
  ]);
  expect(PREVIEW_VIEWPORT_PRESETS).toContainEqual({
    id: "iphone-12-pro",
    label: "iPhone 12 Pro",
    category: "Phone",
    detail: "390 × 844",
    width: 390,
    height: 844,
  });
  expect(PREVIEW_VIEWPORT_PRESETS).toContainEqual({
    id: "nest-hub",
    label: "Nest Hub",
    category: "Tablet",
    detail: "1024 × 600",
    width: 1024,
    height: 600,
  });
  expect(PREVIEW_VIEWPORT_PRESETS).toHaveLength(17);
});

test("resolves fill, portrait and landscape presets, custom sizes and rotation", () => {
  expect(resolvePreviewViewport({ mode: "fill" })).toEqual(FILL_PREVIEW_VIEWPORT);
  expect(resolvePreviewViewport({ mode: "preset", preset: "iphone-12-pro" })).toEqual({
    _tag: "preset",
    width: 390,
    height: 844,
    presetId: "iphone-12-pro",
  });
  expect(
    resolvePreviewViewport({ mode: "preset", preset: "iphone-12-pro", orientation: "landscape" }),
  ).toEqual({
    _tag: "preset",
    width: 844,
    height: 390,
    presetId: "iphone-12-pro",
  });
  expect(
    resolvePreviewViewport({ mode: "preset", preset: "nest-hub", orientation: "portrait" }),
  ).toEqual({
    _tag: "preset",
    width: 600,
    height: 1024,
    presetId: "nest-hub",
  });
  expect(resolvePreviewViewport({ mode: "freeform", width: 800, height: 600 })).toEqual({
    _tag: "freeform",
    width: 800,
    height: 600,
  });
  expect(() =>
    resolvePreviewViewport({ mode: "preset", preset: "unknown" as PreviewViewportPresetId }),
  ).toThrow("Unknown preview viewport preset");

  const preset = resolvePreviewViewport({ mode: "preset", preset: "iphone-12-pro" });
  if (preset._tag === "fill") throw new Error("expected fixed viewport");
  expect(rotatePreviewViewport(preset)).toEqual({
    _tag: "preset",
    width: 844,
    height: 390,
    presetId: "iphone-12-pro",
  });
  expect(rotatePreviewViewport({ _tag: "freeform", width: 1280, height: 720 })).toEqual({
    _tag: "freeform",
    width: 720,
    height: 1280,
  });
  expect(previewViewportSettingKey(preset)).toBe("preset:390:844:iphone-12-pro");
  expect(previewViewportSettingKey(FILL_PREVIEW_VIEWPORT)).toBe("fill");
  expect(previewViewportSelectedValue(FILL_PREVIEW_VIEWPORT)).toBe("responsive");
  expect(previewViewportSelectedValue({ _tag: "freeform", width: 800, height: 600 })).toBe(
    "custom",
  );
  expect(previewViewportSelectedValue(preset)).toBe("iphone-12-pro");
  expect(previewViewportTriggerLabel(FILL_PREVIEW_VIEWPORT)).toBe("Responsive");
  expect(previewViewportTriggerLabel({ _tag: "freeform", width: 800, height: 600 })).toBe(
    "Custom",
  );
  expect(previewViewportTriggerLabel(preset)).toBe("iPhone 12 Pro");
});

test("validates dimensions, locks aspect ratios and preserves typed input until commit", () => {
  expect(parsePreviewViewportDimension("390")).toBe(390);
  expect(parsePreviewViewportDimension(" 390 ")).toBe(390);
  for (const raw of ["", "12.5", "-1", "1e3", "390px", "abc"]) {
    expect(parsePreviewViewportDimension(raw)).toBe(null);
  }
  expect(isValidPreviewViewportSize(240, 240)).toBe(true);
  expect(isValidPreviewViewportSize(239, 240)).toBe(false);
  expect(isValidPreviewViewportSize(3840, 2160)).toBe(true);
  expect(isValidPreviewViewportSize(3840, 2161)).toBe(false);
  expect(isValidPreviewViewportSize(PREVIEW_VIEWPORT_MAX_AREA, 1)).toBe(false);

  const locked = 16 / 9;
  expect(
    lockedPreviewViewportAspectRatio(locked, {
      _tag: "preset",
      width: 1280,
      height: 720,
      presetId: "nest-hub-max",
    }),
  ).toBe(locked);
  const changedRatio = lockedPreviewViewportAspectRatio(locked, {
    _tag: "freeform",
    width: 1024,
    height: 768,
  });
  expect(changedRatio !== null && Math.abs(changedRatio - 1024 / 768) < 0.000001).toBe(true);
  expect(lockedPreviewViewportAspectRatio(locked, FILL_PREVIEW_VIEWPORT)).toBe(null);

  expect(
    resolvePreviewViewportDraft({
      widthText: "2560",
      heightText: "1440",
      axis: "width",
      aspectRatio: locked,
    }),
  ).toEqual({ valid: true, width: 2560, height: 1440 });
  expect(
    resolvePreviewViewportDraft({
      widthText: "1920",
      heightText: "800",
      axis: "height",
      aspectRatio: locked,
    }),
  ).toEqual({ valid: true, width: 1422, height: 800 });
  expect(
    resolvePreviewViewportDraft({
      widthText: "1280",
      heightText: "720",
      aspectRatio: null,
    }),
  ).toEqual({ valid: true, width: 1280, height: 720 });
  expect(
    resolvePreviewViewportDraft({
      widthText: "239",
      heightText: "720",
      aspectRatio: null,
    }).valid,
  ).toBe(false);
  expect(
    resolvePreviewViewportDraft({
      widthText: "3840",
      heightText: "3840",
      axis: "width",
      aspectRatio: locked,
    }),
  ).toEqual({ valid: true, width: 3840, height: 2160 });
  expect(
    resolvePreviewViewportDraft({
      widthText: "3840",
      heightText: "2161",
      aspectRatio: null,
    }).valid,
  ).toBe(false);

  expect(
    resizePreviewFreeformViewport({ width: 1280, height: 720 }, { x: 120, y: 0 }, "east"),
  ).toEqual({ width: 1400, height: 720 });
  expect(
    resizePreviewFreeformViewport(
      { width: 1920, height: 1080 },
      { x: 0, y: -360 },
      "south",
      locked,
    ),
  ).toEqual({ width: 1280, height: 720 });
  expect(
    resizePreviewFreeformViewport(
      { width: 1920, height: 1080 },
      { x: 0, y: 1200 },
      "south",
      locked,
    ),
  ).toEqual({ width: 3840, height: 2160 });
});

test("fits fixed viewports inside the panel without upscaling and stacks narrow toolbars", () => {
  expect(
    resolvePreviewViewportLayout({ width: 800, height: 600 }, FILL_PREVIEW_VIEWPORT),
  ).toEqual({ fillsPanel: true, width: 800, height: 600, scale: 1 });

  const iphone = resolvePreviewViewport({ mode: "preset", preset: "iphone-12-pro" });
  const narrow = resolvePreviewViewportLayout({ width: 320, height: 600 }, iphone);
  expect(narrow.fillsPanel).toBe(false);
  expect(Math.abs(narrow.height - 600)).toBeLessThan(0.001);
  expect(Math.abs(narrow.width - (390 * 600) / 844)).toBeLessThan(0.001);
  expect(Math.abs(narrow.scale - 600 / 844)).toBeLessThan(0.001);

  const wide = resolvePreviewViewportLayout({ width: 1000, height: 1200 }, iphone);
  expect(wide).toEqual({ fillsPanel: false, width: 390, height: 844, scale: 1 });

  const unmeasured = resolvePreviewViewportLayout({ width: 0, height: 0 }, iphone);
  expect(unmeasured).toEqual({ fillsPanel: false, width: 390, height: 844, scale: 1 });

  expect(isStackedPreviewToolbar(390)).toBe(true);
  expect(isStackedPreviewToolbar(PREVIEW_TOOLBAR_STACK_BREAKPOINT - 1)).toBe(true);
  expect(isStackedPreviewToolbar(PREVIEW_TOOLBAR_STACK_BREAKPOINT)).toBe(false);
  expect(isStackedPreviewToolbar(960)).toBe(false);
  expect(isStackedPreviewToolbar(null)).toBe(true);
  expect(showPreviewToolbarDimensionsLabel(PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT)).toBe(true);
  expect(showPreviewToolbarDimensionsLabel(PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT - 1)).toBe(
    false,
  );
  expect(showPreviewToolbarDimensionsLabel(null)).toBe(false);
});
