import { Storage } from "nsh";
import type {
  UsageDailyBucket,
  UsageModelBucket,
  UsageProjectBucket,
  UsageSummaryResponse,
  UsageTotals,
} from "../contracts";

export const USAGE_MODEL_PRICES_STORAGE_KEY = "cgear.usage.modelPrices.v1";

export type UsageRangeKey = "7d" | "30d" | "90d" | "all";

export interface UsageRangeOption {
  readonly key: UsageRangeKey;
  readonly label: string;
  readonly days: number | undefined;
}

export const USAGE_RANGE_OPTIONS: readonly UsageRangeOption[] = [
  { key: "7d", label: "7d", days: 7 },
  { key: "30d", label: "30d", days: 30 },
  { key: "90d", label: "90d", days: 90 },
  { key: "all", label: "All", days: undefined },
];

export interface UsageModelPriceRate {
  readonly inputCostPerMillionTokens: number;
  readonly outputCostPerMillionTokens: number;
  /** Defaults to `inputCostPerMillionTokens` when omitted. Explicit `0` means free. */
  readonly cacheReadCostPerMillionTokens?: number;
  /** Defaults to `inputCostPerMillionTokens` when omitted. Explicit `0` means free. */
  readonly cacheWriteCostPerMillionTokens?: number;
}

export interface UsagePriceTableEntry {
  readonly match: string;
  readonly rate: UsageModelPriceRate;
}

/**
 * Sensible default API rates (USD per 1M tokens) for common Claude, Gemini, and GPT/Codex models.
 * Ordered most-specific first so substring matching resolves correctly.
 */
