import type { FileSearchMatchRange } from "../contracts";
import { buildSearchPreviewSegments, type SearchPreviewSegment } from "./filesSearch";

/**
 * Content-search previews are bounded single lines. Syntax tokenization stays
 * line-local and falls back to plain text for very long lines or unknown file
 * types so rendering never stalls.
 */
export const MAX_SYNTAX_HIGHLIGHT_LINE_CHARS = 500;
export const MAX_SYNTAX_TOKEN_COUNT = 200;

export type SearchSyntaxLanguage =
  | "typescript"
  | "javascript"
  | "rust"
  | "json"
  | "css"
  | "markdown"
  | "html"
  | "xml"
  | "yaml"
  | "toml"
  | "shell"
  | "python"
  | "go"
  | "c"
  | "cpp"
  | "java"
  | "csharp"
  | "kotlin"
  | "swift"
  | "php"
  | "sql";

export type SearchSyntaxTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "literal"
  | "type"
  | "function"
  | "tag"
  | "attribute"
  | "property";

export interface SearchSyntaxToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly kind: SearchSyntaxTokenKind;
}

export interface SearchSyntaxRun {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly kind: SearchSyntaxTokenKind;
}

export interface SearchHighlightSegment extends SearchPreviewSegment {
  readonly runs: readonly SearchSyntaxRun[];
}

export interface SearchLineHighlight {
  readonly line: string;
  readonly language: SearchSyntaxLanguage | null;
  readonly syntaxEnabled: boolean;
  readonly tokens: readonly SearchSyntaxToken[];
  readonly segments: readonly SearchHighlightSegment[];
}

const EXTENSION_LANGUAGES: Readonly<Record<string, SearchSyntaxLanguage>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  less: "css",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  xsl: "xml",
  xslt: "xml",
  xsd: "xml",
  plist: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ksh: "shell",
  py: "python",
  pyw: "python",
  go: "go",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  ipp: "cpp",
  java: "java",
  cs: "csharp",
  csx: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  php: "php",
  sql: "sql",
};

const SPECIAL_FILE_LANGUAGES: Readonly<Record<string, SearchSyntaxLanguage>> = {
  dockerfile: "shell",
  makefile: "shell",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".profile": "shell",
};

export function searchSyntaxLanguageForPath(path: string): SearchSyntaxLanguage | null {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const base = path.slice(separator + 1).toLowerCase();
  if (base === "") return null;
  const special = SPECIAL_FILE_LANGUAGES[base];
  if (special !== undefined) return special;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return EXTENSION_LANGUAGES[base.slice(dot + 1)] ?? null;
}

const TOKEN_CLASSES: Readonly<Record<SearchSyntaxTokenKind, string>> = {
  plain: "",
  keyword: "text-purple-600 dark:text-purple-400",
  string: "text-emerald-700 dark:text-emerald-300",
  comment: "text-muted-foreground/80 italic",
  number: "text-amber-700 dark:text-amber-300",
  literal: "text-amber-700 dark:text-amber-300",
  type: "text-sky-700 dark:text-sky-300",
  function: "text-sky-700 dark:text-sky-300",
  tag: "text-sky-700 dark:text-sky-300",
  attribute: "text-amber-700 dark:text-amber-300",
  property: "text-sky-600 dark:text-sky-400",
};

export function syntaxTokenClass(kind: SearchSyntaxTokenKind): string {
  return TOKEN_CLASSES[kind];
}

type GenericFamily = "clike" | "hash" | "css" | "markup" | "markdown";
type KeyValueSyntax = "yaml" | "toml" | null;

interface LanguageSpec {
  readonly family: GenericFamily;
  readonly keywords: ReadonlySet<string>;
  readonly literals: ReadonlySet<string>;
  readonly types: ReadonlySet<string>;
  readonly lineComments: readonly string[];
  readonly blockComments: boolean;
  readonly singleQuotes: boolean;
  readonly doubleQuotes: boolean;
  readonly backtickStrings: boolean;
  readonly hashCommentNeedsBoundary: boolean;
  readonly caseInsensitive: boolean;
  readonly jsonKeys: boolean;
  readonly keyValue: KeyValueSyntax;
}

const NO_WORDS: ReadonlySet<string> = new Set();

function words(...items: string[]): ReadonlySet<string> {
  return new Set(items.flatMap((item) => item.split(/\s+/)).filter((item) => item !== ""));
}

