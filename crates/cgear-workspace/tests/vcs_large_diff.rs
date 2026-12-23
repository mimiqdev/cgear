use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_contracts::{GitDiffScope, ReviewDiffChangeType as Change};
use cgear_workspace::vcs::{MAX_FILE_PATCH_BYTES, git_diff_metadata};
use cgear_workspace::{MAX_DIFF_PATCH_BYTES, git_diff_scoped, git_file_diff};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-a66-{label}-{}", uuid::Uuid::new_v4()));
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
    git(dir, &["config", "user.name", "A66 Test"]);
    git(dir, &["config", "user.email", "a66@example.com"]);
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

fn write_file(dir: &Path, rel: &str, content: impl AsRef<[u8]>) {
    let path = dir.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent");
    }
    fs::write(path, content.as_ref()).expect("write file");
}

#[test]
fn large_workspace_single_file_diffs_are_not_lost_to_global_truncation() {
    let temp = TestDir::new("large-workspace");
    let repo = temp.join("repo");
    init_repo(&repo);

    let names = [
        "a-large.txt",
        "b-large.txt",
        "c-large.txt",
        "d-large.txt",
        "e-large.txt",
        "z-last.txt",
    ];
    let base: Vec<(String, String)> = names
        .iter()
        .map(|name| ((*name).to_owned(), format!("base {name}\n")))
        .collect();
    let base_refs: Vec<(&str, &str)> = base
        .iter()
        .map(|(name, content)| (name.as_str(), content.as_str()))
        .collect();
    write_and_commit(&repo, &base_refs, "base files");

    let body = "0123456789abcdef\n".repeat(9_000);
    for name in names {
        write_file(&repo, name, format!("marker-{name}\n{body}"));
    }

    let all = git_diff_scoped(&repo, GitDiffScope::Unstaged, None, None, None, false)
        .expect("whole working diff");
    let preview =
        git_diff_metadata(&repo, GitDiffScope::Unstaged, None, None, false, false).unwrap();
    assert!(preview.patch.is_empty() && preview.patches_deferred && !preview.truncated);
    let files = preview.files.unwrap();
    assert_eq!(files.len(), names.len());
    assert_eq!(files.last().unwrap().path, "z-last.txt");
    assert_eq!(files.last().unwrap().additions, 9001);
    assert!(all.truncated, "combined diff must exceed the patch budget");
    assert!(all.patch.len() <= MAX_DIFF_PATCH_BYTES);
    assert!(all.patch.contains("[truncated]"));
    assert!(
        !all.patch.contains("marker-z-last.txt"),
        "global truncation should stop before the last file"
    );

    for name in names {
        let marker = format!("marker-{name}");
        let single = git_file_diff(&repo, name, false).expect("single file diff");
        assert!(!single.truncated, "{name} should fit in a per-file read");
        assert!(!single.binary);
        assert!(single.patch.contains(&marker), "{name} marker missing");
        assert!(single.patch.len() <= MAX_DIFF_PATCH_BYTES);
        assert!(
            names
                .iter()
                .filter(|other| **other != name)
                .all(|other| !single.patch.contains(&format!("marker-{other}"))),
            "{name} leaked another file's patch section"
        );

        let scoped = git_diff_scoped(&repo, GitDiffScope::Unstaged, None, None, Some(name), false)
            .expect("scoped single file diff");
        assert_eq!(scoped.path.as_deref(), Some(name));
        assert!(!scoped.truncated, "{name} scoped diff should fit");
        assert!(!scoped.binary);
        assert!(scoped.patch.contains(&marker));
    }

    let working = git_diff_scoped(
        &repo,
        GitDiffScope::Working,
        None,
        None,
        Some("z-last.txt"),
        false,
    )
    .expect("working scoped diff");
    assert!(working.patch.contains("marker-z-last.txt"));
    assert!(!working.truncated);
}

