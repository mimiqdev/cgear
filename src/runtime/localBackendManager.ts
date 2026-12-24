import { Storage, computed, signal, type Accessor, type Signal } from "nsh";
import { isAvailable } from "nsh/desktop";
import processModule, {
  run as processRun,
  spawn as processSpawn,
  type ExitResult,
} from "process";

import type { EnvironmentId } from "../contracts";
import type { PairAndConnectInput } from "./registry";
import type { SavedEnvironment } from "./storage";

export const DEFAULT_LOCAL_BACKEND_HOST = "127.0.0.1";
export const DEFAULT_LOCAL_BACKEND_PORT = 7319;
export const KEEP_RUNNING_ON_QUIT_STORAGE_KEY = "cgear.localBackend.keepRunningOnQuit";
export const DEFAULT_MAX_LOG_LINES = 500;
export const DEFAULT_READINESS_INTERVAL_MS = 200;
export const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_INVITE_TIMEOUT_MS = 10_000;
export const DEFAULT_INITIAL_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 10_000;
export const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
export const DEFAULT_HEALTHY_UPTIME_RESET_MS = 30_000;
const STOP_EXIT_GRACE_MS = 1_000;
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
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  now: () => number;
}

export interface LocalBackendRegistry {
  init(): Promise<void>;
  environments(): readonly SavedEnvironment[];
  missingCredentialEnvironmentIds(): readonly EnvironmentId[];
  pairAndConnect(input: PairAndConnectInput): Promise<SavedEnvironment>;
}

export interface LocalBackendManagerOptions {
  port?: number;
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
  readonly serverPublicKey: string | null;
}

