import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Progress } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type { EnvironmentId, HostResourceSample, HostResourcesResponse } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  clampPercent,
  formatBytes,
  formatCpuPercent,
  formatDiskFree,
  formatLoadAverage,
  formatMemoryUsage,
  formatSampleTime,
  metricPressureLevel,
  pressureBadgeLabel,
  pressureBadgeToneClass,
  pressureBadgeVariant,
  pressureProgressIndicatorClass,
} from "./hostPressureLogic";
import { UiIcon, type IconName } from "./icons";
import { UiButton, UiSelect } from "./primitives";
import { describeError, formatHostPort } from "./logic";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/ResourceTelemetryDiagnostics.tsx

export interface HostResourcesCardProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open?: boolean;
}

const POLL_INTERVAL_MS = 15_000;

function ResourceMeterRow(props: {
  icon: IconName;
  label: string;
  valueText: string;
  detailText: string;
  percent: number;
  level: "calm" | "elevated" | "severe";
  testID: string;
}) {
  return (
    <View testID={props.testID} class="gap-2 px-6 py-3.5">
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-row items-center gap-2">
          <UiIcon name={props.icon} class="size-4 shrink-0 tint-muted-foreground" />
          <Text class="text-sm font-medium text-foreground">{props.label}</Text>
        </View>
        <Text class="font-mono text-sm font-medium tabular-nums text-foreground">
          {props.valueText}
        </Text>
      </View>
      <Progress
        value={clampPercent(props.percent)}
        accessibilityLabel={`${props.label} utilization`}
        class="h-2 w-full overflow-hidden rounded-full bg-muted"
        trackClass="h-full w-full"
        indicatorClass={pressureProgressIndicatorClass(props.level)}
      />
      <Text class="text-xs text-muted-foreground">{props.detailText}</Text>
    </View>
  );
}

