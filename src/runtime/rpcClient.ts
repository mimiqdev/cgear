import { batch } from "nsh";
import { connect, type WebSocketConnection } from "websocket";

import { AUTH_SCOPES, PROTOCOL_VERSION, type AuthScope } from "../contracts";
import {
  E2eCryptoUnavailableError,
  HttpE2eClientSession,
  WsE2eClientSession,
  base64Decode,
  encryptHttpTunnelWithNewSession,
  encryptPairingExchange,
  isE2eCryptoAvailable,
  type E2eHttpRequest,
  type E2eHttpResponse,
  type E2eWsDataFrame,
} from "./e2eCrypto";
import type {
  AdvertisedEndpointsResponse,
  AuthorizedSessionInfo,
  WsTicketResponse,
  ChatAttachment,
  CheckpointRecord,
  CiLogsResponse,
  CiRerunResponse,
  CloneProjectRequest,
  CloneProjectResponse,
  CommandReceipt,
  CreateInviteResponse,
  CreateProjectFromThreadRequest,
  CreateProjectFromThreadResponse,
  EnsureScratchProjectRequest,
  EnsureScratchProjectResponse,
  EnvironmentDescriptor,
  EnvironmentId,
  ExternalAgentProvider,
  ExternalAgentSessionSummary,
  FileContent,
  FileContentSearchResult,
  FileEntry,
  FileEntryFilter,
  FileEntrySearchResult,
  FileWriteRequest,
  FileWriteResult,
  ForkThreadRequest,
  ForkThreadResponse,
  FsBrowseResult,
  GitBranchesSnapshot,
  WorkspaceScanFoldersResult,
  GitCommitRequest,
  GitCommitResult,
  GitCommitsSnapshot,
  GitDiffScope,
  VcsDiffSnapshot,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffGroup,
  ReviewDiffGroupRequest,
  GitOperationResult,
  GitRefKind,
  GitStackedActionRequest,
  GitStackedActionResult,
  GitStatusSnapshot,
  GlobalIssueListResponse,
  GlobalPullRequestListResponse,
  GlobalPullRequestListState,
  HandoffId,
  HandoffWorkspaceSummary,
  HostResourcesResponse,
  IgnoredFilesResult,
  ImportAgentSessionsRequest,
  ImportAgentSessionsResponse,
  IsoDateTime,
  LinkPullRequestRequest,
  McpServerConfig,
  WorkerPreset,
  WorkerPresetInput,
  McpServerProbeResult,
  McpTransport,
  ModelSelection,
  OrchestrationCommand,
  PairingExchangeRequest,
  PairingExchangeResponse,
  PairPeerLinkRequest,
  PeerLinkId,
  PeerClientPairingGrant,
  PeerLinkRecord,
  PeerLinkRemoveResult,
  ProjectId,
  ProjectGitRemoteInfo,
  RunProjectScriptRequest,
  ProjectScriptsSnapshot,
  WorktreeSetupSnapshot,
  RetryWorktreeSetup,
  ProjectScriptSettings,
  SaveProjectScriptsRequest,
  ProjectShell,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ReviewFastForward,
  PullRequestCreateRequest,
  PullRequestInfo,
  PullRequestActivityKind,
  PullRequestActivityPage,
  PullRequestDiffResponse,
  PullRequestDiscussionPage,
  RpcError,
  RunId,
  RuntimeMode,
  DeleteSavedSecretResponse,
  EphemeralSecretFileRequest,
  EphemeralSecretFileResponse,
  SaveSecretRequest,
  SavedSecretSummary,
  SavedSecretsListResponse,
  ScanAgentSessionsResponse,
  ScheduledTaskRecord,
  ScheduledThreadStrategy,
  SecretRequestRespondRequest,
  SecretRequestRespondResponse,
  ServerSettings,
  ServerUpdateChannelResponse,
  ServerUpdateRequest,
  ServerUpdateResponse,
  ServerUpdateStatus,
  UpdateChannel,
  SessionId,
  ShellStreamMessage,
  StorageCleanupReport,
  StorageCleanupRequest,
  StorageSummaryResponse,
  TerminalCreateRequest,
  TerminalId,
  TaskFolderInspection,
  TerminalSessionInfo,
  ThreadHandoffMode,
  ThreadHandoffRecord,
  ThreadId,
  ThreadIssueLink,
  ThreadIssuesResponse,
  ThreadItemsPage,
  ThreadPreviewState,
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  IssueComment,
  IssueCommentCreateRequest,
  IssueDetail,
  IssueListResponse,
  LinkIssueRequest,
  PullRequestWatchUntil,
  ThreadSearchResult,
  ThreadShell,
  ThreadStreamMessage,
  ThreadTurnDiff,
  TopicAskApprovalDecision,
  TopicAskGrant,
  TopicAskGrantId,
  TopicAskGrantScope,
  TopicAskId,
  TopicAskRecord,
  TopicHandoffApprovalDecision,
  TopicHandoffGrant,
  TopicHandoffGrantId,
  TopicHandoffGrantScope,
  TopicHandoffId,
  TopicHandoffRecord,
  DelegatedTaskId,
  CandidateGroup,
  TopicDetail,
  TopicId,
  TopicMemoryEntryId,
  TopicMemoryHistoryRecord,
  TopicShell,
  TopicStarterSuggestionsResponse,
  TopicUsageSummaryQuery,
  TopicUsageSummaryResponse,
  TurnItem,
  TurnItemId,
  UsageSummaryQuery,
  UsageSummaryResponse,
  LayerfsCompactResult,
  LayerfsFileHistoryEntry,
  LayerfsProjectStatus,
  WorkspaceBackendCapabilities,
  WorkspaceBinding,
  WorkspaceMode,
  TerminalReplayOptions,
  WsClientFrame,
  WsServerFrame,
} from "../contracts";

export const DEFAULT_WS_PATH = "/api/ws";
const HTTP_TIMEOUT_MS = 15_000;

/** A direct-IP environment endpoint. */
export interface DirectTarget {
  host: string;
  port: number;
  useTls: boolean;
  /** Pinned server X25519 public key (unpadded base64url) for E2E transport. */
  serverPublicKey?: string;
}

const serverPublicKeysByBaseUrl = new Map<string, string>();
const httpE2eSessionsByKey = new Map<string, HttpE2eClientSession>();

function httpE2eSessionCacheKey(origin: string, serverPublicKey: string): string {
  return `${canonicalizeOrigin(origin)}\n${serverPublicKey}`;
}

function clearHttpE2eSessionsForOrigin(origin: string): void {
  const prefix = `${canonicalizeOrigin(origin)}\n`;
  for (const [key, session] of httpE2eSessionsByKey.entries()) {
    if (key.startsWith(prefix)) {
      httpE2eSessionsByKey.delete(key);
      session.dispose();
    }
  }
}

/** Canonicalizes a base URL to its origin (`scheme://host[:nonDefaultPort]`) for pin lookups. */
export function canonicalizeOrigin(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  try {
    return new URL(normalized).origin;
  } catch {
    return normalized;
  }
}

/** Registers a pinned server X25519 public key so `/api/*` HTTP calls tunnel via `/api/e2e`. */
export function registerServerPublicKey(baseUrl: string, serverPublicKey?: string): void {
  const origin = canonicalizeOrigin(baseUrl);
  const trimmed = serverPublicKey?.trim();
  const prev = serverPublicKeysByBaseUrl.get(origin);
  if (prev !== trimmed) {
    clearHttpE2eSessionsForOrigin(origin);
  }
  if (trimmed) {
    serverPublicKeysByBaseUrl.set(origin, trimmed);
  } else {
    serverPublicKeysByBaseUrl.delete(origin);
  }
}

export function getRegisteredServerPublicKey(baseUrl: string): string | undefined {
  return serverPublicKeysByBaseUrl.get(canonicalizeOrigin(baseUrl));
}

export function clearRegisteredServerPublicKey(baseUrl: string): void {
  const origin = canonicalizeOrigin(baseUrl);
  serverPublicKeysByBaseUrl.delete(origin);
  clearHttpE2eSessionsForOrigin(origin);
}

export function clearAllRegisteredServerPublicKeys(): void {
  serverPublicKeysByBaseUrl.clear();
  for (const session of httpE2eSessionsByKey.values()) {
    session.dispose();
  }
  httpE2eSessionsByKey.clear();
}

export function formatHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") || !trimmed.includes(":")) return trimmed;
  return `[${trimmed}]`;
}

export function buildHttpBaseUrl(target: DirectTarget): string {
  const protocol = target.useTls ? "https" : "http";
  return `${protocol}://${formatHost(target.host)}:${target.port}`;
}

export function buildWsUrl(target: DirectTarget, path: string = DEFAULT_WS_PATH): string {
  const protocol = target.useTls ? "wss" : "ws";
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${protocol}://${formatHost(target.host)}:${target.port}${suffix}`;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function joinUrl(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

const AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "unauthorized",
  "unauthenticated",
  "forbidden",
  "revoked",
  "session_revoked",
  "session_expired",
  "sessionrevoked",
  "invalid_token",
  "token_expired",
  "access_denied",
  "permission_denied",
  "auth_error",
]);

const RUNTIME_MODES: ReadonlySet<string> = new Set<RuntimeMode>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

/** Raised when an endpoint reports a different `environmentId` or `serverPublicKey` than expected. */
export class EnvironmentIdentityMismatchError extends Error {
  readonly expectedEnvironmentId: EnvironmentId;
  readonly actualEnvironmentId: EnvironmentId;
  readonly expectedServerPublicKey?: string;
  readonly actualServerPublicKey?: string;

  constructor(
    expectedEnvironmentId: EnvironmentId,
    actualEnvironmentId: EnvironmentId,
    options?: {
      message?: string;
      expectedServerPublicKey?: string;
      actualServerPublicKey?: string;
    },
  ) {
    super(
      options?.message ??
        `Endpoint reported environmentId "${actualEnvironmentId}", expected "${expectedEnvironmentId}".`,
    );
    this.name = "EnvironmentIdentityMismatchError";
    this.expectedEnvironmentId = expectedEnvironmentId;
    this.actualEnvironmentId = actualEnvironmentId;
    if (options?.expectedServerPublicKey !== undefined) {
      this.expectedServerPublicKey = options.expectedServerPublicKey;
    }
    if (options?.actualServerPublicKey !== undefined) {
      this.actualServerPublicKey = options.actualServerPublicKey;
    }
  }
}

export type ProtocolVersionMismatchReason = "missing" | "invalid" | "older" | "newer";

/** Raised when a server's `protocolVersion` does not strictly match `PROTOCOL_VERSION`. */
export class ProtocolVersionMismatchError extends Error {
  readonly expectedProtocolVersion: number;
  readonly actualProtocolVersion: number | null;
  readonly reason: ProtocolVersionMismatchReason;

  constructor(
    expectedProtocolVersion: number,
    actualProtocolVersion: number | null,
    reason: ProtocolVersionMismatchReason,
    environmentName?: string,
  ) {
    const target =
      environmentName !== undefined && environmentName.trim() !== ""
        ? ` on "${environmentName}"`
        : "";
    let detail: string;
    switch (reason) {
      case "missing":
        detail = `Server${target} did not report protocolVersion (expected ${expectedProtocolVersion}). Update the server to connect.`;
        break;
      case "invalid":
        detail = `Server${target} reported an invalid protocolVersion (expected ${expectedProtocolVersion}).`;
        break;
      case "older":
        detail = `Server${target} uses older protocolVersion ${actualProtocolVersion} (expected ${expectedProtocolVersion}). Update the server to connect.`;
        break;
      case "newer":
        detail = `Server${target} uses newer protocolVersion ${actualProtocolVersion} (expected ${expectedProtocolVersion}). Update this client to connect.`;
        break;
    }
    super(detail);
    this.name = "ProtocolVersionMismatchError";
    this.expectedProtocolVersion = expectedProtocolVersion;
    this.actualProtocolVersion = actualProtocolVersion;
    this.reason = reason;
  }
}

/**
 * Strictly requires `descriptor.protocolVersion === expectedVersion`.
 * Does not default missing versions or negotiate legacy wire protocols.
 */
export function checkProtocolVersion(
  descriptor: EnvironmentDescriptor,
  expectedVersion: number = PROTOCOL_VERSION,
): ProtocolVersionMismatchError | null {
  const actual = (descriptor as { protocolVersion?: unknown }).protocolVersion;
  if (actual === undefined || actual === null) {
    return new ProtocolVersionMismatchError(expectedVersion, null, "missing", descriptor.name);
  }
  if (typeof actual !== "number" || !Number.isInteger(actual) || actual < 0) {
    return new ProtocolVersionMismatchError(expectedVersion, null, "invalid", descriptor.name);
  }
  if (actual === expectedVersion) return null;
  return new ProtocolVersionMismatchError(
    expectedVersion,
    actual,
    actual > expectedVersion ? "newer" : "older",
    descriptor.name,
  );
}

function isAuthCode(code: string | null | undefined): boolean {
  if (code === null || code === undefined) return false;
  return AUTH_ERROR_CODES.has(code.toLowerCase());
}

function isAuthText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    lower.includes("forbidden") ||
    lower.includes("revoked") ||
    lower.includes("access denied") ||
    lower.includes("401") ||
    lower.includes("403")
  );
}

function isAuthCloseCode(code: number | null | undefined): boolean {
  return code === 4001 || code === 4003 || code === 4401 || code === 4403;
}

/**
 * Returns true when a WebSocket close represents an expired or invalid
 * one-time WS ticket (recoverable by minting a fresh ticket on reconnect)
 * rather than a terminal session revocation.
 */
export function isTicketCloseError(
  code: number | null | undefined,
  reason: string | null | undefined,
): boolean {
  if (code === 4408) return true;
  const normalized = (reason ?? "").trim().toLowerCase();
  return normalized === "ticket_expired" || normalized === "invalid_ticket";
}

/** An HTTP failure from the direct-IP RPC surface. */
export class RpcHttpError extends Error {
  readonly status: number;
  readonly rpcError: RpcError | null;

  constructor(status: number, message: string, rpcError: RpcError | null = null) {
    super(message);
    this.name = "RpcHttpError";
    this.status = status;
    this.rpcError = rpcError;
  }

  get code(): string | null {
    return this.rpcError?.code ?? null;
  }

  get retryable(): boolean {
    if (this.rpcError !== null) return this.rpcError.retryable;
    return this.status === 408 || this.status === 425 || this.status === 429 || this.status >= 500;
  }
}

export function isAuthHttpError(error: unknown): boolean {
  if (error instanceof RpcHttpError) {
    if (error.status === 401 || error.status === 403) return true;
    return isAuthCode(error.code);
  }
  if (isRecord(error)) {
    const status = error.status;
    if (status === 401 || status === 403) return true;
    const code = error.code;
    if (typeof code === "string" && isAuthCode(code)) return true;
  }
  return false;
}

export function isAuthRpcError(error: RpcError): boolean {
  return isAuthCode(error.code) || isAuthText(error.message);
}

