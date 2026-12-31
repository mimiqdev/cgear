import { Text, View, computed, effect, signal } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Progress,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  StorageCleanupReport,
  StorageSummaryResponse,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { UiButton } from "./primitives";
import { describeError, formatHostPort, type Tone } from "./logic";
import {
  ALL_MACHINES_SCOPE,
  DEFAULT_STORAGE_CLEANUP_OPTIONS,
  STORAGE_CLEANUP_CATEGORY_OPTIONS,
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
  type StorageCleanupOptions,
  type StorageScope,
} from "./storageSettingsLogic";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/StorageSettings.tsx
// - apps/web/src/components/settings/DatabaseStorageNotice.tsx

export interface StorageSettingsPanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
  /** Optional controlled scope synced with the parent SettingsDialog scope switcher. */
  scope?: StorageScope;
  onScopeChange?: (scope: StorageScope) => void;
}

interface SummaryRecord {
  readonly loading: boolean;
  readonly summary: StorageSummaryResponse | null;
  readonly error: string | null;
}

function badgeVariantForTone(tone: Tone): "default" | "secondary" | "destructive" | "outline" {
  switch (tone) {
    case "danger":
      return "destructive";
    case "accent":
      return "default";
    case "success":
    case "warning":
    case "info":
      return "outline";
    case "neutral":
      return "secondary";
  }
}

function badgeToneClass(tone: Tone): string | undefined {
  switch (tone) {
    case "success":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300";
    case "warning":
      return "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300";
    case "info":
      return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:border-sky-400/30 dark:text-sky-300";
    default:
      return undefined;
  }
}

