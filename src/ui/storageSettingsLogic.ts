import type {
  EnvironmentId,
  StorageCleanupAction,
  StorageCleanupReport,
  StorageCleanupRequest,
  StorageSummaryResponse,
} from "../contracts";
import { formatBytes, type Tone } from "./logic";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/StorageSettings.tsx
// - apps/web/src/components/settings/DatabaseStorageNotice.tsx

export const ALL_MACHINES_SCOPE = "__all__" as const;
export type StorageScope = typeof ALL_MACHINES_SCOPE | EnvironmentId;

export type MachineStorageStatus = "offline" | "loading" | "ready" | "error";

export interface MachineStorageState {
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
  readonly hostPort: string;
  readonly connected: boolean;
  readonly status: MachineStorageStatus;
  readonly summary: StorageSummaryResponse | null;
  readonly error: string | null;
}

export interface MachineCleanupOutcome {
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
  readonly status: "ok" | "error";
  readonly report: StorageCleanupReport | null;
  readonly error: string | null;
}

export interface AggregatedStorageSummary {
  readonly machineCount: number;
  readonly summary: StorageSummaryResponse;
}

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

function machineSortRank(state: MachineStorageState): number {
  if (state.status === "ready" || (state.connected && state.summary !== null)) return 0;
  if (state.connected && state.status === "loading") return 1;
  if (state.connected && state.status === "error") return 2;
  return 3;
}

/**
 * Sorts machines by disk pressure descending so the most constrained hosts surface
 * first. Unmeasured connected hosts and offline hosts follow in deterministic order.
 */
export function sortMachinesByDiskPressure(
  machines: readonly MachineStorageState[],
): MachineStorageState[] {
  return [...machines].sort((a, b) => {
    const rankDiff = machineSortRank(a) - machineSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (a.summary !== null && b.summary !== null) {
      const usedDiff = diskUsagePercentClamped(b.summary) - diskUsagePercentClamped(a.summary);
      if (Math.abs(usedDiff) > 0.001) return usedDiff;
      const freeDiff = a.summary.diskAvailableBytes - b.summary.diskAvailableBytes;
      if (freeDiff !== 0) return freeDiff;
    }
    return a.displayName.localeCompare(b.displayName);
  });
}

export function defaultStorageScope(machines: readonly MachineStorageState[]): StorageScope {
  if (machines.length === 1) return machines[0]!.environmentId;
  const connected = machines.filter((machine) => machine.connected);
  if (connected.length > 1) return ALL_MACHINES_SCOPE;
  if (connected.length === 1) return connected[0]!.environmentId;
  return machines[0]?.environmentId ?? ALL_MACHINES_SCOPE;
}

export function resolveEffectiveStorageScope(
  requested: StorageScope,
  machines: readonly MachineStorageState[],
): StorageScope {
  if (machines.length === 0) return ALL_MACHINES_SCOPE;
  if (machines.length === 1) return machines[0]!.environmentId;
  if (requested === ALL_MACHINES_SCOPE) {
    const connectedCount = machines.filter((machine) => machine.connected).length;
    return connectedCount > 1 ? ALL_MACHINES_SCOPE : defaultStorageScope(machines);
  }
  if (machines.some((machine) => machine.environmentId === requested)) {
    return requested;
  }
  return defaultStorageScope(machines);
}