function buildRpcError(payload: unknown, status: number, statusText: string): RpcError | null {
  if (!isRecord(payload)) return null;
  const candidate = isRecord(payload.error) ? payload.error : payload;
  if (
    typeof candidate.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retryable === "boolean"
  ) {
    const rpcError: RpcError = {
      code: candidate.code,
      message: candidate.message,
      retryable: candidate.retryable,
    };
    if (candidate.details !== undefined) rpcError.details = candidate.details;
    return rpcError;
  }
  return null;
}

function buildHttpError(status: number, statusText: string, body: string): RpcHttpError {
  let payload: unknown = null;
  if (body.trim() !== "") {
    try {
      payload = JSON.parse(body) as unknown;
    } catch {
      payload = null;
    }
  }
  const rpcError = buildRpcError(payload, status, statusText);
  if (rpcError !== null) {
    return new RpcHttpError(status, rpcError.message, rpcError);
  }
  const fallback =
    body.trim() !== "" && body.length <= 500
      ? body.trim()
      : statusText !== ""
        ? statusText
        : `HTTP ${status}`;
  return new RpcHttpError(status, fallback, null);
}

interface ManagedAbort {
  signal: AbortSignal;
  cleanup: () => void;
}

function createManagedTimeoutAbort(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs = HTTP_TIMEOUT_MS,
): ManagedAbort {
  const controller = new AbortController();
  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }
  }, timeoutMs);

  const onCallerAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(callerSignal?.reason);
    }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (callerSignal !== undefined && callerSignal !== null) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };

  if (callerSignal !== undefined && callerSignal !== null) {
    if (callerSignal.aborted) {
      cleanup();
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  return { signal: controller.signal, cleanup };
}

/**
 * Executes `fetch` and consumes the response body while keeping both caller abort
 * and the HTTP timeout active until body reading finishes.
 */
export async function fetchWithBodyTimeout<T>(
  url: string,
  init: RequestInit,
  readBody: (response: Response) => Promise<T>,
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<T> {
  const managed = createManagedTimeoutAbort(init.signal, timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: managed.signal });
    return await readBody(response);
  } finally {
    managed.cleanup();
  }
}

function assertSameOriginResponse(requestUrl: string, response: Response): void {
  if (!response.url) return;
  try {
    const expected = new URL(requestUrl).origin;
    const actual = new URL(response.url).origin;
    if (actual !== expected) {
      throw new RpcHttpError(
        response.status,
        `Refused cross-origin redirect from ${expected} to ${actual}.`,
        null,
      );
    }
  } catch (error) {
    if (error instanceof RpcHttpError) throw error;
  }
}

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

function findHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function headersInitToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function shouldTunnelHttp(pathname: string, method = "GET"): boolean {
  const isUnauthEnvGet = pathname === "/api/environment" && method.toUpperCase() === "GET";
  return (
    pathname.startsWith("/api/") &&
    !isUnauthEnvGet &&
    pathname !== "/api/pairing/exchange" &&
    pathname !== "/api/e2e"
  );
}

async function requestE2eTunnel(
  parsedUrl: URL,
  serverPublicKey: string,
  init: RequestInit,
  allowSessionRetry = true,
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<E2eHttpResponse> {
  if (!isE2eCryptoAvailable()) {
    throw new E2eCryptoUnavailableError();
  }
  const innerReq: E2eHttpRequest = {
    method: (init.method ?? "GET").toUpperCase(),
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers: headersInitToRecord(init.headers),
  };
  if (typeof init.body === "string") {
    innerReq.body = init.body;
    innerReq.bodyEncoding = "utf8";
  }

  const tunnelUrl = joinUrl(parsedUrl.origin, "/api/e2e");
  const cacheKey = httpE2eSessionCacheKey(parsedUrl.origin, serverPublicKey);
  const cachedSession = httpE2eSessionsByKey.get(cacheKey);
  if (cachedSession !== undefined) {
    const fastTx = await cachedSession.encryptRequest(innerReq);
    if (fastTx !== null) {
      let retryWithNewSession = false;
      try {
        const { response, outerText } = await fetchWithBodyTimeout(
          tunnelUrl,
          {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(fastTx.envelope),
            ...(init.signal !== undefined ? { signal: init.signal } : {}),
            ...(init.cache !== undefined ? { cache: init.cache } : {}),
            redirect: "error",
          },
          async (res) => {
            assertSameOriginResponse(tunnelUrl, res);
            return { response: res, outerText: await res.text() };
          },
          timeoutMs,
        );
        if (!response.ok) {
          const httpErr = buildHttpError(response.status, response.statusText, outerText);
          if (httpE2eSessionsByKey.get(cacheKey) === cachedSession) {
            httpE2eSessionsByKey.delete(cacheKey);
            cachedSession.dispose();
          }
          if (
            allowSessionRetry &&
            response.status === 409 &&
            (httpErr.code === "e2e_session_unknown" || httpErr.code === "e2e_session_expired")
          ) {
            retryWithNewSession = true;
          } else {
            throw httpErr;
          }
        } else {
          let outerJson: unknown;
          try {
            outerJson = JSON.parse(outerText) as unknown;
          } catch {
            throw new RpcHttpError(response.status, `Invalid JSON response from ${tunnelUrl}.`, null);
          }
          return await fastTx.decryptResponse(outerJson);
        }
      } finally {
        fastTx.release();
      }
      if (retryWithNewSession) {
        return requestE2eTunnel(parsedUrl, serverPublicKey, init, false, timeoutMs);
      }
    }
    if (httpE2eSessionsByKey.get(cacheKey) === cachedSession) {
      httpE2eSessionsByKey.delete(cacheKey);
      cachedSession.dispose();
    }
  }

  const tx = await encryptHttpTunnelWithNewSession(serverPublicKey, innerReq);
  const { response, outerText } = await fetchWithBodyTimeout(
    tunnelUrl,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(tx.envelope),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
      ...(init.cache !== undefined ? { cache: init.cache } : {}),
      redirect: "error",
    },
    async (res) => {
      assertSameOriginResponse(tunnelUrl, res);
      return { response: res, outerText: await res.text() };
    },
    timeoutMs,
  );
  if (!response.ok) {
    throw buildHttpError(response.status, response.statusText, outerText);
  }
  let outerJson: unknown;
  try {
    outerJson = JSON.parse(outerText) as unknown;
  } catch {
    throw new RpcHttpError(response.status, `Invalid JSON response from ${tunnelUrl}.`, null);
  }
  const result = await tx.decryptResponse(outerJson);
  if (result.session !== null) {
    const previous = httpE2eSessionsByKey.get(cacheKey);
    if (previous !== undefined && previous !== result.session) {
      previous.dispose();
    }
    httpE2eSessionsByKey.set(cacheKey, result.session);
  }
  return result.response;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<T> {
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(url);
  } catch {
    parsedUrl = null;
  }
  const serverPublicKey =
    parsedUrl !== null ? getRegisteredServerPublicKey(parsedUrl.origin) : undefined;
  if (
    parsedUrl !== null &&
    serverPublicKey !== undefined &&
    shouldTunnelHttp(parsedUrl.pathname, init.method ?? "GET")
  ) {
    const innerResp = await requestE2eTunnel(parsedUrl, serverPublicKey, init, true, timeoutMs);
    const bodyText =
      innerResp.bodyEncoding === "base64"
        ? utf8Decoder.decode(base64Decode(innerResp.body))
        : innerResp.body;
    if (innerResp.status < 200 || innerResp.status >= 300) {
      throw buildHttpError(innerResp.status, "", bodyText);
    }
    if (bodyText.trim() === "") {
      return undefined as T;
    }
    try {
      return JSON.parse(bodyText) as T;
    } catch {
      throw new RpcHttpError(innerResp.status, `Invalid JSON response from ${url}.`, null);
    }
  }

  const { response, text } = await fetchWithBodyTimeout(
    url,
    { ...init, redirect: "error" },
    async (res) => {
      assertSameOriginResponse(url, res);
      return { response: res, text: await res.text() };
    },
    timeoutMs,
  );
  if (!response.ok) {
    throw buildHttpError(response.status, response.statusText, text);
  }
  if (text.trim() === "") {
    return undefined as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new RpcHttpError(response.status, `Invalid JSON response from ${url}.`, null);
  }
}

function authGetHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token !== "") headers.Authorization = `Bearer ${token}`;
  return headers;
}

function authJsonHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(token !== "" ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function unwrapCommandReceipt(payload: unknown): CommandReceipt {
  if (isRecord(payload)) {
    if (isRecord(payload.receipt)) {
      return payload.receipt as unknown as CommandReceipt;
    }
    if (typeof payload.commandId === "string" && typeof payload.status === "string") {
      return payload as unknown as CommandReceipt;
    }
  }
  throw new Error("Invalid command receipt response.");
}

export async function fetchEnvironmentDescriptor(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<EnvironmentDescriptor> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/environment"), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal !== undefined ? { signal } : {}),
  });
  if (
    !isRecord(payload) ||
    typeof payload.environmentId !== "string" ||
    payload.environmentId.trim() === ""
  ) {
    throw new Error("Invalid environment descriptor response.");
  }
  return payload as unknown as EnvironmentDescriptor;
}

function isScopeList(value: unknown): value is AuthScope[] {
  return Array.isArray(value) && value.every(scope => AUTH_SCOPES.includes(scope));
}

export async function listTopicsHttp(
  baseUrl: string,
  token: string,
  options?: { includeArchived?: boolean },
): Promise<TopicShell[]> {
  const query = options?.includeArchived === false ? "" : "?includeArchived=true";
  const payload = await requestJson<TopicShell[] | { topics?: TopicShell[] }>(
    joinUrl(baseUrl, `/api/topics${query}`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.topics) ? payload.topics : [];
}

export async function promoteCandidateHttp(
  baseUrl: string,
  token: string,
  groupId: string,
  winnerTaskId: DelegatedTaskId,
): Promise<CandidateGroup> {
  return requestJson<CandidateGroup>(
    joinUrl(baseUrl, `/api/candidate-groups/${encodeURIComponent(groupId)}/promote`),
    { method: "POST", headers: authJsonHeaders(token), body: JSON.stringify({ winnerTaskId }) },
  );
}

// Use the receipt-backed dispatch path for both HTTP and WebSocket clients.
export function topicDreamNow(topicId: TopicId) {
  return { type: "topicDreamNow", topicId } as const;
}

export function reviewMemoryPromotion(
  topicId: TopicId,
  entryId: TopicMemoryEntryId,
  expectedRevision: number,
  accept: boolean,
) {
  return { type: "topicMemoryPromotionReview", topicId, entryId, expectedRevision, accept } as const;
}

export async function getTopicDetailHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
): Promise<TopicDetail> {
  return requestJson<TopicDetail>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
}

export async function fetchTopicUsageSummary(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  query?: TopicUsageSummaryQuery,
): Promise<TopicUsageSummaryResponse> {
  const params = new URLSearchParams();
  if (query?.days !== undefined && query.days > 0) {
    params.set("days", String(query.days));
  }
  const qs = params.toString();
  const path = `/api/topics/${encodeURIComponent(topicId)}/usage${qs ? `?${qs}` : ""}`;
  const payload = await requestJson<unknown>(joinUrl(baseUrl, path), getInit(token));
  return expectRecord<TopicUsageSummaryResponse>(payload, "topic usage summary");
}

export async function fetchTopicStarterSuggestionsHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  signal?: AbortSignal,
): Promise<TopicStarterSuggestionsResponse> {
  return requestJson<TopicStarterSuggestionsResponse>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/starter-suggestions`),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({}),
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export interface TopicMarkdownExportResponse {
  topicId: TopicId;
  projectId: ProjectId;
  path: string;
  relativePath: string;
  bytes: number;
  markdown: string;
}

export async function exportTopicMarkdownHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  projectId?: ProjectId,
): Promise<TopicMarkdownExportResponse> {
  return requestJson<TopicMarkdownExportResponse>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/export`),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify(projectId ? { projectId } : {}),
    },
  );
}

export async function listTopicMemoryHistoryHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  entryId: TopicMemoryEntryId,
): Promise<TopicMemoryHistoryRecord[]> {
  const payload = await requestJson<
    TopicMemoryHistoryRecord[] | { history?: TopicMemoryHistoryRecord[] }
  >(
    joinUrl(
      baseUrl,
      `/api/topics/${encodeURIComponent(topicId)}/memory/${encodeURIComponent(entryId)}/history`,
    ),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.history) ? payload.history : [];
}

export async function listTopicAsksHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  limit = 50,
): Promise<TopicAskRecord[]> {
  const payload = await requestJson<TopicAskRecord[]>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/asks?limit=${limit}`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  return Array.isArray(payload) ? payload : [];
}

export async function respondTopicAskApprovalHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  askId: TopicAskId,
  decision: TopicAskApprovalDecision,
): Promise<TopicAskRecord> {
  return requestJson<TopicAskRecord>(
    joinUrl(
      baseUrl,
      `/api/topics/${encodeURIComponent(topicId)}/asks/${encodeURIComponent(askId)}/respond`,
    ),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({ decision }),
    },
  );
}

export async function listTopicHandoffsHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  limit = 50,
): Promise<TopicHandoffRecord[]> {
  const payload = await requestJson<TopicHandoffRecord[]>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/handoffs?limit=${limit}`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  return Array.isArray(payload) ? payload : [];
}

export async function respondTopicHandoffApprovalHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
  handoffId: TopicHandoffId,
  decision: TopicHandoffApprovalDecision,
): Promise<TopicHandoffRecord> {
  return requestJson<TopicHandoffRecord>(
    joinUrl(
      baseUrl,
      `/api/topics/${encodeURIComponent(topicId)}/handoffs/${encodeURIComponent(handoffId)}/respond`,
    ),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({ decision }),
    },
  );
}

export async function listTopicHandoffGrantsHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
): Promise<TopicHandoffGrant[]> {
  const payload = await requestJson<TopicHandoffGrant[]>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/handoff-grants`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  return Array.isArray(payload) ? payload : [];
}

export async function createTopicHandoffGrantHttp(
  baseUrl: string,
  token: string,
  sourceTopicId: TopicId,
  targetTopicId: TopicId,
  scope: TopicHandoffGrantScope,
): Promise<TopicHandoffGrant> {
  return requestJson<TopicHandoffGrant>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(sourceTopicId)}/handoff-grants`),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({ targetTopicId, scope }),
    },
  );
}

export async function revokeTopicHandoffGrantHttp(
  baseUrl: string,
  token: string,
  sourceTopicId: TopicId,
  grantId: TopicHandoffGrantId,
): Promise<TopicHandoffGrant> {
  return requestJson<TopicHandoffGrant>(
    joinUrl(
      baseUrl,
      `/api/topics/${encodeURIComponent(sourceTopicId)}/handoff-grants/${encodeURIComponent(grantId)}/revoke`,
    ),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({}),
    },
  );
}