#[test]
fn untracked_preview_handles_large_utf8_boundaries_and_binary_files() {
    let temp = TestDir::new("untracked");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(&repo, &[("README.md", "base\n")], "base");

    // The read cap lands inside a two-byte code point; a truncated text preview must
    // never be reclassified as binary because of the dangling UTF-8 tail.
    write_file(&repo, "utf8-two.txt", "é".repeat(600_000));
    let two = git_file_diff(&repo, "utf8-two.txt", false).expect("utf8 two-byte preview");
    assert!(!two.binary);
    assert!(two.truncated);
    assert!(two.patch.len() <= MAX_FILE_PATCH_BYTES);
    assert!(two.patch.contains("[truncated]"));
    assert!(!two.patch.contains('\u{FFFD}'));
    assert!(
        two.patch
            .starts_with("diff --git a/utf8-two.txt b/utf8-two.txt\n")
    );
    assert!(two.patch.contains("\n+éé"));
    let two_scoped = git_diff_scoped(
        &repo,
        GitDiffScope::Unstaged,
        None,
        None,
        Some("utf8-two.txt"),
        false,
    )
    .expect("scoped utf8 two-byte preview");
    assert!(!two_scoped.binary);
    assert!(two_scoped.truncated);
    assert_eq!(two_scoped.patch, two.patch);

    // The same cap also lands inside a four-byte code point.
    write_file(&repo, "utf8-four.txt", "😀".repeat(300_000));
    let four = git_file_diff(&repo, "utf8-four.txt", false).expect("utf8 four-byte preview");
    assert!(!four.binary);
    assert!(four.truncated);
    assert!(four.patch.len() <= MAX_FILE_PATCH_BYTES);
    assert!(!four.patch.contains('\u{FFFD}'));
    assert!(four.patch.contains("\n+😀😀"));

    write_file(&repo, "small.txt", "héllo\nsecond\n");
    let small = git_file_diff(&repo, "small.txt", false).expect("small untracked preview");
    assert!(!small.binary);
    assert!(!small.truncated);
    assert!(small.patch.contains("\n+héllo\n+second\n"));
    assert!(!small.patch.contains("\\ No newline at end of file"));

    write_file(
        &repo,
        "binary-large.bin",
        vec![0u8; MAX_FILE_PATCH_BYTES + 100],
    );
    let binary = git_file_diff(&repo, "binary-large.bin", false).expect("large binary preview");
    assert!(binary.binary);
    assert!(!binary.truncated);
    assert!(
        binary
            .patch
            .contains("Binary files /dev/null and b/binary-large.bin differ")
    );
    assert!(binary.patch.len() <= MAX_FILE_PATCH_BYTES);

    write_file(&repo, "invalid-utf8.txt", [0xff, 0xfe, b'a', b'\n']);
    let invalid = git_file_diff(&repo, "invalid-utf8.txt", false).expect("invalid utf8 preview");
    assert!(invalid.binary);
    assert!(
        invalid
            .patch
            .contains("Binary files /dev/null and b/invalid-utf8.txt differ")
    );
}

#[test]
fn binary_markers_in_text_patches_do_not_misclassify() {
    let temp = TestDir::new("binary");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(
        &repo,
        &[
            ("notes.txt", "before\n"),
            ("real.bin", "plain text before\n"),
        ],
        "base",
    );

    write_file(
        &repo,
        "notes.txt",
        "before\nBinary files a/notes.txt and b/notes.txt differ\nGIT binary patch\n",
    );
    let notes = git_file_diff(&repo, "notes.txt", false).expect("text patch with markers");
    assert!(
        !notes.binary,
        "hunk content must not trigger binary detection"
    );
    assert!(!notes.truncated);
    assert!(
        notes
            .patch
            .contains("+Binary files a/notes.txt and b/notes.txt differ")
    );
    assert!(notes.patch.contains("+GIT binary patch"));

    write_file(&repo, "real.bin", [0u8, 1, 2, 3, 4, 5]);
    let binary = git_file_diff(&repo, "real.bin", false).expect("real binary diff");
    assert!(binary.binary);
    assert!(!binary.truncated);
    assert!(
        binary
            .patch
            .contains("Binary files a/real.bin and b/real.bin differ")
    );
    let scoped = git_diff_scoped(
        &repo,
        GitDiffScope::Unstaged,
        None,
        None,
        Some("real.bin"),
        false,
    )
    .expect("scoped real binary diff");
    assert!(scoped.binary);
    assert!(!scoped.truncated);
    assert!(
        scoped
            .patch
            .contains("Binary files a/real.bin and b/real.bin differ")
    );
}

