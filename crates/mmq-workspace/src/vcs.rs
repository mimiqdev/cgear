//! Git inspection, staging, diffing, commits, checkpoints helpers, and handoff bundles.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use mmq_contracts::{
    GitBranchInfo, GitBranchesSnapshot, GitChangeEntry, GitChangeStatus, GitCommitResult,
    GitFilePatch, GitStatusSnapshot, HandoffUntrackedFile, HandoffWorkspaceBundle,
    HandoffWorkspaceSummary, ThreadId, WorkspaceBackendError, WorkspaceBackendKind,
    WorkspaceBinding, WorkspaceMode,
};

use crate::filesystem::{
    is_binary_bytes, normalize_relative_path, normalized_slash_path, resolve_safe_path, sha256_hex,
};

/// Maximum handoff payload carried by a single transfer (50 MiB).
pub const MAX_HANDOFF_BUNDLE_BYTES: u64 = 50 * 1024 * 1024;

/// Maximum patch size returned by [`git_file_diff`] (512 KiB).
pub const MAX_DIFF_PATCH_BYTES: usize = 512 * 1024;

const TRUNCATED_MARKER: &str = "\n... [truncated]\n";

const REPOSITORY_ENV_VARS: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_SUPER_PREFIX",
    "GIT_CONFIG_COUNT",
    "GIT_NAMESPACE",
];

pub(crate) fn git_base_command(cwd: &Path) -> Command {
    let mut command = Command::new("git");
    command.current_dir(cwd);
    for variable in REPOSITORY_ENV_VARS {
        command.env_remove(variable);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .env("GCM_INTERACTIVE", "never")
        .env("SSH_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never");
    command
}

pub(crate) fn run_git_output(cwd: &Path, args: &[&str]) -> Result<Output> {
    let mut command = git_base_command(cwd);
    command.args(args);
    command
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))
}

fn stderr_trim(stderr: &[u8]) -> String {
    String::from_utf8_lossy(stderr).trim().to_owned()
}

fn command_failure(args: &[&str], output: &Output) -> anyhow::Error {
    let detail = stderr_trim(&output.stderr);
    let code = output
        .status
        .code()
        .map(|code| code.to_string())
        .unwrap_or_else(|| "signal".to_owned());
    anyhow::anyhow!(
        "git {} failed (exit {code}){}",
        args.join(" "),
        if detail.is_empty() {
            String::new()
        } else {
            format!(": {detail}")
        }
    )
}

