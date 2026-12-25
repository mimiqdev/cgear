import { describe, expect, test } from "nsh/test";

import type { StorageCleanupReport, StorageSummaryResponse } from "../contracts";
import {
  DEFAULT_STORAGE_CLEANUP_OPTIONS,
  basenameForPath,
  buildCleanupRequest,
  diskUsagePercentClamped,
  diskUsageTone,
  estimateReclaimableBytes,
  formatStorageBytes,
  hasSelectedCleanupCategory,
  storageActionLabel,
  storageActionTone,
  storageCategoryLabel,
  summarizeCleanupReport,
  totalSqliteBytes,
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
});
