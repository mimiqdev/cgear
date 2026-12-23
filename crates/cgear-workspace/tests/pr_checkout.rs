use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use cgear_workspace::worktree::refresh_pr_checkout;

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "cgear-pr-checkout-{label}-{}",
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
        .env("GIT_ALLOW_PROTOCOL", "file")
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

fn git_ok(cwd: &Path, args: &[&str]) -> bool {
    git_output(cwd, args).status.success()
}

fn init_repo_at(dir: &Path, init_args: &[&str]) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, init_args);
    git(dir, &["config", "user.name", "Test User"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
    git(dir, &["config", "maintenance.auto", "false"]);
}

fn init_repo(dir: &Path) {
    init_repo_at(dir, &["init", "-q"]);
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

struct Fixture {
    repo: PathBuf,
    base: String,
    target: String,
}

fn setup_fixture(temp: &TestDir, name: &str, branch: &str) -> Fixture {
    let repo = temp.join(name);
    init_repo(&repo);
    let base = write_and_commit(
        &repo,
        &[("tracked.txt", "base\n"), ("collide.txt", "base collide\n")],
        "base",
    );
    git(&repo, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(
        &repo,
        &[
            ("tracked.txt", "target\n"),
            ("collide.txt", "base collide\n"),
            ("added.txt", "added\n"),
        ],
        "target",
    );
    git(&repo, &["checkout", "-q", "-b", branch, &base]);
    Fixture { repo, base, target }
}

fn lock_path_for(path: &Path) -> PathBuf {
    let mut raw: OsString = path.as_os_str().to_os_string();
    raw.push(".lock");
    PathBuf::from(raw)
}

fn absolute_git_path(repo: &Path, name: &str) -> PathBuf {
    let raw = git(repo, &["rev-parse", "--git-path", name]);
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        path
    } else {
        repo.join(path)
    }
}

#[test]
fn fast_forwards_clean_checkout_and_already_on_target_stays_true() {
    let temp = TestDir::new("fast-forward");
    let fixture = setup_fixture(&temp, "repo", "pr");

    assert!(refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        git(&fixture.repo, &["symbolic-ref", "--short", "HEAD"]),
        "pr"
    );
    assert_eq!(
        git(&fixture.repo, &["rev-parse", "refs/heads/pr"]),
        fixture.target
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "target\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("added.txt")).unwrap(),
        "added\n"
    );
    assert_eq!(git(&fixture.repo, &["status", "--porcelain"]), "");
    assert_eq!(
        git(&fixture.repo, &["rev-parse", "refs/heads/target-work"]),
        fixture.target
    );

    fs::write(fixture.repo.join("tracked.txt"), "local dirty\n").unwrap();
    fs::write(fixture.repo.join("scratch.txt"), "untracked\n").unwrap();
    assert!(refresh_pr_checkout(&fixture.repo, "pr", &fixture.target.to_uppercase()).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "local dirty\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("scratch.txt")).unwrap(),
        "untracked\n"
    );
}

#[test]
fn fast_forwards_linked_worktree_and_preserves_main_and_dirty_linked_state() {
    let temp = TestDir::new("linked");
    let repo = temp.join("repo");
    init_repo(&repo);
    let main_branch = git(&repo, &["symbolic-ref", "--short", "HEAD"]);
    let base = write_and_commit(&repo, &[("tracked.txt", "base\n")], "base");
    git(&repo, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(
        &repo,
        &[("tracked.txt", "target\n"), ("added.txt", "added\n")],
        "target",
    );
    git(&repo, &["checkout", "-q", &main_branch]);
    git(&repo, &["branch", "pr", &base]);
    let linked = temp.join("linked-wt");
    git(
        &repo,
        &["worktree", "add", "-q", linked.to_str().unwrap(), "pr"],
    );

    let nested = linked.join("nested-dir");
    fs::create_dir_all(&nested).unwrap();
    let error = refresh_pr_checkout(&nested, "pr", &target).expect_err("subdir must fail");
    assert!(error.to_string().contains("root"), "{error}");
    fs::remove_dir(&nested).unwrap();

    fs::write(repo.join("tracked.txt"), "main dirty\n").unwrap();
    fs::write(repo.join("main-untracked.txt"), "main untracked\n").unwrap();

    fs::write(linked.join("tracked.txt"), "linked dirty\n").unwrap();
    fs::create_dir_all(linked.join("local-dir")).unwrap();
    fs::write(linked.join("local-dir/local.txt"), "linked untracked\n").unwrap();
    assert!(!refresh_pr_checkout(&linked, "pr", &target).unwrap());
    assert_eq!(git(&linked, &["rev-parse", "HEAD"]), base);
    assert_eq!(git(&linked, &["symbolic-ref", "--short", "HEAD"]), "pr");
    assert_eq!(
        fs::read_to_string(linked.join("tracked.txt")).unwrap(),
        "linked dirty\n"
    );
    assert_eq!(
        fs::read_to_string(linked.join("local-dir/local.txt")).unwrap(),
        "linked untracked\n"
    );
    assert!(!linked.join("added.txt").exists());

    git(&linked, &["reset", "-q", "--hard", &base]);
    fs::remove_dir_all(linked.join("local-dir")).unwrap();
    assert_eq!(git(&linked, &["status", "--porcelain"]), "");

    assert!(refresh_pr_checkout(&linked, "pr", &target).unwrap());
    assert_eq!(git(&linked, &["rev-parse", "HEAD"]), target);
    assert_eq!(git(&linked, &["rev-parse", "refs/heads/pr"]), target);
    assert_eq!(git(&linked, &["symbolic-ref", "--short", "HEAD"]), "pr");
    assert_eq!(
        fs::read_to_string(linked.join("tracked.txt")).unwrap(),
        "target\n"
    );
    assert_eq!(
        fs::read_to_string(linked.join("added.txt")).unwrap(),
        "added\n"
    );
    assert_eq!(git(&linked, &["status", "--porcelain"]), "");

    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base);
    assert_eq!(
        git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        main_branch
    );
    assert_eq!(
        fs::read_to_string(repo.join("tracked.txt")).unwrap(),
        "main dirty\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("main-untracked.txt")).unwrap(),
        "main untracked\n"
    );
    let listed = git(&repo, &["worktree", "list", "--porcelain"]);
    let linked_real = fs::canonicalize(&linked).unwrap();
    assert!(
        listed
            .lines()
            .any(|line| line == format!("worktree {}", linked_real.display())),
        "linked worktree missing from listing: {listed}"
    );
}

#[test]
fn supports_full_sha256_commit_ids() {
    let temp = TestDir::new("sha256");
    let repo = temp.join("repo");
    init_repo_at(&repo, &["init", "-q", "--object-format=sha256"]);
    let base = write_and_commit(&repo, &[("tracked.txt", "base\n")], "base");
    git(&repo, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(&repo, &[("tracked.txt", "target\n")], "target");
    assert_eq!(base.len(), 64);
    assert_eq!(target.len(), 64);
    git(&repo, &["checkout", "-q", "-b", "pr", &base]);
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base);

    assert!(refresh_pr_checkout(&repo, "pr", &target).unwrap());
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), target);
    assert_eq!(
        fs::read_to_string(repo.join("tracked.txt")).unwrap(),
        "target\n"
    );
}

