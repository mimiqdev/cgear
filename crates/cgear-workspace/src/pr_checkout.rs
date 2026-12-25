//! Safe local refresh of an already checked-out PR branch to a target commit.
//!
//! This mirrors the fast-forward safety boundary of T3 Code's
//! `GitVcsDriverCore.refreshCheckedOutBranch` without fetching, resetting, stashing,
//! cleaning, or overwriting local history.

use std::fs::{self, File, FileTimes, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Output;

use anyhow::{Context, Result, bail};

const STATUS_CONFIG: [&str; 4] = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
];

fn run_git_with_index(cwd: &Path, args: &[&str], index_file: Option<&Path>) -> Result<Output> {
    let mut command = crate::vcs::git_base_command(cwd);
    command
        .args(args)
        // Status/read commands must not race for optional index locks, and a partial clone
        // must not silently reach the network while checking local objects.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1");
    if let Some(index_file) = index_file {
        command.env("GIT_INDEX_FILE", index_file);
    }
    command
        .output()
        .with_context(|| format!("failed to run git {}", args.join(" ")))
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<Output> {
    run_git_with_index(cwd, args, None)
}

fn failure_detail(args: &[&str], output: &Output) -> String {
    let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let code = output
        .status
        .code()
        .map(|code| code.to_string())
        .unwrap_or_else(|| "signal".to_owned());
    if detail.is_empty() {
        format!("git {} failed (exit {code})", args.join(" "))
    } else {
        format!("git {} failed (exit {code}): {detail}", args.join(" "))
    }
}

fn require_git(cwd: &Path, args: &[&str]) -> Result<String> {
    let output = run_git(cwd, args)?;
    if !output.status.success() {
        bail!("{}", failure_detail(args, &output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn resolve_root(path: &Path) -> Result<PathBuf> {
    let metadata = fs::metadata(path)
        .with_context(|| format!("failed to inspect worktree path {}", path.display()))?;
    if !metadata.is_dir() {
        bail!("worktree path {} is not a directory", path.display());
    }
    let canonical = fs::canonicalize(path)
        .with_context(|| format!("failed to resolve worktree path {}", path.display()))?;
    let args = ["rev-parse", "--show-toplevel"];
    let output = run_git(&canonical, &args)?;
    if !output.status.success() {
        bail!(
            "path {} is not a Git worktree root: {}",
            path.display(),
            failure_detail(&args, &output)
        );
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let raw = raw.trim_end_matches(|c| c == '\r' || c == '\n');
    if raw.is_empty() {
        bail!("path {} is not a Git worktree root", path.display());
    }
    let toplevel = PathBuf::from(raw);
    let toplevel = if toplevel.is_absolute() {
        toplevel
    } else {
        canonical.join(toplevel)
    };
    let toplevel = fs::canonicalize(&toplevel)
        .with_context(|| format!("failed to resolve repository root {}", toplevel.display()))?;
    if toplevel != canonical {
        bail!(
            "path {} is not the repository worktree root (root is {})",
            path.display(),
            toplevel.display()
        );
    }
    Ok(canonical)
}

fn normalize_target_sha(target_sha: &str) -> Result<String> {
    if target_sha.len() != 40 && target_sha.len() != 64 {
        bail!("target commit SHA must be a full 40- or 64-character hexadecimal SHA");
    }
    if !target_sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("target commit SHA must contain only hexadecimal digits");
    }
    Ok(target_sha.to_ascii_lowercase())
}

fn resolve_commit_opt(root: &Path, revision: &str) -> Result<Option<String>> {
    let spec = format!("{revision}^{{commit}}");
    let output = run_git(root, &["rev-parse", "--verify", "--quiet", &spec])?;
    if !output.status.success() {
        return Ok(None);
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    Ok((!sha.is_empty()).then_some(sha))
}

fn verify_target_commit(root: &Path, target: &str) -> Result<()> {
    match resolve_commit_opt(root, target)? {
        Some(resolved) if resolved == target => Ok(()),
        Some(resolved) => bail!("target SHA {target} resolved to different commit {resolved}"),
        None => bail!("target commit {target} is not available in this repository"),
    }
}

fn read_head_ref(root: &Path) -> Result<Option<String>> {
    let output = run_git(root, &["symbolic-ref", "--quiet", "HEAD"])?;
    if !output.status.success() {
        return Ok(None);
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    Ok((!value.is_empty()).then_some(value))
}

fn absolute_git_path(root: &Path, args: &[&str]) -> Result<PathBuf> {
    let raw = require_git(root, args)?;
    let path = PathBuf::from(raw);
    Ok(if path.is_absolute() {
        path
    } else {
        root.join(path)
    })
}

fn git_dir(root: &Path) -> Result<PathBuf> {
    absolute_git_path(root, &["rev-parse", "--path-format=absolute", "--git-dir"])
}

fn git_path(root: &Path, name: &str) -> Result<PathBuf> {
    absolute_git_path(root, &["rev-parse", "--git-path", name])
}

fn lock_path_for(path: &Path) -> PathBuf {
    let mut raw = path.as_os_str().to_os_string();
    raw.push(".lock");
    PathBuf::from(raw)
}

fn path_present(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        // If the state cannot be inspected, preserve the checkout rather than risk a move.
        Err(_) => true,
    }
}

fn operation_in_progress(
    root: &Path,
    branch_ref: &str,
    index_path: &Path,
    include_index_lock: bool,
) -> Result<bool> {
    if include_index_lock && path_present(&lock_path_for(index_path)) {
        return Ok(true);
    }
    let git_dir = git_dir(root)?;
    for state in [
        "HEAD.lock",
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_LOG",
        "BISECT_START",
        "REBASE_HEAD",
        "AUTO_MERGE",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
    ] {
        if path_present(&git_dir.join(state)) {
            return Ok(true);
        }
    }
    if path_present(&lock_path_for(&git_path(root, branch_ref)?)) {
        return Ok(true);
    }
    if path_present(&lock_path_for(&git_path(root, "packed-refs")?)) {
        return Ok(true);
    }
    Ok(false)
}

fn has_gitmodules(root: &Path) -> Result<bool> {
    let args = ["ls-tree", "-z", "HEAD", "--", ":/.gitmodules"];
    let output = run_git(root, &args)?;
    if !output.status.success() {
        bail!("{}", failure_detail(&args, &output));
    }
    Ok(!output.stdout.is_empty())
}

fn is_clean(root: &Path, has_submodules: bool) -> bool {
    let status_args: &[&str] = if has_submodules {
        &["status", "--porcelain", "--ignore-submodules=dirty"]
    } else {
        &["status", "--porcelain", "--ignore-submodules=none"]
    };
    let mut args: Vec<&str> = STATUS_CONFIG.to_vec();
    args.extend_from_slice(&["-c", "status.showUntrackedFiles=normal"]);
    args.extend_from_slice(status_args);
    let clean = matches!(
        run_git(root, &args),
        Ok(output) if output.status.success() && output.stdout.is_empty()
    );
    if !clean || !has_submodules {
        return clean;
    }
    // Each parent ignores dirty gitlinks; inspect every populated submodule once so a
    // nested ignore or showUntrackedFiles config cannot hide local work.
    let mut args: Vec<&str> = STATUS_CONFIG.to_vec();
    args.extend_from_slice(&[
        "-c",
        "status.showUntrackedFiles=normal",
        "submodule",
        "foreach",
        "--quiet",
        "--recursive",
        "git status --porcelain --ignore-submodules=dirty",
    ]);
    matches!(
        run_git(root, &args),
        Ok(output) if output.status.success() && output.stdout.is_empty()
    )
}

fn is_ancestor(root: &Path, ancestor: &str, descendant: &str) -> Result<bool> {
    let args = ["merge-base", "--is-ancestor", ancestor, descendant];
    let output = run_git(root, &args)?;
    Ok(output.status.success())
}

struct IndexLock {
    path: PathBuf,
    held: bool,
}

impl IndexLock {
    fn acquire(index_path: &Path) -> Result<Option<Self>> {
        let lock_path = lock_path_for(index_path);
        let metadata = fs::metadata(index_path)
            .with_context(|| format!("failed to inspect Git index {}", index_path.display()))?;
        let mut source = File::open(index_path)
            .with_context(|| format!("failed to open Git index {}", index_path.display()))?;
        let mut lock_file = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(None),
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("failed to create Git index lock {}", lock_path.display())
                });
            }
        };
        let guard = Self {
            path: lock_path,
            held: true,
        };
        let setup = (|| -> Result<()> {
            io::copy(&mut source, &mut lock_file)
                .context("failed to copy the Git index into its lock file")?;
            lock_file
                .flush()
                .context("failed to flush the Git index lock file")?;
            fs::set_permissions(&guard.path, metadata.permissions())
                .context("failed to preserve Git index permissions")?;
            let times = match (metadata.accessed(), metadata.modified()) {
                (Ok(accessed), Ok(modified)) => Some(
                    FileTimes::new()
                        .set_accessed(accessed)
                        .set_modified(modified),
                ),
                _ => None,
            };
            if let Some(times) = times {
                // A fresh mtime would let Git trust racily clean entries.
                lock_file
                    .set_times(times)
                    .context("failed to preserve Git index timestamps")?;
            }
            Ok(())
        })();
        drop(lock_file);
        if let Err(error) = setup {
            // Dropping `guard` removes the partial lock file.
            return Err(error);
        }
        Ok(Some(guard))
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn persist(&mut self, index_path: &Path) -> Result<()> {
        fs::rename(&self.path, index_path)
            .with_context(|| format!("failed to replace Git index {}", index_path.display()))?;
        self.held = false;
        Ok(())
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        if self.held {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn refresh_pr_checkout(path: &Path, expected_branch: &str, target_sha: &str) -> Result<bool> {
    refresh_from_commit(path, expected_branch, target_sha, None)
}

pub(super) fn refresh_from_commit(
    path: &Path,
    expected_branch: &str,
    target_sha: &str,
    expected_head: Option<&str>,
) -> Result<bool> {
    let target = normalize_target_sha(target_sha)?;
    let root = resolve_root(path)?;
    verify_target_commit(&root, &target)?;

    let branch_ref = format!("refs/heads/{expected_branch}");
    let head_ref = read_head_ref(&root)?;
    if head_ref.as_deref() != Some(branch_ref.as_str()) {
        return Ok(false);
    }

    let head_commit = match resolve_commit_opt(&root, "HEAD")? {
        Some(commit) => commit,
        None => bail!("worktree {} has no HEAD commit", root.display()),
    };

    if expected_head.is_some_and(|expected| expected != head_commit) {
        return Ok(false);
    }
    if head_commit == target {
        let branch_commit = resolve_commit_opt(&root, &branch_ref)?;
        let head_ref_after = read_head_ref(&root)?;
        return Ok(branch_commit.as_deref() == Some(target.as_str())
            && head_ref_after.as_deref() == Some(branch_ref.as_str()));
    }

    let index_path = git_path(&root, "index")?;
    if operation_in_progress(&root, &branch_ref, &index_path, true)? {
        return Ok(false);
    }

    let has_submodules = has_gitmodules(&root)?;
    if !is_clean(&root, has_submodules) {
        return Ok(false);
    }

    if !is_ancestor(&root, &head_commit, &target)? {
        return Ok(false);
    }

    let mut lock = match IndexLock::acquire(&index_path)? {
        Some(lock) => lock,
        None => return Ok(false),
    };

    // Recheck under the index lock, when Git cannot switch branches or move HEAD.
    if operation_in_progress(&root, &branch_ref, &index_path, false)? {
        return Ok(false);
    }
    let locked_head_ref = read_head_ref(&root)?;
    let locked_head = resolve_commit_opt(&root, "HEAD")?;
    if locked_head_ref.as_deref() != Some(branch_ref.as_str())
        || locked_head.as_deref() != Some(head_commit.as_str())
    {
        return Ok(false);
    }

    let forward_args = ["read-tree", "-m", "-u", &head_commit, &target];
    let forward = run_git_with_index(&root, &forward_args, Some(lock.path()))?;
    if !forward.status.success() {
        bail!("{}", failure_detail(&forward_args, &forward));
    }

    let update_message = format!("refresh: moving to {target}");
    let update_args = [
        "update-ref",
        "-m",
        &update_message,
        &branch_ref,
        &target,
        &head_commit,
    ];
    let update = run_git(&root, &update_args)?;
    if !update.status.success() {
        let reverse_args = ["read-tree", "-m", "-u", &target, &head_commit];
        let _ = run_git_with_index(&root, &reverse_args, Some(lock.path()));
        bail!("{}", failure_detail(&update_args, &update));
    }

    if let Err(error) = lock.persist(&index_path) {
        let _ = run_git(
            &root,
            &[
                "update-ref",
                "-m",
                "refresh: rollback",
                &branch_ref,
                &head_commit,
                &target,
            ],
        );
        let _ = run_git_with_index(
            &root,
            &["read-tree", "-m", "-u", &target, &head_commit],
            Some(lock.path()),
        );
        return Err(error);
    }

    crate::vcs::invalidate_vcs_cache(&root);
    Ok(true)
}
