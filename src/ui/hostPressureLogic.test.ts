import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, HostPressure, HostResourceSample } from "../contracts";
import {
  HOST_PRESSURE_ONE_HOUR_MS,
  canDismissUntilClear,
  collectDistinctPressureKinds,
  collectStrainedMachines,
  dismissHostPressure,
  dismissStrainedMachines,
  formatBytes,
  formatCpuPercent,
  formatDiskFree,
  formatLoadAverage,
  formatMachineCompactMetrics,
  formatMemoryUsage,
  highestPressureLevel,
  hostPressureExplanation,
  metricPressureLevel,
  multiMachinePressureTitle,
  parseHostPressureDismissals,
  pressureBadgeLabel,
  pressureBadgeVariant,
  pressureIndicatorTitle,
  pruneAllHostPressureDismissals,
  pruneHostPressureDismissals,
  shouldShowHostPressure,
  tomorrowMorningMs,
  type StrainedHostMachine,
} from "./hostPressureLogic";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const GIB = 1024 * 1024 * 1024;

function makePressure(partial: Partial<HostPressure> = {}): HostPressure {
  return {
    level: "elevated",
    kinds: ["memory"],
    summary: "Memory usage elevated (88% used)",
    sampledAt: "2026-12-25T09:00:00.000Z",
    ...partial,
  };
}

function makeSample(partial: Partial<HostResourceSample> = {}): HostResourceSample {
  return {
    sampledAt: "2026-12-25T09:00:00.000Z",
    cpuPercent: 25,
    cpuCores: 8,
    loadAvg1m: 1.2,
    loadAvg5m: 1.0,
    loadAvg15m: 0.8,
    memoryTotalBytes: 16 * GIB,
    memoryUsedBytes: 8 * GIB,
    memoryAvailableBytes: 8 * GIB,
    memoryUsedPercent: 50,
    disk: {
      mountPath: "/data",
      totalBytes: 200 * GIB,
      availableBytes: 100 * GIB,
      usedBytes: 100 * GIB,
      usedPercent: 50,
    },
    activeRuns: 2,
    pressure: makePressure({ level: "calm", kinds: [], summary: null }),
    ...partial,
  };
}

