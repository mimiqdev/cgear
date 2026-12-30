import type { RuntimeMode, ServerUpdateStatus, UpdateChannel } from "../contracts";

export const DEFAULT_SERVER_UPDATE_COMMAND = "cgear update";
export const NIGHTLY_SERVER_UPDATE_COMMAND = "cgear update --channel nightly";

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

/** Normalizes a git SHA to a lowercase 7-character short string, or `null` when unavailable. */
export function formatShortSha(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || trimmed === "unknown") return null;
  if (trimmed.length < 7 || !/^[0-9a-f]+$/.test(trimmed)) return null;
  return trimmed.slice(0, 7);
}

/** Formats version with optional short commit SHA when running on the `nightly` channel. */
export function formatVersionWithSha(
  version: string | null | undefined,
  commitSha: string | null | undefined,
  channel: UpdateChannel,
): string {
  const tag = formatVersionTag(version);
  if (channel !== "nightly") return tag;
  const short = formatShortSha(commitSha);
  return short !== null ? `${tag} (${short})` : tag;
}

export function updateCliCommandForChannel(channel: UpdateChannel): string {
  return channel === "nightly"
    ? NIGHTLY_SERVER_UPDATE_COMMAND
    : DEFAULT_SERVER_UPDATE_COMMAND;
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
  readonly currentCommitSha?: string | null;
  readonly clientVersion: string;
  readonly status: ServerUpdateStatus | null;
  readonly selectedChannel?: UpdateChannel;
  readonly maxRuntimeMode: RuntimeMode | null;
  readonly phase: ServerUpdatePhase;
}

export interface ServerUpdatePresentation {
  readonly channel: UpdateChannel;
  readonly currentVersionLabel: string;
  readonly currentCommitSha: string | null;
  readonly targetVersion: string | null;
  readonly latestCommitSha: string | null;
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
  const channel: UpdateChannel =
    input.selectedChannel ?? input.status?.channel ?? "stable";
  const currentVersion = input.status?.currentVersion ?? input.serverVersion;
  const currentCommitSha = formatShortSha(
    input.status?.currentCommitSha ?? input.currentCommitSha,
  );
  const latestCommitSha = formatShortSha(input.status?.latestCommitSha);
  const currentVersionLabel = formatVersionWithSha(
    currentVersion,
    currentCommitSha,
    channel,
  );
  const isOutdatedVsClient =
    channel === "stable" && isVersionOutdated(currentVersion, input.clientVersion);
  const statusMatchesChannel =
    input.status !== null && input.status.channel === channel;
  const remoteAvailable = statusMatchesChannel && input.status.updateAvailable === true;
  // Once the server has returned an explicit update check for the active channel,
  // trust it instead of letting the passive client-vs-server heuristic override it.
  const updateAvailable = statusMatchesChannel ? remoteAvailable : isOutdatedVsClient;
  const targetVersion = statusMatchesChannel
    ? input.status.latestVersion?.trim() || null
    : isOutdatedVsClient
      ? input.clientVersion
      : null;
  const hasPermission = input.maxRuntimeMode === "full-access";
  const canSelfRestart = statusMatchesChannel && input.status.canSelfRestart === true;
  const canRemoteUpdate = remoteAvailable && hasPermission && canSelfRestart;
  const showCliFallback =
    updateAvailable && (!hasPermission || (statusMatchesChannel && !canSelfRestart));

  let noticeText: string | null = null;
  if (updateAvailable) {
    if (channel === "nightly") {
      if (
        currentCommitSha !== null &&
        latestCommitSha !== null &&
        currentCommitSha !== latestCommitSha
      ) {
        noticeText = `Update available: ${currentCommitSha} → ${latestCommitSha}`;
      } else if (latestCommitSha !== null) {
        noticeText = `Update available: ${currentVersionLabel} → ${latestCommitSha}`;
      } else {
        noticeText = `Nightly update available (${currentVersionLabel})`;
      }
    } else if (targetVersion !== null && compareSemver(currentVersion, targetVersion) !== 0) {
      noticeText = `Update available: ${currentVersionLabel} → ${formatVersionTag(targetVersion)}`;
    } else {
      noticeText = `Server update available (${currentVersionLabel})`;
    }
  } else if (statusMatchesChannel) {
    noticeText = `Up to date (${currentVersionLabel})`;
  }

  return {
    channel,
    currentVersionLabel,
    currentCommitSha,
    targetVersion,
    latestCommitSha,
    updateAvailable,
    isOutdatedVsClient,
    canRemoteUpdate,
    showCliFallback,
    noticeText,
    cliCommand: updateCliCommandForChannel(channel),
  };
}
