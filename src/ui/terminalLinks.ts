export interface TerminalUrlLink {
  readonly kind: "url";
  readonly text: string;
  readonly url: string;
  readonly start: number;
  readonly end: number;
}

export interface TerminalFileLink {
  readonly kind: "file";
  readonly text: string;
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly start: number;
  readonly end: number;
}

export type TerminalLinkMatch = TerminalUrlLink | TerminalFileLink;

const WORD = String.raw`\p{L}\p{M}\p{N}_\u200C\u200D`;
const URL_PATTERN = new RegExp(
  String.raw`https?://(?:[${WORD}\-.~:/?#@!$&*+,;=%]|\([^\s()]*\)|\[[^\s[\]]*\])+(?<![.,:;!?*])`,
  "giu",
);

const FIRST_CHAR = String.raw`[${WORD}.~@$+\-]`;
const TOKEN_START = String.raw`(?<![${WORD}.~@$+\-/\\:])`;
const PATH_CHAR = String.raw`(?:[${WORD}.~@$+\-#=%]|\[{1,2}[${WORD}.\-]+\]{1,2}(?=[${WORD}./\\\-])|\([${WORD}.\-]+\)(?=[/\\]))`;
const LINE_AND_COLUMN = String.raw`(?::\d+){0,2}`;
const PATH_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(?:(?:[A-Za-z]:|${FIRST_CHAR}+)?(?:[/\\]${PATH_CHAR}+)+(?:(?<!\.)|(?<=[/\\]\.{1,2}))|${FIRST_CHAR}+\.\p{L}[${WORD}]*(?=:\d|\(\d+[,:)]|[,:]?(?: on)? line \d))${LINE_AND_COLUMN}`,
  "gu",
);
const QUOTED_PATTERN =
  /(?<![\p{L}\p{M}\p{N}_])(["'`])([^"'`\r\n]+)\1(?![\p{L}\p{M}\p{N}_])/gu;
const POSITION_AFTER_PATH_PATTERN =
  /^(?:\((\d+)(?:[,:] ?(\d+))?\)|["'`]?[,:]?(?: on)? line (\d+)\b)/u;

interface ParsedFileReference {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

function overlaps(
  spans: readonly { readonly start: number; readonly end: number }[],
  start: number,
  end: number,
): boolean {
  return spans.some((span) => start < span.end && span.start < end);
}

function parsePositiveInteger(raw: string): number | null {
  if (!/^\d+$/u.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

/**
 * Normalizes a path that must stay inside the thread workspace. Absolute,
 * home, drive, UNC, control-character, backslash, scheme and parent-traversal
 * forms are rejected instead of being resolved.
 */
export function normalizeWorkspaceRelativePath(raw: string): string | null {
  if (
    raw.length === 0 ||
    raw.length > 1024 ||
    raw !== raw.trim() ||
    /[\u0000-\u001f\u007f\u2028\u2029]/u.test(raw) ||
    raw.includes("\\") ||
    raw.includes(":") ||
    raw.startsWith("/") ||
    raw.startsWith("~") ||
    /^[A-Za-z]:/u.test(raw)
  ) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") {
      if (segment === "") return null;
      continue;
    }
    if (segment === "..") return null;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  return segments.join("/");
}

function looksLikeFile(path: string): boolean {
  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  if (name.length === 0 || name === "." || name === "..") return false;
  if (name.startsWith(".") && !name.slice(1).includes(".")) return name.length > 1;
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1;
}

function splitPathSuffix(raw: string): ParsedFileReference | null {
  if (raw === "" || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(raw)) return null;
  const suffix = /^(.*?):(\d+)(?::(\d+))?$/u.exec(raw);
  const rawPath = suffix === null ? raw : (suffix[1] ?? "");
  const path = normalizeWorkspaceRelativePath(rawPath);
  if (path === null) return null;
  if (suffix === null) return { path };
  const line = parsePositiveInteger(suffix[2] ?? "");
  if (line === null) return null;
  if (suffix[3] === undefined) return { path, line };
  const column = parsePositiveInteger(suffix[3]);
  if (column === null) return null;
  return { path, line, column };
}

function acceptsFileShape(
  reference: ParsedFileReference,
  hadSlash: boolean,
): ParsedFileReference | null {
  if (reference.line === undefined && !hadSlash) return null;
  if (reference.line === undefined && !looksLikeFile(reference.path)) return null;
  return reference;
}

/** True only for an absolute http(s) URL without embedded credentials. */
export function isSafeTerminalHttpUrl(raw: string): boolean {
  if (
    raw === "" ||
    raw !== raw.trim() ||
    /[\s\u0000-\u001f\u007f\u2028\u2029]/u.test(raw) ||
    !/^https?:\/\//iu.test(raw)
  ) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname !== "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

export function formatTerminalLinkLabel(link: TerminalLinkMatch): string {
  if (link.kind === "url") return link.text;
  const column = link.column === undefined ? "" : `:${link.column}`;
  return link.line === undefined
    ? link.path
    : `${link.path}:${link.line}${column}`;
}

/**
 * Extracts only safe explicit link candidates: http(s) URLs and workspace
 * relative file paths (optionally with :line[:column], (line,column) or
 * line-N suffixes). Nothing is opened or resolved against the filesystem here.
 */
export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  if (line.length === 0) return [];
  const links: TerminalLinkMatch[] = [];
  const covered: Array<{ readonly start: number; readonly end: number }> = [];

  for (const match of line.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    const text = match[0];
    const end = start + text.length;
    covered.push({ start, end });
    if (isSafeTerminalHttpUrl(text)) {
      links.push({ kind: "url", text, url: text, start, end });
    }
  }

  for (const match of line.matchAll(QUOTED_PATTERN)) {
    const start = match.index ?? 0;
    const inner = match[2] ?? "";
    const innerStart = start + 1;
    const innerEnd = innerStart + inner.length;
    const quotedEnd = innerEnd + 1;
    if (overlaps(covered, start, quotedEnd)) {
      covered.push({ start, end: quotedEnd });
      continue;
    }
    if (inner.length === 0) {
      covered.push({ start, end: quotedEnd });
      continue;
    }
    const split = splitPathSuffix(inner);
    if (split === null) {
      covered.push({ start, end: quotedEnd });
      continue;
    }
    let reference = split;
    let end = quotedEnd;
    if (reference.line === undefined) {
      const after = POSITION_AFTER_PATH_PATTERN.exec(line.slice(end));
      if (after !== null) {
        const parsedLine = parsePositiveInteger(after[1] ?? after[3] ?? "");
        if (parsedLine !== null) {
          let parsedColumn: number | undefined;
          if (after[2] !== undefined) {
            parsedColumn = parsePositiveInteger(after[2]) ?? undefined;
          }
          reference = {
            ...reference,
            line: parsedLine,
            ...(parsedColumn !== undefined ? { column: parsedColumn } : {}),
          };
          end += after[0].length;
        }
      }
    }
    const parsed = acceptsFileShape(reference, inner.includes("/") || inner.includes("\\"));
    covered.push({ start, end });
    if (parsed === null) continue;
    links.push({
      kind: "file",
      text:
        split.line === undefined && parsed.line !== undefined
          ? `${inner}:${parsed.line}${parsed.column === undefined ? "" : `:${parsed.column}`}`
          : inner,
      path: parsed.path,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      start: innerStart,
      end: innerEnd,
    });
  }

  for (const match of line.matchAll(PATH_PATTERN)) {
    const start = match.index ?? 0;
    let rawPath = match[0];
    let end = start + rawPath.length;
    if (overlaps(covered, start, end)) continue;
    if (/[\r\n]/u.test(rawPath)) continue;
    if (/\.$/u.test(rawPath) && !/(?:^|[/\\])\.{1,2}$/u.test(rawPath)) {
      rawPath = rawPath.slice(0, -1);
      end -= 1;
      if (rawPath.length === 0) continue;
    }

    const hadSlash = rawPath.includes("/") || rawPath.includes("\\");
    const split = splitPathSuffix(rawPath);
    if (split === null) continue;
    let reference = split;
    let matchedText = rawPath;
    if (reference.line === undefined) {
      const after = POSITION_AFTER_PATH_PATTERN.exec(line.slice(end));
      if (after !== null) {
        const parsedLine = parsePositiveInteger(after[1] ?? after[3] ?? "");
        if (parsedLine !== null) {
          let parsedColumn: number | undefined;
          if (after[2] !== undefined) {
            parsedColumn = parsePositiveInteger(after[2]) ?? undefined;
          }
          reference = {
            ...reference,
            line: parsedLine,
            ...(parsedColumn !== undefined ? { column: parsedColumn } : {}),
          };
          matchedText = line.slice(start, end + after[0].length);
          end += after[0].length;
        }
      }
    }
    const parsed = acceptsFileShape(reference, hadSlash);
    if (parsed === null) continue;
    if (overlaps(covered, start, end)) continue;
    covered.push({ start, end });
    links.push({
      kind: "file",
      text: matchedText,
      path: parsed.path,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      start,
      end,
    });
  }

  return links.sort((left, right) => left.start - right.start);
}
