import { signal } from "nsh";

import type { EnvironmentId, ThreadId } from "../contracts";
import {
  buildHttpBaseUrl,
  getRegisteredServerPublicKey,
  type AttachmentBytesResult,
} from "../runtime";
import { extensionOf, normalizeMimeType } from "./composerAttachments";
import type { IconName } from "./icons";

export type MediaKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "markdown"
  | "code"
  | "table"
  | "text"
  | "binary";

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "jfif",
  "gif",
  "webp",
  "svg",
  "bmp",
  "tif",
  "tiff",
  "avif",
  "ico",
  "heic",
  "heif",
]);

const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "ogv", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "m4a", "flac", "aac", "opus", "weba"]);
const TABLE_EXTS = new Set(["csv", "tsv"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "java",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "sh",
  "bash",
  "zsh",
  "swift",
  "kt",
  "rb",
  "php",
  "lua",
  "zig",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "sql",
  "graphql",
  "gql",
]);
const TEXT_EXTS = new Set(["txt", "log", "ini", "cfg", "conf", "env", "rtf"]);

const CODE_MIMES = new Set([
  "text/typescript",
  "text/javascript",
  "application/javascript",
  "application/json",
  "application/x-ndjson",
  "application/yaml",
  "application/toml",
  "application/xml",
  "text/xml",
  "text/html",
  "text/css",
  "application/sql",
  "text/sql",
]);

export function classifyMediaKind(
  mimeType: string | undefined,
  fileName: string | undefined,
): MediaKind {
  const mime = normalizeMimeType(mimeType);
  const ext = extensionOf(fileName ?? "");

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  // Handle TypeScript `.ts` files misreported as MPEG-TS video by browsers.
  if (ext === "ts" || ext === "tsx") return "code";

  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    TABLE_EXTS.has(ext)
  ) {
    return "table";
  }
  if (
    mime === "text/markdown" ||
    mime === "text/x-markdown" ||
    MARKDOWN_EXTS.has(ext)
  ) {
    return "markdown";
  }
  if (mime.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "audio";
  if ((mime.startsWith("video/") && mime !== "video/mp2t") || VIDEO_EXTS.has(ext)) {
    return "video";
  }
  if (CODE_MIMES.has(mime) || mime.startsWith("text/x-") || CODE_EXTS.has(ext)) {
    return "code";
  }
  if (mime.startsWith("text/") || TEXT_EXTS.has(ext)) return "text";
  return "binary";
}

export function isTextPreviewableKind(kind: MediaKind): boolean {
  return kind === "markdown" || kind === "code" || kind === "table" || kind === "text";
}

export function mediaKindIconName(kind: MediaKind): IconName {
  switch (kind) {
    case "image":
      return "image";
    case "video":
      return "film";
    case "audio":
      return "music";
    case "pdf":
    case "markdown":
    case "text":
      return "fileText";
    case "code":
      return "fileCode";
    case "table":
      return "table";
    case "binary":
      return "file";
  }
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encodes raw bytes as standard padded base64 for `data:` URIs. */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  let out = "";
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64_ALPHABET[(n >>> 18) & 63]! +
      B64_ALPHABET[(n >>> 12) & 63]! +
      B64_ALPHABET[(n >>> 6) & 63]! +
      B64_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += `${B64_ALPHABET[(n >>> 18) & 63]!}${B64_ALPHABET[(n >>> 12) & 63]!}==`;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += `${B64_ALPHABET[(n >>> 18) & 63]!}${B64_ALPHABET[(n >>> 12) & 63]!}${B64_ALPHABET[(n >>> 6) & 63]!}=`;
  }
  return out;
}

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
  ["tif", "image/tiff"],
  ["tiff", "image/tiff"],
  ["avif", "image/avif"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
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
  ["html", "text/html"],
  ["htm", "text/html"],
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

/** Infers a MIME type from a file path extension when the server returns a generic content type. */
export function inferMimeTypeFromPath(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/g, "/");
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1);
  const ext = extensionOf(baseName);
  return ext === "" ? undefined : MIME_TYPE_BY_EXTENSION.get(ext);
}

