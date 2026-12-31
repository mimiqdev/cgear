//! Read-only checks. No remote refresh, cleanup command, branch removal or worktree removal.
use std::fs;
use std::path::{Component, Path};

use anyhow::{Result, ensure};
use cgear_contracts::{
    TaskCheckoutInspection, TaskFolderInspection, ThreadId, WorkspaceBackendKind, WorkspaceBinding,
    WorkspaceMode,
};

use super::{
    GitWorktreeBackend, git_common_dir, inspect_linked_worktree,
    worktree_path_for_thread,
};
use crate::vcs::run_git_output;

impl GitWorktreeBackend {
    pub fn inspect_task_folder(
        &self,
        project: &Path,
        id: &ThreadId,
        binding: &WorkspaceBinding,
    ) -> Result<TaskFolderInspection> {
        let root = worktree_path_for_thread(&fs::canonicalize(&self.worktrees_root)?, id);
        let branch = binding.branch.as_deref().filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Missing task branch"))?;
        ensure!(
            binding.mode == WorkspaceMode::Worktree
                && binding.backend == WorkspaceBackendKind::GitWorktree
                && root == Path::new(&binding.root_path)
                && fs::canonicalize(&root)? == root,
            "Task folder ownership could not be verified"
        );
        let project = fs::canonicalize(project)?;
        let mut report = TaskFolderInspection::default();
        let paths = &binding.repositories;
        ensure!((1..=128).contains(&paths.len()), "Invalid repository count");
        for (index, raw) in paths.iter().enumerate() {
            let path = Path::new(raw);
            ensure!(
                !raw.is_empty()
                    && path.components().all(|c| matches!(c, Component::Normal(_)))
                    && !paths[..index].iter().any(|other| {
                        path.starts_with(other) || Path::new(other).starts_with(path)
                    }),
                "Invalid repository layout"
            );
        }
        if paths.len() == 1 {
            let raw = &paths[0];
            report.checkouts.push(inspect_one(
                raw,
                &project.join(raw),
                &root.join(raw),
                branch,
                &[],
            ));
        } else {
            let checkouts: Vec<TaskCheckoutInspection> = std::thread::scope(|scope| {
                let handles: Vec<_> = paths
                    .iter()
                    .map(|raw| {
                        let source = project.join(raw);
                        let target = root.join(raw);
                        scope.spawn(move || inspect_one(raw, &source, &target, branch, &[]))
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|handle| {
                        handle.join().unwrap_or_else(|_| TaskCheckoutInspection {
                            path: String::new(),
                            blockers: vec!["Could not verify checkout".into()],
                        })
                    })
                    .collect()
            });
            for (raw, mut checkout) in paths.iter().zip(checkouts) {
                if checkout.path.is_empty() {
                    checkout.path = raw.clone();
                }
                report.checkouts.push(checkout);
            }
        }
        if binding.base_commit.is_some() {
            report
                .checkouts
                .push(inspect_one(".", &project, &root, branch, paths));
        } else if container_has_extras(&root, paths)? {
            report
                .blockers
                .push("Extra files in the task folder".into());
        }
        Ok(report)
    }
}

// Descend only through directories that lead to a declared checkout.
fn container_has_extras(root: &Path, paths: &[String]) -> Result<bool> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let relative = path.strip_prefix(root)?;
            if !entry.file_type()?.is_dir() {
                return Ok(true);
            }
            if paths.iter().any(|p| Path::new(p) == relative) {
                continue;
            }
            if !paths.iter().any(|p| Path::new(p).starts_with(relative)) {
                return Ok(true);
            }
            pending.push(path);
        }
    }
    Ok(false)
}

fn inspect_one(
    path: &str,
    source: &Path,
    target: &Path,
    branch: &str,
    children: &[String],
) -> TaskCheckoutInspection {
    let mut blockers = Vec::new();
    if check_checkout(source, target, branch, children, &mut blockers).is_err() {
        blockers.push("Could not verify checkout".into());
    }
    TaskCheckoutInspection {
        path: path.into(),
        blockers,
    }
}

fn check_checkout(
    source: &Path,
    target: &Path,
    branch: &str,
    children: &[String],
    blockers: &mut Vec<String>,
) -> Result<()> {
    ensure!(fs::canonicalize(source)? == source && fs::canonicalize(target)? == target);
    let tree =
        inspect_linked_worktree(target).ok_or_else(|| anyhow::anyhow!("missing checkout"))?;
    ensure!(
        source.join(".git").exists()
            && git_common_dir(source).ok().as_ref() == Some(&tree.common_dir)
    );
    if tree.admin_dir.join("locked").try_exists()? {
        blockers.push("Worktree locked".into());
    }
    for marker in [
        "MERGE_HEAD",
        "rebase-apply",
        "rebase-merge",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_START",
        "sequencer",
        "index.lock",
    ] {
        if tree.admin_dir.join(marker).try_exists()? {
            blockers.push("Git operation in progress".into());
            break;
        }
    }
    if tree.branch.as_deref() != Some(branch) {
        blockers.push("Branch changed".into());
    }
    let head = tree
        .head_commit
        .ok_or_else(|| anyhow::anyhow!("missing HEAD"))?;
    let mut args = vec![
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--ignored",
        "--untracked-files=normal",
        "--ignore-submodules=none",
        "--",
        ".",
    ];
    let exclusions: Vec<_> = children
        .iter()
        .map(|p| format!(":(exclude,literal){p}"))
        .collect();
    args.extend(exclusions.iter().map(String::as_str));
    if crate::vcs::git_has_output(target, &args)? {
        blockers.push("Local changes or extra files".into());
    }
    let pushed = run_git_output(
        target,
        &[
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "--contains",
            &head,
            "refs/remotes",
        ],
    )?;
    ensure!(pushed.status.success());
    if pushed.stdout.is_empty() {
        let merged = run_git_output(source, &["merge-base", "--is-ancestor", &head, "HEAD"])?;
        match merged.status.code() {
            Some(0) => {}
            Some(1) => blockers.push("Commits outside source HEAD and remote-tracking refs".into()),
            _ => anyhow::bail!("cannot verify ancestry"),
        }
    }
    Ok(())
}
