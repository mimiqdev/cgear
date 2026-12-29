import { computed, effect, signal, Text, untracked, View, type Accessor } from "nsh";
import { Button as BaseButton, Toggle, ToggleGroup } from "nsh/base";
import { Spinner } from "nsh-shadcn";

import type {
  EnvironmentId,
  TopicId,
  TopicUsageSummaryResponse,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import { computeTopicUsageSummary, pluralize } from "./topicUsageLogic";
import {
  USAGE_RANGE_OPTIONS,
  formatExactCount,
  formatPercent,
  formatTokenCount,
  type UsageRangeKey,
} from "./usageStats";

export interface TopicOverviewUsageSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  topicId: Accessor<TopicId>;
}

interface SplitSideData {
  label: string;
  tokens: number;
  runs: number;
  share: number;
  unknown: number;
}

function SplitRow(props: {
  label: string;
  left: Accessor<SplitSideData>;
  right: Accessor<SplitSideData>;
  leftBarClass: string;
  rightBarClass: string;
  hasTokens: Accessor<boolean>;
  footnote?: Accessor<string | null>;
  testID: string;
}) {
  const leftGrow = computed(() => Math.max(0, props.left().share * 100));
  const rightGrow = computed(() => Math.max(0, props.right().share * 100));
  const formatMeta = (side: SplitSideData, hasTokens: boolean) => {
    const base = `${formatExactCount(side.runs)}r${
      side.unknown > 0 ? ` · ${formatExactCount(side.unknown)}?` : ""
    }`;
    return hasTokens ? `(${formatPercent(side.share)} · ${base})` : `(${base})`;
  };

  return (
    <View class="min-w-0 flex flex-col gap-1.5" testID={props.testID}>
      <Text class="text-[11px] font-medium text-muted-foreground">{props.label}</Text>
      <View class="h-2 w-full flex-row overflow-hidden rounded-full bg-muted/60">
        <If when={props.hasTokens()}>
          <If when={leftGrow() > 0}>
            <View
              class={`h-full ${props.leftBarClass}`}
              style={{ flexGrow: leftGrow() }}
            />
          </If>
          <If when={rightGrow() > 0}>
            <View
              class={`h-full ${props.rightBarClass}`}
              style={{ flexGrow: rightGrow() }}
            />
          </If>
        </If>
      </View>
      <View class="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <View class={`size-2 shrink-0 rounded-full ${props.leftBarClass}`} />
          <Text class="text-[11px] text-foreground tabular-nums">
            {() => `${props.left().label} ${formatTokenCount(props.left().tokens)}`}
          </Text>
          <Text class="text-[11px] text-muted-foreground tabular-nums">
            {() => formatMeta(props.left(), props.hasTokens())}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 min-w-0">
          <View class={`size-2 shrink-0 rounded-full ${props.rightBarClass}`} />
          <Text class="text-[11px] text-foreground tabular-nums">
            {() => `${props.right().label} ${formatTokenCount(props.right().tokens)}`}
          </Text>
          <Text class="text-[11px] text-muted-foreground tabular-nums">
            {() => formatMeta(props.right(), props.hasTokens())}
          </Text>
        </View>
      </View>
      <If when={props.footnote?.() ?? null}>
        {(note: Accessor<string>) => (
          <Text class="text-[11px] leading-snug text-muted-foreground tabular-nums">{note()}</Text>
        )}
      </If>
    </View>
  );
}

