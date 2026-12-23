import { describe, expect, test } from "nsh/test";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitStatusSnapshot,
} from "../contracts";
import {
  canStartBackgroundChangesRefresh,
  CHANGES_AUTO_REFRESH_INTERVAL_MS,
  checkpointsFingerprint,
  gitBranchesFingerprint,
  gitStatusFingerprint,
  isChangesRefreshVisible,
  nextChangesAutoRefreshDelay,
  sameCheckpoints,
  sameGitBranches,
  sameGitStatus,
  statusEntrySignature,
} from "./changesRefresh";

function makeStatus(overrides: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot {
  return {
    rootPath: "/tmp/project",
    branch: "main",
    headCommit: "abc1234",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
    ahead: 0,
    behind: 0,
    entries: [{ path: "src/a.ts", staged: false, unstaged: true, status: "modified" }],
    ...overrides,
  };
}

function makeBranches(overrides: Partial<GitBranchesSnapshot> = {}): GitBranchesSnapshot {
  return {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "main",
    branches: [{ name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/main" }],
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: "cp-1",
    threadId: "t-1",
    runId: "run-1",
    gitRef: "refs/cgear/checkpoints/t-1/run-1",
    status: "captured",
    createdAt: "2026-12-23T00:01:00Z",
    ...overrides,
  };
}

describe("changesRefresh", () => {
  test("polls at a bounded cadence for the 2 second status acceptance window", () => {
    expect(CHANGES_AUTO_REFRESH_INTERVAL_MS).toBeGreaterThan(0);
    expect(CHANGES_AUTO_REFRESH_INTERVAL_MS).toBeLessThanOrEqual(2_000);
  });

  test("metadata fingerprints ignore object identity and detect meaningful changes", () => {
    const status = makeStatus();
    expect(sameGitStatus(status, makeStatus())).toBe(true);
    expect(sameGitStatus(status, makeStatus({ branch: "feature" }))).toBe(false);
    expect(
      sameGitStatus(
        status,
        makeStatus({
          entries: [
            { path: "src/a.ts", staged: false, unstaged: true, status: "deleted" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      gitStatusFingerprint(
        makeStatus({
          entries: [
            { path: "src/a.ts", staged: false, unstaged: true, status: "modified" },
            { path: "src/b.ts", staged: true, unstaged: false, status: "added" },
          ],
        }),
      ),
    ).not.toBe(gitStatusFingerprint(status));

    const branches = makeBranches();
    expect(sameGitBranches(branches, makeBranches())).toBe(true);
    expect(sameGitBranches(branches, makeBranches({ current: "feature" }))).toBe(false);
    expect(
      sameGitBranches(
        branches,
        makeBranches({
          branches: [
            { name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/feature" },
          ],
        }),
      ),
    ).toBe(false);
    expect(gitBranchesFingerprint(null)).toBe("null");
    expect(gitStatusFingerprint(null)).toBe("null");
  });

  test("checkpoint fingerprints detect status, error, and list changes", () => {
    const captured = [makeCheckpoint()];
    expect(sameCheckpoints(captured, [makeCheckpoint()])).toBe(true);
    expect(
      sameCheckpoints(captured, [makeCheckpoint({ status: "failed", error: "disk full" })]),
    ).toBe(false);
    expect(
      checkpointsFingerprint([makeCheckpoint(), makeCheckpoint({ id: "cp-2", runId: "run-2" })]),
    ).not.toBe(checkpointsFingerprint(captured));
  });

  test("status entry signatures identify removed and changed selected rows", () => {
    const status = makeStatus();
    expect(statusEntrySignature(status, "src/a.ts")).toContain("modified");
    expect(statusEntrySignature(status, "src/missing.ts")).toBeNull();
    expect(
      statusEntrySignature(
        makeStatus({
          entries: [{ path: "src/a.ts", staged: true, unstaged: false, status: "modified" }],
        }),
        "src/a.ts",
      ),
    ).not.toBe(statusEntrySignature(status, "src/a.ts"));
    expect(statusEntrySignature(null, "src/a.ts")).toBeNull();
  });

  test("background refresh requires visible lifecycle, no in-flight refresh, and no mutation", () => {
    expect(isChangesRefreshVisible("active")).toBe(true);
    expect(isChangesRefreshVisible("inactive")).toBe(true);
    expect(isChangesRefreshVisible("background")).toBe(false);

    expect(
      canStartBackgroundChangesRefresh({
        lifecycle: "active",
        refreshInFlight: false,
        mutationBusy: false,
      }),
    ).toBe(true);
    expect(
      canStartBackgroundChangesRefresh({
        lifecycle: "background",
        refreshInFlight: false,
        mutationBusy: false,
      }),
    ).toBe(false);
    expect(
      canStartBackgroundChangesRefresh({
        lifecycle: "active",
        refreshInFlight: true,
        mutationBusy: false,
      }),
    ).toBe(false);
    expect(
      canStartBackgroundChangesRefresh({
        lifecycle: "active",
        refreshInFlight: false,
        mutationBusy: true,
      }),
    ).toBe(false);
  });

  test("resume delay refreshes immediately only after the polling interval elapsed", () => {
    expect(
      nextChangesAutoRefreshDelay({ now: 10_000, lastCompletedAt: 0, intervalMs: 1_500 }),
    ).toBe(0);
    expect(
      nextChangesAutoRefreshDelay({ now: 10_000, lastCompletedAt: 9_000, intervalMs: 1_500 }),
    ).toBe(500);
    expect(
      nextChangesAutoRefreshDelay({ now: 10_000, lastCompletedAt: 8_500, intervalMs: 1_500 }),
    ).toBe(0);
  });
});
