import { Clipboard, type ClipboardWrite } from "nsh";
import {
  PROTOCOL_VERSION,
  type AuthorizedSessionInfo,
  type AuthScope,
  type EnvironmentDescriptor,
  type EnvironmentId,
  type ProviderInstanceDescriptor,
  type RuntimeMode,
  type SessionId,
} from "../contracts";
import {
  checkProtocolVersion,
  type ConnectionState,
  type CredentialStorageCapability,
  type ProtocolVersionMismatchError,
  type ProtocolVersionMismatchReason,
  type SavedEnvironment,
} from "../runtime";
import { connectionMeta, describeError, formatHostPort, runtimeModeLabel, type Tone } from "./logic";

export type DiagnosticsCondition =
  | "none"
  | "unregistered"
  | "missing_credential"
  | "auth_error"
  | "protocol_blocked"
  | "reconnecting"
  | "connecting"
  | "disconnected"
  | "provider_issue"
  | "connected";

export type DiagnosticHopId = "credential" | "endpoint" | "protocol" | "session" | "stream";

export type DiagnosticHopResult = "ok" | "failed" | "unchecked";

export interface DiagnosticHop {
  readonly id: DiagnosticHopId;
  readonly label: string;
  readonly result: DiagnosticHopResult;
  readonly detail?: string;
}

