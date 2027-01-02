import type {
  TextViewBlock,
  TextViewCodeBlock,
  TextViewDocument,
  TextViewFootnote,
  TextViewInline,
  TextViewListItem,
  TextViewTable,
} from "nsh/base";

import { findBareHexColorMatches, parseCssColorLiteral } from "./colorSwatchLogic";

export const COLOR_SWATCH_CUSTOM_NAME = "color-swatch";

export const HTML_PREVIEW_MIN_ZOOM = 0.25;
export const HTML_PREVIEW_MAX_ZOOM = 2;
export const HTML_PREVIEW_ZOOM_STEP = 0.25;
export const HTML_PREVIEW_DEFAULT_ZOOM = 1;
export const HTML_PREVIEW_BASE_WIDTH = 680;
export const HTML_PREVIEW_BASE_FONT_SIZE = 14;
export const INLINE_MARKDOWN_IMAGE_MAX_WIDTH = 520;
export const INLINE_MARKDOWN_IMAGE_MAX_HEIGHT = 360;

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

export interface SanitizedSvgResult {
  readonly svg: string | null;
  readonly dataUrl: string | null;
  readonly safe: boolean;
  readonly reason: string | null;
  readonly stripped: readonly string[];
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

const FORBIDDEN_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "image",
  "audio",
  "video",
  "source",
  "track",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "link",
  "meta",
  "base",
  "handler",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
]);

const FORBIDDEN_SVG_ATTRS = new Set([
  "srcdoc",
  "formaction",
  "action",
  "ping",
  "src",
  "poster",
  "data",
  "srcset",
  "target",
  "xlink:show",
  "xlink:actuate",
]);

const SAFE_SVG_FRAGMENT_REGEX = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SVG_URL_FUNC_REGEX = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
const UNSAFE_STYLE_TOKEN_REGEX =
  /(?:@import\b|@font-face\b|image-set\s*\(|expression\s*\(|-moz-binding\s*:|behavior\s*:|javascript\s*:|vbscript\s*:)/i;
const VIEWBOX_REGEX =
  /^\s*[-+]?\d*\.?\d+(?:e[-+]?\d+)?[\s,]+[-+]?\d*\.?\d+(?:e[-+]?\d+)?[\s,]+(\d*\.?\d+(?:e[-+]?\d+)?)[\s,]+(\d*\.?\d+(?:e[-+]?\d+)?)\s*$/i;

function decodeBasicXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeCssForInspection(css: string): string {
  const withoutXml = decodeBasicXmlEntities(css);
  const withoutComments = withoutXml.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
  return withoutComments.replace(
    /\\([0-9a-f]{1,6})[\t\r\n\f ]?|\\(\r\n|[\s\S])/gi,
    (_, hex: string | undefined, escaped: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      if (
        escaped === undefined ||
        escaped === "\n" ||
        escaped === "\r" ||
        escaped === "\f" ||
        escaped === "\r\n"
      ) {
        return "";
      }
      return escaped;
    },
  );
}

function hasUnsafeSvgCss(css: string): boolean {
  const decoded = normalizeCssForInspection(css);
  if (UNSAFE_STYLE_TOKEN_REGEX.test(decoded)) return true;
  SVG_URL_FUNC_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SVG_URL_FUNC_REGEX.exec(decoded)) !== null) {
    const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!SAFE_SVG_FRAGMENT_REGEX.test(target)) return true;
  }
  return false;
}

function parseTagAttributes(rawAttrs: string): Array<{ name: string; value: string }> {
  const attrs: Array<{ name: string; value: string }> = [];
  let i = 0;
  while (i < rawAttrs.length) {
    while (i < rawAttrs.length && /[\s/]/.test(rawAttrs[i]!)) i += 1;
    if (i >= rawAttrs.length) break;
    const nameStart = i;
    while (i < rawAttrs.length && !/[\s=/>]/.test(rawAttrs[i]!)) i += 1;
    const name = rawAttrs.slice(nameStart, i);
    if (name === "") {
      i += 1;
      continue;
    }
    while (i < rawAttrs.length && /\s/.test(rawAttrs[i]!)) i += 1;
    let value = "";
    if (rawAttrs[i] === "=") {
      i += 1;
      while (i < rawAttrs.length && /\s/.test(rawAttrs[i]!)) i += 1;
      const quote = rawAttrs[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        while (i < rawAttrs.length && rawAttrs[i] !== quote) i += 1;
        value = rawAttrs.slice(valStart, i);
        if (i < rawAttrs.length) i += 1;
      } else {
        const valStart = i;
        while (i < rawAttrs.length && !/[\s>]/.test(rawAttrs[i]!)) i += 1;
        value = rawAttrs.slice(valStart, i);
      }
    }
    attrs.push({ name, value });
  }
  return attrs;
}

