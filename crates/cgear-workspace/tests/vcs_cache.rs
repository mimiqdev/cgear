use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_workspace::{
    GitBranchesSnapshot, GitChangeStatus, GitRefKind, GitStatusSnapshot, git_checkout_branch,
    git_commit, git_discard_file, git_list_branches, git_list_branches_paged, git_stage_all,
    git_stage_file, git_status, git_unstage_file,
};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-vcs-cache-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {} failed: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.name", "Test User"]);
    run_git(dir, &["config", "user.email", "test@example.com"]);
    fs::create_dir_all(dir.join("src/nested")).expect("mkdir src/nested");
    fs::write(dir.join("README.md"), "hello\n").expect("write README");
    fs::write(dir.join("src/nested/lib.rs"), "pub fn v() -> u32 { 1 }\n").expect("write lib.rs");
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

fn assert_status_matches_git_cli(repo: &Path, status: &GitStatusSnapshot) {
    let expected_branch = Command::new("git")
        .current_dir(repo)
        .args(["symbolic-ref", "--quiet", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty());
    let expected_head = Command::new("git")
        .current_dir(repo)
        .args(["rev-parse", "--verify", "HEAD^{commit}"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty());
    assert_eq!(status.branch, expected_branch, "branch mismatch");
    assert_eq!(status.head_commit, expected_head, "head_commit mismatch");

    let porcelain = Command::new("git")
        .current_dir(repo)
        .args(["status", "--porcelain=v1", "-z"])
        .output()
        .expect("git status");
    assert!(porcelain.status.success());
    let mut cli_paths = Vec::new();
    let records: Vec<&[u8]> = porcelain.stdout.split(|b| *b == 0).collect();
    let mut i = 0;
    while i < records.len() {
        let rec = records[i];
        i += 1;
        if rec.len() < 4 || (rec[0] == b'!' && rec[1] == b'!') {
            continue;
        }
        let path = String::from_utf8_lossy(&rec[3..]).into_owned();
        if matches!(rec[0], b'R' | b'C') || matches!(rec[1], b'R' | b'C') {
            i += 1;
        }
        cli_paths.push(path);
    }
    let got_paths: Vec<String> = status.entries.iter().map(|e| e.path.clone()).collect();
    assert_eq!(got_paths, cli_paths, "status entries mismatch");
}

fn assert_branches_match_fresh_refresh(repo: &Path) -> GitBranchesSnapshot {
    let cached = git_list_branches_paged(repo, GitRefKind::All, None, 0, 0, false, false)
        .expect("cached branches");
    let fresh = git_list_branches_paged(repo, GitRefKind::All, None, 0, 0, true, false)
        .expect("fresh branches");
    assert_eq!(cached.refs_revision, fresh.refs_revision);
    assert_eq!(cached.is_repo, fresh.is_repo);
    assert_eq!(cached.has_primary_remote, fresh.has_primary_remote);
    assert_eq!(cached.is_at_repository_root, fresh.is_at_repository_root);
    assert_eq!(cached.current, fresh.current);
    assert_eq!(cached.total_count, fresh.total_count);
    assert_eq!(cached.branches, fresh.branches);
    cached
}

#[test]
fn status_cache_invalidates_on_worktree_edits_and_index_ops() {
    let dir = TempDir::new("worktree-edits");
    let repo = dir.path();
    init_repo(repo);

    // Warm clean snapshot.
    let s0 = git_status(repo).expect("clean status");
    assert!(s0.entries.is_empty());
    assert_eq!(s0.branch.as_deref(), Some("main"));
    assert!(s0.is_default_ref);
    assert_status_matches_git_cli(repo, &s0);

    // Edit existing nested file.
    fs::write(repo.join("src/nested/lib.rs"), "pub fn v() -> u32 { 2 }\n").expect("edit");
    let s1 = git_status(repo).expect("after edit");
    assert_eq!(s1.entries.len(), 1);
    assert_eq!(s1.entries[0].path, "src/nested/lib.rs");
    assert!(s1.entries[0].unstaged && !s1.entries[0].staged);
    assert_status_matches_git_cli(repo, &s1);

    // Create untracked file inside a brand-new directory.
    fs::create_dir_all(repo.join("src/fresh")).expect("mkdir fresh");
    fs::write(repo.join("src/fresh/new.rs"), "pub fn n() {}\n").expect("write new.rs");
    let s2 = git_status(repo).expect("after create");
    assert_status_matches_git_cli(repo, &s2);
    assert!(s2.entries.iter().any(|e| e.path.starts_with("src/fresh")));

    // Stage one file, verify staged flag immediately.
    git_stage_file(repo, "src/nested/lib.rs").expect("stage lib.rs");
    let s3 = git_status(repo).expect("after stage");
    let lib = s3
        .entries
        .iter()
        .find(|e| e.path == "src/nested/lib.rs")
        .expect("lib entry");
    assert!(lib.staged && !lib.unstaged);
    assert_status_matches_git_cli(repo, &s3);

    // Unstage it.
    git_unstage_file(repo, "src/nested/lib.rs").expect("unstage lib.rs");
    let s4 = git_status(repo).expect("after unstage");
    let lib = s4
        .entries
        .iter()
        .find(|e| e.path == "src/nested/lib.rs")
        .expect("lib entry");
    assert!(!lib.staged && lib.unstaged);
    assert_status_matches_git_cli(repo, &s4);

    // Delete tracked file and verify.
    fs::remove_file(repo.join("README.md")).expect("delete README");
    let s5 = git_status(repo).expect("after delete");
    let readme = s5
        .entries
        .iter()
        .find(|e| e.path == "README.md")
        .expect("readme entry");
    assert_eq!(readme.status, GitChangeStatus::Deleted);
    assert_status_matches_git_cli(repo, &s5);

    // Discard README restores it immediately.
    let s6 = git_discard_file(repo, "README.md").expect("discard README");
    assert!(s6.entries.iter().all(|e| e.path != "README.md"));
    assert_status_matches_git_cli(repo, &s6);

    // External chmod changes mode on Linux.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = repo.join("README.md");
        let mut perms = fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).expect("chmod");
        let s_chmod = git_status(repo).expect("after chmod");
        assert!(s_chmod.entries.iter().any(|e| e.path == "README.md"));
        assert_status_matches_git_cli(repo, &s_chmod);
    }

    // `.gitignore` update immediately hides untracked files.
    fs::write(repo.join(".gitignore"), "src/fresh/\n").expect("write .gitignore");
    let s_ign = git_status(repo).expect("after gitignore");
    assert!(!s_ign.entries.iter().any(|e| e.path.starts_with("src/fresh")));
    assert_status_matches_git_cli(repo, &s_ign);

    // Stage all & commit.
    git_stage_all(repo).expect("stage all");
    let committed = git_commit(repo, "update files").expect("commit");
    let s7 = git_status(repo).expect("after commit");
    assert!(s7.entries.is_empty());
    assert_eq!(s7.head_commit.as_deref(), Some(committed.commit_sha.as_str()));
    assert_status_matches_git_cli(repo, &s7);
}

