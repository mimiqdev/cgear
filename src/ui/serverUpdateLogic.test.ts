import { describe, expect, test } from "nsh/test";

import {
  DEFAULT_SERVER_UPDATE_COMMAND,
  NIGHTLY_SERVER_UPDATE_COMMAND,
  compareSemver,
  deriveServerUpdatePresentation,
  formatShortSha,
  formatVersionTag,
  formatVersionWithSha,
  isVersionOutdated,
  parseSemver,
} from "./serverUpdateLogic";

describe("serverUpdateLogic semver and sha helpers", () => {
  test("parses valid semver strings and rejects malformed inputs", () => {
    expect(parseSemver("0.1.0")).toEqual({ major: 0, minor: 1, patch: 0, pre: [] });
    expect(parseSemver("v1.2.3-rc.1+build.4")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      pre: ["rc", "1"],
    });
    expect(parseSemver("")).toBeNull();
    expect(parseSemver("0.1")).toBeNull();
    expect(parseSemver("latest")).toBeNull();
    expect(parseSemver("v0.1.0-")).toBeNull();
  });

  test("compares versions with prerelease and numeric ordering", () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("v0.1.9", "0.1.10")).toBe(-1);
    expect(compareSemver("0.2.0-rc.1", "0.2.0")).toBe(-1);
    expect(compareSemver("0.2.0-alpha.2", "0.2.0-alpha.10")).toBe(-1);
    expect(compareSemver("0.2.0", "v0.2.0")).toBe(0);
    expect(compareSemver("0.3.0", "0.2.9")).toBe(1);
    expect(compareSemver("0.1.0", "dev")).toBeNull();

    expect(isVersionOutdated("0.1.0", "0.2.0")).toBe(true);
    expect(isVersionOutdated("0.2.0", "0.2.0")).toBe(false);
    expect(isVersionOutdated("0.2.1", "0.2.0")).toBe(false);
  });

  test("formats version tags and short commit SHAs cleanly", () => {
    expect(formatVersionTag("0.1.0")).toBe("v0.1.0");
    expect(formatVersionTag("v0.2.0")).toBe("v0.2.0");
    expect(formatVersionTag(null)).toBe("unknown");
    expect(formatVersionTag("")).toBe("unknown");

    expect(formatShortSha("CD85DC8AABBCC")).toBe("cd85dc8");
    expect(formatShortSha("unknown")).toBeNull();
    expect(formatShortSha("abc")).toBeNull();
    expect(formatShortSha(null)).toBeNull();

    expect(formatVersionWithSha("0.1.0", "cd85dc8", "stable")).toBe("v0.1.0");
    expect(formatVersionWithSha("0.1.0", "cd85dc8", "nightly")).toBe("v0.1.0 (cd85dc8)");
    expect(formatVersionWithSha("0.1.0", null, "nightly")).toBe("v0.1.0");
  });
});

