use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use cgear_contracts::{ThreadId, WorkspaceBackendKind, WorkspaceMode};
use cgear_workspace::{GitWorktreeBackend, worktree_path_for_thread};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "cgear-wt-existing-{label}-{}",
            uuid::Uuid::new_v4()
        ));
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
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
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
    init_repo_at(dir, &["init", "-q"]);
}

fn init_repo_at(dir: &Path, init_args: &[&str]) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, init_args);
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

fn current_branch(repo: &Path) -> String {
    git(repo, &["symbolic-ref", "--short", "HEAD"])
}

fn branch_refs(repo: &Path) -> Vec<String> {
    let output = git(repo, &["for-each-ref", "--format=%(refname)", "refs/heads"]);
    output.lines().map(str::to_owned).collect()
}

fn worktree_count(repo: &Path) -> usize {
    git(repo, &["worktree", "list", "--porcelain"])
        .lines()
        .filter(|line| line.starts_with("worktree "))
        .count()
}

fn assert_target_absent(target: &Path) {
    assert!(
        fs::symlink_metadata(target).is_err(),
        "target unexpectedly exists: {}",
        target.display()
    );
}

#[test]
fn prepare_existing_branch_checks_out_existing_local_branch_at_pinned_sha() {
    let temp = TestDir::new("success");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    git(&repo, &["checkout", "-q", "-b", "feature/existing"]);
    let feature = write_and_commit(&repo, &[("feature.txt", "feature\n")], "feature");
    git(&repo, &["checkout", "-q", &main_branch]);
    let main_head = write_and_commit(&repo, &[("main-only.txt", "main\n")], "main");
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "file:///definitely/missing/remote",
        ],
    );
    git(
        &repo,
        &["config", "branch.feature/existing.remote", "origin"],
    );
    git(
        &repo,
        &[
            "config",
            "branch.feature/existing.merge",
            "refs/heads/feature/existing",
        ],
    );

    fs::write(repo.join("base.txt"), "dirty main\n").unwrap();
    fs::write(repo.join("untracked-main.txt"), "untracked main\n").unwrap();
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let branches_before = branch_refs(&repo);
    let worktrees_before = worktree_count(&repo);

    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(&worktrees_root);
    let thread_id = ThreadId::new("thread_existing1");
    let binding = backend
        .prepare_existing_branch(
            &repo.to_string_lossy(),
            &thread_id,
            "feature/existing",
            &feature.to_uppercase(),
        )
        .expect("prepare existing branch");

    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let expected_target = worktree_path_for_thread(&canonical_root, &thread_id);
    assert_eq!(binding.mode, WorkspaceMode::Worktree);
    assert_eq!(binding.backend, WorkspaceBackendKind::GitWorktree);
    assert_eq!(PathBuf::from(&binding.root_path), expected_target);
    assert_eq!(binding.branch.as_deref(), Some("feature/existing"));
    assert_eq!(binding.base_commit.as_deref(), Some(feature.as_str()));
    assert!(binding.repositories.is_empty());

    let target = PathBuf::from(&binding.root_path);
    assert_eq!(
        git(&target, &["symbolic-ref", "--short", "HEAD"]),
        "feature/existing"
    );
    assert_eq!(git(&target, &["rev-parse", "HEAD"]), feature);
    assert_eq!(
        fs::read_to_string(target.join("feature.txt")).unwrap(),
        "feature\n"
    );
    assert_eq!(
        fs::read_to_string(target.join("base.txt")).unwrap(),
        "base\n"
    );
    assert!(!target.join("main-only.txt").exists());
    assert_eq!(
        git(&repo, &["rev-parse", "refs/heads/feature/existing"]),
        feature
    );
    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(worktree_count(&repo), worktrees_before + 1);
    assert!(git(&repo, &["worktree", "list", "--porcelain"]).contains(target.to_str().unwrap()));
    assert!(!repo.join(".git/FETCH_HEAD").exists());

    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), main_head);
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "dirty main\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("untracked-main.txt")).unwrap(),
        "untracked main\n"
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
    assert_eq!(
        git(&repo, &["rev-parse", &format!("refs/heads/{main_branch}")]),
        main_head
    );
    assert_eq!(
        git(&repo, &["rev-parse", "refs/heads/feature/existing"]),
        feature
    );
    assert_ne!(base, feature);
}