export function TopicOverviewUsageSection(props: TopicOverviewUsageSectionProps) {
  const range = signal<UsageRangeKey>("30d");
  const rawSummary = signal<TopicUsageSummaryResponse | null>(null);
  const loading = signal(false);
  const loadError = signal<string | null>(null);

  let requestSeq = 0;
  let lastQueryKey: string | null = null;

  const activeDays = computed(() =>
    USAGE_RANGE_OPTIONS.find((opt) => opt.key === range())?.days,
  );

  const view = computed(() => {
    const raw = rawSummary();
    if (raw === null) return null;
    return computeTopicUsageSummary(raw);
  });

  async function fetchUsage(
    envId: EnvironmentId,
    tid: TopicId,
    days: number | undefined,
  ): Promise<void> {
    const seq = ++requestSeq;
    const queryKey = `${envId}\0${tid}\0${days ?? "all"}`;
    // Clear stale totals when switching Topic/environment/range; keep them on same-query manual refresh.
    if (queryKey !== lastQueryKey) {
      lastQueryKey = queryKey;
      rawSummary.set(null);
    }
    loading.set(true);
    loadError.set(null);
    try {
      const data = await props.registry.fetchTopicUsageSummary(
        envId,
        tid,
        days === undefined ? undefined : { days },
      );
      if (seq !== requestSeq) return;
      rawSummary.set(data);
    } catch (err) {
      if (seq !== requestSeq) return;
      loadError.set(describeError(err));
    } finally {
      if (seq === requestSeq) {
        loading.set(false);
      }
    }
  }

  effect(() => {
    const envId = props.environmentId;
    const tid = props.topicId();
    const days = activeDays();
    untracked(() => {
      void fetchUsage(envId, tid, days);
    });
  });

  const leadSide = computed<SplitSideData>(() => {
    const raw = rawSummary();
    const v = view();
    return {
      label: "Lead",
      tokens: v?.leadTokens ?? 0,
      runs: raw?.lead.runCount ?? 0,
      share: v?.leadShare ?? 0,
      unknown: raw?.unknownRuns.lead ?? 0,
    };
  });

  const workerSide = computed<SplitSideData>(() => {
    const raw = rawSummary();
    const v = view();
    return {
      label: "Workers",
      tokens: v?.workerTokens ?? 0,
      runs: raw?.workers.runCount ?? 0,
      share: v?.workerShare ?? 0,
      unknown: raw?.unknownRuns.workers ?? 0,
    };
  });

  const humanSide = computed<SplitSideData>(() => {
    const raw = rawSummary();
    const v = view();
    return {
      label: "Human",
      tokens: v?.humanTokens ?? 0,
      runs: raw?.human.runCount ?? 0,
      share: v?.humanShare ?? 0,
      unknown: raw?.unknownRuns.human ?? 0,
    };
  });

  const autoSide = computed<SplitSideData>(() => {
    const raw = rawSummary();
    const v = view();
    return {
      label: "Auto",
      tokens: v?.autoTokens ?? 0,
      runs: raw?.auto.runCount ?? 0,
      share: v?.autoShare ?? 0,
      unknown: raw?.unknownRuns.auto ?? 0,
    };
  });

  const hasTokens = computed(() => (view()?.totalTokens ?? 0) > 0);

  const leadAutoFootnote = computed(() => {
    const raw = rawSummary();
    const v = view();
    if (!raw || !v) return null;
    const known = raw.leadAuto.runCount;
    const unknown = raw.unknownRuns.leadAuto;
    if (known === 0 && unknown === 0) return null;
    const base = `Lead auto-wakes: ${formatTokenCount(v.leadAutoTokens)} (${pluralize(known, "known run")}${
      v.totalTokens > 0 ? ` · ${formatPercent(v.leadAutoShareOfTotal)} of Topic` : ""
    })`;
    return unknown > 0
      ? `${base} · ${pluralize(unknown, "unknown run")}`
      : base;
  });

  return (
    <View
      class="min-w-0 flex flex-col gap-3 border-t border-border/50 pt-5"
      testID="topic-usage-section"
    >
      {/* Header + Range Controls */}
      <View class="min-w-0 flex-row flex-wrap items-center justify-between gap-2">
        <View class="min-w-0 flex-row items-center gap-2">
          <Text class="text-xs font-medium text-foreground">Topic Usage</Text>
          <If when={loading() && rawSummary() !== null}>
            <Spinner class="size-3" />
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <ToggleGroup
            axis="horizontal"
            accessibilityLabel="Topic usage time range"
            testID="topic-usage-range-group"
            class="flex-row items-center rounded-md border border-border/60 bg-muted/35 p-0.5 gap-0.5"
          >
            <Each of={USAGE_RANGE_OPTIONS} key={(opt) => opt.key}>
              {(opt) => {
                const selected = () => range() === opt().key;
                return (
                  <Toggle
                    pressed={selected()}
                    testID={`topic-usage-range-${opt().key}`}
                    accessibilityLabel={`Show ${opt().label} topic usage`}
                    onChange={() => range.set(opt().key)}
                    class="h-6 cursor-pointer items-center justify-center rounded px-2 text-[11px] font-medium transition-colors"
                    classList={{
                      "bg-background text-foreground shadow-xs": selected(),
                      "text-muted-foreground hover:text-foreground": !selected(),
                    }}
                  >
                    <Text class="text-[11px] font-medium">{opt().label}</Text>
                  </Toggle>
                );
              }}
            </Each>
          </ToggleGroup>
          <BaseButton
            disabled={loading()}
            accessibilityLabel="Refresh topic usage"
            testID="topic-usage-refresh-btn"
            onPress={() => void fetchUsage(props.environmentId, props.topicId(), activeDays())}
            class="h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border/60 bg-background hover:bg-accent disabled:opacity-50"
          >
            <UiIcon
              name="refresh"
              motion={loading() ? "spin" : undefined}
              class="size-3 tint-foreground"
            />
          </BaseButton>
        </View>
      </View>

      <If when={loadError()}>
        {(err: Accessor<string>) => (
          <Text class="text-xs text-destructive" testID="topic-usage-error">
            {err()}
          </Text>
        )}
      </If>

      <If when={loading() && rawSummary() === null}>
        <View class="flex-row items-center gap-2 py-2" testID="topic-usage-loading">
          <Spinner class="size-3.5" />
          <Text class="text-xs text-muted-foreground">Loading Topic usage…</Text>
        </View>
      </If>

      <If when={rawSummary() !== null && view() !== null}>
        <View class="min-w-0 flex flex-col gap-3.5">
          {/* Top Metric Summary */}
          <View
            class="flex-row flex-wrap items-start gap-x-6 gap-y-2.5"
            testID="topic-usage-summary-row"
          >
            <View class="min-w-0 flex flex-col gap-0.5">
              <Text class="text-[11px] text-muted-foreground">Known Tokens</Text>
              <Text
                class="font-mono text-base font-semibold tracking-tight tabular-nums text-foreground"
                testID="topic-usage-total-tokens"
              >
                {() => (view()?.hasAnyKnownUsage ? formatTokenCount(view()?.totalTokens ?? 0) : "—")}
              </Text>
              <Text class="text-[11px] text-muted-foreground tabular-nums">
                {() => {
                  const raw = rawSummary();
                  if (!raw) return "";
                  return `${pluralize(raw.totals.runCount, "known run")}${
                    raw.unknownRuns.total > 0
                      ? ` · ${pluralize(raw.unknownRuns.total, "unknown")}`
                      : ""
                  }`;
                }}
              </Text>
            </View>

            <View class="min-w-0 flex flex-col gap-0.5">
              <Text class="text-[11px] text-muted-foreground">Workers</Text>
              <Text
                class="font-mono text-base font-semibold tracking-tight tabular-nums text-foreground"
                testID="topic-usage-worker-count"
              >
                {() => formatExactCount(rawSummary()?.workerCount ?? 0)}
              </Text>
              <Text class="text-[11px] text-muted-foreground tabular-nums">
                {() => view()?.workerCountDetail ?? ""}
              </Text>
            </View>

            <If when={(rawSummary()?.unknownRuns.total ?? 0) > 0}>
              <View
                class="min-w-0 flex flex-col gap-0.5"
                testID="topic-usage-unknown-metric"
              >
                <Text class="text-[11px] text-amber-700 dark:text-amber-400">Unknown Usage</Text>
                <Text class="font-mono text-base font-semibold tracking-tight tabular-nums text-amber-700 dark:text-amber-400">
                  {() => pluralize(rawSummary()?.unknownRuns.total ?? 0, "run")}
                </Text>
                <Text class="text-[11px] text-muted-foreground">Not counted as 0</Text>
              </View>
            </If>
          </View>

          <If
            when={view()?.hasAnyRunsOrUnknown ?? false}
            else={
              <Text class="text-xs text-muted-foreground" testID="topic-usage-empty">
                No runs recorded for this Topic in the selected range.
              </Text>
            }
          >
            <View class="min-w-0 flex flex-col gap-3">
              <SplitRow
                testID="topic-usage-lead-worker-split"
                label="Lead vs Workers"
                left={leadSide}
                right={workerSide}
                leftBarClass="bg-primary"
                rightBarClass="bg-sky-500"
                hasTokens={hasTokens}
              />

              <SplitRow
                testID="topic-usage-human-auto-split"
                label="Human vs Auto Turns"
                left={humanSide}
                right={autoSide}
                leftBarClass="bg-emerald-500"
                rightBarClass="bg-amber-500"
                hasTokens={hasTokens}
                footnote={leadAutoFootnote}
              />
            </View>
          </If>

          {/* By Model — flat hairline list */}
          <If when={(view()?.models.length ?? 0) > 0}>
            <View class="min-w-0 flex flex-col gap-1" testID="topic-usage-models-list">
              <Text class="text-[11px] font-medium text-muted-foreground">By Model</Text>
              <Each of={view()?.models ?? []} key={(row) => row.key}>
                {(row, idx) => (
                  <View class="min-w-0 flex flex-col">
                    <If when={idx() > 0}>
                      <View class="h-px bg-border/35" />
                    </If>
                    <View class="min-w-0 flex-row items-center justify-between gap-2 py-1.5">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Text class="truncate font-mono text-[11px] text-foreground">
                          {() => row().modelId}
                        </Text>
                        <Text class="shrink-0 text-[11px] text-muted-foreground/80">
                          {() => row().providerInstanceId}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-3">
                        <Text class="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {() => `${formatExactCount(row().totals.runCount)}r`}
                        </Text>
                        <Text class="font-mono text-[11px] tabular-nums text-foreground">
                          {() => formatTokenCount(row().effectiveTokens)}
                        </Text>
                        <Text class="w-10 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                          {() => formatPercent(row().share)}
                        </Text>
                      </View>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Honest Scope & Data Boundaries */}
          <View class="min-w-0 flex flex-col gap-0.5 pt-0.5" testID="topic-usage-boundaries">
            <If when={view()?.unknownSummaryText ?? null}>
              {(text: Accessor<string>) => (
                <Text
                  class="text-[11px] leading-snug text-amber-700 dark:text-amber-400"
                  testID="topic-usage-unknown-note"
                >
                  {text()}
                </Text>
              )}
            </If>
            <Text class="text-[11px] leading-snug text-muted-foreground/85">
              {() => view()?.scopeBoundaryText ?? ""}
            </Text>
            <Text class="text-[11px] leading-snug text-muted-foreground/85">
              {() => view()?.remoteBoundaryText ?? ""}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
