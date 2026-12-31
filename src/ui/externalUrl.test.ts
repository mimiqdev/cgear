import { expect, test } from "nsh/test";

import { isSafeExternalUrl, openExternalUrl } from "./externalUrl";

test("isSafeExternalUrl allows http, https, and non-empty mailto URLs and rejects unsafe schemes", () => {
  expect(isSafeExternalUrl("https://github.com/mimiqdev/cgear/issues/403")).toBe(true);
  expect(isSafeExternalUrl("http://localhost:7319/api/attachments/att_1")).toBe(true);
  expect(isSafeExternalUrl("mailto:support@example.com?subject=Help")).toBe(true);
  expect(isSafeExternalUrl("  https://example.com/docs  ")).toBe(true);

  expect(isSafeExternalUrl("")).toBe(false);
  expect(isSafeExternalUrl("   ")).toBe(false);
  expect(isSafeExternalUrl("/relative/path")).toBe(false);
  expect(isSafeExternalUrl("example.com")).toBe(false);
  expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  expect(isSafeExternalUrl("blob:https://example.com/123")).toBe(false);
  expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
  expect(isSafeExternalUrl("mailto:")).toBe(false);
  expect(isSafeExternalUrl("https://example.com/has space")).toBe(false);
  expect(isSafeExternalUrl("https://example.com/\nfoo")).toBe(false);
  expect(isSafeExternalUrl(`https://example.com/${"a".repeat(16 * 1024)}`)).toBe(false);
});

test("openExternalUrl prefers NSH openUrl and returns opened status", async () => {
  const nativeCalls: string[] = [];
  const browserCalls: string[] = [];

  const opened = await openExternalUrl("  https://example.com/pr/403  ", {
    nativeOpenUrl: async (url) => {
      nativeCalls.push(url);
      return { opened: true };
    },
    browserOpen: (url) => {
      browserCalls.push(url);
    },
  });
  expect(opened).toBe(true);
  expect(nativeCalls).toEqual(["https://example.com/pr/403"]);
  expect(browserCalls).toEqual([]);

  const unhandled = await openExternalUrl("mailto:ada@example.com", {
    nativeOpenUrl: async (url) => {
      nativeCalls.push(url);
      return { opened: false };
    },
    browserOpen: (url) => {
      browserCalls.push(url);
    },
  });
  expect(unhandled).toBe(false);
  expect(nativeCalls).toEqual(["https://example.com/pr/403", "mailto:ada@example.com"]);
  expect(browserCalls).toEqual([]);
});

test("openExternalUrl returns false on native rejection without falling back to browser open", async () => {
  let browserCalled = false;

  const result = await openExternalUrl("https://example.com", {
    nativeOpenUrl: async () => {
      throw new Error("ERR_ACCESS_DENIED");
    },
    browserOpen: () => {
      browserCalled = true;
    },
  });

  expect(result).toBe(false);
  expect(browserCalled).toBe(false);
});

test("openExternalUrl rejects unsafe URLs before calling native or browser handlers", async () => {
  let nativeCalled = false;
  let browserCalled = false;

  const result = await openExternalUrl("javascript:alert(1)", {
    nativeOpenUrl: async () => {
      nativeCalled = true;
      return { opened: true };
    },
    browserOpen: () => {
      browserCalled = true;
    },
  });

  expect(result).toBe(false);
  expect(nativeCalled).toBe(false);
  expect(browserCalled).toBe(false);
});

test("openExternalUrl falls back to browser open only when native openUrl is unavailable", async () => {
  const browserCalls: Array<[string, string | undefined, string | undefined]> = [];

  const ok = await openExternalUrl("https://example.com/docs", {
    browserOpen: (url, target, features) => {
      browserCalls.push([url, target, features]);
      return {};
    },
  });
  expect(ok).toBe(true);
  expect(browserCalls).toEqual([["https://example.com/docs", "_blank", "noopener,noreferrer"]]);

  const blocked = await openExternalUrl("https://example.com/docs", {
    browserOpen: () => null,
  });
  expect(blocked).toBe(false);

  const unavailable = await openExternalUrl("https://example.com/docs", {});
  expect(unavailable).toBe(false);
});