export const DEFAULT_USAGE_MODEL_PRICES: readonly UsagePriceTableEntry[] = [
  // Anthropic Claude
  {
    match: "claude-opus-4",
    rate: {
      inputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 1.5,
      cacheWriteCostPerMillionTokens: 18.75,
      outputCostPerMillionTokens: 75,
    },
  },
  {
    match: "claude-sonnet-4",
    rate: {
      inputCostPerMillionTokens: 3,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 3.75,
      outputCostPerMillionTokens: 15,
    },
  },
  {
    match: "claude-haiku-4",
    rate: {
      inputCostPerMillionTokens: 0.8,
      cacheReadCostPerMillionTokens: 0.08,
      cacheWriteCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 4,
    },
  },
  {
    match: "claude-3-5-sonnet",
    rate: {
      inputCostPerMillionTokens: 3,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 3.75,
      outputCostPerMillionTokens: 15,
    },
  },
  {
    match: "claude-3-5-haiku",
    rate: {
      inputCostPerMillionTokens: 0.8,
      cacheReadCostPerMillionTokens: 0.08,
      cacheWriteCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 4,
    },
  },
  {
    match: "claude-3-opus",
    rate: {
      inputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 1.5,
      cacheWriteCostPerMillionTokens: 18.75,
      outputCostPerMillionTokens: 75,
    },
  },
  // OpenAI GPT / Codex
  {
    match: "gpt-5.4",
    rate: {
      inputCostPerMillionTokens: 2.5,
      cacheReadCostPerMillionTokens: 0.25,
      cacheWriteCostPerMillionTokens: 2.5,
      outputCostPerMillionTokens: 15,
    },
  },
  {
    match: "gpt-5-mini",
    rate: {
      inputCostPerMillionTokens: 0.25,
      cacheReadCostPerMillionTokens: 0.025,
      cacheWriteCostPerMillionTokens: 0.25,
      outputCostPerMillionTokens: 2,
    },
  },
  {
    match: "gpt-5-codex",
    rate: {
      inputCostPerMillionTokens: 1.25,
      cacheReadCostPerMillionTokens: 0.125,
      cacheWriteCostPerMillionTokens: 1.25,
      outputCostPerMillionTokens: 10,
    },
  },
  {
    match: "gpt-5",
    rate: {
      inputCostPerMillionTokens: 1.25,
      cacheReadCostPerMillionTokens: 0.125,
      cacheWriteCostPerMillionTokens: 1.25,
      outputCostPerMillionTokens: 10,
    },
  },
  {
    match: "gpt-4.1-mini",
    rate: {
      inputCostPerMillionTokens: 0.4,
      cacheReadCostPerMillionTokens: 0.1,
      cacheWriteCostPerMillionTokens: 0.4,
      outputCostPerMillionTokens: 1.6,
    },
  },
  {
    match: "gpt-4.1",
    rate: {
      inputCostPerMillionTokens: 2,
      cacheReadCostPerMillionTokens: 0.5,
      cacheWriteCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 8,
    },
  },
  {
    match: "gpt-4o-mini",
    rate: {
      inputCostPerMillionTokens: 0.15,
      cacheReadCostPerMillionTokens: 0.075,
      cacheWriteCostPerMillionTokens: 0.15,
      outputCostPerMillionTokens: 0.6,
    },
  },
  {
    match: "gpt-4o",
    rate: {
      inputCostPerMillionTokens: 2.5,
      cacheReadCostPerMillionTokens: 1.25,
      cacheWriteCostPerMillionTokens: 2.5,
      outputCostPerMillionTokens: 10,
    },
  },
  {
    match: "o3-mini",
    rate: {
      inputCostPerMillionTokens: 1.1,
      cacheReadCostPerMillionTokens: 0.55,
      cacheWriteCostPerMillionTokens: 1.1,
      outputCostPerMillionTokens: 4.4,
    },
  },
  {
    match: "o3",
    rate: {
      inputCostPerMillionTokens: 2,
      cacheReadCostPerMillionTokens: 0.5,
      cacheWriteCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 8,
    },
  },
  // Google Gemini
  {
    match: "gemini-2.5-pro",
    rate: {
      inputCostPerMillionTokens: 1.25,
      cacheReadCostPerMillionTokens: 0.125,
      cacheWriteCostPerMillionTokens: 1.25,
      outputCostPerMillionTokens: 10,
    },
  },
  {
    match: "gemini-2.5-flash",
    rate: {
      inputCostPerMillionTokens: 0.3,
      cacheReadCostPerMillionTokens: 0.03,
      cacheWriteCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 2.5,
    },
  },
  {
    match: "gemini-3",
    rate: {
      inputCostPerMillionTokens: 1.25,
      cacheReadCostPerMillionTokens: 0.125,
      cacheWriteCostPerMillionTokens: 1.25,
      outputCostPerMillionTokens: 10,
    },
  },
  {
    match: "gemini-2.0-flash",
    rate: {
      inputCostPerMillionTokens: 0.1,
      cacheReadCostPerMillionTokens: 0.025,
      cacheWriteCostPerMillionTokens: 0.1,
      outputCostPerMillionTokens: 0.4,
    },
  },
];

export type UsagePriceOverrides = Record<string, UsageModelPriceRate>;

export function uncachedInputTokens(totals: UsageTotals): number {
  return Math.max(0, totals.inputTokens);
}

export function totalInputTokens(totals: UsageTotals): number {
  return (
    Math.max(0, totals.inputTokens) +
    Math.max(0, totals.cacheReadTokens) +
    Math.max(0, totals.cacheWriteTokens)
  );
}

/**
 * Matches upstream T3 `cacheHitRate`: returns `null` when there are no input tokens.
 * Cache writes count as misses because input had to be processed.
 */
export function cacheHitRate(totals: UsageTotals): number | null {
  const input = totalInputTokens(totals);
  if (input <= 0) return null;
  return Math.max(0, totals.cacheReadTokens) / input;
}

export function effectiveTotalTokens(totals: UsageTotals): number {
  if (totals.totalTokens > 0) return totals.totalTokens;
  return totalInputTokens(totals) + Math.max(0, totals.outputTokens);
}

export function tokenShare(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(1, part / total);
}

export interface UsageTokenSegments {
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly sum: number;
}

