use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_contracts::{RunId, ThreadId};
use cgear_workspace::{
    capture_baseline_checkpoint, capture_checkpoint, diff_thread_repositories,
    discover_nested_git_repositories,
};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("cgear-cp-diff-{label}-{}", uuid::Uuid::new_v4()));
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

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {:?}: {error}", args));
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
}

fn write_and_commit(dir: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (rel, content) in files {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write file");
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
    git(dir, &["rev-parse", "HEAD"])
}

fn write_file(dir: &Path, relative: &str, content: &str) {
    let path = dir.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent");
    }
    fs::write(path, content).expect("write file");
}

#[test]
fn diff_thread_repositories_returns_turn_ranges_and_split_repository_patches() {
    let temp = TestDir::new("ranges");
    let root = temp.join("workspace");
    let alpha = root.join("packages/alpha");
    let beta = root.join("packages/beta");
    init_repo(&root);
    write_and_commit(&root, &[("root.txt", "root base\n")], "root base");
    init_repo(&alpha);
    write_and_commit(&alpha, &[("a.txt", "alpha base\n")], "alpha base");
    init_repo(&beta);
    write_and_commit(&beta, &[("b.txt", "beta base\n")], "beta base");

    let tid = ThreadId::new("thread_checkpoint_diff_ranges");
    let r1 = RunId::new("run_1");
    let r2 = RunId::new("run_2");
    capture_baseline_checkpoint(&root, &tid).expect("baseline");

    write_file(&root, "root.txt", "root base\nroot turn1\n");
    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\n");
    let (cp1, _) = capture_checkpoint(&root, &tid, &r1).expect("turn 1");

    write_file(&root, "root.txt", "root base\nroot turn1\nroot turn2\n");
    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\nalpha turn2\n");
    write_file(&beta, "b.txt", "beta base\nbeta turn2\n");
    let (cp2, _) = capture_checkpoint(&root, &tid, &r2).expect("turn 2");

    let (full_diff, truncated, full_repos) =
        diff_thread_repositories(&root, &tid, None, &cp2, &cp1, false).expect("full thread");
    assert!(!truncated);
    assert!(full_diff.contains("root turn2"));
    assert!(full_diff.contains("alpha turn2"));
    assert!(full_diff.contains("beta turn2"));
    assert_eq!(
        full_repos.len(),
        3,
        "root + both nested repos: {full_repos:?}"
    );
    assert_eq!(full_repos[0].relative_path, ".");
    assert!(full_repos[0].diff.contains("root turn2"));
    assert!(!full_repos[0].diff.contains("packages/alpha"));
    assert_eq!(full_repos[1].relative_path, "packages/alpha");
    assert!(full_repos[1].diff.contains("alpha turn1"));
    assert!(full_repos[1].diff.contains("alpha turn2"));
    assert_eq!(full_repos[2].relative_path, "packages/beta");
    assert!(full_repos[2].diff.contains("beta turn2"));
    assert_eq!(
        full_repos[2].repository_path,
        fs::canonicalize(&beta).unwrap().to_string_lossy()
    );

    let (first_diff, _, first_repos) =
        diff_thread_repositories(&root, &tid, None, &cp1, &cp1, false).expect("turn 0-1");
    assert!(first_diff.contains("root turn1"));
    assert!(first_diff.contains("alpha turn1"));
    assert!(!first_diff.contains("beta turn2"));
    assert_eq!(
        first_repos
            .iter()
            .map(|repo| repo.relative_path.as_str())
            .collect::<Vec<_>>(),
        vec![".", "packages/alpha"]
    );

    let (second_diff, _, second_repos) =
        diff_thread_repositories(&root, &tid, Some(&cp1), &cp2, &cp1, false).expect("turn 1-2");
    assert!(!second_diff.contains("+root turn1"));
    assert!(!second_diff.contains("+alpha turn1"));
    assert!(second_diff.contains("root turn2"));
    assert!(second_diff.contains("alpha turn2"));
    assert!(second_diff.contains("beta turn2"));
    assert_eq!(
        second_repos
            .iter()
            .map(|repo| repo.relative_path.as_str())
            .collect::<Vec<_>>(),
        vec![".", "packages/alpha", "packages/beta"]
    );
}