#[test]
fn renames_and_special_paths_are_scoped_literally() {
    let temp = TestDir::new("paths");
    let repo = temp.join("repo");
    init_repo(&repo);

    write_and_commit(
        &repo,
        &[
            ("old name.txt", "line1\nline2\nline3\n"),
            ("pure-old.txt", "pure1\npure2\n"),
            ("[literal].txt", "literal base\n"),
            ("l.txt", "decoy l\n"),
            ("star*file.txt", "star base\n"),
            ("starXfile.txt", "decoy star\n"),
            (" leading.txt", "leading base\n"),
            ("trailing.txt ", "trailing base\n"),
            (":(exclude)magic.txt", "magic base\n"),
            ("u.txt", "tracked u decoy\n"),
        ],
        "base",
    );
    let base_commit = git(&repo, &["rev-parse", "HEAD"]);
    let base_branch = git(&repo, &["branch", "--show-current"]);
    git(&repo, &["checkout", "-q", "-b", "feature"]);

    let mutations = [
        ("[literal].txt", "literal changed\n", Some("decoy l")),
        ("star*file.txt", "star changed\n", Some("decoy star")),
        (" leading.txt", "leading changed\n", None),
        ("trailing.txt ", "trailing changed\n", None),
        (":(exclude)magic.txt", "magic changed\n", None),
    ];
    for (name, content, decoy) in mutations {
        write_file(&repo, name, content);
        let file = git_file_diff(&repo, name, false).expect("special path diff");
        assert!(!file.patch.is_empty(), "{name:?} diff must not be empty");
        assert!(
            file.patch.contains(&format!("+{content}")),
            "{name:?} missing change"
        );
        if let Some(decoy) = decoy {
            assert!(!file.patch.contains(decoy), "{name:?} leaked decoy");
        }
        let scoped = git_diff_scoped(&repo, GitDiffScope::Unstaged, None, None, Some(name), false)
            .expect("scoped special path diff");
        assert_eq!(scoped.path.as_deref(), Some(name));
        assert!(scoped.patch.contains(&format!("+{content}")));
    }

    write_file(&repo, "[untracked].txt", "unique untracked literal\n");
    let untracked = git_file_diff(&repo, "[untracked].txt", false).expect("literal untracked");
    assert!(untracked.patch.contains("+unique untracked literal"));
    assert!(!untracked.patch.contains("tracked u decoy"));
    let untracked_scoped = git_diff_scoped(
        &repo,
        GitDiffScope::Unstaged,
        None,
        None,
        Some("[untracked].txt"),
        false,
    )
    .expect("scoped literal untracked");
    assert!(untracked_scoped.patch.contains("+unique untracked literal"));

    let weird_name = "tab\tand\nnewline.txt";
    write_file(&repo, weird_name, "weird content\n");
    let weird = git_file_diff(&repo, weird_name, false).expect("quoted untracked preview");
    assert_eq!(weird.path, weird_name);
    assert_eq!(
        weird
            .patch
            .lines()
            .filter(|line| line.starts_with("diff --git "))
            .count(),
        1
    );
    assert!(
        weird
            .patch
            .contains("diff --git \"a/tab\\tand\\nnewline.txt\" \"b/tab\\tand\\nnewline.txt\"\n")
    );
    assert!(weird.patch.contains("+++ \"b/tab\\tand\\nnewline.txt\"\n"));
    assert!(weird.patch.contains("\n+weird content\n"));

    // Staged rename with edits: querying either side must produce the rename section.
    git(&repo, &["mv", "old name.txt", "new näme.txt"]);
    write_file(&repo, "new näme.txt", "line1\nline2\nline3\nchanged\n");
    git(&repo, &["add", "new näme.txt"]);
    let renamed = git_file_diff(&repo, "new näme.txt", true).expect("staged rename diff");
    assert!(renamed.patch.contains("rename from old name.txt"));
    assert!(!renamed.patch.contains("new file mode"));
    assert!(renamed.patch.contains("+changed"));
    let renamed_old = git_file_diff(&repo, "old name.txt", true).expect("old path rename diff");
    assert!(renamed_old.patch.contains("rename from old name.txt"));
    let renamed_scoped = git_diff_scoped(
        &repo,
        GitDiffScope::Staged,
        None,
        None,
        Some("new näme.txt"),
        false,
    )
    .expect("scoped staged rename");
    assert!(renamed_scoped.patch.contains("rename from old name.txt"));
    let renamed_working = git_diff_scoped(
        &repo,
        GitDiffScope::Working,
        None,
        None,
        Some("new näme.txt"),
        false,
    )
    .expect("scoped working rename");
    assert!(renamed_working.patch.contains("rename from old name.txt"));

    // Pure rename carries no content hunks.
    git(&repo, &["mv", "pure-old.txt", "pure-new.txt"]);
    let pure = git_file_diff(&repo, "pure-new.txt", true).expect("pure rename diff");
    assert!(pure.patch.contains("rename from pure-old.txt"));
    assert!(pure.patch.contains("rename to pure-new.txt"));
    assert!(!pure.patch.contains("+pure1"));

    git(&repo, &["commit", "-qm", "rename files"]);
    let rename_commit = git(&repo, &["rev-parse", "HEAD"]);
    let commit_diff = git_diff_scoped(
        &repo,
        GitDiffScope::Commit,
        Some(&rename_commit),
        None,
        Some("new näme.txt"),
        false,
    )
    .expect("commit rename diff");
    assert!(commit_diff.patch.contains("rename from old name.txt"));
    let branch_diff = git_diff_scoped(
        &repo,
        GitDiffScope::BranchBase,
        None,
        Some(&base_branch),
        Some("new näme.txt"),
        false,
    )
    .expect("branch rename diff");
    assert!(branch_diff.patch.contains("rename from old name.txt"));
    let checkpoint_diff = git_diff_scoped(
        &repo,
        GitDiffScope::Checkpoint,
        Some(&rename_commit),
        Some(&base_commit),
        Some("new näme.txt"),
        false,
    )
    .expect("checkpoint rename diff");
    assert!(checkpoint_diff.patch.contains("rename from old name.txt"));
}

