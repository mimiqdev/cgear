import type { EnvironmentId, ThreadId, TurnItem, TurnItemId } from "../contracts";

export const ASSISTANT_CITATION_PROTOCOL = "cgear-citation:";
export const ASSISTANT_CITATION_HREF_PREFIX = `${ASSISTANT_CITATION_PROTOCOL}//v1/`;
export const ASSISTANT_CITATION_MAX_TEXT_LENGTH = 8_000;
export const ASSISTANT_CITATION_MAX_COMMENT_LENGTH = 8_000;
export const ASSISTANT_CITATION_CONTEXT_LENGTH = 32;
export const ASSISTANT_CITATION_MAX_ID_LENGTH = 4_096;
export const ASSISTANT_CITATION_MAX_HREF_LENGTH =
  9 *
    (ASSISTANT_CITATION_MAX_TEXT_LENGTH +
      ASSISTANT_CITATION_MAX_COMMENT_LENGTH +
      3 * ASSISTANT_CITATION_MAX_ID_LENGTH +
      2 * ASSISTANT_CITATION_CONTEXT_LENGTH) +
  1_000;

export const ASSISTANT_CITATION_SOURCE_TESTID_PREFIX = "assistant-source:";

export interface AssistantCitation {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: TurnItemId;
  readonly text: string;
  readonly comment?: string;
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly suffix: string;
}

export interface AssistantTextSelector {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly suffix: string;
}

export interface AssistantCitationJumpRequest {
  readonly citation: AssistantCitation;
  readonly activation: number;
}

export type AssistantCitationSourceStatus = "available" | "changed" | "missing" | "cross-page";

export type AssistantCitationCommentDismissal =
  | { readonly kind: "commit"; readonly comment: string }
  | { readonly kind: "close" }
  | { readonly kind: "keep-open" };

export interface AssistantCitationCommentValidation {
  readonly valid: boolean;
  readonly length: number;
  readonly remaining: number;
  readonly error: string | null;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

export function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function safeSliceEnd(text: string, maxLength: number): number {
  if (text.length <= maxLength) return text.length;
  return splitsSurrogatePair(text, maxLength) ? maxLength - 1 : maxLength;
}

function encodePart(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function isValidId(value: string): boolean {
  return value.length > 0 && value.length <= ASSISTANT_CITATION_MAX_ID_LENGTH;
}

function isValidNonNegativeSafeInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

export function isValidAssistantCitation(value: unknown): value is AssistantCitation {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1) return false;
  if (typeof candidate.environmentId !== "string" || !isValidId(candidate.environmentId)) {
    return false;
  }
  if (typeof candidate.threadId !== "string" || !isValidId(candidate.threadId)) {
    return false;
  }
  if (typeof candidate.messageId !== "string" || !isValidId(candidate.messageId)) {
    return false;
  }
  if (
    typeof candidate.text !== "string" ||
    candidate.text.trim().length === 0 ||
    candidate.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH
  ) {
    return false;
  }
  if (
    candidate.comment !== undefined &&
    (typeof candidate.comment !== "string" ||
      candidate.comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH)
  ) {
    return false;
  }
  if (
    typeof candidate.start !== "number" ||
    typeof candidate.end !== "number" ||
    !isValidNonNegativeSafeInt(candidate.start) ||
    !isValidNonNegativeSafeInt(candidate.end) ||
    candidate.end <= candidate.start
  ) {
    return false;
  }
  if (
    typeof candidate.prefix !== "string" ||
    candidate.prefix.length > ASSISTANT_CITATION_CONTEXT_LENGTH ||
    typeof candidate.suffix !== "string" ||
    candidate.suffix.length > ASSISTANT_CITATION_CONTEXT_LENGTH
  ) {
    return false;
  }
  return true;
}

/**
 * Computes a normalized UTF-16 selector with prefix/suffix context (aligned with
 * T3 Code 739704f1 `packages/shared/src/assistantCitations.ts`).
 */
export function createAssistantTextSelector(
  text: string,
  rawStart: number,
  rawEnd: number,
): AssistantTextSelector | null {
  const clampedStart = Math.max(0, Math.min(text.length, rawStart));
  const maxEnd = Math.min(
    text.length,
    clampedStart + safeSliceEnd(text.slice(clampedStart), ASSISTANT_CITATION_MAX_TEXT_LENGTH),
  );
  const clampedEnd = Math.max(clampedStart, Math.min(maxEnd, rawEnd));
  if (clampedEnd <= clampedStart) return null;

  const quote = text.slice(clampedStart, clampedEnd);
  if (quote.trim().length === 0) return null;

  const normalized = normalizeWhitespace(text);
  const preservesOffsets = normalized.length === text.length;
  let start = preservesOffsets
    ? clampedStart
    : normalizeWhitespace(text.slice(0, clampedStart)).length;
  if (
    clampedStart > 0 &&
    /\s/.test(text[clampedStart - 1] ?? "") &&
    /\s/.test(text[clampedStart] ?? "")
  ) {
    start -= 1;
  }
  let end = preservesOffsets
    ? clampedEnd
    : normalizeWhitespace(text.slice(0, clampedEnd)).length;
  if (end <= start) end = start + Math.max(1, normalizeWhitespace(quote).length);

  let prefixStart = Math.max(0, start - ASSISTANT_CITATION_CONTEXT_LENGTH);
  let suffixEnd = Math.min(normalized.length, end + ASSISTANT_CITATION_CONTEXT_LENGTH);
  if (splitsSurrogatePair(normalized, prefixStart)) prefixStart += 1;
  if (splitsSurrogatePair(normalized, suffixEnd)) suffixEnd -= 1;

  return {
    text: quote,
    start,
    end,
    prefix: normalized.slice(prefixStart, start),
    suffix: normalized.slice(end, suffixEnd),
  };
}

export function createAssistantCitationFromMessage(params: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: TurnItemId;
  messageText: string;
  rawStart?: number;
  rawEnd?: number;
}): AssistantCitation | null {
  const { environmentId, threadId, messageId, messageText } = params;
  if (!isValidId(environmentId) || !isValidId(threadId) || !isValidId(messageId)) {
    return null;
  }
  const start = params.rawStart ?? 0;
  const end =
    params.rawEnd ??
    Math.min(messageText.length, start + safeSliceEnd(messageText.slice(start), ASSISTANT_CITATION_MAX_TEXT_LENGTH));
  const selector = createAssistantTextSelector(messageText, start, end);
  if (selector === null) return null;
  const citation: AssistantCitation = {
    version: 1,
    environmentId,
    threadId,
    messageId,
    text: selector.text,
    start: selector.start,
    end: selector.end,
    prefix: selector.prefix,
    suffix: selector.suffix,
  };
  return isValidAssistantCitation(citation) ? citation : null;
}