function findTagEnd(input: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start + 1; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Sanitizes a static SVG snippet for isolated `data:image/svg+xml` `<Image>` preview.
 * Strips active elements (`<script>`, `<foreignObject>`, frames, embeds, `<image>`),
 * inline `on*` event handlers, and non-fragment `href` / `xlink:href` / `url(...)` references.
 */
export function sanitizeStaticSvg(raw: string): SanitizedSvgResult {
  const strippedSet = new Set<string>();
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason: "SVG source is empty.",
      stripped: [],
    };
  }
  if (/<!\s*(?:doctype|entity)\b/i.test(trimmed)) {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason: "SVG contains DOCTYPE or ENTITY declarations; showing source.",
      stripped: ["doctype/entity"],
    };
  }

  const withoutCommentsAndPi = trimmed
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  if (!/^<svg(?=[\s/>])/i.test(withoutCommentsAndPi)) {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason: "Block does not start with a valid <svg> root element; showing source.",
      stripped: [],
    };
  }

  let out = "";
  let i = 0;
  let rootOpened = false;
  let rootClosed = false;
  let svgDepth = 0;
  let hasInnerContent = false;
  let skipTag: string | null = null;
  let skipDepth = 0;
  let pendingStyleAttrs: string | null = null;
  let pendingStyleBuf = "";

  while (i < withoutCommentsAndPi.length) {
    const ch = withoutCommentsAndPi[i]!;
    if (ch !== "<") {
      const nextLt = withoutCommentsAndPi.indexOf("<", i);
      const end = nextLt === -1 ? withoutCommentsAndPi.length : nextLt;
      const text = withoutCommentsAndPi.slice(i, end);
      if (pendingStyleAttrs !== null) {
        pendingStyleBuf += text;
      } else if (skipTag === null) {
        if (rootClosed) {
          if (text.trim() !== "") {
            return {
              svg: null,
              dataUrl: null,
              safe: false,
              reason: "Unexpected content outside the <svg> root; showing source.",
              stripped: Array.from(strippedSet),
            };
          }
        } else {
          if (text.trim() !== "" && svgDepth > 0) hasInnerContent = true;
          out += text;
        }
      }
      i = end;
      continue;
    }

    if (withoutCommentsAndPi.startsWith("<![CDATA[", i)) {
      const cdataEnd = withoutCommentsAndPi.indexOf("]]>", i + 9);
      if (cdataEnd === -1) {
        return {
          svg: null,
          dataUrl: null,
          safe: false,
          reason: "Unterminated CDATA section in SVG; showing source.",
          stripped: Array.from(strippedSet),
        };
      }
      const cdataBody = withoutCommentsAndPi.slice(i + 9, cdataEnd);
      if (pendingStyleAttrs !== null) {
        pendingStyleBuf += cdataBody;
      } else if (skipTag === null) {
        out += withoutCommentsAndPi.slice(i, cdataEnd + 3);
      }
      i = cdataEnd + 3;
      continue;
    }

    const tagEnd = findTagEnd(withoutCommentsAndPi, i);
    if (tagEnd === -1) {
      return {
        svg: null,
        dataUrl: null,
        safe: false,
        reason: "Malformed or incomplete SVG markup; showing source.",
        stripped: Array.from(strippedSet),
      };
    }

    const inner = withoutCommentsAndPi.slice(i + 1, tagEnd);
    i = tagEnd + 1;

    const isClosing = inner.startsWith("/");
    if (isClosing) {
      const nameMatch = /^\/\s*([A-Za-z][A-Za-z0-9_.:-]*)/.exec(inner);
      if (nameMatch === null) continue;
      const lowerName = nameMatch[1]!.toLowerCase();

      if (pendingStyleAttrs !== null) {
        if (lowerName === "style") {
          if (hasUnsafeSvgCss(pendingStyleBuf)) {
            strippedSet.add("unsafe style");
          } else {
            const styleBody = /[<&]/.test(pendingStyleBuf)
              ? `<![CDATA[${pendingStyleBuf.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`
              : pendingStyleBuf;
            out += `<style${pendingStyleAttrs}>${styleBody}</style>`;
            hasInnerContent = true;
          }
          pendingStyleAttrs = null;
          pendingStyleBuf = "";
        } else {
          pendingStyleBuf += `</${nameMatch[1]!}>`;
        }
        continue;
      }

      if (skipTag !== null) {
        if (lowerName === skipTag) {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = null;
        }
        continue;
      }

      if (rootClosed) continue;
      if (lowerName === "svg") {
        svgDepth -= 1;
        out += `</${nameMatch[1]!}>`;
        if (svgDepth === 0) rootClosed = true;
      } else {
        out += `</${nameMatch[1]!}>`;
      }
      continue;
    }

    // Opening or self-closing tag.
    if (inner.startsWith("!")) {
      strippedSet.add("declaration");
      continue;
    }

    const openMatch = /^([A-Za-z][A-Za-z0-9_.:-]*)([\s\S]*)$/.exec(inner);
    if (openMatch === null) continue;
    const rawTagName = openMatch[1]!;
    const lowerTag = rawTagName.toLowerCase();
    let rest = openMatch[2] ?? "";
    const selfClosing = /\/\s*$/.test(rest);
    if (selfClosing) {
      rest = rest.replace(/\/\s*$/, "");
    }

    if (pendingStyleAttrs !== null) {
      pendingStyleBuf += `<${inner}>`;
      continue;
    }

    if (skipTag !== null) {
      if (lowerTag === skipTag && !selfClosing) skipDepth += 1;
      continue;
    }

    if (rootClosed) {
      return {
        svg: null,
        dataUrl: null,
        safe: false,
        reason: "Unexpected elements outside the <svg> root; showing source.",
        stripped: Array.from(strippedSet),
      };
    }

    if (FORBIDDEN_SVG_TAGS.has(lowerTag)) {
      strippedSet.add(lowerTag);
      if (!selfClosing) {
        skipTag = lowerTag;
        skipDepth = 1;
      }
      continue;
    }

    const parsedAttrs = parseTagAttributes(rest);
    const cleanedAttrs: string[] = [];
    let hasXmlns = false;
    let hasWidth = false;
    let hasHeight = false;
    let viewBoxValue: string | null = null;

    for (const attr of parsedAttrs) {
      const lowerAttr = attr.name.toLowerCase();
      if (lowerAttr.startsWith("on")) {
        strippedSet.add("event handler");
        continue;
      }
      if (FORBIDDEN_SVG_ATTRS.has(lowerAttr)) {
        strippedSet.add(lowerAttr);
        continue;
      }
      const decodedVal = decodeBasicXmlEntities(attr.value);
      if (lowerAttr === "href" || lowerAttr === "xlink:href") {
        const refCandidate = normalizeSchemeCandidate(decodedVal);
        if (lowerTag === "a" || !SAFE_SVG_FRAGMENT_REGEX.test(refCandidate)) {
          strippedSet.add("external/unsafe URL");
          continue;
        }
        cleanedAttrs.push(`${attr.name}="${escapeXmlAttr(decodedVal.trim())}"`);
        continue;
      }
      if (lowerAttr === "style") {
        if (hasUnsafeSvgCss(decodedVal)) {
          strippedSet.add("unsafe style");
          continue;
        }
        cleanedAttrs.push(`${attr.name}="${escapeXmlAttr(decodedVal)}"`);
        continue;
      }
      if (hasUnsafeSvgCss(decodedVal)) {
        strippedSet.add("external/unsafe url()");
        continue;
      }
      if (lowerAttr === "xmlns") hasXmlns = true;
      if (lowerAttr === "width") hasWidth = true;
      if (lowerAttr === "height") hasHeight = true;
      if (lowerAttr === "viewbox") viewBoxValue = decodedVal;
      cleanedAttrs.push(`${attr.name}="${escapeXmlAttr(decodedVal)}"`);
    }

    const isRootSvg = !rootOpened && lowerTag === "svg";
    if (isRootSvg) {
      rootOpened = true;
      if (!hasXmlns) {
        cleanedAttrs.unshift('xmlns="http://www.w3.org/2000/svg"');
      }
      if (!hasWidth && !hasHeight && viewBoxValue !== null) {
        const vb = VIEWBOX_REGEX.exec(viewBoxValue);
        if (vb !== null) {
          const w = Number.parseFloat(vb[1]!);
          const h = Number.parseFloat(vb[2]!);
          if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
            cleanedAttrs.push(`width="${vb[1]!}"`, `height="${vb[2]!}"`);
          }
        }
      }
    }

    const attrStr = cleanedAttrs.length > 0 ? ` ${cleanedAttrs.join(" ")}` : "";

    if (lowerTag === "style") {
      if (selfClosing) continue;
      pendingStyleAttrs = attrStr;
      pendingStyleBuf = "";
      continue;
    }

    if (lowerTag === "svg") {
      if (selfClosing) {
        out += `<${rawTagName}${attrStr} />`;
        if (svgDepth === 0) rootClosed = true;
      } else {
        svgDepth += 1;
        out += `<${rawTagName}${attrStr}>`;
      }
    } else {
      hasInnerContent = true;
      out += selfClosing
        ? `<${rawTagName}${attrStr} />`
        : `<${rawTagName}${attrStr}>`;
    }
  }

  if (pendingStyleAttrs !== null) {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason: "Unclosed <style> element in SVG; showing source.",
      stripped: Array.from(strippedSet),
    };
  }
  if (!rootOpened || !rootClosed || svgDepth !== 0) {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason: "Incomplete or unbalanced <svg> markup; showing source.",
      stripped: Array.from(strippedSet),
    };
  }
  const stripped = Array.from(strippedSet);
  if (!hasInnerContent) {
    return {
      svg: null,
      dataUrl: null,
      safe: false,
      reason:
        stripped.length > 0
          ? `No safe static SVG content remained after stripping ${stripped.join(", ")}.`
          : "SVG contains no visible elements to preview.",
      stripped,
    };
  }

  const sanitizedSvg = out.trim();
  return {
    svg: sanitizedSvg,
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`,
    safe: true,
    reason: null,
    stripped,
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

export function computeInlineMarkdownImageSize(
  natural: { width: number; height: number } | null,
  maxWidth = INLINE_MARKDOWN_IMAGE_MAX_WIDTH,
  maxHeight = INLINE_MARKDOWN_IMAGE_MAX_HEIGHT,
): { width: number; height: number } | null {
  if (
    natural === null ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return null;
  }
  const scale = Math.min(1, maxWidth / natural.width, maxHeight / natural.height);
  return {
    width: Math.max(1, Math.round(natural.width * scale)),
    height: Math.max(1, Math.round(natural.height * scale)),
  };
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

export interface MarkdownImageEmbed {
  readonly alt: string;
  readonly target: string;
  readonly title?: string;
}

export interface MarkdownPreviewImage {
  url: string;
  alt: string;
  path?: string;
  attachmentId?: string;
}

export type ResolvedMarkdownImage =
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "data"; readonly url: string }
  | { readonly kind: "attachment"; readonly attachmentId: string; readonly url: string }
  | { readonly kind: "workspace"; readonly path: string; readonly url: string }
  | { readonly kind: "loading"; readonly path: string }
  | { readonly kind: "blocked"; readonly reason: string; readonly target: string };

const SAFE_DATA_IMAGE_REGEX =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/i;
const ATTACHMENT_API_PREFIX_REGEX = /^\/api\/attachments(?:\/|$|\?|#)/i;
const SAFE_ATTACHMENT_API_PATH_REGEX =
  /^\/api\/attachments\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;

/**
 * Returns `true` when `raw` targets the `/api/attachments` route (valid or malformed),
 * preventing callers from falling through to workspace filesystem lookups.
 */
export function isAttachmentApiPath(raw: string): boolean {
  return ATTACHMENT_API_PREFIX_REGEX.test(raw.trim());
}

/**
 * Matches a strict same-origin `/api/attachments/<id>` path aligned with the server's
 * `is_valid_attachment_id` rules (no `..`, dots, query string, fragment, or extra segments).
 */
export function parseAttachmentApiPath(raw: string): string | null {
  const match = SAFE_ATTACHMENT_API_PATH_REGEX.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * Extracts inline Markdown image embeds `![alt](target "optional title")`,
 * skipping fenced code blocks (`` ``` `` / `~~~`) and inline code spans.
 */
