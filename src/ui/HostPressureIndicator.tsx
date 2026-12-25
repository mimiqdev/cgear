import { cleanup, computed, effect, keymap, signal, Storage, Text, View } from "nsh";
import { Popover, Progress } from "nsh/base";
import { Badge, Button, Separator } from "nsh-shadcn";

import type { EnvironmentId, HostResourcesResponse } from "../contracts";
import type { ClientRegistry, ConnectionState } from "../runtime";
import {
  HOST_PRESSURE_DISMISSALS_KEY,
  clampPercent,
  dismissHostPressure,
  formatBytes,
  formatCpuPercent,
  formatDiskFree,
  formatLoadAverage,
  formatMemoryUsage,
  metricPressureLevel,
  parseHostPressureDismissals,
  pressureBadgeLabel,
  pressureBadgeToneClass,
  pressureBadgeVariant,
  pressureIndicatorTitle,
  pressureProgressIndicatorClass,
  pruneHostPressureDismissals,
  shouldShowHostPressure,
  type HostPressureDismissChoice,
  type HostPressureDismissal,
} from "./hostPressureLogic";
import { UiIcon, type IconName } from "./icons";
import { UiTooltip } from "./primitives";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx

export interface HostPressureIndicatorProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  connectionState: ConnectionState;
}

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

export function HostPressureIndicator(props: HostPressureIndicatorProps) {
  const resources = signal<HostResourcesResponse | null>(null);
  const dismissals = signal<HostPressureDismissal[]>([]);
  const dismissalsLoaded = signal(false);
  const open = signal(false);
  const nowMs = signal(Date.now());
  let requestSeq = 0;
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

  effect(() => {
    const envId = props.environmentId;
    const connected = props.connectionState === "connected";

    activeController?.abort();
    activeController = null;
    requestSeq += 1;

    if (envId === null || !connected) {
      resources.set(null);
      open.set(false);
      return;
    }

    const fetchSample = async () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const seq = ++requestSeq;
      try {
        const snapshot = await props.registry.getHostResources(envId, {
          signal: controller.signal,
        });
        if (seq !== requestSeq || props.environmentId !== envId) return;
        resources.set(snapshot);
        const now = Date.now();
        nowMs.set(now);
        const currentDismissals = dismissals();
        const pruned = pruneHostPressureDismissals(
          currentDismissals,
          envId,
          snapshot.current.pressure,
          now,
        );
        if (pruned.length !== currentDismissals.length) {
          persistDismissals(pruned);
        }
      } catch {
        // Silent background polling: transient failures leave the last state intact.
      }
    };

    void fetchSample();
    const timer = setInterval(() => {
      void fetchSample();
    }, POLL_INTERVAL_MS);

    cleanup(() => {
      clearInterval(timer);
      activeController?.abort();
    });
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

  const sample = computed(() => resources()?.current ?? null);

  const visible = computed(() => {
    if (props.connectionState !== "connected" || props.environmentId === null) return false;
    if (!dismissalsLoaded()) return false;
    const current = sample();
    if (!current) return false;
    return shouldShowHostPressure(
      dismissals(),
      props.environmentId,
      current.pressure,
      nowMs(),
    );
  });

  const title = computed(() => {
    const current = sample();
    return current ? pressureIndicatorTitle(current.pressure) : "Host resources healthy";
  });

  const isSevere = computed(() => sample()?.pressure.level === "severe");

  const handleDismiss = (choice: HostPressureDismissChoice) => {
    const envId = props.environmentId;
    const current = sample();
    if (envId === null || !current) return;
    const next = dismissHostPressure(
      dismissals(),
      envId,
      current.pressure,
      choice,
      Date.now(),
    );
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
              popupClass="w-72 overflow-hidden rounded-xl border border-border/80 bg-popover p-3 text-popover-foreground shadow-xl"
              trigger={
                <View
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
                </View>
              }
            >
              <If when={sample()}>
                {(current) => (
                  <View class="gap-2.5" testID="sidebar-host-pressure-popover">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="min-w-0 flex-1 text-xs font-semibold text-foreground">
                        {title()}
                      </Text>
                      <Badge
                        variant={pressureBadgeVariant(current().pressure.level)}
                        label={pressureBadgeLabel(current().pressure.level)}
                        class={pressureBadgeToneClass(current().pressure.level)}
                      />
                    </View>

                    <If when={current().pressure.summary !== null}>
                      <Text class="text-[11px] leading-snug text-muted-foreground">
                        {current().pressure.summary}
                      </Text>
                    </If>

                    <Separator />

                    <View class="gap-2">
                      <PopoverMetricRow
                        icon="cpu"
                        label="CPU"
                        value={formatCpuPercent(current().cpuPercent)}
                        detail={`${current().cpuCores} cores · Load ${formatLoadAverage(current().loadAvg1m, current().loadAvg5m, current().loadAvg15m)}`}
                        percent={current().cpuPercent}
                        level={metricPressureLevel("cpu", current())}
                      />
                      <PopoverMetricRow
                        icon="activity"
                        label="Memory"
                        value={formatMemoryUsage(
                          current().memoryUsedBytes,
                          current().memoryTotalBytes,
                          current().memoryUsedPercent,
                        )}
                        detail={
                          current().memoryTotalBytes > 0
                            ? `${formatBytes(current().memoryAvailableBytes)} free`
                            : undefined
                        }
                        percent={current().memoryUsedPercent}
                        level={metricPressureLevel("memory", current())}
                      />
                      <PopoverMetricRow
                        icon="hardDrive"
                        label="Disk"
                        value={formatDiskFree(
                          current().disk.availableBytes,
                          current().disk.usedPercent,
                        )}
                        detail={current().disk.mountPath}
                        percent={current().disk.usedPercent}
                        level={metricPressureLevel("disk", current())}
                      />
                    </View>

                    <Text class="text-[11px] text-muted-foreground">
                      Active runs: <Text class="font-mono text-foreground">{current().activeRuns}</Text>
                    </Text>

                    <Separator />

                    <View class="gap-1">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        Dismiss notice
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          label="Hide for 1h"
                          class="h-7 flex-1 text-xs"
                          onPress={() => handleDismiss("hide_1h")}
                          testID="host-pressure-hide-1h"
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          label="Hide until clear"
                          class="h-7 flex-1 text-xs"
                          onPress={() => handleDismiss("hide_until_clear")}
                          testID="host-pressure-hide-until-clear"
                        />
                      </View>
                    </View>
                  </View>
                )}
              </If>
            </Popover>
          }
        />
      </View>
    </If>
  );
}
