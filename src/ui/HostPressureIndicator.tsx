import { cleanup, computed, effect, keymap, signal, Storage, Text, View } from "nsh";
import { Popover, Progress } from "nsh/base";
import { Badge, Separator } from "nsh-shadcn";

import type { EnvironmentId, HostPressure, HostResourceSample } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  HOST_PRESSURE_DISMISSALS_KEY,
  canDismissUntilClear,
  clampPercent,
  collectDistinctPressureKinds,
  collectStrainedMachines,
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
  pressureBadgeToneClass,
  pressureBadgeVariant,
  pressureKindLabel,
  pressureProgressIndicatorClass,
  pruneAllHostPressureDismissals,
  type HostPressureDismissChoice,
  type HostPressureDismissal,
  type StrainedHostMachine,
} from "./hostPressureLogic";
import { UiIcon, type IconName, HoverButton, HoverView } from "./icons";
import { UiTooltip } from "./primitives";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx
// - packages/client-runtime/src/hostPressureDismissals.ts

export interface HostPressureIndicatorProps {
  registry: ClientRegistry;
}

const INITIAL_POLL_DELAY_MS = 2_500;
const POLL_INTERVAL_MS = 20_000;
const CLOCK_TICK_MS = 60_000;

function PopoverMetricRow(props: {
  icon: IconName;
  label: string;
  value: string;
  detail?: string;
  percent: number;
  level: "calm" | "elevated" | "severe";
}) {
  return (
    <View class="gap-1">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name={props.icon} class="size-3 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-foreground">{props.label}</Text>
        </View>
        <Text class="font-mono text-[11px] tabular-nums text-foreground">{props.value}</Text>
      </View>
      <Progress
        value={clampPercent(props.percent)}
        accessibilityLabel={`${props.label} utilization`}
        class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        trackClass="h-full w-full"
        indicatorClass={pressureProgressIndicatorClass(props.level)}
      />
      <If when={props.detail !== undefined}>
        <Text class="text-[11px] text-muted-foreground">{props.detail}</Text>
      </If>
    </View>
  );
}

function SingleMachineDetails(props: { machine: StrainedHostMachine; title: string }) {
  const sample = computed<HostResourceSample>(() => props.machine.sample);
  const kinds = computed(() => props.machine.pressure.kinds);

  return (
    <View class="gap-2.5">
      <View class="gap-1">
        <View class="flex-row items-start justify-between gap-2">
          <Text class="min-w-0 flex-1 text-xs font-semibold text-foreground">{props.title}</Text>
          <Badge
            variant={pressureBadgeVariant(sample().pressure.level)}
            label={pressureBadgeLabel(sample().pressure.level)}
            class={pressureBadgeToneClass(sample().pressure.level)}
          />
        </View>
        {kinds().map((kind) => (
          <Text class="text-[11px] leading-snug text-muted-foreground">
            {hostPressureExplanation(kind)}
          </Text>
        ))}
      </View>

      <Separator />

      <View class="gap-2">
        <PopoverMetricRow
          icon="cpu"
          label="CPU"
          value={formatCpuPercent(sample().cpuPercent)}
          detail={`${sample().cpuCores} cores · Load ${formatLoadAverage(sample().loadAvg1m, sample().loadAvg5m, sample().loadAvg15m)}`}
          percent={sample().cpuPercent}
          level={metricPressureLevel("cpu", sample())}
        />
        <PopoverMetricRow
          icon="activity"
          label="Memory"
          value={formatMemoryUsage(
            sample().memoryUsedBytes,
            sample().memoryTotalBytes,
            sample().memoryUsedPercent,
          )}
          detail={
            sample().memoryTotalBytes > 0
              ? `${formatBytes(sample().memoryAvailableBytes)} free`
              : undefined
          }
          percent={sample().memoryUsedPercent}
          level={metricPressureLevel("memory", sample())}
        />
        <PopoverMetricRow
          icon="hardDrive"
          label="Disk"
          value={formatDiskFree(sample().disk.availableBytes, sample().disk.usedPercent)}
          detail={sample().disk.mountPath}
          percent={sample().disk.usedPercent}
          level={metricPressureLevel("disk", sample())}
        />
      </View>

      <Text class="text-[11px] text-muted-foreground">
        Active runs: <Text class="font-mono text-foreground">{sample().activeRuns}</Text>
      </Text>
    </View>
  );
}