const TS_KEYWORDS = words(
  "abstract as asserts async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface is keyof let module namespace new of override package private protected public readonly require return satisfies set static super switch this throw try type typeof var void while with yield",
);
const TS_LITERALS = words("true false null undefined NaN Infinity");
const TS_TYPES = words(
  "any boolean bigint never number object string symbol unknown void Promise Array ReadonlyArray Record Partial Required Readonly Pick Omit Map WeakMap Set WeakSet Date RegExp Error HTMLElement JSX Element",
);
const JS_KEYWORDS = words(
  "async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield",
);
const JS_LITERALS = words("true false null undefined NaN Infinity");
const JS_TYPES = words(
  "Array Map WeakMap Set WeakSet Date RegExp Error Promise Object String Number Boolean Symbol BigInt",
);
const RUST_KEYWORDS = words(
  "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while",
);
const RUST_LITERALS = words("true false None Some Ok Err");
const RUST_TYPES = words(
  "bool char str String Vec Option Result Box Arc Rc HashMap HashSet BTreeMap i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64",
);
const GO_KEYWORDS = words(
  "break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var",
);
const GO_LITERALS = words("true false nil iota");
const GO_TYPES = words(
  "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any",
);
const PYTHON_KEYWORDS = words(
  "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case",
);
const PYTHON_LITERALS = words("True False None");
const PYTHON_TYPES = words(
  "int float str bool list dict set tuple bytes object Any Optional Union List Dict Set Tuple Callable",
);
const C_LIKE_KEYWORDS = words(
  "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var let function func struct union typedef sizeof namespace using template typename virtual override sealed record data object companion suspend fun val when is in as typealias open internal lateinit",
);
const C_LIKE_LITERALS = words("true false null nullptr NULL nil");
const C_LIKE_TYPES = words(
  "String Integer Boolean Object Array List Map Set Int Long Double Float Char Void Any Unit bool string bytes size_t uint8_t uint16_t uint32_t uint64_t int8_t int16_t int32_t int64_t vec",
);
const SHELL_KEYWORDS = words(
  "if then else elif fi for while until do done case esac function in select time coproc export local readonly declare typeset return exit break continue source",
);
const YAML_LITERALS = words("true false null yes no on off");
const SQL_KEYWORDS = words(
  "select from where insert into update delete create table alter drop index view join left right inner outer full cross on group by order having limit offset union all distinct as and or not null is like between in case when then else end true false begin commit rollback transaction values set primary key foreign references unique default check constraint exists count sum avg min max with returning asc desc",
);
const SQL_LITERALS = words("true false null");
const CSS_KEYWORDS = words(
  "media import keyframes font-face supports layer container charset namespace important from to and not only screen print",
);

const BASE_SPEC: LanguageSpec = {
  family: "clike",
  keywords: NO_WORDS,
  literals: NO_WORDS,
  types: NO_WORDS,
  lineComments: [],
  blockComments: false,
  singleQuotes: false,
  doubleQuotes: false,
  backtickStrings: false,
  hashCommentNeedsBoundary: false,
  caseInsensitive: false,
  jsonKeys: false,
  keyValue: null,
};

