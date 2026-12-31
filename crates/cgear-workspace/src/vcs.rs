//! Git inspection, staging, diffing, commits, checkpoints helpers, and handoff bundles.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Output, Stdio};

use unicode_normalization::UnicodeNormalization;

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use cgear_contracts::{
    GitActionErrorKind, GitBranchInfo, GitBranchesSnapshot, GitChangeEntry, GitChangeStatus,
    GitCommitResult, GitCommitSummary, GitCommitsSnapshot, GitDiffScope, GitFilePatch,
    GitOperationResult, GitRefKind, GitStatusSnapshot, HandoffUntrackedFile,
    HandoffWorkspaceBundle, HandoffWorkspaceSummary, ProjectGitRemoteInfo, ThreadId,
    VcsDiffSnapshot, WorkspaceBackendError, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};

use crate::filesystem::{
    normalize_relative_path, normalized_slash_path, resolve_safe_path, sha256_hex,
};

/// Maximum handoff payload carried by a single transfer (50 MiB).
pub const MAX_HANDOFF_BUNDLE_BYTES: u64 = 50 * 1024 * 1024;

/// One file may be read separately after a grouped response runs out of space.
pub const MAX_FILE_PATCH_BYTES: usize = 1024 * 1024;
/// Whole comparisons and checkpoint bundles.
pub const MAX_DIFF_PATCH_BYTES: usize = 512 * 1024;

const TRUNCATED_MARKER: &str = "\n... [truncated]\n";
const BINARY_PROBE_BYTES: usize = 8_000;
const DIFF_METADATA_MAX_BYTES: usize = 16 * 1024 * 1024;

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

pub(crate) fn current_branch(root: &Path) -> Option<String> {
    if let fast_refs::FastLookup::Value(branch) = fast_refs::read_current_branch(root) {
        return branch;
    }
    let output = run_git_output(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if branch.is_empty() { None } else { Some(branch) }
}

/// A branch-only subscription must not enumerate files, refs or remotes.
pub fn branch_snapshot(root: &Path) -> Option<cgear_contracts::VcsBranchSnapshot> {
    if let fast_refs::FastLookup::Value(snap) = fast_refs::read_branch_snapshot(root) {
        return Some(snap);
    }
    let current = current_branch(root);
    let is_repo = if current.is_some() {
        true
    } else {
        let probe = git_base_command(root).env("LC_ALL", "C")
            .args(["rev-parse", "--git-dir"]).output().ok()?;
        if !probe.status.success() && !stderr_trim(&probe.stderr).starts_with("fatal: not a git repository") {
            return None;
        }
        probe.status.success()
    };
    Some(cgear_contracts::VcsBranchSnapshot { is_repo, current })
}

pub(crate) fn current_head(root: &Path) -> Option<String> {
    if let fast_refs::FastLookup::Value(head) = fast_refs::read_current_head(root) {
        return head;
    }
    let output = run_git_output(root, &["rev-parse", "--verify", "HEAD^{commit}"]).ok()?;
    if !output.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if sha.is_empty() { None } else { Some(sha) }
}

fn count_ahead_of_default(
    root: &Path,
    default_branch: Option<String>,
    remote: &str,
    head_commit: Option<&str>,
    fast_repo: Option<&fast_refs::RepoSnapshot>,
) -> u32 {
    let base = if let Some(name) = default_branch {
        let full = format!("refs/remotes/{remote}/{name}");
        if let Some(repo) = fast_repo {
            match repo.resolve_ref_oid(&full) {
                fast_refs::FastLookup::Value(Some(oid)) => {
                    if head_commit == Some(oid.as_str()) {
                        return 0;
                    }
                    Some(full)
                }
                fast_refs::FastLookup::Value(None) => return 0,
                fast_refs::FastLookup::Fallback => Some(full),
            }
        } else {
            Some(full)
        }
    } else {
        let candidates = [
            format!("refs/remotes/{remote}/main"),
            format!("refs/remotes/{remote}/master"),
            "refs/heads/main".into(),
            "refs/heads/master".into(),
        ];
        if let Some(repo) = fast_repo {
            let mut found = None;
            let mut fallback = false;
            for candidate in &candidates {
                match repo.resolve_ref_oid(candidate) {
                    fast_refs::FastLookup::Value(Some(oid)) => {
                        if head_commit == Some(oid.as_str()) {
                            return 0;
                        }
                        found = Some(candidate.clone());
                        break;
                    }
                    fast_refs::FastLookup::Value(None) => {}
                    fast_refs::FastLookup::Fallback => {
                        fallback = true;
                        break;
                    }
                }
            }
            if !fallback {
                found
            } else {
                let mut args = vec!["for-each-ref", "--format=%(refname)"];
                args.extend(candidates.iter().map(String::as_str));
                run_git_stdout(root, &args).ok().and_then(|names| {
                    candidates
                        .into_iter()
                        .find(|name| names.lines().any(|line| line == name))
                })
            }
        } else {
            let mut args = vec!["for-each-ref", "--format=%(refname)"];
            args.extend(candidates.iter().map(String::as_str));
            run_git_stdout(root, &args).ok().and_then(|names| {
                candidates
                    .into_iter()
                    .find(|name| names.lines().any(|line| line == name))
            })
        }
    };
    base.and_then(|name| {
        run_git_stdout(
            root,
            &[
                "rev-list",
                "--count",
                "--end-of-options",
                &format!("{name}..HEAD"),
            ],
        )
        .ok()
    })
    .and_then(|count| count.parse().ok())
    .unwrap_or(0)
}

/// Inspect Git status for `root_path`: branch, HEAD, upstream divergence, and change entries.
///
/// Uses the pure-Rust Git ref/config fast path when possible and caches the snapshot in a bounded,
/// `inotify`-invalidated cache on Linux.
pub fn git_status(root_path: impl AsRef<Path>) -> Result<GitStatusSnapshot> {
    let root = root_path.as_ref();
    cache::get_or_build_status(root, git_status_uncached)
}

fn git_status_uncached(
    root: &Path,
    layout: Option<fast_refs::RepoLayout>,
) -> Result<GitStatusSnapshot> {
    let fast_repo = match layout {
        Some(layout) => match fast_refs::read_repo_snapshot_for_layout(layout) {
            fast_refs::FastLookup::Value(snap) => Some(snap),
            fast_refs::FastLookup::Fallback => None,
        },
        None => match fast_refs::read_repo_snapshot(root) {
            fast_refs::FastLookup::Value(Some(snap)) => Some(snap),
            _ => None,
        },
    };

    let (branch, head_commit) = if let Some(ref repo) = fast_repo {
        match repo.read_head() {
            fast_refs::FastLookup::Value(fast_refs::HeadTarget::Branch { name, oid }) => {
                (Some(name), oid)
            }
            fast_refs::FastLookup::Value(fast_refs::HeadTarget::Detached) => {
                (None, current_head(root))
            }
            fast_refs::FastLookup::Fallback => (current_branch(root), current_head(root)),
        }
    } else {
        (current_branch(root), current_head(root))
    };

    let remotes = if let Some(ref repo) = fast_repo {
        repo.config.remotes.clone()
    } else {
        list_remote_names(root)
    };
    let has_primary_remote = !remotes.is_empty();
    let (default_branch, remote) = if has_primary_remote {
        if let Some(ref repo) = fast_repo {
            match repo.resolve_default_branch() {
                fast_refs::FastLookup::Value(val) => val,
                fast_refs::FastLookup::Fallback => resolve_default_branch(root, &remotes),
            }
        } else {
            resolve_default_branch(root, &remotes)
        }
    } else {
        (None, "origin".to_owned())
    };
    let is_default_ref = branch.as_deref().is_some_and(|name| {
        default_branch
            .as_deref()
            .map_or(matches!(name, "main" | "master"), |base| base == name)
    });
    let upstream_full = if let Some(ref repo) = fast_repo {
        match branch.as_deref() {
            Some(branch_name) => match repo.resolve_upstream_ref(branch_name) {
                fast_refs::FastLookup::Value(val) => val,
                fast_refs::FastLookup::Fallback => upstream_ref(root),
            },
            None => None,
        }
    } else {
        upstream_ref(root)
    };
    let upstream_ref = upstream_full.map(|name| {
        name.strip_prefix("refs/remotes/")
            .or_else(|| name.strip_prefix("refs/heads/"))
            .unwrap_or(&name)
            .to_owned()
    });
    // Keep upstream divergence distinct from commits unique to this branch.
    // Use fully qualified refs so a same-named tag cannot become the base.
    let ahead_of_default_count = if !is_default_ref && branch.is_some() && head_commit.is_some() {
        count_ahead_of_default(
            root,
            default_branch,
            &remote,
            head_commit.as_deref(),
            fast_repo.as_ref(),
        )
    } else {
        0
    };
    let mut status_command = git_base_command(root);
    status_command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["status", "--porcelain=v2", "--branch", "-z"]);
    let status_output = status_command
        .output()
        .context("failed to run git status")?;
    if !status_output.status.success() {
        return Err(command_failure(
            &["status", "--porcelain=v2", "--branch", "-z"],
            &status_output,
        ));
    }
    let (entries, branch_ab) = parse_porcelain_v2_z(&status_output.stdout);
    let (ahead, behind) = if upstream_ref.is_some() {
        branch_ab.unwrap_or((0, 0))
    } else {
        (ahead_of_default_count, 0u32)
    };

    Ok(GitStatusSnapshot {
        root_path: root.to_string_lossy().into_owned(),
        branch,
        head_commit,
        has_primary_remote,
        is_default_ref,
        has_upstream: upstream_ref.is_some(),
        upstream_ref,
        ahead_of_default_count,
        ahead,
        behind,
        entries,
    })
}

fn entry_from_xy(x: char, y: char, path: String, old_path: Option<String>) -> GitChangeEntry {
    let x = if x == '.' { ' ' } else { x };
    let y = if y == '.' { ' ' } else { y };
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

    GitChangeEntry {
        path,
        old_path,
        staged,
        unstaged,
        status,
    }
}

fn split_n_ascii_spaces<'a>(mut bytes: &'a [u8], field_count: usize) -> Option<(&'a [u8], &'a [u8])> {
    // Returns (xy, remainder_after_field_count_spaces) where field_count is the index of the path field.
    let mut xy: &[u8] = &[];
    for i in 0..field_count {
        let pos = bytes.iter().position(|&b| b == b' ')?;
        if i == 1 {
            xy = &bytes[..pos];
        }
        bytes = &bytes[pos + 1..];
    }
    Some((xy, bytes))
}

