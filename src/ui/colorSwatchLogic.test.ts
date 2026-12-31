import { expect, test } from "nsh/test";

import {
  colorSwatchTestId,
  findBareHexColorMatches,
  hasInlineColorCode,
  parseCssColorLiteral,
  splitTextWithInlineColorCodes,
} from "./colorSwatchLogic";

test("parseCssColorLiteral normalizes 3/4/6/8 digit hex colors", () => {
  expect(parseCssColorLiteral("#E4D7F5")).toBe("#e4d7f5");
  expect(parseCssColorLiteral("  #11131A  ")).toBe("#11131a");
  expect(parseCssColorLiteral("#143BC7")).toBe("#143bc7");
  expect(parseCssColorLiteral("#fff")).toBe("#ffffff");
  expect(parseCssColorLiteral("#0A8")).toBe("#00aa88");
  expect(parseCssColorLiteral("#414")).toBe("#441144");
  expect(parseCssColorLiteral("#0f8f")).toBe("#00ff88");
  expect(parseCssColorLiteral("#0f88")).toBe("#00ff8888");
  expect(parseCssColorLiteral("#143BC7FF")).toBe("#143bc7");
  expect(parseCssColorLiteral("#143BC780")).toBe("#143bc780");
});

test("parseCssColorLiteral parses and normalizes rgb/rgba comma and space syntax", () => {
  expect(parseCssColorLiteral("rgb(20, 59, 199)")).toBe("#143bc7");
  expect(parseCssColorLiteral("rgb(20 59 199)")).toBe("#143bc7");
  expect(parseCssColorLiteral("rgb(20 59 199 / 0.5)")).toBe("#143bc780");
  expect(parseCssColorLiteral("rgb(20 59 199 / 50%)")).toBe("#143bc780");
  expect(parseCssColorLiteral("rgba(20, 59, 199, 1)")).toBe("#143bc7");
  expect(parseCssColorLiteral("rgba(20, 59, 199, 0.5)")).toBe("#143bc780");
  expect(parseCssColorLiteral("rgba(255, 0, 0, 0)")).toBe("#ff000000");
  expect(parseCssColorLiteral("rgb(100%, 0%, 50%)")).toBe("#ff0080");
  expect(parseCssColorLiteral("rgb(100% 0% 50% / 100%)")).toBe("#ff0080");
  expect(parseCssColorLiteral("rgba(0, 128, 255, .25)")).toBe("#0080ff40");
});

test("parseCssColorLiteral converts hsl/hsla comma, space, and angle units to hex", () => {
  expect(parseCssColorLiteral("hsl(0, 100%, 50%)")).toBe("#ff0000");
  expect(parseCssColorLiteral("hsl(120, 100%, 50%)")).toBe("#00ff00");
  expect(parseCssColorLiteral("hsl(240, 100%, 50%)")).toBe("#0000ff");
  expect(parseCssColorLiteral("hsl(220, 80%, 50%)")).toBe("#195ee6");
  expect(parseCssColorLiteral("hsl(220 80% 50% / 50%)")).toBe("#195ee680");
  expect(parseCssColorLiteral("hsla(220, 80%, 50%, 0.5)")).toBe("#195ee680");
  expect(parseCssColorLiteral("hsl(0.5turn, 100%, 50%)")).toBe("#00ffff");
  expect(parseCssColorLiteral("hsl(180deg 100% 50%)")).toBe("#00ffff");
  expect(parseCssColorLiteral("hsl(-120, 100%, 50%)")).toBe("#0000ff");
  expect(parseCssColorLiteral("hsl(480, 100%, 50%)")).toBe("#00ff00");
  expect(parseCssColorLiteral("hsl(200grad, 100%, 50%)")).toBe("#00ffff");
});

test("parseCssColorLiteral rejects invalid, out-of-range, and non-color inputs", () => {
  const invalid = [
    "",
    "   ",
    "#12",
    "#12345",
    "#1234567",
    "#123456789",
    "#gggggg",
    "#zzz",
    "a27a19fe",
    "E4D7F5",
    "414",
    "red",
    "transparent",
    "currentColor",
    "https://example.com/#ffffff",
    "rgb(999, 0, 0)",
    "rgb(-1, 0, 0)",
    "rgb(255, 0)",
    "rgb(255, 0, 0, 0, 1)",
    "rgb(255, 0, 0, 1.5)",
    "rgb(255, 0, 0, -0.1)",
    "rgb(100%, 0, 0)",
    "rgb(20, 59 199)",
    "rgb(20, 59, 199 / 0.5)",
    "rgb(20 59 199, 0.5)",
    "rgb(101%, 0%, 0%)",
    "hsl(220, 120%, 50%)",
    "hsl(220, 80%, 101%)",
    "hsl(220, 80, 50)",
    "hsl(220, 80%, 50%, 1.2)",
    "hsl(220 80% 50% / 150%)",
    "oklch(0.7 0.15 200)",
    "var(--primary)",
    "rgb(20, 59, 199); color: red",
    `#${"0".repeat(80)}`,
  ];
  for (const raw of invalid) {
    expect(parseCssColorLiteral(raw)).toBeNull();
  }
});

