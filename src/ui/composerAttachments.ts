import type { ChatAttachment } from "../contracts";
import { describeError, formatBytes } from "./logic";

/** Mirrors `crates/cgear-core/src/attachments.rs::MAX_ATTACHMENT_BYTES`. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Matches upstream `PROVIDER_SEND_TURN_MAX_ATTACHMENTS` (`739704f1`). */
export const MAX_COMPOSER_ATTACHMENTS = 100;

/** Matches upstream `PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES` and server adapters. */
export const SUPPORTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/**
 * Matches upstream `GENERIC_MIME_TYPES` (`packages/shared/src/image.ts`):
 * generic or misclassified types where filename extension determines the true MIME type.
 */
export const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/unknown",
  "video/mp2t",
  "video/vnd.dlna.mpeg-tts",
]);

export const PICKER_UNAVAILABLE_FILES_MESSAGE =
  "Could not open the file picker. Enter a workspace file path instead.";

export const PICKER_UNAVAILABLE_IMAGES_MESSAGE =
  "Could not open the image picker. Paste a data URL or base64 image instead.";

export type AttachmentKind = "image" | "file" | "unsupported-image";

export type AttachmentUploadStatus =
  | { status: "uploading" }
  | { status: "ready"; source: "uploaded" | "workspace" | "inline-image" }
  | { status: "failed"; reason: string };

export interface WebFileLike {
  arrayBuffer?: () => Promise<ArrayBuffer>;
  name?: string;
  type?: string;
  size?: number;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  // Supported raster images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  // Non-native image formats handled as files
  svg: "image/svg+xml",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
  psd: "image/vnd.adobe.photoshop",
  dng: "image/x-adobe-dng",
  // Documents & office formats
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  // Plain text, markup, and structured data
  txt: "text/plain",
  log: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  env: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  sql: "application/sql",
  // Source code
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  rs: "text/x-rust",
  py: "text/x-python",
  go: "text/x-go",
  java: "text/x-java-source",
  c: "text/x-c",
  h: "text/x-c",
  cc: "text/x-c++",
  cpp: "text/x-c++",
  hpp: "text/x-c++",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  swift: "text/x-swift",
  kt: "text/x-kotlin",
  rb: "text/x-ruby",
  php: "text/x-php",
  // Archives
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
  "7z": "application/x-7z-compressed",
  // Audio & video
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

const FILE_ROUTED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "svg",
  "bmp",
  "tif",
  "tiff",
  "avif",
  "ico",
  "heic",
  "heif",
  "psd",
  "dng",
]);

const FILE_ROUTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/svg+xml",
  "image/bmp",
  "image/tiff",
  "image/avif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/heic",
  "image/heif",
  "image/vnd.adobe.photoshop",
  "image/dng",
  "image/x-dng",
  "image/x-adobe-dng",
]);

export function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1) || normalized;
}

