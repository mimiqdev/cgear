import { Storage, computed, signal, type Accessor, type Signal } from "nsh";
import { isAvailable } from "nsh/desktop";
import processModule, {
  run as processRun,
  spawn as processSpawn,
  type ExitResult,
} from "process";

import type { AdvertisedEndpointsResponse, EnvironmentId } from "../contracts";
import { uiStorage, type CachedNshStorage } from "../ui/nshPersistence";
import {
  DEFAULT_LOCAL_BACKEND_CONFIG,
  LOCAL_BACKEND_CONFIG_KEY,
  bindHost,
  connectHost,
  localServeArgs,
  parseBindIp,
  readLocalBackendConfig,
  type LocalBackendConfig,
} from "./localBackendConfig";
import { canonicalizeOrigin, formatHost } from "./rpcClient";
import type { PairAndConnectInput } from "./registry";
import type { SavedEnvironment } from "./storage";

export { DEFAULT_LOCAL_BACKEND_HOST, DEFAULT_LOCAL_BACKEND_PORT } from "./localBackendConfig";
export const DEFAULT_TRUSTED_CGEAR_PATHS = [
  "asset:/bin/cgear",
  "/opt/homebrew/bin/cgear",
  "/usr/local/bin/cgear",
  "/usr/bin/cgear",
] as const;
export const KEEP_RUNNING_ON_QUIT_STORAGE_KEY = "cgear.localBackend.keepRunningOnQuit";
export const DEFAULT_MAX_LOG_LINES = 500;
export const DEFAULT_MAX_LOG_LINE_LENGTH = 2_048;
export const DEFAULT_READINESS_INTERVAL_MS = 200;
export const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_INVITE_TIMEOUT_MS = 10_000;
export const DEFAULT_INITIAL_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 10_000;
export const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
export const DEFAULT_HEALTHY_UPTIME_RESET_MS = 30_000;
const STOP_EXIT_GRACE_MS = 1_000;
const MAX_ERROR_MESSAGE_LENGTH = 512;
const LOCAL_DEVICE_LABEL = "c-gear Desktop";

export type LocalBackendStatus =
  | "unsupported"
  | "stopped"
  | "starting"
  | "running"
  | "restarting"
  | "error";

export type LocalBackendLogStream = "stdout" | "stderr" | "system";

export interface LocalBackendLogEntry {
  readonly seq: number;
  readonly timestamp: string;
  readonly stream: LocalBackendLogStream;
  readonly text: string;
}

export interface LocalBackendSnapshot {
  readonly status: LocalBackendStatus;
  readonly host: string;
  readonly port: number;
  readonly pid: number | null;
  readonly adopted: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly restartAttempt: number;
  readonly lastError: string | null;
  readonly logs: readonly LocalBackendLogEntry[];
  readonly keepRunningOnQuit: boolean;
}

export interface ChildProcessLike {
  readonly pid: number;
  on(event: "stdout" | "stderr", handler: (text: string) => void): ChildProcessLike;
  on(event: "exit", handler: (result: ExitResult) => void): ChildProcessLike;
  kill(): void;
  dispose(): void;
}

export interface LocalBackendStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface LocalBackendProcessRunResult {
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LocalBackendDeps {
  desktopAvailable: boolean;
  platform: string;
  spawn: (
    command: string,
    args: string[],
    options?: { lines?: boolean | null },
  ) => ChildProcessLike;
  run: (
    command: string,
    args: string[],
    options?: { timeoutMs?: number | null },
  ) => Promise<LocalBackendProcessRunResult>;
  fetch: typeof globalThis.fetch;
  storage: LocalBackendStorage;
  configStorage: Pick<CachedNshStorage, "readPersistedItem" | "setItem">;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  now: () => number;
}

export interface LocalBackendRegistry {
  init(): Promise<void>;
  environments(): readonly SavedEnvironment[];
  missingCredentialEnvironmentIds(): readonly EnvironmentId[];
  fetchAdvertisedEndpoints(environmentId: EnvironmentId): Promise<AdvertisedEndpointsResponse>;
  pairAndConnect(input: PairAndConnectInput): Promise<SavedEnvironment>;
}

export interface LocalBackendManagerOptions {
  binaryPath?: string;
  binaryPaths?: readonly string[];
  maxLogLines?: number;
  readinessIntervalMs?: number;
  readinessTimeoutMs?: number;
  probeTimeoutMs?: number;
  inviteTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  maxRestartAttempts?: number;
  healthyUptimeResetMs?: number;
  deps?: Partial<LocalBackendDeps>;
}

interface ProbedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly serverPublicKey: string;
}

interface InviteBootstrapPayload {
  readonly code: string;
  readonly environmentId: EnvironmentId;
  readonly serverPublicKey: string;
}

interface OwnedChild {
  readonly child: ChildProcessLike;
  readonly generation: number;
  intentionallyStopped: boolean;
  exited: boolean;
  exitWaiters: Array<() => void>;
  readyEvent: ProbedEnvironment | null;
  readyError: LocalBackendSecurityError | null;
  readyWaiters: Array<() => void>;
}

class LocalBackendSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalBackendSecurityError";
  }
}

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const AUTHORIZATION_PATTERN = /\bAuthorization\s*:\s*\S+(?:\s+\S+)?/gi;
const PAIRING_CODE_PATTERN = /\b[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}\b/g;
const JSON_SECRET_PATTERN =
  /("(?:accessToken|access_token|token|code|ticket|secret)"\s*:\s*)"[^"]*"/gi;
