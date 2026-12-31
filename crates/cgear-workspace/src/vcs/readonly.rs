//! Strict read-only Git inspection helpers (`status`, `diff`, `log`) with ref/path validation
//! and bounded UTF-8 output truncation.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use cgear_contracts::{GitChangeEntry, GitChangeStatus, GitCommitSummary};
use serde::Serialize;

use super::{
    command_failure_from_parts, current_branch, current_head, fast_refs, git_status, git_succeeds,
    normalized_slash_path, run_git_bounded, run_git_output, truncate_patch,
};

pub const DEFAULT_READONLY_STATUS_MAX_FILES: usize = 50;
pub const MAX_READONLY_STATUS_MAX_FILES: usize = 200;
pub const DEFAULT_READONLY_DIFF_MAX_BYTES: usize = 16_000;
pub const MIN_READONLY_DIFF_MAX_BYTES: usize = 256;
pub const MAX_READONLY_DIFF_MAX_BYTES: usize = 64_000;
pub const DEFAULT_READONLY_LOG_LIMIT: usize = 20;
pub const MAX_READONLY_LOG_LIMIT: usize = 50;
pub const DEFAULT_READONLY_LOG_MAX_BYTES: usize = 16_000;
pub const MIN_READONLY_LOG_MAX_BYTES: usize = 256;
pub const MAX_READONLY_LOG_MAX_BYTES: usize = 64_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyGitStatusCounts {
    pub staged: usize,
    pub unstaged: usize,
    pub untracked: usize,
    pub conflicted: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyGitStatus {
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub upstream_ref: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub is_dirty: bool,
    pub counts: ReadOnlyGitStatusCounts,
    pub files: Vec<GitChangeEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyGitDiff {
    pub stat_only: bool,
    pub staged: bool,
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
    pub base_commit: Option<String>,
    pub head_commit: Option<String>,
    pub path: Option<String>,
    pub output: String,
    pub truncated: bool,
    pub max_bytes: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyGitLog {
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    #[serde(rename = "ref")]
    pub ref_name: Option<String>,
    pub resolved_commit: Option<String>,
    pub path: Option<String>,
    pub commits: Vec<GitCommitSummary>,
    pub truncated: bool,
    pub max_bytes: usize,
}

#[derive(Debug, Clone, Default)]
pub struct ReadOnlyGitDiffRequest<'a> {
    pub stat_only: bool,
    pub staged: bool,
    pub base_ref: Option<&'a str>,
    pub head_ref: Option<&'a str>,
    pub path: Option<&'a str>,
    pub max_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct ReadOnlyGitLogRequest<'a> {
    pub ref_name: Option<&'a str>,
    pub path: Option<&'a str>,
    pub limit: usize,
    pub max_bytes: usize,
}

/// Validates a single Git revision reference before passing it to `git rev-parse`.
/// Rejects flag prefixes, whitespace, control characters, NUL bytes, range syntax (`..`),
/// path/object colon syntax (`:`), and reflog syntax (`@{`).
pub fn validate_readonly_git_ref(reference: &str, label: &str) -> Result<String> {
    let trimmed = reference.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.contains("@{")
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        bail!("invalid {label}: {reference}");
    }
    Ok(trimmed.to_owned())
}

/// Validates a workspace-relative path filter, rejecting traversal, absolute paths, and `.git`.
pub fn validate_readonly_repo_path(rel_path: &str) -> Result<String> {
    let normalized = crate::filesystem::normalized_slash_path(rel_path)?;
    if normalized.is_empty() {
        bail!("path filter must not be empty");
    }
    if Path::new(&normalized)
        .components()
        .any(|c| matches!(c, std::path::Component::Normal(s) if s == ".git"))
    {
        bail!("refusing to access `.git` internal path: {rel_path}");
    }
    Ok(normalized)
}

fn ensure_git_work_tree(root: &Path) -> Result<()> {
    match fast_refs::discover_layout(root) {
        fast_refs::FastLookup::Value(Some(_)) => return Ok(()),
        fast_refs::FastLookup::Value(None) => bail!("workspace root is not a git repository"),
        fast_refs::FastLookup::Fallback => {}
    }
    let output = run_git_output(root, &["rev-parse", "--is-inside-work-tree"])?;
    if !output.status.success() || String::from_utf8_lossy(&output.stdout).trim() != "true" {
        bail!("workspace root is not a git repository");
    }
    Ok(())
}

/// If `root` is a subdirectory inside a larger Git work tree (e.g. a monorepo package),
/// returns its normalized repo-relative prefix (e.g. `"frontend"`) so all read-only Git
/// queries stay strictly scoped to `root` and never leak sibling/parent files or commits.
fn resolve_subdir_prefix(root: &Path) -> Result<Option<String>> {
    let toplevel_canon = match fast_refs::discover_layout(root) {
        fast_refs::FastLookup::Value(Some(layout)) => {
            if layout.is_at_repository_root {
                return Ok(None);
            }
            layout.toplevel
        }
        fast_refs::FastLookup::Value(None) => bail!("workspace root is not a git repository"),
        fast_refs::FastLookup::Fallback => {
            let output = run_git_output(root, &["rev-parse", "--show-toplevel"])?;
            if !output.status.success() {
                bail!("workspace root is not a git repository");
            }
            let toplevel = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            std::fs::canonicalize(&toplevel).unwrap_or(toplevel)
        }
    };
    let root_canon = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    if root_canon == toplevel_canon {
        return Ok(None);
    }
    let rel = root_canon
        .strip_prefix(&toplevel_canon)
        .map_err(|_| anyhow::anyhow!("workspace root is outside git work tree"))?;
    let normalized = normalized_slash_path(&rel.to_string_lossy())?;
    if normalized.is_empty() || normalized == "." {
        Ok(None)
    } else {
        Ok(Some(normalized))
    }
}

fn fast_resolve_commit_oid(
    snap: &fast_refs::RepoSnapshot,
    clean: &str,
) -> fast_refs::FastLookup<Option<String>> {
    if clean == "HEAD" {
        return match snap.read_head() {
            fast_refs::FastLookup::Value(fast_refs::HeadTarget::Branch { oid, .. }) => {
                fast_refs::FastLookup::Value(oid)
            }
            _ => fast_refs::FastLookup::Fallback,
        };
    }
    if clean.starts_with("refs/heads/") || clean.starts_with("refs/remotes/") {
        return snap.resolve_ref_oid(clean);
    }
    // Git rev-parse resolves `refs/tags/<name>` ahead of `refs/heads/<name>`.
    // Delegate to `git` whenever a tag shares the short name (or tag lookup falls back).
    let tag_cand = format!("refs/tags/{clean}");
    if !matches!(snap.ref_exists(&tag_cand), fast_refs::FastLookup::Value(false)) {
        return fast_refs::FastLookup::Fallback;
    }
    let head_cand = format!("refs/heads/{clean}");
    let remote_cand = format!("refs/remotes/{clean}");
    match snap.resolve_ref_oid(&head_cand) {
        fast_refs::FastLookup::Value(Some(oid)) => fast_refs::FastLookup::Value(Some(oid)),
        fast_refs::FastLookup::Value(None) => snap.resolve_ref_oid(&remote_cand),
        fast_refs::FastLookup::Fallback => fast_refs::FastLookup::Fallback,
    }
}

fn resolve_verified_commit_sha(root: &Path, raw_ref: &str, label: &str) -> Result<(String, String)> {
    let clean = validate_readonly_git_ref(raw_ref, label)?;
    if let fast_refs::FastLookup::Value(Some(snap)) = fast_refs::read_repo_snapshot(root)
        && let fast_refs::FastLookup::Value(Some(sha)) = fast_resolve_commit_oid(&snap, &clean)
    {
        return Ok((clean, sha));
    }
    let spec = format!("{clean}^{{commit}}");
    let output = run_git_output(root, &["rev-parse", "--verify", "--quiet", &spec])?;
    if !output.status.success() {
        bail!("unknown or non-commit {label}: {clean}");
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if sha.len() < 7 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("failed to resolve {label} to a valid commit SHA: {clean}");
    }
    Ok((clean, sha))
}

fn truncate_utf8_to_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut cut = max_bytes;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text[..cut].to_owned()
}

