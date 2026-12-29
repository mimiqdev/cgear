import type { EnvironmentId, PeerClientPairingGrant } from "../contracts";

/** The address of a linked host, filled into the manual pairing dialog. */
export interface LinkedPairingPrefill {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly useTls: boolean;
}

export type LinkedManualReason =
  | "not_full_access"
  | "cannot_manage_access"
  | "pairing_disabled"
  | "code_failed";

/**
 * How "Connect to act" ended. `unreachable`: this device cannot reach the host, so it must join
 * that host's network first. `manual`: the device reaches it but needs a pairing code from it.
 * `revoked`: the link this view reads through no longer works.
 */
export type LinkedConnectOutcome =
  | { readonly type: "connected" }
  | { readonly type: "unreachable"; readonly message: string; readonly prefill: LinkedPairingPrefill | null }
  | {
      readonly type: "manual";
      readonly reason: LinkedManualReason;
      readonly message: string;
      readonly prefill: LinkedPairingPrefill;
    }
  | { readonly type: "revoked"; readonly message: string };

export interface LinkedConnectSteps {
  readonly label: string;
  /** The linked host's address as the linking host knows it. */
  readonly baseUrl: string;
  readonly environmentId: EnvironmentId;
  /** This device already has a working connection to the host. */
  readonly connected: () => boolean;
  /** Whether this device reaches the host and the host answers as `environmentId`. */
  readonly reaches: () => Promise<"ok" | "unreachable" | "mismatch">;
  /** Null when the linking host may get a code, else why it may not. */
  readonly pairingBlocker: () => "not_full_access" | "cannot_manage_access" | null;
  /** Asks the linking host for a one-time code; throws its error. */
  readonly requestPairing: () => Promise<PeerClientPairingGrant>;
  /** Exchanges the code with the host itself; throws its error. */
  readonly pair: (grant: PeerClientPairingGrant, prefill: LinkedPairingPrefill) => Promise<void>;
}

export function parseLinkedBaseUrl(
  baseUrl: string,
): { host: string; port: number; useTls: boolean } | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const useTls = url.protocol === "https:";
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = url.port === "" ? (useTls ? 443 : 80) : Number(url.port);
    if (host === "" || !Number.isInteger(port)) return null;
    return { host, port, useTls };
  } catch {
    return null;
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failure that came from the network rather than from a host's answer. */
function isNetworkFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("status" in error && typeof (error as { status?: unknown }).status === "number") return false;
  return error instanceof TypeError || /network|fetch|timed? ?out|ECONNREFUSED|unreachable/i.test(errorMessage(error));
}

function unreachableOutcome(
  steps: LinkedConnectSteps,
  reach: "unreachable" | "mismatch",
  prefill: LinkedPairingPrefill | null,
): LinkedConnectOutcome {
  return {
    type: "unreachable",
    prefill,
    message:
      reach === "mismatch"
        ? `Another server answers at ${steps.baseUrl}, not ${steps.label}. Connect to ${steps.label}'s network, then try again.`
        : `This device can't reach ${steps.label} at ${steps.baseUrl}. Connect to the network ${steps.label} is on, then try again.`,
  };
}

/**
 * Connects this device to the host a linked thread runs on: reuse a working connection, get a
 * one-time code through the link when allowed, check the device can reach the host, then pair.
 * Without a code it leaves a manual pairing with the host's address filled in. T3 Code checks
 * reachability first; C-Gear asks for the code first because that request is how the link
 * vouches for a web client's origin, and the host only answers a browser on another origin
 * after that. An unused code expires on its own within a minute. It never answers the request
 * the user came for; that stays a separate, explicit action.
 */
export async function connectLinkedEnvironment(steps: LinkedConnectSteps): Promise<LinkedConnectOutcome> {
  if (steps.connected()) return { type: "connected" };
  const address = parseLinkedBaseUrl(steps.baseUrl);
  const prefill: LinkedPairingPrefill | null =
    address === null ? null : { environmentId: steps.environmentId, label: steps.label, ...address };
  if (prefill === null) return unreachableOutcome(steps, "unreachable", null);
  const blocker = steps.pairingBlocker();
  if (blocker !== null) {
    const reach = await steps.reaches();
    if (reach !== "ok") return unreachableOutcome(steps, reach, prefill);
    return {
      type: "manual",
      reason: blocker,
      prefill,
      message:
        blocker === "not_full_access"
          ? `The link to ${steps.label} doesn't have Full access. Pair with a code from ${steps.label}.`
          : `You can't manage access on the linked host. Pair with a code from ${steps.label}.`,
    };
  }
  let grant: PeerClientPairingGrant;
  try {
    grant = await steps.requestPairing();
  } catch (error) {
    const code = errorCode(error);
    if (code === "peer_link_revoked") {
      return { type: "revoked", message: `${steps.label} no longer accepts the link this view reads through.` };
    }
    if (code === "not_found") {
      return { type: "revoked", message: `The link to ${steps.label} was removed.` };
    }
    return {
      type: "manual",
      reason:
        code === "peer_client_pairing_disabled"
          ? "pairing_disabled"
          : code === "peer_link_not_full_access"
            ? "not_full_access"
            : "code_failed",
      prefill,
      message:
        code === "peer_client_pairing_disabled"
          ? `${steps.label} requires a pairing code from its own settings.`
          : `Couldn't get a pairing code through the link (${errorMessage(error)}). Pair with a code from ${steps.label}.`,
    };
  }
  const reach = await steps.reaches();
  if (reach !== "ok") return unreachableOutcome(steps, reach, prefill);
  try {
    await steps.pair(grant, prefill);
  } catch (error) {
    if (isNetworkFailure(error)) {
      return {
        type: "unreachable",
        prefill,
        message: `This device lost its connection to ${steps.label} while pairing. Check the network, then try again.`,
      };
    }
    return {
      type: "manual",
      reason: "code_failed",
      prefill,
      message: `Pairing with ${steps.label} failed (${errorMessage(error)}). Pair with a code from ${steps.label}.`,
    };
  }
  return { type: "connected" };
}