/** Infers a MIME type from an attachment ID suffix (mirrors server `extension_from_id`). */
export function inferAttachmentMimeFromId(attachmentId: string): string | undefined {
  const trimmed = attachmentId.trim();
  const dashIdx = trimmed.lastIndexOf("-");
  if (dashIdx <= 0 || dashIdx === trimmed.length - 1) return undefined;
  const suffix = trimmed.slice(dashIdx + 1).toLowerCase();
  if (!/^[a-z0-9]{1,10}$/.test(suffix) || suffix === "part") return undefined;
  return MIME_TYPE_BY_EXTENSION.get(suffix);
}

export interface AttachmentMediaTarget {
  host: string;
  port: number;
  useTls: boolean;
  serverPublicKey?: string;
}

export interface AttachmentMediaRegistry {
  getConnection(environmentId: EnvironmentId): { saved: AttachmentMediaTarget } | null;
  environments?(): ReadonlyArray<AttachmentMediaTarget & { environmentId: EnvironmentId }>;
  fetchAttachmentBytes(
    environmentId: EnvironmentId,
    attachmentId: string,
  ): Promise<AttachmentBytesResult>;
  fetchWorkspaceRawFileBytes?(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): Promise<AttachmentBytesResult>;
  attachmentUrl(environmentId: EnvironmentId, attachmentId: string): string | null;
  workspaceRawFileUrl?(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): string | null;
}

export type MediaUrlStatus = "ready" | "loading" | "error" | "unavailable";

export interface MediaUrlState {
  readonly status: MediaUrlStatus;
  readonly url: string | null;
}

export const DEFAULT_MEDIA_CACHE_MAX_ENTRIES = 32;

function touchLruEntry(cache: Map<string, string>, key: string): string | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLruEntry(
  cache: Map<string, string>,
  key: string,
  value: string,
  maxEntries: number,
): void {
  const limit = Math.max(1, Math.trunc(maxEntries));
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function resolveResponseMimeType(
  responseContentType: string,
  fallbackMimeType?: string,
  options?: { requireImage?: boolean },
): string {
  const responseMime = responseContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const fallback = normalizeMimeType(fallbackMimeType);
  if (options?.requireImage) {
    if (responseMime.startsWith("image/")) return responseMime;
    return fallback || "image/png";
  }
  if (responseMime !== "" && responseMime !== "application/octet-stream") {
    return responseMime;
  }
  if (fallback !== "") return fallback;
  return responseMime || "application/octet-stream";
}

export function isEnvironmentPinned(
  registry: Pick<AttachmentMediaRegistry, "getConnection" | "environments">,
  envId: EnvironmentId,
): boolean {
  const connectionSaved = registry.getConnection(envId)?.saved;
  const profileSaved = registry.environments?.().find((entry) => entry.environmentId === envId);
  if (connectionSaved?.serverPublicKey?.trim() || profileSaved?.serverPublicKey?.trim()) {
    return true;
  }
  const target = connectionSaved ?? profileSaved;
  if (target === undefined) return false;
  return getRegisteredServerPublicKey(buildHttpBaseUrl(target)) !== undefined;
}

export interface MediaCacheOptions {
  readonly maxEntries?: number;
}

export interface AttachmentImageCache {
  resolve(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType: string,
  ): string | null;
  resolveState(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType: string,
  ): MediaUrlState;
  clear(): void;
}

export function createAttachmentImageCache(options?: MediaCacheOptions): AttachmentImageCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MEDIA_CACHE_MAX_ENTRIES;
  const cache = new Map<string, string>();
  const inFlight = new Set<string>();
  const failed = new Set<string>();
  const revision = signal(0);

  const resolveState: AttachmentImageCache["resolveState"] = (
    registry,
    envId,
    attachmentId,
    fallbackMimeType,
  ) => {
    if (attachmentId.trim() === "") return { status: "unavailable", url: null };
    if (!isEnvironmentPinned(registry, envId)) {
      const url = registry.attachmentUrl(envId, attachmentId);
      return url !== null ? { status: "ready", url } : { status: "unavailable", url: null };
    }

    // Subscribe reactive callers so they re-render once the tunneled fetch finishes.
    revision();

    const cacheKey = JSON.stringify([envId, attachmentId]);
    const cached = touchLruEntry(cache, cacheKey);
    if (cached !== undefined) return { status: "ready", url: cached };
    if (failed.has(cacheKey)) return { status: "error", url: null };
    if (inFlight.has(cacheKey)) return { status: "loading", url: null };

    inFlight.add(cacheKey);
    void registry
      .fetchAttachmentBytes(envId, attachmentId)
      .then((result) => {
        inFlight.delete(cacheKey);
        const mimeType = resolveResponseMimeType(result.contentType, fallbackMimeType, {
          requireImage: true,
        });
        setLruEntry(
          cache,
          cacheKey,
          `data:${mimeType};base64,${bytesToBase64(result.bytes)}`,
          maxEntries,
        );
        revision.update((value) => value + 1);
      })
      .catch(() => {
        inFlight.delete(cacheKey);
        failed.add(cacheKey);
        revision.update((value) => value + 1);
      });

    return { status: "loading", url: null };
  };

  return {
    resolve(registry, envId, attachmentId, fallbackMimeType) {
      return resolveState(registry, envId, attachmentId, fallbackMimeType).url;
    },
    resolveState,
    clear() {
      cache.clear();
      inFlight.clear();
      failed.clear();
      revision.update((value) => value + 1);
    },
  };
}

