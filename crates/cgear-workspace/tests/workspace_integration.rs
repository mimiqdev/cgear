use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use cgear_contracts::{
    FileWriteRequest, GitActionErrorKind, GitDiffScope, GitRefKind, HandoffWorkspaceBundle, RunId,
    TerminalCreateRequest, ThreadId, WorkspaceBackend, WorkspaceBackendKind, WorkspaceMode,
};
use cgear_workspace::{
    GitWorktreeBackend, PtyEvent, PtyManager, apply_handoff_bundle,
    branch_name_for_thread, browse_directory, capture_baseline_checkpoint, capture_checkpoint,
    check_rollback_safety, checkpoint_base_ref, classify_git_error, diff_checkpoint_refs,
    diff_thread_repositories, discover_nested_git_repositories, discover_project_scripts,
    inspect_checkpoint_evidence,
    export_handoff_bundle, git_checkout_branch, git_commit, git_diff_scoped, git_discard_file,
    git_file_diff, git_init, git_list_branch_commits, git_list_branches,
    git_list_branches_filtered, git_list_branches_paged, git_pull, git_push, git_stage_file,
    git_status, git_unstage_file, list_entries, list_ignored_files, read_file, resolve_safe_path,
    rollback_to_checkpoint, search_file_entries, search_files, search_files_advanced,
    search_files_content, search_files_with_options, summarize_handoff_workspace, write_file,
};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-ws-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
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

#[tokio::test]
async fn worktree_backend_creates_and_removes_isolated_worktree() {
    let temp = TestDir::new("worktree");
    let repo = temp.join("repo");
    init_repo(&repo);
    let head = write_and_commit(&repo, &[("README.md", "hello\n")], "initial");

    let worktrees_root = temp.join("worktrees");
    let backend = GitWorktreeBackend::new(worktrees_root.clone());
    let thread_id = ThreadId::new("thread_worktree01");

    let binding = backend
        .prepare_worktree(&repo.to_string_lossy(), &thread_id, None, None)
        .await
        .expect("prepare worktree");
    assert_eq!(binding.mode, WorkspaceMode::Worktree);
    assert_eq!(binding.backend, WorkspaceBackendKind::GitWorktree);
    assert_eq!(binding.branch, Some(branch_name_for_thread(&thread_id)));
    assert_eq!(binding.base_commit.as_deref(), Some(head.as_str()));
    let worktree_dir = PathBuf::from(&binding.root_path);
    assert!(worktree_dir.join("README.md").exists());
    assert!(worktree_dir.starts_with(worktrees_root.canonicalize().unwrap()));

    // The main checkout stays completely untouched.
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    fs::write(worktree_dir.join("isolated.txt"), "worktree only\n").unwrap();
    assert!(!repo.join("isolated.txt").exists());
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);

    let inspected = backend
        .inspect_workspace(&binding.root_path)
        .await
        .expect("inspect workspace");
    assert_eq!(inspected.mode, WorkspaceMode::Worktree);
    assert_eq!(inspected.branch, binding.branch);
    assert_eq!(inspected.base_commit.as_deref(), Some(head.as_str()));

    backend
        .remove_worktree(&binding)
        .await
        .expect("remove worktree");
    assert!(!worktree_dir.exists());
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
}

#[test]
fn filesystem_read_write_conflict_and_jail() {
    let temp = TestDir::new("fs");
    let root = temp.join("root");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(root.join("node_modules")).unwrap();
    fs::create_dir_all(root.join("target")).unwrap();
    fs::write(root.join(".git/config"), "[core]\n").unwrap();
    fs::write(root.join("node_modules/pkg.js"), "module.exports = 1;\n").unwrap();
    fs::write(root.join("target/artifact"), "build\n").unwrap();
    fs::write(root.join("src/nested.txt"), "first line\nsecond line\n").unwrap();

    let outside = temp.join("outside.txt");
    fs::write(&outside, "top secret\n").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("escape_link")).unwrap();
    std::os::unix::fs::symlink(temp.path(), root.join("escape_dir")).unwrap();

    let entries = list_entries(&root, "").expect("list root");
    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert!(!names.contains(&".git"));
    assert!(!names.contains(&"node_modules"));
    assert!(!names.contains(&"target"));
    assert!(entries.iter().any(|entry| entry.path == "src" && entry.is_dir));

    let initial = read_file(&root, "src/nested.txt").expect("read initial");
    assert_eq!(initial.path, "src/nested.txt");
    assert!(!initial.binary);
    assert_eq!(initial.content, "first line\nsecond line\n");
    assert_eq!(initial.size_bytes, 23);

    let conflict = write_file(
        &root,
        FileWriteRequest {
            path: "src/nested.txt".into(),
            content: "overwritten\n".into(),
            create_only: false,
            if_revisions: Some(vec!["deadbeef".into()]),
        },
    )
    .expect("conflict result");
    assert!(conflict.conflict);
    assert_eq!(conflict.sha256, initial.sha256);
    assert_eq!(conflict.disk_content.as_deref(), Some(initial.content.as_str()));
    assert_eq!(
        fs::read_to_string(root.join("src/nested.txt")).unwrap(),
        "first line\nsecond line\n"
    );

    let success = write_file(
        &root,
        FileWriteRequest {
            path: "src/nested.txt".into(),
            content: "updated text\n".into(),
            create_only: false,
            if_revisions: Some(vec![initial.sha256.clone()]),
        },
    )
    .expect("write with expected sha");
    assert!(!success.conflict);
    assert_ne!(success.sha256, initial.sha256);
    let reread = read_file(&root, "src/nested.txt").expect("reread");
    assert_eq!(reread.content, "updated text\n");
    assert_eq!(reread.sha256, success.sha256);

    let created = write_file(
        &root,
        FileWriteRequest {
            path: "docs/new.md".into(),
            content: "Needle in a NEW file\n".into(),
            create_only: false,
            if_revisions: None,
        },
    )
    .expect("create nested file");
    assert!(!created.conflict);
    assert!(root.join("docs/new.md").exists());

    // Path traversal and symlink escapes are rejected.
    assert!(read_file(&root, "../outside.txt").is_err());
    assert!(read_file(&root, "escape_link").is_err());
    assert!(resolve_safe_path(&root, "../outside.txt").is_err());
    assert!(resolve_safe_path(&root, "escape_dir/outside.txt").is_err());
    assert!(
        write_file(
            &root,
            FileWriteRequest {
                path: "escape_link".into(),
                content: "pwned\n".into(),
                create_only: false,
                if_revisions: None,
            },
        )
        .is_err()
    );
    assert!(
        write_file(
            &root,
            FileWriteRequest {
                path: "escape_dir/pwned.txt".into(),
                content: "pwned\n".into(),
                create_only: false,
                if_revisions: None,
            },
        )
        .is_err()
    );
    assert_eq!(fs::read_to_string(&outside).unwrap(), "top secret\n");
    assert!(!temp.join("pwned.txt").exists());

    // Bounded case-insensitive search.
    fs::write(root.join("src/other.txt"), "nothing here\nneedle lower case\n").unwrap();
    let matches = search_files(&root, "NEEDLE", 10).expect("search");
    assert!(matches.iter().any(|m| m.path == "docs/new.md" && m.line == 1));
    assert!(matches.iter().any(|m| m.path == "src/other.txt" && m.line == 2));
    let bounded = search_files(&root, "needle", 1).expect("bounded search");
    assert_eq!(bounded.len(), 1);
}

