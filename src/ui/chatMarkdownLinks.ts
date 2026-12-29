// Rich chat Markdown link recognition and AST transformation.
// Ported from T3 Code (/tmp/t3code@739704f1):
// - packages/shared/src/markdownLinks.ts
// - packages/shared/src/fileLinks.ts

import type {
  TextViewBlock,
  TextViewDocument,
  TextViewFootnote,
  TextViewInline,
  TextViewListItem,
  TextViewTable,
} from "nsh/base";

import {
  extractUrlScheme,
  isAttachmentApiPath,
  isSafeMarkdownLinkUrl,
  parseAttachmentApiPath,
} from "./markdownExtensionsLogic";

export const FILE_LINK_SCHEME = "cgear-file:";
export const PR_LINK_SCHEME = "cgear-pr:";
export const THREAD_LINK_SCHEME = "cgear-thread:";
export const TASK_LINK_SCHEME = "cgear-task:";

export type ChatLinkTarget =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly rawPath: string;
      readonly line?: number;
      readonly column?: number;
      readonly endLine?: number;
    }
  | {
      readonly kind: "pullRequest";
      readonly reference: string;
      readonly number: number;
      readonly repo?: string;
      readonly url?: string;
      readonly label: string;
    }
  | {
      readonly kind: "issue";
      readonly number: number;
      readonly host: string;
      readonly repository: string;
      readonly url: string;
      readonly label: string;
    }
  | {
      readonly kind: "thread";
      readonly threadId: string;
      readonly label: string;
    }
  | {
      readonly kind: "task";
      readonly taskId: string;
      readonly label: string;
    }
  | {
      readonly kind: "attachment";
      readonly attachmentId: string;
      readonly url: string;
    }
  | {
      readonly kind: "external";
      readonly url: string;
      readonly host: string;
    }
  | {
      readonly kind: "anchor";
      readonly url: string;
    };

export interface ParsedFilePathPosition {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export interface ParsedPullRequestUrl {
  number: number;
  repo?: string;
  url: string;
  host: string;
  label: string;
}

export interface ParsedIssueUrl {
  number: number;
  host: string;
  repository: string;
  url: string;
  label: string;
}

export interface EnhanceMarkdownOptions {
  readonly workspaceRoot?: string | null;
  readonly defaultRepo?: string | null;
}

const POSIX_FILE_ROOT_PREFIXES = [
  "/Users/",
  "/home/",
  "/tmp/",
  "/var/",
  "/etc/",
  "/opt/",
  "/mnt/",
  "/Volumes/",
  "/private/",
  "/root/",
  "/usr/",
  "/bin/",
  "/sbin/",
  "/lib/",
  "/lib64/",
  "/srv/",
  "/dev/",
  "/proc/",
  "/sys/",
  "/run/",
  "/boot/",
  "/media/",
  "/workspace/",
  "/workspaces/",
] as const;

const POSIX_FILE_ROOT_NAMES = POSIX_FILE_ROOT_PREFIXES.map((prefix) => prefix.slice(1, -1)).join("|");

const EXTENSIONLESS_FILE_NAMES: ReadonlySet<string> = new Set([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Dockerfile",
  "Containerfile",
  "Justfile",
  "justfile",
  "Rakefile",
  "Gemfile",
  "Procfile",
  "Brewfile",
  "Caddyfile",
  "Vagrantfile",
  "Jenkinsfile",
  "Podfile",
  "Fastfile",
  "Appfile",
  "Pipfile",
  "Tiltfile",
  "Earthfile",
  "Snakefile",
  "Dangerfile",
  "Guardfile",
  "Capfile",
  "Cartfile",
  "Berksfile",
  "BUILD",
  "WORKSPACE",
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "AUTHORS",
  "CONTRIBUTORS",
  "CHANGELOG",
  "README",
  "CODEOWNERS",
]);

const EXTENSIONLESS_FILE_NAME_PATTERN = [...EXTENSIONLESS_FILE_NAMES]
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const GENERIC_HOSTNAME_TLDS: ReadonlySet<string> = new Set([
  "com",
  "net",
  "org",
  "io",
  "dev",
  "app",
  "ai",
  "co",
  "edu",
  "gov",
  "mil",
  "info",
  "biz",
  "xyz",
  "me",
  "tv",
  "gg",
  "chat",
  "cloud",
  "site",
  "online",
  "tech",
  "store",
  "link",
]);

const COUNTRY_HOSTNAME_TLDS: ReadonlySet<string> = new Set([
  "uk",
  "de",
  "fr",
  "nl",
  "se",
  "no",
  "fi",
  "dk",
  "pl",
  "ch",
  "at",
  "be",
  "es",
  "it",
  "pt",
  "eu",
  "us",
  "ca",
  "au",
  "nz",
  "jp",
  "kr",
  "cn",
  "br",
  "ru",
  "mx",
  "ie",
  "cz",
  "tr",
  "sg",
  "hk",
  // C++ sources end in `.cc`, so `allocator.cc:217` names a file, not a host and port.
  "cc",
]);

const SINGLE_LABEL_HOSTNAMES: ReadonlySet<string> = new Set(["localhost"]);

// Unambiguous file extensions for bare filenames without `/` or `:line` in inline code
// (e.g., `AGENTS.md`, `Cargo.toml`, `package.json`) while skipping `console.log` / `foo.bar`.
const BARE_INLINE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "mdx",
  "toml",
  "json",
  "jsonc",
  "json5",
  "yaml",
  "yml",
  "sql",
  "tsx",
  "jsx",
  "ts",
  "mts",
  "cts",
  "js",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "rb",
  "java",
  "kt",
  "kts",
  "swift",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "php",
  "lua",
  "zig",
  "svelte",
  "vue",
  "astro",
  "proto",
  "graphql",
  "gql",
  "wasm",
  "lock",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "pdf",
  "csv",
  "tsv",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "xml",
  "ini",
  "cfg",
  "conf",
  "txt",
]);

const BARE_MULTI_PART_EXTENSION_PATTERN =
  /\.(?:d\.ts|test\.[a-z]+|spec\.[a-z]+|config\.[a-z]+|module\.css|min\.js|lock\.json)$/i;

