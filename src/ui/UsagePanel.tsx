import {
  Text,
  View,
  computed,
  effect,
  signal,
  type Accessor,
  type JSX,
} from "nsh";
import {
  Button as BaseButton,
  DataTable,
  NumberInput,
  Progress,
  Toggle,
  ToggleGroup,
  type DataTableClasses,
  type DataTableColumn,
  type DataTableSort,
} from "nsh/base";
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
  Input,
  Spinner,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId, UsageSummaryResponse } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { HoverBaseButton, UiIcon } from "./icons";
import { UiButton } from "./primitives";
import {
  USAGE_RANGE_OPTIONS,
  computeUsageSummary,
  formatExactCount,
  formatPercent,
  formatTokenCount,
  formatUsd,
  loadUsageModelPrices,
  resolveModelPriceRate,
  saveUsageModelPrices,
  tokenTypeSegments,
  type UsageModelPriceRate,
  type UsageModelRow,
  type UsagePriceOverrides,
  type UsageProjectRow,
  type UsageRangeKey,
} from "./usageStats";

export interface UsagePanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
}

const USAGE_TABLE_CLASSES: DataTableClasses = {
  root: "border-0 bg-card",
  header: "border-b border-border/70 bg-muted/50",
  headerCell: "border-r border-border/30 px-2.5 text-[11px] font-medium text-muted-foreground",
  headerCellSorted: "bg-accent/50 text-foreground",
  headerCellSelected: "bg-accent/40",
  row: "border-b border-border/40",
  rowOdd: "bg-muted/15",
  rowHover: "bg-muted/35",
  rowSelected: "bg-primary/10",
  cell: "border-r border-border/20 px-2.5 text-xs tabular-nums text-foreground",
  cellSelected: "bg-primary/15",
  rowHeader: "border-r border-border/30 bg-muted/25 text-[11px] tabular-nums text-muted-foreground",
  rowHeaderHighlighted: "bg-accent/50 text-foreground",
  rowHeaderCorner: "border-r border-border/30 bg-muted/50",
};

const MODEL_COLUMNS: DataTableColumn[] = [
  { key: "model", title: "Model", width: 175, minWidth: 110, maxWidth: 320, sortable: true, resizable: true },
  { key: "provider", title: "Provider", width: 105, minWidth: 72, maxWidth: 200, sortable: true, resizable: true },
  { key: "runs", title: "Runs", width: 58, minWidth: 48, maxWidth: 100, sortable: true, align: "end" },
  { key: "uncached", title: "Uncached In", width: 92, minWidth: 72, maxWidth: 140, sortable: true, align: "end" },
  { key: "cacheRead", title: "Cache Read", width: 90, minWidth: 72, maxWidth: 140, sortable: true, align: "end" },
  { key: "cacheWrite", title: "Cache Write", width: 90, minWidth: 72, maxWidth: 140, sortable: true, align: "end" },
  { key: "cacheHit", title: "Cache Hit %", width: 88, minWidth: 72, maxWidth: 130, sortable: true, align: "end" },
  { key: "output", title: "Output", width: 78, minWidth: 64, maxWidth: 130, sortable: true, align: "end" },
  { key: "cost", title: "Est. Cost", width: 82, minWidth: 68, maxWidth: 130, sortable: true, align: "end" },
];

const PROJECT_COLUMNS: DataTableColumn[] = [
  { key: "project", title: "Project", width: 220, minWidth: 120, maxWidth: 420, sortable: true, resizable: true },
  { key: "runs", title: "Runs", width: 72, minWidth: 52, maxWidth: 120, sortable: true, align: "end" },
  { key: "threads", title: "Threads", width: 78, minWidth: 58, maxWidth: 120, sortable: true, align: "end" },
  { key: "cacheRead", title: "Cache Read", width: 106, minWidth: 80, maxWidth: 160, sortable: true, align: "end" },
  { key: "cacheHit", title: "Cache Hit %", width: 100, minWidth: 76, maxWidth: 150, sortable: true, align: "end" },
  { key: "total", title: "Total Tokens", width: 112, minWidth: 84, maxWidth: 170, sortable: true, align: "end" },
];

