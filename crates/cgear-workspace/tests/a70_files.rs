use std::fs;
use std::path::{Path, PathBuf};

use cgear_workspace::{FileWriteRequest, read_file, write_file};
use sha2::{Digest, Sha256};

const PREVIEW_LIMIT: usize = 1024 * 1024;

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-a70-{label}-{}", uuid::Uuid::new_v4()));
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

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn write(relative: &str, content: impl AsRef<[u8]>) -> FileWriteRequest {
    FileWriteRequest {
        path: relative.into(),
        content: String::from_utf8(content.as_ref().to_vec()).expect("test content is UTF-8"),
        if_revisions: None,
        create_only: false,
    }
}

#[test]
fn read_file_previews_at_one_mib_with_full_size_and_hash() {
    let temp = TestDir::new("read-preview");
    let root = temp.path();

    let exact = "x".repeat(PREVIEW_LIMIT);
    fs::write(root.join("exact.txt"), &exact).unwrap();
    let exact_read = read_file(root, "exact.txt").expect("read exact limit");
    assert!(!exact_read.truncated);
    assert!(!exact_read.binary);
    assert_eq!(exact_read.content, exact);
    assert_eq!(exact_read.size_bytes as usize, PREVIEW_LIMIT);
    assert_eq!(exact_read.sha256, sha256_hex(exact.as_bytes()));

    // The 1 MiB cut lands inside the three-byte Euro sign; it must be dropped cleanly.
    let mut split = vec![b'a'; PREVIEW_LIMIT - 1];
    split.extend_from_slice("€".as_bytes());
    fs::write(root.join("split.txt"), &split).unwrap();
    let split_read = read_file(root, "split.txt").expect("read split UTF-8");
    assert!(split_read.truncated);
    assert!(!split_read.binary);
    assert_eq!(split_read.content, "a".repeat(PREVIEW_LIMIT - 1));
    assert_eq!(split_read.size_bytes as usize, split.len());
    assert_eq!(split_read.sha256, sha256_hex(&split));

    // A larger multi-megabyte text file still reports the original digest and size while only
    // retaining the bounded preview.
    let mut large = vec![b'b'; 2 * PREVIEW_LIMIT + 17];
    large[0] = b'h';
    fs::write(root.join("large.txt"), &large).unwrap();
    let large_read = read_file(root, "large.txt").expect("read large text");
    assert!(large_read.truncated);
    assert!(!large_read.binary);
    assert_eq!(large_read.content.len(), PREVIEW_LIMIT);
    assert_eq!(large_read.size_bytes as usize, large.len());
    assert_eq!(large_read.sha256, sha256_hex(&large));
}

#[test]
fn read_file_handles_binary_probe_limits_and_full_stream_hash() {
    let temp = TestDir::new("read-binary");
    let root = temp.path();

    // NUL past the old 8 KiB probe still makes the preview binary, with no content leak.
    let mut late_nul = vec![b'a'; 9_000];
    late_nul[8_999] = 0;
    fs::write(root.join("late-nul.bin"), &late_nul).unwrap();
    let late = read_file(root, "late-nul.bin").expect("read late NUL");
    assert!(late.binary);
    assert!(!late.truncated);
    assert_eq!(late.content, "");
    assert_eq!(late.size_bytes as usize, late_nul.len());
    assert_eq!(late.sha256, sha256_hex(&late_nul));

    // Invalid UTF-8 that is not a truncated trailing sequence is binary rather than lossy text.
    fs::write(root.join("invalid.bin"), [b'o', b'k', 0xff, 0xfe]).unwrap();
    let invalid = read_file(root, "invalid.bin").expect("read invalid UTF-8");
    assert!(invalid.binary);
    assert_eq!(invalid.content, "");
    assert_eq!(invalid.sha256, sha256_hex(&[b'o', b'k', 0xff, 0xfe]));

    // Oversized binary files still stream-hash the whole original file and report full size.
    let mut big_binary = vec![b'c'; 2 * PREVIEW_LIMIT];
    big_binary[512] = 0;
    fs::write(root.join("big.bin"), &big_binary).unwrap();
    let big = read_file(root, "big.bin").expect("read large binary");
    assert!(big.binary);
    assert!(big.truncated);
    assert_eq!(big.content, "");
    assert_eq!(big.size_bytes as usize, big_binary.len());
    assert_eq!(big.sha256, sha256_hex(&big_binary));
}

