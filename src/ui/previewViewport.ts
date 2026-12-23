// Upstream reference: /tmp/t3code @ 739704f19f2800bba80974f4b0fb28f8ecee43d6
// - packages/shared/src/previewViewport.ts
// - packages/contracts/src/preview.ts
// - apps/web/src/browser/BrowserDeviceToolbar.tsx
// - apps/web/src/browser/browserViewportLayout.ts
// - apps/web/src/browser/browserDeviceToolbarState.ts
// - apps/web/src/browser/browserDefaults.ts
// - apps/web/src/components/settings/IntegrationsSettings.tsx
// - apps/web/src/clientPersistenceStorage.ts

import { Storage } from "nsh";
import { onEnvironmentForgotten } from "../runtime/storage";

export const PREVIEW_VIEWPORT_MIN_DIMENSION = 240;
export const PREVIEW_VIEWPORT_MAX_DIMENSION = 3840;
export const PREVIEW_VIEWPORT_MAX_AREA = 3840 * 2160;
export const PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE = 10;

export const PREVIEW_TOOLBAR_STACK_BREAKPOINT = 520;
export const PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT = 640;

const PREVIEW_VIEWPORT_PRESET_IDS = [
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
] as const;

export type PreviewViewportPresetId = (typeof PREVIEW_VIEWPORT_PRESET_IDS)[number];

export interface PreviewViewportPreset {
  readonly id: PreviewViewportPresetId;
  readonly label: string;
  readonly category: "Desktop" | "Tablet" | "Phone";
  readonly detail: string;
  readonly width: number;
  readonly height: number;
}

type PreviewViewportPresetDefinition = Omit<PreviewViewportPreset, "id">;

// Chromium EmulatedDevices.ts CSS viewport sizes in Chrome DevTools default-device order.
const PREVIEW_VIEWPORT_PRESET_DEFINITIONS = {
  "iphone-se": {
    label: "iPhone SE",
    category: "Phone",
    detail: "375 × 667",
    width: 375,
    height: 667,
  },
  "iphone-xr": {
    label: "iPhone XR",
    category: "Phone",
    detail: "414 × 896",
    width: 414,
    height: 896,
  },
  "iphone-12-pro": {
    label: "iPhone 12 Pro",
    category: "Phone",
    detail: "390 × 844",
    width: 390,
    height: 844,
  },
  "iphone-14-pro-max": {
    label: "iPhone 14 Pro Max",
    category: "Phone",
    detail: "430 × 932",
    width: 430,
    height: 932,
  },
  "pixel-7": {
    label: "Pixel 7",
    category: "Phone",
    detail: "412 × 915",
    width: 412,
    height: 915,
  },
  "samsung-galaxy-s8-plus": {
    label: "Samsung Galaxy S8+",
    category: "Phone",
    detail: "360 × 740",
    width: 360,
    height: 740,
  },
  "samsung-galaxy-s20-ultra": {
    label: "Samsung Galaxy S20 Ultra",
    category: "Phone",
    detail: "412 × 915",
    width: 412,
    height: 915,
  },
  "ipad-mini": {
    label: "iPad Mini",
    category: "Tablet",
    detail: "768 × 1024",
    width: 768,
    height: 1024,
  },
  "ipad-air": {
    label: "iPad Air",
    category: "Tablet",
    detail: "820 × 1180",
    width: 820,
    height: 1180,
  },
  "ipad-pro": {
    label: "iPad Pro",
    category: "Tablet",
    detail: "1024 × 1366",
    width: 1024,
    height: 1366,
  },
  "surface-pro-7": {
    label: "Surface Pro 7",
    category: "Tablet",
    detail: "912 × 1368",
    width: 912,
    height: 1368,
  },
  "surface-duo": {
    label: "Surface Duo",
    category: "Phone",
    detail: "540 × 720",
    width: 540,
    height: 720,
  },
  "galaxy-z-fold-5": {
    label: "Galaxy Z Fold 5",
    category: "Phone",
    detail: "344 × 882",
    width: 344,
    height: 882,
  },
  "asus-zenbook-fold": {
    label: "Asus Zenbook Fold",
    category: "Tablet",
    detail: "853 × 1280",
    width: 853,
    height: 1280,
  },
  "samsung-galaxy-a51-71": {
    label: "Samsung Galaxy A51/71",
    category: "Phone",
    detail: "412 × 914",
    width: 412,
    height: 914,
  },
  "nest-hub": {
    label: "Nest Hub",
    category: "Tablet",
    detail: "1024 × 600",
    width: 1024,
    height: 600,
  },
  "nest-hub-max": {
    label: "Nest Hub Max",
    category: "Tablet",
    detail: "1280 × 800",
    width: 1280,
    height: 800,
  },
} as const satisfies Record<PreviewViewportPresetId, PreviewViewportPresetDefinition>;

