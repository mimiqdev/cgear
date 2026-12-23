export interface TerminalFindMatch {
  readonly row: number;
  readonly index: number;
  readonly offset: number;
  readonly length: number;
}

export interface TerminalFindResult {
  readonly matches: readonly TerminalFindMatch[];
  readonly active: number;
}

export interface TerminalFindContextLine {
  readonly lineIndex: number;
  readonly lineNumber: number;
  readonly active: boolean;
  readonly before: string;
  readonly matched: string;
  readonly after: string;
  readonly truncatedStart: boolean;
  readonly truncatedEnd: boolean;
}

export interface TerminalFindContextOptions {
  readonly radius?: number;
  readonly maxChars?: number;
}

export const TERMINAL_FIND_CONTEXT_RADIUS = 2;
export const TERMINAL_FIND_CONTEXT_MAX_CHARS = 240;

const EMPTY_RESULT: TerminalFindResult = { matches: [], active: -1 };

// Folding and occurrence semantics mirror T3 Code `threadSearch.ts` (739704f1),
// which both terminal search and thread find use upstream.
const FOLDABLE_CHARACTER = /[ς‘’“”]/;
const foldCharacters = (text: string) =>
  FOLDABLE_CHARACTER.test(text)
    ? text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    : text;

const foldSearchCase = (text: string) =>
  foldCharacters(text.replaceAll("İ", "i").toLowerCase());

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const foldedPattern = (text: string) =>
  escapeRegExp(text).replace(/i(?!\u0307)/g, "i\\u0307?");

const directAsciiPattern = (text: string) =>
  escapeRegExp(text)
    .replace(/i/g, "(?:i\\u0307?|\\u0130)")
    .replace(/k/g, "[k\\u212a]")
    .replace(/'/g, "['\\u2018\\u2019]")
    .replace(/"/g, '["\\u201c\\u201d]');

const WHOLE_CHARACTER_END = "(?![\\p{M}\\u1160-\\u11FF\\uD7B0-\\uD7FF])";
const wholeCharacterEndFor = (text: string) =>
  /[\u1160-\u11A7\uD7B0-\uD7CA]$/u.test(text)
    ? WHOLE_CHARACTER_END
    : /[\u11A8-\u11FF\uD7CB-\uD7FF]$/u.test(text)
      ? "(?![\\p{M}\\u11A8-\\u11FF\\uD7CB-\\uD7FF])"
      : /\p{M}$/u.test(text)
        ? "(?!\\p{M})"
        : "";

const splitsCharacter = (text: string, end: number, unfolded = false) => {
  const next = text.charCodeAt(end);
  if (!(next >= 0x300) || (unfolded && next > 0x36f)) return false;
  const pair = text.slice(end - 1, end + 1);
  return (unfolded ? foldSearchCase(pair) : pair).normalize("NFC").length === 1;
};

function matchMixedForms(pattern: string): string {
  return pattern.replace(/\P{ASCII}/gu, (character: string, offset: number) => {
    const parts = [...character.normalize("NFD")];
    if (parts.length === 1) return character;
    const end = offset + character.length === pattern.length ? WHOLE_CHARACTER_END : "";
    const spellings = [character];
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("").normalize("NFC");
      spellings.push(escapeRegExp(prefix + parts.slice(i).join("")) + end);
    }
    return `(?:${spellings.join("|")})`;
  });
}

interface CompiledSearchQuery {
  readonly query: string;
  readonly folded: string;
  readonly pattern: RegExp | null;
  readonly dotted: RegExp | null;
  readonly unfolded: boolean;
}

let cachedQuery: CompiledSearchQuery | null = null;