pub(crate) fn run_git_stdout(cwd: &Path, args: &[&str]) -> Result<String> {
    let output = run_git_output(cwd, args)?;
    if !output.status.success() {
        return Err(command_failure(args, &output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(crate) fn git_succeeds(cwd: &Path, args: &[&str]) -> bool {
    matches!(run_git_output(cwd, args), Ok(output) if output.status.success())
}

fn current_branch(root: &Path) -> Option<String> {
    let output = run_git_output(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if branch.is_empty() { None } else { Some(branch) }
}

fn current_head(root: &Path) -> Option<String> {
    let output = run_git_output(root, &["rev-parse", "--verify", "HEAD^{commit}"]).ok()?;
    if !output.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if sha.is_empty() { None } else { Some(sha) }
}

/// Inspect Git status for `root_path`: branch, HEAD, upstream divergence, and change entries.
pub fn git_status(root_path: impl AsRef<Path>) -> Result<GitStatusSnapshot> {
    let root = root_path.as_ref();
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let branch = current_branch(root);
    let head_commit = current_head(root);

    let mut ahead = 0u32;
    let mut behind = 0u32;
    if git_succeeds(
        root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    ) {
        let mut command = git_base_command(root);
        command
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
        if let Ok(output) = command.output()
            && output.status.success()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            let mut parts = text.split_whitespace();
            ahead = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
            behind = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        }
    }

    let mut status_command = git_base_command(root);
    status_command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["status", "--porcelain=v1", "-z"]);
    let status_output = status_command.output().context("failed to run git status")?;
    if !status_output.status.success() {
        return Err(command_failure(&["status", "--porcelain=v1", "-z"], &status_output));
    }
    let entries = parse_porcelain_v1_z(&status_output.stdout);

    Ok(GitStatusSnapshot {
        root_path: canonical.to_string_lossy().into_owned(),
        branch,
        head_commit,
        ahead,
        behind,
        entries,
    })
}

fn parse_porcelain_v1_z(bytes: &[u8]) -> Vec<GitChangeEntry> {
    let records: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut entries = Vec::new();
    let mut index = 0usize;
    while index < records.len() {
        let record = records[index];
        index += 1;
        if record.len() < 4 {
            continue;
        }
        let x = record[0] as char;
        let y = record[1] as char;
        if x == '!' && y == '!' {
            continue;
        }
        if record[2] != b' ' {
            continue;
        }
        let path = String::from_utf8_lossy(&record[3..]).into_owned();
        let mut old_path = None;
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            if index < records.len() {
                let original = records[index];
                index += 1;
                if !original.is_empty() {
                    old_path = Some(String::from_utf8_lossy(original).into_owned());
                }
            }
        }

        let (status, staged, unstaged) = if matches!(
            (x, y),
            ('D', 'D') | ('A', 'U') | ('U', 'D') | ('U', 'A') | ('D', 'U') | ('A', 'A') | ('U', 'U')
        ) {
            (GitChangeStatus::Conflicted, true, true)
        } else if x == '?' && y == '?' {
            (GitChangeStatus::Untracked, false, true)
        } else {
            let staged = x != ' ' && x != '?' && x != '!';
            let unstaged = y != ' ' && y != '?' && y != '!';
            let status = match x {
                'R' => GitChangeStatus::Renamed,
                'C' => GitChangeStatus::Added,
                'A' => GitChangeStatus::Added,
                'D' => GitChangeStatus::Deleted,
                'M' | 'T' => GitChangeStatus::Modified,
                _ => match y {
                    'D' => GitChangeStatus::Deleted,
                    'R' => GitChangeStatus::Renamed,
                    'M' | 'T' => GitChangeStatus::Modified,
                    _ => GitChangeStatus::Modified,
                },
            };
            (status, staged, unstaged)
        };

        entries.push(GitChangeEntry {
            path,
            old_path,
            staged,
            unstaged,
            status,
        });
    }
    entries
}

fn truncate_patch(mut patch: String, already_truncated: bool) -> (String, bool) {
    if patch.len() <= MAX_DIFF_PATCH_BYTES {
        return (patch, already_truncated);
    }
    let budget = MAX_DIFF_PATCH_BYTES.saturating_sub(TRUNCATED_MARKER.len());
    let mut cut = budget.min(patch.len());
    while cut > 0 && !patch.is_char_boundary(cut) {
        cut -= 1;
    }
    patch.truncate(cut);
    patch.push_str(TRUNCATED_MARKER);
    (patch, true)
}

fn patch_is_binary(patch: &str) -> bool {
    patch.contains("GIT binary patch")
        || (patch.contains("Binary files ") && patch.contains(" differ"))
}

fn untracked_preview(root: &Path, rel_path: &str) -> Result<GitFilePatch> {
    use std::io::Read;

    let resolved = resolve_safe_path(root, rel_path)?;
    let metadata = match fs::metadata(&resolved) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(GitFilePatch {
                path: rel_path.to_owned(),
                staged: false,
                patch: String::new(),
                truncated: false,
                binary: false,
            });
        }
        Err(error) => return Err(error).with_context(|| format!("failed to stat {rel_path}")),
    };
    if !metadata.is_file() {
        return Ok(GitFilePatch {
            path: rel_path.to_owned(),
            staged: false,
            patch: String::new(),
            truncated: false,
            binary: false,
        });
    }

    let limit = MAX_DIFF_PATCH_BYTES as u64 + 1;
    let mut bytes = Vec::new();
    fs::File::open(&resolved)
        .with_context(|| format!("failed to open {rel_path}"))?
        .take(limit)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read {rel_path}"))?;
    let size_truncated = metadata.len() > bytes.len() as u64;

    if is_binary_bytes(&bytes) {
        return Ok(GitFilePatch {
            path: rel_path.to_owned(),
            staged: false,
            patch: format!("Binary files /dev/null and b/{rel_path} differ\n"),
            truncated: false,
            binary: true,
        });
    }

    let text = String::from_utf8_lossy(&bytes).into_owned();
    let mut patch = format!(
        "diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel_path}\n"
    );
    if !text.is_empty() {
        let ends_with_newline = text.ends_with('\n');
        let mut lines: Vec<&str> = text.split('\n').collect();
        if ends_with_newline {
            lines.pop();
        }
        patch.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
        for (line_index, line) in lines.iter().enumerate() {
            patch.push('+');
            patch.push_str(line);
            patch.push('\n');
            if !ends_with_newline && line_index + 1 == lines.len() {
                patch.push_str("\\ No newline at end of file\n");
            }
        }
    }
    let (patch, truncated) = truncate_patch(patch, size_truncated);
    Ok(GitFilePatch {
        path: rel_path.to_owned(),
        staged: false,
        patch,
        truncated,
        binary: false,
    })
}