export async function listTopicAskGrantsHttp(
  baseUrl: string,
  token: string,
  topicId: TopicId,
): Promise<TopicAskGrant[]> {
  const payload = await requestJson<TopicAskGrant[]>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(topicId)}/ask-grants`),
    {
      method: "GET",
      headers: authGetHeaders(token),
    },
  );
  return Array.isArray(payload) ? payload : [];
}

export async function createTopicAskGrantHttp(
  baseUrl: string,
  token: string,
  sourceTopicId: TopicId,
  targetTopicId: TopicId,
  scope: TopicAskGrantScope,
): Promise<TopicAskGrant> {
  return requestJson<TopicAskGrant>(
    joinUrl(baseUrl, `/api/topics/${encodeURIComponent(sourceTopicId)}/ask-grants`),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({ targetTopicId, scope }),
    },
  );
}

export async function revokeTopicAskGrantHttp(
  baseUrl: string,
  token: string,
  sourceTopicId: TopicId,
  grantId: TopicAskGrantId,
): Promise<TopicAskGrant> {
  return requestJson<TopicAskGrant>(
    joinUrl(
      baseUrl,
      `/api/topics/${encodeURIComponent(sourceTopicId)}/ask-grants/${encodeURIComponent(grantId)}/revoke`,
    ),
    {
      method: "POST",
      headers: authJsonHeaders(token),
      body: JSON.stringify({}),
    },
  );
}

export async function exchangePairingCode(
  baseUrl: string,
  request: PairingExchangeRequest,
  serverPublicKey?: string,
): Promise<PairingExchangeResponse> {
  const pinnedKey = serverPublicKey?.trim() || undefined;
  let payload: unknown;
  if (pinnedKey !== undefined) {
    if (!isE2eCryptoAvailable()) {
      throw new E2eCryptoUnavailableError();
    }
    const tx = await encryptPairingExchange<unknown>(pinnedKey, request);
    const outerPayload = await requestJson<unknown>(joinUrl(baseUrl, "/api/pairing/exchange"), {
      method: "POST",
      headers: authJsonHeaders(""),
      body: JSON.stringify(tx.envelope),
    });
    payload = await tx.decryptResponse(outerPayload);
  } else {
    payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/pairing/exchange"), {
      method: "POST",
      headers: authJsonHeaders(""),
      body: JSON.stringify(request),
    });
  }
  if (
    !isRecord(payload) ||
    !isScopeList(payload.scopes) ||
    typeof payload.accessToken !== "string" ||
    payload.accessToken.trim() === "" ||
    typeof payload.sessionId !== "string" ||
    payload.sessionId.trim() === "" ||
    typeof payload.maxRuntimeMode !== "string" ||
    !RUNTIME_MODES.has(payload.maxRuntimeMode) ||
    !isRecord(payload.environment) ||
    typeof payload.environment.environmentId !== "string" ||
    payload.environment.environmentId.trim() === "" ||
    typeof payload.environment.name !== "string"
  ) {
    throw new Error("Invalid pairing exchange response.");
  }
  if (pinnedKey !== undefined) {
    const actualKey =
      typeof payload.environment.serverPublicKey === "string"
        ? payload.environment.serverPublicKey
        : undefined;
    if (actualKey !== pinnedKey) {
      throw new EnvironmentIdentityMismatchError(
        payload.environment.environmentId,
        payload.environment.environmentId,
        {
          expectedServerPublicKey: pinnedKey,
          ...(actualKey !== undefined ? { actualServerPublicKey: actualKey } : {}),
          message:
            actualKey === undefined
              ? `Endpoint did not report serverPublicKey (expected "${pinnedKey}").`
              : `Endpoint reported serverPublicKey "${actualKey}", expected "${pinnedKey}".`,
        },
      );
    }
  }
  return payload as unknown as PairingExchangeResponse;
}

export interface UploadAttachmentInput {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export function buildAttachmentUrl(
  baseUrl: string,
  token: string,
  attachmentId: string,
): string {
  const path = `/api/attachments/${encodeURIComponent(attachmentId)}`;
  const query = token !== "" ? `?token=${encodeURIComponent(token)}` : "";
  return joinUrl(baseUrl, `${path}${query}`);
}

export function buildWorkspaceRawFileUrl(
  baseUrl: string,
  token: string,
  threadId: string,
  filePath: string,
): string {
  const params = new URLSearchParams();
  params.set("path", filePath);
  if (token !== "") params.set("token", token);
  return joinUrl(
    baseUrl,
    `/api/threads/${encodeURIComponent(threadId)}/files/raw?${params.toString()}`,
  );
}

export type AttachmentVerification = "ok" | "missing" | "unknown";

export interface AttachmentBytesResult {
  bytes: Uint8Array;
  contentType: string;
}

/** Revalidate the upload without reusing a cached download or putting credentials in the URL. */
export async function verifyAttachment(
  baseUrl: string,
  token: string,
  attachmentId: string,
): Promise<AttachmentVerification> {
  if (!attachmentId.trim()) return "unknown";
  const url = buildAttachmentUrl(baseUrl, "", attachmentId);
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(url);
  } catch {
    parsedUrl = null;
  }
  const serverPublicKey =
    parsedUrl !== null ? getRegisteredServerPublicKey(parsedUrl.origin) : undefined;
  if (parsedUrl !== null && serverPublicKey !== undefined) {
    if (!isE2eCryptoAvailable()) {
      return "unknown";
    }
    try {
      const innerResp = await requestE2eTunnel(parsedUrl, serverPublicKey, {
        method: "HEAD",
        headers: authGetHeaders(token),
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if (innerResp.status >= 200 && innerResp.status < 300) return "ok";
      if (innerResp.status === 404 || innerResp.status === 410) return "missing";
    } catch {
      // Transient transport and authentication failures do not prove expiration.
    }
    return "unknown";
  }
  try {
    const response = await fetch(url, {
      method: "HEAD",
      headers: authGetHeaders(token),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    assertSameOriginResponse(url, response);
    if (response.ok) return "ok";
    if (response.status === 404 || response.status === 410) return "missing";
  } catch {
    // Transient transport and authentication failures do not prove expiration.
  }
  return "unknown";
}

async function fetchBinaryBytes(
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<AttachmentBytesResult> {
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(url);
  } catch {
    parsedUrl = null;
  }
  const serverPublicKey =
    parsedUrl !== null ? getRegisteredServerPublicKey(parsedUrl.origin) : undefined;
  const headers: Record<string, string> = { Accept: "*/*" };
  if (token !== "") headers.Authorization = `Bearer ${token}`;
  if (parsedUrl !== null && serverPublicKey !== undefined) {
    const innerResp = await requestE2eTunnel(parsedUrl, serverPublicKey, {
      method: "GET",
      headers,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (innerResp.status < 200 || innerResp.status >= 300) {
      const errText =
        innerResp.bodyEncoding === "base64"
          ? utf8Decoder.decode(base64Decode(innerResp.body))
          : innerResp.body;
      throw buildHttpError(innerResp.status, "", errText);
    }
    const bytes =
      innerResp.bodyEncoding === "base64"
        ? base64Decode(innerResp.body)
        : utf8Encoder.encode(innerResp.body);
    const contentType =
      findHeaderCaseInsensitive(innerResp.headers, "content-type") ?? "application/octet-stream";
    return { bytes, contentType };
  }
  return fetchWithBodyTimeout(
    url,
    {
      method: "GET",
      headers,
      ...(signal !== undefined ? { signal } : {}),
      redirect: "error",
    },
    async (response) => {
      assertSameOriginResponse(url, response);
      if (!response.ok) {
        throw buildHttpError(response.status, response.statusText, await response.text());
      }
      const buffer = await response.arrayBuffer();
      return {
        bytes: new Uint8Array(buffer),
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
      };
    },
  );
}

/** Fetches raw attachment bytes, routing through `POST /api/e2e` when the server key is pinned. */
export async function fetchAttachmentBytes(
  baseUrl: string,
  token: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<AttachmentBytesResult> {
  if (!attachmentId.trim()) {
    throw new Error("Attachment ID is required.");
  }
  const url = buildAttachmentUrl(baseUrl, "", attachmentId);
  return fetchBinaryBytes(url, token, signal);
}

/** Fetches raw workspace file bytes via `GET /api/threads/{threadId}/files/raw`, routing through `POST /api/e2e` when pinned. */
export async function fetchWorkspaceRawFileBytes(
  baseUrl: string,
  token: string,
  threadId: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<AttachmentBytesResult> {
  if (!threadId.trim()) {
    throw new Error("Thread ID is required.");
  }
  if (!filePath.trim()) {
    throw new Error("File path is required.");
  }
  const url = buildWorkspaceRawFileUrl(baseUrl, "", threadId, filePath);
  return fetchBinaryBytes(url, token, signal);
}

export async function uploadAttachment(
  baseUrl: string,
  token: string,
  input: UploadAttachmentInput,
): Promise<ChatAttachment> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/attachments"), {
    method: "POST",
    headers: authJsonHeaders(token),
    body: JSON.stringify(input),
  });
  if (
    !isRecord(payload) ||
    typeof payload.id !== "string" ||
    typeof payload.name !== "string" ||
    typeof payload.mimeType !== "string"
  ) {
    throw new Error("Invalid attachment upload response.");
  }
  return payload as unknown as ChatAttachment;
}

export async function dispatchCommand(
  baseUrl: string,
  token: string,
  command: OrchestrationCommand,
): Promise<CommandReceipt> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/rpc/dispatch"), {
    method: "POST",
    headers: authJsonHeaders(token),
    body: JSON.stringify(command),
  });
  return unwrapCommandReceipt(payload);
}

export async function fetchProviders(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<ProviderInstanceDescriptor[]> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/providers"), {
    method: "GET",
    headers: authGetHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  const providers = isRecord(payload) && Array.isArray(payload.providers) ? payload.providers : payload;
  if (!Array.isArray(providers)) {
    throw new Error("Invalid providers response.");
  }
  return providers as ProviderInstanceDescriptor[];
}

export async function fetchModels(
  baseUrl: string,
  token: string,
  providerInstanceId: ProviderInstanceId,
  signal?: AbortSignal,
): Promise<ProviderModelInfo[]> {
  const url = joinUrl(
    baseUrl,
    `/api/providers/${encodeURIComponent(providerInstanceId)}/models`,
  );
  const payload = await requestJson<unknown>(url, {
    method: "GET",
    headers: authGetHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  const models = isRecord(payload) && Array.isArray(payload.models) ? payload.models : payload;
  if (!Array.isArray(models)) {
    throw new Error("Invalid models response.");
  }
  return models as ProviderModelInfo[];
}

export async function mintWsTicket(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<WsTicketResponse> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/ws-ticket"), {
    method: "POST",
    headers: authJsonHeaders(token),
    body: JSON.stringify({}),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (isRecord(payload) && typeof payload.ticket === "string" && payload.ticket !== "" &&
      typeof payload.expiresAt === "string" && isScopeList(payload.scopes)) {
    return { ticket: payload.ticket, expiresAt: payload.expiresAt, scopes: payload.scopes };
  }
  throw new Error("Invalid WebSocket ticket response.");
}

// --- Phase 2 & Phase 3 HTTP surface -----------------------------------------

export interface OkResponse {
  ok: true;
}

export type { PairPeerLinkRequest };

export interface HandoffPreviewRequest {
  linkId: PeerLinkId;
  targetProjectId: ProjectId;
}

export interface HandoffPreviewResponse {
  source: HandoffWorkspaceSummary | null;
  targetEnvironmentId: EnvironmentId;
  targetProjects?: ProjectShell[];
}

export interface StartHandoffRequest {
  linkId: PeerLinkId;
  targetProjectId: ProjectId;
  mode: ThreadHandoffMode;
}

function expectRecord<T>(payload: unknown, label: string): T {
  if (!isRecord(payload)) {
    throw new Error(`Invalid ${label} response.`);
  }
  return payload as unknown as T;
}

function expectArray<T>(payload: unknown, label: string): T[] {
  if (!Array.isArray(payload)) {
    throw new Error(`Invalid ${label} response.`);
  }
  return payload as T[];
}

function expectOk(payload: unknown, label: string): OkResponse {
  if (!isRecord(payload) || payload.ok !== true) {
    throw new Error(`Invalid ${label} response.`);
  }
  return { ok: true };
}

function threadApiUrl(baseUrl: string, threadId: ThreadId, suffix: string): string {
  return joinUrl(baseUrl, `/api/threads/${encodeURIComponent(threadId)}${suffix}`);
}

function projectApiUrl(baseUrl: string, projectId: ProjectId, suffix: string): string {
  return joinUrl(baseUrl, `/api/projects/${encodeURIComponent(projectId)}${suffix}`);
}

function encodeQuery(params: ReadonlyArray<readonly [string, string | undefined]>): string {
  const parts: string[] = [];
  for (const [key, value] of params) {
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

function getInit(token: string, signal?: AbortSignal): RequestInit {
  return {
    method: "GET",
    headers: authGetHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  };
}

function postJsonInit(token: string, body: unknown): RequestInit {
  return {
    method: "POST",
    headers: authJsonHeaders(token),
    body: JSON.stringify(body),
  };
}

function putJsonInit(token: string, body: unknown): RequestInit {
  return {
    method: "PUT",
    headers: authJsonHeaders(token),
    body: JSON.stringify(body),
  };
}

function patchJsonInit(token: string, body: unknown): RequestInit {
  return {
    method: "PATCH",
    headers: authJsonHeaders(token),
    body: JSON.stringify(body),
  };
}

export interface ThreadItemsPageOptions {
  beforeItemId?: string;
  untilItemId?: string;
  limit?: number;
  maxUserTurns?: number;
  maxRawTurns?: number;
  maxBytes?: number;
}

export async function fetchThreadItemsPage(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  options?: ThreadItemsPageOptions,
  signal?: AbortSignal,
): Promise<ThreadItemsPage> {
  const query = encodeQuery([
    ["beforeItemId", options?.beforeItemId],
    ["untilItemId", options?.untilItemId],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
    [
      "maxUserTurns",
      options?.maxUserTurns !== undefined ? String(options.maxUserTurns) : undefined,
    ],
    ["maxRawTurns", options?.maxRawTurns !== undefined ? String(options.maxRawTurns) : undefined],
    ["maxBytes", options?.maxBytes !== undefined ? String(options.maxBytes) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/items${query}`),
    getInit(token, signal),
  );
  return expectRecord<ThreadItemsPage>(payload, "thread items page");
}

