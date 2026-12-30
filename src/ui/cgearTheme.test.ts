import { setTheme } from "nsh";
import { describe, expect, test } from "nsh/test";

import {
  CGEAR_CHROME,
  CGEAR_THEME,
  cgearChamferFrameStyles,
  cgearChamferStyle,
  chamferClipPath,
  contextMeterColor,
  countThreadStatuses,
  formatContextMeterTooltip,
  formatLcdClock,
  formatThreadCountsTooltip,
  litSegments,
  themeForStyle,
} from "./cgearTheme";

describe("C-Gear theme", () => {
  test("NSH reads every C-Gear token in both appearances", () => {
    // setTheme throws a TypeError naming any value it cannot read.
    expect(() => setTheme(CGEAR_THEME)).not.toThrow();
    setTheme(null);
  });

  test("Clean restores the built-in theme", () => {
    expect(themeForStyle("clean")).toBe(null);
    expect(themeForStyle("cgear")).toBe(CGEAR_THEME);
  });

  test("light and dark define the same tokens", () => {
    const light = Object.keys(CGEAR_THEME.cssVars.light ?? {}).sort();
    const dark = Object.keys(CGEAR_THEME.cssVars.dark ?? {}).sort();
    expect(dark).toEqual(light);
  });

  test("chamfer helpers emit single-corner 45-degree cuts only under C-Gear", () => {
    expect(chamferClipPath(8)).toBe(
      "polygon(0 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%)",
    );
    expect(chamferClipPath(8, "top-left")).toBe(
      "polygon(8px 0, 100% 0, 100% 100%, 0 100%, 0 8px)",
    );

    const cgearFrame = cgearChamferFrameStyles("cgear", 8);
    expect(cgearFrame.outer).toEqual({
      padding: 1,
      borderRadius: 0,
      clipPath: chamferClipPath(8),
    });
    expect(cgearFrame.inner).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(7.4),
    });

    const topLeftFrame = cgearChamferFrameStyles("cgear", 8, 1, "top-left");
    expect(topLeftFrame.outer).toEqual({
      padding: 1,
      borderRadius: 0,
      clipPath: chamferClipPath(8, "top-left"),
    });
    expect(topLeftFrame.inner).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(7.4, "top-left"),
    });

    expect(cgearChamferFrameStyles("clean", 8)).toEqual({ outer: {}, inner: {} });
    expect(cgearChamferStyle("cgear", 4)).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(4),
    });
    expect(cgearChamferStyle("cgear", 4, "top-left")).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(4, "top-left"),
    });
    expect(cgearChamferStyle("clean", 4)).toEqual({});
  });
});

describe("C-Gear readouts", () => {
  test("thread counts skip archived and settled threads and break down active statuses", () => {
    const counts = countThreadStatuses([
      { status: "running", archivedAt: null },
      { status: "running", archivedAt: "2026-12-01T00:00:00Z" },
      { status: "idle", archivedAt: null, settledOverride: "settled" },
      { status: "running", archivedAt: null, settledOverride: "settled" },
      { status: "idle", archivedAt: null, settledOverride: "active" },
      { status: "waiting_approval" },
      { status: "error" },
      { status: "interrupted" },
      { status: "idle" },
    ]);
    expect(counts).toEqual({ running: 1, needs: 1, failed: 2, idle: 2, total: 6 });
    expect(formatThreadCountsTooltip(counts)).toBe("1 running · 1 waiting · 2 failed · 2 idle");
  });

  test("context meter color shifts from lcd to amber at 75% and red at 90%", () => {
    const dark = CGEAR_CHROME.dark;
    expect(contextMeterColor(dark, null)).toBe(dark.lcd);
    expect(contextMeterColor(dark, 0)).toBe(dark.lcd);
    expect(contextMeterColor(dark, 74)).toBe(dark.lcd);
    expect(contextMeterColor(dark, 75)).toBe(dark.amber);
    expect(contextMeterColor(dark, 89)).toBe(dark.amber);
    expect(contextMeterColor(dark, 90)).toBe(dark.red);
    expect(contextMeterColor(dark, 100)).toBe(dark.red);
  });

  test("context meter tooltip formats exact usage or fallback states", () => {
    expect(formatContextMeterTooltip(null, null, null)).toBe("No active context usage");
    expect(formatContextMeterTooltip(null, 1_000_000, null)).toBe("No active context usage");
    expect(formatContextMeterTooltip(450_000, 1_000_000, 45)).toBe("450k / 1M tokens (45%)");
    expect(formatContextMeterTooltip(12_400, null, null)).toBe("12.4k tokens used (context window unknown)");
  });

  test("the meter lights one cell for any running thread and never overflows", () => {
    expect(litSegments(0, 10, 12)).toBe(0);
    expect(litSegments(1, 100, 12)).toBe(1);
    expect(litSegments(3, 4, 12)).toBe(9);
    expect(litSegments(9, 4, 12)).toBe(12);
    expect(litSegments(2, 0, 12)).toBe(0);
  });

  test("the LCD clock uses a 12-hour face", () => {
    expect(formatLcdClock(new Date(2026, 11, 29, 0, 5))).toEqual({ time: "12:05", meridiem: "AM" });
    expect(formatLcdClock(new Date(2026, 11, 29, 12, 0))).toEqual({ time: "12:00", meridiem: "PM" });
    expect(formatLcdClock(new Date(2026, 11, 29, 16, 13))).toEqual({ time: "4:13", meridiem: "PM" });
  });
});
