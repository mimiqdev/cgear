import { test, expect, open, type App } from "nsh/test";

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
