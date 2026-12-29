// High-confidence pasted secret detection and redaction helpers for ChatComposer.
// Pure functions only — safe to unit test without NSH runtime.

export type PastedSecretKind =
  | "openai_key"
  | "github_token"
  | "github_pat"
  | "aws_access_key"
  | "slack_token"
  | "private_key"
  | "bearer_token";

export interface DetectedPastedSecret {
  readonly id: string;
  readonly kind: PastedSecretKind;
  readonly label: string;
  readonly value: string;
  readonly preview: string;
  readonly start: number;
  readonly end: number;
  readonly suggestedName: string;
  readonly suggestedEnvVar: string;
}

interface SecretPatternSpec {
  readonly kind: PastedSecretKind;
  readonly label: string;
  readonly envVar: string;
  readonly name: string;
  readonly regex: RegExp;
  /** Optional group index containing the exact secret text to redact (defaults to 0). */
  readonly valueGroup?: number;
}

const SECRET_PATTERNS: readonly SecretPatternSpec[] = [
  {
    kind: "private_key",
    label: "Private Key",
    envVar: "PRIVATE_KEY",
    name: "Private Key",
    regex:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    kind: "github_pat",
    label: "GitHub PAT",
    envVar: "GITHUB_TOKEN",
    name: "GitHub PAT",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    kind: "github_token",
    label: "GitHub Token",
    envVar: "GITHUB_TOKEN",
    name: "GitHub Token",
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  },
  {
    kind: "aws_access_key",
    label: "AWS Access Key",
    envVar: "AWS_ACCESS_KEY_ID",
    name: "AWS Access Key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    kind: "slack_token",
    label: "Slack Token",
    envVar: "SLACK_BOT_TOKEN",
    name: "Slack Token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  {
    kind: "openai_key",
    label: "API Key",
    envVar: "API_KEY",
    name: "API Key",
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    kind: "bearer_token",
    label: "Bearer Token",
    envVar: "API_BEARER_TOKEN",
    name: "Bearer Token",
    regex: /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/gi,
    valueGroup: 1,
  },
];

const ALREADY_REDACTED_PREFIX = "<REDACTED:";

export function maskDetectedSecretPreview(value: string, kind: PastedSecretKind): string {
  const trimmed = value.trim();
  if (kind === "private_key" || trimmed.startsWith("-----BEGIN ")) {
    return "PEM••••";
  }
  if (trimmed.length <= 8) return "••••";
  const suffix = trimmed.slice(-4);
  const prefixes = ["github_pat_", "xoxb-", "xoxp-", "ghp_", "gho_", "ghs_", "AKIA", "sk-"];
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix) && trimmed.length >= prefix.length + 8) {
      return `${prefix}••••${suffix}`;
    }
  }
  return `••••${suffix}`;
}

export function sanitizeSecretReferenceName(raw: string): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned === "" ? "SECRET" : cleaned;
}

export function isValidEnvVarName(raw: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.trim());
}

export function deriveEnvVarFromName(name: string, fallback = "SECRET_VALUE"): string {
  const normalized = sanitizeSecretReferenceName(name);
  if (normalized === "SECRET" && name.trim() === "") return fallback;
  return /^[0-9]/.test(normalized) ? `_${normalized}` : normalized;
}

export function redactedPlaceholderForKind(kind: PastedSecretKind): string {
  return `<REDACTED:${kind}>`;
}

export function savedSecretPlaceholderForName(name: string): string {
  return `[secret:${sanitizeSecretReferenceName(name)}]`;
}

