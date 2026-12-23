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
}

export interface ResolvedReviewAnnotation {
  readonly annotation: ReviewAnnotation;
  readonly status: "exact" | "moved" | "unresolved";
  readonly line: ReviewDiffLine | null;
  readonly anchorKey: string | null;
  readonly lineNumber: number;
  readonly statusLabel: string | null;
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
  const raw = line.slice(4);
  const token = raw.startsWith('"') ? readQuotedToken(raw, 0).value : raw;
  if (token === "/dev/null") return null;
  return stripGitPrefix(token, prefix);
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
      previousPath ?? (oldPath !== null && oldPath !== newPath ? oldPath : null);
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

export function createReviewAnnotation(input: {
  readonly id: string;
  readonly context: ReviewAnnotationContext;
  readonly line: ReviewDiffLine;
  readonly comment: string;
}): ReviewAnnotation | null {
  const line = input.line;
  const comment = input.comment.trim();
  if (
    comment === "" ||
    !line.annotatable ||
    line.filePath === null ||
    line.side === null ||
    line.lineNumber === null ||
    (line.kind !== "add" && line.kind !== "del" && line.kind !== "context")
  ) {
    return null;
  }
  const copied = reviewLineFromTarget(line);
  return {
    id: input.id,
    contextKey: input.context.key,
    contextLabel: input.context.label,
    context: input.context,
    repositoryKey: copied.repositoryKey,
    repositoryName: copied.repositoryName,
    repositoryRelativePath: copied.repositoryRelativePath,
    filePath: copied.filePath!,
    previousPath: copied.previousPath,
    side: copied.side!,
    lineNumber: copied.lineNumber!,
    lineKind: copied.kind as ReviewLineKind,
    lineText: copied.lineText,
    contextBefore: copied.contextBefore,
    contextAfter: copied.contextAfter,
    comment,
  };
}

function sameContextLines(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function resolveOne(
  annotation: ReviewAnnotation,
  lines: readonly ReviewDiffLine[],
): ResolvedReviewAnnotation {
  const candidates = lines.filter(
    (line) =>
      line.annotatable &&
      line.repositoryKey === annotation.repositoryKey &&
      line.filePath === annotation.filePath,
  );
  const matchingText = candidates.filter(
    (line) =>
      line.side === annotation.side &&
      line.kind === annotation.lineKind &&
      line.lineText === annotation.lineText,
  );
  let relocated: ReviewDiffLine | null = null;
  if (matchingText.length === 1) {
    relocated = matchingText[0]!;
  } else if (matchingText.length > 1) {
    const withContext = matchingText.filter(
      (line) =>
        sameContextLines(line.contextBefore, annotation.contextBefore) &&
        sameContextLines(line.contextAfter, annotation.contextAfter),
    );
    if (withContext.length === 1) relocated = withContext[0]!;
  }
  if (relocated !== null) {
    const exactAnchor =
      relocated.side === annotation.side &&
      relocated.lineNumber === annotation.lineNumber &&
      relocated.kind === annotation.lineKind;
    if (exactAnchor) {
      return {
        annotation,
        status: "exact",
        line: relocated,
        anchorKey: relocated.annotationKey,
        lineNumber: annotation.lineNumber,
        statusLabel: null,
      };
    }
    return {
      annotation,
      status: "moved",
      line: relocated,
      anchorKey: relocated.annotationKey,
      lineNumber: relocated.lineNumber ?? annotation.lineNumber,
      statusLabel: `Moved to L${relocated.lineNumber ?? annotation.lineNumber}`,
    };
  }
  return {
    annotation,
    status: "unresolved",
    line: null,
    anchorKey: null,
    lineNumber: annotation.lineNumber,
    statusLabel: "Line not found in current diff",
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
  readonly repositoryName?: string | null;
  readonly repositoryRelativePath?: string | null;
}): string {
  const file =
    input.lineNumber === null ? input.filePath : `${input.filePath}:${input.lineNumber}`;
  const repositoryName = input.repositoryName?.trim() ?? "";
  if (repositoryName === "") return file;
  const relativePath = input.repositoryRelativePath?.trim() ?? "";
  if (relativePath !== "" && relativePath !== repositoryName && relativePath !== ".") {
    return `${repositoryName} (${relativePath}) · ${file}`;
  }
  return `${repositoryName} · ${file}`;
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
      lineNumber: entry.lineNumber,
      repositoryName: annotation.repositoryName,
      repositoryRelativePath: annotation.repositoryRelativePath,
    });
    const fence = markdownFence(annotation.lineText);
    const snippet = annotation.lineText === "" ? " " : annotation.lineText;
    const parts = [
      `### \`${location}\` · ${reviewKindLabel(annotation.lineKind)} · ${annotation.side} side`,
      `${fence}\n${snippet}\n${fence}`,
      annotation.comment,
    ];
    if (entry.status === "unresolved") {
      parts.push("_Line not found in current diff; anchored to the original quoted line._");
    }
    return parts.join("\n\n");
  });
  const header =
    contextLabels.length === 1
      ? `Context: ${contextLabels[0]}`
      : contextLabels.map((label) => `Context: ${label}`).join("\n");
  return ["## Review annotations", header, ...sections].join("\n\n");
}