#[test]
fn utf8_tracked_diff_truncation_stays_on_character_boundaries() {
    let temp = TestDir::new("utf8-truncate");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(&repo, &[("utf8.txt", "base\n")], "base");

    let content = "😀éabc\n".repeat(160_000);
    assert!(content.len() > MAX_FILE_PATCH_BYTES);
    write_file(&repo, "utf8.txt", &content);

    let file = git_file_diff(&repo, "utf8.txt", false).expect("large utf8 diff");
    assert!(file.truncated);
    assert!(!file.binary);
    assert!(file.patch.len() <= MAX_FILE_PATCH_BYTES);
    assert!(file.patch.contains("[truncated]"));
    assert!(!file.patch.contains('\u{FFFD}'));

    let scoped = git_diff_scoped(
        &repo,
        GitDiffScope::Unstaged,
        None,
        None,
        Some("utf8.txt"),
        false,
    )
    .expect("scoped large utf8 diff");
    assert!(scoped.truncated);
    assert!(!scoped.binary);
    assert!(scoped.patch.len() <= MAX_FILE_PATCH_BYTES);
    assert!(!scoped.patch.contains('\u{FFFD}'));
}

#[test]
fn nested_workspace_rename_discovery_uses_workspace_relative_paths() {
    let temp = TestDir::new("nested-rename");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(
        &repo,
        &[("sub/old.txt", "one\ntwo\nthree\n"), ("root.txt", "root\n")],
        "base",
    );
    git(&repo, &["checkout", "-q", "-b", "feature"]);
    git(&repo, &["mv", "sub/old.txt", "sub/new.txt"]);
    write_file(&repo.join("sub"), "new.txt", "one\ntwo\nthree\nfour\n");
    git(&repo, &["add", "sub/new.txt"]);

    let sub = repo.join("sub");
    let file = git_file_diff(&sub, "new.txt", true).expect("nested staged rename diff");
    assert!(file.patch.contains("rename from sub/old.txt"));
    assert!(file.patch.contains("rename to sub/new.txt"));
    let scoped = git_diff_scoped(
        &sub,
        GitDiffScope::Staged,
        None,
        None,
        Some("new.txt"),
        false,
    )
    .expect("nested scoped staged rename");
    assert!(scoped.patch.contains("rename from sub/old.txt"));
    assert!(!scoped.patch.contains("root.txt"));
}

