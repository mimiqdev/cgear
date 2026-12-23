import type { GitDiffScope } from "../contracts";
import type { DiffDisplayLine } from "./logic";

export type ReviewLineKind = "add" | "del" | "context";
export type ReviewAnchorSide = "old" | "new";
export type ReviewLineDisplayKind = DiffDisplayLine["kind"];

export interface ReviewPatchSectionInput {
  readonly patch: string;
  readonly fallbackPath?: string | null;
  readonly repositoryKey?: string | null;
  readonly repositoryName?: string | null;
  readonly repositoryRelativePath?: string | null;
}

export interface ReviewDiffLine {
  readonly text: string;
  readonly kind: ReviewLineDisplayKind;
  readonly filePath: string | null;
  readonly previousPath: string | null;
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly lineNumber: number | null;
  readonly side: ReviewAnchorSide | null;
  readonly lineText: string;
  readonly annotatable: boolean;
  readonly annotationKey: string | null;
  readonly contextBefore: readonly string[];
  readonly contextAfter: readonly string[];
  readonly fileDeleted: boolean;
}

export interface ReviewAnnotationContext {
  readonly key: string;
  readonly label: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly scope: GitDiffScope;
  readonly targetRef: string | null;
  readonly baseRef: string | null;
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
}

export interface ReviewAnnotationLine {
  readonly kind: ReviewLineKind;
  readonly lineText: string;
  readonly lineNumber: number;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly contextBefore: readonly string[];
  readonly contextAfter: readonly string[];
}

export interface ReviewAnnotation {
  readonly id: string;
  readonly contextKey: string;
  readonly contextLabel: string;
  readonly context: ReviewAnnotationContext;
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
  readonly filePath: string;
  readonly previousPath: string | null;
  readonly side: ReviewAnchorSide;
  readonly lineNumber: number;
  readonly lineKind: ReviewLineKind;
  readonly lineText: string;
  readonly contextBefore: readonly string[];
  readonly contextAfter: readonly string[];
  readonly comment: string;
  readonly startLineNumber: number;
  readonly rangeLabel: string;
  readonly lines: readonly ReviewAnnotationLine[];
}

export interface ResolvedReviewAnnotation {
  readonly annotation: ReviewAnnotation;
  readonly status: "exact" | "moved" | "unresolved";
  readonly line: ReviewDiffLine | null;
  readonly anchorKey: string | null;
  readonly lineNumber: number;
  readonly statusLabel: string | null;
  readonly startLineNumber: number;
  readonly rangeLabel: string;
  readonly lines: readonly ReviewAnnotationLine[];
  readonly anchorKeys: readonly string[];
  readonly resolvedLines: readonly ReviewDiffLine[];
}

interface HunkState {
  active: boolean;
  oldRemaining: number;
  newRemaining: number;
  oldLine: number;
  newLine: number;
  malformed: boolean;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const META_PREFIXES = [
  "diff --git ",
  "diff --cc ",
  "diff --combined ",
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
  "GIT binary patch",
  "\\ No newline at end of file",
  "--- ",
  "+++ ",
];

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function isOctalDigit(value: string): boolean {
  return value >= "0" && value <= "7";
}

function decodeQuotedGitPath(contents: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < contents.length; index += 1) {
    const char = contents[index]!;
    if (char !== "\\") {
      for (const byte of TEXT_ENCODER.encode(char)) bytes.push(byte);
      continue;
    }
    const next = contents[index + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (isOctalDigit(next)) {
      let octal = next;
      let cursor = index + 2;
      while (cursor < contents.length && octal.length < 3 && isOctalDigit(contents[cursor]!)) {
        octal += contents[cursor]!;
        cursor += 1;
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      index = cursor - 1;
      continue;
    }
    index += 1;
    switch (next) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default:
        for (const byte of TEXT_ENCODER.encode(next)) bytes.push(byte);
        break;
    }
  }
  return TEXT_DECODER.decode(new Uint8Array(bytes));
}

/** Decodes Git's C-style quoted paths; unquoted paths are returned unchanged. */
export function unquoteGitPath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return decodeQuotedGitPath(raw.slice(1, -1));
  }
  return raw;
}

function readQuotedToken(text: string, start: number): { readonly value: string; readonly end: number } {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      return {
        value: decodeQuotedGitPath(text.slice(start + 1, index)),
        end: index + 1,
      };
    }
  }
  return { value: unquoteGitPath(text.slice(start)), end: text.length };
}

function stripGitPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parseHeaderPath(line: string, prefix: "a/" | "b/"): string | null {
  const raw = line.slice(4).split("\t", 1)[0] ?? "";
  const token = raw.startsWith('"') ? readQuotedToken(raw, 0).value : raw;
  if (token === "/dev/null") return null;
  return stripGitPrefix(token, prefix);
}

