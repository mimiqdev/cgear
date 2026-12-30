import { readFileSession, writeFileSession } from "../runtime/storage";

export interface FileSelectionRange {
  readonly start: number;
  readonly end: number;
}

export interface FileLineReference {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface StoredFileDraft {
  readonly content: string;
  readonly baseSha256: string;
}

export interface StoredQuoteDraft {
  readonly open: boolean;
  readonly startLine: string;
  readonly endLine: string;
  readonly note: string;
}

export interface StoredFileView {
  readonly path: string;
  readonly draft?: StoredFileDraft;
  readonly selection?: FileSelectionRange;
  readonly quote?: StoredQuoteDraft;
  readonly updatedAt: number;
}

export interface FilesContextState {
  readonly version: 1;
  readonly lastPath: string | null;
  readonly files: Record<string, StoredFileView>;
}

export const MAX_STORED_FILE_VIEWS = 25;
export const MAX_FILE_DRAFT_CHARS = 1_048_576;
export const MAX_TOTAL_DRAFT_CHARS = 1_500_000;
export const MAX_STORED_DRAFT_REFERENCES = 50;

function emptyContext(): FilesContextState {
  return { version: 1, lastPath: null, files: {} };
}

export function emptyFilesContextState(): FilesContextState {
  return emptyContext();
}

export function filesContextStorageKey(
  environmentId: string,
  threadId: string,
  projectId?: string | null,
): string {
  const parts =
    projectId !== undefined && projectId !== null && projectId !== ""
      ? [environmentId, threadId, projectId]
      : [environmentId, threadId];
  return `cgear.files.session.${JSON.stringify(parts)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSelection(start: number, end: number): FileSelectionRange {
  const a = Math.max(0, Math.trunc(start));
  const b = Math.max(0, Math.trunc(end));
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

export function clampFileSelection(
  selection: FileSelectionRange | null,
  textLength: number,
): FileSelectionRange | null {
  if (selection === null || selection.end < selection.start) return null;
  if (!Number.isFinite(selection.start) || !Number.isFinite(selection.end)) {
    return null;
  }
  const max = Math.max(0, Math.trunc(textLength));
  const start = Math.max(0, Math.min(max, Math.trunc(selection.start)));
  const end = Math.max(start, Math.min(max, Math.trunc(selection.end)));
  return { start, end };
}

function parseStoredSelection(raw: unknown): FileSelectionRange | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.start !== "number" ||
    typeof raw.end !== "number" ||
    !Number.isFinite(raw.start) ||
    !Number.isFinite(raw.end) ||
    raw.start < 0 ||
    raw.end < 0
  ) {
    return undefined;
  }
  return normalizeSelection(raw.start, raw.end);
}

function parseStoredQuote(raw: unknown): StoredQuoteDraft | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.open !== "boolean" ||
    typeof raw.startLine !== "string" ||
    typeof raw.endLine !== "string" ||
    typeof raw.note !== "string"
  ) {
    return undefined;
  }
  if (raw.startLine.length > 32 || raw.endLine.length > 32 || raw.note.length > 16_384) {
    return undefined;
  }
  return {
    open: raw.open,
    startLine: raw.startLine,
    endLine: raw.endLine,
    note: raw.note,
  };
}

function prioritizeLastPath(
  lastPath: string | null,
  files: Record<string, StoredFileView>,
): StoredFileView[] {
  const entries = Object.values(files).sort((left, right) => {
    if (left.path === lastPath && right.path !== lastPath) return -1;
    if (right.path === lastPath && left.path !== lastPath) return 1;
    return right.updatedAt - left.updatedAt;
  });
  return entries;
}

export function pruneFilesContextState(
  state: FilesContextState,
): FilesContextState {
  const kept: Record<string, StoredFileView> = Object.create(null);
  let draftChars = 0;
  const ordered = prioritizeLastPath(state.lastPath, state.files);
  for (const entry of ordered) {
    if (Object.keys(kept).length >= MAX_STORED_FILE_VIEWS) break;
    if (entry.draft === undefined) {
      kept[entry.path] = entry;
      continue;
    }
    const withinFile = entry.draft.content.length <= MAX_FILE_DRAFT_CHARS;
    const withinTotal = draftChars + entry.draft.content.length <= MAX_TOTAL_DRAFT_CHARS;
    if (withinFile && withinTotal) {
      draftChars += entry.draft.content.length;
      kept[entry.path] = entry;
    } else {
      const { draft: _dropped, ...withoutDraft } = entry;
      kept[entry.path] = withoutDraft;
    }
  }
  return {
    version: 1,
    lastPath: state.lastPath,
    files: kept,
  };
}

export function parseFilesContextState(raw: string | null): FilesContextState {
  if (raw === null || raw === "") return emptyContext();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) return emptyContext();
    const lastPath =
      typeof parsed.lastPath === "string" && parsed.lastPath !== ""
        ? parsed.lastPath
        : null;
    const files: Record<string, StoredFileView> = Object.create(null);
    if (isRecord(parsed.files)) {
      for (const [path, candidate] of Object.entries(parsed.files)) {
        if (path === "" || !isRecord(candidate)) continue;
        const updatedAt =
          typeof candidate.updatedAt === "number" &&
          Number.isFinite(candidate.updatedAt)
            ? candidate.updatedAt
            : 0;
        let draft: StoredFileDraft | undefined;
        if (
          isRecord(candidate.draft) &&
          typeof candidate.draft.content === "string" &&
          typeof candidate.draft.baseSha256 === "string" &&
          candidate.draft.baseSha256 !== "" &&
          candidate.draft.content.length <= MAX_FILE_DRAFT_CHARS
        ) {
          draft = {
            content: candidate.draft.content,
            baseSha256: candidate.draft.baseSha256,
          };
        }
        const selection = parseStoredSelection(candidate.selection);
        const quote = parseStoredQuote(candidate.quote);
        files[path] = {
          path,
          ...(draft !== undefined ? { draft } : {}),
          ...(selection !== undefined ? { selection } : {}),
          ...(quote !== undefined ? { quote } : {}),
          updatedAt,
        };
      }
    }
    return pruneFilesContextState({ version: 1, lastPath, files });
  } catch {
    return emptyContext();
  }
}

export function serializeFilesContextState(
  state: FilesContextState,
): string | null {
  const pruned = pruneFilesContextState(state);
  if (pruned.lastPath === null && Object.keys(pruned.files).length === 0) {
    return null;
  }
  return JSON.stringify(pruned);
}

export async function loadFilesContextState(
  environmentId: string,
  threadId: string,
  projectId?: string | null,
): Promise<FilesContextState> {
  try {
    const raw = await readFileSession(
      filesContextStorageKey(environmentId, threadId, projectId),
    );
    return parseFilesContextState(raw);
  } catch {
    return emptyContext();
  }
}

export async function saveFilesContextState(
  environmentId: string,
  threadId: string,
  state: FilesContextState,
  projectId?: string | null,
): Promise<void> {
  const key = filesContextStorageKey(environmentId, threadId, projectId);
  const serialized = serializeFilesContextState(state);
  try {
    await writeFileSession(key, serialized);
  } catch {
    // Storage may be full or unavailable; the in-memory state stays intact.
  }
}

export function upsertStoredFileView(
  state: FilesContextState,
  view: StoredFileView,
): FilesContextState {
  return pruneFilesContextState({
    version: 1,
    lastPath: view.path,
    files: { ...state.files, [view.path]: view },
  });
}

export interface ResolvedLineRangeSelection {
  readonly selection: FileSelectionRange;
  readonly startLine: number;
  readonly endLine: number;
}

export type ReferenceLineRangeResolution =
  | ({ readonly status: "ok"; readonly totalLines: number } & ResolvedLineRangeSelection)
  | {
      readonly status: "outOfRange";
      readonly requestedStartLine: number;
      readonly requestedEndLine: number;
      readonly totalLines: number;
    };

function countTextLinesForRange(text: string): number {
  let totalLines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) totalLines += 1;
  }
  return totalLines;
}

export function resolveLineRangeSelection(
  text: string,
  startLine: number,
  endLine: number,
): ResolvedLineRangeSelection | null {
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return null;
  const totalLines = countTextLinesForRange(text);
  let start = Math.min(totalLines, Math.max(1, Math.trunc(startLine)));
  let end = Math.min(totalLines, Math.max(1, Math.trunc(endLine)));
  if (start > end) {
    const swap = start;
    start = end;
    end = swap;
  }
  const lineStart = (targetLine: number): number => {
    if (targetLine <= 1) return 0;
    let current = 1;
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) === 10) {
        current += 1;
        if (current === targetLine) return index + 1;
      }
    }
    return text.length;
  };
  const startOffset = lineStart(start);
  const endStart = lineStart(end);
  const nextNewline = text.indexOf("\n", endStart);
  let endOffset = nextNewline === -1 ? text.length : nextNewline;
  if (endOffset > endStart && text.charCodeAt(endOffset - 1) === 13) {
    endOffset -= 1;
  }
  return {
    selection: { start: startOffset, end: endOffset },
    startLine: start,
    endLine: end,
  };
}

export function resolveReferenceLineRange(
  text: string,
  startLine: number,
  endLine: number,
): ReferenceLineRangeResolution | null {
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return null;
  let start = Math.max(1, Math.trunc(startLine));
  let end = Math.max(1, Math.trunc(endLine));
  if (start > end) {
    const swap = start;
    start = end;
    end = swap;
  }
  const totalLines = countTextLinesForRange(text);
  if (start > totalLines) {
    return {
      status: "outOfRange",
      requestedStartLine: start,
      requestedEndLine: end,
      totalLines,
    };
  }
  const resolved = resolveLineRangeSelection(text, start, end);
  if (resolved === null) return null;
  return { status: "ok", ...resolved, totalLines };
}

export function selectionLineRange(
  text: string,
  selection: FileSelectionRange,
): { startLine: number; endLine: number } | null {
  if (!Number.isFinite(selection.start) || !Number.isFinite(selection.end)) {
    return null;
  }
  const length = text.length;
  const start = Math.max(0, Math.min(length, Math.trunc(selection.start)));
  const end = Math.max(start, Math.min(length, Math.trunc(selection.end)));
  const lineAt = (offset: number): number => {
    let line = 1;
    for (let index = 0; index < offset; index += 1) {
      if (text.charCodeAt(index) === 10) line += 1;
    }
    return line;
  };
  const startLine = lineAt(start);
  let endLine = end > start && text.charCodeAt(end - 1) === 10
    ? lineAt(end - 1)
    : lineAt(end);
  if (endLine < startLine) endLine = startLine;
  return { startLine, endLine };
}

function normalizeReferencePath(path: string): string {
  let normalized = path.trim();
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

export function parseFileLineReference(raw: string): FileLineReference | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const candidate = trimmed.replace(/^file:\/\//i, "");
  const patterns = [
    /^(.*)#L(\d+)(?:-L?(\d+))?$/i,
    /^(.*):L(\d+)(?:-L?(\d+))?$/i,
    /^(.*):(\d+)(?:-(\d+))?$/,
  ] as const;
  for (const pattern of patterns) {
    const match = pattern.exec(candidate);
    if (match === null) continue;
    const path = normalizeReferencePath(match[1] ?? "");
    if (path === "") continue;
    const startLine = Number.parseInt(match[2] ?? "", 10);
    const rawEnd = match[3] === undefined ? startLine : Number.parseInt(match[3], 10);
    if (
      !Number.isFinite(startLine) ||
      !Number.isFinite(rawEnd) ||
      startLine < 1 ||
      rawEnd < 1
    ) {
      return null;
    }
    const endLine = Math.max(startLine, rawEnd);
    return { path, startLine: Math.min(startLine, rawEnd), endLine };
  }
  return null;
}

export function extractFileLineReferences(
  draft: string,
): FileLineReference[] {
  const references: FileLineReference[] = [];
  const seen = new Set<string>();
  const pattern = /^[ \t]*>[ \t]*`([^`\r\n]+)`/gm;
  let match: RegExpExecArray | null = null;
  while ((match = pattern.exec(draft)) !== null) {
    const parsed = parseFileLineReference(match[1] ?? "");
    if (parsed === null) continue;
    const key = `${parsed.path}\u0000${parsed.startLine}\u0000${parsed.endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(parsed);
    if (references.length >= MAX_STORED_DRAFT_REFERENCES) break;
  }
  return references;
}

// Only offer a shortcut for a complete file quote. Never open a path while
// parsing a draft or a message, including a quote pasted from another thread.
export function fileQuoteTargets(text: string): string[] {
  if (!text.includes("> `") || !text.includes("```")) return [];
  const targets = new Set<string>();
  let fence = "";
  let pending = "";
  let candidate = "";
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const close = line.trim();
      if (close.length >= fence.length && close[0] === fence[0] && /^(`+|~+)$/.test(close)) {
        if (candidate && line === fence) targets.add(candidate);
        if (targets.size >= MAX_STORED_DRAFT_REFERENCES) break;
        candidate = fence = "";
      }
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (opener) {
      fence = opener;
      candidate = line === opener && opener[0] === "`" ? pending : "";
      pending = "";
      continue;
    }
    pending = "";
    const match = /^> `([^`\x00-\x1f]{1,4096}):L([1-9]\d{0,8})(?:-L([1-9]\d{0,8}))?`$/.exec(line);
    if (!match) continue;
    const path = match[1]!;
    if (path !== path.trim() || path.includes("\\") || path.includes(":") ||
        path.split("/").some(part => !part || part === "." || part === "..")) continue;
    if (match[3] && Number(match[3]) < Number(match[2])) continue;
    pending = line.slice(3, -1);
  }
  return [...targets];
}
