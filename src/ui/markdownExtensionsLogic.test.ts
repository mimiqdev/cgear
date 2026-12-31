import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline } from "nsh/base";
import { expect, test } from "nsh/test";

import {
  COLOR_SWATCH_CUSTOM_NAME,
  injectInlineColorSwatches,
  sanitizeStaticSvg,
} from "./markdownExtensionsLogic";

test("sanitizeStaticSvg encodes clean static SVG and infers dimensions from viewBox", () => {
  const result = sanitizeStaticSvg(
    `<svg viewBox="0 0 120 60"><defs><linearGradient id="g"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><rect x="0" y="0" width="120" height="60" fill="url(#g)"/><use href="#shape"/></svg>`,
  );
  expect(result.safe).toBe(true);
  expect(result.reason).toBeNull();
  expect(result.stripped).toEqual([]);
  expect(result.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(result.svg).toContain('width="120"');
  expect(result.svg).toContain('height="60"');
  expect(result.svg).toContain('fill="url(#g)"');
  expect(result.svg).toContain('href="#shape"');
  expect(result.dataUrl?.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
});

test("sanitizeStaticSvg strips active elements, event handlers, foreignObject, and external URLs", () => {
  const malicious = `
<svg/onload="alert(1)" width="100" height="100" xmlns="http://www.w3.org/2000/svg">
  <script>alert('xss')</script>
  <foreignObject width="50" height="50"><div>hi</div></foreignObject>
  <iframe src="https://evil.example"></iframe>
  <object data="https://evil.example/x.swf"></object>
  <embed src="https://evil.example/x.swf"/>
  <image href="https://evil.example/pixel.png"/>
  <style>@import url("https://evil.example/x.css");</style>
  <rect onclick="steal()" width="80" height="40" fill="url(https://evil.example/grad)" style="background:url(http://evil.example/bg)"/>
  <a href="javascript:alert(1)" xlink:href="https://evil.example"><text x="10" y="20">Safe</text></a>
  <use xlink:href="&#106;avascript:alert(2)"/>
</svg>`;
  const result = sanitizeStaticSvg(malicious);
  expect(result.safe).toBe(true);
  expect(result.svg).not.toBeNull();
  const svg = result.svg!;
  expect(svg.toLowerCase()).not.toContain("<script");
  expect(svg.toLowerCase()).not.toContain("<foreignobject");
  expect(svg.toLowerCase()).not.toContain("<iframe");
  expect(svg.toLowerCase()).not.toContain("<object");
  expect(svg.toLowerCase()).not.toContain("<embed");
  expect(svg.toLowerCase()).not.toContain("<image");
  expect(svg.toLowerCase()).not.toContain("onload=");
  expect(svg.toLowerCase()).not.toContain("onclick=");
  expect(svg.toLowerCase()).not.toContain("javascript:");
  expect(svg.toLowerCase()).not.toContain("https://evil.example");
  expect(svg.toLowerCase()).not.toContain("http://evil.example");
  expect(svg).toContain("<text x=\"10\" y=\"20\">Safe</text>");
  expect(result.stripped).toContain("script");
  expect(result.stripped).toContain("foreignobject");
  expect(result.stripped).toContain("event handler");
  expect(result.stripped).toContain("external/unsafe URL");
});

test("sanitizeStaticSvg rejects empty, non-SVG, DOCTYPE/ENTITY, truncated, and stripped-empty SVGs", () => {
  expect(sanitizeStaticSvg("").safe).toBe(false);
  expect(sanitizeStaticSvg("<div>not svg</div>").safe).toBe(false);
  expect(
    sanitizeStaticSvg(
      `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg><text>&xxe;</text></svg>`,
    ).safe,
  ).toBe(false);
  expect(sanitizeStaticSvg(`<svg width="10" height="10"><rect width="10"`).safe).toBe(false);

  const onlyScript = sanitizeStaticSvg(`<svg><script>alert(1)</script></svg>`);
  expect(onlyScript.safe).toBe(false);
  expect(onlyScript.dataUrl).toBeNull();
  expect(onlyScript.reason).toContain("script");
});

test("sanitizeStaticSvg blocks CSS escape/comment bypasses, @font-face, image-set, and SMIL animations", () => {
  const input = `
<svg width="100" height="40">
  <style>/*x*/ @\\69mport u\\72l("https://evil.example/a.css");</style>
  <style>@font-face { font-family: x; src: url(https://evil.example/f.woff2); }</style>
  <rect width="100" height="40" style="fill: image-set(url(https://evil.example/b.png) 1x)"/>
  <rect width="100" height="40" style="background: u/**/rl(https://evil.example/c.png)"/>
  <animate attributeName="href" to="javascript:alert(1)" dur="1s"/>
  <set attributeName="xlink:href" to="https://evil.example"/>
  <animateTransform attributeName="transform" type="rotate"/>
</svg>`;
  const result = sanitizeStaticSvg(input);
  expect(result.safe).toBe(true);
  const svg = result.svg!;
  expect(svg.toLowerCase()).not.toContain("evil.example");
  expect(svg.toLowerCase()).not.toContain("javascript:");
  expect(svg.toLowerCase()).not.toContain("<style");
  expect(svg.toLowerCase()).not.toContain("<animate");
  expect(svg.toLowerCase()).not.toContain("<set");
  expect(svg).not.toContain("image-set");
  expect(result.stripped).toContain("unsafe style");
  expect(result.stripped).toContain("animate");
  expect(result.stripped).toContain("set");
  expect(result.stripped).toContain("animatetransform");
});

test("sanitizeStaticSvg keeps safe CSS inside <style> and wraps < or & in CDATA", () => {
  const result = sanitizeStaticSvg(
    `<svg width="80" height="40"><style><![CDATA[rect[data-k="a&b"] { fill: #2563eb; } .p > rect { opacity: 0.8; }]]></style><g class="p"><rect data-k="a&amp;b" width="80" height="40"/></g></svg>`,
  );
  expect(result.safe).toBe(true);
  expect(result.stripped).toEqual([]);
  expect(result.svg).toContain("<![CDATA[");
  expect(result.svg).toContain("fill: #2563eb");
});

function collectCustomSwatches(doc: TextViewDocument): Array<{ color: string; raw: string }> {
  const found: Array<{ color: string; raw: string }> = [];

  const visitInlines = (nodes: readonly TextViewInline[]) => {
    for (const node of nodes) {
      if (node.type === "custom" && node.name === COLOR_SWATCH_CUSTOM_NAME) {
        found.push({
          color: node.attributes?.color ?? "",
          raw: node.attributes?.raw ?? "",
        });
        continue;
      }
      if ("content" in node && Array.isArray(node.content)) {
        visitInlines(node.content);
      }
      if (node.type === "custom" && node.children !== undefined) {
        visitBlocks(node.children);
      }
    }
  };

  const visitBlocks = (blocks: readonly TextViewBlock[]) => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
        case "heading":
          visitInlines(block.content);
          break;
        case "blockquote":
          visitBlocks(block.children);
          break;
        case "list":
          for (const item of block.items) visitBlocks(item.children);
          break;
        case "table":
          for (const cell of block.head) visitInlines(cell.content);
          for (const row of block.rows ?? []) {
            for (const cell of row) visitInlines(cell.content);
          }
          break;
        case "details":
          visitInlines(block.summary);
          visitBlocks(block.children);
          break;
        case "custom":
          if (block.content !== undefined) visitInlines(block.content);
          if (block.children !== undefined) visitBlocks(block.children);
          break;
        case "codeBlock":
        case "math":
        case "rule":
          break;
      }
    }
  };

  visitBlocks(doc.blocks);
  for (const footnote of doc.footnotes ?? []) visitBlocks(footnote.children);
  return found;
}

