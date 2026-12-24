import type {
  TextViewBlock,
  TextViewCodeBlock,
  TextViewDocument,
  TextViewFootnote,
  TextViewInline,
  TextViewListItem,
  TextViewTable,
} from "nsh/base";

export const HTML_PREVIEW_MIN_ZOOM = 0.25;
export const HTML_PREVIEW_MAX_ZOOM = 2;
export const HTML_PREVIEW_ZOOM_STEP = 0.25;
export const HTML_PREVIEW_DEFAULT_ZOOM = 1;
export const HTML_PREVIEW_BASE_WIDTH = 680;
export const HTML_PREVIEW_BASE_FONT_SIZE = 14;

export type CodeBlockKind = "mermaid" | "html" | "svg" | "code";

export interface HtmlPreviewRequest {
  readonly title: string;
  readonly language: string;
  readonly code: string;
}

export interface HtmlRiskAnalysis {
  readonly scriptTags: number;
  readonly styleTags: number;
  readonly embeddedFrames: number;
  readonly formControls: number;
  readonly eventHandlers: number;
  readonly svgTags: number;
  readonly resourceTags: number;
  readonly unsafeSchemes: number;
  readonly externalUrls: number;
  readonly localFileUrls: number;
  readonly totalRisks: number;
}

export interface SanitizedHtmlResult {
  readonly document: TextViewDocument;
  readonly blockedImages: number;
  readonly blockedLinks: number;
  readonly strippedColors: number;
  readonly risks: HtmlRiskAnalysis;
  readonly hasVisibleContent: boolean;
  readonly defaultMode: "preview" | "source";
}

export interface CodeBlockDisplayMeta {
  readonly language: string;
  readonly label: string;
  readonly fenceTitle: string | null;
  readonly kind: CodeBlockKind;
  readonly codeForCopy: string;
  readonly canPreviewHtml: boolean;
}

const FENCE_TITLE_ATTR_REGEX =
  /(?:^|\s)(?:title|file(?:name)?)=(?:"(?!\s*")([^"]+)"|'(?!\s*')([^']+)'|([^\s"']\S*))/i;
const FENCE_FILENAME_CHAR = String.raw`[\p{L}\p{M}\p{N}_@./+$\-]`;
const FENCE_FILENAME_TOKEN_REGEX = new RegExp(
  String.raw`^(?:\/|(?:\.{1,2}\/)*)(?!\.(?!\p{L}[\p{L}\p{M}\p{N}_.-]*\/)|[\/\-]|[+$]\$?\d+\.\d)` +
    String.raw`(?:${FENCE_FILENAME_CHAR}|\[${FENCE_FILENAME_CHAR}+\]|\[\[${FENCE_FILENAME_CHAR}+\]\]|\(${FENCE_FILENAME_CHAR}+\))+` +
    String.raw`\.[A-Za-z0-9]+$`,
  "u",
);
const FENCE_DOTFILE_TOKEN_REGEX = /^(?:\/|(?:\.{1,2}\/)*)\.[\p{L}][\p{L}\p{M}\p{N}_.-]*$/u;

const HTML_LANGUAGES = new Set(["html", "htm", "xhtml"]);
const SVG_LANGUAGES = new Set(["svg", "xml+svg"]);
const MERMAID_LANGUAGES = new Set(["mermaid", "mmd"]);

const BLOCKED_LINK_SCHEMES = new Set([
  "javascript:",
  "vbscript:",
  "data:",
  "blob:",
]);

const SAFE_NAMED_COLORS = new Set([
  "black",
  "white",
  "red",
  "green",
  "blue",
  "yellow",
  "orange",
  "purple",
  "pink",
  "gray",
  "grey",
  "silver",
  "maroon",
  "navy",
  "teal",
  "olive",
  "lime",
  "aqua",
  "cyan",
  "fuchsia",
  "magenta",
  "brown",
  "gold",
  "indigo",
  "violet",
  "crimson",
  "coral",
  "salmon",
  "tomato",
  "darkred",
  "darkgreen",
  "darkblue",
  "darkgray",
  "darkgrey",
  "lightgray",
  "lightgrey",
  "slategray",
  "slategrey",
  "rebeccapurple",
  "currentcolor",
  "inherit",
  "transparent",
]);

const HEX_COLOR_REGEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_REGEX = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/+-]+\)$/i;

/** Strip ASCII whitespace and control characters before inspecting URL schemes. */
function normalizeSchemeCandidate(url: string): string {
  let out = "";
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    out += url[i]!;
  }
  return out.toLowerCase();
}

export function extractUrlScheme(rawUrl: string): string | null {
  const normalized = normalizeSchemeCandidate(rawUrl);
  const match = /^([a-z][a-z0-9+.-]*:)/.exec(normalized);
  return match?.[1] ?? null;
}

/**
 * Validates Markdown links outside the isolated HTML preview.
 * Blocks executable/active URI schemes (`javascript:`, `vbscript:`, `data:`, `blob:`)
 * while preserving `http:`, `https:`, document anchors, and local workspace paths.
 */
export function isSafeMarkdownLinkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return false;
  const scheme = extractUrlScheme(trimmed);
  if (scheme !== null && BLOCKED_LINK_SCHEMES.has(scheme)) {
    return false;
  }
  return true;
}

export function normalizeCodeLanguage(language?: string | null): string {
  const raw = (language ?? "").trim().toLowerCase();
  if (raw === "") return "text";
  const firstToken = raw.split(/\s+/)[0] ?? "";
  return firstToken === "" ? "text" : firstToken;
}

/** Aligns with upstream `MarkdownCodeBlock.logic.ts::extractFenceTitle` (739704f1). */
export function extractFenceTitle(meta?: string | null): string | null {
  if (meta === undefined || meta === null) return null;
  const trimmed = meta.trim();
  if (trimmed === "") return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(trimmed);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle !== undefined && attrTitle !== "") return attrTitle;
  const tokens = trimmed.split(/\s+/);
  return (
    tokens.find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ??
    tokens.find((candidate) => FENCE_DOTFILE_TOKEN_REGEX.test(candidate)) ??
    null
  );
}

