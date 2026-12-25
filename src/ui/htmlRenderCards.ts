import { formatBytes } from "./logic";

export type HtmlRenderToolKind = "html_render" | "html_preview";

export type HtmlRenderConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export interface HtmlRenderConsoleMessage {
  readonly level: HtmlRenderConsoleLevel;
  readonly text: string;
}

export interface HtmlRenderCardData {
  readonly toolKind: HtmlRenderToolKind;
  readonly attachmentId: string;
  readonly attachmentUrl: string;
  readonly previewId: string | null;
  readonly title: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly contentHeight: number | null;
  readonly imagePath: string | null;
  readonly byteLength: number | null;
  readonly consoleMessages: readonly HtmlRenderConsoleMessage[];
  readonly warningCount: number;
  readonly errorCount: number;
}

export interface HtmlRenderToolCallLike {
  readonly toolName: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly status?: string;
}

const KNOWN_TOOLS = new Set<HtmlRenderToolKind>(["html_render", "html_preview"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function asPositiveFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value);
}

function asNonNegativeFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

function normalizeToolToken(raw: string): HtmlRenderToolKind | null {
  const lowered = raw.trim().toLowerCase();
  if (KNOWN_TOOLS.has(lowered as HtmlRenderToolKind)) {
    return lowered as HtmlRenderToolKind;
  }
  const segments = lowered.split(/[:./]|__/);
  const tail = segments[segments.length - 1] ?? "";
  if (KNOWN_TOOLS.has(tail as HtmlRenderToolKind)) {
    return tail as HtmlRenderToolKind;
  }
  return null;
}

export function detectHtmlRenderToolKind(
  toolName: string,
  input?: unknown,
): HtmlRenderToolKind | null {
  const direct = normalizeToolToken(toolName);
  if (direct !== null) return direct;

  const trimmed = toolName.trim().toLowerCase();
  if (trimmed === "tool_call" || trimmed.endsWith("__tool_call") || trimmed.endsWith(":tool_call")) {
    const inputObj = asRecord(input);
    const wrappedName = asNonEmptyString(inputObj?.name ?? inputObj?.toolName);
    if (wrappedName !== null) {
      return normalizeToolToken(wrappedName);
    }
  }
  return null;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function unwrapOutputPayload(output: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4 || output === undefined || output === null) return null;

  if (typeof output === "string") {
    const parsed = tryParseJson(output);
    return parsed === null ? null : unwrapOutputPayload(parsed, depth + 1);
  }

  const obj = asRecord(output);
  if (obj === null) return null;

  if (obj.isError === true || obj.is_error === true) {
    return null;
  }

  if (typeof obj.attachmentId === "string" || typeof obj.attachment_id === "string") {
    return obj;
  }

  const structured = obj.structuredContent ?? obj.structured_content;
  if (structured !== undefined) {
    const unwrapped = unwrapOutputPayload(structured, depth + 1);
    if (unwrapped !== null) return unwrapped;
  }

  if (obj.result !== undefined) {
    const unwrapped = unwrapOutputPayload(obj.result, depth + 1);
    if (unwrapped !== null) return unwrapped;
  }

  if (Array.isArray(obj.content)) {
    for (const part of obj.content) {
      const partObj = asRecord(part);
      if (partObj === null) continue;
      if (partObj.type === "text" && typeof partObj.text === "string") {
        const unwrapped = unwrapOutputPayload(partObj.text, depth + 1);
        if (unwrapped !== null) return unwrapped;
      }
      if (partObj.type === "json" && partObj.json !== undefined) {
        const unwrapped = unwrapOutputPayload(partObj.json, depth + 1);
        if (unwrapped !== null) return unwrapped;
      }
    }
  }

  return null;
}

function normalizeConsoleLevel(raw: unknown, text: string): HtmlRenderConsoleLevel {
  if (typeof raw === "string") {
    const lowered = raw.trim().toLowerCase();
    if (lowered === "error" || lowered === "err" || lowered === "exception") return "error";
    if (lowered === "warn" || lowered === "warning") return "warn";
    if (lowered === "info") return "info";
    if (lowered === "debug" || lowered === "trace") return "debug";
    if (lowered === "log") return "log";
  }
  const prefix = text.trimStart().toLowerCase();
  if (prefix.startsWith("[error]") || prefix.startsWith("error:") || prefix.startsWith("uncaught ")) {
    return "error";
  }
  if (prefix.startsWith("[warn]") || prefix.startsWith("[warning]") || prefix.startsWith("warn:")) {
    return "warn";
  }
  if (prefix.startsWith("[info]")) return "info";
  if (prefix.startsWith("[debug]")) return "debug";
  return "log";
}