const RELATIVE_PATH_PREFIX_PATTERN = /^(~\/|~\\|\.{1,2}[\\/])/;
const ESCAPED_CURRENCY_PATTERN = /^~?\\\$\d/;
const ROOT_ONLY_PATH_PATTERN = /^(?:~\/|~\\|\.{1,2}[\\/]|\/|\\|[A-Za-z]:[\\/]|\\\\)$/;
const SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN = /^\/[A-Za-z]:[\\/]/;
const ENV_VAR_PREFIX_PATTERN = /^\$[A-Z_][A-Z0-9_]*[\\/]/;

const PARAM_MATCHER_ATOM = String.raw`(?:\[[\p{L}\p{M}\p{N}._-]+=[\p{L}\p{N}_]+\]|(?<!\$)\{-?\$[\p{L}\p{M}\p{N}_]*\})`;
const DOTFILE_NAME = String.raw`\.[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*`;
const DOTFILE_NAME_PATTERN = new RegExp(`^${DOTFILE_NAME}$`, "u");
const BARE_DOTFILE_INLINE_PATTERN = /^\.[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{2,}$/u;

const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
const ANY_FILE_EXTENSION_PATTERN = /\.[^./\\]+$/;
const VERSION_SUFFIX_PATTERN = /\d\.\d[^.]*$/;
const NUMERIC_DOTTED_PATTERN = /^\d+(?:\.\d+)+$/;
const ELIDED_PATH_SEGMENT_PATTERN = /(?:^|[\\/])(?:\.{3,}|…)(?:[\\/]|$)/;

const INLINE_CODE_WHITESPACE_PATTERN = /\s/;
const EXTERNAL_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;
const POSITION_ONLY_PATTERN = /^\d+(?::\d+|-\d+)?$/;
const HOST_PORT_SEGMENT_PATTERN = /^([^:\s]+):(\d+)$/;

const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?::(\d+)|-(\d+))?$/;
const POSITION_HASH_CAPTURE_PATTERN = /^#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i;
const INLINE_CODE_POSITION_PATTERN = /(?::\d+(?::\d+|-\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const TRAILING_HASH_POSITION_PATTERN = /(#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;

const INLINE_FILE_POSITION_PATTERN = String.raw`(?::\d+(?::\d+|-\d+)?|#[Ll]\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?)`;
const INLINE_CODE_SEGMENT_ATOM = String.raw`(?:[\p{L}\p{M}\p{N}._$+@()\[\]-]|${PARAM_MATCHER_ATOM})`;

const INLINE_CODE_HOST_WITH_POSITION = String.raw`(?!\d+(?:\.\d+)+[:#]|[^.\s:#][^\s:#]*\.(?:${[
  ...GENERIC_HOSTNAME_TLDS,
]
  .map((tld) => [...tld].map((ch) => `[${ch}${ch.toUpperCase()}]`).join(""))
  .join("|")})[:#])`;

const INLINE_CODE_FILE_LINK_REGEX = new RegExp(
  String.raw`^(?!\S*:\/\/|\$[A-Z_][A-Z0-9_]*[\\/])(?:(?:\.{1,2}[\\/]|~(?:\/|\\(?!\$\d))|\/(?:${POSIX_FILE_ROOT_NAMES})\/|[A-Za-z]:[\\/])[^\s\x60#?]+(?:#[Ll]\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?)?|(?:${INLINE_CODE_SEGMENT_ATOM}+[\\/])+(?:${INLINE_CODE_SEGMENT_ATOM}+\.[A-Za-z0-9_-]+|${DOTFILE_NAME}|${EXTENSIONLESS_FILE_NAME_PATTERN})${INLINE_FILE_POSITION_PATTERN}?|${INLINE_CODE_HOST_WITH_POSITION}(?:(?:[\p{L}\p{M}\p{N}._$+()\[\]-]|${PARAM_MATCHER_ATOM})+\.[A-Za-z0-9_-]+|${DOTFILE_NAME}|${EXTENSIONLESS_FILE_NAME_PATTERN})${INLINE_FILE_POSITION_PATTERN})$`,
  "u",
);

const SPACED_ABSOLUTE_PATH_ROOT_PATTERN = /^(?:\/|~\/|[A-Za-z]:[\\/])/;
const SPACED_PATH_BODY_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +(?!-+\p{L})[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?:[\\/]|$))+$/u;

const RELATIVE_PATH_NAME = String.raw`(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]|${PARAM_MATCHER_ATOM})+(?: +(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]|${PARAM_MATCHER_ATOM})+)*`;
const RELATIVE_FILE_PATH_PATTERN = new RegExp(
  String.raw`^(?:${RELATIVE_PATH_NAME}\/)+(?:${RELATIVE_PATH_NAME}(?::\d+(?::\d+|-\d+)?)?)?$`,
  "u",
);
const RELATIVE_FILE_NAME_WORD = String.raw`(?:[\p{L}\p{M}\p{N}._$+()[\]&',!#%?-]|${PARAM_MATCHER_ATOM})+`;
const RELATIVE_FILE_NAME_PATTERN = new RegExp(
  String.raw`^${RELATIVE_FILE_NAME_WORD}(?: +${RELATIVE_FILE_NAME_WORD})*\.[\p{L}\p{M}\p{N}_-]+(?::\d+(?::\d+|-\d+)?)?$`,
  "u",
);

const PATH_SEPARATOR_PATTERN = /[\\/]/;

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(value);
}

function isWindowsAbsolutePath(value: string): boolean {
  return value.startsWith("\\\\") || isWindowsDrivePath(value);
}

function isNetworkPath(value: string): boolean {
  return /^[\\/]{2}/.test(value);
}

function stripSlashPrefixedWindowsDrive(path: string): string {
  return SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN.test(path) ? path.slice(1) : path;
}

function quoteStrayPercents(path: string): string {
  const quoted = path.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    decodeURIComponent(quoted);
    return quoted;
  } catch {
    return path;
  }
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasExtensionOrIsDotfile(basename: string): boolean {
  return FILE_EXTENSION_PATTERN.test(basename) || DOTFILE_NAME_PATTERN.test(basename);
}

function pathBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
}

function looksLikeHostname(segment: string, hasPosition: boolean): boolean {
  if (segment.startsWith(".")) return false;
  const lowered = segment.toLowerCase();
  if (SINGLE_LABEL_HOSTNAMES.has(lowered)) return true;
  if (NUMERIC_DOTTED_PATTERN.test(segment)) return true;
  const labels = lowered.split(".");
  const lastLabel = labels[labels.length - 1];
  if (labels.length < 2 || lastLabel === undefined) return false;
  if (GENERIC_HOSTNAME_TLDS.has(lastLabel)) return true;
  return !hasPosition && COUNTRY_HOSTNAME_TLDS.has(lastLabel);
}

