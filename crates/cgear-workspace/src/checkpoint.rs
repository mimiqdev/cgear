//! Hidden Git checkpoints and working-tree rollback.
//!
//! Capture writes a full working-tree snapshot using a throwaway `GIT_INDEX_FILE` and a hidden
//! commit under `refs/cgear/checkpoints/<thread_id>/<run_id>`, so the user's real index, HEAD,
//! and branch history are never modified.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use cgear_contracts::{CheckpointRollbackSafety, RunId, ThreadId};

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

fn ensure_git_worktree(root: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(root)
        .with_context(|| format!("workspace root does not exist: {}", root.display()))?;
    let output = run_git_output(&canonical, &["rev-parse", "--is-inside-work-tree"])?;
    if !output.status.success()
        || String::from_utf8_lossy(&output.stdout).trim() != "true"
    {
        bail!("{} is not a Git repository", root.display());
    }
    Ok(canonical)
}

fn run_with_index(
    root: &Path,
    index_path: &Path,
    args: &[&str],
) -> Result<std::process::Output> {
    let mut command = git_base_command(root);
    command.env("GIT_INDEX_FILE", index_path);
    command.args(args);
    command
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))
}

/// Capture the working tree into a throwaway index and run `action` against it.
/// The real Git index, HEAD, and branch history are never modified.
fn with_working_tree_index<T>(
    root: &Path,
    action: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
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

/// Capture the entire working tree of `root_path` as a hidden checkpoint commit.
/// Returns `(git_ref, tree_sha)`. The real Git index and branch history stay untouched.
pub fn capture_checkpoint(
    root_path: impl AsRef<Path>,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<(String, String)> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    let git_ref = checkpoint_ref(thread_id, run_id);

    with_working_tree_index(&root, |index_path| {
        let has_head = git_succeeds(&root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
        let tree_output = run_with_index(&root, index_path, &["write-tree"])?;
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
            Some(run_git_stdout(&root, &["rev-parse", "HEAD"])?)
        } else {
            None
        };
        let message = format!("cgear checkpoint {}/{}", thread_id, run_id);
        let mut commit_args: Vec<&str> = vec!["commit-tree", tree_sha.as_str()];
        if let Some(parent) = head.as_deref() {
            commit_args.push("-p");
            commit_args.push(parent);
        }
        commit_args.push("-m");
        commit_args.push(message.as_str());

        let mut commit_command: Command = git_base_command(&root);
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

        run_git_stdout(&root, &["update-ref", &git_ref, &commit_sha])?;
        Ok((git_ref.clone(), tree_sha))
    })
}

/// Verify that `git_ref` exists and list any currently dirty files in the checkout.
pub fn check_rollback_safety(
    root_path: impl AsRef<Path>,
    git_ref: &str,
) -> Result<CheckpointRollbackSafety> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    let dirty_files = crate::vcs::git_status(&root)?
        .entries
        .into_iter()
        .map(|entry| entry.path)
        .collect::<Vec<_>>();

    if git_ref.trim().is_empty() || git_ref.starts_with('-') {
        return Ok(CheckpointRollbackSafety {
            safe: false,
            reason: Some(format!("invalid checkpoint ref: {git_ref}")),
            dirty_files,
        });
    }
    let spec = format!("{git_ref}^{{tree}}");
    let exists = git_succeeds(&root, &["rev-parse", "--verify", "--quiet", &spec]);
    if exists {
        Ok(CheckpointRollbackSafety {
            safe: true,
            reason: None,
            dirty_files,
        })
    } else {
        Ok(CheckpointRollbackSafety {
            safe: false,
            reason: Some(format!("checkpoint ref {git_ref} does not exist")),
            dirty_files,
        })
    }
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
    let root = ensure_git_worktree(root_path.as_ref())?;
    let from = from_ref.trim();
    if from.is_empty() || from.starts_with('-') {
        bail!("invalid from checkpoint ref: {from_ref}");
    }
    let from_tree_spec = format!("{from}^{{tree}}");
    if !git_succeeds(&root, &["rev-parse", "--verify", "--quiet", &from_tree_spec]) {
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
        if !git_succeeds(&root, &["rev-parse", "--verify", "--quiet", &target_tree_spec]) {
            bail!("checkpoint ref {target} does not exist");
        }
        let from_is_commit = git_succeeds(
            &root,
            &["rev-parse", "--verify", "--quiet", &format!("{from}^{{commit}}")],
        );
        let target_is_commit = git_succeeds(
            &root,
            &["rev-parse", "--verify", "--quiet", &format!("{target}^{{commit}}")],
        );
        if from_is_commit && target_is_commit {
            owned_args.push(format!("{from}..{target}"));
        } else {
            owned_args.push(from.to_owned());
            owned_args.push(target.to_owned());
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

/// Restore the working tree of `root_path` to the tree captured by `git_ref`. Untracked,
/// non-ignored files absent from the checkpoint are removed; branch history and HEAD stay put.
pub fn rollback_to_checkpoint(root_path: impl AsRef<Path>, git_ref: &str) -> Result<()> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    if git_ref.trim().is_empty() || git_ref.starts_with('-') {
        bail!("invalid checkpoint ref: {git_ref}");
    }
    let spec = format!("{git_ref}^{{tree}}");
    let tree_sha = run_git_stdout(&root, &["rev-parse", "--verify", &spec])
        .with_context(|| format!("checkpoint ref {git_ref} does not exist"))?;

    let tree_output = run_git_output(&root, &["ls-tree", "-r", "-z", "--name-only", &tree_sha])?;
    if !tree_output.status.success() {
        bail!(
            "git ls-tree failed: {}",
            String::from_utf8_lossy(&tree_output.stderr).trim()
        );
    }
    let tree_paths: HashSet<String> = tree_output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| String::from_utf8_lossy(record).into_owned())
        .collect();

    // Restore tracked files via `git read-tree --reset -u` BEFORE removing untracked files,
    // so any Git failure (e.g. an existing index.lock) aborts without deleting user data.
    let output = run_git_output(&root, &["read-tree", "--reset", "-u", &tree_sha])?;
    if !output.status.success() {
        bail!(
            "git read-tree failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    let untracked_output = run_git_output(
        &root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )?;
    if !untracked_output.status.success() {
        bail!(
            "git ls-files failed: {}",
            String::from_utf8_lossy(&untracked_output.stderr).trim()
        );
    }
    for record in untracked_output.stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let relative = String::from_utf8_lossy(record).into_owned();
        if tree_paths.contains(&relative) {
            continue;
        }
        // Git paths are relative to the repository root; refuse anything that could escape.
        if relative.split('/').any(|segment| segment == ".." || segment == ".git") {
            continue;
        }
        let target = root.join(&relative);
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_dir() => {
                // Never delete an untracked nested Git repository!
                if target.join(".git").exists() {
                    continue;
                }
                let _ = fs::remove_dir_all(&target);
            }
            Ok(_) => {
                let _ = fs::remove_file(&target);
            }
            Err(_) => continue,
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