/// Return the unified diff for a single file, staged or unstaged. Untracked files return a
/// preview patch; binary files are flagged, and patches past 512 KiB are truncated cleanly.
pub fn git_file_diff(
    root_path: impl AsRef<Path>,
    rel_path: &str,
    staged: bool,
) -> Result<GitFilePatch> {
    let root = root_path.as_ref();
    let normalized = normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path must name a file: {rel_path}");
    }

    let args = if staged {
        vec![
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--",
            normalized.as_str(),
        ]
    } else {
        vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--",
            normalized.as_str(),
        ]
    };
    let output = run_git_output(root, &args)?;
    if !output.status.success() {
        return Err(command_failure(&args, &output));
    }
    let tracked_patch = String::from_utf8_lossy(&output.stdout).into_owned();
    if !tracked_patch.is_empty() {
        let binary = patch_is_binary(&tracked_patch);
        let (patch, truncated) = truncate_patch(tracked_patch, false);
        return Ok(GitFilePatch {
            path: normalized,
            staged,
            patch,
            truncated,
            binary,
        });
    }

    if staged {
        return Ok(GitFilePatch {
            path: normalized,
            staged,
            patch: String::new(),
            truncated: false,
            binary: false,
        });
    }

    // Unstaged diff is empty: if the path is untracked, return a new-file preview.
    if git_succeeds(root, &["ls-files", "--error-unmatch", "--", &normalized]) {
        return Ok(GitFilePatch {
            path: normalized,
            staged: false,
            patch: String::new(),
            truncated: false,
            binary: false,
        });
    }
    untracked_preview(root, &normalized)
}

/// Stage one workspace-relative file.
pub fn git_stage_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<()> {
    let normalized = normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let root = root_path.as_ref();
    run_git_stdout(root, &["add", "--", normalized.as_str()]).map(|_| ())
}

/// Unstage one workspace-relative file.
pub fn git_unstage_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<()> {
    let normalized = normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let root = root_path.as_ref();
    if git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]) {
        run_git_stdout(root, &["reset", "-q", "HEAD", "--", normalized.as_str()]).map(|_| ())
    } else {
        run_git_stdout(root, &["rm", "--cached", "-q", "--", normalized.as_str()]).map(|_| ())
    }
}

fn contains_git_metadata(dir: &Path) -> Result<bool, WorkspaceBackendError> {
    let entries = fs::read_dir(dir).map_err(|error| {
        WorkspaceBackendError::Io(format!("failed to read {}: {error}", dir.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|error| WorkspaceBackendError::Io(error.to_string()))?;
        let name = entry.file_name();
        if name.to_string_lossy().eq_ignore_ascii_case(".git") {
            return Ok(true);
        }
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_dir() && !metadata.file_type().is_symlink() && contains_git_metadata(&path)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn remove_discard_target(target: &Path) -> Result<(), WorkspaceBackendError> {
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(WorkspaceBackendError::Io(format!(
                "failed to stat {}: {error}",
                target.display()
            )));
        }
    };
    if metadata.file_type().is_symlink() || metadata.is_file() {
        fs::remove_file(target).map_err(|error| {
            WorkspaceBackendError::Io(format!("failed to remove {}: {error}", target.display()))
        })?;
        return Ok(());
    }
    if metadata.is_dir() {
        if contains_git_metadata(target)? {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "refusing to discard directory containing nested .git metadata: {}",
                target.display()
            )));
        }
        fs::remove_dir_all(target).map_err(|error| {
            WorkspaceBackendError::Io(format!("failed to remove {}: {error}", target.display()))
        })?;
    }
    Ok(())
}

