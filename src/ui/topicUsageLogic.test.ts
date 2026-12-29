import { describe, expect, test } from "nsh/test";
import type { ProviderInstanceId, TopicUsageSummaryResponse, UsageTotals } from "../contracts";
import {
  computeTopicUsageSummary,
  formatLeadAutoFootnote,
  formatSplitSideMeta,
  formatSplitSideValue,
} from "./topicUsageLogic";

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

describe("topicUsageLogic", () => {
  test("computes lead/worker and human/auto shares, model order, and honest boundary notes", () => {
    const summary: TopicUsageSummaryResponse = {
      topicId: "topic-1",
      days: 30,
      includesArchivedWorkers: false,
      workerCount: 3,
      archivedWorkerCount: 2,
      remoteDelegationCount: 1,
      totals: totals({ inputTokens: 800, outputTokens: 200, totalTokens: 1000, runCount: 4, threadCount: 3 }),
      lead: totals({ inputTokens: 320, outputTokens: 80, totalTokens: 400, runCount: 2, threadCount: 1 }),
      workers: totals({ inputTokens: 480, outputTokens: 120, totalTokens: 600, runCount: 2, threadCount: 2 }),
      human: totals({ inputTokens: 200, outputTokens: 50, totalTokens: 250, runCount: 1, threadCount: 1 }),
      auto: totals({ inputTokens: 600, outputTokens: 150, totalTokens: 750, runCount: 3, threadCount: 3 }),
      leadAuto: totals({ inputTokens: 120, outputTokens: 30, totalTokens: 150, runCount: 1, threadCount: 1 }),
      unknownRuns: {
        total: 2,
        lead: 1,
        workers: 1,
        human: 0,
        auto: 2,
        leadAuto: 1,
      },
      byModel: [
        {
          providerInstanceId: "claude" as ProviderInstanceId,
          modelId: "claude-sonnet-4-6",
          totals: totals({ inputTokens: 300, outputTokens: 100, totalTokens: 400, runCount: 2, threadCount: 1 }),
        },
        {
          providerInstanceId: "codex" as ProviderInstanceId,
          modelId: "gpt-5.4",
          totals: totals({ inputTokens: 450, outputTokens: 150, totalTokens: 600, runCount: 2, threadCount: 2 }),
        },
      ],
    };

    const computed = computeTopicUsageSummary(summary);
    expect(computed.totalTokens).toBe(1000);
    expect(computed.leadShare).toBeCloseTo(0.4, 6);
    expect(computed.workerShare).toBeCloseTo(0.6, 6);
    expect(computed.humanShare).toBeCloseTo(0.25, 6);
    expect(computed.autoShare).toBeCloseTo(0.75, 6);
    expect(computed.leadAutoShareOfTotal).toBeCloseTo(0.15, 6);
    expect(computed.models.map((m) => m.modelId)).toEqual(["gpt-5.4", "claude-sonnet-4-6"]);
    expect(computed.models[0]?.share).toBeCloseTo(0.6, 6);
    expect(computed.hasAnyKnownUsage).toBe(true);
    expect(computed.hasAnyRunsOrUnknown).toBe(true);
    expect(computed.unknownSummaryText).toContain("2 runs with unknown usage (not counted as 0)");
    expect(computed.unknownSummaryText).toContain("Lead 1 · Workers 1 · Auto 2");
    expect(computed.scopeBoundaryText).toContain("Excludes 2 archived Workers.");
    expect(computed.remoteBoundaryText).toContain("Excludes 1 remote delegation");
    expect(computed.workerCountDetail).toBe("2 with usage in range");
  });

  test("keeps unknown-only topics distinct from empty topics", () => {
    const summary: TopicUsageSummaryResponse = {
      topicId: "topic-empty-usage",
      days: 7,
      includesArchivedWorkers: false,
      workerCount: 0,
      archivedWorkerCount: 0,
      remoteDelegationCount: 0,
      totals: totals({}),
      lead: totals({}),
      workers: totals({}),
      human: totals({}),
      auto: totals({}),
      leadAuto: totals({}),
      unknownRuns: {
        total: 1,
        lead: 1,
        workers: 0,
        human: 1,
        auto: 0,
        leadAuto: 0,
      },
      byModel: [],
    };

    const computed = computeTopicUsageSummary(summary);
    expect(computed.hasAnyKnownUsage).toBe(false);
    expect(computed.hasAnyRunsOrUnknown).toBe(true);
    expect(computed.unknownSummaryText).toBe(
      "1 run with unknown usage (not counted as 0) — Lead 1 · Human 1",
    );
    expect(computed.scopeBoundaryText).toBe(
      "Local Lead (incl. scratch) & unarchived direct Workers only — plain forks excluded.",
    );
    expect(computed.remoteBoundaryText).toBe("Local data only — remote Worker usage is not synced.");
  });

  test("reports zero runs cleanly when there is neither known nor unknown usage", () => {
    const computed = computeTopicUsageSummary({
      topicId: "topic-none",
      includesArchivedWorkers: false,
      workerCount: 0,
      archivedWorkerCount: 0,
      remoteDelegationCount: 0,
      totals: totals({}),
      lead: totals({}),
      workers: totals({}),
      human: totals({}),
      auto: totals({}),
      leadAuto: totals({}),
      unknownRuns: { total: 0, lead: 0, workers: 0, human: 0, auto: 0, leadAuto: 0 },
      byModel: [],
    });
    expect(computed.hasAnyKnownUsage).toBe(false);
    expect(computed.hasAnyRunsOrUnknown).toBe(false);
    expect(computed.unknownSummaryText).toBeNull();
  });

  test("renders unknown-only split buckets and lead auto-wakes without showing 0 or 0%", () => {
    expect(formatSplitSideValue(0, 0, 1)).toBe("—");
    expect(formatSplitSideMeta({ runs: 0, share: 0, unknown: 1 }, true)).toBe("(0r · 1?)");
    // Explicit reported zero remains 0 with percentage.
    expect(formatSplitSideValue(0, 1, 0)).toBe("0");
    expect(formatSplitSideMeta({ runs: 1, share: 0, unknown: 0 }, true)).toBe("(0% · 1r)");

    const summary: TopicUsageSummaryResponse = {
      topicId: "topic-auto-unknown",
      days: 30,
      includesArchivedWorkers: false,
      workerCount: 0,
      archivedWorkerCount: 0,
      remoteDelegationCount: 0,
      totals: totals({ inputTokens: 80, outputTokens: 20, totalTokens: 100, runCount: 1, threadCount: 1 }),
      lead: totals({ inputTokens: 80, outputTokens: 20, totalTokens: 100, runCount: 1, threadCount: 1 }),
      workers: totals({}),
      human: totals({ inputTokens: 80, outputTokens: 20, totalTokens: 100, runCount: 1, threadCount: 1 }),
      auto: totals({}),
      leadAuto: totals({}),
      unknownRuns: { total: 1, lead: 1, workers: 0, human: 0, auto: 1, leadAuto: 1 },
      byModel: [],
    };
    expect(formatLeadAutoFootnote(summary, 100, 0, 0)).toBe("Lead auto-wakes: — (1 unknown run)");
  });
});
