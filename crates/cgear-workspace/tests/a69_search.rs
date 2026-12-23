use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use cgear_workspace::{search_file_entries, search_files_content};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-a69-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_file(root: &Path, relative: &str, contents: &str) {
    let path = root.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dir");
    }
    fs::write(path, contents).expect("write fixture file");
}

fn utf16_slice(text: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16(&units[start..end]).expect("range aligns to UTF-16 boundaries")
}

#[test]
fn filename_and_content_search_apply_gitignore_dotignore_and_info_exclude() {
    let temp = TestDir::new("ignore");
    let root = temp.path();
    write_file(
        root,
        ".gitignore",
        concat!(
            "# NEEDLE comment in gitignore\n",
            "*.log\n",
            "!keep.log\n",
            "*.gen\n",
            "!important.gen\n",
            "build/\n",
            "/root-only.txt\n",
            "nested/*.tmp\n",
            "**/deep-ignored/\n",
            "[ab]-class.txt\n",
            "**/ancestor-anchored.txt\n",
            "data/\n",
            "gitignored-but-ignored.txt\n",
        ),
    );
    write_file(
        root,
        ".ignore",
        concat!(
            "# NEEDLE comment in dotignore\n",
            "ignored-by-ignore.txt\n",
            "!data/\n",
            "!gitignored-but-ignored.txt\n",
            "custom/\n",
            "!target/\n",
        ),
    );
    write_file(root, ".github/workflows/ci.yml", "NEEDLE\n");
    write_file(root, ".git/HEAD", "NEEDLE in git metadata\n");
    write_file(root, ".git/info/exclude", "excluded-by-info.txt\n");
    write_file(root, "keep.log", "NEEDLE\n");
    write_file(root, "important.gen", "NEEDLE\n");
    write_file(root, "c-class.txt", "NEEDLE\n");
    write_file(root, "src/root-only.txt", "NEEDLE\n");
    write_file(root, "nested/b.txt", "NEEDLE\n");
    write_file(root, "nested/.gitignore", "important.gen\n");
    write_file(root, "nested/.ignore", "keep.log\n");
    write_file(root, "data/included.txt", "NEEDLE\n");
    write_file(root, "gitignored-but-ignored.txt", "NEEDLE\n");
    write_file(root, "target/kept.txt", "NEEDLE\n");

    write_file(root, "ignored.log", "NEEDLE\n");
    write_file(root, "build/out.js", "NEEDLE\n");
    write_file(root, "root-only.txt", "NEEDLE\n");
    write_file(root, "nested/a.tmp", "NEEDLE\n");
    write_file(root, "nested/important.gen", "NEEDLE\n");
    write_file(root, "nested/keep.log", "NEEDLE\n");
    write_file(root, "deep-ignored/x.txt", "NEEDLE\n");
    write_file(root, "nested/deep-ignored/y.txt", "NEEDLE\n");
    write_file(root, "a-class.txt", "NEEDLE\n");
    write_file(root, "ancestor-anchored.txt", "NEEDLE\n");
    write_file(root, "nested/ancestor-anchored.txt", "NEEDLE\n");
    write_file(root, "ignored-by-ignore.txt", "NEEDLE\n");
    write_file(root, "custom/secret.txt", "NEEDLE\n");
    write_file(root, "excluded-by-info.txt", "NEEDLE\n");
    write_file(root, "node_modules/pkg/index.js", "NEEDLE\n");
    write_file(root, ".nsh/out/bundle.js", "NEEDLE\n");

    let entries = search_file_entries(root, "", 200, Default::default()).expect("entry search");
    assert!(!entries.truncated);
    let paths: HashSet<String> = entries
        .matches
        .into_iter()
        .map(|entry| entry.path)
        .collect();
    for expected in [
        ".gitignore",
        ".ignore",
        ".github",
        ".github/workflows/ci.yml",
        "keep.log",
        "important.gen",
        "c-class.txt",
        "src",
        "src/root-only.txt",
        "nested",
        "nested/b.txt",
        "data",
        "data/included.txt",
        "gitignored-but-ignored.txt",
        "target",
        "target/kept.txt",
    ] {
        assert!(paths.contains(expected), "entry search missed `{expected}`");
    }
    for excluded in [
        ".git",
        ".git/HEAD",
        ".git/info/exclude",
        "ignored.log",
        "build",
        "build/out.js",
        "root-only.txt",
        "nested/a.tmp",
        "nested/important.gen",
        "nested/keep.log",
        "deep-ignored",
        "deep-ignored/x.txt",
        "nested/deep-ignored",
        "nested/deep-ignored/y.txt",
        "a-class.txt",
        "ancestor-anchored.txt",
        "nested/ancestor-anchored.txt",
        "ignored-by-ignore.txt",
        "custom",
        "custom/secret.txt",
        "excluded-by-info.txt",
        "node_modules",
        "node_modules/pkg/index.js",
        ".nsh",
        ".nsh/out/bundle.js",
    ] {
        assert!(
            !paths.contains(excluded),
            "entry search included ignored `{excluded}`"
        );
    }

    let result =
        search_files_content(root, "NEEDLE", 500, true, true, false).expect("content search");
    assert!(!result.truncated);
    let paths: HashSet<String> = result.matches.into_iter().map(|m| m.path).collect();
    for expected in [
        ".gitignore",
        ".ignore",
        ".github/workflows/ci.yml",
        "keep.log",
        "important.gen",
        "c-class.txt",
        "src/root-only.txt",
        "nested/b.txt",
        "data/included.txt",
        "gitignored-but-ignored.txt",
        "target/kept.txt",
    ] {
        assert!(
            paths.contains(expected),
            "content search missed `{expected}`"
        );
    }
    for excluded in [
        ".git/HEAD",
        "ignored.log",
        "build/out.js",
        "root-only.txt",
        "nested/a.tmp",
        "nested/important.gen",
        "nested/keep.log",
        "deep-ignored/x.txt",
        "nested/deep-ignored/y.txt",
        "a-class.txt",
        "ancestor-anchored.txt",
        "nested/ancestor-anchored.txt",
        "ignored-by-ignore.txt",
        "custom/secret.txt",
        "excluded-by-info.txt",
        "node_modules/pkg/index.js",
        ".nsh/out/bundle.js",
    ] {
        assert!(
            !paths.contains(excluded),
            "content search included ignored `{excluded}`"
        );
    }
}

