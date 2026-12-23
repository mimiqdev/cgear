import { test, expect, open, type App } from "nsh/test";
import {
  PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE,
  parsePreviewViewportPreference,
  previewViewportPreferenceStorageKey,
  resolvePreviewViewportResizeArea,
  resizePreviewViewportFromRail,
  serializePreviewViewportPreference,
  type PreviewViewportResizeDirection,
} from "./previewViewport";

async function openPreview(options?: Parameters<typeof open>[1]): Promise<App> {
  const app = await open("./previewPanel.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 900,
    ...options,
  });
  await app.press("id:grant");
  await app.waitFor("id:preview-address");
  return app;
}

async function openPage(app: App): Promise<void> {
  await app.type("id:preview-address", "localhost:3000");
  await app.press("id:preview-go");
  await app.waitFor("id:preview-page");
  await app.waitFor("id:preview-viewport-toolbar");
}

async function waitForLayout(app: App, selector: string) {
  await app.waitUntil(() => {
    const layout = app.layout(selector);
    return layout !== null && layout.width > 0 && layout.height > 0 && !layout.hidden;
  });
  return app.layout(selector)!;
}

async function waitForFrameRatio(app: App, expected: number, tolerance = 0.01) {
  await app.waitUntil(() => {
    const layout = app.layout("id:preview-viewport-frame");
    if (layout === null || layout.width <= 0 || layout.height <= 0) return false;
    return Math.abs(layout.width / layout.height - expected) < tolerance;
  });
  return app.layout("id:preview-viewport-frame")!;
}

const RESIZE_HANDLE_DIRECTIONS: readonly PreviewViewportResizeDirection[] = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
];

const RESIZE_HANDLE_LABELS: Record<PreviewViewportResizeDirection, string> = {
  north: "Resize browser viewport from top edge",
  northeast: "Resize browser viewport from top-right corner",
  east: "Resize browser viewport from right edge",
  southeast: "Resize browser viewport from bottom-right corner",
  south: "Resize browser viewport from bottom edge",
  southwest: "Resize browser viewport from bottom-left corner",
  west: "Resize browser viewport from left edge",
  northwest: "Resize browser viewport from top-left corner",
};

const RESIZE_HANDLE_GROW_DRAGS: Record<PreviewViewportResizeDirection, { x: number; y: number }> = {
  north: { x: 0, y: -20 },
  northeast: { x: 20, y: -20 },
  east: { x: 20, y: 0 },
  southeast: { x: 20, y: 20 },
  south: { x: 0, y: 20 },
  southwest: { x: -20, y: 20 },
  west: { x: -20, y: 0 },
  northwest: { x: -20, y: -20 },
};

async function setViewportInputs(app: App, width: number, height: number): Promise<void> {
  await app.clear("id:preview-viewport-width");
  await app.type("id:preview-viewport-width", String(width));
  await app.submit("id:preview-viewport-width");
  await app.clear("id:preview-viewport-height");
  await app.type("id:preview-viewport-height", String(height));
  await app.submit("id:preview-viewport-height");
  await app.waitUntil(
    () =>
      app.value("id:preview-viewport-width") === String(width) &&
      app.value("id:preview-viewport-height") === String(height),
  );
}