/**
 * Matches a citation selector against source text using prefix/suffix context.
 * Saved offsets may drift, so ties are rejected rather than picking a wrong occurrence.
 */
export function findAssistantCitationText(
  text: string,
  selector: Pick<AssistantTextSelector, "text" | "prefix" | "suffix">,
): { start: number; end: number } | null {
  const normalized = normalizeWhitespace(text);
  const quote = normalizeWhitespace(selector.text);
  if (quote.trim().length === 0) return null;

  const prefix = normalizeWhitespace(selector.prefix);
  const suffix = normalizeWhitespace(selector.suffix);
  const matchesContext = (start: number, end: number) =>
    normalized.slice(Math.max(0, start - prefix.length), start) === prefix &&
    normalized.slice(end, end + suffix.length) === suffix;

  let match: { start: number; end: number } | null = null;
  let onlyQuote: { start: number; end: number } | null = null;
  let quoteCount = 0;

  for (
    let start = normalized.indexOf(quote);
    start !== -1;
    start = normalized.indexOf(quote, start + 1)
  ) {
    const end = start + quote.length;
    quoteCount += 1;
    onlyQuote = { start, end };
    if (!matchesContext(start, end)) continue;
    if (match !== null) return null;
    match = { start, end };
  }

  return match ?? (quoteCount === 1 ? onlyQuote : null);
}

/**
 * Derives a citation directly from a rendered text snapshot when DOM offsets are available,
 * falling back to context-based matching inside the source message text.
 */
