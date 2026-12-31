//! Git worktree workspace backend and a clean stub for the future LayerFS backend.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Output;

use async_trait::async_trait;
use cgear_contracts::{
    ThreadId, WorkspaceBackend, WorkspaceBackendError, WorkspaceBackendKind, WorkspaceBinding,
    WorkspaceMode,
};

use crate::vcs::{git_succeeds, run_git_output, run_git_stdout};
pub use pr_checkout::refresh_pr_checkout;

#[path = "pr_checkout.rs"]
mod pr_checkout;
#[path = "task_folder.rs"]
mod task_folder;
#[path = "task_inspection.rs"]
mod task_inspection;

/// Derive the short, branch-safe identifier used in `mmq/<short_thread_id>`.
pub(crate) fn short_thread_id(thread_id: &ThreadId) -> String {
    let raw = thread_id.as_str();
    let stripped = raw.strip_prefix("thread_").unwrap_or(raw);
    let mut short: String = stripped
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(8)
        .collect();
    while short.starts_with('-') {
        short.remove(0);
    }
    if short.is_empty() {
        "thread".to_owned()
    } else {
        short
    }
}

/// Branch name assigned to a thread's worktree: `mmq/<short_thread_id>`.
pub fn branch_name_for_thread(thread_id: &ThreadId) -> String {
    format!("mmq/{}", short_thread_id(thread_id))
}

/// Directory name for a thread's worktree under the configured worktrees root.
pub(crate) fn worktree_directory_name(thread_id: &ThreadId) -> String {
    let sanitized: String = thread_id
        .as_str()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        "thread".to_owned()
    } else {
        sanitized
    }
}

/// Path where `thread_id`'s worktree lives under `worktrees_root`.
pub fn worktree_path_for_thread(worktrees_root: &Path, thread_id: &ThreadId) -> PathBuf {
    worktrees_root.join(worktree_directory_name(thread_id))
}

/// Workspace backend that provisions each thread an isolated Git worktree on its own branch.
#[derive(Debug, Clone)]
pub struct GitWorktreeBackend {
    worktrees_root: PathBuf,
}

impl GitWorktreeBackend {
    pub fn new(worktrees_root: impl Into<PathBuf>) -> Self {
        Self {
            worktrees_root: worktrees_root.into(),
        }
    }

    pub fn worktrees_root(&self) -> &Path {
        &self.worktrees_root
    }