function compileSearchQuery(query: string): CompiledSearchQuery {
  if (cachedQuery !== null && cachedQuery.query === query) return cachedQuery;
  const folded = foldSearchCase(query);
  const composed = foldSearchCase(query.normalize("NFC"));
  const decomposed = foldSearchCase(query.normalize("NFD"));
  const forms = [...new Set([decomposed, folded, composed])];
  const words = folded.split(/\s+/);
  const unfolded = forms.length === 1 && /^[\x00-\x7f]{3,}$/.test(folded);
  const anchor = words[0] === "" ? "(?<!\\s)" : "";
  let pattern: RegExp | null = null;
  if (unfolded) {
    pattern = new RegExp(`${anchor}${words.map(directAsciiPattern).join("\\s+")}`, "gi");
  } else if (words.length > 1 || forms.length > 1) {
    const alternatives = forms.map((form) => form.split(/\s+/).map(foldedPattern).join("\\s+"));
    if (forms.length > 1) {
      alternatives[forms.indexOf(decomposed)] += WHOLE_CHARACTER_END;
      if (forms.length > 2) alternatives[forms.indexOf(folded)] += wholeCharacterEndFor(folded);
      const literal = alternatives[forms.indexOf(composed)]!;
      const mixed = matchMixedForms(literal);
      if (mixed !== literal) alternatives.push(mixed);
    }
    pattern = new RegExp(`${anchor}(?:${alternatives.join("|")})`, "gu");
  }
  const dotted =
    pattern === null && folded.includes("i") ? new RegExp(foldedPattern(folded), "gu") : null;
  cachedQuery = { query, folded, pattern, dotted, unfolded };
  return cachedQuery;
}

function scanSearchOccurrences(
  text: string,
  query: string,
  offsets?: number[],
  lengths?: number[],
): number {
  if (text.length === 0 || query.length === 0) return 0;

  const compiled = compileSearchQuery(query);
  const { folded: foldedQuery, dotted, unfolded } = compiled;
  const foldedText = unfolded ? text : foldSearchCase(text);
  const pattern =
    compiled.pattern ?? (dotted !== null && foldedText.includes("\u0307") ? dotted : null);
  if (pattern !== null) {
    let count = 0;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(foldedText); match !== null; match = pattern.exec(foldedText)) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (splitsCharacter(foldedText, pattern.lastIndex, unfolded)) {
        pattern.lastIndex = match.index + (foldedText.codePointAt(match.index)! > 0xffff ? 2 : 1);
        continue;
      }
      offsets?.push(match.index);
      lengths?.push(match[0].length);
      count += 1;
    }
    return count;
  }

  let count = 0;
  let cursor = 0;
  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    if (!splitsCharacter(foldedText, offset + foldedQuery.length)) {
      offsets?.push(offset);
      lengths?.push(foldedQuery.length);
      count += 1;
    }
    cursor = offset + foldedQuery.length;
  }
  return count;
}

export function findTerminalMatches(
  lines: readonly string[],
  query: string,
): readonly TerminalFindMatch[] {
  if (query.length === 0) return [];
  const matches: TerminalFindMatch[] = [];
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    if (line.length === 0) continue;
    const offsets: number[] = [];
    const lengths: number[] = [];
    scanSearchOccurrences(line, query, offsets, lengths);
    for (let index = 0; index < offsets.length; index += 1) {
      matches.push({
        row,
        index,
        offset: offsets[index]!,
        length: lengths[index]!,
      });
    }
  }
  return matches;
}

export function searchTerminalFind(
  lines: readonly string[],
  query: string,
): TerminalFindResult {
  if (query.length === 0) return EMPTY_RESULT;
  const matches = findTerminalMatches(lines, query);
  return { matches, active: matches.length > 0 ? matches.length - 1 : -1 };
}

function clampFindIndex(index: number, total: number): number {
  if (total <= 0 || !Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.trunc(index), total - 1);
}

export function stepTerminalFindIndex(
  index: number,
  total: number,
  delta: number,
): number {
  if (total <= 0) return 0;
  const clamped = clampFindIndex(index, total);
  return (((clamped + delta) % total) + total) % total;
}

export function stepTerminalFindResult(
  result: TerminalFindResult,
  forward: boolean,
): TerminalFindResult {
  if (result.matches.length === 0) return result;
  const active = stepTerminalFindIndex(
    result.active,
    result.matches.length,
    forward ? 1 : -1,
  );
  return { matches: result.matches, active };
}

export function formatTerminalFindCount(active: number, total: number): string {
  return total <= 0 ? "0/0" : `${clampFindIndex(active, total) + 1}/${total}`;
}

