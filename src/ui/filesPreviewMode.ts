// Preview mode resolution and pure helpers for FilesTab multi-format previews.
// Upstream reference: /tmp/t3code @ 739704f1
// - apps/web/src/components/files/filePreviewMode.ts
// - packages/shared/src/filePreview.ts

import { classifyMediaKind, mediaKindIconName } from "./attachmentMedia";
import { extensionOf } from "./composerAttachments";
import type { IconName } from "./icons";

export type FilePreviewCategory =
  | "image"
  | "svg"
  | "audio"
  | "video"
  | "pdf"
  | "markdown"
  | "table"
  | "binary"
  | "text";

export type FilePreviewMode = "preview" | "table" | "source" | "binary";

export interface FilePreviewResolution {
  readonly category: FilePreviewCategory;
  readonly modes: readonly FilePreviewMode[];
  readonly defaultMode: FilePreviewMode;
  readonly skipTextRead: boolean;
  readonly mimeType: string | undefined;
}

export interface ResolveFilePreviewOptions {
  readonly binary?: boolean;
  readonly requestedLine?: number | null;
}

const IMAGE_PREVIEW_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "jfif",
  "gif",
  "webp",
  "ico",
  "bmp",
  "avif",
]);

const SVG_PREVIEW_EXTS = new Set(["svg"]);

const AUDIO_PREVIEW_EXTS = new Set([
  "mp3",
  "wav",
  "ogg",
  "oga",
  "m4a",
  "flac",
  "aac",
  "opus",
  "weba",
]);

const VIDEO_PREVIEW_EXTS = new Set([
  "mp4",
  "webm",
  "mov",
  "m4v",
  "mkv",
  "ogv",
  "avi",
]);

const PDF_PREVIEW_EXTS = new Set(["pdf"]);

const MARKDOWN_PREVIEW_EXTS = new Set(["md", "mdx", "markdown", "mdown", "mkd"]);

const TABLE_PREVIEW_EXTS = new Set(["csv", "tsv"]);

const KNOWN_BINARY_EXTS = new Set([
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "jar",
  "wasm",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "dmg",
  "iso",
  "docx",
  "xlsx",
  "pptx",
  "odt",
  "ods",
  "odp",
  "rtf",
  "epub",
  "sqlite",
  "sqlite3",
  "db",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "class",
  "pyc",
  "o",
  "a",
  "obj",
  "lib",
]);