async function expectHandlesInside(app: App, host: NonNullable<ReturnType<App["layout"]>>) {
  for (const direction of RESIZE_HANDLE_DIRECTIONS) {
    const handle = `id:preview-viewport-resize-${direction}`;
    const box = await waitForLayout(app, handle);
    expect(box.hidden).toBe(false);
    expect(box.clipped).toBe(false);
    expect(box.x).toBeGreaterThanOrEqual(host.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(host.x + host.width + 0.5);
    expect(box.y).toBeGreaterThanOrEqual(host.y - 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(host.y + host.height + 0.5);
  }
}

test("thread change, disconnect and scope revocation dispose the preview without automatic reopening", async () => {
  const app = await open("./previewPanel.fixture.tsx");
  try {
    expect(app.shows("id:preview-address")).toBe(false);
    await app.press("id:grant");
    for (const action of ["switch", "network", "grant"]) {
      await app.waitFor("id:preview-address");
      expect(app.shows("id:preview-close")).toBe(false);
      await app.type("id:preview-address", "localhost:3000");
      await app.press("id:preview-go");
      await app.waitFor("id:preview-close");
      await app.press("id:" + action);
      expect(app.shows("id:preview-close")).toBe(false);
      if (action !== "switch") {
        expect(app.shows("id:preview-address")).toBe(false);
        await app.press("id:" + action);
      }
    }
  } finally {
    app.dispose();
  }
});

test("applies presets, rotation, locked custom dimensions and fits the direct preview", async () => {
  const app = await openPreview();
  try {
    await openPage(app);
    const host = await waitForLayout(app, "id:preview-viewport-host");
    const initialFrame = await waitForLayout(app, "id:preview-viewport-frame");
    expect(Math.abs(initialFrame.width - host.width)).toBeLessThan(1.5);
    expect(Math.abs(initialFrame.height - host.height)).toBeLessThan(1.5);

    await app.press("id:preview-viewport-preset");
    await app.waitFor("text:iPhone 12 Pro");
    await app.press("text:iPhone 12 Pro");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "390" && app.value("id:preview-viewport-height") === "844",
    );
    const preset = await waitForFrameRatio(app, 390 / 844);
    expect(preset.width).toBeLessThanOrEqual(host.width + 1);
    expect(preset.height).toBeLessThanOrEqual(host.height + 1);
    const presetRowY = app.layout("id:preview-viewport-preset")!.y;
    const inputRowY = app.layout("id:preview-viewport-width")!.y;
    expect(Math.abs(presetRowY - inputRowY)).toBeLessThan(1);

    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "844" && app.value("id:preview-viewport-height") === "390",
    );
    const rotated = await waitForFrameRatio(app, 844 / 390);
    expect(rotated.width).toBeGreaterThan(rotated.height);
    expect(rotated.width).toBeLessThanOrEqual(host.width + 1);

    await app.press("id:preview-viewport-fit");
    await app.waitUntil(() => app.texts().includes("Responsive"));
    await app.waitUntil(() => {
      const layout = app.layout("id:preview-viewport-frame");
      return layout !== null &&
        Math.abs(layout.width - host.width) < 1.5 &&
        Math.abs(layout.height - host.height) < 1.5;
    });

    await app.clear("id:preview-viewport-width");
    await app.type("id:preview-viewport-width", "1280");
    await app.submit("id:preview-viewport-width");
    await app.clear("id:preview-viewport-height");
    await app.type("id:preview-viewport-height", "720");
    await app.submit("id:preview-viewport-height");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "1280" && app.value("id:preview-viewport-height") === "720",
    );
    expect(app.texts().includes("Custom")).toBe(true);
    await waitForFrameRatio(app, 1280 / 720);

    // Enter keeps keyboard focus in the height field: Backspace and typing edit it directly.
    await app.keyboard.press("Backspace");
    expect(app.value("id:preview-viewport-height")).toBe("72");
    await app.keyboard.press("0");
    expect(app.value("id:preview-viewport-height")).toBe("720");
    await app.submit("id:preview-viewport-height");

    await app.press("id:preview-viewport-lock");
    await app.waitUntil(
      () => app.accessibility("id:preview-viewport-lock")?.label === "Unlock viewport aspect ratio",
    );
    await app.clear("id:preview-viewport-width");
    await app.type("id:preview-viewport-width", "1920");
    await app.waitUntil(() => app.value("id:preview-viewport-height") === "1080");
    await app.submit("id:preview-viewport-width");
    await waitForFrameRatio(app, 1920 / 1080);

    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "1080" && app.value("id:preview-viewport-height") === "1920",
    );
    await app.press("id:preview-viewport-lock");
    await app.waitUntil(
      () => app.accessibility("id:preview-viewport-lock")?.label === "Lock viewport aspect ratio",
    );
    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "1920" && app.value("id:preview-viewport-height") === "1080",
    );

    // Invalid typed dimensions revert on submit; blur commits a valid draft.
    await app.clear("id:preview-viewport-width");
    await app.type("id:preview-viewport-width", "100");
    await app.submit("id:preview-viewport-width");
    await app.waitUntil(() => app.value("id:preview-viewport-width") === "1920");
    await app.clear("id:preview-viewport-width");
    await app.type("id:preview-viewport-width", "800");
    await app.type("id:preview-viewport-height", "0");
    await app.keyboard.press("Backspace");
    await app.waitUntil(() => app.value("id:preview-viewport-width") === "800");
    expect(app.shows("id:preview-page")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("stacks viewport controls and fits a rotated preset inside a 390px viewport", async () => {
  const app = await openPreview({ width: 390, height: 844 });
  try {
    await openPage(app);
    const host = await waitForLayout(app, "id:preview-viewport-host");
    const toolbar = await waitForLayout(app, "id:preview-viewport-toolbar");
    expect(toolbar.x).toBeGreaterThanOrEqual(0);
    expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(390.5);
    expect(toolbar.clipped).toBe(false);

    const preset = app.layout("id:preview-viewport-preset")!;
    const widthInput = app.layout("id:preview-viewport-width")!;
    expect(widthInput.y).toBeGreaterThan(preset.y);

    for (const id of [
      "preview-address",
      "preview-go",
      "preview-close",
      "preview-viewport-preset",
      "preview-viewport-width",
      "preview-viewport-height",
      "preview-viewport-lock",
      "preview-viewport-rotate",
      "preview-viewport-fit",
    ]) {
      const box = app.layout("id:" + id)!;
      expect(box).toBeTruthy();
      expect(box.hidden).toBe(false);
      expect(box.clipped).toBe(false);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390.5);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(844.5);
    }

    await app.press("id:preview-viewport-preset");
    await app.waitFor("text:iPhone SE");
    await app.press("text:iPhone SE");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "375" && app.value("id:preview-viewport-height") === "667",
    );
    let frame = await waitForFrameRatio(app, 375 / 667);
    expect(frame.width).toBeLessThanOrEqual(host.width + 1);
    expect(frame.height).toBeLessThanOrEqual(host.height + 1);
    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.width).toBeLessThanOrEqual(390.5);

    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "667" && app.value("id:preview-viewport-height") === "375",
    );
    frame = await waitForFrameRatio(app, 667 / 375);
    expect(frame.width).toBeLessThanOrEqual(host.width + 1);
    expect(frame.height).toBeLessThanOrEqual(host.height + 1);
    expect(frame.width).toBeGreaterThan(frame.height);

    // Resizing across the toolbar breakpoint reflows controls and refits the same viewport.
    await app.setViewport(960, 900);
    await app.waitUntil(() => {
      const widePreset = app.layout("id:preview-viewport-preset");
      const wideInput = app.layout("id:preview-viewport-width");
      return widePreset !== null && wideInput !== null &&
        Math.abs(wideInput.y - widePreset.y) < 1;
    });
    await app.setViewport(390, 844);
    await app.waitUntil(() => {
      const stackedPreset = app.layout("id:preview-viewport-preset");
      const stackedInput = app.layout("id:preview-viewport-width");
      const resizedHost = app.layout("id:preview-viewport-host");
      const resizedFrame = app.layout("id:preview-viewport-frame");
      return stackedPreset !== null && stackedInput !== null &&
        resizedHost !== null && resizedFrame !== null &&
        stackedInput.y > stackedPreset.y &&
        resizedFrame.width <= resizedHost.width + 1 &&
        resizedFrame.height <= resizedHost.height + 1;
    });
  } finally {
    app.dispose();
  }
});

