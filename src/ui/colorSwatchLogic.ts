// Pure CSS color literal parsing and inline backtick-code scanning helpers.

const MAX_COLOR_LITERAL_LENGTH = 64;
const HEX_COLOR_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_PATTERN = /^(rgba?|hsla?)\(([^()]*)\)$/i;
const UNSIGNED_NUMBER_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const SIGNED_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const ANGLE_PATTERN = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|grad|rad|turn)?$/i;

function toHexByte(value: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return clamped.toString(16).padStart(2, "0");
}

function formatNormalizedHex(r: number, g: number, b: number, a: number): string {
  const rgb = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  const alphaByte = Math.max(0, Math.min(255, Math.round(a * 255)));
  return alphaByte === 255 ? rgb : `${rgb}${alphaByte.toString(16).padStart(2, "0")}`;
}

function parseHexColor(raw: string): string | null {
  const match = HEX_COLOR_PATTERN.exec(raw);
  if (match === null) return null;
  const digits = match[1]!.toLowerCase();
  if (digits.length === 3) {
    const r = digits[0]!;
    const g = digits[1]!;
    const b = digits[2]!;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  if (digits.length === 4) {
    const r = digits[0]!;
    const g = digits[1]!;
    const b = digits[2]!;
    const a = digits[3]!;
    const expanded = `${r}${r}${g}${g}${b}${b}`;
    return a === "f" ? `#${expanded}` : `#${expanded}${a}${a}`;
  }
  if (digits.length === 6) {
    return `#${digits}`;
  }
  // 8 digits (#rrggbbaa): collapse opaque alpha to #rrggbb for canonical output.
  return digits.endsWith("ff") ? `#${digits.slice(0, 6)}` : `#${digits}`;
}

function parseAlpha(token: string): number | null {
  if (token.endsWith("%")) {
    const numStr = token.slice(0, -1);
    if (!UNSIGNED_NUMBER_PATTERN.test(numStr)) return null;
    const pct = Number.parseFloat(numStr);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return pct / 100;
  }
  if (!UNSIGNED_NUMBER_PATTERN.test(token)) return null;
  const value = Number.parseFloat(token);
  if (!Number.isFinite(value) || value < 0 || value > 1) return null;
  return value;
}

function parseRgbChannel(token: string): { value: number; isPercent: boolean } | null {
  if (token.endsWith("%")) {
    const numStr = token.slice(0, -1);
    if (!UNSIGNED_NUMBER_PATTERN.test(numStr)) return null;
    const pct = Number.parseFloat(numStr);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return { value: (pct / 100) * 255, isPercent: true };
  }
  if (!UNSIGNED_NUMBER_PATTERN.test(token)) return null;
  const num = Number.parseFloat(token);
  if (!Number.isFinite(num) || num < 0 || num > 255) return null;
  return { value: num, isPercent: false };
}

function parseHueDegrees(token: string): number | null {
  const match = ANGLE_PATTERN.exec(token);
  if (match === null) return null;
  const numStr = match[1]!;
  if (!SIGNED_NUMBER_PATTERN.test(numStr)) return null;
  const value = Number.parseFloat(numStr);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] ?? "deg").toLowerCase();
  let degrees: number;
  switch (unit) {
    case "deg":
      degrees = value;
      break;
    case "grad":
      degrees = value * 0.9;
      break;
    case "rad":
      degrees = (value * 180) / Math.PI;
      break;
    case "turn":
      degrees = value * 360;
      break;
    default:
      return null;
  }
  return ((degrees % 360) + 360) % 360;
}

function parsePercentage0to100(token: string): number | null {
  if (!token.endsWith("%")) return null;
  const numStr = token.slice(0, -1);
  if (!UNSIGNED_NUMBER_PATTERN.test(numStr)) return null;
  const pct = Number.parseFloat(numStr);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return pct / 100;
}

function hslToRgb255(hDeg: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number): number => {
    const k = (n + hDeg / 30) % 12;
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return value * 255;
  };
  return [channel(0), channel(8), channel(4)];
}

function splitFunctionalArgs(body: string): { channels: string[]; alpha: string | null } | null {
  const trimmed = body.trim();
  if (trimmed === "") return null;

  if (trimmed.includes(",")) {
    // Legacy comma-separated syntax must not mix `/` alpha separators.
    if (trimmed.includes("/")) return null;
    const parts = trimmed.split(",").map((part) => part.trim());
    if (parts.some((part) => part === "" || /\s/.test(part))) return null;
    if (parts.length === 3) return { channels: parts, alpha: null };
    if (parts.length === 4) return { channels: parts.slice(0, 3), alpha: parts[3]! };
    return null;
  }

  // Modern CSS Color 4 space-separated syntax with optional `/ alpha`.
  const slashParts = trimmed.split("/");
  if (slashParts.length > 2) return null;
  const channels = slashParts[0]!.trim().split(/\s+/).filter((part) => part !== "");
  if (channels.length !== 3) return null;
  if (slashParts.length === 1) return { channels, alpha: null };
  const alpha = slashParts[1]!.trim();
  if (alpha === "" || /\s/.test(alpha)) return null;
  return { channels, alpha };
}