#[test]
fn write_file_rejects_large_existing_overwrites_but_keeps_conflicts_and_empty_disk_content() {
    let temp = TestDir::new("write-large-existing");
    let root = temp.path();

    let original = vec![b'L'; PREVIEW_LIMIT + 64];
    fs::write(root.join("large.txt"), &original).unwrap();
    let snapshot = read_file(root, "large.txt").expect("read large fixture");
    assert!(snapshot.truncated);

    // Ordinary overwrite is refused rather than writing a truncated preview back.
    let ordinary = write_file(root, write("large.txt", "short\n"));
    assert!(
        ordinary.is_err(),
        "ordinary overwrite of a large file must fail"
    );
    assert_eq!(fs::read(root.join("large.txt")).unwrap(), original);

    // Even a matching expected hash cannot authorize writing the truncated preview.
    let mut preview_write = write("large.txt", snapshot.content.clone());
    preview_write.if_revisions = Some(vec![snapshot.sha256.clone()]);
    let rejected = write_file(root, preview_write);
    assert!(rejected.is_err(), "truncated preview write-back must fail");
    assert_eq!(fs::read(root.join("large.txt")).unwrap(), original);

    // A stale expected hash is still a conflict, and the large disk body is not truncated.
    let mut stale = write("large.txt", "overwrite\n");
    stale.if_revisions = Some(vec!["deadbeef".into()]);
    let conflict = write_file(root, stale).expect("stale expected hash returns conflict");
    assert!(conflict.conflict);
    assert_eq!(conflict.sha256, snapshot.sha256);
    assert_eq!(conflict.disk_content, None);
    assert_eq!(fs::read(root.join("large.txt")).unwrap(), original);

    // create_only keeps returning conflict for an existing large file with the same rule.
    let mut create_only = write("large.txt", "new\n");
    create_only.create_only = true;
    let create_conflict = write_file(root, create_only).expect("create_only conflict");
    assert!(create_conflict.conflict);
    assert_eq!(create_conflict.sha256, snapshot.sha256);
    assert_eq!(create_conflict.disk_content, None);
    assert_eq!(fs::read(root.join("large.txt")).unwrap(), original);

    // Small conflicts continue returning disk text.
    fs::write(root.join("small.txt"), "disk text\n").unwrap();
    let mut small_stale = write("small.txt", "mine\n");
    small_stale.if_revisions = Some(vec!["deadbeef".into()]);
    let small_conflict = write_file(root, small_stale).expect("small conflict");
    assert!(small_conflict.conflict);
    assert_eq!(small_conflict.disk_content.as_deref(), Some("disk text\n"));
}

