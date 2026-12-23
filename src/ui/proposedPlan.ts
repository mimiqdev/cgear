import type { EnvironmentId, InteractionMode, RunRecord, ThreadId, TurnItemId } from "../contracts";
import type { AssistantCitationJumpRequest } from "./assistantCitations";

/**
 * SHA-256 digest of an empty byte slice (`b""`), matching
 * `crates/cgear-workspace/src/filesystem.rs` (`sha256_hex(b"")`).
 * Passing this as `expectedSha256` lets the server create a missing file
 * while rejecting non-empty existing files with `conflict: true`.
 */
export const EMPTY_FILE_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const PROPOSED_PLAN_COLLAPSE_MIN_CHARS = 900;
export const PROPOSED_PLAN_COLLAPSE_MIN_LINES = 20;
export const PROPOSED_PLAN_PREVIEW_MAX_LINES = 10;
export const PROPOSED_PLAN_MAX_FILENAME_BYTES = 240;

export const PROPOSED_PLAN_OPEN_TAG = "<proposed_plan>";
export const PROPOSED_PLAN_CLOSE_TAG = "</proposed_plan>";

export type ProposedPlanStatus = "draft" | "active" | "completed" | "superseded";

export type AssistantMessagePlanSegment =
  | {
      readonly kind: "markdown";
      readonly text: string;
    }
  | {
      readonly kind: "proposed_plan";
      readonly planIndex: number;
      readonly planMarkdown: string;
      readonly closed: boolean;
      readonly streaming: boolean;
      readonly status: ProposedPlanStatus;
    };

export type PlanSavePathValidation =
  | { readonly valid: true; readonly normalizedPath: string }
  | { readonly valid: false; readonly error: string };

interface FenceState {
  readonly markerChar: "`" | "~";
  readonly markerLength: number;
}

function splitLines(text: string): string[] {
  return text.split(/\r\n?|\n/);
}

function detectFenceLine(line: string): FenceState | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  const fence = match[1]!;
  const markerChar = fence[0] as "`" | "~";
  if (markerChar === "`" && line.slice(match[0].length).includes("`")) {
    return null;
  }
  return { markerChar, markerLength: fence.length };
}

function isClosingFenceLine(line: string, openFence: FenceState): boolean {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  const fence = match[1]!;
  return fence[0] === openFence.markerChar && fence.length >= openFence.markerLength;
}

function advanceFenceState(line: string, openFence: FenceState | null): FenceState | null {
  if (openFence === null) return detectFenceLine(line);
  return isClosingFenceLine(line, openFence) ? null : openFence;
}

function isStandalonePlanOpenTag(line: string): boolean {
  return /^ {0,3}<proposed_plan>[ \t]*$/.test(line);
}

function isStandalonePlanCloseTag(line: string): boolean {
  return /^ {0,3}<\/proposed_plan>[ \t]*$/.test(line);
}