// Only a single text change with two real sides can have hidden context.
export function reviewWorkspacePaths(patch: string) {
  const hunk = patch.indexOf("\n@@ ");
  if (hunk < 0 || patch.includes("\ndiff --git ")) return null;
  const header = patch.slice(0, hunk).replace(/\r\n/g, "\n").split("\n");
  const before = header.at(-2), after = header.at(-1);
  if (!before?.startsWith("--- ") || !after?.startsWith("+++ ")) return null;
  const oldPath = parseHeaderPath(before, "a/");
  const newPath = parseHeaderPath(after, "b/");
  if (!oldPath || !newPath) return null;
  return { oldPath, newPath };
}

function parseDiffGitHeader(line: string): {
  readonly oldPath: string | null;
  readonly newPath: string | null;
} {
  const rest = line.slice("diff --git ".length);
  if (rest === "") return { oldPath: null, newPath: null };
  let firstRaw: string;
  let secondRaw: string;
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    firstRaw = first.value;
    let secondStart = first.end;
    while (secondStart < rest.length && rest[secondStart] === " ") secondStart += 1;
    if (secondStart >= rest.length) {
      secondRaw = "";
    } else if (rest[secondStart] === '"') {
      secondRaw = readQuotedToken(rest, secondStart).value;
    } else {
      secondRaw = rest.slice(secondStart);
    }
  } else {
    const delimiter = rest.indexOf(" b/");
    if (delimiter >= 0) {
      firstRaw = rest.slice(0, delimiter);
      secondRaw = rest.slice(delimiter + 1);
    } else {
      return { oldPath: null, newPath: null };
    }
  }
  const oldPath = firstRaw === "" ? null : stripGitPrefix(firstRaw, "a/");
  const newPath = secondRaw === "" ? null : stripGitPrefix(secondRaw, "b/");
  return { oldPath, newPath };
}

function parseRenamePath(line: string, keyword: "rename from " | "rename to " | "copy from " | "copy to "): string | null {
  const raw = line.slice(keyword.length);
  if (raw === "") return null;
  if (raw.startsWith('"')) return readQuotedToken(raw, 0).value;
  return raw;
}

export function reviewAnnotationKey(input: {
  readonly repositoryKey: string | null;
  readonly filePath: string;
  readonly side: ReviewAnchorSide;
  readonly lineNumber: number;
  readonly lineKind: ReviewLineKind;
}): string {
  return JSON.stringify([
    input.repositoryKey,
    input.filePath,
    input.side,
    input.lineNumber,
    input.lineKind,
  ]);
}

function contextLineToken(kind: ReviewLineDisplayKind, lineText: string): string {
  return `${kind}\u0000${lineText}`;
}

function buildContexts(
  lines: ReviewDiffLine[],
): ReviewDiffLine[] {
  const positions = new Map<string, number[]>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.kind !== "add" && line.kind !== "del" && line.kind !== "context") continue;
    if (line.filePath === null) continue;
    const key = JSON.stringify([line.repositoryKey, line.filePath]);
    const list = positions.get(key);
    if (list === undefined) positions.set(key, [index]);
    else list.push(index);
  }
  const next = lines.slice();
  for (const [key, indexes] of positions) {
    void key;
    for (let position = 0; position < indexes.length; position += 1) {
      const lineIndex = indexes[position]!;
      const line = lines[lineIndex]!;
      const before = indexes
        .slice(Math.max(0, position - 2), position)
        .map((index) => contextLineToken(lines[index]!.kind, lines[index]!.lineText));
      const after = indexes
        .slice(position + 1, position + 3)
        .map((index) => contextLineToken(lines[index]!.kind, lines[index]!.lineText));
      next[lineIndex] = { ...line, contextBefore: before, contextAfter: after };
    }
  }
  return next;
}

