//! Multi-repository task folder preparation for the Git worktree backend.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use cgear_contracts::{
    ThreadId, WorkspaceBackendError, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};

use crate::folders::scan_project_folders;
use crate::vcs::{git_succeeds, run_git_output, run_git_stdout};

use super::{
    GitWorktreeBackend, requested_branch, cleanup_failed_worktree, git_common_dir,
    resolve_base_commit, validate_repository, worktree_path_for_thread,
};

#[derive(Debug, Clone)]
struct SelectedRepository {
    relative: PathBuf,
    canonical: PathBuf,
    base_commit: String,
}

#[derive(Debug, Clone)]
struct TaskFolderPlan {
    project_root: PathBuf,
    project_is_git: bool,
    project_base_commit: Option<String>,
    repositories: Vec<SelectedRepository>,
}

#[derive(Debug, Clone)]
struct StartedWorktree {
    repo: PathBuf,
    target: PathBuf,
    branch: String,
    base_commit: String,
}

impl GitWorktreeBackend {
    /// Prepare a multi-repository workspace under the managed worktrees directory.
    ///
    /// Every selected path is revalidated against [`scan_project_folders`]; the layout mirrors
    /// the selected folders' relative hierarchy inside `root_path`.
    pub async fn prepare_task_folder(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
        repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = repo_root.to_owned();
        let thread_id = thread_id.clone();
        let base_ref = base_ref.map(str::to_owned);
        let new_branch = new_branch.map(str::to_owned);
        let repositories = repositories.to_vec();
        tokio::task::spawn_blocking(move || {
            let plan = plan_task_folder(&repo_root, base_ref.as_deref(), &repositories)?;
            let branch = requested_branch(&plan.project_root, &thread_id, new_branch.as_deref())?;
            backend.create_task_folder(plan, &thread_id, branch)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    fn create_task_folder(
        &self,
        plan: TaskFolderPlan,
        thread_id: &ThreadId,
        branch: String,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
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
        ensure_target_absent(&target, "task folder path")?;

        let branch_ref = format!("refs/heads/{branch}");
        if plan.project_is_git {
            ensure_branch_absent(&plan.project_root, &branch, &branch_ref)?;
        }
        for repository in &plan.repositories {
            ensure_branch_absent(&repository.canonical, &branch, &branch_ref)?;
        }

        let mut started = Vec::new();
        let mut created_dirs = Vec::new();
        let creation = create_task_layout(&plan, &target, &branch, &mut started, &mut created_dirs);
        if let Err(error) = creation {
            let cleanup = rollback_task_folder(&started, &mut created_dirs);
            return Err(attach_cleanup(error, cleanup));
        }

        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: target.to_string_lossy().into_owned(),
            branch: Some(branch),
            base_commit: plan.project_base_commit,
            repositories: plan
                .repositories
                .iter()
                .map(|repo| repo.relative.to_string_lossy().into_owned())
                .collect(),
            layerfs: None,
        })
    }
}

fn plan_task_folder(
    repo_root: &str,
    base_ref: Option<&str>,
    repositories: &[String],
) -> Result<TaskFolderPlan, WorkspaceBackendError> {
    if repositories.is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(
            "prepare_task_folder requires at least one repository path".into(),
        ));
    }

    let scan = scan_project_folders(repo_root)
        .map_err(|error| WorkspaceBackendError::NotARepository(format!("{repo_root}: {error}")))?;
    let project_root = PathBuf::from(&scan.workspace_root);
    if !project_root.is_dir() {
        return Err(WorkspaceBackendError::NotARepository(
            project_root.display().to_string(),
        ));
    }

    let project_is_git = scan.is_git_repository;
    let project_base_commit = if project_is_git {
        let canonical = validate_repository_root(&project_root)?;
        Some(resolve_base_commit(&canonical, base_ref)?)
    } else {
        if base_ref.is_some() {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "base_ref is not supported for non-Git project root {}",
                project_root.display()
            )));
        }
        None
    };

    let mut scanned_folders = HashMap::new();
    for folder in &scan.folders {
        let path = PathBuf::from(&folder.path);
        let canonical = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if canonical.starts_with(&project_root) && canonical != project_root {
            scanned_folders.insert(canonical, folder);
        }
    }

    let mut normalized_repositories: Vec<(String, PathBuf)> = Vec::new();
    for raw in repositories {
        let normalized = normalize_requested_path(raw)?;
        for (existing_raw, existing_relative) in &normalized_repositories {
            if existing_relative == &normalized {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "duplicate repository path '{raw}' resolves to {} (already selected as '{}')",
                    normalized.display(),
                    existing_raw
                )));
            }
            if existing_relative.starts_with(&normalized)
                || normalized.starts_with(existing_relative)
            {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "overlapping repository paths '{}' and '{}'",
                    existing_relative.display(),
                    normalized.display()
                )));
            }
        }
        normalized_repositories.push((raw.clone(), normalized));
    }

    let mut requested_repositories = Vec::new();
    for (raw, normalized) in normalized_repositories {
        let candidate = project_root.join(&normalized);
        let canonical = match fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(error) => {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "repository path '{raw}' is not tracked by the workspace scan of {}: {error}",
                    project_root.display()
                )));
            }
        };
        if !canonical.starts_with(&project_root) || canonical == project_root {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "repository path '{raw}' escapes the workspace root {}",
                project_root.display()
            )));
        }
        let Some(scanned) = scanned_folders.get(&canonical) else {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "repository path '{raw}' is not tracked by the workspace scan of {}",
                project_root.display()
            )));
        };
        if !scanned.is_git_repository {
            return Err(WorkspaceBackendError::NotARepository(format!(
                "{} (selected repository '{raw}')",
                scanned.path
            )));
        }
        let relative = canonical
            .strip_prefix(&project_root)
            .map_err(|_| {
                WorkspaceBackendError::CommandFailed(format!(
                    "repository path '{raw}' escapes the workspace root {}",
                    project_root.display()
                ))
            })?
            .to_path_buf();
        for existing in &requested_repositories {
            let (existing_raw, existing_relative, existing_canonical): &(String, PathBuf, PathBuf) =
                existing;
            if existing_canonical == &canonical || existing_relative == &relative {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "duplicate repository path '{raw}' resolves to {} (already selected as '{}')",
                    relative.display(),
                    existing_raw
                )));
            }
            if existing_relative.starts_with(&relative) || relative.starts_with(existing_relative) {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "overlapping repository paths '{}' and '{}'",
                    existing_relative.display(),
                    relative.display()
                )));
            }
        }
        requested_repositories.push((raw, relative, canonical));
    }

    let mut repositories_out = Vec::new();
    let mut common_dirs: HashMap<PathBuf, PathBuf> = HashMap::new();
    for (_requested, relative, candidate) in requested_repositories {
        let canonical = validate_repository_root(&candidate)?;
        let base_commit = run_git_stdout(&canonical, &["rev-parse", "--verify", "HEAD^{commit}"])
            .map_err(|error| {
            WorkspaceBackendError::CommandFailed(format!(
                "repository {} has no commits to branch from: {error}",
                canonical.display()
            ))
        })?;
        let common_dir = git_common_dir(&canonical)?;
        if let Some(previous) = common_dirs.get(&common_dir) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "duplicate repository: '{}' and '{}' refer to the same Git repository",
                previous.display(),
                relative.display()
            )));
        }
        common_dirs.insert(common_dir, relative.clone());
        repositories_out.push(SelectedRepository {
            relative,
            canonical,
            base_commit,
        });
    }

    Ok(TaskFolderPlan {
        project_root,
        project_is_git,
        project_base_commit,
        repositories: repositories_out,
    })
}