function hasHostnameFirstSegment(path: string, hasPosition: boolean): boolean {
  const firstSegment = path.split(/[\\/]/, 1)[0] ?? path;
  const hostPort = HOST_PORT_SEGMENT_PATTERN.exec(firstSegment);
  if (hostPort !== null && hostPort[1] !== undefined) {
    if (looksLikeHostname(hostPort[1], true)) return true;
  }
  return looksLikeHostname(firstSegment, hasPosition);
}

function isSpacedAbsoluteFilePath(text: string): boolean {
  const root = SPACED_ABSOLUTE_PATH_ROOT_PATTERN.exec(text)?.[0];
  if (root === undefined) return false;
  const body = text.slice(root.length).replace(INLINE_CODE_POSITION_PATTERN, "");
  if (!SPACED_PATH_BODY_PATTERN.test(body)) return false;
  const firstSpace = body.indexOf(" ");
  if (firstSpace < 0) return false;
  const foldersBeforeSpace = body.slice(0, firstSpace).split(PATH_SEPARATOR_PATTERN).slice(0, -1);
  if (foldersBeforeSpace.some((folder) => folder === "bin" || folder === "sbin")) return false;
  const spaceInFolder = PATH_SEPARATOR_PATTERN.test(body.slice(firstSpace));
  if (!spaceInFolder && root === "/" && !/^(?:Users|home)[\\/]/.test(body)) return false;
  if (PATH_SEPARATOR_PATTERN.test(body[body.length - 1] ?? "")) return true;
  const basename = pathBasename(body);
  return hasExtensionOrIsDotfile(basename) || EXTENSIONLESS_FILE_NAMES.has(basename);
}

function hasExternalScheme(path: string): boolean {
  if (isWindowsAbsolutePath(path)) return false;
  const match = EXTERNAL_SCHEME_PATTERN.exec(path);
  if (match === null) return false;
  const rest = match[2] ?? "";
  if (rest.startsWith("//")) return true;
  return !POSITION_ONLY_PATTERN.test(rest);
}

function splitPosition(path: string, hash = ""): ParsedFilePathPosition {
  const suffixMatch = POSITION_SUFFIX_CAPTURE_PATTERN.exec(path);
  const match = suffixMatch ?? POSITION_HASH_CAPTURE_PATTERN.exec(hash);
  if (match === null || match[1] === undefined) {
    return { path };
  }
  const line = Number.parseInt(match[1], 10);
  const column = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
  const endLine = match[3] !== undefined ? Number.parseInt(match[3], 10) : undefined;
  const strippedPath = suffixMatch !== null ? path.slice(0, -suffixMatch[0].length) : path;
  const result: ParsedFilePathPosition = { path: strippedPath };
  if (line > 0) result.line = line;
  if (column !== undefined && column > 0) result.column = column;
  if (line > 0 && endLine !== undefined && endLine > line) result.endLine = endLine;
  return result;
}

function parseFileUrlParts(href: string): { path: string; hash: string } | null {
  const trimmed = href.trim();
  if (!trimmed.toLowerCase().startsWith("file:")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== "file:") return null;
    const host = parsed.hostname.toLowerCase();
    // Reject remote authorities; only local file URIs are supported.
    if (host !== "" && host !== "localhost") return null;
    const pathname = stripSlashPrefixedWindowsDrive(quoteStrayPercents(parsed.pathname));
    if (pathname.length === 0) return null;
    return {
      path: safeDecodeURIComponent(pathname),
      hash: safeDecodeURIComponent(parsed.hash),
    };
  } catch {
    return null;
  }
}

function formatPositionSuffix(position: {
  line?: number;
  column?: number;
  endLine?: number;
}): string {
  if (position.line === undefined || position.line <= 0) return "";
  if (position.endLine !== undefined && position.endLine > position.line) {
    return `:${position.line}-${position.endLine}`;
  }
  if (position.column !== undefined && position.column > 0) {
    return `:${position.line}:${position.column}`;
  }
  return `:${position.line}`;
}

function formatRawPathWithPosition(target: {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}): string {
  return `${target.path}${formatPositionSuffix(target)}`;
}

