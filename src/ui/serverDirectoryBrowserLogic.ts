import type { FsBrowseEntry, FsBrowseResult } from "../contracts";

export interface ParsedBrowseInput {
  /** Directory path to request from `/api/fs/browse` (`undefined` = server default/Home). */
  readonly directoryToLoad: string | undefined;
  /** Partial leaf name used to filter the loaded directory's entries. */
  readonly filterQuery: string;
}

export type BrowseRow =
  | {
      readonly kind: "up";
      readonly key: "browse:up";
      readonly label: "..";
      readonly path: string;
    }
  | {
      readonly kind: "dir";
      readonly key: string;
      readonly entry: FsBrowseEntry;
    };

function isWindowsDriveRoot(path: string): boolean {
  return /^[A-Za-z]:[\\/]+$/.test(path);
}

function isBareWindowsDrive(path: string): boolean {
  return /^[A-Za-z]:$/.test(path);
}

function preferredSeparator(path: string): "/" | "\\" {
  return path.includes("\\") ? "\\" : "/";
}

function normalizeDirectoryTarget(dir: string): string {
  if (/^[\\/]+$/.test(dir)) {
    return dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  }
  const driveRoot = /^([A-Za-z]:)[\\/]+$/.exec(dir);
  if (driveRoot !== null) {
    return `${driveRoot[1]}${preferredSeparator(dir)}`;
  }
  if (dir === "~") return "~";
  return dir.replace(/[\\/]+$/, "");
}

/**
 * Ensures a directory path ends with a single path separator so typing or
 * confirming into the live browser lists the directory's contents directly.
 */
export function ensureTrailingSeparator(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "") return "";
  if (trimmed === "~") return "~/";
  if (isBareWindowsDrive(trimmed)) return `${trimmed}\\`;
  if (/^[\\/]+$/.test(trimmed)) return "/";
  const driveRoot = /^([A-Za-z]:)[\\/]+$/.exec(trimmed);
  if (driveRoot !== null) return `${driveRoot[1]}${preferredSeparator(trimmed)}`;
  const sep = preferredSeparator(trimmed);
  return `${trimmed.replace(/[\\/]+$/, "")}${sep}`;
}

/**
 * Parses a live directory-browser input string into the directory to fetch
 * and the in-directory filter query.
 */
export function parseBrowseInput(rawPath: string): ParsedBrowseInput {
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    return { directoryToLoad: undefined, filterQuery: "" };
  }
  if (trimmed === "~") {
    return { directoryToLoad: "~", filterQuery: "" };
  }
  if (trimmed === "~/" || trimmed === "~\\") {
    return { directoryToLoad: "~", filterQuery: "" };
  }
  if (isBareWindowsDrive(trimmed)) {
    return { directoryToLoad: `${trimmed}\\`, filterQuery: "" };
  }
  if (/^[\\/]+$/.test(trimmed)) {
    return { directoryToLoad: "/", filterQuery: "" };
  }
  if (isWindowsDriveRoot(trimmed)) {
    return { directoryToLoad: normalizeDirectoryTarget(trimmed), filterQuery: "" };
  }

  if (/[\\/]$/.test(trimmed)) {
    return {
      directoryToLoad: normalizeDirectoryTarget(trimmed),
      filterQuery: "",
    };
  }

  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash < 0) {
    // Plain text with no separator filters the currently loaded default/home directory.
    return { directoryToLoad: undefined, filterQuery: trimmed };
  }

  const filterQuery = trimmed.slice(lastSlash + 1);
  const rawDir = trimmed.slice(0, lastSlash + 1);
  if (rawDir === "~/" || rawDir === "~\\") {
    return { directoryToLoad: "~", filterQuery };
  }
  return {
    directoryToLoad: normalizeDirectoryTarget(rawDir),
    filterQuery,
  };
}

/**
 * Filters directory entries using case-insensitive NFC-normalized prefix-first
 * then substring matching, preserving input order within each tier.
 */
export function filterBrowseEntries(
  entries: readonly FsBrowseEntry[],
  filterQuery: string,
): FsBrowseEntry[] {
  const dirs = entries.filter((entry) => entry.isDir);
  const query = filterQuery.trim().normalize("NFC").toLowerCase();
  if (query === "") return dirs;

  const prefixMatches: FsBrowseEntry[] = [];
  const substringMatches: FsBrowseEntry[] = [];
  for (const entry of dirs) {
    const name = entry.name.normalize("NFC").toLowerCase();
    if (name.startsWith(query)) {
      prefixMatches.push(entry);
    } else if (name.includes(query)) {
      substringMatches.push(entry);
    }
  }
  return [...prefixMatches, ...substringMatches];
}

/**
 * Builds the flat keyboard-navigable rows (`..` parent row + filtered dirs).
 */
export function buildBrowseRows(
  browseResult: FsBrowseResult | null,
  visibleEntries: readonly FsBrowseEntry[],
): BrowseRow[] {
  const rows: BrowseRow[] = [];
  const parentPath = browseResult?.parentPath?.trim();
  if (
    parentPath !== undefined &&
    parentPath !== "" &&
    parentPath !== browseResult?.path
  ) {
    rows.push({
      kind: "up",
      key: "browse:up",
      label: "..",
      path: parentPath,
    });
  }
  for (const entry of visibleEntries) {
    rows.push({
      kind: "dir",
      key: `browse:${entry.path}`,
      entry,
    });
  }
  return rows;
}

/**
 * Moves the highlighted row index by `delta`, wrapping around the visible rows.
 * Starting from `null` selects the first row on `delta > 0` or the last on `delta < 0`.
 */
export function moveBrowseHighlight(
  current: number | null,
  rowCount: number,
  delta: number,
): number | null {
  if (rowCount <= 0) return null;
  if (current === null) {
    return delta >= 0 ? 0 : rowCount - 1;
  }
  return (current + delta + rowCount) % rowCount;
}

/**
 * Resolves which row `Tab` should complete/enter:
 * the highlighted row if one is active, otherwise the first matching directory
 * row when a filter query is non-empty.
 */
export function resolveBrowseTabRow(
  rows: readonly BrowseRow[],
  highlightedIndex: number | null,
  filterQuery: string,
): BrowseRow | null {
  if (
    highlightedIndex !== null &&
    highlightedIndex >= 0 &&
    highlightedIndex < rows.length
  ) {
    return rows[highlightedIndex] ?? null;
  }
  if (filterQuery.trim() !== "") {
    return rows.find((row) => row.kind === "dir") ?? null;
  }
  return null;
}

export function browseRequestKey(
  environmentId: string | null,
  directoryToLoad: string | undefined,
): string | null {
  if (environmentId === null) return null;
  return `${environmentId}::${directoryToLoad ?? "__default__"}`;
}
