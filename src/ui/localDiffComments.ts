import { Storage } from "nsh";

import { parseUnifiedPatch } from "./pullRequestDiff";

export type LocalDiffCommentSide = "old" | "new";

export interface LocalDiffComment {
  readonly id: string;
  readonly filePath: string;
  readonly side: LocalDiffCommentSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineSnippet: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface AddLocalDiffCommentInput {
  readonly id: string;
  readonly filePath: string;
  readonly side: LocalDiffCommentSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineSnippet: string;
  readonly body: string;
  readonly createdAt?: string;
}

export interface UpdateLocalDiffCommentPatch {
  readonly side?: LocalDiffCommentSide;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly lineSnippet?: string;
  readonly body?: string;
}

export interface LocalDiffCommentGroup {
  readonly filePath: string;
  readonly comments: readonly LocalDiffComment[];
}

export interface FormatLocalDiffReviewPromptOptions {
  readonly contextLabel?: string | null;
}

export interface LocalDiffCommentsStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

const STORAGE_KEY_PREFIX = "cgear.localDiffComments.v1.";
const MAX_LOCAL_DIFF_COMMENTS = 200;
const MAX_COMMENT_BODY_CHARS = 16_384;
const MAX_SNIPPET_CHARS = 8_192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSide(value: unknown): value is LocalDiffCommentSide {
  return value === "old" || value === "new";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

export function normalizeLineRange(
  startLine: number,
  endLine: number,
): { readonly startLine: number; readonly endLine: number } {
  const safeStart = Number.isFinite(startLine) ? Math.max(1, Math.floor(startLine)) : 1;
  const safeEnd = Number.isFinite(endLine) ? Math.max(1, Math.floor(endLine)) : safeStart;
  return safeStart <= safeEnd
    ? { startLine: safeStart, endLine: safeEnd }
    : { startLine: safeEnd, endLine: safeStart };
}

export function localDiffCommentRangeLabel(
  comment: Pick<LocalDiffComment, "startLine" | "endLine">,
): string {
  const { startLine, endLine } = normalizeLineRange(comment.startLine, comment.endLine);
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

export function parseLineRangeInput(
  startRaw: string,
  endRaw: string,
): { readonly startLine: number; readonly endLine: number } | null {
  const startTrimmed = startRaw.trim();
  const endTrimmed = endRaw.trim();
  if (!/^\d+$/.test(startTrimmed)) return null;
  const start = Number.parseInt(startTrimmed, 10);
  if (!Number.isInteger(start) || start < 1) return null;
  if (endTrimmed === "") {
    return { startLine: start, endLine: start };
  }
  if (!/^\d+$/.test(endTrimmed)) return null;
  const end = Number.parseInt(endTrimmed, 10);
  if (!Number.isInteger(end) || end < 1) return null;
  return normalizeLineRange(start, end);
}

export function addLocalDiffComment(
  comments: readonly LocalDiffComment[],
  input: AddLocalDiffCommentInput,
): LocalDiffComment[] {
  const filePath = input.filePath.trim();
  const body = input.body.trim();
  if (filePath === "" || body === "" || input.id.trim() === "") {
    return [...comments];
  }
  const { startLine, endLine } = normalizeLineRange(input.startLine, input.endLine);
  const next: LocalDiffComment = {
    id: input.id,
    filePath,
    side: input.side,
    startLine,
    endLine,
    lineSnippet: input.lineSnippet.slice(0, MAX_SNIPPET_CHARS),
    body: body.slice(0, MAX_COMMENT_BODY_CHARS),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  const merged = [...comments.filter((entry) => entry.id !== next.id), next];
  return merged.length > MAX_LOCAL_DIFF_COMMENTS
    ? merged.slice(-MAX_LOCAL_DIFF_COMMENTS)
    : merged;
}

export function updateLocalDiffComment(
  comments: readonly LocalDiffComment[],
  id: string,
  patch: UpdateLocalDiffCommentPatch,
): LocalDiffComment[] {
  let changed = false;
  const next = comments.map((entry) => {
    if (entry.id !== id) return entry;
    const body = patch.body !== undefined ? patch.body.trim() : entry.body;
    if (body === "") return entry;
    const range = normalizeLineRange(
      patch.startLine ?? entry.startLine,
      patch.endLine ?? entry.endLine,
    );
    const updated: LocalDiffComment = {
      ...entry,
      side: patch.side ?? entry.side,
      startLine: range.startLine,
      endLine: range.endLine,
      lineSnippet:
        patch.lineSnippet !== undefined
          ? patch.lineSnippet.slice(0, MAX_SNIPPET_CHARS)
          : entry.lineSnippet,
      body: body.slice(0, MAX_COMMENT_BODY_CHARS),
    };
    changed = true;
    return updated;
  });
  return changed ? next : [...comments];
}

export function removeLocalDiffComment(
  comments: readonly LocalDiffComment[],
  id: string,
): LocalDiffComment[] {
  return comments.filter((entry) => entry.id !== id);
}

export function clearLocalDiffComments(): LocalDiffComment[] {
  return [];
}

export function countLocalDiffCommentsByFile(
  comments: readonly Pick<LocalDiffComment, "filePath">[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const comment of comments) {
    counts.set(comment.filePath, (counts.get(comment.filePath) ?? 0) + 1);
  }
  return counts;
}

export function groupLocalDiffCommentsByFile(
  comments: readonly LocalDiffComment[],
): LocalDiffCommentGroup[] {
  const grouped = new Map<string, LocalDiffComment[]>();
  for (const comment of comments) {
    const existing = grouped.get(comment.filePath);
    if (existing !== undefined) existing.push(comment);
    else grouped.set(comment.filePath, [comment]);
  }
  const filePaths = [...grouped.keys()].sort((left, right) => left.localeCompare(right));
  return filePaths.map((filePath) => ({
    filePath,
    comments: grouped.get(filePath)!.slice().sort((left, right) => {
      if (left.startLine !== right.startLine) return left.startLine - right.startLine;
      if (left.endLine !== right.endLine) return left.endLine - right.endLine;
      return left.createdAt.localeCompare(right.createdAt);
    }),
  }));
}

export function firstPatchLineRange(
  patch: string,
  side: LocalDiffCommentSide = "new",
): { readonly startLine: number; readonly endLine: number } {
  if (patch.trim() === "") return { startLine: 1, endLine: 1 };
  const hunks = parseUnifiedPatch(patch);
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (side === "old" && line.oldLine !== null) {
        return { startLine: line.oldLine, endLine: line.oldLine };
      }
      if (side === "new" && line.newLine !== null) {
        return { startLine: line.newLine, endLine: line.newLine };
      }
    }
    const fallback = side === "old" ? hunk.oldStart : hunk.newStart;
    if (fallback >= 1) return { startLine: fallback, endLine: fallback };
  }
  return { startLine: 1, endLine: 1 };
}

export function extractDiffLineSnippet(
  patch: string,
  side: LocalDiffCommentSide,
  startLine: number,
  endLine: number,
): string {
  if (patch.trim() === "") return "";
  const range = normalizeLineRange(startLine, endLine);
  const hunks = parseUnifiedPatch(patch);
  const matched: string[] = [];
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const lineNo = side === "old" ? line.oldLine : line.newLine;
      if (lineNo === null || lineNo < range.startLine || lineNo > range.endLine) {
        continue;
      }
      const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      matched.push(`${prefix}${line.text}`);
    }
  }
  return matched.join("\n").slice(0, MAX_SNIPPET_CHARS);
}

