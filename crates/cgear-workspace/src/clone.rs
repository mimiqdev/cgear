//! Safe Git repository cloning helpers (URL validation, option-injection defense, timeout).

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

use crate::vcs::{current_branch, git_base_command};

/// Default wall-clock timeout for `git clone`.
pub const DEFAULT_CLONE_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum stderr bytes retained for error diagnostics.
const MAX_CLONE_DIAG_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone)]
pub struct CloneRepositoryRequest {
    pub url: String,
    pub destination_dir: PathBuf,
    pub branch: Option<String>,
    pub timeout: Option<Duration>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneRepositoryResult {
    pub path: PathBuf,
    pub remote_url: String,
    pub repository: Option<String>,
    pub branch: Option<String>,
}

/// Validates a Git clone URL against an explicit allowlist of schemes and SCP syntax.
/// Rejects option injection (`-`), control characters, whitespace, and dangerous schemes
/// such as `ext::`, `ftp://`, `javascript:`, or bare local paths.
pub fn validate_clone_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("clone URL must not be empty");
    }
    if trimmed.starts_with('-') {
        bail!("invalid clone URL: must not start with '-'");
    }
    if trimmed.chars().any(|c| c.is_ascii_control() || c.is_whitespace()) {
        bail!("invalid clone URL: must not contain whitespace or control characters");
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .or_else(|| lower.strip_prefix("ssh://"))
    {
        let authority_and_path = rest;
        if authority_and_path.is_empty() {
            bail!("invalid clone URL: missing host");
        }
        let authority = authority_and_path.split(['/', '?', '#']).next().unwrap_or("");
        let host = authority.rsplit('@').next().unwrap_or("");
        if host.is_empty() || host.starts_with('-') {
            bail!("invalid clone URL: missing host");
        }
        return Ok(trimmed.to_owned());
    }

    if let Some(path_part) = trimmed.strip_prefix("file://").or_else(|| {
        if lower.starts_with("file://") {
            Some(&trimmed[7..])
        } else {
            None
        }
    }) {
        if path_part.is_empty() || !path_part.starts_with('/') {
            bail!("invalid file:// clone URL: must specify an absolute path");
        }
        if path_part.contains('\0') {
            bail!("invalid file:// clone URL: contains NUL byte");
        }
        return Ok(trimmed.to_owned());
    }

    // SCP-like SSH syntax: git@host:owner/repo.git
    if let Some(after_at) = trimmed.strip_prefix("git@")
        && let Some((host, repo_path)) = after_at.split_once(':')
    {
        if host.is_empty()
            || host.starts_with('-')
            || host.contains('/')
            || host.contains('\\')
            || host.contains('@')
        {
            bail!("invalid SSH clone URL: invalid host");
        }
        if repo_path.is_empty() || repo_path.starts_with('-') {
            bail!("invalid SSH clone URL: invalid repository path");
        }
        return Ok(trimmed.to_owned());
    }

    bail!("unsupported clone URL scheme; expected https://, http://, ssh://, file://, or git@host:path")
}

/// Strips embedded credentials (and query/fragment parameters on HTTP(S) URLs)
/// before returning or logging.
pub fn redact_clone_url(url: &str) -> String {
    let lower = url.to_ascii_lowercase();
    for prefix in ["https://", "http://", "ssh://"] {
        if lower.starts_with(prefix) {
            let rest = &url[prefix.len()..];
            let scheme = &url[..prefix.len()];
            let split_idx = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let authority = &rest[..split_idx];
            let tail = &rest[split_idx..];
            if prefix == "ssh://" {
                if let Some((userinfo, host)) = authority.rsplit_once('@') {
                    // Preserve username (e.g. git@) when no password is present.
                    if let Some((user, _pass)) = userinfo.split_once(':') {
                        return format!("{scheme}{user}@{host}{tail}");
                    }
                }
                return url.to_owned();
            }
            let host = match authority.rsplit_once('@') {
                Some((_userinfo, h)) => h,
                None => authority,
            };
            let tail_no_query = tail.split(['?', '#']).next().unwrap_or("");
            return format!("{scheme}{host}{tail_no_query}");
        }
    }
    url.to_owned()
}

