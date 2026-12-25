import { expect, test } from "nsh/test";

import {
  createTerminalContextChip,
  formatTerminalContextBlock,
  formatTerminalContextsForPrompt,
  stripAnsiSequences,
  terminalContextChipLabel,
  terminalContextChipLineCount,
  terminalContextChipRangeLabel,
  terminalContextPreviewText,
} from "./terminalContextChips";

test("stripAnsiSequences removes CSI/OSC codes and normalizes CRLF", () => {
  const raw = "\u001B]0;zsh\u0007\u001B[32mPASS\u001B[0m tests/app.test.ts\r\nDone\r\n";
  expect(stripAnsiSequences(raw)).toBe("PASS tests/app.test.ts\nDone\n");
});

test("createTerminalContextChip returns null for empty or ANSI-only output", () => {
  expect(
    createTerminalContextChip({
      terminalId: "term-1",
      terminalLabel: "zsh",
      rawOutput: "  \u001B[2J\u001B[H \n\n ",
    }),
  ).toBeNull();
});

test("createTerminalContextChip keeps last 80 lines and records truncation metadata", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`);
  const chip = createTerminalContextChip({
    id: "chip-1",
    terminalId: "term-1",
    terminalLabel: "dev server",
    rawOutput: `${lines.join("\n")}\n\n`,
    capturedAt: "2026-12-25T10:00:00Z",
  });

  expect(chip).not.toBeNull();
  expect(chip!.truncated).toBe(true);
  expect(chip!.totalLines).toBe(120);
  expect(chip!.lineStart).toBe(41);
  expect(chip!.lineEnd).toBe(120);
  expect(terminalContextChipLineCount(chip!)).toBe(80);
  expect(terminalContextChipLabel(chip!)).toBe("dev server (80 lines)");
  expect(terminalContextChipRangeLabel(chip!)).toBe("Lines 41–120");
  expect(chip!.text.startsWith("line 41\n")).toBe(true);
  expect(chip!.text.endsWith("line 120")).toBe(true);
});

test("createTerminalContextChip enforces maxChars budget cleanly", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `row-${i}: ${"x".repeat(60)}`);
  const chip = createTerminalContextChip({
    id: "chip-budget",
    terminalId: "term-2",
    terminalLabel: "build",
    rawOutput: lines.join("\n"),
    maxChars: 300,
  });

  expect(chip).not.toBeNull();
  expect(chip!.truncated).toBe(true);
  expect(chip!.text.length).toBeLessThanOrEqual(300);
  expect(chip!.text.endsWith(lines[lines.length - 1]!)).toBe(true);
});

test("formatTerminalContextBlock and formatTerminalContextsForPrompt format prompt blocks", () => {
  const chip = createTerminalContextChip({
    id: "chip-fmt",
    terminalId: "term-3",
    terminalLabel: "cargo test",
    rawOutput: "error[E0308]: mismatched types\n  --> src/lib.rs:12:5",
  })!;

  expect(formatTerminalContextBlock(chip)).toBe(
    "[Terminal output: cargo test (2 lines)]\n```text\nerror[E0308]: mismatched types\n  --> src/lib.rs:12:5\n```",
  );
  expect(formatTerminalContextsForPrompt([chip], "Fix this error")).toBe(
    "[Terminal output: cargo test (2 lines)]\n```text\nerror[E0308]: mismatched types\n  --> src/lib.rs:12:5\n```\n\nFix this error",
  );
  expect(formatTerminalContextsForPrompt([chip], "")).toBe(formatTerminalContextBlock(chip));
  expect(terminalContextPreviewText(chip, 24).startsWith("…")).toBe(true);
});