test("keeps URL and script filtering, scoped address focus and focus restoration after close", async () => {
  const app = await openPreview();
  try {
    await app.waitUntil(() => app.texts().includes("http://10.0.0.2:3000/"));
    expect(app.texts().some((text) => text.includes("evil.example"))).toBe(false);
    expect(app.texts().some((text) => text.includes("10.0.0.2:7319"))).toBe(false);

    await app.type("id:preview-address", "evil.example:3000");
    await app.press("id:preview-go");
    await app.waitUntil(() => app.texts().some((text) => text.includes("Use localhost:port")));
    expect(app.shows("id:preview-close")).toBe(false);
    expect(app.shows("id:preview-page")).toBe(false);

    await app.clear("id:preview-address");
    await openPage(app);
    await app.type("id:preview-viewport-width", "0");
    await app.keyboard.press("Backspace");

    const resolvedAddress = app.value("id:preview-address");
    await app.press("id:fixture-focus-anchor");
    await app.keyboard.press("mod+l");
    await app.keyboard.press("q");
    expect(app.value("id:preview-address")).toBe(resolvedAddress);

    await app.type("id:preview-viewport-width", "0");
    await app.keyboard.press("Backspace");
    await app.keyboard.press("mod+l");
    await app.keyboard.press("x");
    await app.waitUntil(() => app.value("id:preview-address") === resolvedAddress + "x");

    await app.press("id:preview-close");
    await app.waitFor("id:preview-address");
    await app.waitFor("id:preview-page", { state: "gone" });
    expect(app.shows("id:preview-viewport-toolbar")).toBe(false);
    await app.keyboard.press("a");
    await app.waitUntil(() => app.value("id:preview-address") === "a");
  } finally {
    app.dispose();
  }
});

