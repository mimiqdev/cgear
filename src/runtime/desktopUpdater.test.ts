import { describe, expect, test } from "nsh/test";
import type { AppUpdate, ShellInfo, UpdateProgress } from "nsh/updater";

import {
  DESKTOP_UPDATE_CHANNEL_STORAGE_KEY,
  createDesktopUpdater,
  createInitialDesktopUpdateState,
  isUpdateBannerVisible,
  reduceChannelChange,
  reduceCheckAvailable,
  reduceCheckFailure,
  reduceCheckStart,
  reduceCheckUpToDate,
  reduceDismissBanner,
  reduceDownloadCancel,
  reduceDownloadComplete,
  reduceDownloadFailure,
  reduceDownloadProgress,
  reduceDownloadStart,
  reduceInstallFailure,
  reduceInstallOnQuitScheduled,
  sanitizeUpdateErrorMessage,
  type DesktopUpdaterDeps,
  type TimerHandle,
} from "./desktopUpdater";

const SAMPLE_UPDATE: AppUpdate = {
  version: "0.2.0",
  notes: "Bug fixes and desktop updater support.",
  url: "https://github.com/mimiqdev/cgear/releases/tag/v0.2.0",
  canInstall: true,
  shell: false,
};

interface ScheduledTimer {
  id: number;
  kind: "timeout" | "interval";
  ms: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeDeps(overrides: Partial<DesktopUpdaterDeps> = {}) {
  const storageMap = new Map<string, string>();
  const timers: ScheduledTimer[] = [];
  let nextTimerId = 1;
  let clock = new Date("2026-12-24T12:00:00.000Z");

  const defaultShell: ShellInfo = {
    version: "0.1.0",
    build: 1,
    nshVersion: "0.11.0",
    packages: false,
  };

  const deps: DesktopUpdaterDeps = {
    isDesktop: true,
    shellInfo: () => defaultShell,
    checkForUpdate: async () => null,
    downloadUpdate: async () => {},
    installAndRestart: async () => {},
    installOnQuit: async () => {},
    storage: {
      getItem: async (key) => storageMap.get(key) ?? null,
      setItem: async (key, value) => {
        storageMap.set(key, value);
      },
    },
    now: () => clock,
    setTimeout: (fn, ms) => {
      const entry: ScheduledTimer = { id: nextTimerId++, kind: "timeout", ms, fn, cleared: false };
      timers.push(entry);
      return entry.id as unknown as TimerHandle;
    },
    clearTimeout: (id) => {
      const found = timers.find((t) => t.id === (id as unknown as number));
      if (found) found.cleared = true;
    },
    setInterval: (fn, ms) => {
      const entry: ScheduledTimer = { id: nextTimerId++, kind: "interval", ms, fn, cleared: false };
      timers.push(entry);
      return entry.id as unknown as TimerHandle;
    },
    clearInterval: (id) => {
      const found = timers.find((t) => t.id === (id as unknown as number));
      if (found) found.cleared = true;
    },
    ...overrides,
  };

  return {
    deps,
    storageMap,
    timers,
    advanceClock(iso: string) {
      clock = new Date(iso);
    },
  };
}

describe("desktopUpdater reducers", () => {
  test("transitions cleanly from idle through check, download, ready, and install error", () => {
    const initial = createInitialDesktopUpdateState({
      currentVersion: "0.1.0",
      nshVersion: "0.11.0",
    });
    expect(initial.status).toBe("idle");
    expect(initial.channel).toBe("stable");
    expect(initial.canInstall).toBe(false);

    const checking = reduceCheckStart(initial, "2026-12-24T12:00:00.000Z");
    expect(checking.status).toBe("checking");
    expect(checking.checkedAt).toBe("2026-12-24T12:00:00.000Z");

    const available = reduceCheckAvailable(checking, SAMPLE_UPDATE, "2026-12-24T12:00:01.000Z");
    expect(available.status).toBe("available");
    expect(available.availableVersion).toBe("0.2.0");
    expect(available.releaseNotes).toBe("Bug fixes and desktop updater support.");
    expect(available.canInstall).toBe(true);
    expect(isUpdateBannerVisible(available)).toBe(true);

    const downloading = reduceDownloadStart(available);
    expect(downloading.status).toBe("downloading");
    expect(downloading.downloadPercent).toBe(0);

    const progress = reduceDownloadProgress(downloading, { received: 250, total: 1000 });
    expect(progress.downloadedBytes).toBe(250);
    expect(progress.totalBytes).toBe(1000);
    expect(progress.downloadPercent).toBe(25);

    const indeterminate = reduceDownloadProgress(progress, { received: 400, total: null });
    expect(indeterminate.downloadedBytes).toBe(400);
    expect(indeterminate.totalBytes).toBeNull();
    expect(indeterminate.downloadPercent).toBeNull();

    const ready = reduceDownloadComplete(indeterminate);
    expect(ready.status).toBe("ready");
    expect(ready.downloadPercent).toBe(100);
    expect(isUpdateBannerVisible(ready)).toBe(true);

    const scheduled = reduceInstallOnQuitScheduled(ready);
    expect(scheduled.status).toBe("ready");
    expect(scheduled.message).toBe("Update will install when c-gear quits.");

    const installFailed = reduceInstallFailure(ready, "disk full");
    expect(installFailed.status).toBe("ready");
    expect(installFailed.errorContext).toBe("install");
    expect(installFailed.message).toBe("disk full");
  });

  test("preserves available version on download cancel or failure and supports banner dismissal", () => {
    const base = reduceCheckAvailable(
      createInitialDesktopUpdateState({ currentVersion: "0.1.0", nshVersion: "0.11.0" }),
      SAMPLE_UPDATE,
      "2026-12-24T12:00:00.000Z",
    );

    const cancelled = reduceDownloadCancel(reduceDownloadStart(base));
    expect(cancelled.status).toBe("available");
    expect(cancelled.downloadPercent).toBeNull();
    expect(cancelled.message).toBeNull();

    const failed = reduceDownloadFailure(
      reduceDownloadStart(base),
      "request failed https://secret.example/token=abc Bearer xyz",
    );
    expect(failed.status).toBe("available");
    expect(failed.errorContext).toBe("download");
    expect(failed.message).not.toContain("https://");
    expect(failed.message).not.toContain("Bearer xyz");

    const dismissed = reduceDismissBanner(base);
    expect(dismissed.dismissedVersion).toBe("0.2.0");
    expect(dismissed.availableVersion).toBe("0.2.0");
    expect(isUpdateBannerVisible(dismissed)).toBe(false);

    const newer = reduceCheckAvailable(
      dismissed,
      { ...SAMPLE_UPDATE, version: "0.3.0" },
      "2026-12-24T13:00:00.000Z",
    );
    expect(isUpdateBannerVisible(newer)).toBe(true);
  });

  test("handles quiet check failure without clobbering idle or ready states", () => {
    const idle = createInitialDesktopUpdateState({ currentVersion: "0.1.0", nshVersion: "0.11.0" });
    const quietFail = reduceCheckFailure(idle, "offline", "2026-12-24T12:01:00.000Z", true);
    expect(quietFail.status).toBe("idle");
    expect(quietFail.message).toBeNull();

    const manualFail = reduceCheckFailure(idle, "offline", "2026-12-24T12:02:00.000Z", false);
    expect(manualFail.status).toBe("error");
    expect(manualFail.errorContext).toBe("check");
    expect(manualFail.message).toBe("offline");

    const upToDate = reduceCheckUpToDate(manualFail, "2026-12-24T12:03:00.000Z");
    expect(upToDate.status).toBe("idle");
    expect(upToDate.message).toBeNull();

    const nightly = reduceChannelChange(upToDate, "nightly");
    expect(nightly.channel).toBe("nightly");
  });

  test("sanitizes URLs, headers, and credential assignments from error messages", () => {
    const msg = sanitizeUpdateErrorMessage(
      new Error("fetch https://example.com/a?token=1 failed\napi_key=supersecret"),
    );
    expect(msg).toBe("fetch [redacted URL] failed");
  });
});

describe("createDesktopUpdater", () => {
  test("reports unsupported on web and unconfigured desktop builds without calling checkForUpdate", async () => {
    let checkCalls = 0;
    const webEnv = createFakeDeps({
      isDesktop: false,
      shellInfo: () => ({ version: null, build: null, nshVersion: "0.11.0", packages: false }),
      checkForUpdate: async () => {
        checkCalls += 1;
        return null;
      },
    });
    const webUpdater = createDesktopUpdater({ deps: webEnv.deps });
    expect(webUpdater.state().status).toBe("unsupported");
    expect(webUpdater.isSupported()).toBe(false);
    expect(webUpdater.state().currentVersion).toBe("0.1.0");
    webUpdater.start();
    expect(webEnv.timers).toHaveLength(0);
    await webUpdater.checkForUpdates({ quiet: false });
    expect(checkCalls).toBe(0);

    const devEnv = createFakeDeps({
      isDesktop: true,
      shellInfo: () => ({ version: null, build: null, nshVersion: "0.11.0", packages: false }),
      checkForUpdate: async () => {
        checkCalls += 1;
        return null;
      },
    });
    const devUpdater = createDesktopUpdater({ deps: devEnv.deps });
    expect(devUpdater.state().status).toBe("unsupported");
    expect(devUpdater.state().message).toContain("development or unconfigured");
    devUpdater.start();
    expect(devEnv.timers).toHaveLength(0);
    expect(checkCalls).toBe(0);
  });

  test("schedules silent startup and periodic checks and cancels timers on dispose", async () => {
    let quietErrorCalls = 0;
    const env = createFakeDeps({
      checkForUpdate: async () => {
        quietErrorCalls += 1;
        throw new Error("network unreachable");
      },
    });

    const updater = createDesktopUpdater({
      deps: env.deps,
      startupDelayMs: 15_000,
      pollIntervalMs: 60_000,
    });

    const dispose = updater.start();
    expect(env.timers).toHaveLength(2);
    expect(env.timers[0]?.kind).toBe("timeout");
    expect(env.timers[0]?.ms).toBe(15_000);
    expect(env.timers[1]?.kind).toBe("interval");
    expect(env.timers[1]?.ms).toBe(60_000);

    env.timers[0]!.fn();
    await Promise.resolve();
    await Promise.resolve();

    expect(quietErrorCalls).toBe(1);
    expect(updater.state().status).toBe("idle");
    expect(updater.state().message).toBeNull();

    dispose();
    expect(env.timers[1]?.cleared).toBe(true);

    const earlyEnv = createFakeDeps();
    const earlyUpdater = createDesktopUpdater({
      deps: earlyEnv.deps,
      startupDelayMs: 15_000,
      pollIntervalMs: 60_000,
    });
    const disposeEarly = earlyUpdater.start();
    disposeEarly();
    expect(earlyEnv.timers[0]?.cleared).toBe(true);
    expect(earlyEnv.timers[1]?.cleared).toBe(true);
  });

  test("persists channel selection and passes it to checkForUpdate", async () => {
    const requestedChannels: Array<string | null | undefined> = [];
    const env = createFakeDeps({
      checkForUpdate: async (options) => {
        requestedChannels.push(options?.channel);
        return SAMPLE_UPDATE;
      },
    });
    env.storageMap.set(DESKTOP_UPDATE_CHANNEL_STORAGE_KEY, "nightly");

    const updater = createDesktopUpdater({ deps: env.deps });
    await updater.hydrate();
    expect(updater.state().channel).toBe("nightly");

    await updater.setChannel("stable");
    expect(updater.state().channel).toBe("stable");
    expect(env.storageMap.get(DESKTOP_UPDATE_CHANNEL_STORAGE_KEY)).toBe("stable");

    const result = await updater.checkForUpdates({ quiet: false });
    expect(requestedChannels).toEqual(["stable"]);
    expect(result.status).toBe("available");
    expect(result.availableVersion).toBe("0.2.0");
  });

  test("tracks download progress, supports cancellation, and completes to ready", async () => {
    const downloadCapture: {
      onProgress: ((progress: UpdateProgress) => void) | null | undefined;
      signal: AbortSignal | null | undefined;
    } = {
      onProgress: null,
      signal: null,
    };
    let resolveDownload!: () => void;
    let rejectDownload!: (error: unknown) => void;
    let attempt = 0;

    const env = createFakeDeps({
      checkForUpdate: async () => SAMPLE_UPDATE,
      downloadUpdate: async (onProgress, options) => {
        attempt += 1;
        downloadCapture.onProgress = onProgress;
        downloadCapture.signal = options?.signal;
        await new Promise<void>((resolve, reject) => {
          resolveDownload = resolve;
          rejectDownload = reject;
          options?.signal?.addEventListener("abort", () => {
            const abortError = new Error("aborted");
            abortError.name = "AbortError";
            reject(abortError);
          });
        });
      },
    });

    const updater = createDesktopUpdater({ deps: env.deps });
    await updater.checkForUpdates({ quiet: false });

    const cancelledPromise = updater.downloadUpdate();
    expect(updater.state().status).toBe("downloading");
    downloadCapture.onProgress?.({ received: 50, total: 200 });
    expect(updater.state().downloadPercent).toBe(25);
    expect(downloadCapture.signal?.aborted).toBe(false);

    updater.cancelDownload();
    const afterCancel = await cancelledPromise;
    expect(downloadCapture.signal?.aborted).toBe(true);
    expect(afterCancel.status).toBe("available");
    expect(afterCancel.downloadPercent).toBeNull();
    expect(afterCancel.message).toBeNull();

    const downloadPromise = updater.downloadUpdate();
    expect(attempt).toBe(2);
    downloadCapture.onProgress?.({ received: 100, total: 200 });
    expect(updater.state().downloadPercent).toBe(50);
    resolveDownload();
    const ready = await downloadPromise;
    expect(ready.status).toBe("ready");
    expect(ready.downloadPercent).toBe(100);

    // Prevent unused variable warning.
    void rejectDownload;
  });

  test("guards against overlapping checks and supports installAndRestart and installOnQuit", async () => {
    let releaseCheck!: () => void;
    let checkCalls = 0;
    let restartCalls = 0;
    let installOnQuitCalls = 0;
    let failRestart = true;

    const env = createFakeDeps({
      checkForUpdate: async () => {
        checkCalls += 1;
        if (checkCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseCheck = resolve;
          });
        }
        return SAMPLE_UPDATE;
      },
      installAndRestart: async () => {
        restartCalls += 1;
        if (failRestart) throw new Error("permission denied");
      },
      installOnQuit: async () => {
        installOnQuitCalls += 1;
      },
    });

    const updater = createDesktopUpdater({ deps: env.deps });
    const firstCheck = updater.checkForUpdates({ quiet: false });
    const secondCheck = updater.checkForUpdates({ quiet: false });
    expect(checkCalls).toBe(1);
    releaseCheck();
    await firstCheck;
    await secondCheck;

    await updater.downloadUpdate();
    expect(updater.state().status).toBe("ready");

    const firstInstall = await updater.installAndRestart();
    expect(firstInstall).toBe(false);
    expect(restartCalls).toBe(1);
    expect(updater.state().status).toBe("ready");
    expect(updater.state().errorContext).toBe("install");

    failRestart = false;
    const secondInstall = await updater.installAndRestart();
    expect(secondInstall).toBe(true);
    expect(restartCalls).toBe(2);

    const onQuit = await updater.installOnQuit();
    expect(onQuit).toBe(true);
    expect(installOnQuitCalls).toBe(1);
    expect(updater.state().message).toBe("Update will install when c-gear quits.");

    updater.dismissBanner("0.2.0");
    expect(updater.bannerVisible()).toBe(false);
    expect(updater.state().status).toBe("ready");
  });

  test("handles download failure and manual check failure cleanly", async () => {
    let shouldFailCheck = true;
    const env = createFakeDeps({
      checkForUpdate: async () => {
        if (shouldFailCheck) throw new Error("DNS lookup failed");
        return SAMPLE_UPDATE;
      },
      downloadUpdate: async () => {
        throw new Error("checksum mismatch");
      },
    });

    const updater = createDesktopUpdater({ deps: env.deps });
    const checkFailed = await updater.checkForUpdates({ quiet: false });
    expect(checkFailed.status).toBe("error");
    expect(checkFailed.errorContext).toBe("check");
    expect(checkFailed.message).toBe("DNS lookup failed");

    shouldFailCheck = false;
    const available = await updater.checkForUpdates({ quiet: false });
    expect(available.status).toBe("available");
    expect(available.message).toBeNull();

    const downloadFailed = await updater.downloadUpdate();
    expect(downloadFailed.status).toBe("available");
    expect(downloadFailed.errorContext).toBe("download");
    expect(downloadFailed.message).toBe("checksum mismatch");
  });
});