export interface AttachmentMediaCache {
  resolve(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType?: string,
  ): string | null;
  resolveState(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType?: string,
  ): MediaUrlState;
  clear(): void;
}

export function createAttachmentMediaCache(options?: MediaCacheOptions): AttachmentMediaCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MEDIA_CACHE_MAX_ENTRIES;
  const cache = new Map<string, string>();
  const inFlight = new Set<string>();
  const failed = new Set<string>();
  const revision = signal(0);

  const resolveState: AttachmentMediaCache["resolveState"] = (
    registry,
    envId,
    attachmentId,
    fallbackMimeType,
  ) => {
    if (attachmentId.trim() === "") return { status: "unavailable", url: null };
    if (!isEnvironmentPinned(registry, envId)) {
      const url = registry.attachmentUrl(envId, attachmentId);
      return url !== null ? { status: "ready", url } : { status: "unavailable", url: null };
    }

    revision();

    const cacheKey = JSON.stringify([envId, attachmentId]);
    const cached = touchLruEntry(cache, cacheKey);
    if (cached !== undefined) return { status: "ready", url: cached };
    if (failed.has(cacheKey)) return { status: "error", url: null };
    if (inFlight.has(cacheKey)) return { status: "loading", url: null };

    inFlight.add(cacheKey);
    void registry
      .fetchAttachmentBytes(envId, attachmentId)
      .then((result) => {
        inFlight.delete(cacheKey);
        const mimeType = resolveResponseMimeType(result.contentType, fallbackMimeType);
        setLruEntry(
          cache,
          cacheKey,
          `data:${mimeType};base64,${bytesToBase64(result.bytes)}`,
          maxEntries,
        );
        revision.update((value) => value + 1);
      })
      .catch(() => {
        inFlight.delete(cacheKey);
        failed.add(cacheKey);
        revision.update((value) => value + 1);
      });

    return { status: "loading", url: null };
  };

  return {
    resolve(registry, envId, attachmentId, fallbackMimeType) {
      return resolveState(registry, envId, attachmentId, fallbackMimeType).url;
    },
    resolveState,
    clear() {
      cache.clear();
      inFlight.clear();
      failed.clear();
      revision.update((value) => value + 1);
    },
  };
}

export interface WorkspaceRawFileCache {
  resolve(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): string | null;
  resolveState(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): MediaUrlState;
  clear(): void;
}