    /// Check out an existing local branch at a pinned full commit SHA into this
    /// thread's worktree path without creating, moving or deleting any branch.
    ///
    /// The branch must be an unoccupied local branch (`refs/heads/<branch>`) whose
    /// current commit is exactly `expected_sha`. The target directory must not exist.
    /// On failure this method preserves whatever Git or a concurrent writer left behind.
    pub fn prepare_existing_branch(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> anyhow::Result<WorkspaceBinding> {
        let repo = validate_repository(Path::new(repo_root))?;
        let branch = requested_branch(&repo, thread_id, Some(branch)).map_err(|error| {
            anyhow::anyhow!("invalid existing local branch '{branch}': {error}")
        })?;
        let expected = normalize_pinned_sha(expected_sha)?;
        verify_pinned_commit(&repo, &expected)?;
        let tip = local_branch_tip(&repo, &branch)?;
        if tip != expected {
            anyhow::bail!("local branch '{branch}' moved: expected {expected}, found {tip}");
        }
        if let Some(path) = worktree_using_branch(&repo, &branch)? {
            if path.is_empty() {
                anyhow::bail!("local branch '{branch}' is already checked out");
            }
            anyhow::bail!("local branch '{branch}' is already checked out at {path}");
        }
        let repo_common = git_common_dir(&repo)?;

        fs::create_dir_all(&self.worktrees_root).map_err(|error| {
            anyhow::anyhow!(
                "failed to create worktrees root {}: {error}",
                self.worktrees_root.display()
            )
        })?;
        let canonical_worktrees = fs::canonicalize(&self.worktrees_root).map_err(|error| {
            anyhow::anyhow!(
                "failed to resolve worktrees root {}: {error}",
                self.worktrees_root.display()
            )
        })?;
        let target = worktree_path_for_thread(&canonical_worktrees, thread_id);
        let target_string = target.to_string_lossy().into_owned();
        match fs::symlink_metadata(&target) {
            Ok(_) => anyhow::bail!("worktree path already exists: {}", target.display()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                anyhow::bail!(
                    "failed to inspect worktree path {}: {error}",
                    target.display()
                );
            }
        }

        // Never use --force: Git must refuse an occupied branch or concurrent target.
        let output = match run_existing_branch_git(
            &repo,
            &["worktree", "add", "--no-guess-remote", "--", &target_string, &branch],
        ) {
            Ok(output) => output,
            Err(error) => {
                return Err(anyhow::anyhow!("git worktree add failed: {error}"));
            }
        };
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            let mut message = if detail.is_empty() {
                "git worktree add failed".to_owned()
            } else {
                format!("git worktree add failed: {detail}")
            };
            if fs::symlink_metadata(&target).is_ok() {
                message.push_str(&format!("; preserved files at {}", target.display()));
            }
            anyhow::bail!(message);
        }

        // A hook, concurrent writer or branch update may have raced the checkout.
        // Reject the mismatch but leave every file, worktree and branch untouched.
        let tip = local_branch_tip(&repo, &branch).map_err(|error| {
            anyhow::anyhow!(
                "prepared worktree at {} lost its branch: {error}; preserved existing files",
                target.display()
            )
        })?;
        if tip != expected {
            anyhow::bail!(
                "prepared worktree at {} moved branch '{branch}' from {expected} to {tip}; preserved existing files",
                target.display()
            );
        }
        let created = inspect_linked_worktree(&target).ok_or_else(|| {
            anyhow::anyhow!(
                "prepared path {} is not a verified linked worktree; preserved existing files",
                target.display()
            )
        })?;
        if created.common_dir != repo_common
            || !paths_equal(&created.root, &target)
            || created.branch.as_deref() != Some(branch.as_str())
            || created.head_commit.as_deref() != Some(expected.as_str())
        {
            anyhow::bail!(
                "prepared worktree at {} changed repository, branch or HEAD during checkout; preserved existing files",
                target.display()
            );
        }

        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: target_string,
            branch: Some(branch),
            base_commit: Some(expected),
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

fn validate_repository(repo_root: &Path) -> Result<PathBuf, WorkspaceBackendError> {
    let canonical = fs::canonicalize(repo_root).map_err(|error| {
        WorkspaceBackendError::NotARepository(format!("{}: {error}", repo_root.display()))
    })?;
    let inside = run_git_output(&canonical, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !inside.status.success() || String::from_utf8_lossy(&inside.stdout).trim() != "true" {
        return Err(WorkspaceBackendError::NotARepository(
            repo_root.display().to_string(),
        ));
    }
    if !git_succeeds(
        &canonical,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    ) {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "repository {} has no commits to branch from",
            repo_root.display()
        )));
    }
    let prefix = run_git_stdout(&canonical, &["rev-parse", "--show-prefix"])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !prefix.is_empty() {
        let tracked = run_git_output(&canonical, &["rev-parse", "--verify", "--quiet", "HEAD:./"])
            .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
        if !tracked.status.success() {
            let top = run_git_stdout(&canonical, &["rev-parse", "--show-toplevel"])
                .map(PathBuf::from)
                .unwrap_or_else(|_| canonical.clone());
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "cannot create a worktree from {} because it is not tracked by the Git repository at {}",
                repo_root.display(),
                top.display()
            )));
        }
    }
    Ok(canonical)
}

fn git_common_dir(path: &Path) -> Result<PathBuf, WorkspaceBackendError> {
    let raw = run_git_stdout(
        path,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    let raw_path = PathBuf::from(raw);
    let absolute = if raw_path.is_absolute() {
        raw_path
    } else {
        path.join(raw_path)
    };
    fs::canonicalize(&absolute).map_err(|error| {
        WorkspaceBackendError::Io(format!(
            "failed to resolve git common directory {}: {error}",
            absolute.display()
        ))
    })
}

fn paths_equal(left: &Path, right: &Path) -> bool {
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    }
}

fn run_existing_branch_git(cwd: &Path, args: &[&str]) -> anyhow::Result<Output> {
    let mut command = crate::vcs::git_base_command(cwd);
    command
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1");
    command
        .output()
        .map_err(|error| anyhow::anyhow!("failed to run git {}: {error}", args.join(" ")))
}

pub(crate) fn normalize_pinned_sha(expected_sha: &str) -> anyhow::Result<String> {
    if expected_sha.len() != 40 && expected_sha.len() != 64 {
        anyhow::bail!("expected commit SHA must be a full 40- or 64-character hexadecimal SHA");
    }
    if !expected_sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        anyhow::bail!("expected commit SHA must contain only hexadecimal digits");
    }
    Ok(expected_sha.to_ascii_lowercase())
}