fn normalize_requested_path(raw: &str) -> Result<PathBuf, WorkspaceBackendError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "repository path '{raw}' is invalid: path escapes the workspace root"
        )));
    }
    let path = Path::new(raw);
    if path.is_absolute() || raw.starts_with('/') || raw.starts_with('\\') {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "repository path '{raw}' escapes the workspace root"
        )));
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "repository path '{raw}' escapes the workspace root"
                )));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "repository path '{raw}' must name a folder inside the workspace root"
        )));
    }
    Ok(normalized)
}

fn validate_repository_root(path: &Path) -> Result<PathBuf, WorkspaceBackendError> {
    let canonical = validate_repository(path)?;
    let toplevel_raw = run_git_stdout(&canonical, &["rev-parse", "--show-toplevel"])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    let toplevel = fs::canonicalize(PathBuf::from(toplevel_raw))
        .map_err(|error| WorkspaceBackendError::Io(error.to_string()))?;
    if toplevel != canonical {
        return Err(WorkspaceBackendError::NotARepository(format!(
            "{} (not a Git repository root)",
            path.display()
        )));
    }
    Ok(canonical)
}

fn ensure_target_absent(target: &Path, label: &str) -> Result<(), WorkspaceBackendError> {
    match fs::symlink_metadata(target) {
        Ok(_) => Err(WorkspaceBackendError::CommandFailed(format!(
            "{label} already exists: {}",
            target.display()
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(WorkspaceBackendError::Io(format!(
            "failed to inspect {label} {}: {error}",
            target.display()
        ))),
    }
}

fn ensure_branch_absent(
    repo: &Path,
    branch: &str,
    branch_ref: &str,
) -> Result<(), WorkspaceBackendError> {
    if git_succeeds(repo, &["show-ref", "--verify", "--quiet", branch_ref]) {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "branch {branch} already exists in {}",
            repo.display()
        )));
    }
    Ok(())
}