export const PREVIEW_VIEWPORT_PRESETS: ReadonlyArray<PreviewViewportPreset> =
  PREVIEW_VIEWPORT_PRESET_IDS.map((id) => ({
    id,
    ...PREVIEW_VIEWPORT_PRESET_DEFINITIONS[id],
  }));

export const PREVIEW_VIEWPORT_SELECTED_RESPONSIVE = "responsive";
export const PREVIEW_VIEWPORT_SELECTED_CUSTOM = "custom";

export interface PreviewViewportSize {
  readonly width: number;
  readonly height: number;
}

export type PreviewViewportSetting =
  | { readonly _tag: "fill" }
  | { readonly _tag: "freeform"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "preset";
      readonly width: number;
      readonly height: number;
      readonly presetId: PreviewViewportPresetId;
    };

export type FixedPreviewViewportSetting = Exclude<PreviewViewportSetting, { readonly _tag: "fill" }>;

export const FILL_PREVIEW_VIEWPORT = {
  _tag: "fill",
} as const satisfies PreviewViewportSetting;

export type PreviewViewportResizeInput =
  | { readonly mode: "fill" }
  | {
      readonly mode: "preset";
      readonly preset: PreviewViewportPresetId;
      readonly orientation?: "portrait" | "landscape";
    }
  | { readonly mode: "freeform"; readonly width: number; readonly height: number };

export function resolvePreviewViewport(input: PreviewViewportResizeInput): PreviewViewportSetting {
  if (input.mode === "fill") return { _tag: "fill" };
  if (input.mode === "preset") {
    const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === input.preset);
    if (!preset) throw new Error(`Unknown preview viewport preset: ${input.preset}`);
    const landscape = input.orientation === "landscape";
    const portrait = input.orientation === "portrait";
    const nativePortrait = preset.height >= preset.width;
    const shouldSwap = (landscape && nativePortrait) || (portrait && !nativePortrait);
    return {
      _tag: "preset",
      width: shouldSwap ? preset.height : preset.width,
      height: shouldSwap ? preset.width : preset.height,
      presetId: preset.id,
    };
  }
  if (input.width === undefined || input.height === undefined) {
    throw new Error("Custom preview viewport requires width and height");
  }
  return {
    _tag: "freeform",
    width: input.width,
    height: input.height,
  };
}

export function rotatePreviewViewport<T extends FixedPreviewViewportSetting>(setting: T): T {
  return {
    ...setting,
    width: setting.height,
    height: setting.width,
  };
}

export function previewViewportSettingKey(setting: PreviewViewportSetting): string {
  return setting._tag === "fill"
    ? "fill"
    : `${setting._tag}:${setting.width}:${setting.height}:${setting._tag === "preset" ? setting.presetId : ""}`;
}

export function previewViewportSelectedValue(setting: PreviewViewportSetting): string {
  if (setting._tag === "fill") return PREVIEW_VIEWPORT_SELECTED_RESPONSIVE;
  if (setting._tag === "freeform") return PREVIEW_VIEWPORT_SELECTED_CUSTOM;
  return (
    PREVIEW_VIEWPORT_PRESETS.find((preset) => preset.id === setting.presetId)?.id ??
    PREVIEW_VIEWPORT_SELECTED_CUSTOM
  );
}

export function previewViewportTriggerLabel(setting: PreviewViewportSetting): string {
  if (setting._tag === "fill") return "Responsive";
  if (setting._tag === "freeform") return "Custom";
  return (
    PREVIEW_VIEWPORT_PRESETS.find((preset) => preset.id === setting.presetId)?.label ?? "Custom"
  );
}

/**
 * Keeps the ratio chosen at lock time while the viewport still rounds to it, so rounded sizes
 * do not drift the lock. A viewport changed elsewhere yields its own ratio.
 */
export function lockedPreviewViewportAspectRatio(
  lockedRatio: number | null,
  setting: PreviewViewportSetting,
): number | null {
  if (lockedRatio === null || setting._tag === "fill") return null;
  const { width, height } = setting;
  return Math.round(width / lockedRatio) === height || Math.round(height * lockedRatio) === width
    ? lockedRatio
    : width / height;
}

