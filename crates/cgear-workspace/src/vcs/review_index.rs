//! A throwaway copy lets Git count and match untracked files (including
//! renames) without staging anything in the user's index.
use super::{DIFF_METADATA_MAX_BYTES, git_base_command, run_git_bounded};
use anyhow::{Context, Result, ensure};
use std::{
    fs,
    path::{Path, PathBuf},
};

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) struct ReviewIndex {
    _dir: TempDir,
    pub path: PathBuf,
}

impl ReviewIndex {
    pub fn prepare(root: &Path, paths: &[String]) -> Result<Option<Self>> {
        let mut args = vec![
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
        ];
        args.extend(paths.iter().map(String::as_str));
        let list = run_git_bounded(root, &args, DIFF_METADATA_MAX_BYTES)?;
        ensure!(
            list.status.success() && !list.truncated,
            "Could not enumerate untracked files within 16 MiB"
        );
        if list.stdout.is_empty() {
            return Ok(None);
        }
        let mut size = 0u64;
        for (n, path) in std::str::from_utf8(&list.stdout)?
            .split_terminator('\0')
            .enumerate()
        {
            ensure!(n < 5000, "Too many untracked files to count (limit 5000)");
            let metadata = fs::symlink_metadata(root.join(path))?;
            ensure!(
                metadata.is_file() || metadata.is_symlink(),
                "Cannot count nested repository or special file {path}"
            );
            size = size.saturating_add(metadata.len());
            ensure!(size <= 256 * 1024 * 1024, "Untracked files exceed 256 MiB");
        }
        let temp = std::env::temp_dir().join(format!("cgear-review-{}", uuid::Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&temp)?;
        let dir = TempDir(temp);
        let path = dir.0.join("index");
        let index = match super::fast_refs::discover_layout(root) {
            super::fast_refs::FastLookup::Value(Some(layout)) => layout.git_dir.join("index"),
            _ => PathBuf::from(super::run_git_stdout(
                root,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            )?),
        };
        match fs::copy(index, &path) {
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        let input = dir.0.join("paths");
        fs::write(&input, list.stdout)?;
        let result = git_base_command(root)
            .env("GIT_INDEX_FILE", &path)
            .args([
                "--literal-pathspecs",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.splitIndex=false",
                "add",
                "--intent-to-add",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ])
            .stdin(fs::File::open(input)?)
            .output()
            .context("Could not prepare review index")?;
        ensure!(
            result.status.success(),
            "Untracked files changed. Refresh the review."
        );
        Ok(Some(Self { _dir: dir, path }))
    }
}