#[test]
fn status_and_branches_invalidate_on_force_added_ignored_file() {
    let dir = TempDir::new("ignored-force-add");
    let repo = dir.path();
    init_repo(repo);
    fs::write(repo.join(".gitignore"), "ignored/\n").expect("write gitignore");
    fs::create_dir_all(repo.join("ignored")).expect("mkdir ignored");
    fs::write(repo.join("ignored/tracked.txt"), "one\n").expect("write tracked");
    run_git(repo, &["add", ".gitignore"]);
    run_git(repo, &["add", "-f", "ignored/tracked.txt"]);
    run_git(repo, &["commit", "-m", "add force-tracked file"]);

    // Modify the force-tracked file inside ignored/.
    fs::write(repo.join("ignored/tracked.txt"), "two\n").expect("edit tracked");
    let s1 = git_status(repo).expect("status 1");
    assert!(s1.entries.iter().any(|e| e.path == "ignored/tracked.txt"));
    assert_status_matches_git_cli(repo, &s1);

    // Modify it back to original content; must NOT serve stale dirty entry.
    fs::write(repo.join("ignored/tracked.txt"), "one\n").expect("revert tracked");
    let s2 = git_status(repo).expect("status 2");
    assert!(s2.entries.is_empty(), "expected clean status after revert, got {:?}", s2.entries);
    assert_status_matches_git_cli(repo, &s2);
}

