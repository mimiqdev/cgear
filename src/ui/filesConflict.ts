export type FileConflictDiffRowKind =
  | "same"
  | "changed"
  | "draft-only"
  | "disk-only"
  | "gap";

export interface FileConflictDiffRow {
  readonly kind: FileConflictDiffRowKind;
  readonly draftLine: number | null;
  readonly diskLine: number | null;
  readonly draftText: string | null;
  readonly diskText: string | null;
  readonly skippedRows?: number;
}

export interface FileConflictDiff {
  readonly rows: readonly FileConflictDiffRow[];
  readonly draftLineCount: number;
  readonly diskLineCount: number;
  readonly changedRows: number;
  readonly draftOnlyLines: number;
  readonly diskOnlyLines: number;
  readonly replacedRows: number;
  readonly truncated: boolean;
  readonly approximate: boolean;
  readonly tooLarge: boolean;
}

export interface FileConflictDiffOptions {
  readonly maxRows?: number;
  readonly contextLines?: number;
  readonly maxCells?: number;
  readonly maxLines?: number;
}

const DEFAULT_MAX_ROWS = 200;
const DEFAULT_CONTEXT_LINES = 2;
const DEFAULT_MAX_CELLS = 1_500_000;
const DEFAULT_MAX_LINES = 10_000;

type DiffOp =
  | {
      readonly kind: "same";
      readonly draftLine: number;
      readonly diskLine: number;
      readonly text: string;
    }
  | {
      readonly kind: "delete";
      readonly draftLine: number;
      readonly text: string;
    }
  | {
      readonly kind: "insert";
      readonly diskLine: number;
      readonly text: string;
    };

function emptyDiff(
  draftLineCount: number,
  diskLineCount: number,
): FileConflictDiff {
  return {
    rows: [],
    draftLineCount,
    diskLineCount,
    changedRows: 0,
    draftOnlyLines: 0,
    diskOnlyLines: 0,
    replacedRows: 0,
    truncated: false,
    approximate: false,
    tooLarge: false,
  };
}