test("injectInlineColorSwatches inserts swatches after inline color code spans across blocks", () => {
  const md = [
    "## Accent `#E4D7F5`",
    "",
    "Primary `#11131A` and issue #414 plus plain #143BC7 and #11131A80 render, while **bold `rgb(20, 59, 199)`** works.",
    "",
    "CJK: #E4D7F5 测试一下我发消息，颜色：#ABCDEF、#123456FF。",
    "",
    "Links [#FEEDAC](https://example.com/#FEEDAC) and https://example.com/page#DEADBE stay plain, while `#fff`, `#236`, `#418`, `#f0a8`, and #fff also stay plain.",
    "",
    "- Bullet `hsl(220, 80%, 50%)` and `not-a-color`",
    "",
    "> Quote `#236` and `#fff` and `#f0a8`",
    "",
    "| Token | Color |",
    "| --- | --- |",
    "| bg | `#143BC780` |",
    "",
    "```css",
    ".x { color: #E4D7F5; background: `#11131A`; }",
    "```",
  ].join("\n");

  const doc = TextView.parse(md);
  const withSwatches = injectInlineColorSwatches(doc);

  // Plain text must remain identical so copy and citation offsets never shift.
  expect(TextView.plainText(withSwatches)).toBe(TextView.plainText(doc));

  expect(collectCustomSwatches(withSwatches)).toEqual([
    { color: "#e4d7f5", raw: "#E4D7F5" },
    { color: "#11131a", raw: "#11131A" },
    { color: "#143bc7", raw: "#143BC7" },
    { color: "#11131a80", raw: "#11131A80" },
    { color: "#143bc7", raw: "rgb(20, 59, 199)" },
    { color: "#e4d7f5", raw: "#E4D7F5" },
    { color: "#abcdef", raw: "#ABCDEF" },
    { color: "#123456", raw: "#123456FF" },
    { color: "#195ee6", raw: "hsl(220, 80%, 50%)" },
    { color: "#143bc780", raw: "#143BC780" },
  ]);

  // Idempotent if called twice: returns the exact same doc reference.
  const secondPass = injectInlineColorSwatches(withSwatches);
  expect(secondPass).toBe(withSwatches);
  expect(collectCustomSwatches(secondPass)).toHaveLength(10);

  // Fenced code blocks are never touched.
  const codeBlock = withSwatches.blocks.find((block) => block.type === "codeBlock");
  const origCodeBlock = doc.blocks.find((block) => block.type === "codeBlock");
  expect(codeBlock).toEqual(origCodeBlock);
});

test("injectInlineColorSwatches returns the original doc reference when no colors are present", () => {
  const doc = TextView.parse(
    "Plain text #414, #fff, #1234, `#236`, `#418`, `#fff`, `#f0a8`, foo#E4D7F5, #E4D7F5FF00, https://example.com/#E4D7F5, and `src/ui/Sidebar.tsx`.",
  );
  expect(injectInlineColorSwatches(doc)).toBe(doc);
});

test("injectInlineColorSwatches skips bare hex inside links but keeps backtick color code inside links", () => {
  const doc = TextView.parse(
    "See [#E4D7F5](https://example.com/#E4D7F5) and [https://example.com/#11131A](https://example.com/#11131A) and [`#ABCDEF`](https://example.com).",
  );
  const withSwatches = injectInlineColorSwatches(doc);
  expect(TextView.plainText(withSwatches)).toBe(TextView.plainText(doc));
  expect(collectCustomSwatches(withSwatches)).toEqual([
    { color: "#abcdef", raw: "#ABCDEF" },
  ]);
});
