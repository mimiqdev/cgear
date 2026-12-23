use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use cgear_contracts::{
    ThreadId, WorkspaceBackend, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};
use cgear_workspace::{GitWorktreeBackend, branch_name_for_thread, worktree_path_for_thread};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("cgear-wt-a63-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn join(&self, relative: &str) -> PathBuf {
        self.path.join(relative)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn git_output(cwd: &Path, args: &[&str]) -> Output {
    Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {:?}: {error}", args))
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = git_output(cwd, args);
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-q"]);
    git(dir, &["config", "user.name", "Test User"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
    git(dir, &["config", "maintenance.auto", "false"]);
}

fn write_and_commit(dir: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (relative, content) in files {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write file");
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
    git(dir, &["rev-parse", "HEAD"])
}

fn branch_exists(repo: &Path, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{branch}");
    git_output(repo, &["show-ref", "--verify", "--quiet", &ref_name])
        .status
        .success()
}

fn current_branch(repo: &Path) -> String {
    git(repo, &["symbolic-ref", "--short", "HEAD"])
}

#[tokio::test]
async fn prepare_worktree_resolves_base_refs_and_preserves_dirty_checkout() {
    let temp = TestDir::new("base-refs");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base_commit = write_and_commit(&repo, &[("base.txt", "base\n")], "base");

    git(&repo, &["checkout", "-q", "-b", "release"]);
    let release_commit = write_and_commit(&repo, &[("release.txt", "release\n")], "release");
    git(&repo, &["checkout", "-q", &main_branch]);
    // A branch and tag share a name; branch qualification must choose the branch.
    git(&repo, &["tag", "release", &base_commit]);
    git(
        &repo,
        &["tag", "-a", "-m", "annotated tag", "v1", &base_commit],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/topic", &release_commit],
    );

    git(&repo, &["checkout", "-q", "-b", "topic-prev"]);
    let previous_commit = write_and_commit(&repo, &[("previous.txt", "previous\n")], "previous");
    git(&repo, &["checkout", "-q", &main_branch]);

    fs::write(repo.join("base.txt"), "dirty main checkout\n").unwrap();
    fs::write(repo.join("untracked-main.txt"), "untracked main\n").unwrap();

    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    let release_thread = ThreadId::new("thread_release1");
    let release_binding = backend
        .prepare_worktree(&repo_arg, &release_thread, Some("release"), None)
        .await
        .expect("resolve branch sharing its name with a tag");
    assert_eq!(
        release_binding.base_commit.as_deref(),
        Some(release_commit.as_str())
    );
    let release_wt = PathBuf::from(&release_binding.root_path);
    assert_eq!(git(&release_wt, &["rev-parse", "HEAD"]), release_commit);
    assert_eq!(
        git(&release_wt, &["branch", "--show-current"]),
        branch_name_for_thread(&release_thread)
    );
    assert_eq!(
        fs::read_to_string(release_wt.join("release.txt")).unwrap(),
        "release\n"
    );
    assert_eq!(
        fs::read_to_string(release_wt.join("base.txt")).unwrap(),
        "base\n"
    );
    assert!(!release_wt.join("untracked-main.txt").exists());

    let previous_thread = ThreadId::new("thread_previous");
    let previous_binding = backend
        .prepare_worktree(&repo_arg, &previous_thread, Some("-"), None)
        .await
        .expect("resolve previous checkout base");
    assert_eq!(
        previous_binding.base_commit.as_deref(),
        Some(previous_commit.as_str())
    );
    assert_eq!(
        fs::read_to_string(PathBuf::from(&previous_binding.root_path).join("previous.txt"))
            .unwrap(),
        "previous\n"
    );

    let remote_thread = ThreadId::new("thread_remote001");
    let remote_binding = backend
        .prepare_worktree(&repo_arg, &remote_thread, Some("  origin/topic  "), None)
        .await
        .expect("resolve trimmed remote tracking base");
    assert_eq!(
        remote_binding.base_commit.as_deref(),
        Some(release_commit.as_str())
    );

    let tag_thread = ThreadId::new("thread_tag0001");
    let tag_binding = backend
        .prepare_worktree(&repo_arg, &tag_thread, Some("v1"), None)
        .await
        .expect("resolve annotated tag base");
    assert_eq!(
        tag_binding.base_commit.as_deref(),
        Some(base_commit.as_str())
    );

    let default_thread = ThreadId::new("thread_default1");
    let default_binding = backend
        .prepare_worktree(&repo_arg, &default_thread, Some("   "), None)
        .await
        .expect("whitespace base ref defaults to HEAD");
    assert_eq!(
        default_binding.base_commit.as_deref(),
        Some(base_commit.as_str())
    );

    // The main checkout and its dirty/untracked files are untouched.
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base_commit);
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "dirty main checkout\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("untracked-main.txt")).unwrap(),
        "untracked main\n"
    );
    let status = git(&repo, &["status", "--porcelain"]);
    assert!(status.contains("M base.txt"), "status: {status}");
    assert!(status.contains("?? untracked-main.txt"), "status: {status}");
}

#[tokio::test]
async fn prepare_worktree_rejects_invalid_base_refs_and_untracked_subfolders() {
    let temp = TestDir::new("invalid");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(
        &repo,
        &[
            ("tracked.txt", "tracked\n"),
            ("packages/app/app.txt", "app\n"),
        ],
        "base",
    );
    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    for (index, bad) in ["--detach", "-M", "does-not-exist"].into_iter().enumerate() {
        let thread_id = ThreadId::new(format!("thread_badref{index}"));
        let error = backend
            .prepare_worktree(&repo_arg, &thread_id, Some(bad), None)
            .await
            .expect_err("invalid base ref must fail");
        let text = error.to_string();
        if bad.starts_with('-') {
            assert!(text.contains("invalid base ref"), "{text}");
        } else {
            assert!(text.contains("failed to resolve base ref"), "{text}");
        }
        assert!(
            fs::symlink_metadata(worktree_path_for_thread(&canonical_root, &thread_id)).is_err()
        );
        assert!(!branch_exists(&repo, &branch_name_for_thread(&thread_id)));
    }
    assert_eq!(
        git(&repo, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|line| line.starts_with("worktree "))
            .count(),
        1
    );

    let untracked = repo.join("untracked-dir");
    fs::create_dir_all(&untracked).unwrap();
    fs::write(untracked.join("file.txt"), "local\n").unwrap();
    let untracked_thread = ThreadId::new("thread_untrack1");
    let error = backend
        .prepare_worktree(&untracked.to_string_lossy(), &untracked_thread, None, None)
        .await
        .expect_err("untracked repository subfolder must fail");
    assert!(error.to_string().contains("not tracked"), "{error}");
    assert!(
        fs::symlink_metadata(worktree_path_for_thread(&canonical_root, &untracked_thread)).is_err()
    );
    assert!(!branch_exists(
        &repo,
        &branch_name_for_thread(&untracked_thread)
    ));
    assert_eq!(
        fs::read_to_string(untracked.join("file.txt")).unwrap(),
        "local\n"
    );

    let tracked = repo.join("packages/app");
    let tracked_thread = ThreadId::new("thread_tracked1");
    let binding = backend
        .prepare_worktree(&tracked.to_string_lossy(), &tracked_thread, Some("HEAD"), None)
        .await
        .expect("tracked subfolder prepares its repository worktree");
    assert_eq!(binding.base_commit.as_deref(), Some(base.as_str()));
    assert!(
        PathBuf::from(&binding.root_path)
            .join("packages/app/app.txt")
            .exists()
    );
}

#[tokio::test]
async fn prepare_worktree_preserves_existing_branches_worktrees_and_directories() {
    let temp = TestDir::new("ownership");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    let other_thread = ThreadId::new("thread_other001");
    let other_binding = backend
        .prepare_worktree(&repo_arg, &other_thread, None, None)
        .await
        .expect("prepare seed worktree");
    let canonical_root = fs::canonicalize(backend.worktrees_root()).unwrap();
    let other_wt = PathBuf::from(&other_binding.root_path);
    fs::write(other_wt.join("other-dirty.txt"), "other work\n").unwrap();

    // An existing branch without a worktree must not be adopted or overwritten.
    let branch_thread = ThreadId::new("thread_branch01");
    let branch = branch_name_for_thread(&branch_thread);
    git(&repo, &["branch", &branch, &base]);
    let error = backend
        .prepare_worktree(&repo_arg, &branch_thread, None, None)
        .await
        .expect_err("existing branch conflict must fail");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        git(&repo, &["rev-parse", &format!("refs/heads/{branch}")]),
        base
    );
    assert!(
        fs::symlink_metadata(worktree_path_for_thread(&canonical_root, &branch_thread)).is_err()
    );

    // A branch checked out in another worktree must stay there with its local files.
    let checked_thread = ThreadId::new("thread_checked2");
    let checked_branch = branch_name_for_thread(&checked_thread);
    let checked_path = temp.join("manual-checkout");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            &checked_branch,
            checked_path.to_str().unwrap(),
            &base,
        ],
    );
    fs::write(checked_path.join("dirty.txt"), "keep me\n").unwrap();
    let error = backend
        .prepare_worktree(&repo_arg, &checked_thread, None, None)
        .await
        .expect_err("branch checked out elsewhere must fail");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(checked_path.join("dirty.txt")).unwrap(),
        "keep me\n"
    );
    assert!(
        git(&repo, &["worktree", "list", "--porcelain"]).contains(checked_path.to_str().unwrap())
    );
    assert!(
        fs::symlink_metadata(worktree_path_for_thread(&canonical_root, &checked_thread)).is_err()
    );

    // An unrelated directory at the target path belongs to the user and must be preserved.
    let dir_thread = ThreadId::new("thread_dir00003");
    let dir_target = worktree_path_for_thread(&canonical_root, &dir_thread);
    fs::create_dir_all(&dir_target).unwrap();
    fs::write(dir_target.join("keep.txt"), "user data\n").unwrap();
    let error = backend
        .prepare_worktree(&repo_arg, &dir_thread, None, None)
        .await
        .expect_err("existing directory must fail");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(dir_target.join("keep.txt")).unwrap(),
        "user data\n"
    );
    assert!(!branch_exists(&repo, &branch_name_for_thread(&dir_thread)));

    // A broken symlink at the target path still counts as an existing entry.
    let link_thread = ThreadId::new("thread_link0004");
    let link_target = worktree_path_for_thread(&canonical_root, &link_thread);
    let missing = temp.join("missing-target");
    std::os::unix::fs::symlink(&missing, &link_target).unwrap();
    let error = backend
        .prepare_worktree(&repo_arg, &link_thread, None, None)
        .await
        .expect_err("broken symlink target must fail");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(fs::read_link(&link_target).unwrap(), missing);
    assert!(!branch_exists(&repo, &branch_name_for_thread(&link_thread)));

    // A worktree already at the target path on another branch belongs to another owner.
    let occupied_thread = ThreadId::new("thread_occupy05");
    let occupied_target = worktree_path_for_thread(&canonical_root, &occupied_thread);
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "unrelated-branch",
            occupied_target.to_str().unwrap(),
            &base,
        ],
    );
    fs::write(occupied_target.join("occupied.txt"), "occupied work\n").unwrap();
    let error = backend
        .prepare_worktree(&repo_arg, &occupied_thread, None, None)
        .await
        .expect_err("worktree on another branch must fail");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(occupied_target.join("occupied.txt")).unwrap(),
        "occupied work\n"
    );
    assert_eq!(
        git(&repo, &["rev-parse", "refs/heads/unrelated-branch"]),
        base
    );

    assert_eq!(
        fs::read_to_string(other_wt.join("other-dirty.txt")).unwrap(),
        "other work\n"
    );
    assert_eq!(
        git(
            &repo,
            &[
                "rev-parse",
                &format!("refs/heads/{}", branch_name_for_thread(&other_thread))
            ]
        ),
        base
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
}

