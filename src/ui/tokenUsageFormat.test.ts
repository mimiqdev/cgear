import { expect, test } from "nsh/test";
import type { TokenUsage } from "../contracts";
import {
  cacheHitRatePercent,
  formatCompactTurnUsage,
  formatTokenCount,
  formatUsageTooltipLines,
  sumThreadTokenUsage,
} from "./tokenUsageFormat";

function usage(partial: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    ...partial,
  };
}

test("formatTokenCount formats raw, k, and M counts safely", () => {
  expect(formatTokenCount(0)).toBe("0");
  expect(formatTokenCount(-12)).toBe("0");
  expect(formatTokenCount(Number.NaN)).toBe("0");
  expect(formatTokenCount(941)).toBe("941");
  expect(formatTokenCount(1_000)).toBe("1k");
  expect(formatTokenCount(2_140)).toBe("2.1k");
  expect(formatTokenCount(9_000)).toBe("9k");
  expect(formatTokenCount(1_250_000)).toBe("1.3M");
  expect(formatTokenCount(2_000_000)).toBe("2M");
});

test("cacheHitRatePercent handles exclusive (Claude/Pi) and inclusive (Codex/OpenAI) inputTokens", () => {
  // Exclusive: input < cacheRead
  expect(
    cacheHitRatePercent(
      usage({
        inputTokens: 2_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        outputTokens: 500,
        totalTokens: 11_500,
      }),
    ),
  ).toBe(73);

  // Exclusive: input > cacheRead, total matches exclusive sum
  expect(
    cacheHitRatePercent(
      usage({
        inputTokens: 10_000,
        cacheReadTokens: 2_000,
        cacheWriteTokens: 1_000,
        outputTokens: 500,
        totalTokens: 13_500,
      }),
    ),
  ).toBe(15);

  // Inclusive: input includes cacheRead, total matches input + output
  expect(
    cacheHitRatePercent(
      usage({
        inputTokens: 10_000,
        cacheReadTokens: 8_200,
        cacheWriteTokens: 0,
        outputTokens: 500,
        totalTokens: 10_500,
      }),
    ),
  ).toBe(82);

  // Inclusive with separate cacheWrite
  expect(
    cacheHitRatePercent(
      usage({
        inputTokens: 10_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        outputTokens: 500,
        totalTokens: 11_500,
      }),
    ),
  ).toBe(73);

  // Never exceeds 100%
  expect(
    cacheHitRatePercent(
      usage({
        inputTokens: 8_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        totalTokens: 8_500,
      }),
    ),
  ).toBe(100);

  // Denominator 0 returns null
  expect(cacheHitRatePercent(usage({ outputTokens: 250, totalTokens: 250 }))).toBeNull();
  expect(cacheHitRatePercent(usage({}))).toBeNull();

  // No cache hits with nonzero input returns 0
  expect(cacheHitRatePercent(usage({ inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 }))).toBe(0);
});

test("formatCompactTurnUsage formats cached, cache-write-only, and uncached turns", () => {
  expect(
    formatCompactTurnUsage(
      usage({
        inputTokens: 9_000,
        cacheReadTokens: 7_380,
        outputTokens: 941,
        totalTokens: 9_941,
      }),
    ),
  ).toBe("in 9k · cache 82% · out 941");

  expect(
    formatCompactTurnUsage(
      usage({
        inputTokens: 9_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 2_100,
        outputTokens: 941,
        totalTokens: 12_041,
      }),
    ),
  ).toBe("in 9k · +2.1k cache · out 941");

  expect(
    formatCompactTurnUsage(
      usage({
        inputTokens: 9_000,
        outputTokens: 941,
        totalTokens: 9_941,
      }),
    ),
  ).toBe("in 9k · out 941");
});

test("formatUsageTooltipLines includes all breakdown lines", () => {
  expect(
    formatUsageTooltipLines(
      usage({
        inputTokens: 9_000,
        cacheReadTokens: 7_380,
        cacheWriteTokens: 500,
        outputTokens: 941,
        totalTokens: 10_441,
      }),
    ),
  ).toEqual([
    "Input: 9,000",
    "Cache read: 7,380",
    "Cache write: 500",
    "Output: 941",
    "Cache hit rate: 78%",
    "Total: 10,441",
  ]);

  expect(formatUsageTooltipLines(usage({ outputTokens: 200, totalTokens: 200 }))).toEqual([
    "Input: 0",
    "Cache read: 0",
    "Cache write: 0",
    "Output: 200",
    "Total: 200",
  ]);
});

test("sumThreadTokenUsage aggregates across runs and handles mixed conventions", () => {
  expect(sumThreadTokenUsage([])).toBeNull();
  expect(sumThreadTokenUsage([{}, { usage: undefined }])).toBeNull();

  const summed = sumThreadTokenUsage([
    {
      usage: usage({
        inputTokens: 10_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        totalTokens: 10_500,
      }),
    },
    {},
    {
      usage: usage({
        inputTokens: 2_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        outputTokens: 500,
        totalTokens: 11_500,
      }),
    },
  ]);

  expect(summed).toEqual({
    inputTokens: 12_000,
    outputTokens: 1_000,
    cacheReadTokens: 16_000,
    cacheWriteTokens: 1_000,
    totalTokens: 22_000,
  });
  // Mixed sum has true prompt = 10,000 + 11,000 = 21,000 -> 16,000 / 21,000 = 76%
  expect(cacheHitRatePercent(summed!)).toBe(76);
});