export function extractMarkdownImages(markdown: string): MarkdownImageEmbed[] {
  const results: MarkdownImageEmbed[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence: { marker: "`" | "~"; len: number } | null = null;

  for (const line of lines) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const seq = fenceMatch[1]!;
      const marker = seq[0] as "`" | "~";
      if (inFence === null) {
        inFence = { marker, len: seq.length };
        continue;
      }
      if (inFence.marker === marker && seq.length >= inFence.len && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
        inFence = null;
        continue;
      }
    }
    if (inFence !== null) continue;

    // Scan line outside inline code spans.
    let i = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        let tickLen = 1;
        while (i + tickLen < line.length && line[i + tickLen] === "`") tickLen += 1;
        const closeIdx = line.indexOf("`".repeat(tickLen), i + tickLen);
        i = closeIdx === -1 ? i + tickLen : closeIdx + tickLen;
        continue;
      }
      if (line[i] === "!" && line[i + 1] === "[") {
        // Parse [alt]
        let altEnd = i + 2;
        let depth = 1;
        while (altEnd < line.length && depth > 0) {
          if (line[altEnd] === "\\") {
            altEnd += 2;
            continue;
          }
          if (line[altEnd] === "[") depth += 1;
          else if (line[altEnd] === "]") depth -= 1;
          if (depth > 0) altEnd += 1;
        }
        if (depth === 0 && line[altEnd + 1] === "(") {
          const alt = line.slice(i + 2, altEnd);
          let cursor = altEnd + 2;
          while (cursor < line.length && line[cursor] === " ") cursor += 1;
          let target = "";
          let title: string | undefined;
          let valid = false;

          if (line[cursor] === "<") {
            const closeAngle = line.indexOf(">", cursor + 1);
            if (closeAngle !== -1) {
              target = line.slice(cursor + 1, closeAngle).trim();
              cursor = closeAngle + 1;
              valid = true;
            }
          } else {
            let parenDepth = 0;
            const start = cursor;
            while (cursor < line.length) {
              const ch = line[cursor]!;
              if (ch === "\\") {
                cursor += 2;
                continue;
              }
              if (ch === "(") parenDepth += 1;
              else if (ch === ")") {
                if (parenDepth === 0) break;
                parenDepth -= 1;
              } else if (/\s/.test(ch) && parenDepth === 0) {
                break;
              }
              cursor += 1;
            }
            target = line.slice(start, cursor).trim();
            valid = target.length > 0;
          }

          if (valid) {
            while (cursor < line.length && line[cursor] === " ") cursor += 1;
            if (line[cursor] === '"' || line[cursor] === "'") {
              const quote = line[cursor]!;
              const closeQuote = line.indexOf(quote, cursor + 1);
              if (closeQuote !== -1) {
                title = line.slice(cursor + 1, closeQuote);
                cursor = closeQuote + 1;
                while (cursor < line.length && line[cursor] === " ") cursor += 1;
              }
            }
            if (line[cursor] === ")" && target.length > 0) {
              results.push(title !== undefined ? { alt, target, title } : { alt, target });
              i = cursor + 1;
              continue;
            }
          }
        }
      }
      i += 1;
    }
  }

  return results;
}