function looksLikePosixFilesystemPath(path: string, hasLinePosition: boolean): boolean {
  if (!path.startsWith("/")) return false;
  if (POSIX_FILE_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (hasLinePosition) {
    const basename = pathBasename(path);
    if (basename.length > 0) return true;
  }
  const basename = pathBasename(path);
  return EXTENSIONLESS_FILE_NAMES.has(basename) || hasExtensionOrIsDotfile(basename.trimEnd());
}

function looksLikeFilePath(path: string, authoredPath: string, hasLinePosition: boolean): boolean {
  if (isWindowsAbsolutePath(path) || RELATIVE_PATH_PREFIX_PATTERN.test(path)) return true;
  if (path.startsWith("/")) return looksLikePosixFilesystemPath(authoredPath, hasLinePosition);
  if (EXTENSIONLESS_FILE_NAMES.has(path) || DOTFILE_NAME_PATTERN.test(path)) return true;
  return RELATIVE_FILE_PATH_PATTERN.test(authoredPath) || RELATIVE_FILE_NAME_PATTERN.test(path);
}

/**
 * Parses a local/workspace file path or `file://` URI with optional line/column/range suffixes
 * (`:42`, `:42:7`, `:10-20`, `#L10`, `#L10C2`, `#L10-L20`, `#L10C2-L20C5`, `#L10-20`).
 */
export function parseFilePathWithPosition(raw: string): ParsedFilePathPosition | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("`") ||
    trimmed.includes("\0") ||
    /[\r\n<>]/.test(trimmed)
  ) {
    return null;
  }

  let path = trimmed;
  let hash = "";
  let isFileUrl = false;

  if (/^file:/i.test(trimmed)) {
    const parsedFile = parseFileUrlParts(trimmed);
    if (parsedFile === null) return null;
    path = parsedFile.path;
    hash = parsedFile.hash;
    isFileUrl = true;
  } else {
    const scheme = extractUrlScheme(trimmed);
    if (scheme !== null && !/^[a-z]:$/i.test(scheme)) {
      if (hasExternalScheme(trimmed)) return null;
    }
    if (trimmed.startsWith("//")) return null;
    if (ESCAPED_CURRENCY_PATTERN.test(trimmed)) return null;

    const hashMatch = TRAILING_HASH_POSITION_PATTERN.exec(trimmed);
    if (hashMatch !== null && hashMatch[1] !== undefined) {
      hash = hashMatch[1];
      path = trimmed.slice(0, -hash.length);
    }

    if (INLINE_CODE_WHITESPACE_PATTERN.test(path) && !isSpacedAbsoluteFilePath(trimmed)) {
      return null;
    }
  }

  const normalizedPath = stripSlashPrefixedWindowsDrive(path);
  const position = splitPosition(normalizedPath, hash);
  const cleanPath = position.path;

  if (cleanPath.length === 0) return null;
  if (ROOT_ONLY_PATH_PATTERN.test(cleanPath)) return null;
  if (isNetworkPath(cleanPath)) return null;
  if (ELIDED_PATH_SEGMENT_PATTERN.test(cleanPath) || cleanPath.includes("…")) return null;
  if (ENV_VAR_PREFIX_PATTERN.test(cleanPath)) return null;
  if (!isFileUrl && /[#?]/.test(cleanPath)) return null;

  const hasPosition = position.line !== undefined;
  const hasExplicitRoot =
    isFileUrl ||
    cleanPath.startsWith("/") ||
    RELATIVE_PATH_PREFIX_PATTERN.test(cleanPath) ||
    isWindowsAbsolutePath(cleanPath);

  if (!hasExplicitRoot) {
    if (hasHostnameFirstSegment(cleanPath, hasPosition)) return null;
    const basename = pathBasename(cleanPath);
    if (VERSION_SUFFIX_PATTERN.test(basename)) return null;
    if (!looksLikeFilePath(cleanPath, cleanPath, hasPosition)) return null;
    if (
      hasPosition &&
      cleanPath.includes("/") &&
      !ANY_FILE_EXTENSION_PATTERN.test(basename) &&
      !EXTENSIONLESS_FILE_NAMES.has(basename) &&
      !DOTFILE_NAME_PATTERN.test(basename)
    ) {
      return null;
    }
  }

  return position;
}

function isBareInlineFilename(code: string): boolean {
  if (EXTENSIONLESS_FILE_NAMES.has(code)) return true;
  if (BARE_DOTFILE_INLINE_PATTERN.test(code)) {
    const tldCandidate = code.slice(1).toLowerCase();
    return !GENERIC_HOSTNAME_TLDS.has(tldCandidate);
  }
  if (looksLikeHostname(code, false)) return false;
  if (VERSION_SUFFIX_PATTERN.test(code)) return false;
  if (BARE_MULTI_PART_EXTENSION_PATTERN.test(code)) return true;
  const dotIdx = code.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === code.length - 1) return false;
  const ext = code.slice(dotIdx + 1).toLowerCase();
  if (!BARE_INLINE_FILE_EXTENSIONS.has(ext)) return false;
  // Require a single dot for bare filenames so property chains like `foo.bar.ts` stay conservative.
  const stem = code.slice(0, dotIdx);
  if (stem.includes(".")) return false;
  return /^[\p{L}\p{M}\p{N}_-]+$/u.test(stem);
}

/**
 * Classifies whether an inline code span represents a clickable file path.
 * Ports T3 Code's `INLINE_CODE_FILE_LINK_REGEX` and classifier rules while also recognizing
 * bare well-known dotfiles, extensionless filenames, and unambiguous filenames like `AGENTS.md`.
 */