export async function fetchThreadTurnItem(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  itemId: TurnItemId,
  signal?: AbortSignal,
): Promise<TurnItem> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/items/${encodeURIComponent(itemId)}`),
    getInit(token, signal),
  );
  return expectRecord<TurnItem>(payload, "turn item");
}

export async function fetchVcsStatus(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<GitStatusSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/status"),
    getInit(token, signal),
  );
  return expectRecord<GitStatusSnapshot>(payload, "VCS status");
}

function pullRequestDiscussionsQuery(
  pr: PullRequestInfo,
  after?: string,
  reviewThreadId?: string,
  linked?: boolean,
): string {
  return encodeQuery([
    ["number", String(pr.number)],
    ["url", pr.url],
    ["headBranch", pr.headBranch],
    ["after", after],
    ["reviewThreadId", reviewThreadId],
    ["linked", linked === true ? "true" : undefined],
  ]);
}

function pullRequestActivityQuery(
  pr: PullRequestInfo,
  kind: PullRequestActivityKind,
  page: number,
  linked?: boolean,
): string {
  return encodeQuery([
    ["number", String(pr.number)],
    ["url", pr.url],
    ["headBranch", pr.headBranch],
    ["kind", kind],
    ["page", String(page)],
    ["headSha", kind === "artifacts" ? pr.headSha : undefined],
    ["linked", linked === true ? "true" : undefined],
  ]);
}

function pullRequestDiffQuery(pr: PullRequestInfo): string {
  return encodeQuery([
    ["forge", pr.forge],
    ["repo", pr.repo],
    ["number", String(pr.number)],
    ["headSha", pr.headSha],
  ]);
}

export async function fetchPullRequestDiscussions(
  baseUrl: string, token: string, threadId: ThreadId, pr: PullRequestInfo,
  signal: AbortSignal, after?: string, reviewThreadId?: string, linked?: boolean,
): Promise<PullRequestDiscussionPage> {
  const query = pullRequestDiscussionsQuery(pr, after, reviewThreadId, linked);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/discussions" + query), getInit(token, signal),
  );
  return expectRecord<PullRequestDiscussionPage>(payload, "pull request discussions");
}

export async function fetchProjectPullRequestDiscussions(
  baseUrl: string, token: string, projectId: ProjectId, pr: PullRequestInfo,
  signal: AbortSignal, after?: string, reviewThreadId?: string, linked?: boolean,
): Promise<PullRequestDiscussionPage> {
  const query = pullRequestDiscussionsQuery(pr, after, reviewThreadId, linked);
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/pull-request/discussions" + query), getInit(token, signal),
  );
  return expectRecord<PullRequestDiscussionPage>(payload, "pull request discussions");
}

export async function fetchPullRequestActivity(
  baseUrl: string, token: string, threadId: ThreadId, pr: PullRequestInfo,
  kind: PullRequestActivityKind, page: number, signal: AbortSignal, linked?: boolean,
): Promise<PullRequestActivityPage> {
  const query = pullRequestActivityQuery(pr, kind, page, linked);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/activity" + query), getInit(token, signal),
  );
  return expectRecord<PullRequestActivityPage>(payload, "pull request activity");
}

export async function fetchProjectPullRequestActivity(
  baseUrl: string, token: string, projectId: ProjectId, pr: PullRequestInfo,
  kind: PullRequestActivityKind, page: number, signal: AbortSignal, linked?: boolean,
): Promise<PullRequestActivityPage> {
  const query = pullRequestActivityQuery(pr, kind, page, linked);
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/pull-request/activity" + query), getInit(token, signal),
  );
  return expectRecord<PullRequestActivityPage>(payload, "pull request activity");
}

export async function fetchPullRequestDiff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  pr: PullRequestInfo,
  signal: AbortSignal,
): Promise<PullRequestDiffResponse> {
  const query = pullRequestDiffQuery(pr);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/diff" + query),
    getInit(token, signal),
  );
  return expectRecord<PullRequestDiffResponse>(payload, "pull request diff");
}

export async function fetchProjectPullRequestDiff(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  pr: PullRequestInfo,
  signal: AbortSignal,
): Promise<PullRequestDiffResponse> {
  const query = pullRequestDiffQuery(pr);
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/pull-request/diff" + query),
    getInit(token, signal),
  );
  return expectRecord<PullRequestDiffResponse>(payload, "pull request diff");
}

export async function fetchThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  refresh = false,
  signal?: AbortSignal,
): Promise<ThreadPullRequestSnapshot> {
  const query = refresh ? "?refresh=true" : "";
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/pull-request${query}`),
    getInit(token, signal),
  );
  return expectRecord<ThreadPullRequestSnapshot>(payload, "pull request snapshot");
}

export interface VcsDiffOptions {
  trackedOnly?: boolean;
  completionToken?: string;
  completionDelta?: boolean;
  metadataOnly?: boolean;
  includeFileFingerprints?: boolean;
  scope?: GitDiffScope;
  targetRef?: string;
  baseRef?: string;
  ignoreWhitespace?: boolean;
}

export interface VcsBranchesOptions {
  refKind?: GitRefKind;
  includeRemotes?: boolean;
  query?: string;
  cursor?: number;
  limit?: number;
  refresh?: boolean;
  includeMatchingRemoteRefs?: boolean;
}

export interface CheckpointTurnDiffOptions {
  fromTurnCount?: number;
  toTurnCount?: number;
  fullThread?: boolean;
  ignoreWhitespace?: boolean;
}

export interface CiLogsOptions {
  runId?: string;
  checkName?: string;
  maxBytes?: number;
}

export interface CiRerunOptions {
  runId?: string;
  failedOnly?: boolean;
}

export type PullRequestReviewVerdict = "approve" | "request-changes" | "comment";
export type PullRequestMergeMethod = "merge" | "squash" | "rebase";
export type PullRequestReviewCommentSide = "new" | "old";

export interface ThreadPullRequestsResponse {
  pullRequests: ThreadPullRequestLink[];
}

export interface ThreadPullRequestWatchRequest {
  url?: string;
  repository?: string;
  number?: number;
  host?: string;
  until?: PullRequestWatchUntil;
}

export interface ThreadPullRequestUnwatchRequest {
  url?: string;
  repository?: string;
  number?: number;
  host?: string;
}

export interface ThreadPullRequestWatchResponse {
  host: string;
  repository: string;
  number: number;
  url: string;
  watching: boolean;
  wasWatching: boolean;
  state?: string;
  checksState?: string;
  next?: string;
}

export interface ThreadPullRequestRespondRequest {
  number?: number;
  repository?: string;
  url?: string;
  host?: string;
  reviewThreadId?: string;
  body?: string;
  resolved?: boolean;
}

export interface ThreadPullRequestRespondResponse {
  host: string;
  repository: string;
  number: number;
  url: string;
  replied: boolean;
  resolved: boolean | null;
}

export interface PullRequestInlineReviewComment {
  path: string;
  line: number;
  startLine?: number;
  side?: PullRequestReviewCommentSide;
  body: string;
}

export interface ThreadPullRequestReviewRequest {
  number?: number;
  repository?: string;
  url?: string;
  host?: string;
  verdict: PullRequestReviewVerdict;
  expectedHeadSha?: string;
  body?: string;
  comments?: PullRequestInlineReviewComment[];
}

export interface ThreadPullRequestReviewResponse {
  host: string;
  repository: string;
  number: number;
  url: string;
}

export interface ThreadPullRequestMergeRequest {
  number?: number;
  repository?: string;
  url?: string;
  host?: string;
  expectedHeadSha?: string;
  method?: PullRequestMergeMethod;
  auto?: boolean;
}

export interface ThreadPullRequestMergeResponse {
  host: string;
  repository: string;
  number: number;
  url: string;
  state: string | null;
  autoMergeEnabled: boolean;
  note?: string;
}

export async function fetchThreadPullRequests(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadPullRequestsResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-requests"),
    getInit(token, signal),
  );
  return expectRecord<ThreadPullRequestsResponse>(payload, "linked pull requests");
}

export async function listThreadIssues(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadIssuesResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/issues"),
    getInit(token, signal),
  );
  return expectRecord<ThreadIssuesResponse>(payload, "linked issues");
}

export interface LinkThreadIssueResponse {
  issue: ThreadIssueLink;
  alreadyLinked: boolean;
}

export async function linkThreadIssue(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: LinkIssueRequest,
): Promise<LinkThreadIssueResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/issues"),
    postJsonInit(token, request),
  );
  return expectRecord<LinkThreadIssueResponse>(payload, "link issue");
}

export interface UnlinkThreadIssueRequest {
  host?: string;
  repository?: string;
  number?: number;
  url?: string;
  reference?: string;
}

export interface UnlinkThreadIssueResponse {
  host: string;
  repository: string;
  number: number;
  wasLinked: boolean;
}

export async function unlinkThreadIssue(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: UnlinkThreadIssueRequest,
): Promise<UnlinkThreadIssueResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/issues"),
    {
      method: "DELETE",
      headers: authJsonHeaders(token),
      body: JSON.stringify(request),
    },
  );
  return expectRecord<UnlinkThreadIssueResponse>(payload, "unlink issue");
}

export async function readThreadIssue(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  number: number,
  options?: { host?: string; repository?: string; signal?: AbortSignal },
): Promise<IssueDetail> {
  const query = encodeQuery([
    ["host", options?.host],
    ["repository", options?.repository],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/issues/${number}${query}`),
    getInit(token, options?.signal),
  );
  return expectRecord<IssueDetail>(payload, "issue detail");
}

export async function readProjectIssue(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  number: number,
  options?: { host?: string; repository?: string; signal?: AbortSignal },
): Promise<IssueDetail> {
  const query = encodeQuery([
    ["host", options?.host],
    ["repository", options?.repository],
  ]);
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, `/issues/${number}${query}`),
    getInit(token, options?.signal),
  );
  return expectRecord<IssueDetail>(payload, "issue detail");
}

export async function commentThreadIssue(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  number: number,
  request: IssueCommentCreateRequest,
): Promise<IssueComment> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/issues/${number}/comments`),
    postJsonInit(token, request),
  );
  return expectRecord<IssueComment>(payload, "issue comment");
}

export async function listProjectIssues(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  options?: { state?: "open" | "closed" | "all"; query?: string; limit?: number; signal?: AbortSignal },
): Promise<IssueListResponse> {
  const query = encodeQuery([
    ["state", options?.state],
    ["query", options?.query],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/issues${query}`),
    getInit(token, options?.signal),
  );
  return expectRecord<IssueListResponse>(payload, "project issues");
}

export async function listGlobalPullRequests(
  baseUrl: string,
  token: string,
  options?: {
    projectId?: ProjectId;
    state?: GlobalPullRequestListState;
    q?: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<GlobalPullRequestListResponse> {
  const query = encodeQuery([
    ["projectId", options?.projectId],
    ["state", options?.state],
    ["q", options?.q],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/pull-requests${query}`),
    getInit(token, options?.signal),
  );
  return expectRecord<GlobalPullRequestListResponse>(payload, "global pull requests");
}

export async function listGlobalIssues(
  baseUrl: string,
  token: string,
  options?: {
    projectId?: ProjectId;
    state?: "open" | "closed" | "all";
    q?: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<GlobalIssueListResponse> {
  const query = encodeQuery([
    ["projectId", options?.projectId],
    ["state", options?.state],
    ["q", options?.q],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/issues${query}`),
    getInit(token, options?.signal),
  );
  return expectRecord<GlobalIssueListResponse>(payload, "global issues");
}

export interface LinkThreadPullRequestResponse {
  pullRequest: ThreadPullRequestLink;
  alreadyLinked: boolean;
}

export async function linkThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: LinkPullRequestRequest,
): Promise<LinkThreadPullRequestResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-requests"),
    postJsonInit(token, request),
  );
  return expectRecord<LinkThreadPullRequestResponse>(payload, "link pull request");
}

export async function watchThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ThreadPullRequestWatchRequest,
): Promise<ThreadPullRequestWatchResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/watch"),
    postJsonInit(token, request),
  );
  return expectRecord<ThreadPullRequestWatchResponse>(payload, "pull request watch");
}

export async function unwatchThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ThreadPullRequestUnwatchRequest,
): Promise<ThreadPullRequestWatchResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/watch"),
    {
      method: "DELETE",
      headers: authJsonHeaders(token),
      body: JSON.stringify(request),
    },
  );
  return expectRecord<ThreadPullRequestWatchResponse>(payload, "pull request unwatch");
}

export async function respondThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ThreadPullRequestRespondRequest,
): Promise<ThreadPullRequestRespondResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/respond"),
    postJsonInit(token, request),
  );
  return expectRecord<ThreadPullRequestRespondResponse>(payload, "pull request respond");
}

export async function respondSecretRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  requestId: string,
  request: SecretRequestRespondRequest,
): Promise<SecretRequestRespondResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/secret-requests/${encodeURIComponent(requestId)}/respond`),
    postJsonInit(token, request),
  );
  return expectRecord<SecretRequestRespondResponse>(payload, "secret request respond");
}

export async function storeEphemeralSecretFile(
  baseUrl: string,
  token: string,
  request: EphemeralSecretFileRequest,
): Promise<EphemeralSecretFileResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/secrets/ephemeral-file"),
    postJsonInit(token, request),
  );
  return expectRecord<EphemeralSecretFileResponse>(payload, "ephemeral secret file");
}

export async function listSavedSecrets(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<SavedSecretsListResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/secrets"),
    getInit(token, signal),
  );
  return expectRecord<SavedSecretsListResponse>(payload, "saved secrets list");
}

export async function saveSecret(
  baseUrl: string,
  token: string,
  request: SaveSecretRequest,
): Promise<SavedSecretSummary> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/secrets"),
    postJsonInit(token, request),
  );
  return expectRecord<SavedSecretSummary>(payload, "save secret");
}

export async function deleteSavedSecret(
  baseUrl: string,
  token: string,
  id: string,
): Promise<DeleteSavedSecretResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/secrets/${encodeURIComponent(id)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectRecord<DeleteSavedSecretResponse>(payload, "delete saved secret");
}

export async function fetchThreadPreview(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadPreviewState> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/preview"),
    getInit(token, signal),
  );
  return expectRecord<ThreadPreviewState>(payload, "thread preview");
}

export async function closeThreadPreview(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadPreviewState> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/preview/close"),
    {
      ...postJsonInit(token, {}),
      signal,
    },
  );
  return expectRecord<ThreadPreviewState>(payload, "thread preview close");
}

export async function reviewThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ThreadPullRequestReviewRequest,
): Promise<ThreadPullRequestReviewResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/review"),
    postJsonInit(token, request),
  );
  return expectRecord<ThreadPullRequestReviewResponse>(payload, "pull request review");
}

export async function mergeThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ThreadPullRequestMergeRequest,
): Promise<ThreadPullRequestMergeResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/merge"),
    postJsonInit(token, request),
  );
  return expectRecord<ThreadPullRequestMergeResponse>(payload, "pull request merge");
}

export async function fastForwardReview(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ReviewFastForward,
): Promise<void> {
  const result = await requestJson<{ ok: boolean }>(
    threadApiUrl(baseUrl, threadId, "/pull-request/fast-forward"),
    postJsonInit(token, request),
  );
  if (result?.ok !== true) throw new Error("Update not confirmed. Refresh the pull request.");
}

export async function createThreadPullRequest(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: PullRequestCreateRequest,
): Promise<PullRequestInfo> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request"),
    postJsonInit(token, request),
  );
  return expectRecord<PullRequestInfo>(payload, "pull request");
}