const QUERY_SECRET_PATTERN = /([?&](?:token|ticket|code|access_token)=)[^&\s]+/gi;

/** Redacts bearer tokens, authorization headers, pairing codes, and secret fields from log text. */
export function redactLocalBackendLog(line: string): string {
  return line
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(AUTHORIZATION_PATTERN, "Authorization: [REDACTED]")
    .replace(PAIRING_CODE_PATTERN, "[REDACTED_CODE]")
    .replace(JSON_SECRET_PATTERN, '$1"[REDACTED]"')
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]");
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFallbackBinaryError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ERR_ACCESS_DENIED") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:ENOENT|ERR_ACCESS_DENIED)\b/i.test(message);
}

function parseProbedEnvironment(value: unknown): ProbedEnvironment | null {
  if (!isPlainRecord(value)) return null;
  if (value.ok === false) return null;
  const environmentId = typeof value.environmentId === "string" ? value.environmentId.trim() : "";
  if (environmentId === "") return null;
  const looksLikeCgear =
    typeof value.protocolVersion === "number" ||
    typeof value.requiresPairing === "boolean" ||
    value.ok === true;
  if (!looksLikeCgear) return null;
  const serverPublicKey =
    typeof value.serverPublicKey === "string" ? value.serverPublicKey.trim() : "";
  if (serverPublicKey === "") {
    throw new LocalBackendSecurityError(
      "Local server probe rejected: missing required serverPublicKey.",
    );
  }
  return {
    environmentId,
    serverPublicKey,
  };
}

function parseReadyEvent(
  line: string,
  expectedHost: string,
  expectedPort: number,
): ProbedEnvironment | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.type !== "ready") return null;
  const host = typeof parsed.host === "string" ? parsed.host.trim() : "";
  if (host === "") {
    throw new LocalBackendSecurityError(
      "Local server ready event rejected: missing required host.",
    );
  }
  if (parseBindIp(host) !== expectedHost) {
    throw new LocalBackendSecurityError(
      `Local server ready event host mismatch (expected ${expectedHost}, got ${host}).`,
    );
  }
  if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port)) {
    throw new LocalBackendSecurityError(
      "Local server ready event rejected: missing required port.",
    );
  }
  if (parsed.port !== expectedPort) {
    throw new LocalBackendSecurityError(
      `Local server ready event port mismatch (expected ${expectedPort}, got ${parsed.port}).`,
    );
  }
  const environmentId =
    typeof parsed.environmentId === "string" ? parsed.environmentId.trim() : "";
  if (environmentId === "") {
    throw new LocalBackendSecurityError(
      "Local server ready event rejected: missing required environmentId.",
    );
  }
  const serverPublicKey =
    typeof parsed.serverPublicKey === "string" ? parsed.serverPublicKey.trim() : "";
  if (serverPublicKey === "") {
    throw new LocalBackendSecurityError(
      "Local server ready event rejected: missing required serverPublicKey.",
    );
  }
  return {
    environmentId,
    serverPublicKey,
  };
}

function wakeReadyWaiters(owned: OwnedChild): void {
  const waiters = owned.readyWaiters;
  owned.readyWaiters = [];
  for (const resolve of waiters) resolve();
}

function parseInviteBootstrap(stdout: string): InviteBootstrapPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new LocalBackendSecurityError(
      "Local pairing bootstrap failed: invalid JSON from cgear invite --json.",
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new LocalBackendSecurityError(
      "Local pairing bootstrap failed: unexpected payload from cgear invite --json.",
    );
  }
  const code = typeof parsed.code === "string" ? parsed.code.trim() : "";
  const environmentId =
    typeof parsed.environmentId === "string" ? parsed.environmentId.trim() : "";
  const serverPublicKey =
    typeof parsed.serverPublicKey === "string" ? parsed.serverPublicKey.trim() : "";
  if (environmentId === "") {
    throw new LocalBackendSecurityError(
      "Local pairing bootstrap failed: missing environmentId from cgear invite --json.",
    );
  }
  if (serverPublicKey === "") {
    throw new LocalBackendSecurityError(
      "Local pairing bootstrap failed: missing serverPublicKey pin from cgear invite --json.",
    );
  }
  if (code === "") {
    throw new LocalBackendSecurityError(
      "Local pairing bootstrap failed: missing pairing code from cgear invite --json.",
    );
  }
  return { code, environmentId, serverPublicKey };
}

function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return truncateText(
    redactLocalBackendLog(raw.trim() || "Unknown local server error"),
    MAX_ERROR_MESSAGE_LENGTH,
  );
}

function formatExitSummary(result: ExitResult): string {
  const parts: string[] = [];
  if (typeof result.code === "number") parts.push(`code=${result.code}`);
  if (typeof result.signal === "string" && result.signal !== "") {
    parts.push(`signal=${result.signal}`);
  }
  if (typeof result.error === "string" && result.error !== "") {
    parts.push(truncateText(redactLocalBackendLog(result.error), MAX_ERROR_MESSAGE_LENGTH));
  }
  return parts.length > 0 ? parts.join(", ") : "unknown exit";
}

