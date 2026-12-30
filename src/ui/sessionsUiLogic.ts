import type { AuthorizedSessionInfo } from "../contracts";
import type { IconName } from "./icons";
import { parsePairingPayload, type ParsedPairingPayload } from "./logic";

/**
 * Style A (45° diagonal mecha chamfer, top-left + bottom-right) for core action buttons.
 * Matches C-Gear's `ui-button-standard` constraint without pill rounding or left accent bars.
 */
export const MECHA_CHAMFER_STYLE = {
  borderRadius: 0,
  clipPath: "polygon(7px 0, 100% 0, 100% calc(100% - 7px), calc(100% - 7px) 100%, 0 100%, 0 7px)",
} as const;

export const SOFT_PRIMARY_BUTTON_CLASS =
  "border-0 shadow-none bg-sky-500/15 text-sky-700 hover:bg-sky-500/25 active:opacity-85 dark:bg-sky-400/15 dark:text-sky-300 dark:hover:bg-sky-400/25 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-60";

export const SOFT_DANGER_BUTTON_CLASS =
  "border-0 shadow-none bg-red-500/15 text-red-700 hover:bg-red-500/25 active:opacity-85 dark:bg-red-400/15 dark:text-red-300 dark:hover:bg-red-400/25 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-60";

export const SOFT_SUCCESS_BUTTON_CLASS =
  "border-0 shadow-none bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 active:opacity-85 dark:bg-emerald-400/15 dark:text-emerald-300 dark:hover:bg-emerald-400/25 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-60";

export const SOFT_NEUTRAL_BUTTON_CLASS =
  "border-0 shadow-none bg-muted text-foreground hover:bg-accent active:opacity-85 disabled:opacity-45";

export const GHOST_ACTION_BUTTON_CLASS =
  "border-0 shadow-none bg-transparent text-muted-foreground hover:bg-accent/70 hover:text-foreground active:opacity-80 disabled:opacity-40";

function parsePairingUrl(raw: string): ParsedPairingPayload | null {
  const trimmed = raw.trim();
  if (!/^(?:https?|cgear):\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const result: ParsedPairingPayload = {};
  const isHttps = parsed.protocol === "https:";
  const isHttp = parsed.protocol === "http:";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host !== "" && host !== "pair") {
    result.host = host;
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      result.port = portNum;
    }
  } else if (isHttps) {
    result.port = 443;
  } else if (isHttp) {
    result.port = 80;
  }
  if (isHttps) {
    result.useTls = true;
  } else if (isHttp) {
    result.useTls = false;
  }

  const params = parsed.searchParams;
  const code = params.get("code")?.trim();
  if (code) result.code = code;

  const publicKey =
    params.get("serverPublicKey")?.trim() ||
    params.get("publicKey")?.trim() ||
    params.get("key")?.trim();
  if (publicKey) result.serverPublicKey = publicKey;

  const tlsParam = params.get("useTls") ?? params.get("tls");
  if (tlsParam === "true" || tlsParam === "1") result.useTls = true;
  else if (tlsParam === "false" || tlsParam === "0") result.useTls = false;

  const hostParam = params.get("host")?.trim();
  if (hostParam) result.host = hostParam;

  const portParam = params.get("port")?.trim();
  if (portParam) {
    const portNum = Number(portParam);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      result.port = portNum;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Parses a pasted pairing payload from either invite JSON (`cgear invite --json`)
 * or a pairing URL (`http://`, `https://`, or `cgear://`).
 */
export function parsePairingInput(raw: string): ParsedPairingPayload | null {
  return parsePairingPayload(raw) ?? parsePairingUrl(raw);
}

/** Formats a compact summary line for the current pairing target and E2E key state. */
export function formatParsedPairingSummary(options: {
  host: string;
  port: string;
  useTls: boolean;
  serverPublicKey: string;
}): string {
  const scheme = options.useTls ? "https" : "http";
  const host = options.host.trim() || "?";
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const port = options.port.trim() || "?";
  const parts = [`${scheme}://${formattedHost}:${port}`];
  if (options.serverPublicKey.trim() !== "") {
    parts.push("E2E key pinned");
  }
  return parts.join(" · ");
}

/** Formats an ISO timestamp as a calm relative label (e.g. `4m ago`, `3d ago`). */
export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (iso === undefined || iso === null || iso === "") return "Never";
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return iso;
  const diffMs = nowMs - targetMs;
  const absSec = Math.floor(Math.abs(diffMs) / 1000);
  if (absSec < 45) return diffMs >= 0 ? "just now" : "in a moment";
  const absMin = Math.floor(absSec / 60);
  if (absMin < 60) return diffMs >= 0 ? `${absMin}m ago` : `in ${absMin}m`;
  const absHr = Math.floor(absMin / 60);
  if (absHr < 24) return diffMs >= 0 ? `${absHr}h ago` : `in ${absHr}h`;
  const absDay = Math.floor(absHr / 24);
  if (absDay < 30) return diffMs >= 0 ? `${absDay}d ago` : `in ${absDay}d`;
  const absMo = Math.floor(absDay / 30);
  if (absMo < 12) return diffMs >= 0 ? `${absMo}mo ago` : `in ${absMo}mo`;
  const absYr = Math.floor(absDay / 365);
  return diffMs >= 0 ? `${absYr}y ago` : `in ${absYr}y`;
}