export const createPullRequest = createThreadPullRequest;

export async function fetchPullRequestCiLogs(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  options?: CiLogsOptions,
  signal?: AbortSignal,
): Promise<CiLogsResponse> {
  const query = encodeQuery([
    ["runId", options?.runId],
    ["checkName", options?.checkName],
    ["maxBytes", options?.maxBytes !== undefined ? String(options.maxBytes) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/ci-logs") + query,
    getInit(token, signal),
  );
  return expectRecord<CiLogsResponse>(payload, "CI logs");
}

export async function rerunPullRequestCi(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  options?: CiRerunOptions,
): Promise<CiRerunResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/pull-request/ci-rerun"),
    postJsonInit(token, options ?? {}),
  );
  return expectRecord<CiRerunResponse>(payload, "CI rerun");
}

export async function fetchVcsDiff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
  staged = false,
  signal?: AbortSignal,
  options?: VcsDiffOptions,
): Promise<VcsDiffSnapshot> {
  const query = encodeQuery([
    ["path", path !== "" || options?.scope === undefined ? path : undefined],
    ["staged", options?.scope === undefined ? (staged ? "true" : "false") : undefined],
    ["trackedOnly", options?.trackedOnly ? "true" : undefined],
    ["completionToken", options?.completionToken],
    ["completionDelta", options?.completionDelta ? "true" : undefined],
    ["metadataOnly", options?.metadataOnly ? "true" : undefined],
    ["includeFileFingerprints", options?.includeFileFingerprints ? "true" : undefined],
    ["scope", options?.scope],
    ["targetRef", options?.targetRef],
    ["baseRef", options?.baseRef],
    [
      "ignoreWhitespace",
      options?.ignoreWhitespace !== undefined
        ? options.ignoreWhitespace
          ? "true"
          : "false"
        : undefined,
    ],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/diff") + query,
    getInit(token, signal),
  );
  return expectRecord<VcsDiffSnapshot>(payload, "VCS diff");
}

export async function fetchReviewFileContents(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ReviewDiffFileContentsInput,
  signal?: AbortSignal,
): Promise<ReviewDiffFileContentsResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/diff/contents"),
    { ...postJsonInit(token, request), signal },
  );
  return expectRecord<ReviewDiffFileContentsResult>(payload, "review file contents");
}

export async function fetchVcsDiffGroup(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ReviewDiffGroupRequest,
  signal?: AbortSignal,
): Promise<ReviewDiffGroup> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/diff"),
    { ...postJsonInit(token, request), signal },
  );
  return expectRecord<ReviewDiffGroup>(payload, "VCS diff group");
}

export async function gitInit(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
): Promise<GitOperationResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/init"),
    postJsonInit(token, {}),
  );
  return expectRecord<GitOperationResult>(payload, "VCS init");
}

export async function gitPull(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
): Promise<GitOperationResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/pull"),
    postJsonInit(token, {}),
  );
  return expectRecord<GitOperationResult>(payload, "VCS pull");
}

export async function gitPush(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  setUpstream = false,
  expectedBranch?: string,
): Promise<GitOperationResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/push"),
    postJsonInit(token, { setUpstream, expectedBranch }),
  );
  return expectRecord<GitOperationResult>(payload, "VCS push");
}

export async function gitStackedAction(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: GitStackedActionRequest,
): Promise<GitStackedActionResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/stacked-action"),
    postJsonInit(token, request),
  );
  return expectRecord<GitStackedActionResult>(payload, "VCS stacked action");
}

export async function listVcsCommits(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  limit = 30,
  signal?: AbortSignal,
): Promise<GitCommitsSnapshot> {
  const query = encodeQuery([["limit", String(limit)]]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/commits") + query,
    getInit(token, signal),
  );
  return expectRecord<GitCommitsSnapshot>(payload, "VCS commits");
}

export async function stageVcsFile(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
): Promise<GitStatusSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/stage"),
    postJsonInit(token, { path }),
  );
  return expectRecord<GitStatusSnapshot>(payload, "VCS stage");
}

export async function unstageVcsFile(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
): Promise<GitStatusSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/unstage"),
    postJsonInit(token, { path }),
  );
  return expectRecord<GitStatusSnapshot>(payload, "VCS unstage");
}

export async function discardVcsFile(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
): Promise<GitStatusSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/discard"),
    postJsonInit(token, { path }),
  );
  return expectRecord<GitStatusSnapshot>(payload, "VCS discard");
}

export async function fetchVcsBranches(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
  options?: VcsBranchesOptions,
): Promise<GitBranchesSnapshot> {
  return fetchBranchesAt(threadApiUrl(baseUrl, threadId, "/vcs/branches"), token, signal, options);
}

export async function fetchProjectFolders(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<WorkspaceScanFoldersResult> {
  const url = joinUrl(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/folders/scan`);
  const payload = await requestJson<unknown>(url, getInit(token, signal));
  return expectRecord<WorkspaceScanFoldersResult>(payload, "Project folders");
}

export async function fetchProjectPullRequest(
  baseUrl: string, token: string, projectId: ProjectId, reference: string, signal?: AbortSignal,
): Promise<PullRequestInfo> {
  const url = joinUrl(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/pull-request?reference=${encodeURIComponent(reference)}`);
  return expectRecord<PullRequestInfo>(await requestJson<unknown>(url, getInit(token, signal)), "Project pull request");
}

export async function fetchProjectBranches(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  signal?: AbortSignal,
  options?: VcsBranchesOptions,
): Promise<GitBranchesSnapshot> {
  const url = joinUrl(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/vcs/branches`);
  return fetchBranchesAt(url, token, signal, options);
}

async function fetchBranchesAt(
  url: string,
  token: string,
  signal?: AbortSignal,
  options?: VcsBranchesOptions,
): Promise<GitBranchesSnapshot> {
  const query = encodeQuery([
    ["refKind", options?.refKind],
    [
      "includeRemotes",
      options?.includeRemotes !== undefined
        ? options.includeRemotes
          ? "true"
          : "false"
        : undefined,
    ],
    ["query", options?.query !== undefined && options.query !== "" ? options.query : undefined],
    ["cursor", options?.cursor !== undefined ? String(options.cursor) : undefined],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
    [
      "refresh",
      options?.refresh !== undefined ? (options.refresh ? "true" : "false") : undefined,
    ],
    [
      "includeMatchingRemoteRefs",
      options?.includeMatchingRemoteRefs !== undefined
        ? options.includeMatchingRemoteRefs
          ? "true"
          : "false"
        : undefined,
    ],
  ]);
  const payload = await requestJson<unknown>(
    url + query,
    getInit(token, signal),
  );
  return expectRecord<GitBranchesSnapshot>(payload, "VCS branches");
}

export async function checkoutVcsBranch(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  branch: string,
  create?: boolean,
): Promise<GitStatusSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/checkout"),
    postJsonInit(token, { branch, create: create ?? false }),
  );
  return expectRecord<GitStatusSnapshot>(payload, "VCS checkout");
}

export async function commitVcsChanges(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: GitCommitRequest,
): Promise<GitCommitResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/vcs/commit"),
    postJsonInit(token, request),
  );
  return expectRecord<GitCommitResult>(payload, "VCS commit");
}

export async function fetchCheckpoints(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<CheckpointRecord[]> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/checkpoints"),
    getInit(token, signal),
  );
  return expectArray<CheckpointRecord>(payload, "checkpoints");
}

export async function fetchCheckpointTurnDiff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  options?: CheckpointTurnDiffOptions,
  signal?: AbortSignal,
): Promise<ThreadTurnDiff> {
  const query = encodeQuery([
    [
      "fromTurnCount",
      options?.fromTurnCount !== undefined ? String(options.fromTurnCount) : undefined,
    ],
    [
      "toTurnCount",
      options?.toTurnCount !== undefined ? String(options.toTurnCount) : undefined,
    ],
    [
      "fullThread",
      options?.fullThread !== undefined ? (options.fullThread ? "true" : "false") : undefined,
    ],
    [
      "ignoreWhitespace",
      options?.ignoreWhitespace !== undefined
        ? options.ignoreWhitespace
          ? "true"
          : "false"
        : undefined,
    ],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/checkpoints/diff") + query,
    getInit(token, signal),
  );
  return expectRecord<ThreadTurnDiff>(payload, "checkpoint turn diff");
}

export async function rollbackCheckpoint(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  runId: RunId,
): Promise<OkResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/checkpoints/${encodeURIComponent(runId)}/rollback`),
    postJsonInit(token, {}),
  );
  return expectOk(payload, "checkpoint rollback");
}

export async function fetchFiles(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  dir?: string,
  signal?: AbortSignal,
): Promise<FileEntry[]> {
  const query = encodeQuery([["dir", dir ?? ""]]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files") + query,
    getInit(token, signal),
  );
  return expectArray<FileEntry>(payload, "files");
}

export async function readRemoteFile(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
  signal?: AbortSignal,
  options?: { allowMissing?: boolean },
): Promise<FileContent> {
  const query = encodeQuery([["path", path], ["allowMissing", options?.allowMissing ? "true" : undefined]]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files/read") + query,
    getInit(token, signal),
  );
  return expectRecord<FileContent>(payload, "file read");
}

export async function readProjectFile(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  path: string,
  signal?: AbortSignal,
  options?: { allowMissing?: boolean },
): Promise<FileContent> {
  const query = encodeQuery([["path", path], ["allowMissing", options?.allowMissing ? "true" : undefined]]);
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/files/read") + query,
    getInit(token, signal),
  );
  return expectRecord<FileContent>(payload, "file read");
}

export async function writeRemoteFile(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: FileWriteRequest,
): Promise<FileWriteResult> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files/write"),
    postJsonInit(token, request),
  );
  return expectRecord<FileWriteResult>(payload, "file write");
}

export interface FileSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

export interface ThreadSearchOptions {
  projectId?: ProjectId;
  limit?: number;
}

export async function browseFilesystem(
  baseUrl: string,
  token: string,
  path?: string,
  signal?: AbortSignal,
): Promise<FsBrowseResult> {
  const query = encodeQuery([["path", path !== undefined && path !== "" ? path : undefined]]);
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/fs/browse${query}`),
    getInit(token, signal),
  );
  return expectRecord<FsBrowseResult>(payload, "filesystem browse");
}

export async function ensureScratchProject(
  baseUrl: string,
  token: string,
  request?: EnsureScratchProjectRequest,
): Promise<EnsureScratchProjectResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/projects/scratch"),
    postJsonInit(token, request ?? {}),
  );
  return expectRecord<EnsureScratchProjectResponse>(payload, "scratch project");
}

export async function cloneProject(
  baseUrl: string,
  token: string,
  request: CloneProjectRequest,
): Promise<CloneProjectResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/projects/clone"),
    postJsonInit(token, request),
  );
  return expectRecord<CloneProjectResponse>(payload, "clone project");
}

export async function fetchProjectGitRemote(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<ProjectGitRemoteInfo> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/git/remote"),
    getInit(token, signal),
  );
  return expectRecord<ProjectGitRemoteInfo>(payload, "project git remote");
}

export async function fetchProjectScriptSettings(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<ProjectScriptSettings> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/scripts"),
    getInit(token, signal),
  );
  return expectRecord<ProjectScriptSettings>(payload, "project script settings");
}

export async function saveProjectScriptSettings(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  request: SaveProjectScriptsRequest,
): Promise<ProjectScriptSettings> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/scripts"),
    postJsonInit(token, request),
  );
  return expectRecord<ProjectScriptSettings>(payload, "project script settings");
}

export interface RemountThreadWorkspaceResponse {
  workspace: WorkspaceBinding;
}

export interface RefreshProjectLayerfsBaseResponse {
  projectId: ProjectId;
  commit: string;
}

export interface UnmountThreadWorkspaceRequest {
  discard?: boolean;
}

export interface UnmountThreadWorkspaceResponse {
  unmounted: boolean;
  discarded: boolean;
  commitId?: string | null;
  workspace: WorkspaceBinding;
}

export interface UnmountIdleLayerfsResponse {
  unmounted: ThreadId[];
  unmountedCount: number;
  skipped: { threadId: ThreadId; reason: string }[];
  errors: { threadId: ThreadId; error: string }[];
}

export interface ExportThreadLayerfsGitBranchRequest {
  targetBranch?: string;
  force?: boolean;
}

export interface ExportThreadLayerfsGitBranchResponse {
  branch: string;
  headSha: string;
  sourceMount: string;
}

export interface ThreadWorkspaceProvenanceResponse {
  path: string;
  entries: LayerfsFileHistoryEntry[];
  truncated: boolean;
}

export async function fetchWorkspaceBackends(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<WorkspaceBackendCapabilities> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/workspace/backends"),
    getInit(token, signal),
  );
  return expectRecord<WorkspaceBackendCapabilities>(payload, "workspace backend capabilities");
}

export async function remountThreadWorkspace(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
): Promise<RemountThreadWorkspaceResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/workspace/remount"),
    postJsonInit(token, {}),
  );
  return expectRecord<RemountThreadWorkspaceResponse>(payload, "remount thread workspace");
}

export async function refreshProjectLayerfsBase(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
): Promise<RefreshProjectLayerfsBaseResponse> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/layerfs/refresh-base"),
    postJsonInit(token, {}),
  );
  return expectRecord<RefreshProjectLayerfsBaseResponse>(payload, "refresh LayerFS base");
}

export async function initProjectLayerfsBase(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
): Promise<LayerfsProjectStatus> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/layerfs/init"),
    postJsonInit(token, {}),
  );
  return expectRecord<LayerfsProjectStatus>(payload, "initialize LayerFS base");
}

export async function getProjectLayerfsStatus(
  baseUrl: string,
  token: string,
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<LayerfsProjectStatus> {
  const payload = await requestJson<unknown>(
    projectApiUrl(baseUrl, projectId, "/layerfs/status"),
    getInit(token, signal),
  );
  return expectRecord<LayerfsProjectStatus>(payload, "LayerFS project status");
}

export async function compactLayerfsStore(
  baseUrl: string,
  token: string,
): Promise<LayerfsCompactResult> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/workspace/layerfs/compact"),
    postJsonInit(token, {}),
  );
  return expectRecord<LayerfsCompactResult>(payload, "LayerFS store compact");
}

export async function unmountThreadWorkspace(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: UnmountThreadWorkspaceRequest = {},
): Promise<UnmountThreadWorkspaceResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/workspace/unmount"),
    postJsonInit(token, request),
  );
  return expectRecord<UnmountThreadWorkspaceResponse>(payload, "unmount thread workspace");
}

export async function unmountIdleLayerfsWorkspaces(
  baseUrl: string,
  token: string,
): Promise<UnmountIdleLayerfsResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/workspace/layerfs/unmount-idle"),
    postJsonInit(token, {}),
  );
  return expectRecord<UnmountIdleLayerfsResponse>(payload, "unmount idle LayerFS workspaces");
}

export async function exportThreadLayerfsGitBranch(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ExportThreadLayerfsGitBranchRequest = {},
): Promise<ExportThreadLayerfsGitBranchResponse> {
  const body: ExportThreadLayerfsGitBranchRequest = {};
  if (request.targetBranch !== undefined && request.targetBranch.trim() !== "") {
    body.targetBranch = request.targetBranch.trim();
  }
  if (request.force !== undefined) {
    body.force = request.force;
  }
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/workspace/export-git-branch"),
    postJsonInit(token, body),
  );
  return expectRecord<ExportThreadLayerfsGitBranchResponse>(
    payload,
    "export LayerFS git branch",
  );
}

export async function getThreadWorkspaceProvenance(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  path: string,
  signal?: AbortSignal,
): Promise<ThreadWorkspaceProvenanceResponse> {
  const suffix = encodeQuery([["path", path]]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/workspace/provenance${suffix}`),
    getInit(token, signal),
  );
  return expectRecord<ThreadWorkspaceProvenanceResponse>(payload, "workspace provenance");
}