const LANGUAGE_SPECS: Readonly<Record<SearchSyntaxLanguage, LanguageSpec>> = {
  typescript: {
    ...BASE_SPEC,
    keywords: TS_KEYWORDS,
    literals: TS_LITERALS,
    types: TS_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
    backtickStrings: true,
  },
  javascript: {
    ...BASE_SPEC,
    keywords: JS_KEYWORDS,
    literals: JS_LITERALS,
    types: JS_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
    backtickStrings: true,
  },
  rust: {
    ...BASE_SPEC,
    keywords: RUST_KEYWORDS,
    literals: RUST_LITERALS,
    types: RUST_TYPES,
    lineComments: ["//"],
    blockComments: true,
    doubleQuotes: true,
  },
  json: {
    ...BASE_SPEC,
    literals: words("true false null"),
    doubleQuotes: true,
    jsonKeys: true,
  },
  css: {
    ...BASE_SPEC,
    family: "css",
    keywords: CSS_KEYWORDS,
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  markdown: {
    ...BASE_SPEC,
    family: "markdown",
  },
  html: {
    ...BASE_SPEC,
    family: "markup",
  },
  xml: {
    ...BASE_SPEC,
    family: "markup",
  },
  yaml: {
    ...BASE_SPEC,
    family: "hash",
    literals: YAML_LITERALS,
    lineComments: ["#"],
    singleQuotes: true,
    doubleQuotes: true,
    keyValue: "yaml",
  },
  toml: {
    ...BASE_SPEC,
    family: "hash",
    literals: words("true false"),
    lineComments: ["#"],
    singleQuotes: true,
    doubleQuotes: true,
    keyValue: "toml",
  },
  shell: {
    ...BASE_SPEC,
    family: "hash",
    keywords: SHELL_KEYWORDS,
    literals: words("true false"),
    lineComments: ["#"],
    singleQuotes: true,
    doubleQuotes: true,
    backtickStrings: true,
    hashCommentNeedsBoundary: true,
  },
  python: {
    ...BASE_SPEC,
    family: "hash",
    keywords: PYTHON_KEYWORDS,
    literals: PYTHON_LITERALS,
    types: PYTHON_TYPES,
    lineComments: ["#"],
    singleQuotes: true,
    doubleQuotes: true,
  },
  go: {
    ...BASE_SPEC,
    keywords: GO_KEYWORDS,
    literals: GO_LITERALS,
    types: GO_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
    backtickStrings: true,
  },
  c: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  cpp: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  java: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  csharp: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  kotlin: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  swift: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
  },
  php: {
    ...BASE_SPEC,
    keywords: C_LIKE_KEYWORDS,
    literals: C_LIKE_LITERALS,
    types: C_LIKE_TYPES,
    lineComments: ["//", "#"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
    hashCommentNeedsBoundary: true,
  },
  sql: {
    ...BASE_SPEC,
    keywords: SQL_KEYWORDS,
    literals: SQL_LITERALS,
    lineComments: ["--"],
    blockComments: true,
    singleQuotes: true,
    doubleQuotes: true,
    caseInsensitive: true,
  },
};

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function isHexDigit(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= "0" && char <= "9") ||
      (char >= "a" && char <= "f") ||
      (char >= "A" && char <= "F"))
  );
}

function isIdentStart(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= "a" && char <= "z") ||
      (char >= "A" && char <= "Z") ||
      char === "_" ||
      char === "$")
  );
}

function isIdentPart(char: string | undefined): boolean {
  return isIdentStart(char) || isDigit(char);
}

function nextNonWhitespaceIndex(line: string, start: number): number {
  let index = start;
  while (index < line.length && isWhitespace(line[index])) index += 1;
  return index;
}

function appendToken(
  tokens: SearchSyntaxToken[],
  line: string,
  start: number,
  end: number,
  kind: SearchSyntaxTokenKind,
): boolean {
  const from = Math.max(0, Math.min(line.length, start));
  const to = Math.max(from, Math.min(line.length, end));
  if (to <= from) return true;
  const previous = tokens[tokens.length - 1];
  if (previous !== undefined && previous.end === from && previous.kind === kind) {
    tokens[tokens.length - 1] = {
      text: line.slice(previous.start, to),
      start: previous.start,
      end: to,
      kind,
    };
    return true;
  }
  tokens.push({
    text: line.slice(from, to),
    start: from,
    end: to,
    kind,
  });
  return tokens.length <= MAX_SYNTAX_TOKEN_COUNT;
}

function scanQuoted(
  line: string,
  start: number,
  quote: string,
  triple: boolean,
  allowEscape: boolean,
): number {
  const delimiter = triple ? quote.repeat(3) : quote;
  let index = start + delimiter.length;
  while (index < line.length) {
    if (allowEscape && line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line.startsWith(delimiter, index)) return index + delimiter.length;
    index += 1;
  }
  return line.length;
}

function scanNumber(line: string, start: number): number {
  let index = start;
  const second = line[start + 1];
  if (line[start] === "0" && (second === "x" || second === "X")) {
    index += 2;
    while (index < line.length && (isHexDigit(line[index]) || line[index] === "_")) {
      index += 1;
    }
    return index;
  }
  if (
    line[start] === "0" &&
    (second === "b" || second === "B" || second === "o" || second === "O")
  ) {
    index += 2;
    while (
      index < line.length &&
      ((line[index] >= "0" && line[index] <= "7") || line[index] === "_")
    ) {
      index += 1;
    }
    return index;
  }
  if (line[index] === "." && isDigit(line[index + 1])) {
    index += 1;
  }
  while (index < line.length && (isDigit(line[index]) || line[index] === "_")) {
    index += 1;
  }
  if (line[index] === "." && isDigit(line[index + 1])) {
    index += 1;
    while (index < line.length && (isDigit(line[index]) || line[index] === "_")) {
      index += 1;
    }
  }
  if (line[index] === "e" || line[index] === "E") {
    let exponent = index + 1;
    if (line[exponent] === "+" || line[exponent] === "-") exponent += 1;
    if (isDigit(line[exponent])) {
      index = exponent + 1;
      while (index < line.length && (isDigit(line[index]) || line[index] === "_")) {
        index += 1;
      }
    }
  }
  while (index < line.length && isIdentPart(line[index]) && line[index] !== "$") {
    index += 1;
  }
  return index;
}