fn create_task_layout(
    plan: &TaskFolderPlan,
    target: &Path,
    branch: &str,
    started: &mut Vec<StartedWorktree>,
    created_dirs: &mut Vec<PathBuf>,
) -> Result<(), WorkspaceBackendError> {
    if plan.project_is_git {
        let base_commit = plan.project_base_commit.clone().ok_or_else(|| {
            WorkspaceBackendError::CommandFailed("missing project base commit".into())
        })?;
        ensure_target_absent(target, "task folder path")?;
        create_branch_and_worktree(&plan.project_root, target, branch, &base_commit, started)?;
    } else {
        match fs::create_dir(target) {
            Ok(()) => created_dirs.push(target.to_path_buf()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "task folder path already exists: {}",
                    target.display()
                )));
            }
            Err(error) => {
                return Err(WorkspaceBackendError::Io(format!(
                    "failed to create task folder {}: {error}",
                    target.display()
                )));
            }
        }
    }

    for repository in &plan.repositories {
        let worktree_target = target.join(&repository.relative);
        ensure_parent_dirs(target, &worktree_target, created_dirs)?;
        ensure_target_absent(&worktree_target, "worktree target path")?;
        create_branch_and_worktree(
            &repository.canonical,
            &worktree_target,
            branch,
            &repository.base_commit,
            started,
        )?;
    }
    Ok(())
}

fn create_branch_and_worktree(
    repo: &Path,
    target: &Path,
    branch: &str,
    base_commit: &str,
    started: &mut Vec<StartedWorktree>,
) -> Result<(), WorkspaceBackendError> {
    let branch_output = run_git_output(repo, &["branch", "--no-track", "--", branch, base_commit])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !branch_output.status.success() {
        let detail = String::from_utf8_lossy(&branch_output.stderr)
            .trim()
            .to_owned();
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "git branch failed: {detail}"
        )));
    }
    started.push(StartedWorktree {
        repo: repo.to_path_buf(),
        target: target.to_path_buf(),
        branch: branch.to_owned(),
        base_commit: base_commit.to_owned(),
    });

    let target_string = target.to_string_lossy().into_owned();
    let output = run_git_output(repo, &["worktree", "add", "--", &target_string, branch])
        .map_err(|error| WorkspaceBackendError::CommandFailed(error.to_string()))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "git worktree add failed: {detail}"
        )));
    }
    Ok(())
}

