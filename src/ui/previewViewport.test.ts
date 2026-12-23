import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { removeEnvironment } from "../runtime/storage";
import {
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT,
  PREVIEW_TOOLBAR_STACK_BREAKPOINT,
  PREVIEW_VIEWPORT_MAX_AREA,
  PREVIEW_VIEWPORT_PRESETS,
  forgetPreviewViewportEnvironment,
  isStackedPreviewToolbar,
  isValidPreviewViewportSize,
  loadPreviewViewportPreference,
  lockedPreviewViewportAspectRatio,
  parsePreviewViewportDimension,
  parsePreviewViewportPreference,
  previewViewportPreferenceEnvironmentPrefix,
  previewViewportPreferenceStorageKey,
  previewViewportSelectedValue,
  previewViewportSettingKey,
  previewViewportTriggerLabel,
  resolvePreviewViewport,
  resolvePreviewViewportDraft,
  resolvePreviewViewportLayout,
  resolvePreviewViewportResizeArea,
  resizePreviewFreeformViewport,
  resizePreviewViewportByKey,
  resizePreviewViewportFromRail,
  rotatePreviewViewport,
  savePreviewViewportPreference,
  serializePreviewViewportPreference,
  showPreviewToolbarDimensionsLabel,
  type PreviewViewportPresetId,
  type PreviewViewportPreference,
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
  expect(
    resizePreviewFreeformViewport({ width: 1280, height: 720 }, { x: 120, y: 0 }, "east", undefined, 2),
  ).toEqual({ width: 1340, height: 720 });
});

test("resizes from every rail direction with centered boundaries, zoom coordinates and validation", () => {
  const available = { width: 1120, height: 818 };
  expect(
    resizePreviewViewportFromRail(
      { width: 1120, height: 818 },
      { x: -100, y: -50 },
      available,
      1,
      "southeast",
    ),
  ).toEqual({ width: 920, height: 718 });
  expect(
    resizePreviewViewportFromRail(
      { width: 800, height: 600 },
      { x: 300, y: 0 },
      { width: 1200, height: 800 },
      1,
      "east",
    ),
  ).toEqual({ width: 1300, height: 600 });
  expect(
    resizePreviewViewportFromRail(
      { width: 560, height: 409 },
      { x: -100, y: 0 },
      available,
      2,
      "east",
    ),
  ).toEqual({ width: 460, height: 409 });

  const scaledStart = { width: 1920, height: 1080 };
  const scaledAvailable = { width: 1000, height: 700 };
  const zoom = 0.5;
  expect(
    resizePreviewViewportFromRail(
      scaledStart,
      { x: 10, y: 0 },
      scaledAvailable,
      zoom,
      "east",
    ),
  ).toEqual({ width: 1960, height: 1080 });
  expect(
    resizePreviewViewportFromRail(
      scaledStart,
      { x: -10, y: 0 },
      scaledAvailable,
      zoom,
      "west",
    ),
  ).toEqual({ width: 1960, height: 1080 });
  expect(
    resizePreviewViewportFromRail(
      scaledStart,
      { x: 0, y: 10 },
      scaledAvailable,
      zoom,
      "south",
    ),
  ).toEqual({ width: 1920, height: 1120 });
  expect(
    resizePreviewViewportFromRail(
      scaledStart,
      { x: 0, y: -10 },
      scaledAvailable,
      zoom,
      "north",
    ),
  ).toEqual({ width: 1920, height: 1120 });
  for (const direction of [
    "northeast",
    "southeast",
    "southwest",
    "northwest",
  ] as const) {
    expect(
      resizePreviewViewportFromRail(
        scaledStart,
        {
          x: direction.includes("east") ? 10 : -10,
          y: direction.includes("south") ? 10 : -10,
        },
        scaledAvailable,
        zoom,
        direction,
      ),
    ).toEqual({ width: 1960, height: 1120 });
  }

  expect(
    resizePreviewViewportFromRail(
      { width: 800, height: 400 },
      { x: 100, y: 0 },
      { width: 2000, height: 1000 },
      1,
      "east",
      2,
    ),
  ).toEqual({ width: 1000, height: 500 });
  expect(
    resizePreviewViewportFromRail(
      { width: 240, height: 240 },
      { x: -500, y: -500 },
      { width: 800, height: 800 },
      1,
      "east",
    ),
  ).toEqual({ width: 240, height: 240 });
  expect(
    resizePreviewViewportFromRail(
      { width: 3840, height: 2160 },
      { x: 500, y: 0 },
      { width: 4000, height: 2200 },
      1,
      "east",
    ),
  ).toEqual({ width: 3840, height: 2160 });
});