/** Detects high-confidence secrets in composer draft text without overlapping matches. */
export function detectPastedSecrets(text: string): DetectedPastedSecret[] {
  if (text.trim() === "") return [];

  const candidates: Array<{
    start: number;
    end: number;
    kind: PastedSecretKind;
    label: string;
    value: string;
    envVar: string;
    name: string;
  }> = [];

  for (const spec of SECRET_PATTERNS) {
    const regex = new RegExp(spec.regex.source, spec.regex.flags);
    for (const match of text.matchAll(regex)) {
      const fullMatch = match[0];
      const matchIndex = match.index ?? 0;
      if (fullMatch.startsWith(ALREADY_REDACTED_PREFIX)) continue;

      let value = fullMatch;
      let start = matchIndex;
      if (spec.valueGroup !== undefined) {
        const groupText = match[spec.valueGroup];
        if (!groupText) continue;
        const innerOffset = fullMatch.indexOf(groupText);
        if (innerOffset === -1) continue;
        value = groupText;
        start = matchIndex + innerOffset;
      }
      const end = start + value.length;

      // Skip values that look like placeholder tokens (`<REDACTED:...>`, `[secret:...]`).
      if (value.includes("<REDACTED:") || value.includes("[secret:")) continue;

      // Refine label/envVar for Anthropic vs OpenAI `sk-` keys.
      let label = spec.label;
      let envVar = spec.envVar;
      let name = spec.name;
      if (spec.kind === "openai_key") {
        if (value.startsWith("sk-ant-")) {
          label = "Anthropic Key";
          envVar = "ANTHROPIC_API_KEY";
          name = "Anthropic API Key";
        } else if (value.startsWith("sk-proj-") || value.startsWith("sk-svcacct-")) {
          label = "OpenAI Key";
          envVar = "OPENAI_API_KEY";
          name = "OpenAI API Key";
        }
      }

      candidates.push({ start, end, kind: spec.kind, label, value, envVar, name });
    }
  }

  // Sort earliest first; on ties prefer longer match (so PEM blocks or full keys beat inner tokens).
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const nonOverlapping: DetectedPastedSecret[] = [];
  const envVarCounts = new Map<string, number>();
  let cursor = -1;

  for (const cand of candidates) {
    if (cand.start < cursor) continue;
    cursor = cand.end;
    const count = (envVarCounts.get(cand.envVar) ?? 0) + 1;
    envVarCounts.set(cand.envVar, count);
    const suffix = count > 1 ? `_${count}` : "";
    nonOverlapping.push({
      id: `${cand.kind}:${cand.start}:${cand.end}`,
      kind: cand.kind,
      label: cand.label,
      value: cand.value,
      preview: maskDetectedSecretPreview(cand.value, cand.kind),
      start: cand.start,
      end: cand.end,
      suggestedName: count > 1 ? `${cand.name} ${count}` : cand.name,
      suggestedEnvVar: `${cand.envVar}${suffix}`,
    });
  }

  return nonOverlapping;
}

function findRedactionSpan(
  text: string,
  target: DetectedPastedSecret,
): { start: number; end: number } | null {
  if (
    target.start >= 0 &&
    target.end <= text.length &&
    target.start < target.end &&
    text.slice(target.start, target.end) === target.value
  ) {
    return { start: target.start, end: target.end };
  }
  const firstIdx = text.indexOf(target.value);
  if (firstIdx === -1) return null;
  if (text.lastIndexOf(target.value) !== firstIdx) {
    // Ambiguous duplicate at shifted offsets — refuse to guess the wrong span.
    return null;
  }
  return { start: firstIdx, end: firstIdx + target.value.length };
}

/**
 * Replaces every target span in `text` (from right to left) using `replacementFor`.
 * Reconciles shifted single occurrences if the draft changed while an async save was in flight.
 */
export function redactSecretOccurrences(
  text: string,
  targets: readonly DetectedPastedSecret[],
  replacementFor: (secret: DetectedPastedSecret) => string,
): string {
  if (targets.length === 0) return text;
  const resolved: Array<{ start: number; end: number; target: DetectedPastedSecret }> = [];
  for (const target of targets) {
    const span = findRedactionSpan(text, target);
    if (span !== null) resolved.push({ ...span, target });
  }
  resolved.sort((a, b) => b.start - a.start);
  let out = text;
  let lastStart = Infinity;
  for (const entry of resolved) {
    if (entry.end > lastStart) continue;
    if (out.slice(entry.start, entry.end) !== entry.target.value) continue;
    out = out.slice(0, entry.start) + replacementFor(entry.target) + out.slice(entry.end);
    lastStart = entry.start;
  }
  return out;
}

/** Returns true if any targeted secret value still appears anywhere in `text`. */
export function hasAnySecretRemaining(
  text: string,
  targets: readonly DetectedPastedSecret[],
): boolean {
  return targets.some((target) => target.value.length > 0 && text.includes(target.value));
}

export function ephemeralSecretFilePlaceholder(filePath: string): string {
  return `[secret file: ${filePath}]`;
}

export function filledSecretRequestPlaceholder(label: string): string {
  const clean = label.trim() || "secret";
  return `[filled secret request: ${clean}]`;
}