#[test]
fn protects_dirty_staged_and_hidden_untracked_files() {
    let temp = TestDir::new("dirty");
    let fixture = setup_fixture(&temp, "repo", "pr");

    fs::write(fixture.repo.join("tracked.txt"), "unstaged\n").unwrap();
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "unstaged\n"
    );
    assert!(!fixture.repo.join("added.txt").exists());
    let status = git(&fixture.repo, &["status", "--porcelain"]);
    assert!(status.contains("M tracked.txt"), "status: {status}");
    assert_eq!(git(&fixture.repo, &["diff", "--cached", "--name-only"]), "");

    git(&fixture.repo, &["add", "tracked.txt"]);
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "unstaged\n"
    );
    assert!(!fixture.repo.join("added.txt").exists());
    let status = git(&fixture.repo, &["status", "--porcelain"]);
    assert!(
        status.starts_with('M') && status.contains("tracked.txt"),
        "status: {status}"
    );
    assert_eq!(
        git(&fixture.repo, &["diff", "--cached", "--name-only"]),
        "tracked.txt"
    );
    assert_eq!(git(&fixture.repo, &["diff", "--name-only"]), "");

    git(&fixture.repo, &["reset", "-q", "--hard", "HEAD"]);
    fs::write(fixture.repo.join("added.txt"), "local untracked collide\n").unwrap();
    fs::write(fixture.repo.join("scratch.txt"), "untracked\n").unwrap();
    git(
        &fixture.repo,
        &["config", "status.showUntrackedFiles", "no"],
    );
    git(&fixture.repo, &["config", "core.untrackedCache", "true"]);
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("added.txt")).unwrap(),
        "local untracked collide\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("scratch.txt")).unwrap(),
        "untracked\n"
    );

    fs::remove_file(fixture.repo.join("added.txt")).unwrap();
    fs::remove_file(fixture.repo.join("scratch.txt")).unwrap();
    assert!(refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("collide.txt")).unwrap(),
        "base collide\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("added.txt")).unwrap(),
        "added\n"
    );
}