#[test]
fn vcs_operations_and_checkpoint_rollback() {
    let temp = TestDir::new("vcs");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(
        &repo,
        &[("a.txt", "one\n"), ("b.txt", "two\n")],
        "initial commit",
    );

    let status = git_status(&repo).expect("status clean");
    assert_eq!(status.head_commit.as_deref(), Some(base.as_str()));
    assert!(status.branch.is_some());
    assert!(status.entries.is_empty());

    fs::write(repo.join("a.txt"), "one modified\n").unwrap();
    fs::write(repo.join("u.txt"), "untracked payload\n").unwrap();

    let status = git_status(&repo).expect("status dirty");
    let a_entry = status
        .entries
        .iter()
        .find(|entry| entry.path == "a.txt")
        .expect("a.txt entry");
    assert!(!a_entry.staged);
    assert!(a_entry.unstaged);
    let u_entry = status
        .entries
        .iter()
        .find(|entry| entry.path == "u.txt")
        .expect("u.txt entry");
    assert!(!u_entry.staged);

    let unstaged = git_file_diff(&repo, "a.txt", false).expect("unstaged diff");
    assert!(!unstaged.staged);
    assert!(!unstaged.binary);
    assert!(!unstaged.truncated);
    assert!(unstaged.patch.contains("-one"));
    assert!(unstaged.patch.contains("+one modified"));

    let preview = git_file_diff(&repo, "u.txt", false).expect("untracked preview");
    assert!(!preview.staged);
    assert!(preview.patch.contains("new file mode"));
    assert!(preview.patch.contains("+untracked payload"));

    fs::write(repo.join("binary.dat"), [0u8, 1, 2, 3, 4, 5]).unwrap();
    let binary_diff = git_file_diff(&repo, "binary.dat", false).expect("binary preview");
    assert!(binary_diff.binary);
    assert!(!binary_diff.truncated);

    fs::write(repo.join("large.txt"), "0123456789abcdef\n".repeat(40_000)).unwrap();
    let medium = git_file_diff(&repo, "large.txt", false).expect("single file preview");
    assert!(!medium.truncated && medium.patch.len() > cgear_workspace::MAX_DIFF_PATCH_BYTES);
    fs::write(repo.join("large.txt"), "0123456789abcdef\n".repeat(80_000)).unwrap();
    let large_diff = git_file_diff(&repo, "large.txt", false).expect("large preview");
    assert!(large_diff.truncated);
    assert!(large_diff.patch.len() <= cgear_workspace::vcs::MAX_FILE_PATCH_BYTES);
    assert!(large_diff.patch.contains("[truncated]"));
    fs::remove_file(repo.join("binary.dat")).unwrap();
    fs::remove_file(repo.join("large.txt")).unwrap();

    assert!(git_stage_file(&repo, "../outside.txt").is_err());

    git_stage_file(&repo, "a.txt").expect("stage a.txt");
    let status = git_status(&repo).expect("status staged");
    let a_entry = status
        .entries
        .iter()
        .find(|entry| entry.path == "a.txt")
        .expect("a.txt staged entry");
    assert!(a_entry.staged);
    assert!(!a_entry.unstaged);
    let staged_diff = git_file_diff(&repo, "a.txt", true).expect("staged diff");
    assert!(staged_diff.staged);
    assert!(staged_diff.patch.contains("+one modified"));

    git_unstage_file(&repo, "a.txt").expect("unstage a.txt");
    let status = git_status(&repo).expect("status unstaged again");
    let a_entry = status
        .entries
        .iter()
        .find(|entry| entry.path == "a.txt")
        .expect("a.txt unstaged entry");
    assert!(!a_entry.staged);
    assert!(a_entry.unstaged);

    git_stage_file(&repo, "a.txt").expect("restage a.txt");
    let commit = git_commit(&repo, "feat: modify a").expect("commit");
    assert_ne!(commit.commit_sha, base);
    assert_eq!(commit.summary, "feat: modify a");
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), commit.commit_sha);

    // --- Checkpoint capture and rollback ---
    let thread_id = ThreadId::new("thread_cp");
    let run_id = RunId::new("run_cp1");

    fs::write(repo.join("b.txt"), "two staged\n").unwrap();
    git_stage_file(&repo, "b.txt").expect("stage b.txt");
    fs::write(repo.join("a.txt"), "checkpoint a\n").unwrap();
    fs::write(repo.join("keep.txt"), "keep me\n").unwrap();

    let head_before = git(&repo, &["rev-parse", "HEAD"]);
    let cached_before = git(&repo, &["diff", "--cached"]);

    let (git_ref, tree_sha) =
        capture_checkpoint(&repo, &thread_id, &run_id).expect("capture checkpoint");
    assert_eq!(
        git_ref,
        format!("refs/cgear/checkpoints/{thread_id}/{run_id}")
    );
    assert_eq!(
        git(&repo, &["rev-parse", &format!("{git_ref}^{{tree}}")]),
        tree_sha
    );
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(git(&repo, &["diff", "--cached"]), cached_before);

    let safety = check_rollback_safety(&repo, &git_ref).expect("safety");
    assert!(safety.safe);
    for expected in ["a.txt", "b.txt", "keep.txt", "u.txt"] {
        assert!(
            safety.dirty_files.iter().any(|path| path == expected),
            "expected dirty file {expected}, got {:?}",
            safety.dirty_files
        );
    }

    let missing = check_rollback_safety(&repo, "refs/cgear/checkpoints/missing/none")
        .expect("missing safety");
    assert!(!missing.safe);
    assert!(missing.reason.is_some());

    // Mutate the checkout after the checkpoint.
    fs::write(repo.join("a.txt"), "after checkpoint\n").unwrap();
    fs::write(repo.join("keep.txt"), "changed later\n").unwrap();
    fs::remove_file(repo.join("b.txt")).unwrap();
    fs::write(repo.join("extra.txt"), "not in checkpoint\n").unwrap();

    rollback_to_checkpoint(&repo, &git_ref).expect("rollback");
    assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "checkpoint a\n");
    assert_eq!(fs::read_to_string(repo.join("keep.txt")).unwrap(), "keep me\n");
    assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "two staged\n");
    assert!(!repo.join("extra.txt").exists());
    assert_eq!(
        fs::read_to_string(repo.join("u.txt")).unwrap(),
        "untracked payload\n"
    );
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head_before);
}

#[test]
fn vcs_discard_file_branches_and_checkout() {
    let temp = TestDir::new("vcs-discard-branches");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(&repo, &[("tracked.txt", "base\n")], "initial");

    let initial_branch = git_status(&repo).unwrap().branch.expect("initial branch");

    // Tracked file with staged + unstaged edits is restored and unstaged.
    fs::write(repo.join("tracked.txt"), "staged\n").unwrap();
    git_stage_file(&repo, "tracked.txt").unwrap();
    fs::write(repo.join("tracked.txt"), "unstaged after staged\n").unwrap();
    let snapshot = git_discard_file(&repo, "tracked.txt").expect("discard tracked");
    assert!(snapshot.entries.is_empty());
    assert_eq!(
        fs::read_to_string(repo.join("tracked.txt")).unwrap(),
        "base\n"
    );

    // Untracked file is removed.
    fs::write(repo.join("scratch.txt"), "temp\n").unwrap();
    assert!(
        git_status(&repo)
            .unwrap()
            .entries
            .iter()
            .any(|entry| entry.path == "scratch.txt")
    );
    let snapshot = git_discard_file(&repo, "scratch.txt").expect("discard untracked");
    assert!(!repo.join("scratch.txt").exists());
    assert!(snapshot.entries.is_empty());

    // Newly staged file is unstaged and removed.
    fs::write(repo.join("added.txt"), "new\n").unwrap();
    git_stage_file(&repo, "added.txt").unwrap();
    let snapshot = git_discard_file(&repo, "added.txt").expect("discard staged new file");
    assert!(!repo.join("added.txt").exists());
    assert!(snapshot.entries.is_empty());

    // Traversal, metadata, and symlink escapes are rejected.
    assert!(git_discard_file(&repo, "../outside.txt").is_err());
    assert!(git_discard_file(&repo, ".git/config").is_err());
    let outside = temp.join("outside.txt");
    fs::write(&outside, "keep\n").unwrap();
    std::os::unix::fs::symlink(&outside, repo.join("escape.txt")).unwrap();
    assert!(git_discard_file(&repo, "escape.txt").is_err());
    assert_eq!(fs::read_to_string(&outside).unwrap(), "keep\n");
    fs::remove_file(repo.join("escape.txt")).unwrap();

    // Untracked directories are removed unless they contain a nested .git repo.
    fs::create_dir_all(repo.join("nested").join(".git")).unwrap();
    fs::write(repo.join("nested/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
    assert!(git_discard_file(&repo, "nested").is_err());
    assert!(repo.join("nested/.git/HEAD").exists());
    fs::remove_dir_all(repo.join("nested")).unwrap();
    fs::create_dir_all(repo.join("scratch-dir")).unwrap();
    fs::write(repo.join("scratch-dir/file.txt"), "temp\n").unwrap();
    git_discard_file(&repo, "scratch-dir").expect("discard untracked dir");
    assert!(!repo.join("scratch-dir").exists());

    // Branch creation, listing, and switching back.
    let created = git_checkout_branch(&repo, "feature/discard-test", true).expect("create branch");
    assert_eq!(created.branch.as_deref(), Some("feature/discard-test"));
    let branches = git_list_branches(&repo).expect("list branches");
    assert_eq!(branches.current.as_deref(), Some("feature/discard-test"));
    let feature = branches
        .branches
        .iter()
        .find(|branch| branch.name == "feature/discard-test")
        .expect("feature branch listed");
    assert!(feature.current);
    assert!(feature.head_sha.is_some());
    let initial_info = branches
        .branches
        .iter()
        .find(|branch| branch.name == initial_branch)
        .expect("initial branch listed");
    assert!(!initial_info.current);

    let switched = git_checkout_branch(&repo, &initial_branch, false).expect("switch back");
    assert_eq!(switched.branch.as_deref(), Some(initial_branch.as_str()));
    let branches = git_list_branches(&repo).expect("list after switch");
    assert_eq!(branches.current.as_deref(), Some(initial_branch.as_str()));
    assert!(
        branches
            .branches
            .iter()
            .find(|branch| branch.name == initial_branch)
            .unwrap()
            .current
    );
    assert!(
        !branches
            .branches
            .iter()
            .find(|branch| branch.name == "feature/discard-test")
            .unwrap()
            .current
    );

    // Invalid branch names and missing branches are rejected.
    assert!(git_checkout_branch(&repo, "bad..name", true).is_err());
    assert!(git_checkout_branch(&repo, "-bad", true).is_err());
    assert!(git_checkout_branch(&repo, "missing-branch", false).is_err());
}

#[test]
fn handoff_bundle_transfers_unpushed_commits_and_dirty_edits() {
    let temp = TestDir::new("handoff");
    let remote = temp.join("origin.git");
    git(
        temp.path(),
        &["init", "--bare", "-q", &remote.to_string_lossy()],
    );

    let source = temp.join("src");
    git(
        temp.path(),
        &[
            "clone",
            "-q",
            &remote.to_string_lossy(),
            &source.to_string_lossy(),
        ],
    );
    git(&source, &["config", "user.name", "Test User"]);
    git(&source, &["config", "user.email", "test@example.com"]);

    let base_head = write_and_commit(&source, &[("app.txt", "base\n")], "base");
    git(&source, &["push", "-q", "-u", "origin", "HEAD"]);

    let unpushed_head = write_and_commit(
        &source,
        &[
            ("app.txt", "committed change\n"),
            ("committed.txt", "from unpushed commit\n"),
        ],
        "unpushed feature",
    );

    fs::write(source.join("app.txt"), "dirty working change\n").unwrap();
    fs::write(source.join("untracked.txt"), "untracked payload\n").unwrap();
    fs::create_dir_all(source.join("nested")).unwrap();
    fs::write(source.join("nested/extra.txt"), "nested payload\n").unwrap();

    let summary = summarize_handoff_workspace(&source).expect("summarize handoff");
    assert_eq!(summary.head_commit.as_deref(), Some(unpushed_head.as_str()));
    assert_eq!(summary.unpushed_commits, 1);
    assert!(summary.branch.is_some());
    assert!(summary.dirty_files.iter().any(|path| path == "app.txt"));
    assert!(summary.dirty_files.iter().any(|path| path == "untracked.txt"));
    assert!(summary.bundle_bytes_estimate.unwrap_or(0) > 0);

    let bundle = export_handoff_bundle(&source).expect("export bundle");
    assert_eq!(bundle.base_commit.as_deref(), Some(base_head.as_str()));
    assert!(bundle.branch.is_some());
    assert!(bundle.git_bundle_base64.is_some());
    let patch = bundle.dirty_patch.as_deref().expect("dirty patch present");
    assert!(patch.contains("+dirty working change"));
    let untracked_paths: Vec<&str> = bundle
        .untracked_files
        .iter()
        .map(|file| file.path.as_str())
        .collect();
    assert_eq!(untracked_paths, vec!["nested/extra.txt", "untracked.txt"]);
    assert!(bundle.total_bytes > 0);
    assert!(bundle.total_bytes <= cgear_workspace::MAX_HANDOFF_BUNDLE_BYTES);

    // Apply into a second clone of the same origin.
    let target = temp.join("target");
    git(
        temp.path(),
        &[
            "clone",
            "-q",
            &remote.to_string_lossy(),
            &target.to_string_lossy(),
        ],
    );
    git(&target, &["config", "user.name", "Test User"]);
    git(&target, &["config", "user.email", "test@example.com"]);

    let worktrees_root = temp.join("worktrees");
    let thread_id = ThreadId::new("thread_handoff1");
    let binding =
        apply_handoff_bundle(&target, &bundle, &thread_id, &worktrees_root).expect("apply bundle");
    assert_eq!(binding.mode, WorkspaceMode::Worktree);
    assert_eq!(binding.backend, WorkspaceBackendKind::GitWorktree);
    assert_eq!(binding.branch, Some(branch_name_for_thread(&thread_id)));
    assert_eq!(binding.base_commit.as_deref(), Some(unpushed_head.as_str()));

    let worktree = PathBuf::from(&binding.root_path);
    assert_eq!(
        fs::read_to_string(worktree.join("app.txt")).unwrap(),
        "dirty working change\n"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("committed.txt")).unwrap(),
        "from unpushed commit\n"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("untracked.txt")).unwrap(),
        "untracked payload\n"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("nested/extra.txt")).unwrap(),
        "nested payload\n"
    );
    assert_eq!(
        git(&worktree, &["rev-parse", "HEAD"]),
        unpushed_head
    );

    // Target's main checkout is untouched.
    assert_eq!(git(&target, &["status", "--porcelain"]), "");
    assert!(!target.join("untracked.txt").exists());
    assert!(!target.join("committed.txt").exists());

    // A failing apply cleans up the worktree and branch it created.
    let bad_bundle = HandoffWorkspaceBundle {
        dirty_patch: Some("this is not a valid patch\n".into()),
        ..bundle.clone()
    };
    let bad_thread = ThreadId::new("thread_badhandoff");
    let bad_branch = branch_name_for_thread(&bad_thread);
    let worktree_list_before = git(&target, &["worktree", "list", "--porcelain"]);
    let error = apply_handoff_bundle(&target, &bad_bundle, &bad_thread, &worktrees_root)
        .expect_err("invalid patch must fail");
    assert!(error.to_string().contains("patch"), "unexpected error: {error}");
    assert!(!worktrees_root.join(bad_thread.as_str()).exists());
    assert_eq!(
        git(&target, &["branch", "--list", &bad_branch]),
        ""
    );
    assert_eq!(git(&target, &["status", "--porcelain"]), "");
    assert_eq!(
        git(&target, &["worktree", "list", "--porcelain"]),
        worktree_list_before
    );
}