function classifyWord(
  word: string,
  spec: LanguageSpec,
  nextSignificantChar: string | undefined,
  previousNonWhitespaceChar: string | undefined,
): SearchSyntaxTokenKind {
  const lookup = spec.caseInsensitive ? word.toLowerCase() : word;
  if (spec.keywords.has(lookup)) return "keyword";
  if (spec.literals.has(lookup)) return "literal";
  if (spec.types.has(word)) return "type";
  if (nextSignificantChar === "(") return "function";
  if (previousNonWhitespaceChar === ".") return "property";
  if (!spec.caseInsensitive) {
    const first = word[0];
    if (first !== undefined && first >= "A" && first <= "Z") return "type";
  }
  return "plain";
}

function tokenizeGeneric(line: string, spec: LanguageSpec): SearchSyntaxToken[] | null {
  const tokens: SearchSyntaxToken[] = [];
  let index = 0;
  let seenNonWhitespace = false;

  const push = (
    start: number,
    end: number,
    kind: SearchSyntaxTokenKind,
  ): boolean => {
    if (!appendToken(tokens, line, start, end, kind)) return false;
    const token = tokens[tokens.length - 1];
    if (token !== undefined && token.text.trim() !== "") seenNonWhitespace = true;
    return true;
  };

  while (index < line.length) {
    const char = line[index];
    const rest = line.slice(index);
    let consumed = false;

    for (const prefix of spec.lineComments) {
      if (!rest.startsWith(prefix)) continue;
      if (
        spec.hashCommentNeedsBoundary &&
        prefix === "#" &&
        index > 0 &&
        !isWhitespace(line[index - 1])
      ) {
        continue;
      }
      if (!push(index, line.length, "comment")) return null;
      index = line.length;
      consumed = true;
      break;
    }
    if (consumed) break;

    if (spec.blockComments && rest.startsWith("/*")) {
      const closing = line.indexOf("*/", index + 2);
      const end = closing === -1 ? line.length : closing + 2;
      if (!push(index, end, "comment")) return null;
      index = end;
      continue;
    }

    if (
      spec.family === "hash" &&
      (rest.startsWith('"""') || rest.startsWith("'''"))
    ) {
      const quote = rest[0] as string;
      const end = scanQuoted(line, index, quote, true, true);
      if (!push(index, end, "string")) return null;
      index = end;
      continue;
    }

    if (
      (char === '"' && spec.doubleQuotes) ||
      (char === "'" && spec.singleQuotes) ||
      (char === "`" && spec.backtickStrings)
    ) {
      const end = scanQuoted(line, index, char, false, true);
      let kind: SearchSyntaxTokenKind = "string";
      if (spec.jsonKeys) {
        const peek = line[nextNonWhitespaceIndex(line, end)];
        if (peek === ":") kind = "property";
      }
      if (!push(index, end, kind)) return null;
      index = end;
      continue;
    }

    if (isDigit(char) || (char === "." && isDigit(line[index + 1]))) {
      const end = scanNumber(line, index);
      if (!push(index, end, "number")) return null;
      index = end;
      continue;
    }

    if (isIdentStart(char)) {
      let end = index + 1;
      while (end < line.length && isIdentPart(line[end])) end += 1;
      const word = line.slice(index, end);
      const nextIndex = nextNonWhitespaceIndex(line, end);
      const nextChar = line[nextIndex];
      let kind: SearchSyntaxTokenKind;
      if (char === "$" && spec.family === "hash") {
        kind = "property";
      } else {
        let before = index - 1;
        while (before >= 0 && isWhitespace(line[before])) before -= 1;
        const afterDot = before >= 0 && line[before] === ".";
        kind = classifyWord(word, spec, nextChar, afterDot ? "." : undefined);
      }
      if (!seenNonWhitespace && spec.keyValue === "yaml" && nextChar === ":") {
        kind = "property";
      } else if (!seenNonWhitespace && spec.keyValue === "toml" && nextChar === "=") {
        kind = "property";
      }
      if (!push(index, end, kind)) return null;
      index = end;
      continue;
    }

    if (isWhitespace(char)) {
      let end = index + 1;
      while (end < line.length && isWhitespace(line[end])) end += 1;
      if (!push(index, end, "plain")) return null;
      index = end;
      continue;
    }

    // Operators and punctuation stay uncolored; group consecutive punctuation
    // so long delimiter runs do not consume the token budget.
    let end = index + 1;
    while (
      end < line.length &&
      !isWhitespace(line[end]) &&
      !isIdentStart(line[end]) &&
      !isDigit(line[end]) &&
      line[end] !== '"' &&
      line[end] !== "'" &&
      line[end] !== "`" &&
      !line.startsWith("//", end) &&
      !(spec.blockComments && line.startsWith("/*", end)) &&
      !spec.lineComments.some((prefix) => line.startsWith(prefix, end))
    ) {
      end += 1;
    }
    if (!push(index, end, "plain")) return null;
    index = end;
  }

  return tokens;
}

