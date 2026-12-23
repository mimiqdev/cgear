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

use crate::vcs::{git_base_command, git_succeeds, run_git_output, run_git_stdout};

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

/// Capture the entire working tree of `root_path` as a hidden checkpoint commit.
/// Returns `(git_ref, tree_sha)`. The real Git index and branch history stay untouched.
pub fn capture_checkpoint(
    root_path: impl AsRef<Path>,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<(String, String)> {
    let root = ensure_git_worktree(root_path.as_ref())?;
    let git_ref = checkpoint_ref(thread_id, run_id);
    let unique = uuid::Uuid::new_v4();
    let index_path = std::env::temp_dir().join(format!("cgear-checkpoint-index-{unique}.idx"));
    let lock_path = PathBuf::from(format!("{}.lock", index_path.display()));

    let outcome = (|| -> Result<(String, String)> {
        let has_head = git_succeeds(&root, &["rev-parse", "--verify", "--quiet", "HEAD"]);
        let init_args: &[&str] = if has_head {
            &["read-tree", "HEAD"]
        } else {
            &["read-tree", "--empty"]
        };
        let init = run_with_index(&root, &index_path, init_args)?;
        if !init.status.success() {
            bail!(
                "git {} failed: {}",
                init_args.join(" "),
                String::from_utf8_lossy(&init.stderr).trim()
            );
        }

        let staged = run_with_index(&root, &index_path, &["add", "-A"])?;
        if !staged.status.success() {
            bail!(
                "git add -A failed: {}",
                String::from_utf8_lossy(&staged.stderr).trim()
            );
        }

        let tree_output = run_with_index(&root, &index_path, &["write-tree"])?;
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
    })();

    let _ = fs::remove_file(&index_path);
    let _ = fs::remove_file(&lock_path);
    outcome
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