export function parsePreviewViewportDimension(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

export function isValidPreviewViewportDimension(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= PREVIEW_VIEWPORT_MIN_DIMENSION &&
    value <= PREVIEW_VIEWPORT_MAX_DIMENSION
  );
}

export function isValidPreviewViewportSize(width: number, height: number): boolean {
  return (
    isValidPreviewViewportDimension(width) &&
    isValidPreviewViewportDimension(height) &&
    width * height <= PREVIEW_VIEWPORT_MAX_AREA
  );
}

export const PREVIEW_VIEWPORT_PREFERENCE_STORAGE_PREFIX = "cgear.preview.viewport.";
export const PREVIEW_VIEWPORT_PREFERENCE_STORAGE_VERSION = 1;

export interface PreviewViewportPreference {
  readonly viewport: PreviewViewportSetting;
  readonly aspectRatio: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePreviewViewportSetting(value: unknown): PreviewViewportSetting | null {
  if (!isRecord(value)) return null;
  if (value._tag === "fill") return FILL_PREVIEW_VIEWPORT;
  if (typeof value.width !== "number" || typeof value.height !== "number") return null;
  if (!isValidPreviewViewportSize(value.width, value.height)) return null;
  if (value._tag === "freeform") {
    return { _tag: "freeform", width: value.width, height: value.height };
  }
  if (value._tag !== "preset" || typeof value.presetId !== "string") return null;
  const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value.presetId);
  if (!preset) return null;
  const native =
    value.width === preset.width && value.height === preset.height;
  const rotated =
    value.width === preset.height && value.height === preset.width;
  if (!native && !rotated) return null;
  return {
    _tag: "preset",
    width: value.width,
    height: value.height,
    presetId: preset.id,
  };
}

function parsePreviewViewportAspectRatio(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return undefined;
}

function normalizePreviewViewportPreference(value: unknown): PreviewViewportPreference | null {
  if (!isRecord(value)) return null;
  const viewport = parsePreviewViewportSetting(value.viewport);
  if (viewport === null) return null;
  const aspectRatio = parsePreviewViewportAspectRatio(value.aspectRatio);
  if (aspectRatio === undefined) return null;
  return {
    viewport,
    aspectRatio: viewport._tag === "fill" ? null : aspectRatio,
  };
}

export function previewViewportPreferenceEnvironmentPrefix(environmentId: string): string {
  return `${PREVIEW_VIEWPORT_PREFERENCE_STORAGE_PREFIX}[${JSON.stringify(environmentId)},`;
}

export function previewViewportPreferenceStorageKey(
  environmentId: string,
  threadId: string,
): string {
  return `${previewViewportPreferenceEnvironmentPrefix(environmentId)}${JSON.stringify(threadId)}]`;
}

export function parsePreviewViewportPreference(
  raw: string | null,
): PreviewViewportPreference | null {
  if (typeof raw !== "string" || raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== PREVIEW_VIEWPORT_PREFERENCE_STORAGE_VERSION
  ) {
    return null;
  }
  return normalizePreviewViewportPreference(parsed);
}

export function serializePreviewViewportPreference(
  preference: PreviewViewportPreference,
): string | null {
  const normalized = normalizePreviewViewportPreference(preference);
  if (normalized === null || normalized.viewport._tag === "fill") return null;
  return JSON.stringify({
    version: PREVIEW_VIEWPORT_PREFERENCE_STORAGE_VERSION,
    viewport: normalized.viewport,
    aspectRatio: normalized.aspectRatio,
  });
}

const preferenceWriteChains = new Map<string, Promise<void>>();
const environmentEpochs = new Map<string, number>();

function environmentEpoch(environmentId: string): number {
  return environmentEpochs.get(environmentId) ?? 0;
}

function enqueuePreferenceMutation(
  environmentId: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = preferenceWriteChains.get(environmentId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    try {
      await operation();
    } catch {
      // Storage can be unavailable, blocked or full; the UI keeps its in-memory state.
    }
  });
  const tail = run.then(() => undefined, () => undefined);
  preferenceWriteChains.set(environmentId, tail);
  void tail.then(() => {
    if (preferenceWriteChains.get(environmentId) === tail) {
      preferenceWriteChains.delete(environmentId);
    }
  });
  return run;
}