function isHexColorAt(line: string, index: number): number {
  let end = index + 1;
  while (end < line.length && isHexDigit(line[end])) end += 1;
  const digits = end - index - 1;
  if (digits !== 3 && digits !== 4 && digits !== 6 && digits !== 8) return 0;
  const next = line[end];
  if (next !== undefined && isIdentPart(next)) return 0;
  return end;
}

function tokenizeCss(line: string): SearchSyntaxToken[] | null {
  const tokens: SearchSyntaxToken[] = [];
  const spec = LANGUAGE_SPECS.css;
  let index = 0;

  const push = (
    start: number,
    end: number,
    kind: SearchSyntaxTokenKind,
  ): boolean => appendToken(tokens, line, start, end, kind);

  while (index < line.length) {
    const char = line[index];
    const rest = line.slice(index);
    if (rest.startsWith("/*")) {
      const closing = line.indexOf("*/", index + 2);
      const end = closing === -1 ? line.length : closing + 2;
      if (!push(index, end, "comment")) return null;
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = scanQuoted(line, index, char, false, true);
      if (!push(index, end, "string")) return null;
      index = end;
      continue;
    }
    if (char === "#") {
      const hexEnd = isHexColorAt(line, index);
      if (hexEnd > 0) {
        if (!push(index, hexEnd, "number")) return null;
        index = hexEnd;
        continue;
      }
    }
    if (char === "@") {
      let end = index + 1;
      while (end < line.length && isIdentPart(line[end])) end += 1;
      if (!push(index, end, "keyword")) return null;
      index = end;
      continue;
    }
    if (isDigit(char) || (char === "." && isDigit(line[index + 1]))) {
      let end = scanNumber(line, index);
      if (line[end] === "%") end += 1;
      while (end < line.length && /[a-zA-Z]/.test(line[end])) end += 1;
      if (!push(index, end, "number")) return null;
      index = end;
      continue;
    }
    if (isIdentStart(char) || char === "-") {
      let end = index + 1;
      while (end < line.length && (isIdentPart(line[end]) || line[end] === "-")) {
        end += 1;
      }
      const word = line.slice(index, end);
      const nextIndex = nextNonWhitespaceIndex(line, end);
      const nextChar = line[nextIndex];
      let before = index - 1;
      while (before >= 0 && isWhitespace(line[before])) before -= 1;
      const previousChar = before >= 0 ? line[before] : undefined;
      let kind: SearchSyntaxTokenKind = "plain";
      if (nextChar === "(") kind = "function";
      else if (spec.keywords.has(word)) kind = "keyword";
      else if (
        nextChar === ":" &&
        (previousChar === undefined ||
          previousChar === "{" ||
          previousChar === ";" ||
          previousChar === "}")
      ) {
        kind = "property";
      } else if (previousChar === ".") kind = "property";
      else if (word.startsWith("--")) kind = "property";
      if (!push(index, end, kind)) return null;
      index = end;
      continue;
    }
    if (isWhitespace(char)) {
      let end = index + 1;
      while (end < line.length && isWhitespace(line[end])) end += 1;
      if (!push(index, end, "plain")) return null;
      index = end;
      continue;
    }
    if (!push(index, index + 1, "plain")) return null;
    index += 1;
  }
  return tokens;
}

