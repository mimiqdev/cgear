import { describe, expect, test } from "nsh/test";

import {
  buildTerminalFindContext,
  findTerminalMatches,
  formatTerminalFindCount,
  reconcileTerminalFindResult,
  searchTerminalFind,
  stepTerminalFindIndex,
  stepTerminalFindResult,
} from "./terminalFind";

describe("terminal find matching", () => {
  test("matches case-insensitively on every row with occurrence indexes", () => {
    const lines = [
      "Deploy the Deployment",
      "nothing here",
      'Add "use client" at the top',
      "fifth needle again",
    ];
    expect(findTerminalMatches(lines, "deploy")).toEqual([
      { row: 0, index: 0, offset: 0, length: 6 },
      { row: 0, index: 1, offset: 11, length: 6 },
    ]);
    expect(findTerminalMatches(lines, "NEEDLE")).toEqual([
      { row: 3, index: 0, offset: 6, length: 6 },
    ]);
    expect(findTerminalMatches(lines, "“use client”")).toEqual([
      { row: 2, index: 0, offset: 4, length: 12 },
    ]);
    expect(findTerminalMatches(lines, "use   client")).toEqual([
      { row: 2, index: 0, offset: 5, length: 10 },
    ]);
    expect(findTerminalMatches(lines, "")).toEqual([]);
    expect(findTerminalMatches(lines, "missing")).toEqual([]);
  });

  test("handles Unicode folding and non-overlapping occurrences", () => {
    expect(findTerminalMatches(["Le cafe\u0301 et le café"], "café")).toEqual([
      { row: 0, index: 0, offset: 3, length: 5 },
      { row: 0, index: 1, offset: 15, length: 4 },
    ]);
    expect(findTerminalMatches(["aaaa"], "aa")).toEqual([
      { row: 0, index: 0, offset: 0, length: 2 },
      { row: 0, index: 1, offset: 2, length: 2 },
    ]);
    expect(findTerminalMatches(["Visit İstanbul"], "istanbul")).toEqual([
      { row: 0, index: 0, offset: 6, length: 8 },
    ]);
    expect(findTerminalMatches(["Sure, I’ll check"], "i'll")).toEqual([
      { row: 0, index: 0, offset: 6, length: 4 },
    ]);
  });

  test("searches with the newest match active and steps around both ends", () => {
    const lines = ["alpha needle", "beta", "gamma NEEDLE", "delta needle"];
    const result = searchTerminalFind(lines, "needle");
    expect(result.matches).toHaveLength(3);
    expect(result.active).toBe(2);
    expect(formatTerminalFindCount(result.active, result.matches.length)).toBe("3/3");

    const next = stepTerminalFindResult(result, true);
    expect(next.active).toBe(0);
    expect(formatTerminalFindCount(next.active, next.matches.length)).toBe("1/3");
    const previous = stepTerminalFindResult(next, false);
    expect(previous.active).toBe(2);
    expect(formatTerminalFindCount(previous.active, previous.matches.length)).toBe("3/3");

    expect(stepTerminalFindIndex(0, 3, -1)).toBe(2);
    expect(stepTerminalFindIndex(2, 3, 1)).toBe(0);
    expect(formatTerminalFindCount(-1, 0)).toBe("0/0");
    expect(formatTerminalFindCount(0, 0)).toBe("0/0");
    expect(stepTerminalFindResult({ matches: [], active: -1 }, true)).toEqual({
      matches: [],
      active: -1,
    });
  });

  test("reconciles a refreshed snapshot around the current match", () => {
    const originalLines = ["first needle", "second line", "third needle"];
    const initial = searchTerminalFind(originalLines, "needle");
    const first = stepTerminalFindResult(initial, false);
    expect(first.active).toBe(0);

    const appended = reconcileTerminalFindResult(
      [...originalLines, "fourth needle"],
      "needle",
      first,
    );
    expect(appended.matches).toHaveLength(3);
    expect(appended.active).toBe(0);

    const removed = reconcileTerminalFindResult(
      ["first needle", "second line"],
      "needle",
      initial,
    );
    expect(removed.matches).toHaveLength(1);
    expect(removed.active).toBe(0);

    const replacement = reconcileTerminalFindResult(
      ["fresh needle only"],
      "needle",
      initial,
    );
    expect(replacement.matches).toHaveLength(1);
    expect(replacement.active).toBe(0);

    expect(reconcileTerminalFindResult([], "needle", initial)).toEqual({
      matches: [],
      active: -1,
    });
    expect(reconcileTerminalFindResult(originalLines, "", initial)).toEqual({
      matches: [],
      active: -1,
    });
  });
});

describe("terminal find context", () => {
  test("returns the active row and capped neighbors with one-based line numbers", () => {
    const lines = ["one", "two", "three needle here", "four", "five", "six"];
    const [match] = findTerminalMatches(lines, "needle");
    const context = buildTerminalFindContext(lines, match!, { radius: 1 });
    expect(context.map((line) => line.lineNumber)).toEqual([2, 3, 4]);
    expect(context.map((line) => line.active)).toEqual([false, true, false]);
    expect(context[0]).toMatchObject({ before: "two", matched: "", after: "" });
    expect(context[1]).toMatchObject({
      before: "three ",
      matched: "needle",
      after: " here",
    });
    expect(context[2]).toMatchObject({ before: "four", matched: "", after: "" });

    expect(buildTerminalFindContext(lines, null)).toEqual([]);
    expect(buildTerminalFindContext([], match!)).toEqual([]);
  });

  test("windows long active lines around the match without splitting surrogates", () => {
    const prefix = "a".repeat(200);
    const suffix = "z".repeat(200);
    const lines = [`${prefix} needle ${suffix}`, "context"];
    const [match] = findTerminalMatches(lines, "needle");
    const context = buildTerminalFindContext(lines, match!, {
      radius: 1,
      maxChars: 40,
    });
    const active = context.find((line) => line.active)!;
    expect(active.matched).toBe("needle");
    expect(active.truncatedStart).toBe(true);
    expect(active.truncatedEnd).toBe(true);
    expect(active.before.startsWith("…")).toBe(true);
    expect(active.after.endsWith("…")).toBe(true);
    expect(`${active.before}${active.matched}${active.after}`.length).toBe(42);

    const emoji = `😀${"x".repeat(30)}needle${"y".repeat(30)}`;
    const emojiLines = [emoji];
    const [emojiMatch] = findTerminalMatches(emojiLines, "needle");
    const emojiContext = buildTerminalFindContext(emojiLines, emojiMatch!, {
      radius: 0,
      maxChars: 20,
    });
    const activeEmoji = emojiContext[0]!;
    const display = `${activeEmoji.before}${activeEmoji.matched}${activeEmoji.after}`;
    expect(activeEmoji.matched).toBe("needle");
    expect(display).not.toContain("\ud83d");
    expect(display.includes("�")).toBe(false);
  });
});