export function isInlineCodeFilePath(code: string): boolean {
  const trimmed = code.trim();
  if (trimmed.length === 0 || trimmed.includes("`") || /[<>]/.test(trimmed)) return false;

  if (INLINE_CODE_WHITESPACE_PATTERN.test(trimmed)) {
    return isSpacedAbsoluteFilePath(trimmed) && parseFilePathWithPosition(trimmed) !== null;
  }

  if (ESCAPED_CURRENCY_PATTERN.test(trimmed)) return false;
  if (ENV_VAR_PREFIX_PATTERN.test(trimmed)) return false;
  if (ELIDED_PATH_SEGMENT_PATTERN.test(trimmed) || trimmed.includes("…")) return false;
  if (ROOT_ONLY_PATH_PATTERN.test(trimmed)) return false;

  const withoutPos = trimmed.replace(INLINE_CODE_POSITION_PATTERN, "");
  if (ROOT_ONLY_PATH_PATTERN.test(withoutPos)) return false;
  if (ELIDED_PATH_SEGMENT_PATTERN.test(withoutPos)) return false;
  if (/[#?]/.test(withoutPos)) return false;

  const hasPosition = withoutPos.length !== trimmed.length;
  const hasExplicitRoot =
    RELATIVE_PATH_PREFIX_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    isWindowsAbsolutePath(trimmed);

  if (!hasExplicitRoot) {
    if (withoutPos.endsWith("/")) return false;
    if (hasHostnameFirstSegment(withoutPos, hasPosition)) return false;
    const decodedPath = safeDecodeURIComponent(withoutPos);
    if (/[&',!#%?]/.test(decodedPath)) return false;
    const basename = pathBasename(withoutPos);
    if (VERSION_SUFFIX_PATTERN.test(basename)) return false;
    if (hasPosition && withoutPos.includes("/")) {
      if (
        !ANY_FILE_EXTENSION_PATTERN.test(basename) &&
        !EXTENSIONLESS_FILE_NAMES.has(basename) &&
        !DOTFILE_NAME_PATTERN.test(basename)
      ) {
        return false;
      }
    }
  }

  if (INLINE_CODE_FILE_LINK_REGEX.test(trimmed)) {
    return parseFilePathWithPosition(trimmed) !== null;
  }

  if (!hasExplicitRoot && !hasPosition && !PATH_SEPARATOR_PATTERN.test(trimmed)) {
    return isBareInlineFilename(trimmed) && parseFilePathWithPosition(trimmed) !== null;
  }

  return false;
}

const VALID_REPO_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

function parsePositivePrNumber(raw: string): number | null {
  if (!POSITIVE_INT_PATTERN.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/**
 * Parses GitHub PR URLs (`/owner/repo/pull/N`), GitLab MR URLs (`/-/merge_requests/N`),
 * and Forgejo/Gitea PR URLs (`/owner/repo/pulls/N`) into canonical metadata.
 */
export function parsePullRequestUrl(rawUrl: string): ParsedPullRequestUrl | null {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = parsed.host.toLowerCase();
  if (host.length === 0) return null;

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);

  // GitLab merge requests: /<group>(/<subgroup>...)*/<repo>/-/merge_requests/<number>(/diffs|/commits|/pipelines|/reports)?
  const dashIndex = segments.indexOf("-");
  if (
    dashIndex >= 2 &&
    segments[dashIndex + 1] === "merge_requests" &&
    segments[dashIndex + 2] !== undefined
  ) {
    const repoSegments = segments.slice(0, dashIndex);
    const num = parsePositivePrNumber(segments[dashIndex + 2]!);
    const trailing = segments.slice(dashIndex + 3);
    const validTrailing =
      trailing.length === 0 ||
      (trailing.length === 1 &&
        (trailing[0] === "diffs" ||
          trailing[0] === "commits" ||
          trailing[0] === "pipelines" ||
          trailing[0] === "reports"));
    if (
      num !== null &&
      validTrailing &&
      repoSegments.every((seg) => VALID_REPO_SEGMENT_PATTERN.test(seg))
    ) {
      const repo = repoSegments.join("/");
      return {
        number: num,
        repo,
        url: `${protocol}//${host}/${repo}/-/merge_requests/${num}`,
        host,
        label: `${repo}!${num}`,
      };
    }
    return null;
  }

  // GitHub PR: /<owner>/<repo>/pull/<number>(/files|/commits(/<sha>)?|/checks|/changes)?
  // Forgejo/Gitea PR: /<owner>/<repo>/pulls/<number>(/files|/commits(/<sha>)?|/checks|/changes)?
  if (segments.length >= 4 && (segments[2] === "pull" || segments[2] === "pulls")) {
    const owner = segments[0]!;
    const name = segments[1]!;
    const kindSegment = segments[2]!;
    const num = parsePositivePrNumber(segments[3]!);
    const trailing = segments.slice(4);
    const validTrailing =
      trailing.length === 0 ||
      (trailing.length === 1 &&
        (trailing[0] === "files" ||
          trailing[0] === "commits" ||
          trailing[0] === "checks" ||
          trailing[0] === "changes")) ||
      (trailing.length === 2 && trailing[0] === "commits" && /^[0-9a-f]{7,64}$/i.test(trailing[1]!));

    if (
      num !== null &&
      validTrailing &&
      VALID_REPO_SEGMENT_PATTERN.test(owner) &&
      VALID_REPO_SEGMENT_PATTERN.test(name)
    ) {
      const repo = `${owner}/${name}`;
      return {
        number: num,
        repo,
        url: `${protocol}//${host}/${repo}/${kindSegment}/${num}`,
        host,
        label: `${repo}#${num}`,
      };
    }
  }

  return null;
}

/**
 * Parses GitHub/Forgejo/Gitea issue URLs (`/owner/repo/issues/N`) into canonical metadata.
 */
export function parseIssueUrl(rawUrl: string): ParsedIssueUrl | null {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = parsed.host.toLowerCase();
  if (host.length === 0) return null;

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 4 || segments[2] !== "issues") return null;

  const owner = segments[0]!;
  const name = segments[1]!;
  const num = parsePositivePrNumber(segments[3]!);
  if (
    num === null ||
    !VALID_REPO_SEGMENT_PATTERN.test(owner) ||
    !VALID_REPO_SEGMENT_PATTERN.test(name)
  ) {
    return null;
  }

  const repository = `${owner}/${name}`;
  return {
    number: num,
    host,
    repository,
    url: `${protocol}//${host}/${repository}/issues/${num}`,
    label: `${repository}#${num}`,
  };
}

function parseCustomSchemeQuery(rawUrl: string, scheme: string): Map<string, string> | null {
  if (!rawUrl.toLowerCase().startsWith(scheme)) return null;
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex < 0) return null;
  const query = rawUrl.slice(queryIndex + 1);
  const params = new Map<string, string>();
  for (const part of query.split("&")) {
    if (part.length === 0) continue;
    const eqIndex = part.indexOf("=");
    if (eqIndex < 0) continue;
    const key = safeDecodeURIComponent(part.slice(0, eqIndex));
    const value = safeDecodeURIComponent(part.slice(eqIndex + 1));
    params.set(key, value);
  }
  return params;
}

export function encodeFileLinkUrl(target: {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}): string {
  const parts = [`path=${encodeURIComponent(target.path)}`];
  if (target.line !== undefined && target.line > 0) {
    parts.push(`line=${target.line}`);
  }
  if (target.column !== undefined && target.column > 0) {
    parts.push(`column=${target.column}`);
  }
  if (target.endLine !== undefined && target.endLine > 0) {
    parts.push(`endLine=${target.endLine}`);
  }
  return `${FILE_LINK_SCHEME}//open?${parts.join("&")}`;
}

export function encodePullRequestLinkUrl(target: {
  reference: string;
  number: number;
  repo?: string;
  url?: string;
  label?: string;
}): string {
  const parts = [
    `ref=${encodeURIComponent(target.reference)}`,
    `number=${target.number}`,
  ];
  if (target.repo !== undefined && target.repo.length > 0) {
    parts.push(`repo=${encodeURIComponent(target.repo)}`);
  }
  if (target.url !== undefined && target.url.length > 0) {
    parts.push(`url=${encodeURIComponent(target.url)}`);
  }
  if (target.label !== undefined && target.label.length > 0) {
    parts.push(`label=${encodeURIComponent(target.label)}`);
  }
  return `${PR_LINK_SCHEME}//open?${parts.join("&")}`;
}

export function encodeThreadLinkUrl(threadId: string, label?: string): string {
  const parts = [`id=${encodeURIComponent(threadId)}`];
  if (label !== undefined && label.length > 0) {
    parts.push(`label=${encodeURIComponent(label)}`);
  }
  return `${THREAD_LINK_SCHEME}//open?${parts.join("&")}`;
}

export function encodeTaskLinkUrl(taskId: string, label?: string): string {
  const parts = [`id=${encodeURIComponent(taskId)}`];
  if (label !== undefined && label.length > 0) {
    parts.push(`label=${encodeURIComponent(label)}`);
  }
  return `${TASK_LINK_SCHEME}//open?${parts.join("&")}`;
}

const THREAD_ID_EXACT_PATTERN = /^thread_[A-Za-z0-9][A-Za-z0-9_-]{7,}$/;
const TASK_ID_EXACT_PATTERN = /^task_[A-Za-z0-9][A-Za-z0-9_-]{7,}$/;
const CONVERSATION_URI_PATTERN = /^conversation:\/\/([A-Za-z0-9][A-Za-z0-9_-]{7,})$/i;

function decodePositiveQueryInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const num = parsePositivePrNumber(value);
  return num ?? undefined;
}

/**
 * Classifies any Markdown link destination into a `ChatLinkTarget`, rejecting unsafe schemes.
 */
export function classifyMarkdownLinkUrl(rawUrl: string): ChatLinkTarget | null {
  let trimmed = rawUrl.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length === 0) return null;
  if (!isSafeMarkdownLinkUrl(trimmed)) return null;

  if (trimmed.toLowerCase().startsWith(FILE_LINK_SCHEME)) {
    const params = parseCustomSchemeQuery(trimmed, FILE_LINK_SCHEME);
    const path = params?.get("path");
    if (path === undefined || path.length === 0) return null;
    const line = decodePositiveQueryInt(params?.get("line"));
    const column = decodePositiveQueryInt(params?.get("column"));
    const endLine = decodePositiveQueryInt(params?.get("endLine"));
    return {
      kind: "file",
      path,
      rawPath: formatRawPathWithPosition({ path, line, column, endLine }),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(line !== undefined && endLine !== undefined && endLine > line ? { endLine } : {}),
    };
  }

  if (trimmed.toLowerCase().startsWith(PR_LINK_SCHEME)) {
    const params = parseCustomSchemeQuery(trimmed, PR_LINK_SCHEME);
    const reference = params?.get("ref");
    const number = decodePositiveQueryInt(params?.get("number"));
    if (reference === undefined || reference.length === 0 || number === undefined) return null;
    const repo = params?.get("repo");
    const url = params?.get("url");
    const label = params?.get("label") ?? (repo !== undefined && repo.length > 0 ? `${repo}#${number}` : `#${number}`);
    return {
      kind: "pullRequest",
      reference,
      number,
      ...(repo !== undefined && repo.length > 0 ? { repo } : {}),
      ...(url !== undefined && url.length > 0 ? { url } : {}),
      label,
    };
  }

  if (trimmed.toLowerCase().startsWith(THREAD_LINK_SCHEME)) {
    const params = parseCustomSchemeQuery(trimmed, THREAD_LINK_SCHEME);
    const threadId = params?.get("id");
    if (threadId === undefined || threadId.length === 0) return null;
    return {
      kind: "thread",
      threadId,
      label: params?.get("label") ?? threadId,
    };
  }

  if (trimmed.toLowerCase().startsWith(TASK_LINK_SCHEME)) {
    const params = parseCustomSchemeQuery(trimmed, TASK_LINK_SCHEME);
    const taskId = params?.get("id");
    if (taskId === undefined || taskId.length === 0) return null;
    return {
      kind: "task",
      taskId,
      label: params?.get("label") ?? taskId,
    };
  }

  const conversationMatch = CONVERSATION_URI_PATTERN.exec(trimmed);
  if (conversationMatch !== null && conversationMatch[1] !== undefined) {
    return {
      kind: "thread",
      threadId: conversationMatch[1],
      label: conversationMatch[1],
    };
  }

  if (THREAD_ID_EXACT_PATTERN.test(trimmed)) {
    return { kind: "thread", threadId: trimmed, label: trimmed };
  }

  if (TASK_ID_EXACT_PATTERN.test(trimmed)) {
    return { kind: "task", taskId: trimmed, label: trimmed };
  }

  if (trimmed.startsWith("#")) {
    return { kind: "anchor", url: trimmed };
  }

  const pr = parsePullRequestUrl(trimmed);
  if (pr !== null) {
    return {
      kind: "pullRequest",
      reference: pr.url,
      number: pr.number,
      ...(pr.repo !== undefined ? { repo: pr.repo } : {}),
      url: pr.url,
      label: pr.label,
    };
  }

  const issue = parseIssueUrl(trimmed);
  if (issue !== null) {
    return {
      kind: "issue",
      number: issue.number,
      host: issue.host,
      repository: issue.repository,
      url: issue.url,
      label: issue.label,
    };
  }

  const scheme = extractUrlScheme(trimmed);
  if (scheme === "http:" || scheme === "https:") {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.host.toLowerCase();
      if (host.length === 0) return null;
      return { kind: "external", url: trimmed, host };
    } catch {
      return null;
    }
  }

  if (isAttachmentApiPath(trimmed)) {
    const attachmentId = parseAttachmentApiPath(trimmed);
    if (attachmentId === null) return null;
    return {
      kind: "attachment",
      attachmentId,
      url: `/api/attachments/${attachmentId}`,
    };
  }

  const file = parseFilePathWithPosition(trimmed);
  if (file !== null) {
    return {
      kind: "file",
      path: file.path,
      rawPath: trimmed,
      ...(file.line !== undefined ? { line: file.line } : {}),
      ...(file.column !== undefined ? { column: file.column } : {}),
      ...(file.endLine !== undefined ? { endLine: file.endLine } : {}),
    };
  }

  return null;
}

