import { describe, expect, test } from "nsh/test";

import {
  buildFilesSearchRequest,
  buildSearchPreviewSegments,
  contentLineNumberColumnWidth,
  contentMatchCountsByPath,
  contentSearchFileCount,
  countTextLines,
  ENTRY_SEARCH_LIMIT,
  formatByteLength,
  groupContentMatches,
  IGNORED_FILES_LIMIT,
  LINE_NUMBER_COLUMN_PADDING,
  LINE_NUMBER_DIGIT_WIDTH,
  MIN_LINE_NUMBER_COLUMN_WIDTH,
  moveSearchHighlight,
  nextVisibleMatchWindow,
  normalizeSearchQuery,
  resolveLineSelection,
  resolveSearchHighlightIndex,
  SEARCH_LOAD_MORE_THRESHOLD,
  shouldLoadMoreContentMatches,
  splitSearchPath,
  visibleMatchWindowForSelection,
  VISIBLE_MATCH_WINDOW,
} from "./filesSearch";

describe("filesSearch request keys and options", () => {
  test("trims queries, allows empty ignored listings, and keys content options", () => {
    const options = { caseSensitive: false, wholeWord: false, regex: false };
    expect(normalizeSearchQuery("  needle  ")).toBe("needle");
    expect(buildFilesSearchRequest({ mode: "files", query: "   ", options })).toBeNull();
    expect(buildFilesSearchRequest({ mode: "content", query: "\t", options })).toBeNull();
    expect(ENTRY_SEARCH_LIMIT).toBe(80);
    expect(IGNORED_FILES_LIMIT).toBe(200);

    expect(buildFilesSearchRequest({ mode: "files", query: " side ", options })).toEqual({
      mode: "files",
      query: "side",
      key: JSON.stringify(["files", "side", null]),
      contentOptions: { caseSensitive: false, wholeWord: false, regex: false },
    });
    const ignoredEmpty = buildFilesSearchRequest({ mode: "ignored", query: "  ", options });
    expect(ignoredEmpty).toEqual({
      mode: "ignored",
      query: "",
      key: JSON.stringify(["ignored", "", null]),
      contentOptions: { caseSensitive: false, wholeWord: false, regex: false },
    });

    const content = buildFilesSearchRequest({
      mode: "content",
      query: "  foo  ",
      options: { caseSensitive: true, wholeWord: false, regex: true },
    });
    expect(content).toEqual({
      mode: "content",
      query: "foo",
      key: JSON.stringify(["content", "foo", [true, false, true]]),
      contentOptions: { caseSensitive: true, wholeWord: false, regex: true },
    });
    const toggled = buildFilesSearchRequest({
      mode: "content",
      query: "foo",
      options: { caseSensitive: true, wholeWord: true, regex: true },
    });
    expect(toggled?.key).not.toBe(content?.key);
  });
});

describe("search preview highlighting", () => {
  test("splits plain previews and merges overlapping or adjacent server ranges", () => {
    expect(buildSearchPreviewSegments("", [{ start: 0, end: 1 }])).toEqual([]);
    expect(buildSearchPreviewSegments("plain", undefined)).toEqual([
      { text: "plain", highlighted: false, start: 0, end: 5 },
    ]);
    expect(
      buildSearchPreviewSegments("abcdef", [
        { start: 1, end: 3 },
        { start: 2, end: 4 },
        { start: 4, end: 5 },
      ]),
    ).toEqual([
      { text: "a", highlighted: false, start: 0, end: 1 },
      { text: "bcde", highlighted: true, start: 1, end: 5 },
      { text: "f", highlighted: false, start: 5, end: 6 },
    ]);
  });

  test("uses wire UTF-16 offsets around astral characters", () => {
    const preview = "needle 😀 needle";
    expect(
      buildSearchPreviewSegments(preview, [
        { start: 0, end: 6 },
        { start: 10, end: 16 },
      ]),
    ).toEqual([
      { text: "needle", highlighted: true, start: 0, end: 6 },
      { text: " 😀 ", highlighted: false, start: 6, end: 10 },
      { text: "needle", highlighted: true, start: 10, end: 16 },
    ]);
  });

  test("clamps invalid, reversed, out-of-range, and excessive ranges defensively", () => {
    expect(
      buildSearchPreviewSegments("abc", [
        { start: -4, end: 2 },
        { start: 2, end: 99 },
        { start: 2, end: 1 },
        { start: Number.NaN, end: 3 },
        { start: 5, end: 9 },
      ]),
    ).toEqual([{ text: "abc", highlighted: true, start: 0, end: 3 }]);
    expect(buildSearchPreviewSegments("abcdef", [{ start: 4, end: 6 }])).toEqual([
      { text: "abcd", highlighted: false, start: 0, end: 4 },
      { text: "ef", highlighted: true, start: 4, end: 6 },
    ]);
    const long = "x".repeat(1_001);
    expect(buildSearchPreviewSegments(long, [{ start: 0, end: 3 }])).toEqual([
      { text: long, highlighted: false, start: 0, end: 1_001 },
    ]);
  });
});