function readDefaultPlatform(): string {
  try {
    const value: unknown = processModule?.platform;
    return typeof value === "string" ? value : "unknown";
  } catch {
    return "unknown";
  }
}

function buildDefaultDeps(overrides?: Partial<LocalBackendDeps>): LocalBackendDeps {
  return {
    desktopAvailable: overrides?.desktopAvailable ?? isAvailable,
    platform: overrides?.platform ?? readDefaultPlatform(),
    spawn: overrides?.spawn ?? ((cmd, args, opts) => processSpawn(cmd, args, opts)),
    run: overrides?.run ?? ((cmd, args, opts) => processRun(cmd, args, opts)),
    fetch: overrides?.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    storage: overrides?.storage ?? Storage,
    configStorage: overrides?.configStorage ?? uiStorage,
    setTimeout: overrides?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout: overrides?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle)),
    now: overrides?.now ?? (() => Date.now()),
  };
}

function isValidBinaryPath(entry: string): boolean {
  if (entry.includes("\0")) return false;
  if (entry.startsWith("/")) return true;
  if (entry.startsWith("asset:/")) {
    const assetPath = entry.slice("asset:/".length);
    return assetPath !== "" && !assetPath.includes("..");
  }
  return false;
}

function validateBinaryPaths(paths: readonly string[]): readonly string[] {
  const cleaned = paths.map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (cleaned.length === 0) {
    throw new Error("Local backend binaryPaths must contain at least one absolute or asset:/ path.");
  }
  for (const entry of cleaned) {
    if (!isValidBinaryPath(entry)) {
      throw new Error(`Local backend binary path must be an absolute path or asset:/ path: ${entry}`);
    }
  }
  return cleaned;
}

/**
 * Manages the desktop app's local `cgear serve` daemon with:
 * - pinned absolute trusted binary resolution shared by `serve` and `invite`
 * - probing & adoption of an already-running local instance with mandatory `serverPublicKey`
 * - strict E2E `serverPublicKey` pinning via `cgear invite --json`
 * - serialized generation-guarded lifecycle transitions & single-timer backoff recovery
 * - secret-redacted bounded log ring buffer
 * - safe no-op behavior on non-desktop (Web) hosts
 */
export class LocalBackendManager {
  readonly launchConfig = signal(DEFAULT_LOCAL_BACKEND_CONFIG);
  readonly isSupported: boolean;

  readonly status: Signal<LocalBackendStatus>;
  readonly pid: Signal<number | null> = signal<number | null>(null);
  readonly adopted: Signal<boolean> = signal<boolean>(false);
  readonly environmentId: Signal<EnvironmentId | null> = signal<EnvironmentId | null>(null);
  readonly restartAttempt: Signal<number> = signal<number>(0);
  readonly lastError: Signal<string | null> = signal<string | null>(null);
  readonly logs: Signal<readonly LocalBackendLogEntry[]> = signal<readonly LocalBackendLogEntry[]>(
    [],
  );
  readonly keepRunningOnQuit: Signal<boolean> = signal<boolean>(false);
  readonly snapshot: Accessor<LocalBackendSnapshot>;

  private readonly registry: LocalBackendRegistry;
  private readonly deps: LocalBackendDeps;
  private readonly binaryPaths: readonly string[];
  private readonly maxLogLines: number;
  private readonly readinessIntervalMs: number;
  private readonly readinessTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly inviteTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRestartAttempts: number;
  private readonly healthyUptimeResetMs: number;

  private activeGeneration = 0;
  private logSeq = 0;
  private desiredRunning = false;
  private resolvedBinaryPath: string | null = null;
  private activeChild: OwnedChild | null = null;
  private healthySinceMs: number | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cycleConfig = signal(DEFAULT_LOCAL_BACKEND_CONFIG);
  private configLoaded = false;
  private preferencesLoaded = false;
  private preferenceMutationGen = 0;

  constructor(registry: LocalBackendRegistry, options?: LocalBackendManagerOptions) {
    this.registry = registry;
    this.deps = buildDefaultDeps(options?.deps);
    this.isSupported = this.deps.desktopAvailable;
    const configuredPaths =
      options?.binaryPaths ??
      (options?.binaryPath !== undefined ? [options.binaryPath] : DEFAULT_TRUSTED_CGEAR_PATHS);
    this.binaryPaths = validateBinaryPaths(configuredPaths);
    this.maxLogLines = options?.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
    this.readinessIntervalMs = options?.readinessIntervalMs ?? DEFAULT_READINESS_INTERVAL_MS;
    this.readinessTimeoutMs = options?.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.inviteTimeoutMs = options?.inviteTimeoutMs ?? DEFAULT_INVITE_TIMEOUT_MS;
    this.initialBackoffMs = options?.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxRestartAttempts = options?.maxRestartAttempts ?? DEFAULT_MAX_RESTART_ATTEMPTS;
    this.healthyUptimeResetMs = options?.healthyUptimeResetMs ?? DEFAULT_HEALTHY_UPTIME_RESET_MS;

    this.status = signal<LocalBackendStatus>(this.isSupported ? "stopped" : "unsupported");
    this.snapshot = computed<LocalBackendSnapshot>(() => ({
      status: this.status(),
      host: this.host,
      port: this.port,
      pid: this.pid(),
      adopted: this.adopted(),
      environmentId: this.environmentId(),
      restartAttempt: this.restartAttempt(),
      lastError: this.lastError(),
      logs: this.logs(),
      keepRunningOnQuit: this.keepRunningOnQuit(),
    }));
  }