function normalizeConsoleMessages(raw: unknown): readonly HtmlRenderConsoleMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: HtmlRenderConsoleMessage[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text === "") continue;
      messages.push({
        level: normalizeConsoleLevel(undefined, text),
        text,
      });
      continue;
    }
    const obj = asRecord(entry);
    if (obj === null) continue;
    const text = asNonEmptyString(obj.text ?? obj.message ?? obj.body ?? obj.value);
    if (text === null) continue;
    messages.push({
      level: normalizeConsoleLevel(obj.level ?? obj.type ?? obj.severity, text),
      text,
    });
  }
  return messages;
}

function extractInputTitle(input: unknown): string | null {
  const inputObj = asRecord(input);
  if (inputObj === null) return null;
  const direct = asNonEmptyString(inputObj.title);
  if (direct !== null) return direct;
  const nestedArgs = asRecord(inputObj.arguments);
  return asNonEmptyString(nestedArgs?.title);
}

/**
 * Parses a completed `html_render` or `html_preview` tool call into structured
 * card metadata for inline timeline display. Returns `null` when the tool call
 * is unrelated, failed, or lacks a valid attachment identifier.
 */
export function parseHtmlRenderCard(item: HtmlRenderToolCallLike): HtmlRenderCardData | null {
  if (item.status === "failed" || item.status === "cancelled" || item.status === "pending" || item.status === "inProgress") {
    return null;
  }

  const toolKind = detectHtmlRenderToolKind(item.toolName, item.input);
  if (toolKind === null) return null;

  const payload = unwrapOutputPayload(item.output);
  if (payload === null) return null;

  const attachmentId = asNonEmptyString(payload.attachmentId ?? payload.attachment_id);
  if (attachmentId === null) return null;

  const rawUrl = asNonEmptyString(payload.attachmentUrl ?? payload.attachment_url);
  const attachmentUrl = rawUrl ?? `/api/attachments/${encodeURIComponent(attachmentId)}`;

  const previewId = asNonEmptyString(payload.previewId ?? payload.preview_id);
  const fallbackTitle = toolKind === "html_render" ? "HTML Render" : "HTML Preview";
  const title =
    asNonEmptyString(payload.title) ??
    extractInputTitle(item.input) ??
    fallbackTitle;

  const width = asPositiveFiniteNumber(payload.width);
  const height = asPositiveFiniteNumber(payload.height);
  const contentHeight = asPositiveFiniteNumber(payload.contentHeight ?? payload.content_height);
  const imagePath = asNonEmptyString(payload.imagePath ?? payload.image_path);
  const byteLength = asNonNegativeFiniteNumber(payload.byteLength ?? payload.byte_length);
  const consoleMessages = normalizeConsoleMessages(
    payload.consoleMessages ?? payload.console_messages,
  );

  let warningCount = 0;
  let errorCount = 0;
  for (const msg of consoleMessages) {
    if (msg.level === "warn") warningCount += 1;
    else if (msg.level === "error") errorCount += 1;
  }

  return {
    toolKind,
    attachmentId,
    attachmentUrl,
    previewId,
    title,
    width,
    height,
    contentHeight,
    imagePath,
    byteLength,
    consoleMessages,
    warningCount,
    errorCount,
  };
}

export function isHtmlRenderImageCard(card: HtmlRenderCardData): boolean {
  return card.toolKind === "html_render";
}

export function formatViewportBadge(width: number | null, height: number | null): string | null {
  if (width !== null && height !== null) {
    return `${width}×${height}`;
  }
  if (width !== null) {
    return `${width}w`;
  }
  if (height !== null) {
    return `${height}h`;
  }
  return null;
}

export function formatHtmlRenderSize(byteLength: number | null): string | null {
  if (byteLength === null || byteLength < 0) return null;
  return formatBytes(byteLength);
}

export function formatConsoleSummary(card: HtmlRenderCardData): string | null {
  const parts: string[] = [];
  if (card.errorCount > 0) {
    parts.push(`${card.errorCount} ${card.errorCount === 1 ? "error" : "errors"}`);
  }
  if (card.warningCount > 0) {
    parts.push(`${card.warningCount} ${card.warningCount === 1 ? "warning" : "warnings"}`);
  }
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  if (card.consoleMessages.length > 0) {
    return `${card.consoleMessages.length} console ${card.consoleMessages.length === 1 ? "log" : "logs"}`;
  }
  return null;
}

export function resolveInlinePreviewHeight(
  card: Pick<HtmlRenderCardData, "width" | "height">,
  maxWidth = 560,
  minHeight = 120,
  maxHeight = 360,
): number {
  if (card.width !== null && card.height !== null && card.width > 0) {
    const scaled = Math.round((card.height / card.width) * maxWidth);
    return Math.max(minHeight, Math.min(maxHeight, scaled));
  }
  return 240;
}
