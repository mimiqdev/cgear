import { describe, expect, test } from "nsh/test";

import {
  MIN_VISIBLE_HEIGHT,
  isSoftwareKeyboardOpen,
  resolveKeyboardBottomInset,
} from "./keyboardInset";

describe("isSoftwareKeyboardOpen", () => {
  test("returns false for missing, zero, negative, or non-finite keyboard heights", () => {
    expect(isSoftwareKeyboardOpen(null)).toBe(false);
    expect(isSoftwareKeyboardOpen(undefined)).toBe(false);
    expect(isSoftwareKeyboardOpen({ height: 0 })).toBe(false);
    expect(isSoftwareKeyboardOpen({ height: -120 })).toBe(false);
    expect(isSoftwareKeyboardOpen({ height: Number.NaN })).toBe(false);
    expect(isSoftwareKeyboardOpen({ height: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isSoftwareKeyboardOpen({ height: Number.NEGATIVE_INFINITY })).toBe(false);
  });

  test("returns true for positive finite keyboard heights", () => {
    expect(isSoftwareKeyboardOpen({ height: 1 })).toBe(true);
    expect(isSoftwareKeyboardOpen({ height: 320 })).toBe(true);
    expect(isSoftwareKeyboardOpen({ height: 0.5 })).toBe(true);
  });
});

describe("resolveKeyboardBottomInset", () => {
  test("returns 0 when keyboard is closed, missing, negative, or non-finite", () => {
    const viewport = { width: 1024, height: 820 };
    expect(resolveKeyboardBottomInset(null, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset(undefined, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: 0, duration: 250 }, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: -40 }, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: Number.NaN }, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: Number.POSITIVE_INFINITY }, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: Number.NEGATIVE_INFINITY }, viewport)).toBe(0);
    expect(resolveKeyboardBottomInset({ height: 0.4 }, viewport)).toBe(0);
  });

  test("returns rounded keyboard height when enough viewport remains visible", () => {
    expect(resolveKeyboardBottomInset({ height: 320, duration: 250 }, { width: 1024, height: 820 })).toBe(320);
    expect(resolveKeyboardBottomInset({ height: 320.6 }, { width: 1024, height: 820 })).toBe(321);
  });

  test("clamps extreme keyboard height so MIN_VISIBLE_HEIGHT remains visible", () => {
    expect(MIN_VISIBLE_HEIGHT).toBe(160);
    expect(resolveKeyboardBottomInset({ height: 750 }, { width: 1024, height: 820 })).toBe(660);
    expect(resolveKeyboardBottomInset({ height: 320 }, { width: 390, height: 120 })).toBe(0);
  });

  test("returns raw rounded positive height when viewport is missing or invalid", () => {
    expect(resolveKeyboardBottomInset({ height: 320 }, null)).toBe(320);
    expect(resolveKeyboardBottomInset({ height: 320.6 }, undefined)).toBe(321);
    expect(resolveKeyboardBottomInset({ height: 320 }, { width: 1024, height: 0 })).toBe(320);
    expect(resolveKeyboardBottomInset({ height: 320 }, { width: 1024, height: Number.NaN })).toBe(320);
  });
});