#[test]
fn handoff_bundle_without_upstream_carries_full_head_history() {
    let temp = TestDir::new("handoff-head");
    let source = temp.join("source");
    init_repo(&source);
    let head = write_and_commit(
        &source,
        &[("history.txt", "first commit\n")],
        "initial history",
    );
    fs::write(source.join("history.txt"), "dirty history\n").unwrap();
    fs::write(source.join("new.txt"), "brand new\n").unwrap();

    let bundle = export_handoff_bundle(&source).expect("export self-contained bundle");
    assert_eq!(bundle.base_commit, None);
    assert!(bundle.git_bundle_base64.is_some());

    let target = temp.join("target");
    init_repo(&target);
    write_and_commit(&target, &[("target-only.txt", "target\n")], "target init");

    let worktrees_root = temp.join("worktrees");
    let thread_id = ThreadId::new("thread_selfcontained");
    let binding =
        apply_handoff_bundle(&target, &bundle, &thread_id, &worktrees_root).expect("apply");
    assert_eq!(binding.base_commit.as_deref(), Some(head.as_str()));
    let worktree = PathBuf::from(&binding.root_path);
    assert_eq!(
        fs::read_to_string(worktree.join("history.txt")).unwrap(),
        "dirty history\n"
    );
    assert_eq!(
        fs::read_to_string(worktree.join("new.txt")).unwrap(),
        "brand new\n"
    );
    assert!(!worktree.join("target-only.txt").exists());
    assert_eq!(git(&target, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn pty_session_runs_shell_and_replays_buffered_output_after_reattach() {
    let temp = TestDir::new("pty");
    let manager = PtyManager::new();
    let thread_id = ThreadId::new("thread_pty");

    let info = manager
        .create_session(
            &thread_id,
            temp.path(),
            TerminalCreateRequest {
                stop_on_settle: None,
                cols: 80,
                rows: 24,
                shell: Some("/bin/sh".into()),
            },
        )
        .expect("create pty session");
    assert!(info.running);
    assert_eq!(info.cols, 80);
    assert_eq!(info.rows, 24);
    assert_eq!(info.thread_id, thread_id);

    let sessions = manager.list_sessions(&thread_id);
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, info.id);
    assert!(manager.list_sessions(&ThreadId::new("thread_other")).is_empty());

    let (_initial_snapshot, mut receiver) = manager.attach(&info.id, None, usize::MAX).expect("attach");
    manager
        .write_input(&info.id, info.id.as_str(), "printf 'PTY_RESULT:%s\\n' \"$((6*7))\"\n")
        .expect("write input");

    let mut live_output = String::new();
    let deadline = Instant::now() + Duration::from_secs(8);
    while !live_output.contains("PTY_RESULT:42") {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            panic!("timed out waiting for PTY output; got {live_output:?}");
        }
        match tokio::time::timeout(remaining, receiver.recv()).await {
            Ok(Ok(PtyEvent::Output { data: text, .. })) => live_output.push_str(&text),
            Ok(Ok(PtyEvent::Exit(_) | PtyEvent::Replaced | PtyEvent::Detached)) => continue,
            Ok(Err(_)) => panic!("PTY broadcast closed before expected output"),
            Err(_) => panic!("timed out waiting for PTY output; got {live_output:?}"),
        }
    }
    assert!(live_output.contains("PTY_RESULT:42"));

    // Detach, then reattach and read buffered output without losing history.
    drop(receiver);
    let (snapshot, receiver2) = manager.attach(&info.id, None, usize::MAX).expect("reattach");
    assert!(
        snapshot.data.contains("PTY_RESULT:42"),
        "reattached snapshot did not contain buffered output: {snapshot:?}"
    );
    drop(receiver2);
    manager.clear_history(&info.id, &snapshot.generation).expect("clear retained output");
    let (cleared, _) = manager.attach(&info.id, Some((&snapshot.generation, 0)), usize::MAX).unwrap();
    assert!(cleared.running && cleared.replace && cleared.data.is_empty());
    assert_ne!(cleared.generation, snapshot.generation);
    assert_eq!(cleared.sequence, 0);
    let (same, _) = manager.attach(&info.id, Some((&cleared.generation, 0)), usize::MAX).unwrap();
    assert!(!same.replace);

    assert!(manager.write_input(&info.id, &snapshot.generation, "stale").is_err());
    assert!(manager.resize(&info.id, &snapshot.generation, 10, 10).is_err());
    manager.resize(&info.id, &cleared.generation, 100, 40).expect("resize");
    let sessions = manager.list_sessions(&thread_id);
    assert_eq!(sessions[0].cols, 100);
    assert_eq!(sessions[0].rows, 40);

    assert!(manager.close_session(&info.id, &snapshot.generation).is_err());
    manager.close_session(&info.id, &cleared.generation).expect("close session");
    assert!(manager.list_sessions(&thread_id).is_empty());
    assert!(manager.attach(&info.id, None, usize::MAX).is_err());
    // Closing again is idempotent.
    manager.close_session(&info.id, &cleared.generation).expect("close again");
}

#[test]
fn git_init_pull_push_and_error_classification() {
    assert_eq!(
        classify_git_error("husky - pre-commit script failed (code 1)"),
        GitActionErrorKind::HookFailed
    );
    assert_eq!(
        classify_git_error("! [rejected] main -> main (non-fast-forward)"),
        GitActionErrorKind::RemoteRejected
    );
    assert_eq!(
        classify_git_error("fatal: The current branch feat has no upstream branch."),
        GitActionErrorKind::NoUpstream
    );
    assert_eq!(
        classify_git_error("nothing staged to commit"),
        GitActionErrorKind::NothingToCommit
    );
    assert_eq!(
        classify_git_error("fatal: not a git repository (or any of the parent directories): .git"),
        GitActionErrorKind::NotAGitRepo
    );
    assert_eq!(
        classify_git_error("something unexpected happened"),
        GitActionErrorKind::Other
    );

    let temp = TestDir::new("git-sync");
    let bare = temp.join("remote.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "--bare", "-q", "-b", "main"]);

    let repo_a = temp.join("repo_a");
    fs::create_dir_all(&repo_a).unwrap();
    let init_res = git_init(&repo_a).expect("git_init");
    assert!(init_res.ok, "expected git_init ok: {init_res:?}");

    git(&repo_a, &["config", "user.name", "Test User"]);
    git(&repo_a, &["config", "user.email", "test@example.com"]);
    git(&repo_a, &["checkout", "-q", "-B", "main"]);
    git(
        &repo_a,
        &["remote", "add", "origin", &bare.to_string_lossy()],
    );
    write_and_commit(&repo_a, &[("README.md", "v1\n")], "initial commit");

    // Push without upstream fails with NoUpstream.
    let no_upstream = git_push(&repo_a, false).expect("push without upstream");
    assert!(!no_upstream.ok);
    assert_eq!(no_upstream.error_kind, Some(GitActionErrorKind::NoUpstream));

    // Push with set_upstream succeeds.
    let pushed = git_push(&repo_a, true).expect("push with upstream");
    assert!(pushed.ok, "expected push ok: {pushed:?}");
    assert_eq!(pushed.branch.as_deref(), Some("main"));

    // Clone repo_b from bare remote, advance remote, then verify repo_a gets RemoteRejected and pulls cleanly.
    let repo_b = temp.join("repo_b");
    git(
        temp.path(),
        &[
            "clone",
            "-q",
            &bare.to_string_lossy(),
            &repo_b.to_string_lossy(),
        ],
    );
    git(&repo_b, &["config", "user.name", "Test User"]);
    git(&repo_b, &["config", "user.email", "test@example.com"]);
    write_and_commit(&repo_b, &[("remote.txt", "from b\n")], "commit from b");
    let push_b = git_push(&repo_b, false).expect("push from b");
    assert!(push_b.ok, "expected push_b ok: {push_b:?}");

    // repo_a makes a divergent commit.
    write_and_commit(&repo_a, &[("local.txt", "from a\n")], "commit from a");
    let rejected = git_push(&repo_a, false).expect("rejected push");
    assert!(!rejected.ok);
    assert_eq!(rejected.error_kind, Some(GitActionErrorKind::RemoteRejected));

    // git_pull merges remote commit into repo_a.
    let pulled = git_pull(&repo_a).expect("pull");
    assert!(pulled.ok, "expected pull ok: {pulled:?}");
    assert!(repo_a.join("remote.txt").exists());
    assert!(repo_a.join("local.txt").exists());

    // Pull on non-repo returns NotAGitRepo.
    let non_repo = temp.join("non_repo");
    fs::create_dir_all(&non_repo).unwrap();
    let bad_pull = git_pull(&non_repo).expect("pull non-repo");
    assert!(!bad_pull.ok);
    assert_eq!(bad_pull.error_kind, Some(GitActionErrorKind::NotAGitRepo));
}

#[test]
fn git_remote_branches_commits_and_scoped_diffs() {
    let temp = TestDir::new("git-diff");
    let bare = temp.join("remote.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "--bare", "-q", "-b", "main"]);

    let repo = temp.join("repo");
    init_repo(&repo);
    git(&repo, &["checkout", "-q", "-B", "main"]);
    git(&repo, &["remote", "add", "origin", &bare.to_string_lossy()]);

    let root_sha = write_and_commit(&repo, &[("app.txt", "hello world\n")], "root commit");
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(&repo, &["remote", "set-head", "origin", "-a"]);

    // On main branch: commits snapshot falls back to recent HEAD commits.
    let main_commits = git_list_branch_commits(&repo, 10).expect("main commits");
    assert_eq!(main_commits.branch.as_deref(), Some("main"));
    assert_eq!(main_commits.commits.len(), 1);
    assert_eq!(main_commits.commits[0].sha, root_sha);
    assert_eq!(main_commits.commits[0].subject, "root commit");

    // Create a feature branch, add two commits, and push a remote branch.
    git(&repo, &["checkout", "-q", "-b", "feat/review-loop"]);
    let feat_sha1 = write_and_commit(&repo, &[("app.txt", "hello   world\n")], "whitespace tweak");
    let feat_sha2 = write_and_commit(&repo, &[("feat.txt", "new feature\n")], "add feature file");
    git(&repo, &["push", "-q", "-u", "origin", "feat/review-loop"]);

    // Branch listing with remotes + case-insensitive filter (skipping origin/HEAD).
    let local_only = git_list_branches_filtered(&repo, false, None).expect("local branches");
    assert!(local_only.branches.iter().all(|b| !b.is_remote));
    assert!(local_only.branches.iter().any(|b| b.name == "main"));

    let with_remotes = git_list_branches_filtered(&repo, true, None).expect("all branches");
    assert!(
        !with_remotes
            .branches
            .iter()
            .any(|b| b.name.ends_with("/HEAD"))
    );
    // The default mixed listing hides origin refs shadowed by same-named local branches.
    assert!(with_remotes.branches.iter().all(|b| !b.is_remote));

    let with_matching =
        git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, true)
            .expect("all branches with matching remotes");
    let remote_feat = with_matching
        .branches
        .iter()
        .find(|b| b.name == "origin/feat/review-loop")
        .expect("expected origin/feat/review-loop");
    assert!(remote_feat.is_remote);
    assert_eq!(remote_feat.remote_name.as_deref(), Some("origin"));
    assert!(!remote_feat.current);

    let filtered = git_list_branches_filtered(&repo, true, Some("REVIEW-LOOP")).expect("filtered");
    let filtered_names: Vec<&str> = filtered.branches.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(filtered_names, vec!["feat/review-loop"]);
    let filtered_matching = git_list_branches_paged(
        &repo,
        GitRefKind::All,
        Some("REVIEW-LOOP"),
        0,
        0,
        false,
        true,
    )
    .expect("filtered with matching remotes");
    let filtered_matching_names: Vec<&str> = filtered_matching
        .branches
        .iter()
        .map(|b| b.name.as_str())
        .collect();
    assert_eq!(
        filtered_matching_names,
        vec!["feat/review-loop", "origin/feat/review-loop"]
    );

    // Feature branch commits relative to base ref.
    let feat_commits = git_list_branch_commits(&repo, 10).expect("feature commits");
    assert_eq!(feat_commits.branch.as_deref(), Some("feat/review-loop"));
    assert_eq!(feat_commits.commits.len(), 2);
    assert_eq!(feat_commits.commits[0].sha, feat_sha2);
    assert_eq!(feat_commits.commits[1].sha, feat_sha1);

    // BranchBase diff vs main.
    let branch_diff = git_diff_scoped(
        &repo,
        GitDiffScope::BranchBase,
        None,
        Some("main"),
        None,
        false,
    )
    .expect("branch base diff");
    assert_eq!(branch_diff.scope, GitDiffScope::BranchBase);
    assert!(branch_diff.patch.contains("feat.txt"));
    assert!(branch_diff.patch.contains("hello   world"));

    // BranchBase diff with ignore_whitespace hides whitespace-only change in app.txt.
    let branch_diff_no_ws = git_diff_scoped(
        &repo,
        GitDiffScope::BranchBase,
        None,
        Some("main"),
        Some("app.txt"),
        true,
    )
    .expect("branch base diff ignore ws");
    assert!(
        branch_diff_no_ws.patch.is_empty(),
        "expected empty diff with -w, got: {}",
        branch_diff_no_ws.patch
    );

    // Commit diff on normal commit.
    let commit_diff = git_diff_scoped(
        &repo,
        GitDiffScope::Commit,
        Some(&feat_sha2),
        None,
        None,
        false,
    )
    .expect("commit diff");
    assert!(commit_diff.patch.contains("new feature"));

    // Commit diff on root commit (graceful git show --format=).
    let root_diff = git_diff_scoped(
        &repo,
        GitDiffScope::Commit,
        Some(&root_sha),
        None,
        None,
        false,
    )
    .expect("root commit diff");
    assert!(root_diff.patch.contains("hello world"));

    // Checkpoint diff against working tree and against base_ref.
    let tid = ThreadId::new("thread_cp_diff");
    let rid = RunId::new("run_1");
    let (cp_ref, _) = capture_checkpoint(&repo, &tid, &rid).expect("capture checkpoint");
    fs::write(repo.join("feat.txt"), "edited after checkpoint\n").unwrap();

    let cp_working = git_diff_scoped(
        &repo,
        GitDiffScope::Checkpoint,
        Some(&cp_ref),
        None,
        None,
        false,
    )
    .expect("checkpoint vs working");
    assert!(cp_working.patch.contains("edited after checkpoint"));

    let cp_vs_main = git_diff_scoped(
        &repo,
        GitDiffScope::Checkpoint,
        Some(&cp_ref),
        Some("main"),
        None,
        false,
    )
    .expect("checkpoint vs main");
    assert!(cp_vs_main.patch.contains("new feature"));
}

#[test]
fn browse_directory_filters_hidden_and_marks_git_repos() {
    let temp = TestDir::new("browse");
    let root = temp.path();
    fs::create_dir_all(root.join("alpha/.git")).unwrap();
    fs::create_dir_all(root.join("Beta")).unwrap();
    fs::create_dir_all(root.join(".hidden")).unwrap();
    fs::write(root.join("README.md"), "not a dir").unwrap();

    let result = browse_directory(Some(root.to_str().unwrap())).expect("browse root");
    let canonical = fs::canonicalize(root).unwrap();
    assert_eq!(result.path, canonical.to_string_lossy());
    assert_eq!(
        result.parent_path.as_deref(),
        canonical.parent().and_then(|p| p.to_str())
    );
    let names: Vec<&str> = result.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["alpha", "Beta"]);
    assert!(result.entries[0].is_dir);
    assert!(result.entries[0].is_git_repo);
    assert!(!result.entries[1].is_git_repo);

    // Browsing into a dot-prefixed directory includes hidden children.
    fs::create_dir_all(root.join(".hidden/.nested")).unwrap();
    fs::create_dir_all(root.join(".hidden/visible")).unwrap();
    let hidden_browse =
        browse_directory(Some(root.join(".hidden").to_str().unwrap())).expect("browse hidden");
    let hidden_names: Vec<&str> = hidden_browse
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(hidden_names, vec![".nested", "visible"]);
}

#[test]
fn search_file_entries_and_search_files_with_options() {
    let temp = TestDir::new("p3-search");
    let root = temp.path();
    fs::create_dir_all(root.join("src/ui")).unwrap();
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::create_dir_all(root.join("target/debug")).unwrap();
    fs::create_dir_all(root.join(".nsh/out")).unwrap();

    fs::write(
        root.join("src/ui/Sidebar.tsx"),
        "const Foo = 1;\nconst fooBar = 2;\nconst foo = 3;\n",
    )
    .unwrap();
    fs::write(root.join("src/main.rs"), "fn main() { /* foo */ }\n").unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), "foo\n").unwrap();
    fs::write(root.join(".nsh/out/bundle.js"), "foo\n").unwrap();
    fs::write(root.join("target/debug/Sidebar.o"), "foo\n").unwrap();

    // Entry search skips ignored dirs and supports substring + subsequence + truncation.
    let sub = search_file_entries(root, "sidebar", 10, Default::default()).expect("entry substring search");
    assert!(!sub.truncated);
    assert_eq!(sub.matches.len(), 1);
    assert_eq!(sub.matches[0].path, "src/ui/Sidebar.tsx");
    assert_eq!(sub.matches[0].name, "Sidebar.tsx");
    assert!(!sub.matches[0].is_dir);

    let subseq = search_file_entries(root, "suisb", 10, Default::default()).expect("entry subsequence search");
    assert_eq!(subseq.matches.len(), 1);
    assert_eq!(subseq.matches[0].path, "src/ui/Sidebar.tsx");

    let capped = search_file_entries(root, "", 2, Default::default()).expect("entry empty query cap");
    assert!(capped.truncated);
    assert_eq!(capped.matches.len(), 2);

    // Content search options: default (case-insensitive substring), case-sensitive, whole-word.
    let all_hits = search_files_with_options(root, "foo", 20, false, false).expect("default");
    assert_eq!(all_hits.len(), 4);

    let case_hits = search_files_with_options(root, "Foo", 20, true, false).expect("case");
    assert_eq!(case_hits.len(), 1);
    assert_eq!(case_hits[0].line, 1);

    let word_hits = search_files_with_options(root, "foo", 20, false, true).expect("whole word");
    assert_eq!(word_hits.len(), 3);
    assert!(word_hits.iter().all(|h| !h.preview.contains("fooBar")));

    let exact_word = search_files_with_options(root, "foo", 20, true, true).expect("both");
    assert_eq!(exact_word.len(), 2);
}