/// Discard working-tree and staged changes for one workspace-relative path.
///
/// Tracked paths are restored from `HEAD` (unstaging first). Untracked files are removed;
/// untracked directories are removed only when they contain no nested `.git` repository.
pub fn git_discard_file(
    root: &Path,
    rel_path: &str,
) -> Result<GitStatusSnapshot, WorkspaceBackendError> {
    let normalized_path = normalize_relative_path(rel_path)
        .map_err(|error| WorkspaceBackendError::Io(error.to_string()))?;
    if normalized_path.as_os_str().is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(
            "path must name a file or directory".to_owned(),
        ));
    }
    if path_touches_git_metadata(&normalized_path) {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "refusing to discard .git metadata path: {rel_path}"
        )));
    }
    let normalized = normalized_slash_path(rel_path)
        .map_err(|error| WorkspaceBackendError::Io(error.to_string()))?;
    let canonical_root = fs::canonicalize(root).map_err(|error| {
        WorkspaceBackendError::Io(format!(
            "workspace root does not exist: {}: {error}",
            root.display()
        ))
    })?;
    let resolved = resolve_safe_path(&canonical_root, &normalized)
        .map_err(|error| WorkspaceBackendError::Io(error.to_string()))?;
    if resolved == canonical_root {
        return Err(WorkspaceBackendError::CommandFailed(
            "path must name a file or directory".to_owned(),
        ));
    }
    // Use the lexical path under the canonical root so deleting a symlink removes the link
    // itself rather than its target inside the workspace.
    let target = canonical_root.join(&normalized_path);

    let tracked = git_succeeds(
        root,
        &["ls-files", "--error-unmatch", "--", normalized.as_str()],
    );
    if tracked {
        let has_head = git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
        if has_head {
            let checkout_args = ["checkout", "HEAD", "--", normalized.as_str()];
            let output = run_git_output(root, &checkout_args)
                .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
            if !output.status.success() {
                // The path is staged but absent from HEAD (e.g. a newly added file).
                // Unstage it, then remove the working copy so discard leaves a clean tree.
                let reset_args = ["reset", "-q", "HEAD", "--", normalized.as_str()];
                let reset = run_git_output(root, &reset_args)
                    .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
                if !reset.status.success() {
                    return Err(WorkspaceBackendError::CommandFailed(
                        command_failure(&reset_args, &reset).to_string(),
                    ));
                }
                remove_discard_target(&target)?;
            }
        } else {
            let rm_args = ["rm", "--cached", "-q", "--", normalized.as_str()];
            let output = run_git_output(root, &rm_args)
                .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
            if !output.status.success() {
                return Err(WorkspaceBackendError::CommandFailed(
                    command_failure(&rm_args, &output).to_string(),
                ));
            }
            remove_discard_target(&target)?;
        }
    } else {
        remove_discard_target(&target)?;
    }

    git_status(root).map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))
}

/// List local Git branches with current/upstream/head information.
pub fn git_list_branches(root: &Path) -> Result<GitBranchesSnapshot, WorkspaceBackendError> {
    let args = [
        "for-each-ref",
        "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(objectname:short)",
        "refs/heads",
    ];
    let output = run_git_output(root, &args)
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !output.status.success() {
        return Err(WorkspaceBackendError::CommandFailed(
            command_failure(&args, &output).to_string(),
        ));
    }

    let mut current = current_branch(root);
    let mut branches = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 2 {
            continue;
        }
        let is_current = fields[0].trim() == "*";
        let name = fields[1].trim().to_owned();
        if name.is_empty() {
            continue;
        }
        if is_current && current.is_none() {
            current = Some(name.clone());
        }
        let upstream = fields
            .get(2)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let head_sha = fields
            .get(3)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        branches.push(GitBranchInfo {
            name,
            current: is_current,
            upstream,
            head_sha,
        });
    }

    Ok(GitBranchesSnapshot { current, branches })
}

fn validate_branch_name(root: &Path, branch: &str) -> Result<(), WorkspaceBackendError> {
    if branch.is_empty()
        || branch.trim() != branch
        || branch.starts_with('-')
        || branch.contains('\0')
        || branch.chars().any(char::is_control)
    {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "invalid branch name: {branch}"
        )));
    }
    let args = ["check-ref-format", "--branch", branch];
    let output = run_git_output(root, &args)
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !output.status.success() {
        let detail = stderr_trim(&output.stderr);
        let message = if detail.is_empty() {
            format!("invalid branch name: {branch}")
        } else {
            format!("invalid branch name: {detail}")
        };
        return Err(WorkspaceBackendError::CommandFailed(message));
    }
    Ok(())
}

/// Checkout a local branch, optionally creating it first, and return the updated status.
pub fn git_checkout_branch(
    root: &Path,
    branch: &str,
    create: bool,
) -> Result<GitStatusSnapshot, WorkspaceBackendError> {
    validate_branch_name(root, branch)?;
    let args: Vec<&str> = if create {
        vec!["checkout", "-b", branch]
    } else {
        vec!["checkout", branch]
    };
    let output = run_git_output(root, &args)
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !output.status.success() {
        return Err(WorkspaceBackendError::CommandFailed(
            command_failure(&args, &output).to_string(),
        ));
    }
    git_status(root).map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))
}