#[test]
fn deferred_metadata_handles_root_commit_renames_binary_and_nested_scopes() {
    let temp = TestDir::new("metadata");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(
        &repo,
        &[
            ("sub/before", "alpha\nbeta\n"),
            ("sub/gone", "remove\n"),
            ("outer", "unrelated\n"),
        ],
        "initial",
    );
    let root =
        git_diff_metadata(&repo, GitDiffScope::Commit, Some(&base), None, false, false).unwrap();
    assert!(
        root.files
            .unwrap()
            .iter()
            .all(|f| f.change_type == Change::New && f.additions > 0)
    );
    let sub = repo.join("sub");
    let name = "名\twith\nnewline ";
    fs::rename(sub.join("before"), sub.join(name)).unwrap();
    fs::remove_file(sub.join("gone")).unwrap();
    write_file(&sub, "binary", [0, 1, 2, 3]);
    write_file(&repo, "outer", "ignored outside\n");
    git(&repo, &["add", "-A"]);
    let staged = git_diff_metadata(&sub, GitDiffScope::Staged, None, None, false, false).unwrap();
    let files = staged.files.as_ref().unwrap();
    assert_eq!(files.len(), 3);
    let renamed = files.iter().find(|f| f.path == name).unwrap();
    assert_eq!(renamed.previous_path.as_deref(), Some("before"));
    assert_eq!(renamed.change_type, Change::RenamePure);
    assert!(
        files
            .iter()
            .any(|f| f.change_type == Change::Deleted && f.deletions == 1)
    );
    assert!(
        files
            .iter()
            .any(|f| f.path == "binary" && f.binary && f.change_type == Change::New)
    );
    git(&repo, &["commit", "-qm", "changed"]);
    for (scope, target, from) in [
        (GitDiffScope::Commit, Some("HEAD"), None),
        (GitDiffScope::BranchBase, None, Some(base.as_str())),
        (GitDiffScope::Checkpoint, Some("HEAD"), Some(base.as_str())),
    ] {
        let m = git_diff_metadata(&sub, scope, target, from, false, false).unwrap();
        assert_eq!(m.files, staged.files);
    }
    write_file(&sub, name, "alpha  \nbeta\n");
    assert!(
        git_diff_metadata(&sub, GitDiffScope::Working, None, None, true, false)
            .unwrap()
            .files
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        git_diff_metadata(&sub, GitDiffScope::Working, None, None, false, false)
            .unwrap()
            .files
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn group_returns_complete_sections_only_and_rejects_invalid_selectors() {
    use cgear_contracts::{ReviewDiffFileInput, ReviewDiffGroupRequest};
    use cgear_workspace::vcs::git_diff_group;
    let temp = TestDir::new("group");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(
        &repo,
        &[
            ("a*", "x\n"),
            ("another", "old\n"),
            ("b", "rename\n"),
            ("z", "big\n"),
        ],
        "base",
    );
    let changed = "b 名\n";
    fs::rename(repo.join("b"), repo.join(changed)).unwrap();
    write_file(&repo, "a*", "literal\n");
    write_file(&repo, "another", "unrelated\n");
    write_file(&repo, "z", "large\n".repeat(30000));
    git(&repo, &["add", "-A"]);
    let file = |path: &str| ReviewDiffFileInput {
        path: path.into(),
        previous_path: None,
    };
    let mut request = ReviewDiffGroupRequest {
        include_file_fingerprints: false,
        scope: GitDiffScope::Staged,
        target_ref: None,
        base_ref: None,
        ignore_whitespace: false,
        files: vec![
            file("a*"),
            ReviewDiffFileInput {
                path: changed.into(),
                previous_path: Some("b".into()),
            },
            file("z"),
        ],
    };
    let group = git_diff_group(&repo, &request).unwrap();
    assert!(group.truncated);
    assert_eq!(group.patches.len(), 2);
    assert!(group.patches[0].patch.contains("+literal"));
    assert_eq!(group.patches[1].path, changed);
    assert!(group.patches[1].patch.contains("rename from"));
    assert!(
        group
            .patches
            .iter()
            .all(|p| p.staged && !p.truncated && !p.patch.contains("unrelated"))
    );
    for files in [
        vec![],
        vec![file("../outside")],
        vec![file(".")],
        vec![file("a*"); 2],
        (0..33).map(|i| file(&i.to_string())).collect(),
    ] {
        request.files = files;
        assert!(git_diff_group(&repo, &request).is_err());
    }
    request.files = (0..32).map(|i| file(&i.to_string())).collect();
    assert!(git_diff_group(&repo, &request).unwrap().patches.is_empty());
}

#[test]
fn grouped_branch_pages_stay_on_the_original_head_after_a_commit() {
    use cgear_contracts::{ReviewDiffFileInput, ReviewDiffGroupRequest};
    use cgear_workspace::vcs::git_diff_group;
    let temp = TestDir::new("pinned");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("file", "base\n")], "base");
    let head = write_and_commit(&repo, &[("file", "page one\n")], "review");
    let preview = git_diff_metadata(
        &repo,
        GitDiffScope::BranchBase,
        None,
        Some(&base),
        false,
        false,
    )
    .unwrap();
    assert_eq!(preview.head_ref.as_ref(), Some(&head));
    assert_eq!(preview.merge_base.as_ref(), Some(&base));
    write_and_commit(&repo, &[("file", "newer\n")], "later");
    let group = git_diff_group(
        &repo,
        &ReviewDiffGroupRequest {
            include_file_fingerprints: false,
            scope: preview.scope,
            target_ref: preview.head_ref,
            base_ref: preview.merge_base,
            ignore_whitespace: false,
            files: vec![ReviewDiffFileInput {
                path: "file".into(),
                previous_path: None,
            }],
        },
    )
    .unwrap();
    assert!(group.patches[0].patch.contains("+page one"));
    assert!(!group.patches[0].patch.contains("newer"));
}