function tokenizeMarkup(line: string): SearchSyntaxToken[] | null {
  const tokens: SearchSyntaxToken[] = [];
  let index = 0;
  let inTag = false;
  let expectTagName = false;

  const push = (
    start: number,
    end: number,
    kind: SearchSyntaxTokenKind,
  ): boolean => appendToken(tokens, line, start, end, kind);

  while (index < line.length) {
    if (!inTag) {
      if (line.startsWith("<!--", index)) {
        const closing = line.indexOf("-->", index + 4);
        const end = closing === -1 ? line.length : closing + 3;
        if (!push(index, end, "comment")) return null;
        index = end;
        continue;
      }
      if (
        line.startsWith("</", index) ||
        line.startsWith("<?", index) ||
        line.startsWith("<!", index)
      ) {
        if (!push(index, index + 2, "plain")) return null;
        index += 2;
        inTag = true;
        expectTagName = true;
        continue;
      }
      if (line[index] === "<") {
        if (!push(index, index + 1, "plain")) return null;
        index += 1;
        inTag = true;
        expectTagName = true;
        continue;
      }
      if (line[index] === "&") {
        const semicolon = line.indexOf(";", index + 1);
        if (semicolon !== -1 && semicolon - index <= 12) {
          if (!push(index, semicolon + 1, "literal")) return null;
          index = semicolon + 1;
          continue;
        }
      }
      let end = index + 1;
      while (
        end < line.length &&
        line[end] !== "<" &&
        line[end] !== "&" &&
        !line.startsWith("<!--", end)
      ) {
        end += 1;
      }
      if (!push(index, end, "plain")) return null;
      index = end;
      continue;
    }

    const char = line[index];
    if (char === ">") {
      if (!push(index, index + 1, "plain")) return null;
      index += 1;
      inTag = false;
      expectTagName = false;
      continue;
    }
    if (line.startsWith("/>", index)) {
      if (!push(index, index + 2, "plain")) return null;
      index += 2;
      inTag = false;
      expectTagName = false;
      continue;
    }
    if (char === "/" || char === "=") {
      if (!push(index, index + 1, "plain")) return null;
      index += 1;
      expectTagName = false;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = scanQuoted(line, index, char, false, true);
      if (!push(index, end, "string")) return null;
      index = end;
      expectTagName = false;
      continue;
    }
    if (isWhitespace(char)) {
      let end = index + 1;
      while (end < line.length && isWhitespace(line[end])) end += 1;
      if (!push(index, end, "plain")) return null;
      index = end;
      continue;
    }
    if (isIdentStart(char) || char === "-" || char === ":") {
      let end = index + 1;
      while (
        end < line.length &&
        (isIdentPart(line[end]) ||
          line[end] === "-" ||
          line[end] === ":" ||
          line[end] === ".")
      ) {
        end += 1;
      }
      const kind: SearchSyntaxTokenKind = expectTagName ? "tag" : "attribute";
      if (!push(index, end, kind)) return null;
      index = end;
      expectTagName = false;
      continue;
    }
    let end = index + 1;
    while (
      end < line.length &&
      line[end] !== ">" &&
      line[end] !== "/" &&
      line[end] !== "=" &&
      line[end] !== '"' &&
      line[end] !== "'" &&
      !isWhitespace(line[end]) &&
      !isIdentStart(line[end]) &&
      line[end] !== "-" &&
      line[end] !== ":"
    ) {
      end += 1;
    }
    if (!push(index, end, "plain")) return null;
    index = end;
    expectTagName = false;
  }
  return tokens;
}

