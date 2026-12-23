import { expect, test } from "nsh/test";
import { terminalReplayText } from "./terminalReplay";

test("replay omits device status, attributes, mode, version and keyboard exchanges", () => {
  for (const exchange of ["6n", "?6n", "1;2R", ">c", "0c", "?1;2c", "?25$p", "?25;1$y", ">0q", "?u"]) {
    expect(terminalReplayText("before\x1b[" + exchange + "after")).toBe("beforeafter");
  }
  expect(terminalReplayText("a\x1b[6\nn\x1b[5nb")).toBe("a\nb");
});

test("OSC and DCS reports are removed without removing title, colour or hyperlink setters", () => {
  for (const exchange of ["\x1b]10;?\x07", "\x1b]11;rgb:ffff/eeee/aaaa\x1b\\", "\x1b]4;2;?;4;?\x07",
    "\x1bP$qm\x1b\\", "\x1bP1+r42\x1b\\"]) {
    expect(terminalReplayText("a" + exchange + "b")).toBe("ab");
  }
  const controls = "\x1b]2;title\x07\x1b]8;;https://example.org\x1b\\link\x1b]8;;\x1b\\\x1b]4;2;red\x07\x1b]11;rgb:aa/bb/cc\x07";
  expect(terminalReplayText(controls)).toBe(controls);
});

test("display controls, partial sequences and unrelated Unicode stay intact", () => {
  const display = "文🦀\x1b[31mred\x1b[0m\x1b[?1049h\x1b[u\x1b[2 q\x1b[6";
  expect(terminalReplayText(display)).toBe(display);
  expect(terminalReplayText("a\x1b[6n\x1b]10;?")).toBe("a\x1b]10;?");
  expect(terminalReplayText("\x1b[".repeat(4000) + "6n")).toBe("\x1b[".repeat(3999));
});