test("resizes viewports with keyboard arrows, shift steps, aspect lock and zoom", () => {
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "east", "ArrowRight")).toEqual({
    width: 810,
    height: 600,
  });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 600 }, "east", "ArrowRight", true),
  ).toEqual({ width: 850, height: 600 });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "east", "ArrowLeft")).toEqual({
    width: 790,
    height: 600,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "west", "ArrowLeft")).toEqual({
    width: 810,
    height: 600,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "west", "ArrowRight")).toEqual({
    width: 790,
    height: 600,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "north", "ArrowUp")).toEqual({
    width: 800,
    height: 610,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "north", "ArrowDown")).toEqual({
    width: 800,
    height: 590,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "south", "ArrowDown")).toEqual({
    width: 800,
    height: 610,
  });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "south", "ArrowUp")).toEqual({
    width: 800,
    height: 590,
  });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 600 }, "southeast", "ArrowRight"),
  ).toEqual({ width: 810, height: 600 });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 600 }, "southeast", "ArrowUp"),
  ).toEqual({ width: 800, height: 590 });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 600 }, "northwest", "ArrowLeft"),
  ).toEqual({ width: 810, height: 600 });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 600 }, "northwest", "ArrowUp"),
  ).toEqual({ width: 800, height: 610 });
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "east", "ArrowUp")).toBeNull();
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "south", "ArrowLeft")).toBeNull();
  expect(resizePreviewViewportByKey({ width: 800, height: 600 }, "east", "Enter")).toBeNull();
  expect(
    resizePreviewViewportByKey({ width: 800, height: 400 }, "east", "ArrowRight", false, 2),
  ).toEqual({ width: 810, height: 405 });
  expect(
    resizePreviewViewportByKey({ width: 800, height: 400 }, "north", "ArrowUp", true, 2),
  ).toEqual({ width: 900, height: 450 });
  expect(
    resizePreviewViewportByKey(
      { width: 800, height: 600 },
      "east",
      "ArrowRight",
      false,
      undefined,
      2,
    ),
  ).toEqual({ width: 810, height: 600 });
});

