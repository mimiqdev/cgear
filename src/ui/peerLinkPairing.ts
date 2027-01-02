import type {
  AdvertisedEndpointKind,
  AdvertisedEndpointsResponse,
  EnvironmentId,
  PeerLinkRecord,
} from "../contracts";
import type { SavedEnvironment } from "../runtime";

export const MANUAL_PEER_CHOICE = "__manual__";
export const BROKERED_INVITE_TTL_SECS = 60;

export interface PeerEndpointTarget {
  readonly host: string;
  readonly port: number;
  readonly useTls: boolean;
  readonly baseUrl: string;
}

export interface RankedPeerEndpoints {
  readonly primary: PeerEndpointTarget;
  readonly alternateUrls: string[];
}

export type LinkBackOffer =
  | {
      readonly offered: true;
      readonly primary: PeerEndpointTarget;
      readonly alternateUrls: string[];
    }
  | {
      readonly offered: false;
      readonly reason: string;
    };

export type PeerLinkHealthState = "healthy" | "degraded" | "unknown";

export interface PeerLinkHealthSummary {
  readonly state: PeerLinkHealthState;
  readonly label: string;
  readonly detail: string | null;
}

export function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return true;
  }
  return false;
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") || !trimmed.includes(":")) return trimmed;
  return `[${trimmed}]`;
}

export function buildEndpointBaseUrl(host: string, port: number, useTls: boolean): string {
  const scheme = useTls ? "https" : "http";
  return `${scheme}://${formatHostForUrl(host)}:${port}`;
}

export function parseEndpointUrl(rawUrl: string): PeerEndpointTarget | null {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  const useTls = parsed.protocol === "https:";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || isLoopbackHost(host)) {
    return null;
  }
  const port = parsed.port !== "" ? Number(parsed.port) : useTls ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const baseUrl = buildEndpointBaseUrl(host, port, useTls);
  return { host, port, useTls, baseUrl };
}

function endpointRank(kind: AdvertisedEndpointKind, url: string): number {
  if (kind === "tailscale") {
    // Prefer MagicDNS or HTTPS slightly? Keep stable order: IP/MagicDNS both rank above LAN.
    return url.startsWith("https://") ? 0 : 1;
  }
  if (kind === "lan") {
    return url.startsWith("https://") ? 2 : 3;
  }
  return 99;
}

export function peerTargetTitle(target: SavedEnvironment): string {
  if (isLoopbackHost(target.host)) return target.displayName;
  return `${target.displayName} (${buildEndpointBaseUrl(target.host, target.port, target.useTls)})`;
}

interface PeerAddress {
  readonly target: PeerEndpointTarget;
  readonly label: string;
}

/** Use the same ordered, distinct origins for the selector and automatic pairing. */
export function routablePeerAddresses(
  response: AdvertisedEndpointsResponse | null | undefined,
  fallbackEnv?: Pick<SavedEnvironment, "host" | "port" | "useTls"> | null,
): PeerAddress[] {
  if (!response) {
    if (!fallbackEnv) return [];
    const { host, port, useTls } = fallbackEnv;
    const target = parseEndpointUrl(buildEndpointBaseUrl(host, port, useTls));
    return target ? [{ target, label: "Saved address" }] : [];
  }

  const candidates: Array<PeerAddress & { rank: number }> = [];
  const seen = new Set<string>();
  for (const endpoint of response.endpoints) {
    if (endpoint.kind === "loopback") continue;
    const target = parseEndpointUrl(endpoint.url);
    if (!target || seen.has(target.baseUrl)) continue;
    seen.add(target.baseUrl);
    candidates.push({
      target,
      label: endpoint.label,
      rank: endpointRank(endpoint.kind, target.baseUrl),
    });
  }
  return candidates.sort((a, b) => a.rank - b.rank);
}

export function peerAddressItems(addresses: readonly PeerAddress[]) {
  const items = addresses.map(({ target, label }) => ({
    value: target.baseUrl,
    title: `${label} · ${target.baseUrl}`,
  }));
  if (items.length === 0) return [];
  if (items.length === 1) return [{ value: "auto", title: items[0]!.title }];
  return [{ value: "auto", title: "Auto (try all advertised)" }, ...items];
}