pub(crate) fn verify_pinned_commit(repo: &Path, expected: &str) -> anyhow::Result<()> {
    let spec = format!("{expected}^{{commit}}");
    let output = run_existing_branch_git(repo, &["rev-parse", "--verify", "--quiet", &spec])?;
    if !output.status.success() {
        anyhow::bail!(
            "expected commit {expected} is not available in {}",
            repo.display()
        );
    }
    let resolved = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    if resolved != expected {
        anyhow::bail!("expected commit {expected} resolved to different object {resolved}");
    }
    Ok(())
}

fn local_branch_tip(repo: &Path, branch: &str) -> anyhow::Result<String> {
    let branch_ref = format!("refs/heads/{branch}");
    let exists = run_existing_branch_git(repo, &["show-ref", "--verify", "--quiet", &branch_ref])?;
    if !exists.status.success() {
        anyhow::bail!(
            "local branch '{branch}' does not exist in {}",
            repo.display()
        );
    }
    let output = run_existing_branch_git(repo, &["rev-parse", "--verify", "--quiet", &branch_ref])?;
    if !output.status.success() {
        anyhow::bail!("local branch '{branch}' does not resolve to a commit");
    }
    let tip = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    if tip.is_empty() {
        anyhow::bail!("local branch '{branch}' does not resolve to a commit");
    }
    Ok(tip)
}

fn worktree_using_branch(repo: &Path, branch: &str) -> anyhow::Result<Option<String>> {
    let output = run_existing_branch_git(repo, &["worktree", "list", "--porcelain", "-z"])?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        anyhow::bail!("git worktree list failed: {detail}");
    }
    let wanted = format!("branch refs/heads/{branch}");
    let mut current_path: Option<String> = None;
    for field in output.stdout.split(|byte| *byte == 0) {
        if field.is_empty() {
            current_path = None;
            continue;
        }
        let line = String::from_utf8_lossy(field);
        if let Some(path) = line.strip_prefix("worktree ") {
            current_path = Some(path.to_owned());
        } else if line == wanted {
            return Ok(Some(current_path.unwrap_or_default()));
        }
    }
    Ok(None)
}

#[derive(Debug, Clone)]
struct LinkedWorktree {
    admin_dir: PathBuf,
    root: PathBuf,
    common_dir: PathBuf,
    branch: Option<String>,
    head_commit: Option<String>,
}