  /** The current process keeps its launch settings until the next start cycle. */
  runningConfig(): LocalBackendConfig | null {
    return this.status() === "running" && !this.adopted() ? this.cycleConfig() : null;
  }

  private currentConfig(): LocalBackendConfig {
    return this.status() === "stopped" || this.status() === "error"
      ? this.launchConfig()
      : this.cycleConfig();
  }

  get host(): string {
    return bindHost(this.currentConfig());
  }

  get port(): number {
    return this.currentConfig().port;
  }

  private probeUrl(path: string): string {
    return `http://${formatHost(connectHost(this.host))}:${this.port}${path}`;
  }

  private candidateBinaryPaths(): readonly string[] {
    return this.resolvedBinaryPath !== null ? [this.resolvedBinaryPath] : this.binaryPaths;
  }

  private spawnTrustedServe(args: string[]): ChildProcessLike {
    const candidates = this.candidateBinaryPaths();
    let lastFallbackError: unknown = null;
    for (const candidate of candidates) {
      try {
        const child = this.deps.spawn(candidate, args, { lines: true });
        this.resolvedBinaryPath = candidate;
        return child;
      } catch (error) {
        if (isFallbackBinaryError(error) && this.resolvedBinaryPath === null) {
          lastFallbackError = error;
          continue;
        }
        throw error;
      }
    }
    throw (
      lastFallbackError ??
      new Error(`No trusted cgear binary found in: ${candidates.join(", ")}`)
    );
  }

  private async runTrustedInvite(
    gen: number,
    args: string[],
  ): Promise<LocalBackendProcessRunResult | null> {
    const candidates = this.candidateBinaryPaths();
    let lastFallbackError: unknown = null;
    for (const candidate of candidates) {
      if (gen !== this.activeGeneration || !this.desiredRunning) {
        return null;
      }
      try {
        const result = await this.deps.run(candidate, args, { timeoutMs: this.inviteTimeoutMs });
        if (gen !== this.activeGeneration || !this.desiredRunning) {
          return null;
        }
        this.resolvedBinaryPath = candidate;
        return result;
      } catch (error) {
        if (gen !== this.activeGeneration || !this.desiredRunning) {
          return null;
        }
        if (isFallbackBinaryError(error) && this.resolvedBinaryPath === null) {
          lastFallbackError = error;
          continue;
        }
        throw error;
      }
    }
    throw (
      lastFallbackError ??
      new Error(`No trusted cgear binary found in: ${candidates.join(", ")}`)
    );
  }

  private appendLog(stream: LocalBackendLogStream, rawText: string): void {
    const text = truncateText(redactLocalBackendLog(rawText), DEFAULT_MAX_LOG_LINE_LENGTH);
    const entry: LocalBackendLogEntry = {
      seq: ++this.logSeq,
      timestamp: new Date(this.deps.now()).toISOString(),
      stream,
      text,
    };
    const prev = this.logs();
    if (this.maxLogLines <= 0) {
      this.logs.set([]);
      return;
    }
    const next = prev.length >= this.maxLogLines
      ? [...prev.slice(prev.length - this.maxLogLines + 1), entry]
      : [...prev, entry];
    this.logs.set(next);
  }