fn parse_porcelain_v2_z(bytes: &[u8]) -> (Vec<GitChangeEntry>, Option<(u32, u32)>) {
    let records: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut entries = Vec::new();
    let mut branch_ab = None;
    let mut index = 0usize;
    while index < records.len() {
        let record = records[index];
        index += 1;
        if record.is_empty() {
            continue;
        }
        match record[0] {
            b'#' => {
                if let Some(rest) = record.strip_prefix(b"# branch.ab ") {
                    let text = String::from_utf8_lossy(rest);
                    let mut parts = text.split_whitespace();
                    let ahead = parts
                        .next()
                        .and_then(|v| v.strip_prefix('+'))
                        .and_then(|v| v.parse::<u32>().ok());
                    let behind = parts
                        .next()
                        .and_then(|v| v.strip_prefix('-'))
                        .and_then(|v| v.parse::<u32>().ok());
                    if let (Some(a), Some(b)) = (ahead, behind) {
                        branch_ab = Some((a, b));
                    }
                }
            }
            b'1' => {
                // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
                if let Some((xy, path_bytes)) = split_n_ascii_spaces(record, 8)
                    && xy.len() == 2
                {
                    let path = String::from_utf8_lossy(path_bytes).into_owned();
                    entries.push(entry_from_xy(xy[0] as char, xy[1] as char, path, None));
                }
            }
            b'2' => {
                // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>`
                if let Some((xy, path_bytes)) = split_n_ascii_spaces(record, 9)
                    && xy.len() == 2
                {
                    let path = String::from_utf8_lossy(path_bytes).into_owned();
                    let mut old_path = None;
                    if index < records.len() {
                        let original = records[index];
                        index += 1;
                        if !original.is_empty() {
                            old_path = Some(String::from_utf8_lossy(original).into_owned());
                        }
                    }
                    entries.push(entry_from_xy(xy[0] as char, xy[1] as char, path, old_path));
                }
            }
            b'u' => {
                // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
                if let Some((xy, path_bytes)) = split_n_ascii_spaces(record, 10)
                    && xy.len() == 2
                {
                    let path = String::from_utf8_lossy(path_bytes).into_owned();
                    entries.push(entry_from_xy(xy[0] as char, xy[1] as char, path, None));
                }
            }
            b'?' => {
                if let Some(path_bytes) = record.strip_prefix(b"? ") {
                    let path = String::from_utf8_lossy(path_bytes).into_owned();
                    entries.push(entry_from_xy('?', '?', path, None));
                }
            }
            _ => {}
        }
    }
    (entries, branch_ab)
}

fn truncate_patch(mut patch: String, already_truncated: bool, limit: usize) -> (String, bool) {
    let truncated = already_truncated || patch.len() > limit;
    if !truncated {
        return (patch, false);
    }
    let budget = limit.saturating_sub(TRUNCATED_MARKER.len());
    if patch.len() > budget {
        let mut cut = budget;
        while cut > 0 && !patch.is_char_boundary(cut) {
            cut -= 1;
        }
        patch.truncate(cut);
    }
    if !patch.ends_with(TRUNCATED_MARKER) {
        patch.push_str(TRUNCATED_MARKER);
    }
    (patch, true)
}

fn patch_is_binary(patch: &str) -> bool {
    patch.lines().any(|line| {
        line == "GIT binary patch"
            || (line.starts_with("Binary files ") && line.ends_with(" differ"))
    })
}

fn patch_has_add_or_delete(patch: &str) -> bool {
    patch
        .lines()
        .any(|line| line.starts_with("new file mode ") || line.starts_with("deleted file mode "))
}

fn quote_git_path(path: &str) -> String {
    let needs_quote = path
        .bytes()
        .any(|byte| byte < 0x20 || byte >= 0x7f || matches!(byte, b'"' | b'\\'));
    if !needs_quote {
        return path.to_owned();
    }
    let mut quoted = String::from("\"");
    for byte in path.bytes() {
        match byte {
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            0x07 => quoted.push_str("\\a"),
            0x08 => quoted.push_str("\\b"),
            0x0c => quoted.push_str("\\f"),
            b'\n' => quoted.push_str("\\n"),
            b'\r' => quoted.push_str("\\r"),
            b'\t' => quoted.push_str("\\t"),
            0x0b => quoted.push_str("\\v"),
            byte if byte < 0x20 || byte >= 0x7f => {
                quoted.push_str(&format!("\\{byte:03o}"));
            }
            byte => quoted.push(byte as char),
        }
    }
    quoted.push('"');
    quoted
}

fn bytes_look_binary(bytes: &[u8], allow_truncated_tail: bool) -> bool {
    if bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0) {
        return true;
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => false,
        Err(error) => !(allow_truncated_tail && error.error_len().is_none()),
    }
}

fn complete_utf8_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => bytes.len(),
    }
}

pub(crate) struct BoundedGitOutput {
    pub(crate) stdout: Vec<u8>,
    pub(crate) truncated: bool,
    pub(crate) status: ExitStatus,
    pub(crate) stderr: Vec<u8>,
}

fn read_bounded_stdout(reader: impl Read, limit: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut output = Vec::new();
    reader.take(limit.saturating_add(1) as u64).read_to_end(&mut output)?;
    let truncated = output.len() > limit;
    Ok((output, truncated))
}

/// A single byte suffices for status checks, even in very large dirty trees.
pub(crate) fn git_has_output(root: &Path, args: &[&str]) -> Result<bool> {
    let result = run_git_bounded(root, args, 0)?;
    if result.truncated {
        return Ok(true);
    }
    anyhow::ensure!(result.status.success(), "git did not complete");
    Ok(false)
}

pub(crate) fn run_git_bounded(
    root: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
) -> Result<BoundedGitOutput> {
    run_git_bounded_with_index_path(root, args, max_stdout_bytes, None)
}

fn run_git_bounded_index(
    root: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
    index: Option<&review_index::ReviewIndex>,
) -> Result<BoundedGitOutput> {
    run_git_bounded_with_index_path(root, args, max_stdout_bytes, index.map(|i| i.path.as_path()))
}

pub(crate) fn run_git_bounded_with_index_path(
    root: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
    index_path: Option<&Path>,
) -> Result<BoundedGitOutput> {
    let mut command = git_base_command(root);
    if let Some(path) = index_path {
        command.env("GIT_INDEX_FILE", path);
    }
    command.args(args);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;
    let stdout = child
        .stdout
        .take()
        .context("failed to capture git stdout")?;
    let mut stderr = child
        .stderr
        .take()
        .context("failed to capture git stderr")?;
    let stderr_thread = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        // Keep diagnostics bounded, but keep draining so warnings cannot break Git's pipe.
        let _ = stderr.by_ref().take(256 * 1024).read_to_end(&mut buffer);
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        buffer
    });
    let read_result = read_bounded_stdout(stdout, max_stdout_bytes);
    let (stdout, truncated) = match read_result {
        Ok(result) => result,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stderr_thread.join();
            return Err(error).with_context(|| format!("failed to read git {}", args.join(" ")));
        }
    };
    if truncated {
        let _ = child.kill();
    }
    let status = child.wait().context("failed to wait for git")?;
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(BoundedGitOutput {
        stdout,
        truncated,
        status,
        stderr,
    })
}