/// Validates a single directory name component (no path separators, traversal, or leading `-`).
pub fn validate_destination_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        bail!("destination name must not be empty");
    }
    if trimmed == "." || trimmed == ".." {
        bail!("invalid destination name: path traversal is not allowed");
    }
    if trimmed.starts_with('-') {
        bail!("invalid destination name: must not start with '-'");
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
        bail!("invalid destination name: must be a single path segment without separators");
    }
    Ok(trimmed.to_owned())
}

/// Validates a clone destination path does not contain `..` traversal or NUL bytes.
pub fn validate_destination_path(path: &Path) -> Result<PathBuf> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() {
        bail!("destination directory must not be empty");
    }
    if raw.contains('\0') {
        bail!("destination directory contains a NUL byte");
    }
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            bail!("destination directory must not contain '..' traversal");
        }
    }
    Ok(path.to_path_buf())
}

/// Validates a Git branch name passed to `git clone --branch`.
pub fn validate_branch_name(branch: &str) -> Result<String> {
    let trimmed = branch.trim();
    if trimmed.is_empty() {
        bail!("branch name must not be empty");
    }
    if trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("//")
        || trimmed.contains("@{")
        || trimmed
            .chars()
            .any(|c| c.is_ascii_control() || c.is_whitespace() || "~^:?*[\\".contains(c))
    {
        bail!("invalid branch name: {trimmed}");
    }
    Ok(trimmed.to_owned())
}

/// Infers a safe repository folder name from a Git clone URL.
pub fn infer_repo_name(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    let last_segment = if let Some(after_at) = without_query.strip_prefix("git@")
        && let Some((_host, path)) = after_at.split_once(':')
    {
        path.rsplit('/').next()
    } else {
        without_query.rsplit('/').next()
    }?;
    let stripped = last_segment
        .strip_suffix(".git")
        .unwrap_or(last_segment)
        .trim();
    validate_destination_name(stripped).ok()
}

fn is_dir_empty(path: &Path) -> Result<bool> {
    let mut entries = fs::read_dir(path)
        .with_context(|| format!("failed to inspect destination directory {}", path.display()))?;
    Ok(entries.next().is_none())
}

fn cleanup_partial_clone(dest: &Path, existed_before: bool) {
    if existed_before {
        // Only remove contents if git created a .git directory in the empty dir we started with.
        if dest.join(".git").exists()
            && let Ok(entries) = fs::read_dir(dest)
        {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let _ = fs::remove_dir_all(p);
                } else {
                    let _ = fs::remove_file(p);
                }
            }
        }
    } else {
        let _ = fs::remove_dir_all(dest);
    }
}

fn read_capped(mut reader: impl Read) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    while let Ok(n) = reader.read(&mut chunk) {
        if n == 0 {
            break;
        }
        if buf.len() < MAX_CLONE_DIAG_BYTES {
            let take = (MAX_CLONE_DIAG_BYTES - buf.len()).min(n);
            buf.extend_from_slice(&chunk[..take]);
        }
    }
    buf
}