#[test]
fn preserves_local_commits_when_ahead_or_diverged() {
    let temp = TestDir::new("history");

    let ahead = temp.join("ahead");
    init_repo(&ahead);
    write_and_commit(&ahead, &[("tracked.txt", "base\n")], "base");
    git(&ahead, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(
        &ahead,
        &[("tracked.txt", "target\n"), ("added.txt", "added\n")],
        "target",
    );
    git(&ahead, &["checkout", "-q", "-b", "pr", &target]);
    let ahead_commit = write_and_commit(&ahead, &[("local.txt", "ahead\n")], "local ahead");
    assert!(!refresh_pr_checkout(&ahead, "pr", &target).unwrap());
    assert_eq!(git(&ahead, &["rev-parse", "HEAD"]), ahead_commit);
    assert_eq!(git(&ahead, &["rev-parse", "refs/heads/pr"]), ahead_commit);
    assert_eq!(
        fs::read_to_string(ahead.join("local.txt")).unwrap(),
        "ahead\n"
    );

    let diverged = temp.join("diverged");
    init_repo(&diverged);
    let base = write_and_commit(&diverged, &[("tracked.txt", "base\n")], "base");
    git(&diverged, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(
        &diverged,
        &[("tracked.txt", "target\n"), ("added.txt", "added\n")],
        "target",
    );
    git(&diverged, &["checkout", "-q", "-b", "pr", &base]);
    let local = write_and_commit(&diverged, &[("local.txt", "diverged\n")], "local diverged");
    assert!(!refresh_pr_checkout(&diverged, "pr", &target).unwrap());
    assert_eq!(git(&diverged, &["rev-parse", "HEAD"]), local);
    assert_eq!(git(&diverged, &["rev-parse", "refs/heads/pr"]), local);
    assert_eq!(
        fs::read_to_string(diverged.join("local.txt")).unwrap(),
        "diverged\n"
    );
    assert_eq!(
        fs::read_to_string(diverged.join("tracked.txt")).unwrap(),
        "base\n"
    );
    assert!(!diverged.join("added.txt").exists());
}

#[test]
fn preserves_checkout_while_git_operation_or_index_lock_is_present() {
    let temp = TestDir::new("operations");
    let fixture = setup_fixture(&temp, "repo", "pr");
    let git_dir = PathBuf::from(git(
        &fixture.repo,
        &["rev-parse", "--path-format=absolute", "--git-dir"],
    ));
    let index_path = absolute_git_path(&fixture.repo, "index");
    let index_lock = lock_path_for(&index_path);

    fs::write(&index_lock, "held by another operation\n").unwrap();
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(
        fs::read_to_string(&index_lock).unwrap(),
        "held by another operation\n"
    );
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert!(!fixture.repo.join("added.txt").exists());
    fs::remove_file(&index_lock).unwrap();

    let merge_head = git_dir.join("MERGE_HEAD");
    fs::write(&merge_head, format!("{}\n", fixture.target)).unwrap();
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        fs::read_to_string(&merge_head).unwrap(),
        format!("{}\n", fixture.target)
    );
    assert!(!fixture.repo.join("added.txt").exists());
    fs::remove_file(&merge_head).unwrap();

    let rebase = git_dir.join("rebase-merge");
    fs::create_dir_all(&rebase).unwrap();
    fs::write(rebase.join("head-name"), "refs/heads/pr\n").unwrap();
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        fs::read_to_string(rebase.join("head-name")).unwrap(),
        "refs/heads/pr\n"
    );
    assert!(!fixture.repo.join("added.txt").exists());
    fs::remove_dir_all(&rebase).unwrap();

    let branch_lock = lock_path_for(&absolute_git_path(&fixture.repo, "refs/heads/pr"));
    fs::write(&branch_lock, "held by another operation\n").unwrap();
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert!(!fixture.repo.join("added.txt").exists());
    fs::remove_file(&branch_lock).unwrap();

    assert!(refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("added.txt")).unwrap(),
        "added\n"
    );
}

