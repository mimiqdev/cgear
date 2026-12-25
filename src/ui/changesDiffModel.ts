import type { TreeItem } from "nsh/base";
import type {
  GitChangeStatus,
  PullRequestDiffFile,
  PullRequestDiffFileStatus,
  ReviewDiffFileStat,
} from "../contracts";
import type { VcsEntryRow } from "./logic";
import {
  buildCombinedPullRequestPatch,
  filterDiffFiles,
  isTestChangedFile,
  parseUnifiedPatch,
  type PrDiffTreeNode,
} from "./pullRequestDiff";

export interface RawPatchSectionInput {
  readonly patch: string;
  readonly fallbackPath?: string | null;
  readonly repositoryKey?: string | null;
  readonly repositoryName?: string | null;
  readonly repositoryRelativePath?: string | null;
}

export interface ChangesDiffFileEntry {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: PullRequestDiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly patch: string;
  readonly isTest: boolean;
  readonly repositoryKey: string | null;
  readonly repositoryName: string | null;
  readonly repositoryRelativePath: string | null;
}

const TRAILING_TRUNCATED_MARKER_RE = /(?:\r?\n){1,2}\[truncated\]\s*$/;

function stripTruncatedMarker(patch: string): string {
  return patch.replace(TRAILING_TRUNCATED_MARKER_RE, "");
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function stripDiffPrefix(raw: string): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted === "/dev/null") return "";
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function parseGitDiffHeaderPaths(headerLine: string): { oldPath: string; newPath: string } | null {
  const rest = headerLine.slice("diff --git ".length).trim();
  if (!rest) return null;
  // Handle standard unquoted `a/path b/path` and quoted `"a/path" "b/path"`.
  const quotedMatch = /^"([^"]+)"\s+"([^"]+)"$/.exec(rest);
  if (quotedMatch) {
    return {
      oldPath: stripDiffPrefix(quotedMatch[1] ?? ""),
      newPath: stripDiffPrefix(quotedMatch[2] ?? ""),
    };
  }
  const splitIdx = rest.indexOf(" b/");
  if (splitIdx !== -1) {
    return {
      oldPath: stripDiffPrefix(rest.slice(0, splitIdx)),
      newPath: stripDiffPrefix(rest.slice(splitIdx + 1)),
    };
  }
  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: stripDiffPrefix(parts[0] ?? ""),
      newPath: stripDiffPrefix(parts.slice(1).join(" ")),
    };
  }
  return null;
}

export function mapGitChangeStatus(status: GitChangeStatus): PullRequestDiffFileStatus {
  switch (status) {
    case "added":
    case "untracked":
      return "added";
    case "deleted":
      return "removed";
    case "renamed":
      return "renamed";
    case "modified":
    case "conflicted":
    default:
      return "modified";
  }
}

