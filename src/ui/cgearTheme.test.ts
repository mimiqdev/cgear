import { setTheme } from "nsh";
import { describe, expect, test } from "nsh/test";

import {
  CGEAR_THEME,
  cgearChamferFrameStyles,
  cgearChamferStyle,
  chamferClipPath,
  countThreadStatuses,
  formatLcdClock,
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

  test("chamfer helpers emit 45-degree cut corners only under C-Gear", () => {
    expect(chamferClipPath(8)).toBe(
      "polygon(0 8px, 8px 0, calc(100% - 8px) 0, 100% 8px, 100% calc(100% - 8px), calc(100% - 8px) 100%, 8px 100%, 0 calc(100% - 8px))",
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

    expect(cgearChamferFrameStyles("clean", 8)).toEqual({ outer: {}, inner: {} });
    expect(cgearChamferStyle("cgear", 4)).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(4),
    });
    expect(cgearChamferStyle("clean", 4)).toEqual({});
  });
});

describe("C-Gear readouts", () => {
  test("thread counts skip archived threads and group stopped ones", () => {
    const counts = countThreadStatuses([
      { status: "running", archivedAt: null },
      { status: "running", archivedAt: "2026-12-01T00:00:00Z" },
      { status: "waiting_approval" },
      { status: "error" },
      { status: "interrupted" },
      { status: "idle" },
    ]);
    expect(counts).toEqual({ running: 1, needs: 1, failed: 2, total: 5 });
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