#[test]
fn refuses_dirty_and_hidden_nested_submodule_work_but_allows_clean_fast_forward() {
    let temp = TestDir::new("submodules");
    let leaf = temp.join("leaf");
    init_repo(&leaf);
    let leaf_head = write_and_commit(&leaf, &[("leaf.txt", "leaf\n")], "leaf");

    let middle = temp.join("middle");
    init_repo(&middle);
    write_and_commit(&middle, &[("middle.txt", "middle\n")], "middle");
    git(
        &middle,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            leaf.to_str().unwrap(),
            "dep",
        ],
    );
    git(&middle, &["commit", "-qm", "add leaf submodule"]);

    let outer = temp.join("outer");
    init_repo(&outer);
    write_and_commit(&outer, &[("tracked.txt", "base\n")], "base root");
    git(
        &outer,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            middle.to_str().unwrap(),
            "dep",
        ],
    );
    git(&outer, &["commit", "-qm", "add middle submodule"]);
    let base = git(&outer, &["rev-parse", "HEAD"]);
    git(
        &outer,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "-q",
            "--init",
            "--recursive",
        ],
    );

    git(&outer, &["checkout", "-q", "-b", "target-work"]);
    let target = write_and_commit(&outer, &[("target.txt", "target\n")], "target");
    git(&outer, &["checkout", "-q", "-b", "pr", &base]);

    let middle_dep = outer.join("dep");
    let nested = middle_dep.join("dep");
    assert!(nested.join("leaf.txt").exists());
    git(&middle_dep, &["config", "submodule.dep.ignore", "all"]);
    git(&nested, &["config", "status.showUntrackedFiles", "no"]);

    fs::write(nested.join("leaf.txt"), "dirty leaf\n").unwrap();
    assert!(!refresh_pr_checkout(&outer, "pr", &target).unwrap());
    assert_eq!(git(&outer, &["rev-parse", "HEAD"]), base);
    assert_eq!(
        fs::read_to_string(nested.join("leaf.txt")).unwrap(),
        "dirty leaf\n"
    );
    assert!(!outer.join("target.txt").exists());
    fs::write(nested.join("leaf.txt"), "leaf\n").unwrap();

    fs::write(nested.join("draft.txt"), "local work\n").unwrap();
    assert_eq!(
        git(&nested, &["config", "--get", "status.showUntrackedFiles"]),
        "no"
    );
    assert!(!refresh_pr_checkout(&outer, "pr", &target).unwrap());
    assert_eq!(git(&outer, &["rev-parse", "HEAD"]), base);
    assert_eq!(
        fs::read_to_string(nested.join("draft.txt")).unwrap(),
        "local work\n"
    );
    assert!(!outer.join("target.txt").exists());
    fs::remove_file(nested.join("draft.txt")).unwrap();

    assert!(refresh_pr_checkout(&outer, "pr", &target).unwrap());
    assert_eq!(git(&outer, &["rev-parse", "HEAD"]), target);
    assert_eq!(
        fs::read_to_string(outer.join("target.txt")).unwrap(),
        "target\n"
    );
    assert_eq!(git(&outer, &["status", "--porcelain"]), "");
    assert_eq!(git(&nested, &["rev-parse", "HEAD"]), leaf_head);
}