function parseSingleGitFileBlock(
  block: string,
  section: RawPatchSectionInput,
): ChangesDiffFileEntry | null {
  const lines = block.replace(/\r\n/g, "\n").split("\n");
  let oldPath = "";
  let newPath = "";
  let status: PullRequestDiffFileStatus = "modified";
  let binary = false;
  let renameFrom = "";
  let renameTo = "";
  let sawNewFileMode = false;
  let sawDeletedFileMode = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const parsed = parseGitDiffHeaderPaths(line);
      if (parsed) {
        oldPath = parsed.oldPath;
        newPath = parsed.newPath;
      }
    } else if (line.startsWith("new file mode ")) {
      sawNewFileMode = true;
    } else if (line.startsWith("deleted file mode ")) {
      sawDeletedFileMode = true;
    } else if (line.startsWith("rename from ")) {
      renameFrom = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      renameTo = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("copy from ")) {
      renameFrom = unquoteGitPath(line.slice("copy from ".length));
      status = "copied";
    } else if (line.startsWith("copy to ")) {
      renameTo = unquoteGitPath(line.slice("copy to ".length));
      status = "copied";
    } else if (line.startsWith("--- ")) {
      const p = stripDiffPrefix(line.slice(4));
      if (p) oldPath = p;
      else if (line.trim() === "--- /dev/null") sawNewFileMode = true;
    } else if (line.startsWith("+++ ")) {
      const p = stripDiffPrefix(line.slice(4));
      if (p) newPath = p;
      else if (line.trim() === "+++ /dev/null") sawDeletedFileMode = true;
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      binary = true;
    } else if (line.startsWith("@@")) {
      break;
    }
  }

  const resolvedPath =
    renameTo ||
    newPath ||
    oldPath ||
    renameFrom ||
    section.fallbackPath?.trim() ||
    "";
  if (!resolvedPath) return null;

  if (sawNewFileMode) status = "added";
  else if (sawDeletedFileMode) status = "removed";
  else if (renameFrom && renameTo && renameFrom !== renameTo && status !== "copied") {
    status = "renamed";
  }

  const hunks = parseUnifiedPatch(block);
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
  }

  const previousPath =
    renameFrom && renameFrom !== resolvedPath
      ? renameFrom
      : oldPath && oldPath !== resolvedPath && status === "renamed"
        ? oldPath
        : undefined;

  return {
    path: resolvedPath,
    ...(previousPath !== undefined ? { previousPath } : {}),
    status,
    additions,
    deletions,
    binary: binary || hunks.length === 0,
    patch: block,
    isTest: isTestChangedFile(resolvedPath),
    repositoryKey: section.repositoryKey ?? null,
    repositoryName: section.repositoryName ?? null,
    repositoryRelativePath: section.repositoryRelativePath ?? null,
  };
}

export function splitPatchSectionsIntoFiles(
  sections: readonly RawPatchSectionInput[],
  options?: {
    readonly metadataFiles?: readonly ReviewDiffFileStat[] | null;
    readonly statusRows?: readonly VcsEntryRow[] | null;
  },
): ChangesDiffFileEntry[] {
  const entries: ChangesDiffFileEntry[] = [];
  const seenPaths = new Set<string>();

  for (const section of sections) {
    const cleaned = stripTruncatedMarker(section.patch).replace(/\r\n/g, "\n");
    if (cleaned.trim() === "") continue;

    const starts: number[] = [];
    let cursor = 0;
    while (cursor < cleaned.length) {
      const idx = cleaned.indexOf("diff --git ", cursor);
      if (idx === -1) break;
      if (idx === 0 || cleaned[idx - 1] === "\n") {
        starts.push(idx);
      }
      cursor = idx + "diff --git ".length;
    }

    if (starts.length === 0) {
      const entry = parseSingleGitFileBlock(cleaned, section);
      if (entry) {
        entries.push(entry);
        seenPaths.add(entry.path);
      }
      continue;
    }

    for (let i = 0; i < starts.length; i += 1) {
      const start = starts[i]!;
      const end = i + 1 < starts.length ? starts[i + 1]! : cleaned.length;
      const block = cleaned.slice(start, end).trimEnd();
      if (!block) continue;
      const entry = parseSingleGitFileBlock(block, section);
      if (!entry) continue;
      entries.push(entry);
      seenPaths.add(entry.path);
    }
  }

  const statusByPath = new Map<string, VcsEntryRow>();
  for (const row of options?.statusRows ?? []) {
    if (!statusByPath.has(row.path)) statusByPath.set(row.path, row);
  }

  // Ensure binary or zero-hunk files reported in diff metadata still appear in the collapsed file list.
  for (const meta of options?.metadataFiles ?? []) {
    if (seenPaths.has(meta.path)) continue;
    seenPaths.add(meta.path);
    const statusRow = statusByPath.get(meta.path);
    entries.push({
      path: meta.path,
      ...(meta.previousPath ? { previousPath: meta.previousPath } : {}),
      status: statusRow
        ? mapGitChangeStatus(statusRow.status)
        : meta.previousPath && meta.previousPath !== meta.path
          ? "renamed"
          : "modified",
      additions: meta.additions,
      deletions: meta.deletions,
      binary: meta.binary === true,
      patch: "",
      isTest: isTestChangedFile(meta.path),
      repositoryKey: null,
      repositoryName: null,
      repositoryRelativePath: null,
    });
  }

  // Fallback to Git status rows when a file has no patch yet (e.g. empty untracked file or binary).
  for (const row of options?.statusRows ?? []) {
    if (seenPaths.has(row.path)) continue;
    seenPaths.add(row.path);
    entries.push({
      path: row.path,
      ...(row.oldPath ? { previousPath: row.oldPath } : {}),
      status: mapGitChangeStatus(row.status),
      additions: 0,
      deletions: 0,
      binary: true,
      patch: "",
      isTest: isTestChangedFile(row.path),
      repositoryKey: null,
      repositoryName: null,
      repositoryRelativePath: null,
    });
  }

  return entries;
}