export interface DiagnosticRowEntry {
  readonly key: string;
  readonly testID: string;
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface DiagnosticProviderEntry {
  readonly instanceId: string;
  readonly displayName: string;
  readonly driver: string;
  readonly enabled: boolean;
  readonly statusLabel: string;
  readonly statusTone: Tone;
  readonly detail: string | null;
}

export interface DiagnosticSessionSummary {
  readonly found: boolean;
  readonly sessionId: SessionId;
  readonly label: string | null;
  readonly scopes: readonly AuthScope[];
  readonly maxRuntimeMode: RuntimeMode | null;
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
}

export interface ConnectionDiagnosticsInput {
  readonly environmentId: EnvironmentId | null;
  readonly saved: SavedEnvironment | null;
  readonly missingCredential: boolean;
  readonly connectionState: ConnectionState | null;
  readonly lastError: string | null;
  readonly descriptor: EnvironmentDescriptor | null;
  readonly providers: readonly ProviderInstanceDescriptor[];
  readonly projectCount: number;
  readonly threadCount: number;
  readonly protocolError: ProtocolVersionMismatchError | null;
  readonly isProtocolBlocked: boolean;
  readonly isStopped: boolean;
  readonly credentialStorageCapability: CredentialStorageCapability;
  readonly expectedProtocolVersion?: number;
}

export interface ConnectionDiagnosticsModel {
  readonly environmentId: EnvironmentId | null;
  readonly hostLabel: string | null;
  readonly endpoint: string | null;
  readonly condition: DiagnosticsCondition;
  readonly hasIssue: boolean;
  readonly statusLabel: string;
  readonly statusTone: Tone;
  readonly headline: string;
  readonly hops: readonly DiagnosticHop[];
  readonly steps: readonly string[];
  readonly lastError: string | null;
  readonly protocolStatusLabel: string;
  readonly protocolReason: ProtocolVersionMismatchReason | null;
  readonly protocolExpected: number;
  readonly protocolActual: number | null;
  readonly supervisorStateLabel: string;
  readonly credentialStatusLabel: string;
  readonly credentialStorageLabel: string;
  readonly credentialStorageNote: string | null;
  readonly sessionId: SessionId | null;
  readonly sessionMaxPermissionLabel: string;
  readonly providerCount: number;
  readonly projectCount: number;
  readonly threadCount: number;
  readonly providerEntries: readonly DiagnosticProviderEntry[];
  readonly canRetry: boolean;
  readonly canRefreshProviders: boolean;
  readonly canCheckSession: boolean;
  readonly canClearCredential: boolean;
  readonly shouldSuggestRePair: boolean;
  readonly retryDisabledReason: string | null;
  readonly rows: readonly DiagnosticRowEntry[];
  readonly reportText: string;
}

export interface ClipboardResult {
  readonly requested?: boolean;
  readonly ok: boolean;
  readonly error?: string;
}

export interface DiagnosticScopeToken {
  readonly generation: number;
  readonly environmentId: EnvironmentId | null;
}

export function isDiagnosticScopeCurrent(
  captured: DiagnosticScopeToken,
  currentGeneration: number,
  currentEnvironmentId: EnvironmentId | null,
  disposed: boolean,
): boolean {
  return (
    !disposed &&
    captured.generation === currentGeneration &&
    captured.environmentId === currentEnvironmentId
  );
}

/**
 * Strips credentials, bearer headers, query tokens/tickets/invite codes, and
 * JSON token fields from diagnostic strings before rendering or copying.
 */
export function redactDiagnosticText(
  text: string,
  secretToken?: string | null,
): string {
  let out = text;
  if (secretToken !== undefined && secretToken !== null && secretToken !== "") {
    out = out.split(secretToken).join("[redacted]");
    const encoded = encodeURIComponent(secretToken);
    if (encoded !== secretToken && encoded !== "") {
      out = out.split(encoded).join("[redacted]");
    }
  }
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]");
  out = out.replace(
    /([?&](?:token|access_token|accessToken|ticket|code)=)[^&\s"'<>]+/gi,
    "$1[redacted]",
  );
  out = out.replace(
    /("(?:accessToken|access_token|token|bearerToken|ticket|code)"\s*:\s*")[^"]*(")/gi,
    "$1[redacted]$2",
  );
  return out;
}

function protocolReasonLabel(reason: ProtocolVersionMismatchReason): string {
  switch (reason) {
    case "missing":
      return "missing protocolVersion";
    case "invalid":
      return "invalid protocolVersion";
    case "older":
      return "server older than client";
    case "newer":
      return "server newer than client";
  }
}

function formatCredentialStorage(capability: CredentialStorageCapability): {
  label: string;
  note: string | null;
} {
  const persistence = capability.persistent ? "persistent" : "non-persistent";
  const availability = capability.available ? "" : ", unavailable";
  const label = `${capability.protection} (${capability.backend}, ${persistence}${availability})`;
  const note =
    capability.reason !== undefined && capability.reason.trim() !== ""
      ? redactDiagnosticText(capability.reason.trim())
      : capability.protection === "plaintext"
        ? "Credentials are stored in plaintext NSH Storage without OS keyring protection."
        : null;
  return { label, note };
}

function summarizeProviderEntries(
  providers: readonly ProviderInstanceDescriptor[],
  secretToken: string | null,
): DiagnosticProviderEntry[] {
  return providers.map((provider) => {
    switch (provider.status.type) {
      case "ready":
        return {
          instanceId: provider.instanceId,
          displayName: provider.displayName,
          driver: provider.driver,
          enabled: provider.enabled,
          statusLabel: provider.enabled ? "Ready" : "Disabled",
          statusTone: provider.enabled ? "success" : "neutral",
          detail: null,
        };
      case "starting":
        return {
          instanceId: provider.instanceId,
          displayName: provider.displayName,
          driver: provider.driver,
          enabled: provider.enabled,
          statusLabel: "Starting",
          statusTone: "info",
          detail: null,
        };
      case "unavailable":
        return {
          instanceId: provider.instanceId,
          displayName: provider.displayName,
          driver: provider.driver,
          enabled: provider.enabled,
          statusLabel: "Unavailable",
          statusTone: provider.enabled ? "warning" : "neutral",
          detail:
            provider.status.reason.trim() !== ""
              ? redactDiagnosticText(provider.status.reason, secretToken)
              : null,
        };
      case "error":
        return {
          instanceId: provider.instanceId,
          displayName: provider.displayName,
          driver: provider.driver,
          enabled: provider.enabled,
          statusLabel: "Error",
          statusTone: "danger",
          detail:
            provider.status.message.trim() !== ""
              ? redactDiagnosticText(provider.status.message, secretToken)
              : null,
        };
    }
  });
}

function isLikelyNetworkError(message: string | null): boolean {
  if (message === null) return false;
  return /fetch|network|connect|refused|reset|timeout|timed out|unreachable|dns|socket|tls|certificate|handshake|offline/i.test(
    message,
  );
}

export function summarizeAuthorizedSession(
  sessions: readonly AuthorizedSessionInfo[],
  sessionId: SessionId | null,
  secretToken?: string | null,
): DiagnosticSessionSummary | null {
  if (sessionId === null) return null;
  const match = sessions.find((entry) => entry.sessionId === sessionId);
  if (match === undefined) {
    return {
      found: false,
      sessionId,
      label: null,
      scopes: [],
      maxRuntimeMode: null,
      lastSeenAt: null,
      revokedAt: null,
    };
  }
  return {
    found: true,
    sessionId: match.sessionId,
    label: redactDiagnosticText(match.label, secretToken),
    scopes: match.scopes,
    maxRuntimeMode: match.maxRuntimeMode,
    lastSeenAt: match.lastSeenAt,
    revokedAt: match.revokedAt,
  };
}

export function formatDiagnosticsReport(
  model: Omit<ConnectionDiagnosticsModel, "reportText">,
  sessionSummary?: DiagnosticSessionSummary | null,
): string {
  const hopMark = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;
  const lines: string[] = [
    `C-Gear diagnostics${model.hostLabel !== null ? ` — ${model.hostLabel}` : ""}`,
    `Status: ${model.statusLabel}`,
    `Summary: ${model.headline}`,
    "",
    "Checks:",
    ...model.hops.map((hop) =>
      `- ${hop.label}: ${hopMark[hop.result]}${hop.detail ? ` (${hop.detail})` : ""}`,
    ),
    "",
    "Facts:",
    ...model.rows.map((row) => `${row.label}: ${row.value}`),
  ];
  if (model.lastError !== null) {
    lines.push("", `Last error: ${model.lastError}`);
  }
  if (model.providerEntries.length > 0) {
    lines.push("", "Providers:");
    for (const provider of model.providerEntries) {
      lines.push(
        `- ${provider.displayName} (${provider.driver}): ${provider.statusLabel}${provider.detail ? ` — ${provider.detail}` : ""}`,
      );
    }
  }
  if (sessionSummary !== undefined && sessionSummary !== null) {
    lines.push("", "Session check:");
    if (!sessionSummary.found) {
      lines.push(`- Session ${sessionSummary.sessionId} was not returned by the server.`);
    } else {
      lines.push(`- Label: ${sessionSummary.label ?? "—"}`);
      lines.push(`- Scopes: ${sessionSummary.scopes.join(", ") || "none"}`);
      lines.push(
        `- Revoked: ${sessionSummary.revokedAt !== null ? sessionSummary.revokedAt : "no"}`,
      );
    }
  }
  if (model.steps.length > 0) {
    lines.push("", "What to try:", ...model.steps.map((step, i) => `${i + 1}. ${step}`));
  }
  return redactDiagnosticText(lines.join("\n"));
}

/**
 * Computes a complete, token-free diagnostics model strictly from real
 * `ClientRegistry` / `EnvironmentStore` / `EnvironmentSupervisor` state.
 */
export function buildConnectionDiagnostics(
  input: ConnectionDiagnosticsInput,
): ConnectionDiagnosticsModel {
  const expectedProtocol = input.expectedProtocolVersion ?? PROTOCOL_VERSION;
  const secretToken = input.saved?.token ?? null;
  const storage = formatCredentialStorage(input.credentialStorageCapability);
  const endpoint = input.saved !== null ? formatHostPort(input.saved) : null;
  const hostLabel =
    input.saved !== null
      ? input.saved.displayName.trim() !== ""
        ? input.saved.displayName.trim()
        : endpoint
      : input.environmentId;
  const redactedLastError =
    input.lastError !== null && input.lastError.trim() !== ""
      ? redactDiagnosticText(input.lastError.trim(), secretToken)
      : null;

  const detectedProtocolError =
    input.protocolError ??
    (input.descriptor !== null ? checkProtocolVersion(input.descriptor, expectedProtocol) : null);
  const protocolBlocked = input.isProtocolBlocked || detectedProtocolError !== null;
  const protocolReason = detectedProtocolError?.reason ?? null;
  const protocolActual =
    detectedProtocolError !== null
      ? detectedProtocolError.actualProtocolVersion
      : input.descriptor !== null
        ? input.descriptor.protocolVersion
        : null;

  const protocolStatusLabel = protocolBlocked
    ? protocolReason !== null
      ? `Blocked (${protocolReasonLabel(protocolReason)})`
      : "Blocked (protocol mismatch)"
    : input.descriptor !== null
      ? `Compatible (v${input.descriptor.protocolVersion})`
      : "Not checked";

  const hasSaved = input.saved !== null;
  const hasConnection = input.connectionState !== null;
  const effectiveState: ConnectionState = input.connectionState ?? "disconnected";
  const baseConnectionMeta = connectionMeta(effectiveState);

  const credentialStatusLabel = input.missingCredential
    ? "Missing (re-pair required)"
    : hasSaved && secretToken !== null && secretToken !== ""
      ? "Present (hidden)"
      : !input.credentialStorageCapability.available
        ? "Unavailable"
        : "Not paired";

  const supervisorStateLabel = !hasConnection
    ? "Not running"
    : effectiveState === "auth_error"
      ? "Blocked (auth error)"
      : protocolBlocked
        ? "Blocked (protocol mismatch)"
        : input.isStopped
          ? "Stopped"
          : "Active";

  const providerEntries = summarizeProviderEntries(input.providers, secretToken);
  const providerIssues = providerEntries.filter(
    (entry) => entry.enabled && (entry.statusTone === "danger" || entry.statusTone === "warning"),
  );

  let condition: DiagnosticsCondition;
  if (input.environmentId === null) {
    condition = "none";
  } else if (input.missingCredential) {
    condition = "missing_credential";
  } else if (!hasSaved && !hasConnection) {
    condition = "unregistered";
  } else if (effectiveState === "auth_error") {
    condition = "auth_error";
  } else if (protocolBlocked) {
    condition = "protocol_blocked";
  } else if (effectiveState === "reconnecting") {
    condition = "reconnecting";
  } else if (effectiveState === "connecting") {
    condition = "connecting";
  } else if (effectiveState === "connected") {
    condition = providerIssues.length > 0 ? "provider_issue" : "connected";
  } else {
    condition = "disconnected";
  }

  let statusLabel = baseConnectionMeta.label;
  let statusTone: Tone = baseConnectionMeta.tone;
  let headline = "";
  const steps: string[] = [];

  switch (condition) {
    case "none":
      statusLabel = "No server";
      statusTone = "neutral";
      headline = "No active server selected.";
      break;
    case "unregistered":
      statusLabel = "Unavailable";
      statusTone = "neutral";
      headline = `Environment ${input.environmentId} is not currently registered.`;
      steps.push("Select another paired server or pair this host again.");
      break;
    case "missing_credential":
      statusLabel = "Missing credential";
      statusTone = "danger";
      headline =
        "The saved server profile has no stored credential, so automatic reconnection is paused.";
      steps.push(
        "Create a fresh pairing invite on the host and re-pair this environment.",
        "If this host is no longer used, remove the saved environment from the pairing dialog.",
      );
      break;
    case "auth_error":
      statusLabel = "Auth error";
      statusTone = "danger";
      headline =
        redactedLastError ??
        "The server rejected or revoked this session credential. Automatic retry is stopped.";
      steps.push(
        "Create a new pairing invite on the host and re-pair this device.",
        "Clear the stale credential below if you want to remove the rejected session locally while keeping the host address.",
      );
      break;
    case "protocol_blocked":
      statusLabel = "Protocol blocked";
      statusTone = "danger";
      headline =
        detectedProtocolError !== null
          ? redactDiagnosticText(detectedProtocolError.message, secretToken)
          : (redactedLastError ??
            `Protocol mismatch with server (client expects protocol v${expectedProtocol}).`);
      if (protocolReason === "newer") {
        steps.push(
          `Update this client to match server protocol v${protocolActual ?? "?"}.`,
          "After updating, click Retry connection to re-probe /api/environment.",
        );
      } else if (protocolReason === "older" || protocolReason === "missing") {
        steps.push(
          `Update cgear-server on the host to report protocolVersion ${expectedProtocol}.`,
          "After restarting the server, click Retry connection to re-probe /api/environment.",
        );
      } else {
        steps.push(
          "Verify the endpoint points to a valid cgear-server instance and inspect /api/environment.",
          "Click Retry connection to re-probe after fixing the endpoint.",
        );
      }
      break;
    case "reconnecting":
      statusLabel = "Reconnecting";
      statusTone = "warning";
      headline =
        redactedLastError ??
        `Lost live connection to ${hostLabel ?? "the server"}; retrying automatically.`;
      steps.push(
        endpoint !== null
          ? `Confirm cgear-server is running and reachable at ${endpoint}.`
          : "Confirm cgear-server is running and reachable over the network.",
        "Click Retry connection to skip the backoff wait and reconnect immediately.",
        "If the server was replaced or reset, re-pair with a fresh invite code.",
      );
      break;
    case "connecting":
      statusLabel = "Connecting";
      statusTone = "info";
      headline = `Connecting to ${endpoint ?? hostLabel ?? "the server"}.`;
      steps.push(
        "Wait for the initial handshake to finish, or click Retry connection if it appears stalled.",
      );
      break;
    case "disconnected":
      statusLabel = "Disconnected";
      statusTone = "neutral";
      headline =
        redactedLastError ??
        (input.isStopped
          ? "The connection supervisor for this environment is stopped."
          : `Not currently connected to ${endpoint ?? hostLabel ?? "the server"}.`);
      steps.push(
        endpoint !== null
          ? `Verify cgear-server is listening at ${endpoint} and TLS matches the host configuration.`
          : "Verify the host IP, port, and TLS setting.",
        "Click Retry connection to start connecting now.",
      );
      break;
    case "provider_issue":
      statusLabel = "Connected";
      statusTone = "warning";
      headline = `Connected, but ${providerIssues.length} enabled provider${providerIssues.length === 1 ? " is" : "s are"} unavailable or reporting an error.`;
      steps.push(
        "Click Refresh to reload provider status from the server.",
        "Inspect provider CLI configuration in Settings → Providers.",
      );
      break;
    case "connected":
      statusLabel = "Connected";
      statusTone = "success";
      headline = `Direct connection to ${endpoint ?? hostLabel ?? "the server"} is healthy.`;
      break;
  }

  const endpointOk =
    condition === "connected" ||
    condition === "provider_issue" ||
    input.descriptor !== null ||
    protocolBlocked ||
    condition === "auth_error";
  const endpointFailed =
    !endpointOk &&
    (condition === "reconnecting" || condition === "disconnected") &&
    isLikelyNetworkError(redactedLastError);

  const hops: DiagnosticHop[] = [
    {
      id: "credential",
      label: "Saved credential",
      result:
        condition === "missing_credential" || condition === "auth_error"
          ? "failed"
          : hasSaved
            ? "ok"
            : "unchecked",
      ...(condition === "missing_credential"
        ? { detail: "missing" }
        : condition === "auth_error"
          ? { detail: "rejected" }
          : hasSaved
            ? { detail: "present (hidden)" }
            : {}),
    },
    {
      id: "endpoint",
      label: endpoint !== null ? `Direct endpoint (${endpoint})` : "Direct endpoint",
      result: endpointOk ? "ok" : endpointFailed ? "failed" : "unchecked",
      ...(endpointFailed ? { detail: "unreachable" } : endpointOk ? { detail: "reachable" } : {}),
    },
    {
      id: "protocol",
      label: `Protocol compatibility (expected v${expectedProtocol})`,
      result: protocolBlocked
        ? "failed"
        : input.descriptor !== null
          ? "ok"
          : "unchecked",
      ...(protocolBlocked
        ? {
            detail:
              protocolActual !== null
                ? `server v${protocolActual}`
                : (protocolReason ?? "mismatch"),
          }
        : input.descriptor !== null
          ? { detail: `server v${input.descriptor.protocolVersion}` }
          : {}),
    },
    {
      id: "session",
      label: "Authorized session",
      result:
        condition === "auth_error" || condition === "missing_credential"
          ? "failed"
          : condition === "connected" || condition === "provider_issue"
            ? "ok"
            : "unchecked",
      ...(condition === "auth_error"
        ? { detail: "401/403 or revoked" }
        : condition === "missing_credential"
          ? { detail: "not stored" }
          : {}),
    },
    {
      id: "stream",
      label: "Live event stream",
      result:
        condition === "connected" || condition === "provider_issue"
          ? "ok"
          : condition === "reconnecting" || (condition === "disconnected" && redactedLastError !== null)
            ? "failed"
            : "unchecked",
      ...(condition === "reconnecting"
        ? { detail: "retrying" }
        : condition === "connected" || condition === "provider_issue"
          ? { detail: "open" }
          : {}),
    },
  ];

  const sessionMaxPermissionLabel =
    input.saved !== null ? runtimeModeLabel(input.saved.maxRuntimeMode) : "—";

  const canRetry =
    hasConnection &&
    !input.missingCredential &&
    !input.isStopped &&
    effectiveState !== "auth_error";
  const retryDisabledReason = !hasConnection
    ? "No active connection supervisor for this environment."
    : input.missingCredential
      ? "Re-pair this environment to restore credentials before retrying."
      : effectiveState === "auth_error"
        ? "Session credential was rejected; re-pair with a fresh invite code."
        : input.isStopped
          ? "The connection supervisor is stopped."
          : null;

  const canRefreshProviders =
    hasConnection && hasSaved && !input.missingCredential && effectiveState === "connected";
  const canCheckSession =
    hasConnection && hasSaved && !input.missingCredential && !protocolBlocked &&
    !input.isStopped && effectiveState !== "auth_error";
  const canClearCredential = hasSaved && secretToken !== null && secretToken !== "";
  const shouldSuggestRePair =
    condition === "missing_credential" ||
    condition === "auth_error" ||
    condition === "unregistered";

  const rows: DiagnosticRowEntry[] = [
    {
      key: "environment-id",
      testID: "diagnostics-row-environment-id",
      label: "Environment ID",
      value: input.environmentId ?? "—",
      mono: true,
    },
    {
      key: "host-port",
      testID: "diagnostics-row-host-port",
      label: "Host : Port",
      value: endpoint ?? "—",
      mono: true,
    },
    {
      key: "connection-state",
      testID: "diagnostics-row-connection-state",
      label: "Connection state",
      value:
        condition === "missing_credential" ||
        condition === "protocol_blocked" ||
        condition === "unregistered"
          ? statusLabel
          : baseConnectionMeta.label,
    },
    {
      key: "protocol-version",
      testID: "diagnostics-row-protocol-version",
      label: "Protocol version",
      value: protocolActual !== null ? String(protocolActual) : "—",
      mono: true,
    },
    {
      key: "server-version",
      testID: "diagnostics-row-server-version",
      label: "Server version",
      value: input.descriptor?.version ?? "—",
      mono: true,
    },
    {
      key: "provider-count",
      testID: "diagnostics-row-provider-count",
      label: "Provider count",
      value: String(input.providers.length),
      mono: true,
    },
    {
      key: "project-count",
      testID: "diagnostics-row-project-count",
      label: "Project count",
      value: String(input.projectCount),
      mono: true,
    },
    {
      key: "thread-count",
      testID: "diagnostics-row-thread-count",
      label: "Thread count",
      value: String(input.threadCount),
      mono: true,
    },
    {
      key: "session-max-permission",
      testID: "diagnostics-row-session-max-permission",
      label: "Session max permission",
      value: sessionMaxPermissionLabel,
    },
    {
      key: "expected-protocol",
      testID: "diagnostics-row-expected-protocol",
      label: "Expected protocol",
      value: String(expectedProtocol),
      mono: true,
    },
    {
      key: "protocol-status",
      testID: "diagnostics-row-protocol-status",
      label: "Protocol status",
      value: protocolStatusLabel,
    },
    {
      key: "pairing-required",
      testID: "diagnostics-row-pairing-required",
      label: "Pairing required",
      value:
        input.descriptor !== null ? (input.descriptor.requiresPairing ? "Yes" : "No") : "—",
    },
    {
      key: "session-id",
      testID: "diagnostics-row-session-id",
      label: "Session ID",
      value: input.saved?.sessionId ?? "—",
      mono: true,
    },
    {
      key: "credential-status",
      testID: "diagnostics-row-credential-status",
      label: "Credential status",
      value: credentialStatusLabel,
    },
    {
      key: "credential-storage",
      testID: "diagnostics-row-credential-storage",
      label: "Credential storage",
      value: storage.label,
    },
    {
      key: "supervisor-state",
      testID: "diagnostics-row-supervisor-state",
      label: "Supervisor state",
      value: supervisorStateLabel,
    },
  ];

  const partialModel: Omit<ConnectionDiagnosticsModel, "reportText"> = {
    environmentId: input.environmentId,
    hostLabel,
    endpoint,
    condition,
    hasIssue:
      condition === "missing_credential" ||
      condition === "auth_error" ||
      condition === "protocol_blocked" ||
      condition === "reconnecting" ||
      condition === "disconnected" ||
      condition === "provider_issue" ||
      condition === "unregistered",
    statusLabel,
    statusTone,
    headline,
    hops,
    steps,
    lastError: redactedLastError,
    protocolStatusLabel,
    protocolReason,
    protocolExpected: expectedProtocol,
    protocolActual,
    supervisorStateLabel,
    credentialStatusLabel,
    credentialStorageLabel: storage.label,
    credentialStorageNote: storage.note,
    sessionId: input.saved?.sessionId ?? null,
    sessionMaxPermissionLabel,
    providerCount: input.providers.length,
    projectCount: input.projectCount,
    threadCount: input.threadCount,
    providerEntries,
    canRetry,
    canRefreshProviders,
    canCheckSession,
    canClearCredential,
    shouldSuggestRePair,
    retryDisabledReason,
    rows,
  };

  return {
    ...partialModel,
    reportText: formatDiagnosticsReport(partialModel),
  };
}

export async function copyDiagnosticsText(
  text: string,
  secretToken?: string | null,
  write: (value: string) => Promise<ClipboardWrite> = value => Clipboard.writeText(value),
): Promise<ClipboardResult> {
  try {
    const result = await write(redactDiagnosticText(text, secretToken));
    if (result === "failed") {
      return { ok: false, error: "Clipboard unavailable. Select and copy the diagnostics manually." };
    }
    return { ok: true, requested: result === "requested" };
  } catch (error) {
    return {
      ok: false,
      error: redactDiagnosticText(describeError(error), secretToken),
    };
  }
}