/// Returns a bounded, read-only summary of Git branch, HEAD, divergence, and dirty files.
pub fn readonly_git_status(root_path: impl AsRef<Path>, max_files: usize) -> Result<ReadOnlyGitStatus> {
    let root = root_path.as_ref();
    ensure_git_work_tree(root)?;
    if max_files == 0 || max_files > MAX_READONLY_STATUS_MAX_FILES {
        bail!("maxFiles must be between 1 and {MAX_READONLY_STATUS_MAX_FILES}");
    }
    let subdir_prefix = resolve_subdir_prefix(root)?;
    let snapshot = git_status(root)?;
    let entries: Vec<_> = match subdir_prefix {
        Some(ref prefix) => {
            let dir_prefix = format!("{prefix}/");
            snapshot
                .entries
                .into_iter()
                .filter(|entry| entry.path == *prefix || entry.path.starts_with(&dir_prefix))
                .collect()
        }
        None => snapshot.entries,
    };
    let mut staged = 0usize;
    let mut unstaged = 0usize;
    let mut untracked = 0usize;
    let mut conflicted = 0usize;
    for entry in &entries {
        match entry.status {
            GitChangeStatus::Conflicted => conflicted += 1,
            GitChangeStatus::Untracked => untracked += 1,
            _ => {
                if entry.staged {
                    staged += 1;
                }
                if entry.unstaged {
                    unstaged += 1;
                }
            }
        }
    }
    let total = entries.len();
    let truncated = total > max_files;
    let files = entries.into_iter().take(max_files).collect();
    Ok(ReadOnlyGitStatus {
        branch: snapshot.branch,
        head_commit: snapshot.head_commit,
        upstream_ref: snapshot.upstream_ref,
        ahead: snapshot.ahead,
        behind: snapshot.behind,
        is_dirty: total > 0,
        counts: ReadOnlyGitStatusCounts {
            staged,
            unstaged,
            untracked,
            conflicted,
            total,
        },
        files,
        truncated,
    })
}