describe("grouped content matches", () => {
  test("groups matches by file in first-match order and keeps flat result indexes", () => {
    const matches = [
      { path: "src/app.ts", line: 1 },
      { path: "README.md", line: 2 },
      { path: "src/app.ts", line: 3 },
      { path: "src/deep/index.ts", line: 7 },
      { path: "README.md", line: 5 },
    ];
    const groups = groupContentMatches(matches);
    expect(
      groups.map((group) => ({
        path: group.path,
        name: group.name,
        directory: group.directory,
        resultIndexes: group.matches.map((entry) => entry.resultIndex),
        lines: group.matches.map((entry) => entry.match.line),
        count: group.matches.length,
      })),
    ).toEqual([
      {
        path: "src/app.ts",
        name: "app.ts",
        directory: "src",
        resultIndexes: [0, 2],
        lines: [1, 3],
        count: 2,
      },
      {
        path: "README.md",
        name: "README.md",
        directory: "",
        resultIndexes: [1, 4],
        lines: [2, 5],
        count: 2,
      },
      {
        path: "src/deep/index.ts",
        name: "index.ts",
        directory: "src/deep",
        resultIndexes: [3],
        lines: [7],
        count: 1,
      },
    ]);
    expect(contentSearchFileCount(matches)).toBe(3);
    expect(groupContentMatches([])).toEqual([]);
  });

  test("splits root and nested paths without inventing directories", () => {
    expect(splitSearchPath("README.md")).toEqual({
      name: "README.md",
      directory: "",
    });
    expect(splitSearchPath("src/deep/index.ts")).toEqual({
      name: "index.ts",
      directory: "src/deep",
    });
  });

  test("counts full-result matches by file independently of the visible window", () => {
    const counts = contentMatchCountsByPath([
      { path: "a.ts" },
      { path: "b.ts" },
      { path: "a.ts" },
    ]);
    expect(counts.get("a.ts")).toBe(2);
    expect(counts.get("b.ts")).toBe(1);
    expect(counts.get("missing.ts")).toBeUndefined();
    expect(contentMatchCountsByPath([]).size).toBe(0);
  });

  test("sizes the line number gutter from the widest visible line", () => {
    expect(MIN_LINE_NUMBER_COLUMN_WIDTH).toBe(40);
    expect(LINE_NUMBER_DIGIT_WIDTH).toBe(7);
    expect(LINE_NUMBER_COLUMN_PADDING).toBe(4);
    expect(contentLineNumberColumnWidth([])).toBe(40);
    expect(contentLineNumberColumnWidth([{ line: 1 }, { line: 135 }])).toBe(40);
    expect(
      contentLineNumberColumnWidth([{ line: 7 }, { line: 99_999 }, { line: 42 }]),
    ).toBe(40);
    expect(
      contentLineNumberColumnWidth([{ line: 100_000 }, { line: 7 }]),
    ).toBe(46);
    expect(contentLineNumberColumnWidth([{ line: 1_234_567 }])).toBe(53);
    expect(
      contentLineNumberColumnWidth([
        { line: Number.NaN },
        { line: -12 },
        { line: 0 },
      ]),
    ).toBe(40);
  });

  test("windows content results in 100-match segments and grows for selection", () => {
    expect(VISIBLE_MATCH_WINDOW).toBe(100);
    expect(SEARCH_LOAD_MORE_THRESHOLD).toBe(80);
    expect(nextVisibleMatchWindow(100)).toBe(200);
    expect(nextVisibleMatchWindow(200)).toBe(300);
    expect(visibleMatchWindowForSelection(100, 0)).toBe(100);
    expect(visibleMatchWindowForSelection(100, 99)).toBe(100);
    expect(visibleMatchWindowForSelection(100, 100)).toBe(200);
    expect(visibleMatchWindowForSelection(200, 250)).toBe(350);
  });

  test("loads more content matches only near the scroll end with remaining results", () => {
    const base = {
      offsetY: 3020,
      viewportHeight: 700,
      contentHeight: 3800,
      visibleCount: 100,
      totalCount: 155,
    };
    expect(shouldLoadMoreContentMatches(base)).toBe(true);
    expect(shouldLoadMoreContentMatches({ ...base, offsetY: 2000 })).toBe(false);
    expect(shouldLoadMoreContentMatches({ ...base, offsetY: 2900 })).toBe(false);
    expect(shouldLoadMoreContentMatches({ ...base, offsetY: 3050 })).toBe(true);
    expect(
      shouldLoadMoreContentMatches({ ...base, visibleCount: 155, totalCount: 155 }),
    ).toBe(false);
    expect(shouldLoadMoreContentMatches({ ...base, viewportHeight: 0 })).toBe(false);
    expect(shouldLoadMoreContentMatches({ ...base, contentHeight: 0 })).toBe(false);
    expect(
      shouldLoadMoreContentMatches({ ...base, offsetY: Number.NaN }),
    ).toBe(false);
    expect(
      shouldLoadMoreContentMatches({ ...base, offsetY: 0, contentHeight: 721, threshold: 20 }),
    ).toBe(false);
    expect(
      shouldLoadMoreContentMatches({ ...base, offsetY: 0, contentHeight: 720, threshold: 20 }),
    ).toBe(true);
  });
});

