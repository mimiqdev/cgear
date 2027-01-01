//! Hidden Git checkpoints and working-tree rollback.
//!
//! Capture writes a full working-tree snapshot using a throwaway `GIT_INDEX_FILE` and a hidden
//! commit under `refs/cgear/checkpoints/<thread_id>/<run_id>`, so the user's real index, HEAD,
//! and branch history are never modified.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail, ensure};
use cgear_contracts::{CheckpointRollbackSafety, RunId, ThreadId, ThreadTurnRepositoryDiff};

use crate::vcs::{
    MAX_DIFF_PATCH_BYTES, fast_refs, git_base_command, git_succeeds,
    run_git_bounded_with_index_path, run_git_output, run_git_stdout,
};

/// Ends a checkpoint diff the server cut off at its output size limit.
pub const CHECKPOINT_DIFF_TRUNCATED_MARKER: &str = "\n\n[truncated]";

/// Git's well-known empty tree object SHA-1.
pub const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn sanitize_ref_segment(segment: &str) -> String {
    let cleaned: String = segment
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "id".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Hidden ref used for `thread_id`'s checkpoint at `run_id`.
pub fn checkpoint_ref(thread_id: &ThreadId, run_id: &RunId) -> String {
    format!(
        "refs/cgear/checkpoints/{}/{}",
        sanitize_ref_segment(thread_id.as_str()),
        sanitize_ref_segment(run_id.as_str())
    )
}

/// Hidden ref used for `thread_id`'s pre-turn baseline snapshot (captured before the thread's
/// first turn so pre-existing uncommitted working-tree edits are excluded from thread diffs).
pub fn baseline_checkpoint_ref(thread_id: &ThreadId) -> String {
    format!(
        "refs/cgear/checkpoints/{}/__baseline__",
        sanitize_ref_segment(thread_id.as_str())
    )
}

const NESTED_REPO_SKIP_NAMES: &[&str] = &[".git", "node_modules", "target", ".nsh"];
const NESTED_REPO_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(10);
const MAX_NESTED_REPO_CACHE_ROOTS: usize = 16;
const MAX_NESTED_REPO_STAT_DIRS: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
struct NestedRepoDirStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ino: u64,
}

fn dir_stamp(path: &Path) -> Option<NestedRepoDirStamp> {
    let meta = fs::symlink_metadata(path).ok()?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(NestedRepoDirStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino: meta.ino(),
    })
}

struct CachedNestedRepos {
    repos: Vec<(PathBuf, String)>,
    stamps: Vec<(PathBuf, Option<NestedRepoDirStamp>)>,
    built_at: std::time::Instant,
    last_used: std::time::Instant,
}

fn nested_repos_cache() -> &'static std::sync::Mutex<std::collections::HashMap<PathBuf, CachedNestedRepos>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<PathBuf, CachedNestedRepos>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn nested_repo_stamps_valid(stamps: &[(PathBuf, Option<NestedRepoDirStamp>)]) -> bool {
    stamps.iter().all(|(path, expected)| dir_stamp(path) == *expected)
}

/// Discover nested Git repositories inside `root_path` (excluding `root_path` itself).
/// Returns `(canonical_repo_path, posix_relative_path)` sorted by `relative_path`.
/// Does not apply parent `.gitignore` or `.git/info/exclude` rules so independent nested
/// checkouts remain covered by checkpoints, diffs, evidence checks, and rollback.
/// Caches results per canonical root validated by directory metadata stamps.
pub fn discover_nested_git_repositories(
    root_path: impl AsRef<Path>,
) -> Result<Vec<(PathBuf, String)>> {
    let root = fs::canonicalize(root_path.as_ref())?;
    if let Ok(mut cache) = nested_repos_cache().lock()
        && let Some(entry) = cache.get_mut(&root)
    {
        if entry.built_at.elapsed() < NESTED_REPO_CACHE_TTL
            && nested_repo_stamps_valid(&entry.stamps)
        {
            entry.last_used = std::time::Instant::now();
            return Ok(entry.repos.clone());
        }
        cache.remove(&root);
    }

    let mut found = Vec::new();
    let mut stamps: Vec<(PathBuf, Option<NestedRepoDirStamp>)> = Vec::new();
    let mut track_stamps = true;

    fn walk(
        dir: &Path,
        rel: &str,
        found: &mut Vec<(PathBuf, String)>,
        stamps: &mut Vec<(PathBuf, Option<NestedRepoDirStamp>)>,
        track_stamps: &mut bool,
    ) -> Result<()> {
        if *track_stamps {
            if stamps.len() < MAX_NESTED_REPO_STAT_DIRS {
                stamps.push((dir.to_path_buf(), dir_stamp(dir)));
            } else {
                *track_stamps = false;
            }
        }
        let entries = fs::read_dir(dir)
            .with_context(|| format!("scan repositories in {}", dir.display()))?;
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("non-UTF-8 directory under {}", dir.display()))?;
            if NESTED_REPO_SKIP_NAMES.contains(&name.as_str()) {
                continue;
            }
            let path = entry.path();
            let child_rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            let git_marker = path.join(".git");
            if git_marker.try_exists()? {
                if *track_stamps {
                    if stamps.len() + 2 <= MAX_NESTED_REPO_STAT_DIRS {
                        let path_stamp = dir_stamp(&path);
                        let marker_stamp = dir_stamp(&git_marker);
                        stamps.push((path.clone(), path_stamp));
                        stamps.push((git_marker, marker_stamp));
                    } else {
                        *track_stamps = false;
                    }
                }
                let canonical = fs::canonicalize(&path).unwrap_or(path);
                found.push((canonical, child_rel));
            } else {
                walk(&path, &child_rel, found, stamps, track_stamps)?;
            }
        }
        Ok(())
    }

    walk(&root, "", &mut found, &mut stamps, &mut track_stamps)?;
    found.sort_by(|a, b| a.1.cmp(&b.1));

    if track_stamps
        && let Ok(mut cache) = nested_repos_cache().lock()
    {
        if !cache.contains_key(&root)
            && cache.len() >= MAX_NESTED_REPO_CACHE_ROOTS
            && let Some(lru) = cache
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
        {
            cache.remove(&lru);
        }
        let now = std::time::Instant::now();
        cache.insert(
            root,
            CachedNestedRepos {
                repos: found.clone(),
                stamps,
                built_at: now,
                last_used: now,
            },
        );
    }

    Ok(found)
}

fn ensure_git_worktree(root: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(root)
        .with_context(|| format!("workspace root does not exist: {}", root.display()))?;
    let output = run_git_output(&canonical, &["rev-parse", "--is-inside-work-tree"])?;
    if !output.status.success() || String::from_utf8_lossy(&output.stdout).trim() != "true" {
        bail!("{} is not a Git repository", root.display());
    }
    Ok(canonical)
}

fn run_with_index(root: &Path, index_path: &Path, args: &[&str]) -> Result<std::process::Output> {
    let mut command = git_base_command(root);
    command.env("GIT_INDEX_FILE", index_path);
    command.args(args);
    command
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))
}

fn run_with_index_stdin(
    root: &Path,
    index_path: &Path,
    args: &[&str],
    stdin_bytes: &[u8],
) -> Result<std::process::Output> {
    let mut command = git_base_command(root);
    command.env("GIT_INDEX_FILE", index_path);
    command.args(args);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_bytes);
    }
    child
        .wait_with_output()
        .with_context(|| format!("failed to wait for git {}", args.join(" ")))
}

fn write_index_tree(root: &Path, index_path: &Path) -> Result<String> {
    let tree_output = run_with_index(root, index_path, &["write-tree"])?;
    if !tree_output.status.success() {
        bail!(
            "git write-tree failed: {}",
            String::from_utf8_lossy(&tree_output.stderr).trim()
        );
    }
    let tree_sha = String::from_utf8_lossy(&tree_output.stdout)
        .trim()
        .to_owned();
    if tree_sha.is_empty() {
        bail!("git write-tree produced an empty tree id");
    }
    Ok(tree_sha)
}

fn working_tree_tree_sha(root: &Path) -> Result<String> {
    with_working_tree_index(root, |index_path| write_index_tree(root, index_path))
}

const MAX_FAST_INDEX_BYTES: u64 = 64 * 1024 * 1024;
const INDEX_FLAG_ASSUME_VALID: u16 = 0x8000;
const INDEX_FLAG_EXTENDED: u16 = 0x4000;
const INDEX_EXT_FLAG_SKIP_WORKTREE: u16 = 0x4000;
const INDEX_FLAG_NAME_MASK: u16 = 0x0FFF;
const SHA1_BYTES: usize = 20;