export function extensionOf(name: string): string {
  const base = basenameOf(name).trim();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

export function normalizeMimeType(mimeType: string | undefined): string {
  const base = (mimeType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

export function isSupportedRasterImageMimeType(mimeType: string | undefined): boolean {
  return SUPPORTED_IMAGE_MIME_TYPES.has(normalizeMimeType(mimeType));
}

export function isSvgAttachment(name: string, mimeType: string | undefined): boolean {
  const normalized = normalizeMimeType(mimeType);
  return (
    normalized === "image/svg+xml" ||
    ((normalized === "" || GENERIC_MIME_TYPES.has(normalized)) && extensionOf(name) === "svg")
  );
}

export function isDngAttachment(name: string, mimeType: string | undefined): boolean {
  const normalized = normalizeMimeType(mimeType);
  return (
    normalized === "image/dng" ||
    normalized === "image/x-dng" ||
    normalized === "image/x-adobe-dng" ||
    ((normalized === "" || GENERIC_MIME_TYPES.has(normalized)) && extensionOf(name) === "dng")
  );
}

export function sanitizeAttachmentName(name: string | undefined, fallback = "file"): string {
  const base = basenameOf(name ?? "").replace(/[\r\n\0]+/g, " ").trim();
  return base !== "" ? base : fallback;
}

export function guessMimeTypeForName(name: string): string {
  const ext = extensionOf(name);
  if (ext === "") return "application/octet-stream";
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function inferredRasterImageMimeType(file: { name?: string; type?: string }): string | null {
  const normalized = normalizeMimeType(file.type);
  if (SUPPORTED_IMAGE_MIME_TYPES.has(normalized)) return normalized;
  if (normalized.startsWith("image/")) return null;
  if (normalized !== "" && !GENERIC_MIME_TYPES.has(normalized)) return null;
  const guessed = guessMimeTypeForName(file.name ?? "");
  return SUPPORTED_IMAGE_MIME_TYPES.has(guessed) ? guessed : null;
}

export function resolveFileAttachmentMimeType(file: {
  name?: string;
  type?: string;
}): string {
  const name = file.name ?? "";
  if (isDngAttachment(name, file.type)) return "image/x-adobe-dng";
  if (isSvgAttachment(name, file.type)) return "image/svg+xml";
  const normalized = normalizeMimeType(file.type);
  if (normalized !== "" && !GENERIC_MIME_TYPES.has(normalized)) {
    return normalized;
  }
  return guessMimeTypeForName(name);
}

export function classifyAttachmentFile(file: {
  name?: string;
  type?: string;
}): AttachmentKind {
  const name = file.name ?? "";
  const normalized = normalizeMimeType(file.type);
  const ext = extensionOf(name);
  if (isSvgAttachment(name, file.type)) return "file";
  if (isDngAttachment(name, file.type)) return "file";
  if (FILE_ROUTED_IMAGE_MIME_TYPES.has(normalized)) return "file";
  if (
    (normalized === "" || GENERIC_MIME_TYPES.has(normalized)) &&
    FILE_ROUTED_IMAGE_EXTENSIONS.has(ext)
  ) {
    return "file";
  }
  if (inferredRasterImageMimeType(file) !== null) return "image";
  if (!normalized.startsWith("image/")) return "file";
  return "unsupported-image";
}

export function estimateBase64DecodedBytes(dataBase64: string): number {
  if (dataBase64 === "") return 0;
  const padding = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((dataBase64.length * 3) / 4) - padding);
}

export function parseDataUrlBase64(
  raw: string,
  fallbackMimeType = "application/octet-stream",
): { mimeType: string; dataBase64: string; sizeBytes: number } | { error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { error: "Attachment payload is empty." };
  }

  let mimeType = normalizeMimeType(fallbackMimeType) || "application/octet-stream";
  let payload = trimmed;

  if (trimmed.startsWith("data:")) {
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) {
      return { error: "Invalid data URL format." };
    }
    const meta = trimmed.slice(5, commaIdx);
    const metaMime = normalizeMimeType(meta);
    if (metaMime !== "") mimeType = metaMime;
    payload = trimmed.slice(commaIdx + 1);
  }

  const dataBase64 = /\s/.test(payload) ? payload.replace(/\s+/g, "") : payload;
  if (dataBase64 === "") {
    return { error: "Attachment payload is empty." };
  }

  return {
    mimeType,
    dataBase64,
    sizeBytes: estimateBase64DecodedBytes(dataBase64),
  };
}

export interface NativeUnreadFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export interface NativePasteEvent {
  readonly text?: string;
  readonly html?: string;
  readonly files?: readonly WebFileLike[];
  readonly tooLarge?: readonly NativeUnreadFile[];
  readonly uris?: readonly string[];
}

export interface NativeDroppedFile {
  readonly file: WebFileLike | null;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly status: "read" | "tooLarge";
}

export type PickedFileLike = NativeDroppedFile;

export function normalizePickedFiles(
  picked: readonly PickedFileLike[],
): { files: WebFileLike[]; errors: string[] } {
  const files: WebFileLike[] = [];
  const errors: string[] = [];

  for (const entry of picked) {
    if (entry.status === "tooLarge") {
      errors.push(formatTooLargeFileError(entry));
      continue;
    }
    if (entry.file !== null && entry.file !== undefined) {
      files.push(entry.file);
    }
  }

  return { files, errors };
}

export interface NativeFileDropEvent {
  readonly uris?: readonly string[];
  readonly mimeTypes?: readonly string[];
  readonly files?: readonly NativeDroppedFile[];
  readonly links?: readonly string[];
}

export interface NormalizedAttachmentEvent {
  readonly files: WebFileLike[];
  readonly errors: string[];
  readonly uris: string[];
}

const GENERIC_PASTED_IMAGE_RE = /^image(?:\.[a-z0-9]+)?$/i;
const GENERIC_PASTED_NAMES: ReadonlySet<string> = new Set(["", "blob", "file", "image"]);

export function extensionForMimeType(mimeType: string | undefined): string {
  const normalized = normalizeMimeType(mimeType);
  if (normalized === "" || GENERIC_MIME_TYPES.has(normalized)) return "";
  if (normalized === "image/jpeg") return "jpg";
  for (const [ext, mime] of Object.entries(MIME_BY_EXTENSION)) {
    if (mime === normalized) return ext;
  }
  return "";
}

function isGenericPastedName(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  return GENERIC_PASTED_NAMES.has(lower) || GENERIC_PASTED_IMAGE_RE.test(baseName);
}

/**
 * Returns a clean filename for pasted files. Empty or generic screenshot names
 * (such as `""`, `"blob"`, or `"image.png"`) become `pasted-image.<ext>` (or
 * `pasted-file.<ext>` for non-images) with the extension inferred from `mimeType`.
 */
export function normalizePastedFileName(
  name: string | undefined,
  mimeType: string | undefined,
  genericIndex = 0,
): string {
  const rawBase = sanitizeAttachmentName(name, "");
  if (!isGenericPastedName(rawBase)) {
    return rawBase;
  }
  const normalizedMime = normalizeMimeType(mimeType);
  const inferredExt = extensionForMimeType(normalizedMime) || extensionOf(rawBase);
  const isImage =
    normalizedMime.startsWith("image/") ||
    GENERIC_PASTED_IMAGE_RE.test(rawBase) ||
    rawBase.toLowerCase() === "image";
  const stem = isImage ? "pasted-image" : "pasted-file";
  const suffix = genericIndex > 0 ? `-${genericIndex + 1}` : "";
  return inferredExt !== "" ? `${stem}${suffix}.${inferredExt}` : `${stem}${suffix}`;
}

export function renameWebFile(file: WebFileLike, nextName: string): WebFileLike {
  if (file.name === nextName) return file;
  return {
    name: nextName,
    ...(file.type !== undefined ? { type: file.type } : {}),
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.arrayBuffer !== undefined ? { arrayBuffer: () => file.arrayBuffer!() } : {}),
  };
}