#[test]
fn match_ranges_use_utf16_code_units_into_preview() {
    let temp = TestDir::new("ranges");
    let root = temp.path();
    write_file(root, "unicode.txt", "😀 pré NEEDLE 😀 NEEDLE\n😀 abc123\n");
    let long_line = format!("{} TARGET_NEEDLE_9 {}", "😀".repeat(300), "z".repeat(300));
    write_file(root, "long.txt", &long_line);

    let result =
        search_files_content(root, "NEEDLE", 10, true, false, false).expect("unicode literal");
    let unicode = result
        .matches
        .iter()
        .find(|m| m.path == "unicode.txt")
        .expect("unicode preview");
    assert_eq!(unicode.match_ranges.len(), 2);
    let first = &unicode.match_ranges[0];
    let second = &unicode.match_ranges[1];
    assert_eq!(
        first.start,
        "😀 pré ".encode_utf16().count(),
        "prefix must be counted in UTF-16 code units, not chars"
    );
    assert_ne!(first.start, "😀 pré ".chars().count());
    assert_eq!(
        utf16_slice(&unicode.preview, first.start, first.end),
        "NEEDLE"
    );
    assert_eq!(second.start, "😀 pré NEEDLE 😀 ".encode_utf16().count());
    assert_eq!(
        utf16_slice(&unicode.preview, second.start, second.end),
        "NEEDLE"
    );

    let regex = search_files_content(root, r"\d+", 10, true, false, true).expect("regex ranges");
    let digits = regex
        .matches
        .iter()
        .find(|m| m.path == "unicode.txt")
        .expect("regex preview");
    let range = &digits.match_ranges[0];
    assert_eq!(range.start, "😀 abc".encode_utf16().count());
    assert_eq!(utf16_slice(&digits.preview, range.start, range.end), "123");

    let long = search_files_content(root, "TARGET_NEEDLE_9", 10, true, false, false)
        .expect("centered preview");
    let centered = long
        .matches
        .iter()
        .find(|m| m.path == "long.txt")
        .expect("long preview");
    assert!(centered.preview.starts_with('…'));
    assert!(centered.preview.contains("TARGET_NEEDLE_9"));
    assert_eq!(centered.match_ranges.len(), 1);
    let range = &centered.match_ranges[0];
    assert_eq!(
        utf16_slice(&centered.preview, range.start, range.end),
        "TARGET_NEEDLE_9"
    );
    assert!(range.start > 60, "surrogate pairs widen the UTF-16 offset");
}

