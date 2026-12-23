import type { ThreadTurnDiff } from "../contracts";

// Mirrors `CHECKPOINT_DIFF_TRUNCATED_MARKER` in the workspace/server checkpoint diff
// implementation and upstream `packages/contracts/src/checkpointDiff.ts`.
export const CHECKPOINT_DIFF_TRUNCATED_MARKER = "\n\n[truncated]";
export const ALL_REPOSITORIES_KEY = "__all_repositories__";

const TRUNCATED_SUFFIX = /(?:\r?\n){1,2}\[truncated\]\s*$/;

export interface CheckpointRepositorySection {
  readonly key: string;
  readonly name: string;
  readonly repositoryPath: string | null;
  readonly relativePath: string;
  readonly diff: string;
  readonly truncated: boolean;
}

export interface CheckpointRepositoryDiffView {
  readonly sections: readonly CheckpointRepositorySection[];
  readonly repositorySections: readonly CheckpointRepositorySection[];
  readonly selectedKey: string | null;
  readonly selectedSection: CheckpointRepositorySection | null;
  readonly shownSections: readonly CheckpointRepositorySection[];
  readonly patch: string;
  readonly truncated: boolean;
  readonly truncatedSectionNames: readonly string[];
  readonly isEmpty: boolean;
  readonly selectorVisible: boolean;
}

export function hasCheckpointTruncatedMarker(diff: string): boolean {
  return (
    diff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER) ||
    TRUNCATED_SUFFIX.test(diff)
  );
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath === "." || relativePath === "" ? "" : relativePath;
}

function sectionName(repository: { name: string; repositoryPath: string }, index: number): string {
  const name = repository.name.trim();
  if (name !== "") return name;
  const path = repository.repositoryPath.trim();
  if (path === "") return `Repository ${index + 1}`;
  const parts = path.split(/[\\/]/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

// C-Gear includes the root patch in repositories. The aggregate is used only
// when the optional repository list supplies no nonempty patch.
export function checkpointRepositorySections(
  turnDiff: ThreadTurnDiff | null,
  fallbackName: string,
): readonly CheckpointRepositorySection[] {
  if (turnDiff === null) return [];
  const sections: CheckpointRepositorySection[] = [];
  const keyCounts = new Map<string, number>();
  const seenKeys = new Set<string>();

  for (const [index, repository] of (turnDiff.repositories ?? []).entries()) {
    if (repository.diff.trim() === "") continue;
    const baseKey =
      repository.repositoryPath.trim() !== ""
        ? repository.repositoryPath
        : `repository:${index}`;
    const seen = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, seen + 1);
    let key = seen === 0 ? baseKey : `${baseKey}#${seen}`;
    while (seenKeys.has(key)) {
      key = `${key}#${seen}`;
    }
    seenKeys.add(key);
    sections.push({
      key,
      name: sectionName(repository, index),
      repositoryPath: baseKey,
      relativePath: normalizeRelativePath(repository.relativePath),
      diff: repository.diff,
      truncated: hasCheckpointTruncatedMarker(repository.diff),
    });
  }

  if (sections.length > 0) return sections;

  if (turnDiff.diff.trim() !== "") {
    return [
      {
        key: ".",
        name: fallbackName,
        repositoryPath: null,
        relativePath: "",
        diff: turnDiff.diff,
        truncated: hasCheckpointTruncatedMarker(turnDiff.diff),
      },
    ];
  }

  return [];
}

export function checkpointRepositoryDiffView(
  turnDiff: ThreadTurnDiff | null,
  selectedKey: string | null,
  fallbackName: string,
): CheckpointRepositoryDiffView {
  const sections = checkpointRepositorySections(turnDiff, fallbackName);
  const repositorySections = sections.filter(
    (section) => section.repositoryPath !== null,
  );
  const selectedSection =
    selectedKey === null
      ? null
      : (repositorySections.find((section) => section.key === selectedKey) ?? null);
  const shownSections =
    selectedSection === null ? sections : [selectedSection];
  const patch = shownSections.map((section) => section.diff).join("\n");
  const truncatedSectionNames = shownSections
    .filter((section) => section.truncated)
    .map((section) => section.name);
  const truncated =
    turnDiff?.truncated === true ||
    truncatedSectionNames.length > 0 ||
    hasCheckpointTruncatedMarker(patch);

  return {
    sections,
    repositorySections,
    selectedKey: selectedSection?.key ?? null,
    selectedSection,
    shownSections,
    patch,
    truncated,
    truncatedSectionNames,
    isEmpty: patch.trim() === "",
    selectorVisible: repositorySections.length > 0,
  };
}

export function reconcileCheckpointRepositoryKey(
  turnDiff: ThreadTurnDiff | null,
  selectedKey: string | null,
  fallbackName: string,
): string | null {
  if (selectedKey === null) return null;
  const view = checkpointRepositoryDiffView(turnDiff, selectedKey, fallbackName);
  return view.selectedSection?.key ?? null;
}

export function repositorySectionOptionTitle(
  section: CheckpointRepositorySection,
): string {
  return section.relativePath !== "" && section.relativePath !== section.name
    ? `${section.name} (${section.relativePath})`
    : section.name;
}

export function checkpointRepositoryItems(
  view: CheckpointRepositoryDiffView,
): ReadonlyArray<{ readonly value: string; readonly title: string }> {
  return [
    { value: ALL_REPOSITORIES_KEY, title: "All repositories" },
    ...view.repositorySections.map((section) => ({
      value: section.key,
      title: repositorySectionOptionTitle(section),
    })),
  ];
}

export function checkpointRepositoryTriggerLabel(
  view: CheckpointRepositoryDiffView,
): string {
  return view.selectedSection?.name ?? "All repositories";
}

export function checkpointRepositoryTruncationMessage(
  view: CheckpointRepositoryDiffView,
): string | null {
  if (!view.truncated) return null;
  return "This diff is truncated by the server. Changes shown are incomplete.";
}

export function checkpointRootFolderName(
  rootPath: string | null | undefined,
  fallback = "Project folder",
): string {
  if (rootPath === null || rootPath === undefined) return fallback;
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  if (trimmed === "") return fallback;
  const parts = trimmed.split(/[\\/]/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? fallback;
}