export function createAssistantCitationFromSelection(params: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: TurnItemId;
  selectedText: string;
  sourceText: string;
  rawStart?: number;
  rawEnd?: number;
}): AssistantCitation | null {
  const { environmentId, threadId, messageId, selectedText, sourceText, rawStart, rawEnd } = params;
  if (
    typeof rawStart === "number" &&
    typeof rawEnd === "number" &&
    rawEnd > rawStart &&
    rawEnd <= sourceText.length
  ) {
    const slice = sourceText.slice(rawStart, rawEnd);
    if (slice.trim().length > 0) {
      return createAssistantCitationFromMessage({
        environmentId,
        threadId,
        messageId,
        messageText: sourceText,
        rawStart,
        rawEnd,
      });
    }
  }

  const trimmed = selectedText.trim();
  if (trimmed === "") return null;
  const boundedText = trimmed.slice(0, safeSliceEnd(trimmed, ASSISTANT_CITATION_MAX_TEXT_LENGTH));
  const normalizedSource = normalizeWhitespace(sourceText);
  const normalizedQuery = normalizeWhitespace(boundedText);
  const foundAt = normalizedSource.indexOf(normalizedQuery);
  if (foundAt !== -1) {
    const end = foundAt + normalizedQuery.length;
    let prefixStart = Math.max(0, foundAt - ASSISTANT_CITATION_CONTEXT_LENGTH);
    let suffixEnd = Math.min(normalizedSource.length, end + ASSISTANT_CITATION_CONTEXT_LENGTH);
    if (splitsSurrogatePair(normalizedSource, prefixStart)) prefixStart += 1;
    if (splitsSurrogatePair(normalizedSource, suffixEnd)) suffixEnd -= 1;
    const citation: AssistantCitation = {
      version: 1,
      environmentId,
      threadId,
      messageId,
      text: boundedText,
      start: foundAt,
      end,
      prefix: normalizedSource.slice(prefixStart, foundAt),
      suffix: normalizedSource.slice(end, suffixEnd),
    };
    return isValidAssistantCitation(citation) ? citation : null;
  }

  // Selection came from rendered Markdown (e.g. stripped syntax/code fences) where raw text differs.
  const fallback: AssistantCitation = {
    version: 1,
    environmentId,
    threadId,
    messageId,
    text: boundedText,
    start: 0,
    end: Math.max(1, boundedText.length),
    prefix: "",
    suffix: "",
  };
  return isValidAssistantCitation(fallback) ? fallback : null;
}

export function withAssistantCitationComment(
  citation: AssistantCitation,
  comment: string,
): AssistantCitation {
  const { comment: _previousComment, ...source } = citation;
  const trimmedComment = comment.trim();
  return trimmedComment.length > 0 ? { ...source, comment: trimmedComment } : source;
}

export function validateAssistantCitationComment(
  comment: string,
): AssistantCitationCommentValidation {
  const length = comment.length;
  const remaining = ASSISTANT_CITATION_MAX_COMMENT_LENGTH - length;
  if (length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
    return {
      valid: false,
      length,
      remaining,
      error: `Comments can contain up to ${ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString("en-US")} characters.`,
    };
  }
  return { valid: true, length, remaining, error: null };
}

export function assistantCitationCommentChanged(
  draft: string,
  savedComment: string | undefined,
): boolean {
  return draft.trim() !== (savedComment ?? "").trim();
}

