import type {
  EnvironmentId,
  HostPressure,
  HostPressureKind,
  HostPressureLevel,
  HostResourceSample,
} from "../contracts";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx
// - packages/client-runtime/src/host-pressure-dismissals.ts (adapted for C-Gear)

export type HostPressureDismissChoice = "hide_1h" | "hide_until_clear";

export interface HostPressureDismissal {
  readonly environmentId: EnvironmentId;
  readonly choice: HostPressureDismissChoice;
  readonly dismissedAt: number;
  readonly expiresAt: number | null;
  readonly level: HostPressureLevel;
  readonly kinds: readonly HostPressureKind[];
}

export const HOST_PRESSURE_DISMISSALS_KEY = "cgear.hostPressureDismissals";
export const HOST_PRESSURE_ONE_HOUR_MS = 60 * 60 * 1000;

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const KIB = 1024;
const TIB = 1024 * GIB;

const LEVEL_RANK: Readonly<Record<HostPressureLevel, number>> = {
  calm: 0,
  elevated: 1,
  severe: 2,
};

const VALID_LEVELS: ReadonlySet<string> = new Set<HostPressureLevel>([
  "calm",
  "elevated",
  "severe",
]);

const VALID_KINDS: ReadonlySet<string> = new Set<HostPressureKind>([
  "cpu",
  "memory",
  "disk",
]);

