use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_contracts::{GitBranchesSnapshot, GitRefKind};
use cgear_workspace::git_list_branches_paged;

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("cgear-vcs-refs-{label}-{}", uuid::Uuid::new_v4()));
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

fn run_git(cwd: &Path, args: &[&str], envs: &[(&str, &str)]) -> String {
    let mut command = Command::new("git");
    command
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0");
    for (key, value) in envs {
        command.env(key, value);
    }
    let output = command
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {args:?}: {error}"));
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn git(cwd: &Path, args: &[&str]) -> String {
    run_git(cwd, args, &[])
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-q", "-b", "main"]);
    git(dir, &["config", "user.name", "Test User"]);
    git(dir, &["config", "user.email", "test@example.com"]);
}

fn commit_empty_at(dir: &Path, date: &str, message: &str) -> String {
    run_git(
        dir,
        &["commit", "--allow-empty", "-qm", message],
        &[("GIT_AUTHOR_DATE", date), ("GIT_COMMITTER_DATE", date)],
    );
    git(dir, &["rev-parse", "HEAD"])
}

fn branch_keys(snapshot: &GitBranchesSnapshot) -> Vec<(bool, String)> {
    snapshot
        .branches
        .iter()
        .map(|branch| (branch.is_remote, branch.name.clone()))
        .collect()
}

fn branch_names(snapshot: &GitBranchesSnapshot) -> Vec<&str> {
    snapshot
        .branches
        .iter()
        .map(|branch| branch.name.as_str())
        .collect()
}

#[test]
fn refresh_re_reads_local_refs_without_fetching() {
    let temp = TestDir::new("refresh");
    let bare = temp.join("remote.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "--bare", "-q", "-b", "main"]);

    let repo = temp.join("repo");
    init_repo(&repo);
    git(&repo, &["checkout", "-q", "-B", "main"]);
    git(&repo, &["remote", "add", "origin", &bare.to_string_lossy()]);
    let main_sha = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "initial");
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    // Another clone publishes a branch to the local bare remote.
    let other = temp.join("other");
    git(
        &temp.path(),
        &[
            "clone",
            "-q",
            &bare.to_string_lossy(),
            &other.to_string_lossy(),
        ],
    );
    git(&other, &["config", "user.name", "Other User"]);
    git(&other, &["config", "user.email", "other@example.com"]);
    git(&other, &["checkout", "-q", "-b", "remote-only-new"]);
    commit_empty_at(&other, "2026-01-02T00:00:00Z", "remote only");
    git(&other, &["push", "-q", "origin", "remote-only-new"]);

    let before = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, true, true)
        .expect("list remote refs before local update");
    assert!(
        !before
            .branches
            .iter()
            .any(|branch| branch.name == "origin/remote-only-new")
    );
    let show_ref = Command::new("git")
        .current_dir(&repo)
        .args([
            "show-ref",
            "--verify",
            "--quiet",
            "refs/remotes/origin/remote-only-new",
        ])
        .status()
        .expect("run show-ref");
    assert!(
        !show_ref.success(),
        "refresh must not fetch remote-tracking refs"
    );

    assert!(
        git_list_branches_paged(
            &repo,
            GitRefKind::Local,
            Some("local-outside"),
            0,
            0,
            true,
            false,
        )
        .unwrap()
        .branches
        .is_empty()
    );
    git(&repo, &["branch", "local-outside"]);
    let refreshed_local = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        Some("local-outside"),
        0,
        0,
        true,
        false,
    )
    .expect("refreshed local refs");
    assert_eq!(branch_names(&refreshed_local), vec!["local-outside"]);

    // A locally updated tracking ref is visible on the next local-only refreshed read.
    git(
        &repo,
        &[
            "update-ref",
            "refs/remotes/origin/remote-only-new",
            &main_sha,
        ],
    );
    let after_update = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, true, true)
        .expect("refresh after local tracking update");
    assert_eq!(
        branch_names(&after_update),
        vec!["origin/main", "origin/remote-only-new"]
    );
}

