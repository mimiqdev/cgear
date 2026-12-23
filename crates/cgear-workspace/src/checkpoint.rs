//! Hidden Git checkpoints and working-tree rollback.
//!
//! Capture writes a full working-tree snapshot using a throwaway `GIT_INDEX_FILE` and a hidden
//! commit under `refs/cgear/checkpoints/<thread_id>/<run_id>`, so the user's real index, HEAD,
//! and branch history are never modified.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use cgear_contracts::{CheckpointRollbackSafety, RunId, ThreadId, ThreadTurnRepositoryDiff};

use crate::vcs::{
    MAX_DIFF_PATCH_BYTES, git_base_command, git_succeeds, run_git_output, run_git_stdout,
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

/// Discover nested Git repositories inside `root_path` (excluding `root_path` itself).
/// Returns `(canonical_repo_path, posix_relative_path)` sorted by `relative_path`.
pub fn discover_nested_git_repositories(
    root_path: impl AsRef<Path>,
) -> Result<Vec<(PathBuf, String)>> {
    let root = fs::canonicalize(root_path.as_ref())?;
    let mut found = Vec::new();
    let mut stack: Vec<(PathBuf, String)> = vec![(root, String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let entries = fs::read_dir(&dir)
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
            if path.join(".git").try_exists()? {
                let canonical = fs::canonicalize(&path).unwrap_or(path);
                found.push((canonical, child_rel));
            } else {
                stack.push((path, child_rel));
            }
        }
    }
    found.sort_by(|a, b| a.1.cmp(&b.1));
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

/// Capture the working tree into a throwaway index and run `action` against it.
/// The real Git index, HEAD, and branch history are never modified.
fn with_working_tree_index<T>(root: &Path, action: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let unique = uuid::Uuid::new_v4();
    let index_path = std::env::temp_dir().join(format!("cgear-checkpoint-index-{unique}.idx"));
    let lock_path = PathBuf::from(format!("{}.lock", index_path.display()));
    let outcome = (|| -> Result<T> {
        let has_head = git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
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

        action(&index_path)
    })();
    let _ = fs::remove_file(&index_path);
    let _ = fs::remove_file(&lock_path);
    outcome
}

fn prepare_snapshot(root: &Path, message: &str) -> Result<(String, String)> {
    with_working_tree_index(root, |index_path| {
        let has_head = git_succeeds(root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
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

        let head = if has_head {
            Some(run_git_stdout(root, &["rev-parse", "HEAD"])?)
        } else {
            None
        };
        let mut commit_args: Vec<&str> = vec!["commit-tree", tree_sha.as_str()];
        if let Some(parent) = head.as_deref() {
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

        Ok((commit_sha, tree_sha))
    })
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
        let common = run_git_stdout(path, &["rev-parse", "--git-common-dir"])
            .with_context(|| format!("cannot read repository {label}"))?;
        ensure!(
            common_dirs.insert(fs::canonicalize(path.join(common))?),
            "repository {label} shares checkpoint refs with another checkout"
        );
    }
    Ok(repos)
}

struct RestoreTarget {
    root: PathBuf,
    tree: String,
    cleanup: Vec<PathBuf>,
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

fn restore_plan(root: &Path, git_ref: &str, dirty: &mut Vec<String>) -> Result<Vec<RestoreTarget>> {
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
        targets.push(RestoreTarget {
            root: path.clone(),
            tree,
            cleanup,
        });
    }
    Ok(targets)
}

pub fn check_rollback_safety(
    root_path: impl AsRef<Path>,
    git_ref: &str,
) -> Result<CheckpointRollbackSafety> {
    let mut dirty_files = Vec::new();
    let result = restore_plan(root_path.as_ref(), git_ref, &mut dirty_files);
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
    if from.is_empty() || from.starts_with('-') {
        bail!("invalid from checkpoint ref: {from_ref}");
    }
    let from_tree_spec = format!("{from}^{{tree}}");
    if !git_succeeds(
        &root,
        &["rev-parse", "--verify", "--quiet", &from_tree_spec],
    ) {
        bail!("checkpoint ref {from} does not exist");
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
        if target.is_empty() || target.starts_with('-') {
            bail!("invalid to checkpoint ref: {target_raw}");
        }
        let target_tree_spec = format!("{target}^{{tree}}");
        if !git_succeeds(
            &root,
            &["rev-parse", "--verify", "--quiet", &target_tree_spec],
        ) {
            bail!("checkpoint ref {target} does not exist");
        }
        let from_is_commit = git_succeeds(
            &root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{from}^{{commit}}"),
            ],
        );
        let target_is_commit = git_succeeds(
            &root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{target}^{{commit}}"),
            ],
        );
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
        let out = run_git_output(&root, &args)?;
        if !out.status.success() {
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
            let out = run_with_index(&root, index_path, &args)?;
            if !out.status.success() {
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
    if raw.len() > MAX_DIFF_PATCH_BYTES {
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

/// Restore the working tree of `root_path` to the tree captured by `git_ref`. Untracked,
/// non-ignored files absent from the checkpoint are removed; branch history and HEAD stay put.
pub fn rollback_to_checkpoint(root_path: impl AsRef<Path>, git_ref: &str) -> Result<()> {
    let targets = restore_plan(root_path.as_ref(), git_ref, &mut Vec::new())?;
    for target in targets {
        restore_tree(&target.root, &target.tree, &target.cleanup)
            .with_context(|| format!("failed to restore {}", target.root.display()))?;
    }
    Ok(())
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