#[test]
fn diff_thread_repositories_shows_new_repositories_and_errors_on_missing_refs() {
    let temp = TestDir::new("new-and-missing");
    let container = temp.join("workspace");
    fs::create_dir_all(&container).unwrap();
    let alpha = container.join("alpha");
    let beta = container.join("beta");
    init_repo(&alpha);
    write_and_commit(&alpha, &[("a.txt", "alpha base\n")], "alpha base");

    let tid = ThreadId::new("thread_checkpoint_diff_new_repo");
    let r1 = RunId::new("run_1");
    let r2 = RunId::new("run_2");
    capture_baseline_checkpoint(&container, &tid).expect("baseline");

    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\n");
    let (cp1, _) = capture_checkpoint(&container, &tid, &r1).expect("turn 1");

    // The nested repository beta is created during turn 2.
    init_repo(&beta);
    write_and_commit(&beta, &[("new.txt", "beta created\n")], "beta initial");
    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\nalpha turn2\n");
    let (cp2, _) = capture_checkpoint(&container, &tid, &r2).expect("turn 2");

    let (full_diff, _, full_repos) =
        diff_thread_repositories(&container, &tid, None, &cp2, &cp1, false).expect("full thread");
    assert!(full_diff.contains("alpha turn2"));
    assert!(full_diff.contains("beta created"));
    assert_eq!(
        full_repos
            .iter()
            .map(|repo| repo.relative_path.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha", "beta"]
    );
    assert!(full_repos[1].diff.contains("beta created"));

    let (range_diff, _, range_repos) =
        diff_thread_repositories(&container, &tid, Some(&cp1), &cp2, &cp1, false)
            .expect("turn 1-2");
    assert!(range_diff.contains("alpha turn2"));
    assert!(range_diff.contains("beta created"));
    assert_eq!(range_repos.len(), 2);

    // A repository created after the requested range did not exist in that range and is skipped.
    let (old_diff, _, old_repos) =
        diff_thread_repositories(&container, &tid, None, &cp1, &cp1, false).expect("turn 0-1");
    assert!(old_diff.contains("alpha turn1"));
    assert!(!old_diff.contains("beta created"));
    assert_eq!(
        old_repos
            .iter()
            .map(|repo| repo.relative_path.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha"]
    );

    // Deleting a checkpoint ref from a repository that was tracked in the range must fail loudly
    // rather than silently omitting that repository's changes.
    let cp1_sha = git(&alpha, &["rev-parse", &cp1]);
    git(&alpha, &["update-ref", "-d", &cp1]);
    let missing_from = diff_thread_repositories(&container, &tid, Some(&cp1), &cp2, &cp1, false)
        .expect_err("missing from checkpoint ref should fail");
    let message = missing_from.to_string();
    assert!(message.contains("alpha"), "missing repo context: {message}");
    assert!(
        message.contains("checkpoint ref") && message.contains("does not exist"),
        "unexpected error: {message}"
    );

    git(&alpha, &["update-ref", &cp1, &cp1_sha]);
    let cp2_sha = git(&alpha, &["rev-parse", &cp2]);
    git(&alpha, &["update-ref", "-d", &cp2]);
    let missing_to = diff_thread_repositories(&container, &tid, Some(&cp1), &cp2, &cp1, false)
        .expect_err("missing to checkpoint ref should fail");
    let message = missing_to.to_string();
    assert!(message.contains("alpha"), "missing repo context: {message}");
    assert!(
        message.contains("checkpoint ref") && message.contains("does not exist"),
        "unexpected error: {message}"
    );
    git(&alpha, &["update-ref", &cp2, &cp2_sha]);
}

#[test]
fn nested_repository_discovery_is_not_limited_to_six_levels() {
    let temp = TestDir::new("deep");
    let root = temp.join("workspace");
    init_repo(&root);
    write_and_commit(&root, &[("root.txt", "root\n")], "root");
    let deep = root.join("a/b/c/d/e/f/g/deep");
    init_repo(&deep);
    write_and_commit(&deep, &[("deep.txt", "deep base\n")], "deep base");

    let discovered = discover_nested_git_repositories(&root).unwrap();
    assert!(
        discovered
            .iter()
            .any(|(path, relative)| path == &fs::canonicalize(&deep).unwrap()
                && relative == "a/b/c/d/e/f/g/deep"),
        "deep nested repository was not discovered: {discovered:?}"
    );

    let tid = ThreadId::new("thread_checkpoint_diff_deep");
    capture_baseline_checkpoint(&root, &tid).expect("baseline");
    write_file(&deep, "deep.txt", "deep base\ndeep turn\n");
    let (cp, _) = capture_checkpoint(&root, &tid, &RunId::new("run_deep")).expect("checkpoint");
    let (diff, _, repos) =
        diff_thread_repositories(&root, &tid, None, &cp, &cp, false).expect("deep diff");
    assert!(diff.contains("deep turn"));
    assert!(
        repos
            .iter()
            .any(|repo| repo.relative_path == "a/b/c/d/e/f/g/deep"
                && repo.diff.contains("deep turn")),
        "deep repository missing from diff: {repos:?}"
    );
}

#[test]
fn rollback_checks_every_checkout_before_restoring_any_files() {
    use cgear_workspace::{check_rollback_safety, rollback_to_checkpoint};
    for root_is_git in [true, false] {
        let temp = TestDir::new("rollback");
        let root = temp.join("project");
        if root_is_git {
            init_repo(&root);
            write_and_commit(&root, &[("base", "original")], "root");
        }
        let a = root.join("a");
        let b = root.join("b");
        for repo in [&a, &b] {
            init_repo(repo);
            write_and_commit(repo, &[("tracked", "original")], "base");
        }
        let tid = ThreadId::new("multi");
        let (reference, _) = capture_checkpoint(&root, &tid, &RunId::new("one")).unwrap();
        for repo in [&a, &b] {
            write_file(repo, "tracked", "later");
        }
        if root_is_git {
            write_file(&root, "base", "later");
        }
        let assert_blocked = || {
            let safety = check_rollback_safety(&root, &reference).unwrap();
            assert!(!safety.safe, "{safety:?}");
            assert!(rollback_to_checkpoint(&root, &reference).is_err());
            assert_eq!(fs::read_to_string(a.join("tracked")).unwrap(), "later");
            if root_is_git {
                assert_eq!(fs::read_to_string(root.join("base")).unwrap(), "later");
            }
        };
        write_file(&b, ".git/index.lock", "");
        assert_blocked();
        fs::remove_file(b.join(".git/index.lock")).unwrap();
        fs::rename(&b, temp.join("moved")).unwrap();
        assert_blocked();
        let err =
            diff_thread_repositories(&root, &tid, None, &reference, &reference, false).unwrap_err();
        assert!(err.to_string().contains("repository b"), "{err}");
        fs::rename(temp.join("moved"), &b).unwrap();
        let original = git(&b, &["rev-parse", &reference]);
        git(&b, &["update-ref", "-d", &reference]);
        assert_blocked();
        git(&b, &["update-ref", &reference, "HEAD"]);
        assert_blocked();
        git(&b, &["update-ref", &reference, &original]);
        let safety = check_rollback_safety(&root, &reference).unwrap();
        assert!(safety.safe, "{safety:?}");
        assert!(safety.dirty_files.contains(&"b/tracked".to_owned()));
        rollback_to_checkpoint(&root, &reference).unwrap();
        for repo in [&a, &b] {
            assert_eq!(
                fs::read_to_string(repo.join("tracked")).unwrap(),
                "original"
            );
        }
        if root_is_git {
            assert_eq!(fs::read_to_string(root.join("base")).unwrap(), "original");
        }
    }
}

#[test]
fn broken_nested_checkout_cannot_be_silently_omitted() {
    let temp = TestDir::new("broken");
    let root = temp.join("project");
    init_repo(&root);
    write_and_commit(&root, &[(".gitignore", "/broken/\n")], "root");
    write_file(&root, "broken/.git", "gitdir: missing");
    let tid = ThreadId::new("capture");
    assert!(capture_baseline_checkpoint(&root, &tid).is_err());
    assert!(capture_checkpoint(&root, &tid, &RunId::new("one")).is_err());
}

#[test]
fn mixed_batches_and_reclassified_ignored_files() {
    use cgear_workspace::{check_rollback_safety, rollback_to_checkpoint};
    let temp = TestDir::new("mixed");
    let root = temp.join("project");
    let a = root.join("a");
    let b = root.join("b");
    for repo in [&a, &b] {
        init_repo(repo);
        write_and_commit(repo, &[("tracked", "original")], "base");
    }
    let tid = ThreadId::new("multi");
    let run = RunId::new("one");
    let (reference, _) = capture_checkpoint(&root, &tid, &run).unwrap();
    let old = git(&b, &["rev-parse", &reference]);
    capture_checkpoint(&root, &tid, &run).unwrap();
    let new = git(&b, &["rev-parse", &reference]);
    git(&b, &["update-ref", &reference, &old]);
    write_file(&a, ".gitignore", "local-only\n");
    write_file(&a, "local-only", "retain");
    write_file(&a, "extra", "remove");
    assert!(!check_rollback_safety(&root, &reference).unwrap().safe);
    assert!(rollback_to_checkpoint(&root, &reference).is_err());
    assert!(diff_thread_repositories(&root, &tid, None, &reference, &reference, false).is_err());
    assert!(a.join("extra").exists());
    git(&b, &["update-ref", &reference, &new]);
    rollback_to_checkpoint(&root, &reference).unwrap();
    assert!(!a.join("extra").exists());
    assert_eq!(fs::read_to_string(a.join("local-only")).unwrap(), "retain");
}

#[test]
fn outer_tree_cannot_overwrite_files_owned_by_a_nested_checkout() {
    use cgear_workspace::{check_rollback_safety, rollback_to_checkpoint};
    let temp = TestDir::new("overlap");
    let root = temp.join("project");
    let child = root.join("child");
    init_repo(&root);
    write_and_commit(&root, &[("child/shared", "initial")], "root");
    init_repo(&child);
    write_and_commit(&child, &[("shared", "initial")], "child");
    let (reference, _) =
        capture_checkpoint(&root, &ThreadId::new("multi"), &RunId::new("one")).unwrap();
    write_file(&child, "shared", "later");
    let safety = check_rollback_safety(&root, &reference).unwrap();
    assert!(!safety.safe);
    assert!(
        safety
            .reason
            .unwrap()
            .contains("overlaps nested repository")
    );
    assert!(rollback_to_checkpoint(&root, &reference).is_err());
    assert_eq!(fs::read_to_string(child.join("shared")).unwrap(), "later");
}