/// Clones a Git repository into `req.destination_dir` safely and non-interactively.
pub fn clone_repository(req: CloneRepositoryRequest) -> Result<CloneRepositoryResult> {
    let url = validate_clone_url(&req.url)?;
    let branch = req
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(validate_branch_name)
        .transpose()?;
    let raw_dest = validate_destination_path(&req.destination_dir)?;
    let dest = if raw_dest.is_absolute() {
        raw_dest
    } else {
        std::env::current_dir()
            .context("failed to resolve current directory")?
            .join(raw_dest)
    };

    let dest_name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| anyhow::anyhow!("destination directory must have a valid folder name"))?;
    let dest_name = validate_destination_name(dest_name)?;
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow::anyhow!("destination directory must have a parent directory"))?;

    let existed_before = match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if !meta.is_dir() {
                bail!(
                    "destination path already exists and is not a directory: {}",
                    dest.display()
                );
            }
            if !is_dir_empty(&dest)? {
                bail!(
                    "destination directory already exists and is not empty: {}",
                    dest.display()
                );
            }
            true
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            return Err(err).with_context(|| {
                format!("failed to inspect destination path {}", dest.display())
            });
        }
    };

    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create parent directory {}", parent.display()))?;
    let canonical_parent = fs::canonicalize(parent)
        .with_context(|| format!("failed to canonicalize parent directory {}", parent.display()))?;
    let target_dest = canonical_parent.join(&dest_name);

    let timeout = req.timeout.unwrap_or(DEFAULT_CLONE_TIMEOUT);
    let mut cmd = git_base_command(&canonical_parent);
    cmd.args(["-c", "protocol.ext.allow=never", "clone"]);
    if let Some(ref b) = branch {
        cmd.args(["--branch", b]);
    }
    cmd.args(["--", &url, &dest_name]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to spawn git clone for {}", redact_clone_url(&url)))?;
    let stdout_handle = child
        .stdout
        .take()
        .map(|s| std::thread::spawn(move || read_capped(s)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|s| std::thread::spawn(move || read_capped(s)));

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    cleanup_partial_clone(&target_dest, existed_before);
                    bail!(
                        "git clone timed out after {} seconds",
                        timeout.as_secs()
                    );
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                cleanup_partial_clone(&target_dest, existed_before);
                return Err(err).context("failed while waiting for git clone");
            }
        }
    };

    let _stdout = stdout_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let stderr = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();

    if !status.success() {
        cleanup_partial_clone(&target_dest, existed_before);
        let detail = String::from_utf8_lossy(&stderr).trim().to_owned();
        if detail.is_empty() {
            bail!("git clone failed (exit {})", status.code().unwrap_or(-1));
        }
        bail!("git clone failed: {detail}");
    }

    let canonical_dest = fs::canonicalize(&target_dest).unwrap_or(target_dest);
    let checked_out_branch = current_branch(&canonical_dest);
    Ok(CloneRepositoryResult {
        path: canonical_dest,
        remote_url: redact_clone_url(&url),
        repository: infer_repo_name(&url),
        branch: checked_out_branch,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_allowed_schemes_and_rejects_injection() {
        assert!(validate_clone_url("https://github.com/org/repo.git").is_ok());
        assert!(validate_clone_url("http://127.0.0.1:3000/org/repo.git").is_ok());
        assert!(validate_clone_url("ssh://git@github.com/org/repo.git").is_ok());
        assert!(validate_clone_url("git@github.com:org/repo.git").is_ok());
        assert!(validate_clone_url("file:///tmp/repo.git").is_ok());

        assert!(validate_clone_url("-u/bin/sh").is_err());
        assert!(validate_clone_url("--upload-pack=evil").is_err());
        assert!(validate_clone_url("ext::sh -c id").is_err());
        assert!(validate_clone_url("ftp://example.com/repo.git").is_err());
        assert!(validate_clone_url("javascript:alert(1)").is_err());
        assert!(validate_clone_url("/tmp/bare.git").is_err());
        assert!(validate_clone_url("git@-host:org/repo.git").is_err());
        assert!(validate_clone_url("git@host:-repo.git").is_err());
        assert!(validate_clone_url("https://example.com/repo.git\n--evil").is_err());
    }

    #[test]
    fn infers_repo_names_and_rejects_traversal() {
        assert_eq!(
            infer_repo_name("https://github.com/org/my-repo.git").as_deref(),
            Some("my-repo")
        );
        assert_eq!(
            infer_repo_name("git@github.com:org/c-gear.git").as_deref(),
            Some("c-gear")
        );
        assert_eq!(
            infer_repo_name("file:///tmp/fixtures/sample.git/").as_deref(),
            Some("sample")
        );
        assert_eq!(infer_repo_name("https://github.com/org/.."), None);

        assert!(validate_destination_name("..").is_err());
        assert!(validate_destination_name(".").is_err());
        assert!(validate_destination_name("a/b").is_err());
        assert!(validate_destination_name("a\\b").is_err());
        assert!(validate_destination_name("-repo").is_err());
        assert!(validate_destination_path(Path::new("/tmp/a/../b")).is_err());
    }

    #[test]
    fn redacts_embedded_credentials() {
        assert_eq!(
            redact_clone_url("https://user:secret@github.com/org/repo.git"),
            "https://github.com/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("https://token@host/org/repo.git?private_token=secret"),
            "https://host/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("https://host/org/repo.git?access_token=secret#section"),
            "https://host/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("http://host/org/repo.git#fragment"),
            "http://host/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("ssh://git:secret@github.com/org/repo.git"),
            "ssh://git@github.com/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("ssh://git@github.com/org/repo.git"),
            "ssh://git@github.com/org/repo.git"
        );
        assert_eq!(
            redact_clone_url("git@github.com:org/repo.git"),
            "git@github.com:org/repo.git"
        );
    }
}
