/**
 * Pure validation, inference, and cross-server copy helpers for the "Clone URL"
 * mode in `AddProjectDialog`. Mirrors `crates/cgear-workspace/src/clone.rs`.
 */

import type {
  EnvironmentId,
  ProjectGitRemoteInfo,
  ProjectId,
  ProjectScript,
  ProjectScriptSettings,
  ProjectShell,
  SaveProjectScriptsRequest,
} from "../contracts";
import type { ConnectionState, SavedEnvironment } from "../runtime";
import { formatHostPort } from "./logic";

export type CloneUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string };

export interface CrossServerEnvironmentLike {
  readonly environmentId: EnvironmentId;
  readonly saved: Pick<SavedEnvironment, "displayName" | "host" | "port" | "useTls">;
  readonly store: {
    readonly projects: () => readonly ProjectShell[];
    readonly connectionState: () => ConnectionState;
  };
}

export interface CrossServerProjectCandidate {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly environmentEndpoint: string;
  readonly sourceServerLabel: string;
  readonly project: ProjectShell;
  readonly alreadyOnTargetByTitle: boolean;
}

export type SourceProjectClonePrefill =
  | {
      readonly ok: true;
      readonly url: string;
      readonly name: string;
      readonly branch: string;
      readonly scripts: readonly ProjectScript[];
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly scripts: readonly ProjectScript[];
    };

export interface ProjectScriptSettingsClient {
  getProjectScriptSettings(
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ): Promise<ProjectScriptSettings>;
  saveProjectScriptSettings(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    request: SaveProjectScriptsRequest,
  ): Promise<ProjectScriptSettings>;
}

export interface CopyProjectScriptsResult {
  readonly copiedCount: number;
  readonly error: string | null;
}

export function formatSourceServerBadge(displayName: string, endpoint: string): string {
  return `${displayName} (${endpoint})`;
}

export function formatMissingRemoteMessage(sourceServerLabel: string): string {
  return `No Git remote URL found on ${sourceServerLabel} — enter a Git URL manually.`;
}

/**
 * Lists active projects from other connected servers so users can clone them
 * onto `targetEnvironmentId` in one click. Returns an empty list unless both
 * `targetEnvironmentId` is non-null and at least one other server is connected.
 */