function parseSection(section: ReviewPatchSectionInput): ReviewDiffLine[] {
  if (section.patch === "") return [];
  const rawLines = section.patch.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const fallbackPath = section.fallbackPath ?? null;
  const repositoryKey = section.repositoryKey ?? null;
  const repositoryName = section.repositoryName ?? null;
  const repositoryRelativePath = section.repositoryRelativePath ?? null;

  let oldPath: string | null = null;
  let newPath: string | null = null;
  let filePath: string | null = fallbackPath;
  let previousPath: string | null = null;
  let fileDeleted = false;
  const hunk: HunkState = {
    active: false,
    oldRemaining: 0,
    newRemaining: 0,
    oldLine: 0,
    newLine: 0,
    malformed: false,
  };
  const result: ReviewDiffLine[] = [];

  const currentFilePath = (): string | null => {
    const resolved = newPath ?? oldPath ?? fallbackPath;
    return resolved === null || resolved === "" ? null : resolved;
  };

  const pushLine = (
    text: string,
    kind: ReviewLineDisplayKind,
    lineText: string,
    oldLineNumber: number | null,
    newLineNumber: number | null,
    lineNumber: number | null,
    side: ReviewAnchorSide | null,
    safelyLocatable: boolean,
  ) => {
    const effectivePath = currentFilePath();
    const effectivePrevious =
      previousPath ??
      (oldPath !== null && newPath !== null && oldPath !== newPath ? oldPath : null);
    const annotatable =
      safelyLocatable &&
      effectivePath !== null &&
      (kind === "add" || kind === "del" || kind === "context") &&
      lineNumber !== null &&
      side !== null;
    result.push({
      text,
      kind,
      filePath: effectivePath,
      previousPath: effectivePrevious,
      repositoryKey,
      repositoryName,
      repositoryRelativePath,
      oldLineNumber,
      newLineNumber,
      lineNumber,
      side,
      lineText,
      annotatable,
      annotationKey: annotatable
        ? reviewAnnotationKey({
            repositoryKey,
            filePath: effectivePath!,
            side: side!,
            lineNumber: lineNumber!,
            lineKind: kind as ReviewLineKind,
          })
        : null,
      contextBefore: [],
      contextAfter: [],
      fileDeleted,
    });
  };

  for (const text of rawLines) {
    if (hunk.active) {
      if (text === "[truncated]") {
        hunk.active = false;
        hunk.malformed = true;
        pushLine(text, "meta", text, null, null, null, null, false);
        continue;
      }
      if (text.startsWith("\\")) {
        pushLine(text, "meta", text, null, null, null, null, false);
        continue;
      }
      if (text.startsWith("+")) {
        const safe = hunk.newRemaining > 0 && !hunk.malformed;
        const lineNumber = safe ? hunk.newLine : null;
        if (hunk.newRemaining > 0) {
          hunk.newLine += 1;
          hunk.newRemaining -= 1;
        } else {
          hunk.malformed = true;
        }
        const lineText = text.slice(1);
        pushLine(
          text,
          "add",
          lineText,
          null,
          lineNumber,
          lineNumber,
          safe ? "new" : null,
          safe,
        );
        if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk.active = false;
        continue;
      }
      if (text.startsWith("-")) {
        const safe = hunk.oldRemaining > 0 && !hunk.malformed;
        const lineNumber = safe ? hunk.oldLine : null;
        if (hunk.oldRemaining > 0) {
          hunk.oldLine += 1;
          hunk.oldRemaining -= 1;
        } else {
          hunk.malformed = true;
        }
        const lineText = text.slice(1);
        pushLine(
          text,
          "del",
          lineText,
          lineNumber,
          null,
          lineNumber,
          safe ? "old" : null,
          safe,
        );
        if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk.active = false;
        continue;
      }
      if (text.startsWith(" ")) {
        const safe = hunk.oldRemaining > 0 && hunk.newRemaining > 0 && !hunk.malformed;
        const oldNumber = safe ? hunk.oldLine : null;
        const newNumber = safe ? hunk.newLine : null;
        if (hunk.oldRemaining > 0) {
          hunk.oldLine += 1;
          hunk.oldRemaining -= 1;
        } else {
          hunk.malformed = true;
        }
        if (hunk.newRemaining > 0) {
          hunk.newLine += 1;
          hunk.newRemaining -= 1;
        } else {
          hunk.malformed = true;
        }
        const lineText = text.slice(1);
        pushLine(
          text,
          "context",
          lineText,
          oldNumber,
          newNumber,
          newNumber,
          safe ? "new" : null,
          safe,
        );
        if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk.active = false;
        continue;
      }
      // Malformed or truncated hunk content cannot be anchored safely.
      pushLine(text, "context", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("diff --git ") || text.startsWith("diff --cc ") || text.startsWith("diff --combined ")) {
      const parsed = parseDiffGitHeader(text);
      oldPath = parsed.oldPath;
      newPath = parsed.newPath;
      previousPath = oldPath !== null && newPath !== null && oldPath !== newPath ? oldPath : null;
      fileDeleted = false;
      hunk.active = false;
      hunk.malformed = false;
      const combined = !text.startsWith("diff --git ");
      if (combined) {
        oldPath = null;
        newPath = null;
        previousPath = null;
      }
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("--- ")) {
      oldPath = parseHeaderPath(text, "a/");
      if (oldPath === null && newPath === null) previousPath = null;
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("+++ ")) {
      newPath = parseHeaderPath(text, "b/");
      if (newPath === null && oldPath !== null) fileDeleted = true;
      if (oldPath !== null && newPath !== null && oldPath !== newPath) {
        previousPath = oldPath;
      } else if (newPath !== null && oldPath === null) {
        previousPath = null;
      }
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("rename from ") || text.startsWith("copy from ")) {
      const keyword = text.startsWith("rename from ") ? "rename from " : "copy from ";
      oldPath = parseRenamePath(text, keyword);
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("rename to ") || text.startsWith("copy to ")) {
      const keyword = text.startsWith("rename to ") ? "rename to " : "copy to ";
      newPath = parseRenamePath(text, keyword);
      if (oldPath !== null && newPath !== null && oldPath !== newPath) {
        previousPath = oldPath;
      }
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("@@")) {
      const match = HUNK_HEADER.exec(text);
      if (match !== null) {
        hunk.active = true;
        hunk.malformed = false;
        hunk.oldLine = Number(match[1]);
        hunk.oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
        hunk.newLine = Number(match[3]);
        hunk.newRemaining = match[4] === undefined ? 1 : Number(match[4]);
        pushLine(text, "hunk", text, null, null, null, null, false);
      } else {
        hunk.active = false;
        hunk.malformed = true;
        pushLine(text, "hunk", text, null, null, null, null, false);
      }
      continue;
    }

    if (text === "[truncated]" || META_PREFIXES.some((prefix) => text.startsWith(prefix))) {
      hunk.active = false;
      if (text.startsWith("deleted file mode ")) fileDeleted = true;
      pushLine(text, "meta", text, null, null, null, null, false);
      continue;
    }

    if (text.startsWith("+")) {
      // A content-looking line without a hunk header has no safe line number.
      pushLine(text, "add", text.slice(1), null, null, null, null, false);
      continue;
    }
    if (text.startsWith("-")) {
      pushLine(text, "del", text.slice(1), null, null, null, null, false);
      continue;
    }
    pushLine(text, "context", text, null, null, null, null, false);
  }

  return buildContexts(result);
}

/** Parses one or more unified patches into reviewable lines with real paths and anchors. */
export function parseReviewPatchSections(
  sections: readonly ReviewPatchSectionInput[],
): ReviewDiffLine[] {
  const lines: ReviewDiffLine[] = [];
  for (const section of sections) {
    lines.push(...parseSection(section));
  }
  return lines;
}

function reviewLineFromTarget(line: ReviewDiffLine): ReviewDiffLine {
  return {
    ...line,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  };
}

function reviewLineNumberOnSide(
  line: ReviewDiffLine,
  side: ReviewAnchorSide,
): number | null {
  return side === "old" ? line.oldLineNumber : line.newLineNumber;
}

function isLineSelectableOnSide(
  line: ReviewDiffLine,
  side: ReviewAnchorSide,
): boolean {
  if (
    !line.annotatable ||
    (line.kind !== "add" && line.kind !== "del" && line.kind !== "context")
  ) {
    return false;
  }
  if (side === "old" ? line.kind === "add" : line.kind === "del") return false;
  return reviewLineNumberOnSide(line, side) !== null;
}

function annotationLineFromDiffLine(
  line: ReviewDiffLine,
  side: ReviewAnchorSide,
): ReviewAnnotationLine | null {
  const lineNumber = reviewLineNumberOnSide(line, side);
  if (
    lineNumber === null ||
    !line.annotatable ||
    (line.kind !== "add" && line.kind !== "del" && line.kind !== "context")
  ) {
    return null;
  }
  return {
    kind: line.kind as ReviewLineKind,
    lineText: line.lineText,
    lineNumber,
    oldLineNumber: line.oldLineNumber,
    newLineNumber: line.newLineNumber,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  };
}

/**
 * Returns the next reviewable row on the same file, repository and side.
 * Keyboard focus and range endpoints stop at a file, repository or side boundary
 * instead of jumping over metadata, opposite-side rows, or another file.
 */
export function adjacentReviewLine(
  lines: readonly ReviewDiffLine[],
  from: ReviewDiffLine,
  direction: -1 | 1,
): ReviewDiffLine | null {
  if (
    !from.annotatable ||
    from.annotationKey === null ||
    from.filePath === null ||
    from.side === null
  ) {
    return null;
  }
  const side = from.side;
  const candidates = lines.filter(
    (line) =>
      line.annotatable &&
      line.annotationKey !== null &&
      line.repositoryKey === from.repositoryKey &&
      line.filePath === from.filePath &&
      line.side === side &&
      isLineSelectableOnSide(line, side),
  );
  const index = candidates.findIndex(
    (line) => line.annotationKey === from.annotationKey,
  );
  if (index < 0) return null;
  return candidates[index + direction] ?? null;
}

/**
 * Returns the contiguous same-file, same-side selection between two diff rows.
 * Context rows stay selectable on either side; opposite-side rows are skipped.
 */
export function selectReviewLineRange(
  lines: readonly ReviewDiffLine[],
  anchor: ReviewDiffLine,
  target: ReviewDiffLine,
): ReviewDiffLine[] | null {
  if (
    !anchor.annotatable ||
    !target.annotatable ||
    anchor.annotationKey === null ||
    target.annotationKey === null ||
    anchor.filePath === null ||
    target.filePath === null ||
    anchor.repositoryKey !== target.repositoryKey ||
    anchor.filePath !== target.filePath ||
    anchor.side === null ||
    target.side === null ||
    anchor.side !== target.side
  ) {
    return null;
  }
  const side = anchor.side;
  const selectable = lines.filter(
    (line) =>
      line.repositoryKey === anchor.repositoryKey &&
      line.filePath === anchor.filePath &&
      isLineSelectableOnSide(line, side),
  );
  const anchorIndex = selectable.findIndex(
    (line) => line.annotationKey === anchor.annotationKey,
  );
  const targetIndex = selectable.findIndex(
    (line) => line.annotationKey === target.annotationKey,
  );
  if (anchorIndex < 0 || targetIndex < 0) return null;
  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  return selectable.slice(start, end + 1);
}

export function reviewAnnotationRangeLabel(
  lines: readonly Pick<ReviewAnnotationLine, "kind" | "lineNumber">[],
): string {
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return "";
  const sameKind = lines.every((line) => line.kind === first.kind);
  const marker =
    sameKind && first.kind === "add" ? "+" : sameKind && first.kind === "del" ? "-" : "";
  if (first.lineNumber === last.lineNumber) {
    return `${marker}${first.lineNumber}`;
  }
  return `${marker}${first.lineNumber} to ${marker}${last.lineNumber}`;
}

export function createReviewAnnotation(input: {
  readonly id: string;
  readonly context: ReviewAnnotationContext;
  readonly line: ReviewDiffLine;
  readonly selection?: readonly ReviewDiffLine[];
  readonly comment: string;
  readonly allowEmptyComment?: boolean;
}): ReviewAnnotation | null {
  const anchor = input.line;
  const comment = input.comment.trim();
  if (
    (comment === "" && input.allowEmptyComment !== true) ||
    !anchor.annotatable ||
    anchor.filePath === null ||
    anchor.side === null ||
    anchor.lineNumber === null ||
    (anchor.kind !== "add" && anchor.kind !== "del" && anchor.kind !== "context")
  ) {
    return null;
  }
  const side = anchor.side;
  const selection = input.selection ?? [anchor];
  if (selection.length === 0) return null;
  const copiedSelection: ReviewDiffLine[] = [];
  const annotationLines: ReviewAnnotationLine[] = [];
  for (const candidate of selection) {
    if (
      !candidate.annotatable ||
      candidate.repositoryKey !== anchor.repositoryKey ||
      candidate.filePath !== anchor.filePath ||
      candidate.filePath === null ||
      !isLineSelectableOnSide(candidate, side)
    ) {
      return null;
    }
    const annotationLine = annotationLineFromDiffLine(candidate, side);
    if (annotationLine === null) return null;
    copiedSelection.push(reviewLineFromTarget(candidate));
    annotationLines.push(annotationLine);
  }
  const lastIndex = copiedSelection.length - 1;
  const lastLine = copiedSelection[lastIndex]!;
  if (lastLine.annotationKey !== anchor.annotationKey) return null;
  const lastAnnotationLine = annotationLines[lastIndex]!;
  return {
    id: input.id,
    contextKey: input.context.key,
    contextLabel: input.context.label,
    context: input.context,
    repositoryKey: lastLine.repositoryKey,
    repositoryName: lastLine.repositoryName,
    repositoryRelativePath: lastLine.repositoryRelativePath,
    filePath: lastLine.filePath!,
    previousPath: lastLine.previousPath,
    side,
    lineNumber: lastAnnotationLine.lineNumber,
    lineKind: lastAnnotationLine.kind,
    lineText: lastAnnotationLine.lineText,
    contextBefore: [...lastLine.contextBefore],
    contextAfter: [...lastLine.contextAfter],
    comment,
    startLineNumber: annotationLines[0]!.lineNumber,
    rangeLabel: reviewAnnotationRangeLabel(annotationLines),
    lines: annotationLines,
  };
}

function sameContextLines(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function effectiveAnnotationLines(
  annotation: ReviewAnnotation,
): readonly ReviewAnnotationLine[] {
  const existing = annotation.lines;
  if (Array.isArray(existing) && existing.length > 1) return existing;
  return [
    {
      kind: annotation.lineKind,
      lineText: annotation.lineText,
      lineNumber: annotation.lineNumber,
      oldLineNumber: null,
      newLineNumber: null,
      contextBefore: annotation.contextBefore,
      contextAfter: annotation.contextAfter,
    },
  ];
}

function resolvedSnapshot(
  line: ReviewDiffLine,
  side: ReviewAnchorSide,
): ReviewAnnotationLine {
  const lineNumber = reviewLineNumberOnSide(line, side) ?? 0;
  return {
    kind: line.kind as ReviewLineKind,
    lineText: line.lineText,
    lineNumber,
    oldLineNumber: line.oldLineNumber,
    newLineNumber: line.newLineNumber,
    contextBefore: [...line.contextBefore],
    contextAfter: [...line.contextAfter],
  };
}

function resolveOne(
  annotation: ReviewAnnotation,
  lines: readonly ReviewDiffLine[],
): ResolvedReviewAnnotation {
  const side = annotation.side;
  const snapshots = effectiveAnnotationLines(annotation);
  const candidates = lines.filter(
    (line) =>
      line.repositoryKey === annotation.repositoryKey &&
      line.filePath === annotation.filePath &&
      isLineSelectableOnSide(line, side),
  );
  const matchesAt = (start: number, requireLineNumbers: boolean) => {
    if (start < 0 || start + snapshots.length > candidates.length) return false;
    return snapshots.every((snapshot, offset) => {
      const candidate = candidates[start + offset]!;
      if (
        candidate.kind !== snapshot.kind ||
        candidate.lineText !== snapshot.lineText
      ) {
        return false;
      }
      return (
        !requireLineNumbers ||
        reviewLineNumberOnSide(candidate, side) === snapshot.lineNumber
      );
    });
  };
  let exactStart = -1;
  for (let start = 0; start + snapshots.length <= candidates.length; start += 1) {
    if (matchesAt(start, true)) {
      exactStart = start;
      break;
    }
  }
  const matchingStarts: number[] = [];
  if (exactStart < 0) {
    for (let start = 0; start + snapshots.length <= candidates.length; start += 1) {
      if (matchesAt(start, false)) matchingStarts.push(start);
    }
  }
  let chosenStart = exactStart;
  if (chosenStart < 0 && matchingStarts.length === 1) {
    chosenStart = matchingStarts[0]!;
  } else if (chosenStart < 0 && matchingStarts.length > 1) {
    const firstSnapshot = snapshots[0]!;
    const lastSnapshot = snapshots[snapshots.length - 1]!;
    const withContext = matchingStarts.filter((start) => {
      const first = candidates[start]!;
      const last = candidates[start + snapshots.length - 1]!;
      return (
        sameContextLines(first.contextBefore, firstSnapshot.contextBefore) &&
        sameContextLines(last.contextAfter, lastSnapshot.contextAfter)
      );
    });
    if (withContext.length === 1) chosenStart = withContext[0]!;
  }
  if (chosenStart >= 0) {
    const resolved = candidates.slice(
      chosenStart,
      chosenStart + snapshots.length,
    );
    const resolvedLines = resolved.map((line) => resolvedSnapshot(line, side));
    const endLine = resolved[resolved.length - 1]!;
    const endSnapshot = resolvedLines[resolvedLines.length - 1]!;
    const startSnapshot = resolvedLines[0]!;
    const rangeLabel = reviewAnnotationRangeLabel(resolvedLines);
    const exact = exactStart >= 0;
    const statusLabel = exact
      ? null
      : snapshots.length === 1
        ? `Moved to L${endSnapshot.lineNumber}`
        : startSnapshot.lineNumber === endSnapshot.lineNumber
          ? `Moved to L${endSnapshot.lineNumber}`
          : `Moved to L${startSnapshot.lineNumber}-L${endSnapshot.lineNumber}`;
    return {
      annotation,
      status: exact ? "exact" : "moved",
      line: endLine,
      anchorKey: endLine.annotationKey,
      lineNumber: endSnapshot.lineNumber,
      statusLabel,
      startLineNumber: startSnapshot.lineNumber,
      rangeLabel,
      lines: resolvedLines,
      anchorKeys: resolved
        .map((line) => line.annotationKey)
        .filter((key): key is string => key !== null),
      resolvedLines: resolved,
    };
  }
  const rangeLabel = reviewAnnotationRangeLabel(snapshots);
  return {
    annotation,
    status: "unresolved",
    line: null,
    anchorKey: null,
    lineNumber: snapshots[snapshots.length - 1]!.lineNumber,
    statusLabel:
      snapshots.length === 1
        ? "Line not found in current diff"
        : "Lines not found in current diff",
    startLineNumber: snapshots[0]!.lineNumber,
    rangeLabel,
    lines: snapshots,
    anchorKeys: [],
    resolvedLines: [],
  };
}

/** Resolves annotations to current lines, refusing ambiguous moves instead of guessing. */
export function resolveReviewAnnotations(
  annotations: readonly ReviewAnnotation[],
  lines: readonly ReviewDiffLine[],
): ResolvedReviewAnnotation[] {
  return annotations.map((annotation) => resolveOne(annotation, lines));
}

export function reviewLocationLabel(input: {
  readonly filePath: string;
  readonly lineNumber: number | null;
  readonly endLineNumber?: number | null;
  readonly repositoryName?: string | null;
  readonly repositoryRelativePath?: string | null;
}): string {
  const endLineNumber = input.endLineNumber ?? input.lineNumber;
  const range =
    input.lineNumber === null
      ? null
      : endLineNumber !== null && endLineNumber !== input.lineNumber
        ? `${input.lineNumber}-${endLineNumber}`
        : `${input.lineNumber}`;
  const file = range === null ? input.filePath : `${input.filePath}:${range}`;
  const repositoryName = input.repositoryName?.trim() ?? "";
  if (repositoryName === "") return file;
  const relativePath = input.repositoryRelativePath?.trim() ?? "";
  if (relativePath !== "" && relativePath !== repositoryName && relativePath !== ".") {
    return `${repositoryName} (${relativePath}) · ${file}`;
  }
  return `${repositoryName} · ${file}`;
}

export type ReviewSourceJumpReason =
  | "historical"
  | "unresolved"
  | "renamed"
  | "deleted"
  | "old-side"
  | "different-repository"
  | "unsafe-path"
  | "invalid-line"
  | "drifted";

export interface ReviewSourceTarget {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface ReviewSourceJump {
  readonly target: ReviewSourceTarget | null;
  readonly reason: ReviewSourceJumpReason | null;
}

export interface ReviewSourceSnapshot {
  readonly lineNumber: number;
  readonly lineText: string;
}

function isCurrentWorktreeDiffScope(scope: GitDiffScope): boolean {
  return scope === "working" || scope === "unstaged" || scope === "staged";
}

/** Normalizes a workspace-relative source path and rejects unsafe or virtual paths. */
export function normalizeReviewSourcePath(filePath: string): string | null {
  if (typeof filePath !== "string" || filePath === "") return null;
  if (/[\u0000-\u001f\u007f]/.test(filePath)) return null;
  if (
    filePath.startsWith("/") ||
    filePath.startsWith("\\") ||
    /^[A-Za-z]:/.test(filePath) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(filePath)
  ) {
    return null;
  }
  const parts = filePath.split(/[\\/]/);
  if (parts.includes("..")) return null;
  const segments = filePath
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return null;
  return segments.join("/");
}

function isRootWorkspaceRepository(input: {
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
}): boolean {
  const relative = input.repositoryRelativePath?.trim() ?? "";
  return (
    input.repositoryKey === null &&
    (input.repositoryName?.trim() ?? "") === "" &&
    (relative === "" || relative === ".")
  );
}

function reviewSourceJumpFromLines(input: {
  readonly scope: GitDiffScope;
  readonly status?: "exact" | "moved" | "unresolved";
  readonly filePath: string | null;
  readonly previousPath: string | null;
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
  readonly side: ReviewAnchorSide | null;
  readonly lines: readonly ReviewDiffLine[];
}): ReviewSourceJump {
  if (!isCurrentWorktreeDiffScope(input.scope)) {
    return { target: null, reason: "historical" };
  }
  if (input.status === "unresolved" || input.lines.length === 0) {
    return { target: null, reason: "unresolved" };
  }
  if (
    input.previousPath !== null ||
    input.lines.some((line) => line.previousPath !== null)
  ) {
    return { target: null, reason: "renamed" };
  }
  if (input.lines.some((line) => line.fileDeleted)) {
    return { target: null, reason: "deleted" };
  }
  if (input.side !== "new" || input.lines.some((line) => line.side !== "new")) {
    return { target: null, reason: "old-side" };
  }
  if (
    !isRootWorkspaceRepository(input) ||
    input.lines.some((line) => !isRootWorkspaceRepository(line))
  ) {
    return { target: null, reason: "different-repository" };
  }
  const normalizedPath =
    input.filePath === null ? null : normalizeReviewSourcePath(input.filePath);
  if (normalizedPath === null) {
    return { target: null, reason: "unsafe-path" };
  }
  if (input.lines.some((line) => line.filePath !== input.filePath)) {
    return { target: null, reason: "invalid-line" };
  }
  let previousNumber: number | null = null;
  for (const line of input.lines) {
    if (
      !line.annotatable ||
      (line.kind !== "add" && line.kind !== "context") ||
      line.newLineNumber === null ||
      !Number.isInteger(line.newLineNumber) ||
      line.newLineNumber < 1 ||
      line.lineNumber !== line.newLineNumber
    ) {
      return { target: null, reason: "invalid-line" };
    }
    if (previousNumber !== null && line.newLineNumber !== previousNumber + 1) {
      return { target: null, reason: "invalid-line" };
    }
    previousNumber = line.newLineNumber;
  }
  const startLine = input.lines[0]!.newLineNumber!;
  const endLine = input.lines[input.lines.length - 1]!.newLineNumber!;
  return {
    target: { path: normalizedPath, startLine, endLine },
    reason: null,
  };
}

/** Plans a source jump for a confirmed annotation using its current resolved lines. */
export function reviewSourceJumpForResolved(
  scope: GitDiffScope,
  entry: ResolvedReviewAnnotation,
): ReviewSourceJump {
  const annotation = entry.annotation;
  return reviewSourceJumpFromLines({
    scope,
    status: entry.status,
    filePath: annotation.filePath,
    previousPath: annotation.previousPath,
    repositoryKey: annotation.repositoryKey,
    repositoryName: annotation.repositoryName,
    repositoryRelativePath: annotation.repositoryRelativePath,
    side: annotation.side,
    lines: entry.resolvedLines,
  });
}

/** Plans a source jump for the active comment composer target. */
export function reviewSourceJumpForTarget(
  scope: GitDiffScope,
  target: {
    readonly line: ReviewDiffLine;
    readonly lines: readonly ReviewDiffLine[];
  } | null,
): ReviewSourceJump {
  if (target === null || target.lines.length === 0) {
    return { target: null, reason: "unresolved" };
  }
  const lines = target.lines;
  const anchor = target.line;
  const previousPath =
    anchor.previousPath ?? lines.find((line) => line.previousPath !== null)?.previousPath ?? null;
  const repositoryKey =
    anchor.repositoryKey ?? lines.find((line) => line.repositoryKey !== null)?.repositoryKey ?? null;
  const repositoryName =
    anchor.repositoryName ?? lines.find((line) => line.repositoryName !== null)?.repositoryName ?? null;
  const repositoryRelativePath =
    anchor.repositoryRelativePath ??
    lines.find((line) => line.repositoryRelativePath !== null)?.repositoryRelativePath ??
    null;
  return reviewSourceJumpFromLines({
    scope,
    filePath: anchor.filePath,
    previousPath,
    repositoryKey,
    repositoryName,
    repositoryRelativePath,
    side: anchor.side,
    lines,
  });
}

export function reviewSourceSnapshotsFromResolved(
  entry: ResolvedReviewAnnotation,
): readonly ReviewSourceSnapshot[] {
  return entry.lines.map((line) => ({
    lineNumber: line.lineNumber,
    lineText: line.lineText,
  }));
}

export function reviewSourceSnapshotsFromTarget(target: {
  readonly lines: readonly ReviewDiffLine[];
}): readonly ReviewSourceSnapshot[] {
  return target.lines.map((line) => ({
    lineNumber: line.newLineNumber ?? -1,
    lineText: line.lineText,
  }));
}

/** Rejects a jump when the current workspace file no longer contains the quoted lines. */
export function verifyReviewSourceContent(input: {
  readonly target: ReviewSourceTarget;
  readonly snapshots: readonly ReviewSourceSnapshot[];
  readonly file: {
    readonly content: string;
    readonly binary?: boolean;
    readonly truncated?: boolean;
  } | null;
}): ReviewSourceJumpReason | null {
  const file = input.file;
  if (file === null || file.binary === true || typeof file.content !== "string") {
    return "drifted";
  }
  const { target, snapshots } = input;
  if (
    snapshots.length === 0 ||
    !Number.isInteger(target.startLine) ||
    !Number.isInteger(target.endLine) ||
    target.startLine < 1 ||
    target.endLine < target.startLine ||
    !snapshots.some((line) => line.lineNumber === target.startLine) ||
    !snapshots.some((line) => line.lineNumber === target.endLine)
  ) {
    return "invalid-line";
  }
  const lines = file.content
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  for (const snapshot of snapshots) {
    if (
      !Number.isInteger(snapshot.lineNumber) ||
      snapshot.lineNumber < target.startLine ||
      snapshot.lineNumber > target.endLine
    ) {
      return "invalid-line";
    }
    if (snapshot.lineNumber > lines.length) return "drifted";
    if (lines[snapshot.lineNumber - 1] !== snapshot.lineText) return "drifted";
  }
  return null;
}

export function reviewSourceJumpReasonMessage(
  reason: ReviewSourceJumpReason | null,
  target?: ReviewSourceTarget | null,
): string {
  switch (reason) {
    case "historical":
      return "Only current working-tree lines can open in Files; historical diff versions are not the current file.";
    case "unresolved":
      return "This line is not in the current diff and cannot open in Files.";
    case "renamed":
      return "Renamed files are not opened automatically from a diff.";
    case "deleted":
      return "Deleted files are not in the current workspace.";
    case "old-side":
      return "Old-side lines are not in the current file.";
    case "different-repository":
      return "This line belongs to a different repository and cannot open in this workspace.";
    case "unsafe-path":
      return "This file path is outside the workspace.";
    case "drifted":
      return target !== undefined && target !== null
        ? `Current file has drifted from this diff; refresh before opening ${target.path}:${target.startLine}.`
        : "Current file has drifted from this diff.";
    case "invalid-line":
      return "This line cannot be located safely in the current file.";
    case null:
      return "";
  }
}

function markdownFence(contents: string): string {
  let longest = 0;
  for (const match of contents.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function reviewKindLabel(kind: ReviewLineKind): string {
  return kind === "add" ? "added" : kind === "del" ? "deleted" : "context";
}

function reviewLineMarker(kind: ReviewLineKind): string {
  return kind === "add" ? "+" : kind === "del" ? "-" : " ";
}

/** Formats active-context annotations with their context, real path and side. */
export function formatReviewMessage(
  resolved: readonly ResolvedReviewAnnotation[],
): string {
  if (resolved.length === 0) return "## Review annotations";
  const contextLabels = [...new Set(resolved.map((entry) => entry.annotation.contextLabel))];
  const sections = resolved.map((entry) => {
    const annotation = entry.annotation;
    const location = reviewLocationLabel({
      filePath: annotation.filePath,
      lineNumber: entry.startLineNumber,
      endLineNumber: entry.lineNumber,
      repositoryName: annotation.repositoryName,
      repositoryRelativePath: annotation.repositoryRelativePath,
    });
    const isRange = entry.lines.length > 1;
    const fenceContents = isRange
      ? entry.lines
          .map((line) => `${reviewLineMarker(line.kind)}${line.lineText}`)
          .join("\n")
      : annotation.lineText;
    const fence = markdownFence(fenceContents);
    const snippet = fenceContents === "" ? " " : fenceContents;
    const heading = isRange
      ? `### \`${location}\` · ${entry.rangeLabel} · ${annotation.side} side`
      : `### \`${location}\` · ${reviewKindLabel(annotation.lineKind)} · ${annotation.side} side`;
    const parts = [
      heading,
      `${isRange ? `${fence}diff` : fence}\n${snippet}\n${fence}`,
    ];
    if (annotation.comment !== "") parts.push(annotation.comment);
    if (entry.status === "unresolved") {
      parts.push(
        isRange
          ? "_Lines not found in current diff; anchored to the original quoted lines._"
          : "_Line not found in current diff; anchored to the original quoted line._",
      );
    }
    return parts.join("\n\n");
  });
  const header =
    contextLabels.length === 1
      ? `Context: ${contextLabels[0]}`
      : contextLabels.map((label) => `Context: ${label}`).join("\n");
  return ["## Review annotations", header, ...sections].join("\n\n");
}