fn command_failure_from_parts(args: &[&str], status: ExitStatus, stderr: &[u8]) -> anyhow::Error {
    let detail = stderr_trim(stderr);
    let code = status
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

fn build_review_diff_args(
    subcommand: &str,
    ignore_whitespace: bool,
    compare_args: &[String],
    pathspecs: &[String],
) -> Vec<String> {
    let mut args = vec![
        "--literal-pathspecs".to_owned(),
        "-c".to_owned(),
        "diff.suppressBlankEmpty=false".to_owned(),
        subcommand.to_owned(),
        "--find-renames".to_owned(),
        "--no-color".to_owned(),
        "--no-ext-diff".to_owned(),
        "--no-textconv".to_owned(),
        "--submodule=short".to_owned(),
        "--src-prefix=a/".to_owned(),
        "--dst-prefix=b/".to_owned(),
    ];
    if subcommand == "show" {
        args.push("--format=".to_owned());
    }
    if ignore_whitespace {
        args.push("-w".to_owned());
    }
    args.extend(compare_args.iter().cloned());
    if !pathspecs.is_empty() {
        args.push("--".to_owned());
        args.extend(pathspecs.iter().cloned());
    }
    args
}

fn run_git_diff_patch(root: &Path, args: &[String], limit: usize) -> Result<(String, bool)> {
    let args_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_git_bounded(root, &args_refs, limit)?;
    if !output.truncated && !output.status.success() {
        return Err(command_failure_from_parts(
            &args_refs,
            output.status,
            &output.stderr,
        ));
    }
    let raw = String::from_utf8_lossy(&output.stdout).into_owned();
    Ok(truncate_patch(raw, output.truncated, limit))
}

fn parse_rename_pair(bytes: &[u8], target: &str) -> Option<(String, String)> {
    let target = target.as_bytes();
    let mut fields = bytes.split(|byte| *byte == 0);
    loop {
        let status = match fields.next() {
            Some(status) => status,
            None => return None,
        };
        if status.is_empty() {
            continue;
        }
        let first = fields.next()?;
        if status
            .first()
            .is_some_and(|kind| matches!(kind, b'R' | b'C'))
        {
            let second = fields.next()?;
            if first == target || second == target {
                return Some((
                    String::from_utf8_lossy(first).into_owned(),
                    String::from_utf8_lossy(second).into_owned(),
                ));
            }
        }
    }
}

fn find_rename_pair(
    root: &Path,
    compare_args: &[String],
    ignore_whitespace: bool,
    target: &str,
) -> Option<(String, String)> {
    let mut args = vec![
        "--literal-pathspecs".to_owned(),
        "-c".to_owned(),
        "diff.suppressBlankEmpty=false".to_owned(),
        "diff".to_owned(),
        "--relative".to_owned(),
        "--name-status".to_owned(),
        "-z".to_owned(),
        "--find-renames".to_owned(),
        "--no-color".to_owned(),
        "--no-ext-diff".to_owned(),
        "--no-textconv".to_owned(),
        "--submodule=short".to_owned(),
    ];
    if ignore_whitespace {
        args.push("-w".to_owned());
    }
    args.extend(compare_args.iter().cloned());
    let args_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_git_bounded(root, &args_refs, DIFF_METADATA_MAX_BYTES).ok()?;
    if output.truncated || !output.status.success() {
        return None;
    }
    parse_rename_pair(&output.stdout, target)
}

fn path_is_tracked(root: &Path, rel_path: &str) -> bool {
    git_succeeds(
        root,
        &[
            "--literal-pathspecs",
            "ls-files",
            "--error-unmatch",
            "--",
            rel_path,
        ],
    )
}

fn untracked_preview(root: &Path, rel_path: &str) -> Result<GitFilePatch> {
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

    let limit = MAX_FILE_PATCH_BYTES as u64 + 1;
    let mut bytes = Vec::new();
    fs::File::open(&resolved)
        .with_context(|| format!("failed to open {rel_path}"))?
        .take(limit)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read {rel_path}"))?;
    let size_truncated = metadata.len() > bytes.len() as u64;

    if bytes_look_binary(&bytes, size_truncated) {
        let old_header = quote_git_path("/dev/null");
        let new_header = quote_git_path(&format!("b/{rel_path}"));
        return Ok(GitFilePatch {
            path: rel_path.to_owned(),
            staged: false,
            patch: format!("Binary files {old_header} and {new_header} differ\n"),
            truncated: false,
            binary: true,
        });
    }

    let text_end = if size_truncated {
        complete_utf8_prefix_len(&bytes)
    } else {
        bytes.len()
    };
    let text = String::from_utf8_lossy(&bytes[..text_end]).into_owned();
    let old_header = quote_git_path(&format!("a/{rel_path}"));
    let new_header = quote_git_path(&format!("b/{rel_path}"));
    let mut patch = format!(
        "diff --git {old_header} {new_header}\nnew file mode 100644\n--- /dev/null\n+++ {new_header}\n"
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
    let (patch, truncated) = truncate_patch(patch, size_truncated, MAX_FILE_PATCH_BYTES);
    Ok(GitFilePatch {
        path: rel_path.to_owned(),
        staged: false,
        patch,
        truncated,
        binary: false,
    })
}

fn apply_rename_pair_patch(
    root: &Path,
    subcommand: &str,
    ignore_whitespace: bool,
    compare_args: &[String],
    target: &str,
    patch: &mut String,
    truncated: &mut bool,
) {
    if !patch_has_add_or_delete(patch) {
        return;
    }
    let Some((old_path, new_path)) =
        find_rename_pair(root, compare_args, ignore_whitespace, target)
    else {
        return;
    };
    let mut pathspecs = vec![old_path];
    if pathspecs[0] != new_path {
        pathspecs.push(new_path);
    }
    let args = build_review_diff_args(subcommand, ignore_whitespace, compare_args, &pathspecs);
    if let Ok((next_patch, next_truncated)) = run_git_diff_patch(root, &args, MAX_FILE_PATCH_BYTES)
        && (!next_patch.is_empty() || patch.is_empty())
    {
        *patch = next_patch;
        *truncated = next_truncated;
    }
}

/// Return the unified diff for a single file, staged or unstaged. Untracked files return a
/// preview patch; binary files are flagged, and patches past 1 MiB are truncated cleanly.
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

    let compare_args: Vec<String> = if staged {
        vec!["--cached".to_owned()]
    } else {
        Vec::new()
    };
    let pathspecs = vec![normalized.clone()];
    let args = build_review_diff_args("diff", false, &compare_args, &pathspecs);
    let (mut patch, mut truncated) = run_git_diff_patch(root, &args, MAX_FILE_PATCH_BYTES)?;
    apply_rename_pair_patch(
        root,
        "diff",
        false,
        &compare_args,
        &normalized,
        &mut patch,
        &mut truncated,
    );
    if !patch.is_empty() {
        let binary = patch_is_binary(&patch);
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
    if path_is_tracked(root, &normalized) {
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

/// Stage all working-tree changes (`git add -A`).
pub fn git_stage_all(root_path: impl AsRef<Path>) -> Result<()> {
    let root = root_path.as_ref();
    let result = run_git_stdout(root, &["add", "-A"]).map(|_| ());
    cache::invalidate_vcs_cache(root);
    result
}

/// Stage one workspace-relative file.
pub fn git_stage_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<()> {
    let normalized = normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let root = root_path.as_ref();
    let result =
        run_git_stdout(root, &["--literal-pathspecs", "add", "--", normalized.as_str()])
            .map(|_| ());
    cache::invalidate_vcs_cache(root);
    result
}

/// Unstage one workspace-relative file.
pub fn git_unstage_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<()> {
    let normalized = normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let root = root_path.as_ref();
    let result = if git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]) {
        run_git_stdout(root, &["--literal-pathspecs", "reset", "-q", "HEAD", "--", normalized.as_str()]).map(|_| ())
    } else {
        run_git_stdout(root, &["--literal-pathspecs", "rm", "--cached", "-q", "--", normalized.as_str()]).map(|_| ())
    };
    cache::invalidate_vcs_cache(root);
    result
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

    let git = |args: &[&str]| {
        run_git_stdout(root, args)
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))
    };
    let path = normalized.as_str();
    let indexed = !git(&["--literal-pathspecs", "ls-files", "-z", "--", path])?.is_empty();
    let head = run_git_output(root, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !head.status.success() && head.status.code() != Some(1) {
        return Err(WorkspaceBackendError::CommandFailed(stderr_trim(&head.stderr)));
    }
    // A staged deletion is absent from the index. Check the tree independently.
    // Never interpret a failed restore as permission to delete a working file.
    if head.status.success() && (indexed ||
        !git(&["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", path])?.is_empty())
    {
        git(&["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", path])?;
    } else {
        if indexed {
            git(&["--literal-pathspecs", "rm", "--cached", "-q", "--", path])?;
        }
        remove_discard_target(&target)?;
    }

    cache::invalidate_vcs_cache(root);
    git_status(root).map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))
}

/// Fold a ref-name query the way upstream `foldRefSearchText` does: lowercase, then turn
/// context-sensitive final sigma into standard sigma so `ΟΣ` and `οσ` compare equal.
fn fold_ref_search_text(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .map(|ch| if ch == 'ς' { 'σ' } else { ch })
        .collect()
}

// Normalize before case folding, preserving the separate literal match for reordered marks.
fn decompose_ref_search_text(value: &str) -> String {
    fold_ref_search_text(&value.nfd().collect::<String>())
}

/// Precomputed matcher mirroring upstream `refSearchMatcher`: lowercase/sigma folding first, then
/// either literal or canonical-decomposition substring matching for non-ASCII names.
struct RefSearchMatcher {
    literal: String,
    decomposed: String,
    ascii_folds: Vec<String>,
}

impl RefSearchMatcher {
    fn new(query: &str) -> Self {
        let literal = fold_ref_search_text(query);
        let decomposed = decompose_ref_search_text(query);
        let mut ascii_folds = Vec::new();
        for fold in [&literal, &decomposed] {
            if fold.is_ascii() && !ascii_folds.iter().any(|existing| existing == fold) {
                ascii_folds.push(fold.clone());
            }
        }
        Self {
            literal,
            decomposed,
            ascii_folds,
        }
    }

    fn matches(&self, name: &str) -> bool {
        if name.is_ascii() {
            if self.ascii_folds.is_empty() {
                return false;
            }
            let lower = name.to_ascii_lowercase();
            return self.ascii_folds.iter().any(|fold| lower.contains(fold));
        }
        let folded = fold_ref_search_text(name);
        folded.contains(&self.literal)
            || decompose_ref_search_text(name).contains(&self.decomposed)
    }
}

fn list_remote_names(root: &Path) -> Vec<String> {
    let Ok(output) = run_git_output(root, &["remote"]) else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn resolve_remote_default_branch(root: &Path, remote_name: &str) -> Option<String> {
    let head_ref = format!("refs/remotes/{remote_name}/HEAD");
    let output = run_git_output(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            &head_ref,
        ],
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let target = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let prefix = format!("refs/remotes/{remote_name}/");
    let branch = target.strip_prefix(&prefix)?;
    if branch.is_empty() || branch == "HEAD" {
        None
    } else {
        Some(branch.to_owned())
    }
}

fn resolve_default_branch(
    root: &Path,
    remote_names_in_order: &[String],
) -> (Option<String>, String) {
    let origin_default = resolve_remote_default_branch(root, "origin");
    let fallback_remote =
        if origin_default.is_none() && !remote_names_in_order.iter().any(|name| name == "origin") {
            remote_names_in_order.first().cloned()
        } else {
            None
        };
    let default_branch = match origin_default {
        Some(branch) => Some(branch),
        None => fallback_remote
            .as_deref()
            .and_then(|remote_name| resolve_remote_default_branch(root, remote_name)),
    };
    let default_remote_name = fallback_remote.unwrap_or_else(|| "origin".to_owned());
    (default_branch, default_remote_name)
}

fn parse_remote_ref_with_remote_names<'a>(
    remote_ref: &'a str,
    remote_names_by_length: &[String],
) -> Option<(String, &'a str)> {
    for remote_name in remote_names_by_length {
        let Some(rest) = remote_ref
            .strip_prefix(remote_name.as_str())
            .and_then(|rest| rest.strip_prefix('/'))
        else {
            continue;
        };
        if rest.is_empty() {
            return None;
        }
        return Some((remote_name.clone(), rest));
    }
    None
}

fn derive_local_branch_name_from_remote_ref(remote_ref: &str) -> Option<&str> {
    let (_, local_branch) = remote_ref.split_once('/')?;
    if local_branch.is_empty() {
        None
    } else {
        Some(local_branch)
    }
}

// A detached checkout owns no branch except while Git is rebasing or
// bisecting. Resolve its private administrative directory, including linked
// worktrees, without interpreting the operation's start ref as a revision.
fn operation_branch(path: &Path) -> Option<String> {
    let dot_git = path.join(".git");
    let dir = if dot_git.is_file() {
        let pointer = fs::read_to_string(dot_git).ok()?;
        path.join(pointer.trim_end_matches(['\r', '\n']).strip_prefix("gitdir: ")?)
    } else {
        dot_git
    };
    for state in ["rebase-merge", "rebase-apply"] {
        if let Ok(name) = fs::read_to_string(dir.join(state).join("head-name"))
            && let Some(branch) = name.trim().strip_prefix("refs/heads/")
        {
            return Some(branch.to_owned());
        }
    }
    let start = fs::read_to_string(dir.join("BISECT_START")).ok()?;
    let branch = start.trim();
    (!branch.is_empty()).then(|| branch.to_owned())
}