export function tokenTypeSegments(totals: UsageTotals): UsageTokenSegments {
  const uncachedInput = Math.max(0, totals.inputTokens);
  const cacheRead = Math.max(0, totals.cacheReadTokens);
  const cacheWrite = Math.max(0, totals.cacheWriteTokens);
  const output = Math.max(0, totals.outputTokens);
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    sum: uncachedInput + cacheRead + cacheWrite + output,
  };
}

export function resolveModelPriceRate(
  modelId: string,
  overrides: Readonly<UsagePriceOverrides>,
): { rate: UsageModelPriceRate | null; source: "custom" | "default" | "unpriced" } {
  const trimmed = modelId.trim();
  if (trimmed !== "" && Object.prototype.hasOwnProperty.call(overrides, trimmed)) {
    return { rate: overrides[trimmed]!, source: "custom" };
  }
  const lower = trimmed.toLowerCase();
  for (const entry of DEFAULT_USAGE_MODEL_PRICES) {
    if (lower.includes(entry.match)) {
      return { rate: entry.rate, source: "default" };
    }
  }
  return { rate: null, source: "unpriced" };
}

export function estimateUsageCostUsd(
  totals: UsageTotals,
  rate: UsageModelPriceRate | null,
): number | null {
  if (rate === null) return null;
  const cacheReadRate =
    rate.cacheReadCostPerMillionTokens ?? rate.inputCostPerMillionTokens;
  const cacheWriteRate =
    rate.cacheWriteCostPerMillionTokens ?? rate.inputCostPerMillionTokens;
  const uncached = Math.max(0, totals.inputTokens);
  const cacheRead = Math.max(0, totals.cacheReadTokens);
  const cacheWrite = Math.max(0, totals.cacheWriteTokens);
  const output = Math.max(0, totals.outputTokens);
  return (
    (uncached * rate.inputCostPerMillionTokens +
      cacheRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      output * rate.outputCostPerMillionTokens) /
    1_000_000
  );
}

export interface UsageModelRow extends UsageModelBucket {
  readonly key: string;
  readonly uncachedInputTokens: number;
  readonly totalInputTokens: number;
  readonly cacheHitRate: number | null;
  readonly tokenShare: number;
  readonly rate: UsageModelPriceRate | null;
  readonly priceSource: "custom" | "default" | "unpriced";
  readonly estimatedCostUsd: number | null;
}

export interface UsageProjectRow extends UsageProjectBucket {
  readonly key: string;
  readonly cacheHitRate: number | null;
  readonly tokenShare: number;
}

export interface ComputedUsageSummary {
  readonly totals: UsageTotals;
  readonly totalCacheHitRate: number | null;
  readonly totalUncachedInputTokens: number;
  readonly estimatedCostUsd: number | null;
  readonly hasUnpricedModels: boolean;
  readonly unpricedTokenShare: number;
  readonly daily: readonly UsageDailyBucket[];
  readonly maxDailyTokens: number;
  readonly models: readonly UsageModelRow[];
  readonly projects: readonly UsageProjectRow[];
}

