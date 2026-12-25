import { Text, View, computed, effect, signal } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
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
import { describeError, type Tone } from "./logic";
import {
  DEFAULT_STORAGE_CLEANUP_OPTIONS,
  STORAGE_CLEANUP_CATEGORY_OPTIONS,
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
  type StorageCleanupOptions,
} from "./storageSettingsLogic";

export interface StorageSettingsPanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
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

export function StorageSettingsPanel(props: StorageSettingsPanelProps) {
  const summary = signal<StorageSummaryResponse | null>(null);
  const report = signal<StorageCleanupReport | null>(null);
  const loading = signal(false);
  const running = signal<"preview" | "cleanup" | null>(null);
  const error = signal<string | null>(null);
  const options = signal<StorageCleanupOptions>({ ...DEFAULT_STORAGE_CLEANUP_OPTIONS });

  let loadGeneration = 0;

  const usedPercent = computed(() => {
    const current = summary();
    return current ? diskUsagePercentClamped(current) : 0;
  });

  const usedTone = computed(() => diskUsageTone(usedPercent()));

  const estimatedReclaimable = computed(() => {
    const current = summary();
    return current ? estimateReclaimableBytes(current, options()) : 0;
  });

  const anySelected = computed(() => hasSelectedCleanupCategory(options()));

  const activeEnv = computed(() => {
    const envId = props.environmentId;
    if (envId === null) return null;
    return props.registry.environments().find((entry) => entry.environmentId === envId) ?? null;
  });

  async function refreshSummary(envId: EnvironmentId): Promise<void> {
    const gen = ++loadGeneration;
    loading.set(true);
    error.set(null);
    try {
      const next = await props.registry.getStorageSummary(envId);
      if (gen !== loadGeneration) return;
      summary.set(next);
    } catch (err) {
      if (gen !== loadGeneration) return;
      error.set(describeError(err));
    } finally {
      if (gen === loadGeneration) loading.set(false);
    }
  }

  async function executeCleanup(dryRun: boolean): Promise<void> {
    const envId = props.environmentId;
    if (envId === null || running() !== null) return;
    running.set(dryRun ? "preview" : "cleanup");
    error.set(null);
    try {
      const req = buildCleanupRequest(options(), dryRun);
      const nextReport = await props.registry.runStorageCleanup(envId, req);
      report.set(nextReport);
      summary.set(nextReport.summaryAfter);
      toast.success(summarizeCleanupReport(nextReport));
    } catch (err) {
      const message = describeError(err);
      error.set(message);
      toast.error(message);
    } finally {
      running.set(null);
    }
  }

  function toggleOption(key: keyof StorageCleanupOptions, checked: boolean): void {
    options.update((current) => ({ ...current, [key]: checked }));
  }

  effect(() => {
    const open = props.open;
    const envId = props.environmentId;
    if (!open || envId === null) {
      loadGeneration += 1;
      loading.set(false);
      return;
    }
    summary.set(null);
    report.set(null);
    void refreshSummary(envId);
  });

  return (
    <View class="gap-5" testID="settings-storage-panel">
      {/* Header */}
      <View class="flex-row flex-wrap items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-xl font-semibold tracking-tight text-foreground">Storage</Text>
            <If when={activeEnv()}>
              {(env) => (
                <Badge
                  variant="secondary"
                  label={env().displayName}
                  testID="storage-environment-badge"
                />
              )}
            </If>
          </View>
          <Text class="text-sm text-muted-foreground">
            Monitor disk usage and reclaim space from SQLite WAL, orphan attachments, temp files, and idle worktrees.
          </Text>
        </View>
        <Button
          size="default"
          variant="outline"
          label={loading() ? "Refreshing…" : "Refresh"}
          disabled={loading() || running() !== null || props.environmentId === null}
          leading={loading() ? <Spinner class="size-3.5" /> : undefined}
          onPress={() => {
            const envId = props.environmentId;
            if (envId !== null) void refreshSummary(envId);
          }}
          testID="storage-refresh-button"
        />
      </View>

      <If when={error()}>
        {(message) => (
          <Alert variant="destructive" icon="octagon-x">
            <AlertDescription description={message()} />
          </Alert>
        )}
      </If>

      <If when={props.environmentId === null}>
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="info" />
              <EmptyTitle title="No active server selected" />
              <EmptyDescription description="Select a connected cgear-server environment to inspect disk usage and run storage cleanup." />
            </EmptyHeader>
          </Empty>
        </Card>
      </If>

      <If when={props.environmentId !== null && summary() === null && loading()}>
        <Card class="py-8">
          <View class="flex-row items-center justify-center gap-2.5">
            <Spinner class="size-4" />
            <Text class="text-sm text-muted-foreground">Measuring storage usage…</Text>
          </View>
        </Card>
      </If>

      <If when={summary()}>
        {(current) => (
          <View class="gap-5">
            {/* Disk usage overview */}
            <Card class="gap-3" testID="storage-disk-card">
              <CardHeader class="pb-1">
                <View class="flex-row items-center justify-between gap-2">
                  <CardTitle title="Host Disk Usage" />
                  <Badge
                    label={`${usedPercent().toFixed(1)}% used`}
                    variant={
                      usedTone() === "critical"
                        ? "destructive"
                        : "outline"
                    }
                    class={
                      usedTone() === "warning"
                        ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                        : undefined
                    }
                  />
                </View>
                <CardDescription
                  description={
                    activeEnv()
                      ? `${activeEnv()!.displayName} (${activeEnv()!.host}:${activeEnv()!.port}) · ${current().dataDir}`
                      : `Data directory: ${current().dataDir}`
                  }
                />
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
                  <Button
                    size="default"
                    variant="outline"
                    label={running() === "preview" ? "Previewing…" : "Preview (Dry Run)"}
                    disabled={!anySelected() || running() !== null}
                    leading={running() === "preview" ? <Spinner class="size-3.5" /> : undefined}
                    onPress={() => void executeCleanup(true)}
                    testID="storage-preview-button"
                  />
                  <Button
                    size="default"
                    variant="default"
                    label={running() === "cleanup" ? "Cleaning…" : "Clean Up Now"}
                    disabled={!anySelected() || running() !== null}
                    leading={running() === "cleanup" ? <Spinner class="size-3.5" /> : undefined}
                    onPress={() => void executeCleanup(false)}
                    testID="storage-cleanup-button"
                  />
                </View>
              </View>
            </Card>

            {/* Cleanup report */}
            <If when={report()}>
              {(latest) => (
                <Card class="gap-0 overflow-hidden pb-0" testID="storage-report-card">
                  <CardHeader class="pb-4">
                    <View class="flex-row flex-wrap items-center justify-between gap-2">
                      <View class="gap-1">
                        <CardTitle
                          title={latest().dryRun ? "Dry Run Preview" : "Last Cleanup Report"}
                        />
                        <CardDescription description={summarizeCleanupReport(latest())} />
                      </View>
                      <Badge
                        label={latest().dryRun ? "No files modified" : `${latest().deletedCount} deleted`}
                        variant={latest().dryRun ? "secondary" : "outline"}
                        class={latest().dryRun ? undefined : badgeToneClass("success")}
                      />
                    </View>
                  </CardHeader>
                  <Separator />
                  <If when={latest().entries.length === 0}>
                    <View class="px-6 py-4">
                      <Text class="text-xs text-muted-foreground">
                        Nothing matched the selected cleanup categories.
                      </Text>
                    </View>
                  </If>
                  {latest().entries.map((entry) => (
                    <View class="flex-row items-start justify-between gap-3 border-b border-border/60 px-6 py-3 last:border-b-0">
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
                </Card>
              )}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