export function isMermaidLanguage(language: string): boolean {
  return MERMAID_LANGUAGES.has(normalizeCodeLanguage(language));
}

export function isHtmlLanguage(language: string): boolean {
  return HTML_LANGUAGES.has(normalizeCodeLanguage(language));
}

export function isSvgLanguage(language: string): boolean {
  return SVG_LANGUAGES.has(normalizeCodeLanguage(language));
}

export function classifyCodeBlockKind(language?: string | null): CodeBlockKind {
  const lang = normalizeCodeLanguage(language);
  if (MERMAID_LANGUAGES.has(lang)) return "mermaid";
  if (HTML_LANGUAGES.has(lang)) return "html";
  if (SVG_LANGUAGES.has(lang)) return "svg";
  return "code";
}

export function codeBlockTextForCopy(code: string): string {
  return code.endsWith("\n") ? code.slice(0, -1) : code;
}

export function resolveCodeBlockDisplayMeta(
  block: Pick<TextViewCodeBlock, "language" | "meta" | "code">,
  streaming: boolean,
): CodeBlockDisplayMeta {
  const language = normalizeCodeLanguage(block.language);
  const fenceTitle = extractFenceTitle(block.meta);
  const kind = classifyCodeBlockKind(language);
  const label =
    kind === "mermaid"
      ? "mermaid"
      : kind === "html"
        ? "html"
        : kind === "svg"
          ? "svg"
          : language;
  return {
    language,
    label,
    fenceTitle,
    kind,
    codeForCopy: codeBlockTextForCopy(block.code),
    canPreviewHtml: kind === "html" && !streaming && block.code.trim().length > 0,
  };
}

export function isSafePreviewCssColor(color: string | undefined): color is string {
  if (color === undefined) return false;
  const trimmed = color.trim();
  if (trimmed === "" || trimmed.length > 64) return false;
  if (HEX_COLOR_REGEX.test(trimmed)) return true;
  if (FUNC_COLOR_REGEX.test(trimmed)) return true;
  return SAFE_NAMED_COLORS.has(trimmed.toLowerCase());
}

function summarizeBlockedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "external resource";
  const scheme = extractUrlScheme(trimmed);
  if (scheme !== null) return scheme.slice(0, -1);
  if (trimmed.startsWith("//")) return "external URL";
  return "local resource";
}

export function formatBlockedImagePlaceholder(alt?: string, src?: string): string {
  const cleanAlt = (alt ?? "").trim();
  if (cleanAlt !== "") return `[Image blocked: ${cleanAlt}]`;
  if (src !== undefined && src.trim() !== "") {
    return `[Image blocked: ${summarizeBlockedUrl(src)}]`;
  }
  return "[Image blocked]";
}

function countMatches(text: string, regex: RegExp): number {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const global = new RegExp(regex.source, flags);
  let count = 0;
  while (global.exec(text) !== null) count += 1;
  return count;
}

/**
 * Inspects raw HTML source for active or external content that the isolated
 * static preview strips or refuses to load.
 */