export function HostResourcesCard(props: HostResourcesCardProps) {
  const selectedEnvId = signal<EnvironmentId | null>(props.environmentId);
  const data = signal<HostResourcesResponse | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  let lastPropEnvId: EnvironmentId | null = props.environmentId;
  let lastActiveEnvId: EnvironmentId | null = null;
  let requestSeq = 0;
  let activeController: AbortController | null = null;

  const envEntries = computed(() => props.registry.allEnvironmentEntries());
  const environments = computed(() => envEntries().map((entry) => entry.saved));

  effect(() => {
    const propEnvId = props.environmentId;
    if (propEnvId !== lastPropEnvId) {
      lastPropEnvId = propEnvId;
      selectedEnvId.set(propEnvId);
    }
  });

  const effectiveEnvId = computed<EnvironmentId | null>(() => {
    const list = environments();
    const chosen = selectedEnvId();
    if (chosen !== null && list.some((env) => env.environmentId === chosen)) {
      return chosen;
    }
    if (
      props.environmentId !== null &&
      list.some((env) => env.environmentId === props.environmentId)
    ) {
      return props.environmentId;
    }
    return list[0]?.environmentId ?? null;
  });

  const environmentSelectItems = computed(() =>
    envEntries().map((entry) => ({
      value: entry.saved.environmentId,
      title:
        entry.store.connectionState() === "connected"
          ? entry.saved.displayName
          : `${entry.saved.displayName} (Offline)`,
    })),
  );

  const isConnected = computed(() => {
    const envId = effectiveEnvId();
    if (envId === null) return false;
    const entry = envEntries().find((e) => e.environmentId === envId);
    return entry?.store.connectionState() === "connected";
  });

  const refresh = async (opts?: { silent?: boolean }) => {
    const envId = effectiveEnvId();
    if (envId === null || !isConnected()) {
      return;
    }
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const seq = ++requestSeq;
    if (!opts?.silent) loading.set(true);
    error.set(null);
    try {
      const response = await props.registry.getHostResources(envId, {
        signal: controller.signal,
      });
      if (seq !== requestSeq || effectiveEnvId() !== envId) return;
      data.set(response);
    } catch (err) {
      if (controller.signal.aborted || seq !== requestSeq) return;
      error.set(describeError(err));
    } finally {
      if (seq === requestSeq) loading.set(false);
    }
  };

  effect(() => {
    const envId = effectiveEnvId();
    const connected = isConnected();
    const open = props.open ?? true;

    activeController?.abort();
    activeController = null;
    requestSeq += 1;

    if (envId !== lastActiveEnvId) {
      lastActiveEnvId = envId;
      data.set(null);
      error.set(null);
      loading.set(false);
    }

    if (envId === null) {
      data.set(null);
      error.set(null);
      loading.set(false);
      return;
    }
    if (!connected || !open) {
      return;
    }
    void refresh({ silent: data() !== null });
    const timer = setInterval(() => {
      void refresh({ silent: true });
    }, POLL_INTERVAL_MS);
    cleanup(() => {
      clearInterval(timer);
      activeController?.abort();
    });
  });

  const current = computed<HostResourceSample | null>(() => data()?.current ?? null);
  const historyCount = computed(() => data()?.history.length ?? 0);
  const activeEnv = computed(() => {
    const envId = effectiveEnvId();
    if (envId === null) return null;
    return environments().find((entry) => entry.environmentId === envId) ?? null;
  });

  return (
    <Card
      testID="settings-host-resources-card"
      class="gap-0 overflow-hidden border border-border/50 bg-card/50 pb-0 shadow-none"
    >
      <CardHeader class="gap-1.5 pb-4">
        <View class="flex-row flex-wrap items-center gap-2">
          <CardTitle>Host Resources</CardTitle>
          <If when={environments().length === 1 && activeEnv() !== null}>
            <Badge
              variant="secondary"
              label={activeEnv()!.displayName}
              testID="host-resources-environment-badge"
            />
          </If>
          <If when={current() !== null}>
            <Badge
              variant={pressureBadgeVariant(current()!.pressure.level)}
              label={pressureBadgeLabel(current()!.pressure.level)}
              class={pressureBadgeToneClass(current()!.pressure.level)}
              testID="host-resources-pressure-badge"
            />
          </If>
        </View>
        <CardDescription>
          {activeEnv()
            ? `Live CPU, memory, and disk telemetry sampled on ${activeEnv()!.displayName} (${formatHostPort(activeEnv()!)}).`
            : "Live CPU, memory, and disk telemetry sampled on the connected host."}
        </CardDescription>
        <CardAction>
          <View class="flex-row items-center gap-2">
            <If when={environments().length > 1}>
              <UiSelect
                items={environmentSelectItems()}
                value={effectiveEnvId()}
                size="sm"
                onValueChange={({ value }) => {
                  if (value !== null) {
                    selectedEnvId.set(value as EnvironmentId);
                  }
                }}
                placeholder="Select machine"
                accessibilityLabel="Host resources environment"
                testID="host-resources-environment-select"
                class="w-[180px]"
              />
            </If>
            <UiButton
              size="sm"
              variant="secondary"
              label={loading() ? "Refreshing…" : "Refresh"}
              disabled={!isConnected() || loading()}
              leading={
                loading()
                  ? <Spinner class="size-3.5" />
                  : <UiIcon name="refresh" class="size-3.5 shrink-0 tint-foreground" />
              }
              onPress={() => void refresh()}
              testID="host-resources-refresh"
            />
          </View>
        </CardAction>
      </CardHeader>

      <Separator class="bg-border/50" />

      <If when={effectiveEnvId() === null}>
        <CardContent class="py-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UiIcon name="server" class="size-4 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>No environment selected</EmptyTitle>
              <EmptyDescription>
                Connect to a server to inspect live CPU, memory, and disk metrics.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      </If>

      <If when={effectiveEnvId() !== null && error() !== null}>
        <CardContent class="pt-4">
          <Alert variant="destructive">
            <AlertDescription>{error()}</AlertDescription>
          </Alert>
        </CardContent>
      </If>

      <If when={effectiveEnvId() !== null && current() === null && loading()}>
        <CardContent class="flex-row items-center justify-center gap-2 py-8">
          <Spinner class="size-4" />
          <Text class="text-sm text-muted-foreground">Sampling host resources…</Text>
        </CardContent>
      </If>

      <If when={effectiveEnvId() !== null && current() === null && !loading() && error() === null}>
        <CardContent class="py-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UiIcon name="activity" class="size-4 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{isConnected() ? "Waiting for telemetry" : "Disconnected"}</EmptyTitle>
              <EmptyDescription>
                {isConnected()
                  ? "Click Refresh to sample host resource usage."
                  : "Reconnect to the server to view live resource telemetry."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      </If>

      <If when={current()}>
        {(sample) => (
          <View>
            <If when={sample().pressure.summary !== null}>
              <View class="px-6 py-3.5">
                <Alert
                  variant={sample().pressure.level === "severe" ? "destructive" : "default"}
                  testID="host-resources-pressure-alert"
                >
                  <AlertDescription>{sample().pressure.summary}</AlertDescription>
                </Alert>
              </View>
              <Separator class="bg-border/50" />
            </If>

            <ResourceMeterRow
              icon="cpu"
              label="CPU"
              valueText={formatCpuPercent(sample().cpuPercent)}
              detailText={`${sample().cpuCores} ${sample().cpuCores === 1 ? "core" : "cores"} · Load avg ${formatLoadAverage(sample().loadAvg1m, sample().loadAvg5m, sample().loadAvg15m)}`}
              percent={sample().cpuPercent}
              level={metricPressureLevel("cpu", sample())}
              testID="host-resources-cpu"
            />

            <Separator class="bg-border/50" />

            <ResourceMeterRow
              icon="activity"
              label="Memory"
              valueText={formatMemoryUsage(
                sample().memoryUsedBytes,
                sample().memoryTotalBytes,
                sample().memoryUsedPercent,
              )}
              detailText={
                sample().memoryTotalBytes > 0
                  ? `${formatBytes(sample().memoryAvailableBytes)} available`
                  : "Memory metrics unavailable on this platform"
              }
              percent={sample().memoryUsedPercent}
              level={metricPressureLevel("memory", sample())}
              testID="host-resources-memory"
            />

            <Separator class="bg-border/50" />

            <ResourceMeterRow
              icon="hardDrive"
              label="Disk"
              valueText={formatDiskFree(sample().disk.availableBytes, sample().disk.usedPercent)}
              detailText={
                sample().disk.totalBytes > 0
                  ? `${formatBytes(sample().disk.usedBytes)} / ${formatBytes(sample().disk.totalBytes)} at ${sample().disk.mountPath}`
                  : "Disk metrics unavailable"
              }
              percent={sample().disk.usedPercent}
              level={metricPressureLevel("disk", sample())}
              testID="host-resources-disk"
            />

            <Separator class="bg-border/50" />

            <View class="flex-row flex-wrap items-center justify-between gap-4 px-6 py-3">
              <View class="flex-row items-center gap-4">
                <Text class="text-xs text-muted-foreground">
                  Active runs: <Text class="font-mono text-foreground">{sample().activeRuns}</Text>
                </Text>
                <Text class="text-xs text-muted-foreground">
                  Samples: <Text class="font-mono text-foreground">{historyCount()}</Text>
                </Text>
              </View>
              <Text class="font-mono text-xs text-muted-foreground">
                Updated {formatSampleTime(sample().sampledAt)}
              </Text>
            </View>
          </View>
        )}
      </If>
    </Card>
  );
}