export function formatTooLargeFileError(file: { name?: string; size?: number }): string {
  const safeName = sanitizeAttachmentName(file.name);
  return `'${safeName}' exceeds the ${formatBytes(MAX_ATTACHMENT_BYTES)} upload limit.`;
}

function collectLocalFileUris(uris: readonly string[] | undefined): string[] {
  if (!uris || uris.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of uris) {
    const trimmed = raw.trim();
    if (trimmed === "" || !/^file:\/\//i.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function decodeFileUriToPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!/^file:\/\//i.test(trimmed)) return null;
  let rest = trimmed.slice("file://".length);
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice("localhost".length);
  }
  if (/^\/[A-Za-z]:\//.test(rest)) {
    rest = rest.slice(1);
  }
  if (rest === "" || (!rest.startsWith("/") && !/^[A-Za-z]:\//.test(rest))) {
    return null;
  }
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

export function normalizeNativePasteEvent(event: NativePasteEvent): NormalizedAttachmentEvent {
  const files: WebFileLike[] = [];
  const errors: string[] = [];
  let genericCount = 0;

  for (const file of event.files ?? []) {
    const rawBase = sanitizeAttachmentName(file.name, "");
    const generic = isGenericPastedName(rawBase);
    const normalizedName = normalizePastedFileName(
      file.name,
      file.type,
      generic ? genericCount : 0,
    );
    if (generic) genericCount += 1;
    files.push(renameWebFile(file, normalizedName));
  }

  for (const tooLarge of event.tooLarge ?? []) {
    errors.push(formatTooLargeFileError(tooLarge));
  }

  const uris = files.length === 0 ? collectLocalFileUris(event.uris) : [];
  return { files, errors, uris };
}

export function normalizeNativeFileDropEvent(
  event: NativeFileDropEvent,
): NormalizedAttachmentEvent {
  const files: WebFileLike[] = [];
  const errors: string[] = [];
  const rawFiles = event.files ?? [];

  for (const entry of rawFiles) {
    if (entry.status === "tooLarge") {
      errors.push(formatTooLargeFileError(entry));
      continue;
    }
    if (entry.status === "read" && entry.file !== null) {
      const existingName = sanitizeAttachmentName(entry.file.name, "");
      const fallbackName = sanitizeAttachmentName(entry.name, "");
      const file =
        existingName === "" && fallbackName !== ""
          ? renameWebFile(entry.file, fallbackName)
          : entry.file;
      files.push(file);
    }
  }

  const uris = rawFiles.length === 0 ? collectLocalFileUris(event.uris) : [];
  return { files, errors, uris };
}

export async function readLocalFileUris(
  uris: readonly string[],
  readBytes: (path: string) => Promise<Uint8Array>,
): Promise<{ files: WebFileLike[]; errors: string[] }> {
  const files: WebFileLike[] = [];
  const errors: string[] = [];

  for (const uri of uris) {
    const path = decodeFileUriToPath(uri);
    if (path === null) {
      errors.push(`'${sanitizeAttachmentName(uri, "file")}' could not be read from its path.`);
      continue;
    }
    const name = sanitizeAttachmentName(basenameOf(path));
    const mimeType = guessMimeTypeForName(name);
    try {
      const bytes = await readBytes(path);
      if (bytes.byteLength <= 0) {
        errors.push(`'${name}' is empty or could not be read.`);
        continue;
      }
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        errors.push(formatTooLargeFileError({ name, size: bytes.byteLength }));
        continue;
      }
      const copy = bytes.slice();
      files.push({
        name,
        type: mimeType,
        size: copy.byteLength,
        arrayBuffer: async () => copy.buffer,
      });
    } catch {
      errors.push(`Could not read '${name}'.`);
    }
  }

  return { files, errors };
}

export function validatePickedFile(
  file: WebFileLike,
  kind: AttachmentKind,
  reservedCount: number,
): { error: string } | null {
  const name = sanitizeAttachmentName(file.name);
  if (reservedCount >= MAX_COMPOSER_ATTACHMENTS) {
    return { error: `You can attach up to ${MAX_COMPOSER_ATTACHMENTS} files per message.` };
  }
  if (kind === "unsupported-image") {
    return {
      error: `'${name}' is not a supported image type. Attach GIF, JPEG, PNG, or WebP images.`,
    };
  }
  if (typeof file.size === "number" && Number.isFinite(file.size)) {
    if (file.size <= 0) {
      return {
        error:
          kind === "image"
            ? `'${name}' could not be read as an image.`
            : `'${name}' is empty or could not be read.`,
      };
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return {
        error: formatTooLargeFileError(file),
      };
    }
  }
  return null;
}

export function formatAttachmentRejectionSummary(errors: readonly string[]): string | null {
  if (errors.length === 0) return null;
  if (errors.length === 1) return errors[0]!;
  return `${errors[0]!} (${errors.length - 1} more file${errors.length - 1 === 1 ? "" : "s"} skipped)`;
}

export function describeUploadFailure(error: unknown, name: string): string {
  const raw = describeError(error).trim();
  const safeName = sanitizeAttachmentName(name);
  const httpStatus =
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
      ? (error as { status: number }).status
      : null;
  if (
    httpStatus === 413 ||
    raw.includes("413") ||
    /body length limit|payload too large|length limit exceeded/i.test(raw)
  ) {
    return `'${safeName}' exceeds the server upload limit (${formatBytes(MAX_ATTACHMENT_BYTES)}).`;
  }
  if (raw === "") return `Failed to upload '${safeName}'.`;
  return `Failed to upload '${safeName}': ${raw}`;
}

export function isImageAttachment(attachment: ChatAttachment): boolean {
  if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") return false;
  return isSupportedRasterImageMimeType(attachment.mimeType);
}

export function isDocumentAttachment(attachment: ChatAttachment): boolean {
  if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") return false;
  return !isSupportedRasterImageMimeType(attachment.mimeType);
}

export function attachmentNeedsUploadVerification(
  attachment: ChatAttachment,
  status: AttachmentUploadStatus | undefined,
): boolean {
  if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") return false;
  if (isSupportedRasterImageMimeType(attachment.mimeType)) return false;
  if (status?.status === "ready" && status.source === "uploaded") return false;
  if (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "") return true;
  if (status !== undefined) return status.status !== "ready";
  return false;
}

export function attachmentSendBlockReason(
  attachments: readonly ChatAttachment[],
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
): string | null {
  const uploading: ChatAttachment[] = [];
  const failed: Array<{ attachment: ChatAttachment; reason: string; isImage: boolean }> = [];
  const inlineDocs: ChatAttachment[] = [];

  for (const attachment of attachments) {
    const status = statuses[attachment.id];
    if (status?.status === "uploading") {
      uploading.push(attachment);
      continue;
    }
    if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") {
      continue;
    }
    if (status?.status === "failed") {
      failed.push({
        attachment,
        reason: status.reason,
        isImage: isSupportedRasterImageMimeType(attachment.mimeType),
      });
      continue;
    }
    if (isSupportedRasterImageMimeType(attachment.mimeType)) {
      continue;
    }
    if (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "") {
      inlineDocs.push(attachment);
      continue;
    }
    if (status !== undefined && status.status !== "ready") {
      failed.push({
        attachment,
        reason: `Upload did not complete for '${sanitizeAttachmentName(attachment.name)}'.`,
        isImage: false,
      });
    }
  }

  if (uploading.length > 0) {
    return uploading.length === 1
      ? `Waiting for '${sanitizeAttachmentName(uploading[0]!.name)}' to finish uploading before sending.`
      : `Waiting for ${uploading.length} attachments to finish uploading before sending.`;
  }
  if (failed.length > 0) {
    if (failed.length === 1) {
      return `${failed[0]!.reason} Retry or remove it before sending.`;
    }
    const allImages = failed.every((entry) => entry.isImage);
    const allDocs = failed.every((entry) => !entry.isImage);
    const noun = allImages ? "images" : allDocs ? "documents" : "attachments";
    return `Upload failed for ${failed.length} ${noun}. Retry or remove them before sending.`;
  }
  if (inlineDocs.length > 0) {
    return `'${sanitizeAttachmentName(inlineDocs[0]!.name)}' must finish uploading before sending.`;
  }
  return null;
}

export function failedUploadBanner(
  attachments: readonly ChatAttachment[],
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
): string | null {
  const failed: Array<{ name: string; reason: string; isImage: boolean }> = [];
  for (const attachment of attachments) {
    if (attachment.filePath !== undefined && attachment.filePath.trim() !== "") continue;
    const status = statuses[attachment.id];
    if (status?.status === "failed") {
      failed.push({
        name: sanitizeAttachmentName(attachment.name),
        reason: status.reason,
        isImage: isSupportedRasterImageMimeType(attachment.mimeType),
      });
    }
  }
  if (failed.length === 0) return null;
  if (failed.length === 1) {
    return `${failed[0]!.reason} Retry or remove it before sending.`;
  }
  const allImages = failed.every((entry) => entry.isImage);
  const allDocs = failed.every((entry) => !entry.isImage);
  const label = allImages
    ? "image uploads"
    : allDocs
      ? "document uploads"
      : "attachment uploads";
  return `${failed.length} ${label} failed (${failed[0]!.name}, …). Retry or remove them before sending.`;
}

export function failedDocumentUploadBanner(
  attachments: readonly ChatAttachment[],
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
): string | null {
  const failed: Array<{ name: string; reason: string }> = [];
  for (const attachment of attachments) {
    if (!isDocumentAttachment(attachment)) continue;
    const status = statuses[attachment.id];
    if (status?.status === "failed") {
      failed.push({ name: sanitizeAttachmentName(attachment.name), reason: status.reason });
    }
  }
  if (failed.length === 0) return null;
  if (failed.length === 1) {
    return `${failed[0]!.reason} Retry or remove it before sending.`;
  }
  return `${failed.length} document uploads failed (${failed[0]!.name}, …). Retry or remove them before sending.`;
}

export function stripInlineBinary(attachment: ChatAttachment): ChatAttachment {
  if (attachment.dataBase64 === undefined) return attachment;
  const { dataBase64: _, ...rest } = attachment;
  return rest;
}

export function attachmentStatusLabel(
  status: AttachmentUploadStatus | undefined,
  sizeBytes: number | undefined,
): string | null {
  if (status?.status === "uploading") return "Uploading…";
  if (status?.status === "failed") return "Upload failed";
  if (sizeBytes !== undefined) return formatBytes(sizeBytes);
  return null;
}