#[test]
fn ref_kind_filtering_and_remote_shadowing_follow_local_matches() {
    let temp = TestDir::new("shadow");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "base");

    for branch in ["feature/a", "feature/b", "origin/collision"] {
        git(&repo, &["branch", branch]);
    }
    let origin = temp.join("origin.git");
    let team = temp.join("team.git");
    fs::create_dir_all(&origin).unwrap();
    fs::create_dir_all(&team).unwrap();
    git(
        &repo,
        &["remote", "add", "origin", &origin.to_string_lossy()],
    );
    git(
        &repo,
        &["remote", "add", "team/upstream", &team.to_string_lossy()],
    );
    for remote_ref in [
        "refs/remotes/origin/main",
        "refs/remotes/origin/feature/a",
        "refs/remotes/origin/collision",
        "refs/remotes/origin/remote-only",
        "refs/remotes/team/upstream/feature/a",
        "refs/remotes/team/upstream/remote-only2",
    ] {
        git(&repo, &["update-ref", remote_ref, &base]);
    }
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    let local = git_list_branches_paged(&repo, GitRefKind::Local, None, 0, 0, false, false)
        .expect("local refs");
    assert_eq!(local.total_count, 4);
    assert!(local.branches.iter().all(|branch| !branch.is_remote));

    // Mixed view hides exact local/remote name collisions and origin refs shadowed by local names.
    let mixed = git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, false)
        .expect("mixed refs");
    assert_eq!(mixed.total_count, 7);
    let mixed_names = branch_names(&mixed);
    assert!(
        !mixed
            .branches
            .iter()
            .any(|b| b.is_remote && b.name == "origin/main")
    );
    assert!(
        !mixed
            .branches
            .iter()
            .any(|b| b.is_remote && b.name == "origin/feature/a")
    );
    assert!(
        !mixed
            .branches
            .iter()
            .any(|b| b.is_remote && b.name == "origin/collision")
    );
    assert!(mixed_names.contains(&"origin/remote-only"));
    let team_feature = mixed
        .branches
        .iter()
        .find(|branch| branch.name == "team/upstream/feature/a")
        .expect("slash-named remote keeps its branch");
    assert_eq!(team_feature.remote_name.as_deref(), Some("team/upstream"));
    assert!(
        mixed
            .branches
            .iter()
            .any(|branch| branch.name == "origin/collision" && !branch.is_remote)
    );

    // Remote-only view hides origin shadows by derived short local names, but keeps exact full-name
    // collisions such as the local branch named `origin/collision`.
    let remote_shadowed =
        git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, false, false)
            .expect("remote-only shadowed refs");
    assert_eq!(
        branch_names(&remote_shadowed),
        vec![
            "origin/collision",
            "origin/remote-only",
            "team/upstream/feature/a",
            "team/upstream/remote-only2",
        ]
    );
    assert!(
        remote_shadowed
            .branches
            .iter()
            .all(|branch| branch.is_remote)
    );

    // includeMatchingRemoteRefs disables shadowing for remote/all views.
    let remote_all = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, false, true)
        .expect("remote-only all refs");
    assert_eq!(remote_all.total_count, 6);
    assert_eq!(branch_names(&remote_all)[0], "origin/main");
    assert!(
        remote_all
            .branches
            .iter()
            .any(|branch| branch.name == "origin/feature/a")
    );

    let all_with_matching =
        git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, true)
            .expect("all refs with matching remotes");
    assert_eq!(all_with_matching.total_count, 10);
    let unique_keys: HashSet<(bool, String)> =
        branch_keys(&all_with_matching).into_iter().collect();
    assert_eq!(unique_keys.len(), 10);
    assert!(
        all_with_matching
            .branches
            .iter()
            .any(|branch| branch.name == "origin/collision" && !branch.is_remote)
    );
    assert!(
        all_with_matching
            .branches
            .iter()
            .any(|branch| branch.name == "origin/collision" && branch.is_remote)
    );

    // Local + query + includeMatchingRemoteRefs keeps the C-Gear search extension.
    let local_query = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        Some("remote-only"),
        0,
        0,
        false,
        true,
    )
    .expect("local query with matching remotes");
    assert_eq!(
        branch_names(&local_query),
        vec!["origin/remote-only", "team/upstream/remote-only2"]
    );
    let collision_query = git_list_branches_paged(
        &repo,
        GitRefKind::Local,
        Some("collision"),
        0,
        0,
        false,
        true,
    )
    .expect("local/remote exact collision query");
    let collision_keys = branch_keys(&collision_query);
    assert_eq!(
        collision_keys,
        vec![
            (false, "origin/collision".to_owned()),
            (true, "origin/collision".to_owned()),
        ]
    );
}