// --short can include "heads/" when a tag shares the branch name.
fn local_branch_name(stdout: &[u8]) -> Option<String> {
    String::from_utf8_lossy(stdout)
        .trim_end_matches('\n')
        .strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// Inspect `root` only when it is itself the top level of a registered linked worktree.
/// Checks the admin-directory backlink and common Git directory so callers never claim or
/// delete a main checkout, an unrelated directory, or another repository's worktree.
fn inspect_linked_worktree(root: &Path) -> Option<LinkedWorktree> {
    let metadata = fs::symlink_metadata(root).ok()?;
    if !metadata.file_type().is_dir() {
        return None;
    }
    let dot_git = fs::symlink_metadata(root.join(".git")).ok()?;
    if !dot_git.file_type().is_file() {
        return None;
    }
    let root_real = fs::canonicalize(root).ok()?;

    if let crate::vcs::fast_refs::FastLookup::Value(Some(layout)) =
        crate::vcs::fast_refs::discover_layout(&root_real)
    {
        if !layout.is_at_repository_root {
            return None;
        }
        let git_dir_real = layout.git_dir.clone();
        let common_dir_real = layout.common_dir.clone();
        if git_dir_real == common_dir_real {
            return None;
        }
        if !paths_equal(git_dir_real.parent()?, &common_dir_real.join("worktrees")) {
            return None;
        }
        let backlink_text = fs::read_to_string(git_dir_real.join("gitdir")).ok()?;
        let raw_backlink = PathBuf::from(backlink_text.trim());
        let backlink = if raw_backlink.is_absolute() {
            raw_backlink
        } else {
            git_dir_real.join(raw_backlink)
        };
        if backlink.file_name().and_then(|name| name.to_str()) != Some(".git") {
            return None;
        }
        if !paths_equal(backlink.parent()?, &root_real) {
            return None;
        }
        if let crate::vcs::fast_refs::FastLookup::Value(snap) =
            crate::vcs::fast_refs::read_repo_snapshot_for_layout(layout)
            && let crate::vcs::fast_refs::FastLookup::Value(head) = snap.read_head()
        {
            let (branch, head_commit) = match head {
                crate::vcs::fast_refs::HeadTarget::Branch { name, oid } => (Some(name), oid),
                crate::vcs::fast_refs::HeadTarget::Detached => {
                    let oid = run_git_stdout(&root_real, &["rev-parse", "--verify", "HEAD^{commit}"])
                        .ok()
                        .filter(|sha| !sha.is_empty());
                    (None, oid)
                }
            };
            return Some(LinkedWorktree {
                admin_dir: git_dir_real,
                root: root_real,
                common_dir: common_dir_real,
                branch,
                head_commit,
            });
        }
    }

    let inside = run_git_stdout(root, &["rev-parse", "--is-inside-work-tree"]).ok()?;
    if inside != "true" {
        return None;
    }
    let toplevel = PathBuf::from(run_git_stdout(root, &["rev-parse", "--show-toplevel"]).ok()?);
    if !paths_equal(&root_real, &toplevel) {
        return None;
    }
    let git_dir = PathBuf::from(
        run_git_stdout(root, &["rev-parse", "--path-format=absolute", "--git-dir"]).ok()?,
    );
    let common_dir = PathBuf::from(
        run_git_stdout(
            root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .ok()?,
    );
    let git_dir_real = fs::canonicalize(&git_dir).ok()?;
    let common_dir_real = fs::canonicalize(&common_dir).ok()?;
    if git_dir_real == common_dir_real {
        return None;
    }
    if !paths_equal(git_dir_real.parent()?, &common_dir_real.join("worktrees")) {
        return None;
    }
    let backlink_text = fs::read_to_string(git_dir_real.join("gitdir")).ok()?;
    let raw_backlink = PathBuf::from(backlink_text.trim());
    let backlink = if raw_backlink.is_absolute() {
        raw_backlink
    } else {
        git_dir_real.join(raw_backlink)
    };
    if backlink.file_name().and_then(|name| name.to_str()) != Some(".git") {
        return None;
    }
    if !paths_equal(backlink.parent()?, &root_real) {
        return None;
    }
    let branch = run_git_output(root, &["symbolic-ref", "--quiet", "HEAD"])
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| local_branch_name(&output.stdout));
    let head_commit = run_git_stdout(root, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .filter(|sha| !sha.is_empty());
    Some(LinkedWorktree {
        admin_dir: git_dir_real,
        root: root_real,
        common_dir: common_dir_real,
        branch,
        head_commit,
    })
}

fn qualify_base_revision(repo: &Path, revision: &str) -> String {
    if revision == "-" {
        return "@{-1}".to_owned();
    }
    if !revision.starts_with("refs/") {
        let local_ref = format!("refs/heads/{revision}");
        if git_succeeds(repo, &["show-ref", "--verify", "--quiet", &local_ref]) {
            return local_ref;
        }
    }
    revision.to_owned()
}

pub(crate) fn resolve_base_commit(
    repo: &Path,
    base_ref: Option<&str>,
) -> Result<String, WorkspaceBackendError> {
    let trimmed = base_ref.map(str::trim).filter(|value| !value.is_empty());
    let requested = trimmed.unwrap_or("HEAD");
    if requested != "-" && requested.starts_with('-') {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "invalid base ref: {requested}"
        )));
    }
    if requested.starts_with("refs/") {
        // Resolve the exact ref, without revision operators or Git's DWIM fallbacks.
        if !git_succeeds(repo, &["check-ref-format", requested]) {
            return Err(WorkspaceBackendError::CommandFailed("invalid base ref".into()));
        }
        return run_git_stdout(repo, &["show-ref", "--verify", "--hash", requested])
            .map_err(|err| WorkspaceBackendError::CommandFailed(format!("failed to resolve base ref: {err}")));
    }
    let revision = qualify_base_revision(repo, requested);
    let spec = format!("{revision}^{{commit}}");
    run_git_stdout(repo, &["rev-parse", "--verify", &spec]).map_err(|error| {
        WorkspaceBackendError::CommandFailed(format!(
            "failed to resolve base ref '{requested}': {error}"
        ))
    })
}

