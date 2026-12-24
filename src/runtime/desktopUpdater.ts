import { Storage, computed, signal, type Accessor } from "nsh";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";
import {
  checkForUpdate as nshCheckForUpdate,
  downloadUpdate as nshDownloadUpdate,
  installAndRestart as nshInstallAndRestart,
  installOnQuit as nshInstallOnQuit,
  shellInfo as nshShellInfo,
  type AppUpdate,
  type DownloadUpdateOptions,
  type ShellInfo,
  type UpdateCheckOptions,
  type UpdateProgress,
} from "nsh/updater";

export const DESKTOP_UPDATE_CHANNEL_STORAGE_KEY = "cgear.desktop.updateChannel";
export const DEFAULT_APP_VERSION = "0.1.0";
export const DEFAULT_STARTUP_DELAY_MS = 15_000;
export const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "error"
  | "unsupported";

export type DesktopUpdateChannel = "stable" | "nightly";

export type DesktopUpdateErrorContext = "check" | "download" | "install";

export interface DesktopUpdateState {
  readonly status: DesktopUpdateStatus;
  readonly currentVersion: string;
  readonly nshVersion: string | null;
  readonly channel: DesktopUpdateChannel;
  readonly availableVersion: string | null;
  readonly releaseNotes: string | null;
  readonly downloadUrl: string | null;
  readonly canInstall: boolean;
  readonly downloadPercent: number | null;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
  readonly checkedAt: string | null;
  readonly message: string | null;
  readonly errorContext: DesktopUpdateErrorContext | null;
  readonly dismissedVersion: string | null;
}

export interface DesktopUpdaterStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface DesktopUpdaterDeps {
  readonly isDesktop: boolean;
  readonly shellInfo: () => ShellInfo | null;
  readonly checkForUpdate: (options?: UpdateCheckOptions | null) => Promise<AppUpdate | null>;
  readonly downloadUpdate: (
    onProgress?: ((progress: UpdateProgress) => void) | null,
    options?: DownloadUpdateOptions | null,
  ) => Promise<void>;
  readonly installAndRestart: () => Promise<void>;
  readonly installOnQuit: () => Promise<void>;
  readonly storage: DesktopUpdaterStorage;
  readonly now: () => Date;
  readonly setTimeout: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimeout: (id: TimerHandle) => void;
  readonly setInterval: (fn: () => void, ms: number) => TimerHandle;
  readonly clearInterval: (id: TimerHandle) => void;
}

export interface CreateDesktopUpdaterOptions {
  readonly deps?: Partial<DesktopUpdaterDeps>;
  readonly startupDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly fallbackVersion?: string;
}

export interface DesktopUpdater {
  readonly state: Accessor<DesktopUpdateState>;
  readonly isSupported: Accessor<boolean>;
  readonly bannerVisible: Accessor<boolean>;
  readonly hydrate: () => Promise<void>;
  readonly start: () => () => void;
  readonly dispose: () => void;
  readonly setChannel: (channel: DesktopUpdateChannel) => Promise<void>;
  readonly checkForUpdates: (options?: { quiet?: boolean }) => Promise<DesktopUpdateState>;
  readonly downloadUpdate: () => Promise<DesktopUpdateState>;
  readonly cancelDownload: () => void;
  readonly installAndRestart: () => Promise<boolean>;
  readonly installOnQuit: () => Promise<boolean>;
  readonly dismissBanner: (version?: string) => void;
}

type ActiveAction = "check" | "download" | "install";

const DEFAULT_UNSUPPORTED_WEB_MESSAGE =
  "Desktop updates are only available in the c-gear desktop app.";
const DEFAULT_UNSUPPORTED_UNCONFIGURED_MESSAGE =
  "Automatic updates are unavailable in development or unconfigured builds.";

function safeReadShellInfo(): ShellInfo | null {
  try {
    return nshShellInfo();
  } catch {
    return null;
  }
}

export function createDefaultDesktopUpdaterDeps(): DesktopUpdaterDeps {
  return {
    isDesktop: isDesktopAvailable,
    shellInfo: safeReadShellInfo,
    checkForUpdate: (options) => nshCheckForUpdate(options),
    downloadUpdate: (onProgress, options) => nshDownloadUpdate(onProgress, options),
    installAndRestart: () => nshInstallAndRestart(),
    installOnQuit: () => nshInstallOnQuit(),
    storage: Storage,
    now: () => new Date(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };
}

export function parseDesktopUpdateChannel(raw: string | null | undefined): DesktopUpdateChannel {
  return raw === "nightly" ? "nightly" : "stable";
}

export function sanitizeUpdateErrorMessage(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message || error.name
        : error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "Update operation failed.";

  const firstLine = raw.split(/[\r\n]/, 1)[0] ?? "";
  const redacted = firstLine
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi, "[redacted header]")
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .trim()
    .slice(0, 512);

  return redacted.length > 0 ? redacted : "Update operation failed.";
}