export function analyzeUntrustedHtml(source: string): HtmlRiskAnalysis {
  const scriptTags = countMatches(source, /<\s*script\b/i);
  const styleTags = countMatches(source, /<\s*style\b/i);
  const embeddedFrames = countMatches(
    source,
    /<\s*(?:iframe|frame|frameset|object|embed|applet|portal)\b/i,
  );
  const formControls = countMatches(
    source,
    /<\s*(?:form|input|button|select|textarea|fieldset)\b/i,
  );
  const eventHandlers = countMatches(
    source,
    /\s+on[a-z][a-z0-9_-]*\s*=/i,
  );
  const svgTags = countMatches(source, /<\s*svg\b/i);
  const resourceTags = countMatches(
    source,
    /<\s*(?:link|meta|base|audio|video|source|track|img)\b/i,
  );
  const unsafeSchemes = countMatches(
    source,
    /(?:href|src|action|formaction|xlink:href|poster|data)\s*=\s*(?:"\s*(?:javascript|vbscript|data|blob)\s*:|'\s*(?:javascript|vbscript|data|blob)\s*:|(?:javascript|vbscript|data|blob)\s*:)/i,
  );
  const externalUrls = countMatches(
    source,
    /(?:href|src|action|formaction|xlink:href|poster|srcset)\s*=\s*(?:"\s*(?:https?:)?\/\/|'\s*(?:https?:)?\/\/|(?:https?:)?\/\/)/i,
  );
  const localFileUrls = countMatches(
    source,
    /(?:href|src|action|formaction|xlink:href|poster|data)\s*=\s*(?:"\s*(?:file:|\/(?!\/)|\.\.?\/)|'\s*(?:file:|\/(?!\/)|\.\.?\/)|file:)/i,
  );
  const totalRisks =
    scriptTags +
    styleTags +
    embeddedFrames +
    formControls +
    eventHandlers +
    svgTags +
    resourceTags +
    unsafeSchemes +
    externalUrls +
    localFileUrls;
  return {
    scriptTags,
    styleTags,
    embeddedFrames,
    formControls,
    eventHandlers,
    svgTags,
    resourceTags,
    unsafeSchemes,
    externalUrls,
    localFileUrls,
    totalRisks,
  };
}

export function formatHtmlIsolationSummary(result: Pick<SanitizedHtmlResult, "blockedImages" | "blockedLinks" | "risks">): string {
  const parts: string[] = [];
  if (result.risks.scriptTags > 0) parts.push(`${result.risks.scriptTags} script`);
  if (result.risks.eventHandlers > 0) parts.push(`${result.risks.eventHandlers} handler`);
  if (result.risks.styleTags > 0) parts.push(`${result.risks.styleTags} style`);
  if (result.risks.embeddedFrames > 0) parts.push(`${result.risks.embeddedFrames} frame`);
  if (result.risks.svgTags > 0) parts.push(`${result.risks.svgTags} svg`);
  if (result.risks.formControls > 0) parts.push(`${result.risks.formControls} form`);
  if (result.blockedImages > 0) parts.push(`${result.blockedImages} image`);
  if (result.blockedLinks > 0) parts.push(`${result.blockedLinks} link`);
  if (result.risks.externalUrls > 0) parts.push(`${result.risks.externalUrls} external URL`);
  if (result.risks.localFileUrls > 0) parts.push(`${result.risks.localFileUrls} local path`);
  if (result.risks.unsafeSchemes > 0) parts.push(`${result.risks.unsafeSchemes} unsafe URI`);
  if (parts.length === 0) {
    return "Static isolated preview · scripts, network requests, and host files are disabled.";
  }
  return `Blocked/stripped: ${parts.join(", ")} · scripts, network, and host files disabled.`;
}

function collectInlinePlainText(inlines: readonly TextViewInline[]): string {
  let out = "";
  for (const node of inlines) {
    switch (node.type) {
      case "text":
      case "keyboard":
        out += node.text;
        break;
      case "code":
        out += node.code;
        break;
      case "math":
        out += node.tex;
        break;
      case "break":
        out += "\n";
        break;
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle":
      case "link":
        out += collectInlinePlainText(node.content);
        break;
      case "image":
        out += node.alt ?? "";
        break;
      case "footnoteReference":
        out += node.label;
        break;
      case "custom":
        if (node.text !== undefined) out += node.text;
        if (node.content !== undefined) out += collectInlinePlainText(node.content);
        if (node.children !== undefined) out += collectBlockPlainText(node.children);
        break;
    }
  }
  return out;
}

function collectBlockPlainText(blocks: readonly TextViewBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "paragraph":
      case "heading":
        parts.push(collectInlinePlainText(block.content));
        break;
      case "blockquote":
        parts.push(collectBlockPlainText(block.children));
        break;
      case "list":
        for (const item of block.items) {
          parts.push(collectBlockPlainText(item.children));
        }
        break;
      case "codeBlock":
        parts.push(block.code);
        break;
      case "math":
        parts.push(block.tex);
        break;
      case "table":
        for (const cell of block.head) parts.push(collectInlinePlainText(cell.content));
        for (const row of block.rows ?? []) {
          for (const cell of row) parts.push(collectInlinePlainText(cell.content));
        }
        break;
      case "details":
        parts.push(collectInlinePlainText(block.summary));
        parts.push(collectBlockPlainText(block.children));
        break;
      case "rule":
        break;
      case "custom":
        if (block.text !== undefined) parts.push(block.text);
        if (block.content !== undefined) parts.push(collectInlinePlainText(block.content));
        if (block.children !== undefined) parts.push(collectBlockPlainText(block.children));
        break;
    }
  }
  return parts.join("\n").trim();
}

/**
 * Recursively strips all active navigation, image loading, unsafe CSS colors,
 * and raw custom attributes from a parsed `TextViewDocument` for isolated HTML preview.
 */
export function sanitizeHtmlDocument(
  document: TextViewDocument,
  rawSource = "",
): SanitizedHtmlResult {
  let blockedImages = 0;
  let blockedLinks = 0;
  let strippedColors = 0;

  const sanitizeInlines = (nodes: readonly TextViewInline[]): TextViewInline[] => {
    const out: TextViewInline[] = [];
    for (const node of nodes) {
      switch (node.type) {
        case "text":
        case "code":
        case "keyboard":
        case "math":
        case "break":
        case "footnoteReference":
          out.push(node);
          break;
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "superscript":
        case "subscript":
        case "small":
          out.push({ type: node.type, content: sanitizeInlines(node.content) });
          break;
        case "highlight": {
          const safeColor = isSafePreviewCssColor(node.color) ? node.color.trim() : undefined;
          if (node.color !== undefined && safeColor === undefined) strippedColors += 1;
          out.push({
            type: "highlight",
            content: sanitizeInlines(node.content),
            ...(safeColor !== undefined ? { color: safeColor } : {}),
          });
          break;
        }
        case "textStyle": {
          const safeColor = isSafePreviewCssColor(node.color) ? node.color.trim() : undefined;
          if (node.color !== undefined && safeColor === undefined) strippedColors += 1;
          const content = sanitizeInlines(node.content);
          if (safeColor !== undefined) {
            out.push({ type: "textStyle", content, color: safeColor });
          } else {
            out.push(...content);
          }
          break;
        }
        case "link": {
          blockedLinks += 1;
          const inner = sanitizeInlines(node.content);
          if (inner.length > 0) {
            out.push({ type: "underline", content: inner });
          } else if (node.title !== undefined && node.title.trim() !== "") {
            out.push({ type: "text", text: node.title.trim() });
          } else {
            out.push({ type: "text", text: `[Link blocked: ${summarizeBlockedUrl(node.url)}]` });
          }
          break;
        }
        case "image": {
          blockedImages += 1;
          out.push({
            type: "code",
            code: formatBlockedImagePlaceholder(node.alt, node.src),
          });
          break;
        }
        case "custom": {
          if (node.content !== undefined && node.content.length > 0) {
            out.push(...sanitizeInlines(node.content));
          } else if (node.text !== undefined && node.text !== "") {
            out.push({ type: "text", text: node.text });
          }
          break;
        }
      }
    }
    return out;
  };

  const sanitizeListItems = (items: readonly TextViewListItem[]): TextViewListItem[] =>
    items.map((item) => ({
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      children: sanitizeBlocks(item.children),
    }));

  const sanitizeTable = (table: TextViewTable): TextViewTable => ({
    ...(table.align !== undefined ? { align: table.align } : {}),
    head: table.head.map((cell) => ({
      content: sanitizeInlines(cell.content),
      ...(cell.colspan !== undefined ? { colspan: cell.colspan } : {}),
    })),
    ...(table.rows !== undefined
      ? {
          rows: table.rows.map((row) =>
            row.map((cell) => ({
              content: sanitizeInlines(cell.content),
              ...(cell.colspan !== undefined ? { colspan: cell.colspan } : {}),
            })),
          ),
        }
      : {}),
  });

  const sanitizeBlocks = (blocks: readonly TextViewBlock[]): TextViewBlock[] => {
    const out: TextViewBlock[] = [];
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
          out.push({
            type: "paragraph",
            content: sanitizeInlines(block.content),
            ...(block.align !== undefined ? { align: block.align } : {}),
          });
          break;
        case "heading":
          out.push({
            type: "heading",
            level: block.level,
            content: sanitizeInlines(block.content),
            ...(block.anchor !== undefined ? { anchor: block.anchor } : {}),
            ...(block.align !== undefined ? { align: block.align } : {}),
          });
          break;
        case "blockquote":
          out.push({
            type: "blockquote",
            children: sanitizeBlocks(block.children),
            ...(block.alert !== undefined ? { alert: block.alert } : {}),
          });
          break;
        case "list":
          out.push({
            type: "list",
            ...(block.ordered !== undefined ? { ordered: block.ordered } : {}),
            ...(block.start !== undefined ? { start: block.start } : {}),
            ...(block.loose !== undefined ? { loose: block.loose } : {}),
            items: sanitizeListItems(block.items),
          });
          break;
        case "codeBlock":
          out.push({
            type: "codeBlock",
            ...(block.language !== undefined ? { language: block.language } : {}),
            ...(block.meta !== undefined ? { meta: block.meta } : {}),
            code: block.code,
            wrap: true,
          });
          break;
        case "math":
          out.push({ type: "math", tex: block.tex });
          break;
        case "table":
          out.push({ type: "table", ...sanitizeTable(block) });
          break;
        case "rule":
          out.push({ type: "rule" });
          break;
        case "details":
          out.push({
            type: "details",
            ...(block.open !== undefined ? { open: block.open } : {}),
            summary: sanitizeInlines(block.summary),
            children: sanitizeBlocks(block.children),
          });
          break;
        case "custom":
          if (block.children !== undefined && block.children.length > 0) {
            out.push(...sanitizeBlocks(block.children));
          } else if (block.content !== undefined && block.content.length > 0) {
            out.push({ type: "paragraph", content: sanitizeInlines(block.content) });
          } else if (block.text !== undefined && block.text !== "") {
            out.push({ type: "paragraph", content: [{ type: "text", text: block.text }] });
          }
          break;
      }
    }
    return out;
  };

  const blocks = sanitizeBlocks(document.blocks);
  const footnotes: TextViewFootnote[] | undefined = document.footnotes?.map((footnote) => ({
    label: footnote.label,
    index: footnote.index,
    children: sanitizeBlocks(footnote.children),
  }));

  const sanitized: TextViewDocument = {
    blocks,
    ...(footnotes !== undefined && footnotes.length > 0 ? { footnotes } : {}),
  };

  const risks = analyzeUntrustedHtml(rawSource);
  const hasVisibleContent =
    collectBlockPlainText(blocks).length > 0 ||
    (footnotes !== undefined && footnotes.some((f) => collectBlockPlainText(f.children).length > 0));

  return {
    document: sanitized,
    blockedImages,
    blockedLinks,
    strippedColors,
    risks,
    hasVisibleContent,
    defaultMode: hasVisibleContent ? "preview" : "source",
  };
}

