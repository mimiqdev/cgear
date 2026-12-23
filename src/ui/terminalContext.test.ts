import { describe, expect, test } from "nsh/test";

import type { TerminalId } from "../contracts";
import {
  TERMINAL_CONTEXT_TEXT_MAX_CHARS,
  TERMINAL_CONTEXT_TRUNCATION_MARKER,
  appendTerminalContextToDraft,
  formatTerminalContextLabel,
  formatTerminalContextQuote,
  isTerminalContextExpired,
  normalizeTerminalContextText,
  resolveTerminalContextSelection,
  terminalContextSnapshotLines,
  type TerminalContextSnapshot,
} from "./terminalContext";

const terminalId = "term-1" as TerminalId;

function snapshot(lines: string[]): TerminalContextSnapshot {
  return { terminalId, terminalLabel: "Terminal 1", lines };
}

describe("terminal context snapshot selection", () => {
  test("normalizes snapshots, drops blank screen rows, and keeps internal blank lines", () => {
    expect(terminalContextSnapshotLines("")).toEqual([]);
    expect(terminalContextSnapshotLines("\r\n\r\n")).toEqual([]);
    expect(terminalContextSnapshotLines("first\r\n\r\nthird\r\n\r\n")).toEqual([
      "first",
      "",
      "third",
    ]);
    expect(terminalContextSnapshotLines("\nleading\n\ntrailing\n")).toEqual([
      "",
      "leading",
      "",
      "trailing",
    ]);
    expect(normalizeTerminalContextText("\r\n\r\nalpha\r\nbeta\r\n\r\n")).toBe(
      "alpha\nbeta",
    );
  });

  test("validates manual line ranges and trims blank boundary rows", () => {
    const lines = ["", "alpha", "", "beta", "gamma", ""];
    const trimmed = resolveTerminalContextSelection(snapshot(lines), "2", "4");
    expect(trimmed).toEqual({
      ok: true,
      truncated: false,
      originalChars: "alpha\n\nbeta".length,
      selection: {
        terminalId,
        terminalLabel: "Terminal 1",
        lineStart: 2,
        lineEnd: 4,
        text: "alpha\n\nbeta",
      },
    });

    expect(resolveTerminalContextSelection(snapshot(lines), " 2 ", " 2 ")).toMatchObject({
      ok: true,
      selection: { lineStart: 2, lineEnd: 2, text: "alpha" },
    });
    expect(resolveTerminalContextSelection(snapshot([]), "1", "1")).toEqual({
      ok: false,
      error: "Terminal snapshot is empty.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "", "2")).toEqual({
      ok: false,
      error: "Enter start and end lines as whole numbers.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "1.5", "2")).toEqual({
      ok: false,
      error: "Enter start and end lines as whole numbers.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "0", "2")).toEqual({
      ok: false,
      error: "Enter start and end lines as whole numbers.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "4", "2")).toEqual({
      ok: false,
      error: "Start line must be at most end line.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "1", "7")).toEqual({
      ok: false,
      error: "Lines must be between 1 and 6.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "3", "3")).toEqual({
      ok: false,
      error: "Selected lines contain no text.",
    });
    expect(resolveTerminalContextSelection(snapshot(lines), "2", "5")).toMatchObject({
      ok: true,
      selection: { lineStart: 2, lineEnd: 5, text: "alpha\n\nbeta\ngamma" },
    });
  });

  test("clamps overlong selections to the composer bound without splitting surrogates", () => {
    const huge = "😀".repeat(TERMINAL_CONTEXT_TEXT_MAX_CHARS);
    const bounded = resolveTerminalContextSelection(snapshot([huge]), "1", "1");
    expect(bounded.ok).toBe(true);
    if (!bounded.ok) return;
    expect(bounded.truncated).toBe(true);
    expect(bounded.originalChars).toBe(huge.length);
    expect(bounded.selection.text.length).toBeLessThanOrEqual(
      TERMINAL_CONTEXT_TEXT_MAX_CHARS,
    );
    expect(bounded.selection.text.endsWith(TERMINAL_CONTEXT_TRUNCATION_MARKER)).toBe(
      true,
    );
    const tail = bounded.selection.text.charCodeAt(
      bounded.selection.text.length - TERMINAL_CONTEXT_TRUNCATION_MARKER.length - 1,
    );
    expect(tail >= 0xd800 && tail <= 0xdbff).toBe(false);

    const exact = "x".repeat(TERMINAL_CONTEXT_TEXT_MAX_CHARS);
    const untouched = resolveTerminalContextSelection(snapshot([exact]), "1", "1");
    expect(untouched).toMatchObject({
      ok: true,
      truncated: false,
      originalChars: TERMINAL_CONTEXT_TEXT_MAX_CHARS,
    });
  });
});

describe("terminal context labels and draft insertion", () => {
  test("formats line labels and detects expired text", () => {
    expect(
      formatTerminalContextLabel({
        terminalLabel: "Terminal 2",
        lineStart: 3,
        lineEnd: 3,
      }),
    ).toBe("Terminal 2 line 3");
    expect(
      formatTerminalContextLabel({
        terminalLabel: "Terminal 2",
        lineStart: 3,
        lineEnd: 8,
      }),
    ).toBe("Terminal 2 lines 3-8");
    expect(isTerminalContextExpired({ text: "" })).toBe(true);
    expect(isTerminalContextExpired({ text: "\r\n\n" })).toBe(true);
    expect(isTerminalContextExpired({ text: "ok" })).toBe(false);
  });

  test("quotes only the selected excerpt with a safe code fence", () => {
    const selection = {
      terminalId,
      terminalLabel: "Terminal 1",
      lineStart: 2,
      lineEnd: 3,
      text: "alpha `one`\nbeta ```three```",
    };
    const quote = formatTerminalContextQuote(selection);
    expect(quote).toBe(
      "> `Terminal 1 lines 2-3`\n````\nalpha `one`\nbeta ```three```\n````",
    );
    expect(quote).not.toContain("unselected");
  });

  test("appends to existing drafts while preserving every original character", () => {
    const selection = {
      terminalId,
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 1,
      text: "excerpt",
    };
    const first = appendTerminalContextToDraft("", selection);
    expect(first).toBe("> `Terminal 1 line 1`\n```\nexcerpt\n```\n\n");

    for (const existing of [
      "Keep me",
      "Keep me\n",
      "Keep me\n\n",
      "Keep me  \n  indented",
    ]) {
      const next = appendTerminalContextToDraft(existing, selection);
      expect(next.startsWith(existing)).toBe(true);
      expect(next).toContain("```\nexcerpt\n```");
    }
    expect(appendTerminalContextToDraft("Keep me", selection)).toBe(
      "Keep me\n\n> `Terminal 1 line 1`\n```\nexcerpt\n```\n\n",
    );
    expect(appendTerminalContextToDraft("Keep me\n\n", selection)).toBe(
      "Keep me\n\n> `Terminal 1 line 1`\n```\nexcerpt\n```\n\n",
    );
  });
});
