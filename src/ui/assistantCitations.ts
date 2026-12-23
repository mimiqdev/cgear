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
): Record<string, AssistantCitation> {
  let changed = false;
  const next: Record<string, AssistantCitation> = {};
  for (const [key, citation] of Object.entries(map)) {
    if (citation.environmentId === environmentId) {
      changed = true;
      continue;
    }
    next[key] = citation;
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