function buildMiddleOps(
  draftLines: readonly string[],
  diskLines: readonly string[],
  draftOffset: number,
  diskOffset: number,
  maxCells: number,
): { readonly ops: DiffOp[]; readonly approximate: boolean } {
  const n = draftLines.length;
  const m = diskLines.length;
  if (n === 0 || m === 0) {
    const ops: DiffOp[] = [];
    for (let i = 0; i < n; i += 1) {
      ops.push({
        kind: "delete",
        draftLine: draftOffset + i + 1,
        text: draftLines[i] ?? "",
      });
    }
    for (let j = 0; j < m; j += 1) {
      ops.push({
        kind: "insert",
        diskLine: diskOffset + j + 1,
        text: diskLines[j] ?? "",
      });
    }
    return { ops, approximate: false };
  }
  if (n * m > maxCells) {
    const ops: DiffOp[] = [];
    for (let i = 0; i < n; i += 1) {
      ops.push({
        kind: "delete",
        draftLine: draftOffset + i + 1,
        text: draftLines[i] ?? "",
      });
    }
    for (let j = 0; j < m; j += 1) {
      ops.push({
        kind: "insert",
        diskLine: diskOffset + j + 1,
        text: diskLines[j] ?? "",
      });
    }
    return { ops, approximate: true };
  }

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const next = row + width;
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[row + j] =
        draftLines[i] === diskLines[j]
          ? dp[next + j + 1]! + 1
          : Math.max(dp[next + j]!, dp[row + j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (draftLines[i] === diskLines[j]) {
      ops.push({
        kind: "same",
        draftLine: draftOffset + i + 1,
        diskLine: diskOffset + j + 1,
        text: draftLines[i] ?? "",
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({
        kind: "delete",
        draftLine: draftOffset + i + 1,
        text: draftLines[i] ?? "",
      });
      i += 1;
    } else {
      ops.push({
        kind: "insert",
        diskLine: diskOffset + j + 1,
        text: diskLines[j] ?? "",
      });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({
      kind: "delete",
      draftLine: draftOffset + i + 1,
      text: draftLines[i] ?? "",
    });
    i += 1;
  }
  while (j < m) {
    ops.push({
      kind: "insert",
      diskLine: diskOffset + j + 1,
      text: diskLines[j] ?? "",
    });
    j += 1;
  }
  return { ops, approximate: false };
}

function appendAligned(
  aligned: FileConflictDiffRow[],
  ops: readonly DiffOp[],
): void {
  let deleted: Extract<DiffOp, { readonly kind: "delete" }>[] = [];
  let inserted: Extract<DiffOp, { readonly kind: "insert" }>[] = [];
  const flush = () => {
    const pairs = Math.min(deleted.length, inserted.length);
    for (let index = 0; index < pairs; index += 1) {
      const draft = deleted[index]!;
      const disk = inserted[index]!;
      aligned.push({
        kind: "changed",
        draftLine: draft.draftLine,
        diskLine: disk.diskLine,
        draftText: draft.text,
        diskText: disk.text,
      });
    }
    for (let index = pairs; index < deleted.length; index += 1) {
      const draft = deleted[index]!;
      aligned.push({
        kind: "draft-only",
        draftLine: draft.draftLine,
        diskLine: null,
        draftText: draft.text,
        diskText: null,
      });
    }
    for (let index = pairs; index < inserted.length; index += 1) {
      const disk = inserted[index]!;
      aligned.push({
        kind: "disk-only",
        draftLine: null,
        diskLine: disk.diskLine,
        draftText: null,
        diskText: disk.text,
      });
    }
    deleted = [];
    inserted = [];
  };

  for (const op of ops) {
    if (op.kind === "same") {
      flush();
      aligned.push({
        kind: "same",
        draftLine: op.draftLine,
        diskLine: op.diskLine,
        draftText: op.text,
        diskText: op.text,
      });
    } else if (op.kind === "delete") {
      deleted.push(op);
    } else {
      inserted.push(op);
    }
  }
  flush();
}

export function computeFileConflictDiff(
  draft: string,
  disk: string,
  options: FileConflictDiffOptions = {},
): FileConflictDiff {
  const maxRows = Math.max(1, Math.trunc(options.maxRows ?? DEFAULT_MAX_ROWS));
  const contextLines = Math.max(
    0,
    Math.trunc(options.contextLines ?? DEFAULT_CONTEXT_LINES),
  );
  const maxCells = Math.max(
    1,
    Math.trunc(options.maxCells ?? DEFAULT_MAX_CELLS),
  );
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? DEFAULT_MAX_LINES));

  if (draft === disk) {
    const lineCount = draft.split("\n").length;
    return emptyDiff(lineCount, lineCount);
  }

  const draftLines = draft.split("\n");
  const diskLines = disk.split("\n");
  if (draftLines.length > maxLines || diskLines.length > maxLines) {
    return {
      rows: [],
      draftLineCount: draftLines.length,
      diskLineCount: diskLines.length,
      changedRows: 0,
      draftOnlyLines: 0,
      diskOnlyLines: 0,
      replacedRows: 0,
      truncated: true,
      approximate: true,
      tooLarge: true,
    };
  }

  let prefix = 0;
  const shortest = Math.min(draftLines.length, diskLines.length);
  while (prefix < shortest && draftLines[prefix] === diskLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < draftLines.length - prefix &&
    suffix < diskLines.length - prefix &&
    draftLines[draftLines.length - 1 - suffix] ===
      diskLines[diskLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aligned: FileConflictDiffRow[] = [];
  for (let index = 0; index < prefix; index += 1) {
    const text = draftLines[index] ?? "";
    aligned.push({
      kind: "same",
      draftLine: index + 1,
      diskLine: index + 1,
      draftText: text,
      diskText: text,
    });
  }

  const middleDraft = draftLines.slice(prefix, draftLines.length - suffix);
  const middleDisk = diskLines.slice(prefix, diskLines.length - suffix);
  const { ops, approximate } = buildMiddleOps(
    middleDraft,
    middleDisk,
    prefix,
    prefix,
    maxCells,
  );
  appendAligned(aligned, ops);

  for (let index = 0; index < suffix; index += 1) {
    const draftIndex = draftLines.length - suffix + index;
    const diskIndex = diskLines.length - suffix + index;
    const text = draftLines[draftIndex] ?? "";
    aligned.push({
      kind: "same",
      draftLine: draftIndex + 1,
      diskLine: diskIndex + 1,
      draftText: text,
      diskText: text,
    });
  }

  let changedRows = 0;
  let draftOnlyLines = 0;
  let diskOnlyLines = 0;
  let replacedRows = 0;
  const changedIndexes: number[] = [];
  for (let index = 0; index < aligned.length; index += 1) {
    const row = aligned[index]!;
    if (row.kind === "same") continue;
    changedIndexes.push(index);
    changedRows += 1;
    if (row.kind === "draft-only") draftOnlyLines += 1;
    else if (row.kind === "disk-only") diskOnlyLines += 1;
    else if (row.kind === "changed") replacedRows += 1;
  }

  if (changedRows === 0) {
    return emptyDiff(draftLines.length, diskLines.length);
  }

  const selected = new Uint8Array(aligned.length);
  for (const index of changedIndexes) {
    const start = Math.max(0, index - contextLines);
    const end = Math.min(aligned.length - 1, index + contextLines);
    for (let cursor = start; cursor <= end; cursor += 1) {
      selected[cursor] = 1;
    }
  }

  const rows: FileConflictDiffRow[] = [];
  let skipped = 0;
  let truncated = false;
  const push = (row: FileConflictDiffRow): boolean => {
    if (rows.length >= maxRows) {
      truncated = true;
      return false;
    }
    rows.push(row);
    return true;
  };

  for (let index = 0; index < aligned.length; index += 1) {
    if (selected[index] === 1) {
      if (skipped > 0) {
        if (
          !push({
            kind: "gap",
            draftLine: null,
            diskLine: null,
            draftText: null,
            diskText: null,
            skippedRows: skipped,
          })
        ) {
          break;
        }
        skipped = 0;
      }
      if (!push(aligned[index]!)) break;
    } else if (rows.length > 0) {
      skipped += 1;
    }
  }

  return {
    rows,
    draftLineCount: draftLines.length,
    diskLineCount: diskLines.length,
    changedRows,
    draftOnlyLines,
    diskOnlyLines,
    replacedRows,
    truncated,
    approximate,
    tooLarge: false,
  };
}

export function formatFileConflictDiffSummary(diff: FileConflictDiff): string {
  if (diff.tooLarge) return "File too large to compare line by line.";
  if (diff.changedRows === 0) return "No differences.";
  const parts = [
    `${diff.changedRows} differing ${diff.changedRows === 1 ? "row" : "rows"}`,
  ];
  if (
    diff.replacedRows > 0 &&
    (diff.draftOnlyLines > 0 || diff.diskOnlyLines > 0)
  ) {
    parts.push(`${diff.replacedRows} changed`);
  }
  if (diff.draftOnlyLines > 0) {
    parts.push(`${diff.draftOnlyLines} only in draft`);
  }
  if (diff.diskOnlyLines > 0) {
    parts.push(`${diff.diskOnlyLines} only on disk`);
  }
  if (diff.approximate) parts.push("simplified");
  if (diff.truncated && !diff.tooLarge) parts.push("preview limited");
  return parts.join(" · ");
}
