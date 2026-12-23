import { describe, expect, test } from "nsh/test";

import type { TerminalStorageLike } from "./terminalPanes";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  normalizeTerminalFontSize,
  readTerminalFontSize,
  stepTerminalFontSize,
  terminalLineHeightForFontSize,
  writeTerminalFontSize,
} from "./terminalFont";

function createStorage(initial?: Record<string, string>) {
  const data = new Map(Object.entries(initial ?? {}));
  return {
    data,
    storage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    } satisfies TerminalStorageLike,
  };
}

describe("terminal font size normalization", () => {
  test("uses the C-Gear 13pt baseline and T3 terminal bounds", () => {
    expect(TERMINAL_FONT_SIZE_STORAGE_KEY).toBe("cgear.ui.terminalFontSize");
    expect(DEFAULT_TERMINAL_FONT_SIZE).toBe(13);
    expect(DEFAULT_TERMINAL_LINE_HEIGHT).toBe(18);
    expect(MIN_TERMINAL_FONT_SIZE).toBe(8);
    expect(MAX_TERMINAL_FONT_SIZE).toBe(20);
    expect(TERMINAL_FONT_SIZE_STEP).toBe(1);
    expect(terminalLineHeightForFontSize(DEFAULT_TERMINAL_FONT_SIZE)).toBe(18);
  });

  test("clamps, rounds and tolerates malformed values", () => {
    expect(normalizeTerminalFontSize(13)).toBe(13);
    expect(normalizeTerminalFontSize(8)).toBe(8);
    expect(normalizeTerminalFontSize(20)).toBe(20);
    expect(normalizeTerminalFontSize(7)).toBe(8);
    expect(normalizeTerminalFontSize(0)).toBe(8);
    expect(normalizeTerminalFontSize(-40)).toBe(8);
    expect(normalizeTerminalFontSize(21)).toBe(20);
    expect(normalizeTerminalFontSize(999)).toBe(20);
    expect(normalizeTerminalFontSize(13.4)).toBe(13);
    expect(normalizeTerminalFontSize(13.6)).toBe(14);
    expect(normalizeTerminalFontSize("16")).toBe(16);
    expect(normalizeTerminalFontSize(" 18 ")).toBe(18);
    expect(normalizeTerminalFontSize("14.6")).toBe(15);
    for (const invalid of [
      undefined,
      null,
      "",
      "   ",
      "not-a-number",
      "{bad json",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      true,
      {},
    ]) {
      expect(normalizeTerminalFontSize(invalid)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    }
  });

  test("steps toward each bound without escaping it", () => {
    expect(stepTerminalFontSize(13, 1)).toBe(14);
    expect(stepTerminalFontSize(13, -1)).toBe(12);
    expect(stepTerminalFontSize(20, 1)).toBe(20);
    expect(stepTerminalFontSize(19.6, 1)).toBe(20);
    expect(stepTerminalFontSize(8, -1)).toBe(8);
    expect(stepTerminalFontSize(8.4, -1)).toBe(8);
    expect(stepTerminalFontSize(Number.NaN, 1)).toBe(14);
    expect(stepTerminalFontSize(Number.NaN, -1)).toBe(12);
  });

  test("derives row height from the baseline ratio and scales with font size", () => {
    expect(terminalLineHeightForFontSize(8)).toBe(11);
    expect(terminalLineHeightForFontSize(13)).toBe(18);
    expect(terminalLineHeightForFontSize(16)).toBe(22);
    expect(terminalLineHeightForFontSize(20)).toBe(28);
    expect(terminalLineHeightForFontSize(999)).toBe(28);
    expect(terminalLineHeightForFontSize(Number.NaN)).toBe(18);
  });
});

describe("terminal font local preference", () => {
  test("reads missing, valid, clamped and malformed stored values", () => {
    expect(readTerminalFontSize(undefined)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    expect(readTerminalFontSize(createStorage().storage)).toBe(
      DEFAULT_TERMINAL_FONT_SIZE,
    );
    expect(
      readTerminalFontSize(
        createStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: "16" }).storage,
      ),
    ).toBe(16);
    expect(
      readTerminalFontSize(
        createStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: " 14.6 " }).storage,
      ),
    ).toBe(15);
    expect(
      readTerminalFontSize(
        createStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: "999" }).storage,
      ),
    ).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(
      readTerminalFontSize(
        createStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: "0" }).storage,
      ),
    ).toBe(MIN_TERMINAL_FONT_SIZE);
    for (const invalid of ["", "   ", "abc", "{bad json", "NaN", "Infinity"]) {
      expect(
        readTerminalFontSize(
          createStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: invalid }).storage,
        ),
      ).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    }
  });

  test("writes normalized values and survives storage failures", () => {
    const { data, storage } = createStorage();
    expect(writeTerminalFontSize(storage, 16.4)).toBe(16);
    expect(data.get(TERMINAL_FONT_SIZE_STORAGE_KEY)).toBe("16");
    expect(writeTerminalFontSize(storage, 999)).toBe(20);
    expect(data.get(TERMINAL_FONT_SIZE_STORAGE_KEY)).toBe("20");
    expect(writeTerminalFontSize(undefined, 12)).toBe(12);

    const throwingRead: TerminalStorageLike = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => undefined,
    };
    expect(readTerminalFontSize(throwingRead)).toBe(DEFAULT_TERMINAL_FONT_SIZE);

    const throwingWrite: TerminalStorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
    };
    expect(writeTerminalFontSize(throwingWrite, 15)).toBe(15);
  });
});