describe("deriveServerUpdatePresentation", () => {
  test("flags passive outdated server when older than client", () => {
    const view = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.2.0",
      status: null,
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(view.channel).toBe("stable");
    expect(view.isOutdatedVsClient).toBe(true);
    expect(view.updateAvailable).toBe(true);
    expect(view.targetVersion).toBe("0.2.0");
    expect(view.canRemoteUpdate).toBe(false);
    expect(view.noticeText).toBe("Update available: v0.1.0 → v0.2.0");
  });

  test("enables remote update button only for full-access self-restartable server", () => {
    const enabled = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(enabled.canRemoteUpdate).toBe(true);
    expect(enabled.showCliFallback).toBe(false);
    expect(enabled.noticeText).toBe("Update available: v0.1.0 → v0.2.0");
  });

  test("shows CLI fallback when session is read-only or server cannot self-restart", () => {
    const readOnly = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "approval-required",
      phase: "idle",
    });
    expect(readOnly.canRemoteUpdate).toBe(false);
    expect(readOnly.showCliFallback).toBe(true);
    expect(readOnly.cliCommand).toBe(DEFAULT_SERVER_UPDATE_COMMAND);

    const unmanaged = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        canSelfRestart: false,
        target: "macos-universal",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(unmanaged.canRemoteUpdate).toBe(false);
    expect(unmanaged.showCliFallback).toBe(true);
  });

  test("reports up to date after check confirms current version", () => {
    const view = deriveServerUpdatePresentation({
      serverVersion: "0.2.0",
      clientVersion: "0.2.0",
      status: {
        channel: "stable",
        currentVersion: "0.2.0",
        latestVersion: "0.2.0",
        updateAvailable: false,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(view.updateAvailable).toBe(false);
    expect(view.canRemoteUpdate).toBe(false);
    expect(view.showCliFallback).toBe(false);
    expect(view.noticeText).toBe("Up to date (v0.2.0)");
  });

  test("trusts explicit server check over passive client version comparison", () => {
    const view = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.2.0",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "0.1.0",
        updateAvailable: false,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(view.updateAvailable).toBe(false);
    expect(view.canRemoteUpdate).toBe(false);
    expect(view.showCliFallback).toBe(false);
    expect(view.noticeText).toBe("Up to date (v0.1.0)");
  });

  test("avoids contradictory vX → vX notice even if status flags updateAvailable", () => {
    const view = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "v0.1.0",
        updateAvailable: true,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(view.updateAvailable).toBe(true);
    expect(view.noticeText).toBe("Server update available (v0.1.0)");
  });

  test("formats nightly update availability by commit SHA", () => {
    const available = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "nightly",
        currentVersion: "0.1.0",
        currentCommitSha: "cd85dc8",
        latestVersion: "0.1.0",
        latestCommitSha: "58798a7",
        updateAvailable: true,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(available.channel).toBe("nightly");
    expect(available.currentVersionLabel).toBe("v0.1.0 (cd85dc8)");
    expect(available.updateAvailable).toBe(true);
    expect(available.canRemoteUpdate).toBe(true);
    expect(available.noticeText).toBe("Update available: cd85dc8 → 58798a7");
    expect(available.cliCommand).toBe(NIGHTLY_SERVER_UPDATE_COMMAND);

    const upToDate = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      status: {
        channel: "nightly",
        currentVersion: "0.1.0",
        currentCommitSha: "58798a7",
        latestVersion: "0.1.0",
        latestCommitSha: "58798a7",
        updateAvailable: false,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(upToDate.updateAvailable).toBe(false);
    expect(upToDate.noticeText).toBe("Up to date (v0.1.0 (58798a7))");
  });

  test("ignores stale status from previous channel while switching", () => {
    const switching = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      clientVersion: "0.1.0",
      selectedChannel: "nightly",
      status: {
        channel: "stable",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        canSelfRestart: true,
        target: "linux-x86_64",
      },
      maxRuntimeMode: "full-access",
      phase: "checking",
    });
    expect(switching.channel).toBe("nightly");
    expect(switching.updateAvailable).toBe(false);
    expect(switching.canRemoteUpdate).toBe(false);
    expect(switching.noticeText).toBeNull();
    expect(switching.cliCommand).toBe(NIGHTLY_SERVER_UPDATE_COMMAND);
  });

  test("displays preloaded commit SHA on nightly before running a remote check", () => {
    const preloaded = deriveServerUpdatePresentation({
      serverVersion: "0.1.0",
      currentCommitSha: "cd85dc8",
      clientVersion: "0.1.0",
      selectedChannel: "nightly",
      status: null,
      maxRuntimeMode: "full-access",
      phase: "idle",
    });
    expect(preloaded.channel).toBe("nightly");
    expect(preloaded.currentCommitSha).toBe("cd85dc8");
    expect(preloaded.currentVersionLabel).toBe("v0.1.0 (cd85dc8)");
    expect(preloaded.updateAvailable).toBe(false);
    expect(preloaded.noticeText).toBeNull();
  });
});