export async function loadPreviewViewportPreference(
  environmentId: string,
  threadId: string,
): Promise<PreviewViewportPreference | null> {
  if (environmentId === "" || threadId === "") return null;
  const pending = preferenceWriteChains.get(environmentId);
  if (pending !== undefined) await pending;
  let raw: string | null = null;
  try {
    raw = await Storage.getItem(
      previewViewportPreferenceStorageKey(environmentId, threadId),
    );
  } catch {
    return null;
  }
  return parsePreviewViewportPreference(raw);
}

export function savePreviewViewportPreference(
  environmentId: string,
  threadId: string,
  preference: PreviewViewportPreference,
): Promise<void> {
  if (environmentId === "" || threadId === "") return Promise.resolve();
  const normalized = normalizePreviewViewportPreference(preference);
  if (normalized === null) return Promise.resolve();
  const key = previewViewportPreferenceStorageKey(environmentId, threadId);
  const serialized = serializePreviewViewportPreference(normalized);
  const epoch = environmentEpoch(environmentId);
  return enqueuePreferenceMutation(environmentId, async () => {
    if (environmentEpoch(environmentId) !== epoch) return;
    if (serialized === null) {
      await Storage.removeItem(key);
    } else {
      await Storage.setItem(key, serialized);
    }
  });
}

export function forgetPreviewViewportEnvironment(environmentId: string): Promise<void> {
  if (environmentId === "") return Promise.resolve();
  environmentEpochs.set(environmentId, environmentEpoch(environmentId) + 1);
  const prefix = previewViewportPreferenceEnvironmentPrefix(environmentId);
  return enqueuePreferenceMutation(environmentId, async () => {
    const keys = await Storage.keys();
    for (const key of keys) {
      if (key.startsWith(prefix)) await Storage.removeItem(key);
    }
  });
}

onEnvironmentForgotten((environmentId) => {
  void forgetPreviewViewportEnvironment(environmentId);
});

export interface PreviewViewportDraftResolution {
  readonly valid: boolean;
  readonly width: number;
  readonly height: number;
}

export function resolvePreviewViewportDraft(input: {
  readonly widthText: string;
  readonly heightText: string;
  readonly axis?: "width" | "height" | null;
  readonly aspectRatio?: number | null;
}): PreviewViewportDraftResolution {
  const typedWidth = parsePreviewViewportDimension(input.widthText);
  const typedHeight = parsePreviewViewportDimension(input.heightText);
  if (
    typedWidth === null ||
    typedHeight === null ||
    !isValidPreviewViewportDimension(typedWidth) ||
    !isValidPreviewViewportDimension(typedHeight)
  ) {
    return { valid: false, width: 0, height: 0 };
  }
  const aspectRatio = input.aspectRatio ?? null;
  if (aspectRatio === null) {
    return {
      valid: typedWidth * typedHeight <= PREVIEW_VIEWPORT_MAX_AREA,
      width: typedWidth,
      height: typedHeight,
    };
  }
  const resized = resizePreviewFreeformViewport(
    { width: typedWidth, height: typedHeight },
    { x: 0, y: 0 },
    input.axis === "height" ? "south" : "east",
    aspectRatio,
  );
  const valid =
    isValidPreviewViewportDimension(resized.width) &&
    isValidPreviewViewportDimension(resized.height) &&
    resized.width * resized.height <= PREVIEW_VIEWPORT_MAX_AREA;
  return { valid, width: resized.width, height: resized.height };
}

export type PreviewViewportResizeDirection =
  | "north"
  | "northeast"
  | "east"
  | "southeast"
  | "south"
  | "southwest"
  | "west"
  | "northwest";

const clampViewportDimension = (value: number): number =>
  Math.min(PREVIEW_VIEWPORT_MAX_DIMENSION, Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, value));

const validAspectRatio = (aspectRatio: number | undefined): aspectRatio is number =>
  aspectRatio !== undefined && Number.isFinite(aspectRatio) && aspectRatio > 0;

