/**
 * Pure validation and inference helpers for the "Clone URL" mode in `AddProjectDialog`.
 * Mirrors `crates/cgear-workspace/src/clone.rs`.
 */

export type CloneUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string };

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
