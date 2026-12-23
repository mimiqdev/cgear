use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_contracts::{RunId, ThreadId};
use cgear_workspace::{capture_checkpoint, rollback_to_checkpoint};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "cgear-cp-recovery-{label}-{}",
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

fn write_file(dir: &Path, relative: &str, content: &str) {
    let path = dir.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent");
    }
    fs::write(path, content).expect("write file");
}

fn write_and_commit(dir: &Path, files: &[(&str, &str)], message: &str) {
    for (relative, content) in files {
        write_file(dir, relative, content);
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
}

fn write_script(path: &Path, body: &str) {
    fs::write(path, body).expect("write script");
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod script");
}

fn configure_smudge_filter(repo: &Path, name: &str, script: &Path) {
    git(repo, &["config", &format!("filter.{name}.clean"), "cat"]);
    git(
        repo,
        &[
            "config",
            &format!("filter.{name}.smudge"),
            script.to_string_lossy().as_ref(),
        ],
    );
    git(
        repo,
        &["config", &format!("filter.{name}.required"), "true"],
    );
}

fn pre_rewind_refs(repo: &Path) -> String {
    git(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/cgear/checkpoints-pre-rewind",
        ],
    )
}

#[test]
fn multi_repo_rollback_failure_reverts_every_restored_checkout() {
    let temp = TestDir::new("partial");
    let root = temp.join("project");
    init_repo(&root);
    write_and_commit(&root, &[("root.txt", "root target\n")], "root base");

    let a = root.join("a");
    init_repo(&a);
    write_and_commit(
        &a,
        &[
            (".gitignore", "ignored.log\n"),
            ("tracked", "a target\n"),
            ("other", "a target other\n"),
        ],
        "a base",
    );

    let b = root.join("b");
    init_repo(&b);
    write_and_commit(
        &b,
        &[
            (".gitattributes", "tracked filter=inject\n"),
            ("tracked", "target content\n"),
            ("other", "b target other\n"),
        ],
        "b base",
    );

    let script = temp.join("fail-target.sh");
    write_script(
        &script,
        r#"#!/bin/sh
content=$(cat)
if [ "$content" = "target content" ]; then
  exit 1
fi
printf '%s\n' "$content"
"#,
    );
    configure_smudge_filter(&b, "inject", &script);

    let tid = ThreadId::new("recovery_partial");
    let (reference, _) =
        capture_checkpoint(&root, &tid, &RunId::new("run_one")).expect("checkpoint");

    write_file(&root, "root.txt", "root later\n");
    write_file(&a, "tracked", "staged only");
    git(&a, &["add", "tracked"]);
    write_file(&a, "tracked", "a later\n");
    write_file(&a, "other", "a later other\n");
    write_file(&a, "note.txt", "a untracked\n");
    write_file(&a, "ignored.log", "keep ignored\n");
    write_file(&b, "tracked", "later content\n");
    write_file(&b, "other", "b later other\n");
    write_file(&b, "note.txt", "b untracked\n");

    let staged = git(&a, &["write-tree"]);
    let error = rollback_to_checkpoint(&root, &reference).expect_err("smudge failure");
    assert_eq!(git(&a, &["write-tree"]), staged);
    assert_eq!(git(&a, &["show", ":tracked"]), "staged only");
    assert_eq!(
        git(&a, &["status", "--porcelain", "--", "note.txt"]),
        "?? note.txt"
    );
    let message = format!("{error:#}");
    assert!(message.contains("failed to restore"), "{message}");
    assert!(message.contains("smudge filter"), "{message}");
    assert!(
        !message.contains("recovery incomplete"),
        "failed rollback should recover cleanly: {message}"
    );

    assert_eq!(
        fs::read_to_string(root.join("root.txt")).unwrap(),
        "root later\n"
    );
    assert_eq!(fs::read_to_string(a.join("tracked")).unwrap(), "a later\n");
    assert_eq!(
        fs::read_to_string(a.join("other")).unwrap(),
        "a later other\n"
    );
    assert_eq!(
        fs::read_to_string(a.join("note.txt")).unwrap(),
        "a untracked\n"
    );
    assert_eq!(
        fs::read_to_string(a.join("ignored.log")).unwrap(),
        "keep ignored\n"
    );
    assert_eq!(
        fs::read_to_string(b.join("tracked")).unwrap(),
        "later content\n"
    );
    assert_eq!(
        fs::read_to_string(b.join("other")).unwrap(),
        "b later other\n"
    );
    assert_eq!(
        fs::read_to_string(b.join("note.txt")).unwrap(),
        "b untracked\n"
    );
    for repo in [&root, &a, &b] {
        assert!(
            pre_rewind_refs(repo).is_empty(),
            "recovered rollback left a pre-rewind ref in {}",
            repo.display()
        );
    }
}

