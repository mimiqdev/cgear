import { describe, expect, test } from "nsh/test";

import {
  TERMINAL_MOBILE_KEYBAR_BREAKPOINT,
  encodeTerminalPaste,
  inferTerminalHostPlatform,
  isNarrowTouchTerminalLayout,
  isTerminalDeviceReply,
  resolveTerminalModifiedInput,
  shouldShowTerminalMobileKeys,
  terminalMobileKeyActions,
} from "./terminalMobileKeys";

const ESC = "\u001b";

describe("terminal mobile host platform", () => {
  test("infers macOS, Windows and Linux hosts from environment labels", () => {
    expect(inferTerminalHostPlatform("MacBook Pro")).toBe("mac");
    expect(inferTerminalHostPlatform("mac mini build host")).toBe("mac");
    expect(inferTerminalHostPlatform("Darwin arm64")).toBe("mac");
    expect(inferTerminalHostPlatform("Windows 11 workstation")).toBe("windows");
    expect(inferTerminalHostPlatform("win-build")).toBe("windows");
    expect(inferTerminalHostPlatform("Ubuntu 24.04")).toBe("linux");
    expect(inferTerminalHostPlatform("Debian testing")).toBe("linux");
    expect(inferTerminalHostPlatform("Terminal Fixture Host")).toBe("unknown");
    expect(inferTerminalHostPlatform(null)).toBe("unknown");
    expect(inferTerminalHostPlatform("")).toBe("unknown");
  });
});

describe("terminal mobile key actions", () => {
  test("matches T3's non-mac and mac key order, labels and payloads", () => {
    const nonMac = terminalMobileKeyActions("linux");
    expect(nonMac.map((action) => action.key)).toEqual([
      "up",
      "down",
      "left",
      "right",
      "esc",
      "ctrl",
      "alt",
      "tab",
      "clear",
      "tilde",
      "pipe",
      "slash",
      "dash",
    ]);
    expect(nonMac.map((action) => action.label)).toEqual([
      "↑",
      "↓",
      "←",
      "→",
      "esc",
      "ctrl",
      "alt",
      "tab",
      "clear",
      "~",
      "|",
      "/",
      "-",
    ]);
    expect(
      nonMac.flatMap((action) => (action.kind === "send" ? [action.data] : [])),
    ).toEqual([
      `${ESC}[A`,
      `${ESC}[B`,
      `${ESC}[D`,
      `${ESC}[C`,
      ESC,
      "\t",
      "~",
      "|",
      "/",
      "-",
    ]);
    expect(nonMac.find((action) => action.key === "ctrl")).toMatchObject({
      kind: "modifier",
      modifier: "ctrl",
    });
    expect(nonMac.find((action) => action.key === "alt")).toMatchObject({
      kind: "modifier",
      modifier: "meta",
    });

    const mac = terminalMobileKeyActions("mac");
    expect(mac.map((action) => action.key)).toEqual([
      "up",
      "down",
      "left",
      "right",
      "esc",
      "cmd",
      "ctrl",
      "tab",
      "clear",
      "tilde",
      "pipe",
      "slash",
      "dash",
    ]);
    expect(mac.find((action) => action.key === "cmd")).toMatchObject({
      kind: "modifier",
      modifier: "meta",
      accessibilityLabel: "Command modifier",
    });
    expect(mac.find((action) => action.key === "ctrl")).toMatchObject({
      kind: "modifier",
      modifier: "ctrl",
    });
    expect(mac.some((action) => action.key === "alt")).toBe(false);
    expect(mac.find((action) => action.key === "clear")).toEqual({
      kind: "clear",
      key: "clear",
      label: "clear",
      accessibilityLabel: "Clear terminal history",
    });
  });
});