#[test]
fn supports_full_sha256_commit_ids() {
    let temp = TestDir::new("sha256");
    let repo = temp.join("repo");
    init_repo_at(&repo, &["init", "-q", "--object-format=sha256"]);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    git(&repo, &["checkout", "-q", "-b", "feature-sha256"]);
    let feature = write_and_commit(&repo, &[(".txt", "feature\n")], "feature");
    git(&repo, &["checkout", "-q", &main_branch]);
    assert_eq!(base.len(), 64);
    assert_eq!(feature.len(), 64);

    let backend = GitWorktreeBackend::new(temp.join("worktrees"));
    let thread_id = ThreadId::new("thread_sha25601");
    let binding = backend
        .prepare_existing_branch(
            &repo.to_string_lossy(),
            &thread_id,
            "feature-sha256",
            &feature.to_uppercase(),
        )
        .expect("prepare existing branch in SHA-256 repository");
    assert_eq!(binding.base_commit.as_deref(), Some(feature.as_str()));
    assert_eq!(binding.branch.as_deref(), Some("feature-sha256"));
    let target = PathBuf::from(&binding.root_path);
    assert_eq!(git(&target, &["rev-parse", "HEAD"]), feature);
    assert_eq!(
        git(&target, &["symbolic-ref", "--short", "HEAD"]),
        "feature-sha256"
    );
    assert_eq!(
        fs::read_to_string(target.join(".txt")).unwrap(),
        "feature\n"
    );
}

#[test]
fn rejects_moved_missing_remote_only_and_non_commit_pins() {
    let temp = TestDir::new("pins");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    git(&repo, &["checkout", "-q", "-b", "feature-move"]);
    let moved = write_and_commit(&repo, &[("local.txt", "local\n")], "local");
    git(&repo, &["checkout", "-q", &main_branch]);
    git(&repo, &["branch", "feature-ok", &base]);
    git(&repo, &["tag", "tag-only", &base]);
    git(&repo, &["tag", "-a", "-m", "annotated", "annotated", &base]);
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/remote-only", &base],
    );
    let branches_before = branch_refs(&repo);
    let worktrees_before = worktree_count(&repo);
    let main_status_before = git(&repo, &["status", "--porcelain"]);

    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let backend = GitWorktreeBackend::new(&worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();
    let mut index = 0usize;
    let mut next_thread = || {
        let thread = ThreadId::new(format!("thread_pin{index:02}"));
        index += 1;
        thread
    };

    let moved_thread = next_thread();
    let error = backend
        .prepare_existing_branch(&repo_arg, &moved_thread, "feature-move", &base)
        .expect_err("moved branch must be rejected");
    assert!(error.to_string().contains("moved"), "{error}");
    assert_target_absent(&worktree_path_for_thread(&canonical_root, &moved_thread));
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/feature-move"]), moved);

    for branch in ["does-not-exist", "tag-only", "remote-only"] {
        let thread = next_thread();
        let error = backend
            .prepare_existing_branch(&repo_arg, &thread, branch, &base)
            .expect_err("missing local branch must be rejected");
        assert!(error.to_string().contains("does not exist"), "{error}");
        assert_target_absent(&worktree_path_for_thread(&canonical_root, &thread));
    }

    let invalid_shas = [
        String::new(),
        "abc1234".to_owned(),
        base[..39].to_owned(),
        format!("{base}0"),
        "g".repeat(40),
        "a".repeat(63),
        "a".repeat(65),
        format!(" {base} "),
        "HEAD".to_owned(),
        format!("{base}^{{commit}}"),
        "0".repeat(40),
        "f".repeat(64),
        "g".repeat(64),
    ];
    for bad in invalid_shas {
        let thread = next_thread();
        let error = backend
            .prepare_existing_branch(&repo_arg, &thread, "feature-ok", &bad)
            .expect_err("invalid or missing commit SHA must be rejected");
        assert!(
            error.to_string().contains("SHA") || error.to_string().contains("commit"),
            "unexpected error for {bad:?}: {error}"
        );
        assert_target_absent(&worktree_path_for_thread(&canonical_root, &thread));
    }

    let tree = git(&repo, &["rev-parse", "HEAD^{tree}"]);
    let blob = git(&repo, &["rev-parse", "HEAD:base.txt"]);
    let annotated_tag = git(&repo, &["rev-parse", "annotated"]);
    for bad in [tree, blob, annotated_tag] {
        let thread = next_thread();
        let error = backend
            .prepare_existing_branch(&repo_arg, &thread, "feature-ok", &bad)
            .expect_err("non-commit object must be rejected");
        assert!(
            error.to_string().contains("commit") || error.to_string().contains("object"),
            "unexpected error for non-commit {bad}: {error}"
        );
        assert_target_absent(&worktree_path_for_thread(&canonical_root, &thread));
    }

    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(worktree_count(&repo), worktrees_before);
    assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base);

    let ok_thread = next_thread();
    let binding = backend
        .prepare_existing_branch(&repo_arg, &ok_thread, "feature-move", &moved)
        .expect("retry with current pinned SHA succeeds");
    assert_eq!(binding.base_commit.as_deref(), Some(moved.as_str()));
    assert_eq!(
        git(
            &PathBuf::from(&binding.root_path),
            &["symbolic-ref", "--short", "HEAD"]
        ),
        "feature-move"
    );
    assert_eq!(branch_refs(&repo), branches_before);
}