/// Commit currently staged changes and return the new commit SHA and subject summary.
pub fn git_commit(root_path: impl AsRef<Path>, message: &str) -> Result<GitCommitResult> {
    let root = root_path.as_ref();
    let message = message.trim();
    if message.is_empty() {
        bail!("commit message must not be empty");
    }

    let has_head = git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
    if has_head {
        let diff = run_git_output(root, &["diff", "--cached", "--quiet"])?;
        if diff.status.success() {
            bail!("nothing staged to commit");
        }
        if diff.status.code() != Some(1) {
            return Err(command_failure(&["diff", "--cached", "--quiet"], &diff));
        }
    } else {
        let staged = run_git_stdout(root, &["ls-files", "--cached"])?;
        if staged.is_empty() {
            bail!("nothing staged to commit");
        }
    }

    let has_name = run_git_stdout(root, &["config", "user.name"])
        .map(|name| !name.is_empty())
        .unwrap_or(false);
    let has_email = run_git_stdout(root, &["config", "user.email"])
        .map(|email| !email.is_empty())
        .unwrap_or(false);

    let mut command = git_base_command(root);
    command.args(["commit", "-m", message]);
    if !has_name {
        command
            .env("GIT_AUTHOR_NAME", "mmq-studio")
            .env("GIT_COMMITTER_NAME", "mmq-studio");
    }
    if !has_email {
        command
            .env("GIT_AUTHOR_EMAIL", "mmq@localhost")
            .env("GIT_COMMITTER_EMAIL", "mmq@localhost");
    }
    let output = command.output().context("failed to run git commit")?;
    if !output.status.success() {
        return Err(command_failure(&["commit", "-m", message], &output));
    }

    let commit_sha = run_git_stdout(root, &["rev-parse", "HEAD"])?;
    let summary = run_git_stdout(root, &["show", "-s", "--format=%s", "HEAD"])
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| message.lines().next().unwrap_or(message).to_owned());
    Ok(GitCommitResult {
        commit_sha,
        summary,
    })
}

// --- Handoff Git bundle helpers ---

fn require_repository_with_commit(root: &Path) -> Result<String> {
    let inside = run_git_output(root, &["rev-parse", "--is-inside-work-tree"])?;
    if !inside.status.success()
        || String::from_utf8_lossy(&inside.stdout).trim() != "true"
    {
        bail!("{} is not a Git repository", root.display());
    }
    match current_head(root) {
        Some(head) => Ok(head),
        None => bail!("{} is not a Git checkout with a commit", root.display()),
    }
}

fn upstream_ref(root: &Path) -> Option<String> {
    let output = run_git_output(
        root,
        &["rev-parse", "--symbolic-full-name", "@{upstream}"],
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if value.is_empty() { None } else { Some(value) }
}

fn commit_sha(root: &Path, revision: &str) -> Result<String> {
    let spec = format!("{revision}^{{commit}}");
    run_git_stdout(root, &["rev-parse", "--verify", &spec])
}

fn create_bundle_bytes(root: &Path, range: &str) -> Result<Vec<u8>> {
    let temp = std::env::temp_dir().join(format!("mmq-handoff-{}.bundle", uuid::Uuid::new_v4()));
    let temp_str = temp.to_string_lossy().into_owned();
    let output = run_git_output(root, &["bundle", "create", &temp_str, range])
        .and_then(|output| {
            if !output.status.success() {
                Err(command_failure(&["bundle", "create", &temp_str, range], &output))
            } else {
                Ok(output)
            }
        });
    if let Err(error) = output {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    let bytes = fs::read(&temp).with_context(|| format!("failed to read bundle {}", temp.display()));
    let _ = fs::remove_file(&temp);
    bytes
}

fn too_large_error(total: u64) -> anyhow::Error {
    let mib = total.div_ceil(1024 * 1024).max(1);
    anyhow::anyhow!(
        "The unpushed work is {mib} MiB, over the 50 MiB a handoff carries. Push the branch, then hand off again."
    )
}

fn bundle_plan(root: &Path) -> Result<(Option<String>, Option<Vec<u8>>)> {
    let head = require_repository_with_commit(root)?;
    if let Some(upstream) = upstream_ref(root) {
        let upstream_sha = commit_sha(root, &upstream)?;
        let range = format!("{upstream}..HEAD");
        let count = run_git_stdout(root, &["rev-list", "--count", &range])?
            .parse::<u32>()
            .unwrap_or(0);
        if count > 0 {
            let bytes = create_bundle_bytes(root, &range)?;
            Ok((Some(upstream_sha), Some(bytes)))
        } else {
            Ok((Some(head), None))
        }
    } else {
        let bytes = create_bundle_bytes(root, "HEAD")?;
        Ok((None, Some(bytes)))
    }
}

fn dirty_patch(root: &Path) -> Result<Option<String>> {
    let output = run_git_output(
        root,
        &["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff"],
    )?;
    if !output.status.success() {
        return Err(command_failure(
            &["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff"],
            &output,
        ));
    }
    if output.stdout.is_empty() {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()))
}

fn list_untracked(root: &Path) -> Result<Vec<String>> {
    let output = run_git_output(
        root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )?;
    if !output.status.success() {
        return Err(command_failure(
            &["ls-files", "--others", "--exclude-standard", "-z"],
            &output,
        ));
    }
    Ok(output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| String::from_utf8_lossy(record).into_owned())
        .collect())
}