describe("line navigation, highlight movement, and status labels", () => {
  test("resolves 1-based line selections with clamping and CRLF handling", () => {
    expect(countTextLines("")).toBe(1);
    expect(countTextLines("a\nb\n")).toBe(3);
    expect(resolveLineSelection("one\ntwo\nthree", 2)).toEqual({
      line: 2,
      start: 4,
      end: 7,
    });
    expect(resolveLineSelection("one\r\ntwo\r\nthree", 2)).toEqual({
      line: 2,
      start: 5,
      end: 8,
    });
    expect(resolveLineSelection("one\ntwo", 99)).toEqual({
      line: 2,
      start: 4,
      end: 7,
    });
    expect(resolveLineSelection("one\ntwo", -4)).toEqual({
      line: 1,
      start: 0,
      end: 3,
    });
    expect(resolveLineSelection("one\ntwo", Number.NaN)).toEqual({
      line: 1,
      start: 0,
      end: 3,
    });
    expect(resolveLineSelection("a😀b\nnext", 1)).toEqual({
      line: 1,
      start: 0,
      end: 4,
    });
    expect(resolveLineSelection("a\n", 2)).toEqual({ line: 2, start: 2, end: 2 });
  });

  test("moves and resolves result highlights with wrap-around and empty guards", () => {
    expect(resolveSearchHighlightIndex(null, 0)).toBeNull();
    expect(resolveSearchHighlightIndex(4, 3)).toBe(2);
    expect(resolveSearchHighlightIndex(-2, 3)).toBe(0);
    expect(resolveSearchHighlightIndex(null, 3)).toBe(0);
    expect(moveSearchHighlight(null, 1, 3)).toBe(0);
    expect(moveSearchHighlight(null, -1, 3)).toBe(2);
    expect(moveSearchHighlight(0, -1, 3)).toBe(2);
    expect(moveSearchHighlight(2, 1, 3)).toBe(0);
    expect(moveSearchHighlight(37, 1, 3)).toBe(0);
    expect(moveSearchHighlight(0, 1, 0)).toBeNull();
  });

  test("counts distinct content files and formats ignored byte lengths", () => {
    expect(contentSearchFileCount([])).toBe(0);
    expect(
      contentSearchFileCount([
        { path: "a.ts", line: 1, preview: "x" },
        { path: "a.ts", line: 2, preview: "x" },
        { path: "b.ts", line: 1, preview: "x" },
      ]),
    ).toBe(2);
    expect(formatByteLength(0)).toBe("0 B");
    expect(formatByteLength(20)).toBe("20 B");
    expect(formatByteLength(1024)).toBe("1 KB");
    expect(formatByteLength(1536)).toBe("1.5 KB");
    expect(formatByteLength(10_240)).toBe("10 KB");
    expect(formatByteLength(1_572_864)).toBe("1.5 MB");
    expect(formatByteLength(-3)).toBe("0 B");
    expect(formatByteLength(Number.NaN)).toBe("0 B");
  });
});