function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

function computeDownloadPercent(received: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(received) || received <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((received / total) * 100)));
}

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createInitialDesktopUpdateState(init: {
  readonly currentVersion: string;
  readonly nshVersion: string | null;
  readonly channel?: DesktopUpdateChannel;
  readonly unsupportedReason?: string | null;
}): DesktopUpdateState {
  const unsupportedReason = normalizeNonEmpty(init.unsupportedReason);
  return {
    status: unsupportedReason !== null ? "unsupported" : "idle",
    currentVersion: init.currentVersion,
    nshVersion: init.nshVersion,
    channel: init.channel ?? "stable",
    availableVersion: null,
    releaseNotes: null,
    downloadUrl: null,
    canInstall: false,
    downloadPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    checkedAt: null,
    message: unsupportedReason,
    errorContext: null,
    dismissedVersion: null,
  };
}

export function reduceCheckStart(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  if (state.status === "ready") {
    return {
      ...state,
      checkedAt,
      message: null,
      errorContext: null,
    };
  }
  return {
    ...state,
    status: "checking",
    checkedAt,
    message: null,
    errorContext: null,
  };
}

export function reduceCheckUpToDate(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  if (state.status === "ready") {
    return {
      ...state,
      checkedAt,
      message: null,
      errorContext: null,
    };
  }
  return {
    ...state,
    status: "idle",
    availableVersion: null,
    releaseNotes: null,
    downloadUrl: null,
    canInstall: false,
    downloadPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    checkedAt,
    message: null,
    errorContext: null,
  };
}

export function reduceCheckAvailable(
  state: DesktopUpdateState,
  update: AppUpdate,
  checkedAt: string,
): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  const alreadyReady = state.status === "ready" && state.availableVersion === update.version;
  return {
    ...state,
    status: alreadyReady ? "ready" : "available",
    availableVersion: update.version,
    releaseNotes: normalizeNonEmpty(update.notes),
    downloadUrl: normalizeNonEmpty(update.url),
    canInstall: update.canInstall,
    downloadPercent: alreadyReady ? 100 : null,
    downloadedBytes: alreadyReady ? state.downloadedBytes : 0,
    totalBytes: alreadyReady ? state.totalBytes : null,
    checkedAt,
    message: null,
    errorContext: null,
  };
}

export function reduceCheckFailure(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
  quiet = false,
): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  if (state.status === "ready") {
    return {
      ...state,
      checkedAt,
      message: null,
      errorContext: null,
    };
  }
  if (state.status === "available") {
    return {
      ...state,
      checkedAt,
      ...(quiet ? {} : { message: sanitizeUpdateErrorMessage(message), errorContext: "check" }),
    };
  }
  if (quiet) {
    return {
      ...state,
      status: "idle",
      checkedAt,
    };
  }
  return {
    ...state,
    status: "error",
    checkedAt,
    downloadPercent: null,
    message: sanitizeUpdateErrorMessage(message),
    errorContext: "check",
  };
}

export function reduceDownloadStart(state: DesktopUpdateState): DesktopUpdateState {
  if (state.status === "unsupported" || state.availableVersion === null) return state;
  return {
    ...state,
    status: "downloading",
    downloadPercent: 0,
    downloadedBytes: 0,
    totalBytes: null,
    message: null,
    errorContext: null,
  };
}

export function reduceDownloadProgress(
  state: DesktopUpdateState,
  progress: UpdateProgress,
): DesktopUpdateState {
  if (state.status !== "downloading") return state;
  const downloadedBytes = Number.isFinite(progress.received) && progress.received > 0 ? progress.received : 0;
  const totalBytes =
    typeof progress.total === "number" && Number.isFinite(progress.total) && progress.total > 0
      ? progress.total
      : null;
  return {
    ...state,
    downloadedBytes,
    totalBytes,
    downloadPercent: computeDownloadPercent(downloadedBytes, totalBytes),
  };
}

export function reduceDownloadComplete(state: DesktopUpdateState): DesktopUpdateState {
  if (state.status === "unsupported" || state.availableVersion === null) return state;
  return {
    ...state,
    status: "ready",
    downloadPercent: 100,
    message: null,
    errorContext: null,
  };
}

export function reduceDownloadCancel(state: DesktopUpdateState): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  return {
    ...state,
    status: state.availableVersion !== null ? "available" : "idle",
    downloadPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    message: null,
    errorContext: null,
  };
}

export function reduceDownloadFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  return {
    ...state,
    status: state.availableVersion !== null ? "available" : "error",
    downloadPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    message: sanitizeUpdateErrorMessage(message),
    errorContext: "download",
  };
}