fn path_touches_git_metadata(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(segment) => segment.to_string_lossy().eq_ignore_ascii_case(".git"),
        _ => false,
    })
}

/// Summarize the workspace work a handoff would carry: branch, HEAD, unpushed commits, dirty
/// files, and an estimated bundle size in bytes.
pub fn summarize_handoff_workspace(root_path: impl AsRef<Path>) -> Result<HandoffWorkspaceSummary> {
    let root = root_path.as_ref();
    let head_commit = require_repository_with_commit(root)?;
    let branch = current_branch(root);
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());

    let unpushed_commits = if let Some(upstream) = upstream_ref(root) {
        let range = format!("{upstream}..HEAD");
        run_git_stdout(root, &["rev-list", "--count", &range])
            .ok()
            .and_then(|count| count.parse::<u32>().ok())
            .unwrap_or(0)
    } else {
        run_git_stdout(root, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
            .ok()
            .and_then(|count| count.parse::<u32>().ok())
            .unwrap_or(0)
    };

    let status = git_status(root)?;
    let dirty_files: Vec<String> = status.entries.into_iter().map(|entry| entry.path).collect();

    let (_, bundle_bytes) = bundle_plan(root)?;
    let mut estimate = bundle_bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0);
    if let Some(patch) = dirty_patch(root)? {
        estimate = estimate.saturating_add(patch.len() as u64);
    }
    for relative in list_untracked(root)? {
        let normalized = normalize_relative_path(&relative)?;
        if path_touches_git_metadata(&normalized) {
            continue;
        }
        if let Ok(resolved) = resolve_safe_path(root, &relative)
            && let Ok(metadata) = fs::metadata(&resolved)
            && metadata.is_file()
        {
            estimate = estimate.saturating_add(metadata.len());
        }
    }

    Ok(HandoffWorkspaceSummary {
        root_path: canonical.to_string_lossy().into_owned(),
        branch,
        head_commit: Some(head_commit),
        unpushed_commits,
        dirty_files,
        bundle_bytes_estimate: Some(estimate),
    })
}

/// Export unpushed commits (or the full HEAD history when no upstream exists), tracked dirty
/// changes, and untracked non-ignored files into a portable handoff bundle.
pub fn export_handoff_bundle(root_path: impl AsRef<Path>) -> Result<HandoffWorkspaceBundle> {
    let root = root_path.as_ref();
    require_repository_with_commit(root)?;

    let (base_commit, bundle_bytes) = bundle_plan(root)?;
    let branch = current_branch(root);
    let patch = dirty_patch(root)?;

    let mut total_bytes = bundle_bytes
        .as_ref()
        .map(|bytes| bytes.len() as u64)
        .unwrap_or(0)
        .saturating_add(patch.as_ref().map(|text| text.len() as u64).unwrap_or(0));
    if total_bytes > MAX_HANDOFF_BUNDLE_BYTES {
        return Err(too_large_error(total_bytes));
    }

    let mut untracked_files = Vec::new();
    for relative in list_untracked(root)? {
        let normalized = normalize_relative_path(&relative)?;
        if normalized.as_os_str().is_empty() || path_touches_git_metadata(&normalized) {
            continue;
        }
        let resolved = resolve_safe_path(root, &relative)?;
        let metadata = match fs::metadata(&resolved) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error).with_context(|| format!("failed to stat {relative}")),
        };
        if !metadata.is_file() {
            continue;
        }
        if total_bytes.saturating_add(metadata.len()) > MAX_HANDOFF_BUNDLE_BYTES {
            return Err(too_large_error(
                total_bytes.saturating_add(metadata.len()),
            ));
        }
        let bytes = fs::read(&resolved).with_context(|| format!("failed to read {relative}"))?;
        let size_bytes = bytes.len() as u64;
        total_bytes = total_bytes.saturating_add(size_bytes);
        if total_bytes > MAX_HANDOFF_BUNDLE_BYTES {
            return Err(too_large_error(total_bytes));
        }
        untracked_files.push(HandoffUntrackedFile {
            path: normalized_slash_path(&relative)?,
            content_base64: BASE64.encode(&bytes),
            size_bytes,
        });
    }

    Ok(HandoffWorkspaceBundle {
        base_commit,
        branch,
        git_bundle_base64: bundle_bytes.map(|bytes| BASE64.encode(&bytes)),
        dirty_patch: patch,
        untracked_files,
        total_bytes,
    })
}