export function computeUsageSummary(
  summary: UsageSummaryResponse,
  overrides: Readonly<UsagePriceOverrides>,
): ComputedUsageSummary {
  const totalTokens = effectiveTotalTokens(summary.totals);
  let estimatedCost = 0;
  let hasPriced = false;
  let unpricedTokens = 0;

  const models: UsageModelRow[] = summary.byModel
    .map((bucket) => {
      const resolved = resolveModelPriceRate(bucket.modelId, overrides);
      const cost = estimateUsageCostUsd(bucket.totals, resolved.rate);
      const bucketTokens = effectiveTotalTokens(bucket.totals);
      if (cost !== null) {
        hasPriced = true;
        estimatedCost += cost;
      } else {
        unpricedTokens += bucketTokens;
      }
      return {
        ...bucket,
        key: `${bucket.providerInstanceId}:${bucket.modelId}`,
        uncachedInputTokens: uncachedInputTokens(bucket.totals),
        totalInputTokens: totalInputTokens(bucket.totals),
        cacheHitRate: cacheHitRate(bucket.totals),
        tokenShare: tokenShare(bucketTokens, totalTokens),
        rate: resolved.rate,
        priceSource: resolved.source,
        estimatedCostUsd: cost,
      };
    })
    .sort(
      (a, b) =>
        effectiveTotalTokens(b.totals) - effectiveTotalTokens(a.totals) ||
        a.modelId.localeCompare(b.modelId),
    );

  const projects: UsageProjectRow[] = summary.byProject
    .map((bucket) => ({
      ...bucket,
      key: bucket.projectId,
      cacheHitRate: cacheHitRate(bucket.totals),
      tokenShare: tokenShare(effectiveTotalTokens(bucket.totals), totalTokens),
    }))
    .sort(
      (a, b) =>
        effectiveTotalTokens(b.totals) - effectiveTotalTokens(a.totals) ||
        a.projectName.localeCompare(b.projectName),
    );

  let maxDailyTokens = 0;
  for (const day of summary.daily) {
    const segs = tokenTypeSegments(day.totals);
    const val = Math.max(segs.sum, effectiveTotalTokens(day.totals));
    if (val > maxDailyTokens) maxDailyTokens = val;
  }

  return {
    totals: summary.totals,
    totalCacheHitRate: cacheHitRate(summary.totals),
    totalUncachedInputTokens: uncachedInputTokens(summary.totals),
    estimatedCostUsd: hasPriced ? estimatedCost : null,
    hasUnpricedModels: unpricedTokens > 0,
    unpricedTokenShare: tokenShare(unpricedTokens, totalTokens),
    daily: summary.daily,
    maxDailyTokens,
    models,
    projects,
  };
}

export function sanitizeModelPriceRate(raw: unknown): UsageModelPriceRate | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const input = obj.inputCostPerMillionTokens;
  const output = obj.outputCostPerMillionTokens;
  if (
    typeof input !== "number" ||
    !Number.isFinite(input) ||
    input < 0 ||
    typeof output !== "number" ||
    !Number.isFinite(output) ||
    output < 0
  ) {
    return null;
  }
  const cacheRead = obj.cacheReadCostPerMillionTokens;
  const cacheWrite = obj.cacheWriteCostPerMillionTokens;
  if (
    cacheRead !== undefined &&
    (typeof cacheRead !== "number" || !Number.isFinite(cacheRead) || cacheRead < 0)
  ) {
    return null;
  }
  if (
    cacheWrite !== undefined &&
    (typeof cacheWrite !== "number" || !Number.isFinite(cacheWrite) || cacheWrite < 0)
  ) {
    return null;
  }
  return {
    inputCostPerMillionTokens: input,
    outputCostPerMillionTokens: output,
    ...(cacheRead === undefined ? {} : { cacheReadCostPerMillionTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteCostPerMillionTokens: cacheWrite }),
  };
}

export function parseModelPriceOverrides(raw: string | null): UsagePriceOverrides {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: UsagePriceOverrides = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const modelId = key.trim();
      if (modelId === "") continue;
      const rate = sanitizeModelPriceRate(value);
      if (rate !== null) out[modelId] = rate;
    }
    return out;
  } catch {
    return {};
  }
}

export async function loadUsageModelPrices(): Promise<UsagePriceOverrides> {
  try {
    const raw = await Storage.getItem(USAGE_MODEL_PRICES_STORAGE_KEY);
    return parseModelPriceOverrides(raw);
  } catch {
    return {};
  }
}

export async function saveUsageModelPrices(
  overrides: Readonly<UsagePriceOverrides>,
): Promise<void> {
  try {
    await Storage.setItem(USAGE_MODEL_PRICES_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // Best-effort local persistence.
  }
}

export function formatTokenCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, count) : 0;
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(2)}B`;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(safe >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(safe));
}

export function formatExactCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0;
  return safe.toLocaleString("en-US");
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  const pct = Math.max(0, Math.min(100, ratio * 100));
  if (pct === 0 || pct === 100) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

export function formatUsd(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return "—";
  if (amount === 0) return "$0.00";
  if (amount < 0.01) return `<$0.01`;
  return `$${amount.toFixed(amount >= 100 ? 0 : 2)}`;
}