pub(crate) fn requested_branch(
    repo: &Path,
    thread_id: &ThreadId,
    requested: Option<&str>,
) -> Result<String, WorkspaceBackendError> {
    let Some(name) = requested else {
        return Ok(branch_name_for_thread(thread_id));
    };
    // check-ref-format --branch expands checkout history. Only accept literal short names.
    if name.starts_with("refs/") || name.contains("@{") || name == "@" || name == "HEAD" {
        return Err(WorkspaceBackendError::CommandFailed("expected a new local branch name".into()));
    }
    crate::vcs::validate_branch_name(repo, name)?;
    Ok(name.to_owned())
}

fn cleanup_failed_worktree(repo: &Path, target: &Path, branch: &str, base: &str) -> Option<String> {
    // A failed post-checkout hook can leave valuable work behind.
    let exists = match fs::symlink_metadata(target) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Some(error.to_string()),
    };
    if exists {
        let Some(tree) = inspect_linked_worktree(target) else {
            return Some("preserved unverified worktree path".into());
        };
        if tree.branch.as_deref() != Some(branch)
            || git_common_dir(repo).ok().as_ref() != Some(&tree.common_dir)
            || tree.head_commit.as_deref() != Some(base)
        {
            return Some("preserved worktree with changed ownership or HEAD".into());
        }
        let status = run_git_stdout(
            target,
            &[
                "status",
                "--porcelain",
                "--ignored",
                "--untracked-files=normal",
            ],
        );
        if !matches!(status, Ok(ref text) if text.is_empty()) {
            return Some("preserved worktree with local changes or unknown status".into());
        }
        if let Err(error) = run_git_stdout(
            repo,
            &["worktree", "remove", "--", &target.to_string_lossy()],
        ) {
            return Some(format!("git worktree remove failed: {error}"));
        }
    }
    let branch_ref = format!("refs/heads/{branch}");
    let listed = run_git_stdout(repo, &["worktree", "list", "--porcelain"]);
    let checked_out = format!("branch {branch_ref}");
    if !matches!(listed, Ok(ref text) if !text.lines().any(|line| line == checked_out)) {
        return Some("preserved branch with active or unknown checkout".into());
    }
    // Delete only if the ref still points to the commit we created it at.
    run_git_stdout(repo, &["update-ref", "--no-deref", "-d", &branch_ref, base])
        .err()
        .map(|error| format!("preserved branch: {error}"))
}

/// Require the exact linked checkout both before and after network I/O.
pub fn fast_forward_review(
    worktrees_root: &Path,
    project_root: &Path,
    thread: &ThreadId,
    binding: &WorkspaceBinding,
    request: &cgear_contracts::ReviewFastForward,
    still_eligible: impl FnOnce() -> bool,
) -> anyhow::Result<()> {
    use anyhow::ensure;
    let root = Path::new(&binding.root_path);
    let expected = worktree_path_for_thread(&fs::canonicalize(worktrees_root)?, thread);
    let common = git_common_dir(project_root)?;
    let matches = || {
        root == expected
            && binding.mode == WorkspaceMode::Worktree
            && binding.backend == WorkspaceBackendKind::GitWorktree
            && binding.repositories.is_empty()
            && binding.branch.as_ref() == Some(&request.branch)
            && inspect_linked_worktree(root).is_some_and(|tree| {
                tree.common_dir == common && tree.branch.as_ref() == Some(&request.branch)
                    && tree.head_commit.as_ref() == Some(&request.local_sha)
            })
            && crate::forge::review_url(root, &request.branch).as_ref() == Some(&request.target.url)
    };
    ensure!(matches(), "Review checkout changed. Refresh before updating.");
    let pr = crate::forge::resolve_pull_request(root, &request.target.url)?;
    ensure!(pr.url == request.target.url && pr.head_sha.as_ref() == Some(&request.target.head_sha),
        "Pull request changed. Refresh before updating.");
    let sha = crate::pr_head::fetch_pr_head(root, &pr)?;
    ensure!(matches() && still_eligible(), "Thread or checkout changed during fetch. Refresh before updating.");
    ensure!(
        pr_checkout::refresh_from_commit(root, &request.branch, &sha, Some(&request.local_sha))?,
        "Cannot fast-forward. Check for local edits, divergence or an ongoing Git operation."
    );
    Ok(())
}