/// Produces a strictly read-only, byte-bounded Git diff (or `--stat` summary).
/// Disables external diff drivers, textconv filters, pagers, and ANSI color.
pub fn readonly_git_diff(
    root_path: impl AsRef<Path>,
    req: &ReadOnlyGitDiffRequest<'_>,
) -> Result<ReadOnlyGitDiff> {
    let root = root_path.as_ref();
    ensure_git_work_tree(root)?;
    if !(MIN_READONLY_DIFF_MAX_BYTES..=MAX_READONLY_DIFF_MAX_BYTES).contains(&req.max_bytes) {
        bail!(
            "maxBytes must be between {MIN_READONLY_DIFF_MAX_BYTES} and {MAX_READONLY_DIFF_MAX_BYTES}"
        );
    }
    let has_base = req.base_ref.is_some_and(|s| !s.trim().is_empty());
    let has_head = req.head_ref.is_some_and(|s| !s.trim().is_empty());
    if req.staged && (has_base || has_head) {
        bail!("cannot combine `staged` with `baseRef` or `headRef`");
    }

    let subdir_prefix = resolve_subdir_prefix(root)?;
    let path = match req.path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_readonly_repo_path(raw)?),
        None => None,
    };

    let mut base_ref = None;
    let mut head_ref = None;
    let mut base_commit = None;
    let mut head_commit = None;
    let mut subcommand = "diff";
    let mut compare_args: Vec<String> = Vec::new();

    if req.staged {
        compare_args.push("--cached".to_owned());
    } else if has_base && has_head {
        let (b_clean, b_sha) = resolve_verified_commit_sha(root, req.base_ref.unwrap(), "baseRef")?;
        let (h_clean, h_sha) = resolve_verified_commit_sha(root, req.head_ref.unwrap(), "headRef")?;
        base_ref = Some(b_clean);
        head_ref = Some(h_clean);
        base_commit = Some(b_sha.clone());
        head_commit = Some(h_sha.clone());
        compare_args.push(b_sha);
        compare_args.push(h_sha);
    } else if has_base {
        let (b_clean, b_sha) = resolve_verified_commit_sha(root, req.base_ref.unwrap(), "baseRef")?;
        base_ref = Some(b_clean);
        base_commit = Some(b_sha.clone());
        compare_args.push(b_sha);
    } else if has_head {
        let (h_clean, h_sha) = resolve_verified_commit_sha(root, req.head_ref.unwrap(), "headRef")?;
        head_ref = Some(h_clean);
        head_commit = Some(h_sha.clone());
        let parent_spec = format!("{h_sha}^");
        if git_succeeds(root, &["rev-parse", "--verify", "--quiet", &parent_spec]) {
            compare_args.push(parent_spec);
            compare_args.push(h_sha);
        } else {
            subcommand = "show";
            compare_args.push(h_sha);
        }
    } else if let Some(head_sha) = current_head(root) {
        head_commit = Some(head_sha.clone());
        compare_args.push(head_sha);
    } else {
        compare_args.push("--cached".to_owned());
    }

    let mut args = vec![
        "--no-pager".to_owned(),
        "--literal-pathspecs".to_owned(),
        subcommand.to_owned(),
        "--no-color".to_owned(),
        "--no-ext-diff".to_owned(),
        "--no-textconv".to_owned(),
        "--find-renames".to_owned(),
    ];
    if subcommand == "show" {
        args.push("--format=".to_owned());
    }
    if req.stat_only {
        args.push("--stat".to_owned());
        args.push("--stat-width=120".to_owned());
    } else {
        args.push("--src-prefix=a/".to_owned());
        args.push("--dst-prefix=b/".to_owned());
    }
    args.extend(compare_args);
    if let Some(ref rel) = path {
        args.push("--".to_owned());
        args.push(rel.clone());
    } else if subdir_prefix.is_some() {
        args.push("--".to_owned());
        args.push(".".to_owned());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw_out = run_git_bounded(root, &arg_refs, req.max_bytes)?;
    if !raw_out.truncated && !raw_out.status.success() {
        return Err(command_failure_from_parts(
            &arg_refs,
            raw_out.status,
            &raw_out.stderr,
        ));
    }
    let text = String::from_utf8_lossy(&raw_out.stdout).into_owned();
    let (output, truncated) = truncate_patch(text, raw_out.truncated, req.max_bytes);
    Ok(ReadOnlyGitDiff {
        stat_only: req.stat_only,
        staged: req.staged,
        base_ref,
        head_ref,
        base_commit,
        head_commit,
        path,
        output,
        truncated,
        max_bytes: req.max_bytes,
    })
}