test("renders eight resize handles and drags every rail without reopening the page", async () => {
  const app = await openPreview();
  try {
    await openPage(app);
    for (const direction of RESIZE_HANDLE_DIRECTIONS) {
      expect(app.shows(`id:preview-viewport-resize-${direction}`)).toBe(false);
    }

    await setViewportInputs(app, 800, 600);
    await waitForFrameRatio(app, 800 / 600);
    const host = await waitForLayout(app, "id:preview-viewport-host");
    const frame = await waitForLayout(app, "id:preview-viewport-frame");
    expect(Math.abs(frame.width - 800)).toBeLessThan(1.5);
    expect(Math.abs(frame.height - 600)).toBeLessThan(1.5);
    await expectHandlesInside(app, host);

    const rail = PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE;
    const boxes = Object.fromEntries(
      RESIZE_HANDLE_DIRECTIONS.map((direction) => [
        direction,
        app.layout(`id:preview-viewport-resize-${direction}`)!,
      ]),
    );
    expect(Math.abs(boxes.north.y - (frame.y - rail))).toBeLessThan(0.5);
    expect(Math.abs(boxes.east.x - (frame.x + frame.width))).toBeLessThan(0.5);
    expect(Math.abs(boxes.south.y - (frame.y + frame.height))).toBeLessThan(0.5);
    expect(Math.abs(boxes.west.x - (frame.x - rail))).toBeLessThan(0.5);
    for (const direction of RESIZE_HANDLE_DIRECTIONS) {
      const handle = `id:preview-viewport-resize-${direction}`;
      const node = app.accessibility(handle);
      expect(node?.role).toBe("button");
      expect(node?.label).toBe(`${RESIZE_HANDLE_LABELS[direction]}. Use arrow keys to resize.`);
    }

    for (const direction of RESIZE_HANDLE_DIRECTIONS) {
      await setViewportInputs(app, 800, 600);
      const beforeHost = app.layout("id:preview-viewport-host")!;
      const beforeFrame = app.layout("id:preview-viewport-frame")!;
      const available = resolvePreviewViewportResizeArea({
        width: beforeHost.width,
        height: beforeHost.height,
      });
      const scale = beforeFrame.width / 800;
      const pointer = RESIZE_HANDLE_GROW_DRAGS[direction];
      const expected = resizePreviewViewportFromRail(
        { width: 800, height: 600 },
        pointer,
        available,
        scale,
        direction,
      );
      const address = app.value("id:preview-address");
      await app.drag(`id:preview-viewport-resize-${direction}`, pointer);
      await app.waitUntil(
        () =>
          app.value("id:preview-viewport-width") === String(expected.width) &&
          app.value("id:preview-viewport-height") === String(expected.height),
      );
      await waitForFrameRatio(app, expected.width / expected.height);
      expect(app.value("id:preview-address")).toBe(address);
      expect(app.shows("id:preview-page")).toBe(true);
      const updatedHost = app.layout("id:preview-viewport-host")!;
      await expectHandlesInside(app, updatedHost);
    }

    await app.press("id:preview-viewport-fit");
    await app.waitUntil(() => !app.shows("id:preview-viewport-resize-east"));

    await app.press("id:preview-viewport-preset");
    await app.waitFor("text:iPhone 12 Pro");
    await app.press("text:iPhone 12 Pro");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "390" && app.value("id:preview-viewport-height") === "844",
    );
    await app.dragAndHold("id:preview-viewport-resize-east", { x: 30, y: 0 });
    await app.waitUntil(() => app.value("id:preview-viewport-width") !== "390");
    const liveWidth = app.value("id:preview-viewport-width")!;
    expect(app.shows("id:preview-viewport-resize-badge")).toBe(true);
    expect(app.texts("id:preview-viewport-resize-badge")[0]).toBe(`${liveWidth} × 844`);
    expect(app.shows("id:preview-page")).toBe(true);
    await app.drop();
    await app.waitUntil(() => app.texts().includes("Custom"));
    expect(app.value("id:preview-viewport-height")).toBe("844");
    expect(app.shows("id:preview-viewport-resize-badge")).toBe(false);

    await setViewportInputs(app, 800, 400);
    await app.press("id:preview-viewport-lock");
    await app.waitUntil(
      () => app.accessibility("id:preview-viewport-lock")?.label === "Unlock viewport aspect ratio",
    );
    const lockedHost = app.layout("id:preview-viewport-host")!;
    const lockedFrame = app.layout("id:preview-viewport-frame")!;
    const lockedScale = lockedFrame.width / 800;
    const lockedExpected = resizePreviewViewportFromRail(
      { width: 800, height: 400 },
      { x: 20, y: 0 },
      resolvePreviewViewportResizeArea({ width: lockedHost.width, height: lockedHost.height }),
      lockedScale,
      "east",
      2,
    );
    expect(lockedExpected.width).toBe(840);
    expect(lockedExpected.height).toBe(420);
    await app.drag("id:preview-viewport-resize-east", { x: 20, y: 0 });
    await app.waitUntil(
      () =>
        app.value("id:preview-viewport-width") === "840" &&
        app.value("id:preview-viewport-height") === "420",
    );
    await waitForFrameRatio(app, 2);

    await app.press("id:preview-viewport-lock");
    await app.waitUntil(
      () => app.accessibility("id:preview-viewport-lock")?.label === "Lock viewport aspect ratio",
    );
    await setViewportInputs(app, 800, 400);
    await app.drag("id:preview-viewport-resize-east", { x: -1000, y: 0 });
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "240" && app.value("id:preview-viewport-height") === "400",
    );
    expect(app.shows("id:preview-viewport-resize-east")).toBe(true);
    await expectHandlesInside(app, app.layout("id:preview-viewport-host")!);
    expect(app.shows("id:preview-page")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("resizes the viewport from focused handles with arrow keys and aspect lock", async () => {
  const app = await openPreview();
  try {
    await openPage(app);
    await setViewportInputs(app, 800, 400);
    for (let index = 0; index < 4; index++) await app.keyboard.press("Tab");

    await app.keyboard.press("ArrowUp");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "800" && app.value("id:preview-viewport-height") === "410",
    );
    await app.keyboard.press("Shift+ArrowDown");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "800" && app.value("id:preview-viewport-height") === "360",
    );
    await app.keyboard.press("ArrowLeft");
    await app.keyboard.press("alt+ArrowUp");
    await app.keyboard.press("Enter");
    expect(app.value("id:preview-viewport-width")).toBe("800");
    expect(app.value("id:preview-viewport-height")).toBe("360");

    await app.keyboard.press("Tab");
    await app.keyboard.press("ArrowRight");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "810" && app.value("id:preview-viewport-height") === "360",
    );

    await setViewportInputs(app, 800, 400);
    await app.press("id:preview-viewport-lock");
    await app.waitUntil(
      () => app.accessibility("id:preview-viewport-lock")?.label === "Unlock viewport aspect ratio",
    );
    await app.type("id:preview-viewport-height", "0");
    await app.keyboard.press("Backspace");
    for (let index = 0; index < 4; index++) await app.keyboard.press("Tab");

    await app.keyboard.press("ArrowUp");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "820" && app.value("id:preview-viewport-height") === "410",
    );
    await app.keyboard.press("Shift+ArrowUp");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "920" && app.value("id:preview-viewport-height") === "460",
    );
    await app.keyboard.press("ArrowDown");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "900" && app.value("id:preview-viewport-height") === "450",
    );
    await waitForFrameRatio(app, 2);
    expect(app.shows("id:preview-page")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("keeps handles inside a narrow fitted viewport and maps drags through the layout scale", async () => {
  const app = await openPreview({ width: 390, height: 844 });
  try {
    await openPage(app);
    await app.press("id:preview-viewport-preset");
    await app.waitFor("text:iPhone SE");
    await app.press("text:iPhone SE");
    await app.waitUntil(
      () => app.value("id:preview-viewport-width") === "375" && app.value("id:preview-viewport-height") === "667",
    );
    const host = await waitForLayout(app, "id:preview-viewport-host");
    const frame = await waitForFrameRatio(app, 375 / 667);
    expect(frame.width).toBeLessThan(375);
    await expectHandlesInside(app, host);
    const toolbar = await waitForLayout(app, "id:preview-viewport-toolbar");
    expect(toolbar.clipped).toBe(false);
    for (const direction of RESIZE_HANDLE_DIRECTIONS) {
      const box = await waitForLayout(app, `id:preview-viewport-resize-${direction}`);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    }

    const scale = frame.width / 375;
    const available = resolvePreviewViewportResizeArea({ width: host.width, height: host.height });
    const pointer = { x: 15, y: 15 };
    const expected = resizePreviewViewportFromRail(
      { width: 375, height: 667 },
      pointer,
      available,
      scale,
      "southeast",
    );
    await app.drag("id:preview-viewport-resize-southeast", pointer);
    await app.waitUntil(
      () =>
        app.value("id:preview-viewport-width") === String(expected.width) &&
        app.value("id:preview-viewport-height") === String(expected.height),
    );
    await waitForFrameRatio(app, expected.width / expected.height);
    await expectHandlesInside(app, app.layout("id:preview-viewport-host")!);

    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(
      () =>
        app.value("id:preview-viewport-width") === String(expected.height) &&
        app.value("id:preview-viewport-height") === String(expected.width),
    );
    const rotated = await waitForFrameRatio(app, expected.height / expected.width);
    expect(rotated.width).toBeLessThanOrEqual(390);
    await expectHandlesInside(app, app.layout("id:preview-viewport-host")!);

    await app.setViewport(960, 900);
    await app.waitUntil(() => {
      const widePreset = app.layout("id:preview-viewport-preset");
      const wideInput = app.layout("id:preview-viewport-width");
      return (
        widePreset !== null &&
        wideInput !== null &&
        Math.abs(wideInput.y - widePreset.y) < 1
      );
    });
    await expectHandlesInside(app, await waitForLayout(app, "id:preview-viewport-host"));
  } finally {
    app.dispose();
  }
});

test("tears down resize handles and transient drag state on disconnect, permission loss and thread switch", async () => {
  const app = await openPreview();
  try {
    await openPage(app);
    await setViewportInputs(app, 800, 600);
    await app.waitFor("id:preview-viewport-resize-east");
    await app.dragAndHold("id:preview-viewport-resize-east", { x: 30, y: 0 });
    await app.waitUntil(() => app.value("id:preview-viewport-width") === "860");
    expect(app.shows("id:preview-viewport-resize-badge")).toBe(true);

    await app.press("id:network");
    await app.waitUntil(
      () =>
        !app.shows("id:preview-page") &&
        !app.shows("id:preview-viewport-resize-east") &&
        !app.shows("id:preview-viewport-resize-badge"),
    );
    expect(app.texts().some((text) => text.includes("Preview disconnected"))).toBe(true);
    await app.drop();

    await app.press("id:network");
    await app.waitFor("id:preview-address");
    expect(app.shows("id:preview-page")).toBe(false);
    expect(app.shows("id:preview-viewport-resize-east")).toBe(false);
    await app.type("id:preview-address", "localhost:3000");
    await app.press("id:preview-go");
    await app.waitFor("id:preview-page");
    await setViewportInputs(app, 800, 600);
    await app.waitFor("id:preview-viewport-resize-east");

    await app.press("id:grant");
    await app.waitUntil(
      () =>
        !app.shows("id:preview-page") &&
        !app.shows("id:preview-viewport-resize-east") &&
        !app.shows("id:preview-viewport-resize-badge"),
    );
    expect(app.texts().some((text) => text.includes("preview:operate"))).toBe(true);
    await app.press("id:grant");
    await app.waitFor("id:preview-address");
    expect(app.shows("id:preview-page")).toBe(false);
    expect(app.shows("id:preview-viewport-resize-east")).toBe(false);

    await app.type("id:preview-address", "localhost:3000");
    await app.press("id:preview-go");
    await app.waitFor("id:preview-page");
    await setViewportInputs(app, 800, 600);
    await app.waitFor("id:preview-viewport-resize-east");
    await app.press("id:switch");
    await app.waitUntil(
      () =>
        !app.shows("id:preview-page") &&
        !app.shows("id:preview-viewport-resize-east") &&
        !app.shows("id:preview-viewport-resize-badge"),
    );
    expect(app.texts().some((text) => text.includes("Loading…"))).toBe(false);
  } finally {
    app.dispose();
  }
});


test("restores viewport preferences per thread across reloads without reopening URLs or scripts", async () => {
  const keyA = previewViewportPreferenceStorageKey("env", "a");
  const keyB = previewViewportPreferenceStorageKey("env", "b");
  const app = await openPreview({ storage: {} });
  let savedStorage: Record<string, string>;
  try {
    await openPage(app);
    await setViewportInputs(app, 1280, 720);
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[keyA] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === 1280 &&
        preference.viewport.height === 720 &&
        preference.aspectRatio === null
      );
    });
    await app.press("id:preview-viewport-lock");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[keyA] ?? null);
      return (
        preference?.aspectRatio !== null &&
        preference?.aspectRatio !== undefined &&
        Math.abs(preference.aspectRatio - 1280 / 720) < 0.000001
      );
    });
    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[keyA] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === 720 &&
        preference.viewport.height === 1280 &&
        preference.aspectRatio !== null &&
        Math.abs(preference.aspectRatio - 720 / 1280) < 0.000001
      );
    });

    const rawA = app.storage()[keyA] ?? "";
    for (const forbidden of [
      "localhost:3000",
      "10.0.0.2",
      "evil.example",
      "7319",
      "http://",
      "preview:operate",
    ]) {
      expect(rawA.includes(forbidden)).toBe(false);
    }

    await app.press("id:switch");
    await app.waitFor("id:preview-address");
    expect(app.shows("id:preview-page")).toBe(false);
    await openPage(app);
    await app.waitUntil(() => app.texts().includes("Responsive"));
    await app.press("id:preview-viewport-preset");
    await app.waitFor("text:iPhone 12 Pro");
    await app.press("text:iPhone 12 Pro");
    await app.press("id:preview-viewport-lock");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[keyB] ?? null);
      return (
        preference?.viewport._tag === "preset" &&
        preference.viewport.presetId === "iphone-12-pro" &&
        preference.viewport.width === 390 &&
        preference.viewport.height === 844 &&
        preference.aspectRatio !== null &&
        Math.abs(preference.aspectRatio - 390 / 844) < 0.000001
      );
    });
    savedStorage = { ...app.storage() };
    expect(Object.keys(savedStorage).sort()).toEqual([keyA, keyB].sort());
    for (const value of Object.values(savedStorage)) {
      expect(value.includes("localhost")).toBe(false);
      expect(value.includes("http://")).toBe(false);
      expect(value.includes("evil.example")).toBe(false);
      expect(value.includes("7319")).toBe(false);
    }
  } finally {
    app.dispose();
  }

  const reopened = await openPreview({ storage: savedStorage });
  try {
    expect(reopened.value("id:preview-address")).toBe("");
    expect(reopened.shows("id:preview-page")).toBe(false);
    expect(reopened.shows("id:preview-viewport-toolbar")).toBe(false);
    await openPage(reopened);
    await reopened.waitUntil(
      () =>
        reopened.value("id:preview-viewport-width") === "720" &&
        reopened.value("id:preview-viewport-height") === "1280",
    );
    expect(reopened.accessibility("id:preview-viewport-lock")?.label).toBe(
      "Unlock viewport aspect ratio",
    );

    await reopened.press("id:switch");
    await reopened.waitFor("id:preview-address");
    expect(reopened.shows("id:preview-page")).toBe(false);
    await openPage(reopened);
    await reopened.waitUntil(
      () =>
        reopened.value("id:preview-viewport-width") === "390" &&
        reopened.value("id:preview-viewport-height") === "844",
    );
    expect(reopened.texts()).toContain("iPhone 12 Pro");
    expect(reopened.accessibility("id:preview-viewport-lock")?.label).toBe(
      "Unlock viewport aspect ratio",
    );

    await reopened.press("id:preview-viewport-fit");
    await reopened.waitUntil(() => reopened.storage()[keyB] === undefined);
    await reopened.waitUntil(() => reopened.texts().includes("Responsive"));
    expect(reopened.storage()[keyA]).toBeDefined();
  } finally {
    reopened.dispose();
  }
});

