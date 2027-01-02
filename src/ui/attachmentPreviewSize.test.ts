import { expect, open, test } from "nsh/test";

import { previewDialogSize, resizePreviewDialog } from "./attachmentPreviewSize";

const desktop = { width: 1440, height: 900 };

test("attachment preview starts at 86% on desktop and nearly full width on mobile", () => {
  expect(previewDialogSize(desktop, null, false)).toEqual({ width: 1238, height: 774 });
  expect(previewDialogSize({ width: 390, height: 844 }, null, false)).toEqual({
    width: 367, height: 726,
  });
  expect(previewDialogSize({ width: 480, height: 300 }, null, false)).toEqual({
    width: 451, height: 282,
  });
});

test("maximizing preserves the default or custom size for restore", () => {
  const custom = { width: 820, height: 590 };
  for (const size of [null, custom]) {
    expect(previewDialogSize(desktop, size, true)).toEqual({ width: 1382, height: 846 });
    expect(previewDialogSize(desktop, size, false)).toEqual(size ?? { width: 1238, height: 774 });
  }
});

test("the centered corner follows the drag from the displayed size, including maximized", () => {
  const start = previewDialogSize(desktop, null, true);
  expect(resizePreviewDialog(desktop, start, -40, -12)).toEqual({ width: 1302, height: 822 });
  expect(resizePreviewDialog(desktop, start, -500, 30)).toEqual({ width: 520, height: 846 });
  expect(resizePreviewDialog(desktop, start, 30, -500)).toEqual({ width: 1382, height: 320 });
});

test("shrinking the window clamps the preview without losing the preferred size", () => {
  const custom = { width: 1100, height: 720 };
  expect(previewDialogSize({ width: 800, height: 600 }, custom, false)).toEqual({
    width: 768, height: 564,
  });
  expect(previewDialogSize({ width: 320, height: 280 }, custom, false)).toEqual({
    width: 301, height: 263,
  });
  expect(previewDialogSize(desktop, custom, false)).toEqual(custom);
});

test("the preview grip, F and toolbar share a size until the dialog closes", async () => {
  const app = await open("./chatComposerTheme.fixture.tsx", { platform: "linux", ...desktop });
  const opener = "id:composer-preview-image-att-img-1";
  const body = () => app.layout("id:attachment-preview-image-scroll")!;
  await app.press(opener);
  const initial = body();
  expect(initial.width).toBeGreaterThan(1100);
  expect(initial.height).toBeGreaterThan(600);
  await app.keyboard.press("f");
  const large = body();
  expect(large.width).toBeGreaterThan(initial.width);
  expect(large.height).toBeGreaterThan(initial.height);
  await app.drag("id:attachment-preview-resize", { x: -100, y: -80 });
  const resized = body();
  expect(resized.width).toBe(large.width - 200);
  expect(resized.height).toBe(large.height - 160);
  await app.press("id:attachment-preview-maximize");
  expect(body()).toEqual(large);
  await app.keyboard.press("f");
  expect(body()).toEqual(resized);
  await app.press("id:attachment-preview-close");
  await app.press(opener);
  expect(body()).toEqual(initial);
});

test("narrow previews keep both window controls in the title row and hide the grip", async () => {
  const app = await open("./chatComposerTheme.fixture.tsx", { platform: "linux", width: 320, height: 480 });
  await app.press("id:composer-preview-image-att-img-1");
  expect(app.layout("id:attachment-preview-resize")).toBeNull();
  const close = app.layout("id:attachment-preview-close")!;
  const toggle = app.layout("id:attachment-preview-maximize")!;
  const zoom = app.layout("id:attachment-preview-zoom-in")!;
  expect(close.x + close.width).toBeLessThan(320);
  expect(toggle.x + toggle.width).toBeLessThanOrEqual(close.x);
  expect(close.y + close.height).toBeLessThan(zoom.y);
  await app.press("id:attachment-preview-maximize");
  await app.press("id:attachment-preview-close");
});