#[test]
fn write_file_rejects_content_beyond_one_mib_but_allows_exact_boundary() {
    let temp = TestDir::new("write-content-limit");
    let root = temp.path();

    let too_large = "z".repeat(PREVIEW_LIMIT + 1);
    let created = write_file(root, write("new.txt", &too_large));
    assert!(created.is_err(), "creating a file over 1 MiB must fail");
    assert!(!root.join("new.txt").exists());

    fs::write(root.join("small.txt"), "old\n").unwrap();
    let old_sha = sha256_hex(b"old\n");
    let mut oversized_overwrite = write("small.txt", &too_large);
    oversized_overwrite.if_revisions = Some(vec![old_sha]);
    assert!(
        write_file(root, oversized_overwrite).is_err(),
        "overwriting with content over 1 MiB must fail"
    );
    assert_eq!(fs::read(root.join("small.txt")).unwrap(), b"old\n");

    let exact = "y".repeat(PREVIEW_LIMIT);
    let written = write_file(root, write("exact.txt", &exact)).expect("write exact limit");
    assert!(!written.conflict);
    assert_eq!(written.sha256, sha256_hex(exact.as_bytes()));
    let reread = read_file(root, "exact.txt").expect("reread exact write");
    assert!(!reread.truncated);
    assert_eq!(reread.content, exact);
    assert_eq!(reread.size_bytes as usize, PREVIEW_LIMIT);

    // A file exactly at the preview limit is editable again after the write.
    let mut overwrite = write("exact.txt", "replacement\n");
    overwrite.if_revisions = Some(vec![written.sha256]);
    let replaced = write_file(root, overwrite).expect("overwrite exact-limit file");
    assert!(!replaced.conflict);
    assert_eq!(fs::read(root.join("exact.txt")).unwrap(), b"replacement\n");
}

#[test]
fn read_and_write_preserve_utf8_bom_and_report_raw_bytes_hash() {
    let temp = TestDir::new("bom");
    let root = temp.path();

    let original = "\u{FEFF}héllo 42\n";
    fs::write(root.join("bom.txt"), original.as_bytes()).unwrap();
    let read = read_file(root, "bom.txt").expect("read BOM file");
    assert_eq!(read.content, "héllo 42\n");
    assert_eq!(read.size_bytes as usize, original.len());
    assert_eq!(read.sha256, sha256_hex(original.as_bytes()));

    let mut request = write("bom.txt", "héllo 43\n");
    request.if_revisions = Some(vec![read.sha256]);
    let written = write_file(root, request).expect("save BOM file");
    let expected = "\u{FEFF}héllo 43\n";
    assert_eq!(fs::read(root.join("bom.txt")).unwrap(), expected.as_bytes());
    assert_eq!(written.sha256, sha256_hex(expected.as_bytes()));

    let reread = read_file(root, "bom.txt").expect("reread BOM file");
    assert_eq!(reread.content, "héllo 43\n");
    assert_eq!(reread.sha256, written.sha256);
}