function headingText(line: string): string | null {
  const match = line.match(/^ {0,3}#{1,6}([ \t].*)?$/);
  if (!match) return null;
  const raw = match[1] ?? "";
  return raw.replace(/[ \t]+#+[ \t]*$/, "").trim();
}

function isSetextUnderline(line: string): boolean {
  return /^ {0,3}(?:=+|-+)[ \t]*$/.test(line);
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/.test(line);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _match;
    })
    .replace(/&#([0-9]+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _match;
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'");
}

function stripInlineMarkdownForPlainTitle(raw: string): string {
  let result = "";
  let i = 0;
  let inCode = false;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length && !inCode) {
      const next = raw[i + 1]!;
      if (/[\\`*_{}[\]()#+\-.!~|<>]/.test(next)) {
        result += next;
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      inCode = !inCode;
      i += 1;
      continue;
    }
    if (!inCode && (raw.startsWith("**", i) || raw.startsWith("__", i) || raw.startsWith("~~", i))) {
      i += 2;
      continue;
    }
    if (!inCode && (ch === "*" || ch === "_")) {
      i += 1;
      continue;
    }
    result += ch;
    i += 1;
  }
  return decodeHtmlEntities(result).replace(/\s+/g, " ").trim();
}

interface ParsedPlanHeading {
  readonly startLine: number;
  readonly endLine: number;
  readonly rawText: string;
}

function findPlanHeadings(lines: readonly string[]): ParsedPlanHeading[] {
  const headings: ParsedPlanHeading[] = [];
  let fence: FenceState | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const nextFence = advanceFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    if (isIndentedCodeLine(line)) continue;
    const atx = headingText(line);
    if (atx !== null && atx.length > 0) {
      headings.push({ startLine: i, endLine: i, rawText: atx });
      continue;
    }
    const nextLine = lines[i + 1];
    if (
      line.trim().length > 0 &&
      !/^ {0,3}(?:>|[-*+] |\d+\. |<!--)/.test(line) &&
      nextLine !== undefined &&
      isSetextUnderline(nextLine)
    ) {
      headings.push({ startLine: i, endLine: i + 1, rawText: line.trim() });
      i += 1;
    }
  }
  return headings;
}

/**
 * Determines whether a turn item belongs to Plan mode based on authoritative
 * run metadata. Avoids retroactively treating default-mode messages as plans
 * when the thread later toggles to plan mode.
 */
export function isPlanModeTurn(
  item: { readonly runId: string | null },
  run: Pick<RunRecord, "interactionMode"> | undefined,
  threadInteractionMode?: InteractionMode | null,
): boolean {
  if (run !== undefined) return run.interactionMode === "plan";
  if (item.runId !== null) return false;
  return threadInteractionMode === "plan";
}

/**
 * Splits assistant message text into ordinary Markdown segments and explicit
 * `<proposed_plan>...</proposed_plan>` blocks.
 *
 * False-positive guards:
 * - Only active when `isPlanMode` is true.
 * - Requires standalone `<proposed_plan>` / `</proposed_plan>` block tags
 *   (up to 3 leading spaces, no inline text on the tag line).
 * - Ignores tags inside fenced code blocks (``` / ~~~) or indented code blocks.
 * - Completed (`streaming: false`) messages ignore unclosed or empty tags.
 */
export function splitAssistantMessagePlanSegments(
  text: string,
  options: { readonly isPlanMode: boolean; readonly streaming: boolean },
): AssistantMessagePlanSegment[] {
  if (!options.isPlanMode || !text.includes(PROPOSED_PLAN_OPEN_TAG)) {
    return [{ kind: "markdown", text }];
  }

  const lines = splitLines(text);
  const segments: AssistantMessagePlanSegment[] = [];
  let markdownLines: string[] = [];
  let outerFence: FenceState | null = null;
  let planIndex = 0;

  const flushMarkdown = () => {
    if (markdownLines.length === 0) return;
    const joined = markdownLines.join("\n");
    markdownLines = [];
    if (joined.trim().length > 0 || segments.length === 0) {
      segments.push({ kind: "markdown", text: joined });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (outerFence !== null) {
      markdownLines.push(line);
      outerFence = advanceFenceState(line, outerFence);
      i += 1;
      continue;
    }

    const nextFence = detectFenceLine(line);
    if (nextFence !== null) {
      markdownLines.push(line);
      outerFence = nextFence;
      i += 1;
      continue;
    }

    if (!isStandalonePlanOpenTag(line)) {
      markdownLines.push(line);
      i += 1;
      continue;
    }

    // Scan forward for a matching standalone closing tag outside nested fences.
    let innerFence: FenceState | null = null;
    let closeIndex = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j]!;
      if (innerFence !== null) {
        innerFence = advanceFenceState(candidate, innerFence);
        continue;
      }
      const nestedFence = detectFenceLine(candidate);
      if (nestedFence !== null) {
        innerFence = nestedFence;
        continue;
      }
      if (isStandalonePlanCloseTag(candidate)) {
        closeIndex = j;
        break;
      }
    }

    if (closeIndex === -1) {
      if (options.streaming) {
        const planMarkdown = lines.slice(i + 1).join("\n").trimEnd();
        flushMarkdown();
        segments.push({
          kind: "proposed_plan",
          planIndex,
          planMarkdown,
          closed: false,
          streaming: true,
          status: "draft",
        });
        planIndex += 1;
        return segments;
      }
      // Unclosed tag in a completed message: preserve as literal markdown.
      markdownLines.push(line);
      i += 1;
      continue;
    }

    const rawBody = lines.slice(i + 1, closeIndex).join("\n");
    if (rawBody.trim().length === 0 && !options.streaming) {
      // Empty closed tag in completed message: keep literal markdown.
      for (let k = i; k <= closeIndex; k += 1) {
        markdownLines.push(lines[k]!);
      }
      i = closeIndex + 1;
      continue;
    }

    flushMarkdown();
    segments.push({
      kind: "proposed_plan",
      planIndex,
      planMarkdown: rawBody.replace(/^\n+|\s+$/g, ""),
      closed: true,
      streaming: options.streaming,
      status: options.streaming ? "draft" : "active",
    });
    planIndex += 1;
    i = closeIndex + 1;
  }

  flushMarkdown();
  if (segments.length === 0) {
    return [{ kind: "markdown", text }];
  }
  return segments;
}

/** Extracts the plain-text plan title, ignoring code fences and decoding entities. */
export function proposedPlanTitle(planMarkdown: string): string | null {
  const source = planMarkdown.replace(/^\uFEFF/, "");
  const headings = findPlanHeadings(splitLines(source));
  const first = headings[0];
  if (first === undefined) return null;
  const plain = stripInlineMarkdownForPlainTitle(first.rawText);
  return plain.length > 0 ? plain : null;
}

/** Returns the authored title heading text (for Markdown fallback rendering). */
export function proposedPlanTitleMarkdown(planMarkdown: string): string | null {
  const source = planMarkdown.replace(/^\uFEFF/, "");
  const first = findPlanHeadings(splitLines(source))[0];
  return first?.rawText ?? null;
}

/**
 * Strips the leading title heading (already shown in the card header) and an
 * immediate redundant `Summary` heading from the displayed plan body.
 */
export function displayedPlanMarkdown(planMarkdown: string): {
  readonly markdown: string;
  readonly separatorLine?: number;
} {
  const source = planMarkdown.replace(/^\uFEFF/, "").trimEnd();
  const lines = splitLines(source);
  const headings = findPlanHeadings(lines);
  const title = headings[0];
  const nextHeading = headings[1];

  let start = 0;
  let commentStart = -1;
  const preambleBlocks: Array<{ start: number; end: number }> = [];
  for (const line of lines) {
    if (commentStart < 0 && /^ {0,3}<!--/.test(line)) commentStart = start;
    if (commentStart < 0 && line.trim().length > 0 && headingText(line) !== "") break;
    let cursor = 0;
    while (commentStart >= 0) {
      const end = line.indexOf("-->", cursor);
      if (end < 0) break;
      const rest = line.slice(end + 3).trimStart();
      if (rest.startsWith("<!--") && rest.includes("-->", 4)) {
        cursor = line.length - rest.length;
        continue;
      }
      if (preambleBlocks.length > 0 || rest) {
        preambleBlocks.push({ start: commentStart, end: start + 1 });
      }
      commentStart = -1;
    }
    start += 1;
  }

  const firstPreambleBlock = preambleBlocks[0];
  if (title === undefined && firstPreambleBlock !== undefined) {
    return { markdown: lines.slice(firstPreambleBlock.start).join("\n") };
  }

  const contentStart = start;
  if (title !== undefined) start = title.endLine + 1;
  while (lines[start]?.trim().length === 0) start += 1;

  if (headingText(lines[start] ?? "")?.toLowerCase() === "summary") {
    start += 1;
  } else if (
    nextHeading !== undefined &&
    nextHeading.startLine === start &&
    nextHeading.rawText.toLowerCase() === "summary"
  ) {
    start = nextHeading.endLine + 1;
  }
  while (lines[start]?.trim().length === 0) start += 1;

  const body = lines.slice(start).join("\n");
  if (title !== undefined && title.startLine > contentStart) {
    const beforeLines = lines.slice(firstPreambleBlock?.start ?? contentStart, title.startLine);
    while (beforeLines.length > 0 && beforeLines[beforeLines.length - 1]?.trim() === "") {
      beforeLines.pop();
    }
    const before = beforeLines.join("\n");
    if (body === "") return { markdown: before };
    const usedLabels = new Set(`${before}\n${body}`.match(/\d+/g) ?? []);
    let label = 0;
    while (usedLabels.has(String(label))) label += 1;
    return {
      markdown: `${before}\n\n[${label}]: <>\n\n${body}`,
      separatorLine: before.split("\n").length + 1,
    };
  }

  if (firstPreambleBlock === undefined) return { markdown: body };
  const preamble = preambleBlocks
    .map(({ start: s, end }) => lines.slice(s, end).join("\n"))
    .join("\n");
  return { markdown: body !== "" ? `${preamble}\n\n${body}` : preamble };
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  return displayedPlanMarkdown(planMarkdown).markdown;
}

/**
 * Returns the closing fence needed if `markdown` is still inside a fenced code
 * block after `lineIndex` (0-based), or `null` when outside fenced code.
 */
export function planCodeFenceOpenAfterLine(markdown: string, lineIndex: number): string | null {
  const lines = splitLines(markdown);
  const limit = Math.min(lines.length - 1, lineIndex);
  let openFence: (FenceState & { indent: string }) | null = null;

  for (let i = 0; i <= limit; i += 1) {
    const line = lines[i]!;
    if (openFence === null) {
      const containerMatch = line.match(/^((?:[ \t]*>[ \t]?)*[ \t]{0,3})(`{3,}|~{3,})(.*)$/);
      if (containerMatch) {
        const marker = containerMatch[2]!;
        const markerChar = marker[0] as "`" | "~";
        const rest = containerMatch[3] ?? "";
        if (!(markerChar === "`" && rest.includes("`"))) {
          openFence = {
            markerChar,
            markerLength: marker.length,
            indent: (containerMatch[1] ?? "").replace(/[^\s>]/g, " "),
          };
        }
      }
      continue;
    }

    const stripped = line.replace(/^(?:[ \t]*>[ \t]?)*[ \t]{0,3}/, "");
    const closeMatch = stripped.match(/^(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch &&
      closeMatch[1]![0] === openFence.markerChar &&
      closeMatch[1]!.length >= openFence.markerLength
    ) {
      openFence = null;
    }
  }

  return openFence === null
    ? null
    : `${openFence.indent}${openFence.markerChar.repeat(openFence.markerLength)}`;
}

export function canCollapseProposedPlan(planMarkdown: string): boolean {
  return (
    planMarkdown.length > PROPOSED_PLAN_COLLAPSE_MIN_CHARS ||
    splitLines(planMarkdown).length > PROPOSED_PLAN_COLLAPSE_MIN_LINES
  );
}

export function buildCollapsedProposedPlanPreviewMarkdown(
  planMarkdown: string,
  options?: { readonly maxLines?: number },
): string {
  const maxLines = options?.maxLines ?? PROPOSED_PLAN_PREVIEW_MAX_LINES;
  const { markdown, separatorLine } = displayedPlanMarkdown(planMarkdown);
  const lines = splitLines(markdown);
  const previewLines: string[] = [];
  let visibleLineCount = 0;
  let hasMoreContent = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const isVisibleLine = index !== separatorLine && line.trim().length > 0;
    if (isVisibleLine && visibleLineCount >= maxLines) {
      hasMoreContent = true;
      break;
    }
    previewLines.push(line);
    if (isVisibleLine) visibleLineCount += 1;
  }

  while (previewLines.length > 0 && previewLines[previewLines.length - 1]!.trim().length === 0) {
    previewLines.pop();
  }

  if (previewLines.length === 0) {
    return proposedPlanTitleMarkdown(planMarkdown) ?? "Plan preview unavailable.";
  }

  if (hasMoreContent) {
    if (previewLines.some((line) => line.includes("```") || line.includes("~~~"))) {
      const closingFence = planCodeFenceOpenAfterLine(previewLines.join("\n"), previewLines.length - 1);
      if (closingFence !== null) previewLines.push(closingFence);
    }
    previewLines.push("", "...");
  }

  return previewLines.join("\n");
}

function truncateUtf8(input: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return input.slice(0, end);
}

function sanitizePlanFileSegment(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[`'".,!?()[\]{}]+/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const sanitized = truncateUtf8(slug, PROPOSED_PLAN_MAX_FILENAME_BYTES).replace(/-+$/, "");
  if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/.test(sanitized)) {
    return `${sanitized}-plan`;
  }
  return sanitized.length > 0 ? sanitized : "plan";
}

export function buildProposedPlanMarkdownFilename(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  return `${sanitizePlanFileSegment(title ?? "plan")}.md`;
}

export function normalizePlanMarkdownForExport(planMarkdown: string): string {
  return `${planMarkdown.replace(/\r\n?/g, "\n").trimEnd()}\n`;
}

/**
 * Validates a relative workspace path for saving a proposed plan, rejecting
 * empty paths, NUL bytes, absolute/drive paths, directory targets, and `..` traversal.
 */
export function validatePlanSavePath(rawPath: string): PlanSavePathValidation {
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    return { valid: false, error: "Enter a relative workspace path." };
  }
  if (trimmed.includes("\0")) {
    return { valid: false, error: "Path must not contain NUL bytes." };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^[a-zA-Z]:$/.test(trimmed)
  ) {
    return { valid: false, error: "Path must be relative to the workspace root." };
  }
  const slashNormalized = trimmed.replace(/\\/g, "/");
  if (slashNormalized.endsWith("/")) {
    return { valid: false, error: "Path must name a file, not a directory." };
  }
  const segments = slashNormalized.split("/").filter((part) => part !== "" && part !== ".");
  if (segments.length === 0) {
    return { valid: false, error: "Path must name a file." };
  }
  if (segments.some((part) => part === "..")) {
    return { valid: false, error: "Path must not escape the workspace root." };
  }
  return { valid: true, normalizedPath: segments.join("/") };
}

/** Returns true only when a read failure unambiguously reports a missing file. */
export function isWorkspaceFileNotFoundError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { status?: unknown; code?: unknown; message?: unknown };
    if (record.status === 404) return true;
    if (record.status === 400 || record.status === 401 || record.status === 403) return false;
    if (typeof record.status === "number" && record.status >= 500) return false;
    if (typeof record.message === "string") {
      const lower = record.message.toLowerCase();
      return lower.includes("no such file") || lower.includes("not found");
    }
  }
  if (typeof error === "string") {
    const lower = error.toLowerCase();
    return lower.includes("no such file") || lower.includes("not found");
  }
  return false;
}

export function proposedPlanStatusMeta(status: ProposedPlanStatus): {
  readonly label: string;
  readonly tone: "neutral" | "info" | "success" | "warning" | "danger" | "accent";
} {
  switch (status) {
    case "draft":
      return { label: "Draft", tone: "info" };
    case "active":
      return { label: "Active", tone: "accent" };
    case "completed":
      return { label: "Completed", tone: "success" };
    case "superseded":
      return { label: "Superseded", tone: "neutral" };
  }
}

export function buildPlanCitationJumpKey(
  request: AssistantCitationJumpRequest | null | undefined,
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  messageId: TurnItemId,
): string | null {
  if (request === null || request === undefined) return null;
  if (environmentId === null || threadId === null) return null;
  if (
    request.citation.environmentId !== environmentId ||
    request.citation.threadId !== threadId ||
    request.citation.messageId !== messageId
  ) {
    return null;
  }
  return `${environmentId}:${threadId}:${messageId}:${request.activation}`;
}