fn branch_worktrees(root: &Path) -> Result<HashMap<String, String>, WorkspaceBackendError> {
    let args = ["worktree", "list", "--porcelain", "-z"];
    let output = run_git_output(root, &args)
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !output.status.success() {
        return Err(WorkspaceBackendError::CommandFailed(command_failure(&args, &output).to_string()));
    }
    let mut paths = HashMap::new();
    let mut checkout = None;
    for field in String::from_utf8_lossy(&output.stdout).split('\0') {
        if let Some(path) = field.strip_prefix("worktree ") {
            checkout = Some(path);
        } else if field.is_empty() {
            checkout = None;
        } else if let Some(path) = checkout {
            if let Some(name) = field.strip_prefix("branch refs/heads/") {
                if Path::new(path).is_dir() {
                    paths.insert(name.to_owned(), path.to_owned());
                }
            } else if field == "detached"
                && let Some(name) = operation_branch(Path::new(path))
            {
                paths.insert(name, path.to_owned());
            }
        }
    }
    Ok(paths)
}

/// List local Git branches with current/upstream/head information.
pub fn git_list_branches(root: &Path) -> Result<GitBranchesSnapshot, WorkspaceBackendError> {
    git_list_branches_paged(root, GitRefKind::Local, None, 0, 0, false, false)
}

/// List local (and optionally remote) Git branches, filtered by a case-insensitive substring.
pub fn git_list_branches_filtered(
    root: &Path,
    include_remotes: bool,
    query: Option<&str>,
) -> Result<GitBranchesSnapshot, WorkspaceBackendError> {
    let ref_kind = if include_remotes {
        GitRefKind::All
    } else {
        GitRefKind::Local
    };
    git_list_branches_paged(root, ref_kind, query, 0, 0, false, false)
}

/// List Git branches filtered by [`GitRefKind`], optional case-insensitive Unicode substring query,
/// cursor/limit pagination (`limit == 0` returns all remaining refs), and optional matching remote
/// refs when `ref_kind == GitRefKind::Local` with a query.
///
/// Uses the pure-Rust Git ref/config/worktree fast path on cold reads and caches the raw ref
/// snapshot in a bounded, `inotify`-invalidated cache on Linux. When `refresh` is `true`, bypasses
/// the cache and re-reads local refs without fetching from remotes.
pub fn git_list_branches_paged(
    root: &Path,
    ref_kind: GitRefKind,
    query: Option<&str>,
    cursor: usize,
    limit: usize,
    refresh: bool,
    include_matching_remote_refs: bool,
) -> Result<GitBranchesSnapshot, WorkspaceBackendError> {
    let raw = cache::get_or_build_branches(root, refresh, read_raw_branches)?;
    Ok(filter_and_page_branches(
        &raw,
        ref_kind,
        query,
        cursor,
        limit,
        include_matching_remote_refs,
    ))
}

fn read_raw_branches(
    root: &Path,
    layout_lookup: fast_refs::FastLookup<Option<fast_refs::RepoLayout>>,
) -> Result<cache::RawBranchesSnapshot, WorkspaceBackendError> {
    let fast_repo = match layout_lookup {
        fast_refs::FastLookup::Value(None) => {
            return Ok(cache::RawBranchesSnapshot {
                refs_revision: 0,
                is_repo: false,
                has_primary_remote: false,
                is_at_repository_root: None,
                current: None,
                locals: Vec::new(),
                remotes: Vec::new(),
            });
        }
        fast_refs::FastLookup::Value(Some(layout)) => {
            match fast_refs::read_repo_snapshot_for_layout(layout) {
                fast_refs::FastLookup::Value(snap) => Some(snap),
                fast_refs::FastLookup::Fallback => None,
            }
        }
        fast_refs::FastLookup::Fallback => None,
    };

    let is_at_repository_root = if let Some(ref repo) = fast_repo {
        Some(repo.layout.is_at_repository_root)
    } else {
        let probe_args = ["rev-parse", "--show-prefix", "--is-inside-work-tree"];
        let probe = git_base_command(root)
            .env("LC_ALL", "C")
            .args(probe_args)
            .output()
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        if !probe.status.success() {
            if stderr_trim(&probe.stderr).starts_with("fatal: not a git repository") {
                return Ok(cache::RawBranchesSnapshot {
                    refs_revision: 0,
                    is_repo: false,
                    has_primary_remote: false,
                    is_at_repository_root: None,
                    current: None,
                    locals: Vec::new(),
                    remotes: Vec::new(),
                });
            }
            return Err(WorkspaceBackendError::CommandFailed(
                command_failure(&probe_args, &probe).to_string(),
            ));
        }
        probe
            .stdout
            .strip_suffix(b"true\n")
            .map(|prefix| prefix == b"\n")
    };

    let worktrees = if let Some(ref repo) = fast_repo {
        match repo.list_worktrees() {
            fast_refs::FastLookup::Value(map) => map,
            fast_refs::FastLookup::Fallback => branch_worktrees(root)?,
        }
    } else {
        branch_worktrees(root)?
    };
    let remote_names_in_order = if let Some(ref repo) = fast_repo {
        repo.config.remotes.clone()
    } else {
        list_remote_names(root)
    };
    let mut remote_names_by_length = remote_names_in_order.clone();
    remote_names_by_length
        .sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    let (default_branch, default_remote_name) = if let Some(ref repo) = fast_repo {
        match repo.resolve_default_branch() {
            fast_refs::FastLookup::Value(val) => val,
            fast_refs::FastLookup::Fallback => resolve_default_branch(root, &remote_names_in_order),
        }
    } else {
        resolve_default_branch(root, &remote_names_in_order)
    };

    let current = if let Some(ref repo) = fast_repo {
        match repo.read_head() {
            fast_refs::FastLookup::Value(fast_refs::HeadTarget::Branch { name, .. }) => Some(name),
            fast_refs::FastLookup::Value(fast_refs::HeadTarget::Detached) => None,
            fast_refs::FastLookup::Fallback => current_branch(root),
        }
    } else {
        current_branch(root)
    };

    // Unborn repository with zero refs needs zero `git` subprocesses.
    if fast_repo
        .as_ref()
        .is_some_and(|repo| !repo.has_any_branch_or_remote_ref())
    {
        let refs_revision = u64::from_str_radix(&sha256_hex(&[])[..13], 16)
            .expect("13 hex digits fit in 52 bits");
        return Ok(cache::RawBranchesSnapshot {
            refs_revision,
            is_repo: true,
            has_primary_remote: !remote_names_in_order.is_empty(),
            is_at_repository_root,
            current,
            locals: Vec::new(),
            remotes: Vec::new(),
        });
    }

    let args = [
        "for-each-ref",
        "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream:short)%09%(objectname)",
        "refs/heads",
        "refs/remotes",
    ];
    let output = run_git_output(root, &args)
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !output.status.success() {
        return Err(WorkspaceBackendError::CommandFailed(
            command_failure(&args, &output).to_string(),
        ));
    }

    // Include shadowed and off-page tracking refs. Reuse the existing read, even
    // for local-only status, so an update need not change HEAD or ahead/behind.
    let refs_revision = u64::from_str_radix(&sha256_hex(&output.stdout)[..13], 16)
        .expect("13 hex digits fit in 52 bits");
    let mut locals = Vec::new();
    let mut remotes = Vec::new();
    let mut seen_locals = HashSet::new();
    let mut seen_remotes = HashSet::new();

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() != 5 {
            continue;
        }
        let full_ref = fields[0];
        if full_ref.is_empty() || !fields[2].trim().is_empty() {
            continue;
        }
        let last_commit = fields[1].trim().parse::<i64>().unwrap_or(0);
        let upstream = fields
            .get(3)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let head_sha = fields
            .get(4)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);

        if let Some(name) = full_ref.strip_prefix("refs/heads/") {
            if name.is_empty() || !seen_locals.insert(name.to_owned()) {
                continue;
            }
            locals.push(cache::RawBranchEntry {
                info: GitBranchInfo {
                    name: name.to_owned(),
                    current: current.as_deref() == Some(name),
                    upstream_ref: upstream,
                    is_default: default_branch.as_deref() == Some(name),
                    worktree_path: worktrees.get(name).cloned(),
                    head_sha,
                    is_remote: false,
                    remote_name: None,
                },
                last_commit,
            });
            continue;
        }

        let Some(remote_ref) = full_ref.strip_prefix("refs/remotes/") else {
            continue;
        };
        if remote_ref.is_empty() || remote_ref == "HEAD" || remote_ref.ends_with("/HEAD") {
            continue;
        }
        if !seen_remotes.insert(remote_ref.to_owned()) {
            continue;
        }
        let (remote_name, branch_name) =
            match parse_remote_ref_with_remote_names(remote_ref, &remote_names_by_length) {
                Some((remote_name, branch_name)) => (Some(remote_name), branch_name.to_owned()),
                None => {
                    // Like upstream, an unconfigured remote leaves remoteName absent while the
                    // branch portion still falls back to the text after the first slash.
                    let parsed_branch = remote_ref
                        .split_once('/')
                        .map(|(_, branch)| branch)
                        .filter(|branch| !branch.is_empty())
                        .unwrap_or(remote_ref)
                        .to_owned();
                    (None, parsed_branch)
                }
            };
        let is_default = default_branch.as_deref() == Some(branch_name.as_str())
            && remote_name.as_deref() == Some(default_remote_name.as_str());
        remotes.push(cache::RawBranchEntry {
            info: GitBranchInfo {
                name: remote_ref.to_owned(),
                current: false,
                upstream_ref: None,
                is_default,
                worktree_path: None,
                head_sha,
                is_remote: true,
                remote_name,
            },
            last_commit,
        });
    }

    locals.sort_by(|left, right| {
        right
            .last_commit
            .cmp(&left.last_commit)
            .then_with(|| left.info.name.cmp(&right.info.name))
    });
    remotes.sort_by(|left, right| {
        right
            .last_commit
            .cmp(&left.last_commit)
            .then_with(|| left.info.name.cmp(&right.info.name))
    });

    Ok(cache::RawBranchesSnapshot {
        refs_revision,
        is_repo: true,
        has_primary_remote: !remote_names_in_order.is_empty(),
        is_at_repository_root,
        current,
        locals,
        remotes,
    })
}