#[test]
fn rejects_occupied_branch_in_main_and_other_worktrees() {
    let temp = TestDir::new("occupied");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    git(&repo, &["branch", "feature-busy", &base]);
    fs::write(repo.join("base.txt"), "dirty main\n").unwrap();
    fs::write(repo.join("untracked-main.txt"), "untracked main\n").unwrap();
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let worktrees_root = temp.join("worktrees");
    let canonical_root = {
        fs::create_dir_all(&worktrees_root).unwrap();
        fs::canonicalize(&worktrees_root).unwrap()
    };
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();
    let branches_before = branch_refs(&repo);
    let worktrees_before = worktree_count(&repo);

    let main_thread = ThreadId::new("thread_mainocc1");
    let error = backend
        .prepare_existing_branch(&repo_arg, &main_thread, &main_branch, &base)
        .expect_err("branch checked out in main checkout must be rejected");
    assert!(error.to_string().contains("already checked out"), "{error}");
    assert_target_absent(&worktree_path_for_thread(&canonical_root, &main_thread));
    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(worktree_count(&repo), worktrees_before);

    let other = temp.join("manual-other-wt");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            other.to_str().unwrap(),
            "feature-busy",
        ],
    );
    fs::write(other.join("dirty.txt"), "keep me\n").unwrap();
    let worktrees_with_other = git(&repo, &["worktree", "list", "--porcelain"]);
    let other_thread = ThreadId::new("thread_obserwt1");
    let error = backend
        .prepare_existing_branch(&repo_arg, &other_thread, "feature-busy", &base)
        .expect_err("branch checked out in another worktree must be rejected");
    let text = error.to_string();
    assert!(text.contains("already checked out"), "{text}");
    assert!(text.contains(other.to_str().unwrap()), "{text}");
    assert_target_absent(&worktree_path_for_thread(&canonical_root, &other_thread));
    assert_eq!(
        fs::read_to_string(other.join("dirty.txt")).unwrap(),
        "keep me\n"
    );
    assert_eq!(git(&other, &["rev-parse", "HEAD"]), base);
    assert_eq!(git(&other, &["log", "-1", "--pretty=%s"]), "base");
    assert_eq!(
        git(&repo, &["worktree", "list", "--porcelain"]),
        worktrees_with_other
    );
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/feature-busy"]), base);
    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(worktree_count(&repo), worktrees_before + 1);
    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "dirty main\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("untracked-main.txt")).unwrap(),
        "untracked main\n"
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
}