#[test]
fn read_and_write_keep_workspace_path_isolation() {
    let temp = TestDir::new("isolation");
    let root = temp.path().join("workspace");
    let outside = temp.path().join("outside.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&outside, "secret\n").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("escape.txt")).unwrap();
    std::os::unix::fs::symlink(temp.path(), root.join("escape-dir")).unwrap();

    assert!(read_file(&root, "../outside.txt").is_err());
    assert!(read_file(&root, &outside.to_string_lossy()).is_err());
    assert!(read_file(&root, "escape.txt").is_err());
    assert!(read_file(&root, "escape-dir/outside.txt").is_err());

    for (path, content) in [
        ("../outside.txt", "pwned\n"),
        ("escape.txt", "pwned\n"),
        ("escape-dir/outside.txt", "pwned\n"),
        (outside.to_string_lossy().as_ref(), "pwned\n"),
    ] {
        assert!(
            write_file(&root, write(path, content)).is_err(),
            "write through escaping path must fail: {path}"
        );
    }
    assert_eq!(fs::read(&outside).unwrap(), b"secret\n");
}

#[test]
fn binary_conflict_does_not_offer_empty_text_as_reviewed_content() {
    let dir = TestDir::new("binary-conflict");
    let path = dir.path().join("changed.txt");
    fs::write(&path, b"\0binary").unwrap();
    let mut request = write("changed.txt", "edited");
    request.if_revisions = Some(vec![sha256_hex(b"original")]);
    let result = write_file(dir.path(), request).unwrap();
    assert!(result.conflict);
    assert!(result.disk_content.is_none());
    assert_eq!(fs::read(path).unwrap(), b"\0binary");
}

#[test]
fn revision_set_accepts_reviewed_text_and_retries_without_replacing_the_inode() {
    use std::os::unix::fs::MetadataExt;
    let temp = TestDir::new("revision-set");
    let root = temp.path();
    let path = root.join("edit.txt");
    fs::write(&path, "reviewed").unwrap();
    let mut save = write("edit.txt", "new");
    save.if_revisions = Some(vec![sha256_hex(b"first"), sha256_hex(b"reviewed")]);
    assert!(!write_file(root, save.clone()).unwrap().conflict);
    let inode = fs::metadata(&path).unwrap().ino();
    assert!(!write_file(root, save.clone()).unwrap().conflict);
    assert_eq!(fs::metadata(&path).unwrap().ino(), inode);
    fs::write(&path, "\u{feff}new").unwrap();
    save.if_revisions = Some(vec![]);
    let retry = write_file(root, save.clone()).unwrap();
    assert!(!retry.conflict);
    assert_eq!(retry.sha256, sha256_hex("\u{feff}new".as_bytes()));
    fs::write(&path, "unreviewed").unwrap();
    assert!(write_file(root, save.clone()).unwrap().conflict);
    fs::remove_file(&path).unwrap();
    save.if_revisions = Some(vec![sha256_hex(b"")]);
    let deleted = write_file(root, save.clone()).unwrap();
    assert!(deleted.conflict && deleted.missing && deleted.disk_content.is_none());
    assert!(!path.exists());
    save.create_only = true;
    assert!(write_file(root, save).is_err());
}

#[test]
fn simultaneous_distinct_edits_of_one_revision_have_one_winner() {
    let temp = TestDir::new("competing-edits");
    let root = temp.path();
    fs::write(root.join("edit.txt"), "original").unwrap();
    let barrier = std::sync::Barrier::new(4);
    let results = std::thread::scope(|scope| {
        let writers = ["first", "second", "third", "fourth"].map(|text| {
            let gate = &barrier;
            scope.spawn(move || {
                let mut save = write("edit.txt", text);
                save.if_revisions = Some(vec![sha256_hex(b"original")]);
                gate.wait();
                write_file(root, save).unwrap()
            })
        });
        writers.map(|writer| writer.join().unwrap())
    });
    assert_eq!(results.iter().filter(|r| !r.conflict).count(), 1);
    let saved = fs::read_to_string(root.join("edit.txt")).unwrap();
    for conflict in results.iter().filter(|r| r.conflict) {
        assert_eq!(conflict.disk_content.as_ref(), Some(&saved));
    }
}

#[test]
fn optional_read_distinguishes_absence_empty_files_and_invalid_ancestors() {
    use cgear_workspace::filesystem::read_file_with_options;
    use std::os::unix::fs::symlink;
    let temp = TestDir::new("optional");
    let root = temp.path().join("root");
    assert!(!read_file_with_options(&root, "plan.md", true).unwrap().exists);
    assert!(read_file_with_options(&root, "../plan.md", true).is_err());
    assert!(read_file(&root, "plan.md").is_err());
    assert!(!root.exists());
    let link = temp.path().join("broken-root");
    symlink(&root, &link).unwrap();
    assert!(read_file_with_options(&link, "plan.md", true).is_err());
    fs::create_dir(&root).unwrap();
    let optional = |path| read_file_with_options(&root, path, true);
    let absent = optional("plans/./plan.md").unwrap();
    assert!(!absent.exists && absent.sha256.is_empty());
    assert_eq!(absent.path, "plans/plan.md");
    assert!(!root.join("plans").exists());
    assert!(read_file(&root, "plans/plan.md").is_err());
    fs::write(root.join("empty"), "").unwrap();
    let empty = optional("empty").unwrap();
    assert!(empty.exists);
    assert_eq!(empty.sha256, sha256_hex(b""));
    symlink(temp.path(), root.join("outside")).unwrap();
    symlink("absent", root.join("dangling")).unwrap();
    for path in ["", ".", "../missing", "outside/not-found", "dangling", "dangling/file", "empty/file"] {
        assert!(optional(path).is_err(), "{path}");
    }
}