function MultiMachineDetails(props: { machines: readonly StrainedHostMachine[]; title: string }) {
  const activeKinds = computed(() => collectDistinctPressureKinds(props.machines));
  const highest = computed(() => highestPressureLevel(props.machines));

  return (
    <View class="gap-2.5">
      <View class="gap-1">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-xs font-semibold text-foreground">{props.title}</Text>
          <Badge
            variant={pressureBadgeVariant(highest())}
            label={pressureBadgeLabel(highest())}
            class={pressureBadgeToneClass(highest())}
          />
        </View>
        {activeKinds().map((kind) => (
          <Text class="text-[11px] leading-snug text-muted-foreground">
            <Text class="font-medium text-foreground">{pressureKindLabel(kind)}: </Text>
            {hostPressureExplanation(kind)}
          </Text>
        ))}
      </View>

      <View class="gap-2">
        {props.machines.map((machine) => (
          <View
            testID={`host-pressure-machine-${machine.environmentId}`}
            class="gap-1 border-t border-border/60 pt-2"
          >
            <View class="flex-row items-center justify-between gap-2">
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {machine.label}
              </Text>
              <Badge
                variant={pressureBadgeVariant(machine.pressure.level)}
                label={machine.pressure.kinds.map(pressureKindLabel).join(" & ")}
                class={pressureBadgeToneClass(machine.pressure.level)}
              />
            </View>
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground">
              {formatMachineCompactMetrics(machine.sample)}
            </Text>
            <Text class="text-[11px] text-muted-foreground">
              Active runs: <Text class="font-mono text-foreground">{machine.sample.activeRuns}</Text>
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

export function HostPressureIndicator(props: HostPressureIndicatorProps) {
  const samplesByEnv = signal<Record<string, HostResourceSample>>({});
  const dismissals = signal<HostPressureDismissal[]>([]);
  const dismissalsLoaded = signal(false);
  const open = signal(false);
  const nowMs = signal(Date.now());
  let pollGeneration = 0;
  let activeController: AbortController | null = null;

  const persistDismissals = (next: HostPressureDismissal[]) => {
    dismissals.set(next);
    void Storage.setItem(HOST_PRESSURE_DISMISSALS_KEY, JSON.stringify(next)).catch(() => {
      // Ignore storage failures so dismissal still applies in memory.
    });
  };

  effect(() => {
    let cancelled = false;
    void Storage.getItem(HOST_PRESSURE_DISMISSALS_KEY)
      .then((raw) => {
        if (cancelled) return;
        dismissals.set(parseHostPressureDismissals(raw));
        dismissalsLoaded.set(true);
      })
      .catch(() => {
        if (!cancelled) dismissalsLoaded.set(true);
      });
    const clock = setInterval(() => nowMs.set(Date.now()), CLOCK_TICK_MS);
    cleanup(() => {
      cancelled = true;
      clearInterval(clock);
    });
  });

  const connectedEntries = computed(() =>
    props.registry
      .allEnvironmentEntries()
      .filter((entry) => entry.store.connectionState() === "connected"),
  );

  const connectedEnvKey = computed(() =>
    connectedEntries()
      .map((entry) => entry.environmentId)
      .sort()
      .join("\n"),
  );

  effect(() => {
    const key = connectedEnvKey();
    const connectedIds = new Set(key === "" ? [] : key.split("\n"));

    activeController?.abort();
    activeController = null;
    pollGeneration += 1;

    // Immediately drop disconnected environments so stale warnings never linger.
    samplesByEnv.update((prev) => {
      let changed = false;
      const next: Record<string, HostResourceSample> = {};
      for (const [id, sample] of Object.entries(prev)) {
        if (connectedIds.has(id)) {
          next[id] = sample;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    if (connectedIds.size === 0) {
      open.set(false);
      return;
    }

    const fetchAll = async () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const gen = ++pollGeneration;
      const targets = props.registry
        .allEnvironmentEntries()
        .filter((entry) => entry.store.connectionState() === "connected");
      if (targets.length === 0) return;

      const settled = await Promise.allSettled(
        targets.map(async (entry) => ({
          environmentId: entry.environmentId,
          response: await props.registry.getHostResources(entry.environmentId, {
            signal: controller.signal,
          }),
        })),
      );
      if (gen !== pollGeneration || controller.signal.aborted) return;

      const updates: Record<string, HostResourceSample> = {};
      const pressures: Record<string, HostPressure> = {};
      for (const result of settled) {
        if (result.status === "fulfilled") {
          const { environmentId, response } = result.value;
          updates[environmentId] = response.current;
          pressures[environmentId] = response.current.pressure;
        }
      }

      if (Object.keys(updates).length > 0) {
        samplesByEnv.update((prev) => ({ ...prev, ...updates }));
        const now = Date.now();
        nowMs.set(now);
        const currentDismissals = dismissals();
        const pruned = pruneAllHostPressureDismissals(currentDismissals, pressures, now);
        if (pruned.length !== currentDismissals.length) {
          persistDismissals(pruned);
        }
      }
    };

    const initialTimer = setTimeout(() => {
      void fetchAll();
    }, INITIAL_POLL_DELAY_MS);
    const timer = setInterval(() => {
      void fetchAll();
    }, POLL_INTERVAL_MS);

    cleanup(() => {
      clearTimeout(initialTimer);
      clearInterval(timer);
      activeController?.abort();
    });
  });

  const strained = computed<StrainedHostMachine[]>(() => {
    if (!dismissalsLoaded()) return [];
    const samples = samplesByEnv();
    const candidates: StrainedHostMachine[] = [];
    for (const entry of connectedEntries()) {
      const sample = samples[entry.environmentId];
      if (!sample) continue;
      candidates.push({
        environmentId: entry.environmentId,
        label: entry.saved.displayName,
        sample,
        pressure: sample.pressure,
      });
    }
    return collectStrainedMachines(candidates, dismissals(), nowMs());
  });

  const visible = computed(() => strained().length > 0);
  const only = computed(() => (strained().length === 1 ? strained()[0]! : null));
  const title = computed(() => multiMachinePressureTitle(strained()));
  const isSevere = computed(() => highestPressureLevel(strained()) === "severe");
  const showUntilClear = computed(() => canDismissUntilClear(strained()));

  effect(() => {
    if (!visible() && open()) {
      open.set(false);
    }
  });

  effect(() => {
    if (!open()) return;
    const unbind = keymap.bind("escape", () => open.set(false), {
      when: "always",
      overFocused: true,
      repeat: false,
    });
    return () => unbind();
  });

  const handleDismiss = (choice: HostPressureDismissChoice) => {
    const current = strained();
    if (current.length === 0) return;
    const next = dismissStrainedMachines(dismissals(), current, choice, Date.now());
    persistDismissals(next);
    open.set(false);
  };

  return (
    <If when={visible()}>
      <View class="shrink-0 ml-auto" testID="sidebar-host-pressure">
        <UiTooltip
          text={title()}
          side="top"
          align="end"
          open={open() ? false : null}
          trigger={
            <Popover
              open={open()}
              onOpenChange={({ open: nextOpen }) => open.set(nextOpen)}
              placement="top"
              align="end"
              offset={6}
              margin={8}
              popupClass="w-80 overflow-hidden rounded-xl border border-border/80 bg-popover p-3 text-popover-foreground shadow-xl"
              trigger={
                <HoverView
                  role="button"
                  focusable
                  testID="sidebar-host-pressure-trigger"
                  accessibilityLabel={title()}
                  accessibilityState={{ expanded: open() }}
                  class="size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                  classList={{
                    "bg-destructive/15": isSevere(),
                    "bg-amber-500/15": !isSevere(),
                  }}
                >
                  <UiIcon
                    name="alertTriangle"
                    class={
                      isSevere()
                        ? "size-3.5 shrink-0 tint-destructive"
                        : "size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                    }
                  />
                </HoverView>
              }
            >
              <View class="gap-2.5" testID="sidebar-host-pressure-popover">
                <If
                  when={only()}
                  else={<MultiMachineDetails machines={strained()} title={title()} />}
                >
                  {(machine) => <SingleMachineDetails machine={machine()} title={title()} />}
                </If>

                <View class="border-t border-border/60 pt-2 gap-1">
                  <Text class="text-[11px] font-medium text-muted-foreground">
                    Dismiss notice
                  </Text>
                  <View class="-mx-1 gap-0.5">
                    <If when={showUntilClear()}>
                      <HoverButton
                        size="sm"
                        variant="ghost"
                        label="Until it clears"
                        leading={<UiIcon name="checkCircle" class="size-3.5 shrink-0 tint-muted-foreground" />}
                        class="h-7 w-full justify-start text-xs"
                        onPress={() => handleDismiss("hide_until_clear")}
                        testID="host-pressure-hide-until-clear"
                      />
                    </If>
                    <HoverButton
                      size="sm"
                      variant="ghost"
                      label="For 1 hour"
                      leading={<UiIcon name="clock" class="size-3.5 shrink-0 tint-muted-foreground" />}
                      class="h-7 w-full justify-start text-xs"
                      onPress={() => handleDismiss("hide_1h")}
                      testID="host-pressure-hide-1h"
                    />
                    <HoverButton
                      size="sm"
                      variant="ghost"
                      label="Until tomorrow"
                      leading={<UiIcon name="calendar" class="size-3.5 shrink-0 tint-muted-foreground" />}
                      class="h-7 w-full justify-start text-xs"
                      onPress={() => handleDismiss("tomorrow")}
                      testID="host-pressure-hide-tomorrow"
                    />
                  </View>
                </View>
              </View>
            </Popover>
          }
        />
      </View>
    </If>
  );
}