test("fits fixed viewports inside the panel without upscaling, reserving rails and stacking narrow toolbars", () => {
  expect(
    resolvePreviewViewportLayout({ width: 800, height: 600 }, FILL_PREVIEW_VIEWPORT),
  ).toEqual({ fillsPanel: true, width: 800, height: 600, scale: 1 });
  expect(resolvePreviewViewportResizeArea({ width: 320, height: 600 })).toEqual({
    width: 300,
    height: 580,
  });
  expect(resolvePreviewViewportResizeArea({ width: 0, height: 0 })).toEqual({
    width: 1,
    height: 1,
  });

  const iphone = resolvePreviewViewport({ mode: "preset", preset: "iphone-12-pro" });
  const narrow = resolvePreviewViewportLayout({ width: 320, height: 600 }, iphone);
  expect(narrow.fillsPanel).toBe(false);
  expect(Math.abs(narrow.height - 580)).toBeLessThan(0.001);
  expect(Math.abs(narrow.width - (390 * 580) / 844)).toBeLessThan(0.001);
  expect(Math.abs(narrow.scale - 580 / 844)).toBeLessThan(0.001);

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


test("parses and serializes scoped preview viewport preferences with strict validation", () => {
  const rotatedPreset: PreviewViewportPreference = {
    viewport: {
      _tag: "preset",
      width: 844,
      height: 390,
      presetId: "iphone-12-pro",
    },
    aspectRatio: 844 / 390,
  };
  const serialized = serializePreviewViewportPreference(rotatedPreset);
  expect(serialized).not.toBeNull();
  expect(JSON.parse(serialized!)).toEqual({
    version: 1,
    viewport: rotatedPreset.viewport,
    aspectRatio: rotatedPreset.aspectRatio,
  });
  expect(parsePreviewViewportPreference(serialized)).toEqual(rotatedPreset);

  const freeform: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 1280, height: 720 },
    aspectRatio: null,
  };
  expect(parsePreviewViewportPreference(serializePreviewViewportPreference(freeform))).toEqual(
    freeform,
  );
  expect(
    serializePreviewViewportPreference({
      viewport: FILL_PREVIEW_VIEWPORT,
      aspectRatio: null,
    }),
  ).toBeNull();
  expect(
    serializePreviewViewportPreference({
      viewport: FILL_PREVIEW_VIEWPORT,
      aspectRatio: 2,
    }),
  ).toBeNull();

  const key = previewViewportPreferenceStorageKey("env:a", "thread.1");
  expect(key).not.toBe(previewViewportPreferenceStorageKey("env:b", "thread.1"));
  expect(key).not.toBe(previewViewportPreferenceStorageKey("env:a", "thread.2"));
  expect(key.startsWith(previewViewportPreferenceEnvironmentPrefix("env:a"))).toBe(true);
  expect(key.startsWith(previewViewportPreferenceEnvironmentPrefix("env:ab"))).toBe(false);

  for (const raw of [
    null,
    "",
    "{bad json",
    JSON.stringify({ version: 2, viewport: FILL_PREVIEW_VIEWPORT, aspectRatio: null }),
    JSON.stringify({ version: 1, viewport: "fill", aspectRatio: null }),
    JSON.stringify({ version: 1, viewport: { _tag: "fill" } }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "freeform", width: 239, height: 720 },
      aspectRatio: null,
    }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "freeform", width: 3840, height: 3840 },
      aspectRatio: null,
    }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "preset", width: 800, height: 600, presetId: "iphone-12-pro" },
      aspectRatio: null,
    }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "preset", width: 390, height: 844, presetId: "unknown" },
      aspectRatio: null,
    }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "freeform", width: 800, height: 600 },
      aspectRatio: 0,
    }),
    JSON.stringify({
      version: 1,
      viewport: { _tag: "freeform", width: 800, height: 600 },
      aspectRatio: "wide",
    }),
    '{"version":1,"viewport":{"_tag":"freeform","width":800,"height":600},"aspectRatio":1e999}',
  ]) {
    expect(parsePreviewViewportPreference(raw)).toBeNull();
  }
  expect(
    parsePreviewViewportPreference(
      JSON.stringify({ version: 1, viewport: FILL_PREVIEW_VIEWPORT, aspectRatio: 2 }),
    ),
  ).toEqual({ viewport: FILL_PREVIEW_VIEWPORT, aspectRatio: null });
  expect(
    serializePreviewViewportPreference({
      viewport: { _tag: "freeform", width: 100, height: 100 },
      aspectRatio: null,
    }),
  ).toBeNull();
});

test("persists viewport preferences per environment and thread and forgets an environment", async () => {
  const envA = "env-pref-a";
  const envB = "env-pref-b";
  const prefA1: PreviewViewportPreference = {
    viewport: {
      _tag: "preset",
      width: 844,
      height: 390,
      presetId: "iphone-12-pro",
    },
    aspectRatio: 844 / 390,
  };
  const prefA2: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 1024, height: 768 },
    aspectRatio: null,
  };
  const prefB1: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 1440, height: 900 },
    aspectRatio: 1440 / 900,
  };
  await Storage.clear();
  try {
    await savePreviewViewportPreference(envA, "t-1", prefA1);
    await savePreviewViewportPreference(envA, "t-2", prefA2);
    await savePreviewViewportPreference(envB, "t-1", prefB1);
    expect(await loadPreviewViewportPreference(envA, "t-1")).toEqual(prefA1);
    expect(await loadPreviewViewportPreference(envA, "t-2")).toEqual(prefA2);
    expect(await loadPreviewViewportPreference(envB, "t-1")).toEqual(prefB1);
    expect(await loadPreviewViewportPreference(envA, "t-3")).toBeNull();

    await removeEnvironment(envA);
    expect(await loadPreviewViewportPreference(envA, "t-1")).toBeNull();
    expect(await loadPreviewViewportPreference(envA, "t-2")).toBeNull();
    expect(
      await Storage.getItem(previewViewportPreferenceStorageKey(envA, "t-1")),
    ).toBeNull();
    expect(
      await Storage.getItem(previewViewportPreferenceStorageKey(envA, "t-2")),
    ).toBeNull();
    expect(await loadPreviewViewportPreference(envB, "t-1")).toEqual(prefB1);
    expect(
      await Storage.getItem(previewViewportPreferenceStorageKey(envB, "t-1")),
    ).not.toBeNull();

    await savePreviewViewportPreference(envB, "t-1", {
      viewport: FILL_PREVIEW_VIEWPORT,
      aspectRatio: null,
    });
    expect(
      await Storage.getItem(previewViewportPreferenceStorageKey(envB, "t-1")),
    ).toBeNull();
    await forgetPreviewViewportEnvironment(envB);
  } finally {
    await Storage.clear();
  }
});