#[test]
fn sorting_prioritizes_current_default_and_recency_then_name() {
    let temp = TestDir::new("sorting");
    let repo = temp.join("repo");
    init_repo(&repo);
    git(&repo, &["checkout", "-q", "-B", "main"]);
    let main_sha = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "main base");

    git(&repo, &["checkout", "-q", "-b", "old"]);
    let old_sha = commit_empty_at(&repo, "2026-01-02T00:00:00Z", "old");

    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["checkout", "-q", "-b", "mid"]);
    commit_empty_at(&repo, "2026-01-03T00:00:00Z", "mid");

    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["checkout", "-q", "-b", "new"]);
    let new_sha = commit_empty_at(&repo, "2026-01-04T00:00:00Z", "new");

    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["checkout", "-q", "-b", "tie-b"]);
    commit_empty_at(&repo, "2026-01-05T00:00:00Z", "tie b");

    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["checkout", "-q", "-b", "tie-a"]);
    commit_empty_at(&repo, "2026-01-05T00:00:00Z", "tie a");

    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["checkout", "-q", "-b", "feature-work"]);
    commit_empty_at(&repo, "2025-12-31T00:00:00Z", "kernel current branch");

    let remote = temp.join("remote.git");
    fs::create_dir_all(&remote).unwrap();
    git(
        &repo,
        &["remote", "add", "origin", &remote.to_string_lossy()],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/main", &main_sha],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/remote-old", &old_sha],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/remote-new", &new_sha],
    );
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    let local = git_list_branches_paged(&repo, GitRefKind::Local, None, 0, 0, false, false)
        .expect("sorted local refs");
    assert_eq!(local.current.as_deref(), Some("feature-work"));
    assert_eq!(
        branch_names(&local),
        vec![
            "feature-work",
            "main",
            "tie-a",
            "tie-b",
            "new",
            "mid",
            "old",
        ]
    );

    // Mixed view hides origin/main, and remote defaults would precede other locals when shown.
    let mixed = git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, false)
        .expect("sorted mixed refs");
    assert_eq!(
        branch_names(&mixed),
        vec![
            "feature-work",
            "main",
            "tie-a",
            "tie-b",
            "new",
            "mid",
            "old",
            "origin/remote-new",
            "origin/remote-old",
        ]
    );

    let remotes = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, false, true)
        .expect("sorted remote refs");
    assert_eq!(
        branch_names(&remotes),
        vec!["origin/main", "origin/remote-new", "origin/remote-old"]
    );

    // All view places the default remote between default locals and other locals.
    let all_with_matching =
        git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, true)
            .expect("sorted all refs");
    assert_eq!(
        branch_names(&all_with_matching),
        vec![
            "feature-work",
            "main",
            "origin/main",
            "tie-a",
            "tie-b",
            "new",
            "mid",
            "old",
            "origin/remote-new",
            "origin/remote-old",
        ]
    );
}

#[test]
fn default_branch_falls_back_to_first_remote_when_origin_absent() {
    let temp = TestDir::new("fallback-default");
    let repo = temp.join("repo");
    init_repo(&repo);
    git(&repo, &["checkout", "-q", "-B", "trunk"]);
    let trunk_sha = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "trunk base");

    git(&repo, &["checkout", "-q", "-b", "feature-b"]);
    commit_empty_at(&repo, "2026-01-02T00:00:00Z", "feature b");

    git(&repo, &["checkout", "-q", "trunk"]);
    git(&repo, &["checkout", "-q", "-b", "feature-current"]);
    commit_empty_at(&repo, "2026-01-03T00:00:00Z", "feature current");

    let upstream = temp.join("upstream.git");
    fs::create_dir_all(&upstream).unwrap();
    git(
        &repo,
        &["remote", "add", "upstream", &upstream.to_string_lossy()],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/upstream/trunk", &trunk_sha],
    );
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/upstream/HEAD",
            "refs/remotes/upstream/trunk",
        ],
    );

    let local = git_list_branches_paged(&repo, GitRefKind::Local, None, 0, 0, false, false)
        .expect("local refs with fallback default");
    assert_eq!(
        branch_names(&local),
        vec!["feature-current", "trunk", "feature-b"]
    );

    let remote = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, false, true)
        .expect("remote refs with fallback default");
    assert_eq!(branch_names(&remote), vec!["upstream/trunk"]);
}