/// Inspect a Git index file (v2/v3, SHA-1) without spawning `git`.
/// Returns `Some(false)` only when every entry parses cleanly without
/// `assume-unchanged` or `skip-worktree` flags and no split/sparse index
/// extensions are present. Returns `None` on unsupported formats (v4, SHA-256,
/// split-index `link`, sparse-index `sdir`, or unexpected layouts) so callers
/// fall back to `git read-tree`.
fn index_bytes_have_skip_flags(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 12 + SHA1_BYTES || &bytes[0..4] != b"DIRC" {
        return None;
    }
    let version = u32::from_be_bytes(bytes[4..8].try_into().ok()?);
    if version != 2 && version != 3 {
        return None;
    }
    let entry_count = u32::from_be_bytes(bytes[8..12].try_into().ok()?) as usize;
    let body_end = bytes.len() - SHA1_BYTES;
    let mut cursor = 12usize;

    for _ in 0..entry_count {
        let flags_end = cursor.checked_add(62)?;
        if flags_end > body_end {
            return None;
        }
        let flags = u16::from_be_bytes(bytes[cursor + 60..flags_end].try_into().ok()?);
        if flags & INDEX_FLAG_ASSUME_VALID != 0 {
            return Some(true);
        }
        let header_size = if flags & INDEX_FLAG_EXTENDED != 0 {
            if version < 3 {
                return None;
            }
            let ext_end = cursor.checked_add(64)?;
            if ext_end > body_end {
                return None;
            }
            let ext_flags = u16::from_be_bytes(bytes[cursor + 62..ext_end].try_into().ok()?);
            if ext_flags & INDEX_EXT_FLAG_SKIP_WORKTREE != 0 {
                return Some(true);
            }
            64usize
        } else {
            62usize
        };
        let name_start = cursor.checked_add(header_size)?;
        let raw_name_len = (flags & INDEX_FLAG_NAME_MASK) as usize;
        let name_len = if raw_name_len < INDEX_FLAG_NAME_MASK as usize {
            let nul_pos = name_start.checked_add(raw_name_len)?;
            if nul_pos >= body_end || bytes[nul_pos] != 0 {
                return None;
            }
            raw_name_len
        } else {
            memchr::memchr(0, &bytes[name_start..body_end])?
        };
        let entry_size = (header_size.checked_add(name_len)?.checked_add(8)?) & !7;
        cursor = cursor.checked_add(entry_size)?;
    }

    while cursor < body_end {
        let ext_header_end = cursor.checked_add(8)?;
        if ext_header_end > body_end {
            return None;
        }
        let sig = &bytes[cursor..cursor + 4];
        if !sig.iter().all(|b| b.is_ascii_alphabetic()) {
            return None;
        }
        if sig == b"link" || sig == b"sdir" {
            return None;
        }
        let ext_len =
            u32::from_be_bytes(bytes[cursor + 4..ext_header_end].try_into().ok()?) as usize;
        cursor = ext_header_end.checked_add(ext_len)?;
        if cursor > body_end {
            return None;
        }
    }

    (cursor == body_end).then_some(false)
}

fn copy_real_index_to(root: &Path, dest: &Path) -> bool {
    let real_index = match fast_refs::discover_layout(root) {
        fast_refs::FastLookup::Value(Some(layout)) => layout.git_dir.join("index"),
        _ => {
            let Ok(path) = run_git_stdout(
                root,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            ) else {
                return false;
            };
            PathBuf::from(path)
        }
    };
    let Ok(mut src) = fs::File::open(&real_index) else {
        return false;
    };
    let Ok(meta) = src.metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() > MAX_FAST_INDEX_BYTES {
        return false;
    }
    let Ok(real_mtime) = meta.modified() else {
        return false;
    };
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    if src.read_to_end(&mut bytes).is_err() {
        return false;
    }
    if index_bytes_have_skip_flags(&bytes) != Some(false) {
        return false;
    }
    let Ok(mut dst) = fs::File::create(dest) else {
        return false;
    };
    if dst.write_all(&bytes).is_err() {
        return false;
    }
    // Preserve the real index mtime so Git keeps its racy-git checks intact
    // instead of trusting stale stat-cache entries against a fresh timestamp.
    dst.set_modified(real_mtime).is_ok()
}

/// Capture the working tree into a throwaway index and run `action` against it.
/// The real Git index, HEAD, and branch history are never modified.
/// Seeds the throwaway index from the repository's real index when present so Git reuses its
/// stat cache and avoids re-hashing unchanged tracked files, falling back to `read-tree`
/// when the real index has `assume-unchanged` / `skip-worktree` flags, staged deletions vs `HEAD`,
/// or an unsupported layout.
fn with_working_tree_index<T>(root: &Path, action: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let unique = uuid::Uuid::new_v4();
    let index_path = std::env::temp_dir().join(format!("cgear-checkpoint-index-{unique}.idx"));
    let lock_path = PathBuf::from(format!("{}.lock", index_path.display()));
    let outcome = (|| -> Result<T> {
        let has_head = match fast_refs::read_current_head(root) {
            fast_refs::FastLookup::Value(head) => head.is_some(),
            fast_refs::FastLookup::Fallback => {
                git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"])
            }
        };
        let seeded_from_real = copy_real_index_to(root, &index_path);
        // Pure index-vs-HEAD check: if any HEAD-tracked file is deleted in the real index
        // (e.g. `git rm --cached .env` combined with `.gitignore`), copying the index would
        // cause `git add -A` to skip it and rollback could delete the working-tree file.
        let can_reuse_seeded = seeded_from_real
            && (!has_head
                || run_with_index(
                    root,
                    &index_path,
                    &[
                        "diff-index",
                        "--cached",
                        "--no-renames",
                        "--diff-filter=D",
                        "--quiet",
                        "HEAD",
                    ],
                )
                .map(|o| o.status.success())
                .unwrap_or(false));
        let staged_ok = if can_reuse_seeded {
            run_with_index(root, &index_path, &["-c", "core.splitIndex=false", "add", "-A"])
                .map(|o| o.status.success())
                .unwrap_or(false)
        } else {
            false
        };
        if !staged_ok {
            let _ = fs::remove_file(&index_path);
            let _ = fs::remove_file(&lock_path);
            let init_args: &[&str] = if has_head {
                &["read-tree", "HEAD"]
            } else {
                &["read-tree", "--empty"]
            };
            let init = run_with_index(root, &index_path, init_args)?;
            if !init.status.success() {
                bail!(
                    "git {} failed: {}",
                    init_args.join(" "),
                    String::from_utf8_lossy(&init.stderr).trim()
                );
            }

            let staged = run_with_index(root, &index_path, &["add", "-A"])?;
            if !staged.status.success() {
                bail!(
                    "git add -A failed: {}",
                    String::from_utf8_lossy(&staged.stderr).trim()
                );
            }
        }

        action(&index_path)
    })();
    let _ = fs::remove_file(&index_path);
    let _ = fs::remove_file(&lock_path);
    outcome
}

fn prepare_snapshot(root: &Path, message: &str) -> Result<(String, String)> {
    let tree = working_tree_tree_sha(root)?;
    let head = if git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]) {
        Some(run_git_stdout(root, &["rev-parse", "HEAD"])?)
    } else {
        None
    };
    Ok((commit_tree(root, &tree, head.as_deref(), message)?, tree))
}

fn commit_tree(root: &Path, tree_sha: &str, head: Option<&str>, message: &str) -> Result<String> {
    let mut commit_args: Vec<&str> = vec!["commit-tree", tree_sha];
    if let Some(parent) = head {
        commit_args.push("-p");
        commit_args.push(parent);
    }
    commit_args.push("-m");
    commit_args.push(message);

    let mut commit_command: Command = git_base_command(root);
    commit_command
        .env("GIT_AUTHOR_NAME", "c-gear")
        .env("GIT_AUTHOR_EMAIL", "mmq@localhost")
        .env("GIT_COMMITTER_NAME", "c-gear")
        .env("GIT_COMMITTER_EMAIL", "mmq@localhost")
        .args(&commit_args);
    let commit_output = commit_command
        .output()
        .context("failed to spawn git commit-tree")?;
    if !commit_output.status.success() {
        bail!(
            "git commit-tree failed: {}",
            String::from_utf8_lossy(&commit_output.stderr).trim()
        );
    }
    let commit_sha = String::from_utf8_lossy(&commit_output.stdout)
        .trim()
        .to_owned();
    if commit_sha.is_empty() {
        bail!("git commit-tree produced an empty commit id");
    }

    Ok(commit_sha)
}

/// Idempotently capture the pre-thread baseline working tree of `root_path` (and any nested Git
/// repositories) at `baseline_checkpoint_ref(thread_id)`. Skips any repo where the baseline ref
/// already exists so subsequent turns never overwrite the original thread starting point.
/// Also supports non-Git container directories that hold one or more nested Git repositories.
pub fn capture_baseline_checkpoint(
    root_path: impl AsRef<Path>,
    thread_id: &ThreadId,
) -> Result<(String, String)> {
    let canonical_root = fs::canonicalize(root_path.as_ref()).with_context(|| {
        format!(
            "workspace root does not exist: {}",
            root_path.as_ref().display()
        )
    })?;
    let git_ref = baseline_checkpoint_ref(thread_id);
    let message = format!("cgear baseline {thread_id}");
    let tree_spec = format!("{git_ref}^{{tree}}");
    let repos = checkpoint_repositories(&canonical_root)?;
    let mut primary = None;
    for (root, label) in repos {
        let tree = if git_succeeds(&root, &["rev-parse", "--verify", "--quiet", &tree_spec]) {
            run_git_stdout(&root, &["rev-parse", "--verify", &tree_spec])?
        } else {
            let (commit, tree) = prepare_snapshot(&root, &message)
                .with_context(|| format!("baseline capture failed for {label}"))?;
            run_git_stdout(&root, &["update-ref", &git_ref, &commit, ""])?;
            tree
        };
        primary.get_or_insert(tree);
    }
    Ok((git_ref, primary.context("no baseline repository")?))
}