#[tokio::test]
async fn prepare_worktree_reuses_thread_worktree_without_overwriting_local_work() {
    let temp = TestDir::new("reuse");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("README.md", "base\n")], "base");
    git(&repo, &["branch", "alternate", &base]);
    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    let sibling_thread = ThreadId::new("thread_sibling01");
    let sibling_binding = backend
        .prepare_worktree(&repo_arg, &sibling_thread, None, None)
        .await
        .expect("prepare sibling");
    let sibling_wt = PathBuf::from(&sibling_binding.root_path);
    fs::write(sibling_wt.join("sibling.txt"), "sibling work\n").unwrap();

    let thread_id = ThreadId::new("thread_reuse001");
    let first = backend
        .prepare_worktree(&repo_arg, &thread_id, None, None)
        .await
        .expect("first prepare");
    let worktree = PathBuf::from(&first.root_path);

    fs::write(worktree.join("README.md"), "local commit\n").unwrap();
    git(&worktree, &["add", "README.md"]);
    git(&worktree, &["commit", "-qm", "local commit"]);
    let local_head = git(&worktree, &["rev-parse", "HEAD"]);
    fs::write(worktree.join("README.md"), "dirty edit\n").unwrap();
    fs::write(worktree.join("local-untracked.txt"), "untracked local\n").unwrap();
    let status_before = git(&worktree, &["status", "--porcelain"]);

    git(&repo, &["tag", first.branch.as_deref().unwrap(), &base]);
    assert_eq!(
        backend
            .inspect_workspace(&first.root_path)
            .await
            .unwrap()
            .branch,
        first.branch
    );
    let second = backend
        .prepare_worktree(&repo_arg, &thread_id, Some("alternate"), None)
        .await
        .expect("repeat prepare reuses existing worktree");
    assert_eq!(second.root_path, first.root_path);
    assert_eq!(second.branch, first.branch);
    assert_eq!(second.mode, WorkspaceMode::Worktree);
    assert_eq!(second.base_commit.as_deref(), Some(local_head.as_str()));
    assert_eq!(
        fs::read_to_string(worktree.join("README.md")).unwrap(),
        "dirty edit\n"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("local-untracked.txt")).unwrap(),
        "untracked local\n"
    );
    assert_eq!(git(&worktree, &["rev-parse", "HEAD"]), local_head);
    assert_eq!(
        git(&worktree, &["log", "-1", "--pretty=%s"]),
        "local commit"
    );
    assert_eq!(git(&worktree, &["status", "--porcelain"]), status_before);
    assert_eq!(
        fs::read_to_string(sibling_wt.join("sibling.txt")).unwrap(),
        "sibling work\n"
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    assert_eq!(
        git(
            &repo,
            &[
                "rev-parse",
                &format!("refs/heads/{}", branch_name_for_thread(&thread_id))
            ]
        ),
        local_head
    );
}