#[test]
fn review_fingerprints_confirm_blobs_modes_and_effective_git_attributes() {
    use cgear_contracts::{ReviewDiffFileInput, ReviewDiffGroupRequest};
    use cgear_workspace::vcs::git_diff_group;
    let temp = TestDir::new("fingerprints");
    let repo = temp.join("repo");
    init_repo(&repo);
    let base = write_and_commit(
        &repo,
        &[("old", "before\n"), ("a", "foo\n"), ("b", "foo\n")],
        "base",
    );
    git(&repo, &["mv", "old", "renamed"]);
    let head = write_and_commit(&repo, &[("a", "bar\n"), ("b", "bar\n")], "changes");
    let list = |enabled: bool| {
        git_diff_metadata(
            &repo,
            GitDiffScope::BranchBase,
            None,
            Some(&base),
            false,
            enabled,
        )
        .unwrap()
        .files
        .unwrap()
    };
    assert!(list(false).iter().all(|f| f.fingerprint.is_none()));
    let first = list(true);
    assert_eq!(first.len(), 3);
    let request = ReviewDiffGroupRequest {
        include_file_fingerprints: true,
        scope: GitDiffScope::BranchBase,
        target_ref: Some(head),
        base_ref: Some(base.clone()),
        ignore_whitespace: false,
        files: first
            .iter()
            .map(|f| ReviewDiffFileInput {
                path: f.path.clone(),
                previous_path: f.previous_path.clone(),
            })
            .collect(),
    };
    let group = git_diff_group(&repo, &request).unwrap();
    assert_eq!(group.patches.len(), 3);
    for file in &first {
        assert!(file.fingerprint.is_some());
        assert_eq!(
            group.fingerprints.get(&file.path),
            file.fingerprint.as_ref()
        );
    }
    assert_ne!(first[0].fingerprint, first[1].fingerprint);
    write_file(&repo, ".gitattributes", "a -diff\n");
    let binary = list(true);
    assert!(binary[0].binary);
    assert_ne!(binary[0].fingerprint, first[0].fingerprint);
    assert_eq!(binary[1].fingerprint, first[1].fingerprint);
    let changed = git_diff_group(&repo, &request).unwrap();
    assert_eq!(
        changed.fingerprints.get("a"),
        binary[0].fingerprint.as_ref()
    );
    git(&repo, &["config", "diff.algorithm", "histogram"]);
    assert_ne!(list(true)[1].fingerprint, binary[1].fingerprint);
    let changed = list(true);
    write_and_commit(&repo, &[("a", "new\n")], "move head");
    let moved = list(true);
    let by_path = |path: &str| {
        moved
            .iter()
            .find(|f| f.path == path)
            .unwrap()
            .fingerprint
            .clone()
    };
    assert_eq!(by_path("b"), changed[1].fingerprint);
    assert_ne!(by_path("a"), changed[0].fingerprint);
    write_file(&repo, "b", "dirty\n");
    let dirty = git_diff_metadata(&repo, GitDiffScope::Working, None, None, false, true).unwrap();
    assert!(dirty.files.unwrap().iter().all(|f| f.fingerprint.is_none()));
}

#[test]
fn full_review_contents_pin_both_sides_and_validate_identity() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("contents");
    let root = &dir.path;
    init_repo(root);
    let first = write_and_commit(root, &[("src/a[1]", "old\n"), ("src/gone", "x")], "start");
    let src = dir.join("src");
    let mut request = ReviewDiffFileContentsInput {
        scope: GitDiffScope::Commit,
        head_ref: Some(first.clone()),
        base_ref: None,
        old_path: "a[1]".into(),
        new_path: "a[1]".into(),
        change_type: Change::New,
    };
    let created = git_review_file_contents(&src, &request).unwrap();
    assert_eq!(
        (created.old_contents.as_str(), created.new_contents.as_str()),
        ("", "old\n")
    );
    fs::remove_file(src.join("gone")).unwrap();
    let second = write_and_commit(root, &[("src/a[1]", "new\n")], "update");
    fs::write(src.join("a[1]"), "unsaved").unwrap();
    request.head_ref = Some(second);
    request.change_type = Change::Change;
    let changed = git_review_file_contents(&src, &request).unwrap();
    assert_eq!(
        (changed.old_contents.as_str(), changed.new_contents.as_str()),
        ("old\n", "new\n")
    );
    request.scope = GitDiffScope::BranchBase;
    request.base_ref = Some(first);
    assert_eq!(git_review_file_contents(&src, &request).unwrap(), changed);
    request.old_path = "gone".into();
    assert!(git_review_file_contents(&src, &request).is_err());
    request.new_path = "gone".into();
    request.change_type = Change::Deleted;
    let removed = git_review_file_contents(&src, &request).unwrap();
    assert_eq!(
        (removed.old_contents.as_str(), removed.new_contents.as_str()),
        ("x", "")
    );
    request.old_path = "../outside".into();
    assert!(git_review_file_contents(&src, &request).is_err());
    request.head_ref = Some("HEAD".into());
    assert!(git_review_file_contents(&src, &request).is_err());
}

#[test]
fn review_contents_handle_renames_and_refuse_binary_or_oversized_blobs() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("expand");
    let root = &dir.path;
    init_repo(root);
    let content = "same\n".repeat(100);
    write_and_commit(root, &[("old", &content)], "start");
    fs::rename(dir.join("old"), dir.join("new")).unwrap();
    let head = write_and_commit(
        root,
        &[
            ("new", &format!("{content}last\n")),
            ("binary", "x\0y"),
            ("large", &"x".repeat(MAX_FILE_PATCH_BYTES + 1)),
        ],
        "rename",
    );
    let mut input = ReviewDiffFileContentsInput {
        scope: GitDiffScope::Commit,
        head_ref: Some(head),
        base_ref: None,
        old_path: "old".into(),
        new_path: "new".into(),
        change_type: Change::RenameChanged,
    };
    let renamed = git_review_file_contents(root, &input).unwrap();
    assert_eq!(renamed.old_contents, content);
    assert_eq!(renamed.new_contents, format!("{content}last\n"));
    input.change_type = Change::New;
    for (path, reason) in [("binary", "binary"), ("large", "1 MiB")] {
        input.old_path = path.into();
        input.new_path = path.into();
        assert!(
            git_review_file_contents(root, &input)
                .unwrap_err()
                .to_string()
                .contains(reason)
        );
    }
}