#[test]
fn failed_rollback_recovery_preserves_concurrent_edits_and_unsaved_files() {
    let temp = TestDir::new("concurrent-recovery");
    let root = temp.join("project");
    fs::create_dir_all(&root).expect("create root");
    let a = root.join("a");
    let b = root.join("b");
    init_repo(&a);
    write_and_commit(
        &a,
        &[("tracked", "a target\n"), ("other", "a target other\n")],
        "a base",
    );
    init_repo(&b);
    write_and_commit(
        &b,
        &[
            (".gitattributes", "tracked filter=inject\n"),
            ("tracked", "b target\n"),
        ],
        "b base",
    );

    let script = temp.join("edit-during-failure.sh");
    write_script(
        &script,
        &format!(
            r#"#!/bin/sh
content=$(cat)
if [ "$content" = "b target" ]; then
  printf 'concurrent edit\n' > '{}'
  printf 'concurrent new\n' > '{}'
  exit 1
fi
printf '%s\n' "$content"
"#,
            a.join("tracked").display(),
            a.join("concurrent.txt").display(),
        ),
    );
    configure_smudge_filter(&b, "inject", &script);

    let tid = ThreadId::new("recovery_concurrent");
    let (reference, _) =
        capture_checkpoint(&root, &tid, &RunId::new("run_one")).expect("checkpoint");

    write_file(&a, "tracked", "a later\n");
    write_file(&a, "other", "a later other\n");
    write_file(&b, "tracked", "b later\n");
    write_file(&b, "note.txt", "b untracked\n");

    let error = rollback_to_checkpoint(&root, &reference).expect_err("smudge failure");
    let message = format!("{error:#}");
    assert!(message.contains("failed to restore"), "{message}");
    assert!(
        !message.contains("recovery incomplete"),
        "recovery should keep concurrent edits and restore the rest: {message}"
    );

    assert_eq!(
        fs::read_to_string(a.join("tracked")).unwrap(),
        "concurrent edit\n"
    );
    assert_eq!(
        fs::read_to_string(a.join("other")).unwrap(),
        "a later other\n"
    );
    assert_eq!(
        fs::read_to_string(a.join("concurrent.txt")).unwrap(),
        "concurrent new\n"
    );
    assert_eq!(fs::read_to_string(b.join("tracked")).unwrap(), "b later\n");
    assert_eq!(
        fs::read_to_string(b.join("note.txt")).unwrap(),
        "b untracked\n"
    );
    for repo in [&a, &b] {
        assert!(
            pre_rewind_refs(repo).is_empty(),
            "recovered rollback left a pre-rewind ref in {}",
            repo.display()
        );
    }
}

#[test]
fn rollback_refuses_to_overwrite_a_checkout_changed_during_execution() {
    check_sibling_change(false);
}

#[test]
fn rollback_preserves_index_only_change_in_next_checkout() {
    check_sibling_change(true);
}