describe("modified mobile terminal input", () => {
  test("maps Ctrl combinations like T3 including control punctuation and digits", () => {
    for (const [data, expected] of [
      [" ", "\u0000"],
      ["@", "\u0000"],
      ["/", "\u001f"],
      ["6", "\u001e"],
      ["a", "\u0001"],
      ["C", "\u0003"],
      ["z", "\u001a"],
      ["[", "\u001b"],
      ["\\", "\u001c"],
      ["]", "\u001d"],
      ["^", "\u001e"],
      ["_", "\u001f"],
      ["?", "\u007f"],
      ["25\r", "25\r"],
    ] as const) {
      expect(
        resolveTerminalModifiedInput({ data, modifier: "ctrl", hostPlatform: "linux" }),
      ).toEqual({ kind: "write", data: expected });
    }
  });

  test("encodes modified cursor arrows and meta text", () => {
    for (const arrow of ["A", "B", "C", "D"]) {
      expect(
        resolveTerminalModifiedInput({
          data: `${ESC}[${arrow}`,
          modifier: "ctrl",
          hostPlatform: "linux",
        }),
      ).toEqual({ kind: "write", data: `${ESC}[1;5${arrow}` });
      expect(
        resolveTerminalModifiedInput({
          data: `${ESC}[${arrow}`,
          modifier: "meta",
          hostPlatform: "linux",
        }),
      ).toEqual({ kind: "write", data: `${ESC}[1;3${arrow}` });
    }
    expect(
      resolveTerminalModifiedInput({ data: "a", modifier: "meta", hostPlatform: "linux" }),
    ).toEqual({ kind: "write", data: `${ESC}a` });
  });

  test("uses host paste chords and keeps raw Ctrl+V on mac", () => {
    expect(
      resolveTerminalModifiedInput({ data: "v", modifier: "meta", hostPlatform: "mac" }),
    ).toEqual({ kind: "paste" });
    expect(
      resolveTerminalModifiedInput({ data: "V", modifier: "meta", hostPlatform: "mac" }),
    ).toEqual({ kind: "paste" });
    expect(
      resolveTerminalModifiedInput({ data: "v", modifier: "ctrl", hostPlatform: "mac" }),
    ).toEqual({ kind: "write", data: "\u0016" });
    expect(
      resolveTerminalModifiedInput({ data: "v", modifier: "ctrl", hostPlatform: "linux" }),
    ).toEqual({ kind: "paste" });
    expect(
      resolveTerminalModifiedInput({ data: "v", modifier: "meta", hostPlatform: "windows" }),
    ).toEqual({ kind: "write", data: `${ESC}v` });
    expect(
      resolveTerminalModifiedInput({ data: "v", modifier: "ctrl", hostPlatform: "unknown" }),
    ).toEqual({ kind: "paste" });
  });
});

describe("mobile paste encoding and device replies", () => {
  test("normalizes line endings, strips unsafe controls and never sends paste end markers", () => {
    expect(encodeTerminalPaste("one\ntwo\r\nthree\n")).toBe("one\rtwo\rthree\r");
    expect(
      encodeTerminalPaste(`safe${ESC}[201~; rm -rf /\n\u0000\u0007\u007f`),
    ).toBe("safe [201~; rm -rf /\r   ");
  });

  test("recognizes emulator replies without confusing arrow keys", () => {
    expect(isTerminalDeviceReply(`${ESC}[1;1R`)).toBe(true);
    expect(isTerminalDeviceReply(`${ESC}[?62;22c`)).toBe(true);
    expect(isTerminalDeviceReply(`${ESC}[0n`)).toBe(true);
    expect(isTerminalDeviceReply(`${ESC}[A`)).toBe(false);
    expect(isTerminalDeviceReply(`${ESC}[1;5A`)).toBe(false);
    expect(isTerminalDeviceReply("a")).toBe(false);
    expect(isTerminalDeviceReply("")).toBe(false);
  });
});

describe("terminal mobile key bar visibility", () => {
  test("appears in narrow or touch-idiom layouts unless read-only, inactive or exited", () => {
    expect(TERMINAL_MOBILE_KEYBAR_BREAKPOINT).toBe(768);
    expect(
      isNarrowTouchTerminalLayout({ viewportWidth: 390, idiom: "desktop" }),
    ).toBe(true);
    expect(
      isNarrowTouchTerminalLayout({ viewportWidth: 767, idiom: "desktop" }),
    ).toBe(true);
    expect(
      isNarrowTouchTerminalLayout({ viewportWidth: 768, idiom: "desktop" }),
    ).toBe(false);
    expect(
      isNarrowTouchTerminalLayout({ viewportWidth: 1024, idiom: "desktop" }),
    ).toBe(false);
    expect(isNarrowTouchTerminalLayout({ viewportWidth: null, idiom: "desktop" })).toBe(false);
    expect(isNarrowTouchTerminalLayout({ viewportWidth: 1024, idiom: "phone" })).toBe(true);
    expect(isNarrowTouchTerminalLayout({ viewportWidth: 1024, idiom: "pad" })).toBe(true);
    expect(isNarrowTouchTerminalLayout({ viewportWidth: 1024, idiom: "mac" })).toBe(true);

    const base = {
      viewportWidth: 390,
      idiom: "desktop",
      canOperate: true,
      hasActiveTerminal: true,
      activeExited: false,
    };
    expect(shouldShowTerminalMobileKeys(base)).toBe(true);
    expect(shouldShowTerminalMobileKeys({ ...base, viewportWidth: 960 })).toBe(false);
    expect(shouldShowTerminalMobileKeys({ ...base, canOperate: false })).toBe(false);
    expect(shouldShowTerminalMobileKeys({ ...base, hasActiveTerminal: false })).toBe(false);
    expect(shouldShowTerminalMobileKeys({ ...base, activeExited: true })).toBe(false);
  });
});