#[test]
fn expand_partially_staged_file_uses_the_correct_pair_for_each_scope() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("partial");
    let root = &dir.path;
    init_repo(root);
    let path = "src/中文 [x].txt";
    write_and_commit(root, &[(path, "original\n")], "start");
    fs::write(dir.join(path), "staged\n").unwrap();
    git(root, &["add", "--", path]);
    fs::write(dir.join(path), "worktree\n").unwrap();
    let mut input = ReviewDiffFileContentsInput {
        scope: GitDiffScope::Working,
        head_ref: None,
        base_ref: None,
        old_path: path.into(),
        new_path: path.into(),
        change_type: Change::Change,
    };
    for (scope, old, new) in [
        (GitDiffScope::Working, "original\n", "worktree\n"),
        (GitDiffScope::Staged, "original\n", "staged\n"),
        (GitDiffScope::Unstaged, "staged\n", "worktree\n"),
    ] {
        input.scope = scope;
        let result = git_review_file_contents(root, &input).unwrap();
        assert_eq!(
            (result.old_contents.as_str(), result.new_contents.as_str()),
            (old, new)
        );
    }
    for bytes in [
        b"x\0y".to_vec(),
        vec![0xff],
        vec![b'a'; MAX_FILE_PATCH_BYTES + 1],
    ] {
        fs::write(dir.join(path), bytes).unwrap();
        assert!(git_review_file_contents(root, &input).is_err());
    }
    input.scope = GitDiffScope::Staged;
    assert_eq!(
        git_review_file_contents(root, &input).unwrap().new_contents,
        "staged\n"
    );
    input.scope = GitDiffScope::Unstaged;
    input.head_ref = Some("HEAD".into());
    assert!(git_review_file_contents(root, &input).is_err());
}

#[test]
fn worktree_expansion_matches_git_ident_and_preserves_literal_markers() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("ident");
    let root = &dir.path;
    init_repo(root);
    write_and_commit(
        root,
        &[
            (".gitattributes", "a ident\nb ident=set\n"),
            ("a", "$Id$\nold\n"),
            ("b", "$Id$\nold\n"),
        ],
        "base",
    );
    for (name, expected) in [("a", "$Id$"), ("b", "$Id: 123 $")] {
        fs::write(dir.join(name), "$Id: 123 $\nnew\n").unwrap();
        let result = git_review_file_contents(
            root,
            &ReviewDiffFileContentsInput {
                scope: GitDiffScope::Unstaged,
                head_ref: None,
                base_ref: None,
                old_path: name.into(),
                new_path: name.into(),
                change_type: Change::Change,
            },
        )
        .unwrap();
        assert_eq!(result.new_contents, format!("{expected}\nnew\n"));
    }
}

#[test]
fn staged_rename_expands_index_even_when_worktree_path_disappears() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("rename-index");
    let root = &dir.path;
    init_repo(root);
    let original = "keep\n".repeat(100);
    write_and_commit(root, &[("old file", &original)], "start");
    git(root, &["mv", "old file", "new file"]);
    let changed = format!("{original}extra\n");
    fs::write(dir.join("new file"), &changed).unwrap();
    git(root, &["add", "new file"]);
    fs::remove_file(dir.join("new file")).unwrap();
    let input = ReviewDiffFileContentsInput {
        scope: GitDiffScope::Staged,
        head_ref: None,
        base_ref: None,
        old_path: "old file".into(),
        new_path: "new file".into(),
        change_type: Change::RenameChanged,
    };
    let result = git_review_file_contents(root, &input).unwrap();
    assert_eq!(result.old_contents, original);
    assert_eq!(result.new_contents, changed);
}

#[cfg(unix)]
#[test]
fn workspace_expansion_does_not_follow_replaced_links() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("links");
    let root = dir.join("project");
    init_repo(&root);
    write_and_commit(&root, &[("file", "old")], "start");
    fs::write(dir.join("other"), "outside").unwrap();
    fs::remove_file(root.join("file")).unwrap();
    std::os::unix::fs::symlink(dir.join("other"), root.join("file")).unwrap();
    let input = ReviewDiffFileContentsInput {
        scope: GitDiffScope::Working,
        head_ref: None,
        base_ref: None,
        old_path: "file".into(),
        new_path: "file".into(),
        change_type: Change::Change,
    };
    assert!(git_review_file_contents(&root, &input).is_err());
}