#[test]
fn pagination_is_unique_and_stable_across_filtered_pages() {
    let temp = TestDir::new("pagination");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "base");
    for index in 0..8 {
        git(&repo, &["branch", &format!("branch-{index:02}")]);
    }
    let remote = temp.join("remote.git");
    fs::create_dir_all(&remote).unwrap();
    git(
        &repo,
        &["remote", "add", "origin", &remote.to_string_lossy()],
    );
    for remote_ref in [
        "refs/remotes/origin/main",
        "refs/remotes/origin/branch-00",
        "refs/remotes/origin/remote-01",
    ] {
        git(&repo, &["update-ref", remote_ref, &base]);
    }
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    fn collect_pages(
        repo: &Path,
        ref_kind: GitRefKind,
        query: Option<&str>,
        include_matching: bool,
        limit: usize,
    ) -> (Vec<(bool, String)>, Vec<usize>, usize) {
        let mut collected = Vec::new();
        let mut page_sizes = Vec::new();
        let mut cursor = 0usize;
        let mut expected_total = None;
        loop {
            let page = git_list_branches_paged(
                repo,
                ref_kind,
                query,
                cursor,
                limit,
                false,
                include_matching,
            )
            .expect("page");
            let total_count = page.total_count;
            if let Some(expected) = expected_total {
                assert_eq!(expected, total_count);
            } else {
                expected_total = Some(total_count);
            }
            page_sizes.push(page.branches.len());
            collected.extend(branch_keys(&page));
            match page.next_cursor {
                Some(next) => {
                    assert!(page.has_more);
                    assert_eq!(next, cursor + page.branches.len());
                    assert!(next > cursor);
                    cursor = next;
                }
                None => {
                    assert!(!page.has_more);
                    break;
                }
            }
        }
        (collected, page_sizes, expected_total.unwrap_or(0))
    }

    // Mixed view shadowed origin/main and origin/branch-00: 9 locals + 1 remote-only = 10.
    let (all_pages, sizes, total) = collect_pages(&repo, GitRefKind::All, None, false, 3);
    assert_eq!(total, all_pages.len());
    assert_eq!(all_pages.len(), 10);
    assert_eq!(sizes, vec![3, 3, 3, 1]);
    let mut unique = HashSet::new();
    for key in &all_pages {
        assert!(unique.insert(key.clone()), "duplicate page entry: {key:?}");
    }
    let direct = git_list_branches_paged(&repo, GitRefKind::All, None, 0, 0, false, false)
        .expect("direct all");
    assert_eq!(branch_keys(&direct), all_pages);

    // Filtered pagination counts only matches and never duplicates them across pages.
    let (filtered_pages, filtered_sizes, filtered_total) =
        collect_pages(&repo, GitRefKind::Local, Some("branch-0"), false, 3);
    assert_eq!(filtered_total, 8);
    assert_eq!(filtered_pages.len(), 8);
    assert_eq!(filtered_sizes, vec![3, 3, 2]);
    let mut filtered_unique = HashSet::new();
    for key in &filtered_pages {
        assert!(filtered_unique.insert(key.clone()));
    }

    // Cursor past the end returns an empty page with the full count; limit=0 returns the rest.
    let past_end = git_list_branches_paged(&repo, GitRefKind::Local, None, 99, 5, false, false)
        .expect("past end");
    assert!(past_end.branches.is_empty());
    assert_eq!(past_end.total_count, 9);
    assert!(!past_end.has_more);
    assert_eq!(past_end.next_cursor, None);

    let tail =
        git_list_branches_paged(&repo, GitRefKind::Local, None, 7, 0, false, false).expect("tail");
    assert_eq!(tail.total_count, 9);
    assert_eq!(tail.branches.len(), 2);
    assert!(!tail.has_more);
    assert_eq!(tail.next_cursor, None);
}