/// Returns a bounded, read-only commit log with verified revision and optional path filter.
pub fn readonly_git_log(
    root_path: impl AsRef<Path>,
    req: &ReadOnlyGitLogRequest<'_>,
) -> Result<ReadOnlyGitLog> {
    let root = root_path.as_ref();
    ensure_git_work_tree(root)?;
    if req.limit == 0 || req.limit > MAX_READONLY_LOG_LIMIT {
        bail!("limit must be between 1 and {MAX_READONLY_LOG_LIMIT}");
    }
    if !(MIN_READONLY_LOG_MAX_BYTES..=MAX_READONLY_LOG_MAX_BYTES).contains(&req.max_bytes) {
        bail!(
            "maxBytes must be between {MIN_READONLY_LOG_MAX_BYTES} and {MAX_READONLY_LOG_MAX_BYTES}"
        );
    }

    let subdir_prefix = resolve_subdir_prefix(root)?;
    let path = match req.path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_readonly_repo_path(raw)?),
        None => None,
    };

    let branch = current_branch(root);
    let head_commit = current_head(root);
    let requested_ref = req.ref_name.map(str::trim).filter(|s| !s.is_empty());

    let (ref_name, resolved_commit) = match requested_ref {
        Some(raw) => {
            let (clean, sha) = resolve_verified_commit_sha(root, raw, "ref")?;
            (Some(clean), Some(sha))
        }
        None => match head_commit.clone() {
            Some(sha) => (None, Some(sha)),
            None => {
                return Ok(ReadOnlyGitLog {
                    branch,
                    head_commit: None,
                    ref_name: None,
                    resolved_commit: None,
                    path,
                    commits: Vec::new(),
                    truncated: false,
                    max_bytes: req.max_bytes,
                });
            }
        },
    };

    let target_sha = resolved_commit.as_deref().expect("resolved commit");
    // Request one extra commit so we can report `truncated: true` truthfully when more exist.
    let fetch_limit = (req.limit + 1).to_string();
    let mut args = vec![
        "--no-pager".to_owned(),
        "--literal-pathspecs".to_owned(),
        "log".to_owned(),
        "--no-color".to_owned(),
        "--no-ext-diff".to_owned(),
        "--no-textconv".to_owned(),
        "-n".to_owned(),
        fetch_limit,
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI".to_owned(),
        target_sha.to_owned(),
    ];
    if let Some(ref rel) = path {
        args.push("--".to_owned());
        args.push(rel.clone());
    } else if subdir_prefix.is_some() {
        args.push("--".to_owned());
        args.push(".".to_owned());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // Allow slightly more raw stdout than max_bytes when checking the +1 sentinel line,
    // while still strictly bounding memory and output JSON size.
    let stdout_cap = req.max_bytes.saturating_add(4096);
    let raw_out = run_git_bounded(root, &arg_refs, stdout_cap)?;
    if !raw_out.truncated && !raw_out.status.success() {
        return Err(command_failure_from_parts(
            &arg_refs,
            raw_out.status,
            &raw_out.stderr,
        ));
    }

    let text = String::from_utf8_lossy(&raw_out.stdout);
    let mut commits: Vec<GitCommitSummary> = Vec::new();
    let mut truncated = raw_out.truncated;
    let mut used_bytes = 2usize; // `[]`

    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        if commits.len() >= req.limit {
            truncated = true;
            break;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 5 {
            continue;
        }
        let mut commit = GitCommitSummary {
            sha: parts[0].to_owned(),
            short_sha: parts[1].to_owned(),
            subject: parts[2].to_owned(),
            author: parts[3].to_owned(),
            committed_at: parts[4].to_owned(),
        };
        let entry_bytes = serde_json::to_vec(&commit)
            .map(|b| b.len())
            .with_context(|| "failed to measure git log entry size")?;
        let sep = if commits.is_empty() { 0 } else { 1 };
        if used_bytes.saturating_add(sep + entry_bytes) > req.max_bytes {
            truncated = true;
            if commits.is_empty() {
                let overhead = entry_bytes.saturating_sub(commit.subject.len());
                let subj_budget = req.max_bytes.saturating_sub(used_bytes + overhead + 16);
                commit.subject = truncate_utf8_to_bytes(&commit.subject, subj_budget);
                commits.push(commit);
            }
            break;
        }
        used_bytes = used_bytes.saturating_add(sep + entry_bytes);
        commits.push(commit);
    }

    Ok(ReadOnlyGitLog {
        branch,
        head_commit,
        ref_name,
        resolved_commit,
        path,
        commits,
        truncated,
        max_bytes: req.max_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    struct TempRepo(std::path::PathBuf);
    impl TempRepo {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cgear-readonly-git-test-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
        fn git(&self, args: &[&str]) -> String {
            let out = Command::new("git")
                .args(args)
                .current_dir(&self.0)
                .output()
                .expect("spawn git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        }
    }
    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn validate_ref_and_path_reject_injection_attempts() {
        for bad_ref in [
            "",
            "   ",
            "-p",
            "--output=/tmp/evil",
            "--ext-diff",
            "main..other",
            "HEAD:secret.txt",
            "HEAD@{0}",
            "main\n--stat",
            "main\0evil",
            "a b",
        ] {
            assert!(
                validate_readonly_git_ref(bad_ref, "ref").is_err(),
                "expected ref `{bad_ref:?}` to be rejected"
            );
        }
        for good_ref in ["HEAD", "HEAD~1", "main", "origin/main", "feat/abc-123", "deadbeef"] {
            assert!(
                validate_readonly_git_ref(good_ref, "ref").is_ok(),
                "expected ref `{good_ref}` to be accepted"
            );
        }
        for bad_path in ["", "/etc/passwd", "../secret", ".git/config", "a/.git/HEAD"] {
            assert!(
                validate_readonly_repo_path(bad_path).is_err(),
                "expected path `{bad_path:?}` to be rejected"
            );
        }
    }

    #[test]
    fn readonly_status_diff_and_log_support_scopes_filters_and_utf8_truncation() {
        let repo = TempRepo::new();
        repo.git(&["init", "-b", "main"]);
        repo.git(&["config", "user.email", "dev@example.com"]);
        repo.git(&["config", "user.name", "Dev"]);

        // Empty repo: log returns empty cleanly.
        let empty_log = readonly_git_log(
            repo.path(),
            &ReadOnlyGitLogRequest {
                ref_name: None,
                path: None,
                limit: 10,
                max_bytes: DEFAULT_READONLY_LOG_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(empty_log.commits.is_empty());
        assert!(!empty_log.truncated);

        fs::write(repo.path().join("a.txt"), "hello world\n").unwrap();
        repo.git(&["add", "a.txt"]);
        repo.git(&["commit", "-m", "initial commit"]);
        let c1 = repo.git(&["rev-parse", "HEAD"]);

        fs::write(repo.path().join("a.txt"), "hello world\nsecond line\n").unwrap();
        fs::write(repo.path().join("b.txt"), "你好世界\n".repeat(40)).unwrap();
        repo.git(&["add", "a.txt", "b.txt"]);
        repo.git(&["commit", "-m", "second commit"]);
        let c2 = repo.git(&["rev-parse", "HEAD"]);

        // Dirty tracked + staged + untracked files
        fs::write(repo.path().join("a.txt"), "hello world\nsecond line\nmodified\n").unwrap();
        fs::write(repo.path().join("staged.txt"), "staged content\n").unwrap();
        repo.git(&["add", "staged.txt"]);
        fs::write(repo.path().join("untracked.txt"), "new file\n").unwrap();

        let status = readonly_git_status(repo.path(), 2).unwrap();
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert!(status.is_dirty);
        assert_eq!(status.counts.total, 3);
        assert_eq!(status.counts.staged, 1);
        assert_eq!(status.counts.unstaged, 1);
        assert_eq!(status.counts.untracked, 1);
        assert!(status.truncated);
        assert_eq!(status.files.len(), 2);

        let stat_diff = readonly_git_diff(
            repo.path(),
            &ReadOnlyGitDiffRequest {
                stat_only: true,
                staged: false,
                base_ref: Some(&c1),
                head_ref: Some(&c2),
                path: None,
                max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(stat_diff.output.contains("a.txt"));
        assert!(stat_diff.output.contains("b.txt"));
        assert!(!stat_diff.truncated);

        // Path filter restricts diff to a.txt only.
        let path_diff = readonly_git_diff(
            repo.path(),
            &ReadOnlyGitDiffRequest {
                stat_only: false,
                staged: false,
                base_ref: Some(&c1),
                head_ref: Some(&c2),
                path: Some("a.txt"),
                max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(path_diff.output.contains("a.txt"));
        assert!(!path_diff.output.contains("b.txt"));

        // Root commit with headRef only works.
        let root_diff = readonly_git_diff(
            repo.path(),
            &ReadOnlyGitDiffRequest {
                stat_only: true,
                staged: false,
                base_ref: None,
                head_ref: Some(&c1),
                path: None,
                max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(root_diff.output.contains("a.txt"));

        // Staged diff excludes unstaged changes.
        let staged_diff = readonly_git_diff(
            repo.path(),
            &ReadOnlyGitDiffRequest {
                stat_only: false,
                staged: true,
                base_ref: None,
                head_ref: None,
                path: None,
                max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(staged_diff.output.contains("staged.txt"));
        assert!(!staged_diff.output.contains("modified"));

        // UTF-8 safe byte truncation caps output length.
        let truncated_diff = readonly_git_diff(
            repo.path(),
            &ReadOnlyGitDiffRequest {
                stat_only: false,
                staged: false,
                base_ref: Some(&c1),
                head_ref: Some(&c2),
                path: Some("b.txt"),
                max_bytes: 256,
            },
        )
        .unwrap();
        assert!(truncated_diff.truncated);
        assert!(truncated_diff.output.len() <= 256);

        // Log respects limit and reports truncated truthfully.
        let log = readonly_git_log(
            repo.path(),
            &ReadOnlyGitLogRequest {
                ref_name: Some("HEAD"),
                path: None,
                limit: 1,
                max_bytes: DEFAULT_READONLY_LOG_MAX_BYTES,
            },
        )
        .unwrap();
        assert_eq!(log.commits.len(), 1);
        assert_eq!(log.commits[0].subject, "second commit");
        assert!(log.truncated);

        // Reject invalid limits & staged+ref combo.
        assert!(
            readonly_git_log(
                repo.path(),
                &ReadOnlyGitLogRequest {
                    ref_name: None,
                    path: None,
                    limit: 51,
                    max_bytes: DEFAULT_READONLY_LOG_MAX_BYTES,
                },
            )
            .is_err()
        );
        assert!(
            readonly_git_diff(
                repo.path(),
                &ReadOnlyGitDiffRequest {
                    stat_only: false,
                    staged: true,
                    base_ref: Some("HEAD"),
                    head_ref: None,
                    path: None,
                    max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
                },
            )
            .is_err()
        );
    }

    #[test]
    fn readonly_git_queries_bound_to_monorepo_subdir_never_leak_parent_content() {
        let repo = TempRepo::new();
        let frontend = repo.path().join("frontend");
        fs::create_dir_all(&frontend).unwrap();
        repo.git(&["init", "-b", "main"]);
        repo.git(&["config", "user.email", "test@example.com"]);
        repo.git(&["config", "user.name", "Test"]);
        fs::write(repo.path().join("secret.txt"), "top-secret-v1\n").unwrap();
        fs::write(frontend.join("app.ts"), "export const v = 1;\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "initial monorepo commit"]);

        // Commit touching ONLY parent secret.txt (must not appear in frontend log/diff).
        fs::write(repo.path().join("secret.txt"), "top-secret-v2\n").unwrap();
        repo.git(&["add", "secret.txt"]);
        repo.git(&["commit", "-m", "parent secret only commit"]);

        // Dirty parent secret.txt + dirty frontend/app.ts.
        fs::write(repo.path().join("secret.txt"), "top-secret-dirty\n").unwrap();
        fs::write(frontend.join("app.ts"), "export const v = 2;\n").unwrap();

        let status = readonly_git_status(&frontend, DEFAULT_READONLY_STATUS_MAX_FILES).unwrap();
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].path, "frontend/app.ts");
        assert!(!status.files.iter().any(|f| f.path.contains("secret.txt")));

        let diff = readonly_git_diff(
            &frontend,
            &ReadOnlyGitDiffRequest {
                stat_only: false,
                staged: false,
                base_ref: None,
                head_ref: None,
                path: None,
                max_bytes: DEFAULT_READONLY_DIFF_MAX_BYTES,
            },
        )
        .unwrap();
        assert!(diff.output.contains("export const v = 2;"));
        assert!(!diff.output.contains("secret.txt"));
        assert!(!diff.output.contains("top-secret-dirty"));

        let log = readonly_git_log(
            &frontend,
            &ReadOnlyGitLogRequest {
                ref_name: Some("HEAD"),
                path: None,
                limit: 10,
                max_bytes: DEFAULT_READONLY_LOG_MAX_BYTES,
            },
        )
        .unwrap();
        assert_eq!(log.commits.len(), 1);
        assert_eq!(log.commits[0].subject, "initial monorepo commit");
    }

    #[test]
    fn ambiguous_branch_and_tag_short_name_falls_back_to_git_precedence() {
        let repo = TempRepo::new();
        repo.git(&["init", "-b", "main"]);
        repo.git(&["config", "user.email", "test@example.com"]);
        repo.git(&["config", "user.name", "Test"]);
        fs::write(repo.path().join("f.txt"), "v1\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "tagged commit"]);
        let tag_sha = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["tag", "shared-ref"]);

        repo.git(&["checkout", "-b", "shared-ref"]);
        fs::write(repo.path().join("f.txt"), "v2\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "branch commit"]);
        let branch_sha = repo.git(&["rev-parse", "HEAD"]);
        assert_ne!(tag_sha, branch_sha);

        let fast_refs::FastLookup::Value(Some(snap)) = fast_refs::read_repo_snapshot(repo.path())
        else {
            panic!("expected readable repo snapshot");
        };
        assert!(matches!(
            fast_resolve_commit_oid(&snap, "shared-ref"),
            fast_refs::FastLookup::Fallback
        ));
        assert!(matches!(
            fast_resolve_commit_oid(&snap, "main"),
            fast_refs::FastLookup::Value(Some(ref oid)) if oid == &tag_sha
        ));

        let (resolved_name, resolved_sha) =
            resolve_verified_commit_sha(repo.path(), "shared-ref", "ref").unwrap();
        assert_eq!(resolved_name, "shared-ref");
        assert_eq!(resolved_sha, tag_sha);
    }
}
