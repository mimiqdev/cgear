import type { TextViewDocument } from "nsh/base";
import { describe, expect, test } from "nsh/test";

import {
  analyzeUntrustedHtml,
  clampHtmlPreviewZoom,
  classifyCodeBlockKind,
  codeBlockTextForCopy,
  extractFenceTitle,
  formatBlockedImagePlaceholder,
  formatHtmlIsolationSummary,
  formatZoomPercent,
  HTML_PREVIEW_MAX_ZOOM,
  HTML_PREVIEW_MIN_ZOOM,
  isSafeMarkdownLinkUrl,
  isSafePreviewCssColor,
  normalizeCodeLanguage,
  resolveCodeBlockDisplayMeta,
  resolveHtmlPreviewLayout,
  sanitizeHtmlDocument,
  stepHtmlPreviewZoom,
} from "./markdownExtensions";

describe("markdownExtensions pure logic", () => {
  test("normalizes code block languages and extracts upstream-compatible fence titles", () => {
    expect(normalizeCodeLanguage("TypeScript")).toBe("typescript");
    expect(normalizeCodeLanguage("  rust title=main.rs ")).toBe("rust");
    expect(normalizeCodeLanguage("")).toBe("text");
    expect(normalizeCodeLanguage(undefined)).toBe("text");

    expect(extractFenceTitle('title="src/app.tsx"')).toBe("src/app.tsx");
    expect(extractFenceTitle("file='demo.html'")).toBe("demo.html");
    expect(extractFenceTitle("filename=index.html")).toBe("index.html");
    expect(extractFenceTitle("src/ui/Timeline.tsx")).toBe("src/ui/Timeline.tsx");
    expect(extractFenceTitle(".github/workflows/ci.yml")).toBe(".github/workflows/ci.yml");
    expect(extractFenceTitle("(Next.js 15) $1.5M")).toBeNull();
    expect(extractFenceTitle("")).toBeNull();
  });

  test("classifies code block kinds and gates HTML preview on completed non-empty fences", () => {
    expect(classifyCodeBlockKind("mermaid")).toBe("mermaid");
    expect(classifyCodeBlockKind("mmd")).toBe("mermaid");
    expect(classifyCodeBlockKind("html")).toBe("html");
    expect(classifyCodeBlockKind("HTM")).toBe("html");
    expect(classifyCodeBlockKind("xhtml")).toBe("html");
    expect(classifyCodeBlockKind("svg")).toBe("svg");
    expect(classifyCodeBlockKind("rust")).toBe("code");

    const streamingHtml = resolveCodeBlockDisplayMeta(
      { language: "html", meta: 'title="card.html"', code: "<p>hi</p>\n" },
      true,
    );
    expect(streamingHtml.canPreviewHtml).toBe(false);
    expect(streamingHtml.fenceTitle).toBe("card.html");
    expect(streamingHtml.codeForCopy).toBe("<p>hi</p>");

    const completeHtml = resolveCodeBlockDisplayMeta(
      { language: "html", meta: "", code: "<p>hi</p>\n" },
      false,
    );
    expect(completeHtml.canPreviewHtml).toBe(true);
    expect(completeHtml.codeForCopy).toBe("<p>hi</p>");

    const emptyHtml = resolveCodeBlockDisplayMeta(
      { language: "html", code: "   \n" },
      false,
    );
    expect(emptyHtml.canPreviewHtml).toBe(false);

    expect(codeBlockTextForCopy("line1\nline2\n")).toBe("line1\nline2");
    expect(codeBlockTextForCopy("no-newline")).toBe("no-newline");
  });

  test("blocks unsafe Markdown link schemes including control-character obfuscation", () => {
    expect(isSafeMarkdownLinkUrl("https://example.com/docs")).toBe(true);
    expect(isSafeMarkdownLinkUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isSafeMarkdownLinkUrl("#section-1")).toBe(true);
    expect(isSafeMarkdownLinkUrl("src/ui/Timeline.tsx")).toBe(true);

    expect(isSafeMarkdownLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeMarkdownLinkUrl("JaVa\tScRiPt:alert(1)")).toBe(false);
    expect(isSafeMarkdownLinkUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeMarkdownLinkUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeMarkdownLinkUrl("blob:https://example.com/id")).toBe(false);
    expect(isSafeMarkdownLinkUrl("   ")).toBe(false);
  });

  test("validates safe CSS colors for HTML preview text styles", () => {
    expect(isSafePreviewCssColor("#fff")).toBe(true);
    expect(isSafePreviewCssColor("#2563eb")).toBe(true);
    expect(isSafePreviewCssColor("rgb(37, 99, 235)")).toBe(true);
    expect(isSafePreviewCssColor("crimson")).toBe(true);

    expect(isSafePreviewCssColor("url(https://evil.test/x)")).toBe(false);
    expect(isSafePreviewCssColor("expression(alert(1))")).toBe(false);
    expect(isSafePreviewCssColor("red; background:url(x)")).toBe(false);
    expect(isSafePreviewCssColor(undefined)).toBe(false);
  });

  test("sanitizes HTML AST by removing active links, images, unsafe colors, and custom payloads", () => {
    const raw =
      '<script>alert(1)</script><style>body{color:red}</style><iframe src="https://evil.test"></iframe>' +
      '<p onclick="evil()">Hi <a href="file:///etc/passwd">secret</a></p>' +
      '<img src="https://evil.test/pixel.png" alt="tracker">' +
      '<svg onload="evil()"></svg>';

    const doc: TextViewDocument = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hi " },
            {
              type: "link",
              url: "file:///etc/passwd",
              content: [{ type: "text", text: "secret" }],
            },
            { type: "text", text: " " },
            { type: "image", src: "https://evil.test/pixel.png", alt: "tracker" },
            {
              type: "textStyle",
              color: "url(https://evil.test/bg)",
              content: [{ type: "text", text: "styled" }],
            },
            {
              type: "textStyle",
              color: "#2563eb",
              content: [{ type: "text", text: "blue" }],
            },
          ],
        },
        {
          type: "custom",
          name: "rawWidget",
          attributes: { onclick: "alert(1)" },
          text: "safe text",
        },
      ],
    };

    const result = sanitizeHtmlDocument(doc, raw);
    expect(result.blockedLinks).toBe(1);
    expect(result.blockedImages).toBe(1);
    expect(result.strippedColors).toBe(1);
    expect(result.hasVisibleContent).toBe(true);
    expect(result.defaultMode).toBe("preview");

    const para = result.document.blocks[0];
    expect(para?.type).toBe("paragraph");
    if (para?.type === "paragraph") {
      expect(para.content.some((node) => node.type === "link")).toBe(false);
      expect(para.content.some((node) => node.type === "image")).toBe(false);
      expect(para.content[1]).toEqual({
        type: "underline",
        content: [{ type: "text", text: "secret" }],
      });
      expect(para.content[3]).toEqual({
        type: "code",
        code: "[Image blocked: tracker]",
      });
      expect(para.content[4]).toEqual({ type: "text", text: "styled" });
      expect(para.content[5]).toEqual({
        type: "textStyle",
        color: "#2563eb",
        content: [{ type: "text", text: "blue" }],
      });
    }

    expect(result.document.blocks[1]).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "safe text" }],
    });

    const risks = analyzeUntrustedHtml(raw);
    expect(risks.scriptTags).toBe(1);
    expect(risks.styleTags).toBe(1);
    expect(risks.embeddedFrames).toBe(1);
    expect(risks.eventHandlers).toBe(2);
    expect(risks.svgTags).toBe(1);
    expect(risks.externalUrls).toBe(2);
    expect(risks.localFileUrls).toBe(1);
    expect(formatHtmlIsolationSummary(result)).toContain("1 script");
    expect(formatHtmlIsolationSummary(result)).toContain("1 image");
    expect(formatHtmlIsolationSummary(result)).toContain("1 link");
    expect(formatBlockedImagePlaceholder("", "file:///etc/hosts")).toBe("[Image blocked: file]");
  });

  test("defaults empty sanitized HTML to source mode and clamps preview zoom 25%–200%", () => {
    const empty = sanitizeHtmlDocument({ blocks: [] }, "<script>alert(1)</script>");
    expect(empty.hasVisibleContent).toBe(false);
    expect(empty.defaultMode).toBe("source");
    expect(empty.risks.scriptTags).toBe(1);

    expect(clampHtmlPreviewZoom(0.1)).toBe(HTML_PREVIEW_MIN_ZOOM);
    expect(clampHtmlPreviewZoom(3.5)).toBe(HTML_PREVIEW_MAX_ZOOM);
    expect(clampHtmlPreviewZoom(Number.NaN)).toBe(1);
    expect(stepHtmlPreviewZoom(0.5, -1)).toBe(0.25);
    expect(stepHtmlPreviewZoom(0.25, -1)).toBe(0.25);
    expect(stepHtmlPreviewZoom(1.75, 1)).toBe(2);
    expect(stepHtmlPreviewZoom(2, 1)).toBe(2);
    expect(formatZoomPercent(0.25)).toBe("25%");
    expect(formatZoomPercent(2)).toBe("200%");
    expect(resolveHtmlPreviewLayout(0.5)).toEqual({ width: 340, fontSize: 10, lineHeight: 16 });
    expect(resolveHtmlPreviewLayout(2)).toEqual({ width: 1360, fontSize: 28, lineHeight: 43 });
  });
});