const NUMBER_INPUT_CLASS =
  "h-9 w-full flex-row items-center overflow-hidden rounded-md border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50";
const NUMBER_INPUT_FIELD_CLASS =
  "min-w-0 flex-1 bg-transparent px-2 text-right font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none";
const NUMBER_INPUT_BTN_CLASS =
  "h-full w-7 shrink-0 items-center justify-center hover:bg-accent active:bg-accent/80 disabled:opacity-35";

function tableHeightForRows(rowCount: number): number {
  const headerHeight = 30;
  const rowHeight = 28;
  return Math.min(340, Math.max(86, headerHeight + Math.max(1, rowCount) * rowHeight + 4));
}

function compareNullableNumber(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function sortModelRows(
  rows: readonly UsageModelRow[],
  sort: DataTableSort | null,
): UsageModelRow[] {
  const copy = [...rows];
  if (sort === null) return copy;
  const factor = sort.direction === "descending" ? -1 : 1;
  copy.sort((a, b) => {
    switch (sort.key) {
      case "model":
        return a.modelId.localeCompare(b.modelId) * factor;
      case "provider":
        return a.providerInstanceId.localeCompare(b.providerInstanceId) * factor;
      case "runs":
        return (a.totals.runCount - b.totals.runCount) * factor;
      case "uncached":
        return (a.uncachedInputTokens - b.uncachedInputTokens) * factor;
      case "cacheRead":
        return (a.totals.cacheReadTokens - b.totals.cacheReadTokens) * factor;
      case "cacheWrite":
        return (a.totals.cacheWriteTokens - b.totals.cacheWriteTokens) * factor;
      case "cacheHit":
        return compareNullableNumber(a.cacheHitRate, b.cacheHitRate) * factor;
      case "output":
        return (a.totals.outputTokens - b.totals.outputTokens) * factor;
      case "cost":
        return compareNullableNumber(a.estimatedCostUsd, b.estimatedCostUsd) * factor;
      default:
        return 0;
    }
  });
  return copy;
}

function sortProjectRows(
  rows: readonly UsageProjectRow[],
  sort: DataTableSort | null,
): UsageProjectRow[] {
  const copy = [...rows];
  if (sort === null) return copy;
  const factor = sort.direction === "descending" ? -1 : 1;
  copy.sort((a, b) => {
    switch (sort.key) {
      case "project":
        return a.projectName.localeCompare(b.projectName) * factor;
      case "runs":
        return (a.totals.runCount - b.totals.runCount) * factor;
      case "threads":
        return (a.totals.threadCount - b.totals.threadCount) * factor;
      case "cacheRead":
        return (a.totals.cacheReadTokens - b.totals.cacheReadTokens) * factor;
      case "cacheHit":
        return compareNullableNumber(a.cacheHitRate, b.cacheHitRate) * factor;
      case "total":
        return (a.totals.totalTokens - b.totals.totalTokens) * factor;
      default:
        return 0;
    }
  });
  return copy;
}

function KpiCard(props: {
  title: string;
  value: Accessor<string>;
  detail: Accessor<string>;
  badge?: Accessor<string | null>;
  children?: JSX.Element;
  testID?: string;
}) {
  return (
    <Card
      class="flex-1 min-w-0 gap-2 border border-border/50 bg-card/50 py-3.5 shadow-none"
      testID={props.testID}
    >
      <CardHeader class="px-4 pb-0">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-muted-foreground">{props.title}</Text>
          <If when={props.badge?.() ?? null}>
            {(label: Accessor<string>) => <Badge label={label()} variant="outline" class="text-[10px]" />}
          </If>
        </View>
      </CardHeader>
      <CardContent class="gap-1.5 px-4 pt-0">
        <Text class="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
          {props.value()}
        </Text>
        {props.children}
        <Text class="text-[11px] leading-snug text-muted-foreground">{props.detail()}</Text>
      </CardContent>
    </Card>
  );
}

export function UsagePanel(props: UsagePanelProps) {
  const range = signal<UsageRangeKey>("30d");
  const summary = signal<UsageSummaryResponse | null>(null);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const priceOverrides = signal<UsagePriceOverrides>({});
  const pricesLoaded = signal(false);

  const modelSort = signal<DataTableSort | null>({ key: "cacheRead", direction: "descending" });
  const projectSort = signal<DataTableSort | null>({ key: "total", direction: "descending" });

  // Custom rate editor state (inline card using native NumberInput).
  const editorOpen = signal(false);
  const editorModelId = signal("");
  const editorInputRate = signal<number | null>(null);
  const editorOutputRate = signal<number | null>(null);
  const editorCacheReadRate = signal<number | null>(null);
  const editorCacheWriteRate = signal<number | null>(null);
  const editorError = signal<string | null>(null);

  let loadGeneration = 0;

  const activeDays = computed(() =>
    USAGE_RANGE_OPTIONS.find((opt) => opt.key === range())?.days,
  );

  const view = computed(() => {
    const raw = summary();
    if (raw === null) return null;
    return computeUsageSummary(raw, priceOverrides());
  });

  const sortedModels = computed(() => {
    const current = view();
    if (current === null) return [];
    return sortModelRows(current.models, modelSort());
  });

  const sortedProjects = computed(() => {
    const current = view();
    if (current === null) return [];
    return sortProjectRows(current.projects, projectSort());
  });

  const modelTableData = computed(() =>
    sortedModels().map((row) => ({
      model: row.priceSource === "custom" ? `${row.modelId} *` : row.modelId,
      provider: row.providerInstanceId,
      runs: formatExactCount(row.totals.runCount),
      uncached: formatTokenCount(row.uncachedInputTokens),
      cacheRead: formatTokenCount(row.totals.cacheReadTokens),
      cacheWrite: formatTokenCount(row.totals.cacheWriteTokens),
      cacheHit: formatPercent(row.cacheHitRate),
      output: formatTokenCount(row.totals.outputTokens),
      cost: formatUsd(row.estimatedCostUsd),
    })),
  );

  const projectTableData = computed(() =>
    sortedProjects().map((row) => ({
      project: row.projectName,
      runs: formatExactCount(row.totals.runCount),
      threads: formatExactCount(row.totals.threadCount),
      cacheRead: formatTokenCount(row.totals.cacheReadTokens),
      cacheHit: formatPercent(row.cacheHitRate),
      total: formatTokenCount(row.totals.totalTokens),
    })),
  );

  const dailyRows = computed(() => {
    const current = view();
    if (current === null) return [];
    const max = current.maxDailyTokens;
    return [...current.daily].reverse().map((bucket) => {
      const segs = tokenTypeSegments(bucket.totals);
      const total = Math.max(segs.sum, bucket.totals.totalTokens);
      const denom = Math.max(1, max);
      const uncachedPct = (segs.uncachedInput / denom) * 100;
      const cacheReadPct = (segs.cacheRead / denom) * 100;
      const cacheWritePct = (segs.cacheWrite / denom) * 100;
      const outputPct = (segs.output / denom) * 100;
      const usedPct = uncachedPct + cacheReadPct + cacheWritePct + outputPct;
      return {
        date: bucket.date,
        runCount: bucket.totals.runCount,
        totalTokens: total,
        uncachedPct,
        cacheReadPct,
        cacheWritePct,
        outputPct,
        remainderPct: Math.max(0, 100 - usedPct),
      };
    });
  });

  const cacheHitPercent = computed(() => {
    const rate = view()?.totalCacheHitRate ?? null;
    if (rate === null) return 0;
    return Math.max(0, Math.min(100, rate * 100));
  });

  const cacheHitIndicatorClass = computed(() => {
    const pct = cacheHitPercent();
    if (pct >= 70) return "h-full rounded-full bg-emerald-500";
    if (pct >= 35) return "h-full rounded-full bg-amber-500";
    return "h-full rounded-full bg-muted-foreground";
  });

  const hasCustomOverrideForEditor = computed(() => {
    const modelId = editorModelId().trim();
    return modelId !== "" && Object.prototype.hasOwnProperty.call(priceOverrides(), modelId);
  });

  const availableEditorModels = computed(() => {
    const ids = new Set<string>();
    for (const row of view()?.models ?? []) ids.add(row.modelId);
    for (const key of Object.keys(priceOverrides())) ids.add(key);
    return [...ids].sort((a, b) => a.localeCompare(b));
  });

  function loadEditorForModel(modelId: string): void {
    const trimmed = modelId.trim();
    editorModelId.set(trimmed);
    editorError.set(null);
    const resolved = resolveModelPriceRate(trimmed, priceOverrides());
    editorInputRate.set(resolved.rate?.inputCostPerMillionTokens ?? null);
    editorOutputRate.set(resolved.rate?.outputCostPerMillionTokens ?? null);
    editorCacheReadRate.set(resolved.rate?.cacheReadCostPerMillionTokens ?? null);
    editorCacheWriteRate.set(resolved.rate?.cacheWriteCostPerMillionTokens ?? null);
    editorOpen.set(true);
  }

  async function saveEditorRate(): Promise<void> {
    const modelId = editorModelId().trim();
    if (modelId === "") {
      editorError.set("Enter a model ID.");
      return;
    }
    const input = editorInputRate();
    const output = editorOutputRate();
    if (input === null || !Number.isFinite(input) || input < 0) {
      editorError.set("Input rate must be a non-negative number.");
      return;
    }
    if (output === null || !Number.isFinite(output) || output < 0) {
      editorError.set("Output rate must be a non-negative number.");
      return;
    }
    const cacheRead = editorCacheReadRate();
    if (cacheRead !== null && (!Number.isFinite(cacheRead) || cacheRead < 0)) {
      editorError.set("Cache read rate must be a non-negative number.");
      return;
    }
    const cacheWrite = editorCacheWriteRate();
    if (cacheWrite !== null && (!Number.isFinite(cacheWrite) || cacheWrite < 0)) {
      editorError.set("Cache write rate must be a non-negative number.");
      return;
    }

    const rate: UsageModelPriceRate = {
      inputCostPerMillionTokens: input,
      outputCostPerMillionTokens: output,
      ...(cacheRead === null ? {} : { cacheReadCostPerMillionTokens: cacheRead }),
      ...(cacheWrite === null ? {} : { cacheWriteCostPerMillionTokens: cacheWrite }),
    };
    const next: UsagePriceOverrides = { ...priceOverrides(), [modelId]: rate };
    priceOverrides.set(next);
    editorError.set(null);
    await saveUsageModelPrices(next);
    toast.success(`Saved custom rates for ${modelId}`);
  }

  async function resetEditorRate(): Promise<void> {
    const modelId = editorModelId().trim();
    if (modelId === "" || !Object.prototype.hasOwnProperty.call(priceOverrides(), modelId)) {
      return;
    }
    const next: UsagePriceOverrides = { ...priceOverrides() };
    delete next[modelId];
    priceOverrides.set(next);
    await saveUsageModelPrices(next);
    loadEditorForModel(modelId);
    toast.success(`Reset ${modelId} to default rate`);
  }

  async function fetchSummary(envId: EnvironmentId, days: number | undefined): Promise<void> {
    const gen = ++loadGeneration;
    loading.set(true);
    loadError.set(null);
    try {
      const data = await props.registry.fetchUsageSummary(
        envId,
        days === undefined ? undefined : { days },
      );
      if (gen !== loadGeneration) return;
      summary.set(data);
    } catch (error) {
      if (gen !== loadGeneration) return;
      loadError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) loading.set(false);
    }
  }

  effect(() => {
    if (!props.open || pricesLoaded()) return;
    pricesLoaded.set(true);
    void loadUsageModelPrices().then((loaded) => {
      priceOverrides.set(loaded);
    });
  });

  effect(() => {
    const open = props.open;
    const envId = props.environmentId;
    const days = activeDays();
    if (!open || envId === null) {
      loadGeneration += 1;
      loading.set(false);
      return;
    }
    void fetchSummary(envId, days);
  });

  return (
    <View class="gap-5" testID="settings-usage-panel">
      {/* Header + Time Range Controls */}
      <View class="flex-row flex-wrap items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-xl font-semibold tracking-tight text-foreground">Usage</Text>
          <Text class="text-sm text-muted-foreground">
            Global token consumption, prompt cache hit rate, and estimated API cost across runs.
          </Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <ToggleGroup
            axis="horizontal"
            accessibilityLabel="Usage time range"
            testID="usage-range-group"
            class="flex-row items-center rounded-lg border border-border bg-muted/40 p-0.5 gap-0.5"
          >
            <Each of={USAGE_RANGE_OPTIONS} key={(option) => option.key}>
              {(option) => {
                const isSelected = () => range() === option().key;
                return (
                  <Toggle
                    pressed={isSelected()}
                    testID={`usage-range-${option().key}`}
                    accessibilityLabel={`Show ${option().label} usage`}
                    onChange={() => range.set(option().key)}
                    class="h-7 cursor-pointer items-center justify-center rounded-md px-2.5 text-xs font-medium transition-colors"
                    classList={{
                      "bg-background text-foreground shadow-xs": isSelected(),
                      "text-muted-foreground hover:text-foreground": !isSelected(),
                    }}
                  >
                    <Text class="text-xs font-medium">{option().label}</Text>
                  </Toggle>
                );
              }}
            </Each>
          </ToggleGroup>
          <HoverBaseButton
            disabled={loading() || props.environmentId === null}
            accessibilityLabel="Refresh usage"
            testID="usage-refresh-btn"
            onPress={() => {
              const envId = props.environmentId;
              if (envId !== null) void fetchSummary(envId, activeDays());
            }}
            class="h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background hover:bg-accent disabled:opacity-50"
          >
            <UiIcon
              name="refresh"
              motion={loading() ? "spin" : undefined}
              class="size-3.5 tint-foreground"
            />
          </HoverBaseButton>
        </View>
      </View>

      <If when={props.environmentId !== null} else={
        <Empty class="border border-dashed border-border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
            <EmptyTitle>No environment connected</EmptyTitle>
            <EmptyDescription>
              Connect to a c-gear server to inspect token and prompt cache usage.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      }>
        <If when={loadError()}>
          {(err) => (
            <Alert variant="destructive" testID="usage-error-alert">
              <AlertDescription>{err()}</AlertDescription>
            </Alert>
          )}
        </If>

        <If
          when={view() !== null}
          else={
            <If when={loading()} else={
              <Empty class="border border-dashed border-border py-10">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                  <EmptyTitle>No usage data</EmptyTitle>
                  <EmptyDescription>
                    Token and cache metrics appear once runs complete.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            }>
              <View class="flex-row items-center justify-center gap-2 py-12" testID="usage-loading">
                <Spinner class="size-4" />
                <Text class="text-sm text-muted-foreground">Loading usage summary…</Text>
              </View>
            </If>
          }
        >
          <If
            when={(view()?.totals.runCount ?? 0) > 0}
            else={
              <Empty class="border border-dashed border-border py-10" testID="usage-empty">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                  <EmptyTitle>No runs recorded in this range</EmptyTitle>
                  <EmptyDescription>
                    Try expanding the time range to see older activity, or run a thread to start tracking token and cache metrics.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            }
          >
            {/* Top KPI Summary Cards */}
            <View class="flex-row gap-3" testID="usage-kpi-row">
              <KpiCard
                title="Total Tokens"
                testID="usage-kpi-total"
                value={() => formatTokenCount(view()?.totals.totalTokens ?? 0)}
                detail={() => {
                  const t = view()?.totals;
                  if (!t) return "";
                  return `${formatExactCount(t.runCount)} ${t.runCount === 1 ? "run" : "runs"} · ${formatExactCount(t.threadCount)} ${t.threadCount === 1 ? "thread" : "threads"}`;
                }}
              />
              <KpiCard
                title="Cache Hit Rate"
                testID="usage-kpi-cache-hit"
                value={() => formatPercent(view()?.totalCacheHitRate ?? null)}
                detail={() =>
                  `${formatTokenCount(view()?.totals.cacheReadTokens ?? 0)} cached of ${formatTokenCount(
                    (view()?.totals.inputTokens ?? 0) +
                      (view()?.totals.cacheReadTokens ?? 0) +
                      (view()?.totals.cacheWriteTokens ?? 0),
                  )} input`
                }
              >
                <Progress
                  value={cacheHitPercent()}
                  accessibilityLabel="Prompt cache hit rate"
                  class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                  trackClass="h-full w-full"
                  indicatorClass={cacheHitIndicatorClass()}
                />
              </KpiCard>
            </View>

            <View class="flex-row gap-3">
              <KpiCard
                title="Cache Breakdown"
                testID="usage-kpi-cache-breakdown"
                value={() => formatTokenCount(view()?.totals.cacheReadTokens ?? 0)}
                detail={() => {
                  const t = view()?.totals;
                  if (!t) return "";
                  return `Write ${formatTokenCount(t.cacheWriteTokens)} · Uncached ${formatTokenCount(t.inputTokens)}`;
                }}
              />
              <KpiCard
                title="Output & Est. Cost"
                testID="usage-kpi-output-cost"
                value={() => formatUsd(view()?.estimatedCostUsd ?? null)}
                badge={() =>
                  view()?.hasUnpricedModels
                    ? `${formatPercent(view()?.unpricedTokenShare ?? 0)} unpriced`
                    : null
                }
                detail={() =>
                  `${formatTokenCount(view()?.totals.outputTokens ?? 0)} output tokens · API estimate`
                }
              />
            </View>

            {/* Daily Activity */}
            <Card
              class="gap-3 border border-border/50 bg-card/50 py-4 shadow-none"
              testID="usage-daily-card"
            >
              <CardHeader class="px-4 pb-0">
                <CardTitle class="text-sm font-medium">Daily Activity</CardTitle>
                <CardDescription class="text-xs">
                  Token composition by UTC day (most recent first).
                </CardDescription>
                <CardAction>
                  <View class="flex-row items-center gap-3">
                    <View class="flex-row items-center gap-1">
                      <View class="size-2 rounded-full bg-emerald-500" />
                      <Text class="text-[11px] text-muted-foreground">Cache read</Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <View class="size-2 rounded-full bg-amber-500" />
                      <Text class="text-[11px] text-muted-foreground">Cache write</Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <View class="size-2 rounded-full bg-sky-500" />
                      <Text class="text-[11px] text-muted-foreground">Uncached</Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <View class="size-2 rounded-full bg-foreground/80" />
                      <Text class="text-[11px] text-muted-foreground">Output</Text>
                    </View>
                  </View>
                </CardAction>
              </CardHeader>
              <CardContent class="gap-1.5 px-4 pt-0">
                <Each of={dailyRows()} key={(row) => row.date}>
                  {(row) => (
                    <View class="flex-row items-center gap-3 py-0.5">
                      <Text class="w-20 shrink-0 font-mono text-[11px] text-muted-foreground">
                        {row().date}
                      </Text>
                      <View class="h-3 flex-1 min-w-0 flex-row overflow-hidden rounded-sm bg-muted/60">
                        <If when={row().cacheReadPct > 0}>
                          <View
                            class="h-full bg-emerald-500"
                            style={{ flexGrow: row().cacheReadPct }}
                          />
                        </If>
                        <If when={row().cacheWritePct > 0}>
                          <View
                            class="h-full bg-amber-500"
                            style={{ flexGrow: row().cacheWritePct }}
                          />
                        </If>
                        <If when={row().uncachedPct > 0}>
                          <View
                            class="h-full bg-sky-500"
                            style={{ flexGrow: row().uncachedPct }}
                          />
                        </If>
                        <If when={row().outputPct > 0}>
                          <View
                            class="h-full bg-foreground/80"
                            style={{ flexGrow: row().outputPct }}
                          />
                        </If>
                        <If when={row().remainderPct > 0}>
                          <View
                            class="h-full"
                            style={{ flexGrow: row().remainderPct }}
                          />
                        </If>
                      </View>
                      <Text class="w-16 shrink-0 text-right font-mono text-[11px] tabular-nums text-foreground">
                        {formatTokenCount(row().totalTokens)}
                      </Text>
                      <Text class="w-14 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                        {`${row().runCount}r`}
                      </Text>
                    </View>
                  )}
                </Each>
              </CardContent>
            </Card>

            {/* By Model DataTable */}
            <Card
              class="gap-3 border border-border/50 bg-card/50 py-4 shadow-none"
              testID="usage-models-card"
            >
              <CardHeader class="px-4 pb-0">
                <CardTitle class="text-sm font-medium">By Model</CardTitle>
                <CardDescription class="text-xs">
                  Click column headers to sort. Models marked with * use custom local rates.
                </CardDescription>
                <CardAction>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    label={editorOpen() ? "Hide rate editor" : "Edit rates"}
                    testID="usage-edit-rates-btn"
                    onPress={() => {
                      if (editorOpen()) {
                        editorOpen.set(false);
                      } else {
                        const firstModel = sortedModels()[0]?.modelId ?? "";
                        loadEditorForModel(firstModel);
                      }
                    }}
                  />
                </CardAction>
              </CardHeader>
              <CardContent class="gap-3 px-4 pt-0">
                <View
                  class="overflow-hidden rounded-md border border-border/50"
                  style={{ height: tableHeightForRows(modelTableData().length) }}
                >
                  <DataTable
                    testID="usage-models-table"
                    accessibilityLabel="Usage by model"
                    columns={MODEL_COLUMNS}
                    data={modelTableData()}
                    sort={modelSort()}
                    onSortChange={({ sort }) => modelSort.set(sort)}
                    stripe
                    resizableColumns
                    fontSize={12}
                    rowHeight={28}
                    headerHeight={30}
                    classes={USAGE_TABLE_CLASSES}
                    class="h-full w-full"
                    onSelectionChange={({ selection }) => {
                      const rowIdx = selection?.row;
                      if (rowIdx !== null && rowIdx !== undefined) {
                        const picked = sortedModels()[rowIdx];
                        if (picked) loadEditorForModel(picked.modelId);
                      }
                    }}
                  />
                </View>

                {/* Inline Custom Rate Editor */}
                <If when={editorOpen()}>
                  <View
                    class="gap-3 rounded-lg border border-border/50 bg-muted/20 p-3.5"
                    testID="usage-rate-editor"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-semibold text-foreground">
                        Custom Model Rates (USD per 1M tokens)
                      </Text>
                      <UiButton
                        variant="ghost"
                        size="sm"
                        label="Close"
                        onPress={() => editorOpen.set(false)}
                      />
                    </View>

                    <If when={availableEditorModels().length > 0}>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={availableEditorModels()} key={(id) => id}>
                          {(id) => (
                            <BaseButton
                              onPress={() => loadEditorForModel(id())}
                              class="cursor-pointer rounded-md border px-2 py-1 text-[11px] font-mono transition-colors"
                              classList={{
                                "border-ring bg-accent text-foreground":
                                  editorModelId() === id(),
                                "border-border bg-background text-muted-foreground hover:text-foreground":
                                  editorModelId() !== id(),
                              }}
                            >
                              <Text class="font-mono text-[11px]">{id()}</Text>
                            </BaseButton>
                          )}
                        </Each>
                      </View>
                    </If>

                    <View class="gap-1">
                      <Text class="text-[11px] font-medium text-muted-foreground">Model ID</Text>
                      <Input
                        value={editorModelId()}
                        onChange={({ value }) => {
                          editorModelId.set(value);
                          editorError.set(null);
                        }}
                        placeholder="e.g. claude-sonnet-4-6"
                        testID="usage-rate-model-id"
                        class="h-8 font-mono text-xs"
                      />
                    </View>

                    <View class="flex-row gap-2.5">
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-[11px] font-medium text-muted-foreground">Input $/1M</Text>
                        <NumberInput
                          value={editorInputRate()}
                          min={0}
                          step={0.05}
                          testID="usage-rate-input"
                          accessibilityLabel="Input cost per million tokens"
                          onChange={({ value }) => editorInputRate.set(value)}
                          class={NUMBER_INPUT_CLASS}
                          inputClass={NUMBER_INPUT_FIELD_CLASS}
                          decrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-r border-input`}
                          incrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-l border-input`}
                        />
                      </View>
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-[11px] font-medium text-muted-foreground">Output $/1M</Text>
                        <NumberInput
                          value={editorOutputRate()}
                          min={0}
                          step={0.1}
                          testID="usage-rate-output"
                          accessibilityLabel="Output cost per million tokens"
                          onChange={({ value }) => editorOutputRate.set(value)}
                          class={NUMBER_INPUT_CLASS}
                          inputClass={NUMBER_INPUT_FIELD_CLASS}
                          decrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-r border-input`}
                          incrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-l border-input`}
                        />
                      </View>
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          Cache Read $/1M
                        </Text>
                        <NumberInput
                          value={editorCacheReadRate()}
                          min={0}
                          step={0.01}
                          placeholder="Input"
                          testID="usage-rate-cache-read"
                          accessibilityLabel="Cache read cost per million tokens"
                          onChange={({ value }) => editorCacheReadRate.set(value)}
                          class={NUMBER_INPUT_CLASS}
                          inputClass={NUMBER_INPUT_FIELD_CLASS}
                          decrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-r border-input`}
                          incrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-l border-input`}
                        />
                      </View>
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          Cache Write $/1M
                        </Text>
                        <NumberInput
                          value={editorCacheWriteRate()}
                          min={0}
                          step={0.05}
                          placeholder="Input"
                          testID="usage-rate-cache-write"
                          accessibilityLabel="Cache write cost per million tokens"
                          onChange={({ value }) => editorCacheWriteRate.set(value)}
                          class={NUMBER_INPUT_CLASS}
                          inputClass={NUMBER_INPUT_FIELD_CLASS}
                          decrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-r border-input`}
                          incrementButtonClass={`${NUMBER_INPUT_BTN_CLASS} border-l border-input`}
                        />
                      </View>
                    </View>

                    <If when={editorError()}>
                      {(msg) => (
                        <Text class="text-xs text-destructive">{msg()}</Text>
                      )}
                    </If>

                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[11px] text-muted-foreground">
                        Blank cache rates default to the input rate. Explicit 0 means free. Stored locally.
                      </Text>
                      <View class="shrink-0 flex-row items-center gap-2">
                        <If when={hasCustomOverrideForEditor()}>
                          <UiButton
                            variant="secondary"
                            size="sm"
                            label="Reset"
                            testID="usage-rate-reset-btn"
                            onPress={() => void resetEditorRate()}
                          />
                        </If>
                        <UiButton
                          variant="primary"
                          size="sm"
                          label="Save rate"
                          testID="usage-rate-save-btn"
                          onPress={() => void saveEditorRate()}
                        />
                      </View>
                    </View>
                  </View>
                </If>
              </CardContent>
            </Card>

            {/* By Project DataTable */}
            <Card
              class="gap-3 border border-border/50 bg-card/50 py-4 shadow-none"
              testID="usage-projects-card"
            >
              <CardHeader class="px-4 pb-0">
                <CardTitle class="text-sm font-medium">By Project</CardTitle>
                <CardDescription class="text-xs">
                  Aggregated token and prompt cache totals per project.
                </CardDescription>
              </CardHeader>
              <CardContent class="px-4 pt-0">
                <View
                  class="overflow-hidden rounded-md border border-border/50"
                  style={{ height: tableHeightForRows(projectTableData().length) }}
                >
                  <DataTable
                    testID="usage-projects-table"
                    accessibilityLabel="Usage by project"
                    columns={PROJECT_COLUMNS}
                    data={projectTableData()}
                    sort={projectSort()}
                    onSortChange={({ sort }) => projectSort.set(sort)}
                    stripe
                    resizableColumns
                    fontSize={12}
                    rowHeight={28}
                    headerHeight={30}
                    classes={USAGE_TABLE_CLASSES}
                    class="h-full w-full"
                  />
                </View>
              </CardContent>
            </Card>
          </If>
        </If>
      </If>
    </View>
  );
}