#[test]
fn branches_and_status_invalidate_on_external_git_and_packed_refs() {
    let dir = TempDir::new("packed-refs");
    let repo = dir.path();
    init_repo(repo);

    let b0 = git_list_branches(repo).expect("initial branches");
    assert_eq!(b0.current.as_deref(), Some("main"));
    assert_eq!(b0.branches.len(), 1);

    // External `git checkout -b feature/alpha`.
    run_git(repo, &["checkout", "-b", "feature/alpha"]);
    fs::write(repo.join("alpha.txt"), "a\n").expect("write alpha");
    run_git(repo, &["add", "alpha.txt"]);
    run_git(repo, &["commit", "-m", "alpha commit"]);

    let b1 = assert_branches_match_fresh_refresh(repo);
    assert_eq!(b1.current.as_deref(), Some("feature/alpha"));
    assert_eq!(b1.branches.len(), 2);
    let s1 = git_status(repo).expect("status on alpha");
    assert_eq!(s1.branch.as_deref(), Some("feature/alpha"));
    assert!(!s1.is_default_ref);
    assert_eq!(s1.ahead_of_default_count, 1);
    assert_eq!(s1.ahead, 1);
    assert_eq!(s1.behind, 0);
    assert_status_matches_git_cli(repo, &s1);

    // Pack all refs so loose files disappear and live in `.git/packed-refs`.
    run_git(repo, &["pack-refs", "--all"]);
    let b2 = assert_branches_match_fresh_refresh(repo);
    assert_eq!(b2.refs_revision, b1.refs_revision);
    assert_eq!(b2.current.as_deref(), Some("feature/alpha"));

    // Directly update packed-refs (simulating external ref packing/update) to point feature/beta.
    let main_sha = run_git(repo, &["rev-parse", "refs/heads/main"]);
    let packed_path = repo.join(".git/packed-refs");
    let mut packed = fs::read_to_string(&packed_path).expect("read packed-refs");
    packed.push_str(&format!("{main_sha} refs/heads/feature/beta\n"));
    fs::write(&packed_path, packed).expect("write packed-refs");

    let b3 = assert_branches_match_fresh_refresh(repo);
    assert!(b3.branches.iter().any(|b| b.name == "feature/beta"));

    // In-process checkout back to main.
    let s_main = git_checkout_branch(repo, "main", false).expect("checkout main");
    assert_eq!(s_main.branch.as_deref(), Some("main"));
    assert!(s_main.is_default_ref);
    assert_eq!(s_main.ahead_of_default_count, 0);
    let b4 = assert_branches_match_fresh_refresh(repo);
    assert_eq!(b4.current.as_deref(), Some("main"));

    // External `git stash` invalidates status.
    fs::write(repo.join("README.md"), "stashed edit\n").expect("dirty README");
    let s_dirty = git_status(repo).expect("dirty before stash");
    assert_eq!(s_dirty.entries.len(), 1);
    run_git(repo, &["stash", "push", "-m", "tmp"]);
    let s_clean = git_status(repo).expect("clean after stash");
    assert!(s_clean.entries.is_empty());
    assert_status_matches_git_cli(repo, &s_clean);

    // Subdirectory call reports is_at_repository_root = false and sees edits outside subdir.
    let sub = repo.join("src/nested");
    let b_sub = git_list_branches(&sub).expect("subdir branches");
    assert_eq!(b_sub.is_at_repository_root, Some(false));
    let s_sub0 = git_status(&sub).expect("subdir clean status");
    assert!(s_sub0.entries.is_empty());
    fs::write(repo.join("README.md"), "outside subdir\n").expect("edit README");
    let s_sub1 = git_status(&sub).expect("subdir dirty status");
    assert!(s_sub1.entries.iter().any(|e| e.path == "README.md"));
}

