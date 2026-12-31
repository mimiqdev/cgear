import { Clipboard, type ClipboardWrite } from "nsh";

import { describeError } from "./logic";

export type ClipboardCopyResult =
  | { readonly ok: true; readonly requested?: boolean }
  | { readonly ok: false; readonly error: string };

export const CLIPBOARD_UNAVAILABLE_ERROR =
  "Clipboard access is unavailable in this environment. Select and copy the text manually.";

export interface ClipboardAdapter {
  readonly nativeWriteText?: (text: string) => Promise<ClipboardWrite>;
  readonly browserWriteText?: (text: string) => Promise<unknown> | unknown;
}

function getDefaultNativeWriteText(): ((text: string) => Promise<ClipboardWrite>) | undefined {
  if (typeof Clipboard !== "object" || Clipboard === null) return undefined;
  const writeText = Clipboard.writeText;
  if (typeof writeText !== "function") return undefined;
  return (text: string) => writeText.call(Clipboard, text);
}

function getDefaultBrowserWriteText(): ((text: string) => Promise<unknown> | unknown) | undefined {
  const nav = (
    globalThis as {
      navigator?: { clipboard?: { writeText?: (value: string) => Promise<unknown> | unknown } };
    }
  ).navigator;
  const clipboard = nav?.clipboard;
  const writeText = clipboard?.writeText;
  if (clipboard === undefined || typeof writeText !== "function") return undefined;
  return (text: string) => writeText.call(clipboard, text);
}

/**
 * Copies text using NSH's native `Clipboard.writeText`.
 * Falls back to `navigator.clipboard.writeText` only when `Clipboard.writeText`
 * is not a function (for example, in a non-NSH unit test shim).
 */
export async function copyTextWithResult(
  text: string,
  adapter?: ClipboardAdapter,
): Promise<ClipboardCopyResult> {
  const nativeWriteText = adapter
    ? adapter.nativeWriteText
    : getDefaultNativeWriteText();
  if (typeof nativeWriteText === "function") {
    try {
      const status = await nativeWriteText(text);
      if (status === "failed") {
        return { ok: false, error: CLIPBOARD_UNAVAILABLE_ERROR };
      }
      return status === "requested" ? { ok: true, requested: true } : { ok: true };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  }

  const browserWriteText = adapter
    ? adapter.browserWriteText
    : getDefaultBrowserWriteText();
  if (typeof browserWriteText !== "function") {
    return { ok: false, error: CLIPBOARD_UNAVAILABLE_ERROR };
  }
  try {
    await Promise.resolve(browserWriteText(text));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

export async function writeTextToClipboard(
  text: string,
  adapter?: ClipboardAdapter,
): Promise<boolean> {
  const result = await copyTextWithResult(text, adapter);
  return result.ok;
}
