export const MAX_TERMINAL_CONTEXT_LINES = 80;
export const MAX_TERMINAL_CONTEXT_CHARS = 8_000;

export interface TerminalContextChip {
  readonly id: string;
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly capturedAt: string;
}

export interface CreateTerminalContextChipInput {
  readonly id?: string;
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly rawOutput: string;
  readonly maxLines?: number;
  readonly maxChars?: number;
  readonly capturedAt?: string;
}

// Strips OSC, CSI, and single-character ESC sequences while keeping readable text.
const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]/g;

export function stripAnsiSequences(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function makeFallbackId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `term-ctx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Captures the trailing lines of a terminal buffer into a prompt-safe chip.
 * Returns `null` when the buffer contains no non-whitespace output.
 */
export function createTerminalContextChip(
  input: CreateTerminalContextChipInput,
): TerminalContextChip | null {
  const cleaned = stripAnsiSequences(input.rawOutput);
  const allLines = cleaned.split("\n");

  while (allLines.length > 0 && allLines[allLines.length - 1]!.trim() === "") {
    allLines.pop();
  }
  while (allLines.length > 0 && allLines[0]!.trim() === "") {
    allLines.shift();
  }

  if (allLines.length === 0) return null;

  const maxLines = Math.max(1, Math.trunc(input.maxLines ?? MAX_TERMINAL_CONTEXT_LINES));
  const maxChars = Math.max(120, Math.trunc(input.maxChars ?? MAX_TERMINAL_CONTEXT_CHARS));
  const totalLines = allLines.length;

  let truncated = totalLines > maxLines;
  let kept = truncated ? allLines.slice(totalLines - maxLines) : allLines.slice();
  let text = kept.join("\n");

  while (text.length > maxChars && kept.length > 1) {
    truncated = true;
    kept = kept.slice(1);
    text = kept.join("\n");
  }

  if (text.length > maxChars) {
    truncated = true;
    const suffix = text.slice(text.length - (maxChars - 1));
    text = `…${suffix}`;
  }

  const lineCount = kept.length;
  const lineEnd = totalLines;
  const lineStart = Math.max(1, lineEnd - lineCount + 1);
  const terminalLabel = input.terminalLabel.trim() || input.terminalId.slice(0, 8) || "Terminal";

  return {
    id: input.id ?? makeFallbackId(),
    terminalId: input.terminalId,
    terminalLabel,
    lineStart,
    lineEnd,
    text,
    truncated,
    totalLines,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}

export function terminalContextChipLineCount(
  chip: Pick<TerminalContextChip, "lineStart" | "lineEnd">,
): number {
  return Math.max(1, chip.lineEnd - chip.lineStart + 1);
}

export function terminalContextChipRangeLabel(
  chip: Pick<TerminalContextChip, "lineStart" | "lineEnd">,
): string {
  return chip.lineStart === chip.lineEnd
    ? `Line ${chip.lineStart}`
    : `Lines ${chip.lineStart}–${chip.lineEnd}`;
}

export function terminalContextChipLabel(
  chip: Pick<TerminalContextChip, "terminalLabel" | "lineStart" | "lineEnd">,
): string {
  const count = terminalContextChipLineCount(chip);
  const lineText = count === 1 ? "1 line" : `${count} lines`;
  return `${chip.terminalLabel} (${lineText})`;
}

export function terminalContextPreviewText(
  chip: Pick<TerminalContextChip, "text">,
  maxChars = 360,
): string {
  const trimmed = chip.text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(trimmed.length - (maxChars - 1))}`;
}

export function formatTerminalContextBlock(chip: TerminalContextChip): string {
  const count = terminalContextChipLineCount(chip);
  const lineWord = count === 1 ? "line" : "lines";
  const header = `[Terminal output: ${chip.terminalLabel} (${count} ${lineWord})]`;
  const truncatedNote =
    chip.truncated && chip.lineStart > 1
      ? `(${chip.lineStart - 1} earlier lines omitted)\n`
      : "";
  return `${header}\n\`\`\`text\n${truncatedNote}${chip.text}\n\`\`\``;
}

export function formatTerminalContextsForPrompt(
  chips: readonly TerminalContextChip[],
  prompt: string,
): string {
  if (chips.length === 0) return prompt;
  const blocks = chips.map(formatTerminalContextBlock).join("\n\n");
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt === "") return blocks;
  return `${blocks}\n\n${prompt}`;
}