#[test]
fn discover_project_scripts_merges_and_deduplicates() {
    let temp = TestDir::new("scripts");
    let root = temp.path();

    fs::write(
        root.join(".cgear.json"),
        r#"{"scripts":[{"name":"Dev","command":"cargo watch -x run"},{"name":"Check","command":"node scripts/check.mjs"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join(".t3.json"),
        r#"{"scripts":[{"name":"dev","command":"should-be-deduped"},{"name":"Lint","command":"cargo clippy"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"scripts":{"dev":"vite","build":"vite build","empty":"   "}}"#,
    )
    .unwrap();

    let snap = discover_project_scripts(root).expect("discover scripts");
    let summary: Vec<(&str, &str, &str)> = snap
        .scripts
        .iter()
        .map(|s| (s.name.as_str(), s.command.as_str(), s.source.as_str()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("Dev", "cargo watch -x run", "cgear"),
            ("Check", "node scripts/check.mjs", "cgear"),
            ("Lint", "cargo clippy", "t3"),
            ("build", "npm run build", "package.json"),
        ]
    );

    // Presence of bun.lock switches package.json runner to `bun run`.
    fs::write(root.join("bun.lock"), "").unwrap();
    let bun_snap = discover_project_scripts(root).expect("discover bun scripts");
    let build = bun_snap.scripts.iter().find(|s| s.name == "build").unwrap();
    assert_eq!(build.command, "bun run build");
}