fn filter_and_page_branches(
    raw: &cache::RawBranchesSnapshot,
    ref_kind: GitRefKind,
    query: Option<&str>,
    cursor: usize,
    limit: usize,
    include_matching_remote_refs: bool,
) -> GitBranchesSnapshot {
    if !raw.is_repo {
        return GitBranchesSnapshot {
            refs_revision: 0,
            is_repo: false,
            has_primary_remote: false,
            is_at_repository_root: None,
            current: None,
            branches: Vec::new(),
            has_more: false,
            next_cursor: None,
            total_count: 0,
        };
    }

    let trimmed_query = query.map(str::trim).filter(|value| !value.is_empty());
    let query_matcher = trimmed_query.map(RefSearchMatcher::new);
    let include_remotes = match ref_kind {
        GitRefKind::Local => include_matching_remote_refs && query_matcher.is_some(),
        GitRefKind::All | GitRefKind::Remote => true,
    };

    let local_names: HashSet<&str> = raw
        .locals
        .iter()
        .map(|entry| entry.info.name.as_str())
        .collect();

    let mut current_locals = Vec::new();
    let mut default_locals = Vec::new();
    let mut other_locals = Vec::new();
    for entry in &raw.locals {
        if entry.info.current {
            current_locals.push(&entry.info);
        } else if entry.info.is_default {
            default_locals.push(&entry.info);
        } else {
            other_locals.push(&entry.info);
        }
    }

    let mut default_remotes = Vec::new();
    let mut other_remotes = Vec::new();
    if include_remotes {
        let remote_only_view = !include_matching_remote_refs && ref_kind == GitRefKind::Remote;
        for entry in &raw.remotes {
            if !include_matching_remote_refs {
                let exact_local_collision =
                    !remote_only_view && local_names.contains(entry.info.name.as_str());
                let shadowed_origin = entry.info.is_remote
                    && entry.info.remote_name.as_deref() == Some("origin")
                    && derive_local_branch_name_from_remote_ref(&entry.info.name)
                        .is_some_and(|local_branch| local_names.contains(local_branch));
                if exact_local_collision || shadowed_origin {
                    continue;
                }
            }
            if entry.info.is_default {
                default_remotes.push(&entry.info);
            } else {
                other_remotes.push(&entry.info);
            }
        }
    }

    let segments: Vec<Vec<&GitBranchInfo>> = match ref_kind {
        GitRefKind::Local if include_remotes => {
            vec![
                current_locals,
                default_locals,
                other_locals,
                default_remotes,
                other_remotes,
            ]
        }
        GitRefKind::Local => vec![current_locals, default_locals, other_locals],
        GitRefKind::Remote => vec![default_remotes, other_remotes],
        GitRefKind::All => vec![
            current_locals,
            default_locals,
            default_remotes,
            other_locals,
            other_remotes,
        ],
    };

    let mut branches = Vec::new();
    for info in segments.into_iter().flatten() {
        if let Some(matcher) = query_matcher.as_ref()
            && !matcher.matches(&info.name)
        {
            continue;
        }
        branches.push(info.clone());
    }

    let total_count = branches.len();
    let start = cursor.min(total_count);
    let end = if limit == 0 {
        total_count
    } else {
        start.saturating_add(limit).min(total_count)
    };
    let has_more = end < total_count;
    let next_cursor = if has_more { Some(end) } else { None };
    let branches = branches.into_iter().skip(start).take(end - start).collect();

    GitBranchesSnapshot {
        refs_revision: raw.refs_revision,
        is_repo: true,
        has_primary_remote: raw.has_primary_remote,
        is_at_repository_root: raw.is_at_repository_root,
        current: raw.current.clone(),
        branches,
        has_more,
        next_cursor,
        total_count,
    }
}

/// Classify a Git stderr message into a structured [`GitActionErrorKind`].
pub fn classify_git_error(stderr: &str) -> GitActionErrorKind {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("not a git repository") {
        GitActionErrorKind::NotAGitRepo
    } else if lower.contains("pre-commit")
        || lower.contains("pre-push")
        || lower.contains("commit-msg")
        || lower.contains("hook declined")
        || lower.contains("hook failed")
        || lower.contains("husky -")
        || lower.contains("running hook")
    {
        GitActionErrorKind::HookFailed
    } else if lower.contains("nothing to commit")
        || lower.contains("nothing staged to commit")
        || lower.contains("no changes added to commit")
    {
        GitActionErrorKind::NothingToCommit
    } else if lower.contains("no upstream branch")
        || lower.contains("has no upstream branch")
        || lower.contains("no tracking information")
        || lower.contains("does not have any upstream")
        || lower.contains("no configured push destination")
    {
        GitActionErrorKind::NoUpstream
    } else if lower.contains("non-fast-forward")
        || lower.contains("fetch first")
        || lower.contains("failed to push some refs")
        || lower.contains("remote rejected")
        || lower.contains("[rejected]")
        || lower.contains("protected branch")
        || lower.contains("permission denied")
        || lower.contains("authentication failed")
        || lower.contains("could not read from remote")
        || lower.contains("repository not found")
    {
        GitActionErrorKind::RemoteRejected
    } else {
        GitActionErrorKind::Other
    }
}

fn is_git_worktree(root: &Path) -> bool {
    let Ok(output) = run_git_output(root, &["rev-parse", "--is-inside-work-tree"]) else {
        return false;
    };
    output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "true"
}

pub(crate) fn primary_remote(root: &Path) -> Option<String> {
    if git_succeeds(root, &["remote", "get-url", "origin"]) {
        return Some("origin".to_owned());
    }
    let output = run_git_output(root, &["remote"]).ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|name| !name.is_empty())
        .map(str::to_owned)
}

/// Inspects a project directory's primary Git remote URL (credential-redacted)
/// and default branch for cross-server cloning.
pub fn git_remote_info(root_path: impl AsRef<Path>) -> ProjectGitRemoteInfo {
    let root = root_path.as_ref();
    if !is_git_worktree(root) {
        return ProjectGitRemoteInfo {
            is_git_repo: false,
            remote_name: None,
            remote_url: None,
            default_branch: None,
        };
    }
    let remote_name = primary_remote(root);
    let (remote_url, default_branch) = match remote_name.as_deref() {
        Some(name) => {
            let url = run_git_stdout(root, &["remote", "get-url", name])
                .ok()
                .map(|raw| raw.trim().to_owned())
                .filter(|raw| !raw.is_empty())
                .map(|raw| crate::clone::redact_clone_url(&raw));
            let branch = resolve_remote_default_branch(root, name);
            (url, branch)
        }
        None => (None, None),
    };
    ProjectGitRemoteInfo {
        is_git_repo: true,
        remote_name,
        remote_url,
        default_branch,
    }
}

fn validate_git_ref_arg(reference: &str, label: &str) -> Result<String> {
    let trimmed = reference.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        bail!("invalid {label}: {reference}");
    }
    Ok(trimmed.to_owned())
}

/// Initialize a Git repository inside `root_path`.
pub fn git_init(root_path: impl AsRef<Path>) -> Result<GitOperationResult> {
    let root = root_path.as_ref();
    let output = run_git_output(root, &["init"])?;
    cache::invalidate_vcs_cache(root);
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = stderr_trim(&output.stderr);
    let ok = output.status.success();
    let branch = if ok { current_branch(root) } else { None };
    let commit = if ok { current_head(root) } else { None };
    let error_kind = if ok {
        None
    } else {
        Some(classify_git_error(&stderr))
    };
    let summary = if ok {
        if !stdout.is_empty() {
            stdout.lines().next().unwrap_or("Initialized Git repository.").to_owned()
        } else {
            "Initialized Git repository.".to_owned()
        }
    } else if !stderr.is_empty() {
        stderr.lines().next().unwrap_or("git init failed").to_owned()
    } else {
        "git init failed".to_owned()
    };
    Ok(GitOperationResult {
        ok,
        summary,
        stdout,
        stderr,
        error_kind,
        branch,
        commit,
    })
}

fn git_error_summary(stderr: &str, fallback: &str) -> String {
    if let Some(line) = stderr.lines().find(|line| {
        let lower = line.trim().to_ascii_lowercase();
        lower.starts_with("fatal:") || lower.starts_with("error:") || lower.starts_with("! [")
    }) {
        return line.trim().to_owned();
    }
    stderr
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_owned())
        .unwrap_or_else(|| fallback.to_owned())
}

/// Pull changes from the configured upstream branch.
pub fn git_pull(root_path: impl AsRef<Path>) -> Result<GitOperationResult> {
    let root = root_path.as_ref();
    if !is_git_worktree(root) {
        return Ok(GitOperationResult {
            ok: false,
            summary: format!("{} is not a git repository", root.display()),
            stdout: String::new(),
            stderr: format!("fatal: not a git repository: {}", root.display()),
            error_kind: Some(GitActionErrorKind::NotAGitRepo),
            branch: None,
            commit: None,
        });
    }
    let output = run_git_output(root, &["pull", "--no-rebase", "--no-edit"])?;
    cache::invalidate_vcs_cache(root);
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = stderr_trim(&output.stderr);
    let ok = output.status.success();
    let branch = current_branch(root);
    let commit = current_head(root);
    let error_kind = if ok {
        None
    } else {
        Some(classify_git_error(&stderr))
    };
    let summary = if ok {
        if !stdout.is_empty() {
            stdout.lines().next().unwrap_or("Pull completed.").to_owned()
        } else {
            "Already up to date.".to_owned()
        }
    } else {
        git_error_summary(&stderr, "git pull failed")
    };
    Ok(GitOperationResult {
        ok,
        summary,
        stdout,
        stderr,
        error_kind,
        branch,
        commit,
    })
}

/// Push the current branch to its upstream (optionally setting upstream first).
pub fn git_push(root_path: impl AsRef<Path>, set_upstream: bool) -> Result<GitOperationResult> {
    push_branch(root_path.as_ref(), set_upstream, None)
}