#[async_trait]
impl WorkspaceBackend for GitWorktreeBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::GitWorktree
    }

    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
        if binding.backend != WorkspaceBackendKind::GitWorktree {
            return Err(WorkspaceBackendError::Unavailable {
                backend: binding.backend,
                reason: format!("workspace backend {:?} is not handled by GitWorktreeBackend", binding.backend),
            });
        }
        if binding.mode == WorkspaceMode::Worktree && !Path::new(&binding.root_path).is_dir() {
            return Err(WorkspaceBackendError::MountUnavailable {
                path: binding.root_path.clone(),
                reason: "worktree directory does not exist".to_owned(),
                remediation: Some("restore the worktree directory or recreate the thread".to_owned()),
            });
        }
        Ok(())
    }

    fn validate_managed_workspace(
        &self,
        project_root: &Path,
        thread_id: &ThreadId,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        if binding.backend != WorkspaceBackendKind::GitWorktree {
            return Err(WorkspaceBackendError::Unavailable {
                backend: binding.backend,
                reason: format!("workspace backend {:?} is not handled by GitWorktreeBackend", binding.backend),
            });
        }
        validate_script_worktree(&self.worktrees_root, project_root, thread_id, binding)
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))
    }

    async fn fetch_pull_request_base(
        &self,
        repo_root: &str,
        selection: &cgear_contracts::WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        let root = PathBuf::from(repo_root);
        let selection = selection.clone();
        tokio::task::spawn_blocking(move || {
            let pr = crate::forge::resolve_pull_request(&root, &selection.url)?;
            anyhow::ensure!(
                pr.url == selection.url && pr.head_sha.as_deref() == Some(&selection.head_sha),
                "Pull request head changed. Refresh before creating a thread."
            );
            crate::pr_head::fetch_pr_head(&root, &pr)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))
    }

    fn finish_pull_request_checkout(
        &self,
        binding: &WorkspaceBinding,
        selection: &cgear_contracts::WorktreePullRequest,
    ) -> Result<(), WorkspaceBackendError> {
        let root = Path::new(&binding.root_path);
        let Some(branch) = binding.branch.as_deref() else {
            return Err(WorkspaceBackendError::CommandFailed("Missing review branch".into()));
        };
        // A post-checkout hook or an external checkout may have moved HEAD.
        if !inspect_linked_worktree(root).is_some_and(|tree| {
            tree.branch.as_deref() == Some(branch)
                && tree.head_commit.as_deref() == Some(selection.head_sha.as_str())
        }) {
            return Err(WorkspaceBackendError::CommandFailed(
                "Checkout changed while preparing the pull request. Local files were preserved.".into(),
            ));
        }
        let key = crate::forge::review_branch_key(branch);
        if let Err(err) = run_git_stdout(root, &["config", "--local", &key, &selection.url]) {
            // The branch is usable even if Git configuration is locked.
            tracing::warn!(%err, "could not record the PR for the review branch");
        }
        Ok(())
    }

    async fn checkout_existing_branch(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let repo = repo_root.to_owned();
        let thread = thread_id.clone();
        let branch = branch.to_owned();
        let sha = expected_sha.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.prepare_existing_branch(&repo, &thread, &branch, &sha)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))
    }

    async fn prepare_task_folder(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
        repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        GitWorktreeBackend::prepare_task_folder(self, repo_root, thread_id, base_ref, new_branch, repositories)
            .await
    }

    async fn prepare_worktree(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = repo_root.to_owned();
        let thread_id = thread_id.clone();
        let base_ref = base_ref.map(str::to_owned);
        let new_branch = new_branch.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            backend.prepare_worktree_blocking(
                &repo_root,
                &thread_id,
                base_ref.as_deref(),
                new_branch.as_deref(),
            )
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn remove_worktree(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        tokio::task::spawn_blocking(move || backend.remove_worktree_blocking(&binding))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    fn worktree_path_exists(&self, thread_id: &ThreadId) -> Option<bool> {
        if !self.worktrees_root.exists() {
            return Some(false);
        }
        let canonical = fs::canonicalize(&self.worktrees_root).ok()?;
        let target = worktree_path_for_thread(&canonical, thread_id);
        Some(fs::symlink_metadata(&target).is_ok())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || inspect_workspace_blocking(&path))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }
}

