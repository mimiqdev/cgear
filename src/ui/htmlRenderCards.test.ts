import { expect, test } from "nsh/test";

import {
  detectHtmlRenderToolKind,
  formatConsoleSummary,
  formatViewportBadge,
  isHtmlRenderImageCard,
  parseHtmlRenderCard,
  resolveInlinePreviewHeight,
} from "./htmlRenderCards";

test("detectHtmlRenderToolKind matches direct, prefixed, and wrapped tool_call names", () => {
  expect(detectHtmlRenderToolKind("html_render")).toBe("html_render");
  expect(detectHtmlRenderToolKind("html_preview")).toBe("html_preview");
  expect(detectHtmlRenderToolKind("mcp__cgear__html_render")).toBe("html_render");
  expect(detectHtmlRenderToolKind("cgear:html_preview")).toBe("html_preview");
  expect(
    detectHtmlRenderToolKind("tool_call", { name: "html_render", arguments: {} }),
  ).toBe("html_render");
  expect(detectHtmlRenderToolKind("bash", { command: "ls" })).toBeNull();
});

test("parseHtmlRenderCard extracts structured metadata from html_render output", () => {
  const card = parseHtmlRenderCard({
    toolName: "html_render",
    status: "completed",
    input: { title: "Latency Chart" },
    output: {
      previewId: "prev-1",
      attachmentId: "att-123",
      attachmentUrl: "/api/attachments/att-123",
      imagePath: "/tmp/cgear/att-123.png",
      width: 800,
      height: 600,
      contentHeight: 740,
      byteLength: 42100,
      consoleMessages: [
        "[warn] Font fallback used",
        { level: "error", message: "ReferenceError: x is not defined" },
        "Rendered ok",
      ],
    },
  });

  expect(card).not.toBeNull();
  expect(card!.toolKind).toBe("html_render");
  expect(card!.attachmentId).toBe("att-123");
  expect(card!.attachmentUrl).toBe("/api/attachments/att-123");
  expect(card!.previewId).toBe("prev-1");
  expect(card!.title).toBe("Latency Chart");
  expect(card!.width).toBe(800);
  expect(card!.height).toBe(600);
  expect(card!.contentHeight).toBe(740);
  expect(card!.imagePath).toBe("/tmp/cgear/att-123.png");
  expect(card!.byteLength).toBe(42100);
  expect(card!.warningCount).toBe(1);
  expect(card!.errorCount).toBe(1);
  expect(card!.consoleMessages).toHaveLength(3);
  expect(isHtmlRenderImageCard(card!)).toBe(true);
  expect(formatViewportBadge(card!.width, card!.height)).toBe("800×600");
  expect(formatConsoleSummary(card!)).toBe("1 error · 1 warning");
});

test("parseHtmlRenderCard parses MCP text-wrapped JSON and html_preview metadata", () => {
  const card = parseHtmlRenderCard({
    toolName: "mcp__cgear__html_preview",
    status: "completed",
    output: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            previewId: "prev-html",
            attachmentId: "prev-html",
            attachmentUrl: "/api/attachments/prev-html",
            title: "Dashboard Mock",
            width: 1024,
            height: 768,
            byteLength: 2048,
            ready: true,
          }),
        },
      ],
    },
  });

  expect(card).not.toBeNull();
  expect(card!.toolKind).toBe("html_preview");
  expect(card!.title).toBe("Dashboard Mock");
  expect(card!.attachmentId).toBe("prev-html");
  expect(isHtmlRenderImageCard(card!)).toBe(false);
  expect(formatViewportBadge(card!.width, card!.height)).toBe("1024×768");
  expect(formatConsoleSummary(card!)).toBeNull();
});

test("parseHtmlRenderCard derives attachmentUrl when omitted and ignores errors or incomplete states", () => {
  const derived = parseHtmlRenderCard({
    toolName: "html_render",
    status: "completed",
    output: JSON.stringify({ attachmentId: "att-no-url" }),
  });
  expect(derived?.attachmentUrl).toBe("/api/attachments/att-no-url");
  expect(derived?.title).toBe("HTML Render");

  expect(
    parseHtmlRenderCard({
      toolName: "html_render",
      status: "inProgress",
      output: { attachmentId: "att-1" },
    }),
  ).toBeNull();

  expect(
    parseHtmlRenderCard({
      toolName: "html_render",
      status: "completed",
      output: { isError: true, attachmentId: "att-1" },
    }),
  ).toBeNull();

  expect(
    parseHtmlRenderCard({
      toolName: "html_render",
      status: "completed",
      output: { width: 800, height: 600 },
    }),
  ).toBeNull();
});

test("resolveInlinePreviewHeight clamps aspect ratio cleanly", () => {
  expect(resolveInlinePreviewHeight({ width: 800, height: 400 }, 560)).toBe(280);
  expect(resolveInlinePreviewHeight({ width: 800, height: 100 }, 560)).toBe(120);
  expect(resolveInlinePreviewHeight({ width: 400, height: 1200 }, 560)).toBe(360);
  expect(resolveInlinePreviewHeight({ width: null, height: null }, 560)).toBe(240);
});
