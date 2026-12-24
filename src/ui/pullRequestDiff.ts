import type { PullRequestDiffFile, PullRequestDiffFileStatus } from "../contracts";
import type { Tone } from "./logic";

export type ParsedDiffLineKind = "context" | "add" | "del" | "meta";

export interface ParsedDiffLine {
  readonly kind: ParsedDiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

export interface ParsedDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: ParsedDiffLine[];
}

export interface DiffFileStatusMeta {
  readonly badge: string;
  readonly tone: Tone;
  readonly label: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)?$/;

export function parseUnifiedPatch(patch: string): ParsedDiffHunk[] {
  if (!patch) return [];
  const normalized = patch.replace(/\r\n/g, "\n");
  if (normalized.trim() === "") return [];

  const rawLines = normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldSeen = 0;
  let newSeen = 0;

  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match === null) {
        current = null;
        continue;
      }
      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      current = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      hunks.push(current);
      oldLine = oldStart;
      newLine = newStart;
      oldSeen = 0;
      newSeen = 0;
      continue;
    }

    if (current === null) {
      continue;
    }

    if (line.startsWith("+")) {
      current.lines.push({
        kind: "add",
        oldLine: null,
        newLine,
        text: line.slice(1),
      });
      newLine += 1;
      newSeen += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({
        kind: "del",
        oldLine,
        newLine: null,
        text: line.slice(1),
      });
      oldLine += 1;
      oldSeen += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine,
        newLine,
        text: line.slice(1),
      });
      oldLine += 1;
      newLine += 1;
      oldSeen += 1;
      newSeen += 1;
    } else if (line.startsWith("\\")) {
      current.lines.push({
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
    } else if (line === "") {
      if (oldSeen < current.oldCount && newSeen < current.newCount) {
        current.lines.push({
          kind: "context",
          oldLine,
          newLine,
          text: "",
        });
        oldLine += 1;
        newLine += 1;
        oldSeen += 1;
        newSeen += 1;
      }
    } else {
      current.lines.push({
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
    }
  }

  return hunks;
}

export function filterDiffFiles(
  files: readonly PullRequestDiffFile[],
  query: string,
): PullRequestDiffFile[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return files.slice();
  return files.filter((file) => {
    if (file.path.toLowerCase().includes(needle)) return true;
    if (file.previousPath && file.previousPath.toLowerCase().includes(needle)) return true;
    return false;
  });
}

export function formatDiffFileStatus(status: PullRequestDiffFileStatus): DiffFileStatusMeta {
  switch (status) {
    case "added":
      return { badge: "A", tone: "success", label: "Added" };
    case "modified":
      return { badge: "M", tone: "info", label: "Modified" };
    case "removed":
      return { badge: "D", tone: "danger", label: "Deleted" };
    case "renamed":
      return { badge: "R", tone: "warning", label: "Renamed" };
    case "copied":
      return { badge: "C", tone: "accent", label: "Copied" };
    case "changed":
      return { badge: "M", tone: "neutral", label: "Changed" };
  }
}

function formatSanitizedPatchHunks(rawPatch: string): string {
  const hunks = parseUnifiedPatch(rawPatch);
  if (hunks.length === 0) return "";
  const out: string[] = [];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const bodyLines: string[] = [];
    for (const line of hunk.lines) {
      if (line.kind === "context") {
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${line.text}`);
      } else if (line.kind === "del") {
        oldCount += 1;
        bodyLines.push(`-${line.text}`);
      } else if (line.kind === "add") {
        newCount += 1;
        bodyLines.push(`+${line.text}`);
      } else if (line.text.startsWith("\\")) {
        bodyLines.push(line.text);
      }
    }
    if (bodyLines.length === 0) continue;
    const suffixMatch = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(.*)$/.exec(hunk.header);
    const suffix = suffixMatch?.[1] ?? "";
    out.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${suffix}`);
    out.push(...bodyLines);
  }
  return out.join("\n");
}

function formatSinglePullRequestFilePatch(file: PullRequestDiffFile): string {
  const oldPath = file.previousPath ?? file.path;
  const newPath = file.path;
  const headerLines = [`diff --git a/${oldPath} b/${newPath}`];

  if (file.status === "added") {
    headerLines.push("new file mode 100644");
  } else if (file.status === "removed") {
    headerLines.push("deleted file mode 100644");
  } else if (file.status === "renamed" && file.previousPath) {
    headerLines.push(`rename from ${file.previousPath}`);
    headerLines.push(`rename to ${file.path}`);
  } else if (file.status === "copied" && file.previousPath) {
    headerLines.push(`copy from ${file.previousPath}`);
    headerLines.push(`copy to ${file.path}`);
  }

  const sanitizedHunks =
    file.patchOmitted !== true && typeof file.patch === "string"
      ? formatSanitizedPatchHunks(file.patch)
      : "";

  if (sanitizedHunks === "") {
    const oldMarker = file.status === "added" ? "/dev/null" : `a/${oldPath}`;
    const newMarker = file.status === "removed" ? "/dev/null" : `b/${newPath}`;
    headerLines.push(`Binary files ${oldMarker} and ${newMarker} differ`);
    return headerLines.join("\n");
  }

  const oldHeader = file.status === "added" ? "/dev/null" : `a/${oldPath}`;
  const newHeader = file.status === "removed" ? "/dev/null" : `b/${newPath}`;
  headerLines.push(`--- ${oldHeader}`);
  headerLines.push(`+++ ${newHeader}`);
  headerLines.push(sanitizedHunks);
  return headerLines.join("\n");
}

export function buildCombinedPullRequestPatch(files: readonly PullRequestDiffFile[]): string {
  if (files.length === 0) return "";
  return `${files.map(formatSinglePullRequestFilePatch).join("\n")}\n`;
}