#[test]
fn content_search_enforces_per_file_cap_and_truncation_semantics() {
    let temp = TestDir::new("cap");
    let root = temp.path();
    write_file(root, "dense.txt", &"overcap\n".repeat(150));
    write_file(root, "exact.txt", &"exactcap\n".repeat(100));
    write_file(root, "hundred.txt", &"hundredcap\n".repeat(100));
    write_file(root, "other.txt", "overcap\nexactcap\n");

    let over = search_files_content(root, "overcap", 500, true, false, false).expect("over cap");
    assert_eq!(
        over.matches
            .iter()
            .filter(|m| m.path == "dense.txt")
            .count(),
        100
    );
    assert_eq!(over.matches.len(), 101);
    assert!(over.truncated, "a capped file must set truncated");

    let over_at_limit =
        search_files_content(root, "overcap", 101, true, false, false).expect("over at limit");
    assert_eq!(over_at_limit.matches.len(), 101);
    assert!(
        over_at_limit.truncated,
        "per-file cap sets truncated even when total matches equal the limit"
    );

    let exact = search_files_content(root, "exactcap", 500, true, false, false).expect("exact cap");
    assert_eq!(
        exact
            .matches
            .iter()
            .filter(|m| m.path == "exact.txt")
            .count(),
        100
    );
    assert_eq!(exact.matches.len(), 101);
    assert!(!exact.truncated, "exactly 100 file matches is not capped");

    let exact_at_limit =
        search_files_content(root, "exactcap", 101, true, false, false).expect("exact limit");
    assert_eq!(exact_at_limit.matches.len(), 101);
    assert!(!exact_at_limit.truncated);

    let exact_truncated =
        search_files_content(root, "exactcap", 100, true, false, false).expect("exact over limit");
    assert_eq!(exact_truncated.matches.len(), 100);
    assert!(exact_truncated.truncated);

    let hundred =
        search_files_content(root, "hundredcap", 100, true, false, false).expect("hundred exact");
    assert_eq!(hundred.matches.len(), 100);
    assert!(!hundred.truncated);

    let hundred_short =
        search_files_content(root, "hundredcap", 99, true, false, false).expect("hundred limit");
    assert_eq!(hundred_short.matches.len(), 99);
    assert!(hundred_short.truncated);
}

#[test]
fn search_only_uses_gitdir_excludes_inside_workspace() {
    let temp = TestDir::new("gitdir");
    let root = temp.path().join("project");
    write_file(&root, "sample.txt", "unique-content");
    write_file(&root, ".git", "gitdir: ../external\n");
    write_file(temp.path(), "external/info/exclude", "sample.txt\n");
    let count = || {
        search_files_content(&root, "unique-content", 10, true, false, false)
            .unwrap()
            .matches
            .len()
    };
    assert_eq!(count(), 1);
    write_file(&root, ".git", "gitdir: local-metadata\n");
    write_file(&root, "local-metadata/info/exclude", "sample.txt\n");
    assert_eq!(count(), 0);
}