pub(crate) fn push_branch(root: &Path, set_upstream: bool, pr_head: Option<&str>) -> Result<GitOperationResult> {
    if !is_git_worktree(root) {
        return Ok(GitOperationResult {
            ok: false,
            summary: format!("{} is not a git repository", root.display()),
            stdout: String::new(),
            stderr: format!("fatal: not a git repository: {}", root.display()),
            error_kind: Some(GitActionErrorKind::NotAGitRepo),
            branch: None,
            commit: None,
        });
    }
    let branch = current_branch(root);
    let commit = current_head(root);
    let owned_args: Vec<String> = if set_upstream || pr_head.is_some() {
        let Some(ref branch_name) = branch else {
            return Ok(GitOperationResult {
                ok: false,
                summary: "Cannot set upstream on a detached HEAD.".to_owned(),
                stdout: String::new(),
                stderr: "HEAD is detached; checkout a branch before pushing.".to_owned(),
                error_kind: Some(GitActionErrorKind::NoUpstream),
                branch: None,
                commit,
            });
        };
        let Some(remote) = primary_remote(root) else {
            return Ok(GitOperationResult {
                ok: false,
                summary: "No configured git remote to push to.".to_owned(),
                stdout: String::new(),
                stderr: "No configured push destination.".to_owned(),
                error_kind: Some(GitActionErrorKind::NoUpstream),
                branch,
                commit,
            });
        };
        let mut args = vec!["push".to_owned()];
        if let Some(head) = pr_head {
            if head != branch_name {
                bail!("Branch changed before pull request push.");
            }
            // Never redirect a configured fork push to the primary remote.
            for key in [format!("branch.{head}.pushRemote"), "remote.pushDefault".into(), format!("branch.{head}.remote")] {
                if let Ok(configured) = run_git_stdout(root, &["config", "--get", &key]) {
                    if configured != remote {
                        bail!("Push remote differs from the pull request remote. Review the remotes before continuing.");
                    }
                    break;
                }
            }
        }
        if set_upstream || upstream_ref(root).is_none() {
            args.push("--set-upstream".into());
        }
        args.extend(["--".into(), remote, format!("refs/heads/{branch_name}:refs/heads/{branch_name}")]);
        args
    } else {
        vec!["push".to_owned()]
    };
    let args: Vec<&str> = owned_args.iter().map(String::as_str).collect();
    let output = run_git_output(root, &args)?;
    cache::invalidate_vcs_cache(root);
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = stderr_trim(&output.stderr);
    let ok = output.status.success();
    let error_kind = if ok {
        None
    } else {
        Some(classify_git_error(&stderr))
    };
    let summary = if ok {
        if set_upstream {
            format!(
                "Pushed and set upstream for {}.",
                branch.as_deref().unwrap_or("branch")
            )
        } else if !stderr.is_empty() {
            stderr
                .lines()
                .last()
                .unwrap_or("Push completed.")
                .to_owned()
        } else if !stdout.is_empty() {
            stdout.lines().last().unwrap_or("Push completed.").to_owned()
        } else {
            "Push completed.".to_owned()
        }
    } else {
        git_error_summary(&stderr, "git push failed")
    };
    Ok(GitOperationResult {
        ok,
        summary,
        stdout,
        stderr,
        error_kind,
        branch,
        commit,
    })
}

fn detect_default_base_ref(root: &Path) -> Option<String> {
    if let Ok(output) = run_git_output(root, &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
        && output.status.success()
    {
        let full = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if let Some(short) = full.strip_prefix("refs/remotes/") {
            let spec = format!("{short}^{{commit}}");
            if git_succeeds(root, &["rev-parse", "--verify", "--quiet", &spec]) {
                return Some(short.to_owned());
            }
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        let spec = format!("{candidate}^{{commit}}");
        if git_succeeds(root, &["rev-parse", "--verify", "--quiet", &spec]) {
            return Some(candidate.to_owned());
        }
    }
    None
}

/// List commits on the current branch relative to its detected base ref, falling back to recent
/// HEAD commits when on (or not ahead of) the base branch.
pub fn git_list_branch_commits(
    root_path: impl AsRef<Path>,
    limit: usize,
) -> Result<GitCommitsSnapshot> {
    let root = root_path.as_ref();
    let limit = limit.clamp(1, 200);
    let branch = current_branch(root);
    let base_ref = detect_default_base_ref(root);
    if current_head(root).is_none() {
        return Ok(GitCommitsSnapshot {
            branch,
            base_ref,
            commits: Vec::new(),
        });
    }

    let range_arg = base_ref.as_deref().and_then(|base| {
        let on_same_branch = branch
            .as_deref()
            .is_some_and(|b| base == b || base == format!("origin/{b}"));
        if on_same_branch {
            return None;
        }
        let range = format!("{base}..HEAD");
        let count = run_git_stdout(root, &["rev-list", "--count", &range])
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        if count > 0 { Some(range) } else { None }
    });

    let limit_str = limit.to_string();
    let mut args = vec![
        "log",
        "-n",
        limit_str.as_str(),
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI",
    ];
    if let Some(ref range) = range_arg {
        args.push(range.as_str());
    } else {
        args.push("HEAD");
    }

    let output = run_git_output(root, &args)?;
    if !output.status.success() {
        return Err(command_failure(&args, &output));
    }

    let mut commits = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 5 {
            continue;
        }
        commits.push(GitCommitSummary {
            sha: parts[0].to_owned(),
            short_sha: parts[1].to_owned(),
            subject: parts[2].to_owned(),
            author: parts[3].to_owned(),
            committed_at: parts[4].to_owned(),
        });
    }

    Ok(GitCommitsSnapshot {
        branch,
        base_ref,
        commits,
    })
}

/// Produce a unified diff for the requested [`GitDiffScope`], supporting optional whitespace
/// ignoring (`-w`), file scoping, branch merge-base comparisons, commits (including root commits),
/// and checkpoint refs.
pub fn git_diff_scoped(
    root_path: impl AsRef<Path>,
    scope: GitDiffScope,
    target_ref: Option<&str>,
    base_ref: Option<&str>,
    path: Option<&str>,
    ignore_whitespace: bool,
) -> Result<VcsDiffSnapshot> {
    review_diff(
        root_path.as_ref(),
        scope,
        target_ref,
        base_ref,
        path,
        ignore_whitespace,
        ReviewMode::Patch,
    )
}

enum ReviewMode { Patch, Metadata { fingerprints: bool, tracked_only: bool } }

mod cache;
pub(crate) mod fast_refs;
mod review_index;

pub(crate) use cache::invalidate_vcs_cache;

mod metadata;
pub use metadata::{git_diff_group, git_review_file_contents};

mod readonly;
pub use readonly::{
    DEFAULT_READONLY_DIFF_MAX_BYTES, DEFAULT_READONLY_LOG_LIMIT, DEFAULT_READONLY_LOG_MAX_BYTES,
    DEFAULT_READONLY_STATUS_MAX_FILES, MAX_READONLY_DIFF_MAX_BYTES, MAX_READONLY_LOG_LIMIT,
    MAX_READONLY_LOG_MAX_BYTES, MAX_READONLY_STATUS_MAX_FILES, MIN_READONLY_DIFF_MAX_BYTES,
    MIN_READONLY_LOG_MAX_BYTES, ReadOnlyGitDiff, ReadOnlyGitDiffRequest, ReadOnlyGitLog,
    ReadOnlyGitLogRequest, ReadOnlyGitStatus, ReadOnlyGitStatusCounts, readonly_git_diff,
    readonly_git_log, readonly_git_status, validate_readonly_git_ref, validate_readonly_repo_path,
};

/// List changes without generating a patch, including untracked files in mutable scopes.
pub fn git_diff_metadata(
    root: impl AsRef<Path>,
    scope: GitDiffScope,
    target_ref: Option<&str>,
    base_ref: Option<&str>,
    ignore_whitespace: bool,
    include_file_fingerprints: bool,
) -> Result<VcsDiffSnapshot> {
    review_metadata(root.as_ref(), scope, target_ref, base_ref, ignore_whitespace, include_file_fingerprints, false)
}

pub fn review_metadata(
    root: &Path, scope: GitDiffScope, target_ref: Option<&str>, base_ref: Option<&str>,
    ignore_whitespace: bool, include_file_fingerprints: bool, tracked_only: bool,
) -> Result<VcsDiffSnapshot> {
    review_diff(
        root.as_ref(),
        scope,
        target_ref,
        base_ref,
        None,
        ignore_whitespace,
        ReviewMode::Metadata { fingerprints: include_file_fingerprints, tracked_only },
    )
}

fn review_diff(
    root: &Path,
    scope: GitDiffScope,
    target_ref: Option<&str>,
    base_ref: Option<&str>,
    path: Option<&str>,
    ignore_whitespace: bool,
    mode: ReviewMode,
) -> Result<VcsDiffSnapshot> {
    let normalized_path = match path {
        Some(raw) if !raw.is_empty() => Some(normalized_slash_path(raw)?),
        _ => None,
    };
    let Comparison {
        subcommand,
        compare_args,
        clean_target,
        resolved_base_out,
        merge_base,
        head_ref,
    } = resolve_comparison(root, scope, target_ref, base_ref)?;
    let pathspecs: Vec<String> = normalized_path.iter().cloned().collect();
    let args = build_review_diff_args(subcommand, ignore_whitespace, &compare_args, &pathspecs);
    if let ReviewMode::Metadata { fingerprints, tracked_only } = mode {
        let index = if !tracked_only && matches!(scope, GitDiffScope::Working | GitDiffScope::Unstaged) {
            review_index::ReviewIndex::prepare(root, &[])?
        } else { None };
        let cacheable = fingerprints && head_ref.is_some();
        return Ok(VcsDiffSnapshot {
            incomplete: tracked_only, completion_token: None, completion_mode: None,
            merge_base,
            head_ref,
            scope,
            path: None,
            staged: matches!(scope, GitDiffScope::Staged),
            target_ref: clean_target,
            base_ref: resolved_base_out,
            ignore_whitespace,
            patch: String::new(),
            truncated: false,
            binary: false,
            files: Some(metadata::read(root, args, cacheable, index.as_ref())?),
            patches_deferred: true,
        });
    }
    let limit = if normalized_path.is_some() {
        MAX_FILE_PATCH_BYTES
    } else {
        MAX_DIFF_PATCH_BYTES
    };
    let (mut patch, mut truncated) = run_git_diff_patch(root, &args, limit)?;
    if let Some(ref rel) = normalized_path
        && subcommand == "diff"
    {
        apply_rename_pair_patch(
            root,
            subcommand,
            ignore_whitespace,
            &compare_args,
            rel,
            &mut patch,
            &mut truncated,
        );
    }

    if patch.is_empty()
        && matches!(scope, GitDiffScope::Unstaged | GitDiffScope::Working)
        && let Some(ref rel) = normalized_path
        && !path_is_tracked(root, rel)
    {
        let preview = untracked_preview(root, rel)?;
        return Ok(VcsDiffSnapshot {
            incomplete: false, completion_token: None, completion_mode: None,
            merge_base,
            head_ref,
            files: None,
            patches_deferred: false,
            scope,
            path: normalized_path,
            staged: false,
            target_ref: clean_target,
            base_ref: resolved_base_out,
            ignore_whitespace,
            patch: preview.patch,
            truncated: preview.truncated,
            binary: preview.binary,
        });
    }

    let binary = patch_is_binary(&patch);
    Ok(VcsDiffSnapshot {
            incomplete: false, completion_token: None, completion_mode: None,
        merge_base,
        head_ref,
        files: None,
        patches_deferred: false,
        scope,
        path: normalized_path,
        staged: matches!(scope, GitDiffScope::Staged),
        target_ref: clean_target,
        base_ref: resolved_base_out,
        ignore_whitespace,
        patch,
        truncated,
        binary,
    })
}

struct Comparison {
    merge_base: Option<String>,
    head_ref: Option<String>,
    subcommand: &'static str,
    compare_args: Vec<String>,
    clean_target: Option<String>,
    resolved_base_out: Option<String>,
}

fn resolve_comparison(
    root: &Path,
    scope: GitDiffScope,
    target_ref: Option<&str>,
    base_ref: Option<&str>,
) -> Result<Comparison> {
    let clean_target = match target_ref.map(str::trim).filter(|r| !r.is_empty()) {
        Some(raw) => Some(validate_git_ref_arg(raw, "target ref")?),
        None => None,
    };
    let clean_base = match base_ref.map(str::trim).filter(|r| !r.is_empty()) {
        Some(raw) => Some(validate_git_ref_arg(raw, "base ref")?),
        None => None,
    };

    let mut resolved_base_out = clean_base.clone();
    let mut head_ref = None;
    let mut resolved_merge_base = None;
    let (subcommand, compare_args) = match scope {
        GitDiffScope::Staged => ("diff", vec!["--cached".to_owned()]),
        GitDiffScope::Unstaged => ("diff", Vec::new()),
        GitDiffScope::Working => {
            let compare = if current_head(root).is_some() {
                vec!["HEAD".to_owned()]
            } else {
                vec!["--cached".to_owned()]
            };
            ("diff", compare)
        }
        GitDiffScope::BranchBase => {
            let base = clean_base
                .or_else(|| detect_default_base_ref(root))
                .ok_or_else(|| anyhow::anyhow!("Could not determine base branch for diff."))?;
            let head = commit_sha(root, clean_target.as_deref().unwrap_or("HEAD"))?;
            let merge_base = run_git_stdout(root, &["merge-base", &base, &head])
                .with_context(|| format!("failed to compute merge-base between {base} and HEAD"))?;
            resolved_base_out = Some(base);
            let compare = vec![format!("{merge_base}..{head}")];
            head_ref = Some(head);
            resolved_merge_base = Some(merge_base);
            ("diff", compare)
        }
        GitDiffScope::Commit => {
            let target = clean_target
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("Commit diff requires targetRef."))?;
            let resolved_sha = commit_sha(root, target)?;
            head_ref = Some(resolved_sha.clone());
            let parent_spec = format!("{resolved_sha}^");
            let has_parent =
                git_succeeds(root, &["rev-parse", "--verify", "--quiet", &parent_spec]);
            if has_parent {
                let compare = vec![format!("{resolved_sha}^..{resolved_sha}")];
                ("diff", compare)
            } else {
                ("show", vec![resolved_sha])
            }
        }
        GitDiffScope::Checkpoint => {
            let target = clean_target
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("Checkpoint diff requires targetRef."))?;
            let target_spec = format!("{target}^{{commit}}");
            if !git_succeeds(root, &["rev-parse", "--verify", "--quiet", &target_spec]) {
                bail!("checkpoint ref {target} does not exist");
            }
            let compare = if let Some(ref base) = clean_base {
                let base_spec = format!("{base}^{{commit}}");
                if !git_succeeds(root, &["rev-parse", "--verify", "--quiet", &base_spec]) {
                    bail!("base ref {base} does not exist");
                }
                vec![base.clone(), target.to_owned()]
            } else {
                vec![target.to_owned()]
            };
            ("diff", compare)
        }
    };

    Ok(Comparison {
        merge_base: resolved_merge_base,
        head_ref,
        subcommand,
        compare_args,
        clean_target,
        resolved_base_out,
    })
}

