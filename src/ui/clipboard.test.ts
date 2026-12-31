import { expect, test } from "nsh/test";

import {
  CLIPBOARD_UNAVAILABLE_ERROR,
  copyTextWithResult,
  writeTextToClipboard,
} from "./clipboard";

test("copyTextWithResult prefers NSH Clipboard.writeText and treats written/requested as ok", async () => {
  const nativeCalls: string[] = [];
  const browserCalls: string[] = [];

  const written = await copyTextWithResult("hello", {
    nativeWriteText: async (text) => {
      nativeCalls.push(text);
      return "written";
    },
    browserWriteText: async (text) => {
      browserCalls.push(text);
    },
  });
  expect(written).toEqual({ ok: true });
  expect(nativeCalls).toEqual(["hello"]);
  expect(browserCalls).toEqual([]);

  const requested = await copyTextWithResult("world", {
    nativeWriteText: async (text) => {
      nativeCalls.push(text);
      return "requested";
    },
    browserWriteText: async (text) => {
      browserCalls.push(text);
    },
  });
  expect(requested).toEqual({ ok: true, requested: true });
  expect(nativeCalls).toEqual(["hello", "world"]);
  expect(browserCalls).toEqual([]);
});

test("copyTextWithResult returns ok:false when native Clipboard.writeText reports failed without falling back", async () => {
  let browserCalled = false;

  const result = await copyTextWithResult("secret", {
    nativeWriteText: async () => "failed",
    browserWriteText: async () => {
      browserCalled = true;
    },
  });

  expect(result).toEqual({ ok: false, error: CLIPBOARD_UNAVAILABLE_ERROR });
  expect(browserCalled).toBe(false);
  expect(
    await writeTextToClipboard("secret", {
      nativeWriteText: async () => "failed",
    }),
  ).toBe(false);
});

test("copyTextWithResult returns ok:false with error message when native write throws", async () => {
  let browserCalled = false;

  const result = await copyTextWithResult("boom", {
    nativeWriteText: async () => {
      throw new Error("pasteboard denied");
    },
    browserWriteText: async () => {
      browserCalled = true;
    },
  });

  expect(result).toEqual({ ok: false, error: "pasteboard denied" });
  expect(browserCalled).toBe(false);
});

test("copyTextWithResult falls back to browser writeText only when native writeText is unavailable", async () => {
  const browserCalls: string[] = [];

  const okResult = await copyTextWithResult("fallback text", {
    browserWriteText: async (text) => {
      browserCalls.push(text);
    },
  });
  expect(okResult).toEqual({ ok: true });
  expect(browserCalls).toEqual(["fallback text"]);

  const unavailable = await copyTextWithResult("nope", {});
  expect(unavailable).toEqual({ ok: false, error: CLIPBOARD_UNAVAILABLE_ERROR });
  expect(await writeTextToClipboard("nope", {})).toBe(false);
});