function normalizePosixPathSegments(raw: string): string[] | null {
  const normalized = raw.replace(/\\/g, "/");
  const out: string[] = [];
  for (const seg of normalized.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

function normalizeAbsoluteLocalPath(raw: string): string | null {
  const normalized = raw.replace(/\\/g, "/");
  // Reject UNC/network paths (`//host/...`) and any `..` traversal segment.
  if (normalized.startsWith("//")) return null;
  const isPosix = normalized.startsWith("/");
  const driveMatch = /^([A-Za-z]:)\//.exec(normalized);
  if (!isPosix && driveMatch === null) return null;
  const prefix = isPosix ? "/" : `${driveMatch![1]}/`;
  const rest = normalized.slice(prefix.length);
  const out: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    out.push(seg);
  }
  if (out.length === 0) return null;
  return `${prefix}${out.join("/")}`;
}

function stripFileUrlPrefix(raw: string): { readonly kind: "local"; readonly path: string } | { readonly kind: "network" } | null {
  if (!/^file:\/\//i.test(raw)) return null;
  let rest = raw.slice("file://".length);
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice("localhost".length);
  } else if (!rest.startsWith("/")) {
    // Reject non-local authorities such as `file://host/share/file.png`.
    return { kind: "network" };
  }
  // Windows file:///C:/... -> C:/...
  if (/^\/[A-Za-z]:\//.test(rest)) {
    rest = rest.slice(1);
  }
  try {
    return { kind: "local", path: decodeURIComponent(rest) };
  } catch {
    return { kind: "local", path: rest };
  }
}

export interface ResolveMarkdownImageOptions {
  readonly workspaceRoot?: string | null;
  readonly resolveAttachmentUrl?: (attachmentId: string) => string | null;
  readonly resolveAttachmentState?: (attachmentId: string) => {
    readonly status: "ready" | "loading" | "error" | "unavailable";
    readonly url: string | null;
  };
  readonly resolveWorkspaceFileUrl?: (filePath: string) => string | null;
  readonly resolveWorkspaceFileState?: (filePath: string) => {
    readonly status: "ready" | "loading" | "error" | "unavailable";
    readonly url: string | null;
  };
}

/**
 * Resolves a Markdown image `target` into a safe displayable URL or a blocked reason.
 * - `https://` / `http://`: allowed directly.
 * - safe raster `data:image/...;base64,...`: allowed directly.
 * - strict same-origin `/api/attachments/<id>`: resolved through the attachment loader
 *   (malformed/traversal/query-smuggled `/api/attachments/...` paths are always blocked).
 * - `file:///...`, absolute local path, or workspace-relative path:
 *   - Relative paths reject `..` traversal escaping the workspace root.
 *   - Absolute local paths outside `workspaceRoot` are allowed (without `..` traversal
 *     or UNC/network paths); the server enforces auth and blocks server-internal files.
 */
export function resolveMarkdownImageTarget(
  target: string,
  options: ResolveMarkdownImageOptions = {},
): ResolvedMarkdownImage {
  const trimmed = target.trim();
  if (trimmed === "") {
    return { kind: "blocked", reason: "Empty image source", target };
  }

  // Strip fragment/query only when handling local paths; preserve verbatim for http(s).
  const scheme = extractUrlScheme(trimmed);
  if (scheme === "https:" || scheme === "http:") {
    return { kind: "external", url: trimmed };
  }
  if (scheme === "data:") {
    if (SAFE_DATA_IMAGE_REGEX.test(trimmed)) {
      return { kind: "data", url: trimmed };
    }
    return { kind: "blocked", reason: "Unsupported data URI image", target: trimmed };
  }

  if (isAttachmentApiPath(trimmed)) {
    const attachmentId = parseAttachmentApiPath(trimmed);
    if (attachmentId === null) {
      return { kind: "blocked", reason: "Invalid attachment image path", target: trimmed };
    }
    const resolveAttState = options.resolveAttachmentState;
    const resolveAttUrl = options.resolveAttachmentUrl;
    if (resolveAttState !== undefined) {
      const state = resolveAttState(attachmentId);
      if (state.status === "loading") {
        return { kind: "loading", path: trimmed };
      }
      if (state.status === "ready" && state.url !== null && state.url.trim() !== "") {
        return { kind: "attachment", attachmentId, url: state.url };
      }
      return { kind: "blocked", reason: "Attachment media unavailable", target: trimmed };
    }
    if (resolveAttUrl !== undefined) {
      const url = resolveAttUrl(attachmentId);
      if (url !== null && url.trim() !== "") {
        return { kind: "attachment", attachmentId, url };
      }
    }
    return { kind: "blocked", reason: "Attachment media unavailable", target: trimmed };
  }

  let candidate = trimmed;
  const fromFileUrl = stripFileUrlPrefix(trimmed);
  if (fromFileUrl !== null) {
    if (fromFileUrl.kind === "network") {
      return { kind: "blocked", reason: "Blocked network file URL", target: trimmed };
    }
    candidate = fromFileUrl.path;
  } else if (scheme !== null && !/^[a-z]:$/i.test(scheme)) {
    return { kind: "blocked", reason: `Blocked scheme ${scheme}`, target: trimmed };
  }

  // Drop query/hash on local file paths if present.
  const localPath = candidate.split(/[?#]/, 1)[0] ?? "";
  if (localPath === "" || localPath.includes("\0")) {
    return { kind: "blocked", reason: "Invalid local image path", target: trimmed };
  }
  if (localPath.startsWith("//") || localPath.startsWith("\\\\")) {
    return { kind: "blocked", reason: "Blocked network path", target: trimmed };
  }

  const resolveFileState = options.resolveWorkspaceFileState;
  const resolveFileUrl = options.resolveWorkspaceFileUrl;
  if (resolveFileState === undefined && resolveFileUrl === undefined) {
    return { kind: "blocked", reason: "Workspace media unavailable", target: trimmed };
  }

  const isAbsolute = localPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(localPath);
  let resolvedPath: string;

  if (isAbsolute) {
    const normalizedAbs = normalizeAbsoluteLocalPath(localPath);
    if (normalizedAbs === null) {
      return { kind: "blocked", reason: "Path traversal not allowed", target: trimmed };
    }
    const rootRaw = (options.workspaceRoot ?? "").trim();
    if (rootRaw !== "") {
      const rootNorm = rootRaw.replace(/\\/g, "/").replace(/\/+$/, "");
      if (normalizedAbs.startsWith(`${rootNorm}/`)) {
        const segments = normalizePosixPathSegments(normalizedAbs.slice(rootNorm.length + 1));
        resolvedPath = segments !== null && segments.length > 0 ? segments.join("/") : normalizedAbs;
      } else {
        resolvedPath = normalizedAbs;
      }
    } else {
      resolvedPath = normalizedAbs;
    }
  } else {
    const segments = normalizePosixPathSegments(localPath);
    if (segments === null || segments.length === 0) {
      return { kind: "blocked", reason: "Path escapes workspace", target: trimmed };
    }
    resolvedPath = segments.join("/");
  }

  if (resolveFileState !== undefined) {
    const state = resolveFileState(resolvedPath);
    if (state.status === "loading") {
      return { kind: "loading", path: resolvedPath };
    }
    if (state.status === "ready" && state.url !== null && state.url.trim() !== "") {
      return { kind: "workspace", path: resolvedPath, url: state.url };
    }
    return { kind: "blocked", reason: "Workspace media unavailable", target: trimmed };
  }

  const url = resolveFileUrl!(resolvedPath);
  if (url === null || url.trim() === "") {
    return { kind: "blocked", reason: "Workspace media unavailable", target: trimmed };
  }
  return { kind: "workspace", path: resolvedPath, url };
}

function isMatchingColorSwatch(node: TextViewInline | undefined, color: string): boolean {
  return (
    node !== undefined &&
    node.type === "custom" &&
    node.name === COLOR_SWATCH_CUSTOM_NAME &&
    node.attributes?.color === color
  );
}

function injectSwatchesIntoInlines(
  nodes: readonly TextViewInline[],
  inLink = false,
): TextViewInline[] {
  let changed = false;
  const out: TextViewInline[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    switch (node.type) {
      case "code": {
        out.push(node);
        const color = parseCssColorLiteral(node.code);
        const next = nodes[i + 1];
        const alreadySwatched =
          next !== undefined &&
          next.type === "custom" &&
          next.name === COLOR_SWATCH_CUSTOM_NAME;
        if (color !== null && !alreadySwatched) {
          out.push({
            type: "custom",
            name: COLOR_SWATCH_CUSTOM_NAME,
            attributes: { color, raw: node.code },
          });
          changed = true;
        }
        break;
      }
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small": {
        const content = injectSwatchesIntoInlines(node.content, inLink);
        if (content !== node.content) {
          changed = true;
          out.push({ ...node, content });
        } else {
          out.push(node);
        }
        break;
      }
      case "highlight":
      case "textStyle": {
        const content = injectSwatchesIntoInlines(node.content, inLink);
        if (content !== node.content) {
          changed = true;
          out.push({ ...node, content });
        } else {
          out.push(node);
        }
        break;
      }
      case "link": {
        const content = injectSwatchesIntoInlines(node.content, true);
        if (content !== node.content) {
          changed = true;
          out.push({ ...node, content });
        } else {
          out.push(node);
        }
        break;
      }
      case "custom": {
        const nextContent =
          node.content !== undefined
            ? injectSwatchesIntoInlines(node.content, inLink)
            : undefined;
        const nextChildren =
          node.children !== undefined ? injectSwatchesIntoBlocks(node.children) : undefined;
        if (nextContent !== node.content || nextChildren !== node.children) {
          changed = true;
          out.push({
            ...node,
            ...(nextContent !== undefined ? { content: nextContent } : {}),
            ...(nextChildren !== undefined ? { children: nextChildren } : {}),
          });
        } else {
          out.push(node);
        }
        break;
      }
      case "text": {
        if (inLink || !node.text.includes("#")) {
          out.push(node);
          break;
        }
        const matches = findBareHexColorMatches(node.text);
        if (matches.length === 0) {
          out.push(node);
          break;
        }
        const next = nodes[i + 1];
        let cursor = 0;
        let nodeChanged = false;
        for (const match of matches) {
          const alreadySwatched =
            match.end === node.text.length && isMatchingColorSwatch(next, match.color);
          if (alreadySwatched) continue;
          nodeChanged = true;
          out.push({ type: "text", text: node.text.slice(cursor, match.end) });
          out.push({
            type: "custom",
            name: COLOR_SWATCH_CUSTOM_NAME,
            attributes: { color: match.color, raw: match.raw },
          });
          cursor = match.end;
        }
        if (!nodeChanged) {
          out.push(node);
          break;
        }
        if (cursor < node.text.length) {
          out.push({ type: "text", text: node.text.slice(cursor) });
        }
        changed = true;
        break;
      }
      case "image":
      case "math":
      case "keyboard":
      case "break":
      case "footnoteReference":
        out.push(node);
        break;
    }
  }

  return changed ? out : (nodes as TextViewInline[]);
}

function injectSwatchesIntoListItems(items: readonly TextViewListItem[]): TextViewListItem[] {
  let changed = false;
  const out = items.map((item) => {
    const children = injectSwatchesIntoBlocks(item.children);
    if (children === item.children) return item;
    changed = true;
    return { ...item, children };
  });
  return changed ? out : (items as TextViewListItem[]);
}

function injectSwatchesIntoTable(table: TextViewTable): TextViewTable {
  let changed = false;
  const head = table.head.map((cell) => {
    const content = injectSwatchesIntoInlines(cell.content);
    if (content === cell.content) return cell;
    changed = true;
    return { ...cell, content };
  });
  const rows = table.rows?.map((row) =>
    row.map((cell) => {
      const content = injectSwatchesIntoInlines(cell.content);
      if (content === cell.content) return cell;
      changed = true;
      return { ...cell, content };
    }),
  );
  if (!changed) return table;
  return {
    ...table,
    head,
    ...(rows !== undefined ? { rows } : {}),
  };
}

function injectSwatchesIntoBlocks(blocks: readonly TextViewBlock[]): TextViewBlock[] {
  let changed = false;
  const out = blocks.map((block): TextViewBlock => {
    switch (block.type) {
      case "paragraph":
      case "heading": {
        const content = injectSwatchesIntoInlines(block.content);
        if (content === block.content) return block;
        changed = true;
        return { ...block, content };
      }
      case "blockquote": {
        const children = injectSwatchesIntoBlocks(block.children);
        if (children === block.children) return block;
        changed = true;
        return { ...block, children };
      }
      case "list": {
        const items = injectSwatchesIntoListItems(block.items);
        if (items === block.items) return block;
        changed = true;
        return { ...block, items };
      }
      case "table": {
        const nextTable = injectSwatchesIntoTable(block);
        if (nextTable === block) return block;
        changed = true;
        return { ...nextTable, type: "table" };
      }
      case "details": {
        const summary = injectSwatchesIntoInlines(block.summary);
        const children = injectSwatchesIntoBlocks(block.children);
        if (summary === block.summary && children === block.children) return block;
        changed = true;
        return { ...block, summary, children };
      }
      case "custom": {
        const content =
          block.content !== undefined ? injectSwatchesIntoInlines(block.content) : undefined;
        const children =
          block.children !== undefined ? injectSwatchesIntoBlocks(block.children) : undefined;
        if (content === block.content && children === block.children) return block;
        changed = true;
        return {
          ...block,
          ...(content !== undefined ? { content } : {}),
          ...(children !== undefined ? { children } : {}),
        };
      }
      case "codeBlock":
      case "math":
      case "rule":
        return block;
    }
  });
  return changed ? out : (blocks as TextViewBlock[]);
}

/**
 * Inserts an inline `{ type: "custom", name: "color-swatch", attributes: { color, raw } }`
 * node immediately after every inline code span whose content is a valid CSS color literal,
 * and after every standalone 6/8-digit hex color literal in plain text nodes outside links.
 * Fenced code blocks and short issue refs (like `#414`) are never touched.
 */
export function injectInlineColorSwatches(doc: TextViewDocument): TextViewDocument {
  const blocks = injectSwatchesIntoBlocks(doc.blocks);
  let footnotesChanged = false;
  const footnotes: TextViewFootnote[] | undefined = doc.footnotes?.map((footnote) => {
    const children = injectSwatchesIntoBlocks(footnote.children);
    if (children === footnote.children) return footnote;
    footnotesChanged = true;
    return { ...footnote, children };
  });
  if (blocks === doc.blocks && !footnotesChanged) return doc;
  return {
    blocks,
    ...(footnotes !== undefined ? { footnotes } : {}),
  };
}