#[test]
fn git_list_branches_paged_supports_ref_kind_pagination_and_refresh() {
    let temp = TestDir::new("branches-paged");
    let bare = temp.join("remote.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "--bare", "-q", "-b", "main"]);

    let repo = temp.join("repo");
    init_repo(&repo);
    git(&repo, &["checkout", "-q", "-B", "main"]);
    git(&repo, &["remote", "add", "origin", &bare.to_string_lossy()]);
    write_and_commit(&repo, &[("a.txt", "init\n")], "initial");
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(&repo, &["remote", "set-head", "origin", "-a"]);

    // Create additional local branches.
    for name in ["alpha", "beta", "gamma"] {
        git(&repo, &["branch", name]);
    }
    git(&repo, &["push", "-q", "origin", "alpha"]);

    // Remote-only hides origin refs shadowed by local alpha/main and skips origin/HEAD.
    let remotes_shadowed =
        git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 50, false, false)
            .expect("remote-only shadowed branches");
    assert!(remotes_shadowed.branches.is_empty());
    assert_eq!(remotes_shadowed.total_count, 0);

    // includeMatchingRemoteRefs disables shadowing; the default remote branch sorts first.
    let remotes_all = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 50, false, true)
        .expect("remote-only branches with matching remotes");
    assert!(remotes_all.branches.iter().all(|b| b.is_remote));
    assert!(!remotes_all.branches.iter().any(|b| b.name.ends_with("/HEAD")));
    let remote_names: Vec<&str> = remotes_all.branches.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(remote_names, vec!["origin/main", "origin/alpha"]);

    // Local + include_matching_remote_refs with query includes matching remote refs.
    let local_with_match = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        Some("alpha"),
        0,
        50,
        false,
        true,
    )
    .expect("local with matching remote");
    let match_names: Vec<&str> = local_with_match
        .branches
        .iter()
        .map(|b| b.name.as_str())
        .collect();
    assert_eq!(match_names, vec!["alpha", "origin/alpha"]);

    // Cursor pagination over 4 local branches with limit=2; current/default main sorts first.
    let page1 = git_list_branches_paged(&repo, GitRefKind::Local, None, 0, 2, false, false)
        .expect("page 1");
    assert_eq!(page1.total_count, 4);
    assert!(page1.has_more);
    assert_eq!(page1.next_cursor, Some(2));
    let page1_names: Vec<&str> = page1.branches.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(page1_names, vec!["main", "alpha"]);

    let page2 = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        None,
        page1.next_cursor.unwrap(),
        2,
        false,
        false,
    )
    .expect("page 2");
    assert_eq!(page2.total_count, 4);
    assert!(!page2.has_more);
    assert_eq!(page2.next_cursor, None);
    let page2_names: Vec<&str> = page2.branches.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(page2_names, vec!["beta", "gamma"]);

    // Push a brand new branch to the bare remote from a separate clone.
    let other = temp.join("other");
    git(
        &temp.path,
        &["clone", "-q", &bare.to_string_lossy(), &other.to_string_lossy()],
    );
    git(&other, &["config", "user.name", "Other User"]);
    git(&other, &["config", "user.email", "other@example.com"]);
    git(&other, &["checkout", "-q", "-b", "remote-only-new"]);
    write_and_commit(&other, &[("new.txt", "hello\n")], "new remote branch");
    git(&other, &["push", "-q", "origin", "remote-only-new"]);

    let before_refresh =
        git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 50, false, true)
            .expect("before refresh");
    assert!(
        !before_refresh
            .branches
            .iter()
            .any(|b| b.name == "origin/remote-only-new")
    );

    // refresh re-reads local refs only and must not fetch from the remote.
    let after_refresh =
        git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 50, true, true)
            .expect("after refresh");
    assert!(
        !after_refresh
            .branches
            .iter()
            .any(|b| b.name == "origin/remote-only-new")
    );

    // Local refs created outside are still visible immediately on a refreshed read.
    git(&repo, &["branch", "local-outside-refresh"]);
    let refreshed_local = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        Some("local-outside-refresh"),
        0,
        50,
        true,
        false,
    )
    .expect("refreshed local branches");
    let refreshed_names: Vec<&str> = refreshed_local
        .branches
        .iter()
        .map(|b| b.name.as_str())
        .collect();
    assert_eq!(refreshed_names, vec!["local-outside-refresh"]);
}

#[test]
fn diff_checkpoint_refs_supports_turn_ranges_full_thread_and_whitespace() {
    let temp = TestDir::new("cp-turn-diff");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base_sha = write_and_commit(&repo, &[("notes.txt", "line one\n")], "base commit");

    let tid = ThreadId::new("thread_turns");
    let r1 = RunId::new("run_1");
    let r2 = RunId::new("run_2");

    // Turn 1: modify notes.txt with content change.
    fs::write(repo.join("notes.txt"), "line one\nturn one added\n").unwrap();
    let (cp1, _) = capture_checkpoint(&repo, &tid, &r1).expect("capture turn 1");

    // Turn 1 base ref resolves to base_sha.
    let resolved_base = checkpoint_base_ref(&repo, &cp1).expect("base ref");
    assert_eq!(resolved_base, base_sha);

    // Turn 2: add another file and whitespace tweak.
    fs::write(repo.join("notes.txt"), "line   one\nturn one added\n").unwrap();
    fs::write(repo.join("second.txt"), "turn two file\n").unwrap();
    let (cp2, _) = capture_checkpoint(&repo, &tid, &r2).expect("capture turn 2");

    // Full thread diff: base_sha .. cp2.
    let (full_diff, full_truncated) =
        diff_checkpoint_refs(&repo, &resolved_base, Some(&cp2), false).expect("full thread diff");
    assert!(!full_truncated);
    assert!(full_diff.contains("turn one added"));
    assert!(full_diff.contains("turn two file"));

    // Turn range diff: cp1 .. cp2.
    let (range_diff, range_truncated) =
        diff_checkpoint_refs(&repo, &cp1, Some(&cp2), false).expect("turn range diff");
    assert!(!range_truncated);
    assert!(range_diff.contains("second.txt"));
    assert!(range_diff.contains("line   one"));

    // Ignore whitespace hides whitespace-only tweak on notes.txt between cp1 and cp2.
    let (range_no_ws, _) =
        diff_checkpoint_refs(&repo, &cp1, Some(&cp2), true).expect("turn range ignore ws");
    assert!(range_no_ws.contains("second.txt"));
    assert!(!range_no_ws.contains("line   one"));

    // Diff cp2 against working tree (None).
    fs::write(repo.join("second.txt"), "turn two edited\n").unwrap();
    let (wt_diff, _) =
        diff_checkpoint_refs(&repo, &cp2, None, false).expect("checkpoint vs working tree");
    assert!(wt_diff.contains("turn two edited"));
}