#[test]
fn unicode_search_matches_localized_case_and_composed_forms() {
    let temp = TestDir::new("unicode");
    let repo = temp.join("repo");
    init_repo(&repo);
    commit_empty_at(&repo, "2026-01-01T00:00:00Z", "base");

    for branch in [
        "ko/한",
        "vi/ệ",
        "el/ἄ",
        "feature/ΟΣΑ",
        "Feature/Cafe-menu",
        "feature/café",
        "fix/cafe\u{301}",
        "fix/café\u{327}",
        "other",
    ] {
        git(&repo, &["branch", branch]);
    }

    let cases: &[(&str, &[&str])] = &[
        ("ko/\u{1112}\u{1161}\u{11ab}", &["ko/한"]),
        ("vi/e\u{323}\u{302}", &["vi/ệ"]),
        ("el/α\u{313}\u{301}", &["el/ἄ"]),
        ("feature/ΟΣ", &["feature/ΟΣΑ"]),
        ("feature/οσ", &["feature/ΟΣΑ"]),
        ("FEATURE/CAFE", &["Feature/Cafe-menu", "feature/café"]),
        (
            "café",
            &["feature/café", "fix/cafe\u{301}", "fix/café\u{327}"],
        ),
        (
            "CAFÉ",
            &["feature/café", "fix/cafe\u{301}", "fix/café\u{327}"],
        ),
        (
            "cafe\u{301}",
            &["feature/café", "fix/cafe\u{301}"],
        ),
        ("fix/café", &["fix/cafe\u{301}", "fix/café\u{327}"]),
        ("fix/cafe\u{301}", &["fix/cafe\u{301}"]),
        ("no-such-branch", &[]),
    ];

    for (query, expected) in cases {
        let snapshot =
            git_list_branches_paged(&repo, GitRefKind::Local, Some(query), 0, 0, false, false)
                .unwrap_or_else(|error| panic!("query {query:?} failed: {error}"));
        assert_eq!(
            branch_names(&snapshot),
            *expected,
            "unexpected matches for query {query:?}"
        );
        assert_eq!(snapshot.total_count, expected.len());
    }
}

#[test]
fn branch_metadata_survives_pagination_and_linked_worktree_path_separators() {
    let dir = TestDir::new("worktree-metadata");
    let repo = dir.join("repo");
    init_repo(&repo);
    let head = commit_empty_at(&repo, "2026-01-01T00:00:00Z", "base");
    git(&repo, &["remote", "add", "origin", "../remote"]);
    git(&repo, &["update-ref", "refs/remotes/origin/main", &head]);
    git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    git(&repo, &["branch", "-u", "origin/main", "main"]);
    let other = dir.join("linked\tworktree\nsecond line ");
    git(&repo, &["worktree", "add", "-b", "side", other.to_str().unwrap()]);
    let page = |root: &Path, cursor| {
        git_list_branches_paged(root, GitRefKind::Local, None, cursor, 1, false, false)
            .unwrap().branches.remove(0)
    };
    let main = page(&repo, 0);
    assert!(main.is_default && main.current);
    assert_eq!(main.upstream_ref.as_deref(), Some("origin/main"));
    let side = page(&repo, 1);
    assert!(!side.is_default && !side.current);
    assert_eq!(side.worktree_path.as_deref(), other.canonicalize().unwrap().to_str());
    assert!(page(&other, 0).current);
    assert_eq!(page(&other, 1).worktree_path, main.worktree_path);
    let remote = git_list_branches_paged(&repo, GitRefKind::Remote, None, 0, 0, false, true).unwrap();
    assert!(remote.branches[0].is_default && remote.branches[0].worktree_path.is_none());
    git(&repo, &["worktree", "remove", other.to_str().unwrap()]);
    assert!(page(&repo, 1).worktree_path.is_none());
}

#[test]
fn distinguish_non_repo_unborn_root_and_nested_checkout() {
    let dir = TestDir::new("repo-flags");
    let list = |cwd| git_list_branches_paged(cwd, GitRefKind::Local, None, 0, 0, false, false).unwrap();
    let outside = list(dir.path());
    assert!(!outside.is_repo && !outside.has_primary_remote && outside.branches.is_empty());
    assert_eq!(outside.is_at_repository_root, None);
    init_repo(dir.path());
    let root = list(dir.path());
    assert!(root.is_repo && !root.has_primary_remote && root.branches.is_empty());
    assert_eq!(root.is_at_repository_root, Some(true));
    git(dir.path(), &["remote", "add", "other", "../remote"]);
    let nested = dir.join("nested");
    fs::create_dir(&nested).unwrap();
    let sub = list(&nested);
    assert!(sub.is_repo && sub.has_primary_remote);
    assert_eq!(sub.is_at_repository_root, Some(false));
}