pub(crate) fn validate_branch_name(root: &Path, branch: &str) -> Result<(), WorkspaceBackendError> {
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
    cache::invalidate_vcs_cache(root);
    if !output.status.success() {
        return Err(WorkspaceBackendError::CommandFailed(
            command_failure(&args, &output).to_string(),
        ));
    }
    git_status(root).map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))
}

/// Commit currently staged changes and return the new commit SHA and subject summary.
pub fn git_commit(root_path: impl AsRef<Path>, message: &str) -> Result<GitCommitResult> {
    commit_with(root_path.as_ref(), message, None, |command| Ok(command.output()?))
}

pub(crate) fn commit_with(
    root: &Path,
    message: &str,
    selected: Option<(&crate::commit_selection::Index, &crate::commit_selection::Selection)>,
    execute: impl FnOnce(&mut Command) -> Result<Output>,
) -> Result<GitCommitResult> {
    let message = message.trim();
    if message.is_empty() {
        bail!("commit message must not be empty");
    }

    let has_head = git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
    if selected.is_none() && has_head {
        let diff = run_git_output(root, &["diff", "--cached", "--quiet"])?;
        if diff.status.success() {
            bail!("nothing staged to commit");
        }
        if diff.status.code() != Some(1) {
            return Err(command_failure(&["diff", "--cached", "--quiet"], &diff));
        }
    } else if selected.is_none() {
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

    // A post-commit hook may check out a different branch before Git returns.
    let target = run_git_stdout(root, &["symbolic-ref", "--quiet", "HEAD"])
        .unwrap_or_else(|_| "HEAD".to_owned());
    let mut command = git_base_command(root);
    command.args(["commit", "-m", message]);
    if let Some((index, selection)) = selected {
        index.configure(&mut command, selection);
    }
    if !has_name {
        command
            .env("GIT_AUTHOR_NAME", "c-gear")
            .env("GIT_COMMITTER_NAME", "c-gear");
    }
    if !has_email {
        command
            .env("GIT_AUTHOR_EMAIL", "mmq@localhost")
            .env("GIT_COMMITTER_EMAIL", "mmq@localhost");
    }
    let output = execute(&mut command).context("failed to run git commit")?;
    cache::invalidate_vcs_cache(root);
    if !output.status.success() {
        return Err(command_failure(&["commit", "-m", message], &output));
    }

    let commit_sha = run_git_stdout(root, &["rev-parse", "--verify", &target])?;
    let summary = run_git_stdout(root, &["show", "-s", "--format=%s", &commit_sha])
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
    let temp = std::env::temp_dir().join(format!("cgear-handoff-{}.bundle", uuid::Uuid::new_v4()));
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

fn estimate_objects_disk_usage(root: &Path, range: &str) -> Option<u64> {
    let out = run_git_stdout(root, &["rev-list", "--objects", "--disk-usage", range]).ok()?;
    out.trim().parse::<u64>().ok()
}

/// Summarize the workspace work a handoff would carry: branch, HEAD, unpushed commits, dirty
/// files, and an estimated bundle size in bytes.
pub fn summarize_handoff_workspace(root_path: impl AsRef<Path>) -> Result<HandoffWorkspaceSummary> {
    let root = root_path.as_ref();
    let head_commit = require_repository_with_commit(root)?;
    let branch = current_branch(root);
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());

    let fast_repo = match fast_refs::read_repo_snapshot(root) {
        fast_refs::FastLookup::Value(Some(snap)) => Some(snap),
        _ => None,
    };
    let upstream = match (fast_repo.as_ref(), branch.as_deref()) {
        (Some(repo), Some(name)) => match repo.resolve_upstream_ref(name) {
            fast_refs::FastLookup::Value(val) => val,
            fast_refs::FastLookup::Fallback => upstream_ref(root),
        },
        (Some(_), None) => None,
        (None, _) => upstream_ref(root),
    };

    let unpushed_commits = if let Some(ref upstream) = upstream {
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

    let mut estimate = if let Some(ref upstream) = upstream {
        if unpushed_commits > 0 {
            let range = format!("{upstream}..HEAD");
            estimate_objects_disk_usage(root, &range)
                .or_else(|| bundle_plan(root).ok().and_then(|(_, b)| b.map(|v| v.len() as u64)))
                .unwrap_or(0)
        } else {
            0
        }
    } else {
        estimate_objects_disk_usage(root, "HEAD")
            .or_else(|| bundle_plan(root).ok().and_then(|(_, b)| b.map(|v| v.len() as u64)))
            .unwrap_or(0)
    };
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
                "cgear-handoff-apply-{}.bundle",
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
        cache::invalidate_vcs_cache(target_repo);

        if let Some(patch) = bundle.dirty_patch.as_deref().filter(|patch| !patch.trim().is_empty()) {
            if patch.len() as u64 > MAX_HANDOFF_BUNDLE_BYTES {
                return Err(too_large_error(patch.len() as u64));
            }
            let temp_patch = std::env::temp_dir().join(format!(
                "cgear-handoff-apply-{}.patch",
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
            repositories: Vec::new(),
            layerfs: None,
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

/// Resolve the checked-out branch's configured remote even if its tracking ref is missing.
/// Never infer a remote from a branch name, URL, or a detached HEAD.
pub fn status_fetch_command(root: &Path) -> Option<((PathBuf, String), Command)> {
    let (common, remote) = if let fast_refs::FastLookup::Value(Some(snap)) =
        fast_refs::read_repo_snapshot(root)
    {
        let fast_refs::FastLookup::Value(fast_refs::HeadTarget::Branch { name: branch, .. }) =
            snap.read_head()
        else {
            return None;
        };
        let (Some(remote), _) = snap.config.branches.get(&branch)? else {
            return None;
        };
        if remote.is_empty()
            || remote == "."
            || !snap.config.remotes.iter().any(|name| name == remote)
        {
            return None;
        }
        let common = fs::canonicalize(&snap.layout.common_dir).ok()?;
        (common, remote.clone())
    } else {
        let head = run_git_stdout(root, &["symbolic-ref", "--quiet", "HEAD"]).ok()?;
        let head = head.trim();
        if !head.starts_with("refs/heads/") {
            return None;
        }
        let info = run_git_stdout(
            root,
            &[
                "for-each-ref",
                "--format=%(refname)%09%(upstream:remotename)",
                head,
            ],
        )
        .ok()?;
        let remote = info.lines().find_map(|row| {
            let (name, remote) = row.split_once('\t')?;
            (name == head).then_some(remote)
        })?;
        if remote.is_empty()
            || remote == "."
            || !list_remote_names(root).iter().any(|name| name == remote)
        {
            return None;
        }
        let common =
            run_git_stdout(root, &["rev-parse", "--path-format=absolute", "--git-common-dir"])
                .ok()?;
        let common = fs::canonicalize(common.trim_end_matches(['\r', '\n'])).ok()?;
        (common, remote.to_owned())
    };
    // Only background-update configured tracking refs. Always inspect effective
    // config (global, system, includeIf, and local) so inherited mirror or
    // custom destinations that could update local branches, tags, or checkpoint
    // refs are rejected.
    let specs =
        run_git_stdout(root, &["config", "--get-all", &format!("remote.{remote}.fetch")]).ok()?;
    let prefix = format!("refs/remotes/{remote}/");
    if specs.trim().is_empty()
        || specs.lines().any(|spec| {
            !spec.starts_with('^')
                && !spec
                    .split_once(':')
                    .is_some_and(|(_, dst)| dst.starts_with(&prefix))
        })
    {
        return None;
    }
    let mut cmd = git_base_command(root);
    cmd.args(["-c", "core.hooksPath=/dev/null", "-c", "credential.interactive=false",
              "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-prune",
              "--no-recurse-submodules", "--no-auto-maintenance", "--", &remote])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    Some(((common, remote), cmd))
}

#[cfg(test)]
mod askpass_env_tests {
    use super::*;

    #[test]
    fn git_base_command_disables_interactive_askpass() {
        let cmd = git_base_command(Path::new("/tmp"));
        let envs: std::collections::HashMap<_, _> = cmd.get_envs().collect();
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_ASKPASS")).copied().flatten(),
            Some(std::ffi::OsStr::new(""))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("SSH_ASKPASS")).copied().flatten(),
            Some(std::ffi::OsStr::new(""))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("SSH_ASKPASS_REQUIRE")).copied().flatten(),
            Some(std::ffi::OsStr::new("never"))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_TERMINAL_PROMPT")).copied().flatten(),
            Some(std::ffi::OsStr::new("0"))
        );
    }

    #[test]
    fn git_remote_info_handles_non_git_no_remote_origin_redaction_and_fallback_remote() {
        struct LocalTempDir(PathBuf);
        impl LocalTempDir {
            fn new(prefix: &str) -> Self {
                let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
                fs::create_dir_all(&path).expect("create temp dir");
                Self(path)
            }
            fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for LocalTempDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let non_git = LocalTempDir::new("cgear-remote-non-git");
        assert_eq!(
            git_remote_info(non_git.path()),
            ProjectGitRemoteInfo {
                is_git_repo: false,
                remote_name: None,
                remote_url: None,
                default_branch: None,
            }
        );

        let no_remote = LocalTempDir::new("cgear-remote-none");
        assert!(run_git_output(no_remote.path(), &["init", "-b", "main"]).expect("init").status.success());
        let info = git_remote_info(no_remote.path());
        assert!(info.is_git_repo);
        assert_eq!(info.remote_name, None);
        assert_eq!(info.remote_url, None);
        assert_eq!(info.default_branch, None);

        let with_origin = LocalTempDir::new("cgear-remote-origin");
        assert!(run_git_output(with_origin.path(), &["init", "-b", "trunk"]).expect("init").status.success());
        assert!(
            run_git_output(
                with_origin.path(),
                &["remote", "add", "origin", "https://alice:secret@github.com/org/repo.git?private_token=s3cr3t"],
            )
            .expect("add origin")
            .status
            .success()
        );
        let info = git_remote_info(with_origin.path());
        assert!(info.is_git_repo);
        assert_eq!(info.remote_name.as_deref(), Some("origin"));
        assert_eq!(
            info.remote_url.as_deref(),
            Some("https://github.com/org/repo.git")
        );
        assert_eq!(info.default_branch, None);

        // Once refs/remotes/origin/HEAD points to a real remote-tracking ref,
        // default_branch reflects the remote default.
        assert!(
            run_git_output(
                with_origin.path(),
                &["-c", "user.email=t@t", "-c", "user.name=T", "commit", "--allow-empty", "-m", "init"],
            )
            .expect("commit")
            .status
            .success()
        );
        let head_oid = run_git_stdout(with_origin.path(), &["rev-parse", "HEAD"])
            .expect("rev-parse HEAD")
            .trim()
            .to_owned();
        assert!(
            run_git_output(
                with_origin.path(),
                &["update-ref", "refs/remotes/origin/main", &head_oid],
            )
            .expect("create remote ref")
            .status
            .success()
        );
        assert!(
            run_git_output(
                with_origin.path(),
                &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
            )
            .expect("set origin HEAD")
            .status
            .success()
        );
        let info_with_head = git_remote_info(with_origin.path());
        assert_eq!(info_with_head.default_branch.as_deref(), Some("main"));

        let with_upstream = LocalTempDir::new("cgear-remote-upstream");
        assert!(run_git_output(with_upstream.path(), &["init", "-b", "develop"]).expect("init").status.success());
        assert!(
            run_git_output(
                with_upstream.path(),
                &["remote", "add", "upstream", "git@github.com:org/upstream.git"],
            )
            .expect("add upstream")
            .status
            .success()
        );
        let info = git_remote_info(with_upstream.path());
        assert!(info.is_git_repo);
        assert_eq!(info.remote_name.as_deref(), Some("upstream"));
        assert_eq!(
            info.remote_url.as_deref(),
            Some("git@github.com:org/upstream.git")
        );
        assert_eq!(info.default_branch, None);
    }

    #[test]
    fn porcelain_parser_handles_branch_ab_renames_spaces_conflicts_and_untracked() {
        let raw = b"# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +3 -2\0\
1 .M N... 100644 100644 100644 aaa bbb src/my file.rs\0\
1 A. N... 000000 100644 100644 000 ccc added.rs\0\
2 RM N... 100644 100644 100644 ddd eee R095 new name.rs\0old name.rs\0\
u UU N... 100644 100644 100644 100644 111 222 333 conflict.rs\0\
? untracked file.txt\0\
! ignored.tmp\0";
        let (entries, ab) = parse_porcelain_v2_z(raw);
        assert_eq!(ab, Some((3, 2)));
        assert_eq!(entries.len(), 5);
        assert_eq!(entries[0].path, "src/my file.rs");
        assert!(!entries[0].staged && entries[0].unstaged);
        assert_eq!(entries[1].path, "added.rs");
        assert!(entries[1].staged && !entries[1].unstaged);
        assert_eq!(entries[1].status, GitChangeStatus::Added);
        assert_eq!(entries[2].path, "new name.rs");
        assert_eq!(entries[2].old_path.as_deref(), Some("old name.rs"));
        assert!(entries[2].staged && entries[2].unstaged);
        assert_eq!(entries[2].status, GitChangeStatus::Renamed);
        assert_eq!(entries[3].path, "conflict.rs");
        assert_eq!(entries[3].status, GitChangeStatus::Conflicted);
        assert_eq!(entries[4].path, "untracked file.txt");
        assert_eq!(entries[4].status, GitChangeStatus::Untracked);
    }

    #[test]
    fn status_fetch_command_rejects_global_refspec_overwriting_local_branch() {
        struct LocalTempDir(PathBuf);
        impl LocalTempDir {
            fn new(prefix: &str) -> Self {
                let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
                fs::create_dir_all(&path).expect("create temp dir");
                Self(path)
            }
            fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for LocalTempDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        struct EnvGuard {
            key: &'static str,
            prev: Option<std::ffi::OsString>,
        }
        impl EnvGuard {
            fn set(key: &'static str, val: impl AsRef<std::ffi::OsStr>) -> Self {
                let prev = std::env::var_os(key);
                unsafe { std::env::set_var(key, val) };
                Self { key, prev }
            }
        }
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    match &self.prev {
                        Some(v) => std::env::set_var(self.key, v),
                        None => std::env::remove_var(self.key),
                    }
                }
            }
        }

        let dir = LocalTempDir::new("cgear-fetch-global-refspec");
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo dir");
        let global_cfg = dir.path().join("gitconfig");
        fs::write(&global_cfg, "").expect("create empty global config");

        let _global = EnvGuard::set("GIT_CONFIG_GLOBAL", &global_cfg);
        let _nosystem = EnvGuard::set("GIT_CONFIG_NOSYSTEM", "1");

        for args in [
            &["init", "-b", "main"][..],
            &["remote", "add", "origin", "https://example.com/org/repo.git"][..],
            &["config", "branch.main.remote", "origin"][..],
            &["config", "branch.main.merge", "refs/heads/main"][..],
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=T",
                "commit",
                "--allow-empty",
                "-m",
                "init",
            ][..],
        ] {
            assert!(
                run_git_output(&repo, args).expect("run git").status.success(),
                "git {:?} failed",
                args
            );
        }

        assert!(
            matches!(
                fast_refs::read_repo_snapshot(&repo),
                fast_refs::FastLookup::Value(Some(_))
            ),
            "expected fast_refs snapshot fast path"
        );
        let ((_, remote), _) =
            status_fetch_command(&repo).expect("tracking-only refspec should be allowed");
        assert_eq!(remote, "origin");

        fs::write(
            &global_cfg,
            "[remote \"origin\"]\n\tfetch = +refs/heads/main:refs/heads/vendor-main\n",
        )
        .expect("write global config with local-branch fetch refspec");

        assert!(
            status_fetch_command(&repo).is_none(),
            "inherited global fetch refspec targeting refs/heads/ must be rejected"
        );
    }
}