export function resolveAssistantCitationCommentDismissal(params: {
  reason: string;
  draft: string | null;
  savedComment: string | undefined;
}): AssistantCitationCommentDismissal {
  const { reason, draft, savedComment } = params;
  if (reason === "escape-key" || draft === null) return { kind: "close" };
  if (!assistantCitationCommentChanged(draft, savedComment)) return { kind: "close" };
  if (draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return { kind: "keep-open" };
  return { kind: "commit", comment: draft };
}

export function assistantCitationLabel(citation: AssistantCitation): string {
  const preview = (citation.comment?.trim() || citation.text).replace(/\s+/g, " ").trim();
  if (preview.length <= 64) return preview;
  return `${preview.slice(0, splitsSurrogatePair(preview, 64) ? 63 : 64)}…`;
}

export function assistantCitationExcerptPreview(text: string, maxLength = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, splitsSurrogatePair(flat, maxLength) ? maxLength - 1 : maxLength)}…`;
}

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3ffff)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Trims citation prefix/suffix context to a compact approximate display width
 * (counting full-width CJK/emoji characters as 2 units) so long prefixes cannot
 * crowd out the highlighted quoted text inside narrow chat bubbles.
 */
export function assistantCitationContextSnippet(
  text: string,
  side: "prefix" | "suffix",
  maxDisplayUnits = 20,
): string {
  const flat = normalizeWhitespace(text);
  if (flat === "" || maxDisplayUnits <= 0) return "";
  const chars = Array.from(flat);
  let width = 0;

  if (side === "prefix") {
    let start = chars.length;
    while (start > 0) {
      const cp = chars[start - 1]!.codePointAt(0) ?? 0;
      const w = charDisplayWidth(cp);
      if (width + w > maxDisplayUnits) break;
      width += w;
      start -= 1;
    }
    if (start === 0) return flat;
    const raw = chars.slice(start).join("");
    const firstSpace = raw.indexOf(" ");
    if (
      firstSpace > 0 &&
      firstSpace <= 8 &&
      /[A-Za-z0-9]/.test(chars[start - 1] ?? "") &&
      /[A-Za-z0-9]/.test(chars[start] ?? "")
    ) {
      return raw.slice(firstSpace + 1);
    }
    return raw.trimStart() || raw;
  }

  let end = 0;
  while (end < chars.length) {
    const cp = chars[end]!.codePointAt(0) ?? 0;
    const w = charDisplayWidth(cp);
    if (width + w > maxDisplayUnits) break;
    width += w;
    end += 1;
  }
  if (end === chars.length) return flat;
  const raw = chars.slice(0, end).join("");
  const lastSpace = raw.lastIndexOf(" ");
  if (
    lastSpace > 0 &&
    raw.length - lastSpace <= 8 &&
    /[A-Za-z0-9]/.test(chars[end - 1] ?? "") &&
    /[A-Za-z0-9]/.test(chars[end] ?? "")
  ) {
    return raw.slice(0, lastSpace);
  }
  return raw.trimEnd() || raw;
}

export function formatAssistantCitationHref(citation: AssistantCitation): string {
  const path = [citation.environmentId, citation.threadId, citation.messageId]
    .map(encodePart)
    .join("/");
  const pairs: Array<[string, string]> = [
    ["text", citation.text],
    ["start", String(citation.start)],
    ["end", String(citation.end)],
    ["prefix", citation.prefix],
    ["suffix", citation.suffix],
  ];
  if (citation.comment !== undefined) {
    pairs.push(["comment", citation.comment]);
  }
  const query = pairs.map(([key, value]) => `${encodePart(key)}=${encodePart(value)}`).join("&");
  return `${ASSISTANT_CITATION_HREF_PREFIX}${path}?${query}`;
}

export function parseAssistantCitationHref(href: string): AssistantCitation | null {
  if (
    !href.startsWith(ASSISTANT_CITATION_HREF_PREFIX) ||
    href.length > ASSISTANT_CITATION_MAX_HREF_LENGTH
  ) {
    return null;
  }
  const withoutPrefix = href.slice(ASSISTANT_CITATION_HREF_PREFIX.length);
  const hashIndex = withoutPrefix.indexOf("#");
  if (hashIndex !== -1) return null;
  const queryIndex = withoutPrefix.indexOf("?");
  if (queryIndex === -1) return null;

  const pathPart = withoutPrefix.slice(0, queryIndex);
  const queryPart = withoutPrefix.slice(queryIndex + 1);
  const parts = pathPart.split("/");
  if (parts.length !== 3) return null;

  const params = new Map<string, string>();
  for (const entry of queryPart.split("&")) {
    if (entry === "") return null;
    const eqIndex = entry.indexOf("=");
    if (eqIndex === -1) return null;
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(entry.slice(0, eqIndex));
      value = decodeURIComponent(entry.slice(eqIndex + 1));
    } catch {
      return null;
    }
    if (params.has(key)) return null;
    params.set(key, value);
  }

  const requiredKeys = ["text", "start", "end", "prefix", "suffix"];
  const hasComment = params.has("comment");
  if (
    params.size !== requiredKeys.length + (hasComment ? 1 : 0) ||
    requiredKeys.some((key) => !params.has(key))
  ) {
    return null;
  }

  const startRaw = params.get("start") ?? "";
  const endRaw = params.get("end") ?? "";
  if (!/^\d{1,16}$/.test(startRaw) || !/^\d{1,16}$/.test(endRaw)) return null;

  let environmentId: string;
  let threadId: string;
  let messageId: string;
  try {
    environmentId = decodeURIComponent(parts[0] ?? "");
    threadId = decodeURIComponent(parts[1] ?? "");
    messageId = decodeURIComponent(parts[2] ?? "");
  } catch {
    return null;
  }

  const candidate: AssistantCitation = {
    version: 1,
    environmentId,
    threadId,
    messageId,
    text: params.get("text") ?? "",
    start: Number(startRaw),
    end: Number(endRaw),
    prefix: params.get("prefix") ?? "",
    suffix: params.get("suffix") ?? "",
    ...(hasComment ? { comment: params.get("comment") ?? "" } : {}),
  };
  return isValidAssistantCitation(candidate) ? candidate : null;
}

export function serializeAssistantCitation(citation: AssistantCitation): string {
  return `[Assistant quote](${formatAssistantCitationHref(citation)})`;
}

/**
 * Plain-text projection aligned with upstream `assistantCitationsToPlainText`:
 * keeps quoted text clean when uncommented and appends `Comment: ...` when present.
 */
export function assistantCitationToPlainText(citation: AssistantCitation): string {
  const comment = citation.comment?.trim();
  return comment ? `${citation.text}\nComment: ${comment}` : citation.text;
}

/**
 * Compatible with existing `ChatComposerProps.pendingQuote: { text: string; author: string }`.
 */
export function assistantCitationToPendingQuote(citation: AssistantCitation): {
  text: string;
  author: string;
} {
  return {
    text: assistantCitationToPlainText(citation),
    author: "Assistant",
  };
}

export function assistantCitationContextKey(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): string | null {
  if (!environmentId || !threadId) return null;
  return JSON.stringify([environmentId, threadId]);
}

export function encodeAssistantCitationSourceTestId(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: TurnItemId,
): string {
  return `${ASSISTANT_CITATION_SOURCE_TESTID_PREFIX}${encodePart(environmentId)}:${encodePart(threadId)}:${encodePart(messageId)}`;
}

export function decodeAssistantCitationSourceTestId(testId: string): {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: TurnItemId;
} | null {
  if (!testId.startsWith(ASSISTANT_CITATION_SOURCE_TESTID_PREFIX)) return null;
  const parts = testId.slice(ASSISTANT_CITATION_SOURCE_TESTID_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  try {
    const environmentId = decodeURIComponent(parts[0] ?? "");
    const threadId = decodeURIComponent(parts[1] ?? "");
    const messageId = decodeURIComponent(parts[2] ?? "");
    if (!isValidId(environmentId) || !isValidId(threadId) || !isValidId(messageId)) {
      return null;
    }
    return { environmentId, threadId, messageId };
  } catch {
    return null;
  }
}

export function assistantCitationsShareSource(
  left: AssistantCitation,
  right: AssistantCitation,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.messageId === right.messageId &&
    left.start === right.start &&
    left.end === right.end &&
    left.text === right.text &&
    left.prefix === right.prefix &&
    left.suffix === right.suffix
  );
}

export function pruneCitationsForEnvironment(
  map: Record<string, AssistantCitation>,
  environmentId: EnvironmentId,
): Record<string, AssistantCitation>;
export function pruneCitationsForEnvironment(
  map: Record<string, AssistantCitation[]>,
  environmentId: EnvironmentId,
): Record<string, AssistantCitation[]>;
export function pruneCitationsForEnvironment(
  map: Record<string, AssistantCitation | AssistantCitation[]>,
  environmentId: EnvironmentId,
): Record<string, AssistantCitation | AssistantCitation[]> {
  let changed = false;
  const next: Record<string, AssistantCitation | AssistantCitation[]> = {};
  for (const [key, entry] of Object.entries(map)) {
    if (Array.isArray(entry)) {
      const kept = entry.filter((citation) => citation.environmentId !== environmentId);
      if (kept.length !== entry.length) changed = true;
      if (kept.length > 0) next[key] = kept;
      continue;
    }
    if (entry.environmentId === environmentId) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : map;
}

export function resolveAssistantCitationSourceStatus(
  citation: AssistantCitation | null,
  items: readonly TurnItem[],
  hasEarlierItems: boolean,
): AssistantCitationSourceStatus {
  if (citation === null) return "missing";
  const matched = items.find((item) => item.id === citation.messageId);
  if (matched === undefined) {
    return hasEarlierItems ? "cross-page" : "missing";
  }
  if (matched.type !== "assistant_message") {
    return "missing";
  }
  if (findAssistantCitationText(matched.text, citation) !== null) {
    return "available";
  }
  // Rendered Markdown selections can omit syntax markers (e.g. **bold** or backticks).
  const strippedMessage = matched.text.replace(/[`*_~>#]/g, "");
  const strippedQuote = citation.text.replace(/[`*_~>#]/g, "");
  if (normalizeWhitespace(strippedMessage).includes(normalizeWhitespace(strippedQuote))) {
    return "available";
  }
  return "changed";
}

export interface CollectedAssistantCitation {
  readonly citation: AssistantCitation;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

export type AssistantCitationSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "citation";
      readonly citation: AssistantCitation;
      readonly leading: boolean;
      readonly trailing: boolean;
    };

function buildCodeRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      let indent = i;
      while (indent < text.length && (text[indent] === " " || text[indent] === "\t")) {
        indent += 1;
      }
      const ch = text[indent];
      if ((ch === "`" || ch === "~") && indent - i <= 3) {
        let count = 0;
        while (indent + count < text.length && text[indent + count] === ch) {
          count += 1;
        }
        if (count >= 3) {
          const fenceStart = i;
          const marker = ch.repeat(count);
          let cursor = text.indexOf("\n", indent + count);
          if (cursor === -1) {
            ranges.push({ start: fenceStart, end: text.length });
            break;
          }
          cursor += 1;
          let fenceEnd = text.length;
          while (cursor < text.length) {
            const nl = text.indexOf("\n", cursor);
            const endOfLine = nl === -1 ? text.length : nl;
            const trimmed = text.slice(cursor, endOfLine).replace(/^[ \t]{0,3}/, "");
            if (trimmed.startsWith(marker) && /^[`~]+[ \t\r]*$/.test(trimmed)) {
              fenceEnd = nl === -1 ? text.length : nl + 1;
              break;
            }
            if (nl === -1) break;
            cursor = nl + 1;
          }
          ranges.push({ start: fenceStart, end: fenceEnd });
          i = fenceEnd;
          lineStart = true;
          continue;
        }
      }
    }
    if (text[i] === "`") {
      let count = 0;
      while (i + count < text.length && text[i + count] === "`") {
        count += 1;
      }
      const closeIndex = text.indexOf("`".repeat(count), i + count);
      if (closeIndex !== -1) {
        let end = closeIndex + count;
        while (end < text.length && text[end] === "`") end += 1;
        if (end - closeIndex === count) {
          ranges.push({ start: i, end });
          i = end;
          lineStart = false;
          continue;
        }
      }
      i += count;
      lineStart = false;
      continue;
    }
    lineStart = text[i] === "\n";
    i += 1;
  }
  return ranges;
}

function isInsideRanges(offset: number, ranges: readonly { start: number; end: number }[]): boolean {
  for (const range of ranges) {
    if (offset >= range.start && offset < range.end) return true;
  }
  return false;
}

const CITATION_LINK_PATTERN = /\[[^\[\]\r\n]+\]\((cgear-citation:\/\/v1\/[^\s)]+)\)/g;

/**
 * Extracts serialized `[Assistant quote](cgear-citation://v1/...)` links from text,
 * ignoring occurrences inside fenced code blocks or inline code spans.
 */
export function collectAssistantCitations(text: string): CollectedAssistantCitation[] {
  if (!text.includes(ASSISTANT_CITATION_HREF_PREFIX)) return [];
  const codeRanges = buildCodeRanges(text);
  const collected: CollectedAssistantCitation[] = [];
  CITATION_LINK_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CITATION_LINK_PATTERN.exec(text)) !== null) {
    const start = match.index;
    if (isInsideRanges(start, codeRanges)) continue;
    if (start > 0 && text[start - 1] === "\\") continue;
    const href = match[1];
    if (href === undefined) continue;
    const citation = parseAssistantCitationHref(href);
    if (citation === null) continue;
    const source = match[0];
    collected.push({
      citation,
      source,
      start,
      end: start + source.length,
    });
  }
  return collected;
}