function formatTimestamp(iso: string | undefined): string {
  if (!iso) return "Never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

function diskBadgeToneClass(tone: "normal" | "warning" | "critical"): string | undefined {
  if (tone === "warning") {
    return "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300";
  }
  return undefined;
}

function machineDotClass(state: MachineStorageState): string {
  if (!state.connected) return "bg-muted-foreground/45";
  if (state.status === "error") return "bg-destructive";
  if (state.summary !== null) {
    const tone = diskUsageTone(diskUsagePercentClamped(state.summary));
    if (tone === "critical") return "bg-destructive";
    if (tone === "warning") return "bg-amber-500";
  }
  return "bg-emerald-500";
}

function CleanupReportSection(props: {
  outcome: MachineCleanupOutcome;
  showHeader: boolean;
}) {
  return (
    <View class="border-b border-border/60 last:border-b-0">
      <If when={props.showHeader}>
        <View class="flex-row flex-wrap items-center justify-between gap-2 bg-muted/20 px-6 py-2.5 border-b border-border/40">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <Text class="text-xs font-semibold text-foreground">{props.outcome.displayName}</Text>
            <Text class="min-w-0 truncate text-[11px] text-muted-foreground">
              {props.outcome.status === "ok" && props.outcome.report !== null
                ? summarizeCleanupReport(props.outcome.report)
                : props.outcome.error ?? "Cleanup failed"}
            </Text>
          </View>
          <Badge
            label={
              props.outcome.status === "error" || props.outcome.report === null
                ? "Failed"
                : props.outcome.report.dryRun
                  ? "Preview"
                  : `${props.outcome.report.deletedCount} deleted`
            }
            variant={
              props.outcome.status === "error"
                ? "destructive"
                : props.outcome.report?.dryRun
                  ? "secondary"
                  : "outline"
            }
            class={
              props.outcome.status === "ok" && props.outcome.report && !props.outcome.report.dryRun
                ? badgeToneClass("success")
                : undefined
            }
          />
        </View>
      </If>

      <If when={props.outcome.status === "error"}>
        <View class="px-6 py-3">
          <Text class="text-xs text-destructive">
            {props.outcome.error ?? "Cleanup failed on this machine."}
          </Text>
        </View>
      </If>

      <If when={props.outcome.status === "ok" && props.outcome.report !== null}>
        {() => {
          const latest: StorageCleanupReport = props.outcome.report!;
          return (
            <View>
              <If when={latest.entries.length === 0}>
                <View class="px-6 py-3">
                  <Text class="text-xs text-muted-foreground">
                    Nothing matched the selected cleanup categories.
                  </Text>
                </View>
              </If>
              {latest.entries.map((entry) => (
                <View class="flex-row items-start justify-between gap-3 border-b border-border/50 px-6 py-2.5 last:border-b-0">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Badge
                        label={storageActionLabel(entry.action)}
                        variant={badgeVariantForTone(storageActionTone(entry.action))}
                        class={badgeToneClass(storageActionTone(entry.action))}
                      />
                      <Text class="text-xs font-medium text-foreground">
                        {storageCategoryLabel(entry.category)}
                      </Text>
                      <Text class="truncate font-mono text-xs text-muted-foreground">
                        {basenameForPath(entry.path)}
                      </Text>
                    </View>
                    <Text class="text-[11px] text-muted-foreground">{entry.reason}</Text>
                    <Text class="truncate font-mono text-[10px] text-muted-foreground/80">
                      {entry.path}
                    </Text>
                  </View>
                  <Text class="shrink-0 text-xs font-medium tabular-nums text-foreground">
                    {formatStorageBytes(entry.bytes)}
                  </Text>
                </View>
              ))}
            </View>
          );
        }}
      </If>
    </View>
  );
}

export function StorageSettingsPanel(props: StorageSettingsPanelProps) {
  const summariesByEnv = signal<Record<string, SummaryRecord>>({});
  const reportsByEnv = signal<Record<string, MachineCleanupOutcome>>({});
  const lastReportDryRun = signal<boolean | null>(null);
  const refreshing = signal(false);
  const running = signal<"preview" | "cleanup" | null>(null);
  const panelError = signal<string | null>(null);
  const options = signal<StorageCleanupOptions>({ ...DEFAULT_STORAGE_CLEANUP_OPTIONS });
  const requestedScope = signal<StorageScope>(ALL_MACHINES_SCOPE);
  const currentRequestedScope = () => props.scope ?? requestedScope();
  const updateRequestedScope = (next: StorageScope) => {
    requestedScope.set(next);
    props.onScopeChange?.(next);
  };

  let loadGeneration = 0;
  let lastFetchedKey = "";
  let wasOpen = false;

  const envEntries = computed(() => props.registry.allEnvironmentEntries());

  const machines = computed<MachineStorageState[]>(() => {
    const records = summariesByEnv();
    const list = envEntries().map((entry): MachineStorageState => {
      const connected = entry.store.connectionState() === "connected";
      const rec = records[entry.environmentId];
      const status = !connected
        ? "offline"
        : rec?.loading && rec.summary === null
          ? "loading"
          : rec?.summary !== null && rec?.summary !== undefined
            ? "ready"
            : rec?.error
              ? "error"
              : "loading";
      return {
        environmentId: entry.environmentId,
        displayName: entry.saved.displayName,
        hostPort: formatHostPort(entry.saved),
        connected,
        status,
        summary: connected ? (rec?.summary ?? null) : null,
        error: connected ? (rec?.error ?? null) : null,
      };
    });
    return sortMachinesByDiskPressure(list);
  });

  const connectedMachines = computed(() => machines().filter((m) => m.connected));
  const connectedEnvKey = computed(() =>
    connectedMachines()
      .map((m) => m.environmentId)
      .sort()
      .join("\n"),
  );

  const effectiveScope = computed<StorageScope>(() =>
    resolveEffectiveStorageScope(currentRequestedScope(), machines()),
  );

  const isAllScope = computed(
    () => machines().length > 1 && effectiveScope() === ALL_MACHINES_SCOPE,
  );

  const selectedMachine = computed<MachineStorageState | null>(() => {
    const scope = effectiveScope();
    if (scope === ALL_MACHINES_SCOPE) return null;
    return machines().find((m) => m.environmentId === scope) ?? null;
  });

  const measuredConnectedSummaries = computed<StorageSummaryResponse[]>(() =>
    connectedMachines()
      .map((m) => m.summary)
      .filter((s): s is StorageSummaryResponse => s !== null),
  );

  const aggregated = computed(() => aggregateStorageSummaries(measuredConnectedSummaries()));

  const activeSummary = computed<StorageSummaryResponse | null>(() => {
    if (isAllScope()) {
      return aggregated()?.summary ?? null;
    }
    return selectedMachine()?.summary ?? null;
  });

  const usedPercent = computed(() => {
    const current = activeSummary();
    return current ? diskUsagePercentClamped(current) : 0;
  });

  const usedTone = computed(() => diskUsageTone(usedPercent()));

  const estimatedReclaimable = computed(() => {
    const current = activeSummary();
    return current ? estimateReclaimableBytes(current, options()) : 0;
  });

  const anySelected = computed(() => hasSelectedCleanupCategory(options()));

  const targetMachines = computed<MachineStorageState[]>(() => {
    if (isAllScope()) return connectedMachines();
    const machine = selectedMachine();
    return machine && machine.connected ? [machine] : [];
  });

  const visibleReports = computed<MachineCleanupOutcome[]>(() => {
    const map = reportsByEnv();
    if (isAllScope()) {
      return machines()
        .map((m) => map[m.environmentId])
        .filter((r): r is MachineCleanupOutcome => r !== undefined);
    }
    const machine = selectedMachine();
    if (!machine) return [];
    const single = map[machine.environmentId];
    return single ? [single] : [];
  });

  const visibleReportSummary = computed(() => {
    const outcomes = visibleReports();
    const dryRun = lastReportDryRun() ?? outcomes.every((o) => o.report?.dryRun === true);
    return summarizeMultiMachineCleanupReports(outcomes, dryRun);
  });

  async function refreshAllConnected(force = false): Promise<void> {
    const entries = props.registry
      .allEnvironmentEntries()
      .filter((entry) => entry.store.connectionState() === "connected");
    const key = entries
      .map((e) => e.environmentId)
      .sort()
      .join("\n");
    if (!force && key === lastFetchedKey && key !== "") return;
    lastFetchedKey = key;

    const gen = ++loadGeneration;
    panelError.set(null);

    if (entries.length === 0) {
      refreshing.set(false);
      return;
    }

    refreshing.set(true);
    summariesByEnv.update((prev) => {
      const next: Record<string, SummaryRecord> = { ...prev };
      for (const entry of entries) {
        const existing = next[entry.environmentId];
        next[entry.environmentId] = {
          loading: true,
          summary: existing?.summary ?? null,
          error: null,
        };
      }
      return next;
    });

    const settled = await Promise.allSettled(
      entries.map(async (entry) => ({
        environmentId: entry.environmentId,
        summary: await props.registry.getStorageSummary(entry.environmentId),
      })),
    );

    if (gen !== loadGeneration) return;

    summariesByEnv.update((prev) => {
      const next: Record<string, SummaryRecord> = { ...prev };
      for (let i = 0; i < settled.length; i++) {
        const entry = entries[i]!;
        const result = settled[i]!;
        if (result.status === "fulfilled") {
          next[entry.environmentId] = {
            loading: false,
            summary: result.value.summary,
            error: null,
          };
        } else {
          next[entry.environmentId] = {
            loading: false,
            summary: prev[entry.environmentId]?.summary ?? null,
            error: describeError(result.reason),
          };
        }
      }
      return next;
    });
    refreshing.set(false);
  }

  async function executeCleanup(dryRun: boolean): Promise<void> {
    const targets = targetMachines();
    if (targets.length === 0 || running() !== null) return;
    running.set(dryRun ? "preview" : "cleanup");
    panelError.set(null);

    const req = buildCleanupRequest(options(), dryRun);

    try {
      const settled = await Promise.allSettled(
        targets.map(async (machine) => ({
          machine,
          report: await props.registry.runStorageCleanup(machine.environmentId, req),
        })),
      );

      const outcomes: MachineCleanupOutcome[] = [];
      const nextReports: Record<string, MachineCleanupOutcome> = isAllScope()
        ? {}
        : { ...reportsByEnv() };
      const summaryUpdates: Record<string, SummaryRecord> = {};

      for (let i = 0; i < settled.length; i++) {
        const machine = targets[i]!;
        const result = settled[i]!;
        if (result.status === "fulfilled") {
          const outcome: MachineCleanupOutcome = {
            environmentId: machine.environmentId,
            displayName: machine.displayName,
            status: "ok",
            report: result.value.report,
            error: null,
          };
          outcomes.push(outcome);
          nextReports[machine.environmentId] = outcome;
          summaryUpdates[machine.environmentId] = {
            loading: false,
            summary: result.value.report.summaryAfter,
            error: null,
          };
        } else {
          const message = describeError(result.reason);
          const outcome: MachineCleanupOutcome = {
            environmentId: machine.environmentId,
            displayName: machine.displayName,
            status: "error",
            report: null,
            error: message,
          };
          outcomes.push(outcome);
          nextReports[machine.environmentId] = outcome;
        }
      }

      if (Object.keys(summaryUpdates).length > 0) {
        summariesByEnv.update((prev) => ({ ...prev, ...summaryUpdates }));
      }
      reportsByEnv.set(nextReports);
      lastReportDryRun.set(dryRun);

      const summaryText = summarizeMultiMachineCleanupReports(outcomes, dryRun);
      const allFailed = outcomes.length > 0 && outcomes.every((o) => o.status === "error");
      if (allFailed) {
        panelError.set(summaryText);
        toast.error(summaryText);
      } else {
        toast.success(summaryText);
      }
    } finally {
      running.set(null);
    }
  }

  function toggleOption(key: keyof StorageCleanupOptions, checked: boolean): void {
    options.update((current) => ({ ...current, [key]: checked }));
  }

  effect(() => {
    const open = props.open;
    const key = connectedEnvKey();

    if (!open) {
      wasOpen = false;
      loadGeneration += 1;
      refreshing.set(false);
      return;
    }

    if (!wasOpen) {
      wasOpen = true;
      lastFetchedKey = "";
      if (props.scope === undefined) {
        requestedScope.set(defaultStorageScope(machines()));
      }
    }

    if (key !== "") {
      void refreshAllConnected(false);
    } else {
      lastFetchedKey = "";
    }
  });

  const singleHostBadge = computed(() => {
    const list = machines();
    if (list.length !== 1) return null;
    return list[0]!;
  });

  const headerSubtitle = computed(() => {
    const count = connectedMachines().length;
    if (machines().length > 1) {
      return `Monitor disk usage and reclaim space across ${count} connected ${count === 1 ? "machine" : "machines"}.`;
    }
    return "Monitor disk usage and reclaim space from SQLite WAL, orphan attachments, temp files, and idle worktrees.";
  });

  const diskTitle = computed(() =>
    isAllScope()
      ? `Combined Disk Usage (${aggregated()?.machineCount ?? 0} connected)`
      : `Host Disk Usage${selectedMachine() ? ` — ${selectedMachine()!.displayName}` : ""}`,
  );

  const diskDescription = computed(() => {
    const current = activeSummary();
    if (isAllScope()) {
      const offlineCount = machines().length - connectedMachines().length;
      const base = `${connectedMachines().length} connected ${connectedMachines().length === 1 ? "machine" : "machines"}`;
      return offlineCount > 0 ? `${base} · ${offlineCount} offline` : base;
    }
    const machine = selectedMachine();
    if (machine && current) {
      return `${machine.displayName} (${machine.hostPort}) · ${current.dataDir}`;
    }
    return current ? `Data directory: ${current.dataDir}` : "";
  });

  return (
    <View class="gap-5" testID="settings-storage-panel">
      {/* Header */}
      <View class="flex-row flex-wrap items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-xl font-semibold tracking-tight text-foreground">Storage</Text>
            <If when={singleHostBadge()}>
              {(env) => (
                <Badge
                  variant="secondary"
                  label={env().displayName}
                  testID="storage-environment-badge"
                />
              )}
            </If>
          </View>
          <Text class="text-sm text-muted-foreground">{headerSubtitle()}</Text>
        </View>
        <UiButton
          size="md"
          variant="secondary"
          label={refreshing() ? "Refreshing…" : "Refresh"}
          disabled={refreshing() || running() !== null || connectedMachines().length === 0}
          leading={refreshing() ? <Spinner class="size-3.5" /> : undefined}
          onPress={() => void refreshAllConnected(true)}
          testID="storage-refresh-button"
        />
      </View>

      <If when={panelError()}>
        {(message) => (
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={message()} />
          </Alert>
        )}
      </If>

      <If when={machines().length === 0}>
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="No paired servers" />
              <EmptyDescription description="Pair a cgear-server environment to inspect disk usage and run storage cleanup." />
            </EmptyHeader>
          </Empty>
        </Card>
      </If>

      {/* Compact Machines Overview (shown when >1 paired environment) */}
      <If when={machines().length > 1}>
        <Card class="gap-0 overflow-hidden pb-0" testID="storage-machines-card">
          <CardHeader class="py-3">
            <View class="flex-row items-center justify-between gap-2">
              <CardTitle title="Machines" class="text-sm" />
              <Text class="text-xs tabular-nums text-muted-foreground">
                {`${connectedMachines().length} of ${machines().length} connected`}
              </Text>
            </View>
          </CardHeader>
          <Separator />

          {/* "All connected machines" selector row */}
          <If when={connectedMachines().length > 1}>
            <View
              role="button"
              focusable
              testID="storage-scope-all"
              accessibilityState={{ selected: isAllScope() }}
              onPress={() => updateRequestedScope(ALL_MACHINES_SCOPE)}
              class="flex-row items-center justify-between gap-3 border-b border-border/60 px-4 py-2.5 cursor-pointer transition hover:bg-muted/40"
              classList={{
                "bg-accent/55": isAllScope(),
              }}
            >
              <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                <View class="size-2 shrink-0 rounded-full bg-primary" />
                <Text class="truncate text-xs font-semibold text-foreground">
                  All connected machines
                </Text>
                <Badge
                  label={`${connectedMachines().length} online`}
                  variant="outline"
                  class={badgeToneClass("success")}
                />
              </View>
              <View class="shrink-0 flex-row items-center gap-3">
                <Text class="text-xs tabular-nums text-muted-foreground">
                  {aggregated()
                    ? `${diskUsagePercentClamped(aggregated()!.summary).toFixed(1)}% · ${formatStorageBytes(aggregated()!.summary.diskAvailableBytes)} free`
                    : refreshing()
                      ? "Measuring…"
                      : "—"}
                </Text>
                <Text class="w-20 text-right text-xs font-medium tabular-nums text-foreground">
                  {aggregated()
                    ? `Est. ${formatStorageBytes(estimateReclaimableBytes(aggregated()!.summary, options()))}`
                    : "—"}
                </Text>
                <View class="size-4 items-center justify-center">
                  <If when={isAllScope()}>
                    <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                  </If>
                </View>
              </View>
            </View>
          </If>

          {machines().map((machine) => {
            const isSelected = !isAllScope() && selectedMachine()?.environmentId === machine.environmentId;
            const reclaimable = machine.summary
              ? estimateReclaimableBytes(machine.summary, options())
              : null;
            return (
              <View
                role="button"
                focusable
                testID={`storage-machine-row-${machine.environmentId}`}
                accessibilityState={{ selected: isSelected }}
                onPress={() => updateRequestedScope(machine.environmentId)}
                class="flex-row items-center justify-between gap-3 border-b border-border/60 px-4 py-2 last:border-b-0 cursor-pointer transition hover:bg-muted/40"
                classList={{
                  "bg-accent/55": isSelected,
                }}
              >
                <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                  <View class={`size-2 shrink-0 rounded-full ${machineDotClass(machine)}`} />
                  <View class="min-w-0 flex-1 flex-row items-center gap-2">
                    <Text class="truncate text-xs font-medium text-foreground">
                      {machine.displayName}
                    </Text>
                    <Badge
                      label={machine.connected ? (machine.status === "error" ? "Error" : "Connected") : "Offline"}
                      variant={
                        !machine.connected
                          ? "secondary"
                          : machine.status === "error"
                            ? "destructive"
                            : "outline"
                      }
                      class={
                        machine.connected && machine.status !== "error"
                          ? badgeToneClass("success")
                          : undefined
                      }
                    />
                  </View>
                </View>
                <View class="shrink-0 flex-row items-center gap-3">
                  <Text class="text-xs tabular-nums text-muted-foreground">
                    {formatMachineDiskCompact(machine)}
                  </Text>
                  <Text class="w-20 text-right text-xs tabular-nums text-foreground">
                    {reclaimable !== null ? `Est. ${formatStorageBytes(reclaimable)}` : "—"}
                  </Text>
                  <View class="size-4 items-center justify-center">
                    <If when={isSelected}>
                      <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                    </If>
                  </View>
                </View>
              </View>
            );
          })}
        </Card>
      </If>

      {/* Single selected offline machine notice */}
      <If when={!isAllScope() && selectedMachine() !== null && !selectedMachine()!.connected}>
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title={`${selectedMachine()!.displayName} is offline`} />
              <EmptyDescription
                description={`Reconnect to ${selectedMachine()!.hostPort} to measure disk usage and run storage cleanup.`}
              />
            </EmptyHeader>
          </Empty>
        </Card>
      </If>

      {/* Single selected connected machine error */}
      <If when={!isAllScope() && selectedMachine()?.connected && selectedMachine()?.error && !selectedMachine()?.summary}>
        <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
          <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={`${selectedMachine()!.displayName}: ${selectedMachine()!.error}`}
          />
        </Alert>
      </If>

      {/* Loading placeholder when nothing measured yet */}
      <If
        when={
          machines().length > 0 &&
          connectedMachines().length > 0 &&
          activeSummary() === null &&
          refreshing()
        }
      >
        <Card class="py-8">
          <View class="flex-row items-center justify-center gap-2.5">
            <Spinner class="size-4" />
            <Text class="text-sm text-muted-foreground">Measuring storage usage…</Text>
          </View>
        </Card>
      </If>

      {/* No connected machines at all when multiple exist */}
      <If when={isAllScope() && connectedMachines().length === 0 && machines().length > 0}>
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="No connected machines" />
              <EmptyDescription description="All paired environments are currently offline. Reconnect to inspect storage usage." />
            </EmptyHeader>
          </Empty>
        </Card>
      </If>

      {/* Detail view for active scope (either aggregated All or single machine) */}
      <If when={activeSummary()}>
        {(current) => (
          <View class="gap-5">
            {/* Disk usage overview */}
            <Card class="gap-3" testID="storage-disk-card">
              <CardHeader class="pb-1">
                <View class="flex-row items-center justify-between gap-2">
                  <CardTitle title={diskTitle()} />
                  <Badge
                    label={`${usedPercent().toFixed(1)}% used`}
                    variant={usedTone() === "critical" ? "destructive" : "outline"}
                    class={diskBadgeToneClass(usedTone())}
                  />
                </View>
                <CardDescription description={diskDescription()} />
              </CardHeader>
              <CardContent class="gap-2.5 pt-0">
                <Progress
                  value={usedPercent()}
                  accessibilityLabel="Host disk usage percent"
                />
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <Text class="text-xs tabular-nums text-muted-foreground">
                    {current().diskTotalBytes > 0
                      ? `${formatStorageBytes(current().diskTotalBytes - current().diskAvailableBytes)} used · ${formatStorageBytes(current().diskAvailableBytes)} free of ${formatStorageBytes(current().diskTotalBytes)}`
                      : "Disk capacity unavailable on this platform."}
                  </Text>
                  <Text class="text-xs tabular-nums text-muted-foreground">
                    {`Last cleanup: ${formatTimestamp(current().lastCleanupAt)}${
                      current().lastReclaimedBytes !== undefined
                        ? ` (${formatStorageBytes(current().lastReclaimedBytes!)})`
                        : ""
                    }`}
                  </Text>
                </View>
              </CardContent>
            </Card>

            {/* Compact per-machine summary lines in All scope */}
            <If when={isAllScope()}>
              <Card class="gap-0 overflow-hidden pb-0" testID="storage-all-breakdown">
                <CardHeader class="py-3">
                  <CardTitle title="Per-Machine Breakdown" class="text-sm" />
                </CardHeader>
                <Separator />
                {machines().map((machine) => (
                  <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2 last:border-b-0">
                    <View class="flex-row items-center gap-2 min-w-0">
                      <View class={`size-1.5 shrink-0 rounded-full ${machineDotClass(machine)}`} />
                      <Text class="text-xs font-medium text-foreground truncate">
                        {machine.displayName}
                      </Text>
                    </View>
                    <Text class="text-[11px] tabular-nums text-muted-foreground">
                      {machine.summary
                        ? `DB ${formatStorageBytes(totalSqliteBytes(machine.summary))} · Attach ${formatStorageBytes(machine.summary.attachmentsBytes)} · WT ${formatStorageBytes(machine.summary.worktreesBytes)} · Est. ${formatStorageBytes(estimateReclaimableBytes(machine.summary, options()))}`
                        : machine.error
                          ? `Error: ${machine.error}`
                          : formatMachineDiskCompact(machine)}
                    </Text>
                  </View>
                ))}
              </Card>
            </If>

            {/* Breakdown cards */}
            <View class="flex-row flex-wrap gap-3">
              <Card class="min-w-[200px] flex-1 gap-1.5 py-3.5" testID="storage-card-database">
                <CardHeader class="px-4 pb-0">
                  <Text class="text-xs font-medium text-muted-foreground">Database & WAL</Text>
                </CardHeader>
                <CardContent class="gap-1 px-4 pt-0">
                  <Text class="text-xl font-semibold tabular-nums text-foreground">
                    {formatStorageBytes(totalSqliteBytes(current()))}
                  </Text>
                  <Text class="text-[11px] tabular-nums text-muted-foreground">
                    {`DB ${formatStorageBytes(current().databaseBytes)} · WAL ${formatStorageBytes(current().walBytes)} · SHM ${formatStorageBytes(current().shmBytes)}`}
                  </Text>
                </CardContent>
              </Card>

              <Card class="min-w-[200px] flex-1 gap-1.5 py-3.5" testID="storage-card-attachments">
                <CardHeader class="px-4 pb-0">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-muted-foreground">Attachments</Text>
                    <If when={current().orphanAttachmentCount > 0}>
                      <Badge
                        label={`${current().orphanAttachmentCount} orphan`}
                        variant="outline"
                        class="border-amber-500/35 bg-amber-500/10 text-[10px] text-amber-800 dark:text-amber-300"
                      />
                    </If>
                  </View>
                </CardHeader>
                <CardContent class="gap-1 px-4 pt-0">
                  <Text class="text-xl font-semibold tabular-nums text-foreground">
                    {formatStorageBytes(current().attachmentsBytes)}
                  </Text>
                  <Text class="text-[11px] tabular-nums text-muted-foreground">
                    {`${current().attachmentCount} files · ${formatStorageBytes(current().orphanAttachmentBytes)} reclaimable orphan`}
                  </Text>
                </CardContent>
              </Card>

              <Card class="min-w-[200px] flex-1 gap-1.5 py-3.5" testID="storage-card-worktrees">
                <CardHeader class="px-4 pb-0">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-muted-foreground">Managed Worktrees</Text>
                    <If when={current().worktreeTargetCount > 0}>
                      <Badge
                        label={`${current().worktreeTargetCount} target/`}
                        variant="secondary"
                        class="text-[10px]"
                      />
                    </If>
                  </View>
                </CardHeader>
                <CardContent class="gap-1 px-4 pt-0">
                  <Text class="text-xl font-semibold tabular-nums text-foreground">
                    {formatStorageBytes(current().worktreesBytes)}
                  </Text>
                  <Text class="text-[11px] tabular-nums text-muted-foreground">
                    {`${current().worktreeCount} dirs · target/ ${formatStorageBytes(current().worktreeTargetBytes)} · archived clean ${formatStorageBytes(current().archivedCleanWorktreeBytes)}`}
                  </Text>
                </CardContent>
              </Card>
            </View>

            {/* Cleanup controls */}
            <Card class="gap-0 overflow-hidden pb-0" testID="storage-cleanup-card">
              <CardHeader class="pb-4">
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <View class="gap-1">
                    <CardTitle title="Cleanup Categories" />
                    <CardDescription
                      description="Safe background maintenance runs automatically every 6 hours (orphan attachments, WAL checkpoint, and expired temp files)."
                    />
                  </View>
                  <Badge
                    label={`Est. ${formatStorageBytes(estimatedReclaimable())}`}
                    variant="outline"
                    class="tabular-nums"
                  />
                </View>
              </CardHeader>
              <Separator />

              {STORAGE_CLEANUP_CATEGORY_OPTIONS.map((item) => (
                <View class="flex-row items-start gap-3 border-b border-border/60 px-6 py-3.5 last:border-b-0">
                  <View class="pt-0.5">
                    <Checkbox
                      checked={options()[item.key]}
                      disabled={running() !== null}
                      onCheckedChange={({ checked }) =>
                        toggleOption(item.key, checked === true)
                      }
                      accessibilityLabel={item.label}
                      testID={`storage-option-${item.key}`}
                    />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-sm font-medium text-foreground">{item.label}</Text>
                      <If when={item.caution === true}>
                        <Badge label="Manual" variant="secondary" class="text-[10px]" />
                      </If>
                    </View>
                    <Text class="text-xs leading-snug text-muted-foreground">
                      {item.description}
                    </Text>
                  </View>
                </View>
              ))}

              <Separator />
              <View class="flex-row flex-wrap items-center justify-between gap-3 bg-muted/25 px-6 py-3.5">
                <Text class="text-xs tabular-nums text-muted-foreground">
                  {`Temp files: ${formatStorageBytes(current().tempBytes)} · Archived clean worktrees: ${current().archivedCleanWorktreeCount}`}
                </Text>
                <View class="flex-row items-center gap-2">
                  <UiButton
                    size="md"
                    variant="secondary"
                    label={
                      running() === "preview"
                        ? "Previewing…"
                        : isAllScope()
                          ? "Preview All"
                          : "Preview (Dry Run)"
                    }
                    disabled={!anySelected() || running() !== null || targetMachines().length === 0}
                    leading={running() === "preview" ? <Spinner class="size-3.5" /> : undefined}
                    onPress={() => void executeCleanup(true)}
                    testID="storage-preview-button"
                  />
                  <UiButton
                    size="md"
                    variant="primary"
                    label={
                      running() === "cleanup"
                        ? "Cleaning…"
                        : isAllScope()
                          ? "Clean Up All"
                          : machines().length > 1 && selectedMachine() !== null
                            ? `Clean Up ${selectedMachine()!.displayName}`
                            : "Clean Up Now"
                    }
                    accessibilityLabel={
                      isAllScope()
                        ? "Clean up all connected servers"
                        : selectedMachine() !== null
                          ? `Clean up ${selectedMachine()!.displayName}`
                          : "Clean up now"
                    }
                    disabled={!anySelected() || running() !== null || targetMachines().length === 0}
                    leading={running() === "cleanup" ? <Spinner class="size-3.5" /> : undefined}
                    onPress={() => void executeCleanup(false)}
                    testID="storage-cleanup-button"
                  />
                </View>
              </View>
            </Card>

            {/* Cleanup report */}
            <If when={visibleReports().length > 0}>
              <Card class="gap-0 overflow-hidden pb-0" testID="storage-report-card">
                <CardHeader class="pb-4">
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="min-w-0 flex-1 gap-1">
                      <CardTitle
                        title={
                          (lastReportDryRun() ?? visibleReports().every((r) => r.report?.dryRun === true))
                            ? isAllScope()
                              ? "Dry Run Preview (All Machines)"
                              : "Dry Run Preview"
                            : isAllScope()
                              ? "Last Cleanup Report (All Machines)"
                              : "Last Cleanup Report"
                        }
                      />
                      <CardDescription description={visibleReportSummary()} />
                    </View>
                    <If when={!isAllScope() && visibleReports()[0]?.report !== null}>
                      <Badge
                        label={
                          visibleReports()[0]!.report!.dryRun
                            ? "No files modified"
                            : `${visibleReports()[0]!.report!.deletedCount} deleted`
                        }
                        variant={visibleReports()[0]!.report!.dryRun ? "secondary" : "outline"}
                        class={
                          visibleReports()[0]!.report!.dryRun
                            ? undefined
                            : badgeToneClass("success")
                        }
                      />
                    </If>
                  </View>
                </CardHeader>
                <Separator />
                <If when={visibleReports().length > 1}>
                  <View class="border-b border-border/60 bg-muted/10 px-6 py-2.5 gap-1">
                    {visibleReports().map((outcome) => (
                      <Text class="text-[11px] tabular-nums text-muted-foreground">
                        {formatPerMachineCleanupLine(outcome)}
                      </Text>
                    ))}
                  </View>
                </If>
                {visibleReports().map((outcome) => (
                  <CleanupReportSection
                    outcome={outcome}
                    showHeader={isAllScope() || visibleReports().length > 1}
                  />
                ))}
              </Card>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
