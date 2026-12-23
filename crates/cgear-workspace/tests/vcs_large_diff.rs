use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cgear_contracts::GitDiffScope;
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
    write_file(&repo, "utf8-two.txt", "é".repeat(300_000));
    let two = git_file_diff(&repo, "utf8-two.txt", false).expect("utf8 two-byte preview");
    assert!(!two.binary);
    assert!(two.truncated);
    assert!(two.patch.len() <= MAX_DIFF_PATCH_BYTES);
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
    write_file(&repo, "utf8-four.txt", "😀".repeat(150_000));
    let four = git_file_diff(&repo, "utf8-four.txt", false).expect("utf8 four-byte preview");
    assert!(!four.binary);
    assert!(four.truncated);
    assert!(four.patch.len() <= MAX_DIFF_PATCH_BYTES);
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
        vec![0u8; MAX_DIFF_PATCH_BYTES + 100],
    );
    let binary = git_file_diff(&repo, "binary-large.bin", false).expect("large binary preview");
    assert!(binary.binary);
    assert!(!binary.truncated);
    assert!(
        binary
            .patch
            .contains("Binary files /dev/null and b/binary-large.bin differ")
    );
    assert!(binary.patch.len() <= MAX_DIFF_PATCH_BYTES);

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

    let content = "😀éabc\n".repeat(80_000);
    assert!(content.len() > MAX_DIFF_PATCH_BYTES);
    write_file(&repo, "utf8.txt", &content);

    let file = git_file_diff(&repo, "utf8.txt", false).expect("large utf8 diff");
    assert!(file.truncated);
    assert!(!file.binary);
    assert!(file.patch.len() <= MAX_DIFF_PATCH_BYTES);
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
    assert!(scoped.patch.len() <= MAX_DIFF_PATCH_BYTES);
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
