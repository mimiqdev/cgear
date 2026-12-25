import type {
  StorageCleanupAction,
  StorageCleanupReport,
  StorageCleanupRequest,
  StorageSummaryResponse,
} from "../contracts";
import { formatBytes, type Tone } from "./logic";

export type StorageCleanupOptions = Omit<StorageCleanupRequest, "dryRun">;

export const DEFAULT_STORAGE_CLEANUP_OPTIONS: Readonly<StorageCleanupOptions> = {
  orphanAttachments: true,
  walCheckpoint: true,
  vacuum: false,
  staleWorktreeTargets: false,
  archivedCleanWorktrees: false,
  tempFiles: true,
};

export interface StorageCategoryOptionDescriptor {
  readonly key: keyof StorageCleanupOptions;
  readonly label: string;
  readonly description: string;
  readonly caution?: boolean;
}

export const STORAGE_CLEANUP_CATEGORY_OPTIONS: readonly StorageCategoryOptionDescriptor[] = [
  {
    key: "orphanAttachments",
    label: "Orphan attachments",
    description:
      "Delete unreferenced attachment files older than the 15-minute upload safety grace period.",
  },
  {
    key: "walCheckpoint",
    label: "SQLite WAL checkpoint",
    description:
      "Flush committed pages from cgear.db-wal into the main database and truncate the WAL file.",
  },
  {
    key: "tempFiles",
    label: "Temp files",
    description:
      "Remove expired temporary files, exports, and inactive secret files past their TTL.",
  },
  {
    key: "staleWorktreeTargets",
    label: "Stale worktree target/ caches",
    description:
      "Delete Rust target/ build artifacts inside managed worktrees with no active or queued run.",
    caution: true,
  },
  {
    key: "archivedCleanWorktrees",
    label: "Archived clean worktrees",
    description:
      "Remove managed worktrees for archived threads only when git status is clean and idle.",
    caution: true,
  },
  {
    key: "vacuum",
    label: "SQLite VACUUM",
    description:
      "Rebuild cgear.db to reclaim unused freelist pages. Briefly locks writes while running.",
    caution: true,
  },
];

export const STORAGE_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  orphan_attachment: "Orphan attachment",
  wal_checkpoint: "SQLite WAL",
  vacuum: "SQLite VACUUM",
  worktree_target: "Worktree target/",
  archived_worktree: "Archived worktree",
  temp_file: "Temp file",
};

export function storageCategoryLabel(category: string): string {
  return STORAGE_CATEGORY_LABELS[category] ?? category;
}

export function storageActionLabel(action: StorageCleanupAction): string {
  switch (action) {
    case "deleted":
      return "Deleted";
    case "would_delete":
      return "Would delete";
    case "checkpointed":
      return "Checkpointed";
    case "skipped":
      return "Skipped";
  }
}

export function storageActionTone(action: StorageCleanupAction): Tone {
  switch (action) {
    case "deleted":
    case "checkpointed":
      return "success";
    case "would_delete":
      return "info";
    case "skipped":
      return "neutral";
  }
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  return formatBytes(bytes);
}

export function diskUsagePercentClamped(summary: Pick<StorageSummaryResponse, "diskUsedPercent">): number {
  const value = summary.diskUsedPercent;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function diskUsageTone(percent: number): "normal" | "warning" | "critical" {
  if (percent >= 90) return "critical";
  if (percent >= 75) return "warning";
  return "normal";
}

export function totalSqliteBytes(
  summary: Pick<StorageSummaryResponse, "databaseBytes" | "walBytes" | "shmBytes">,
): number {
  return (
    Math.max(0, summary.databaseBytes) +
    Math.max(0, summary.walBytes) +
    Math.max(0, summary.shmBytes)
  );
}

export function estimateReclaimableBytes(
  summary: StorageSummaryResponse,
  options: StorageCleanupOptions,
): number {
  let total = 0;
  if (options.orphanAttachments) {
    total += Math.max(0, summary.orphanAttachmentBytes);
  }
  if (options.walCheckpoint) {
    total += Math.max(0, summary.walBytes);
  }
  if (options.staleWorktreeTargets) {
    total += Math.max(0, summary.worktreeTargetBytes);
  }
  if (options.archivedCleanWorktrees) {
    total += Math.max(0, summary.archivedCleanWorktreeBytes);
  }
  if (options.tempFiles) {
    total += Math.max(0, summary.tempBytes);
  }
  return total;
}

export function hasSelectedCleanupCategory(options: StorageCleanupOptions): boolean {
  return (
    options.orphanAttachments ||
    options.walCheckpoint ||
    options.vacuum ||
    options.staleWorktreeTargets ||
    options.archivedCleanWorktrees ||
    options.tempFiles
  );
}

export function buildCleanupRequest(
  options: StorageCleanupOptions,
  dryRun: boolean,
): StorageCleanupRequest {
  return {
    dryRun,
    orphanAttachments: options.orphanAttachments,
    walCheckpoint: options.walCheckpoint,
    vacuum: options.vacuum,
    staleWorktreeTargets: options.staleWorktreeTargets,
    archivedCleanWorktrees: options.archivedCleanWorktrees,
    tempFiles: options.tempFiles,
  };
}

export function summarizeCleanupReport(report: StorageCleanupReport): string {
  const bytes = formatStorageBytes(report.reclaimedBytes);
  if (report.dryRun) {
    const candidates = report.entries.filter((entry) => entry.action === "would_delete").length;
    if (candidates === 0 && report.skippedCount === 0) {
      return "Preview complete — nothing to clean up.";
    }
    const parts = [`Preview: up to ${bytes} reclaimable`];
    if (candidates > 0) parts.push(`${candidates} ${candidates === 1 ? "item" : "items"}`);
    if (report.skippedCount > 0) parts.push(`${report.skippedCount} skipped`);
    return `${parts.join(" · ")}.`;
  }
  const parts = [`Reclaimed ${bytes}`];
  if (report.deletedCount > 0) {
    parts.push(`${report.deletedCount} deleted`);
  }
  if (report.skippedCount > 0) {
    parts.push(`${report.skippedCount} skipped`);
  }
  return `${parts.join(" · ")}.`;
}

export function basenameForPath(filePath: string): string {
  const normalized = filePath.replace(/\/+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}