#[test]
fn rejects_bad_paths_targets_and_wrong_branch_without_changes() {
    let temp = TestDir::new("errors");
    let fixture = setup_fixture(&temp, "repo", "pr");

    let file = fixture.repo.join("tracked.txt");
    assert!(refresh_pr_checkout(&file, "pr", &fixture.target).is_err());
    assert!(refresh_pr_checkout(&temp.join("missing"), "pr", &fixture.target).is_err());
    let plain = temp.join("plain");
    fs::create_dir_all(&plain).unwrap();
    assert!(refresh_pr_checkout(&plain, "pr", &fixture.target).is_err());
    let nested = fixture.repo.join("nested");
    fs::create_dir_all(&nested).unwrap();
    let error = refresh_pr_checkout(&nested, "pr", &fixture.target).expect_err("subdir must fail");
    assert!(error.to_string().contains("root"), "{error}");

    let invalid_shas = [
        String::new(),
        "abc1234".to_owned(),
        fixture.target[..39].to_owned(),
        format!("{}0", fixture.target),
        "g".repeat(40),
        "a".repeat(63),
        "a".repeat(65),
        "HEAD".to_owned(),
        format!(" {} ", fixture.target),
        "g".repeat(64),
    ];
    for bad in invalid_shas {
        assert!(
            refresh_pr_checkout(&fixture.repo, "pr", &bad).is_err(),
            "expected error for {bad:?}"
        );
    }
    assert!(refresh_pr_checkout(&fixture.repo, "pr", &"0".repeat(40)).is_err());
    assert!(refresh_pr_checkout(&fixture.repo, "pr", &"f".repeat(64)).is_err());

    let tree = git(&fixture.repo, &["rev-parse", "HEAD^{tree}"]);
    let blob = git(&fixture.repo, &["rev-parse", "HEAD:tracked.txt"]);
    git(
        &fixture.repo,
        &["tag", "-a", "annotated", "-m", "annotated", &fixture.base],
    );
    let tag = git(&fixture.repo, &["rev-parse", "annotated"]);
    for bad in [tree, blob, tag] {
        assert!(
            refresh_pr_checkout(&fixture.repo, "pr", &bad).is_err(),
            "expected error for non-commit object {bad}"
        );
    }

    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        git(&fixture.repo, &["symbolic-ref", "--short", "HEAD"]),
        "pr"
    );
    assert_eq!(
        git(&fixture.repo, &["rev-parse", "refs/heads/pr"]),
        fixture.base
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "base\n"
    );
    assert!(!fixture.repo.join("added.txt").exists());

    assert!(!refresh_pr_checkout(&fixture.repo, "other", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert_eq!(
        git(&fixture.repo, &["symbolic-ref", "--short", "HEAD"]),
        "pr"
    );
    assert!(!fixture.repo.join("added.txt").exists());

    git(
        &fixture.repo,
        &["checkout", "-q", "-b", "alias-at-target", &fixture.target],
    );
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        git(&fixture.repo, &["symbolic-ref", "--short", "HEAD"]),
        "alias-at-target"
    );
    assert_eq!(
        git(&fixture.repo, &["rev-parse", "refs/heads/pr"]),
        fixture.base
    );
    git(&fixture.repo, &["checkout", "-q", "pr"]);
    assert!(!fixture.repo.join("added.txt").exists());

    git(
        &fixture.repo,
        &["checkout", "-q", "--detach", &fixture.base],
    );
    assert!(!refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert!(!git_ok(&fixture.repo, &["symbolic-ref", "--quiet", "HEAD"]));
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert!(!fixture.repo.join("added.txt").exists());
    git(&fixture.repo, &["checkout", "-q", "pr"]);

    assert!(!refresh_pr_checkout(&fixture.repo, "alias-at-target", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.base);
    assert!(!fixture.repo.join("added.txt").exists());

    assert!(refresh_pr_checkout(&fixture.repo, "pr", &fixture.target).unwrap());
    assert_eq!(git(&fixture.repo, &["rev-parse", "HEAD"]), fixture.target);
    assert_eq!(
        fs::read_to_string(fixture.repo.join("tracked.txt")).unwrap(),
        "target\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.repo.join("added.txt")).unwrap(),
        "added\n"
    );
}