/**
 * Splits a user message into alternating text and embedded assistant citation segments.
 */
export function splitTextWithAssistantCitations(text: string): AssistantCitationSegment[] {
  const collected = collectAssistantCitations(text);
  if (collected.length === 0) {
    return text === "" ? [] : [{ kind: "text", text }];
  }

  const segments: AssistantCitationSegment[] = [];
  let cursor = 0;

  for (let i = 0; i < collected.length; i += 1) {
    const entry = collected[i]!;
    if (entry.start > cursor) {
      const before = text.slice(cursor, entry.start).replace(/^[ \t]*\n+|[ \t]*\n+[ \t]*$/g, (m) =>
        m.includes("\n") ? "" : m,
      );
      if (before.trim() !== "") {
        segments.push({ kind: "text", text: before });
      }
    }
    const nextStart = collected[i + 1]?.start ?? text.length;
    const hasPrecedingContent = segments.length > 0;
    const trailingRaw = text.slice(entry.end, nextStart);
    const hasFollowingContent = trailingRaw.trim() !== "" || i < collected.length - 1;
    segments.push({
      kind: "citation",
      citation: entry.citation,
      leading: !hasPrecedingContent,
      trailing: !hasFollowingContent,
    });
    cursor = entry.end;
  }

  if (cursor < text.length) {
    const after = text.slice(cursor).replace(/^[ \t]*\n+/, "");
    if (after.trim() !== "") {
      segments.push({ kind: "text", text: after });
    }
  }

  return segments;
}