fn ensure_parent_dirs(
    task_root: &Path,
    target: &Path,
    created_dirs: &mut Vec<PathBuf>,
) -> Result<(), WorkspaceBackendError> {
    let parent = target.parent().ok_or_else(|| {
        WorkspaceBackendError::CommandFailed(format!(
            "worktree target {} has no parent directory",
            target.display()
        ))
    })?;
    let relative_parent = parent.strip_prefix(task_root).map_err(|_| {
        WorkspaceBackendError::CommandFailed(format!(
            "worktree target {} escapes task folder {}",
            target.display(),
            task_root.display()
        ))
    })?;
    let mut current = task_root.to_path_buf();
    for component in relative_parent.components() {
        let Component::Normal(part) = component else {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "worktree target {} has an invalid relative path",
                target.display()
            )));
        };
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(WorkspaceBackendError::CommandFailed(format!(
                        "cannot create worktree at {}: {} is not a directory",
                        target.display(),
                        current.display()
                    )));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match fs::create_dir(&current) {
                    Ok(()) => created_dirs.push(current.clone()),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        let metadata = fs::symlink_metadata(&current).map_err(|error| {
                            WorkspaceBackendError::Io(format!(
                                "failed to inspect directory {}: {error}",
                                current.display()
                            ))
                        })?;
                        if metadata.file_type().is_symlink() || !metadata.is_dir() {
                            return Err(WorkspaceBackendError::CommandFailed(format!(
                                "cannot create worktree at {}: {} is not a directory",
                                target.display(),
                                current.display()
                            )));
                        }
                    }
                    Err(error) => {
                        return Err(WorkspaceBackendError::Io(format!(
                            "failed to create directory {}: {error}",
                            current.display()
                        )));
                    }
                }
            }
            Err(error) => {
                return Err(WorkspaceBackendError::Io(format!(
                    "failed to inspect directory {}: {error}",
                    current.display()
                )));
            }
        }
    }
    Ok(())
}

fn rollback_task_folder(
    started: &[StartedWorktree],
    created_dirs: &mut Vec<PathBuf>,
) -> Vec<String> {
    let mut hints = Vec::new();
    // A parent status check cannot decide the fate of a retained child checkout.
    // Creation is parent-first. Roll back siblings independently before their parent.
    let mut retained: Vec<&Path> = Vec::new();
    for worktree in started.iter().rev() {
        if let Some(child) = retained.iter().find(|path| path.starts_with(&worktree.target)) {
            hints.push(format!(
                "preserved {} (branch {}): holds a retained checkout at {}",
                worktree.target.display(),
                worktree.branch,
                child.display()
            ));
            continue;
        }
        if let Some(hint) = cleanup_failed_worktree(
            &worktree.repo,
            &worktree.target,
            &worktree.branch,
            &worktree.base_commit,
        ) {
            if !matches!(
                fs::symlink_metadata(&worktree.target),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            ) {
                retained.push(&worktree.target);
            }
            hints.push(format!(
                "{} (repository {}, branch {}): {}",
                worktree.target.display(),
                worktree.repo.display(),
                worktree.branch,
                hint
            ));
        }
    }
    for dir in created_dirs.iter().rev() {
        if retained.iter().any(|path| path.starts_with(dir)) {
            continue;
        }
        match fs::remove_dir(dir) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error)
                if matches!(
                    error.raw_os_error(),
                    Some(libc::ENOTEMPTY) | Some(libc::EEXIST)
                ) =>
            {
                hints.push(format!(
                    "preserved non-empty directory {} ({error})",
                    dir.display()
                ));
            }
            Err(error) => {
                hints.push(format!(
                    "failed to remove directory {}: {error}",
                    dir.display()
                ));
            }
        }
    }
    hints
}

fn attach_cleanup(error: WorkspaceBackendError, cleanup: Vec<String>) -> WorkspaceBackendError {
    if cleanup.is_empty() {
        return error;
    }
    let suffix = format!("; cleanup failed: {}", cleanup.join("; "));
    match error {
        WorkspaceBackendError::CommandFailed(message) => {
            WorkspaceBackendError::CommandFailed(format!("{message}{suffix}"))
        }
        WorkspaceBackendError::Io(message) => {
            WorkspaceBackendError::Io(format!("{message}{suffix}"))
        }
        other => WorkspaceBackendError::CommandFailed(format!("{other}{suffix}")),
    }
}