function tokenizeMarkdown(line: string): SearchSyntaxToken[] | null {
  const tokens: SearchSyntaxToken[] = [];
  const push = (
    start: number,
    end: number,
    kind: SearchSyntaxTokenKind,
  ): boolean => appendToken(tokens, line, start, end, kind);

  const leading = line.search(/\S/);
  let index = 0;
  if (leading > 0) {
    if (!push(0, leading, "plain")) return null;
    index = leading;
  }
  if (line.startsWith("```", index)) {
    if (!push(index, index + 3, "keyword")) return null;
    index += 3;
    while (index < line.length && isIdentPart(line[index])) index += 1;
    if (index < line.length) {
      if (!push(index, line.length, "string")) return null;
    }
    return tokens;
  }
  if (line[index] === "#") {
    let end = index;
    while (end < line.length && line[end] === "#") end += 1;
    if (!push(index, end, "keyword")) return null;
    index = end;
  } else {
    const marker = line.slice(index).match(/^(?:[-*+]|\d+\.)\s+/);
    if (marker !== null) {
      const end = index + marker[0].length;
      const kind: SearchSyntaxTokenKind = /^\d/.test(marker[0]) ? "number" : "keyword";
      if (!push(index, end, kind)) return null;
      index = end;
    }
  }

  while (index < line.length) {
    if (line[index] === "`") {
      const closing = line.indexOf("`", index + 1);
      if (closing !== -1) {
        if (!push(index, closing + 1, "string")) return null;
        index = closing + 1;
        continue;
      }
    }
    if (line[index] === "[") {
      const middle = line.indexOf("](", index + 1);
      const closing = middle === -1 ? -1 : line.indexOf(")", middle + 2);
      if (middle !== -1 && closing !== -1) {
        if (!push(index, index + 1, "plain")) return null;
        if (!push(index + 1, middle, "type")) return null;
        if (!push(middle, middle + 2, "plain")) return null;
        if (!push(middle + 2, closing, "string")) return null;
        if (!push(closing, closing + 1, "plain")) return null;
        index = closing + 1;
        continue;
      }
    }
    let end = index + 1;
    while (end < line.length && line[end] !== "`" && line[end] !== "[") end += 1;
    if (!push(index, end, "plain")) return null;
    index = end;
  }
  return tokens;
}

function tokenizeLineForSpec(line: string, spec: LanguageSpec): SearchSyntaxToken[] | null {
  switch (spec.family) {
    case "clike":
    case "hash":
      return tokenizeGeneric(line, spec);
    case "css":
      return tokenizeCss(line);
    case "markup":
      return tokenizeMarkup(line);
    case "markdown":
      return tokenizeMarkdown(line);
  }
}

function tokenizeLineForLanguage(
  line: string,
  language: SearchSyntaxLanguage,
): readonly SearchSyntaxToken[] | null {
  if (line.length > MAX_SYNTAX_HIGHLIGHT_LINE_CHARS) return null;
  const tokens = tokenizeLineForSpec(line, LANGUAGE_SPECS[language]);
  if (tokens === null || tokens.length > MAX_SYNTAX_TOKEN_COUNT) return null;
  if (tokens.map((token) => token.text).join("") !== line) return null;
  return tokens;
}

export function tokenizeSearchLine(
  line: string,
  path: string,
): readonly SearchSyntaxToken[] | null {
  const language = searchSyntaxLanguageForPath(path);
  return language === null ? null : tokenizeLineForLanguage(line, language);
}

function buildRunsForSegment(
  line: string,
  segment: SearchPreviewSegment,
  tokens: readonly SearchSyntaxToken[] | null,
): readonly SearchSyntaxRun[] {
  if (tokens === null) {
    return [
      {
        text: segment.text,
        start: segment.start,
        end: segment.end,
        kind: "plain",
      },
    ];
  }
  const runs: SearchSyntaxRun[] = [];
  for (const token of tokens) {
    if (token.end <= segment.start) continue;
    if (token.start >= segment.end) break;
    const start = Math.max(token.start, segment.start);
    const end = Math.min(token.end, segment.end);
    if (end <= start) continue;
    runs.push({
      text: line.slice(start, end),
      start,
      end,
      kind: token.kind,
    });
  }
  if (runs.length === 0 && segment.text !== "") {
    runs.push({
      text: segment.text,
      start: segment.start,
      end: segment.end,
      kind: "plain",
    });
  }
  return runs;
}

export function buildSearchLineHighlight(
  line: string,
  ranges: readonly FileSearchMatchRange[] | undefined,
  path: string,
): SearchLineHighlight {
  const language = searchSyntaxLanguageForPath(path);
  const tokens = language === null ? null : tokenizeLineForLanguage(line, language);
  const baseSegments = buildSearchPreviewSegments(line, ranges);
  const segments: SearchHighlightSegment[] = baseSegments.map((segment) => ({
    ...segment,
    runs: buildRunsForSegment(line, segment, tokens),
  }));
  return {
    line,
    language,
    syntaxEnabled: tokens !== null,
    tokens: tokens ?? [],
    segments,
  };
}