/// Apply a handoff bundle inside `target_repo_root`, creating a fresh worktree and branch for
/// `thread_id` under `worktrees_root`. If any step fails, the new worktree and branch are removed
/// so the target repository is left untouched.
pub fn apply_handoff_bundle(
    target_repo_root: impl AsRef<Path>,
    bundle: &HandoffWorkspaceBundle,
    thread_id: &ThreadId,
    worktrees_root: impl AsRef<Path>,
) -> Result<WorkspaceBinding> {
    let target_repo = target_repo_root.as_ref();
    let worktrees_root = worktrees_root.as_ref();

    let mut temporary_files: Vec<PathBuf> = Vec::new();
    let mut created_worktree: Option<PathBuf> = None;
    let mut created_branch: Option<String> = None;

    let result = (|| -> Result<WorkspaceBinding> {
        let inside = run_git_output(target_repo, &["rev-parse", "--is-inside-work-tree"])?;
        if !inside.status.success()
            || String::from_utf8_lossy(&inside.stdout).trim() != "true"
        {
            bail!("{} is not a Git repository", target_repo.display());
        }

        let tip_from_bundle = if let Some(encoded) = bundle.git_bundle_base64.as_deref() {
            let bytes = BASE64
                .decode(encoded)
                .context("invalid base64 in handoff git bundle")?;
            if bytes.len() as u64 > MAX_HANDOFF_BUNDLE_BYTES {
                return Err(too_large_error(bytes.len() as u64));
            }
            let temp_bundle = std::env::temp_dir().join(format!(
                "mmq-handoff-apply-{}.bundle",
                uuid::Uuid::new_v4()
            ));
            fs::write(&temp_bundle, &bytes).context("failed to write temporary handoff bundle")?;
            temporary_files.push(temp_bundle.clone());
            let bundle_path = temp_bundle.to_string_lossy().into_owned();

            let verify = run_git_output(target_repo, &["bundle", "verify", &bundle_path])?;
            if !verify.status.success() {
                bail!(
                    "handoff git bundle cannot be applied to target repository: {}",
                    stderr_trim(&verify.stderr)
                );
            }
            let heads = run_git_output(target_repo, &["bundle", "list-heads", &bundle_path])?;
            if !heads.status.success() {
                bail!(
                    "failed to read handoff git bundle refs: {}",
                    stderr_trim(&heads.stderr)
                );
            }
            let tip = String::from_utf8_lossy(&heads.stdout)
                .lines()
                .find_map(|line| line.split_whitespace().next().map(str::to_owned))
                .context("handoff git bundle contains no refs")?;

            let unbundle = run_git_output(target_repo, &["bundle", "unbundle", &bundle_path])?;
            if !unbundle.status.success() {
                bail!(
                    "failed to unbundle handoff commits: {}",
                    stderr_trim(&unbundle.stderr)
                );
            }
            let commit_spec = format!("{tip}^{{commit}}");
            let check = run_git_output(target_repo, &["cat-file", "-e", &commit_spec])?;
            if !check.status.success() {
                bail!("handoff bundle tip {tip} is not a commit");
            }
            Some(tip)
        } else {
            None
        };

        let base_sha = match tip_from_bundle {
            Some(sha) => sha,
            None => {
                let base_ref = bundle
                    .base_commit
                    .as_deref()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or("HEAD");
                let spec = format!("{base_ref}^{{commit}}");
                let output = run_git_output(target_repo, &["rev-parse", "--verify", &spec])?;
                if !output.status.success() {
                    bail!("target repository lacks handoff base commit {base_ref}");
                }
                String::from_utf8_lossy(&output.stdout).trim().to_owned()
            }
        };

        fs::create_dir_all(worktrees_root)
            .with_context(|| format!("failed to create {}", worktrees_root.display()))?;
        let canonical_worktrees = fs::canonicalize(worktrees_root)?;
        let worktree_path =
            crate::worktree::worktree_path_for_thread(&canonical_worktrees, thread_id);
        if worktree_path.exists() {
            bail!(
                "worktree path already exists: {}",
                worktree_path.display()
            );
        }

        let base_branch = crate::worktree::branch_name_for_thread(thread_id);
        let branch = {
            let mut candidate = base_branch.clone();
            let mut suffix = 1u32;
            loop {
                let ref_name = format!("refs/heads/{candidate}");
                if !git_succeeds(
                    target_repo,
                    &["show-ref", "--verify", "--quiet", &ref_name],
                ) {
                    break candidate;
                }
                suffix += 1;
                candidate = format!("{base_branch}-{suffix}");
            }
        };

        let worktree_path_string = worktree_path.to_string_lossy().into_owned();
        let add = run_git_output(
            target_repo,
            &["worktree", "add", "-b", &branch, &worktree_path_string, &base_sha],
        )?;
        if !add.status.success() {
            let _ = fs::remove_dir_all(&worktree_path);
            bail!(
                "failed to create handoff worktree: {}",
                stderr_trim(&add.stderr)
            );
        }
        created_worktree = Some(worktree_path.clone());
        created_branch = Some(branch.clone());

        if let Some(patch) = bundle.dirty_patch.as_deref().filter(|patch| !patch.trim().is_empty()) {
            if patch.len() as u64 > MAX_HANDOFF_BUNDLE_BYTES {
                return Err(too_large_error(patch.len() as u64));
            }
            let temp_patch = std::env::temp_dir().join(format!(
                "mmq-handoff-apply-{}.patch",
                uuid::Uuid::new_v4()
            ));
            fs::write(&temp_patch, patch.as_bytes())
                .context("failed to write temporary handoff patch")?;
            temporary_files.push(temp_patch.clone());
            let patch_path = temp_patch.to_string_lossy().into_owned();
            let applied = run_git_output(
                &worktree_path,
                &["apply", "--whitespace=nowarn", "--binary", &patch_path],
            )?;
            if !applied.status.success() {
                bail!(
                    "failed to apply handoff dirty patch: {}",
                    stderr_trim(&applied.stderr)
                );
            }
        }

        let mut untracked_total = 0u64;
        for file in &bundle.untracked_files {
            let bytes = BASE64
                .decode(&file.content_base64)
                .with_context(|| format!("invalid base64 for untracked file {}", file.path))?;
            untracked_total = untracked_total.saturating_add(bytes.len() as u64);
            if untracked_total > MAX_HANDOFF_BUNDLE_BYTES {
                return Err(too_large_error(untracked_total));
            }
            let normalized = normalize_relative_path(&file.path)?;
            if normalized.as_os_str().is_empty() {
                bail!("untracked file path is empty");
            }
            if path_touches_git_metadata(&normalized) {
                bail!(
                    "untracked file path targets .git metadata: {}",
                    file.path
                );
            }
            let resolved = resolve_safe_path(&worktree_path, &file.path)?;
            let parent = resolved
                .parent()
                .context("untracked file path has no parent directory")?;
            fs::create_dir_all(parent)?;
            fs::write(&resolved, &bytes)
                .with_context(|| format!("failed to write untracked file {}", file.path))?;
        }

        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: worktree_path_string,
            branch: Some(branch),
            base_commit: Some(base_sha),
        })
    })();

    for temp in &temporary_files {
        let _ = fs::remove_file(temp);
    }

    match result {
        Ok(binding) => Ok(binding),
        Err(error) => {
            if let Some(path) = created_worktree.as_ref() {
                let path_string = path.to_string_lossy().into_owned();
                let removed = run_git_output(
                    target_repo,
                    &["worktree", "remove", "--force", &path_string],
                );
                if !matches!(removed, Ok(output) if output.status.success()) {
                    let _ = fs::remove_dir_all(path);
                }
                let _ = run_git_output(target_repo, &["worktree", "prune"]);
            }
            if let Some(branch) = created_branch.as_ref() {
                let _ = run_git_output(target_repo, &["branch", "-D", branch]);
            }
            Err(error)
        }
    }
}

/// File content digest helper exposed for callers that need optimistic concurrency checks.
pub fn file_sha256(content: &str) -> String {
    sha256_hex(content.as_bytes())
}