#[test]
fn rejects_existing_targets_without_cleaning_them() {
    let temp = TestDir::new("targets");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("base.txt", "base\n")], "base");
    git(&repo, &["branch", "feature-free", &base]);
    fs::write(repo.join("base.txt"), "dirty main\n").unwrap();
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();
    let branches_before = branch_refs(&repo);
    let worktrees_before = worktree_count(&repo);

    let dir_thread = ThreadId::new("thread_targetdir");
    let dir_target = worktree_path_for_thread(&canonical_root, &dir_thread);
    fs::create_dir_all(&dir_target).unwrap();
    fs::write(dir_target.join("keep.txt"), "user data\n").unwrap();
    let error = backend
        .prepare_existing_branch(&repo_arg, &dir_thread, "feature-free", &base)
        .expect_err("existing directory must be rejected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(dir_target.join("keep.txt")).unwrap(),
        "user data\n"
    );
    assert!(!dir_target.join(".git").exists());

    assert_eq!(branch_refs(&repo), branches_before);

    let file_thread = ThreadId::new("thread_targetfile");
    let file_target = worktree_path_for_thread(&canonical_root, &file_thread);
    fs::write(&file_target, "keep file\n").unwrap();
    let error = backend
        .prepare_existing_branch(&repo_arg, &file_thread, "feature-free", &base)
        .expect_err("existing file must be rejected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(fs::read_to_string(&file_target).unwrap(), "keep file\n");
    assert_eq!(branch_refs(&repo), branches_before);

    let link_thread = ThreadId::new("thread_targetlink");
    let link_target = worktree_path_for_thread(&canonical_root, &link_thread);
    let missing = temp.join("missing-target");
    std::os::unix::fs::symlink(&missing, &link_target).unwrap();
    let error = backend
        .prepare_existing_branch(&repo_arg, &link_thread, "feature-free", &base)
        .expect_err("broken symlink must be rejected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(fs::read_link(&link_target).unwrap(), missing);

    let occupied_thread = ThreadId::new("thread_targetocc");
    let occupied_target = worktree_path_for_thread(&canonical_root, &occupied_thread);
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "claimed-branch",
            occupied_target.to_str().unwrap(),
            &base,
        ],
    );
    fs::write(occupied_target.join("occupied.txt"), "occupied work\n").unwrap();
    let worktrees_with_target = git(&repo, &["worktree", "list", "--porcelain"]);
    let branches_with_target = branch_refs(&repo);
    let error = backend
        .prepare_existing_branch(&repo_arg, &occupied_thread, "feature-free", &base)
        .expect_err("existing linked worktree target must be rejected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(occupied_target.join("occupied.txt")).unwrap(),
        "occupied work\n"
    );
    assert_eq!(
        git(&repo, &["worktree", "list", "--porcelain"]),
        worktrees_with_target
    );
    assert_eq!(branch_refs(&repo), branches_with_target);
    assert_eq!(worktree_count(&repo), worktrees_before + 1);
    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "dirty main\n"
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/feature-free"]), base);
}