impl GitWorktreeBackend {
    fn prepare_worktree_blocking(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let repo = validate_repository(Path::new(repo_root))?;
        let branch = requested_branch(&repo, thread_id, new_branch)?;
        let base_commit = resolve_base_commit(&repo, base_ref)?;

        fs::create_dir_all(&self.worktrees_root).map_err(|error| {
            WorkspaceBackendError::Io(format!(
                "failed to create worktrees root {}: {error}",
                self.worktrees_root.display()
            ))
        })?;
        let canonical_worktrees = fs::canonicalize(&self.worktrees_root).map_err(|error| {
            WorkspaceBackendError::Io(format!(
                "failed to resolve worktrees root {}: {error}",
                self.worktrees_root.display()
            ))
        })?;
        let target = worktree_path_for_thread(&canonical_worktrees, thread_id);
        let target_string = target.to_string_lossy().into_owned();

        let branch_ref = format!("refs/heads/{branch}");
        let repo_common = git_common_dir(&repo)?;

        if fs::symlink_metadata(&target).is_ok() {
            if let Some(existing) = inspect_linked_worktree(&target)
                && existing.common_dir == repo_common
                && existing.branch.as_deref() == Some(branch.as_str())
                && existing.head_commit.is_some()
                && git_succeeds(&repo, &["show-ref", "--verify", "--quiet", &branch_ref])
            {
                return Ok(WorkspaceBinding {
                    mode: WorkspaceMode::Worktree,
                    backend: WorkspaceBackendKind::GitWorktree,
                    root_path: target_string,
                    branch: Some(branch),
                    base_commit: existing.head_commit,
                    repositories: Vec::new(),
                    layerfs: None,
                });
            }
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "worktree path already exists: {}",
                target.display()
            )));
        }

        if git_succeeds(&repo, &["show-ref", "--verify", "--quiet", &branch_ref]) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "branch {branch} already exists in {}",
                repo.display()
            )));
        }

        // Create the branch separately so a branch conflict or concurrent prepare never
        // claims or deletes a branch this call did not create.
        let branch_output = run_git_output(
            &repo,
            &["branch", "--no-track", "--", &branch, &base_commit],
        )
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
        crate::vcs::invalidate_vcs_cache(&repo);
        if !branch_output.status.success() {
            let detail = String::from_utf8_lossy(&branch_output.stderr)
                .trim()
                .to_owned();
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "git branch failed: {detail}"
            )));
        }

        let output =
            match run_git_output(&repo, &["worktree", "add", "--", &target_string, &branch]) {
                Ok(output) => output,
                Err(error) => {
                    let cleanup = cleanup_failed_worktree(&repo, &target, &branch, &base_commit);
                    crate::vcs::invalidate_vcs_cache(&repo);
                    let message = match cleanup {
                        Some(cleanup) => format!("{error}; cleanup failed: {cleanup}"),
                        None => error.to_string(),
                    };
                    return Err(WorkspaceBackendError::CommandFailed(message));
                }
            };
        crate::vcs::invalidate_vcs_cache(&repo);
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            let cleanup = cleanup_failed_worktree(&repo, &target, &branch, &base_commit);
            let message = match cleanup {
                Some(cleanup) => {
                    format!("git worktree add failed: {detail}; cleanup failed: {cleanup}")
                }
                None => format!("git worktree add failed: {detail}"),
            };
            return Err(WorkspaceBackendError::CommandFailed(message));
        }

        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: target_string,
            branch: Some(branch),
            base_commit: Some(base_commit),
            repositories: Vec::new(),
            layerfs: None,
        })
    }

    fn remove_worktree_blocking(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        if !binding.repositories.is_empty() {
            return Err(WorkspaceBackendError::CommandFailed(
                "refusing single-worktree removal of a multi-repository task folder".into(),
            ));
        }
        let path = Path::new(&binding.root_path);
        if fs::symlink_metadata(path).is_err() {
            return Ok(());
        }
        if binding.mode != WorkspaceMode::Worktree
            || binding.backend != WorkspaceBackendKind::GitWorktree
        {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "refusing to remove non-worktree binding at {}",
                binding.root_path
            )));
        }
        let worktree = inspect_linked_worktree(path).ok_or_else(|| {
            WorkspaceBackendError::CommandFailed(format!(
                "'{}' is not a linked git worktree",
                binding.root_path
            ))
        })?;
        let managed_root = fs::canonicalize(&self.worktrees_root)
            .map_err(|err| WorkspaceBackendError::Io(err.to_string()))?;
        if worktree.root.parent() != Some(managed_root.as_path()) {
            return Err(WorkspaceBackendError::CommandFailed(
                "worktree is outside managed root".into(),
            ));
        }
        let expected_branch = binding.branch.as_deref().ok_or_else(|| {
            WorkspaceBackendError::CommandFailed("missing worktree branch".into())
        })?;
        if worktree.branch.as_deref() != Some(expected_branch) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "worktree '{}' is on branch '{}' instead of '{expected_branch}'",
                binding.root_path,
                worktree.branch.as_deref().unwrap_or("(detached)")
            )));
        }
        let output = run_git_output(
            &worktree.root,
            &["worktree", "remove", "--force", "--", &binding.root_path],
        )
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
        crate::vcs::invalidate_vcs_cache(&worktree.root);
        if output.status.success() {
            return Ok(());
        }
        if fs::symlink_metadata(path).is_err() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        Err(WorkspaceBackendError::CommandFailed(format!(
            "git worktree remove failed: {detail}"
        )))
    }
}