function resizeAtAspectRatio(
  desired: number,
  aspectRatio: number,
  primaryAxis: "width" | "height",
): PreviewViewportSize {
  if (primaryAxis === "width") {
    const minimum = Math.ceil(
      Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, PREVIEW_VIEWPORT_MIN_DIMENSION * aspectRatio),
    );
    const maximum = Math.floor(
      Math.min(
        PREVIEW_VIEWPORT_MAX_DIMENSION,
        PREVIEW_VIEWPORT_MAX_DIMENSION * aspectRatio,
        Math.sqrt(PREVIEW_VIEWPORT_MAX_AREA * aspectRatio),
      ),
    );
    let width = Math.min(maximum, Math.max(minimum, Math.round(desired)));
    let height = Math.round(width / aspectRatio);
    while (width * height > PREVIEW_VIEWPORT_MAX_AREA && width > minimum) {
      width -= 1;
      height = Math.round(width / aspectRatio);
    }
    return { width, height };
  }

  const minimum = Math.ceil(
    Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, PREVIEW_VIEWPORT_MIN_DIMENSION / aspectRatio),
  );
  const maximum = Math.floor(
    Math.min(
      PREVIEW_VIEWPORT_MAX_DIMENSION,
      PREVIEW_VIEWPORT_MAX_DIMENSION / aspectRatio,
      Math.sqrt(PREVIEW_VIEWPORT_MAX_AREA / aspectRatio),
    ),
  );
  let height = Math.min(maximum, Math.max(minimum, Math.round(desired)));
  let width = Math.round(height * aspectRatio);
  while (width * height > PREVIEW_VIEWPORT_MAX_AREA && height > minimum) {
    height -= 1;
    width = Math.round(height * aspectRatio);
  }
  return { width, height };
}

const normalizeZoomFactor = (zoomFactor: number): number =>
  Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;

export function resizePreviewFreeformViewport(
  start: PreviewViewportSize,
  delta: { readonly x: number; readonly y: number },
  direction: PreviewViewportResizeDirection = "southeast",
  aspectRatio?: number,
  zoomFactor = 1,
): PreviewViewportSize {
  const normalizedZoomFactor = normalizeZoomFactor(zoomFactor);
  const horizontalDelta = direction.includes("east")
    ? delta.x
    : direction.includes("west")
      ? -delta.x
      : 0;
  const verticalDelta = direction.includes("south")
    ? delta.y
    : direction.includes("north")
      ? -delta.y
      : 0;
  const desiredWidth = start.width + horizontalDelta / normalizedZoomFactor;
  const desiredHeight = start.height + verticalDelta / normalizedZoomFactor;
  if (validAspectRatio(aspectRatio)) {
    const controlsWidth = horizontalDelta !== 0 || direction === "east" || direction === "west";
    const controlsHeight = verticalDelta !== 0 || direction === "north" || direction === "south";
    const primaryAxis =
      controlsWidth && !controlsHeight
        ? "width"
        : controlsHeight && !controlsWidth
          ? "height"
          : Math.abs(desiredWidth - start.width) / start.width >=
              Math.abs(desiredHeight - start.height) / start.height
            ? "width"
            : "height";
    return resizeAtAspectRatio(
      primaryAxis === "width" ? desiredWidth : desiredHeight,
      aspectRatio,
      primaryAxis,
    );
  }
  let width = clampViewportDimension(Math.round(desiredWidth));
  let height = clampViewportDimension(Math.round(desiredHeight));
  if (width * height <= PREVIEW_VIEWPORT_MAX_AREA) return { width, height };
  if (Math.abs(horizontalDelta) >= Math.abs(verticalDelta)) {
    width = Math.max(
      PREVIEW_VIEWPORT_MIN_DIMENSION,
      Math.floor(PREVIEW_VIEWPORT_MAX_AREA / height),
    );
  } else {
    height = Math.max(
      PREVIEW_VIEWPORT_MIN_DIMENSION,
      Math.floor(PREVIEW_VIEWPORT_MAX_AREA / width),
    );
  }
  return { width, height };
}

export function resizePreviewViewportByKey(
  start: PreviewViewportSize,
  direction: PreviewViewportResizeDirection,
  key: string,
  shiftKey = false,
  aspectRatio?: number,
  zoomFactor = 1,
): PreviewViewportSize | null {
  const normalizedZoomFactor = normalizeZoomFactor(zoomFactor);
  const controlsWidth = direction.includes("east") || direction.includes("west");
  const controlsHeight = direction.includes("north") || direction.includes("south");
  const step = (shiftKey ? 50 : 10) * normalizedZoomFactor;
  const delta =
    key === "ArrowLeft" && controlsWidth
      ? { x: -step, y: 0 }
      : key === "ArrowRight" && controlsWidth
        ? { x: step, y: 0 }
        : key === "ArrowUp" && controlsHeight
          ? { x: 0, y: -step }
          : key === "ArrowDown" && controlsHeight
            ? { x: 0, y: step }
            : null;
  if (!delta) return null;
  return resizePreviewFreeformViewport(start, delta, direction, aspectRatio, normalizedZoomFactor);
}

