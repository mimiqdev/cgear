import type { RuntimeMode, ServerUpdateStatus } from "../contracts";

export const DEFAULT_SERVER_UPDATE_COMMAND = "cgear update";

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly pre: readonly string[];
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^[vV]/, "");
  if (trimmed === "") return null;
  const withoutBuild = trimmed.split("+", 1)[0] ?? "";
  const dashIdx = withoutBuild.indexOf("-");
  const core = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? null : withoutBuild.slice(dashIdx + 1);

  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }

  const pre: string[] = [];
  if (preStr !== null) {
    if (preStr === "") return null;
    for (const ident of preStr.split(".")) {
      if (ident === "" || !/^[0-9A-Za-z]+$/.test(ident)) return null;
      pre.push(ident);
    }
  }

  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    pre,
  };
}

function comparePreIdent(a: string, b: string): number {
  const aIsNum = /^\d+$/.test(a);
  const bIsNum = /^\d+$/.test(b);
  if (aIsNum && bIsNum) {
    const an = Number(a);
    const bn = Number(b);
    return an < bn ? -1 : an > bn ? 1 : 0;
  }
  if (aIsNum) return -1;
  if (bIsNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compares two semver strings (with optional leading `v`).
 * Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`, or `null` if invalid.
 */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === null || pb === null) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = comparePreIdent(pa.pre[i]!, pb.pre[i]!);
    if (cmp !== 0) return cmp < 0 ? -1 : 1;
  }
  if (pa.pre.length === pb.pre.length) return 0;
  return pa.pre.length < pb.pre.length ? -1 : 1;
}

/** Returns `true` when `current` is strictly older than `reference`. */
export function isVersionOutdated(
  current: string | null | undefined,
  reference: string | null | undefined,
): boolean {
  return compareSemver(current, reference) === -1;
}

export function formatVersionTag(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return "unknown";
  return trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed : `v${trimmed}`;
}

export type ServerUpdatePhase =
  | "idle"
  | "checking"
  | "confirming"
  | "updating"
  | "restarting"
  | "error";

export interface ServerUpdateUiSnapshot {
  readonly serverVersion: string | null;
  readonly clientVersion: string;
  readonly status: ServerUpdateStatus | null;
  readonly maxRuntimeMode: RuntimeMode | null;
  readonly phase: ServerUpdatePhase;
}

export interface ServerUpdatePresentation {
  readonly currentVersionLabel: string;
  readonly targetVersion: string | null;
  readonly updateAvailable: boolean;
  readonly isOutdatedVsClient: boolean;
  readonly canRemoteUpdate: boolean;
  readonly showCliFallback: boolean;
  readonly noticeText: string | null;
  readonly cliCommand: string;
}

export function deriveServerUpdatePresentation(
  input: ServerUpdateUiSnapshot,
): ServerUpdatePresentation {
  const currentVersion = input.status?.currentVersion ?? input.serverVersion;
  const currentVersionLabel = formatVersionTag(currentVersion);
  const isOutdatedVsClient = isVersionOutdated(currentVersion, input.clientVersion);
  const remoteAvailable = input.status?.updateAvailable === true;
  // Once the server has returned an explicit update check, trust it instead of
  // letting the passive client-vs-server heuristic override it or emit `vX → vX`.
  const updateAvailable = input.status !== null ? remoteAvailable : isOutdatedVsClient;
  const targetVersion =
    input.status !== null
      ? input.status.latestVersion?.trim() || null
      : isOutdatedVsClient
        ? input.clientVersion
        : null;
  const hasPermission = input.maxRuntimeMode === "full-access";
  const canSelfRestart = input.status?.canSelfRestart === true;
  const canRemoteUpdate = remoteAvailable && hasPermission && canSelfRestart;
  const showCliFallback = updateAvailable && (!hasPermission || (input.status !== null && !canSelfRestart));

  let noticeText: string | null = null;
  if (updateAvailable) {
    if (targetVersion !== null && compareSemver(currentVersion, targetVersion) !== 0) {
      noticeText = `Update available: ${currentVersionLabel} → ${formatVersionTag(targetVersion)}`;
    } else {
      noticeText = `Server update available (${currentVersionLabel})`;
    }
  } else if (input.status !== null) {
    noticeText = `Up to date (${currentVersionLabel})`;
  }

  return {
    currentVersionLabel,
    targetVersion,
    updateAvailable,
    isOutdatedVsClient,
    canRemoteUpdate,
    showCliFallback,
    noticeText,
    cliCommand: DEFAULT_SERVER_UPDATE_COMMAND,
  };
}
