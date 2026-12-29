import type {
  TopicUsageSummaryResponse,
  UsageModelBucket,
} from "../contracts";
import {
  effectiveTotalTokens,
  formatExactCount,
  formatPercent,
  formatTokenCount,
  tokenShare,
} from "./usageStats";

export interface TopicUsageModelRow extends UsageModelBucket {
  readonly key: string;
  readonly effectiveTokens: number;
  readonly share: number;
}

export interface ComputedTopicUsageSummary {
  readonly totalTokens: number;
  readonly leadTokens: number;
  readonly workerTokens: number;
  readonly leadShare: number;
  readonly workerShare: number;
  readonly humanTokens: number;
  readonly autoTokens: number;
  readonly humanShare: number;
  readonly autoShare: number;
  readonly leadAutoTokens: number;
  readonly leadAutoShareOfTotal: number;
  readonly hasAnyKnownUsage: boolean;
  readonly hasAnyRunsOrUnknown: boolean;
  readonly unknownSummaryText: string | null;
  readonly scopeBoundaryText: string;
  readonly remoteBoundaryText: string;
  readonly workerCountDetail: string;
  readonly models: readonly TopicUsageModelRow[];
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${formatExactCount(count)} ${count === 1 ? singular : plural}`;
}

export function formatSplitSideValue(tokens: number, runs: number, unknown: number): string {
  if (runs === 0 && unknown > 0) return "—";
  return formatTokenCount(tokens);
}

export function formatSplitSideMeta(
  side: { readonly runs: number; readonly share: number; readonly unknown: number },
  hasTokens: boolean,
): string {
  const base = `${formatExactCount(side.runs)}r${
    side.unknown > 0 ? ` · ${formatExactCount(side.unknown)}?` : ""
  }`;
  if (side.runs === 0 && side.unknown > 0) return `(${base})`;
  return hasTokens ? `(${formatPercent(side.share)} · ${base})` : `(${base})`;
}

export function formatLeadAutoFootnote(
  summary: TopicUsageSummaryResponse,
  totalTokens: number,
  leadAutoTokens: number,
  leadAutoShareOfTotal: number,
): string | null {
  const known = summary.leadAuto.runCount;
  const unknown = summary.unknownRuns.leadAuto;
  if (known === 0 && unknown === 0) return null;
  if (known === 0) {
    return `Lead auto-wakes: — (${pluralize(unknown, "unknown run")})`;
  }
  const base = `Lead auto-wakes: ${formatTokenCount(leadAutoTokens)} (${pluralize(known, "known run")}${
    totalTokens > 0 ? ` · ${formatPercent(leadAutoShareOfTotal)} of Topic` : ""
  })`;
  return unknown > 0 ? `${base} · ${pluralize(unknown, "unknown run")}` : base;
}

export function computeTopicUsageSummary(
  summary: TopicUsageSummaryResponse,
): ComputedTopicUsageSummary {
  const totalTokens = effectiveTotalTokens(summary.totals);
  const leadTokens = effectiveTotalTokens(summary.lead);
  const workerTokens = effectiveTotalTokens(summary.workers);
  const humanTokens = effectiveTotalTokens(summary.human);
  const autoTokens = effectiveTotalTokens(summary.auto);
  const leadAutoTokens = effectiveTotalTokens(summary.leadAuto);

  const models: TopicUsageModelRow[] = summary.byModel
    .map((bucket) => {
      const effectiveTokens = effectiveTotalTokens(bucket.totals);
      return {
        ...bucket,
        key: `${bucket.providerInstanceId}:${bucket.modelId}`,
        effectiveTokens,
        share: tokenShare(effectiveTokens, totalTokens),
      };
    })
    .sort(
      (a, b) =>
        b.effectiveTokens - a.effectiveTokens ||
        a.providerInstanceId.localeCompare(b.providerInstanceId) ||
        a.modelId.localeCompare(b.modelId),
    );

  const unknown = summary.unknownRuns;
  let unknownSummaryText: string | null = null;
  if (unknown.total > 0) {
    const parts: string[] = [];
    if (unknown.lead > 0) parts.push(`Lead ${formatExactCount(unknown.lead)}`);
    if (unknown.workers > 0) parts.push(`Workers ${formatExactCount(unknown.workers)}`);
    const originParts: string[] = [];
    if (unknown.human > 0) originParts.push(`Human ${formatExactCount(unknown.human)}`);
    if (unknown.auto > 0) originParts.push(`Auto ${formatExactCount(unknown.auto)}`);
    const details = [...parts, ...originParts].join(" · ");
    unknownSummaryText = `${pluralize(unknown.total, "run")} with unknown usage (not counted as 0)${details ? ` — ${details}` : ""}`;
  }

  const archivedBase = summary.includesArchivedWorkers
    ? "Includes local Lead and direct subagent Workers (archived included; plain forks excluded)."
    : "Local Lead (incl. scratch) & unarchived direct Workers only — plain forks excluded.";
  const scopeBoundaryText =
    !summary.includesArchivedWorkers && summary.archivedWorkerCount > 0
      ? `${archivedBase} Excludes ${pluralize(summary.archivedWorkerCount, "archived Worker")}.`
      : archivedBase;

  const remoteBoundaryText =
    summary.remoteDelegationCount > 0
      ? `Excludes ${pluralize(summary.remoteDelegationCount, "remote delegation")} (remote Worker usage not synced).`
      : "Local data only — remote Worker usage is not synced.";

  const workerCountDetail =
    summary.workers.threadCount > 0 && summary.workers.threadCount !== summary.workerCount
      ? `${pluralize(summary.workers.threadCount, "with usage", "with usage")} in range`
      : summary.workers.runCount > 0
        ? `${pluralize(summary.workers.runCount, "known run")}`
        : "No reported runs in range";

  return {
    totalTokens,
    leadTokens,
    workerTokens,
    leadShare: tokenShare(leadTokens, totalTokens),
    workerShare: tokenShare(workerTokens, totalTokens),
    humanTokens,
    autoTokens,
    humanShare: tokenShare(humanTokens, totalTokens),
    autoShare: tokenShare(autoTokens, totalTokens),
    leadAutoTokens,
    leadAutoShareOfTotal: tokenShare(leadAutoTokens, totalTokens),
    hasAnyKnownUsage: summary.totals.runCount > 0,
    hasAnyRunsOrUnknown: summary.totals.runCount > 0 || unknown.total > 0,
    unknownSummaryText,
    scopeBoundaryText,
    remoteBoundaryText,
    workerCountDetail,
    models,
  };
}
