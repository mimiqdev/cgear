import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, StorageCleanupReport, StorageSummaryResponse } from "../contracts";
import {
  ALL_MACHINES_SCOPE,
  DEFAULT_STORAGE_CLEANUP_OPTIONS,
  aggregateStorageSummaries,
  basenameForPath,
  buildCleanupRequest,
  defaultStorageScope,
  diskUsagePercentClamped,
  diskUsageTone,
  estimateReclaimableBytes,
  formatMachineDiskCompact,
  formatPerMachineCleanupLine,
  formatStorageBytes,
  hasSelectedCleanupCategory,
  resolveEffectiveStorageScope,
  sortMachinesByDiskPressure,
  storageActionLabel,
  storageActionTone,
  storageCategoryLabel,
  summarizeCleanupReport,
  summarizeMultiMachineCleanupReports,
  totalSqliteBytes,
  type MachineCleanupOutcome,
  type MachineStorageState,
} from "./storageSettingsLogic";

const SAMPLE_SUMMARY: StorageSummaryResponse = {
  dataDir: "/home/dev/.local/share/cgear",
  measuredAt: "2026-12-25T10:00:00Z",
  databaseBytes: 12 * 1024 * 1024,
  walBytes: 4 * 1024 * 1024,
  shmBytes: 32 * 1024,
  attachmentsBytes: 10 * 1024 * 1024,
  attachmentCount: 8,
  orphanAttachmentBytes: 2 * 1024 * 1024,
  orphanAttachmentCount: 3,
  worktreesBytes: 500 * 1024 * 1024,
  worktreeCount: 4,
  worktreeTargetBytes: 300 * 1024 * 1024,
  worktreeTargetCount: 2,
  archivedCleanWorktreeBytes: 100 * 1024 * 1024,
  archivedCleanWorktreeCount: 1,
  tempBytes: 512 * 1024,
  diskTotalBytes: 100 * 1024 * 1024 * 1024,
  diskAvailableBytes: 20 * 1024 * 1024 * 1024,
  diskUsedPercent: 80.2,
};