const VALID_CHOICES: ReadonlySet<string> = new Set<HostPressureDismissChoice>([
  "hide_1h",
  "hide_until_clear",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseHostPressureDismissals(raw: unknown): HostPressureDismissal[] {
  if (typeof raw === "string") {
    try {
      return parseHostPressureDismissals(JSON.parse(raw) as unknown);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const parsed: HostPressureDismissal[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const environmentId = item.environmentId;
    const choice = item.choice;
    const dismissedAt = item.dismissedAt;
    const expiresAt = item.expiresAt;
    const level = item.level;
    const kinds = item.kinds;
    if (typeof environmentId !== "string" || environmentId.trim() === "") continue;
    if (typeof choice !== "string" || !VALID_CHOICES.has(choice)) continue;
    if (typeof dismissedAt !== "number" || !Number.isFinite(dismissedAt)) continue;
    if (expiresAt !== null && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))) {
      continue;
    }
    if (typeof level !== "string" || !VALID_LEVELS.has(level)) continue;
    if (!Array.isArray(kinds)) continue;
    const validKinds = kinds.filter(
      (k): k is HostPressureKind => typeof k === "string" && VALID_KINDS.has(k),
    );
    parsed.push({
      environmentId: environmentId as EnvironmentId,
      choice: choice as HostPressureDismissChoice,
      dismissedAt,
      expiresAt,
      level: level as HostPressureLevel,
      kinds: validKinds,
    });
  }
  return parsed;
}

/**
 * Drops expired `hide_1h` entries and clears `hide_until_clear` entries once an
 * environment returns to `calm`.
 */
export function pruneHostPressureDismissals(
  dismissals: readonly HostPressureDismissal[],
  environmentId: EnvironmentId,
  pressure: HostPressure,
  nowMs: number,
): HostPressureDismissal[] {
  return dismissals.filter((entry) => {
    if (entry.choice === "hide_1h" && entry.expiresAt !== null && nowMs >= entry.expiresAt) {
      return false;
    }
    if (entry.environmentId === environmentId && pressure.level === "calm") {
      return false;
    }
    return true;
  });
}

/**
 * Returns `true` when the compact sidebar warning icon should be visible.
 *
 * Auto-resurfaces if:
 * - the timed 1-hour dismissal expired,
 * - pressure escalated (e.g., `elevated` -> `severe`), or
 * - a new pressure kind appeared that was not present when dismissed.
 */
export function shouldShowHostPressure(
  dismissals: readonly HostPressureDismissal[],
  environmentId: EnvironmentId,
  pressure: HostPressure | null | undefined,
  nowMs: number,
): boolean {
  if (!pressure || pressure.level === "calm" || pressure.kinds.length === 0) {
    return false;
  }
  const entry = dismissals.find((d) => d.environmentId === environmentId);
  if (!entry) return true;

  if (entry.choice === "hide_1h" && entry.expiresAt !== null && nowMs >= entry.expiresAt) {
    return true;
  }
  if (LEVEL_RANK[pressure.level] > LEVEL_RANK[entry.level]) {
    return true;
  }
  const dismissedKinds = new Set(entry.kinds);
  for (const kind of pressure.kinds) {
    if (!dismissedKinds.has(kind)) return true;
  }
  return false;
}

export function dismissHostPressure(
  dismissals: readonly HostPressureDismissal[],
  environmentId: EnvironmentId,
  pressure: HostPressure,
  choice: HostPressureDismissChoice,
  nowMs: number,
): HostPressureDismissal[] {
  const withoutCurrent = dismissals.filter((d) => d.environmentId !== environmentId);
  const next: HostPressureDismissal = {
    environmentId,
    choice,
    dismissedAt: nowMs,
    expiresAt: choice === "hide_1h" ? nowMs + HOST_PRESSURE_ONE_HOUR_MS : null,
    level: pressure.level,
    kinds: [...pressure.kinds],
  };
  return [...withoutCurrent, next];
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= TIB) return `${(bytes / TIB).toFixed(1)} TiB`;
  if (bytes >= GIB) {
    const gib = bytes / GIB;
    return gib >= 100 ? `${gib.toFixed(0)} GiB` : `${gib.toFixed(1)} GiB`;
  }
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MiB`;
  if (bytes >= KIB) return `${Math.round(bytes / KIB)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function formatCpuPercent(cpuPercent: number): string {
  const clamped = clampPercent(cpuPercent);
  return `${clamped >= 10 ? Math.round(clamped) : clamped.toFixed(1)}%`;
}

export function formatMemoryUsage(
  usedBytes: number,
  totalBytes: number,
  usedPercent: number,
): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return "Unavailable";
  }
  return `${formatBytes(usedBytes)} / ${formatBytes(totalBytes)} (${Math.round(clampPercent(usedPercent))}%)`;
}

export function formatDiskFree(availableBytes: number, usedPercent: number): string {
  return `${formatBytes(availableBytes)} free (${Math.round(clampPercent(usedPercent))}% used)`;
}

export function formatLoadAverage(m1: number, m5: number, m15: number): string {
  const fmt = (n: number) => (Number.isFinite(n) && n >= 0 ? n.toFixed(2) : "0.00");
  return `${fmt(m1)} / ${fmt(m5)} / ${fmt(m15)}`;
}

export function pressureKindLabel(kind: HostPressureKind): string {
  switch (kind) {
    case "disk":
      return "Disk";
    case "memory":
      return "Memory";
    case "cpu":
      return "CPU";
  }
}

export function pressureBadgeVariant(
  level: HostPressureLevel,
): "secondary" | "outline" | "destructive" {
  switch (level) {
    case "severe":
      return "destructive";
    case "elevated":
      return "outline";
    case "calm":
      return "secondary";
  }
}

export function pressureBadgeLabel(level: HostPressureLevel): string {
  switch (level) {
    case "severe":
      return "Severe";
    case "elevated":
      return "Elevated";
    case "calm":
      return "Healthy";
  }
}

export function pressureBadgeToneClass(level: HostPressureLevel): string | undefined {
  switch (level) {
    case "elevated":
      return "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/35 dark:text-amber-300";
    case "calm":
      return "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300";
    case "severe":
      return undefined;
  }
}

export function pressureProgressIndicatorClass(level: HostPressureLevel): string {
  switch (level) {
    case "severe":
      return "bg-destructive";
    case "elevated":
      return "bg-amber-500";
    case "calm":
      return "bg-primary";
  }
}

export function pressureIndicatorTitle(pressure: HostPressure): string {
  if (pressure.level === "calm" || pressure.kinds.length === 0) {
    return "Host resources healthy";
  }
  const labels = pressure.kinds.map(pressureKindLabel).join(" & ");
  return pressure.level === "severe"
    ? `Severe ${labels} pressure`
    : `Elevated ${labels} pressure`;
}

export function metricPressureLevel(
  kind: HostPressureKind,
  sample: HostResourceSample,
): HostPressureLevel {
  switch (kind) {
    case "disk":
      if (sample.disk.totalBytes <= 0) return "calm";
      if (sample.disk.usedPercent >= 93 || sample.disk.availableBytes < 3 * GIB) return "severe";
      if (sample.disk.usedPercent >= 85 || sample.disk.availableBytes < 10 * GIB) return "elevated";
      return "calm";
    case "memory":
      if (sample.memoryUsedPercent >= 94) return "severe";
      if (sample.memoryUsedPercent >= 85) return "elevated";
      return "calm";
    case "cpu": {
      const loadRatio = sample.cpuCores > 0 ? sample.loadAvg1m / sample.cpuCores : 0;
      if (sample.cpuPercent >= 96 || loadRatio >= 2.5) return "severe";
      if (sample.cpuPercent >= 88 || loadRatio >= 1.5) return "elevated";
      return "calm";
    }
  }
}

export function formatSampleTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}