export async function createProjectFromThread(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  title?: string,
): Promise<CreateProjectFromThreadResponse> {
  const body: CreateProjectFromThreadRequest =
    title !== undefined && title.trim() !== "" ? { title: title.trim() } : {};
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/create-project"),
    postJsonInit(token, body),
  );
  return expectRecord<CreateProjectFromThreadResponse>(payload, "create project from thread");
}

export interface CancelUsageLimitRecoveryResponse {
  cancelled: boolean;
}

export async function compactThread(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  summary?: string,
): Promise<CommandReceipt> {
  const body =
    summary !== undefined && summary.trim() !== "" ? { summary: summary.trim() } : {};
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/compact"),
    postJsonInit(token, body),
  );
  return expectRecord<CommandReceipt>(payload, "compact thread");
}

export async function cancelUsageLimitRecovery(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
): Promise<CancelUsageLimitRecoveryResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/usage-limit-recovery/cancel"),
    postJsonInit(token, {}),
  );
  return expectRecord<CancelUsageLimitRecoveryResponse>(payload, "cancel usage-limit recovery");
}

export async function retryUsageLimitRecoveryNow(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
): Promise<CommandReceipt> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/usage-limit-recovery/retry-now"),
    postJsonInit(token, {}),
  );
  return expectRecord<CommandReceipt>(payload, "retry usage-limit recovery now");
}

export async function forkThread(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: ForkThreadRequest = {},
): Promise<ForkThreadResponse> {
  const body: ForkThreadRequest = {};
  if (request.upToRunId !== undefined) body.upToRunId = request.upToRunId;
  if (request.title !== undefined) body.title = request.title;
  if (request.workspaceMode !== undefined) body.workspaceMode = request.workspaceMode;
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/fork"),
    postJsonInit(token, body),
  );
  return expectRecord<ForkThreadResponse>(payload, "fork thread");
}

export async function searchFileEntries(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  query: string,
  limit?: number,
  signal?: AbortSignal,
  filter?: FileEntryFilter,
): Promise<FileEntrySearchResult> {
  const suffix = encodeQuery([
    ["query", query],
    ["kind", filter?.kind],
    ["imageOnly", filter?.imageOnly ? "true" : undefined],
    ["limit", limit !== undefined ? String(limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files/entries") + suffix,
    getInit(token, signal),
  );
  return expectRecord<FileEntrySearchResult>(payload, "file entry search");
}

export async function searchRemoteFiles(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  query: string,
  signal?: AbortSignal,
  options?: FileSearchOptions,
): Promise<FileContentSearchResult> {
  const suffix = encodeQuery([
    ["q", query],
    [
      "caseSensitive",
      options?.caseSensitive !== undefined ? (options.caseSensitive ? "true" : "false") : undefined,
    ],
    [
      "wholeWord",
      options?.wholeWord !== undefined ? (options.wholeWord ? "true" : "false") : undefined,
    ],
    [
      "regex",
      options?.regex !== undefined ? (options.regex ? "true" : "false") : undefined,
    ],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files/search") + suffix,
    getInit(token, signal),
  );
  return expectRecord<FileContentSearchResult>(payload, "file search");
}

export async function fetchIgnoredFiles(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  query?: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<IgnoredFilesResult> {
  const suffix = encodeQuery([
    ["q", query],
    ["limit", limit !== undefined ? String(limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/files/ignored") + suffix,
    getInit(token, signal),
  );
  return expectRecord<IgnoredFilesResult>(payload, "ignored files");
}

export async function searchThreads(
  baseUrl: string,
  token: string,
  query: string,
  options?: ThreadSearchOptions,
  signal?: AbortSignal,
): Promise<ThreadSearchResult> {
  const suffix = encodeQuery([
    ["q", query],
    ["projectId", options?.projectId],
    ["limit", options?.limit !== undefined ? String(options.limit) : undefined],
  ]);
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/threads/search${suffix}`),
    getInit(token, signal),
  );
  return expectRecord<ThreadSearchResult>(payload, "thread search");
}

export async function fetchProjectScripts(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ProjectScriptsSnapshot> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/scripts"),
    getInit(token, signal),
  );
  return expectRecord<ProjectScriptsSnapshot>(payload, "project scripts");
}

export async function fetchWorktreeSetup(
  baseUrl: string, token: string, threadId: ThreadId, signal?: AbortSignal,
): Promise<WorktreeSetupSnapshot | null> {
  const data = await requestJson<unknown>(threadApiUrl(baseUrl, threadId, "/scripts/setup"), getInit(token, signal));
  return data === null ? null : expectRecord<WorktreeSetupSnapshot>(data, "worktree setup");
}

export async function runProjectScript(
  baseUrl: string, token: string, threadId: ThreadId, request: RunProjectScriptRequest,
): Promise<TerminalSessionInfo> {
  const data = await requestJson<unknown>(threadApiUrl(baseUrl, threadId, "/scripts/run"), postJsonInit(token, request));
  return expectRecord<TerminalSessionInfo>(data, "script terminal");
}

export async function retryWorktreeSetup(
  baseUrl: string, token: string, threadId: ThreadId, request: RetryWorktreeSetup,
): Promise<WorktreeSetupSnapshot> {
  const data = await requestJson<unknown>(threadApiUrl(baseUrl, threadId, "/scripts/retry-setup"), postJsonInit(token, request));
  return expectRecord<WorktreeSetupSnapshot>(data, "worktree setup");
}

export async function saveProjectScripts(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: SaveProjectScriptsRequest,
): Promise<ProjectScriptSettings> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/scripts"),
    postJsonInit(token, request),
  );
  return expectRecord<ProjectScriptSettings>(payload, "project script settings");
}

export async function createTerminal(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: TerminalCreateRequest,
): Promise<TerminalSessionInfo> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/terminals"),
    postJsonInit(token, request),
  );
  return expectRecord<TerminalSessionInfo>(payload, "terminal create");
}

export async function fetchTaskFolderInspection(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<TaskFolderInspection> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/task-folder/inspection"),
    getInit(token, signal),
  );
  return expectRecord<TaskFolderInspection>(payload, "task folder inspection");
}

export async function fetchTerminals(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<TerminalSessionInfo[]> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/terminals"),
    getInit(token, signal),
  );
  return expectArray<TerminalSessionInfo>(payload, "terminals");
}

export async function clearTerminalHistory(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  terminalId: TerminalId,
  sessionGeneration: string,
): Promise<OkResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/terminals/${encodeURIComponent(terminalId)}/clear?sessionGeneration=${encodeURIComponent(sessionGeneration)}`),
    { method: "POST", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "terminal clear");
}

export async function restartTerminal(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  terminalId: TerminalId,
  sessionGeneration: string,
): Promise<TerminalSessionInfo> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/terminals/${encodeURIComponent(terminalId)}/restart?sessionGeneration=${encodeURIComponent(sessionGeneration)}`),
    { method: "POST", headers: authGetHeaders(token) },
  );
  return expectRecord<TerminalSessionInfo>(payload, "terminal restart");
}

export async function deleteTerminal(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  terminalId: TerminalId,
  sessionGeneration: string,
): Promise<OkResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, `/terminals/${encodeURIComponent(terminalId)}?sessionGeneration=${encodeURIComponent(sessionGeneration)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "terminal delete");
}

export async function fetchPeerLinks(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<PeerLinkRecord[]> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/peer-links"),
    getInit(token, signal),
  );
  return expectArray<PeerLinkRecord>(payload, "peer links");
}

export async function pairPeerLink(
  baseUrl: string,
  token: string,
  request: PairPeerLinkRequest,
): Promise<PeerLinkRecord> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/peer-links/pair"),
    postJsonInit(token, request),
  );
  return expectRecord<PeerLinkRecord>(payload, "peer link pair");
}

export async function probePeerLink(
  baseUrl: string,
  token: string,
  linkId: PeerLinkId,
): Promise<PeerLinkRecord> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/peer-links/${encodeURIComponent(linkId)}/probe`),
    postJsonInit(token, {}),
  );
  return expectRecord<PeerLinkRecord>(payload, "peer link probe");
}

/** Asks the linking host for a one-time code that pairs this client with the linked host. */
export async function requestPeerClientPairing(
  baseUrl: string,
  token: string,
  linkId: PeerLinkId,
): Promise<PeerClientPairingGrant> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/peer-links/${encodeURIComponent(linkId)}/client-pairing`),
    postJsonInit(token, {}),
  );
  if (!isRecord(payload) || typeof payload.code !== "string" ||
      typeof payload.environmentId !== "string" || typeof payload.baseUrl !== "string") {
    throw new Error("Invalid client pairing response.");
  }
  return payload as unknown as PeerClientPairingGrant;
}

export async function revokePeerLink(
  baseUrl: string,
  token: string,
  linkId: PeerLinkId,
): Promise<PeerLinkRemoveResult> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/peer-links/${encodeURIComponent(linkId)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  if (!isRecord(payload) || payload.ok !== true || typeof payload.removed !== "boolean" ||
      typeof payload.endedThere !== "boolean" || typeof payload.remoteStatus !== "string" ||
      (payload.remoteError !== undefined && typeof payload.remoteError !== "string")) {
    throw new Error("Invalid peer link removal response.");
  }
  return { ok: true, removed: payload.removed, endedThere: payload.endedThere,
    remoteStatus: payload.remoteStatus,
    ...(typeof payload.remoteError === "string" ? { remoteError: payload.remoteError } : {}) };
}

export async function fetchThreadShell(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadShell> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, ""),
    getInit(token, signal),
  );
  const detail = expectRecord<{ thread: unknown }>(payload, "thread detail");
  const thread = expectRecord<ThreadShell>(detail.thread, "thread shell");
  if (thread.id !== threadId || typeof thread.updatedAt !== "string" ||
      (thread.handoff !== undefined &&
        (!isRecord(thread.handoff) || thread.handoff.threadId !== threadId))) {
    throw new Error("Unexpected thread shell in handoff refresh.");
  }
  return thread;
}

export async function previewThreadHandoff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: HandoffPreviewRequest,
  signal?: AbortSignal,
): Promise<HandoffPreviewResponse> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/handoff/preview"),
    {
      ...postJsonInit(token, request),
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return expectRecord<HandoffPreviewResponse>(payload, "handoff preview");
}

export async function startThreadHandoff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  request: StartHandoffRequest,
): Promise<ThreadHandoffRecord> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/handoff/start"),
    postJsonInit(token, request),
  );
  return expectRecord<ThreadHandoffRecord>(payload, "handoff start");
}

export async function cancelThreadHandoff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  handoffId: HandoffId,
): Promise<ThreadHandoffRecord> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/handoff/cancel"),
    postJsonInit(token, { handoffId }),
  );
  return expectRecord<ThreadHandoffRecord>(payload, "handoff cancel");
}

export async function adoptThreadHandoff(
  baseUrl: string,
  token: string,
  threadId: ThreadId,
  linkId: PeerLinkId,
): Promise<ThreadShell> {
  const payload = await requestJson<unknown>(
    threadApiUrl(baseUrl, threadId, "/handoff/adopt"),
    postJsonInit(token, { linkId }),
  );
  const thread = expectRecord<ThreadShell>(payload, "handoff adopt");
  if (thread.id !== threadId || (typeof thread.projectId !== "string" && thread.projectId !== null) ||
      thread.linkOrigin?.linkId !== linkId || thread.linkOrigin.fenced !== false) {
    throw new Error("Invalid handoff adopt response.");
  }
  return thread;
}

// --- Phase 5 settings, MCP servers, scheduled tasks, and access ------------

export interface McpServerCreateRequest {
  id?: string;
  name: string;
  transport: McpTransport;
  enabled?: boolean;
}

export interface McpServerUpdateRequest {
  name?: string;
  transport?: McpTransport;
  enabled?: boolean;
}

export interface ScheduledTaskCreateRequest {
  id?: string;
  name?: string;
  prompt: string;
  projectId?: ProjectId;
  threadId?: ThreadId;
  cronExpression?: string | null;
  runAt?: IsoDateTime | null;
  enabled?: boolean;
  threadStrategy?: ScheduledThreadStrategy;
  modelSelection?: ModelSelection | null;
  runtimeMode?: RuntimeMode | null;
  workspaceMode?: WorkspaceMode | null;
}

export interface ScheduledTaskUpdateRequest {
  name?: string;
  prompt?: string;
  projectId?: ProjectId;
  threadId?: ThreadId | null;
  cronExpression?: string | null;
  runAt?: IsoDateTime | null;
  enabled?: boolean;
  threadStrategy?: ScheduledThreadStrategy;
  modelSelection?: ModelSelection | null;
  runtimeMode?: RuntimeMode | null;
  workspaceMode?: WorkspaceMode | null;
}

export interface CreateInviteRequest {
  label?: string;
  ttlSecs?: number;
  maxRuntimeMode?: RuntimeMode;
}

export interface RunScheduledTaskResponse {
  task: ScheduledTaskRecord;
  threadId: ThreadId;
  runId: RunId;
}

export async function fetchAdvertisedEndpoints(
  baseUrl: string,
  token: string,
): Promise<AdvertisedEndpointsResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/environment/endpoints"),
    getInit(token),
  );
  return expectRecord<AdvertisedEndpointsResponse>(payload, "advertised endpoints");
}

const SERVER_UPDATE_CHECK_TIMEOUT_MS = 65_000;
const SERVER_UPDATE_INSTALL_TIMEOUT_MS = 240_000;

export async function fetchServerUpdateChannel(
  baseUrl: string,
  token: string,
): Promise<ServerUpdateChannelResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/server/update/channel"),
    getInit(token),
  );
  return expectRecord<ServerUpdateChannelResponse>(payload, "server update channel");
}

export async function fetchServerUpdateStatus(
  baseUrl: string,
  token: string,
  channel?: UpdateChannel,
): Promise<ServerUpdateStatus> {
  const path = channel
    ? `/api/server/update?channel=${encodeURIComponent(channel)}`
    : "/api/server/update";
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, path),
    getInit(token),
    SERVER_UPDATE_CHECK_TIMEOUT_MS,
  );
  return expectRecord<ServerUpdateStatus>(payload, "server update status");
}