export function listCrossServerProjects(
  entries: readonly CrossServerEnvironmentLike[],
  targetEnvironmentId: EnvironmentId | null,
): CrossServerProjectCandidate[] {
  if (targetEnvironmentId === null) return [];
  const targetEntry = entries.find((entry) => entry.environmentId === targetEnvironmentId);
  const targetTitles = new Set(
    (targetEntry?.store.projects() ?? [])
      .filter((project) => project.archivedAt === null)
      .map((project) => project.title.trim().toLowerCase()),
  );

  const candidates: CrossServerProjectCandidate[] = [];
  for (const entry of entries) {
    if (entry.environmentId === targetEnvironmentId) continue;
    if (entry.store.connectionState() !== "connected") continue;
    const environmentEndpoint = formatHostPort(entry.saved);
    const sourceServerLabel = formatSourceServerBadge(entry.saved.displayName, environmentEndpoint);
    for (const project of entry.store.projects()) {
      if (project.archivedAt !== null) continue;
      candidates.push({
        key: `${entry.environmentId}:${project.id}`,
        environmentId: entry.environmentId,
        environmentName: entry.saved.displayName,
        environmentEndpoint,
        sourceServerLabel,
        project,
        alreadyOnTargetByTitle: targetTitles.has(project.title.trim().toLowerCase()),
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.alreadyOnTargetByTitle !== b.alreadyOnTargetByTitle) {
      return a.alreadyOnTargetByTitle ? 1 : -1;
    }
    const titleCmp = a.project.title.localeCompare(b.project.title);
    if (titleCmp !== 0) return titleCmp;
    const labelCmp = a.sourceServerLabel.localeCompare(b.sourceServerLabel);
    if (labelCmp !== 0) return labelCmp;
    return a.project.id.localeCompare(b.project.id);
  });

  return candidates;
}

export function resolveSourceProjectClonePrefill(
  projectTitle: string,
  sourceServerLabel: string,
  remote: ProjectGitRemoteInfo,
  scripts: readonly ProjectScript[],
): SourceProjectClonePrefill {
  const url = remote.remoteUrl?.trim() ?? "";
  if (!remote.isGitRepo || url === "") {
    return {
      ok: false,
      message: formatMissingRemoteMessage(sourceServerLabel),
      scripts,
    };
  }
  return {
    ok: true,
    url,
    name: projectTitle.trim(),
    branch: remote.defaultBranch?.trim() ?? "",
    scripts,
  };
}

export async function copyProjectScriptsToTarget(
  client: ProjectScriptSettingsClient,
  targetEnvironmentId: EnvironmentId,
  targetProjectId: ProjectId,
  scripts: readonly ProjectScript[],
): Promise<CopyProjectScriptsResult> {
  if (scripts.length === 0) {
    return { copiedCount: 0, error: null };
  }
  try {
    const existing = await client.getProjectScriptSettings(targetEnvironmentId, targetProjectId);
    const saved = await client.saveProjectScriptSettings(targetEnvironmentId, targetProjectId, {
      expectedRevision: existing.revision,
      scripts: [...scripts],
    });
    return { copiedCount: saved.scripts.length, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { copiedCount: 0, error: message };
  }
}

/**
 * Validates a Git clone URL against the backend allowlist:
 * `https://`, `http://`, `ssh://`, `file:///...`, or SCP-like `git@host:owner/repo.git`.
 * Rejects option injection (leading `-`), control characters, whitespace, and unsupported schemes.
 */
export function validateGitCloneUrl(raw: string): CloneUrlValidation {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, error: "Enter a Git repository URL." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "Repository URL must not start with '-'." };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return {
      ok: false,
      error: "Repository URL must not contain whitespace or control characters.",
    };
  }

  const lower = trimmed.toLowerCase();
  for (const prefix of ["https://", "http://", "ssh://"]) {
    if (lower.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length);
      if (rest === "") {
        return { ok: false, error: "Repository URL is missing a host." };
      }
      const authority = rest.split(/[/?#]/, 1)[0] ?? "";
      const atIdx = authority.lastIndexOf("@");
      const host = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
      if (host === "" || host.startsWith("-")) {
        return { ok: false, error: "Repository URL is missing a valid host." };
      }
      return { ok: true, url: trimmed };
    }
  }

  if (lower.startsWith("file://")) {
    const pathPart = trimmed.slice("file://".length);
    if (!pathPart.startsWith("/") || pathPart.includes("\0")) {
      return {
        ok: false,
        error: "file:// URLs must specify an absolute path.",
      };
    }
    return { ok: true, url: trimmed };
  }

  if (trimmed.startsWith("git@")) {
    const afterAt = trimmed.slice(4);
    const colonIdx = afterAt.indexOf(":");
    if (colonIdx > 0) {
      const host = afterAt.slice(0, colonIdx);
      const repoPath = afterAt.slice(colonIdx + 1);
      if (
        host === "" ||
        host.startsWith("-") ||
        host.includes("/") ||
        host.includes("\\") ||
        host.includes("@")
      ) {
        return { ok: false, error: "SSH clone URL has an invalid host." };
      }
      if (repoPath === "" || repoPath.startsWith("-")) {
        return { ok: false, error: "SSH clone URL has an invalid repository path." };
      }
      return { ok: true, url: trimmed };
    }
  }

  return {
    ok: false,
    error: "Use https://, http://, ssh://, file://, or git@host:owner/repo.git.",
  };
}

/**
 * Validates a single destination folder / project name segment (no path separators or traversal).
 */
export function validateCloneDestinationName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return null;
  if (trimmed === "." || trimmed === "..") {
    return "Folder name must not be '.' or '..'.";
  }
  if (trimmed.startsWith("-")) {
    return "Folder name must not start with '-'.";
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return "Folder name must not contain path separators or control characters.";
  }
  return null;
}

/**
 * Infers a repository folder/project name from a Git clone URL.
 * Returns `""` when no safe single-segment name can be derived.
 */
export function inferCloneRepoName(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  let lastSegment = "";
  if (withoutQuery.startsWith("git@")) {
    const colonIdx = withoutQuery.indexOf(":", 4);
    if (colonIdx === -1) return "";
    const repoPath = withoutQuery.slice(colonIdx + 1);
    const parts = repoPath.split("/");
    lastSegment = parts[parts.length - 1] ?? "";
  } else {
    const parts = withoutQuery.split("/");
    lastSegment = parts[parts.length - 1] ?? "";
  }
  const stripped = lastSegment.endsWith(".git")
    ? lastSegment.slice(0, -4).trim()
    : lastSegment.trim();
  if (stripped === "" || validateCloneDestinationName(stripped) !== null) {
    return "";
  }
  return stripped;
}

/**
 * Validates an optional destination directory path for `..` traversal or NUL bytes.
 */
export function validateCloneDestinationPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === "") return null;
  if (trimmed.includes("\0")) {
    return "Destination directory contains an invalid character.";
  }
  const parts = trimmed.split(/[\\/]/);
  if (parts.some((part) => part === "..")) {
    return "Destination directory must not contain '..' traversal.";
  }
  return null;
}

/**
 * Validates an optional Git branch name passed to `git clone --branch`.
 */
export function validateCloneBranchName(rawBranch: string): string | null {
  const trimmed = rawBranch.trim();
  if (trimmed === "") return null;
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    /[\s\u0000-\u001f\u007f~^:?*[\\]/.test(trimmed)
  ) {
    return "Enter a valid Git branch or tag name.";
  }
  return null;
}