#[test]
fn detached_linked_checkout_reserves_only_the_operation_branch() {
    let dir = TestDir::new("detached");
    let repo = dir.join("repo");
    let other = dir.join("linked");
    init_repo(&repo);
    commit_empty_at(&repo, "2026-01-01T00:00:00Z", "base");
    git(&repo, &["worktree", "add", "-b", "side", other.to_str().unwrap()]);
    git(&other, &["switch", "--detach"]);
    let private = PathBuf::from(git(&other, &["rev-parse", "--absolute-git-dir"]));
    for (file, text) in [
        ("rebase-merge/head-name", "refs/heads/side\n"),
        ("rebase-apply/head-name", "refs/heads/side\n"),
        ("BISECT_START", "side\n"),
    ] {
        let marker = private.join(file);
        fs::create_dir_all(marker.parent().unwrap()).unwrap();
        fs::write(&marker, text).unwrap();
        for path in [&repo, &other] {
            let view = git_list_branches_paged(path, GitRefKind::Local, Some("side"), 0, 1, false, false).unwrap();
            assert!(!view.branches[0].current);
            assert_eq!(view.branches[0].worktree_path.as_deref(), other.canonicalize().unwrap().to_str());
        }
        fs::remove_file(marker).unwrap();
    }
    let detached = git_list_branches_paged(&other, GitRefKind::Local, Some("side"), 0, 1, false, false).unwrap();
    assert!(detached.current.is_none() && detached.branches[0].worktree_path.is_none());
}

#[test]
fn status_distinguishes_upstream_divergence_from_default_branch_commits() {
    use cgear_workspace::git_status;
    let dir = TestDir::new("upstream");
    let root = dir.path();
    init_repo(root);
    let unborn = git_status(root).unwrap();
    assert!(unborn.is_default_ref);
    assert!(!unborn.has_primary_remote && !unborn.has_upstream);

    git(root, &["commit", "--allow-empty", "-qm", "base"]);
    git(root, &["switch", "-qc", "feature"]);
    git(root, &["commit", "--allow-empty", "-qm", "local"]);
    git(root, &["tag", "main"]);
    let local = git_status(root).unwrap();
    assert_eq!(
        (local.ahead, local.behind, local.ahead_of_default_count),
        (1, 0, 1)
    );
    assert!(!local.is_default_ref && !local.has_upstream);

    git(root, &["remote", "add", "backup", "../not-contacted"]);
    git(root, &["update-ref", "refs/remotes/backup/trunk", "HEAD~1"]);
    git(
        root,
        &[
            "symbolic-ref",
            "refs/remotes/backup/HEAD",
            "refs/remotes/backup/trunk",
        ],
    );
    git(root, &["update-ref", "refs/remotes/backup/feature", "HEAD"]);
    git(root, &["branch", "--set-upstream-to=backup/feature"]);
    let tracked = git_status(root).unwrap();
    assert!(tracked.has_primary_remote && tracked.has_upstream);
    assert_eq!(tracked.upstream_ref.as_deref(), Some("backup/feature"));
    assert_eq!(
        (
            tracked.ahead,
            tracked.behind,
            tracked.ahead_of_default_count
        ),
        (0, 0, 1)
    );

    git(root, &["switch", "--detach", "-q"]);
    let detached = git_status(root).unwrap();
    assert!(!detached.has_upstream && !detached.is_default_ref);
    assert_eq!(detached.ahead_of_default_count, 0);
}