/**
 * Prepends serialized assistant citation links to a prompt body without duplicating
 * citations that are already present in the body or earlier in `citations`.
 */
export function formatAssistantCitationsForPrompt(
  citations: readonly AssistantCitation[],
  body: string,
): string {
  if (citations.length === 0) return body;
  const seen = new Set<string>();
  for (const existing of collectAssistantCitations(body)) {
    seen.add(formatAssistantCitationHref(existing.citation));
  }
  const serialized: string[] = [];
  for (const citation of citations) {
    if (!isValidAssistantCitation(citation)) continue;
    const href = formatAssistantCitationHref(citation);
    if (seen.has(href)) continue;
    seen.add(href);
    serialized.push(serializeAssistantCitation(citation));
  }
  if (serialized.length === 0) return body;
  const prefix = serialized.join("\n\n");
  if (body.trim() === "") return prefix;
  return `${prefix}\n\n${body}`;
}

function buildNormalizedTextMap(source: string): {
  normalized: string;
  rawStarts: number[];
  rawEnds: number[];
} {
  let normalized = "";
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  let i = 0;
  while (i < source.length) {
    if (/\s/.test(source[i]!)) {
      const start = i;
      while (i < source.length && /\s/.test(source[i]!)) i += 1;
      normalized += " ";
      rawStarts.push(start);
      rawEnds.push(i);
    } else {
      normalized += source[i]!;
      rawStarts.push(i);
      rawEnds.push(i + 1);
      i += 1;
    }
  }
  return { normalized, rawStarts, rawEnds };
}