export function reduceInstallFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  if (state.status === "unsupported") return state;
  return {
    ...state,
    status: state.availableVersion !== null ? "ready" : "error",
    message: sanitizeUpdateErrorMessage(message),
    errorContext: "install",
  };
}

export function reduceInstallOnQuitScheduled(state: DesktopUpdateState): DesktopUpdateState {
  if (state.status !== "ready") return state;
  return {
    ...state,
    message: "Update will install when c-gear quits.",
    errorContext: null,
  };
}

export function reduceDismissBanner(
  state: DesktopUpdateState,
  version?: string,
): DesktopUpdateState {
  const target = normalizeNonEmpty(version ?? state.availableVersion);
  if (target === null) return state;
  return {
    ...state,
    dismissedVersion: target,
  };
}

export function reduceChannelChange(
  state: DesktopUpdateState,
  channel: DesktopUpdateChannel,
): DesktopUpdateState {
  if (state.channel === channel) return state;
  return {
    ...state,
    channel,
  };
}

export function isUpdateBannerVisible(state: DesktopUpdateState): boolean {
  if (state.status !== "available" && state.status !== "ready") return false;
  if (state.availableVersion === null) return false;
  return state.dismissedVersion !== state.availableVersion;
}

export function resolveUnsupportedReason(
  isDesktop: boolean,
  shell: ShellInfo | null,
): string | null {
  if (!isDesktop) return DEFAULT_UNSUPPORTED_WEB_MESSAGE;
  if (shell === null || normalizeNonEmpty(shell.version) === null) {
    return DEFAULT_UNSUPPORTED_UNCONFIGURED_MESSAGE;
  }
  return null;
}