test("findBareHexColorMatches matches standalone 6/8-digit hex and rejects false positives", () => {
  expect(findBareHexColorMatches("#E4D7F5 测试一下我发消息")).toEqual([
    { start: 0, end: 7, raw: "#E4D7F5", color: "#e4d7f5" },
  ]);

  expect(findBareHexColorMatches("颜色：#E4D7F5、#143BC7，透明 #11131A80 和 #143BC7FF。")).toEqual([
    { start: 3, end: 10, raw: "#E4D7F5", color: "#e4d7f5" },
    { start: 11, end: 18, raw: "#143BC7", color: "#143bc7" },
    { start: 22, end: 31, raw: "#11131A80", color: "#11131a80" },
    { start: 34, end: 43, raw: "#143BC7FF", color: "#143bc7" },
  ]);

  expect(findBareHexColorMatches("(#E4D7F5) [#11131A] {#143BC7} 「#ABCDEF」 #E4D7F5/#11131A")).toHaveLength(
    6,
  );

  expect(findBareHexColorMatches("color:#E4D7F5")).toEqual([
    { start: 6, end: 13, raw: "#E4D7F5", color: "#e4d7f5" },
  ]);

  const nonMatches = [
    "#414",
    "#fff",
    "#1234",
    "#12345",
    "#1234567",
    "#E4D7F5FF00",
    "E4D7F5",
    "rgb(20, 59, 199)",
    "foo#E4D7F5",
    "foo_#E4D7F5",
    "foo-#E4D7F5",
    "##E4D7F5",
    "&#123456;",
    "https://example.com#E4D7F5",
    "https://example.com/page#E4D7F5",
    "https://example.com/#E4D7F5",
    "https://example.com/page?a=1&#E4D7F5",
    "http://localhost:8080/#11131A",
    "www.example.com/#E4D7F5",
    "//example.com/#E4D7F5",
    "(https://example.com/#E4D7F5)",
    "参见：https://example.com/#E4D7F5",
  ];
  for (const input of nonMatches) {
    expect({ input, matches: findBareHexColorMatches(input) }).toEqual({
      input,
      matches: [],
    });
  }
});

test("splitTextWithInlineColorCodes extracts backtick color literals and bare 6/8 hex while skipping fences", () => {
  expect(hasInlineColorCode("plain issue #414 and #fff and #1234")).toBe(false);
  expect(hasInlineColorCode("https://example.com/page#E4D7F5")).toBe(false);
  expect(hasInlineColorCode("plain #E4D7F5")).toBe(true);
  expect(hasInlineColorCode("use `#E4D7F5` here")).toBe(true);
  expect(hasInlineColorCode("use `#414` here")).toBe(true);
  expect(hasInlineColorCode("use `not-a-color` here")).toBe(false);
  expect(hasInlineColorCode("use `color: #E4D7F5;` here")).toBe(false);

  expect(splitTextWithInlineColorCodes("#E4D7F5 测试一下我发消息")).toEqual([
    { kind: "bareHex", raw: "#E4D7F5", color: "#e4d7f5" },
    { kind: "text", text: " 测试一下我发消息" },
  ]);

  expect(
    splitTextWithInlineColorCodes("Try `#E4D7F5`, #11131A80, `rgb(20, 59, 199)`, and `bg-[#143BC7]`.")
  ).toEqual([
    { kind: "text", text: "Try " },
    { kind: "colorCode", raw: "#E4D7F5", color: "#e4d7f5" },
    { kind: "text", text: ", " },
    { kind: "bareHex", raw: "#11131A80", color: "#11131a80" },
    { kind: "text", text: ", " },
    { kind: "colorCode", raw: "rgb(20, 59, 199)", color: "#143bc7" },
    { kind: "text", text: ", and `bg-[#143BC7]`." },
  ]);

  const withFence = "```css\n`#E4D7F5`\n#143BC7\n```\nAfter `#11131A` and #143BC7";
  expect(splitTextWithInlineColorCodes(withFence)).toEqual([
    { kind: "text", text: "```css\n`#E4D7F5`\n#143BC7\n```\nAfter " },
    { kind: "colorCode", raw: "#11131A", color: "#11131a" },
    { kind: "text", text: " and " },
    { kind: "bareHex", raw: "#143BC7", color: "#143bc7" },
  ]);

  const withCrlfFence = "```css\r\n#E4D7F5\r\n`#11131A`\r\n```\r\nAfter #143BC7";
  expect(splitTextWithInlineColorCodes(withCrlfFence)).toEqual([
    { kind: "text", text: "```css\r\n#E4D7F5\r\n`#11131A`\r\n```\r\nAfter " },
    { kind: "bareHex", raw: "#143BC7", color: "#143bc7" },
  ]);

  // Unmatched backtick before a fenced block must not hide the fence opening marker.
  const unmatchedBeforeFence = "Oops `unclosed\n```css\n#E4D7F5\n`#11131A`\n```\nAfter `done` #143BC7";
  expect(splitTextWithInlineColorCodes(unmatchedBeforeFence)).toEqual([
    { kind: "text", text: "Oops `unclosed\n```css\n#E4D7F5\n`#11131A`\n```\nAfter `done` " },
    { kind: "bareHex", raw: "#143BC7", color: "#143bc7" },
  ]);

  expect(splitTextWithInlineColorCodes("Double ``#143BC7`` works, `foo` stays text.")).toEqual([
    { kind: "text", text: "Double " },
    { kind: "colorCode", raw: "#143BC7", color: "#143bc7" },
    { kind: "text", text: " works, `foo` stays text." },
  ]);

  expect(colorSwatchTestId("#E4D7F5")).toBe("color-swatch-e4d7f5");
  expect(colorSwatchTestId("rgb(20, 59, 199)")).toBe("color-swatch-rgb-20-59-199");
});