#[test]
fn search_files_advanced_supports_regex_and_falls_back_to_literals() {
    let temp = TestDir::new("regex-search");
    let root = temp.path();
    fs::write(
        root.join("sample.txt"),
        [
            "fn main() { let count = 42; }",
            "const foo_123 = \"bar\";",
            "alpha beta gamma",
            "ERROR: timeout after 30s",
            "cat scatter category",
            "literal a.b*c? (ok)",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaac",
        ]
        .join("\n"),
    )
    .unwrap();

    // \s, \d+, anchors ^ and $
    let fn_hits = search_files_advanced(root, r"^fn\s+\w+\(\).*\d+\s*;\s*\}$", 20, true, false, true)
        .expect("fn regex");
    assert_eq!(fn_hits.len(), 1);
    assert_eq!(fn_hits[0].line, 1);

    // Character classes, ranges, negated class, alternation, grouping, quantifiers
    let cls_hits =
        search_files_advanced(root, r"(foo|baz)_[a-z0-9]+", 20, true, false, true).expect("cls");
    assert_eq!(cls_hits.len(), 1);
    assert_eq!(cls_hits[0].line, 2);

    let neg_hits = search_files_advanced(root, r"ERROR:\s[^0-9]+30s", 20, true, false, true)
        .expect("negated class");
    assert_eq!(neg_hits.len(), 1);
    assert_eq!(neg_hits[0].line, 4);

    // Case-insensitive vs case-sensitive
    let ci_hits = search_files_advanced(root, r"^error:", 20, false, false, true).expect("ci");
    assert_eq!(ci_hits.len(), 1);
    let cs_hits = search_files_advanced(root, r"^error:", 20, true, false, true).expect("cs");
    assert!(cs_hits.is_empty());

    // Word boundary \b and whole_word flag
    let wb_hits = search_files_advanced(root, r"\bcat\b", 20, true, false, true).expect("wb");
    assert_eq!(wb_hits.len(), 1);
    assert_eq!(wb_hits[0].line, 5);
    let ww_hits = search_files_advanced(root, r"alpha", 20, true, true, true).expect("ww");
    assert_eq!(ww_hits.len(), 1);
    assert_eq!(ww_hits[0].line, 3);
    let ww_miss = search_files_advanced(root, r"scat", 20, true, true, true).expect("ww miss");
    assert!(ww_miss.is_empty());

    // Literal escapes
    let esc_hits =
        search_files_advanced(root, r"a\.b\*c\?", 20, true, false, true).expect("escapes");
    assert_eq!(esc_hits.len(), 1);
    assert_eq!(esc_hits[0].line, 6);

    // Catastrophic-backtracking pattern completes linearly without hanging
    let evil_hits = search_files_advanced(root, r"(a+)+b", 20, true, false, true).expect("evil");
    assert!(evil_hits.is_empty());

    // Invalid patterns keep their original spelling and return a warning.
    for bad in [
        "(unclosed",
        "unmatched)",
        "[abc",
        "[z-a]",
        "*leading",
        r"trailing\",
        "a**",
        "a{4,2}",
        "a{300}",
    ] {
        fs::write(root.join("literal.txt"), format!("🔍 {bad}")).unwrap();
        let result = search_files_content(root, bad, 20, true, false, true).unwrap();
        assert!(result.regex_fallback_error.unwrap().contains("invalid regex"));
        assert_eq!(result.matches.len(), 1, "{bad}");
        assert_eq!(result.matches[0].path, "literal.txt");
        let literal = search_files_content(root, bad, 20, true, false, false).unwrap();
        assert_eq!(result.matches, literal.matches);
        assert!(literal.regex_fallback_error.is_none());
    }
}

#[test]
fn regex_counted_quantifiers_match_and_validate_bounds() {
    let dir = TestDir::new("regex-counted");
    let root = dir.path();
    fs::write(
        root.join("quant.txt"),
        "a\naa\naaa\naaaa\naaaaa\n2026-12-23\nabab\nababab\n",
    )
    .unwrap();

    // ^a{2,4}$ matches lines 2, 3, 4 only (not 1 or 5)
    let range_hits = search_files_advanced(root, r"^a{2,4}$", 20, true, false, true).unwrap();
    let range_lines: Vec<u32> = range_hits.iter().map(|h| h.line).collect();
    assert_eq!(range_lines, vec![2, 3, 4]);

    // ^a{3}$ matches line 3 only
    let exact_hits = search_files_advanced(root, r"^a{3}$", 20, true, false, true).unwrap();
    assert_eq!(exact_hits.len(), 1);
    assert_eq!(exact_hits[0].line, 3);

    // ^a{4,}$ matches lines 4 and 5
    let open_hits = search_files_advanced(root, r"^a{4,}$", 20, true, false, true).unwrap();
    let open_lines: Vec<u32> = open_hits.iter().map(|h| h.line).collect();
    assert_eq!(open_lines, vec![4, 5]);

    // [0-9]{4}-[0-9]{2}-[0-9]{2} matches line 6
    let date_hits = search_files_advanced(root, r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 20, true, false, true)
        .unwrap();
    assert_eq!(date_hits.len(), 1);
    assert_eq!(date_hits[0].line, 6);

    // ^(ab){3}$ matches line 8 only
    let grp_hits = search_files_advanced(root, r"^(ab){3}$", 20, true, false, true).unwrap();
    assert_eq!(grp_hits.len(), 1);
    assert_eq!(grp_hits[0].line, 8);
}

#[test]
fn checkpoint_baseline_excludes_preexisting_dirty_changes_and_aggregates_nested_repos() {
    let dir = TestDir::new("cp-baseline-multirepo");
    let root = dir.join("workspace");
    init_repo(&root);
    write_and_commit(&root, &[("root.txt", "clean\n")], "initial root");

    // Create a nested git repository inside `packages/sub`.
    let nested = root.join("packages/sub");
    init_repo(&nested);
    write_and_commit(&nested, &[("sub.txt", "sub clean\n")], "initial sub");

    // Pre-existing uncommitted edits in both root and nested repos BEFORE thread starts.
    fs::write(root.join("root.txt"), "preexisting dirty root\n").unwrap();
    fs::write(nested.join("sub.txt"), "preexisting dirty sub\n").unwrap();

    let tid = ThreadId::new("thread_baseline_multi");
    let r1 = RunId::new("run_1");

    // Capture baseline before thread's first turn.
    capture_baseline_checkpoint(&root, &tid).expect("capture baseline");

    // Now the turn makes its own edits in both root and nested repos.
    fs::write(root.join("turn_root.txt"), "authored by turn in root\n").unwrap();
    fs::write(nested.join("turn_sub.txt"), "authored by turn in nested\n").unwrap();
    let (cp_ref, _) = capture_checkpoint(&root, &tid, &r1).expect("capture turn checkpoint");

    // Diff from baseline (explicit_from_ref = None) to cp_ref:
    // 1. Pre-existing dirty changes MUST NOT appear.
    // 2. Both root and nested repo authored changes MUST appear in `repositories` and `diff`.
    let (combined, truncated, repos) =
        diff_thread_repositories(&root, &tid, None, &cp_ref, &cp_ref, false)
            .expect("diff_thread_repositories");
    assert!(!truncated);
    assert!(
        !combined.contains("preexisting dirty"),
        "baseline diff leaked preexisting uncommitted edits:\n{combined}"
    );
    assert!(combined.contains("authored by turn in root"));
    assert!(combined.contains("authored by turn in nested"));
    assert_eq!(repos.len(), 2, "expected root + nested repo diffs: {repos:?}");
    assert_eq!(repos[0].relative_path, ".");
    assert!(repos[0].diff.contains("authored by turn in root"));
    assert_eq!(repos[1].relative_path, "packages/sub");
    assert!(repos[1].diff.contains("authored by turn in nested"));

    // Plain non-Git container directory holding two independent Git repos works end-to-end.
    let container = dir.join("multi-root-plain");
    let repo_a = container.join("svc-a");
    let repo_b = container.join("svc-b");
    init_repo(&repo_a);
    init_repo(&repo_b);
    write_and_commit(&repo_a, &[("a.txt", "a0\n")], "init a");
    write_and_commit(&repo_b, &[("b.txt", "b0\n")], "init b");
    fs::write(repo_a.join("a.txt"), "dirty before thread\n").unwrap();

    let plain_tid = ThreadId::new("thread_plain_multi");
    let plain_r1 = RunId::new("run_plain_1");
    capture_baseline_checkpoint(&container, &plain_tid).expect("plain container baseline");
    fs::write(repo_a.join("turn_a.txt"), "turn edit a\n").unwrap();
    fs::write(repo_b.join("turn_b.txt"), "turn edit b\n").unwrap();
    let (plain_cp, _) = capture_checkpoint(&container, &plain_tid, &plain_r1)
        .expect("plain container checkpoint");
    let (plain_diff, plain_trunc, plain_repos) =
        diff_thread_repositories(&container, &plain_tid, None, &plain_cp, &plain_cp, false)
            .expect("plain container diff");
    assert!(!plain_trunc);
    assert!(!plain_diff.contains("dirty before thread"));
    assert!(plain_diff.contains("turn edit a"));
    assert!(plain_diff.contains("turn edit b"));
    assert_eq!(plain_repos.len(), 2);
    assert_eq!(plain_repos[0].relative_path, "svc-a");
    assert_eq!(plain_repos[1].relative_path, "svc-b");
}

