import { openUrl, type OpenUrlResult } from "nsh";

const ALLOWED_EXTERNAL_SCHEMES: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "mailto:",
]);

// Matches NSH's `check_url` byte ceiling (`MAX_URL_LEN = 16 * 1024`).
const MAX_EXTERNAL_URL_LEN = 16 * 1024;

export interface ExternalUrlAdapter {
  readonly nativeOpenUrl?: (url: string) => Promise<OpenUrlResult>;
  readonly browserOpen?: (url: string, target?: string, features?: string) => unknown;
}

/**
 * Returns true when `rawUrl` is an absolute URL using an allowed external scheme
 * (`http:`, `https:`, or non-empty `mailto:`) with no whitespace or control characters.
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (
    trimmed === "" ||
    trimmed.length > MAX_EXTERNAL_URL_LEN ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (!ALLOWED_EXTERNAL_SCHEMES.has(scheme)) {
    return false;
  }
  if ((scheme === "http:" || scheme === "https:") && parsed.hostname === "") {
    return false;
  }
  if (scheme === "mailto:" && parsed.pathname === "" && parsed.search === "") {
    return false;
  }
  return true;
}

function getDefaultNativeOpenUrl(): ((url: string) => Promise<OpenUrlResult>) | undefined {
  return typeof openUrl === "function" ? (url: string) => openUrl(url) : undefined;
}

function getDefaultBrowserOpen():
  | ((url: string, target?: string, features?: string) => unknown)
  | undefined {
  const open = (
    globalThis as { open?: (u: string, target?: string, features?: string) => unknown }
  ).open;
  return typeof open === "function" ? open : undefined;
}

/**
 * Opens an external URL (`http:`, `https:`, or `mailto:`) using NSH's native `openUrl`.
 * Falls back to `globalThis.open(url, "_blank", "noopener,noreferrer")` only when
 * NSH `openUrl` is not a function (for example, in non-NSH unit test shims).
 */
export async function openExternalUrl(
  url: string,
  adapter?: ExternalUrlAdapter,
): Promise<boolean> {
  const trimmed = url.trim();
  if (!isSafeExternalUrl(trimmed)) {
    return false;
  }

  const nativeOpenUrl = adapter ? adapter.nativeOpenUrl : getDefaultNativeOpenUrl();
  if (typeof nativeOpenUrl === "function") {
    try {
      const result = await nativeOpenUrl(trimmed);
      return result?.opened === true;
    } catch {
      return false;
    }
  }

  const browserOpen = adapter ? adapter.browserOpen : getDefaultBrowserOpen();
  if (typeof browserOpen !== "function") {
    return false;
  }
  try {
    const opened = browserOpen(trimmed, "_blank", "noopener,noreferrer");
    return opened !== null;
  } catch {
    return false;
  }
}