#[test]
fn detached_head_and_unborn_branch_parity() {
    // Unborn repository.
    let unborn_dir = TempDir::new("unborn");
    let unborn = unborn_dir.path();
    run_git(unborn, &["init", "-b", "main"]);
    run_git(unborn, &["config", "user.name", "Test User"]);
    run_git(unborn, &["config", "user.email", "test@example.com"]);

    let bu0 = git_list_branches(unborn).expect("unborn branches");
    assert!(bu0.is_repo);
    assert_eq!(bu0.current.as_deref(), Some("main"));
    assert!(bu0.branches.is_empty());
    assert_eq!(bu0.total_count, 0);

    let su0 = git_status(unborn).expect("unborn status");
    assert_eq!(su0.branch.as_deref(), Some("main"));
    assert_eq!(su0.head_commit, None);
    assert!(su0.is_default_ref);
    assert_status_matches_git_cli(unborn, &su0);

    // Create first commit on unborn repo -> cache invalidates immediately.
    fs::write(unborn.join("first.txt"), "1\n").expect("write first");
    git_stage_all(unborn).expect("stage first");
    let first = git_commit(unborn, "first").expect("commit first");
    let su1 = git_status(unborn).expect("after first commit");
    assert_eq!(su1.head_commit.as_deref(), Some(first.commit_sha.as_str()));
    let bu1 = assert_branches_match_fresh_refresh(unborn);
    assert_eq!(bu1.branches.len(), 1);

    // Second commit, then detach HEAD to first commit.
    fs::write(unborn.join("second.txt"), "2\n").expect("write second");
    git_stage_all(unborn).expect("stage second");
    let second = git_commit(unborn, "second").expect("commit second");

    run_git(unborn, &["checkout", "--detach", &first.commit_sha]);
    let sd1 = git_status(unborn).expect("detached status");
    assert_eq!(sd1.branch, None);
    assert_eq!(sd1.head_commit.as_deref(), Some(first.commit_sha.as_str()));
    assert!(!sd1.is_default_ref);
    assert_status_matches_git_cli(unborn, &sd1);
    let bd1 = assert_branches_match_fresh_refresh(unborn);
    assert_eq!(bd1.current, None);
    assert!(bd1.branches.iter().all(|b| !b.current));

    // Move detached HEAD to second commit.
    run_git(unborn, &["checkout", "--detach", &second.commit_sha]);
    let sd2 = git_status(unborn).expect("detached moved");
    assert_eq!(sd2.branch, None);
    assert_eq!(sd2.head_commit.as_deref(), Some(second.commit_sha.as_str()));
    assert_status_matches_git_cli(unborn, &sd2);
}

#[test]
fn upstream_ahead_behind_and_remote_default_parity() {
    let dir = TempDir::new("upstream");
    let bare = dir.path().join("remote.git");
    let clone = dir.path().join("work");
    fs::create_dir_all(&bare).expect("mkdir bare");
    run_git(&bare, &["init", "--bare", "-b", "main"]);

    let seed = dir.path().join("seed");
    fs::create_dir_all(&seed).expect("mkdir seed");
    init_repo(&seed);
    run_git(&seed, &["remote", "add", "origin", bare.to_str().unwrap()]);
    run_git(&seed, &["push", "-u", "origin", "main"]);

    run_git(dir.path(), &["clone", bare.to_str().unwrap(), clone.to_str().unwrap()]);
    run_git(&clone, &["config", "user.name", "Test User"]);
    run_git(&clone, &["config", "user.email", "test@example.com"]);

    // Advance remote by 2 commits via seed.
    fs::write(seed.join("r1.txt"), "r1\n").expect("write r1");
    run_git(&seed, &["add", "r1.txt"]);
    run_git(&seed, &["commit", "-m", "remote 1"]);
    fs::write(seed.join("r2.txt"), "r2\n").expect("write r2");
    run_git(&seed, &["add", "r2.txt"]);
    run_git(&seed, &["commit", "-m", "remote 2"]);
    run_git(&seed, &["push", "origin", "main"]);

    // Advance local clone by 1 commit.
    fs::write(clone.join("l1.txt"), "l1\n").expect("write l1");
    run_git(&clone, &["add", "l1.txt"]);
    run_git(&clone, &["commit", "-m", "local 1"]);

    // Fetch updates refs/remotes/origin/main (and invalidates cache!).
    let s_before = git_status(&clone).expect("status before fetch");
    assert_eq!(s_before.ahead, 1);
    assert_eq!(s_before.behind, 0);
    assert!(s_before.has_primary_remote);
    assert!(s_before.has_upstream);
    assert_eq!(s_before.upstream_ref.as_deref(), Some("origin/main"));
    assert!(s_before.is_default_ref);

    run_git(&clone, &["fetch", "origin"]);
    let s_after = git_status(&clone).expect("status after fetch");
    assert_eq!(s_after.ahead, 1);
    assert_eq!(s_after.behind, 2);
    assert_eq!(s_after.upstream_ref.as_deref(), Some("origin/main"));
    assert_status_matches_git_cli(&clone, &s_after);

    let br = assert_branches_match_fresh_refresh(&clone);
    let main_entry = br.branches.iter().find(|b| b.name == "main").expect("main");
    assert!(main_entry.is_default);
    assert_eq!(main_entry.upstream_ref.as_deref(), Some("origin/main"));
    assert!(br.has_primary_remote);

    // Unicode branch search & pagination parity.
    run_git(&clone, &["checkout", "-b", "feature/όσος"]);
    let page1 = git_list_branches_paged(&clone, GitRefKind::Local, Some("ΟΣ"), 0, 1, false, false)
        .expect("unicode search");
    assert_eq!(page1.branches.len(), 1);
    assert_eq!(page1.branches[0].name, "feature/όσος");
}