export function createWorkspaceRawFileCache(options?: MediaCacheOptions): WorkspaceRawFileCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MEDIA_CACHE_MAX_ENTRIES;
  const cache = new Map<string, string>();
  const inFlight = new Set<string>();
  const failed = new Set<string>();
  const revision = signal(0);

  const resolveState: WorkspaceRawFileCache["resolveState"] = (
    registry,
    envId,
    threadId,
    filePath,
  ) => {
    if (threadId.trim() === "" || filePath.trim() === "") {
      return { status: "unavailable", url: null };
    }
    if (!isEnvironmentPinned(registry, envId)) {
      const url = registry.workspaceRawFileUrl?.(envId, threadId, filePath) ?? null;
      return url !== null ? { status: "ready", url } : { status: "unavailable", url: null };
    }
    if (registry.fetchWorkspaceRawFileBytes === undefined) {
      return { status: "unavailable", url: null };
    }

    // Subscribe reactive callers so they re-render once the tunneled fetch finishes.
    revision();

    const cacheKey = JSON.stringify([envId, threadId, filePath]);
    const cached = touchLruEntry(cache, cacheKey);
    if (cached !== undefined) return { status: "ready", url: cached };
    if (failed.has(cacheKey)) return { status: "error", url: null };
    if (inFlight.has(cacheKey)) return { status: "loading", url: null };

    inFlight.add(cacheKey);
    void registry
      .fetchWorkspaceRawFileBytes(envId, threadId, filePath)
      .then((result) => {
        inFlight.delete(cacheKey);
        const mimeType = resolveResponseMimeType(
          result.contentType,
          inferMimeTypeFromPath(filePath),
        );
        setLruEntry(
          cache,
          cacheKey,
          `data:${mimeType};base64,${bytesToBase64(result.bytes)}`,
          maxEntries,
        );
        revision.update((value) => value + 1);
      })
      .catch(() => {
        inFlight.delete(cacheKey);
        failed.add(cacheKey);
        revision.update((value) => value + 1);
      });

    return { status: "loading", url: null };
  };

  return {
    resolve(registry, envId, threadId, filePath) {
      return resolveState(registry, envId, threadId, filePath).url;
    },
    resolveState,
    clear() {
      cache.clear();
      inFlight.clear();
      failed.clear();
      revision.update((value) => value + 1);
    },
  };
}

const defaultAttachmentImageCache = createAttachmentImageCache();
const defaultAttachmentMediaCache = createAttachmentMediaCache();
const defaultWorkspaceRawFileCache = createWorkspaceRawFileCache();

export function resolveAttachmentImageUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType: string,
): string | null {
  return defaultAttachmentImageCache.resolve(registry, envId, attachmentId, fallbackMimeType);
}

export function resolveAttachmentImageUrlState(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType: string,
): MediaUrlState {
  return defaultAttachmentImageCache.resolveState(registry, envId, attachmentId, fallbackMimeType);
}

/**
 * Resolves a URL or E2E-tunneled `data:` URI for any stored attachment (image,
 * audio, video, pdf, text, binary) along with its loading/error state. Never
 * places bearer tokens in query strings on E2E-pinned connections.
 */
export function resolveAttachmentUrlState(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType?: string,
): MediaUrlState {
  return defaultAttachmentMediaCache.resolveState(registry, envId, attachmentId, fallbackMimeType);
}

/**
 * Resolves a URL or E2E-tunneled `data:` URI for any stored attachment (image,
 * audio, video, pdf, text, binary). Returns `null` while loading or on failure.
 */
export function resolveAttachmentUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType?: string,
): string | null {
  return defaultAttachmentMediaCache.resolve(registry, envId, attachmentId, fallbackMimeType);
}

/**
 * Resolves a URL or E2E-tunneled `data:` URI for a raw workspace/external file
 * served by `/api/threads/{threadId}/files/raw?path=...` along with its
 * loading/error state. Never places bearer tokens in query strings on E2E-pinned connections.
 */
export function resolveWorkspaceRawFileUrlState(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  threadId: ThreadId,
  filePath: string,
): MediaUrlState {
  return defaultWorkspaceRawFileCache.resolveState(registry, envId, threadId, filePath);
}

/**
 * Resolves a URL or E2E-tunneled `data:` URI for a raw workspace/external file
 * served by `/api/threads/{threadId}/files/raw?path=...`. Returns `null` while
 * loading or on failure.
 */
export function resolveWorkspaceRawFileUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  threadId: ThreadId,
  filePath: string,
): string | null {
  return defaultWorkspaceRawFileCache.resolve(registry, envId, threadId, filePath);
}
