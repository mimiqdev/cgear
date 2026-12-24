import type { TokenUsage } from "../contracts";

function sanitizeTokenCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function formatExactTokenCount(count: number): string {
  const rounded = Math.round(sanitizeTokenCount(count));
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatTokenCount(count: number): string {
  const safe = sanitizeTokenCount(count);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.round(safe)}`;
}

/**
 * Infers total prompt tokens (cached + uncached + cache write) for both provider conventions:
 * - Exclusive (`inputTokens` is uncached only, e.g. Anthropic/Claude/Pi):
 *   `totalTokens ≈ inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`
 * - Inclusive (`inputTokens` already includes `cacheReadTokens`, e.g. OpenAI/Codex):
 *   `totalTokens ≈ inputTokens + outputTokens`
 */
export function resolvePromptTokens(usage: TokenUsage): number {
  const input = sanitizeTokenCount(usage.inputTokens);
  const output = sanitizeTokenCount(usage.outputTokens);
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens);
  const cacheWrite = sanitizeTokenCount(usage.cacheWriteTokens);
  const total = sanitizeTokenCount(usage.totalTokens);

  if (cacheRead === 0 && cacheWrite === 0) {
    return input;
  }

  const exclusivePrompt = input + cacheRead + cacheWrite;

  if (total > 0) {
    const inclusiveTotal = input + output;
    const inclusiveWithWriteTotal = input + output + cacheWrite;
    const exclusiveTotal = exclusivePrompt + output;

    if (input >= cacheRead) {
      const distInclusive = Math.abs(total - inclusiveTotal);
      const distInclusiveWithWrite = Math.abs(total - inclusiveWithWriteTotal);
      const distExclusive = Math.abs(total - exclusiveTotal);

      if (distInclusive <= distInclusiveWithWrite && distInclusive < distExclusive) {
        return Math.max(input, cacheRead);
      }
      if (distInclusiveWithWrite < distExclusive && distInclusiveWithWrite < distInclusive) {
        return Math.max(input + cacheWrite, cacheRead);
      }
    }

    // Handles mixed inclusive+exclusive sums across runs where total - output sits between input and exclusivePrompt.
    const impliedPrompt = total - output;
    if (
      impliedPrompt >= cacheRead + cacheWrite &&
      impliedPrompt > input &&
      impliedPrompt < exclusivePrompt
    ) {
      return impliedPrompt;
    }
  }

  return exclusivePrompt;
}

export function cacheHitRatePercent(usage: TokenUsage): number | null {
  const promptTokens = resolvePromptTokens(usage);
  if (promptTokens <= 0) return null;
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens);
  return Math.max(0, Math.min(100, Math.round((cacheRead / promptTokens) * 100)));
}

export function formatCompactTurnUsage(usage: TokenUsage): string {
  const input = sanitizeTokenCount(usage.inputTokens);
  const output = sanitizeTokenCount(usage.outputTokens);
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens);
  const cacheWrite = sanitizeTokenCount(usage.cacheWriteTokens);

  const inPart = `in ${formatTokenCount(input)}`;
  const outPart = `out ${formatTokenCount(output)}`;

  if (cacheRead > 0) {
    const hitRate = cacheHitRatePercent(usage);
    const cachePart =
      hitRate !== null ? `cache ${hitRate}%` : `cache ${formatTokenCount(cacheRead)}`;
    return `${inPart} · ${cachePart} · ${outPart}`;
  }
  if (cacheWrite > 0) {
    return `${inPart} · +${formatTokenCount(cacheWrite)} cache · ${outPart}`;
  }
  return `${inPart} · ${outPart}`;
}

export function formatUsageTooltipLines(usage: TokenUsage): string[] {
  const input = sanitizeTokenCount(usage.inputTokens);
  const output = sanitizeTokenCount(usage.outputTokens);
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens);
  const cacheWrite = sanitizeTokenCount(usage.cacheWriteTokens);
  const total = sanitizeTokenCount(usage.totalTokens);
  const effectiveTotal = total > 0 ? total : input + output + cacheRead + cacheWrite;
  const hitRate = cacheHitRatePercent(usage);

  const lines = [
    `Input: ${formatExactTokenCount(input)}`,
    `Cache read: ${formatExactTokenCount(cacheRead)}`,
    `Cache write: ${formatExactTokenCount(cacheWrite)}`,
    `Output: ${formatExactTokenCount(output)}`,
  ];
  if (hitRate !== null) {
    lines.push(`Cache hit rate: ${hitRate}%`);
  }
  lines.push(`Total: ${formatExactTokenCount(effectiveTotal)}`);
  return lines;
}

export function sumThreadTokenUsage(
  runs: readonly { readonly usage?: TokenUsage }[],
): TokenUsage | null {
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;

  for (const run of runs) {
    const usage = run.usage;
    if (usage === undefined) continue;
    hasUsage = true;
    inputTokens += sanitizeTokenCount(usage.inputTokens);
    outputTokens += sanitizeTokenCount(usage.outputTokens);
    cacheReadTokens += sanitizeTokenCount(usage.cacheReadTokens);
    cacheWriteTokens += sanitizeTokenCount(usage.cacheWriteTokens);
    totalTokens += sanitizeTokenCount(usage.totalTokens);
  }

  if (!hasUsage) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  };
}
