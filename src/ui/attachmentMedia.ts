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

  // Handle TypeScript `.ts` files misreported as MPEG-TS video by browsers.
  if (ext === "ts" || ext === "tsx") return "code";

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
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
  attachmentUrl(environmentId: EnvironmentId, attachmentId: string): string | null;
  workspaceRawFileUrl?(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): string | null;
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

export interface AttachmentImageCache {
  resolve(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType: string,
  ): string | null;
  clear(): void;
}

export function createAttachmentImageCache(): AttachmentImageCache {
  const cache = new Map<string, string>();
  const inFlight = new Set<string>();
  const failed = new Set<string>();
  const revision = signal(0);

  return {
    resolve(registry, envId, attachmentId, fallbackMimeType) {
      if (attachmentId.trim() === "") return null;
      if (!isEnvironmentPinned(registry, envId)) {
        return registry.attachmentUrl(envId, attachmentId);
      }

      // Subscribe reactive callers so they re-render once the tunneled fetch finishes.
      revision();

      const cacheKey = JSON.stringify([envId, attachmentId]);
      const cached = cache.get(cacheKey);
      if (cached !== undefined) return cached;
      if (inFlight.has(cacheKey) || failed.has(cacheKey)) return null;

      inFlight.add(cacheKey);
      void registry
        .fetchAttachmentBytes(envId, attachmentId)
        .then((result) => {
          inFlight.delete(cacheKey);
          const responseMime = result.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
          const mimeType = responseMime.startsWith("image/") ? responseMime : fallbackMimeType;
          cache.set(cacheKey, `data:${mimeType};base64,${bytesToBase64(result.bytes)}`);
          revision.update((value) => value + 1);
        })
        .catch(() => {
          inFlight.delete(cacheKey);
          failed.add(cacheKey);
        });

      return null;
    },
    clear() {
      cache.clear();
      inFlight.clear();
      failed.clear();
      revision.update((value) => value + 1);
    },
  };
}

const defaultAttachmentImageCache = createAttachmentImageCache();

export function resolveAttachmentImageUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType: string,
): string | null {
  return defaultAttachmentImageCache.resolve(registry, envId, attachmentId, fallbackMimeType);
}

/**
 * Resolves a direct authenticated URL for any stored attachment (image, audio,
 * video, pdf, text, binary). Returns `null` for pinned E2E environments so
 * bearer tokens are never placed in query strings on E2E-pinned connections.
 */
export function resolveAttachmentUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
): string | null {
  if (attachmentId.trim() === "") return null;
  if (isEnvironmentPinned(registry, envId)) return null;
  return registry.attachmentUrl(envId, attachmentId);
}

/**
 * Resolves a direct authenticated URL for a raw workspace file served by
 * `/api/threads/{threadId}/files/raw?path=...&token=...`.
 * Returns `null` for pinned E2E environments.
 */
export function resolveWorkspaceRawFileUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  threadId: ThreadId,
  filePath: string,
): string | null {
  if (threadId.trim() === "" || filePath.trim() === "") return null;
  if (isEnvironmentPinned(registry, envId)) return null;
  return registry.workspaceRawFileUrl?.(envId, threadId, filePath) ?? null;
}
