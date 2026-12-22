import { connect, type WebSocketConnection } from "websocket";

import type {
  CommandReceipt,
  EnvironmentDescriptor,
  OrchestrationCommand,
  PairingExchangeRequest,
  PairingExchangeResponse,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  RpcError,
  ShellStreamMessage,
  ThreadId,
  ThreadStreamMessage,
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
}

export interface WsTicketResponse {
  ticket: string;
  expiresAt?: string;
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
  "sessionrevoked",
  "invalid_token",
  "token_expired",
  "access_denied",
  "permission_denied",
  "auth_error",
]);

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

function withTimeout(init: RequestInit): RequestInit {
  if (init.signal !== undefined && init.signal !== null) return init;
  return { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) };
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, withTimeout(init));
  const text = await response.text();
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
  if (!isRecord(payload) || typeof payload.environmentId !== "string") {
    throw new Error("Invalid environment descriptor response.");
  }
  return payload as unknown as EnvironmentDescriptor;
}

export async function exchangePairingCode(
  baseUrl: string,
  request: PairingExchangeRequest,
): Promise<PairingExchangeResponse> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/pairing/exchange"), {
    method: "POST",
    headers: authJsonHeaders(""),
    body: JSON.stringify(request),
  });
  if (
    !isRecord(payload) ||
    typeof payload.accessToken !== "string" ||
    typeof payload.sessionId !== "string" ||
    !isRecord(payload.environment)
  ) {
    throw new Error("Invalid pairing exchange response.");
  }
  return payload as unknown as PairingExchangeResponse;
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
): Promise<WsTicketResponse> {
  const payload = await requestJson<unknown>(joinUrl(baseUrl, "/api/ws-ticket"), {
    method: "POST",
    headers: authJsonHeaders(token),
    body: JSON.stringify({}),
  });
  if (typeof payload === "string" && payload !== "") {
    return { ticket: payload };
  }
  if (isRecord(payload) && typeof payload.ticket === "string" && payload.ticket !== "") {
    const response: WsTicketResponse = { ticket: payload.ticket };
    if (typeof payload.expiresAt === "string") response.expiresAt = payload.expiresAt;
    return response;
  }
  throw new Error("Invalid WebSocket ticket response.");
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
  onThreadMessage?: (threadId: ThreadId, message: ThreadStreamMessage) => void;
  onCommandResult?: (requestId: string, receipt: CommandReceipt) => void;
  onError?: (error: RpcError, requestId?: string) => void;
  onPong?: (ts: number) => void;
  onClose?: (error: RpcWebSocketError | null) => void;
}

export interface RpcWebSocketConnectOptions {
  wsUrl: string;
  token: string;
  /** One-time ticket from `/api/ws-ticket`; when omitted the Authorization header is sent. */
  ticket?: string;
  handlers?: RpcWebSocketHandlers;
}

function appendQuery(url: string, key: string, value: string): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * WebSocket client over NSH's `websocket.connect`, speaking the `WsClientFrame`
 * / `WsServerFrame` JSON protocol.
 */
export class RpcWebSocket {
  private readonly connection: WebSocketConnection;
  private readonly handlers: RpcWebSocketHandlers;
  private readonly decoder = new TextDecoder();
  private readonly closedPromise: Promise<RpcWebSocketError | null>;
  private resolveClosed!: (error: RpcWebSocketError | null) => void;
  private closing = false;
  private closedFlag = false;
  private closePromise: Promise<void> | null = null;

  private constructor(connection: WebSocketConnection, handlers: RpcWebSocketHandlers) {
    this.connection = connection;
    this.handlers = handlers;
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    void this.readLoop();
  }

  static async connect(options: RpcWebSocketConnectOptions): Promise<RpcWebSocket> {
    const handlers = options.handlers ?? {};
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
    return new RpcWebSocket(connection, handlers);
  }

  /** Resolves when the read loop ends (clean close yields null). */
  get closed(): Promise<RpcWebSocketError | null> {
    return this.closedPromise;
  }

  get isOpen(): boolean {
    return !this.closedFlag && !this.closing;
  }

  async send(frame: WsClientFrame): Promise<void> {
    if (!this.isOpen) {
      throw new RpcWebSocketError("WebSocket is closed.");
    }
    await this.connection.write(JSON.stringify(frame));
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

  async unsubscribeThread(threadId: ThreadId): Promise<void> {
    await this.send({ type: "unsubscribeThread", threadId });
  }

  async dispatchCommand(
    requestId: string,
    command: OrchestrationCommand,
  ): Promise<void> {
    await this.send({ type: "dispatchCommand", requestId, command });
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
              terminalError = new RpcWebSocketError(message, {
                code,
                reason,
                authFailure: isAuthCloseCode(code) || isAuthText(reason),
              });
            }
          }
          break;
        }
        const text = typeof raw === "string" ? raw : this.decoder.decode(raw);
        this.handleText(text);
      }
    } catch (error) {
      if (!this.closing && !this.closedFlag) {
        terminalError = normalizeTransportError(error);
      }
    } finally {
      this.finish(terminalError);
    }
  }

  private handleText(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return;
    const frame = parsed as unknown as WsServerFrame;
    switch (frame.type) {
      case "shellEvent":
        this.handlers.onShellMessage?.(frame.message);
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