fn inspect_workspace_blocking(path: &str) -> Result<WorkspaceBinding, WorkspaceBackendError> {
    let root = Path::new(path);
    if !root.exists() {
        return Err(WorkspaceBackendError::NotARepository(path.to_owned()));
    }
    let inside = run_git_output(root, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !inside.status.success() || String::from_utf8_lossy(&inside.stdout).trim() != "true" {
        return Err(WorkspaceBackendError::NotARepository(path.to_owned()));
    }

    let toplevel = run_git_stdout(root, &["rev-parse", "--show-toplevel"])
        .map(PathBuf::from)
        .unwrap_or_else(|_| fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()));

    let branch_output = run_git_output(root, &["symbolic-ref", "--quiet", "HEAD"])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    let branch = if branch_output.status.success() {
        local_branch_name(&branch_output.stdout)
    } else {
        None
    };

    let head_commit = run_git_stdout(root, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .filter(|value| !value.is_empty());

    let mode = if is_linked_worktree(root, &toplevel) {
        WorkspaceMode::Worktree
    } else {
        WorkspaceMode::Shared
    };

    Ok(WorkspaceBinding {
        mode,
        backend: WorkspaceBackendKind::GitWorktree,
        root_path: toplevel.to_string_lossy().into_owned(),
        branch,
        base_commit: head_commit,
        repositories: Vec::new(),
        layerfs: None,
    })
}

fn is_linked_worktree(root: &Path, toplevel: &Path) -> bool {
    if fs::symlink_metadata(toplevel.join(".git"))
        .map(|meta| meta.file_type().is_file())
        .unwrap_or(false)
    {
        return true;
    }
    let git_dir = run_git_stdout(root, &["rev-parse", "--path-format=absolute", "--git-dir"])
        .ok()
        .map(PathBuf::from);
    let common_dir = run_git_stdout(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .ok()
    .map(PathBuf::from);
    match (git_dir, common_dir) {
        (Some(git_dir), Some(common_dir)) => {
            let git_real = fs::canonicalize(&git_dir).unwrap_or(git_dir);
            let common_real = fs::canonicalize(&common_dir).unwrap_or(common_dir);
            git_real != common_real
        }
        _ => false,
    }
}

/// Validate a server-managed lifecycle command's working directory before launch.
pub fn validate_script_worktree(
    worktrees: &Path,
    project: &Path,
    owner: &ThreadId,
    binding: &WorkspaceBinding,
) -> anyhow::Result<()> {
    use anyhow::ensure;
    let root = Path::new(&binding.root_path);
    let expected = worktree_path_for_thread(&fs::canonicalize(worktrees)?, owner);
    ensure!(
        binding.mode == WorkspaceMode::Worktree
            && binding.backend == WorkspaceBackendKind::GitWorktree
            && root == expected && fs::canonicalize(root)? == expected
            && root != fs::canonicalize(project)?,
        "not the thread's managed worktree"
    );
    let check = |source: &Path, checkout: &Path| -> anyhow::Result<()> {
        let common = git_common_dir(source)?;
        ensure!(
            inspect_linked_worktree(checkout).is_some_and(|tree| tree.common_dir == common),
            "worktree registration changed"
        );
        Ok(())
    };
    if binding.repositories.is_empty() || binding.base_commit.is_some() {
        check(project, root)?;
    }
    for relative in &binding.repositories {
        let child = root.join(relative);
        let source = project.join(relative);
        ensure!(
            child.starts_with(root) && fs::canonicalize(&child)? == child
                && fs::canonicalize(&source)?.starts_with(fs::canonicalize(project)?),
            "task checkout escaped its root"
        );
        check(&source, &child)?;
    }
    Ok(())
}
