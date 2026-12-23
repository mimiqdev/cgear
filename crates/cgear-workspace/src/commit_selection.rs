//! Validate exact porcelain paths before checkout and again under the index lock.
use crate::{GitChangeStatus, vcs};
use anyhow::{Context, Result, ensure};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(PartialEq, Eq)]
pub(crate) struct Selection {
    specs: Vec<String>,
    untracked: Vec<String>,
}

impl Selection {
    pub(crate) fn read(root: &Path, paths: &[String]) -> Result<Self> {
        let requested: HashSet<_> = paths.iter().map(String::as_str).collect();
        ensure!(
            !paths.is_empty() && requested.len() == paths.len(),
            "Select one or more distinct changed files."
        );
        let prefix = vcs::run_git_output(root, &["rev-parse", "--show-prefix"])?;
        ensure!(prefix.status.success(), "Cannot resolve workspace prefix.");
        let prefix = std::str::from_utf8(&prefix.stdout)?
            .strip_suffix('\n')
            .context("Missing Git path prefix")?;
        let mut selected = HashSet::new();
        let mut untracked = Vec::new();
        let mut found = HashSet::new();
        for entry in vcs::git_status(root)?.entries {
            ensure!(
                entry.status != GitChangeStatus::Conflicted,
                "Resolve conflicts before committing selected files."
            );
            if !requested.contains(entry.path.as_str()) {
                continue;
            }
            ensure!(
                found.insert(entry.path.clone()),
                "Ambiguous file selection. Review staged and untracked files."
            );
            if entry.status == GitChangeStatus::Untracked {
                untracked.push(format!(":(top,literal){}", entry.path));
            }
            selected.insert(entry.path);
            if entry.status == GitChangeStatus::Renamed {
                selected.insert(entry.old_path.context("Missing original rename path")?);
            }
        }
        ensure!(
            found.len() == paths.len(),
            "File selection changed. Refresh and review changes."
        );
        let mut specs = Vec::new();
        for path in selected {
            let rel = path
                .strip_prefix(prefix)
                .context("Selection outside workspace")?;
            ensure!(
                !rel.contains('\u{fffd}') && rel.split('/').all(|p| !matches!(p, "" | "." | "..")),
                "Expected a file in this workspace."
            );
            match fs::symlink_metadata(root.join(rel)) {
                Ok(meta) => {
                    ensure!(
                        requested.contains(path.as_str()),
                        "Rename source was recreated. Review both paths before committing."
                    );
                    ensure!(!meta.is_dir(), "Select individual files, not directories.");
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
                Err(err) => return Err(err.into()),
            }
            specs.push(format!(":(top,literal){path}"));
        }
        specs.sort();
        ensure!(
            specs.iter().map(|s| s.len() + 1).sum::<usize>() <= 96 * 1024,
            "Select fewer files per commit."
        );
        Ok(Self { specs, untracked })
    }
}

// Keep Git's normal index lock until the selected commit succeeds. Git works
// against a private copy, so even add -N for new paths leaves no residue on failure.
pub(crate) struct Index {
    path: PathBuf,
    lock: PathBuf,
    private: PathBuf,
}

impl Drop for Index {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.private);
        let _ = fs::remove_file(&self.lock);
    }
}

impl Index {
    pub(crate) fn prepare(root: &Path, paths: &[String], selection: &Selection) -> Result<Self> {
        let path = PathBuf::from(vcs::run_git_stdout(
            root,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        )?);
        ensure!(path.is_absolute(), "Invalid Git index location");
        let lock = path.with_file_name("index.lock");
        let private = path.with_file_name(format!("index.cgear-{}", uuid::Uuid::new_v4()));
        fs::File::create_new(&lock).context("Cannot lock Git index")?;
        let index = Self {
            path,
            lock,
            private,
        };
        ensure!(
            Selection::read(root, paths)? == *selection,
            "File selection changed. Review again."
        );
        if index.path.try_exists()? {
            fs::copy(&index.path, &index.private)?;
        }
        if !selection.untracked.is_empty() {
            let out = vcs::git_base_command(root)
                .env("GIT_INDEX_FILE", &index.private)
                .args(["add", "--intent-to-add", "--"])
                .args(&selection.untracked)
                .output()?;
            ensure!(
                out.status.success(),
                "Cannot prepare new files: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        Ok(index)
    }

    pub(crate) fn configure(&self, command: &mut Command, selection: &Selection) {
        command
            .env("GIT_INDEX_FILE", &self.private)
            .args(["--only", "--"])
            .args(&selection.specs);
    }

    pub(crate) fn publish(self) -> Result<()> {
        fs::rename(&self.private, &self.path)
            .context("Commit created but index update failed. Review Git status before retrying.")
    }
}
