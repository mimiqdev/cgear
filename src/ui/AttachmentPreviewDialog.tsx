// Unified multi-format attachment and inline media preview dialog.
// Expanded dialog sizing reference: /tmp/t3code @ ac5b1a90 apps/web/src/components/chat/ExpandedImageDialog.tsx
// Upstream reference: /tmp/t3code @ 739704f1
// - apps/web/src/components/media/AttachmentImage.tsx
// - apps/web/src/components/media/MediaVideoPlayer.tsx
// - apps/web/src/components/media/MediaActions.tsx
// - apps/web/src/components/files/AttachmentFilePreview.tsx
// - apps/web/src/components/files/AudioPreview.tsx

import type { ScrollRef, Size } from "nsh";
import {
  Clipboard,
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  linkedSignal,
  PanResponder,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  WebView,
  windowSize,
} from "nsh";
import {
  DataTable,
  Dialog,
  type DataTableClasses,
  type DataTableColumn,
  type DataTableSort,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  ButtonGroup,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import type { ChatAttachment, EnvironmentId, FileContent, ThreadId } from "../contracts";
import {
  bytesToBase64,
  classifyMediaKind,
  inferAttachmentMimeFromId,
  inferMimeTypeFromPath,
  mediaKindIconName,
  resolveAttachmentImageUrl,
  resolveAttachmentUrl,
  resolveAttachmentUrlState,
  resolveWorkspaceRawFileUrl,
  resolveWorkspaceRawFileUrlState,
  type AttachmentMediaRegistry,
  type MediaKind,
  type MediaUrlState,
} from "./attachmentMedia";
import { extensionOf, normalizeMimeType } from "./composerAttachments";
import {
  PREVIEW_RESIZE_MIN_WIDTH,
  previewDialogSize,
  resizePreviewDialog,
} from "./attachmentPreviewSize";
import { openExternalUrl } from "./externalUrl";
import { UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";
import { formatBytes } from "./logic";
import { parseAttachmentApiPath, type MarkdownPreviewImage } from "./markdownExtensionsLogic";

export const IMAGE_PREVIEW_MIN_ZOOM = 1;
export const IMAGE_PREVIEW_MAX_ZOOM = 8;
export const IMAGE_PREVIEW_ZOOM_STEP = 1.5;

export interface ImagePreviewItem {
  id: string;
  src: string | null;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
}

export function clampPreviewZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return IMAGE_PREVIEW_MIN_ZOOM;
  return Math.min(IMAGE_PREVIEW_MAX_ZOOM, Math.max(IMAGE_PREVIEW_MIN_ZOOM, zoom));
}

export function stepPreviewZoom(zoom: number, direction: "in" | "out" | "reset"): number {
  if (direction === "reset") return IMAGE_PREVIEW_MIN_ZOOM;
  const current = clampPreviewZoom(zoom);
  const next =
    direction === "in"
      ? current * IMAGE_PREVIEW_ZOOM_STEP
      : current / IMAGE_PREVIEW_ZOOM_STEP;
  return clampPreviewZoom(Math.round(next * 100) / 100);
}

export function formatPreviewZoomPercent(zoom: number): string {
  return `${Math.round(clampPreviewZoom(zoom) * 100)}%`;
}

export function navigatePreviewIndex(current: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return 0;
  return (((current + delta) % total) + total) % total;
}

export function computeFittedImageSize(
  natural: { width: number; height: number } | null,
  viewport: { width: number; height: number },
  mimeType?: string,
): { width: number; height: number } {
  const { width: maxWidth, height: maxHeight } = viewport;
  if (
    natural === null ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return { width: maxWidth, height: maxHeight };
  }
  const allowUpscale = mimeType?.toLowerCase().split(";", 1)[0]?.trim() === "image/svg+xml";
  const scale = Math.min(
    allowUpscale ? Number.POSITIVE_INFINITY : 1,
    maxWidth / natural.width,
    maxHeight / natural.height,
  );
  return {
    width: Math.max(1, Math.round(natural.width * scale)),
    height: Math.max(1, Math.round(natural.height * scale)),
  };
}

const MAX_TEXT_PREVIEW_CHARS = 512 * 1024;
const MAX_TABLE_PREVIEW_ROWS = 200;

export interface MediaPreviewItem {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  src?: string | null;
  downloadUrl?: string | null;
  dataBase64?: string | null;
  filePath?: string | null;
  environmentId?: EnvironmentId | null;
  attachmentId?: string | null;
  threadId?: ThreadId | null;
}

export interface AttachmentPreviewDialogProps {
  open: boolean;
  items: readonly MediaPreviewItem[];
  initialIndex?: number;
  registry?: AttachmentMediaRegistry;
  onReadFile?: (path: string) => Promise<FileContent>;
  onOpenFile?: (path: string) => void;
  onClose: () => void;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function mediaKindLabel(kind: MediaKind): string {
  switch (kind) {
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "pdf":
      return "PDF";
    case "markdown":
      return "Markdown";
    case "code":
      return "Code";
    case "table":
      return "Table";
    case "text":
      return "Text";
    case "binary":
      return "File";
  }
}

export function buildAudioPlayerHtml(src: string, title: string, mimeType?: string): string {
  const safeSrc = escapeHtml(src);
  const safeTitle = escapeHtml(title);
  const safeType = mimeType ? ` type="${escapeHtml(mimeType.split(";", 1)[0]!.trim())}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: #111113; color: #e4e4e7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    display: flex; align-items: center; justify-content: center;
  }
  .card {
    width: min(560px, calc(100% - 32px));
    padding: 24px;
    border-radius: 12px;
    border: 1px solid rgba(255,255,255,0.12);
    background: #18181b;
    display: flex; flex-direction: column; gap: 14px;
    box-sizing: border-box;
  }
  .title {
    font-size: 13px; font-weight: 500;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  audio { width: 100%; }
</style>
</head>
<body>
  <div class="card">
    <div class="title">${safeTitle}</div>
    <audio controls preload="metadata" src="${safeSrc}" aria-label="${safeTitle}">
      <source src="${safeSrc}"${safeType} />
    </audio>
  </div>
</body>
</html>`;
}

export function buildVideoPlayerHtml(src: string, title: string, mimeType?: string): string {
  const safeSrc = escapeHtml(src);
  const safeTitle = escapeHtml(title);
  const safeType = mimeType ? ` type="${escapeHtml(mimeType.split(";", 1)[0]!.trim())}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: #000000;
    display: flex; align-items: center; justify-content: center;
    overflow: hidden;
  }
  video {
    max-width: 100%; max-height: 100%;
    width: 100%; height: 100%;
    object-fit: contain;
    background: #000000;
  }
</style>
</head>
<body>
  <video controls playsinline preload="metadata" src="${safeSrc}" aria-label="${safeTitle}">
    <source src="${safeSrc}"${safeType} />
  </video>
</body>
</html>`;
}

export function buildHtmlDataUri(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function decodeBase64ToUtf8(rawBase64: string): string {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (cleaned === "") return "";
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function decodeBytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export interface ParsedDelimitedTable {
  readonly headers: string[];
  readonly rows: string[][];
  readonly truncated: boolean;
}

export interface DelimitedDataTableModel {
  readonly columns: DataTableColumn[];
  readonly data: Record<string, string>[];
}

export const DELIMITED_TABLE_CLASSES: DataTableClasses = {
  root: "border-0 bg-background",
  header: "border-b border-border/70 bg-muted/60",
  headerCell: "border-r border-border/40 px-2.5 font-mono text-xs font-semibold text-foreground",
  headerCellSorted: "bg-accent/50",
  headerCellSelected: "bg-accent/40",
  row: "border-b border-border/40",
  rowOdd: "bg-muted/20",
  rowHover: "bg-muted/40",
  rowSelected: "bg-primary/10",
  cell: "border-r border-border/30 px-2.5 font-mono text-xs text-foreground",
  cellSelected: "bg-primary/15",
  rowHeader:
    "border-r border-border/40 bg-muted/30 font-mono text-[11px] tabular-nums text-muted-foreground/80",
  rowHeaderHighlighted: "bg-accent/60 text-foreground",
  rowHeaderCorner: "border-r border-border/40 bg-muted/60",
};

function compareDelimitedCells(a: string, b: string): number {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return 0;
  if (ta === "") return 1;
  if (tb === "") return -1;
  const na = Number(ta);
  const nb = Number(tb);
  if (Number.isFinite(na) && Number.isFinite(nb)) {
    return na - nb;
  }
  return ta.localeCompare(tb, undefined, { numeric: true, sensitivity: "base" });
}

export function buildDelimitedDataTable(
  table: ParsedDelimitedTable,
  sort: DataTableSort | null = null,
): DelimitedDataTableModel {
  let colCount = table.headers.length;
  for (const row of table.rows) {
    if (row.length > colCount) colCount = row.length;
  }
  if (colCount === 0) {
    return { columns: [], data: [] };
  }

  const columns: DataTableColumn[] = [];
  for (let i = 0; i < colCount; i += 1) {
    const header = i < table.headers.length ? table.headers[i]! : `Column ${i + 1}`;
    columns.push({
      key: `c${i}`,
      title: header === "" ? `Column ${i + 1}` : header,
      width: 140,
      minWidth: 64,
      maxWidth: 640,
      sortable: true,
      resizable: true,
    });
  }

  const data: Record<string, string>[] = table.rows.map((row) => {
    const record: Record<string, string> = {};
    for (let i = 0; i < colCount; i += 1) {
      record[`c${i}`] = row[i] ?? "";
    }
    return record;
  });

  if (sort !== null && columns.some((col) => col.key === sort.key)) {
    const key = sort.key;
    const factor = sort.direction === "descending" ? -1 : 1;
    data.sort((a, b) => compareDelimitedCells(a[key] ?? "", b[key] ?? "") * factor);
  }

  return { columns, data };
}

export function parseDelimitedRows(
  text: string,
  delimiter: "," | "\t",
  maxRows = MAX_TABLE_PREVIEW_ROWS,
): ParsedDelimitedTable {
  const parsed: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let truncated = false;

  const pushRow = () => {
    if (row.length === 1 && row[0] === "" && field === "") {
      row = [];
      return;
    }
    row.push(field);
    field = "";
    parsed.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      pushRow();
      if (parsed.length > maxRows) {
        truncated = true;
        break;
      }
    } else if (ch === "\n") {
      pushRow();
      if (parsed.length > maxRows) {
        truncated = true;
        break;
      }
    } else {
      field += ch;
    }
  }

  if (!truncated && (field !== "" || row.length > 0)) {
    row.push(field);
    parsed.push(row);
    if (parsed.length > maxRows + 1) {
      parsed.pop();
      truncated = true;
    }
  }

  const headers = parsed[0] ?? [];
  const rows = parsed.slice(1, maxRows + 1);
  if (parsed.length > maxRows + 1) truncated = true;
  return { headers, rows, truncated };
}

export function buildMediaPreviewItemFromMarkdownImage(image: MarkdownPreviewImage): MediaPreviewItem {
  const { url, alt, path, attachmentId } = image;
  const mime = url.startsWith("data:")
    ? normalizeMimeType(url.slice(5))
    : attachmentId !== undefined
      ? inferAttachmentMimeFromId(attachmentId)
      : inferMimeTypeFromPath((path ?? url).split(/[?#]/, 1)[0]!);
  return {
    id: `md-img:${attachmentId ?? path ?? url}`,
    name: alt || path || attachmentId || "Image",
    mimeType: mime?.startsWith("image/") ? mime : "image/png",
    src: url,
    downloadUrl: url,
    ...(path !== undefined ? { filePath: path } : {}),
    ...(attachmentId !== undefined ? { attachmentId } : {}),
  };
}

export function buildMediaPreviewItemFromAttachment(
  attachment: ChatAttachment,
  options: {
    registry?: AttachmentMediaRegistry;
    environmentId?: EnvironmentId | null;
    threadId?: ThreadId | null;
  },
): MediaPreviewItem {
  const kind = classifyMediaKind(attachment.mimeType, attachment.name);
  const envId = options.environmentId ?? null;
  const hasInline =
    attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "";
  const isWorkspaceFile =
    attachment.filePath !== undefined && attachment.filePath.trim() !== "";

  let src: string | null = null;
  let downloadUrl: string | null = null;

  if (hasInline) {
    const mime = attachment.mimeType.trim() || "application/octet-stream";
    src = `data:${mime};base64,${attachment.dataBase64!.trim()}`;
    downloadUrl = src;
  } else if (isWorkspaceFile && options.registry && envId && options.threadId) {
    src = resolveWorkspaceRawFileUrl(
      options.registry,
      envId,
      options.threadId,
      attachment.filePath!,
    );
    downloadUrl = src;
  } else if (options.registry && envId && attachment.id.trim() !== "") {
    if (kind === "image") {
      src = resolveAttachmentImageUrl(
        options.registry,
        envId,
        attachment.id,
        attachment.mimeType,
      );
    } else {
      src = resolveAttachmentUrl(options.registry, envId, attachment.id, attachment.mimeType);
    }
    downloadUrl = resolveAttachmentUrl(
      options.registry,
      envId,
      attachment.id,
      attachment.mimeType,
    );
  }

  return {
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    ...(attachment.sizeBytes !== undefined ? { sizeBytes: attachment.sizeBytes } : {}),
    src,
    downloadUrl,
    ...(hasInline ? { dataBase64: attachment.dataBase64 } : {}),
    ...(isWorkspaceFile ? { filePath: attachment.filePath } : {}),
    ...(envId !== null ? { environmentId: envId } : {}),
    ...(!isWorkspaceFile && !hasInline ? { attachmentId: attachment.id } : {}),
    ...(options.threadId ? { threadId: options.threadId } : {}),
  };
}

export function triggerBrowserDownload(url: string, fileName: string): boolean {
  const g = globalThis as {
    document?: {
      createElement?: (tag: string) => {
        href: string;
        download: string;
        target: string;
        rel: string;
        click: () => void;
      };
      body?: { appendChild?: (el: unknown) => void; removeChild?: (el: unknown) => void } | null;
    };
  };
  const doc = g.document;
  if (typeof doc?.createElement !== "function") return false;
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  doc.body?.appendChild?.(anchor);
  anchor.click();
  doc.body?.removeChild?.(anchor);
  return true;
}

export function isHtmlPreviewItem(item: Pick<MediaPreviewItem, "mimeType" | "name">): boolean {
  const mime = normalizeMimeType(item.mimeType);
  if (mime === "text/html" || mime === "application/xhtml+xml") return true;
  const ext = extensionOf(item.name);
  return ext === "html" || ext === "htm" || ext === "xhtml";
}

/**
 * Only embed HTTP(S) `/api/attachments/<id>` URLs in `<WebView>` for HTML preview,
 * where the server enforces `Content-Security-Policy: sandbox`.
 */
export function canEmbedSandboxedHtmlPreview(src: string | null | undefined): boolean {
  if (!src) return false;
  const trimmed = src.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parseAttachmentApiPath(parsed.pathname) !== null;
  } catch {
    return false;
  }
}

/**
 * Prepends a strict self-contained CSP `<meta>` policy (right after any doctype so
 * standards mode is preserved) for sandboxed `<WebView html={...}>` previews.
 * Combined with NSH's opaque `sandbox` iframe (no `allow-same-origin`), inline
 * HTML/CSS/SVG/JS prototypes run interactively without accessing parent origin or network.
 */
export function wrapSandboxedHtmlPreview(html: string): string {
  const cspMeta =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';">`;
  const doctypeMatch = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctypeMatch !== null) {
    const end = doctypeMatch[0].length;
    return `${html.slice(0, end)}${cspMeta}${html.slice(end)}`;
  }
  return `${cspMeta}${html}`;
}

export function AttachmentPreviewDialog(props: AttachmentPreviewDialogProps) {
  const activeIndex = signal(0);
  const zoom = signal(IMAGE_PREVIEW_MIN_ZOOM);
  const failedSrc = signal<string | null>(null);
  const naturalSize = signal<{ width: number; height: number } | null>(null);
  // Size belongs to the open dialog, even when navigating between attachments.
  const sizing = linkedSignal<{ custom: Size | null; maximized: boolean }>(() => {
    void props.open;
    return { custom: null, maximized: false };
  });
  const dialogSize = computed(() =>
    previewDialogSize(windowSize(), sizing().custom, sizing().maximized),
  );
  const compactHeader = () => dialogSize().width < 520;
  const viewportSize = signal<Size>({ width: 1, height: 1 }, {
    equals: (a, b) => a.width === b.width && a.height === b.height,
  });
  const toggleMaximize = () =>
    sizing.update(({ custom, maximized }) => ({ custom, maximized: !maximized }));
  const maximizeLabel = () => (sizing().maximized ? "Restore preview" : "Maximize preview");
  let dragStart: Size;
  const resizeGrip = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      dragStart = dialogSize();
    },
    onPanResponderMove: (_, { dx, dy }) => {
      sizing.set({ custom: resizePreviewDialog(windowSize(), dragStart, dx, dy), maximized: false });
    },
    onPanResponderTerminationRequest: () => false,
  });
  const copyState = signal<"idle" | "copied" | "failed">("idle");
  const textState = signal<{
    key: string;
    loading: boolean;
    text: string;
    truncated: boolean;
    error: string | null;
  } | null>(null);
  const tableMode = signal<"table" | "raw">("table");
  const htmlMode = signal<"preview" | "raw">("preview");
  const tableSort = signal<DataTableSort | null>(null);

  let scrollRef: ScrollRef | undefined;
  let wasOpen = false;
  let closing = false;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let loadSeq = 0;

  const clearCopyTimer = () => {
    if (copyTimer !== undefined) {
      clearTimeout(copyTimer);
      copyTimer = undefined;
    }
  };

  cleanup(clearCopyTimer);

  const resetViewState = () => {
    zoom.set(IMAGE_PREVIEW_MIN_ZOOM);
    failedSrc.set(null);
    naturalSize.set(null);
    copyState.set("idle");
    tableMode.set("table");
    htmlMode.set("preview");
    tableSort.set(null);
    clearCopyTimer();
    scrollRef?.zoomTo({ scale: IMAGE_PREVIEW_MIN_ZOOM, animated: false });
    scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
  };

  effect(() => {
    const isOpen = props.open;
    const count = props.items.length;
    const initial = props.initialIndex ?? 0;
    if (isOpen && !wasOpen) {
      closing = false;
      activeIndex.set(count > 0 ? Math.max(0, Math.min(count - 1, initial)) : 0);
      resetViewState();
    } else if (isOpen && count > 0) {
      const current = untracked(() => activeIndex());
      if (current >= count) {
        activeIndex.set(count - 1);
        resetViewState();
      }
    } else if (!isOpen && wasOpen) {
      clearCopyTimer();
    }
    wasOpen = isOpen;
  });

  const currentItem = computed<MediaPreviewItem | null>(() => {
    const list = props.items;
    if (list.length === 0) return null;
    const idx = Math.max(0, Math.min(list.length - 1, activeIndex()));
    return list[idx] ?? null;
  });

  const currentDisplayIndex = computed(() => {
    const list = props.items;
    if (list.length === 0) return 0;
    return Math.max(0, Math.min(list.length - 1, activeIndex()));
  });

  const currentKind = computed<MediaKind>(() => {
    const item = currentItem();
    if (item === null) return "binary";
    return classifyMediaKind(item.mimeType, item.name);
  });

  const effectiveMediaState = computed<MediaUrlState>(() => {
    const item = currentItem();
    if (item === null) return { status: "unavailable", url: null };
    if (item.src !== undefined && item.src !== null && item.src !== "") {
      return { status: "ready", url: item.src };
    }
    if (item.dataBase64 !== undefined && item.dataBase64 !== null && item.dataBase64.trim() !== "") {
      const mime = item.mimeType?.trim() || "application/octet-stream";
      return { status: "ready", url: `data:${mime};base64,${item.dataBase64.trim()}` };
    }
    if (props.registry && item.environmentId) {
      if (item.filePath && item.threadId) {
        return resolveWorkspaceRawFileUrlState(
          props.registry,
          item.environmentId,
          item.threadId,
          item.filePath,
        );
      }
      if (item.attachmentId) {
        return resolveAttachmentUrlState(
          props.registry,
          item.environmentId,
          item.attachmentId,
          item.mimeType,
        );
      }
    }
    return { status: "unavailable", url: null };
  });

  const effectiveMediaSrc = computed<string | null>(() => effectiveMediaState().url);
  const effectiveMediaLoading = computed<boolean>(
    () => effectiveMediaState().status === "loading",
  );
  const canPreviewHtml = computed<boolean>(() => {
    const item = currentItem();
    return item !== null && isHtmlPreviewItem(item);
  });
  const canOpenDirectHtmlTab = computed<boolean>(() => {
    const item = currentItem();
    return (
      item !== null &&
      isHtmlPreviewItem(item) &&
      canEmbedSandboxedHtmlPreview(effectiveMediaSrc())
    );
  });

  // Load text content for code/markdown/text/table items, and fallback bytes for pinned media.
  effect(() => {
    if (!props.open) return;
    const item = currentItem();
    if (item === null) return;
    const kind = currentKind();
    const key = `${item.id}:${item.name}:${item.src ?? ""}:${item.filePath ?? ""}`;
    const currentSeq = ++loadSeq;

    if (kind === "markdown" || kind === "code" || kind === "table" || kind === "text") {
      if (item.dataBase64 !== undefined && item.dataBase64 !== null && item.dataBase64.trim() !== "") {
        try {
          const decoded = decodeBase64ToUtf8(item.dataBase64);
          const truncated = decoded.length > MAX_TEXT_PREVIEW_CHARS;
          textState.set({
            key,
            loading: false,
            text: truncated ? decoded.slice(0, MAX_TEXT_PREVIEW_CHARS) : decoded,
            truncated,
            error: null,
          });
        } catch {
          textState.set({
            key,
            loading: false,
            text: "",
            truncated: false,
            error: "Could not decode attachment text.",
          });
        }
        return;
      }

      textState.set({ key, loading: true, text: "", truncated: false, error: null });

      void (async () => {
        try {
          let rawText: string;
          if (item.filePath && props.onReadFile) {
            const file = await props.onReadFile(item.filePath);
            rawText = file.content;
          } else if (
            item.attachmentId &&
            item.environmentId &&
            props.registry
          ) {
            const res = await props.registry.fetchAttachmentBytes(
              item.environmentId,
              item.attachmentId,
            );
            rawText = decodeBytesToUtf8(res.bytes);
          } else if (item.src) {
            const res = await fetch(item.src);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            rawText = await res.text();
          } else {
            throw new Error("File content unavailable.");
          }
          if (loadSeq !== currentSeq) return;
          const truncated = rawText.length > MAX_TEXT_PREVIEW_CHARS;
          textState.set({
            key,
            loading: false,
            text: truncated ? rawText.slice(0, MAX_TEXT_PREVIEW_CHARS) : rawText,
            truncated,
            error: null,
          });
        } catch (err) {
          if (loadSeq !== currentSeq) return;
          textState.set({
            key,
            loading: false,
            text: "",
            truncated: false,
            error: err instanceof Error ? err.message : "Could not load file contents.",
          });
        }
      })();
      return;
    }
  });

  const activeTextState = computed(() => {
    const item = currentItem();
    const state = textState();
    if (item === null || state === null) return null;
    const key = `${item.id}:${item.name}:${item.src ?? ""}:${item.filePath ?? ""}`;
    return state.key === key ? state : null;
  });

  const delimitedTable = computed(() => {
    const kind = currentKind();
    const item = currentItem();
    const text = activeTextState();
    if (kind !== "table" || item === null || text === null || text.loading || text.error !== null) {
      return null;
    }
    const isTsv =
      item.name.toLowerCase().endsWith(".tsv") ||
      (item.mimeType ?? "").toLowerCase().includes("tab-separated-values");
    return parseDelimitedRows(text.text, isTsv ? "\t" : ",");
  });

  const delimitedDataTable = computed(() => {
    const table = delimitedTable();
    if (table === null) return null;
    return buildDelimitedDataTable(table, tableSort());
  });

  const imageUnavailable = computed(() => {
    const src = effectiveMediaSrc();
    return src === null || failedSrc() === src;
  });

  const fittedSize = computed(() =>
    computeFittedImageSize(naturalSize(), viewportSize(), currentItem()?.mimeType),
  );

  const zoomPercentLabel = computed(() => formatPreviewZoomPercent(zoom()));

  const metaLine = computed(() => {
    const item = currentItem();
    if (item === null) return "";
    const parts: string[] = [mediaKindLabel(currentKind())];
    if (item.mimeType) parts.push(item.mimeType);
    if (item.sizeBytes !== undefined) parts.push(formatBytes(item.sizeBytes));
    return parts.join(" · ");
  });

  const downloadUrl = computed<string | null>(() => {
    const item = currentItem();
    if (item === null) return null;
    return item.downloadUrl ?? effectiveMediaSrc() ?? null;
  });

  const requestClose = () => {
    if (!props.open || closing) return;
    closing = true;
    clearCopyTimer();
    props.onClose();
  };

  const applyZoom = (direction: "in" | "out" | "reset") => {
    if (currentKind() !== "image" || imageUnavailable()) return;
    const next = stepPreviewZoom(zoom(), direction);
    zoom.set(next);
    scrollRef?.zoomTo({ scale: next, animated: false });
    if (next === IMAGE_PREVIEW_MIN_ZOOM) {
      scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
    }
  };

  const navigate = (delta: -1 | 1) => {
    const total = props.items.length;
    if (total <= 1) return;
    activeIndex.set(navigatePreviewIndex(currentDisplayIndex(), total, delta));
    resetViewState();
  };

  const copyContent = async () => {
    const item = currentItem();
    if (item === null) return;
    const kind = currentKind();
    clearCopyTimer();
    try {
      if (kind === "image") {
        const src = effectiveMediaSrc();
        if (src === null || failedSrc() === src) return;
        await Clipboard.writeImage(src);
        toast.success("Image copied");
      } else {
        const state = activeTextState();
        if (state === null || state.loading || state.error !== null) return;
        await Clipboard.writeText(state.text);
        toast.success("Copied to clipboard");
      }
      copyState.set("copied");
    } catch {
      copyState.set("failed");
      toast.error(kind === "image" ? "Could not copy image" : "Could not copy text");
    }
    copyTimer = setTimeout(() => {
      copyState.set("idle");
      copyTimer = undefined;
    }, 2000);
  };

  const handleDownloadOrOpen = async () => {
    const item = currentItem();
    if (item === null) return;
    let url = downloadUrl();
    if (!url && item.attachmentId && item.environmentId && props.registry) {
      try {
        const res = await props.registry.fetchAttachmentBytes(
          item.environmentId,
          item.attachmentId,
        );
        const mime =
          res.contentType.split(";", 1)[0]?.trim() ||
          item.mimeType ||
          "application/octet-stream";
        url = `data:${mime};base64,${bytesToBase64(res.bytes)}`;
      } catch {
        toast.error("Could not load file for download.");
        return;
      }
    } else if (
      !url &&
      item.filePath &&
      item.environmentId &&
      item.threadId &&
      props.registry?.fetchWorkspaceRawFileBytes
    ) {
      try {
        const res = await props.registry.fetchWorkspaceRawFileBytes(
          item.environmentId,
          item.threadId,
          item.filePath,
        );
        const mime =
          res.contentType.split(";", 1)[0]?.trim() ||
          item.mimeType ||
          "application/octet-stream";
        url = `data:${mime};base64,${bytesToBase64(res.bytes)}`;
      } catch {
        toast.error("Could not load file for download.");
        return;
      }
    }
    if (!url) {
      if (item.filePath && props.onOpenFile) {
        props.onOpenFile(item.filePath);
        requestClose();
        return;
      }
      toast.error("File URL is unavailable.");
      return;
    }
    if (!triggerBrowserDownload(url, item.name)) {
      toast.info("Open this file in the web client to download.");
    }
  };

  effect(() => {
    if (!props.open) return;
    cleanup(keymap.bind("f", toggleMaximize, { when: "notEditing" }));
    cleanup(
      keymap.bind(
        {
          escape: () => requestClose(),
          plus: () => applyZoom("in"),
          "shift+plus": () => applyZoom("in"),
          minus: () => applyZoom("out"),
          "0": () => applyZoom("reset"),
          left: () => navigate(-1),
          right: () => navigate(1),
        },
        { when: "always", overFocused: true, repeat: false },
      ),
    );
  });

  const canCopy = computed(() => {
    const kind = currentKind();
    if (kind === "image") return !imageUnavailable();
    if (kind === "markdown" || kind === "code" || kind === "table" || kind === "text") {
      const state = activeTextState();
      return state !== null && !state.loading && state.error === null;
    }
    return false;
  });

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      closeOnEscape
      closeOnBackdropPress
      autoFocus
      accessibilityLabel="Attachment preview"
      onCancel={requestClose}
      onOpenChange={({ open }) => {
        if (!open) requestClose();
      }}
      backdropClass="bg-black/70"
      backdropTestID="attachment-preview-backdrop"
      testID="attachment-preview-dialog"
      style={{ width: dialogSize().width, height: dialogSize().height }}
      class="m-auto overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
    >
      <If when={currentItem()}>
        {(item) => (
          <View class="relative flex-1 min-h-0 flex-col">
            <View
              class="relative shrink-0 flex-row flex-wrap items-center gap-2 py-3"
              classList={{ "px-2": compactHeader(), "px-4": !compactHeader() }}
            >
              <UiIcon
                name={mediaKindIconName(currentKind())}
                class="size-4 shrink-0 tint-muted-foreground"
              />
              <View class="min-w-0 flex-1 gap-0.5" classList={{ "pr-16": compactHeader() }}>
                <View class="min-w-0 flex-row items-center gap-2">
                  <Text
                    testID="attachment-preview-title"
                    class="min-w-0 shrink truncate text-sm font-semibold text-foreground"
                  >
                    {props.items.length > 1
                      ? `${item().name} (${currentDisplayIndex() + 1}/${props.items.length})`
                      : item().name}
                  </Text>
                  <If when={props.items.length > 1}>
                    <Badge
                      variant="secondary"
                      label={`${currentDisplayIndex() + 1} / ${props.items.length}`}
                      class="shrink-0 font-mono text-[10px] tabular-nums"
                    />
                  </If>
                </View>
                <Text class="truncate font-mono text-xs text-muted-foreground">
                  {metaLine()}
                </Text>
              </View>

              <View
                class="shrink-0 flex-row flex-wrap items-center"
                classList={{
                  "w-full justify-center gap-0.5": compactHeader(),
                  "gap-1": !compactHeader(),
                }}
              >
                <If when={props.items.length > 1}>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="chevronLeft"
                        size="sm"
                        accessibilityLabel="Previous attachment"
                        testID="attachment-preview-prev"
                        onPress={() => navigate(-1)}
                      />
                    }
                  >
                    <TooltipContent text="Previous (←)" />
                  </Tooltip>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="chevronRight"
                        size="sm"
                        accessibilityLabel="Next attachment"
                        testID="attachment-preview-next"
                        onPress={() => navigate(1)}
                      />
                    }
                  >
                    <TooltipContent text="Next (→)" />
                  </Tooltip>
                  <Separator orientation="vertical" class="mx-0.5 h-4" />
                </If>

                <If when={currentKind() === "image"}>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="minus"
                        size="sm"
                        accessibilityLabel="Zoom out"
                        disabled={imageUnavailable() || zoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                        testID="attachment-preview-zoom-out"
                        onPress={() => applyZoom("out")}
                      />
                    }
                  >
                    <TooltipContent text="Zoom out (-)" />
                  </Tooltip>
                  <Badge
                    variant="secondary"
                    label={zoomPercentLabel()}
                    testID="attachment-preview-zoom-level"
                    class="min-w-12 justify-center px-2 py-0.5 font-mono text-[11px] tabular-nums"
                  />
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="plus"
                        size="sm"
                        accessibilityLabel="Zoom in"
                        disabled={imageUnavailable() || zoom() >= IMAGE_PREVIEW_MAX_ZOOM}
                        testID="attachment-preview-zoom-in"
                        onPress={() => applyZoom("in")}
                      />
                    }
                  >
                    <TooltipContent text="Zoom in (+)" />
                  </Tooltip>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="rotateCcw"
                        size="sm"
                        accessibilityLabel="Reset zoom"
                        disabled={imageUnavailable() || zoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                        testID="attachment-preview-zoom-reset"
                        onPress={() => applyZoom("reset")}
                      />
                    }
                  >
                    <TooltipContent text="Reset zoom (0)" />
                  </Tooltip>
                  <Separator orientation="vertical" class="mx-0.5 h-4" />
                </If>

                <If when={canPreviewHtml()}>
                  <ButtonGroup accessibilityLabel="HTML view mode">
                    <UiButton
                      variant={htmlMode() === "preview" ? "primary" : "ghost"}
                      selected={htmlMode() === "preview"}
                      size="xs"
                      label="Preview"
                      onPress={() => htmlMode.set("preview")}
                      testID="attachment-preview-html-mode"
                    />
                    <UiButton
                      variant={htmlMode() === "raw" ? "primary" : "ghost"}
                      selected={htmlMode() === "raw"}
                      size="xs"
                      label="Source"
                      onPress={() => htmlMode.set("raw")}
                      testID="attachment-preview-html-raw-mode"
                    />
                  </ButtonGroup>
                  <If when={canOpenDirectHtmlTab()}>
                    <Tooltip
                      trigger={
                        <UiIconButton
                          icon="externalLink"
                          size="sm"
                          accessibilityLabel="Open sandboxed HTML in new tab"
                          onPress={() => {
                            const url = effectiveMediaSrc();
                            if (url) {
                              void openExternalUrl(url);
                            }
                          }}
                          testID="attachment-preview-html-open-tab"
                        />
                      }
                    >
                      <TooltipContent text="Open in new tab" />
                    </Tooltip>
                  </If>
                  <Separator orientation="vertical" class="mx-0.5 h-4" />
                </If>

                <If when={currentKind() === "table" && delimitedTable() !== null}>
                  <ButtonGroup accessibilityLabel="Table view mode">
                    <UiButton
                      variant={tableMode() === "table" ? "primary" : "ghost"}
                      selected={tableMode() === "table"}
                      size="xs"
                      label="Table"
                      onPress={() => tableMode.set("table")}
                      testID="attachment-preview-table-mode"
                    />
                    <UiButton
                      variant={tableMode() === "raw" ? "primary" : "ghost"}
                      selected={tableMode() === "raw"}
                      size="xs"
                      label="Raw"
                      onPress={() => tableMode.set("raw")}
                      testID="attachment-preview-raw-mode"
                    />
                  </ButtonGroup>
                  <Separator orientation="vertical" class="mx-0.5 h-4" />
                </If>

                <If when={canCopy()}>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon={copyState() === "copied" ? "check" : "copy"}
                        size="sm"
                        active={copyState() === "copied"}
                        accessibilityLabel={
                          copyState() === "copied" ? "Copied" : "Copy"
                        }
                        onPress={() => void copyContent()}
                        testID="attachment-preview-copy"
                      />
                    }
                  >
                    <TooltipContent text={copyState() === "copied" ? "Copied" : "Copy"} />
                  </Tooltip>
                </If>

                <If when={item().filePath && props.onOpenFile}>
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="externalLink"
                        size="sm"
                        accessibilityLabel="Open in file viewer"
                        onPress={() => {
                          const p = item().filePath;
                          if (p) {
                            props.onOpenFile?.(p);
                            requestClose();
                          }
                        }}
                        testID="attachment-preview-open-file"
                      />
                    }
                  >
                    <TooltipContent text="Open in file viewer" />
                  </Tooltip>
                </If>

                <If
                  when={
                    downloadUrl() !== null ||
                    (item().attachmentId && item().environmentId && props.registry) ||
                    (item().filePath &&
                      item().environmentId &&
                      item().threadId &&
                      props.registry?.fetchWorkspaceRawFileBytes)
                  }
                >
                  <Tooltip
                    trigger={
                      <UiIconButton
                        icon="download"
                        size="sm"
                        accessibilityLabel="Open or download"
                        onPress={() => void handleDownloadOrOpen()}
                        testID="attachment-preview-download"
                      />
                    }
                  >
                    <TooltipContent text="Open / Download" />
                  </Tooltip>
                </If>
              </View>

              <View
                class="shrink-0 flex-row items-center gap-1"
                classList={{ "absolute right-2 top-4": compactHeader() }}
              >
                <Tooltip
                  trigger={
                    <UiIconButton
                      icon={sizing().maximized ? "minimize2" : "maximize2"}
                      size="sm"
                      accessibilityLabel={maximizeLabel()}
                      onPress={toggleMaximize}
                      testID="attachment-preview-maximize"
                    />
                  }
                >
                  <TooltipContent text={`${maximizeLabel()} (F)`} />
                </Tooltip>

                <Tooltip
                  trigger={
                    <UiIconButton
                      icon="x"
                      size="sm"
                      accessibilityLabel="Close preview"
                      onPress={requestClose}
                      testID="attachment-preview-close"
                    />
                  }
                >
                  <TooltipContent text="Close (Esc)" />
                </Tooltip>
              </View>
            </View>

            <Separator />

            <View
              class="flex-1 min-h-0 w-full items-center justify-center bg-muted/25 p-3"
              onLayout={({ bounds }) => {
                // Exclude the p-3 inset on both sides of the measured body.
                viewportSize.set({
                  width: Math.max(1, Math.round(bounds.size.width) - 24),
                  height: Math.max(1, Math.round(bounds.size.height) - 24),
                });
              }}
            >
              {/* IMAGE */}
              <If when={currentKind() === "image"}>
                <If
                  when={!effectiveMediaLoading()}
                  else={
                    <View
                      testID="attachment-preview-image-loading"
                      class="flex-row items-center gap-2 p-6"
                    >
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-sm text-muted-foreground">Loading image…</Text>
                    </View>
                  }
                >
                  <If
                    when={!imageUnavailable()}
                    else={
                      <Alert
                        variant="destructive"
                        testID="attachment-preview-image-error"
                        class="grid-cols-[1rem_1fr] gap-x-3 max-w-md"
                      >
                        <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription
                          description="Image unavailable. The file could not be loaded or may have been removed."
                          class="text-sm"
                        />
                      </Alert>
                    }
                  >
                    <Scroll
                      ref={(el) => {
                        scrollRef = el;
                      }}
                      minimumZoomScale={IMAGE_PREVIEW_MIN_ZOOM}
                      maximumZoomScale={IMAGE_PREVIEW_MAX_ZOOM}
                      zoomScale={zoom()}
                      onScroll={({ zoomScale }) => {
                        if (props.open && Number.isFinite(zoomScale)) {
                          zoom.set(clampPreviewZoom(zoomScale));
                        }
                      }}
                      zoomable
                      centerContent
                      style={viewportSize()}
                      testID="attachment-preview-image-scroll"
                    >
                      <View
                        style={viewportSize()}
                        class="items-center justify-center"
                      >
                        <Image
                          src={effectiveMediaSrc() ?? ""}
                          accessibilityLabel={item().name}
                          onLoad={({ size }) => {
                            if (size.width > 0 && size.height > 0) {
                              naturalSize.set({ width: size.width, height: size.height });
                            }
                          }}
                          onError={() => failedSrc.set(effectiveMediaSrc())}
                          style={{ width: fittedSize().width, height: fittedSize().height }}
                          class="rounded-md object-contain"
                          testID="attachment-preview-img"
                        />
                      </View>
                    </Scroll>
                  </If>
                </If>
              </If>

              {/* AUDIO */}
              <If when={currentKind() === "audio"}>
                <If
                  when={!effectiveMediaLoading()}
                  else={
                    <View
                      testID="attachment-preview-audio-loading"
                      class="flex-row items-center gap-2 p-6"
                    >
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-sm text-muted-foreground">Loading audio…</Text>
                    </View>
                  }
                >
                  <If
                    when={effectiveMediaSrc() !== null}
                    else={
                      <View class="items-center gap-2 p-6">
                        <UiIcon name="music" class="size-8 tint-muted-foreground" />
                        <Text class="text-sm text-muted-foreground">
                          Audio preview unavailable for this connection.
                        </Text>
                      </View>
                    }
                  >
                    <View
                      class="overflow-hidden rounded-lg border border-border/70 bg-black"
                      style={viewportSize()}
                    >
                      <WebView
                        testID="attachment-preview-audio"
                        style={viewportSize()}
                        incognito
                        src={buildHtmlDataUri(
                          buildAudioPlayerHtml(
                            effectiveMediaSrc()!,
                            item().name,
                            item().mimeType,
                          ),
                        )}
                      />
                    </View>
                  </If>
                </If>
              </If>

              {/* VIDEO */}
              <If when={currentKind() === "video"}>
                <If
                  when={!effectiveMediaLoading()}
                  else={
                    <View
                      testID="attachment-preview-video-loading"
                      class="flex-row items-center gap-2 p-6"
                    >
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-sm text-muted-foreground">Loading video…</Text>
                    </View>
                  }
                >
                  <If
                    when={effectiveMediaSrc() !== null}
                    else={
                      <View class="items-center gap-2 p-6">
                        <UiIcon name="film" class="size-8 tint-muted-foreground" />
                        <Text class="text-sm text-muted-foreground">
                          Video preview unavailable for this connection.
                        </Text>
                      </View>
                    }
                  >
                    <View
                      class="overflow-hidden rounded-lg border border-border/70 bg-black"
                      style={viewportSize()}
                    >
                      <WebView
                        testID="attachment-preview-video"
                        style={viewportSize()}
                        incognito
                        src={buildHtmlDataUri(
                          buildVideoPlayerHtml(
                            effectiveMediaSrc()!,
                            item().name,
                            item().mimeType,
                          ),
                        )}
                      />
                    </View>
                  </If>
                </If>
              </If>

              {/* PDF */}
              <If when={currentKind() === "pdf"}>
                <If
                  when={!effectiveMediaLoading()}
                  else={
                    <View
                      testID="attachment-preview-pdf-loading"
                      class="flex-row items-center gap-2 p-6"
                    >
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-sm text-muted-foreground">Loading PDF…</Text>
                    </View>
                  }
                >
                  <If
                    when={effectiveMediaSrc() !== null}
                    else={
                      <View class="items-center gap-3 p-6">
                        <UiIcon name="fileText" class="size-8 tint-muted-foreground" />
                        <Text class="text-sm text-muted-foreground">
                          PDF preview unavailable. Download or open the file to view it.
                        </Text>
                      </View>
                    }
                  >
                    <View
                      class="overflow-hidden rounded-lg border border-border/70 bg-background"
                      style={viewportSize()}
                    >
                      <WebView
                        testID="attachment-preview-pdf"
                        style={viewportSize()}
                        incognito
                        src={effectiveMediaSrc()!}
                      />
                    </View>
                  </If>
                </If>
              </If>

              {/* TEXT / CODE / MARKDOWN / TABLE */}
              <If
                when={
                  currentKind() === "code" &&
                  canPreviewHtml() &&
                  htmlMode() === "preview" &&
                  activeTextState() !== null &&
                  !activeTextState()!.loading &&
                  activeTextState()!.error === null &&
                  !activeTextState()!.truncated
                }
              >
                <View
                  class="overflow-hidden rounded-lg border border-border/70 bg-background"
                  style={viewportSize()}
                >
                  <WebView
                    testID="attachment-preview-html"
                    style={viewportSize()}
                    incognito
                    scrollable
                    javaScriptEnabled
                    html={wrapSandboxedHtmlPreview(activeTextState()!.text)}
                  />
                </View>
              </If>

              <If
                when={
                  (currentKind() === "markdown" ||
                    currentKind() === "code" ||
                    currentKind() === "table" ||
                    currentKind() === "text") &&
                  !(
                    currentKind() === "code" &&
                    canPreviewHtml() &&
                    htmlMode() === "preview" &&
                    activeTextState() !== null &&
                    !activeTextState()!.loading &&
                    activeTextState()!.error === null &&
                    !activeTextState()!.truncated
                  )
                }
              >
                <If when={activeTextState()?.loading === true}>
                  <View class="flex-row items-center gap-2 p-6">
                    <Spinner class="size-4 text-muted-foreground" />
                    <Text class="text-sm text-muted-foreground">Loading file…</Text>
                  </View>
                </If>
                <If when={activeTextState()?.error !== null && activeTextState()?.error !== undefined}>
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 max-w-md">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription
                      description={activeTextState()?.error ?? "Could not load file."}
                      class="text-sm"
                    />
                  </Alert>
                </If>
                <If
                  when={
                    activeTextState() !== null &&
                    !activeTextState()!.loading &&
                    activeTextState()!.error === null
                  }
                >
                  <View
                    class="overflow-hidden rounded-lg border border-border/70 bg-background"
                    style={viewportSize()}
                  >
                    <If when={activeTextState()?.truncated === true}>
                      <View class="shrink-0 border-b border-border/60 bg-amber-500/10 px-3 py-1">
                        <Text class="text-xs text-amber-800 dark:text-amber-200">
                          Preview truncated to the first 512 KB. Download to view the full file.
                        </Text>
                      </View>
                    </If>

                    <If
                      when={
                        currentKind() === "table" &&
                        tableMode() === "table" &&
                        delimitedTable() !== null
                      }
                      else={
                        <Scroll
                          class="flex-1 min-h-0 w-full"
                          contentClass="p-3"
                          testID="attachment-preview-text-scroll"
                        >
                          <View selectable>
                            <Text class="font-mono text-xs leading-relaxed text-foreground">
                              {activeTextState()?.text ?? ""}
                            </Text>
                          </View>
                        </Scroll>
                      }
                    >
                      <View class="flex-1 min-h-0 w-full flex-col">
                        <DataTable
                          testID="attachment-preview-table-scroll"
                          accessibilityLabel={`${item().name} table`}
                          columns={delimitedDataTable()?.columns ?? []}
                          data={delimitedDataTable()?.data ?? []}
                          sort={tableSort()}
                          onSortChange={({ sort }) => tableSort.set(sort)}
                          rowHeader
                          stripe
                          resizableColumns
                          cellSelectable
                          cellRangeSelectable
                          fontSize={12}
                          rowHeight={26}
                          headerHeight={28}
                          classes={DELIMITED_TABLE_CLASSES}
                          class="flex-1 min-h-0 w-full"
                        />
                        <If when={delimitedTable()!.truncated}>
                          <Text class="shrink-0 border-t border-border/50 px-3 py-1.5 text-xs text-muted-foreground">
                            {`Showing first ${MAX_TABLE_PREVIEW_ROWS} rows. Switch to Raw or download to view all data.`}
                          </Text>
                        </If>
                      </View>
                    </If>
                  </View>
                </If>
              </If>

              {/* BINARY / UNKNOWN */}
              <If when={currentKind() === "binary"}>
                <View
                  testID="attachment-preview-binary"
                  class="w-full max-w-md items-center gap-3 rounded-xl border border-border/70 bg-background p-6"
                >
                  <View class="size-12 items-center justify-center rounded-xl bg-muted/60">
                    <UiIcon name="file" class="size-6 tint-muted-foreground" />
                  </View>
                  <View class="items-center gap-1">
                    <Text class="text-center text-sm font-semibold text-foreground">
                      {item().name}
                    </Text>
                    <Text class="text-center font-mono text-xs text-muted-foreground">
                      {metaLine()}
                    </Text>
                  </View>
                  <Text class="text-center text-xs text-muted-foreground">
                    No inline preview is available for this file type.
                  </Text>
                  <If
                    when={
                      downloadUrl() !== null ||
                      (item().attachmentId && item().environmentId && props.registry) ||
                      (item().filePath &&
                        item().environmentId &&
                        item().threadId &&
                        props.registry?.fetchWorkspaceRawFileBytes)
                    }
                  >
                    <UiButton
                      variant="primary"
                      size="sm"
                      label="Open / Download"
                      onPress={() => void handleDownloadOrOpen()}
                      testID="attachment-preview-binary-download"
                      leading={<UiIcon name="download" class="size-3.5 shrink-0 text-current" />}
                    />
                  </If>
                </View>
              </If>
            </View>
            <If when={windowSize().width >= PREVIEW_RESIZE_MIN_WIDTH}>
              <View
                testID="attachment-preview-resize"
                accessibilityLabel="Resize preview"
                class="absolute bottom-0 right-0 size-6 items-center justify-center hover:bg-foreground/5"
                style={{ cursor: "nwse-resize" }}
                {...resizeGrip.panHandlers}
              >
                <View
                  class="items-center gap-1"
                  style={{ pointerEvents: "none", transform: [{ rotate: "-45deg" }] }}
                >
                  <View class="h-px w-3 bg-muted-foreground" />
                  <View class="h-px w-2 bg-muted-foreground" />
                </View>
              </View>
            </If>
          </View>
        )}
      </If>
    </Dialog>
  );
}