describe("storageSettingsLogic", () => {
  test("default cleanup options enable only safe automatic maintenance", () => {
    expect(DEFAULT_STORAGE_CLEANUP_OPTIONS).toEqual({
      orphanAttachments: true,
      walCheckpoint: true,
      vacuum: false,
      staleWorktreeTargets: false,
      archivedCleanWorktrees: false,
      tempFiles: true,
    });
    expect(hasSelectedCleanupCategory(DEFAULT_STORAGE_CLEANUP_OPTIONS)).toBe(true);
    expect(
      hasSelectedCleanupCategory({
        orphanAttachments: false,
        walCheckpoint: false,
        vacuum: false,
        staleWorktreeTargets: false,
        archivedCleanWorktrees: false,
        tempFiles: false,
      }),
    ).toBe(false);
  });

  test("estimates reclaimable bytes from selected categories", () => {
    const safeEstimate = estimateReclaimableBytes(
      SAMPLE_SUMMARY,
      DEFAULT_STORAGE_CLEANUP_OPTIONS,
    );
    expect(safeEstimate).toBe(
      SAMPLE_SUMMARY.orphanAttachmentBytes +
        SAMPLE_SUMMARY.walBytes +
        SAMPLE_SUMMARY.tempBytes,
    );

    const allEstimate = estimateReclaimableBytes(SAMPLE_SUMMARY, {
      ...DEFAULT_STORAGE_CLEANUP_OPTIONS,
      staleWorktreeTargets: true,
      archivedCleanWorktrees: true,
      vacuum: true,
    });
    expect(allEstimate).toBe(
      safeEstimate +
        SAMPLE_SUMMARY.worktreeTargetBytes +
        SAMPLE_SUMMARY.archivedCleanWorktreeBytes,
    );
  });

  test("computes sqlite total, clamped disk usage percentage, and tone", () => {
    expect(totalSqliteBytes(SAMPLE_SUMMARY)).toBe(
      12 * 1024 * 1024 + 4 * 1024 * 1024 + 32 * 1024,
    );
    expect(diskUsagePercentClamped({ diskUsedPercent: 140 })).toBe(100);
    expect(diskUsagePercentClamped({ diskUsedPercent: -12 })).toBe(0);
    expect(diskUsagePercentClamped({ diskUsedPercent: Number.NaN })).toBe(0);
    expect(diskUsageTone(40)).toBe("normal");
    expect(diskUsageTone(75)).toBe("warning");
    expect(diskUsageTone(91)).toBe("critical");
  });

  test("formats byte sizes, category labels, actions, and paths", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(-10)).toBe("0 B");
    expect(formatStorageBytes(2048)).toBe("2 KiB");
    expect(storageCategoryLabel("orphan_attachment")).toBe("Orphan attachment");
    expect(storageCategoryLabel("worktree_target")).toBe("Worktree target/");
    expect(storageCategoryLabel("custom_kind")).toBe("custom_kind");
    expect(storageActionLabel("would_delete")).toBe("Would delete");
    expect(storageActionTone("deleted")).toBe("success");
    expect(storageActionTone("would_delete")).toBe("info");
    expect(storageActionTone("skipped")).toBe("neutral");
    expect(basenameForPath("/tmp/worktrees/thread-1/target/")).toBe("target");
  });

  test("builds request and summarizes dry-run and live cleanup reports", () => {
    const req = buildCleanupRequest(DEFAULT_STORAGE_CLEANUP_OPTIONS, true);
    expect(req.dryRun).toBe(true);
    expect(req.orphanAttachments).toBe(true);
    expect(req.vacuum).toBe(false);

    const dryReport: StorageCleanupReport = {
      dryRun: true,
      executedAt: "2026-12-25T10:05:00Z",
      reclaimedBytes: 2 * 1024 * 1024,
      deletedCount: 0,
      skippedCount: 1,
      entries: [
        {
          category: "orphan_attachment",
          path: "/data/attachments/old.png",
          bytes: 2 * 1024 * 1024,
          action: "would_delete",
          reason: "Unreferenced attachment older than grace period",
        },
        {
          category: "orphan_attachment",
          path: "/data/attachments/fresh.png",
          bytes: 1024,
          action: "skipped",
          reason: "Within safety grace period",
        },
      ],
      summaryAfter: SAMPLE_SUMMARY,
    };
    expect(summarizeCleanupReport(dryReport)).toBe(
      "Preview: up to 2 MiB reclaimable · 1 item · 1 skipped.",
    );

    const liveReport: StorageCleanupReport = {
      ...dryReport,
      dryRun: false,
      deletedCount: 1,
      entries: [
        {
          ...dryReport.entries[0]!,
          action: "deleted",
        },
      ],
    };
    expect(summarizeCleanupReport(liveReport)).toBe(
      "Reclaimed 2 MiB · 1 deleted · 1 skipped.",
    );
  });

  test("sorts machines by disk pressure descending with unmeasured and offline last", () => {
    const makeMachine = (
      id: string,
      displayName: string,
      overrides: Partial<MachineStorageState> = {},
    ): MachineStorageState => ({
      environmentId: id as EnvironmentId,
      displayName,
      hostPort: "http://127.0.0.1:3773",
      connected: true,
      status: "ready",
      summary: { ...SAMPLE_SUMMARY, diskUsedPercent: 50, diskAvailableBytes: 50 * 1024 ** 3 },
      error: null,
      ...overrides,
    });

    const sorted = sortMachinesByDiskPressure([
      makeMachine("off", "Offline Box", { connected: false, status: "offline", summary: null }),
      makeMachine("low", "Quiet Mac", {
        summary: { ...SAMPLE_SUMMARY, diskUsedPercent: 42, diskAvailableBytes: 80 * 1024 ** 3 },
      }),
      makeMachine("err", "Broken Host", { status: "error", summary: null, error: "timeout" }),
      makeMachine("hot", "Full VPS", {
        summary: { ...SAMPLE_SUMMARY, diskUsedPercent: 94.5, diskAvailableBytes: 5 * 1024 ** 3 },
      }),
      makeMachine("load", "Loading Host", { status: "loading", summary: null }),
      makeMachine("tie-a", "Alpha Tie", {
        summary: { ...SAMPLE_SUMMARY, diskUsedPercent: 80, diskAvailableBytes: 10 * 1024 ** 3 },
      }),
      makeMachine("tie-b", "Beta Tie", {
        summary: { ...SAMPLE_SUMMARY, diskUsedPercent: 80, diskAvailableBytes: 4 * 1024 ** 3 },
      }),
    ]);

    expect(sorted.map((m) => m.environmentId)).toEqual([
      "hot",
      "tie-b",
      "tie-a",
      "low",
      "load",
      "err",
      "off",
    ]);
  });

  test("resolves default and effective storage scopes for single and multi-env setups", () => {
    const ready = (id: string, connected = true): MachineStorageState => ({
      environmentId: id as EnvironmentId,
      displayName: id,
      hostPort: "http://127.0.0.1:3773",
      connected,
      status: connected ? "ready" : "offline",
      summary: connected ? SAMPLE_SUMMARY : null,
      error: null,
    });

    const single = [ready("env-1")];
    expect(defaultStorageScope(single)).toBe("env-1");
    expect(resolveEffectiveStorageScope(ALL_MACHINES_SCOPE, single)).toBe("env-1");

    const twoConnected = [ready("env-1"), ready("env-2")];
    expect(defaultStorageScope(twoConnected)).toBe(ALL_MACHINES_SCOPE);
    expect(resolveEffectiveStorageScope(ALL_MACHINES_SCOPE, twoConnected)).toBe(ALL_MACHINES_SCOPE);
    expect(resolveEffectiveStorageScope("env-2" as EnvironmentId, twoConnected)).toBe("env-2");
    expect(resolveEffectiveStorageScope("missing" as EnvironmentId, twoConnected)).toBe(
      ALL_MACHINES_SCOPE,
    );

    const oneOnlineOneOffline = [ready("env-1", true), ready("env-2", false)];
    expect(defaultStorageScope(oneOnlineOneOffline)).toBe("env-1");
    expect(resolveEffectiveStorageScope(ALL_MACHINES_SCOPE, oneOnlineOneOffline)).toBe("env-1");
    expect(resolveEffectiveStorageScope("env-2" as EnvironmentId, oneOnlineOneOffline)).toBe("env-2");
  });

  test("aggregates storage summaries across connected machines with weighted disk usage", () => {
    expect(aggregateStorageSummaries([])).toBeNull();
    const s1: StorageSummaryResponse = {
      ...SAMPLE_SUMMARY,
      databaseBytes: 10,
      walBytes: 20,
      shmBytes: 5,
      orphanAttachmentBytes: 100,
      orphanAttachmentCount: 1,
      worktreeTargetBytes: 500,
      worktreeTargetCount: 1,
      diskTotalBytes: 100,
      diskAvailableBytes: 10, // 90% used
      diskUsedPercent: 90,
      lastCleanupAt: "2026-12-24T08:00:00Z",
      lastReclaimedBytes: 1024,
    };
    const s2: StorageSummaryResponse = {
      ...SAMPLE_SUMMARY,
      databaseBytes: 30,
      walBytes: 40,
      shmBytes: 15,
      orphanAttachmentBytes: 200,
      orphanAttachmentCount: 2,
      worktreeTargetBytes: 700,
      worktreeTargetCount: 3,
      diskTotalBytes: 300,
      diskAvailableBytes: 210, // 30% used
      diskUsedPercent: 30,
      lastCleanupAt: "2026-12-25T09:00:00Z",
      lastReclaimedBytes: 2048,
    };

    const agg = aggregateStorageSummaries([s1, s2]);
    expect(agg).not.toBeNull();
    expect(agg!.machineCount).toBe(2);
    expect(agg!.summary.databaseBytes).toBe(40);
    expect(agg!.summary.walBytes).toBe(60);
    expect(agg!.summary.shmBytes).toBe(20);
    expect(agg!.summary.orphanAttachmentBytes).toBe(300);
    expect(agg!.summary.orphanAttachmentCount).toBe(3);
    expect(agg!.summary.worktreeTargetBytes).toBe(1200);
    expect(agg!.summary.worktreeTargetCount).toBe(4);
    // Weighted: total 400, avail 220 => used 180 => 45%
    expect(agg!.summary.diskTotalBytes).toBe(400);
    expect(agg!.summary.diskAvailableBytes).toBe(220);
    expect(agg!.summary.diskUsedPercent).toBe(45);
    expect(agg!.summary.lastCleanupAt).toBe("2026-12-25T09:00:00Z");
    expect(agg!.summary.lastReclaimedBytes).toBe(3072);
  });

  test("formats compact disk line and multi-machine cleanup report summaries", () => {
    const offline: MachineStorageState = {
      environmentId: "off" as EnvironmentId,
      displayName: "Backup",
      hostPort: "http://10.0.0.2:3773",
      connected: false,
      status: "offline",
      summary: null,
      error: null,
    };
    expect(formatMachineDiskCompact(offline)).toBe("Offline");
    expect(
      formatMachineDiskCompact({
        ...offline,
        connected: true,
        status: "loading",
      }),
    ).toBe("Measuring…");
    expect(
      formatMachineDiskCompact({
        ...offline,
        connected: true,
        status: "ready",
        summary: SAMPLE_SUMMARY,
      }),
    ).toBe("80.2% · 20 GiB free");

    const okOutcome: MachineCleanupOutcome = {
      environmentId: "a" as EnvironmentId,
      displayName: "VPS-1",
      status: "ok",
      report: {
        dryRun: false,
        executedAt: "2026-12-25T10:05:00Z",
        reclaimedBytes: 2 * 1024 * 1024,
        deletedCount: 3,
        skippedCount: 1,
        entries: [],
        summaryAfter: SAMPLE_SUMMARY,
      },
      error: null,
    };
    const okOutcome2: MachineCleanupOutcome = {
      environmentId: "b" as EnvironmentId,
      displayName: "Mac Studio",
      status: "ok",
      report: {
        dryRun: false,
        executedAt: "2026-12-25T10:05:00Z",
        reclaimedBytes: 4 * 1024 * 1024,
        deletedCount: 5,
        skippedCount: 0,
        entries: [],
        summaryAfter: SAMPLE_SUMMARY,
      },
      error: null,
    };
    const errOutcome: MachineCleanupOutcome = {
      environmentId: "c" as EnvironmentId,
      displayName: "Mini",
      status: "error",
      report: null,
      error: "Connection dropped",
    };

    expect(summarizeMultiMachineCleanupReports([okOutcome], false)).toBe(
      "Reclaimed 2 MiB · 3 deleted · 1 skipped.",
    );
    expect(summarizeMultiMachineCleanupReports([okOutcome, okOutcome2, errOutcome], false)).toBe(
      "Reclaimed 6 MiB across 2 machines · 8 deleted · 1 skipped · 1 failed.",
    );
    expect(formatPerMachineCleanupLine(errOutcome)).toBe("Mini: Failed — Connection dropped");
    expect(summarizeMultiMachineCleanupReports([errOutcome], false)).toBe(
      "Cleanup failed on 1 machine.",
    );
  });
});