#[test]
fn linked_worktree_occupancy_and_cross_worktree_invalidation() {
    let dir = TempDir::new("linked-wt");
    let main_repo = dir.path().join("main");
    let wt_path = dir.path().join("wt-feature");
    fs::create_dir_all(&main_repo).expect("mkdir main");
    init_repo(&main_repo);

    // Warm main cache before creating worktree.
    let b0 = git_list_branches(&main_repo).expect("main branches before wt");
    assert_eq!(b0.branches.len(), 1);

    run_git(
        &main_repo,
        &["worktree", "add", "-b", "feature/wt", wt_path.to_str().unwrap()],
    );

    let canonical_wt = fs::canonicalize(&wt_path).expect("canonical wt");
    let canonical_main = fs::canonicalize(&main_repo).expect("canonical main");

    // Main repo cache must see new branch + linked worktree path immediately.
    let b_main = assert_branches_match_fresh_refresh(&main_repo);
    let wt_branch = b_main
        .branches
        .iter()
        .find(|b| b.name == "feature/wt")
        .expect("feature/wt in main");
    assert_eq!(
        wt_branch.worktree_path.as_deref(),
        Some(canonical_wt.to_string_lossy().as_ref())
    );

    // Linked worktree sees its own branch and main's worktree path.
    let b_wt = assert_branches_match_fresh_refresh(&wt_path);
    assert_eq!(b_wt.current.as_deref(), Some("feature/wt"));
    let main_branch = b_wt
        .branches
        .iter()
        .find(|b| b.name == "main")
        .expect("main in wt");
    assert_eq!(
        main_branch.worktree_path.as_deref(),
        Some(canonical_main.to_string_lossy().as_ref())
    );

    // Edit & commit inside linked worktree invalidates linked worktree status and main branches.
    fs::write(wt_path.join("wt.txt"), "worktree\n").expect("write wt.txt");
    let s_wt = git_status(&wt_path).expect("wt dirty status");
    assert!(s_wt.entries.iter().any(|e| e.path == "wt.txt"));
    assert_status_matches_git_cli(&wt_path, &s_wt);

    git_stage_all(&wt_path).expect("stage wt");
    let c_wt = git_commit(&wt_path, "wt commit").expect("commit wt");
    let b_main_after = assert_branches_match_fresh_refresh(&main_repo);
    let wt_branch_after = b_main_after
        .branches
        .iter()
        .find(|b| b.name == "feature/wt")
        .expect("feature/wt after commit");
    assert_eq!(
        wt_branch_after.head_sha.as_deref(),
        Some(c_wt.commit_sha.as_str())
    );

    // Pack refs from main; linked worktree sees it cleanly.
    run_git(&main_repo, &["pack-refs", "--all"]);
    let b_wt_packed = assert_branches_match_fresh_refresh(&wt_path);
    assert_eq!(b_wt_packed.refs_revision, b_main_after.refs_revision);
}

#[test]
fn non_standard_reftable_marker_falls_back_cleanly() {
    let dir = TempDir::new("reftable-fallback");
    let repo = dir.path();
    init_repo(repo);

    // Create a synthetic `reftable/` marker dir (not actually using reftable backend);
    // fast_refs must detect it and delegate cleanly to `git` without failing.
    fs::create_dir_all(repo.join(".git/reftable")).expect("mkdir reftable");
    let status = git_status(repo).expect("status with reftable marker");
    assert_eq!(status.branch.as_deref(), Some("main"));
    assert_status_matches_git_cli(repo, &status);

    let branches = git_list_branches(repo).expect("branches with reftable marker");
    assert_eq!(branches.current.as_deref(), Some("main"));
    assert_eq!(branches.branches.len(), 1);
}