export async function setServerUpdateChannel(
  baseUrl: string,
  token: string,
  channel: UpdateChannel,
): Promise<ServerUpdateChannelResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/server/update/channel"),
    putJsonInit(token, { channel }),
  );
  return expectRecord<ServerUpdateChannelResponse>(payload, "server update channel");
}

export async function triggerServerUpdate(
  baseUrl: string,
  token: string,
  body?: ServerUpdateRequest,
): Promise<ServerUpdateResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/server/update"),
    postJsonInit(token, body ?? {}),
    SERVER_UPDATE_INSTALL_TIMEOUT_MS,
  );
  return expectRecord<ServerUpdateResponse>(payload, "server update response");
}

export async function updateEnvironmentName(
  baseUrl: string,
  token: string,
  displayName: string,
): Promise<EnvironmentDescriptor> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/environment"),
    patchJsonInit(token, { displayName }),
  );
  return expectRecord<EnvironmentDescriptor>(payload, "environment descriptor");
}

export async function fetchServerSettings(
  baseUrl: string,
  token: string,
): Promise<ServerSettings> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/settings"),
    getInit(token),
  );
  return expectRecord<ServerSettings>(payload, "server settings");
}

export async function fetchUsageSummary(
  baseUrl: string,
  token: string,
  query?: UsageSummaryQuery,
): Promise<UsageSummaryResponse> {
  const params = new URLSearchParams();
  if (query?.days !== undefined && query.days > 0) {
    params.set("days", String(query.days));
  }
  if (query?.projectId !== undefined && query.projectId.trim() !== "") {
    params.set("projectId", query.projectId.trim());
  }
  if (
    query?.providerInstanceId !== undefined &&
    query.providerInstanceId.trim() !== ""
  ) {
    params.set("providerInstanceId", query.providerInstanceId.trim());
  }
  const qs = params.toString();
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, qs ? `/api/usage/summary?${qs}` : "/api/usage/summary"),
    getInit(token),
  );
  return expectRecord<UsageSummaryResponse>(payload, "usage summary");
}

export async function fetchHostResources(
  baseUrl: string,
  token: string,
  options?: { signal?: AbortSignal },
): Promise<HostResourcesResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/host/resources"),
    getInit(token, options?.signal),
  );
  return expectRecord<HostResourcesResponse>(payload, "host resources");
}

export async function getStorageSummary(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<StorageSummaryResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/storage/summary"),
    getInit(token, signal),
  );
  return expectRecord<StorageSummaryResponse>(payload, "storage summary");
}

export async function runStorageCleanup(
  baseUrl: string,
  token: string,
  request: StorageCleanupRequest,
): Promise<StorageCleanupReport> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/storage/cleanup"),
    postJsonInit(token, request),
  );
  return expectRecord<StorageCleanupReport>(payload, "storage cleanup report");
}

export interface ScanAgentSessionsOptions {
  provider?: ExternalAgentProvider;
  query?: string;
  limit?: number;
  signal?: AbortSignal;
}

export async function scanAgentSessions(
  baseUrl: string,
  token: string,
  options?: ScanAgentSessionsOptions,
): Promise<ScanAgentSessionsResponse> {
  const params = new URLSearchParams();
  if (options?.provider !== undefined) {
    params.set("provider", options.provider);
  }
  if (options?.query !== undefined && options.query.trim() !== "") {
    params.set("query", options.query.trim());
  }
  if (options?.limit !== undefined && options.limit > 0) {
    params.set("limit", String(options.limit));
  }
  const qs = params.toString();
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, qs ? `/api/agent-sessions/scan?${qs}` : "/api/agent-sessions/scan"),
    getInit(token, options?.signal),
  );
  const record = expectRecord<{ sessions?: unknown }>(payload, "agent sessions scan");
  return {
    sessions: expectArray<ExternalAgentSessionSummary>(
      record.sessions,
      "agent sessions scan list",
    ),
  };
}

export async function importAgentSessions(
  baseUrl: string,
  token: string,
  request: ImportAgentSessionsRequest,
): Promise<ImportAgentSessionsResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/agent-sessions/import"),
    postJsonInit(token, request),
  );
  const record = expectRecord<ImportAgentSessionsResponse>(
    payload,
    "agent sessions import",
  );
  return {
    imported: Array.isArray(record.imported) ? record.imported : [],
    skipped: Array.isArray(record.skipped) ? record.skipped : [],
  };
}

export async function updateServerSettings(
  baseUrl: string,
  token: string,
  settings: ServerSettings,
): Promise<ServerSettings> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/settings"),
    putJsonInit(token, settings),
  );
  return expectRecord<ServerSettings>(payload, "server settings update");
}

export async function fetchMcpServers(
  baseUrl: string,
  token: string,
): Promise<McpServerConfig[]> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/mcp-servers"),
    getInit(token),
  );
  return expectArray<McpServerConfig>(payload, "MCP servers");
}

export async function createMcpServer(
  baseUrl: string,
  token: string,
  body: McpServerCreateRequest,
): Promise<McpServerConfig> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/mcp-servers"),
    postJsonInit(token, body),
  );
  return expectRecord<McpServerConfig>(payload, "MCP server create");
}

export async function updateMcpServer(
  baseUrl: string,
  token: string,
  id: string,
  body: McpServerUpdateRequest,
): Promise<McpServerConfig> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/mcp-servers/${encodeURIComponent(id)}`),
    putJsonInit(token, body),
  );
  return expectRecord<McpServerConfig>(payload, "MCP server update");
}

export async function deleteMcpServer(
  baseUrl: string,
  token: string,
  id: string,
): Promise<{ ok: boolean }> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/mcp-servers/${encodeURIComponent(id)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "MCP server delete");
}

export async function fetchWorkerPresets(
  baseUrl: string,
  token: string,
): Promise<WorkerPreset[]> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/worker-presets"),
    getInit(token),
  );
  return expectArray<WorkerPreset>(payload, "Worker presets");
}

export async function createWorkerPreset(
  baseUrl: string,
  token: string,
  body: WorkerPresetInput,
): Promise<WorkerPreset> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/worker-presets"),
    postJsonInit(token, body),
  );
  return expectRecord<WorkerPreset>(payload, "Worker preset create");
}

export async function updateWorkerPreset(
  baseUrl: string,
  token: string,
  id: string,
  body: WorkerPresetInput,
): Promise<WorkerPreset> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/worker-presets/${encodeURIComponent(id)}`),
    putJsonInit(token, body),
  );
  return expectRecord<WorkerPreset>(payload, "Worker preset update");
}

export async function deleteWorkerPreset(
  baseUrl: string,
  token: string,
  id: string,
): Promise<{ ok: boolean }> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/worker-presets/${encodeURIComponent(id)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "Worker preset delete");
}

export async function probeMcpServer(
  baseUrl: string,
  token: string,
  id: string,
): Promise<McpServerProbeResult> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/mcp-servers/${encodeURIComponent(id)}/probe`),
    postJsonInit(token, {}),
  );
  return expectRecord<McpServerProbeResult>(payload, "MCP server probe");
}

export async function fetchScheduledTasks(
  baseUrl: string,
  token: string,
): Promise<ScheduledTaskRecord[]> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/scheduled-tasks"),
    getInit(token),
  );
  return expectArray<ScheduledTaskRecord>(payload, "scheduled tasks");
}

export async function createScheduledTask(
  baseUrl: string,
  token: string,
  body: ScheduledTaskCreateRequest,
): Promise<ScheduledTaskRecord> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/scheduled-tasks"),
    postJsonInit(token, body),
  );
  return expectRecord<ScheduledTaskRecord>(payload, "scheduled task create");
}

export async function updateScheduledTask(
  baseUrl: string,
  token: string,
  id: string,
  body: ScheduledTaskUpdateRequest,
): Promise<ScheduledTaskRecord> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/scheduled-tasks/${encodeURIComponent(id)}`),
    putJsonInit(token, body),
  );
  return expectRecord<ScheduledTaskRecord>(payload, "scheduled task update");
}

export async function deleteScheduledTask(
  baseUrl: string,
  token: string,
  id: string,
): Promise<{ ok: boolean }> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/scheduled-tasks/${encodeURIComponent(id)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "scheduled task delete");
}

export async function runScheduledTaskNow(
  baseUrl: string,
  token: string,
  id: string,
): Promise<RunScheduledTaskResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/scheduled-tasks/${encodeURIComponent(id)}/run`),
    postJsonInit(token, {}),
  );
  const response = expectRecord<RunScheduledTaskResponse>(payload, "scheduled task run");
  if (
    !isRecord(response.task) ||
    typeof response.threadId !== "string" ||
    typeof response.runId !== "string"
  ) {
    throw new Error("Invalid scheduled task run response.");
  }
  return response;
}

export async function fetchAuthorizedSessions(
  baseUrl: string,
  token: string,
  options?: { includeRevoked?: boolean },
): Promise<AuthorizedSessionInfo[]> {
  const path = options?.includeRevoked ? "/api/sessions?includeRevoked=true" : "/api/sessions";
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, path),
    getInit(token),
  );
  return expectArray<AuthorizedSessionInfo>(payload, "authorized sessions");
}

export async function purgeRevokedSessions(
  baseUrl: string,
  token: string,
): Promise<{ deletedCount: number }> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/sessions/revoked"),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  const response = expectRecord<{ deletedCount?: unknown }>(payload, "session purge");
  if (typeof response.deletedCount !== "number" || !Number.isFinite(response.deletedCount)) {
    throw new Error("Invalid session purge response.");
  }
  return { deletedCount: response.deletedCount };
}

export async function revokeAuthorizedSession(
  baseUrl: string,
  token: string,
  sessionId: SessionId,
): Promise<{ ok: boolean }> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}`),
    { method: "DELETE", headers: authGetHeaders(token) },
  );
  return expectOk(payload, "session revoke");
}

export async function createPairingInvite(
  baseUrl: string,
  token: string,
  body?: CreateInviteRequest,
): Promise<CreateInviteResponse> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, "/api/invites"),
    postJsonInit(token, body ?? {}),
  );
  return expectRecord<CreateInviteResponse>(payload, "pairing invite");
}

export async function refreshProviderDescriptor(
  baseUrl: string,
  token: string,
  instanceId: ProviderInstanceId,
): Promise<ProviderInstanceDescriptor> {
  const payload = await requestJson<unknown>(
    joinUrl(baseUrl, `/api/providers/${encodeURIComponent(instanceId)}/refresh`),
    postJsonInit(token, {}),
  );
  return expectRecord<ProviderInstanceDescriptor>(payload, "provider refresh");
}

export function isEndpointUnavailableError(error: unknown): boolean {
  if (error instanceof RpcHttpError) {
    return error.status === 404 || error.status === 405 || error.status === 501;
  }
  return false;
}

/** A rejected command (server returned `commandResult` with `status: "rejected"` or an `error` frame). */
export class CommandRejectedError extends Error {
  readonly rpcError: RpcError | null;
  readonly receipt: CommandReceipt | null;

  constructor(rpcError: RpcError | null, receipt: CommandReceipt | null = null) {
    super(rpcError?.message ?? receipt?.error ?? "Command rejected.");
    this.name = "CommandRejectedError";
    this.rpcError = rpcError;
    this.receipt = receipt;
  }
}

/** A transport-level WebSocket failure with close metadata. */
export class RpcWebSocketError extends Error {
  readonly code: number | null;
  readonly reason: string;
  readonly authFailure: boolean;

  constructor(
    message: string,
    options?: { code?: number | null; reason?: string; authFailure?: boolean },
  ) {
    super(message);
    this.name = "RpcWebSocketError";
    this.code = options?.code ?? null;
    this.reason = options?.reason ?? "";
    this.authFailure = options?.authFailure ?? false;
  }
}

export function isAuthTransportError(error: unknown): boolean {
  if (error instanceof RpcWebSocketError) {
    if (isTicketCloseError(error.code, error.reason)) return false;
    return (
      error.authFailure ||
      isAuthCloseCode(error.code) ||
      isAuthText(error.reason) ||
      isAuthText(error.message)
    );
  }
  if (isAuthHttpError(error)) return true;
  if (error instanceof Error && isAuthText(error.message)) return true;
  return false;
}

export function normalizeTransportError(error: unknown): RpcWebSocketError {
  if (error instanceof RpcWebSocketError) return error;
  const message = errorMessage(error);
  let code: number | null = null;
  if (isRecord(error) && typeof error.code === "number") {
    code = error.code;
  }
  const authFailure = isAuthCloseCode(code) || isAuthText(message);
  return new RpcWebSocketError(message, { code, reason: "", authFailure });
}

export interface RpcWebSocketHandlers {
  onShellMessage?: (message: ShellStreamMessage) => void;
  onVcsBranch?: (frame: Extract<WsServerFrame, { type: "vcsBranch" }>) => void;
  onVcsStatus?: (frame: Extract<WsServerFrame, { type: "vcsStatus" }>) => void;
  onGitActionProgress?: (frame: Extract<WsServerFrame, { type: "gitActionProgress" }>) => void;
  onPullRequestStatus?: (frame: Extract<WsServerFrame, { type: "pullRequestStatus" }>) => void;
  onCommandOutput?: (frame: Extract<WsServerFrame, { type: "commandOutput" }>) => void;
  onThreadMessage?: (threadId: ThreadId, message: ThreadStreamMessage) => void;
  onCommandResult?: (requestId: string, receipt: CommandReceipt) => void;
  onError?: (error: RpcError, requestId?: string) => void;
  onTerminalOutput?: (frame: Extract<WsServerFrame, { type: "terminalOutput" }>) => void;
  onTerminalExit?: (terminalId: TerminalId, exitCode: number | null) => void;
  onPeerThreadEvent?: (
    linkId: PeerLinkId,
    remoteThreadId: ThreadId,
    message: ThreadStreamMessage,
  ) => void;
  onPong?: (ts: number) => void;
  onOpen?: () => void;
  onClose?: (error: RpcWebSocketError | null) => void;
}

export interface RpcWebSocketConnectOptions {
  wsUrl: string;
  token: string;
  /** One-time ticket from `/api/ws-ticket`; when omitted the Authorization header is sent. */
  ticket?: string;
  /** Pinned server X25519 public key (unpadded base64url) to enable E2E WebSocket framing. */
  serverPublicKey?: string;
  handlers?: RpcWebSocketHandlers;
}

interface PendingE2eSend {
  payload: string;
  resolve(): void;
  reject(error: unknown): void;
}

interface ReadyWaiter {
  resolve(): void;
  reject(error: unknown): void;
  cleanup?: () => void;
}

function appendQuery(url: string, key: string, value: string): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * WebSocket client over NSH's `websocket.connect`, speaking the `WsClientFrame`
 * / `WsServerFrame` JSON protocol (optionally wrapped in PFS E2E frames).
 */