export function toPullRequestDiffFiles(
  entries: readonly ChangesDiffFileEntry[],
): PullRequestDiffFile[] {
  return entries.map((entry) => ({
    path: entry.path,
    ...(entry.previousPath !== undefined ? { previousPath: entry.previousPath } : {}),
    status: entry.status,
    additions: entry.additions,
    deletions: entry.deletions,
    patch: entry.binary ? undefined : entry.patch,
    patchOmitted: entry.binary || entry.patch.trim() === "",
  }));
}

export function buildChangesDiffModel(options: {
  readonly sections: readonly RawPatchSectionInput[];
  readonly metadataFiles?: readonly ReviewDiffFileStat[] | null;
  readonly statusRows?: readonly VcsEntryRow[] | null;
  readonly hideTestFiles: boolean;
  readonly filterQuery: string;
  readonly includeCombinedPatch?: boolean;
}): {
  readonly allEntries: readonly ChangesDiffFileEntry[];
  readonly visibleEntries: readonly ChangesDiffFileEntry[];
  readonly treeFiles: readonly PullRequestDiffFile[];
  readonly testFileCount: number;
  readonly hiddenTestFileCount: number;
  readonly combinedPatch: string;
  readonly reviewSections: readonly RawPatchSectionInput[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
} {
  const allEntries = splitPatchSectionsIntoFiles(options.sections, {
    metadataFiles: options.metadataFiles,
    statusRows: options.statusRows,
  });
  const testFileCount = allEntries.filter((entry) => entry.isTest).length;
  const nonTestEntries = options.hideTestFiles
    ? allEntries.filter((entry) => !entry.isTest)
    : allEntries;
  const hiddenTestFileCount = options.hideTestFiles
    ? allEntries.length - nonTestEntries.length
    : 0;

  const nonTestAsPrFiles = toPullRequestDiffFiles(nonTestEntries);
  const filteredPrFiles = filterDiffFiles(nonTestAsPrFiles, options.filterQuery);
  const allowedPaths = new Set(filteredPrFiles.map((file) => file.path));
  const visibleEntries = nonTestEntries.filter((entry) => allowedPaths.has(entry.path));
  const visiblePrFiles = toPullRequestDiffFiles(visibleEntries);

  const combinedPatch =
    options.includeCombinedPatch === false
      ? ""
      : buildCombinedPullRequestPatch(visiblePrFiles);

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const entry of visibleEntries) {
    totalAdditions += entry.additions;
    totalDeletions += entry.deletions;
  }

  // Keep reviewSections aligned 1:1 with the sanitized combinedPatch so DiffView annotation
  // coordinates match parseReviewPatchSections identically.
  const reviewSections: RawPatchSectionInput[] = visibleEntries.map((entry, index) => ({
    patch: buildCombinedPullRequestPatch([visiblePrFiles[index]!]),
    fallbackPath: entry.path,
    repositoryKey: entry.repositoryKey,
    repositoryName: entry.repositoryName,
    repositoryRelativePath: entry.repositoryRelativePath,
  }));

  return {
    allEntries,
    visibleEntries,
    treeFiles: visiblePrFiles,
    testFileCount,
    hiddenTestFileCount,
    combinedPatch,
    reviewSections,
    totalAdditions,
    totalDeletions,
  };
}

export function fileDisplayPath(path: string, previousPath?: string | null): string {
  return previousPath && previousPath !== path ? `${previousPath} → ${path}` : path;
}

export function toNshTreeItems(nodes: readonly PrDiffTreeNode[]): TreeItem[] {
  return nodes.map((node) => ({
    id: node.id,
    label: node.label,
    ...(node.children ? { children: toNshTreeItems(node.children) } : {}),
  }));
}