/**
 * Locates exact UTF-16 `{ start, end }` indices inside `sourceText` (such as
 * `TextView.plainText(...)`) for use with `TextView.searchMatches` and `revealRange`.
 */
export function findExactCitationUtf16Range(
  sourceText: string,
  selector: Pick<AssistantTextSelector, "text" | "prefix" | "suffix" | "start" | "end">,
): { start: number; end: number } | null {
  if (sourceText === "" || selector.text.trim() === "") return null;

  // Fast path: saved offsets still match verbatim.
  if (
    selector.start >= 0 &&
    selector.end > selector.start &&
    selector.end <= sourceText.length &&
    sourceText.slice(selector.start, selector.end) === selector.text
  ) {
    return { start: selector.start, end: selector.end };
  }

  const { normalized, rawStarts, rawEnds } = buildNormalizedTextMap(sourceText);
  const quote = normalizeWhitespace(selector.text);
  if (quote.trim() === "") return null;

  const prefix = normalizeWhitespace(selector.prefix);
  const suffix = normalizeWhitespace(selector.suffix);
  const matchesContext = (start: number, end: number) =>
    normalized.slice(Math.max(0, start - prefix.length), start) === prefix &&
    normalized.slice(end, end + suffix.length) === suffix;

  let match: { start: number; end: number } | null = null;
  let onlyQuote: { start: number; end: number } | null = null;
  let quoteCount = 0;

  for (
    let start = normalized.indexOf(quote);
    start !== -1;
    start = normalized.indexOf(quote, start + 1)
  ) {
    const end = start + quote.length;
    quoteCount += 1;
    onlyQuote = { start, end };
    if (!matchesContext(start, end)) continue;
    if (match !== null) return null;
    match = { start, end };
  }

  const chosen = match ?? (quoteCount === 1 ? onlyQuote : null);
  if (chosen === null) return null;
  const rawStart = rawStarts[chosen.start];
  const rawEnd = rawEnds[chosen.end - 1];
  if (rawStart === undefined || rawEnd === undefined || rawEnd <= rawStart) return null;
  return { start: rawStart, end: rawEnd };
}

export interface AssistantCitationPreview {
  readonly citations: readonly AssistantCitation[];
  readonly text: string;
}

/**
 * Splits a prompt into compact assistant citation descriptors and collapsed plain text
 * for queued/stashed preview rows so raw `cgear-citation://v1/...` URLs never leak.
 */