export class RpcWebSocket {
  private readonly connection: WebSocketConnection;
  private readonly handlers: RpcWebSocketHandlers;
  private readonly e2eSession: WsE2eClientSession | null;
  private readonly decoder = new TextDecoder();
  private readonly closedPromise: Promise<RpcWebSocketError | null>;
  private readonly pendingE2eSends: PendingE2eSend[] = [];
  private readonly readyWaiters: ReadyWaiter[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private resolveClosed!: (error: RpcWebSocketError | null) => void;
  private openFired = false;
  private closing = false;
  private closedFlag = false;
  private terminalError: RpcWebSocketError | null = null;
  private closePromise: Promise<void> | null = null;

  private constructor(
    connection: WebSocketConnection,
    handlers: RpcWebSocketHandlers,
    e2eSession: WsE2eClientSession | null = null,
  ) {
    this.connection = connection;
    this.handlers = handlers;
    this.e2eSession = e2eSession;
    if (e2eSession === null) {
      this.openFired = true;
    }
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    void this.readLoop();
  }

  static async connect(options: RpcWebSocketConnectOptions): Promise<RpcWebSocket> {
    const handlers = options.handlers ?? {};
    const serverPublicKey = options.serverPublicKey?.trim();
    if (serverPublicKey) {
      if (!isE2eCryptoAvailable()) {
        throw new E2eCryptoUnavailableError();
      }
      let connection: WebSocketConnection | null = null;
      let wsE2eSession: WsE2eClientSession | null = null;
      try {
        const { session, helloFrame } = await WsE2eClientSession.start(
          serverPublicKey,
          options.ticket ?? "",
        );
        wsE2eSession = session;
        const url = appendQuery(options.wsUrl, "e2e", "1");
        connection = await connect(url);
        await connection.write(JSON.stringify(helloFrame));
        return new RpcWebSocket(connection, handlers, session);
      } catch (error) {
        wsE2eSession?.dispose();
        if (connection !== null) {
          try {
            connection.dispose();
          } catch {
            // Already disposed.
          }
        }
        throw normalizeTransportError(error);
      }
    }
    let connection: WebSocketConnection;
    try {
      if (options.ticket !== undefined && options.ticket !== "") {
        const url = appendQuery(options.wsUrl, "ticket", options.ticket);
        connection = await connect(url);
      } else {
        connection = await connect(options.wsUrl, {
          headers: { Authorization: `Bearer ${options.token}` },
        });
      }
    } catch (error) {
      throw normalizeTransportError(error);
    }
    const socket = new RpcWebSocket(connection, handlers);
    try {
      socket.handlers.onOpen?.();
    } catch (callbackError) {
      console.error("WebSocket open handler failed:", callbackError);
    }
    return socket;
  }

  /** Resolves when the read loop ends (clean close yields null). */
  get closed(): Promise<RpcWebSocketError | null> {
    return this.closedPromise;
  }

  get isOpen(): boolean {
    return !this.closedFlag && !this.closing;
  }

  /** True once E2E handshake (if any) has completed and `onOpen` has fired. */
  get isReady(): boolean {
    return this.openFired;
  }

  /**
   * Resolves once the transport is ready to carry application frames (for E2E
   * sockets, strictly after `e2eReady` completes). Rejects if the socket closes
   * first or `signal` aborts.
   */
  waitUntilReady(signal?: AbortSignal): Promise<void> {
    if (this.openFired) return Promise.resolve();
    if (this.closedFlag) {
      return Promise.reject(
        this.terminalError ?? new RpcWebSocketError("WebSocket closed before handshake completed."),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new RpcWebSocketError("WebSocket handshake timed out."));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = { resolve, reject };
      if (signal !== undefined) {
        const onAbort = () => {
          const idx = this.readyWaiters.indexOf(waiter);
          if (idx >= 0) this.readyWaiters.splice(idx, 1);
          reject(new RpcWebSocketError("WebSocket handshake timed out."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.readyWaiters.push(waiter);
    });
  }

  private fireOpen(): void {
    if (this.openFired || this.closedFlag) return;
    this.openFired = true;
    while (this.readyWaiters.length > 0) {
      const waiter = this.readyWaiters.shift()!;
      waiter.cleanup?.();
      waiter.resolve();
    }
    try {
      this.handlers.onOpen?.();
    } catch (callbackError) {
      console.error("WebSocket open handler failed:", callbackError);
    }
  }

  private enqueueEncryptedWrite(payload: string): Promise<void> {
    const session = this.e2eSession;
    if (session === null) {
      return this.connection.write(payload);
    }
    const run = this.writeChain.then(async () => {
      if (!this.isOpen) {
        throw new RpcWebSocketError("WebSocket is closed.");
      }
      const frame = await session.encryptFrame(payload);
      await this.connection.write(JSON.stringify(frame));
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async send(frame: WsClientFrame): Promise<void> {
    if (!this.isOpen) {
      throw new RpcWebSocketError("WebSocket is closed.");
    }
    const payload = JSON.stringify(frame);
    if (this.e2eSession !== null && !this.e2eSession.isReady) {
      return new Promise<void>((resolve, reject) => {
        this.pendingE2eSends.push({ payload, resolve, reject });
      });
    }
    await this.enqueueEncryptedWrite(payload);
  }

  async subscribeShell(afterSeq?: number): Promise<void> {
    const frame: WsClientFrame =
      afterSeq !== undefined && afterSeq > 0
        ? { type: "subscribeShell", afterSeq }
        : { type: "subscribeShell" };
    await this.send(frame);
  }

  async unsubscribeShell(): Promise<void> {
    await this.send({ type: "unsubscribeShell" });
  }

  async subscribeThread(threadId: ThreadId, afterSeq?: number): Promise<void> {
    const frame: WsClientFrame =
      afterSeq !== undefined && afterSeq > 0
        ? { type: "subscribeThread", threadId, afterSeq }
        : { type: "subscribeThread", threadId };
    await this.send(frame);
  }

  async subscribeVcsBranch(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "subscribeVcsBranch", threadId, subscriptionId });
  }
  async subscribeVcsStatus(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "subscribeVcsStatus", threadId, subscriptionId });
  }
  async subscribePullRequest(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "subscribePullRequest", threadId, subscriptionId });
  }

  async unsubscribeVcsBranch(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "unsubscribeVcsBranch", threadId, subscriptionId });
  }
  async unsubscribeVcsStatus(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "unsubscribeVcsStatus", threadId, subscriptionId });
  }
  async unsubscribePullRequest(threadId: ThreadId, subscriptionId: string): Promise<void> {
    await this.send({ type: "unsubscribePullRequest", threadId, subscriptionId });
  }

  async subscribeCommandOutput(threadId: ThreadId, itemId: string, afterSeq?: number): Promise<void> {
    await this.send({ type: "subscribeCommandOutput", threadId, itemId, afterSeq });
  }

  async unsubscribeCommandOutput(threadId: ThreadId, itemId: string): Promise<void> {
    await this.send({ type: "unsubscribeCommandOutput", threadId, itemId });
  }

  async unsubscribeThread(threadId: ThreadId): Promise<void> {
    await this.send({ type: "unsubscribeThread", threadId });
  }

  async dispatchCommand(
    requestId: string,
    command: OrchestrationCommand,
  ): Promise<void> {
    await this.send({ type: "dispatchCommand", requestId, command });
  }

  async terminalAttach(threadId: ThreadId, terminalId: TerminalId, cursor: TerminalReplayOptions = {}): Promise<void> {
    await this.send({ type: "terminalAttach", threadId, terminalId, ...cursor });
  }

  async terminalObserve(threadId: ThreadId, terminalId: TerminalId, cursor: TerminalReplayOptions = {}): Promise<void> {
    await this.send({ type: "terminalObserve", threadId, terminalId, ...cursor });
  }

  async terminalInput(terminalId: TerminalId, sessionGeneration: string, data: string): Promise<void> {
    await this.send({ type: "terminalInput", terminalId, sessionGeneration, data });
  }

  async terminalResize(terminalId: TerminalId, sessionGeneration: string, cols: number, rows: number): Promise<void> {
    await this.send({ type: "terminalResize", terminalId, sessionGeneration, cols, rows });
  }

  async terminalDetach(terminalId: TerminalId): Promise<void> {
    await this.send({ type: "terminalDetach", terminalId });
  }

  async subscribePeerThread(
    linkId: PeerLinkId,
    remoteThreadId: ThreadId,
    afterSeq?: number,
  ): Promise<void> {
    const frame: WsClientFrame =
      afterSeq !== undefined && afterSeq > 0
        ? { type: "subscribePeerThread", linkId, remoteThreadId, afterSeq }
        : { type: "subscribePeerThread", linkId, remoteThreadId };
    await this.send(frame);
  }

  async unsubscribePeerThread(linkId: PeerLinkId, remoteThreadId: ThreadId): Promise<void> {
    await this.send({ type: "unsubscribePeerThread", linkId, remoteThreadId });
  }

  async ping(ts: number): Promise<void> {
    await this.send({ type: "ping", ts });
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = (async () => {
      if (this.closedFlag) return;
      this.closing = true;
      try {
        await this.connection.close(1000, "client closed");
      } catch {
        // The peer may already be gone; disposal below still releases the socket.
      }
      this.finish(null);
    })();
    return this.closePromise;
  }

  private async readLoop(): Promise<void> {
    let terminalError: RpcWebSocketError | null = null;
    try {
      while (!this.closedFlag) {
        const raw = await this.connection.read();
        if (raw === null) {
          if (!this.closing && !this.closedFlag) {
            const code = this.connection.closeCode;
            const reason = this.connection.closeReason ?? "";
            if (code !== null && code !== 1000 && code !== 1005) {
              const message =
                reason !== "" ? `WebSocket closed (${code}): ${reason}` : `WebSocket closed (${code}).`;
              const ticketError = isTicketCloseError(code, reason);
              terminalError = new RpcWebSocketError(message, {
                code,
                reason,
                authFailure: !ticketError && (isAuthCloseCode(code) || isAuthText(reason)),
              });
            }
          }
          break;
        }
        const text = typeof raw === "string" ? raw : this.decoder.decode(raw);
        await this.handleText(text);
      }
    } catch (error) {
      if (!this.closing && !this.closedFlag) {
        terminalError = normalizeTransportError(error);
        if (this.e2eSession !== null) {
          void this.connection.close(1008, terminalError.message).catch(() => undefined);
        }
      }
    } finally {
      this.finish(terminalError);
    }
  }

  private async handleText(text: string): Promise<void> {
    const session = this.e2eSession;
    if (session !== null) {
      let outer: unknown;
      try {
        outer = JSON.parse(text) as unknown;
      } catch {
        throw new RpcWebSocketError("Invalid JSON frame on E2E WebSocket.");
      }
      if (!isRecord(outer) || typeof outer.type !== "string") {
        throw new RpcWebSocketError("Malformed frame on E2E WebSocket.");
      }
      if (!session.isReady) {
        if (outer.type !== "e2eReady" || typeof outer.serverEphemeralPubKey !== "string") {
          throw new RpcWebSocketError(
            `Expected e2eReady frame on E2E WebSocket, received "${outer.type}".`,
          );
        }
        try {
          await session.completeHandshake(outer.serverEphemeralPubKey);
        } catch (error) {
          throw new RpcWebSocketError(`E2E WebSocket handshake failed: ${errorMessage(error)}`);
        }
        while (this.pendingE2eSends.length > 0) {
          const entry = this.pendingE2eSends.shift()!;
          this.enqueueEncryptedWrite(entry.payload).then(entry.resolve, entry.reject);
        }
        this.fireOpen();
        return;
      }
      if (outer.type !== "e2e") {
        throw new RpcWebSocketError(
          `Received unencrypted "${outer.type}" frame on E2E WebSocket.`,
        );
      }
      let decrypted: string;
      try {
        decrypted = await session.decryptFrame(outer as unknown as E2eWsDataFrame);
      } catch (error) {
        throw new RpcWebSocketError(`E2E WebSocket decryption failed: ${errorMessage(error)}`);
      }
      let inner: unknown;
      try {
        inner = JSON.parse(decrypted) as unknown;
      } catch {
        throw new RpcWebSocketError("Invalid JSON payload inside E2E WebSocket frame.");
      }
      if (!isRecord(inner) || typeof inner.type !== "string") {
        throw new RpcWebSocketError("Malformed payload inside E2E WebSocket frame.");
      }
      this.safeDispatchServerFrame(inner as unknown as WsServerFrame);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return;
    this.safeDispatchServerFrame(parsed as unknown as WsServerFrame);
  }

  private safeDispatchServerFrame(frame: WsServerFrame): void {
    try {
      batch(() => {
        this.dispatchServerFrame(frame);
      });
    } catch (error) {
      console.error(`WebSocket frame handler failed for "${frame.type}":`, error);
    }
  }

  private dispatchServerFrame(frame: WsServerFrame): void {
    switch (frame.type) {
      case "shellEvent":
        this.handlers.onShellMessage?.(frame.message);
        break;
      case "vcsBranch":
        this.handlers.onVcsBranch?.(frame);
        break;
      case "vcsStatus":
        this.handlers.onVcsStatus?.(frame);
        break;
      case "gitActionProgress":
        this.handlers.onGitActionProgress?.(frame);
        break;
      case "pullRequestStatus":
        this.handlers.onPullRequestStatus?.(frame);
        break;
      case "commandOutput":
        this.handlers.onCommandOutput?.(frame);
        break;
      case "threadEvent":
        this.handlers.onThreadMessage?.(frame.threadId, frame.message);
        break;
      case "commandResult":
        this.handlers.onCommandResult?.(frame.requestId, frame.receipt);
        break;
      case "error":
        this.handlers.onError?.(frame.error, frame.requestId);
        break;
      case "terminalOutput":
        this.handlers.onTerminalOutput?.(frame);
        break;
      case "terminalExit":
        this.handlers.onTerminalExit?.(frame.terminalId, frame.exitCode);
        break;
      case "peerThreadEvent":
        this.handlers.onPeerThreadEvent?.(frame.linkId, frame.remoteThreadId, frame.message);
        break;
      case "pong":
        this.handlers.onPong?.(frame.ts);
        break;
      default:
        break;
    }
  }

  private finish(error: RpcWebSocketError | null): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.closing = true;
    this.terminalError = error;
    const rejectError = error ?? new RpcWebSocketError("WebSocket is closed.");
    while (this.readyWaiters.length > 0) {
      const waiter = this.readyWaiters.shift()!;
      waiter.cleanup?.();
      waiter.reject(rejectError);
    }
    while (this.pendingE2eSends.length > 0) {
      this.pendingE2eSends.shift()!.reject(rejectError);
    }
    this.e2eSession?.dispose();
    try {
      this.connection.dispose();
    } catch {
      // Already disposed.
    }
    try {
      this.handlers.onClose?.(error);
    } catch (callbackError) {
      console.error("WebSocket close handler failed:", callbackError);
    }
    this.resolveClosed(error);
  }
}