// Prose scanner constants and helpers.
const URL_SKIP_PATTERN = /(?:https?|ftp|file|ws|wss):\/\/[^\s<>`"'()[\]]+|mailto:[^\s<>`"']+/y;
const REPO_PR_PATTERN = /([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)#([1-9]\d*)/y;
const KEYWORD_PR_PATTERN = /(?:pull[ \t]+request|pr)[ \t]+#([1-9]\d*)/iy;
const PROSE_THREAD_ID_PATTERN = /thread_[A-Za-z0-9][A-Za-z0-9_-]{7,}/y;
const PROSE_TASK_ID_PATTERN = /task_[A-Za-z0-9][A-Za-z0-9_-]{7,}/y;
const BARE_PATH_TOKEN_PATTERN =
  /(?:~\/|\.{1,2}\/|\/(?:Users|home|tmp|var|etc|opt|mnt|Volumes|private|root|usr|bin|sbin|lib|lib64|srv|dev|proc|sys|run|boot|media|workspace|workspaces)\/|[A-Za-z0-9_.-][A-Za-z0-9_.()\[\]-]*\/)[^\s<>`"'\u3000-\u303F\uFF00-\uFFEF]*/y;

const REPO_PR_DISALLOWED_BEFORE = /[A-Za-z0-9_./-]/;
const KEYWORD_PR_DISALLOWED_BEFORE = /[A-Za-z0-9_]/;
const PATH_DISALLOWED_BEFORE = /[A-Za-z0-9_./@\\$-]/;
const WORD_AFTER_PATTERN = /[A-Za-z0-9_]/;
const TRAILING_SENTENCE_PUNCTUATION = /[.,;:)\]}!?。，；：！？）]+$/;

function countChar(text: string, char: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === char) count += 1;
  }
  return count;
}

function stripTrailingProsePunctuation(token: string): string {
  let candidate = token;
  while (candidate.length > 0) {
    const ch = candidate[candidate.length - 1]!;
    if (ch === ")" && countChar(candidate, "(") >= countChar(candidate, ")")) break;
    if (ch === "]" && countChar(candidate, "[") >= countChar(candidate, "]")) break;
    if (ch === "}" && countChar(candidate, "{") >= countChar(candidate, "}")) break;
    if (TRAILING_SENTENCE_PUNCTUATION.test(ch)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate;
}

function isValidProseRepoSegment(repo: string): boolean {
  const parts = repo.split("/");
  if (parts.length !== 2) return false;
  return parts.every(
    (part) =>
      part.length > 0 &&
      !part.includes("..") &&
      !part.endsWith(".") &&
      VALID_REPO_SEGMENT_PATTERN.test(part),
  );
}

function isValidProseFilePath(candidate: string): ParsedFilePathPosition | null {
  const parsed = parseFilePathWithPosition(candidate);
  if (parsed === null) return null;
  const cleanPath = parsed.path;
  const hasExplicitRoot =
    cleanPath.startsWith("/") || RELATIVE_PATH_PREFIX_PATTERN.test(cleanPath);
  if (!hasExplicitRoot) {
    if (!cleanPath.includes("/")) return null;
    if (cleanPath.endsWith("/")) return null;
    const basename = pathBasename(cleanPath);
    if (
      !hasExtensionOrIsDotfile(basename) &&
      !EXTENSIONLESS_FILE_NAMES.has(basename)
    ) {
      return null;
    }
  }
  return parsed;
}

function normalizeDefaultRepo(defaultRepo: string | null | undefined): string | null {
  if (defaultRepo === undefined || defaultRepo === null) return null;
  const trimmed = defaultRepo.trim().replace(/^\/+|\/+$/g, "");
  return trimmed.length > 0 ? trimmed : null;
}

function enhanceTextInline(
  text: string,
  defaultRepo: string | null,
): TextViewInline[] | null {
  const result: TextViewInline[] = [];
  let plainStart = 0;
  let changed = false;
  let i = 0;

  const pushPlain = (end: number) => {
    if (end > plainStart) {
      result.push({ type: "text", text: text.slice(plainStart, end) });
    }
  };

  while (i < text.length) {
    const prev = i > 0 ? text[i - 1]! : "";

    // 1. Skip URL tokens verbatim so inner path/repo segments are never mislinked.
    URL_SKIP_PATTERN.lastIndex = i;
    const urlMatch = URL_SKIP_PATTERN.exec(text);
    if (urlMatch !== null && !PATH_DISALLOWED_BEFORE.test(prev)) {
      i = URL_SKIP_PATTERN.lastIndex;
      continue;
    }

    // 2. Match `owner/repo#44`.
    if (prev === "" || !REPO_PR_DISALLOWED_BEFORE.test(prev)) {
      REPO_PR_PATTERN.lastIndex = i;
      const repoMatch = REPO_PR_PATTERN.exec(text);
      if (repoMatch !== null) {
        const matched = repoMatch[0];
        const repo = repoMatch[1]!;
        const num = parsePositivePrNumber(repoMatch[2]!);
        const next = text[i + matched.length] ?? "";
        if (
          num !== null &&
          isValidProseRepoSegment(repo) &&
          (next === "" || !WORD_AFTER_PATTERN.test(next))
        ) {
          pushPlain(i);
          const url = `https://github.com/${repo}/pull/${num}`;
          result.push({
            type: "link",
            url: encodePullRequestLinkUrl({
              reference: url,
              number: num,
              repo,
              url,
              label: matched,
            }),
            content: [{ type: "text", text: matched }],
          });
          changed = true;
          i += matched.length;
          plainStart = i;
          continue;
        }
      }
    }

    // 3. Match `PR #44` / `Pull Request #44`.
    if (prev === "" || !KEYWORD_PR_DISALLOWED_BEFORE.test(prev)) {
      KEYWORD_PR_PATTERN.lastIndex = i;
      const kwMatch = KEYWORD_PR_PATTERN.exec(text);
      if (kwMatch !== null) {
        const matched = kwMatch[0];
        const num = parsePositivePrNumber(kwMatch[1]!);
        const next = text[i + matched.length] ?? "";
        if (num !== null && (next === "" || !WORD_AFTER_PATTERN.test(next))) {
          pushPlain(i);
          const prUrl =
            defaultRepo !== null ? `https://github.com/${defaultRepo}/pull/${num}` : undefined;
          result.push({
            type: "link",
            url: encodePullRequestLinkUrl({
              reference: prUrl ?? `#${num}`,
              number: num,
              repo: defaultRepo ?? undefined,
              url: prUrl,
              label: matched,
            }),
            content: [{ type: "text", text: matched }],
          });
          changed = true;
          i += matched.length;
          plainStart = i;
          continue;
        }
      }
    }

    // 3b. Match `thread_<id>` and `task_<id>` subagent references.
    if (prev === "" || !KEYWORD_PR_DISALLOWED_BEFORE.test(prev)) {
      PROSE_THREAD_ID_PATTERN.lastIndex = i;
      const threadMatch = PROSE_THREAD_ID_PATTERN.exec(text);
      if (threadMatch !== null) {
        const matched = threadMatch[0];
        const next = text[i + matched.length] ?? "";
        if (next === "" || !WORD_AFTER_PATTERN.test(next)) {
          pushPlain(i);
          result.push({
            type: "link",
            url: encodeThreadLinkUrl(matched, matched),
            content: [{ type: "text", text: matched }],
          });
          changed = true;
          i += matched.length;
          plainStart = i;
          continue;
        }
      }

      PROSE_TASK_ID_PATTERN.lastIndex = i;
      const taskMatch = PROSE_TASK_ID_PATTERN.exec(text);
      if (taskMatch !== null) {
        const matched = taskMatch[0];
        const next = text[i + matched.length] ?? "";
        if (next === "" || !WORD_AFTER_PATTERN.test(next)) {
          pushPlain(i);
          result.push({
            type: "link",
            url: encodeTaskLinkUrl(matched, matched),
            content: [{ type: "text", text: matched }],
          });
          changed = true;
          i += matched.length;
          plainStart = i;
          continue;
        }
      }
    }

    // 4. Match bare file paths in prose.
    if (prev === "" || !PATH_DISALLOWED_BEFORE.test(prev)) {
      BARE_PATH_TOKEN_PATTERN.lastIndex = i;
      const pathMatch = BARE_PATH_TOKEN_PATTERN.exec(text);
      if (pathMatch !== null) {
        const rawToken = pathMatch[0];
        const candidate = stripTrailingProsePunctuation(rawToken);
        const parsed = candidate.length > 0 ? isValidProseFilePath(candidate) : null;
        if (parsed !== null) {
          pushPlain(i);
          result.push({
            type: "link",
            url: encodeFileLinkUrl(parsed),
            content: [{ type: "text", text: candidate }],
          });
          changed = true;
          i += candidate.length;
          plainStart = i;
          continue;
        }
        // Skip the entire rejected token so we do not match a suffix like `/foo.ts` inside `src/.../foo.ts`.
        i += rawToken.length;
        continue;
      }
    }

    i += 1;
  }

  if (!changed) return null;
  pushPlain(text.length);
  return result;
}

function enhanceInlines(
  nodes: readonly TextViewInline[],
  defaultRepo: string | null,
): TextViewInline[] {
  const out: TextViewInline[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        const enhanced = enhanceTextInline(node.text, defaultRepo);
        if (enhanced !== null) {
          out.push(...enhanced);
        } else {
          out.push(node);
        }
        break;
      }
      case "code": {
        const trimmedCode = node.code.trim();
        if (THREAD_ID_EXACT_PATTERN.test(trimmedCode)) {
          out.push({
            type: "link",
            url: encodeThreadLinkUrl(trimmedCode, trimmedCode),
            content: [node],
          });
          break;
        }
        if (TASK_ID_EXACT_PATTERN.test(trimmedCode)) {
          out.push({
            type: "link",
            url: encodeTaskLinkUrl(trimmedCode, trimmedCode),
            content: [node],
          });
          break;
        }
        if (isInlineCodeFilePath(node.code)) {
          const parsed = parseFilePathWithPosition(node.code);
          if (parsed !== null) {
            out.push({
              type: "link",
              url: encodeFileLinkUrl(parsed),
              content: [node],
            });
            break;
          }
        }
        out.push(node);
        break;
      }
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
        out.push({ type: node.type, content: enhanceInlines(node.content, defaultRepo) });
        break;
      case "highlight":
        out.push({
          type: "highlight",
          content: enhanceInlines(node.content, defaultRepo),
          ...(node.color !== undefined ? { color: node.color } : {}),
        });
        break;
      case "textStyle":
        out.push({
          type: "textStyle",
          content: enhanceInlines(node.content, defaultRepo),
          ...(node.color !== undefined ? { color: node.color } : {}),
        });
        break;
      case "link":
      case "image":
      case "math":
      case "keyboard":
      case "break":
      case "footnoteReference":
        out.push(node);
        break;
      case "custom":
        out.push({
          ...node,
          ...(node.content !== undefined
            ? { content: enhanceInlines(node.content, defaultRepo) }
            : {}),
          ...(node.children !== undefined
            ? { children: enhanceBlocks(node.children, defaultRepo) }
            : {}),
        });
        break;
    }
  }
  return out;
}

