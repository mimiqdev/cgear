import type { TurnItem } from "../contracts";

export interface FileReadExcerpt {
  path: string;
  startLine: number | null;
  lines: string[];
  note?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Avoid turning arbitrary tool JSON, mixed image blocks or command output into source.
export function fileReadExcerpt(item: Pick<Extract<TurnItem, { type: "tool_call" }>,
  "toolName" | "status" | "input" | "output">): FileReadExcerpt | null {
  if (item.status !== "completed" || !/^(read|read_?file|view_file|get_file)$/i.test(item.toolName)) return null;
  const input = record(item.input);
  const output = record(item.output);
  const file = output?.type === "text" ? record(output.file) : undefined;
  const paths = [file?.filePath, input?.path, input?.filePath, input?.file_path, input?.AbsolutePath,
    input?.absolute_path, input?.Path].filter((p): p is string => typeof p === "string" && !!p.trim());
  if (new Set(paths).size !== 1 || input?.paths || input?.files) return null;
  const path = paths[0]!;
  let raw = file?.content ?? output?.content ?? item.output;
  if (Array.isArray(raw)) {
    if (raw.length !== 1 || record(raw[0])?.type !== "text") return null;
    raw = record(raw[0])?.text;
  }
  if (typeof raw !== "string" || raw.length > 1024 * 1024 || raw.includes("\0")) return null;

  let start = positive(file?.startLine) ?? positive(input?.offset) ?? positive(input?.line)
    ?? positive(input?.startLine) ?? positive(input?.start_line) ?? 1;
  let expected = file?.numLines;
  let body = raw;
  const header = /^Read file (.+), lines (\d+)-(\d+)\r?\n/.exec(body);
  if (header) {
    if (header[1] !== path) return null;
    start = Number(header[2]);
    expected = Number(header[3]) - start + 1;
    body = body.slice(header[0].length);
  }
  const continuation = file ? null : /\r?\n\r?\n(\[(?:Showing lines (\d+)-\d+ of \d+(?: \([^)\r\n]*\))?\.|\d+ more lines in file\.) Use offset=\d+ to continue\.\])\r?\n?$/.exec(body);
  if (continuation?.[2]) start = Number(continuation[2]);
  const lines = body.slice(0, continuation?.index).split(/\r?\n/, 2002);
  if (lines.at(-1) === "" && lines.length !== expected) lines.pop();
  if (!positive(start) || !Number.isSafeInteger(start + lines.length - 1) ||
      lines.length > 2000 || (expected !== undefined && expected !== lines.length)) return null;
  const prefix = header ? /^ *(\d+): ?(.*)$/ :
    item.toolName === "Read" && input?.file_path ? /^ *(\d+) *\t(.*)$/ : null;
  if (prefix) {
    const numbered = lines.map(line => prefix.exec(line));
    if (numbered.every((match, i) => match && Number(match[1]) === start + i)) {
      numbered.forEach((match, i) => { lines[i] = match![2]!; });
    } else if (header) return null;
  }
  const total = positive(file?.totalLines ?? output?.totalLines);
  const note = continuation?.[1] ?? (output?.truncated === true ? "Output truncated" : undefined);
  const partial = start > 1 || !!note || (total !== undefined ? lines.length < total :
    [input?.limit, input?.line_count, input?.endLine, input?.end_line].some(v => positive(v)));
  return { path, lines, startLine: lines.length && partial ? start : null, note };
}

export function excerptPath(path: string, root: string | null): string {
  const prefix = root ? root.replace(/\/+$/, "") + "/" : null;
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