interface InviteBootstrapPayload {
  readonly code: string;
  readonly environmentId: EnvironmentId;
  readonly serverPublicKey: string;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProbedEnvironment(value: unknown): ProbedEnvironment | null {
  if (!isPlainRecord(value)) return null;
  const environmentId = typeof value.environmentId === "string" ? value.environmentId.trim() : "";
  if (environmentId === "") return null;
  const looksLikeCgear =
    typeof value.protocolVersion === "number" || typeof value.requiresPairing === "boolean";
  if (!looksLikeCgear) return null;
  const rawPubKey =
    typeof value.serverPublicKey === "string" ? value.serverPublicKey.trim() : "";
  return {
    environmentId,
    serverPublicKey: rawPubKey !== "" ? rawPubKey : null,
  };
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
  return redactLocalBackendLog(raw.trim() || "Unknown local server error");
}

function formatExitSummary(result: ExitResult): string {
  const parts: string[] = [];
  if (typeof result.code === "number") parts.push(`code=${result.code}`);
  if (typeof result.signal === "string" && result.signal !== "") {
    parts.push(`signal=${result.signal}`);
  }
  if (typeof result.error === "string" && result.error !== "") {
    parts.push(redactLocalBackendLog(result.error));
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
    setTimeout: overrides?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout: overrides?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle)),
    now: overrides?.now ?? (() => Date.now()),
  };
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local backend port: ${port}`);
  }
  return port;
}

/**
 * Manages the desktop app's local loopback `cgear serve` daemon with:
 * - probing & adoption of an already-running local instance
 * - strict E2E `serverPublicKey` pinning via `cgear invite --json`
 * - bounded exponential-backoff crash recovery
 * - secret-redacted bounded log ring buffer
 * - safe no-op behavior on non-desktop (Web) hosts
 */
export class LocalBackendManager {
  readonly host = DEFAULT_LOCAL_BACKEND_HOST;
  readonly port: number;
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
  private readonly maxLogLines: number;
  private readonly readinessIntervalMs: number;
  private readonly readinessTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly inviteTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRestartAttempts: number;
  private readonly healthyUptimeResetMs: number;

  private generation = 0;
  private logSeq = 0;
  private desiredRunning = false;
  private activeChild: ChildProcessLike | null = null;
  private activeChildExited = false;
  private activeChildExitWaiters: Array<() => void> = [];
  private healthySinceMs: number | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private preferencesLoaded = false;

  constructor(registry: LocalBackendRegistry, options?: LocalBackendManagerOptions) {
    this.registry = registry;
    this.port = validatePort(options?.port ?? DEFAULT_LOCAL_BACKEND_PORT);
    this.deps = buildDefaultDeps(options?.deps);
    this.isSupported = this.deps.desktopAvailable;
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

  private environmentUrl(): string {
    return `http://${this.host}:${this.port}/api/environment`;
  }

  private appendLog(stream: LocalBackendLogStream, rawText: string): void {
    const text = redactLocalBackendLog(rawText);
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

  private clearTimers(): void {
    if (this.healthyTimer !== null) {
      this.deps.clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    if (this.backoffTimer !== null) {
      this.deps.clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private async loadPreferences(): Promise<void> {
    if (!this.isSupported || this.preferencesLoaded) return;
    this.preferencesLoaded = true;
    try {
      const raw = await this.deps.storage.getItem(KEEP_RUNNING_ON_QUIT_STORAGE_KEY);
      if (raw === "true") this.keepRunningOnQuit.set(true);
      else if (raw === "false") this.keepRunningOnQuit.set(false);
    } catch {
      // Fall back to default false if storage cannot be read.
    }
  }

  async setKeepRunningOnQuit(enabled: boolean): Promise<void> {
    if (!this.isSupported) return;
    this.preferencesLoaded = true;
    this.keepRunningOnQuit.set(enabled);
    await this.deps.storage.setItem(KEEP_RUNNING_ON_QUIT_STORAGE_KEY, enabled ? "true" : "false");
  }

  clearLogs(): void {
    if (!this.isSupported) return;
    this.logs.set([]);
  }

  async start(): Promise<void> {
    if (!this.isSupported) return;
    await this.loadPreferences();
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
    const gen = ++this.generation;
    await this.runStartCycle(gen, "starting");
  }

  async stop(): Promise<void> {
    if (!this.isSupported) return;
    this.desiredRunning = false;
    this.generation += 1;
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

    await this.terminateManagedChild("Stopped local server.");
    this.adopted.set(false);
    this.pid.set(null);
    this.lastError.set(null);
    this.restartAttempt.set(0);
    this.status.set("stopped");
  }

  async restart(): Promise<void> {
    if (!this.isSupported) return;
    await this.loadPreferences();
    this.desiredRunning = true;
    this.generation += 1;
    const gen = this.generation;
    this.clearTimers();
    this.healthySinceMs = null;
    this.restartAttempt.set(0);
    this.lastError.set(null);
    this.status.set("restarting");

    if (this.adopted() && this.activeChild === null) {
      this.appendLog("system", "Detached from external local server; probing again.");
      this.adopted.set(false);
      this.environmentId.set(null);
    } else if (this.activeChild !== null) {
      await this.terminateManagedChild("Restarting managed local server.");
    }

    if (gen !== this.generation || !this.desiredRunning) return;
    await this.runStartCycle(gen, "restarting");
  }

  /** Called from `Application.on("quit")`. Stops only a managed child when `keepRunningOnQuit` is false. */
  async handleAppQuit(): Promise<void> {
    if (!this.isSupported) return;
    this.desiredRunning = false;
    this.generation += 1;
    this.clearTimers();
    this.healthySinceMs = null;

    const child = this.activeChild;
    if (child === null || this.adopted()) {
      return;
    }

    if (this.keepRunningOnQuit()) {
      this.activeChild = null;
      this.pid.set(null);
      this.status.set("stopped");
      this.appendLog("system", "Detached from managed local server on quit.");
      return;
    }

    // Issue kill synchronously before awaiting so SIGTERM fires inside NSH's 200 ms quit window.
    try {
      child.kill();
    } catch {
      // Child may have already exited.
    }
    this.activeChild = null;
    this.pid.set(null);
    this.status.set("stopped");
    try {
      child.dispose();
    } catch {
      // Best-effort cleanup.
    }
  }

  private async runStartCycle(
    gen: number,
    initialStatus: "starting" | "restarting",
  ): Promise<void> {
    this.status.set(initialStatus);

    const existing = await this.probeEnvironment();
    if (gen !== this.generation || !this.desiredRunning) return;

    if (existing !== null) {
      this.adopted.set(true);
      this.pid.set(null);
      this.environmentId.set(existing.environmentId);
      this.appendLog(
        "system",
        `Adopted existing local server at ${this.host}:${this.port} (${existing.environmentId}).`,
      );
      await this.finishReady(gen, existing);
      return;
    }

    const args = ["serve", "--host", this.host, "--port", String(this.port)];
    let child: ChildProcessLike;
    try {
      child = this.deps.spawn("cgear", args, { lines: true });
    } catch (error) {
      const message = `Failed to spawn cgear serve: ${describeError(error)}`;
      this.appendLog("stderr", message);
      this.handleFailure(gen, message, false);
      return;
    }

    this.activeChild = child;
    this.activeChildExited = false;
    this.adopted.set(false);
    this.pid.set(child.pid);
    this.appendLog(
      "system",
      `Started managed local server (pid ${child.pid}) on ${this.host}:${this.port}.`,
    );

    child.on("stdout", (line) => {
      if (gen === this.generation || this.activeChild === child) {
        this.appendLog("stdout", line);
      }
    });
    child.on("stderr", (line) => {
      if (gen === this.generation || this.activeChild === child) {
        this.appendLog("stderr", line);
      }
    });
    child.on("exit", (result) => {
      this.onChildExit(gen, child, result);
    });

    const probed = await this.waitForReadiness(gen, child);
    if (gen !== this.generation || !this.desiredRunning || this.activeChild !== child) {
      return;
    }

    if (probed === null) {
      if (this.activeChildExited) {
        return;
      }
      const message = `Timed out after ${this.readinessTimeoutMs}ms waiting for ${this.host}:${this.port}.`;
      this.appendLog("system", message);
      await this.terminateManagedChild("Stopped unresponsive local server after readiness timeout.");
      this.handleFailure(gen, message, false);
      return;
    }

    await this.finishReady(gen, probed);
  }

  private async finishReady(gen: number, probed: ProbedEnvironment): Promise<void> {
    try {
      const envId = await this.ensureLocalPaired(probed);
      if (gen !== this.generation || !this.desiredRunning) return;
      this.environmentId.set(envId);
      this.lastError.set(null);
      this.status.set("running");
      this.healthySinceMs = this.deps.now();
      this.scheduleHealthyReset(gen);
    } catch (error) {
      if (gen !== this.generation || !this.desiredRunning) return;
      const isSecurityFailure = error instanceof LocalBackendSecurityError;
      const message = describeError(error);
      this.appendLog("system", message);
      if (!this.adopted() && this.activeChild !== null) {
        await this.terminateManagedChild("Stopped local server after pairing failure.");
      }
      this.handleFailure(gen, message, isSecurityFailure);
    }
  }

  private scheduleHealthyReset(gen: number): void {
    if (this.healthyTimer !== null) {
      this.deps.clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    this.healthyTimer = this.deps.setTimeout(() => {
      this.healthyTimer = null;
      if (gen !== this.generation || this.status() !== "running") return;
      this.restartAttempt.set(0);
    }, this.healthyUptimeResetMs);
  }

  private onChildExit(gen: number, child: ChildProcessLike, result: ExitResult): void {
    if (this.activeChild === child) {
      this.activeChildExited = true;
      const waiters = this.activeChildExitWaiters;
      this.activeChildExitWaiters = [];
      for (const resolve of waiters) resolve();
    }

    try {
      child.dispose();
    } catch {
      // Best-effort cleanup.
    }

    if (gen !== this.generation) {
      return;
    }

    this.activeChild = null;
    this.pid.set(null);
    if (this.healthyTimer !== null) {
      this.deps.clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }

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

    this.handleFailure(gen, `Local server exited unexpectedly (${summary}).`, false);
  }

  private handleFailure(gen: number, message: string, fatal: boolean): void {
    if (gen !== this.generation) return;

    this.lastError.set(message);
    if (fatal) {
      this.desiredRunning = false;
      this.status.set("error");
      return;
    }

    const nextAttempt = this.restartAttempt() + 1;
    this.restartAttempt.set(nextAttempt);
    if (nextAttempt > this.maxRestartAttempts) {
      this.desiredRunning = false;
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

    const retryGen = gen;
    this.backoffTimer = this.deps.setTimeout(() => {
      this.backoffTimer = null;
      if (retryGen !== this.generation || !this.desiredRunning) return;
      void this.runStartCycle(retryGen, "restarting");
    }, delayMs);
  }

  private async ensureLocalPaired(probed: ProbedEnvironment): Promise<EnvironmentId> {
    await this.registry.init();

    const missingIds = new Set(this.registry.missingCredentialEnvironmentIds());
    const saved = this.registry.environments().find(
      (env) =>
        env.environmentId === probed.environmentId &&
        env.host.trim() === this.host &&
        env.port === this.port &&
        env.useTls === false,
    );

    if (saved !== undefined && !missingIds.has(saved.environmentId)) {
      const savedPin = saved.serverPublicKey?.trim() ?? "";
      if (savedPin !== "") {
        if (probed.serverPublicKey !== null && probed.serverPublicKey !== savedPin) {
          throw new LocalBackendSecurityError(
            "Local server public key mismatch against saved pin; refusing to connect.",
          );
        }
        return saved.environmentId;
      }
    }

    const inviteResult = await this.deps.run(
      "cgear",
      ["invite", "--json", "--ttl-secs", "60", "--label", LOCAL_DEVICE_LABEL],
      { timeoutMs: this.inviteTimeoutMs },
    );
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
    if (
      probed.serverPublicKey !== null &&
      probed.serverPublicKey !== bootstrap.serverPublicKey
    ) {
      throw new LocalBackendSecurityError(
        "Local server public key does not match authoritative local identity; refusing to pair.",
      );
    }

    const paired = await this.registry.pairAndConnect({
      host: this.host,
      port: this.port,
      useTls: false,
      code: bootstrap.code,
      deviceLabel: LOCAL_DEVICE_LABEL,
      deviceOs: this.deps.platform,
      deviceType: "desktop",
      serverPublicKey: bootstrap.serverPublicKey,
      expectedEnvironmentId: bootstrap.environmentId,
    });
    this.appendLog(
      "system",
      `Paired desktop with local server (${paired.environmentId}) using pinned E2E key.`,
    );
    return paired.environmentId;
  }

  private async probeEnvironment(): Promise<ProbedEnvironment | null> {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller !== null
      ? this.deps.setTimeout(() => controller.abort(), this.probeTimeoutMs)
      : null;
    try {
      const response = await this.deps.fetch(this.environmentUrl(), {
        method: "GET",
        ...(controller !== null ? { signal: controller.signal } : {}),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as unknown;
      return parseProbedEnvironment(body);
    } catch {
      return null;
    } finally {
      if (timer !== null) this.deps.clearTimeout(timer);
    }
  }

  private async waitForReadiness(
    gen: number,
    child: ChildProcessLike,
  ): Promise<ProbedEnvironment | null> {
    const deadline = this.deps.now() + this.readinessTimeoutMs;
    while (
      gen === this.generation &&
      this.desiredRunning &&
      this.activeChild === child &&
      !this.activeChildExited
    ) {
      const probed = await this.probeEnvironment();
      if (probed !== null) return probed;
      if (this.deps.now() >= deadline) return null;
      await this.delay(this.readinessIntervalMs);
    }
    return null;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.deps.setTimeout(resolve, ms);
    });
  }

  private async terminateManagedChild(reason: string): Promise<void> {
    const child = this.activeChild;
    if (child === null) return;
    this.appendLog("system", reason);

    if (this.activeChildExited) {
      this.activeChild = null;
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
      this.activeChildExitWaiters.push(finish);
    });

    try {
      child.kill();
    } catch {
      // Child may already be gone.
    }
    await exitPromise;
    this.activeChild = null;
    this.activeChildExitWaiters = [];
    try {
      child.dispose();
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