fn check_sibling_change(index_only: bool) {
    let temp = TestDir::new("pre-write-concurrent");
    let root = temp.join("project");
    fs::create_dir_all(&root).expect("create root");
    let a = root.join("a");
    let b = root.join("b");
    init_repo(&a);
    write_and_commit(
        &a,
        &[
            (".gitattributes", "tracked filter=inject\n"),
            ("tracked", "a target\n"),
            ("other", "a target other\n"),
        ],
        "a base",
    );
    init_repo(&b);
    write_and_commit(
        &b,
        &[("tracked", "b target\n"), ("other", "b target other\n")],
        "b base",
    );

    let script = temp.join("edit-sibling.sh");
    write_script(
        &script,
        &format!(
            r#"#!/bin/sh
content=$(cat)
if [ "$content" = "a target" ]; then
  {}
fi
printf '%s\n' "$content"
"#,
            if index_only {
                format!(
                    "unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_PREFIX; git -C '{}' add tracked || exit 1",
                    b.display()
                )
            } else {
                format!(
                    r"printf 'concurrent edit\n' > '{}'",
                    b.join("tracked").display()
                )
            },
        ),
    );
    configure_smudge_filter(&a, "inject", &script);

    let tid = ThreadId::new("recovery_pre_write");
    let (reference, _) =
        capture_checkpoint(&root, &tid, &RunId::new("run_one")).expect("checkpoint");

    write_file(&a, "tracked", "a later\n");
    write_file(&a, "other", "a later other\n");
    write_file(&b, "tracked", "b later\n");
    write_file(&b, "other", "b later other\n");

    let error = rollback_to_checkpoint(&root, &reference).expect_err("concurrent change");
    let message = format!("{error:#}");
    assert!(
        message.contains("refusing to overwrite concurrent changes"),
        "{message}"
    );
    assert!(message.contains("b"), "{message}");
    if index_only {
        assert!(message.contains("index changed"), "{message}");
        assert_eq!(git(&b, &["show", ":tracked"]), "b later");
    }

    assert_eq!(fs::read_to_string(a.join("tracked")).unwrap(), "a later\n");
    assert_eq!(
        fs::read_to_string(a.join("other")).unwrap(),
        "a later other\n"
    );
    assert_eq!(
        fs::read_to_string(b.join("tracked")).unwrap(),
        if index_only {
            "b later\n"
        } else {
            "concurrent edit\n"
        }
    );
    assert_eq!(
        fs::read_to_string(b.join("other")).unwrap(),
        "b later other\n"
    );
    for repo in [&a, &b] {
        assert!(
            pre_rewind_refs(repo).is_empty(),
            "aborted rollback left a pre-rewind ref in {}",
            repo.display()
        );
    }
}

#[test]
fn unrecovered_pre_rewind_snapshot_is_kept_as_recovery_evidence() {
    let temp = TestDir::new("unrecovered");
    let root = temp.join("project");
    fs::create_dir_all(&root).expect("create root");
    let a = root.join("a");
    let b = root.join("b");
    init_repo(&a);
    write_and_commit(&a, &[("tracked", "a target\n")], "a base");
    init_repo(&b);
    write_and_commit(
        &b,
        &[
            (".gitattributes", "tracked filter=inject\n"),
            ("tracked", "target content\n"),
        ],
        "b base",
    );

    let script = temp.join("fail-all.sh");
    write_script(&script, "#!/bin/sh\nexit 1\n");
    configure_smudge_filter(&b, "inject", &script);

    let tid = ThreadId::new("recovery_unrecovered");
    let (reference, _) =
        capture_checkpoint(&root, &tid, &RunId::new("run_one")).expect("checkpoint");

    write_file(&a, "tracked", "a later\n");
    write_file(&b, "tracked", "b later\n");
    write_file(&b, "note.txt", "b untracked\n");

    let error = rollback_to_checkpoint(&root, &reference).expect_err("smudge failure");
    let message = format!("{error:#}");
    assert!(
        message.contains("rollback recovery incomplete"),
        "{message}"
    );
    assert!(
        message.contains("pre-rewind snapshot")
            && message.contains("refs/cgear/checkpoints-pre-rewind/"),
        "{message}"
    );

    assert_eq!(fs::read_to_string(a.join("tracked")).unwrap(), "a later\n");
    assert!(pre_rewind_refs(&a).is_empty());
    let refs = pre_rewind_refs(&b);
    let recovery_ref = refs.lines().next().expect("kept recovery ref");
    assert_eq!(
        git(&b, &["show", &format!("{recovery_ref}:tracked")]),
        "b later"
    );
    assert_eq!(
        git(&b, &["show", &format!("{recovery_ref}:note.txt")]),
        "b untracked"
    );
    assert_eq!(
        git(&b, &["rev-parse", &format!("{recovery_ref}^1^{{tree}}")]),
        git(&b, &["rev-parse", "HEAD^{tree}"])
    );
    let target_sha = git(&b, &["rev-parse", &reference]);
    assert_ne!(
        git(&b, &["rev-parse", recovery_ref]),
        target_sha,
        "kept recovery ref should point at the pre-rewind snapshot, not the target checkpoint"
    );
}