/**
 * Strictly parses a CSS color literal (`#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`,
 * `rgb()`, `rgba()`, `hsl()`, `hsla()`) and normalizes it to `#rrggbb` or
 * `#rrggbbaa` for consistent rendering across NSH Web and native targets.
 * Returns `null` for invalid or out-of-range inputs.
 */
export function parseCssColorLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_COLOR_LITERAL_LENGTH) return null;
  if (trimmed.startsWith("#")) return parseHexColor(trimmed);

  const match = FUNC_COLOR_PATTERN.exec(trimmed);
  if (match === null) return null;
  const fn = match[1]!.toLowerCase();
  const parsedArgs = splitFunctionalArgs(match[2]!);
  if (parsedArgs === null) return null;

  let alpha = 1;
  if (parsedArgs.alpha !== null) {
    const parsedAlpha = parseAlpha(parsedArgs.alpha);
    if (parsedAlpha === null) return null;
    alpha = parsedAlpha;
  }

  if (fn === "rgb" || fn === "rgba") {
    const c0 = parseRgbChannel(parsedArgs.channels[0]!);
    const c1 = parseRgbChannel(parsedArgs.channels[1]!);
    const c2 = parseRgbChannel(parsedArgs.channels[2]!);
    if (c0 === null || c1 === null || c2 === null) return null;
    // Reject mixing numbers and percentages across RGB channels.
    if (c0.isPercent !== c1.isPercent || c1.isPercent !== c2.isPercent) return null;
    return formatNormalizedHex(c0.value, c1.value, c2.value, alpha);
  }

  const h = parseHueDegrees(parsedArgs.channels[0]!);
  const s = parsePercentage0to100(parsedArgs.channels[1]!);
  const l = parsePercentage0to100(parsedArgs.channels[2]!);
  if (h === null || s === null || l === null) return null;
  const [r, g, b] = hslToRgb255(h, s, l);
  return formatNormalizedHex(r, g, b, alpha);
}

/** Deterministic `testID` suffix for a normalized color swatch. */
export function colorSwatchTestId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `color-swatch-${slug || "color"}`;
}

export type InlineColorCodeSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "colorCode"; readonly raw: string; readonly color: string };

/**
 * Splits plain message text (such as a user message bubble) into text spans and
 * backtick-wrapped CSS color literals, while ignoring fenced code blocks.
 */
export function splitTextWithInlineColorCodes(text: string): InlineColorCodeSegment[] {
  if (!text.includes("`")) {
    return text === "" ? [] : [{ kind: "text", text }];
  }

  const segments: InlineColorCodeSegment[] = [];
  let plainStart = 0;
  let inFence: { marker: "`" | "~"; len: number } | null = null;
  let i = 0;

  const pushPlain = (end: number) => {
    if (end <= plainStart) return;
    const chunk = text.slice(plainStart, end);
    const prev = segments[segments.length - 1];
    if (prev !== undefined && prev.kind === "text") {
      segments[segments.length - 1] = { kind: "text", text: prev.text + chunk };
    } else {
      segments.push({ kind: "text", text: chunk });
    }
  };

  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart) {
      const lineEnd = text.indexOf("\n", i);
      const nextLineStart = lineEnd === -1 ? text.length : lineEnd + 1;
      const line = text.slice(i, lineEnd === -1 ? text.length : lineEnd);
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch !== null) {
        const seq = fenceMatch[1]!;
        const marker = seq[0] as "`" | "~";
        if (inFence === null) {
          inFence = { marker, len: seq.length };
          i = nextLineStart;
          continue;
        }
        if (
          inFence.marker === marker &&
          seq.length >= inFence.len &&
          /^[ \t]*$/.test(line.slice(fenceMatch[0].length))
        ) {
          inFence = null;
          i = nextLineStart;
          continue;
        }
      }
      if (inFence !== null) {
        i = nextLineStart;
        continue;
      }
    }

    if (text[i] === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      // Search for a matching closing backtick run of exact length `tickLen`.
      let cursor = i + tickLen;
      let closeIdx = -1;
      while (cursor < text.length) {
        const idx = text.indexOf("`", cursor);
        if (idx === -1) break;
        let runLen = 1;
        while (idx + runLen < text.length && text[idx + runLen] === "`") runLen += 1;
        if (runLen === tickLen) {
          closeIdx = idx;
          break;
        }
        cursor = idx + runLen;
      }
      if (closeIdx !== -1) {
        const inner = text.slice(i + tickLen, closeIdx);
        // CommonMark inline code spans cannot be empty; ignore newlines for safety.
        if (!inner.includes("\n")) {
          const normalized = parseCssColorLiteral(inner);
          if (normalized !== null) {
            pushPlain(i);
            segments.push({
              kind: "colorCode",
              raw: inner.trim(),
              color: normalized,
            });
            i = closeIdx + tickLen;
            plainStart = i;
            continue;
          }
        }
        i = closeIdx + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }

    i += 1;
  }

  pushPlain(text.length);
  return segments;
}

export function hasInlineColorCode(text: string): boolean {
  if (!text.includes("`")) return false;
  return splitTextWithInlineColorCodes(text).some((seg) => seg.kind === "colorCode");
}