function enhanceListItems(
  items: readonly TextViewListItem[],
  defaultRepo: string | null,
): TextViewListItem[] {
  return items.map((item) => ({
    ...(item.checked !== undefined ? { checked: item.checked } : {}),
    children: enhanceBlocks(item.children, defaultRepo),
  }));
}

function enhanceTable(table: TextViewTable, defaultRepo: string | null): TextViewTable {
  return {
    ...(table.align !== undefined ? { align: table.align } : {}),
    head: table.head.map((cell) => ({
      content: enhanceInlines(cell.content, defaultRepo),
      ...(cell.colspan !== undefined ? { colspan: cell.colspan } : {}),
    })),
    ...(table.rows !== undefined
      ? {
          rows: table.rows.map((row) =>
            row.map((cell) => ({
              content: enhanceInlines(cell.content, defaultRepo),
              ...(cell.colspan !== undefined ? { colspan: cell.colspan } : {}),
            })),
          ),
        }
      : {}),
  };
}

function enhanceBlocks(
  blocks: readonly TextViewBlock[],
  defaultRepo: string | null,
): TextViewBlock[] {
  return blocks.map((block): TextViewBlock => {
    switch (block.type) {
      case "paragraph":
        return {
          ...block,
          content: enhanceInlines(block.content, defaultRepo),
        };
      case "heading":
        return {
          ...block,
          content: enhanceInlines(block.content, defaultRepo),
        };
      case "blockquote":
        return {
          ...block,
          children: enhanceBlocks(block.children, defaultRepo),
        };
      case "list":
        return {
          ...block,
          items: enhanceListItems(block.items, defaultRepo),
        };
      case "table":
        return {
          type: "table",
          ...enhanceTable(block, defaultRepo),
        };
      case "details":
        return {
          ...block,
          summary: enhanceInlines(block.summary, defaultRepo),
          children: enhanceBlocks(block.children, defaultRepo),
        };
      case "custom":
        return {
          ...block,
          ...(block.content !== undefined
            ? { content: enhanceInlines(block.content, defaultRepo) }
            : {}),
          ...(block.children !== undefined
            ? { children: enhanceBlocks(block.children, defaultRepo) }
            : {}),
        };
      case "codeBlock":
      case "math":
      case "rule":
        return block;
    }
  });
}

/**
 * Enhances a parsed `TextViewDocument` by wrapping file paths (inline code and prose)
 * and PR references (`owner/repo#44`, `PR #44`, `Pull Request #44`) in semantic links
 * while preserving `TextView.plainText(doc)` character-for-character.
 */
export function enhanceMarkdownDocument(
  doc: TextViewDocument,
  options?: EnhanceMarkdownOptions,
): TextViewDocument {
  const defaultRepo = normalizeDefaultRepo(options?.defaultRepo);
  const blocks = enhanceBlocks(doc.blocks, defaultRepo);
  const footnotes: TextViewFootnote[] | undefined = doc.footnotes?.map((footnote) => ({
    label: footnote.label,
    index: footnote.index,
    children: enhanceBlocks(footnote.children, defaultRepo),
  }));
  return {
    blocks,
    ...(footnotes !== undefined ? { footnotes } : {}),
  };
}