  private clearHealthyTimer(): void {
    if (this.healthyTimer !== null) {
      this.deps.clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.backoffTimer !== null) {
      this.deps.clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHealthyTimer();
    this.clearRetryTimer();
  }

  private async loadLaunchConfig(gen: number): Promise<void> {
    if (this.configLoaded) return;
    const raw = await this.deps.configStorage.readPersistedItem(LOCAL_BACKEND_CONFIG_KEY);
    if (gen !== this.activeGeneration) return;
    const config = readLocalBackendConfig(raw);
    if (config) this.launchConfig.set(config);
    this.configLoaded = true;
  }

  private async loadPreferences(gen: number): Promise<void> {
    try {
      await Promise.all([this.loadLaunchConfig(gen), this.loadQuitPreference()]);
    } catch (error) {
      if (gen !== this.activeGeneration) return;
      const message = `Could not read local server settings. Press Start to retry. ${describeError(error)}`;
      this.appendLog("stderr", message);
      this.handleFailure(gen, message, true);
    }
  }

  async saveLaunchConfig(config: LocalBackendConfig): Promise<void> {
    if (!this.isSupported) return;
    const storage = this.deps.configStorage;
    const value = JSON.stringify(config);
    storage.setItem(LOCAL_BACKEND_CONFIG_KEY, value);
    // Confirm persistence before stopping a working server.
    if (await storage.readPersistedItem(LOCAL_BACKEND_CONFIG_KEY) !== value) {
      throw new Error("Could not save local server settings.");
    }
    this.launchConfig.set(config);
    if (this.desiredRunning && !this.adopted()) await this.restart();
  }

  fetchAdvertisedEndpoints(environmentId: EnvironmentId): Promise<AdvertisedEndpointsResponse> {
    return this.registry.fetchAdvertisedEndpoints(environmentId);
  }

  private async loadQuitPreference(): Promise<void> {
    if (!this.isSupported || this.preferencesLoaded) return;
    const prefGen = this.preferenceMutationGen;
    try {
      const raw = await this.deps.storage.getItem(KEEP_RUNNING_ON_QUIT_STORAGE_KEY);
      if (prefGen !== this.preferenceMutationGen) return;
      this.preferencesLoaded = true;
      if (raw === "true") this.keepRunningOnQuit.set(true);
      else if (raw === "false") this.keepRunningOnQuit.set(false);
    } catch {
      if (prefGen === this.preferenceMutationGen) {
        this.preferencesLoaded = true;
      }
      // Fall back to default false if storage cannot be read.
    }
  }

  async setKeepRunningOnQuit(enabled: boolean): Promise<void> {
    if (!this.isSupported) return;
    const previous = this.keepRunningOnQuit();
    const hadLoaded = this.preferencesLoaded;
    this.preferenceMutationGen += 1;
    this.preferencesLoaded = true;
    this.keepRunningOnQuit.set(enabled);
    try {
      await this.deps.storage.setItem(KEEP_RUNNING_ON_QUIT_STORAGE_KEY, enabled ? "true" : "false");
    } catch (error) {
      this.keepRunningOnQuit.set(previous);
      this.preferencesLoaded = hadLoaded;
      const message = `Failed to save local server quit preference: ${describeError(error)}`;
      this.lastError.set(message);
      this.appendLog("stderr", message);
      throw error;
    }
  }

  clearLogs(): void {
    if (!this.isSupported) return;
    this.logs.set([]);
  }

  async start(): Promise<void> {
    if (!this.isSupported) return;
    if (
      this.desiredRunning &&
      (this.status() === "running" ||
        this.status() === "starting" ||
        this.status() === "restarting")
    ) {
      return;
    }
    this.clearTimers();
    this.desiredRunning = true;
    this.lastError.set(null);
    this.restartAttempt.set(0);
    const gen = ++this.activeGeneration;
    this.status.set("starting");

    await this.loadPreferences(gen);
    if (gen !== this.activeGeneration || !this.desiredRunning) return;
    await this.runStartCycle(gen, "starting");
  }

  async stop(): Promise<void> {
    if (!this.isSupported) return;
    this.desiredRunning = false;
    const stopGen = ++this.activeGeneration;
    this.clearTimers();
    this.healthySinceMs = null;

    if (this.adopted() && this.activeChild === null) {
      this.appendLog("system", "Detached from external local server (left running).");
      this.adopted.set(false);
      this.pid.set(null);
      this.environmentId.set(null);
      this.lastError.set(null);
      this.restartAttempt.set(0);
      this.status.set("stopped");
      return;
    }

    await this.terminateManagedChild(this.activeChild, "Stopped local server.");
    if (stopGen !== this.activeGeneration) return;
    this.adopted.set(false);
    this.pid.set(null);
    this.lastError.set(null);
    this.restartAttempt.set(0);
    this.status.set("stopped");
  }

  async restart(): Promise<void> {
    if (!this.isSupported) return;
    this.desiredRunning = true;
    const gen = ++this.activeGeneration;
    this.clearTimers();
    this.healthySinceMs = null;
    this.restartAttempt.set(0);
    this.lastError.set(null);
    this.status.set("restarting");

    await this.loadPreferences(gen);
    if (gen !== this.activeGeneration || !this.desiredRunning) return;

    if (this.adopted() && this.activeChild === null) {
      this.appendLog("system", "Detached from external local server; probing again.");
      this.adopted.set(false);
      this.environmentId.set(null);
    } else if (this.activeChild !== null) {
      await this.terminateManagedChild(this.activeChild, "Restarting managed local server.");
    }

    if (gen !== this.activeGeneration || !this.desiredRunning) return;
    await this.runStartCycle(gen, "restarting");
  }

  /** Called from `Application.on("quit")`. Stops only a managed child when `keepRunningOnQuit` is false. */
  async handleAppQuit(): Promise<void> {
    if (!this.isSupported) return;
    this.desiredRunning = false;
    this.activeGeneration += 1;
    this.clearTimers();
    this.healthySinceMs = null;

    const owned = this.activeChild;
    if (owned === null || this.adopted()) {
      return;
    }

    if (this.keepRunningOnQuit()) {
      this.activeChild = null;
      this.pid.set(null);
      this.status.set("stopped");
      this.appendLog("system", "Detached from managed local server on quit.");
      return;
    }

    owned.intentionallyStopped = true;
    this.activeChild = null;
    this.pid.set(null);
    this.status.set("stopped");

    // Issue kill synchronously so SIGTERM fires inside NSH's 200 ms quit window.
    try {
      owned.child.kill();
    } catch (error) {
      this.appendLog(
        "stderr",
        `Failed to stop managed local server (pid ${owned.child.pid}) on quit: ${describeError(error)}`,
      );
    }
    try {
      owned.child.dispose();
    } catch {
      // Best-effort cleanup.
    }
  }

  private async runStartCycle(
    gen: number,
    initialStatus: "starting" | "restarting",
  ): Promise<void> {
    if (gen !== this.activeGeneration || !this.desiredRunning) return;
    const config = this.launchConfig();
    this.cycleConfig.set(config);
    this.status.set(initialStatus);

    let existing: ProbedEnvironment | null;
    try {
      existing = await this.probeEnvironment();
    } catch (error) {
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      const isSecurityFailure = error instanceof LocalBackendSecurityError;
      const message = describeError(error);
      this.appendLog("system", message);
      this.handleFailure(gen, message, isSecurityFailure);
      return;
    }
    if (gen !== this.activeGeneration || !this.desiredRunning) return;

    if (existing !== null) {
      this.adopted.set(true);
      this.pid.set(null);
      this.environmentId.set(existing.environmentId);
      this.appendLog(
        "system",
        `Adopted existing local server at ${formatHost(this.host)}:${this.port} (${existing.environmentId}).`,
      );
      await this.finishReady(gen, existing, null);
      return;
    }

    const args = localServeArgs(config);
    let child: ChildProcessLike;
    try {
      child = this.spawnTrustedServe(args);
    } catch (error) {
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      const message = `Failed to spawn cgear serve: ${describeError(error)}`;
      this.appendLog("stderr", message);
      this.handleFailure(gen, message, false);
      return;
    }

    const owned: OwnedChild = {
      child,
      generation: gen,
      intentionallyStopped: false,
      exited: false,
      exitWaiters: [],
      readyEvent: null,
      readyError: null,
      readyWaiters: [],
    };
    this.activeChild = owned;
    this.adopted.set(false);
    this.pid.set(child.pid);
    this.appendLog(
      "system",
      `Started managed local server (pid ${child.pid}) on ${formatHost(this.host)}:${this.port}.`,
    );

    child.on("stdout", (line) => {
      if (owned.generation === this.activeGeneration || this.activeChild === owned) {
        this.appendLog("stdout", line);
        if (owned.readyEvent === null && owned.readyError === null) {
          try {
            const ready = parseReadyEvent(line, bindHost(config), config.port);
            if (ready !== null) {
              owned.readyEvent = ready;
              wakeReadyWaiters(owned);
            }
          } catch (error) {
            if (error instanceof LocalBackendSecurityError) {
              owned.readyError = error;
              wakeReadyWaiters(owned);
            }
          }
        }
      }
    });
    child.on("stderr", (line) => {
      if (owned.generation === this.activeGeneration || this.activeChild === owned) {
        this.appendLog("stderr", line);
      }
    });
    child.on("exit", (result) => {
      this.onChildExit(owned, result);
    });

    let probed: ProbedEnvironment | null;
    try {
      probed = await this.waitForReadiness(gen, owned);
    } catch (error) {
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      const isSecurityFailure = error instanceof LocalBackendSecurityError;
      const message = describeError(error);
      this.appendLog("system", message);
      await this.terminateManagedChild(
        owned,
        "Stopped local server after invalid environment probe.",
      );
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      this.handleFailure(gen, message, isSecurityFailure);
      return;
    }
    if (gen !== this.activeGeneration || !this.desiredRunning || this.activeChild !== owned) {
      return;
    }

    if (probed === null) {
      if (owned.exited) {
        return;
      }
      const message = `Timed out after ${this.readinessTimeoutMs}ms waiting for ${formatHost(this.host)}:${this.port}.`;
      this.appendLog("system", message);
      await this.terminateManagedChild(
        owned,
        "Stopped unresponsive local server after readiness timeout.",
      );
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      this.handleFailure(gen, message, false);
      return;
    }

    await this.finishReady(gen, probed, owned);
  }

  private async finishReady(
    gen: number,
    probed: ProbedEnvironment,
    ownedChild: OwnedChild | null,
  ): Promise<void> {
    try {
      const envId = await this.ensureLocalPaired(gen, probed);
      if (envId === null || gen !== this.activeGeneration || !this.desiredRunning) return;
      if (ownedChild !== null && this.activeChild !== ownedChild) return;
      this.environmentId.set(envId);
      this.lastError.set(null);
      this.status.set("running");
      this.healthySinceMs = this.deps.now();
      this.scheduleHealthyReset(gen);
    } catch (error) {
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      if (ownedChild !== null && this.activeChild !== ownedChild) return;
      const isSecurityFailure = error instanceof LocalBackendSecurityError;
      const message = describeError(error);
      this.appendLog("system", message);
      if (ownedChild !== null && this.activeChild === ownedChild) {
        await this.terminateManagedChild(
          ownedChild,
          "Stopped local server after pairing failure.",
        );
      }
      if (gen !== this.activeGeneration || !this.desiredRunning) return;
      this.handleFailure(gen, message, isSecurityFailure);
    }
  }

  private scheduleHealthyReset(gen: number): void {
    this.clearHealthyTimer();
    this.healthyTimer = this.deps.setTimeout(() => {
      this.healthyTimer = null;
      if (gen !== this.activeGeneration || this.status() !== "running") return;
      this.restartAttempt.set(0);
    }, this.healthyUptimeResetMs);
  }

  private onChildExit(owned: OwnedChild, result: ExitResult): void {
    owned.exited = true;
    const waiters = owned.exitWaiters;
    owned.exitWaiters = [];
    for (const resolve of waiters) resolve();
    wakeReadyWaiters(owned);

    try {
      owned.child.dispose();
    } catch {
      // Best-effort cleanup.
    }

    if (this.activeChild === owned) {
      this.activeChild = null;
      this.pid.set(null);
    }

    if (owned.intentionallyStopped || owned.generation !== this.activeGeneration) {
      return;
    }

    this.clearHealthyTimer();
    const summary = formatExitSummary(result);
    this.appendLog("system", `Managed local server exited (${summary}).`);

    if (!this.desiredRunning) {
      this.healthySinceMs = null;
      this.status.set("stopped");
      return;
    }

    if (
      this.healthySinceMs !== null &&
      this.deps.now() - this.healthySinceMs >= this.healthyUptimeResetMs
    ) {
      this.restartAttempt.set(0);
    }
    this.healthySinceMs = null;

    this.handleFailure(
      owned.generation,
      `Local server exited unexpectedly (${summary}).`,
      false,
    );
  }

  private handleFailure(gen: number, message: string, fatal: boolean): void {
    if (gen !== this.activeGeneration) return;

    this.lastError.set(message);
    if (fatal) {
      this.desiredRunning = false;
      this.clearTimers();
      this.status.set("error");
      return;
    }

    const nextAttempt = this.restartAttempt() + 1;
    this.restartAttempt.set(nextAttempt);
    if (nextAttempt > this.maxRestartAttempts) {
      this.desiredRunning = false;
      this.clearTimers();
      this.status.set("error");
      this.appendLog(
        "system",
        `Stopped retrying local server after ${this.maxRestartAttempts} consecutive failures.`,
      );
      return;
    }

    const delayMs = Math.min(
      this.initialBackoffMs * 2 ** (nextAttempt - 1),
      this.maxBackoffMs,
    );
    this.status.set("restarting");
    this.appendLog(
      "system",
      `Scheduling local server restart attempt ${nextAttempt}/${this.maxRestartAttempts} in ${delayMs}ms.`,
    );

    this.clearRetryTimer();
    const retryGen = gen;
    this.backoffTimer = this.deps.setTimeout(() => {
      this.backoffTimer = null;
      if (retryGen !== this.activeGeneration || !this.desiredRunning) return;
      const nextGen = ++this.activeGeneration;
      void this.runStartCycle(nextGen, "restarting");
    }, delayMs);
  }

  private async ensureLocalPaired(
    gen: number,
    probed: ProbedEnvironment,
  ): Promise<EnvironmentId | null> {
    await this.registry.init();
    if (gen !== this.activeGeneration || !this.desiredRunning) return null;

    const host = connectHost(this.host);
    const missingIds = new Set(this.registry.missingCredentialEnvironmentIds());
    const saved = this.registry.environments().find(
      (env) =>
        env.environmentId === probed.environmentId &&
        env.routes.some(route => route.url === canonicalizeOrigin(this.probeUrl(""))),
    );

    if (saved !== undefined && !missingIds.has(saved.environmentId)) {
      const savedPin = saved.serverPublicKey?.trim() ?? "";
      if (savedPin !== "") {
        if (probed.serverPublicKey !== savedPin) {
          throw new LocalBackendSecurityError(
            "Local server public key mismatch against saved pin; refusing to connect.",
          );
        }
        return saved.environmentId;
      }
    }

    const inviteResult = await this.runTrustedInvite(gen, [
      "invite",
      "--json",
      "--ttl-secs",
      "60",
      "--label",
      LOCAL_DEVICE_LABEL,
    ]);
    if (inviteResult === null || gen !== this.activeGeneration || !this.desiredRunning) {
      return null;
    }

    if (inviteResult.code !== 0) {
      throw new LocalBackendSecurityError(
        `Local pairing bootstrap failed (cgear invite exit code ${inviteResult.code ?? "null"}).`,
      );
    }

    const bootstrap = parseInviteBootstrap(inviteResult.stdout);
    if (probed.environmentId !== bootstrap.environmentId) {
      throw new LocalBackendSecurityError(
        `Local server identity mismatch (expected ${bootstrap.environmentId}, got ${probed.environmentId}).`,
      );
    }
    if (probed.serverPublicKey !== bootstrap.serverPublicKey) {
      throw new LocalBackendSecurityError(
        "Local server public key does not match authoritative local identity; refusing to pair.",
      );
    }

    const paired = await this.registry.pairAndConnect({
      host,
      port: this.port,
      useTls: false,
      code: bootstrap.code,
      deviceLabel: LOCAL_DEVICE_LABEL,
      deviceOs: this.deps.platform,
      deviceType: "desktop",
      serverPublicKey: bootstrap.serverPublicKey,
      expectedEnvironmentId: bootstrap.environmentId,
    });
    if (gen !== this.activeGeneration || !this.desiredRunning) return null;

    this.appendLog(
      "system",
      `Paired desktop with local server (${paired.environmentId}) using pinned E2E key.`,
    );
    return paired.environmentId;
  }

  private async probeEnvironment(
    timeoutMs = this.probeTimeoutMs,
    externalSignal?: AbortSignal,
  ): Promise<ProbedEnvironment | null> {
    if (timeoutMs <= 0 || externalSignal?.aborted) return null;
    const deadline = this.deps.now() + timeoutMs;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const onExternalAbort = controller !== null && externalSignal !== undefined
      ? () => controller.abort()
      : null;
    if (onExternalAbort !== null && externalSignal !== undefined) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = controller !== null
      ? this.deps.setTimeout(() => controller.abort(), timeoutMs)
      : null;
    const abortSignal = controller?.signal ?? externalSignal;
    let cleanupAbortListener: () => void = () => {};
    const abortedPromise = abortSignal !== undefined
      ? new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(new Error("probe aborted"));
          if (abortSignal.aborted) {
            onAbort();
            return;
          }
          abortSignal.addEventListener("abort", onAbort, { once: true });
          cleanupAbortListener = () => abortSignal.removeEventListener("abort", onAbort);
        })
      : null;
    abortedPromise?.catch(() => {});
    const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (abortedPromise === null) return promise;
      promise.catch(() => {});
      return Promise.race([promise, abortedPromise]);
    };
    const fetchInit: RequestInit = {
      method: "GET",
      ...(controller !== null ? { signal: controller.signal } : {}),
    };

    try {
      let response = await raceAbort(this.deps.fetch(this.probeUrl("/healthz"), fetchInit));
      if (response.status === 404) {
        try {
          void response.body?.cancel?.().catch(() => {});
        } catch {
          // Best-effort cancellation of unused 404 body.
        }
        if (controller?.signal.aborted || externalSignal?.aborted || this.deps.now() >= deadline) {
          return null;
        }
        response = await raceAbort(this.deps.fetch(this.probeUrl("/api/environment"), fetchInit));
      }
      if (!response.ok) return null;
      const body = (await raceAbort(response.json())) as unknown;
      return parseProbedEnvironment(body);
    } catch (error) {
      if (error instanceof LocalBackendSecurityError) {
        throw error;
      }
      return null;
    } finally {
      if (timer !== null) this.deps.clearTimeout(timer);
      if (onExternalAbort !== null && externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      cleanupAbortListener();
    }
  }

  private async waitForReadiness(
    gen: number,
    owned: OwnedChild,
  ): Promise<ProbedEnvironment | null> {
    const deadline = this.deps.now() + this.readinessTimeoutMs;
    while (
      gen === this.activeGeneration &&
      this.desiredRunning &&
      this.activeChild === owned &&
      !owned.exited
    ) {
      if (owned.readyError !== null) throw owned.readyError;
      if (owned.readyEvent !== null) return owned.readyEvent;

      const remainingMs = deadline - this.deps.now();
      if (remainingMs <= 0) return null;

      const probeBudgetMs = Math.min(this.probeTimeoutMs, remainingMs);
      const probed = await this.probeOrReady(owned, probeBudgetMs);
      if (
        gen !== this.activeGeneration ||
        !this.desiredRunning ||
        this.activeChild !== owned ||
        owned.exited
      ) {
        return null;
      }
      if (owned.readyError !== null) throw owned.readyError;
      if (owned.readyEvent !== null) return owned.readyEvent;
      if (probed !== null) return probed;

      const afterProbeRemaining = deadline - this.deps.now();
      if (afterProbeRemaining <= 0) return null;
      await this.waitForReadyOrDelay(owned, Math.min(this.readinessIntervalMs, afterProbeRemaining));
    }
    return null;
  }

  private async probeOrReady(
    owned: OwnedChild,
    probeBudgetMs: number,
  ): Promise<ProbedEnvironment | null> {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let settled = false;
    let waiter!: () => void;
    const readyPromise = new Promise<null>((resolve) => {
      waiter = () => {
        if (settled) return;
        controller?.abort();
        resolve(null);
      };
    });
    owned.readyWaiters.push(waiter);
    const probePromise = this.probeEnvironment(probeBudgetMs, controller?.signal).catch((error) => {
      if (owned.readyEvent !== null || owned.readyError !== null || owned.exited) {
        return null;
      }
      throw error;
    });
    try {
      return await Promise.race([probePromise, readyPromise]);
    } finally {
      settled = true;
      const idx = owned.readyWaiters.indexOf(waiter);
      if (idx !== -1) owned.readyWaiters.splice(idx, 1);
    }
  }

  private waitForReadyOrDelay(owned: OwnedChild, ms: number): Promise<void> {
    if (owned.readyEvent !== null || owned.readyError !== null || owned.exited || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.deps.clearTimeout(timer);
        const idx = owned.readyWaiters.indexOf(finish);
        if (idx !== -1) owned.readyWaiters.splice(idx, 1);
        resolve();
      };
      const timer = this.deps.setTimeout(finish, ms);
      owned.readyWaiters.push(finish);
    });
  }

  private async terminateManagedChild(owned: OwnedChild | null, reason: string): Promise<void> {
    if (owned === null) return;
    owned.intentionallyStopped = true;
    this.appendLog("system", reason);

    if (owned.exited) {
      if (this.activeChild === owned) {
        this.activeChild = null;
        this.pid.set(null);
      }
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.deps.clearTimeout(graceTimer);
        resolve();
      };
      const graceTimer = this.deps.setTimeout(finish, STOP_EXIT_GRACE_MS);
      owned.exitWaiters.push(finish);
    });

    try {
      owned.child.kill();
    } catch (error) {
      this.appendLog(
        "stderr",
        `Failed to stop managed local server (pid ${owned.child.pid}): ${describeError(error)}`,
      );
    }
    await exitPromise;
    if (this.activeChild === owned) {
      this.activeChild = null;
      this.pid.set(null);
    }
    try {
      owned.child.dispose();
    } catch {
      // Already disposed by exit handler.
    }
  }
}

export function createLocalBackendManager(
  registry: LocalBackendRegistry,
  options?: LocalBackendManagerOptions,
): LocalBackendManager {
  return new LocalBackendManager(registry, options);
}