const resizeFromEndRail = (start: number, pointerDelta: number, available: number): number => {
  const startEdge = start < available ? (available + start) / 2 : start;
  const targetEdge = startEdge + pointerDelta;
  return targetEdge <= available ? targetEdge * 2 - available : targetEdge;
};

const resizeFromStartRail = (start: number, pointerDelta: number, available: number): number => {
  if (start > available) {
    const distanceToFit = start - available;
    return pointerDelta <= distanceToFit
      ? start - pointerDelta
      : available - (pointerDelta - distanceToFit) * 2;
  }
  const targetEdge = (available - start) / 2 + pointerDelta;
  return targetEdge >= 0 ? available - targetEdge * 2 : available - targetEdge;
};

export function resizePreviewViewportFromRail(
  start: PreviewViewportSize,
  pointerDelta: { readonly x: number; readonly y: number },
  available: PreviewViewportSize,
  zoomFactor = 1,
  direction: PreviewViewportResizeDirection = "southeast",
  aspectRatio?: number,
): PreviewViewportSize {
  const normalizedZoomFactor = normalizeZoomFactor(zoomFactor);
  const startWidth = start.width * normalizedZoomFactor;
  const startHeight = start.height * normalizedZoomFactor;
  const desiredWidth = direction.includes("east")
    ? resizeFromEndRail(startWidth, pointerDelta.x, available.width)
    : direction.includes("west")
      ? resizeFromStartRail(startWidth, pointerDelta.x, available.width)
      : startWidth;
  const desiredHeight = direction.includes("south")
    ? resizeFromEndRail(startHeight, pointerDelta.y, available.height)
    : direction.includes("north")
      ? resizeFromStartRail(startHeight, pointerDelta.y, available.height)
      : startHeight;
  const widthDelta = desiredWidth - startWidth;
  const heightDelta = desiredHeight - startHeight;
  return resizePreviewFreeformViewport(
    start,
    {
      x: direction.includes("west") ? -widthDelta : widthDelta,
      y: direction.includes("north") ? -heightDelta : heightDelta,
    },
    direction,
    aspectRatio,
    normalizedZoomFactor,
  );
}

export interface PreviewViewportLayout {
  readonly fillsPanel: boolean;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export function resolvePreviewViewportResizeArea(container: PreviewViewportSize): PreviewViewportSize {
  const containerWidth =
    Number.isFinite(container.width) && container.width > 0 ? Math.round(container.width) : 0;
  const containerHeight =
    Number.isFinite(container.height) && container.height > 0 ? Math.round(container.height) : 0;
  return {
    width: Math.max(1, containerWidth - PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE * 2),
    height: Math.max(1, containerHeight - PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE * 2),
  };
}

/**
 * Direct previews have no remote browser guest to resize, so a fixed logical viewport is laid
 * out at its device CSS size and scaled down to fit the panel without upscaling. Fixed
 * viewports reserve the resize rails around the fitted viewport.
 */
export function resolvePreviewViewportLayout(
  container: PreviewViewportSize,
  setting: PreviewViewportSetting,
): PreviewViewportLayout {
  const containerWidth =
    Number.isFinite(container.width) && container.width > 0 ? Math.round(container.width) : 0;
  const containerHeight =
    Number.isFinite(container.height) && container.height > 0 ? Math.round(container.height) : 0;
  if (setting._tag === "fill") {
    return {
      fillsPanel: true,
      width: Math.max(1, containerWidth),
      height: Math.max(1, containerHeight),
      scale: 1,
    };
  }
  if (containerWidth <= 0 || containerHeight <= 0) {
    return {
      fillsPanel: false,
      width: setting.width,
      height: setting.height,
      scale: 1,
    };
  }
  const available = resolvePreviewViewportResizeArea({ width: containerWidth, height: containerHeight });
  const scale = Math.min(1, available.width / setting.width, available.height / setting.height);
  return {
    fillsPanel: false,
    width: setting.width * scale,
    height: setting.height * scale,
    scale,
  };
}

export function isStackedPreviewToolbar(width: number | null | undefined): boolean {
  return !(
    typeof width === "number" &&
    Number.isFinite(width) &&
    width >= PREVIEW_TOOLBAR_STACK_BREAKPOINT
  );
}

export function showPreviewToolbarDimensionsLabel(width: number | null | undefined): boolean {
  return (
    typeof width === "number" &&
    Number.isFinite(width) &&
    width >= PREVIEW_TOOLBAR_DIMENSIONS_LABEL_BREAKPOINT
  );
}
