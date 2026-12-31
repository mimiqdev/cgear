import { expect, test } from "nsh/test";

import {
  colorSwatchTestId,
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

test("splitTextWithInlineColorCodes extracts backtick color literals and skips fenced blocks", () => {
  expect(hasInlineColorCode("plain #E4D7F5 and issue #414")).toBe(false);
  expect(hasInlineColorCode("use `#E4D7F5` here")).toBe(true);
  expect(hasInlineColorCode("use `not-a-color` here")).toBe(false);

  expect(splitTextWithInlineColorCodes("Try `#E4D7F5` and `rgb(20, 59, 199)` please.")).toEqual([
    { kind: "text", text: "Try " },
    { kind: "colorCode", raw: "#E4D7F5", color: "#e4d7f5" },
    { kind: "text", text: " and " },
    { kind: "colorCode", raw: "rgb(20, 59, 199)", color: "#143bc7" },
    { kind: "text", text: " please." },
  ]);

  const withFence = "```css\n`#E4D7F5`\n```\nAfter `#11131A`";
  expect(splitTextWithInlineColorCodes(withFence)).toEqual([
    { kind: "text", text: "```css\n`#E4D7F5`\n```\nAfter " },
    { kind: "colorCode", raw: "#11131A", color: "#11131a" },
  ]);

  expect(splitTextWithInlineColorCodes("Double ``#143BC7`` works, `foo` stays text.")).toEqual([
    { kind: "text", text: "Double " },
    { kind: "colorCode", raw: "#143BC7", color: "#143bc7" },
    { kind: "text", text: " works, `foo` stays text." },
  ]);

  expect(colorSwatchTestId("#E4D7F5")).toBe("color-swatch-e4d7f5");
  expect(colorSwatchTestId("rgb(20, 59, 199)")).toBe("color-swatch-rgb-20-59-199");
});