#[test]
fn status_fetch_uses_the_common_repository_and_tracking_remote_only() {
    use cgear_workspace::vcs::status_fetch_command;
    let temp = TestDir::new("poll-target");
    let root = temp.join("repo");
    init_repo(&root);
    assert!(status_fetch_command(&root).is_none());
    commit_empty_at(&root, "2026-01-01T00:00:00Z", "initial");
    git(&root, &["remote", "add", "team/one", "../other"]);
    assert!(status_fetch_command(&root).is_none());
    git(&root, &["config", "branch.main.remote", "."]);
    git(&root, &["config", "branch.main.merge", "refs/heads/other"]);
    assert!(status_fetch_command(&root).is_none());
    git(&root, &["config", "branch.main.remote", "team/one"]);
    let (key, _) = status_fetch_command(&root).unwrap();
    assert_eq!(key.1, "team/one");
    let worktree = temp.join("linked");
    git(&root, &["worktree", "add", "-b", "feature", worktree.to_str().unwrap()]);
    git(&root, &["config", "branch.feature.remote", "team/one"]);
    git(&root, &["config", "branch.feature.merge", "refs/heads/feature"]);
    assert_eq!(status_fetch_command(&worktree).unwrap().0, key);
    git(&worktree, &["checkout", "--detach"]);
    assert!(status_fetch_command(&worktree).is_none());
    git(&root, &["config", "--add", "remote.team/one.fetch", "+refs/*:refs/*"]);
    assert!(status_fetch_command(&root).is_none());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn head_watch_tracks_linked_checkout_replacements_index_and_common_reftable() {
    use cgear_workspace::vcs_watch::HeadWatch;
    use tokio::time::{Duration, timeout};
    let temp = TestDir::new("watch");
    let root = temp.join("main");
    let linked = temp.join("linked");
    init_repo(&root);
    git(&root, &["commit", "--allow-empty", "-qm", "base"]);
    git(&root, &["worktree", "add", "-qb", "topic", linked.to_str().unwrap()]);
    let tables = root.join(".git/reftable");
    fs::create_dir(&tables).unwrap();
    let watch = HeadWatch::open(&linked).await.unwrap();
    let wait = || timeout(Duration::from_secs(2), watch.changed());
    git(&root, &["switch", "-qc", "other"]);
    assert!(timeout(Duration::from_millis(60),watch.changed()).await.is_err());
    for name in ["one","two"] {
        git(&linked, &["switch", "-qc", name]);
        wait().await.unwrap().unwrap();
    }
    let index = HeadWatch::open(&linked).await.unwrap();
    fs::write(linked.join("new"), "content").unwrap();
    git(&linked, &["add", "new"]);
    timeout(Duration::from_secs(2), index.changed()).await.unwrap().unwrap();
    let table = HeadWatch::open(&linked).await.unwrap();
    fs::write(tables.join("tables.list"), "table").unwrap();
    timeout(Duration::from_secs(2), table.changed()).await.unwrap().unwrap();
    fs::remove_dir_all(&tables).unwrap();
    assert!(timeout(Duration::from_secs(2), table.changed()).await.unwrap().is_err());
}

#[test]
fn remote_only_ref_updates_invalidate_filtered_local_pages() {
    let temp = TestDir::new("revision");
    let repo = temp.path();
    init_repo(repo);
    let base = commit_empty_at(repo, "2025-01-01T00:00:00Z", "base");
    let first = commit_empty_at(repo, "2025-01-02T00:00:00Z", "first");
    git(repo, &["remote", "add", "origin", "."]);
    let list = |kind, query: Option<&str>| {
        git_list_branches_paged(repo, kind, query, 0, 1, false, false).unwrap()
    };
    let initial = list(GitRefKind::Local, None);
    git(repo, &["update-ref", "refs/remotes/origin/main", &base]);
    let second = list(GitRefKind::Local, None);
    assert_eq!(initial.branches, second.branches);
    assert_ne!(initial.refs_revision, second.refs_revision);
    assert_eq!(list(GitRefKind::All, Some("missing")).refs_revision, second.refs_revision);
    assert_eq!(list(GitRefKind::Remote, None).refs_revision, second.refs_revision);
    git(repo, &["update-ref", "refs/remotes/origin/main", &first]);
    let third = list(GitRefKind::Local, None);
    assert_ne!(second.refs_revision, third.refs_revision);
    assert!(third.refs_revision < (1 << 52));
    fs::write(repo.join("local"), "unstaged").unwrap();
    assert_eq!(list(GitRefKind::Local, None).refs_revision, third.refs_revision);
}