#[tokio::test]
async fn failed_prepare_cleans_up_worktree_and_branch_and_retry_is_consistent() {
    let temp = TestDir::new("failure-cleanup");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    let sibling_thread = ThreadId::new("thread_sibling01");
    let sibling_binding = backend
        .prepare_worktree(&repo_arg, &sibling_thread, None, None)
        .await
        .expect("prepare sibling");
    let canonical_root = fs::canonicalize(backend.worktrees_root()).unwrap();
    let sibling_wt = PathBuf::from(&sibling_binding.root_path);
    fs::write(sibling_wt.join("sibling-dirty.txt"), "keep sibling\n").unwrap();

    let hooks = temp.join("hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    git(
        &repo,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );

    let thread_id = ThreadId::new("thread_fail00001");
    let target = worktree_path_for_thread(&canonical_root, &thread_id);
    let branch = branch_name_for_thread(&thread_id);
    let error = backend
        .prepare_worktree(&repo_arg, &thread_id, None, None)
        .await
        .expect_err("failing checkout hook must fail prepare");
    let text = error.to_string();
    assert!(text.contains("git worktree add failed"), "{text}");
    assert!(!text.contains("cleanup failed"), "{text}");
    assert!(fs::symlink_metadata(&target).is_err());
    assert!(!branch_exists(&repo, &branch));
    assert!(!git(&repo, &["worktree", "list", "--porcelain"]).contains(target.to_str().unwrap()));
    assert_eq!(
        fs::read_to_string(sibling_wt.join("sibling-dirty.txt")).unwrap(),
        "keep sibling\n"
    );
    assert!(branch_exists(
        &repo,
        &branch_name_for_thread(&sibling_thread)
    ));
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");

    fs::remove_file(&hook).unwrap();
    let retried = backend
        .prepare_worktree(&repo_arg, &thread_id, None, None)
        .await
        .expect("retry after cleanup succeeds");
    assert_eq!(retried.root_path, target.to_string_lossy());
    assert_eq!(retried.branch, Some(branch.clone()));
    assert_eq!(retried.base_commit.as_deref(), Some(base.as_str()));
    assert_eq!(git(&target, &["branch", "--show-current"]), branch);
    assert_eq!(
        fs::read_to_string(target.join("base.txt")).unwrap(),
        "base\n"
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn remove_worktree_requires_owned_linked_worktree_and_preserves_other_worktrees() {
    let temp = TestDir::new("remove-ownership");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("README.md", "base\n")], "base");
    let main_branch = current_branch(&repo);
    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();

    let thread_a = ThreadId::new("thread_removea1");
    let thread_b = ThreadId::new("thread_removeb2");
    let binding_a = backend
        .prepare_worktree(&repo_arg, &thread_a, None, None)
        .await
        .expect("prepare A");
    let binding_b = backend
        .prepare_worktree(&repo_arg, &thread_b, None, None)
        .await
        .expect("prepare B");
    let wt_a = PathBuf::from(&binding_a.root_path);
    let wt_b = PathBuf::from(&binding_b.root_path);
    fs::write(wt_a.join("a-dirty.txt"), "a work\n").unwrap();
    fs::write(wt_b.join("b-dirty.txt"), "b work\n").unwrap();

    let repo_canonical = fs::canonicalize(&repo).unwrap();
    let main_binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::GitWorktree,
        root_path: repo_canonical.to_string_lossy().into_owned(),
        branch: Some(main_branch),
        base_commit: Some(base.clone()),
        repositories: Vec::new(),
    };
    let error = backend
        .remove_worktree(&main_binding)
        .await
        .expect_err("main checkout must not be removed");
    assert!(
        error.to_string().contains("not a linked git worktree"),
        "{error}"
    );
    assert!(repo.join("README.md").exists());
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");

    let ordinary = temp.join("ordinary");
    fs::create_dir_all(&ordinary).unwrap();
    fs::write(ordinary.join("keep.txt"), "keep\n").unwrap();
    let ordinary_binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::GitWorktree,
        root_path: ordinary.to_string_lossy().into_owned(),
        branch: Some("whatever".into()),
        base_commit: Some(base.clone()),
        repositories: Vec::new(),
    };
    let error = backend
        .remove_worktree(&ordinary_binding)
        .await
        .expect_err("ordinary directory must not be removed");
    assert!(
        error.to_string().contains("not a linked git worktree"),
        "{error}"
    );
    assert_eq!(
        fs::read_to_string(ordinary.join("keep.txt")).unwrap(),
        "keep\n"
    );

    let other_backend = GitWorktreeBackend::new(repo.clone());
    assert!(other_backend.remove_worktree(&binding_a).await.is_err());
    let mut missing_branch = binding_a.clone();
    missing_branch.branch = None;
    assert!(backend.remove_worktree(&missing_branch).await.is_err());

    let mut mismatched = binding_a.clone();
    mismatched.branch = binding_b.branch.clone();
    let error = backend
        .remove_worktree(&mismatched)
        .await
        .expect_err("branch mismatch must not remove A");
    assert!(error.to_string().contains("is on branch"), "{error}");
    assert_eq!(
        fs::read_to_string(wt_a.join("a-dirty.txt")).unwrap(),
        "a work\n"
    );
    assert_eq!(
        fs::read_to_string(wt_b.join("b-dirty.txt")).unwrap(),
        "b work\n"
    );
    let worktrees = git(&repo, &["worktree", "list", "--porcelain"]);
    assert!(worktrees.contains(wt_a.to_str().unwrap()));
    assert!(worktrees.contains(wt_b.to_str().unwrap()));

    backend
        .remove_worktree(&binding_a)
        .await
        .expect("remove owned worktree A");
    assert!(fs::symlink_metadata(&wt_a).is_err());
    assert!(branch_exists(&repo, &branch_name_for_thread(&thread_a)));
    assert_eq!(
        fs::read_to_string(wt_b.join("b-dirty.txt")).unwrap(),
        "b work\n"
    );
    assert!(branch_exists(&repo, &branch_name_for_thread(&thread_b)));
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");

    backend
        .remove_worktree(&binding_a)
        .await
        .expect("repeat removal is idempotent");
    assert_eq!(
        fs::read_to_string(wt_b.join("b-dirty.txt")).unwrap(),
        "b work\n"
    );
}