describe("hostPressureLogic", () => {
  test("never shows indicator when pressure is calm or has no kinds", () => {
    expect(
      shouldShowHostPressure([], ENV_A, makePressure({ level: "calm", kinds: [] }), 1000),
    ).toBe(false);
    expect(
      shouldShowHostPressure([], ENV_A, makePressure({ level: "elevated", kinds: [] }), 1000),
    ).toBe(false);
    expect(shouldShowHostPressure([], ENV_A, null, 1000)).toBe(false);
  });

  test("hide_1h hides until expiry and auto-resurfaces afterwards", () => {
    const start = 1_000_000;
    const pressure = makePressure({ level: "elevated", kinds: ["disk"] });
    const dismissals = dismissHostPressure([], ENV_A, pressure, "hide_1h", start);

    expect(shouldShowHostPressure(dismissals, ENV_A, pressure, start + 1000)).toBe(false);
    expect(
      shouldShowHostPressure(dismissals, ENV_A, pressure, start + HOST_PRESSURE_ONE_HOUR_MS - 1),
    ).toBe(false);
    expect(
      shouldShowHostPressure(dismissals, ENV_A, pressure, start + HOST_PRESSURE_ONE_HOUR_MS),
    ).toBe(true);
    // Does not affect another environment.
    expect(shouldShowHostPressure(dismissals, ENV_B, pressure, start + 1000)).toBe(true);
  });

  test("auto-resurfaces when severity escalates or a new pressure kind appears", () => {
    const start = 1_000_000;
    const initial = makePressure({ level: "elevated", kinds: ["memory"] });
    const dismissals = dismissHostPressure([], ENV_A, initial, "hide_until_clear", start);

    expect(shouldShowHostPressure(dismissals, ENV_A, initial, start + 5_000_000)).toBe(false);
    // Escalation elevated -> severe.
    expect(
      shouldShowHostPressure(
        dismissals,
        ENV_A,
        makePressure({ level: "severe", kinds: ["memory"] }),
        start + 5000,
      ),
    ).toBe(true);
    // New pressure kind (`cpu` added).
    expect(
      shouldShowHostPressure(
        dismissals,
        ENV_A,
        makePressure({ level: "elevated", kinds: ["memory", "cpu"] }),
        start + 5000,
      ),
    ).toBe(true);
  });

  test("prunes cleared hide_until_clear and expired hide_1h dismissals", () => {
    const start = 1_000_000;
    const d1 = dismissHostPressure(
      [],
      ENV_A,
      makePressure({ level: "elevated", kinds: ["memory"] }),
      "hide_until_clear",
      start,
    );
    const d2 = dismissHostPressure(
      d1,
      ENV_B,
      makePressure({ level: "elevated", kinds: ["disk"] }),
      "hide_1h",
      start,
    );

    const prunedCalm = pruneHostPressureDismissals(
      d2,
      ENV_A,
      makePressure({ level: "calm", kinds: [] }),
      start + 1000,
    );
    expect(prunedCalm.map((d) => d.environmentId)).toEqual([ENV_B]);

    const prunedExpired = pruneHostPressureDismissals(
      d2,
      ENV_A,
      makePressure({ level: "elevated", kinds: ["memory"] }),
      start + HOST_PRESSURE_ONE_HOUR_MS,
    );
    expect(prunedExpired.map((d) => d.environmentId)).toEqual([ENV_A]);
  });

  test("parses persisted dismissals safely", () => {
    expect(parseHostPressureDismissals("not json")).toEqual([]);
    expect(parseHostPressureDismissals(null)).toEqual([]);
    const raw = JSON.stringify([
      {
        environmentId: "env-1",
        choice: "hide_1h",
        dismissedAt: 100,
        expiresAt: 3600100,
        level: "elevated",
        kinds: ["disk", "invalid"],
      },
      { environmentId: "", choice: "hide_1h" },
      { environmentId: "env-2", choice: "bad_choice", dismissedAt: 1, expiresAt: null, level: "calm", kinds: [] },
    ]);
    const parsed = parseHostPressureDismissals(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.environmentId).toBe("env-1");
    expect(parsed[0]?.kinds).toEqual(["disk"]);
  });

  test("formats metrics, badges, titles, and per-metric pressure levels", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512 * 1024 * 1024)).toBe("512 MiB");
    expect(formatBytes(12.4 * GIB)).toBe("12.4 GiB");
    expect(formatBytes(250 * GIB)).toBe("250 GiB");
    expect(formatCpuPercent(4.26)).toBe("4.3%");
    expect(formatCpuPercent(88.4)).toBe("88%");
    expect(formatMemoryUsage(8 * GIB, 16 * GIB, 50)).toBe("8.0 GiB / 16.0 GiB (50%)");
    expect(formatMemoryUsage(0, 0, 0)).toBe("Unavailable");
    expect(formatDiskFree(9.5 * GIB, 88)).toBe("9.5 GiB free (88% used)");
    expect(formatLoadAverage(1.234, 0.5, 0.25)).toBe("1.23 / 0.50 / 0.25");

    expect(pressureBadgeVariant("calm")).toBe("secondary");
    expect(pressureBadgeVariant("elevated")).toBe("outline");
    expect(pressureBadgeVariant("severe")).toBe("destructive");
    expect(pressureBadgeLabel("calm")).toBe("Healthy");
    expect(pressureIndicatorTitle(makePressure({ level: "severe", kinds: ["disk", "memory"] }))).toBe(
      "Severe Disk & Memory pressure",
    );

    const sample = makeSample({
      cpuPercent: 97,
      memoryUsedPercent: 86,
      disk: {
        mountPath: "/",
        totalBytes: 100 * GIB,
        availableBytes: 8 * GIB,
        usedBytes: 92 * GIB,
        usedPercent: 92,
      },
    });
    expect(metricPressureLevel("cpu", sample)).toBe("severe");
    expect(metricPressureLevel("memory", sample)).toBe("elevated");
    expect(metricPressureLevel("disk", sample)).toBe("elevated");
  });

  test("supports tomorrow dismissal expiring at 9:00 AM next local day", () => {
    const start = new Date(2026, 11, 25, 17, 30, 0, 0).getTime();
    const expectedTomorrow = new Date(2026, 11, 26, 9, 0, 0, 0).getTime();
    expect(tomorrowMorningMs(start)).toBe(expectedTomorrow);

    const pressure = makePressure({ level: "elevated", kinds: ["disk"] });
    const dismissals = dismissHostPressure([], ENV_A, pressure, "tomorrow", start);
    expect(dismissals[0]?.expiresAt).toBe(expectedTomorrow);

    expect(shouldShowHostPressure(dismissals, ENV_A, pressure, expectedTomorrow - 1)).toBe(false);
    expect(shouldShowHostPressure(dismissals, ENV_A, pressure, expectedTomorrow)).toBe(true);

    // Persists and parses cleanly.
    const reparsed = parseHostPressureDismissals(JSON.stringify(dismissals));
    expect(reparsed).toHaveLength(1);
    expect(reparsed[0]?.choice).toBe("tomorrow");
    expect(reparsed[0]?.expiresAt).toBe(expectedTomorrow);
  });

  test("aggregates, sorts, dismisses, and auto-resurfaces multiple strained machines", () => {
    const start = 1_000_000;
    const diskPressure = makePressure({ level: "elevated", kinds: ["disk"] });
    const severeMem = makePressure({ level: "severe", kinds: ["memory", "cpu"] });
    const calmPressure = makePressure({ level: "calm", kinds: [] });

    const candidates: StrainedHostMachine[] = [
      {
        environmentId: ENV_A,
        label: "Zebra VPS",
        sample: makeSample({
          disk: {
            mountPath: "/data",
            totalBytes: 100 * GIB,
            availableBytes: 6 * GIB,
            usedBytes: 94 * GIB,
            usedPercent: 94,
          },
          memoryUsedPercent: 60,
          cpuPercent: 45,
          pressure: diskPressure,
        }),
        pressure: diskPressure,
      },
      {
        environmentId: ENV_B,
        label: "Alpha Mac",
        sample: makeSample({
          memoryUsedPercent: 95,
          cpuPercent: 92,
          pressure: severeMem,
        }),
        pressure: severeMem,
      },
      {
        environmentId: "env-c" as EnvironmentId,
        label: "Calm Node",
        sample: makeSample({ pressure: calmPressure }),
        pressure: calmPressure,
      },
    ];

    const strained = collectStrainedMachines(candidates, [], start);
    // Severe sorts first, calm omitted.
    expect(strained.map((m) => m.environmentId)).toEqual([ENV_B, ENV_A]);
    expect(highestPressureLevel(strained)).toBe("severe");
    expect(collectDistinctPressureKinds(strained)).toEqual(["disk", "memory", "cpu"]);
    expect(multiMachinePressureTitle(strained)).toBe("2 machines under pressure");
    expect(multiMachinePressureTitle([strained[1]!])).toBe("Elevated Disk pressure on Zebra VPS");
    expect(hostPressureExplanation("disk").length).toBeGreaterThan(0);
    expect(canDismissUntilClear(strained)).toBe(true);
    expect(formatMachineCompactMetrics(strained[0]!.sample)).toContain("RAM 95%");
    expect(formatMachineCompactMetrics(strained[1]!.sample)).toContain("Disk 94% · 6.0 GiB free");

    // Dismissing all currently shown strained machines hides both.
    const dismissed = dismissStrainedMachines([], strained, "hide_until_clear", start);
    expect(collectStrainedMachines(candidates, dismissed, start + 5000)).toEqual([]);

    // Escalation on ENV_A resurfaces only ENV_A.
    const escalated = candidates.map((m) =>
      m.environmentId === ENV_A
        ? { ...m, pressure: makePressure({ level: "severe", kinds: ["disk"] }) }
        : m,
    );
    expect(
      collectStrainedMachines(escalated, dismissed, start + 5000).map((m) => m.environmentId),
    ).toEqual([ENV_A]);

    // A brand new strained machine resurfaces immediately.
    const withNewMachine: StrainedHostMachine[] = [
      ...candidates,
      {
        environmentId: "env-d" as EnvironmentId,
        label: "New Runner",
        sample: makeSample({ pressure: makePressure({ level: "elevated", kinds: ["cpu"] }) }),
        pressure: makePressure({ level: "elevated", kinds: ["cpu"] }),
      },
    ];
    expect(
      collectStrainedMachines(withNewMachine, dismissed, start + 5000).map((m) => m.environmentId),
    ).toEqual(["env-d"]);

    // Pruning clears hide_until_clear for ENV_A once it reports calm, preserving ENV_B.
    const pruned = pruneAllHostPressureDismissals(
      dismissed,
      { [ENV_A]: calmPressure, [ENV_B]: severeMem },
      start + 5000,
    );
    expect(pruned.map((d) => d.environmentId)).toEqual([ENV_B]);
  });
});