/// Capture the entire working tree of `root_path` (and any nested Git repositories) as a hidden
/// checkpoint commit. Returns `(git_ref, tree_sha)`. The real Git index and branch history stay
/// untouched. Also supports non-Git container directories that hold nested Git repositories.
pub fn capture_checkpoint(
    root_path: impl AsRef<Path>,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<(String, String)> {
    let canonical_root = fs::canonicalize(root_path.as_ref()).with_context(|| {
        format!(
            "workspace root does not exist: {}",
            root_path.as_ref().display()
        )
    })?;
    let git_ref = checkpoint_ref(thread_id, run_id);
    let repos = checkpoint_repositories(&canonical_root)?;
    let labels: Vec<_> = repos.iter().map(|(_, label)| label.as_str()).collect();
    let batch = uuid::Uuid::new_v4().to_string();
    let mut snapshots = Vec::new();
    for (root, label) in &repos {
        // Every member records the complete set, even in a plain container without a root ref.
        let scope = serde_json::to_string(&(&git_ref, &batch, &labels, label))?;
        let message = format!("cgear checkpoint {thread_id}/{run_id}\n\nCgear-Scope: {scope}");
        let pair = prepare_snapshot(root, &message)
            .with_context(|| format!("checkpoint capture failed for {label}"))?;
        snapshots.push(pair);
    }
    // Prepare every object before publishing any ref. A failed publication still
    // cannot pass rollback preflight with a mixture of two capture batches.
    for ((root, label), (commit, _)) in repos.iter().zip(&snapshots) {
        run_git_stdout(root, &["update-ref", &git_ref, commit])
            .with_context(|| format!("cannot publish checkpoint for {label}"))?;
    }
    Ok((git_ref, snapshots[0].1.clone()))
}

fn is_present_object_type(line: &str) -> bool {
    matches!(line, "blob" | "tree" | "commit" | "tag")
}

fn batch_check_object_types(repo: &Path, specs: &[String]) -> Vec<Option<String>> {
    if specs.is_empty() {
        return Vec::new();
    }
    let mut stdin_buf = String::new();
    for spec in specs {
        stdin_buf.push_str(spec);
        stdin_buf.push('\n');
    }
    let mut command = git_base_command(repo);
    command
        .args(["cat-file", "--batch-check=%(objecttype)"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        return vec![None; specs.len()];
    };
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return vec![None; specs.len()];
    };
    let Some(mut stdout_pipe) = child.stdout.take() else {
        drop(stdin);
        let _ = child.kill();
        let _ = child.wait();
        return vec![None; specs.len()];
    };
    let stdout_bytes = std::thread::scope(|scope| {
        let writer = scope.spawn(move || {
            let write_res = stdin.write_all(stdin_buf.as_bytes());
            drop(stdin);
            write_res
        });
        let mut buf = Vec::new();
        let read_ok = stdout_pipe.read_to_end(&mut buf).is_ok();
        let write_ok = matches!(writer.join(), Ok(Ok(())));
        (read_ok && write_ok).then_some(buf)
    });
    let Ok(status) = child.wait() else {
        return vec![None; specs.len()];
    };
    let Some(stdout_bytes) = stdout_bytes else {
        return vec![None; specs.len()];
    };
    if !status.success() {
        return vec![None; specs.len()];
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let mut results: Vec<Option<String>> = stdout
        .lines()
        .take(specs.len())
        .map(|line| is_present_object_type(line).then(|| line.to_owned()))
        .collect();
    results.resize(specs.len(), None);
    results
}

fn batch_check_objects(repo: &Path, specs: &[String]) -> Vec<bool> {
    batch_check_object_types(repo, specs)
        .into_iter()
        .map(|ty| ty.is_some())
        .collect()
}

/// Whether each workspace-relative path exists in checkpoint `git_ref` and each commit
/// exists in one of the checkpointed repositories, in request order. A path inside a
/// nested repository is looked up in that repository's checkpoint.
pub fn inspect_checkpoint_evidence(
    root_path: impl AsRef<Path>,
    git_ref: &str,
    paths: &[String],
    commits: &[String],
) -> Result<(Vec<bool>, Vec<bool>)> {
    let git_ref = git_ref.trim();
    ensure!(!git_ref.is_empty() && !git_ref.starts_with('-'), "invalid checkpoint ref: {git_ref}");
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    let repos = checkpoint_repositories(&root)?;
    let has_ref: Vec<bool> = repos
        .iter()
        .map(|(repo, _)| checkpoint_ref_exists(repo, git_ref))
        .collect();

    // Assign each requested path to its owning repo once, then run a single
    // `git cat-file --batch-check` per repository covering all paths and commits.
    let mut path_queries: Vec<Vec<(usize, String)>> = vec![Vec::new(); repos.len()];
    for (idx, path) in paths.iter().enumerate() {
        let path = path.trim_start_matches("./").trim_end_matches('/');
        let owner = repos
            .iter()
            .enumerate()
            .filter_map(|(repo_idx, (_, label))| {
                let rel = if label == "." {
                    Some(path)
                } else {
                    path.strip_prefix(label.as_str()).and_then(|rest| rest.strip_prefix('/'))
                }?;
                Some((label.len(), repo_idx, rel))
            })
            .max_by_key(|(len, ..)| *len);
        if let Some((_, repo_idx, rel)) = owner
            && !rel.is_empty()
            && !rel.contains('\n')
            && has_ref[repo_idx]
        {
            path_queries[repo_idx].push((idx, format!("{git_ref}:{rel}")));
        }
    }

    let valid_commits: Vec<(usize, String)> = commits
        .iter()
        .enumerate()
        .filter(|(_, sha)| !sha.starts_with('-') && !sha.contains('\n') && !sha.is_empty())
        .map(|(idx, sha)| (idx, format!("{sha}^{{commit}}")))
        .collect();

    let mut found_paths = vec![false; paths.len()];
    let mut found_commits = vec![false; commits.len()];

    for (repo_idx, (repo, _)) in repos.iter().enumerate() {
        let mut specs = Vec::with_capacity(path_queries[repo_idx].len() + valid_commits.len());
        let p_len = path_queries[repo_idx].len();
        for (_, spec) in &path_queries[repo_idx] {
            specs.push(spec.clone());
        }
        for (c_idx, spec) in &valid_commits {
            if !found_commits[*c_idx] {
                specs.push(spec.clone());
            }
        }
        let batch = batch_check_objects(repo, &specs);
        for (slot, &(p_idx, _)) in path_queries[repo_idx].iter().enumerate() {
            if batch[slot] {
                found_paths[p_idx] = true;
            }
        }
        let mut cursor = p_len;
        for (c_idx, _) in &valid_commits {
            if !found_commits[*c_idx] {
                if batch.get(cursor).copied().unwrap_or(false) {
                    found_commits[*c_idx] = true;
                }
                cursor += 1;
            }
        }
    }

    Ok((found_paths, found_commits))
}

fn checkpoint_repositories(root: &Path) -> Result<Vec<(PathBuf, String)>> {
    let mut repos = discover_nested_git_repositories(root)?;
    if root.join(".git").try_exists()? || ensure_git_worktree(root).is_ok() {
        repos.insert(0, (root.to_owned(), ".".into()));
    }
    ensure!(
        !repos.is_empty(),
        "{} is not a Git repository",
        root.display()
    );
    let mut common_dirs = HashSet::new();
    for (path, label) in &repos {
        let common_dir = match fast_refs::discover_layout(path) {
            fast_refs::FastLookup::Value(Some(layout)) => layout.common_dir,
            _ => {
                let common = run_git_stdout(path, &["rev-parse", "--git-common-dir"])
                    .with_context(|| format!("cannot read repository {label}"))?;
                fs::canonicalize(path.join(common))?
            }
        };
        ensure!(
            common_dirs.insert(common_dir),
            "repository {label} shares checkpoint refs with another checkout"
        );
    }
    Ok(repos)
}

struct RestoreTarget {
    root: PathBuf,
    label: String,
    tree: String,
    cleanup: Vec<PathBuf>,
    preflight_tree: Option<String>,
    index_tree: Option<String>,
    backup_tree: Option<String>,
}

// Never let the outer checkout replace a nested worktree with a file or rewrite its contents.
fn plan_cleanup(root: &Path, tree: &str, nested: &[&str]) -> Result<Vec<PathBuf>> {
    let listing = run_git_output(root, &["ls-tree", "-r", "-z", tree])?;
    ensure!(
        listing.status.success(),
        "cannot enumerate checkpoint files"
    );
    let mut files = HashSet::new();
    for record in std::str::from_utf8(&listing.stdout)?
        .split('\0')
        .filter(|s| !s.is_empty())
    {
        let (meta, name) = record.split_once('\t').context("invalid tree entry")?;
        let path = Path::new(name);
        for child in nested {
            let other = Path::new(child);
            ensure!(
                (path == other && meta.starts_with("160000 "))
                    || (!path.starts_with(other) && !other.starts_with(path)),
                "checkpoint path {name} overlaps nested repository {child}"
            );
        }
        files.insert(path);
    }
    // Enumerate before read-tree can replace .gitignore. Never recursively remove a directory.
    let output = run_git_output(root, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    ensure!(output.status.success(), "cannot enumerate untracked files");
    let mut cleanup = Vec::new();
    for name in std::str::from_utf8(&output.stdout)?
        .split('\0')
        .filter(|s| !s.is_empty())
    {
        let path = Path::new(name);
        ensure!(
            path.is_relative() && !name.split('/').any(|s| matches!(s, ".." | ".git")),
            "unsafe file path"
        );
        if name.ends_with('/')
            || files.contains(path)
            || nested.iter().any(|repo| path.starts_with(repo))
        {
            continue;
        }
        cleanup.push(root.join(path));
    }
    Ok(cleanup)
}

fn read_scope(path: &Path, label: &str, git_ref: &str) -> Result<(String, String, Vec<String>)> {
    let commit = run_git_stdout(
        path,
        &["rev-parse", "--verify", &format!("{git_ref}^{{commit}}")],
    )
    .with_context(|| format!("checkpoint ref {git_ref} does not exist in {label}"))?;
    let message = run_git_stdout(
        path,
        &["log", "-1", "--no-show-signature", "--format=%B", &commit],
    )?;
    let scope = message
        .lines()
        .last()
        .and_then(|line| line.strip_prefix("Cgear-Scope: "))
        .with_context(|| format!("missing checkpoint scope for repository {label}"))?;
    let (reference, capture, members, owner): (String, String, Vec<String>, String) =
        serde_json::from_str(scope)?;
    uuid::Uuid::parse_str(&capture)?;
    ensure!(
        reference == git_ref && owner == *label,
        "checkpoint repository set changed at {label}"
    );
    Ok((commit, capture, members))
}

// Only compare repositories present at this endpoint. Newer checkouts may be absent,
// but every member recorded at capture time must still be accessible.
fn verify_diff_scope(repos: &[(PathBuf, String)], git_ref: &str) -> Result<()> {
    let mut expected = None;
    let mut observed = HashSet::new();
    for (path, label) in repos {
        if !checkpoint_ref_exists(path, git_ref) {
            continue;
        }
        let (_, batch, members) = read_scope(path, label, git_ref)?;
        let scope = (batch, members);
        ensure!(
            expected.get_or_insert_with(|| scope.clone()) == &scope,
            "mixed checkpoint captures at {label}"
        );
        observed.insert(label.as_str());
    }
    let (_, members) = expected.with_context(|| {
        let checked = repos
            .iter()
            .map(|(_, label)| label.as_str())
            .collect::<Vec<_>>();
        format!(
            "checkpoint ref {git_ref} does not exist in any checked repository: {}",
            checked.join(", ")
        )
    })?;
    for label in &members {
        ensure!(
            observed.contains(label.as_str()),
            "checkpoint ref {git_ref} does not exist for repository {label}"
        );
    }
    ensure!(
        observed.len() == members.len(),
        "checkpoint membership mismatch for {git_ref}"
    );
    Ok(())
}

fn restore_plan(
    root: &Path,
    git_ref: &str,
    dirty: &mut Vec<String>,
    capture_preflight: bool,
) -> Result<Vec<RestoreTarget>> {
    ensure!(
        git_ref.starts_with("refs/cgear/checkpoints/")
            && git_succeeds(root, &["check-ref-format", git_ref]),
        "invalid checkpoint ref: {git_ref}"
    );
    let repos = checkpoint_repositories(&fs::canonicalize(root)?)?;
    let labels: Vec<_> = repos.iter().map(|(_, label)| label.as_str()).collect();
    let mut targets = Vec::new();
    let mut batch = None;
    for (path, label) in &repos {
        let prefix = run_git_stdout(path, &["rev-parse", "--show-prefix"])?;
        ensure!(
            prefix.is_empty(),
            "cannot restore a partial repository at {label}"
        );
        let lock = run_git_stdout(path, &["rev-parse", "--git-path", "index.lock"])?;
        ensure!(
            !path.join(lock).try_exists()?,
            "repository {label} has an active Git index lock"
        );
        let (commit, capture, members) = read_scope(path, label, git_ref)?;
        ensure!(
            members == labels,
            "checkpoint repository set changed at {label}"
        );
        ensure!(
            batch.get_or_insert_with(|| capture.clone()) == &capture,
            "mixed checkpoint captures at {label}"
        );
        let tree = run_git_stdout(
            path,
            &["rev-parse", "--verify", &format!("{commit}^{{tree}}")],
        )?;
        let children = if label == "." { &labels[1..] } else { &[][..] };
        let cleanup = plan_cleanup(path, &tree, children)?;
        run_git_stdout(
            path,
            &[
                "read-tree",
                "--no-recurse-submodules",
                "--dry-run",
                "--reset",
                "-u",
                &tree,
            ],
        )
        .with_context(|| format!("cannot restore repository {label}"))?;
        for entry in crate::vcs::git_status(path)?.entries {
            dirty.push(if label == "." {
                entry.path
            } else {
                format!("{label}/{}", entry.path)
            });
        }
        let preflight_tree =
            if capture_preflight {
                Some(working_tree_tree_sha(path).with_context(|| {
                    format!("cannot snapshot repository {label} before restore")
                })?)
            } else {
                None
            };
        targets.push(RestoreTarget {
            root: path.clone(),
            label: label.clone(),
            tree,
            cleanup,
            preflight_tree,
            index_tree: if capture_preflight {
                Some(
                    run_git_stdout(path, &["write-tree"])
                        .with_context(|| format!("cannot snapshot index for {label}"))?,
                )
            } else {
                None
            },
            backup_tree: None,
        });
    }
    Ok(targets)
}

pub fn check_rollback_safety(
    root_path: impl AsRef<Path>,
    git_ref: &str,
) -> Result<CheckpointRollbackSafety> {
    let mut dirty_files = Vec::new();
    let result = restore_plan(root_path.as_ref(), git_ref, &mut dirty_files, false);
    Ok(CheckpointRollbackSafety {
        safe: result.is_ok(),
        reason: result.err().map(|error| format!("{error:#}")),
        dirty_files,
    })
}

/// Resolve the parent commit of checkpoint `git_ref`, or `EMPTY_TREE_SHA` if it is a root commit.
pub fn checkpoint_base_ref(root_path: impl AsRef<Path>, git_ref: &str) -> Result<String> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    let trimmed = git_ref.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        bail!("invalid checkpoint ref: {git_ref}");
    }
    let parent_spec = format!("{trimmed}^");
    if git_succeeds(&root, &["rev-parse", "--verify", "--quiet", &parent_spec]) {
        run_git_stdout(&root, &["rev-parse", "--verify", &parent_spec])
    } else {
        Ok(EMPTY_TREE_SHA.to_owned())
    }
}

/// Diff two checkpoint refs (`from_ref..to_ref`), or diff `from_ref` against the working tree
/// when `to_ref` is `None`. Truncates output at [`MAX_DIFF_PATCH_BYTES`] with
/// [`CHECKPOINT_DIFF_TRUNCATED_MARKER`].
pub fn diff_checkpoint_refs(
    root_path: impl AsRef<Path>,
    from_ref: &str,
    to_ref: Option<&str>,
    ignore_whitespace: bool,
) -> Result<(String, bool)> {
    diff_checkpoint_refs_with_excludes(root_path, from_ref, to_ref, ignore_whitespace, &[])
}

/// Same as [`diff_checkpoint_refs`], optionally excluding nested repository paths via Git
/// pathspecs (`:(exclude)<rel>`).
pub fn diff_checkpoint_refs_with_excludes(
    root_path: impl AsRef<Path>,
    from_ref: &str,
    to_ref: Option<&str>,
    ignore_whitespace: bool,
    exclude_paths: &[String],
) -> Result<(String, bool)> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    let from = from_ref.trim();
    if from.is_empty() || from.starts_with('-') || from.contains(['\n', '\r']) {
        bail!("invalid from checkpoint ref: {from_ref}");
    }

    let mut owned_args = vec![
        "diff".to_owned(),
        "--no-color".to_owned(),
        "--no-ext-diff".to_owned(),
    ];
    if ignore_whitespace {
        owned_args.push("-w".to_owned());
    }

    let output = if let Some(target_raw) = to_ref {
        let target = target_raw.trim();
        let target_syntax_ok =
            !target.is_empty() && !target.starts_with('-') && !target.contains(['\n', '\r']);
        if !target_syntax_ok {
            // Preserve prior error precedence: report a missing `from_ref` before invalid `to_ref`.
            let from_tree_spec = format!("{from}^{{tree}}");
            if !git_succeeds(
                &root,
                &["rev-parse", "--verify", "--quiet", &from_tree_spec],
            ) {
                bail!("checkpoint ref {from} does not exist");
            }
            bail!("invalid to checkpoint ref: {target_raw}");
        }
        let specs = [
            format!("{from}^{{tree}}"),
            format!("{target}^{{tree}}"),
            format!("{from}^{{commit}}"),
            format!("{target}^{{commit}}"),
        ];
        let types = batch_check_object_types(&root, &specs);
        if types.first().and_then(|t| t.as_deref()) != Some("tree") {
            bail!("checkpoint ref {from} does not exist");
        }
        if types.get(1).and_then(|t| t.as_deref()) != Some("tree") {
            bail!("checkpoint ref {target} does not exist");
        }
        let from_is_commit = types.get(2).and_then(|t| t.as_deref()) == Some("commit");
        let target_is_commit = types.get(3).and_then(|t| t.as_deref()) == Some("commit");
        if from_is_commit && target_is_commit {
            owned_args.push(format!("{from}..{target}"));
        } else {
            owned_args.push(from.to_owned());
            owned_args.push(target.to_owned());
        }
        if !exclude_paths.is_empty() {
            owned_args.push("--".to_owned());
            owned_args.push(".".to_owned());
            for rel in exclude_paths {
                owned_args.push(format!(":(exclude){rel}"));
            }
        }
        let args: Vec<&str> = owned_args.iter().map(String::as_str).collect();
        let out = run_git_bounded_with_index_path(&root, &args, MAX_DIFF_PATCH_BYTES, None)?;
        if !out.truncated && !out.status.success() {
            bail!(
                "git {} failed: {}",
                args.join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        out
    } else {
        // Snapshot the full working tree (including untracked files) in a throwaway index
        // so untracked files captured in `from` diff accurately instead of appearing deleted.
        let from_tree_spec = format!("{from}^{{tree}}");
        if !git_succeeds(
            &root,
            &["rev-parse", "--verify", "--quiet", &from_tree_spec],
        ) {
            bail!("checkpoint ref {from} does not exist");
        }
        with_working_tree_index(&root, |index_path| {
            let mut cached_args = vec!["diff".to_owned(), "--cached".to_owned()];
            cached_args.extend_from_slice(&owned_args[1..]);
            cached_args.push(from.to_owned());
            if !exclude_paths.is_empty() {
                cached_args.push("--".to_owned());
                cached_args.push(".".to_owned());
                for rel in exclude_paths {
                    cached_args.push(format!(":(exclude){rel}"));
                }
            }
            let args: Vec<&str> = cached_args.iter().map(String::as_str).collect();
            let out = run_git_bounded_with_index_path(
                &root,
                &args,
                MAX_DIFF_PATCH_BYTES,
                Some(index_path),
            )?;
            if !out.truncated && !out.status.success() {
                bail!(
                    "git {} failed: {}",
                    args.join(" "),
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
            Ok(out)
        })?
    };

    let mut raw = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.truncated || raw.len() > MAX_DIFF_PATCH_BYTES {
        let budget = MAX_DIFF_PATCH_BYTES.saturating_sub(CHECKPOINT_DIFF_TRUNCATED_MARKER.len());
        let mut cut = budget.min(raw.len());
        while cut > 0 && !raw.is_char_boundary(cut) {
            cut -= 1;
        }
        raw.truncate(cut);
        raw.push_str(CHECKPOINT_DIFF_TRUNCATED_MARKER);
        Ok((raw, true))
    } else {
        Ok((raw, false))
    }
}

fn checkpoint_ref_exists(repo_root: &Path, git_ref: &str) -> bool {
    let trimmed = git_ref.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    let spec = format!("{trimmed}^{{tree}}");
    git_succeeds(repo_root, &["rev-parse", "--verify", "--quiet", &spec])
}

/// Resolve which checkpoint the repository should diff from.
///
/// Returns `None` when the repository was not tracked in the requested range (it has no
/// checkpoint at `to_ref` and no evidence of earlier checkpoints), so a repository added after
/// the range does not fail older diffs. A repository missing a checkpoint it should have returns
/// an explicit error instead of being silently dropped.
fn resolve_repo_from_ref(
    repo_root: &Path,
    repo_label: &str,
    thread_id: &ThreadId,
    explicit_from_ref: Option<&str>,
    to_ref: &str,
    first_ref: &str,
    require_to_ref: bool,
) -> Result<Option<String>> {
    let to = to_ref.trim();
    if to.is_empty() || to.starts_with('-') {
        bail!("invalid to checkpoint ref: {to_ref}");
    }
    let explicit = explicit_from_ref.map(str::trim);
    if let Some(from) = explicit
        && (from.is_empty() || from.starts_with('-'))
    {
        bail!("invalid from checkpoint ref: {}", from);
    }

    let baseline = baseline_checkpoint_ref(thread_id);
    let baseline_exists = checkpoint_ref_exists(repo_root, &baseline);
    let explicit_exists = explicit.is_some_and(|from| checkpoint_ref_exists(repo_root, from));
    let first_exists = checkpoint_ref_exists(repo_root, first_ref);
    let to_exists = checkpoint_ref_exists(repo_root, to);

    if !to_exists {
        if require_to_ref || baseline_exists || explicit_exists || first_exists {
            bail!(
                "checkpoint diff unavailable for repository {repo_label}: checkpoint ref {to} does not exist"
            );
        }
        return Ok(None);
    }

    let from = if let Some(from) = explicit {
        if explicit_exists {
            from.to_owned()
        } else if baseline_exists {
            bail!(
                "checkpoint diff unavailable for repository {repo_label}: checkpoint ref {from} does not exist"
            );
        } else {
            // The repository did not exist at the range start: everything in it was added in
            // this range.
            EMPTY_TREE_SHA.to_owned()
        }
    } else if baseline_exists {
        baseline
    } else if first_exists {
        checkpoint_base_ref(repo_root, first_ref.trim()).map_err(|err| {
            anyhow::anyhow!("failed to resolve baseline for repository {repo_label}: {err}")
        })?
    } else {
        // No baseline or earlier checkpoint exists in this repository: it was created during
        // the thread, so diff its whole snapshot against the empty tree.
        EMPTY_TREE_SHA.to_owned()
    };

    Ok(Some(from))
}

/// Diff a thread's workspace across the root Git repository (when present) and any nested Git
/// repositories, using each repository's pre-thread baseline checkpoint when `explicit_from_ref`
/// is `None`. Works both when `root_path` is a Git repository and when `root_path` is a plain
/// directory containing multiple independent Git repositories.
pub fn diff_thread_repositories(
    root_path: impl AsRef<Path>,
    thread_id: &ThreadId,
    explicit_from_ref: Option<&str>,
    to_ref: &str,
    first_ref: &str,
    ignore_whitespace: bool,
) -> Result<(String, bool, Vec<ThreadTurnRepositoryDiff>)> {
    let canonical_root = fs::canonicalize(root_path.as_ref()).with_context(|| {
        format!(
            "workspace root does not exist: {}",
            root_path.as_ref().display()
        )
    })?;
    let mut nested = checkpoint_repositories(&canonical_root)?;
    verify_diff_scope(&nested, to_ref)?;
    if let Some(from) = explicit_from_ref {
        verify_diff_scope(&nested, from)?;
    }
    let root_is_git = (nested[0].1 == ".").then(|| nested.remove(0).0);

    let mut nested_ranges = Vec::new();
    for (nested_root, rel_path) in nested {
        let label = format!("{rel_path} ({})", nested_root.display());
        let resolved = resolve_repo_from_ref(
            &nested_root,
            &label,
            thread_id,
            explicit_from_ref,
            to_ref,
            first_ref,
            false,
        )
        .map_err(|err| {
            anyhow::anyhow!("failed to resolve checkpoint range for repository {label}: {err}")
        })?;
        if let Some(from_ref) = resolved {
            nested_ranges.push((nested_root, rel_path, from_ref));
        }
    }
    let exclude_paths: Vec<String> = nested_ranges
        .iter()
        .map(|(_, rel_path, _)| rel_path.clone())
        .collect();

    let mut repositories = Vec::new();
    let mut combined = String::new();
    let mut remaining_bytes = MAX_DIFF_PATCH_BYTES;
    let mut truncated = false;

    if let Some(root) = root_is_git {
        let label = format!("{} (workspace root)", root.display());
        let root_from = resolve_repo_from_ref(
            &root,
            &label,
            thread_id,
            explicit_from_ref,
            to_ref,
            first_ref,
            true,
        )
        .map_err(|err| {
            anyhow::anyhow!("failed to resolve checkpoint range for repository {label}: {err}")
        })?
        .expect("workspace root always resolves when to ref is required");
        let (root_diff, root_truncated) = diff_checkpoint_refs_with_excludes(
            &root,
            &root_from,
            Some(to_ref),
            ignore_whitespace,
            &exclude_paths,
        )
        .map_err(|err| anyhow::anyhow!("failed to diff repository {label}: {err}"))?;
        truncated = root_truncated;

        let root_name = root
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_owned();

        if !root_diff.is_empty() || nested_ranges.is_empty() {
            remaining_bytes = remaining_bytes.saturating_sub(root_diff.len());
            combined.push_str(&root_diff);
            repositories.push(ThreadTurnRepositoryDiff {
                name: root_name,
                repository_path: root.to_string_lossy().into_owned(),
                relative_path: ".".to_owned(),
                diff: root_diff,
            });
        }
    }

    for (nested_root, rel_path, nested_from) in nested_ranges {
        let label = format!("{rel_path} ({})", nested_root.display());
        let (mut nested_diff, nested_truncated) = diff_checkpoint_refs_with_excludes(
            &nested_root,
            &nested_from,
            Some(to_ref),
            ignore_whitespace,
            &[],
        )
        .map_err(|err| anyhow::anyhow!("failed to diff repository {label}: {err}"))?;
        if nested_diff.is_empty() {
            continue;
        }
        if nested_truncated {
            truncated = true;
        }
        let nested_name = nested_root
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(rel_path.as_str())
            .to_owned();
        if nested_diff.len() > remaining_bytes {
            let budget = remaining_bytes.saturating_sub(CHECKPOINT_DIFF_TRUNCATED_MARKER.len());
            let mut cut = budget.min(nested_diff.len());
            while cut > 0 && !nested_diff.is_char_boundary(cut) {
                cut -= 1;
            }
            nested_diff.truncate(cut);
            nested_diff.push_str(CHECKPOINT_DIFF_TRUNCATED_MARKER);
            truncated = true;
            remaining_bytes = 0;
        } else {
            remaining_bytes = remaining_bytes.saturating_sub(nested_diff.len());
        }
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&nested_diff);
        repositories.push(ThreadTurnRepositoryDiff {
            name: nested_name,
            repository_path: nested_root.to_string_lossy().into_owned(),
            relative_path: rel_path,
            diff: nested_diff,
        });
        if remaining_bytes == 0 {
            break;
        }
    }

    Ok((combined, truncated, repositories))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TreeEntry {
    mode: String,
    sha: String,
}

fn read_tree_entries(root: &Path, tree: &str) -> Result<BTreeMap<String, TreeEntry>> {
    let listing = run_git_output(root, &["ls-tree", "-r", "-z", tree])?;
    ensure!(
        listing.status.success(),
        "cannot enumerate tree {tree}: {}",
        String::from_utf8_lossy(&listing.stderr).trim()
    );
    let mut entries = BTreeMap::new();
    for record in std::str::from_utf8(&listing.stdout)?
        .split('\0')
        .filter(|record| !record.is_empty())
    {
        let (meta, name) = record.split_once('\t').context("invalid tree entry")?;
        let mut fields = meta.split(' ');
        let mode = fields.next().context("missing tree entry mode")?;
        let _kind = fields.next().context("missing tree entry kind")?;
        let sha = fields.next().context("missing tree entry object id")?;
        ensure!(
            fields.next().is_none() && !mode.is_empty() && !sha.is_empty(),
            "invalid tree entry"
        );
        entries.insert(
            name.to_owned(),
            TreeEntry {
                mode: mode.to_owned(),
                sha: sha.to_owned(),
            },
        );
    }
    Ok(entries)
}

fn build_recovery_tree(
    root: &Path,
    backup_tree: &str,
    target_tree: &str,
    current_tree: &str,
) -> Result<(String, Vec<PathBuf>)> {
    let backup = read_tree_entries(root, backup_tree)?;
    let target = read_tree_entries(root, target_tree)?;
    let current = read_tree_entries(root, current_tree)?;
    let mut paths = BTreeSet::new();
    paths.extend(backup.keys().cloned());
    paths.extend(target.keys().cloned());
    paths.extend(current.keys().cloned());

    let mut updates = Vec::new();
    for path in paths {
        let backup_entry = backup.get(&path);
        let target_entry = target.get(&path);
        let current_entry = current.get(&path);
        if current_entry == backup_entry {
            continue;
        }
        if backup_entry == target_entry {
            // The restore did not change this path, so any difference is concurrent.
            updates.push((path, current_entry.cloned()));
        } else if current_entry == target_entry {
            // Our restore wrote the checkpoint state (including a deletion); revert to backup.
            continue;
        } else if current_entry.is_none() {
            // A failed checkout can remove a path before writing it; treat that as ours.
            continue;
        } else {
            // A third state cannot have come from the target tree; preserve concurrent edits.
            updates.push((path, current_entry.cloned()));
        }
    }

    let recovery_tree = if updates.is_empty() {
        backup_tree.to_owned()
    } else {
        let unique = uuid::Uuid::new_v4();
        let index_path =
            std::env::temp_dir().join(format!("cgear-checkpoint-recovery-index-{unique}.idx"));
        let lock_path = PathBuf::from(format!("{}.lock", index_path.display()));
        let outcome = (|| -> Result<String> {
            let init = run_with_index(root, &index_path, &["read-tree", backup_tree])?;
            if !init.status.success() {
                bail!(
                    "git read-tree failed: {}",
                    String::from_utf8_lossy(&init.stderr).trim()
                );
            }
            let mut payload = Vec::new();
            for (path, entry) in &updates {
                match entry {
                    Some(entry) => {
                        payload.extend_from_slice(
                            format!("{} {}\t{}\0", entry.mode, entry.sha, path).as_bytes(),
                        );
                    }
                    None => {
                        payload.extend_from_slice(
                            format!("0 {}\t{}\0", "0".repeat(40), path).as_bytes(),
                        );
                    }
                }
            }
            let indexed = run_with_index_stdin(
                root,
                &index_path,
                &["update-index", "-z", "--index-info"],
                &payload,
            )?;
            if !indexed.status.success() {
                bail!(
                    "git update-index failed: {}",
                    String::from_utf8_lossy(&indexed.stderr).trim()
                );
            }
            write_index_tree(root, &index_path)
        })();
        let _ = fs::remove_file(&index_path);
        let _ = fs::remove_file(&lock_path);
        outcome?
    };

    let recovery_entries = read_tree_entries(root, &recovery_tree)?;
    let cleanup = target
        .keys()
        .filter(|path| !recovery_entries.contains_key(*path) && !backup.contains_key(*path))
        .map(|path| root.join(path))
        .collect();
    Ok((recovery_tree, cleanup))
}

fn recovery_ref_name() -> String {
    format!("refs/cgear/checkpoints-pre-rewind/{}", uuid::Uuid::new_v4())
}

fn delete_recovery_ref(root: &Path, recovery_ref: &str) {
    let _ = run_git_output(root, &["update-ref", "-d", recovery_ref]);
}

fn capture_pre_rewind_snapshots(targets: &mut [RestoreTarget], recovery_ref: &str) -> Result<()> {
    let result = (|| -> Result<()> {
        for target in targets.iter_mut() {
            let message = format!("cgear pre-rewind {recovery_ref}");
            let tree = working_tree_tree_sha(&target.root)?;
            let staged = target
                .index_tree
                .as_deref()
                .context("missing preflight index")?;
            // Keep both trees reachable from a single recovery ref, even if
            // recovery itself fails. Its first parent holds the staged tree.
            let index_commit = commit_tree(&target.root, staged, None, "cgear pre-rewind index")?;
            let commit = commit_tree(&target.root, &tree, Some(&index_commit), &message)?;
            if let Some(preflight_tree) = target.preflight_tree.as_deref()
                && preflight_tree != tree
            {
                bail!(
                    "repository {} changed after rollback preflight; refusing to overwrite concurrent changes",
                    target.label
                );
            }
            let published =
                run_git_output(&target.root, &["update-ref", recovery_ref, commit.as_str()])
                    .with_context(|| {
                        format!(
                            "cannot publish pre-rewind snapshot for repository {}",
                            target.label
                        )
                    })?;
            if !published.status.success() {
                bail!(
                    "cannot publish pre-rewind snapshot for repository {}: {}",
                    target.label,
                    String::from_utf8_lossy(&published.stderr).trim()
                );
            }
            target.backup_tree = Some(tree);
        }
        Ok(())
    })();
    if result.is_err() {
        for target in targets.iter_mut() {
            if target.backup_tree.take().is_some() {
                delete_recovery_ref(&target.root, recovery_ref);
            }
        }
    }
    result
}

fn recover_pre_rewind_snapshot(target: &RestoreTarget, recovery_ref: &str) -> Result<()> {
    let backup_tree = target
        .backup_tree
        .as_deref()
        .context("missing pre-rewind snapshot tree")?;
    let current_tree = working_tree_tree_sha(&target.root)
        .with_context(|| format!("cannot inspect repository {} during recovery", target.label))?;
    let staged = target
        .index_tree
        .as_deref()
        .context("missing preflight index")?;
    let live = run_git_stdout(&target.root, &["write-tree"])?;
    ensure!(
        live == staged || live == target.tree,
        "index changed during rewind in {}",
        target.label
    );
    let mut expected_index = live;
    if current_tree != backup_tree {
        let (recovery_tree, cleanup) = build_recovery_tree(
            &target.root,
            backup_tree,
            &target.tree,
            &current_tree,
        )
        .with_context(|| {
            format!(
                "cannot build recovery tree for repository {} (pre-rewind snapshot {recovery_ref})",
                target.label
            )
        })?;
        restore_tree(&target.root, &recovery_tree, &cleanup).with_context(|| {
            format!(
                "cannot restore pre-rewind snapshot {recovery_ref} for repository {}",
                target.label
            )
        })?;
        expected_index = recovery_tree;
    }
    // Restore just the index, leaving recovered working files and untracked paths alone.
    let after = run_git_stdout(&target.root, &["write-tree"])?;
    ensure!(
        after == expected_index || after == staged,
        "index changed during recovery in {}",
        target.label
    );
    if after != staged {
        run_git_stdout(
            &target.root,
            &["read-tree", "--no-recurse-submodules", staged],
        )?;
    }
    Ok(())
}

/// Restore the working tree of `root_path` to the tree captured by `git_ref`. Untracked,
/// non-ignored files absent from the checkpoint are removed; branch history and HEAD stay put.
/// Before writing, each repository is snapshotted under a temporary hidden pre-rewind ref and
/// rechecked so concurrent edits are not overwritten. On execution failure every touched
/// repository is restored from its snapshot; concurrent third-state edits are preserved, and a
/// snapshot ref that cannot be restored is kept as recovery evidence.
pub fn rollback_to_checkpoint(root_path: impl AsRef<Path>, git_ref: &str) -> Result<()> {
    let mut targets = restore_plan(root_path.as_ref(), git_ref, &mut Vec::new(), true)?;
    let recovery_ref = recovery_ref_name();
    capture_pre_rewind_snapshots(&mut targets, &recovery_ref)?;

    let mut attempted = Vec::new();
    let mut failure = None;
    for (index, target) in targets.iter().enumerate() {
        let backup_tree = target
            .backup_tree
            .as_deref()
            .context("missing pre-rewind snapshot tree")?;
        let current_tree = match working_tree_tree_sha(&target.root)
            .with_context(|| format!("cannot verify repository {} before restore", target.label))
        {
            Ok(tree) => tree,
            Err(error) => {
                failure = Some(error);
                break;
            }
        };
        if current_tree != backup_tree {
            failure = Some(anyhow::anyhow!(
                "repository {} changed after rollback snapshot; refusing to overwrite concurrent changes",
                target.label
            ));
            break;
        }
        match run_git_stdout(&target.root, &["write-tree"]) {
            Ok(tree) if Some(&tree) == target.index_tree.as_ref() => {}
            Ok(_) => {
                failure = Some(anyhow::anyhow!(
                    "repository {} index changed after rollback snapshot; refusing to overwrite concurrent changes",
                    target.label
                ));
                break;
            }
            Err(err) => {
                failure = Some(err);
                break;
            }
        }
        attempted.push(index);
        if let Err(error) = restore_tree(&target.root, &target.tree, &target.cleanup)
            .with_context(|| format!("failed to restore {}", target.root.display()))
        {
            failure = Some(error);
            break;
        }
    }

    let Some(error) = failure else {
        for target in &targets {
            delete_recovery_ref(&target.root, &recovery_ref);
        }
        return Ok(());
    };

    let attempted_set: HashSet<usize> = attempted.iter().copied().collect();
    let mut unrecovered = Vec::new();
    let mut recovery_errors = Vec::new();
    for &index in attempted.iter().rev() {
        let target = &targets[index];
        match recover_pre_rewind_snapshot(target, &recovery_ref) {
            Ok(()) => delete_recovery_ref(&target.root, &recovery_ref),
            Err(recovery_error) => {
                unrecovered.push(format!("{} ({})", target.label, target.root.display()));
                recovery_errors.push(format!("{}: {recovery_error:#}", target.label));
            }
        }
    }
    for (index, target) in targets.iter().enumerate() {
        if !attempted_set.contains(&index) {
            delete_recovery_ref(&target.root, &recovery_ref);
        }
    }

    if recovery_errors.is_empty() {
        Err(error.context(
            "rollback failed; all touched repositories were restored to their pre-rollback state",
        ))
    } else {
        Err(anyhow::anyhow!(
            "{error:#}; rollback recovery incomplete for {}: {}; pre-rewind snapshot {recovery_ref} kept in those repositories",
            unrecovered.join(", "),
            recovery_errors.join("; ")
        ))
    }
}

fn restore_tree(root: &Path, tree_sha: &str, cleanup: &[PathBuf]) -> Result<()> {
    // Restore tracked files via `git read-tree --reset -u` BEFORE removing untracked files,
    // so any Git failure (e.g. an existing index.lock) aborts without deleting user data.
    let output = run_git_output(
        root,
        &[
            "read-tree",
            "--no-recurse-submodules",
            "--reset",
            "-u",
            tree_sha,
        ],
    )?;
    crate::vcs::invalidate_vcs_cache(root);
    if !output.status.success() {
        bail!(
            "git read-tree failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    for target in cleanup {
        // A file/directory transition may already have removed this path.
        let Some(parent) = target.parent() else {
            continue;
        };
        if !parent.is_dir() {
            continue;
        }
        ensure!(
            parent.canonicalize()? == parent,
            "cleanup path changed during restore"
        );
        match fs::symlink_metadata(target) {
            Ok(meta) if meta.is_dir() => continue,
            Ok(_) => fs::remove_file(target)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        }
        let mut cursor = target.parent();
        while let Some(dir) = cursor {
            if dir == root {
                break;
            }
            if fs::remove_dir(dir).is_err() {
                break;
            }
            cursor = dir.parent();
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_ok(cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    #[test]
    fn nested_repo_discovery_includes_gitignored_dirs_and_refreshes_on_change() {
        let root =
            std::env::temp_dir().join(format!("cgear-nested-discover-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("ignored_dir/sub")).unwrap();
        fs::create_dir_all(root.join("active")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join(".gitignore"), "ignored_dir/\n").unwrap();
        git_ok(&root.join("ignored_dir/sub"), &["init", "-b", "main"]);
        git_ok(&root.join("active"), &["init", "-b", "main"]);
        git_ok(&root.join("node_modules/pkg"), &["init", "-b", "main"]);

        let found = discover_nested_git_repositories(&root).unwrap();
        let rels: Vec<_> = found.iter().map(|(_, r)| r.as_str()).collect();
        assert_eq!(rels, vec!["active", "ignored_dir/sub"]);

        // Adding another nested repo must be observed immediately (stat invalidates cache).
        std::thread::sleep(std::time::Duration::from_millis(10));
        fs::create_dir_all(root.join("second")).unwrap();
        git_ok(&root.join("second"), &["init", "-b", "main"]);
        let found2 = discover_nested_git_repositories(&root).unwrap();
        let rels2: Vec<_> = found2.iter().map(|(_, r)| r.as_str()).collect();
        assert_eq!(rels2, vec!["active", "ignored_dir/sub", "second"]);

        // Removing a nested repo's `.git` without touching its parent dir must invalidate cache.
        std::thread::sleep(std::time::Duration::from_millis(10));
        fs::remove_dir_all(root.join("second/.git")).unwrap();
        let found3 = discover_nested_git_repositories(&root).unwrap();
        let rels3: Vec<_> = found3.iter().map(|(_, r)| r.as_str()).collect();
        let _ = fs::remove_dir_all(&root);
        assert_eq!(rels3, vec!["active", "ignored_dir/sub"]);
    }

    #[test]
    fn checkpoint_preserves_git_rm_cached_gitignored_file_on_rollback() {
        let root = std::env::temp_dir().join(format!(
            "cgear-rm-cached-gitignore-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join(".env"), "SECRET=original\n").unwrap();
        fs::write(root.join("app.txt"), "v1\n").unwrap();
        git_ok(&root, &["add", "-A"]);
        git_ok(&root, &["commit", "-m", "initial"]);

        // Unstage a HEAD-tracked file and gitignore it while keeping it in the working tree.
        git_ok(&root, &["rm", "--cached", ".env"]);
        fs::write(root.join(".gitignore"), ".env\n").unwrap();

        let (git_ref, _) =
            capture_checkpoint(&root, &ThreadId::new("t-rm-cached"), &RunId::new("r-1")).unwrap();
        let captured = git_ok(&root, &["show", &format!("{git_ref}:.env")]);
        assert_eq!(captured, "SECRET=original");

        // Unstage .env, modify it on disk, and roll back to the checkpoint.
        git_ok(&root, &["reset", "HEAD", "--", ".env"]);
        fs::write(root.join(".env"), "SECRET=modified\n").unwrap();
        rollback_to_checkpoint(&root, &git_ref).unwrap();

        let restored = fs::read_to_string(root.join(".env"));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(restored.unwrap(), "SECRET=original\n");
    }

    #[test]
    fn present_object_type_accepts_only_valid_git_types() {
        for ty in ["blob", "tree", "commit", "tag"] {
            assert!(is_present_object_type(ty), "expected {ty} to be accepted");
        }
        for bad in [
            "",
            "deadbeef missing",
            "deadbeef ambiguous",
            "fatal: bad object",
            "blob ",
        ] {
            assert!(!is_present_object_type(bad), "expected {bad:?} to be rejected");
        }
    }

    #[test]
    fn batched_checkpoint_evidence_matches_expected_paths_and_commits() {
        let root =
            std::env::temp_dir().join(format!("cgear-batch-evidence-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("src")).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("src/a.txt"), "a\n").unwrap();
        fs::write(root.join("src/b.txt"), "b\n").unwrap();
        git_ok(&root, &["add", "-A"]);
        git_ok(&root, &["commit", "-m", "initial"]);
        let head = git_ok(&root, &["rev-parse", "HEAD"]);

        let thread_id = ThreadId::new("t-evidence");
        let run_id = RunId::new("r-1");
        let (git_ref, _) = capture_checkpoint(&root, &thread_id, &run_id).unwrap();

        let paths = vec![
            "src/a.txt".to_owned(),
            "src/missing.txt".to_owned(),
            "./src/b.txt/".to_owned(),
            "-badflag".to_owned(),
        ];
        let commits = vec![
            head,
            "0000000000000000000000000000000000000000".to_owned(),
            "-bad".to_owned(),
        ];
        let (found_paths, found_commits) =
            inspect_checkpoint_evidence(&root, &git_ref, &paths, &commits).unwrap();
        let _ = fs::remove_dir_all(&root);
        assert_eq!(found_paths, vec![true, false, true, false]);
        assert_eq!(found_commits, vec![true, false, false]);
    }

    #[test]
    fn checkpoint_captures_edits_on_assume_unchanged_and_skip_worktree_without_mutating_real_index() {
        let root = std::env::temp_dir().join(format!(
            "cgear-assume-unchanged-checkpoint-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("clean.txt"), "clean\n").unwrap();
        fs::write(root.join("assumed.txt"), "v1\n").unwrap();
        fs::write(root.join("skipped.txt"), "s1\n").unwrap();
        git_ok(&root, &["add", "-A"]);
        git_ok(&root, &["commit", "-m", "initial"]);

        // Clean v2 index must take the stat-cache copy fast path.
        let clean_index = fs::read(root.join(".git/index")).unwrap();
        assert_eq!(index_bytes_have_skip_flags(&clean_index), Some(false));

        // Mark assume-unchanged and verify parser detects it without mutating the real index.
        git_ok(&root, &["update-index", "--assume-unchanged", "assumed.txt"]);
        let assumed_index = fs::read(root.join(".git/index")).unwrap();
        assert_eq!(index_bytes_have_skip_flags(&assumed_index), Some(true));

        fs::write(root.join("assumed.txt"), "v2-edited\n").unwrap();
        let (assumed_ref, _) =
            capture_checkpoint(&root, &ThreadId::new("t-flags"), &RunId::new("r-assumed")).unwrap();
        assert_eq!(
            git_ok(&root, &["show", &format!("{assumed_ref}:assumed.txt")]),
            "v2-edited"
        );
        assert!(
            git_ok(&root, &["ls-files", "-v", "assumed.txt"]).starts_with("h "),
            "real index must keep --assume-unchanged"
        );

        // Reset assume-unchanged, mark skip-worktree (upgrades index to v3), and verify parity.
        git_ok(&root, &["update-index", "--no-assume-unchanged", "assumed.txt"]);
        git_ok(&root, &["update-index", "--skip-worktree", "skipped.txt"]);
        let skipped_index = fs::read(root.join(".git/index")).unwrap();
        assert_eq!(index_bytes_have_skip_flags(&skipped_index), Some(true));

        fs::write(root.join("skipped.txt"), "s2-edited\n").unwrap();
        let (skipped_ref, _) =
            capture_checkpoint(&root, &ThreadId::new("t-flags"), &RunId::new("r-skipped")).unwrap();
        let show_skipped = git_ok(&root, &["show", &format!("{skipped_ref}:skipped.txt")]);
        let ls_skipped = git_ok(&root, &["ls-files", "-v", "skipped.txt"]);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(show_skipped, "s2-edited");
        assert!(
            ls_skipped.starts_with("S "),
            "real index must keep --skip-worktree, got: {ls_skipped}"
        );
    }

    #[test]
    fn batch_check_objects_handles_large_missing_batch_without_deadlock() {
        let root = std::env::temp_dir().join(format!(
            "cgear-batch-deadlock-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("exists.txt"), "ok\n").unwrap();
        git_ok(&root, &["add", "-A"]);
        git_ok(&root, &["commit", "-m", "initial"]);

        let (git_ref, _) =
            capture_checkpoint(&root, &ThreadId::new("t-big-batch"), &RunId::new("r-1")).unwrap();

        let mut paths: Vec<String> = (0..2_500)
            .map(|i| format!("missing/deep/directory/structure/item_{i:05}_padding.txt"))
            .collect();
        paths.push("exists.txt".to_owned());

        let (found_paths, found_commits) =
            inspect_checkpoint_evidence(&root, &git_ref, &paths, &[]).unwrap();
        let _ = fs::remove_dir_all(&root);
        assert_eq!(found_paths.len(), 2_501);
        assert!(found_paths[..2_500].iter().all(|found| !found));
        assert!(found_paths[2_500]);
        assert!(found_commits.is_empty());
    }

    #[test]
    fn copy_real_index_preserves_mtime_for_racy_git_same_length_edits() {
        let root = std::env::temp_dir().join(format!(
            "cgear-racy-index-mtime-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        // Disable trustctime so ctime changes from set_modified() cannot mask a
        // broken racy-git mtime check on the throwaway index.
        git_ok(&root, &["config", "core.trustctime", "false"]);
        let file_path = root.join("file.txt");
        let racy_mtime = std::time::SystemTime::now() - std::time::Duration::from_secs(5);
        {
            let mut file = fs::File::create(&file_path).unwrap();
            file.write_all(b"aaaa\n").unwrap();
            file.set_modified(racy_mtime).unwrap();
        }
        git_ok(&root, &["add", "-A"]);
        git_ok(&root, &["commit", "-m", "initial"]);

        // Pin `.git/index` to the exact mtime recorded for `file.txt` so the
        // real index is genuinely racy (matching same-tick commit + edit on CI),
        // and strictly older than `now` across a whole-second boundary (so even
        // Git builds comparing second-resolution index timestamps fail if
        // `copy_real_index_to` gives the throwaway index a fresh mtime).
        let index_path = root.join(".git/index");
        fs::File::options()
            .write(true)
            .open(&index_path)
            .unwrap()
            .set_modified(racy_mtime)
            .unwrap();
        let index_mtime = fs::metadata(&index_path).unwrap().modified().unwrap();

        // Replace with same-length content and pin its mtime to `.git/index`.
        {
            let mut file = fs::File::create(&file_path).unwrap();
            file.write_all(b"bbbb\n").unwrap();
            file.set_modified(index_mtime).unwrap();
        }

        let (git_ref, _) =
            capture_checkpoint(&root, &ThreadId::new("t-racy"), &RunId::new("r-1")).unwrap();
        let captured = git_ok(&root, &["show", &format!("{git_ref}:file.txt")]);
        let tree_sha = working_tree_tree_sha(&root).unwrap();
        let from_tree = git_ok(&root, &["show", &format!("{tree_sha}:file.txt")]);

        // Also confirm rollback preserves the captured racy edit without
        // preflight/pre-rewind tree mismatch.
        fs::write(&file_path, "cccc\n").unwrap();
        rollback_to_checkpoint(&root, &git_ref).unwrap();
        let restored = fs::read_to_string(&file_path).unwrap();
        let _ = fs::remove_dir_all(&root);

        assert_eq!(captured, "bbbb");
        assert_eq!(from_tree, "bbbb");
        assert_eq!(restored, "bbbb\n");
    }

    #[test]
    fn batch_check_object_types_distinguishes_tree_commit_blob_and_missing() {
        let root =
            std::env::temp_dir().join(format!("cgear-batch-types-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("note.txt"), "hello\n").unwrap();
        git_ok(&root, &["add", "note.txt"]);
        git_ok(&root, &["commit", "-q", "-m", "add note"]);
        let specs = [
            "HEAD^{tree}".to_owned(),
            "HEAD^{commit}".to_owned(),
            "HEAD:note.txt".to_owned(),
            "refs/heads/does-not-exist^{commit}".to_owned(),
        ];
        let types = batch_check_object_types(&root, &specs);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(
            types,
            vec![
                Some("tree".to_owned()),
                Some("commit".to_owned()),
                Some("blob".to_owned()),
                None,
            ]
        );
    }

    #[test]
    fn diff_checkpoint_refs_handles_tree_refs_and_rejects_invalid_or_missing_refs() {
        let root = std::env::temp_dir().join(format!(
            "cgear-diff-batched-checks-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("a.txt"), "one\n").unwrap();
        git_ok(&root, &["add", "a.txt"]);
        git_ok(&root, &["commit", "-q", "-m", "one"]);
        let tree1 = git_ok(&root, &["rev-parse", "HEAD^{tree}"]);
        fs::write(root.join("a.txt"), "two\n").unwrap();
        git_ok(&root, &["add", "a.txt"]);
        git_ok(&root, &["commit", "-q", "-m", "two"]);
        let tree2 = git_ok(&root, &["rev-parse", "HEAD^{tree}"]);

        let (diff, truncated) =
            diff_checkpoint_refs_with_excludes(&root, &tree1, Some(&tree2), false, &[]).unwrap();
        assert!(!truncated);
        assert!(diff.contains("-one") && diff.contains("+two"));
        assert!(
            diff_checkpoint_refs_with_excludes(&root, &tree1, Some("missing\nref"), false, &[])
                .is_err()
        );
        assert!(
            diff_checkpoint_refs_with_excludes(&root, &tree1, Some("refs/heads/nope"), false, &[])
                .is_err()
        );
        assert!(
            diff_checkpoint_refs_with_excludes(&root, "refs/heads/nope", None, false, &[]).is_err()
        );
        // Missing `from_ref` takes precedence over invalid `to_ref`.
        for bad_to in ["", "-bad", "missing\nref"] {
            let err =
                diff_checkpoint_refs_with_excludes(&root, "refs/heads/nope", Some(bad_to), false, &[])
                    .unwrap_err()
                    .to_string();
            assert!(
                err.contains("checkpoint ref refs/heads/nope does not exist"),
                "expected missing from_ref error for to={bad_to:?}, got: {err}"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_repositories_falls_back_on_malformed_nested_head() {
        let root = std::env::temp_dir().join(format!(
            "cgear-malformed-nested-head-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("README.md"), "outer\n").unwrap();
        git_ok(&root, &["add", "README.md"]);
        git_ok(&root, &["commit", "-q", "-m", "init"]);

        // Create a nested `.git` directory with `objects` + `refs` but a malformed `HEAD`.
        // Git ignores it and resolves back to the outer repository, so `checkpoint_repositories`
        // must not trust `fast_refs::discover_layout` and must flag the shared checkout.
        let nested_git = root.join("nested/.git");
        fs::create_dir_all(nested_git.join("objects")).unwrap();
        fs::create_dir_all(nested_git.join("refs")).unwrap();
        // `discover_layout` must fall back to Git on every invalid symbolic/detached HEAD.
        for bad_head in [
            "not a valid head\n",
            "ref: invalid\n",
            "ref: HEAD\n",
            "ref: refs/\n",
            "ref: refs/heads/bad..name\n",
            "ref: refs/heads/bad@{0}\n",
            "ref: refs/heads/bad.lock\n",
            "ref: refs/heads/bad name\n",
            "ref: refs/heads/bad.\n",
        ] {
            fs::write(nested_git.join("HEAD"), bad_head).unwrap();
            assert!(
                matches!(
                    fast_refs::discover_layout(&root.join("nested")),
                    fast_refs::FastLookup::Fallback
                ),
                "discover_layout must fall back on malformed HEAD: {bad_head:?}"
            );
        }
        // For HEADs rejected by Git's `validate_headref()`, Git ignores the nested `.git`
        // directory and resolves to the outer repo, triggering duplicate-checkout protection.
        for rejected_head in ["not a valid head\n", "ref: invalid\n", "ref: HEAD\n"] {
            fs::write(nested_git.join("HEAD"), rejected_head).unwrap();
            let err = checkpoint_repositories(&root).unwrap_err().to_string();
            assert!(
                err.contains("shares checkpoint refs with another checkout"),
                "unexpected error for {rejected_head:?}: {err}"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn checkpoint_repositories_falls_back_on_unsearchable_nested_objects_dir() {
        use std::os::unix::fs::PermissionsExt;

        // Root bypasses directory `X_OK` permission checks.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let root = std::env::temp_dir().join(format!(
            "cgear-unsearchable-nested-objects-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-b", "main"]);
        fs::write(root.join("README.md"), "outer\n").unwrap();
        git_ok(&root, &["add", "README.md"]);
        git_ok(&root, &["commit", "-q", "-m", "init"]);

        let nested_git = root.join("nested/.git");
        let objects_dir = nested_git.join("objects");
        fs::create_dir_all(&objects_dir).unwrap();
        fs::create_dir_all(nested_git.join("refs")).unwrap();
        fs::write(nested_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::set_permissions(&objects_dir, fs::Permissions::from_mode(0o600)).unwrap();

        let discover_res = fast_refs::discover_layout(&root.join("nested"));
        let ckpt_res = checkpoint_repositories(&root);

        // Always restore searchable permissions before cleaning up the tempdir.
        let _ = fs::set_permissions(&objects_dir, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&root);

        assert!(
            matches!(discover_res, fast_refs::FastLookup::Fallback),
            "discover_layout must fall back when objects/ lacks X_OK"
        );
        let err = ckpt_res.unwrap_err().to_string();
        assert!(
            err.contains("shares checkpoint refs with another checkout"),
            "unexpected error: {err}"
        );
    }
}