test("persists viewport changes only on explicit input, drag release, lock, rotate and Fit", async () => {
  const key = previewViewportPreferenceStorageKey("env", "a");
  const app = await openPreview({ storage: {} });
  try {
    await openPage(app);
    expect(app.storage()[key]).toBeUndefined();

    await app.clear("id:preview-viewport-width");
    await app.type("id:preview-viewport-width", "1024");
    await app.waitUntil(() => app.value("id:preview-viewport-width") === "1024");
    expect(app.storage()[key]).toBeUndefined();
    await app.submit("id:preview-viewport-width");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[key] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === 1024 &&
        preference.aspectRatio === null
      );
    });

    await setViewportInputs(app, 800, 600);
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[key] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === 800 &&
        preference.viewport.height === 600 &&
        preference.aspectRatio === null
      );
    });
    await waitForFrameRatio(app, 800 / 600);

    const storedAfterCommit = app.storage()[key];
    await app.dragAndHold("id:preview-viewport-resize-east", { x: 40, y: 0 });
    await app.waitUntil(() => app.value("id:preview-viewport-width") !== "800");
    const draggedWidth = Number(app.value("id:preview-viewport-width"));
    expect(app.storage()[key]).toBe(storedAfterCommit);
    await app.drop();
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[key] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === draggedWidth &&
        preference.viewport.height === 600
      );
    });

    await app.press("id:preview-viewport-lock");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[key] ?? null);
      return (
        preference?.aspectRatio !== null &&
        preference?.aspectRatio !== undefined &&
        Math.abs(preference.aspectRatio - draggedWidth / 600) < 0.000001
      );
    });
    await app.press("id:preview-viewport-rotate");
    await app.waitUntil(() => {
      const preference = parsePreviewViewportPreference(app.storage()[key] ?? null);
      return (
        preference?.viewport._tag === "freeform" &&
        preference.viewport.width === 600 &&
        preference.viewport.height === draggedWidth &&
        preference.aspectRatio !== null &&
        Math.abs(preference.aspectRatio - 600 / draggedWidth) < 0.000001
      );
    });

    await app.press("id:preview-viewport-fit");
    await app.waitUntil(() => app.storage()[key] === undefined);
    await app.waitUntil(() => app.texts().includes("Responsive"));
    expect(app.shows("id:preview-viewport-resize-east")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("falls back safely from corrupt viewport storage while preserving other threads", async () => {
  const keyA = previewViewportPreferenceStorageKey("env", "a");
  const keyB = previewViewportPreferenceStorageKey("env", "b");
  const validB = serializePreviewViewportPreference({
    viewport: { _tag: "preset", width: 375, height: 667, presetId: "iphone-se" },
    aspectRatio: null,
  })!;
  const app = await openPreview({
    storage: {
      [keyA]: "{bad json",
      [keyB]: validB,
    },
  });
  try {
    await openPage(app);
    const host = await waitForLayout(app, "id:preview-viewport-host");
    const initialFrame = await waitForLayout(app, "id:preview-viewport-frame");
    expect(Math.abs(initialFrame.width - host.width)).toBeLessThan(1.5);
    expect(Math.abs(initialFrame.height - host.height)).toBeLessThan(1.5);
    expect(app.texts()).toContain("Responsive");
    expect(app.shows("id:preview-viewport-resize-east")).toBe(false);

    await app.press("id:switch");
    await app.waitFor("id:preview-address");
    await openPage(app);
    await app.waitUntil(
      () =>
        app.value("id:preview-viewport-width") === "375" &&
        app.value("id:preview-viewport-height") === "667",
    );
    expect(app.texts()).toContain("iPhone SE");
    await waitForFrameRatio(app, 375 / 667);
  } finally {
    app.dispose();
  }
});