export function reconcileTerminalFindResult(
  lines: readonly string[],
  query: string,
  previous: TerminalFindResult,
): TerminalFindResult {
  if (query.length === 0) return EMPTY_RESULT;
  const matches = findTerminalMatches(lines, query);
  if (matches.length === 0) return { matches, active: -1 };
  const previousMatch =
    previous.active >= 0 && previous.active < previous.matches.length
      ? previous.matches[previous.active]
      : undefined;
  if (previousMatch === undefined) {
    return { matches, active: matches.length - 1 };
  }
  const exact = matches.findIndex(
    (match) => match.row === previousMatch.row && match.index === previousMatch.index,
  );
  if (exact >= 0) return { matches, active: exact };
  const after = matches.findIndex(
    (match) =>
      match.row > previousMatch.row ||
      (match.row === previousMatch.row && match.index > previousMatch.index),
  );
  return { matches, active: after >= 0 ? after : matches.length - 1 };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeWindowStart(text: string, start: number): number {
  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    return start - 1;
  }
  return start;
}

function safeWindowEnd(text: string, start: number, end: number): number {
  if (
    end > start &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function contextLine(
  lines: readonly string[],
  lineIndex: number,
  match: TerminalFindMatch | null,
  maxChars: number,
): TerminalFindContextLine | null {
  const line = lines[lineIndex];
  if (line === undefined) return null;
  if (match === null) {
    const truncated = line.length > maxChars;
    const end = truncated ? safeWindowEnd(line, 0, maxChars) : line.length;
    return {
      lineIndex,
      lineNumber: lineIndex + 1,
      active: false,
      before: truncated ? `${line.slice(0, end)}…` : line,
      matched: "",
      after: "",
      truncatedStart: false,
      truncatedEnd: truncated,
    };
  }

  const rawStart = Math.min(Math.max(match.offset, 0), line.length);
  const rawEnd = Math.min(Math.max(match.offset + match.length, rawStart), line.length);
  if (line.length <= maxChars) {
    return {
      lineIndex,
      lineNumber: lineIndex + 1,
      active: true,
      before: line.slice(0, rawStart),
      matched: line.slice(rawStart, rawEnd),
      after: line.slice(rawEnd),
      truncatedStart: false,
      truncatedEnd: false,
    };
  }

  const matchLength = rawEnd - rawStart;
  const windowSize = Math.max(8, maxChars);
  let start: number;
  let end: number;
  if (matchLength >= windowSize) {
    start = rawStart;
    end = Math.min(line.length, start + windowSize);
  } else {
    const padding = Math.floor((windowSize - matchLength) / 2);
    start = Math.min(
      Math.max(0, rawStart - padding),
      Math.max(0, line.length - windowSize),
    );
    end = Math.min(line.length, start + windowSize);
  }
  start = safeWindowStart(line, start);
  end = safeWindowEnd(line, start, end);
  const visibleMatchStart = Math.min(Math.max(rawStart, start), end);
  const visibleMatchEnd = Math.min(Math.max(rawEnd, visibleMatchStart), end);
  const truncatedStart = start > 0;
  const truncatedEnd = end < line.length;
  return {
    lineIndex,
    lineNumber: lineIndex + 1,
    active: true,
    before: `${truncatedStart ? "…" : ""}${line.slice(start, visibleMatchStart)}`,
    matched: line.slice(visibleMatchStart, visibleMatchEnd),
    after: `${line.slice(visibleMatchEnd, end)}${truncatedEnd ? "…" : ""}`,
    truncatedStart,
    truncatedEnd,
  };
}

export function buildTerminalFindContext(
  lines: readonly string[],
  match: TerminalFindMatch | null,
  options: TerminalFindContextOptions = {},
): readonly TerminalFindContextLine[] {
  if (match === null || match.row < 0 || match.row >= lines.length) return [];
  const radius = Math.max(
    0,
    Math.trunc(options.radius ?? TERMINAL_FIND_CONTEXT_RADIUS),
  );
  const maxChars = Math.max(
    8,
    Math.trunc(options.maxChars ?? TERMINAL_FIND_CONTEXT_MAX_CHARS),
  );
  const start = Math.max(0, match.row - radius);
  const end = Math.min(lines.length - 1, match.row + radius);
  const context: TerminalFindContextLine[] = [];
  for (let lineIndex = start; lineIndex <= end; lineIndex += 1) {
    const entry = contextLine(
      lines,
      lineIndex,
      lineIndex === match.row ? match : null,
      maxChars,
    );
    if (entry !== null) context.push(entry);
  }
  return context;
}