#[test]
fn gitignored_nested_repo_is_included_in_checkpoint_diff_evidence_and_rollback() {
    let dir = TestDir::new("cp-gitignored-nested");
    let root = dir.join("workspace");
    init_repo(&root);
    write_and_commit(
        &root,
        &[(".gitignore", "backend/\n"), ("root.txt", "root v0\n")],
        "initial root ignoring backend",
    );

    let backend = root.join("backend");
    init_repo(&backend);
    write_and_commit(&backend, &[("service.rs", "fn v() -> u32 { 0 }\n")], "initial backend");

    let discovered = discover_nested_git_repositories(&root).expect("discover nested repos");
    let rels: Vec<&str> = discovered.iter().map(|(_, rel)| rel.as_str()).collect();
    assert_eq!(rels, vec!["backend"]);

    let tid = ThreadId::new("thread_gitignored_backend");
    let r1 = RunId::new("run_1");
    capture_baseline_checkpoint(&root, &tid).expect("capture baseline");

    // Turn 1 modifies both root and the parent-.gitignore'd nested backend repo.
    fs::write(root.join("root.txt"), "root v1\n").unwrap();
    fs::write(backend.join("service.rs"), "fn v() -> u32 { 1 }\n").unwrap();
    fs::write(backend.join("turn1_only.rs"), "// turn 1\n").unwrap();
    let (cp1, _) = capture_checkpoint(&root, &tid, &r1).expect("capture turn 1 checkpoint");

    // Turn diff includes backend edits.
    let (combined, truncated, repos) =
        diff_thread_repositories(&root, &tid, None, &cp1, &cp1, false)
            .expect("diff_thread_repositories");
    assert!(!truncated);
    assert!(combined.contains("root v1"));
    assert!(combined.contains("fn v() -> u32 { 1 }"));
    assert!(combined.contains("// turn 1"));
    assert_eq!(repos.len(), 2, "expected root + backend diffs: {repos:?}");
    assert_eq!(repos[0].relative_path, ".");
    assert_eq!(repos[1].relative_path, "backend");
    assert!(repos[1].diff.contains("fn v() -> u32 { 1 }"));

    // Evidence check finds paths inside backend checkpoint.
    let (found_paths, _) = inspect_checkpoint_evidence(
        &root,
        &cp1,
        &["backend/turn1_only.rs".to_owned(), "backend/missing.rs".to_owned()],
        &[],
    )
    .expect("inspect evidence");
    assert_eq!(found_paths, vec![true, false]);

    // Turn 2 makes further edits in both repos, then rolls back to cp1.
    fs::write(root.join("root.txt"), "root v2\n").unwrap();
    fs::write(backend.join("service.rs"), "fn v() -> u32 { 2 }\n").unwrap();
    fs::write(backend.join("turn2_only.rs"), "// turn 2\n").unwrap();
    rollback_to_checkpoint(&root, &cp1).expect("rollback to cp1");

    assert_eq!(fs::read_to_string(root.join("root.txt")).unwrap(), "root v1\n");
    assert_eq!(
        fs::read_to_string(backend.join("service.rs")).unwrap(),
        "fn v() -> u32 { 1 }\n"
    );
    assert_eq!(
        fs::read_to_string(backend.join("turn1_only.rs")).unwrap(),
        "// turn 1\n"
    );
    assert!(!backend.join("turn2_only.rs").exists());
}

#[test]
fn search_content_centers_long_line_preview_returns_ranges_truncated_and_ignored_files() {
    let dir = TestDir::new("search-contract-a69");
    let root = dir.path();
    init_repo(root);
    fs::write(root.join(".gitignore"), "*.log\nnode_modules/\n").unwrap();
    fs::write(root.join("secret.log"), "ignored log bytes").unwrap();
    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), "ignored dir").unwrap();

    // Long line (> 300 chars) where the match is far past char 240.
    let prefix = "x".repeat(320);
    let long_line = format!("{prefix}TARGET_NEEDLE_42{prefix}\n");
    fs::write(root.join("long.txt"), &long_line).unwrap();
    fs::write(root.join("multi.txt"), "hit1\nhit2\nhit3\n").unwrap();

    let res = search_files_content(root, "TARGET_NEEDLE_42", 10, true, false, false).unwrap();
    assert!(!res.truncated);
    assert_eq!(res.matches.len(), 1);
    let m = &res.matches[0];
    assert!(
        m.preview.contains("TARGET_NEEDLE_42"),
        "preview did not center on match past char 240: {}",
        m.preview
    );
    assert_eq!(m.match_ranges.len(), 1);
    let r = &m.match_ranges[0];
    let slice: String = m.preview.chars().skip(r.start).take(r.end - r.start).collect();
    assert_eq!(slice, "TARGET_NEEDLE_42");

    // Truncation flag is true when more matches exist than max_results.
    let trunc_res = search_files_content(root, "hit", 2, true, false, false).unwrap();
    assert!(trunc_res.truncated);
    assert_eq!(trunc_res.matches.len(), 2);

    // list_ignored_files includes ignored files (`secret.log`) and omits wholly ignored dirs (`node_modules/`).
    let ignored = list_ignored_files(root, None, 50).unwrap();
    assert!(!ignored.truncated);
    assert!(ignored.files.iter().any(|f| f.path == "secret.log" && f.byte_length > 0));
    assert!(
        !ignored.files.iter().any(|f| f.path.starts_with("node_modules")),
        "wholly ignored directory should be excluded: {:?}",
        ignored.files
    );
}

#[test]
fn create_only_preserves_an_empty_file_and_allows_one_concurrent_writer() {
    let dir = TestDir::new("plan-create");
    let request = |content: &str| FileWriteRequest {
        path: "plan.md".into(),
        content: content.into(),
        if_revisions: None,
        create_only: true,
    };
    let path = dir.path().join("plan.md");
    fs::write(&path, "").unwrap();
    assert!(write_file(dir.path(), request("first")).unwrap().conflict);
    assert_eq!(fs::read(&path).unwrap().len(), 0);
    fs::remove_file(&path).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let write = |text: &str| {
        barrier.wait();
        write_file(dir.path(), request(text)).unwrap()
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(|| write("first"));
        let b = scope.spawn(|| write("second"));
        let (a, b) = (a.join().unwrap(), b.join().unwrap());
        assert_ne!(a.conflict, b.conflict);
        let winner = if a.conflict { "second" } else { "first" };
        assert_eq!(fs::read_to_string(&path).unwrap(), winner);
        assert_eq!(a.disk_content.or(b.disk_content).as_deref(), Some(winner));
    });
}

#[test]
fn script_metadata_and_invalid_entries_are_scoped_to_the_workspace() {
    let temp = TestDir::new("script-metadata");
    let root = temp.path();
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    fs::write(root.join("elsewhere"), r#"{"scripts":[{"name":"Outside","command":"false"}]}"#).unwrap();
    std::os::unix::fs::symlink(root.join("elsewhere"), repo.join(".cgear.json")).unwrap();
    fs::write(repo.join("t3.json"), r#"{"scripts":[
        {"name":"Dev","command":"run","icon":"debug","runOnWorktreeCreate":true,
         "runOnSettle":true,"stopOnSettle":false,"async":false,
         "previewUrl":" http://localhost:1234 ","autoOpenPreview":true},
        {"name":"Invalid","command":"false","icon":"missing"},
        {"name":"Invalid","command":"false","runOnSettle":"true"}
    ]}"#).unwrap();
    fs::write(repo.join("package.json"), r#"{"scripts":{"dev app":"ok","-bad":"bad"}}"#).unwrap();
    let result = discover_project_scripts(&repo).unwrap();
    assert_eq!(result.warnings.len(), 4);
    assert_eq!(result.scripts.len(), 2);
    let dev = serde_json::to_value(&result.scripts[0]).unwrap();
    assert_eq!(dev["icon"], "debug");
    assert_eq!(dev["runOnWorktreeCreate"], true);
    assert_eq!(dev["runOnSettle"], true);
    assert_eq!(dev["stopOnSettle"], false);
    assert_eq!(dev["async"], false);
    assert_eq!(dev["previewUrl"], "http://localhost:1234");
    assert_eq!(dev["autoOpenPreview"], true);
    assert_eq!(result.scripts[1].command, "npm run 'dev app'");
}

#[test]
fn individual_git_actions_treat_pathspecs_as_literal_and_restore_staged_deletion() {
    let temp = TestDir::new("vcs-literal-actions");
    let repo = temp.join("repo");
    init_repo(&repo);
    for path in ["a*.txt", "a[1].txt", "a1.txt", ":(glob)*", " pad "] {
        fs::write(repo.join(path), "base").unwrap();
    }
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-m", "base"]);
    fs::write(repo.join("a1.txt"), "preserve").unwrap();
    for path in ["a*.txt", "a[1].txt", ":(glob)*", " pad "] {
        fs::write(repo.join(path), "edit").unwrap();
        git_stage_file(&repo, path).unwrap();
        assert_eq!(git(&repo, &["show", ":a1.txt"]), "base");
        git_stage_file(&repo, "a1.txt").unwrap();
        git_unstage_file(&repo, path).unwrap();
        assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]), "a1.txt");
        git_discard_file(&repo, path).unwrap();
        assert_eq!(fs::read_to_string(repo.join(path)).unwrap(), "base");
        assert_eq!(git(&repo, &["show", ":a1.txt"]), "preserve");
        git_unstage_file(&repo, "a1.txt").unwrap();
    }
    git(&repo, &["--literal-pathspecs", "rm", "--", "a*.txt"]);
    git_discard_file(&repo, "a*.txt").unwrap();
    assert_eq!(fs::read_to_string(repo.join("a*.txt")).unwrap(), "base");
    assert_eq!(fs::read_to_string(repo.join("a1.txt")).unwrap(), "preserve");
    fs::write(repo.join(".git/index.lock"), "busy").unwrap();
    assert!(git_discard_file(&repo, "a1.txt").is_err());
    assert_eq!(fs::read_to_string(repo.join("a1.txt")).unwrap(), "preserve");
}