/** Aggregates byte and count metrics across connected measured machines. */
export function aggregateStorageSummaries(
  summaries: readonly StorageSummaryResponse[],
): AggregatedStorageSummary | null {
  if (summaries.length === 0) return null;
  let databaseBytes = 0;
  let walBytes = 0;
  let shmBytes = 0;
  let attachmentsBytes = 0;
  let attachmentCount = 0;
  let orphanAttachmentBytes = 0;
  let orphanAttachmentCount = 0;
  let worktreesBytes = 0;
  let worktreeCount = 0;
  let worktreeTargetBytes = 0;
  let worktreeTargetCount = 0;
  let archivedCleanWorktreeBytes = 0;
  let archivedCleanWorktreeCount = 0;
  let tempBytes = 0;
  let diskTotalBytes = 0;
  let diskAvailableBytes = 0;
  let measuredAt = summaries[0]!.measuredAt;
  let measuredMs = Date.parse(measuredAt);
  let lastCleanupAt: string | undefined;
  let lastCleanupMs = Number.NEGATIVE_INFINITY;
  let lastReclaimedBytes = 0;
  let hasLastReclaimed = false;

  for (const s of summaries) {
    databaseBytes += Math.max(0, s.databaseBytes);
    walBytes += Math.max(0, s.walBytes);
    shmBytes += Math.max(0, s.shmBytes);
    attachmentsBytes += Math.max(0, s.attachmentsBytes);
    attachmentCount += Math.max(0, s.attachmentCount);
    orphanAttachmentBytes += Math.max(0, s.orphanAttachmentBytes);
    orphanAttachmentCount += Math.max(0, s.orphanAttachmentCount);
    worktreesBytes += Math.max(0, s.worktreesBytes);
    worktreeCount += Math.max(0, s.worktreeCount);
    worktreeTargetBytes += Math.max(0, s.worktreeTargetBytes);
    worktreeTargetCount += Math.max(0, s.worktreeTargetCount);
    archivedCleanWorktreeBytes += Math.max(0, s.archivedCleanWorktreeBytes);
    archivedCleanWorktreeCount += Math.max(0, s.archivedCleanWorktreeCount);
    tempBytes += Math.max(0, s.tempBytes);
    if (s.diskTotalBytes > 0) {
      diskTotalBytes += Math.max(0, s.diskTotalBytes);
      diskAvailableBytes += Math.max(0, s.diskAvailableBytes);
    }
    const ms = Date.parse(s.measuredAt);
    if (Number.isFinite(ms) && (!Number.isFinite(measuredMs) || ms > measuredMs)) {
      measuredAt = s.measuredAt;
      measuredMs = ms;
    }
    if (s.lastCleanupAt) {
      const cleanupMs = Date.parse(s.lastCleanupAt);
      if (Number.isFinite(cleanupMs) && cleanupMs > lastCleanupMs) {
        lastCleanupAt = s.lastCleanupAt;
        lastCleanupMs = cleanupMs;
      } else if (!lastCleanupAt) {
        lastCleanupAt = s.lastCleanupAt;
      }
    }
    if (s.lastReclaimedBytes !== undefined) {
      hasLastReclaimed = true;
      lastReclaimedBytes += Math.max(0, s.lastReclaimedBytes);
    }
  }

  const diskUsedPercent =
    diskTotalBytes > 0
      ? Math.max(0, Math.min(100, ((diskTotalBytes - diskAvailableBytes) / diskTotalBytes) * 100))
      : 0;

  return {
    machineCount: summaries.length,
    summary: {
      dataDir: `${summaries.length} connected ${summaries.length === 1 ? "machine" : "machines"}`,
      measuredAt,
      databaseBytes,
      walBytes,
      shmBytes,
      attachmentsBytes,
      attachmentCount,
      orphanAttachmentBytes,
      orphanAttachmentCount,
      worktreesBytes,
      worktreeCount,
      worktreeTargetBytes,
      worktreeTargetCount,
      archivedCleanWorktreeBytes,
      archivedCleanWorktreeCount,
      tempBytes,
      diskTotalBytes,
      diskAvailableBytes,
      diskUsedPercent,
      ...(lastCleanupAt !== undefined ? { lastCleanupAt } : {}),
      ...(hasLastReclaimed ? { lastReclaimedBytes } : {}),
    },
  };
}

export function formatMachineDiskCompact(state: MachineStorageState): string {
  if (!state.connected) return "Offline";
  if (state.summary === null) {
    if (state.status === "loading") return "Measuring…";
    if (state.status === "error") return "Unavailable";
    return "Waiting…";
  }
  if (state.summary.diskTotalBytes <= 0) return "Capacity n/a";
  return `${diskUsagePercentClamped(state.summary).toFixed(1)}% · ${formatStorageBytes(state.summary.diskAvailableBytes)} free`;
}

export function formatPerMachineCleanupLine(outcome: MachineCleanupOutcome): string {
  if (outcome.status === "error" || outcome.report === null) {
    return `${outcome.displayName}: Failed — ${outcome.error ?? "Unknown error"}`;
  }
  return `${outcome.displayName}: ${summarizeCleanupReport(outcome.report)}`;
}

export function summarizeMultiMachineCleanupReports(
  outcomes: readonly MachineCleanupOutcome[],
  dryRun: boolean,
): string {
  if (outcomes.length === 0) {
    return dryRun ? "No connected machines to preview." : "No connected machines to clean up.";
  }
  const okOutcomes = outcomes.filter(
    (entry): entry is MachineCleanupOutcome & { readonly report: StorageCleanupReport } =>
      entry.status === "ok" && entry.report !== null,
  );
  const failedCount = outcomes.length - okOutcomes.length;

  if (okOutcomes.length === 1 && failedCount === 0) {
    return summarizeCleanupReport(okOutcomes[0]!.report);
  }
  if (okOutcomes.length === 0) {
    return `Cleanup failed on ${failedCount} ${failedCount === 1 ? "machine" : "machines"}.`;
  }

  let reclaimedBytes = 0;
  let deletedCount = 0;
  let skippedCount = 0;
  let candidates = 0;
  for (const entry of okOutcomes) {
    reclaimedBytes += Math.max(0, entry.report.reclaimedBytes);
    deletedCount += Math.max(0, entry.report.deletedCount);
    skippedCount += Math.max(0, entry.report.skippedCount);
    candidates += entry.report.entries.filter((item) => item.action === "would_delete").length;
  }

  const bytes = formatStorageBytes(reclaimedBytes);
  const scopeLabel = `${okOutcomes.length} ${okOutcomes.length === 1 ? "machine" : "machines"}`;
  if (dryRun) {
    const parts = [`Preview across ${scopeLabel}: up to ${bytes} reclaimable`];
    if (candidates > 0) parts.push(`${candidates} ${candidates === 1 ? "item" : "items"}`);
    if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
    if (failedCount > 0) parts.push(`${failedCount} failed`);
    return `${parts.join(" · ")}.`;
  }
  const parts = [`Reclaimed ${bytes} across ${scopeLabel}`];
  if (deletedCount > 0) parts.push(`${deletedCount} deleted`);
  if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  return `${parts.join(" · ")}.`;
}
