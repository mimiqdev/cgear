import { describe, expect, test } from "nsh/test";
import type { ProjectId, ProviderInstanceId, UsageSummaryResponse, UsageTotals } from "../contracts";
import {
  cacheHitRate,
  computeUsageSummary,
  estimateUsageCostUsd,
  formatPercent,
  formatTokenCount,
  formatUsd,
  parseModelPriceOverrides,
  resolveModelPriceRate,
  tokenShare,
  tokenTypeSegments,
} from "./usageStats";

function totals(partial: Partial<UsageTotals>): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    runCount: 0,
    threadCount: 0,
    ...partial,
  };
}

describe("usageStats", () => {
  test("computes cacheHitRate matching upstream T3 semantics", () => {
    expect(cacheHitRate(totals({}))).toBeNull();
    expect(cacheHitRate(totals({ outputTokens: 500 }))).toBeNull();
    // 900 read / (100 uncached + 900 read + 200 write) = 900 / 1200 = 0.75
    expect(
      cacheHitRate(
        totals({
          inputTokens: 100,
          cacheReadTokens: 900,
          cacheWriteTokens: 200,
        }),
      ),
    ).toBeCloseTo(0.75, 6);
    expect(cacheHitRate(totals({ inputTokens: 1000, cacheReadTokens: 0 }))).toBe(0);
  });

  test("resolves default and custom model price rates and falls back cache rates to input rate", () => {
    const defaultClaude = resolveModelPriceRate("claude-sonnet-4-6", {});
    expect(defaultClaude.source).toBe("default");
    expect(defaultClaude.rate?.inputCostPerMillionTokens).toBe(3);

    const unknown = resolveModelPriceRate("local-custom-model", {});
    expect(unknown.source).toBe("unpriced");
    expect(unknown.rate).toBeNull();

    const custom = resolveModelPriceRate("claude-sonnet-4-6", {
      "claude-sonnet-4-6": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 10,
      },
    });
    expect(custom.source).toBe("custom");
    // Blank cache rates default to input rate ($2/1M).
    const cost = estimateUsageCostUsd(
      totals({
        inputTokens: 500_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 0,
        outputTokens: 100_000,
      }),
      custom.rate,
    );
    expect(cost).toBeCloseTo(3, 6);

    // Explicit 0 cache read rate means free.
    const freeReadCost = estimateUsageCostUsd(
      totals({
        inputTokens: 500_000,
        cacheReadTokens: 500_000,
        outputTokens: 100_000,
      }),
      {
        inputCostPerMillionTokens: 2,
        cacheReadCostPerMillionTokens: 0,
        outputCostPerMillionTokens: 10,
      },
    );
    expect(freeReadCost).toBeCloseTo(2, 6);
  });

  test("computes usage summary with unpriced token share and daily peaks", () => {
    const summary: UsageSummaryResponse = {
      days: 7,
      totals: totals({
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 3_000,
        cacheWriteTokens: 500,
        totalTokens: 5_000,
        runCount: 3,
        threadCount: 2,
      }),
      daily: [
        {
          date: "2026-12-20",
          totals: totals({
            inputTokens: 200,
            cacheReadTokens: 800,
            outputTokens: 200,
            totalTokens: 1_200,
            runCount: 1,
            threadCount: 1,
          }),
        },
        {
          date: "2026-12-21",
          totals: totals({
            inputTokens: 800,
            cacheReadTokens: 2_200,
            cacheWriteTokens: 500,
            outputTokens: 300,
            totalTokens: 3_800,
            runCount: 2,
            threadCount: 1,
          }),
        },
      ],
      byModel: [
        {
          providerInstanceId: "claude-main" as ProviderInstanceId,
          modelId: "claude-sonnet-4-6",
          totals: totals({
            inputTokens: 500,
            cacheReadTokens: 2_500,
            cacheWriteTokens: 500,
            outputTokens: 500,
            totalTokens: 4_000,
            runCount: 2,
            threadCount: 1,
          }),
        },
        {
          providerInstanceId: "custom-main" as ProviderInstanceId,
          modelId: "my-local-llm",
          totals: totals({
            inputTokens: 500,
            cacheReadTokens: 500,
            totalTokens: 1_000,
            runCount: 1,
            threadCount: 1,
          }),
        },
      ],
      byProject: [
        {
          projectId: "proj-a" as ProjectId,
          projectName: "Alpha",
          totals: totals({
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 3_000,
            cacheWriteTokens: 500,
            totalTokens: 5_000,
            runCount: 3,
            threadCount: 2,
          }),
        },
      ],
    };

    const computed = computeUsageSummary(summary, {});
    expect(computed.totalCacheHitRate).toBeCloseTo(3000 / 4500, 6);
    expect(computed.maxDailyTokens).toBe(3800);
    expect(computed.hasUnpricedModels).toBe(true);
    expect(computed.unpricedTokenShare).toBeCloseTo(0.2, 6);
    expect(computed.estimatedCostUsd).not.toBeNull();
    expect(computed.models[0]?.modelId).toBe("claude-sonnet-4-6");
    expect(computed.models[0]?.tokenShare).toBeCloseTo(0.8, 6);
    expect(computed.models[1]?.estimatedCostUsd).toBeNull();
    expect(tokenShare(0, 100)).toBe(0);
    expect(tokenTypeSegments(summary.totals).sum).toBe(5000);
  });

  test("parses price overrides defensively and formats metrics", () => {
    expect(parseModelPriceOverrides(null)).toEqual({});
    expect(parseModelPriceOverrides("{bad json")).toEqual({});
    const parsed = parseModelPriceOverrides(
      JSON.stringify({
        "model-ok": {
          inputCostPerMillionTokens: 1.5,
          outputCostPerMillionTokens: 4,
          cacheReadCostPerMillionTokens: 0,
        },
        "model-bad": {
          inputCostPerMillionTokens: -1,
          outputCostPerMillionTokens: 2,
        },
      }),
    );
    expect(Object.keys(parsed)).toEqual(["model-ok"]);
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(12_340)).toBe("12.3k");
    expect(formatTokenCount(2_500_000)).toBe("2.50M");
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(0.753)).toBe("75.3%");
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd(0.001)).toBe("<$0.01");
    expect(formatUsd(12.345)).toBe("$12.35");
  });
});