#[test]
fn entry_index_reflects_immediate_nested_mutations_and_ignore_rule_updates() {
    let temp = TestDir::new("entry-index-freshness");
    let root = temp.path();
    init_repo(root);
    fs::create_dir_all(root.join("src/nested")).unwrap();
    fs::write(root.join("src/nested/alpha.rs"), "pub fn alpha() {}\n").unwrap();

    // Prime the entry index cache.
    let initial = search_file_entries(root, "alpha", 20, Default::default()).unwrap();
    assert_eq!(initial.matches.len(), 1);
    assert_eq!(initial.matches[0].path, "src/nested/alpha.rs");

    // Immediate create inside a nested directory is visible immediately.
    fs::write(root.join("src/nested/beta.rs"), "pub fn beta() {}\n").unwrap();
    let after_create = search_file_entries(root, "beta", 20, Default::default()).unwrap();
    assert_eq!(after_create.matches.len(), 1);
    assert_eq!(after_create.matches[0].path, "src/nested/beta.rs");
    let content_after_create =
        search_files_content(root, "fn beta", 20, false, false, false).unwrap();
    assert_eq!(content_after_create.matches.len(), 1);
    assert_eq!(content_after_create.matches[0].path, "src/nested/beta.rs");

    // Immediate rename inside a nested directory replaces old entry with new entry.
    fs::rename(
        root.join("src/nested/beta.rs"),
        root.join("src/nested/gamma.rs"),
    )
    .unwrap();
    assert!(
        search_file_entries(root, "beta", 20, Default::default())
            .unwrap()
            .matches
            .is_empty()
    );
    let after_rename = search_file_entries(root, "gamma", 20, Default::default()).unwrap();
    assert_eq!(after_rename.matches.len(), 1);
    assert_eq!(after_rename.matches[0].path, "src/nested/gamma.rs");

    // Immediate delete removes the entry.
    fs::remove_file(root.join("src/nested/gamma.rs")).unwrap();
    assert!(
        search_file_entries(root, "gamma", 20, Default::default())
            .unwrap()
            .matches
            .is_empty()
    );

    // Creating and editing `.gitignore` and `.ignore` takes effect immediately.
    fs::write(root.join("src/nested/secret.log"), "secret_token\n").unwrap();
    assert_eq!(
        search_file_entries(root, "secret.log", 20, Default::default())
            .unwrap()
            .matches
            .len(),
        1
    );
    fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    assert!(
        search_file_entries(root, "secret.log", 20, Default::default())
            .unwrap()
            .matches
            .is_empty()
    );
    assert!(
        search_files_content(root, "secret_token", 20, false, false, false)
            .unwrap()
            .matches
            .is_empty()
    );
    fs::write(root.join(".ignore"), "!secret.log\n").unwrap();
    assert_eq!(
        search_file_entries(root, "secret.log", 20, Default::default())
            .unwrap()
            .matches
            .len(),
        1
    );
    assert_eq!(
        search_files_content(root, "secret_token", 20, false, false, false)
            .unwrap()
            .matches
            .len(),
        1
    );

    // Editing `.git/info/exclude` takes effect immediately.
    fs::write(root.join("src/nested/local.tmp"), "local_tmp_token\n").unwrap();
    assert_eq!(
        search_file_entries(root, "local.tmp", 20, Default::default())
            .unwrap()
            .matches
            .len(),
        1
    );
    fs::create_dir_all(root.join(".git/info")).unwrap();
    fs::write(root.join(".git/info/exclude"), "*.tmp\n").unwrap();
    assert!(
        search_file_entries(root, "local.tmp", 20, Default::default())
            .unwrap()
            .matches
            .is_empty()
    );
}

#[test]
fn content_search_preserves_crlf_unicode_whole_word_and_file_cap_semantics() {
    let temp = TestDir::new("search-byte-semantics");
    let root = temp.path();

    // CRLF lines, whole-word adjacency to ASCII and Unicode word chars, case-insensitive ASCII.
    fs::write(
        root.join("crlf.txt"),
        "alpha\r\nBETA beta\r\nébeta\r\nbetaé\r\nfoo_beta\r\n",
    )
    .unwrap();
    let ci_ww = search_files_content(root, "beta", 20, false, true, false).unwrap();
    assert!(!ci_ww.truncated);
    assert_eq!(ci_ww.matches.len(), 1);
    assert_eq!(ci_ww.matches[0].line, 2);
    assert_eq!(ci_ww.matches[0].preview, "BETA beta");
    assert_eq!(ci_ww.matches[0].match_ranges.len(), 2);

    let cs_hit = search_files_content(root, "BETA", 20, true, true, false).unwrap();
    assert_eq!(cs_hit.matches.len(), 1);
    assert_eq!(cs_hit.matches[0].line, 2);
    assert_eq!(cs_hit.matches[0].match_ranges.len(), 1);

    // Non-ASCII file with Kelvin sign U+212A still matches ASCII 'k' case-insensitively.
    fs::write(root.join("kelvin.txt"), "temp = \u{212A}\n").unwrap();
    let kelvin = search_files_content(root, "k", 20, false, false, false).unwrap();
    assert_eq!(kelvin.matches.len(), 1);
    assert_eq!(kelvin.matches[0].path, "kelvin.txt");

    // Non-ASCII case-sensitive search reports accurate UTF-16 preview offsets.
    fs::write(root.join("emoji.txt"), "🔍 needle here\n").unwrap();
    let emoji = search_files_content(root, "needle", 20, true, false, false).unwrap();
    assert_eq!(emoji.matches.len(), 1);
    assert_eq!(emoji.matches[0].match_ranges[0].start, 3); // '🔍' is 2 UTF-16 code units + ' '
    assert_eq!(emoji.matches[0].match_ranges[0].end, 9);

    // Binary file with NUL inside probe window is skipped; invalid UTF-8 is skipped.
    fs::write(root.join("bin.dat"), b"needle\0bytes").unwrap();
    fs::write(root.join("invalid.bin"), b"needle\xff\xfe").unwrap();
    let skip_bad = search_files_content(root, "needle", 20, true, false, false).unwrap();
    assert_eq!(skip_bad.matches.len(), 1);
    assert_eq!(skip_bad.matches[0].path, "emoji.txt");

    // Per-file cap of 100 matching lines sets `truncated = true` even when max_results > 100.
    fs::write(root.join("many.txt"), "cap_hit\n".repeat(105)).unwrap();
    let capped = search_files_content(root, "cap_hit", 500, true, false, false).unwrap();
    assert_eq!(capped.matches.len(), 100);
    assert!(capped.truncated);
}

#[test]
fn content_search_parallel_path_preserves_order_and_truncation() {
    let temp = TestDir::new("search-parallel-order");
    let root = temp.path();
    for idx in 0..200 {
        fs::write(
            root.join(format!("file_{idx:03}.txt")),
            format!("header\nparallel_needle_{idx:03}\nfooter\n"),
        )
        .unwrap();
    }
    let res = search_files_content(root, "parallel_needle_", 50, false, false, false).unwrap();
    assert!(res.truncated);
    assert_eq!(res.matches.len(), 50);
    let paths: Vec<&str> = res.matches.iter().map(|m| m.path.as_str()).collect();
    let expected: Vec<String> = (0..50).map(|idx| format!("file_{idx:03}.txt")).collect();
    assert_eq!(paths, expected.iter().map(String::as_str).collect::<Vec<_>>());
    assert!(res.matches.iter().all(|m| m.line == 2));

    let all = search_files_content(root, "parallel_needle_", 200, false, false, false).unwrap();
    assert!(!all.truncated);
    assert_eq!(all.matches.len(), 200);
}

#[test]
fn checkpoint_evidence_reads_the_snapshot_not_the_live_tree() {
    let temp = TestDir::new("evidence");
    let repo = temp.join("repo");
    init_repo(&repo);
    let head = write_and_commit(&repo, &[("README.md", "hello\n")], "initial");
    // Uncommitted work is part of the snapshot; a nested repository keeps its own.
    fs::create_dir_all(repo.join("docs")).unwrap();
    fs::write(repo.join("docs/report.md"), "report\n").unwrap();
    let nested = repo.join("libs/core");
    init_repo(&nested);
    write_and_commit(&nested, &[("lib.rs", "pub fn f() {}\n")], "nested");

    let tid = ThreadId::new("thread_evidence");
    let (git_ref, _) = capture_checkpoint(&repo, &tid, &RunId::new("run_1")).expect("capture");
    // Written after the checkpoint, so it is not evidence for that result.
    fs::write(repo.join("docs/late.md"), "late\n").unwrap();

    let paths = ["docs/report.md", "docs/late.md", "libs/core/lib.rs", "./README.md", "missing.txt"]
        .map(str::to_owned);
    let commits = [head.clone(), head[..10].to_owned(), "0123456789abcdef".to_owned()];
    let (found_paths, found_commits) =
        inspect_checkpoint_evidence(&repo, &git_ref, &paths, &commits).expect("inspect");
    assert_eq!(found_paths, vec![true, false, true, true, false]);
    assert_eq!(found_commits, vec![true, true, false]);
}