test("degrades safely when preference storage is unavailable", async () => {
  const originalGetItem = Storage.getItem;
  const originalSetItem = Storage.setItem;
  const originalRemoveItem = Storage.removeItem;
  const originalKeys = Storage.keys;
  const preference: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 800, height: 600 },
    aspectRatio: null,
  };
  Storage.getItem = async () => {
    throw new Error("storage read blocked");
  };
  Storage.setItem = async () => {
    throw new Error("storage full");
  };
  Storage.removeItem = async () => {
    throw new Error("storage remove blocked");
  };
  Storage.keys = async () => {
    throw new Error("storage keys blocked");
  };
  try {
    expect(await loadPreviewViewportPreference("env-fail", "t-1")).toBeNull();
    await savePreviewViewportPreference("env-fail", "t-1", preference);
    await savePreviewViewportPreference("env-fail", "t-1", {
      viewport: FILL_PREVIEW_VIEWPORT,
      aspectRatio: null,
    });
    await forgetPreviewViewportEnvironment("env-fail");
  } finally {
    Storage.getItem = originalGetItem;
    Storage.setItem = originalSetItem;
    Storage.removeItem = originalRemoveItem;
    Storage.keys = originalKeys;
  }
});

test("serializes delayed viewport writes and prevents forgotten environments from being recreated", async () => {
  const environmentId = "env-pref-late";
  const otherEnvironmentId = "env-pref-other";
  const targetKey = previewViewportPreferenceStorageKey(environmentId, "t-1");
  const first: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 800, height: 600 },
    aspectRatio: null,
  };
  const second: PreviewViewportPreference = {
    viewport: { _tag: "freeform", width: 1024, height: 768 },
    aspectRatio: 1024 / 768,
  };
  const other: PreviewViewportPreference = {
    viewport: { _tag: "preset", width: 390, height: 844, presetId: "iphone-12-pro" },
    aspectRatio: null,
  };
  await Storage.clear();
  try {
    await savePreviewViewportPreference(environmentId, "t-1", first);
    await savePreviewViewportPreference(otherEnvironmentId, "t-1", other);

    const originalSetItem = Storage.setItem;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let enteredWrite!: () => void;
    const writeEntered = new Promise<void>((resolve) => {
      enteredWrite = resolve;
    });
    Storage.setItem = async (key, value) => {
      if (key === targetKey) {
        enteredWrite();
        await writeGate;
      }
      return originalSetItem(key, value);
    };
    try {
      const pendingSave = savePreviewViewportPreference(environmentId, "t-1", second);
      await writeEntered;
      const forgotten = forgetPreviewViewportEnvironment(environmentId);
      releaseWrite();
      await Promise.all([pendingSave, forgotten]);
      expect(await Storage.getItem(targetKey)).toBeNull();
      expect(await loadPreviewViewportPreference(environmentId, "t-1")).toBeNull();
      expect(await loadPreviewViewportPreference(otherEnvironmentId, "t-1")).toEqual(other);

      const skippedSave = savePreviewViewportPreference(environmentId, "t-2", second);
      const forgottenAgain = forgetPreviewViewportEnvironment(environmentId);
      await Promise.all([skippedSave, forgottenAgain]);
      expect(
        await Storage.getItem(previewViewportPreferenceStorageKey(environmentId, "t-2")),
      ).toBeNull();
      expect(await loadPreviewViewportPreference(otherEnvironmentId, "t-1")).toEqual(other);
    } finally {
      Storage.setItem = originalSetItem;
    }
  } finally {
    await Storage.clear();
  }
});