#[test]
fn completion_reads_untracked_groups_without_touching_index_or_ignored_files() {
    use cgear_contracts::{ReviewDiffFileInput, ReviewDiffGroupRequest};
    use cgear_workspace::vcs::{git_diff_group, review_metadata};
    let dir = TestDir::new("untracked-index");
    let repo = &dir.path;
    init_repo(repo);
    write_and_commit(
        repo,
        &[("sub/base", "start\n"), (".gitignore", "*.omit\n")],
        "initial",
    );
    let sub = dir.join("sub");
    fs::write(sub.join("base"), "index\n").unwrap();
    git(repo, &["add", "sub/base"]);
    fs::write(sub.join("base"), "disk\n").unwrap();
    let names = ["nested/new file", "中文\n[1]", "-danger", "bin", "empty"];
    fs::create_dir(sub.join("nested")).unwrap();
    for name in names {
        fs::write(
            sub.join(name),
            match name {
                "bin" => "\0bytes",
                "empty" => "",
                _ => "hello\nworld\n",
            },
        )
        .unwrap();
    }
    fs::write(sub.join("x.omit"), "ignored").unwrap();
    fs::write(repo.join("outside"), "outside").unwrap();
    let index = dir.join(".git/index");
    let before = fs::read(&index).unwrap();
    for scope in [GitDiffScope::Working, GitDiffScope::Unstaged] {
        let first = review_metadata(&sub, scope, None, None, false, false, true).unwrap();
        assert!(first.incomplete);
        assert_eq!(first.files.unwrap().len(), 1);
        let complete = git_diff_metadata(&sub, scope, None, None, false, false).unwrap();
        let files = complete.files.unwrap();
        assert_eq!(files.len(), 6, "{files:?}");
        for name in names {
            let item = files.iter().find(|item| item.path == name).unwrap();
            assert_eq!(item.change_type, Change::New);
            assert_eq!(item.binary, name == "bin");
            assert_eq!(
                item.additions,
                if matches!(name, "bin" | "empty") {
                    0
                } else {
                    2
                }
            );
        }
        let group = git_diff_group(
            &sub,
            &ReviewDiffGroupRequest {
                scope,
                include_file_fingerprints: false,
                target_ref: None,
                base_ref: None,
                ignore_whitespace: false,
                files: files
                    .iter()
                    .map(|f| ReviewDiffFileInput {
                        path: f.path.clone(),
                        previous_path: f.previous_path.clone(),
                    })
                    .collect(),
            },
        )
        .unwrap();
        assert!(
            group
                .patches
                .iter()
                .any(|p| p.path == "nested/new file" && p.patch.contains("+world")),
            "{group:?}"
        );
        assert_eq!(fs::read(&index).unwrap(), before);
    }
}

#[test]
fn completion_handles_unborn_head_and_size_budget() {
    let dir = TestDir::new("unborn");
    init_repo(&dir.path);
    fs::write(dir.join("fresh"), "first\n").unwrap();
    let read = || git_diff_metadata(&dir.path, GitDiffScope::Working, None, None, false, false);
    assert_eq!(read().unwrap().files.unwrap()[0].path, "fresh");
    assert!(!dir.join(".git/index").exists());
    fs::File::create(dir.join("huge"))
        .unwrap()
        .set_len(256 * 1024 * 1024)
        .unwrap();
    assert!(read().unwrap_err().to_string().contains("256 MiB"));
    assert!(!dir.join(".git/index").exists());
}

#[test]
fn review_untracked_rename_expands_both_sides_without_staging() {
    use cgear_contracts::ReviewDiffFileContentsInput;
    use cgear_workspace::vcs::git_review_file_contents;
    let dir = TestDir::new("rename-untracked");
    let root = &dir.path;
    init_repo(root);
    let original = "keep\n".repeat(100);
    write_and_commit(root, &[("old file", &original)], "start");
    fs::remove_file(dir.join("old file")).unwrap();
    let changed = format!("{original}extra\n");
    fs::write(dir.join("new file"), &changed).unwrap();
    let before = fs::read(dir.join(".git/index")).unwrap();
    for scope in [GitDiffScope::Working, GitDiffScope::Unstaged] {
        let files = git_diff_metadata(root, scope, None, None, false, false)
            .unwrap()
            .files
            .unwrap();
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].change_type, Change::RenameChanged);
        let result = git_review_file_contents(
            root,
            &ReviewDiffFileContentsInput {
                scope,
                head_ref: None,
                base_ref: None,
                old_path: "old file".into(),
                new_path: "new file".into(),
                change_type: Change::RenameChanged,
            },
        )
        .unwrap();
        assert_eq!(result.old_contents, original);
        assert_eq!(result.new_contents, changed);
        assert_eq!(fs::read(dir.join(".git/index")).unwrap(), before);
    }
}