#[tokio::test]
async fn failed_checkout_preserves_new_commits_and_local_files() {
    use std::os::unix::fs::PermissionsExt;
    let temp = TestDir::new("hook-changes");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[(".gitignore", "ignored.txt\n")], "initial");
    let backend = GitWorktreeBackend::new(temp.join("trees"));
    let hook = repo.join(".git/hooks/post-checkout");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    for (name, script, file) in [
        ("dirty", "echo saved > local.txt", "local.txt"),
        ("ignored", "echo saved > ignored.txt", "ignored.txt"),
        (
            "commit",
            "echo saved > local.txt && git add local.txt && git commit -qm saved",
            "local.txt",
        ),
    ] {
        fs::write(&hook, format!("#!/bin/sh\n{script}\nexit 1\n")).unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let tid = ThreadId::new(format!("thread_{name}"));
        let err = backend
            .prepare_worktree(&repo.to_string_lossy(), &tid, None, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("preserved"), "{err}");
        let tree = worktree_path_for_thread(backend.worktrees_root(), &tid);
        assert_eq!(fs::read_to_string(tree.join(file)).unwrap(), "saved\n");
        assert!(branch_exists(&repo, &branch_name_for_thread(&tid)));
        if name == "commit" {
            assert_ne!(git(&tree, &["rev-parse", "HEAD"]), base);
        }
    }
}