function markdownFence(contents: string): string {
  let longest = 0;
  for (const match of contents.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

export function formatLocalDiffReviewPrompt(
  comments: readonly LocalDiffComment[],
  options?: FormatLocalDiffReviewPromptOptions,
): string {
  if (comments.length === 0) return "";
  const groups = groupLocalDiffCommentsByFile(comments);
  const lines: string[] = ["## Review comments"];
  const contextLabel = options?.contextLabel?.trim() ?? "";
  if (contextLabel !== "") {
    lines.push("", `Context: ${contextLabel}`);
  }
  lines.push(
    "",
    `Please address the following ${comments.length} review ${comments.length === 1 ? "comment" : "comments"}:`,
  );

  for (const group of groups) {
    lines.push("", `### \`${group.filePath}\``);
    for (const comment of group.comments) {
      const range = localDiffCommentRangeLabel(comment);
      const sideLabel = comment.side === "old" ? "old side" : "new side";
      lines.push("", `**${range}** (${sideLabel}):`);
      const snippet = comment.lineSnippet.trimEnd();
      if (snippet !== "") {
        const fence = markdownFence(snippet);
        lines.push(`${fence}diff`, snippet, fence);
      }
      lines.push(comment.body.trim());
    }
  }

  return lines.join("\n");
}

export function sendReviewButtonLabel(count: number, busy: boolean): string {
  if (busy) return "Sending…";
  return count === 1
    ? "Send 1 review comment"
    : `Send ${count} review comments`;
}

export function localDiffCommentsStorageKey(
  environmentId: string,
  threadId: string,
): string {
  return `${STORAGE_KEY_PREFIX}${encodeURIComponent(environmentId)}.${encodeURIComponent(threadId)}`;
}

export function parseLocalDiffComments(raw: string | null): LocalDiffComment[] {
  if (raw === null || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const result: LocalDiffComment[] = [];
  for (const candidate of parsed) {
    if (!isRecord(candidate)) continue;
    if (
      typeof candidate.id !== "string" ||
      candidate.id.trim() === "" ||
      typeof candidate.filePath !== "string" ||
      candidate.filePath.trim() === "" ||
      !isSide(candidate.side) ||
      !isPositiveInteger(candidate.startLine) ||
      !isPositiveInteger(candidate.endLine) ||
      typeof candidate.lineSnippet !== "string" ||
      typeof candidate.body !== "string" ||
      candidate.body.trim() === "" ||
      typeof candidate.createdAt !== "string" ||
      candidate.createdAt.trim() === ""
    ) {
      continue;
    }
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const range = normalizeLineRange(candidate.startLine, candidate.endLine);
    result.push({
      id: candidate.id,
      filePath: candidate.filePath,
      side: candidate.side,
      startLine: range.startLine,
      endLine: range.endLine,
      lineSnippet: candidate.lineSnippet.slice(0, MAX_SNIPPET_CHARS),
      body: candidate.body.trim().slice(0, MAX_COMMENT_BODY_CHARS),
      createdAt: candidate.createdAt,
    });
  }
  return result.length > MAX_LOCAL_DIFF_COMMENTS
    ? result.slice(-MAX_LOCAL_DIFF_COMMENTS)
    : result;
}

export function serializeLocalDiffComments(
  comments: readonly LocalDiffComment[],
): string | null {
  if (comments.length === 0) return null;
  const bounded =
    comments.length > MAX_LOCAL_DIFF_COMMENTS
      ? comments.slice(-MAX_LOCAL_DIFF_COMMENTS)
      : comments;
  return JSON.stringify(bounded);
}

export async function loadLocalDiffComments(
  environmentId: string,
  threadId: string,
  storage: LocalDiffCommentsStorageLike = Storage,
): Promise<LocalDiffComment[]> {
  if (environmentId === "" || threadId === "") return [];
  try {
    const raw = await storage.getItem(localDiffCommentsStorageKey(environmentId, threadId));
    return parseLocalDiffComments(raw);
  } catch {
    return [];
  }
}

export async function saveLocalDiffComments(
  environmentId: string,
  threadId: string,
  comments: readonly LocalDiffComment[],
  storage: LocalDiffCommentsStorageLike = Storage,
): Promise<void> {
  if (environmentId === "" || threadId === "") return;
  const key = localDiffCommentsStorageKey(environmentId, threadId);
  const serialized = serializeLocalDiffComments(comments);
  if (serialized === null) {
    await storage.removeItem(key);
    return;
  }
  await storage.setItem(key, serialized);
}

export async function clearStoredLocalDiffComments(
  environmentId: string,
  threadId: string,
  storage: LocalDiffCommentsStorageLike = Storage,
): Promise<void> {
  if (environmentId === "" || threadId === "") return;
  await storage.removeItem(localDiffCommentsStorageKey(environmentId, threadId));
}