export function createDesktopUpdater(options: CreateDesktopUpdaterOptions = {}): DesktopUpdater {
  const deps: DesktopUpdaterDeps = {
    ...createDefaultDesktopUpdaterDeps(),
    ...options.deps,
  };
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const fallbackVersion = options.fallbackVersion ?? DEFAULT_APP_VERSION;

  const initialShell = deps.shellInfo();
  const initialVersion = normalizeNonEmpty(initialShell?.version) ?? fallbackVersion;
  const initialNshVersion = normalizeNonEmpty(initialShell?.nshVersion);
  const unsupportedReason = resolveUnsupportedReason(deps.isDesktop, initialShell);

  const stateSignal = signal<DesktopUpdateState>(
    createInitialDesktopUpdateState({
      currentVersion: initialVersion,
      nshVersion: initialNshVersion,
      channel: "stable",
      unsupportedReason,
    }),
  );

  const isSupported = computed(() => stateSignal().status !== "unsupported");
  const bannerVisible = computed(() => isUpdateBannerVisible(stateSignal()));

  let activeAction: ActiveAction | null = null;
  let activeDownloadAbort: AbortController | null = null;
  let startupTimer: TimerHandle | null = null;
  let pollTimer: TimerHandle | null = null;
  let started = false;
  let disposed = false;

  const clearTimers = () => {
    if (startupTimer !== null) {
      deps.clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (pollTimer !== null) {
      deps.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const updateState = (fn: (current: DesktopUpdateState) => DesktopUpdateState): DesktopUpdateState => {
    const next = fn(stateSignal());
    stateSignal.set(next);
    return next;
  };

  const isoNow = (): string => deps.now().toISOString();

  const hydrate = async (): Promise<void> => {
    try {
      const raw = await deps.storage.getItem(DESKTOP_UPDATE_CHANNEL_STORAGE_KEY);
      if (disposed) return;
      const channel = parseDesktopUpdateChannel(raw);
      updateState((current) => reduceChannelChange(current, channel));
    } catch {
      // Ignore storage read failures and retain default stable channel.
    }
  };

  const setChannel = async (channel: DesktopUpdateChannel): Promise<void> => {
    if (activeAction !== null) return;
    const normalized = parseDesktopUpdateChannel(channel);
    updateState((current) => reduceChannelChange(current, normalized));
    try {
      await deps.storage.setItem(DESKTOP_UPDATE_CHANNEL_STORAGE_KEY, normalized);
    } catch {
      // Best-effort persistence; keep runtime selection.
    }
  };

  const checkForUpdates = async (
    checkOptions?: { quiet?: boolean },
  ): Promise<DesktopUpdateState> => {
    const quiet = checkOptions?.quiet === true;
    const current = stateSignal();

    if (current.status === "unsupported") {
      if (!quiet && current.message === null) {
        return updateState((state) => ({
          ...state,
          message: DEFAULT_UNSUPPORTED_UNCONFIGURED_MESSAGE,
        }));
      }
      return current;
    }

    if (activeAction !== null || disposed) {
      return current;
    }

    activeAction = "check";
    const priorStatus = current.status;
    const checkedAt = isoNow();
    if (!(quiet && (priorStatus === "available" || priorStatus === "ready"))) {
      updateState((state) => reduceCheckStart(state, checkedAt));
    }

    try {
      const result = await deps.checkForUpdate({ channel: stateSignal().channel });
      if (disposed) return stateSignal();
      const finishedAt = isoNow();
      if (result === null) {
        return updateState((state) => reduceCheckUpToDate(state, finishedAt));
      }
      return updateState((state) => reduceCheckAvailable(state, result, finishedAt));
    } catch (error) {
      if (disposed) return stateSignal();
      const finishedAt = isoNow();
      const msg = sanitizeUpdateErrorMessage(error);
      if (quiet) {
        return updateState((state) => {
          if (state.status === "checking") {
            return {
              ...state,
              status: priorStatus === "available" ? "available" : priorStatus === "ready" ? "ready" : "idle",
              checkedAt: finishedAt,
            };
          }
          return reduceCheckFailure(state, msg, finishedAt, true);
        });
      }
      return updateState((state) => reduceCheckFailure(state, msg, finishedAt, false));
    } finally {
      if (activeAction === "check") activeAction = null;
    }
  };

  const downloadUpdate = async (): Promise<DesktopUpdateState> => {
    const current = stateSignal();
    if (current.status === "unsupported") return current;
    if (current.availableVersion === null || !current.canInstall) return current;
    if (activeAction !== null || disposed) return current;

    activeAction = "download";
    const controller = new AbortController();
    activeDownloadAbort = controller;
    updateState(reduceDownloadStart);

    try {
      await deps.downloadUpdate(
        (progress) => {
          if (disposed || activeDownloadAbort !== controller || controller.signal.aborted) return;
          updateState((state) => reduceDownloadProgress(state, progress));
        },
        { signal: controller.signal },
      );
      if (disposed || controller.signal.aborted) {
        return updateState(reduceDownloadCancel);
      }
      return updateState(reduceDownloadComplete);
    } catch (error) {
      if (disposed || controller.signal.aborted || isAbortError(error)) {
        return updateState(reduceDownloadCancel);
      }
      return updateState((state) =>
        reduceDownloadFailure(state, sanitizeUpdateErrorMessage(error)),
      );
    } finally {
      if (activeDownloadAbort === controller) activeDownloadAbort = null;
      if (activeAction === "download") activeAction = null;
    }
  };

  const cancelDownload = (): void => {
    const controller = activeDownloadAbort;
    if (controller === null) return;
    controller.abort();
    updateState(reduceDownloadCancel);
  };

  const installAndRestart = async (): Promise<boolean> => {
    const current = stateSignal();
    if (current.status !== "ready" || activeAction !== null || disposed) return false;
    activeAction = "install";
    try {
      await deps.installAndRestart();
      return true;
    } catch (error) {
      updateState((state) =>
        reduceInstallFailure(state, sanitizeUpdateErrorMessage(error)),
      );
      return false;
    } finally {
      if (activeAction === "install") activeAction = null;
    }
  };

  const installOnQuit = async (): Promise<boolean> => {
    const current = stateSignal();
    if (current.status !== "ready" || activeAction !== null || disposed) return false;
    activeAction = "install";
    try {
      await deps.installOnQuit();
      updateState(reduceInstallOnQuitScheduled);
      return true;
    } catch (error) {
      updateState((state) =>
        reduceInstallFailure(state, sanitizeUpdateErrorMessage(error)),
      );
      return false;
    } finally {
      if (activeAction === "install") activeAction = null;
    }
  };

  const dismissBanner = (version?: string): void => {
    updateState((state) => reduceDismissBanner(state, version));
  };

  const dispose = (): void => {
    disposed = true;
    started = false;
    clearTimers();
    if (activeDownloadAbort !== null) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
  };

  const start = (): (() => void) => {
    if (disposed) return () => {};
    void hydrate();
    if (stateSignal().status === "unsupported") {
      return () => {};
    }
    if (!started) {
      started = true;
      startupTimer = deps.setTimeout(() => {
        startupTimer = null;
        if (!disposed) {
          void checkForUpdates({ quiet: true });
        }
      }, startupDelayMs);
      pollTimer = deps.setInterval(() => {
        if (!disposed) {
          void checkForUpdates({ quiet: true });
        }
      }, pollIntervalMs);
    }
    return dispose;
  };

  return {
    state: () => stateSignal(),
    isSupported: () => isSupported(),
    bannerVisible: () => bannerVisible(),
    hydrate,
    start,
    dispose,
    setChannel,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    installAndRestart,
    installOnQuit,
    dismissBanner,
  };
}

export const desktopUpdater: DesktopUpdater = createDesktopUpdater();