#[test]
fn rejects_invalid_and_unsafe_branch_names_and_repo_roots() {
    let temp = TestDir::new("invalid");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(
        &repo,
        &[("base.txt", "base\n"), ("packages/app/app.txt", "app\n")],
        "base",
    );
    git(&repo, &["branch", "feature-free", &base]);
    fs::write(repo.join("base.txt"), "dirty main\n").unwrap();
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let backend = GitWorktreeBackend::new(worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();
    let branches_before = branch_refs(&repo);
    let worktrees_before = worktree_count(&repo);

    let invalid_branches = [
        "",
        " ",
        " leading",
        "trailing ",
        "-dash",
        "--force",
        "refs/heads/feature-free",
        "HEAD",
        "@",
        "@{-1}",
        "bad@{name}",
        "foo..bar",
        "foo/../bar",
        "foo.lock",
        "foo/",
        "/foo",
        "foo//bar",
        ".hidden",
        "a b",
        "tab\tname",
        "line\nname",
        "nul\0name",
        "bad~1",
        "bad^1",
        "bad:name",
        "bad?name",
        "bad*name",
        "bad[name",
        "bad\\name",
        ".",
        "..",
    ];
    for (index, branch) in invalid_branches.into_iter().enumerate() {
        let thread = ThreadId::new(format!("thread_invalid{index:02}"));
        let error = backend
            .prepare_existing_branch(&repo_arg, &thread, branch, &base)
            .expect_err("invalid or unsafe branch must be rejected");
        assert!(
            error.to_string().contains("invalid") || error.to_string().contains("branch"),
            "unexpected error for {branch:?}: {error}"
        );
        assert_target_absent(&worktree_path_for_thread(&canonical_root, &thread));
    }
    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(worktree_count(&repo), worktrees_before);

    let missing = temp.join("missing-repo");
    let plain = temp.join("plain");
    fs::create_dir_all(&plain).unwrap();
    for (index, root) in [missing, plain].into_iter().enumerate() {
        let thread = ThreadId::new(format!("thread_badroot{index}"));
        assert!(
            backend
                .prepare_existing_branch(&root.to_string_lossy(), &thread, "feature-free", &base,)
                .is_err()
        );
        assert_target_absent(&worktree_path_for_thread(&canonical_root, &thread));
    }

    let untracked = repo.join("untracked-dir");
    fs::create_dir_all(&untracked).unwrap();
    fs::write(untracked.join("file.txt"), "local\n").unwrap();
    let main_status_with_untracked = git(&repo, &["status", "--porcelain"]);
    let untracked_thread = ThreadId::new("thread_untracked");
    let error = backend
        .prepare_existing_branch(
            &untracked.to_string_lossy(),
            &untracked_thread,
            "feature-free",
            &base,
        )
        .expect_err("untracked repository subfolder must be rejected");
    assert!(error.to_string().contains("not tracked"), "{error}");
    assert_eq!(
        fs::read_to_string(untracked.join("file.txt")).unwrap(),
        "local\n"
    );
    assert_target_absent(&worktree_path_for_thread(
        &canonical_root,
        &untracked_thread,
    ));

    git(&repo, &["branch", "feature-subdir", &base]);
    let tracked = repo.join("packages/app");
    let tracked_thread = ThreadId::new("thread_tracked");
    let binding = backend
        .prepare_existing_branch(
            &tracked.to_string_lossy(),
            &tracked_thread,
            "feature-subdir",
            &base,
        )
        .expect("tracked subfolder prepares its repository worktree");
    assert_eq!(binding.branch.as_deref(), Some("feature-subdir"));
    assert_eq!(binding.base_commit.as_deref(), Some(base.as_str()));
    assert_eq!(
        git(&PathBuf::from(&binding.root_path), &["rev-parse", "HEAD"]),
        base
    );
    assert!(
        PathBuf::from(&binding.root_path)
            .join("packages/app/app.txt")
            .exists()
    );
    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(
        fs::read_to_string(repo.join("base.txt")).unwrap(),
        "dirty main\n"
    );
    assert_eq!(
        git(&repo, &["status", "--porcelain"]),
        main_status_with_untracked
    );
    assert_eq!(
        main_status_with_untracked,
        format!("{main_status_before}\n?? untracked-dir/")
    );
}

#[test]
fn failed_checkout_preserves_local_changes_registration_and_existing_branch() {
    let temp = TestDir::new("hook-fail");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(
        &repo,
        &[(".gitignore", "ignored.txt\n"), ("tracked.txt", "base\n")],
        "base",
    );
    for branch in ["feature-dirty", "feature-ignored", "feature-commit"] {
        git(&repo, &["branch", branch, &base]);
    }
    fs::write(repo.join("tracked.txt"), "dirty main\n").unwrap();
    let main_status_before = git(&repo, &["status", "--porcelain"]);
    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let backend = GitWorktreeBackend::new(&worktrees_root);
    let repo_arg = repo.to_string_lossy().into_owned();
    let branches_before = branch_refs(&repo);

    let hooks = temp.join("hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    git(
        &repo,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    let scenarios = [
        (
            "dirty",
            "feature-dirty",
            "echo saved > local.txt",
            "local.txt",
            false,
        ),
        (
            "ignored",
            "feature-ignored",
            "echo saved > ignored.txt",
            "ignored.txt",
            false,
        ),
        (
            "commit",
            "feature-commit",
            "echo saved > local.txt && git add local.txt && git commit -qm saved",
            "local.txt",
            true,
        ),
    ];

    for (name, branch, script, file, commits) in scenarios {
        fs::write(&hook, format!("#!/bin/sh\n{script}\nexit 1\n")).unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let thread_id = ThreadId::new(format!("thread_fail{name}"));
        let target = worktree_path_for_thread(&canonical_root, &thread_id);
        let error = backend
            .prepare_existing_branch(&repo_arg, &thread_id, branch, &base)
            .expect_err("failing checkout hook must reject preparation");
        let text = error.to_string();
        assert!(text.contains("git worktree add failed"), "{text}");
        assert!(text.contains("preserved"), "{text}");
        assert_eq!(fs::read_to_string(target.join(file)).unwrap(), "saved\n");
        assert_eq!(git(&target, &["symbolic-ref", "--short", "HEAD"]), branch);
        let branch_tip = git(&repo, &["rev-parse", &format!("refs/heads/{branch}")]);
        if commits {
            assert_ne!(branch_tip, base);
            assert_eq!(git(&target, &["rev-parse", "HEAD"]), branch_tip);
        } else {
            assert_eq!(branch_tip, base);
            assert_eq!(git(&target, &["rev-parse", "HEAD"]), base);
        }
        assert!(branch_refs(&repo).contains(&format!("refs/heads/{branch}")));
        assert_eq!(branch_refs(&repo).len(), branches_before.len());
        assert!(
            git(&repo, &["worktree", "list", "--porcelain"]).contains(target.to_str().unwrap())
        );
        assert_eq!(
            fs::read_to_string(repo.join("tracked.txt")).unwrap(),
            "dirty main\n"
        );
        assert_eq!(git(&repo, &["status", "--porcelain"]), main_status_before);
        assert_eq!(
            git(&repo, &["symbolic-ref", "--short", "HEAD"]),
            main_branch
        );
    }

    // Even retrying over a preserved failed checkout must not clean its files or branch.
    fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    let retry_thread = ThreadId::new("thread_faildirty");
    let retry_target = worktree_path_for_thread(&canonical_root, &retry_thread);
    let error = backend
        .prepare_existing_branch(&repo_arg, &retry_thread, "feature-dirty", &base)
        .expect_err("retry must preserve existing failed worktree");
    assert!(
        error.to_string().contains("already checked out")
            || error.to_string().contains("already exists"),
        "{error}"
    );
    assert_eq!(
        fs::read_to_string(retry_target.join("local.txt")).unwrap(),
        "saved\n"
    );
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/feature-dirty"]), base);
    assert_eq!(branch_refs(&repo).len(), branches_before.len());
}

#[test]
fn rejects_branch_moved_by_successful_checkout_hook_and_preserves_it() {
    let temp = TestDir::new("hook-move");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = current_branch(&repo);
    let base = write_and_commit(&repo, &[("tracked.txt", "base\n")], "base");
    git(&repo, &["branch", "feature-hook", &base]);
    let hooks = temp.join("hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(
        &hook,
        "#!/bin/sh\necho saved > local.txt\ngit add local.txt\ngit commit -qm moved\nexit 0\n",
    )
    .unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(
        &repo,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    let branches_before = branch_refs(&repo);

    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(&worktrees_root);
    let thread_id = ThreadId::new("thread_hookmoved");
    let error = backend
        .prepare_existing_branch(&repo.to_string_lossy(), &thread_id, "feature-hook", &base)
        .expect_err("branch moved by hook must reject pinned preparation");
    let text = error.to_string();
    assert!(text.contains("moved"), "{text}");
    assert!(text.contains("preserved"), "{text}");
    let canonical_root = fs::canonicalize(&worktrees_root).unwrap();
    let actual_target = worktree_path_for_thread(&canonical_root, &thread_id);
    assert_eq!(
        fs::read_to_string(actual_target.join("local.txt")).unwrap(),
        "saved\n"
    );
    let moved = git(&repo, &["rev-parse", "refs/heads/feature-hook"]);
    assert_ne!(moved, base);
    assert_eq!(git(&actual_target, &["rev-parse", "HEAD"]), moved);
    assert_eq!(
        git(&actual_target, &["symbolic-ref", "--short", "HEAD"]),
        "feature-hook"
    );
    assert!(
        git(&repo, &["worktree", "list", "--porcelain"]).contains(actual_target.to_str().unwrap())
    );
    assert_eq!(branch_refs(&repo), branches_before);
    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base);
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
}