const MIME_TYPE_BY_EXTENSION = new Map<string, string>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["jfif", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["ico", "image/x-icon"],
  ["bmp", "image/bmp"],
  ["avif", "image/avif"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["ogg", "audio/ogg"],
  ["oga", "audio/ogg"],
  ["m4a", "audio/mp4"],
  ["flac", "audio/flac"],
  ["aac", "audio/aac"],
  ["opus", "audio/opus"],
  ["weba", "audio/webm"],
  ["mp4", "video/mp4"],
  ["m4v", "video/mp4"],
  ["webm", "video/webm"],
  ["mov", "video/quicktime"],
  ["mkv", "video/x-matroska"],
  ["ogv", "video/ogg"],
  ["avi", "video/x-msvideo"],
  ["pdf", "application/pdf"],
  ["md", "text/markdown"],
  ["mdx", "text/markdown"],
  ["markdown", "text/markdown"],
  ["mdown", "text/markdown"],
  ["mkd", "text/markdown"],
  ["csv", "text/csv"],
  ["tsv", "text/tab-separated-values"],
  ["zip", "application/zip"],
  ["tar", "application/x-tar"],
  ["gz", "application/gzip"],
  ["tgz", "application/gzip"],
  ["wasm", "application/wasm"],
  ["sqlite", "application/vnd.sqlite3"],
  ["sqlite3", "application/vnd.sqlite3"],
  ["db", "application/vnd.sqlite3"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);

const MODES_PREVIEW_ONLY: readonly FilePreviewMode[] = ["preview"];
const MODES_PREVIEW_SOURCE: readonly FilePreviewMode[] = ["preview", "source"];
const MODES_TABLE_SOURCE: readonly FilePreviewMode[] = ["table", "source"];
const MODES_BINARY_ONLY: readonly FilePreviewMode[] = ["binary"];
const MODES_SOURCE_ONLY: readonly FilePreviewMode[] = ["source"];

export function fileBaseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

export function fileExtension(path: string): string {
  return extensionOf(fileBaseName(path));
}

export function mimeTypeForPreviewPath(path: string): string | undefined {
  const ext = fileExtension(path);
  return ext === "" ? undefined : MIME_TYPE_BY_EXTENSION.get(ext);
}

export function delimitedSeparatorForPath(path: string): "," | "\t" {
  return fileExtension(path) === "tsv" ? "\t" : ",";
}

function hasRequestedLine(requestedLine: number | null | undefined): boolean {
  return requestedLine !== null && requestedLine !== undefined && Number.isFinite(requestedLine);
}

/**
 * Resolves the preview category, supported view modes, initial default mode,
 * and whether `FilesTab` should skip calling `registry.readFile` for a path.
 */
export function resolveFilePreview(
  path: string,
  options: ResolveFilePreviewOptions = {},
): FilePreviewResolution {
  const ext = fileExtension(path);
  const mimeType = MIME_TYPE_BY_EXTENSION.get(ext);
  const forceSource = hasRequestedLine(options.requestedLine);

  if (IMAGE_PREVIEW_EXTS.has(ext)) {
    return {
      category: "image",
      modes: MODES_PREVIEW_ONLY,
      defaultMode: "preview",
      skipTextRead: true,
      mimeType,
    };
  }
  if (SVG_PREVIEW_EXTS.has(ext)) {
    if (options.binary === true) {
      return {
        category: "binary",
        modes: MODES_BINARY_ONLY,
        defaultMode: "binary",
        skipTextRead: false,
        mimeType,
      };
    }
    return {
      category: "svg",
      modes: MODES_PREVIEW_SOURCE,
      defaultMode: forceSource ? "source" : "preview",
      skipTextRead: false,
      mimeType,
    };
  }
  if (AUDIO_PREVIEW_EXTS.has(ext)) {
    return {
      category: "audio",
      modes: MODES_PREVIEW_ONLY,
      defaultMode: "preview",
      skipTextRead: true,
      mimeType,
    };
  }
  if (VIDEO_PREVIEW_EXTS.has(ext)) {
    return {
      category: "video",
      modes: MODES_PREVIEW_ONLY,
      defaultMode: "preview",
      skipTextRead: true,
      mimeType,
    };
  }
  if (PDF_PREVIEW_EXTS.has(ext)) {
    return {
      category: "pdf",
      modes: MODES_PREVIEW_ONLY,
      defaultMode: "preview",
      skipTextRead: true,
      mimeType,
    };
  }
  if (MARKDOWN_PREVIEW_EXTS.has(ext)) {
    if (options.binary === true) {
      return {
        category: "binary",
        modes: MODES_BINARY_ONLY,
        defaultMode: "binary",
        skipTextRead: false,
        mimeType,
      };
    }
    return {
      category: "markdown",
      modes: MODES_PREVIEW_SOURCE,
      defaultMode: forceSource ? "source" : "preview",
      skipTextRead: false,
      mimeType,
    };
  }
  if (TABLE_PREVIEW_EXTS.has(ext)) {
    if (options.binary === true) {
      return {
        category: "binary",
        modes: MODES_BINARY_ONLY,
        defaultMode: "binary",
        skipTextRead: false,
        mimeType,
      };
    }
    return {
      category: "table",
      modes: MODES_TABLE_SOURCE,
      defaultMode: forceSource ? "source" : "table",
      skipTextRead: false,
      mimeType,
    };
  }
  if (KNOWN_BINARY_EXTS.has(ext)) {
    return {
      category: "binary",
      modes: MODES_BINARY_ONLY,
      defaultMode: "binary",
      skipTextRead: true,
      mimeType,
    };
  }
  if (options.binary === true) {
    return {
      category: "binary",
      modes: MODES_BINARY_ONLY,
      defaultMode: "binary",
      skipTextRead: false,
      mimeType,
    };
  }
  return {
    category: "text",
    modes: MODES_SOURCE_ONLY,
    defaultMode: "source",
    skipTextRead: false,
    mimeType,
  };
}

/**
 * Returns `true` when the file is known binary media/archive/document and can
 * be rendered via `resolveWorkspaceRawFileUrl` (or the binary card) without
 * calling UTF-8 `registry.readFile`.
 */
export function shouldSkipTextRead(path: string): boolean {
  return resolveFilePreview(path).skipTextRead;
}

export function previewModeLabel(mode: FilePreviewMode): string {
  switch (mode) {
    case "preview":
      return "Preview";
    case "table":
      return "Table";
    case "source":
      return "Source";
    case "binary":
      return "Binary";
  }
}

export function previewModeIconName(mode: FilePreviewMode): IconName {
  switch (mode) {
    case "preview":
      return "eye";
    case "table":
      return "table";
    case "source":
      return "fileCode";
    case "binary":
      return "file";
  }
}

export function previewCategoryLabel(category: FilePreviewCategory, path?: string): string {
  switch (category) {
    case "image":
      return "Image";
    case "svg":
      return "SVG";
    case "audio":
      return "Audio";
    case "video":
      return "Video";
    case "pdf":
      return "PDF";
    case "markdown":
      return "Markdown";
    case "table":
      return path !== undefined && fileExtension(path) === "tsv" ? "TSV" : "CSV";
    case "binary": {
      const ext = path !== undefined ? fileExtension(path) : "";
      return ext !== "" ? ext.toUpperCase() : "Binary";
    }
    case "text":
      return "Text";
  }
}

export function previewCategoryIconName(path: string, binary?: boolean): IconName {
  const ext = fileExtension(path);
  if (ext === "mdx" || ext === "mdown" || ext === "mkd") return "fileText";
  const kind = classifyMediaKind(undefined, fileBaseName(path));
  if (kind !== "binary" && (binary !== true || kind === "image" || kind === "video" || kind === "audio" || kind === "pdf")) {
    return mediaKindIconName(kind);
  }
  return binary === true ? "file" : mediaKindIconName(kind);
}

/**
 * Resolves a relative link or image target written inside a Markdown file at
 * `markdownPath` into a normalized workspace-relative path. Returns `null` if
 * the target escapes the workspace root or is empty.
 */
export function resolveMarkdownRelativePath(
  markdownPath: string,
  target: string,
): string | null {
  const trimmed = target.trim();
  if (trimmed === "" || trimmed.includes("\0")) return null;
  if (/^(?:https?:|data:|blob:|javascript:|vbscript:|mailto:|#)/i.test(trimmed)) {
    return null;
  }

  const stripped = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (stripped === "") return null;

  const isRootAbsolute = stripped.startsWith("/") || /^[A-Za-z]:[\\/]/.test(stripped);
  if (isRootAbsolute) return stripped;

  const normalizedSource = markdownPath.replace(/\\/g, "/");
  const lastSlash = normalizedSource.lastIndexOf("/");
  const baseSegments =
    lastSlash === -1
      ? []
      : normalizedSource
          .slice(0, lastSlash)
          .split("/")
          .filter((seg) => seg !== "" && seg !== ".");

  const combined = [...baseSegments, ...stripped.replace(/\\/g, "/").split("/")];
  const resolved: string[] = [];
  for (const seg of combined) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  return resolved.length > 0 ? resolved.join("/") : null;
}

/** Returns the parent directory prefix of a slash-delimited file path, or `""`. */
export function fileParentDirectory(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? "" : normalized.slice(0, idx);
}