export function extractAssistantCitationPreview(rawText: string): AssistantCitationPreview {
  const segments = splitTextWithAssistantCitations(rawText);
  const citations: AssistantCitation[] = [];
  const textParts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "citation") {
      citations.push(seg.citation);
    } else {
      const collapsed = seg.text.replace(/\s+/g, " ").trim();
      if (collapsed !== "") textParts.push(collapsed);
    }
  }
  return {
    citations,
    text: textParts.join(" "),
  };
}

/**
 * Concise single-line label for a quote chip in queued/stashed rows: prefers the user's
 * comment when present, falling back to the quoted excerpt.
 */
export function assistantCitationChipLabel(citation: AssistantCitation, maxLength = 36): string {
  const preview = (citation.comment?.trim() || citation.text).replace(/\s+/g, " ").trim();
  if (preview.length <= maxLength) return preview;
  const end = splitsSurrogatePair(preview, maxLength) ? maxLength - 1 : maxLength;
  return `${preview.slice(0, Math.max(1, end)).trimEnd()}…`;
}

/**
 * Formats a prompt containing serialized assistant citations as a single-line plain-text
 * summary for accessibility labels and plain-text preview notices.
 */
export function formatPromptPreviewWithCitations(
  rawText: string,
  maxLength = 120,
  emptyFallback = "",
): string {
  const { citations, text } = extractAssistantCitationPreview(rawText);
  if (citations.length === 0) {
    const collapsed = rawText.replace(/\s+/g, " ").trim();
    if (collapsed === "") return emptyFallback;
    if (collapsed.length <= maxLength) return collapsed;
    const end = splitsSurrogatePair(collapsed, maxLength) ? maxLength - 1 : maxLength;
    return `${collapsed.slice(0, Math.max(1, end)).trimEnd()}…`;
  }
  const chips = citations.map((citation) => `❝ ${assistantCitationChipLabel(citation, 36)}`);
  const combined = text !== "" ? `${chips.join(" ")} ${text}` : chips.join(" ");
  if (combined.length <= maxLength) return combined;
  const end = splitsSurrogatePair(combined, maxLength) ? maxLength - 1 : maxLength;
  return `${combined.slice(0, Math.max(1, end)).trimEnd()}…`;
}

export interface SplitLeadingAssistantCitationsResult {
  readonly citations: readonly AssistantCitation[];
  readonly rawPrefix: string;
  readonly body: string;
  readonly canEditBodySeparately: boolean;
}

/**
 * Separates purely leading serialized `[Assistant quote](cgear-citation://v1/...)` tokens
 * from the editable prompt body so inline editors can lock citations as chips and rebuild
 * the prompt verbatim via `joinLeadingAssistantCitations(rawPrefix, body)` without
 * deduplicating or reordering citations.
 * When citations appear mid-text, returns `canEditBodySeparately: false` so callers edit
 * the full raw string without losing citation ordering.
 */
export function splitLeadingAssistantCitations(
  rawText: string,
): SplitLeadingAssistantCitationsResult {
  const collected = collectAssistantCitations(rawText);
  if (collected.length === 0) {
    return { citations: [], rawPrefix: "", body: rawText, canEditBodySeparately: false };
  }
  let cursor = 0;
  const leading: AssistantCitation[] = [];
  for (const entry of collected) {
    if (rawText.slice(cursor, entry.start).trim() !== "") {
      return { citations: [], rawPrefix: "", body: rawText, canEditBodySeparately: false };
    }
    leading.push(entry.citation);
    cursor = entry.end;
  }
  const trailingMatch = /^(?:[ \t]*\n+|[ \t]+)/.exec(rawText.slice(cursor));
  const prefixEnd = cursor + (trailingMatch ? trailingMatch[0].length : 0);
  return {
    citations: leading,
    rawPrefix: rawText.slice(0, prefixEnd),
    body: rawText.slice(prefixEnd),
    canEditBodySeparately: true,
  };
}

/**
 * Reconstructs a prompt from a verbatim `rawPrefix` returned by
 * `splitLeadingAssistantCitations` and an edited body string. Trims trailing
 * separator whitespace when `body` is empty so citation-only messages stay clean.
 */
export function joinLeadingAssistantCitations(rawPrefix: string, body: string): string {
  if (rawPrefix === "") return body;
  if (body === "") return rawPrefix.trimEnd();
  if (/\s$/.test(rawPrefix)) return `${rawPrefix}${body}`;
  return `${rawPrefix}\n\n${body}`;
}