export function selectPeerEndpoints(
  addresses: readonly PeerAddress[],
  choice: string,
): RankedPeerEndpoints | null {
  if (choice !== "auto") {
    const selected = addresses.find(({ target }) => target.baseUrl === choice);
    return selected ? { primary: selected.target, alternateUrls: [] } : null;
  }
  const [first, ...others] = addresses;
  return first ? {
    primary: first.target,
    alternateUrls: others.map(({ target }) => target.baseUrl),
  } : null;
}

export function rankRoutableEndpoints(
  response: AdvertisedEndpointsResponse | null | undefined,
  fallbackEnv?: Pick<SavedEnvironment, "host" | "port" | "useTls"> | null,
): RankedPeerEndpoints | null {
  return selectPeerEndpoints(routablePeerAddresses(response, fallbackEnv), "auto");
}

/**
 * Returns other connected environments that are not the source environment itself
 * and are not already actively linked from the source environment.
 */
export function filterBrokerableTargetEnvironments(
  sourceEnvironmentId: EnvironmentId | null,
  environments: readonly SavedEnvironment[],
  isConnected: (environmentId: EnvironmentId) => boolean,
  sourcePeerLinks: readonly PeerLinkRecord[],
): SavedEnvironment[] {
  if (sourceEnvironmentId === null) return [];
  const linkedEnvIds = new Set<EnvironmentId>();
  for (const link of sourcePeerLinks) {
    if (link.revokedAt === undefined || link.revokedAt === null) {
      linkedEnvIds.add(link.peerEnvironmentId);
    }
  }
  return environments.filter(
    (env) =>
      env.environmentId !== sourceEnvironmentId &&
      !linkedEnvIds.has(env.environmentId) &&
      isConnected(env.environmentId),
  );
}

/**
 * Determines whether the UI may offer `Also link back (bidirectional)` for a brokered link.
 */
export function computeLinkBackOffer(
  sourceEnv: Pick<SavedEnvironment, "environmentId" | "displayName" | "host" | "port" | "useTls">,
  targetEnv: Pick<SavedEnvironment, "environmentId" | "displayName">,
  sourceEndpoints: AdvertisedEndpointsResponse | null | undefined,
  targetExistingLinks: readonly PeerLinkRecord[],
  hasSourceAccessWrite: boolean,
): LinkBackOffer {
  if (!hasSourceAccessWrite) {
    return {
      offered: false,
      reason: `Your session on ${sourceEnv.displayName} cannot create pairing codes`,
    };
  }
  const hasReverseLink = targetExistingLinks.some(
    (link) =>
      (link.revokedAt === undefined || link.revokedAt === null) &&
      link.peerEnvironmentId === sourceEnv.environmentId,
  );
  if (hasReverseLink) {
    return {
      offered: false,
      reason: `${targetEnv.displayName} already links back to ${sourceEnv.displayName}`,
    };
  }
  const ranked = rankRoutableEndpoints(sourceEndpoints, sourceEndpoints == null ? sourceEnv : null);
  if (ranked === null) {
    return {
      offered: false,
      reason: "Source server has no LAN or Tailscale address reachable from other machines",
    };
  }
  return {
    offered: true,
    primary: ranked.primary,
    alternateUrls: ranked.alternateUrls,
  };
}

/**
 * Classifies a peer link's reachability health for badge rendering.
 */
export function classifyPeerLinkHealth(link: PeerLinkRecord): PeerLinkHealthSummary {
  const err = link.lastError?.trim() ?? "";
  if (err !== "") {
    return {
      state: "degraded",
      label: "Unreachable",
      detail: err,
    };
  }
  if (link.lastReachableAt !== undefined && link.lastReachableAt !== null && link.lastReachableAt !== "") {
    return {
      state: "healthy",
      label: "Healthy",
      detail: null,
    };
  }
  return {
    state: "unknown",
    label: "Unknown",
    detail: null,
  };
}

/**
 * Returns true when this client can see an active reverse peer link on the target server
 * pointing back to `sourceEnvironmentId`.
 */
export function hasReversePeerLink(
  sourceEnvironmentId: EnvironmentId | null,
  link: PeerLinkRecord,
  linksForEnvironment: (environmentId: EnvironmentId) => readonly PeerLinkRecord[],
): boolean {
  if (sourceEnvironmentId === null) return false;
  const targetLinks = linksForEnvironment(link.peerEnvironmentId);
  return targetLinks.some(
    (candidate) =>
      (candidate.revokedAt === undefined || candidate.revokedAt === null) &&
      candidate.peerEnvironmentId === sourceEnvironmentId,
  );
}
