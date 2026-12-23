import type { TerminalId, ThreadId } from "../contracts";

/** Matches upstream `COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS` (`739704f1`). */
export const TERMINAL_CONTEXT_TEXT_MAX_CHARS = 64_000;
export const TERMINAL_CONTEXT_TRUNCATION_MARKER = "\n… truncated …";

export interface TerminalContextSelection {
  readonly terminalId: TerminalId;
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
}

export interface TerminalContextDraft extends TerminalContextSelection {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly createdAt: string;
}

export interface TerminalContextSnapshot {
  readonly terminalId: TerminalId;
  readonly terminalLabel: string;
  readonly lines: readonly string[];
}

export type TerminalContextRangeResult =
  | {
      readonly ok: true;
      readonly selection: TerminalContextSelection;
      readonly truncated: boolean;
      readonly originalChars: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function normalizeTerminalContextText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
}

export function isTerminalContextExpired(context: { readonly text: string }): boolean {
  return normalizeTerminalContextText(context.text).length === 0;
}

/**
 * Splits `TerminalRef.text()` into addressable lines. Trailing empty rows
 * belong to the blank screen below the cursor and are not selectable output.
 */
export function terminalContextSnapshotLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function formatTerminalContextLabel(selection: {
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}): string {
  const range =
    selection.lineStart === selection.lineEnd
      ? `line ${selection.lineStart}`
      : `lines ${selection.lineStart}-${selection.lineEnd}`;
  return `${selection.terminalLabel} ${range}`;
}

function parseLineNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function clampTerminalContextText(
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  const marker = TERMINAL_CONTEXT_TRUNCATION_MARKER;
  let end = Math.max(0, maxChars - marker.length);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: `${value.slice(0, end)}${marker}`, truncated: true };
}

export function resolveTerminalContextSelection(
  snapshot: TerminalContextSnapshot,
  startRaw: string,
  endRaw: string,
  maxChars: number = TERMINAL_CONTEXT_TEXT_MAX_CHARS,
): TerminalContextRangeResult {
  const totalLines = snapshot.lines.length;
  if (totalLines === 0) {
    return { ok: false, error: "Terminal snapshot is empty." };
  }
  const requestedStart = parseLineNumber(startRaw);
  const requestedEnd = parseLineNumber(endRaw);
  if (requestedStart === null || requestedEnd === null) {
    return { ok: false, error: "Enter start and end lines as whole numbers." };
  }
  if (
    requestedStart > totalLines ||
    requestedEnd > totalLines
  ) {
    return {
      ok: false,
      error: `Lines must be between 1 and ${totalLines}.`,
    };
  }
  if (requestedStart > requestedEnd) {
    return { ok: false, error: "Start line must be at most end line." };
  }

  const selected = snapshot.lines.slice(requestedStart - 1, requestedEnd);
  const first = selected.findIndex((line) => line.length > 0);
  const last = selected.findLastIndex((line) => line.length > 0);
  if (first < 0 || last < 0) {
    return { ok: false, error: "Selected lines contain no text." };
  }
  const lineStart = requestedStart + first;
  const lineEnd = requestedStart + last;
  const normalized = normalizeTerminalContextText(
    snapshot.lines.slice(lineStart - 1, lineEnd).join("\n"),
  );
  if (normalized.length === 0) {
    return { ok: false, error: "Selected lines contain no text." };
  }
  const bounded = clampTerminalContextText(normalized, maxChars);
  return {
    ok: true,
    truncated: bounded.truncated,
    originalChars: normalized.length,
    selection: {
      terminalId: snapshot.terminalId,
      terminalLabel: snapshot.terminalLabel,
      lineStart,
      lineEnd,
      text: bounded.text,
    },
  };
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  return longest;
}

export function formatTerminalContextQuote(selection: TerminalContextSelection): string {
  const text = normalizeTerminalContextText(selection.text);
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
  const header = `> \`${formatTerminalContextLabel(selection)}\``;
  return `${header}\n${fence}\n${text}\n${fence}`;
}

/**
 * Appends an excerpt to the existing draft without rewriting any previous
 * text. Only the selected excerpt enters the draft; the full snapshot stays
 * in memory inside the active TerminalTab.
 */
export function appendTerminalContextToDraft(
  existingDraft: string,
  selection: TerminalContextSelection,
): string {
  const snippet = formatTerminalContextQuote(selection);
  const separator =
    existingDraft === "" || existingDraft.endsWith("\n\n")
      ? ""
      : existingDraft.endsWith("\n")
        ? "\n"
        : "\n\n";
  return `${existingDraft}${separator}${snippet}\n\n`;
}