export function clampHtmlPreviewZoom(value: number): number {
  if (!Number.isFinite(value)) return HTML_PREVIEW_DEFAULT_ZOOM;
  const clamped = Math.max(HTML_PREVIEW_MIN_ZOOM, Math.min(HTML_PREVIEW_MAX_ZOOM, value));
  return Math.round(clamped / HTML_PREVIEW_ZOOM_STEP) * HTML_PREVIEW_ZOOM_STEP;
}

export function stepHtmlPreviewZoom(current: number, direction: -1 | 1): number {
  return clampHtmlPreviewZoom(current + direction * HTML_PREVIEW_ZOOM_STEP);
}

export function formatZoomPercent(zoom: number): string {
  return `${Math.round(clampHtmlPreviewZoom(zoom) * 100)}%`;
}

export function resolveHtmlPreviewLayout(zoom: number): {
  readonly width: number;
  readonly fontSize: number;
  readonly lineHeight: number;
} {
  const safeZoom = clampHtmlPreviewZoom(zoom);
  const fontSize = Math.max(10, Math.round(HTML_PREVIEW_BASE_FONT_SIZE * safeZoom));
  return {
    width: Math.round(HTML_PREVIEW_BASE_WIDTH * safeZoom),
    fontSize,
    lineHeight: Math.round(fontSize * 1.55),
  };
}