/** Formats a live countdown string (`mm:ss` or `Hh Mm`) until an invite expires. */
export function formatExpiryCountdown(
  expiresAtIso: string | null | undefined,
  nowMs: number = Date.now(),
): { readonly label: string; readonly expired: boolean } {
  if (!expiresAtIso) return { label: "—", expired: false };
  const targetMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(targetMs)) return { label: expiresAtIso, expired: false };
  const remainingSec = Math.floor((targetMs - nowMs) / 1000);
  if (remainingSec <= 0) return { label: "Expired", expired: true };
  const hours = Math.floor(remainingSec / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  const seconds = remainingSec % 60;
  if (hours > 0) {
    return {
      label: `${hours}h ${String(minutes).padStart(2, "0")}m`,
      expired: false,
    };
  }
  return {
    label: `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
    expired: false,
  };
}

export function isSessionExpired(
  session: Pick<AuthorizedSessionInfo, "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  if (!session.expiresAt) return false;
  const expiresMs = Date.parse(session.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

export function isSessionInactive(
  session: Pick<AuthorizedSessionInfo, "revokedAt" | "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  return session.revokedAt !== null || isSessionExpired(session, nowMs);
}

export function isPeerServerSession(
  session: Pick<AuthorizedSessionInfo, "deviceType">,
): boolean {
  return session.deviceType?.trim().toLowerCase() === "peer-server";
}

export interface PartitionedSessions {
  readonly devices: AuthorizedSessionInfo[];
  readonly peerLinks: AuthorizedSessionInfo[];
  readonly history: AuthorizedSessionInfo[];
}

/** Splits authorized sessions into active devices, active peer-server links, and revoked/expired history. */
export function partitionAuthorizedSessions(
  sessions: readonly AuthorizedSessionInfo[],
  nowMs: number = Date.now(),
): PartitionedSessions {
  const devices: AuthorizedSessionInfo[] = [];
  const peerLinks: AuthorizedSessionInfo[] = [];
  const history: AuthorizedSessionInfo[] = [];

  for (const session of sessions) {
    if (isSessionInactive(session, nowMs)) {
      history.push(session);
    } else if (isPeerServerSession(session)) {
      peerLinks.push(session);
    } else {
      devices.push(session);
    }
  }
  return { devices, peerLinks, history };
}

/** Chooses a Kubai icon representing the session's device or link type. */
export function deviceIconForSession(
  session: Pick<AuthorizedSessionInfo, "deviceType" | "deviceOs">,
): IconName {
  const kind = (session.deviceType ?? "").trim().toLowerCase();
  if (kind === "peer-server") return "server";
  if (kind === "phone" || kind === "mobile" || kind === "handheld" || kind === "smartphone") {
    return "smartphone";
  }
  if (kind === "tablet" || kind === "ipad") return "tablet";
  if (kind === "laptop") return "laptop";
  if (kind === "web" || kind === "browser") return "globe";
  if (kind === "desktop") return "monitor";

  const os = (session.deviceOs ?? "").trim().toLowerCase();
  if (os === "ios" || os === "android") return "smartphone";
  if (os === "web" || os === "browser") return "globe";
  return "monitor";
}

export function formatDeviceMetaLabel(
  session: Pick<AuthorizedSessionInfo, "deviceType" | "deviceOs">,
): string | null {
  const kind = (session.deviceType ?? "").trim().toLowerCase();
  if (kind === "peer-server") return "Peer server";
  const os = (session.deviceOs ?? "").trim().toLowerCase();
  if (os === "macos" || os === "darwin") return "macOS";
  if (os === "linux") return "Linux";
  if (os === "windows" || os === "win32") return "Windows";
  if (os === "ios") return "iOS";
  if (os === "android") return "Android";
  if (os === "web" || os === "browser") return "Web";
  if (os !== "") return session.deviceOs?.trim() ?? null;
  if (kind !== "") return session.deviceType?.trim() ?? null;
  return null;
}

export function formatScopeCountLabel(scopes: readonly string[]): string {
  const count = scopes.length;
  return count === 1 ? "1 scope" : `${count} scopes`;
}
