//! Workspace-scoped filesystem access with a strict path jail.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use cgear_contracts::{
    FileContent, FileContentSearchResult, FileEntry, FileEntryFilter, FileEntryKind, FileEntryMatch, FileEntrySearchResult,
    FileSearchMatch, FileSearchMatchRange, FileWriteRequest, FileWriteResult, FsBrowseEntry,
    FsBrowseResult, IgnoredFileEntry, IgnoredFilesResult, ProjectScript, ProjectScriptOptions, ProjectScriptsSnapshot,
};
use memchr::memmem;
use serde_json::Value;
use sha2::{Digest, Sha256};

const MAX_BINARY_PROBE_BYTES: usize = 8_000;
// T3 Code previews at most 1 MiB of text; files past that are truncated previews.
const PROJECT_READ_FILE_MAX_BYTES: u64 = 1024 * 1024;
// T3 Code allows an editor to compare saves up to 8x the preview limit while a file grows.
// C-Gear exposes only the 1 MiB preview and whole-file hashes, so writes stay within the
// editable preview range and never write a truncated preview back.
const FILE_STREAM_BUFFER_BYTES: usize = 64 * 1024;
const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
const UTF8_BOM_CHAR: char = '\u{FEFF}';
// Matches T3 Code's git grep/finder content caps: 10 MiB per file, 512-byte previews represented
// here by a 240-char centered window, and 100 matching lines per file.
const MAX_SEARCH_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_SEARCH_PREVIEW_CHARS: usize = 240;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE: usize = 100;
const MAX_ENTRY_SCAN: usize = 25_000;
const DEFAULT_ENTRY_SEARCH_LIMIT: usize = 80;
const ENTRY_SEARCH_SKIP_NAMES: &[&str] = &[".git", "node_modules", "target", ".nsh"];
const MAX_CACHED_ENTRY_ROOTS: usize = 8;
const ENTRY_INDEX_MAX_AGE: Duration = Duration::from_secs(30);
#[cfg(any(not(target_os = "linux"), test))]
#[allow(dead_code)]
const ENTRY_STAT_MAX_AGE: Duration = Duration::from_secs(2);
#[cfg(any(not(target_os = "linux"), test))]
const MAX_ENTRY_STAT_PATHS: usize = 2_048;
#[cfg(any(target_os = "linux", test))]
const ENTRY_WATCH_OVERFLOW_COOLDOWN: Duration = Duration::from_secs(60);
const PARALLEL_SEARCH_MIN_FILES: usize = 128;
const PARALLEL_SEARCH_CHUNK_FILES: usize = 64;
const PARALLEL_SEARCH_MAX_WORKERS: usize = 6;
const PARALLEL_WALK_BATCH_FILES: usize = 512;
#[cfg(target_os = "linux")]
const MAX_INOTIFY_WATCHES_PER_ROOT: usize = 2_048;

/// Lexically normalize a workspace-relative path, rejecting absolute paths, NUL bytes, and any
/// `..` component. An empty path is allowed and normalizes to an empty path (the root itself).
pub(crate) fn normalize_relative_path(rel_path: &str) -> Result<PathBuf> {
    if rel_path.contains('\0') {
        bail!("path contains a NUL byte");
    }
    let path = Path::new(rel_path);
    if path.is_absolute() {
        bail!("path must be relative to the workspace root: {rel_path}");
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(segment) => normalized.push(segment),
            Component::CurDir => {}
            Component::ParentDir => {
                bail!("path escapes workspace root: {rel_path}");
            }
            Component::RootDir | Component::Prefix(_) => {
                bail!("path must be relative to the workspace root: {rel_path}");
            }
        }
    }
    Ok(normalized)
}

/// Normalize a workspace-relative path and render it with forward slashes.
pub(crate) fn normalized_slash_path(rel_path: &str) -> Result<String> {
    Ok(path_to_slash_string(&normalize_relative_path(rel_path)?))
}

fn path_to_slash_string(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(segment) => Some(segment.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Canonicalize `root` and resolve `rel_path` inside it, rejecting `..` escapes and symlinks
/// (existing or dangling) that resolve outside the workspace root. Non-existent leaf paths are
/// allowed when every existing ancestor resolves inside `root`.
pub fn resolve_safe_path(root: impl AsRef<Path>, rel_path: &str) -> Result<PathBuf> {
    let canonical_root = fs::canonicalize(root.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root.as_ref().display()))?;
    if !canonical_root.is_dir() {
        bail!(
            "workspace root is not a directory: {}",
            canonical_root.display()
        );
    }
    let normalized = normalize_relative_path(rel_path)?;
    if normalized.as_os_str().is_empty() {
        return Ok(canonical_root);
    }
    let candidate = canonical_root.join(&normalized);

    match fs::canonicalize(&candidate) {
        Ok(real) => {
            if !real.starts_with(&canonical_root) {
                bail!("path escapes workspace root: {rel_path}");
            }
            Ok(real)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Ok(meta) = fs::symlink_metadata(&candidate)
                && meta.file_type().is_symlink()
            {
                bail!("path is an unresolvable symlink: {rel_path}");
            }
            let mut missing: Vec<std::ffi::OsString> = Vec::new();
            let mut cursor: &Path = candidate.as_path();
            loop {
                match fs::canonicalize(cursor) {
                    Ok(ancestor) => {
                        if !ancestor.starts_with(&canonical_root) {
                            bail!("path escapes workspace root: {rel_path}");
                        }
                        let mut resolved = ancestor;
                        for segment in missing.iter().rev() {
                            resolved.push(segment);
                        }
                        if !resolved.starts_with(&canonical_root) {
                            bail!("path escapes workspace root: {rel_path}");
                        }
                        return Ok(resolved);
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        if let Ok(meta) = fs::symlink_metadata(cursor)
                            && meta.file_type().is_symlink()
                        {
                            bail!("path contains an unresolvable symlink: {rel_path}");
                        }
                        let Some(name) = cursor.file_name() else {
                            bail!("path escapes workspace root: {rel_path}");
                        };
                        missing.push(name.to_os_string());
                        let Some(parent) = cursor.parent() else {
                            bail!("path escapes workspace root: {rel_path}");
                        };
                        cursor = parent;
                    }
                    Err(err) => {
                        return Err(err).with_context(|| format!("failed to resolve {rel_path}"));
                    }
                }
            }
        }
        Err(error) => Err(error).with_context(|| format!("failed to resolve {rel_path}")),
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// List entries directly inside `rel_dir`, skipping `.git`, `node_modules`, and `target`.
pub fn list_entries(root_path: impl AsRef<Path>, rel_dir: &str) -> Result<Vec<FileEntry>> {
    let dir = resolve_safe_path(root_path, rel_dir)?;
    let metadata = fs::metadata(&dir).with_context(|| format!("failed to stat {}", dir.display()))?;
    if !metadata.is_dir() {
        bail!("not a directory: {rel_dir}");
    }
    let dir_rel = normalized_slash_path(rel_dir)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).with_context(|| format!("failed to read {}", dir.display()))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if ENTRY_SEARCH_SKIP_NAMES.contains(&name.as_str()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let is_dir = meta.is_dir();
        let path = if dir_rel.is_empty() {
            name.clone()
        } else {
            format!("{dir_rel}/{name}")
        };
        entries.push(FileEntry {
            path,
            name,
            is_dir,
            size_bytes: if is_dir { 0 } else { meta.len() },
        });
    }
    entries.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(entries)
}

struct FileSnapshot {
    content: String,
    sha256: String,
    size_bytes: u64,
    binary: bool,
    truncated: bool,
    has_utf8_bom: bool,
}

/// Stream the whole file for its SHA-256 while keeping only the bounded text preview in memory.
/// A trailing UTF-8 sequence cut by the preview limit is dropped instead of being treated as
/// binary; any other invalid UTF-8 byte or NUL in the preview marks the file binary.
fn snapshot_file(
    file: &mut fs::File,
    label: &str,
    initial_len: u64,
) -> Result<FileSnapshot> {
    // A file can grow or shrink after stat. Classify the same bytes we hash.
    let mut size_bytes = 0_u64;
    let preview_limit = PROJECT_READ_FILE_MAX_BYTES as usize;
    let mut preview = Vec::with_capacity(initial_len.min(PROJECT_READ_FILE_MAX_BYTES) as usize);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; FILE_STREAM_BUFFER_BYTES];
    loop {
        let read = file
            .read(&mut buffer)
            .with_context(|| format!("failed to read {label}"))?;
        if read == 0 {
            break;
        }
        size_bytes += read as u64;
        let chunk = &buffer[..read];
        hasher.update(chunk);
        let remaining = preview_limit.saturating_sub(preview.len());
        if remaining > 0 {
            preview.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
    }

    let truncated = size_bytes > PROJECT_READ_FILE_MAX_BYTES;
    let has_utf8_bom = preview.starts_with(UTF8_BOM);
    let text = if preview.contains(&0) {
        None
    } else {
        match std::str::from_utf8(&preview) {
            Ok(text) => Some(text),
            Err(error) if truncated && error.error_len().is_none() => {
                std::str::from_utf8(&preview[..error.valid_up_to()]).ok()
            }
            Err(_) => None,
        }
    };
    let binary = text.is_none();
    let content = match text {
        Some(text) => text
            .strip_prefix(UTF8_BOM_CHAR)
            .unwrap_or(text)
            .to_owned(),
        None => String::new(),
    };
    Ok(FileSnapshot {
        content,
        sha256: hex::encode(hasher.finalize()),
        size_bytes,
        binary,
        truncated,
        has_utf8_bom,
    })
}

fn inspect_existing_file(path: &Path, display_path: &str) -> Result<Option<FileSnapshot>> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to stat {display_path}"));
        }
    };
    if !metadata.is_file() {
        bail!("not a file: {display_path}");
    }
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("failed to read {display_path}")),
    };
    snapshot_file(&mut file, display_path, metadata.len()).map(Some)
}

/// Read a UTF-8 text file (or report binary content) with its full original size and SHA-256.
pub fn read_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<FileContent> {
    read_file_with_options(root_path, rel_path, false)
}

/// Read an already-validated absolute local file with the same preview, SHA-256,
/// binary detection, and truncation behavior as workspace-relative reads.
pub fn read_absolute_file(
    resolved_path: impl AsRef<Path>,
    display_path: &str,
    allow_missing: bool,
) -> Result<FileContent> {
    let absent = || FileContent {
        exists: false,
        path: display_path.to_owned(),
        content: String::new(),
        sha256: String::new(),
        size_bytes: 0,
        binary: false,
        truncated: false,
    };
    let snapshot = match inspect_existing_file(resolved_path.as_ref(), display_path)? {
        Some(snapshot) => snapshot,
        None if allow_missing => return Ok(absent()),
        None => {
            return Err(io::Error::from(io::ErrorKind::NotFound))
                .with_context(|| format!("failed to stat {display_path}"));
        }
    };
    Ok(FileContent {
        exists: true,
        path: display_path.to_owned(),
        content: snapshot.content,
        sha256: snapshot.sha256,
        size_bytes: snapshot.size_bytes,
        binary: snapshot.binary,
        truncated: snapshot.truncated,
    })
}

/// Report absence only for optional reads, including a removed worktree.
pub fn read_file_with_options(
    root_path: impl AsRef<Path>,
    rel_path: &str,
    allow_missing: bool,
) -> Result<FileContent> {
    let normalized = normalize_relative_path(rel_path)?;
    if normalized.as_os_str().is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let absent = || FileContent {
        exists: false,
        path: path_to_slash_string(&normalized),
        content: String::new(),
        sha256: String::new(),
        size_bytes: 0,
        binary: false,
        truncated: false,
    };
    // Worktree cleanup can remove the directory while its thread still exists.
    // lstat preserves an error for a dangling workspace link.
    if allow_missing && fs::symlink_metadata(root_path.as_ref())
        .is_err_and(|err| err.kind() == io::ErrorKind::NotFound)
    {
        return Ok(absent());
    }
    let resolved = resolve_safe_path(root_path, rel_path)?;
    let snapshot = match inspect_existing_file(&resolved, rel_path)? {
        Some(snapshot) => snapshot,
        None if allow_missing => return Ok(absent()),
        None => return Err(io::Error::from(io::ErrorKind::NotFound))
            .with_context(|| format!("failed to stat {rel_path}")),
    };
    Ok(FileContent {
        exists: true,
        path: path_to_slash_string(&normalized),
        content: snapshot.content,
        sha256: snapshot.sha256,
        size_bytes: snapshot.size_bytes,
        binary: snapshot.binary,
        truncated: snapshot.truncated,
    })
}

/// Write a file atomically, enforcing optimistic concurrency for the supplied raw-byte revisions.
/// A retry with identical text succeeds without rewriting. Other unreviewed changes conflict.
/// Writes stay within the 1 MiB editable preview range so a truncated preview can never be
/// written back over a larger original file.
pub fn write_file(root_path: impl AsRef<Path>, req: FileWriteRequest) -> Result<FileWriteResult> {
    let normalized = normalize_relative_path(&req.path)?;
    if normalized.as_os_str().is_empty() {
        bail!("path must name a file: {}", req.path);
    }
    let root = root_path.as_ref();
    let canonical_root = fs::canonicalize(root)
        .with_context(|| format!("workspace root does not exist: {}", root.display()))?;
    let resolved = resolve_safe_path(&canonical_root, &req.path)?;
    if resolved == canonical_root || resolved.is_dir() {
        bail!("path is a directory, not a file: {}", req.path);
    }

    // Serialize the comparison through publication for clients of this process.
    // A fixed set of locks bounds memory even when clients open many paths.
    static SAVES: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];
    let mut hash = DefaultHasher::new();
    resolved.hash(&mut hash);
    let _guard = SAVES[hash.finish() as usize % SAVES.len()]
        .lock()
        .map_err(|_| anyhow::anyhow!("file save lock poisoned"))?;
    let existing = inspect_existing_file(&resolved, &req.path)?;
    let normalized_path = path_to_slash_string(&normalized);
    let current_sha256 = existing
        .as_ref()
        .map(|snapshot| snapshot.sha256.clone())
        .unwrap_or_else(|| sha256_hex(b""));

    if req.create_only && req.if_revisions.is_some() {
        bail!("createOnly and ifRevisions are mutually exclusive");
    }
    if let (Some(_), Some(snapshot)) = (&req.if_revisions, &existing)
        && !snapshot.truncated && !snapshot.binary
        && if snapshot.has_utf8_bom {
            req.content.strip_prefix(UTF8_BOM_CHAR).unwrap_or(&req.content) == snapshot.content
        } else {
            req.content == snapshot.content
        }
    {
        // The previous save may have succeeded even if the client lost its response.
        return Ok(FileWriteResult {
            missing: false,
            path: normalized_path,
            sha256: current_sha256,
            conflict: false,
            disk_content: None,
        });
    }
    let changed = req.if_revisions.as_ref().is_some_and(|accepted| {
        existing.as_ref().is_none_or(|snapshot| snapshot.binary)
            || !accepted.iter().any(|revision| revision.eq_ignore_ascii_case(&current_sha256))
    });
    if (req.create_only && existing.is_some()) || changed {
        let disk_content = existing.as_ref().and_then(|snapshot| {
            if snapshot.truncated || snapshot.binary {
                None
            } else {
                Some(snapshot.content.clone())
            }
        });
        return Ok(FileWriteResult {
            missing: existing.is_none(),
            path: normalized_path,
            sha256: current_sha256,
            conflict: true,
            disk_content,
        });
    }

    if let Some(snapshot) = existing.as_ref()
        && snapshot.size_bytes > PROJECT_READ_FILE_MAX_BYTES
    {
        bail!(
            "refusing to discard large file contents: file is too large to overwrite safely ({} bytes exceeds {} byte editable limit): {}",
            snapshot.size_bytes,
            PROJECT_READ_FILE_MAX_BYTES,
            req.path
        );
    }

    let preserve_bom = existing
        .as_ref()
        .is_some_and(|snapshot| snapshot.has_utf8_bom)
        && !req.content.starts_with(UTF8_BOM_CHAR);
    let bom_bytes = if preserve_bom { UTF8_BOM.len() } else { 0 };
    let write_len = req
        .content
        .len()
        .checked_add(bom_bytes)
        .context("file contents are too large to write")?;
    if write_len as u64 > PROJECT_READ_FILE_MAX_BYTES {
        bail!(
            "refusing to discard oversized input: content is too large to write ({} bytes exceeds {} byte editable limit): {}",
            write_len,
            PROJECT_READ_FILE_MAX_BYTES,
            req.path
        );
    }
    let content_bytes: Cow<'_, [u8]> = if preserve_bom {
        let mut bytes = Vec::with_capacity(write_len);
        bytes.extend_from_slice(UTF8_BOM);
        bytes.extend_from_slice(req.content.as_bytes());
        Cow::Owned(bytes)
    } else {
        Cow::Borrowed(req.content.as_bytes())
    };

    let parent = resolved
        .parent()
        .context("target path has no parent directory")?;
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create parent directory for {}", req.path))?;

    let temp_path = parent.join(format!(".cgear-write-{}.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        use std::io::Write;
        file.write_all(content_bytes.as_ref())?;
        file.flush()?;
        drop(file);
        if let Ok(meta) = fs::metadata(&resolved) {
            let _ = fs::set_permissions(&temp_path, meta.permissions());
        }
        if req.create_only {
            // Publish the fully written inode without replacing a racing creator.
            fs::hard_link(&temp_path, &resolved)?;
            let _ = fs::remove_file(&temp_path);
        } else {
            fs::rename(&temp_path, &resolved)?;
        }
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        if req.create_only && error.downcast_ref::<io::Error>()
            .is_some_and(|err| err.kind() == io::ErrorKind::AlreadyExists)
        {
            let file = read_file(&canonical_root, &req.path)?;
            let disk_content = if file.truncated || file.binary {
                None
            } else {
                Some(file.content)
            };
            return Ok(FileWriteResult {
                missing: false,
                path: normalized_path,
                sha256: file.sha256,
                conflict: true,
                disk_content,
            });
        }
        return Err(error).with_context(|| format!("failed to write {}", req.path));
    }

    invalidate_entry_index(&canonical_root);
    Ok(FileWriteResult {
        missing: false,
        path: normalized_path,
        sha256: sha256_hex(content_bytes.as_ref()),
        conflict: false,
        disk_content: None,
    })
}

/// Bounded, case-insensitive substring search across text files in the workspace.
pub fn search_files(
    root_path: impl AsRef<Path>,
    query: &str,
    max_results: usize,
) -> Result<Vec<FileSearchMatch>> {
    search_files_with_options(root_path, query, max_results, false, false)
}

/// Bounded text search across workspace files with optional case-sensitive and whole-word matching.
pub fn search_files_with_options(
    root_path: impl AsRef<Path>,
    query: &str,
    max_results: usize,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<Vec<FileSearchMatch>> {
    search_files_advanced(root_path, query, max_results, case_sensitive, whole_word, false)
}

/// Bounded text search across workspace files with optional case-sensitive, whole-word, and regex matching.
pub fn search_files_advanced(
    root_path: impl AsRef<Path>,
    query: &str,
    max_results: usize,
    case_sensitive: bool,
    whole_word: bool,
    use_regex: bool,
) -> Result<Vec<FileSearchMatch>> {
    Ok(search_files_content(
        root_path,
        query,
        max_results,
        case_sensitive,
        whole_word,
        use_regex,
    )?
    .matches)
}

/// Full content search returning UTF-16 match ranges relative to match-centered previews, a
/// per-file 100-match cap, and a `truncated` flag aligned with T3 Code's `ProjectSearchContentsResult`.
pub fn search_files_content(
    root_path: impl AsRef<Path>,
    query: &str,
    max_results: usize,
    case_sensitive: bool,
    whole_word: bool,
    use_regex: bool,
) -> Result<FileContentSearchResult> {
    if query.is_empty() || max_results == 0 {
        return Ok(FileContentSearchResult {
            regex_fallback_error: None,
            matches: Vec::new(),
            truncated: false,
        });
    }
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }
    let (matcher, regex_fallback_error) = if use_regex {
        match Regex::compile(query, case_sensitive) {
            Ok(regex) => (SearchMatcher::Regex(regex), None),
            Err(err) => (
                SearchMatcher::compile_literal(query, case_sensitive),
                Some(err.to_string()),
            ),
        }
    } else {
        (SearchMatcher::compile_literal(query, case_sensitive), None)
    };
    let mut state = ContentSearchState {
        matches: Vec::new(),
        max_results,
        scan_limit: max_results.saturating_add(1),
        file_capped: false,
    };
    // Reuse the fresh entry index file list when it covers the full tree (not capped at MAX_ENTRY_SCAN).
    // This skips re-walking directories and re-evaluating ignore rules on every query.
    let index = get_or_build_entry_index(&root)?;
    if !index.scan_truncated {
        if index.file_indices.len() >= PARALLEL_SEARCH_MIN_FILES {
            search_indexed_files_parallel(
                &root,
                &index,
                &matcher,
                case_sensitive,
                whole_word,
                &mut state,
            );
        } else {
            let mut buf = Vec::new();
            let mut path_buf = PathBuf::new();
            let mut regex_scratch = RegexScratch::default();
            for &entry_idx in &index.file_indices {
                if state.is_full() {
                    break;
                }
                let entry = &index.entries[entry_idx];
                path_buf.clear();
                path_buf.push(&root);
                path_buf.push(&entry.path);
                search_single_file(
                    &path_buf,
                    &entry.path,
                    &matcher,
                    case_sensitive,
                    whole_word,
                    &mut buf,
                    &mut regex_scratch,
                    &mut state,
                );
            }
        }
    } else {
        search_walked_files_parallel(
            &root,
            &matcher,
            case_sensitive,
            whole_word,
            &mut state,
        )?;
    }
    let truncated = state.file_capped || state.matches.len() > max_results;
    state.matches.truncate(max_results);
    Ok(FileContentSearchResult {
        matches: state.matches,
        regex_fallback_error,
        truncated,
    })
}

/// Lists untracked files ignored by Git (excluding wholly ignored directories such as
/// `node_modules/`), matching T3 Code's `ProjectListIgnoredFilesResult`.
pub fn list_ignored_files(
    root_path: impl AsRef<Path>,
    query: Option<&str>,
    limit: usize,
) -> Result<IgnoredFilesResult> {
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }
    let cap = if limit == 0 { 200 } else { limit.min(1_000) };
    let output = crate::vcs::run_git_output(
        &root,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "--no-empty-directory",
            "-z",
        ],
    );
    let Ok(out) = output else {
        return Ok(IgnoredFilesResult {
            files: Vec::new(),
            truncated: false,
        });
    };
    if !out.status.success() {
        return Ok(IgnoredFilesResult {
            files: Vec::new(),
            truncated: false,
        });
    }
    let needle = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    let mut files = Vec::new();
    let mut truncated = false;
    for raw in out.stdout.split(|b| *b == 0) {
        if raw.is_empty() {
            continue;
        }
        let path = String::from_utf8_lossy(raw).into_owned();
        // Skip wholly ignored directories (trailing `/`), matching T3 Code's ProjectListIgnoredFiles.
        if path.ends_with('/') {
            continue;
        }
        if let Some(ref q) = needle
            && !path.to_lowercase().contains(q)
        {
            continue;
        }
        let full = root.join(&path);
        let Ok(meta) = fs::symlink_metadata(&full) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if files.len() >= cap {
            truncated = true;
            break;
        }
        files.push(IgnoredFileEntry {
            path,
            byte_length: meta.len(),
        });
    }
    Ok(IgnoredFilesResult { files, truncated })
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

enum SearchMatcher {
    LiteralCs {
        finder: memmem::Finder<'static>,
        needle: Vec<u8>,
        is_ascii: bool,
    },
    AsciiLiteralCi {
        needle_lower: Vec<u8>,
        anchor_idx: usize,
        anchor_lo: u8,
        anchor_hi: u8,
    },
    UnicodeLiteralCi(String),
    Regex(Regex),
}

fn ascii_ci_anchor_rank(byte: u8) -> u8 {
    // Prefer rare punctuation/symbols/digits over frequent English letters so memchr skips further.
    match byte {
        b'e' | b't' | b'a' | b'o' | b'i' | b'n' | b's' | b'r' | b'h' | b'l' => 250,
        b' ' => 255,
        b'd' | b'c' | b'u' | b'm' | b'w' | b'f' | b'g' | b'y' | b'p' | b'b' => 180,
        b'v' | b'k' => 120,
        b'a'..=b'z' => 80, // j, q, x, z
        b'0'..=b'9' => 50,
        b'_' | b'-' | b'.' | b'/' => 40,
        _ => 10,
    }
}

impl SearchMatcher {
    fn compile_literal(query: &str, case_sensitive: bool) -> Self {
        if case_sensitive {
            let needle = query.as_bytes().to_vec();
            let is_ascii = needle.is_ascii();
            let finder = memmem::Finder::new(&needle).into_owned();
            Self::LiteralCs {
                finder,
                needle,
                is_ascii,
            }
        } else if query.is_ascii() {
            let needle_lower = query.to_ascii_lowercase().into_bytes();
            let (anchor_idx, &anchor_lo) = needle_lower
                .iter()
                .enumerate()
                .min_by_key(|&(_, &b)| ascii_ci_anchor_rank(b))
                .expect("non-empty query");
            let anchor_hi = anchor_lo.to_ascii_uppercase();
            Self::AsciiLiteralCi {
                needle_lower,
                anchor_idx,
                anchor_lo,
                anchor_hi,
            }
        } else {
            Self::UnicodeLiteralCi(query.to_lowercase())
        }
    }

    fn find_ranges_in_line(
        &self,
        line: &str,
        whole_word: bool,
        regex_scratch: &mut RegexScratch,
    ) -> Vec<(usize, usize)> {
        match self {
            Self::LiteralCs { needle, .. } => {
                literal_find_ranges(line, std::str::from_utf8(needle).unwrap_or(""), true, whole_word)
            }
            Self::AsciiLiteralCi { needle_lower, .. } => {
                literal_find_ranges(
                    line,
                    std::str::from_utf8(needle_lower).unwrap_or(""),
                    false,
                    whole_word,
                )
            }
            Self::UnicodeLiteralCi(needle) => literal_find_ranges(line, needle, false, whole_word),
            Self::Regex(regex) => regex.find_ranges(line, whole_word, regex_scratch),
        }
    }
}

#[inline]
fn is_ascii_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn byte_match_word_ok(text: &str, start: usize, end: usize) -> bool {
    let bytes = text.as_bytes();
    let before_ok = if start == 0 {
        true
    } else {
        let prev = bytes[start - 1];
        if prev < 0x80 {
            !is_ascii_word_byte(prev)
        } else {
            text[..start].chars().next_back().is_none_or(|c| !is_word_char(c))
        }
    };
    if !before_ok {
        return false;
    }
    if end == bytes.len() {
        true
    } else {
        let next = bytes[end];
        if next < 0x80 {
            !is_ascii_word_byte(next)
        } else {
            text[end..].chars().next().is_none_or(|c| !is_word_char(c))
        }
    }
}

/// Find non-overlapping byte ranges inside `line` for a case-sensitive literal or ASCII CI literal.
fn find_line_byte_ranges_cs(
    line: &str,
    finder: &memmem::Finder<'_>,
    needle_len: usize,
    whole_word: bool,
    out: &mut Vec<(usize, usize)>,
) {
    out.clear();
    let bytes = line.as_bytes();
    if needle_len == 0 || needle_len > bytes.len() {
        return;
    }
    let mut pos = 0usize;
    while pos + needle_len <= bytes.len() && out.len() < MAX_SEARCH_PREVIEW_CHARS {
        let Some(rel) = finder.find(&bytes[pos..]) else {
            break;
        };
        let start = pos + rel;
        let end = start + needle_len;
        if !whole_word || byte_match_word_ok(line, start, end) {
            out.push((start, end));
            pos = end;
        } else {
            // Advance by one UTF-8 char to stay aligned on char boundaries.
            pos = start + line[start..].chars().next().map_or(1, char::len_utf8);
        }
    }
}

#[inline]
fn find_next_ascii_ci_byte(
    haystack: &[u8],
    needle_lower: &[u8],
    anchor_idx: usize,
    anchor_lo: u8,
    anchor_hi: u8,
    start_from: usize,
) -> Option<usize> {
    let needle_len = needle_lower.len();
    if start_from + needle_len > haystack.len() {
        return None;
    }
    let mut search_from = start_from + anchor_idx;
    let search_end = haystack.len() - (needle_len - anchor_idx - 1);
    while search_from < search_end {
        let slice = &haystack[search_from..search_end];
        let rel = if anchor_lo == anchor_hi {
            memchr::memchr(anchor_lo, slice)?
        } else {
            memchr::memchr2(anchor_lo, anchor_hi, slice)?
        };
        let anchor_pos = search_from + rel;
        let candidate_start = anchor_pos - anchor_idx;
        if haystack[candidate_start..candidate_start + needle_len]
            .eq_ignore_ascii_case(needle_lower)
        {
            return Some(candidate_start);
        }
        search_from = anchor_pos + 1;
    }
    None
}

fn find_line_byte_ranges_ascii_ci(
    line: &str,
    needle_lower: &[u8],
    anchor_idx: usize,
    anchor_lo: u8,
    anchor_hi: u8,
    whole_word: bool,
    out: &mut Vec<(usize, usize)>,
) {
    out.clear();
    let bytes = line.as_bytes();
    let needle_len = needle_lower.len();
    if needle_len == 0 || needle_len > bytes.len() {
        return;
    }
    let mut pos = 0usize;
    while out.len() < MAX_SEARCH_PREVIEW_CHARS {
        let Some(start) = find_next_ascii_ci_byte(
            bytes,
            needle_lower,
            anchor_idx,
            anchor_lo,
            anchor_hi,
            pos,
        ) else {
            break;
        };
        let end = start + needle_len;
        if !whole_word || byte_match_word_ok(line, start, end) {
            out.push((start, end));
            pos = end;
        } else {
            pos = start + 1;
        }
    }
}

fn byte_ranges_to_char_ranges(line: &str, is_ascii: bool, byte_ranges: &[(usize, usize)]) -> Vec<(usize, usize)> {
    if is_ascii {
        return byte_ranges.to_vec();
    }
    let mut out = Vec::with_capacity(byte_ranges.len());
    let mut byte_cursor = 0usize;
    let mut char_cursor = 0usize;
    for &(bs, be) in byte_ranges {
        char_cursor += line[byte_cursor..bs].chars().count();
        let cs = char_cursor;
        char_cursor += line[bs..be].chars().count();
        let ce = char_cursor;
        byte_cursor = be;
        out.push((cs, ce));
    }
    out
}

fn line_bounds_containing(bytes: &[u8], pos: usize) -> (usize, usize) {
    let start = memchr::memrchr(b'\n', &bytes[..pos]).map_or(0, |i| i + 1);
    let end = memchr::memchr(b'\n', &bytes[pos..]).map_or(bytes.len(), |i| pos + i);
    (start, end)
}

fn push_byte_matched_line(
    rel: &str,
    text: &str,
    line_start: usize,
    line_end: usize,
    is_ascii: bool,
    line_num: u32,
    byte_ranges: &[(usize, usize)],
    file_matches: &mut usize,
    state: &mut ContentSearchState,
) -> bool {
    if *file_matches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE {
        state.file_capped = true;
        return false;
    }
    let raw_line = &text[line_start..line_end];
    let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
    let trimmed_len = line.len();
    let clamped: Vec<(usize, usize)> = if line.len() == raw_line.len() {
        byte_ranges.to_vec()
    } else {
        byte_ranges
            .iter()
            .filter_map(|&(s, e)| {
                if s >= trimmed_len {
                    None
                } else {
                    Some((s, e.min(trimmed_len)))
                }
            })
            .collect()
    };
    let char_ranges = byte_ranges_to_char_ranges(line, is_ascii, &clamped);
    let (preview, match_ranges) = build_match_centered_preview(line, &char_ranges);
    state.matches.push(FileSearchMatch {
        path: rel.to_owned(),
        line: line_num,
        preview,
        match_ranges,
    });
    *file_matches += 1;
    !state.is_full()
}

fn literal_find_ranges(
    line: &str,
    needle: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<(usize, usize)> {
    if needle.is_empty() {
        return Vec::new();
    }
    let line_chars: Vec<char> = line.chars().collect();
    let needle_chars: Vec<char> = needle.chars().collect();
    if needle_chars.len() > line_chars.len() {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    let mut idx = 0usize;
    // No later non-overlapping match can fit in the centered preview.
    while idx + needle_chars.len() <= line_chars.len() && ranges.len() < MAX_SEARCH_PREVIEW_CHARS {
        let matched = if case_sensitive {
            line_chars[idx..idx + needle_chars.len()] == needle_chars[..]
        } else {
            line_chars[idx..idx + needle_chars.len()]
                .iter()
                .zip(needle_chars.iter())
                .all(|(a, b)| a.to_lowercase().eq(b.to_lowercase()))
        };
        if matched {
            let end = idx + needle_chars.len();
            let before_ok = !whole_word || idx == 0 || !is_word_char(line_chars[idx - 1]);
            let after_ok =
                !whole_word || end == line_chars.len() || !is_word_char(line_chars[end]);
            if before_ok && after_ok {
                ranges.push((idx, end));
                idx = end;
                continue;
            }
        }
        idx += 1;
    }
    ranges
}

fn build_match_centered_preview(
    line: &str,
    raw_ranges: &[(usize, usize)],
) -> (String, Vec<FileSearchMatchRange>) {
    let chars: Vec<char> = line.chars().collect();
    let mut trim_start = 0usize;
    while trim_start < chars.len() && chars[trim_start].is_whitespace() {
        trim_start += 1;
    }
    let mut trim_end = chars.len();
    while trim_end > trim_start && chars[trim_end - 1].is_whitespace() {
        trim_end -= 1;
    }
    let trimmed = &chars[trim_start..trim_end];
    let shifted: Vec<(usize, usize)> = raw_ranges
        .iter()
        .filter_map(|&(s, e)| {
            if e <= trim_start || s >= trim_end {
                return None;
            }
            Some((
                s.saturating_sub(trim_start),
                e.min(trim_end).saturating_sub(trim_start),
            ))
        })
        .collect();

    if trimmed.len() <= MAX_SEARCH_PREVIEW_CHARS {
        let preview: String = trimmed.iter().collect();
        let utf16 = utf16_prefix(trimmed);
        let ranges = shifted
            .into_iter()
            .map(|(start, end)| FileSearchMatchRange {
                start: utf16[start],
                end: utf16[end],
            })
            .collect();
        return (preview, ranges);
    }

    // Center the preview window around the first match so hits past char 240 are always visible.
    let anchor = shifted.first().map(|(s, _)| *s).unwrap_or(0);
    let lead_context = 60usize;
    let mut win_start = anchor.saturating_sub(lead_context);
    let prefix_ellipsis = win_start > 0;
    let body_budget = MAX_SEARCH_PREVIEW_CHARS
        .saturating_sub(usize::from(prefix_ellipsis))
        .saturating_sub(1);
    let mut win_end = (win_start + body_budget).min(trimmed.len());
    if win_end == trimmed.len() && win_start > 0 {
        win_start = trimmed.len().saturating_sub(body_budget);
    }
    let suffix_ellipsis = win_end < trimmed.len();
    if !suffix_ellipsis {
        win_end = trimmed.len();
    }

    let mut preview = String::new();
    let ellipsis_prefix_utf16 = if prefix_ellipsis {
        preview.push('…');
        1usize
    } else {
        0usize
    };
    let body = &trimmed[win_start..win_end];
    preview.extend(body.iter());
    if suffix_ellipsis {
        preview.push('…');
    }
    // Match ranges are JavaScript UTF-16 code-unit offsets relative to `preview`, matching
    // T3 Code's `ProjectContentMatch.matchRanges` and `String.prototype.slice`.
    let body_utf16 = utf16_prefix(body);
    let ranges = shifted
        .into_iter()
        .filter_map(|(s, e)| {
            if e <= win_start || s >= win_end {
                return None;
            }
            let clamped_s = s.max(win_start) - win_start;
            let clamped_e = e.min(win_end) - win_start;
            Some(FileSearchMatchRange {
                start: ellipsis_prefix_utf16 + body_utf16[clamped_s],
                end: ellipsis_prefix_utf16 + body_utf16[clamped_e],
            })
        })
        .collect();
    (preview, ranges)
}

fn utf16_prefix(chars: &[char]) -> Vec<usize> {
    let mut prefix = Vec::with_capacity(chars.len() + 1);
    prefix.push(0);
    let mut offset = 0usize;
    for ch in chars {
        offset += ch.len_utf16();
        prefix.push(offset);
    }
    prefix
}

#[derive(Debug, Clone)]
enum CharAtom {
    Literal(char),
    Digit,
    Word,
    Space,
    NotDigit,
    NotWord,
    NotSpace,
    Range(char, char),
}

impl CharAtom {
    fn matches(&self, ch: char, case_sensitive: bool) -> bool {
        match *self {
            Self::Literal(expected) => char_eq(ch, expected, case_sensitive),
            Self::Digit => ch.is_ascii_digit(),
            Self::Word => is_word_char(ch),
            Self::Space => ch.is_whitespace(),
            Self::NotDigit => !ch.is_ascii_digit(),
            Self::NotWord => !is_word_char(ch),
            Self::NotSpace => !ch.is_whitespace(),
            Self::Range(start, end) => {
                if case_sensitive {
                    ch >= start && ch <= end
                } else {
                    (ch >= start && ch <= end)
                        || ch.to_lowercase().any(|c| c >= start && c <= end)
                        || ch.to_uppercase().any(|c| c >= start && c <= end)
                }
            }
        }
    }
}

fn char_eq(a: char, b: char, case_sensitive: bool) -> bool {
    if case_sensitive {
        a == b
    } else {
        a == b || a.to_lowercase().eq(b.to_lowercase())
    }
}

#[derive(Debug, Clone)]
enum CharMatcher {
    Any,
    Atom(CharAtom),
    Class { negated: bool, atoms: Vec<CharAtom> },
}

impl CharMatcher {
    fn matches(&self, ch: char, case_sensitive: bool) -> bool {
        match self {
            Self::Any => true,
            Self::Atom(atom) => atom.matches(ch, case_sensitive),
            Self::Class { negated, atoms } => {
                let hit = atoms.iter().any(|atom| atom.matches(ch, case_sensitive));
                if *negated { !hit } else { hit }
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Assertion {
    StartOfLine,
    EndOfLine,
    WordBoundary,
    NonWordBoundary,
}

impl Assertion {
    fn holds(self, chars: &[char], pos: usize) -> bool {
        match self {
            Self::StartOfLine => pos == 0,
            Self::EndOfLine => pos == chars.len(),
            Self::WordBoundary => is_word_boundary(chars, pos),
            Self::NonWordBoundary => !is_word_boundary(chars, pos),
        }
    }
}

fn is_word_boundary(chars: &[char], pos: usize) -> bool {
    let before = pos > 0 && is_word_char(chars[pos - 1]);
    let after = pos < chars.len() && is_word_char(chars[pos]);
    before != after
}

#[derive(Debug, Clone)]
enum NfaState {
    Match,
    Split(usize, usize),
    Char(CharMatcher, usize),
    Assert(Assertion, usize),
}

#[derive(Debug, Clone)]
enum RegexNode {
    Empty,
    Char(CharMatcher),
    Assert(Assertion),
    Seq(Vec<RegexNode>),
    Alt(Vec<RegexNode>),
    Repeat {
        node: Box<RegexNode>,
        min: usize,
        max: Option<usize>,
    },
}

struct RegexParser {
    chars: Vec<char>,
    pos: usize,
}

impl RegexParser {
    fn new(pattern: &str) -> Self {
        Self {
            chars: pattern.chars().collect(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn next_char(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.pos += 1;
        Some(ch)
    }

    fn err(&self, reason: &str) -> anyhow::Error {
        anyhow::anyhow!("invalid regex at character {}: {reason}", self.pos + 1)
    }

    fn parse(&mut self) -> Result<RegexNode> {
        let node = self.parse_alt()?;
        if self.peek().is_some() {
            return Err(self.err("unmatched ')'"));
        }
        Ok(node)
    }

    fn parse_alt(&mut self) -> Result<RegexNode> {
        let mut branches = vec![self.parse_seq()?];
        while self.peek() == Some('|') {
            self.pos += 1;
            branches.push(self.parse_seq()?);
        }
        if branches.len() == 1 {
            Ok(branches.pop().unwrap())
        } else {
            Ok(RegexNode::Alt(branches))
        }
    }

    fn parse_seq(&mut self) -> Result<RegexNode> {
        let mut items = Vec::new();
        while let Some(ch) = self.peek() {
            if ch == ')' || ch == '|' {
                break;
            }
            let atom = self.parse_atom()?;
            let node = self.parse_quantifier(atom)?;
            items.push(node);
        }
        match items.len() {
            0 => Ok(RegexNode::Empty),
            1 => Ok(items.pop().unwrap()),
            _ => Ok(RegexNode::Seq(items)),
        }
    }

    fn parse_atom(&mut self) -> Result<RegexNode> {
        let ch = self
            .next_char()
            .ok_or_else(|| self.err("unexpected end of pattern"))?;
        match ch {
            '.' => Ok(RegexNode::Char(CharMatcher::Any)),
            '^' => Ok(RegexNode::Assert(Assertion::StartOfLine)),
            '$' => Ok(RegexNode::Assert(Assertion::EndOfLine)),
            '*' | '+' | '?' => Err(self.err("nothing to repeat")),
            '(' => {
                if self.peek() == Some('?') && self.chars.get(self.pos + 1) == Some(&':') {
                    self.pos += 2;
                }
                let inner = self.parse_alt()?;
                if self.next_char() != Some(')') {
                    return Err(self.err("unclosed '('"));
                }
                Ok(inner)
            }
            '[' => self.parse_char_class(),
            '\\' => self.parse_escape(),
            other => Ok(RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(other)))),
        }
    }

    fn parse_escape(&mut self) -> Result<RegexNode> {
        let esc = self
            .next_char()
            .ok_or_else(|| self.err("trailing backslash"))?;
        let node = match esc {
            'd' => RegexNode::Char(CharMatcher::Atom(CharAtom::Digit)),
            'D' => RegexNode::Char(CharMatcher::Atom(CharAtom::NotDigit)),
            'w' => RegexNode::Char(CharMatcher::Atom(CharAtom::Word)),
            'W' => RegexNode::Char(CharMatcher::Atom(CharAtom::NotWord)),
            's' => RegexNode::Char(CharMatcher::Atom(CharAtom::Space)),
            'S' => RegexNode::Char(CharMatcher::Atom(CharAtom::NotSpace)),
            'b' => RegexNode::Assert(Assertion::WordBoundary),
            'B' => RegexNode::Assert(Assertion::NonWordBoundary),
            't' => RegexNode::Char(CharMatcher::Atom(CharAtom::Literal('\t'))),
            'r' => RegexNode::Char(CharMatcher::Atom(CharAtom::Literal('\r'))),
            'n' => RegexNode::Char(CharMatcher::Atom(CharAtom::Literal('\n'))),
            '0' => RegexNode::Char(CharMatcher::Atom(CharAtom::Literal('\0'))),
            other => RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(other))),
        };
        Ok(node)
    }

    fn parse_class_escape(&mut self) -> Result<CharAtom> {
        let esc = self
            .next_char()
            .ok_or_else(|| self.err("trailing backslash in character class"))?;
        Ok(match esc {
            'd' => CharAtom::Digit,
            'D' => CharAtom::NotDigit,
            'w' => CharAtom::Word,
            'W' => CharAtom::NotWord,
            's' => CharAtom::Space,
            'S' => CharAtom::NotSpace,
            't' => CharAtom::Literal('\t'),
            'r' => CharAtom::Literal('\r'),
            'n' => CharAtom::Literal('\n'),
            '0' => CharAtom::Literal('\0'),
            other => CharAtom::Literal(other),
        })
    }

    fn parse_char_class(&mut self) -> Result<RegexNode> {
        let negated = if self.peek() == Some('^') {
            self.pos += 1;
            true
        } else {
            false
        };
        let mut atoms = Vec::new();
        let mut first = true;
        loop {
            let Some(ch) = self.next_char() else {
                return Err(self.err("unclosed '['"));
            };
            if ch == ']' && !first {
                break;
            }
            first = false;
            let start_atom = if ch == '\\' {
                self.parse_class_escape()?
            } else {
                CharAtom::Literal(ch)
            };
            if let CharAtom::Literal(start_ch) = start_atom
                && self.peek() == Some('-')
                && self.chars.get(self.pos + 1).is_some_and(|&c| c != ']')
            {
                self.pos += 1; // consume '-'
                let end_raw = self
                    .next_char()
                    .ok_or_else(|| self.err("unclosed '['"))?;
                let end_atom = if end_raw == '\\' {
                    self.parse_class_escape()?
                } else {
                    CharAtom::Literal(end_raw)
                };
                if let CharAtom::Literal(end_ch) = end_atom {
                    if start_ch > end_ch {
                        return Err(self.err("character range out of order"));
                    }
                    atoms.push(CharAtom::Range(start_ch, end_ch));
                } else {
                    atoms.push(CharAtom::Literal(start_ch));
                    atoms.push(CharAtom::Literal('-'));
                    atoms.push(end_atom);
                }
            } else {
                atoms.push(start_atom);
            }
        }
        Ok(RegexNode::Char(CharMatcher::Class { negated, atoms }))
    }

    fn parse_counted_quantifier(&mut self) -> Result<Option<(usize, Option<usize>)>> {
        if self.peek() != Some('{') {
            return Ok(None);
        }
        let saved = self.pos;
        self.pos += 1;
        let min_start = self.pos;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.pos += 1;
        }
        if self.pos == min_start {
            // Not a counted quantifier (e.g. `{foo}`), treat `{` as literal.
            self.pos = saved;
            return Ok(None);
        }
        let min_str: String = self.chars[min_start..self.pos].iter().collect();
        let min: usize = min_str
            .parse()
            .map_err(|_| self.err("quantifier bound overflow"))?;

        let max = match self.peek() {
            Some('}') => {
                self.pos += 1;
                Some(min)
            }
            Some(',') => {
                self.pos += 1;
                if self.peek() == Some('}') {
                    self.pos += 1;
                    None
                } else {
                    let max_start = self.pos;
                    while self.peek().is_some_and(|c| c.is_ascii_digit()) {
                        self.pos += 1;
                    }
                    if self.pos == max_start || self.peek() != Some('}') {
                        self.pos = saved;
                        return Ok(None);
                    }
                    let max_str: String = self.chars[max_start..self.pos].iter().collect();
                    let max_val: usize = max_str
                        .parse()
                        .map_err(|_| self.err("quantifier bound overflow"))?;
                    self.pos += 1;
                    if max_val < min {
                        return Err(self.err("quantifier range out of order"));
                    }
                    Some(max_val)
                }
            }
            _ => {
                self.pos = saved;
                return Ok(None);
            }
        };

        const MAX_QUANTIFIER_BOUND: usize = 256;
        if min > MAX_QUANTIFIER_BOUND || max.is_some_and(|m| m > MAX_QUANTIFIER_BOUND) {
            return Err(self.err("quantifier bound too large"));
        }
        Ok(Some((min, max)))
    }

    fn parse_quantifier(&mut self, atom: RegexNode) -> Result<RegexNode> {
        let Some(q) = self.peek() else {
            return Ok(atom);
        };
        let (min, max) = match q {
            '*' => {
                self.pos += 1;
                (0, None)
            }
            '+' => {
                self.pos += 1;
                (1, None)
            }
            '?' => {
                self.pos += 1;
                (0, Some(1))
            }
            '{' => match self.parse_counted_quantifier()? {
                Some(bounds) => bounds,
                None => return Ok(atom),
            },
            _ => return Ok(atom),
        };
        if matches!(atom, RegexNode::Assert(_) | RegexNode::Empty) {
            return Err(self.err("nothing to repeat"));
        }
        // Consume optional lazy modifier (`*?`, `+?`, `??`, `{m,n}?`); NFA reachability is equivalent for boolean match.
        if self.peek() == Some('?') {
            self.pos += 1;
        }
        Ok(RegexNode::Repeat {
            node: Box::new(atom),
            min,
            max,
        })
    }
}

#[derive(Default)]
struct RegexScratch {
    chars: Vec<char>,
    visited: Vec<u32>,
    current: Vec<usize>,
    next: Vec<usize>,
    seeds: Vec<usize>,
    stack: Vec<usize>,
}

struct RegexPrefilter {
    /// Longest guaranteed literal substring (case-sensitive UTF-8 or case-insensitive ASCII).
    literal: Vec<u8>,
    finder: Option<memmem::Finder<'static>>,
    /// ASCII CI anchor byte info (only populated when `!case_sensitive && literal.is_ascii()`).
    anchor_idx: usize,
    anchor_lo: u8,
    anchor_hi: u8,
}

impl RegexPrefilter {
    fn from_literal(lit: &str, case_sensitive: bool) -> Option<Self> {
        if lit.is_empty() {
            return None;
        }
        if case_sensitive {
            let owned = lit.as_bytes().to_vec();
            let finder = memmem::Finder::new(&owned).into_owned();
            Some(Self {
                literal: owned,
                finder: Some(finder),
                anchor_idx: 0,
                anchor_lo: 0,
                anchor_hi: 0,
            })
        } else if lit.is_ascii() {
            let lower: Vec<u8> = lit.bytes().map(|b| b.to_ascii_lowercase()).collect();
            let (anchor_idx, &anchor_lo) = lower
                .iter()
                .enumerate()
                .min_by_key(|&(_, &b)| ascii_ci_anchor_rank(b))
                .expect("non-empty literal");
            let anchor_hi = anchor_lo.to_ascii_uppercase();
            Some(Self {
                literal: lower,
                finder: None,
                anchor_idx,
                anchor_lo,
                anchor_hi,
            })
        } else {
            None
        }
    }

    fn matches_bytes(&self, bytes: &[u8]) -> bool {
        if let Some(ref finder) = self.finder {
            finder.find(bytes).is_some()
        } else if bytes.is_ascii() {
            find_next_ascii_ci_byte(
                bytes,
                &self.literal,
                self.anchor_idx,
                self.anchor_lo,
                self.anchor_hi,
                0,
            )
            .is_some()
        } else {
            // Skip ASCII CI prefilter on non-ASCII inputs to preserve Unicode case folding.
            true
        }
    }

    fn find_from(&self, bytes: &[u8], start: usize) -> Option<usize> {
        if start >= bytes.len() {
            return None;
        }
        if let Some(ref finder) = self.finder {
            finder.find(&bytes[start..]).map(|off| start + off)
        } else if bytes.is_ascii() {
            find_next_ascii_ci_byte(
                bytes,
                &self.literal,
                self.anchor_idx,
                self.anchor_lo,
                self.anchor_hi,
                start,
            )
        } else {
            Some(start)
        }
    }
}

fn extract_node_literals(node: &RegexNode, out: &mut String, best: &mut String) {
    match node {
        RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(ch))) => {
            out.push(*ch);
            if out.len() > best.len() {
                best.clear();
                best.push_str(out);
            }
        }
        RegexNode::Seq(items) => {
            for item in items {
                extract_node_literals(item, out, best);
            }
        }
        RegexNode::Repeat { node: inner, min, max } if *min >= 1 => {
            extract_node_literals(inner, out, best);
            if !(*min == 1 && *max == Some(1)) {
                out.clear();
            }
        }
        _ => {
            out.clear();
        }
    }
}

fn extract_required_literal(node: &RegexNode) -> Option<String> {
    let mut cur = String::new();
    let mut best = String::new();
    extract_node_literals(node, &mut cur, &mut best);
    (!best.is_empty()).then_some(best)
}

fn extract_prefix_literal(node: &RegexNode) -> String {
    let mut out = String::new();
    match node {
        RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(ch))) => out.push(*ch),
        RegexNode::Seq(items) => {
            for item in items {
                match item {
                    RegexNode::Assert(Assertion::StartOfLine) => {}
                    RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(ch))) => out.push(*ch),
                    RegexNode::Repeat { node: inner, min, .. } if *min >= 1 => {
                        if let RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(ch))) =
                            inner.as_ref()
                        {
                            out.push(*ch);
                        }
                        break;
                    }
                    _ => break,
                }
            }
        }
        RegexNode::Repeat { node: inner, min, .. } if *min >= 1 => {
            if let RegexNode::Char(CharMatcher::Atom(CharAtom::Literal(ch))) = inner.as_ref() {
                out.push(*ch);
            }
        }
        _ => {}
    }
    out
}

fn is_start_anchored(node: &RegexNode) -> bool {
    match node {
        RegexNode::Assert(Assertion::StartOfLine) => true,
        RegexNode::Seq(items) => items.first().is_some_and(is_start_anchored),
        RegexNode::Alt(branches) => !branches.is_empty() && branches.iter().all(is_start_anchored),
        _ => false,
    }
}

/// Zero-dependency Thompson NFA regex matcher (linear time per starting position, no backtracking)
/// with SIMD literal prefiltering, start-anchor short-circuiting, and prefix skipping.
struct Regex {
    states: Vec<NfaState>,
    start: usize,
    case_sensitive: bool,
    anchored_start: bool,
    required_prefilter: Option<RegexPrefilter>,
    prefix_prefilter: Option<RegexPrefilter>,
}

impl Regex {
    fn compile(pattern: &str, case_sensitive: bool) -> Result<Self> {
        let ast = RegexParser::new(pattern).parse()?;
        let anchored_start = is_start_anchored(&ast);
        let required_prefilter = extract_required_literal(&ast)
            .and_then(|lit| RegexPrefilter::from_literal(&lit, case_sensitive));
        let prefix_lit = extract_prefix_literal(&ast);
        let prefix_prefilter = if !anchored_start && !prefix_lit.is_empty() {
            RegexPrefilter::from_literal(&prefix_lit, case_sensitive)
        } else {
            None
        };
        let mut states = Vec::new();
        let match_state = states.len();
        states.push(NfaState::Match);
        let start = compile_node(&mut states, &ast, match_state)?;
        Ok(Self {
            states,
            start,
            case_sensitive,
            anchored_start,
            required_prefilter,
            prefix_prefilter,
        })
    }

    fn may_match_file(&self, bytes: &[u8]) -> bool {
        match &self.required_prefilter {
            Some(pre) => pre.matches_bytes(bytes),
            None => true,
        }
    }

    fn epsilon_closure(
        &self,
        initial: &[usize],
        chars: &[char],
        pos: usize,
        out: &mut Vec<usize>,
        visited: &mut [u32],
        stamp: u32,
        stack: &mut Vec<usize>,
    ) {
        out.clear();
        stack.clear();
        for &state in initial {
            stack.push(state);
        }
        while let Some(state_id) = stack.pop() {
            if visited[state_id] == stamp {
                continue;
            }
            visited[state_id] = stamp;
            match self.states[state_id] {
                NfaState::Split(a, b) => {
                    stack.push(a);
                    stack.push(b);
                }
                NfaState::Assert(assertion, next) => {
                    if assertion.holds(chars, pos) {
                        stack.push(next);
                    }
                }
                NfaState::Match | NfaState::Char(_, _) => {
                    out.push(state_id);
                }
            }
        }
    }

    fn find_ranges(&self, line: &str, whole_word: bool, scratch: &mut RegexScratch) -> Vec<(usize, usize)> {
        if let Some(ref pre) = self.required_prefilter
            && !pre.matches_bytes(line.as_bytes())
        {
            return Vec::new();
        }
        let line_is_ascii = line.is_ascii();
        let line_bytes = line.as_bytes();
        scratch.chars.clear();
        scratch.chars.extend(line.chars());
        let chars_len = scratch.chars.len();
        if scratch.visited.len() != self.states.len() {
            scratch.visited.resize(self.states.len(), 0);
        } else {
            scratch.visited.fill(0);
        }
        let mut stamp = 0u32;
        let mut ranges = Vec::new();

        let mut start_pos = 0usize;
        while start_pos <= chars_len && ranges.len() < MAX_SEARCH_PREVIEW_CHARS {
            if self.anchored_start && start_pos > 0 {
                break;
            }
            if !self.anchored_start
                && line_is_ascii
                && let Some(ref prefix) = self.prefix_prefilter
            {
                let Some(next_pos) = prefix.find_from(line_bytes, start_pos) else {
                    break;
                };
                start_pos = next_pos;
            }
            if whole_word && start_pos > 0 && is_word_char(scratch.chars[start_pos - 1]) {
                start_pos += 1;
                continue;
            }
            scratch.seeds.clear();
            scratch.seeds.push(self.start);
            stamp = stamp.wrapping_add(1);
            if stamp == 0 {
                scratch.visited.fill(0);
                stamp = 1;
            }
            self.epsilon_closure(
                &scratch.seeds,
                &scratch.chars,
                start_pos,
                &mut scratch.current,
                &mut scratch.visited,
                stamp,
                &mut scratch.stack,
            );

            let mut best_end: Option<usize> = None;
            for pos in start_pos..=chars_len {
                let end_word_ok = !whole_word || pos == chars_len || !is_word_char(scratch.chars[pos]);
                if end_word_ok
                    && scratch
                        .current
                        .iter()
                        .any(|&s| matches!(self.states[s], NfaState::Match))
                {
                    best_end = Some(pos);
                }
                if pos == chars_len {
                    break;
                }
                let ch = scratch.chars[pos];
                scratch.seeds.clear();
                for &state_id in &scratch.current {
                    if let NfaState::Char(ref matcher, next_state) = self.states[state_id]
                        && matcher.matches(ch, self.case_sensitive)
                    {
                        scratch.seeds.push(next_state);
                    }
                }
                if scratch.seeds.is_empty() {
                    break;
                }
                stamp = stamp.wrapping_add(1);
                if stamp == 0 {
                    scratch.visited.fill(0);
                    stamp = 1;
                }
                self.epsilon_closure(
                    &scratch.seeds,
                    &scratch.chars,
                    pos + 1,
                    &mut scratch.next,
                    &mut scratch.visited,
                    stamp,
                    &mut scratch.stack,
                );
                std::mem::swap(&mut scratch.current, &mut scratch.next);
            }

            if let Some(end_pos) = best_end {
                ranges.push((start_pos, end_pos));
                start_pos = if end_pos > start_pos {
                    end_pos
                } else {
                    start_pos + 1
                };
            } else {
                start_pos += 1;
            }
        }
        ranges
    }
}

const MAX_NFA_STATES: usize = 16_384;

fn compile_node(states: &mut Vec<NfaState>, node: &RegexNode, next: usize) -> Result<usize> {
    if states.len() > MAX_NFA_STATES {
        bail!("regex too complex (exceeded state limit)");
    }
    match node {
        RegexNode::Empty => Ok(next),
        RegexNode::Char(matcher) => {
            let id = states.len();
            states.push(NfaState::Char(matcher.clone(), next));
            Ok(id)
        }
        RegexNode::Assert(assertion) => {
            let id = states.len();
            states.push(NfaState::Assert(*assertion, next));
            Ok(id)
        }
        RegexNode::Seq(items) => {
            let mut cursor = next;
            for item in items.iter().rev() {
                cursor = compile_node(states, item, cursor)?;
            }
            Ok(cursor)
        }
        RegexNode::Alt(branches) => {
            let mut cursor = compile_node(states, &branches[branches.len() - 1], next)?;
            for branch in branches[..branches.len() - 1].iter().rev() {
                let branch_start = compile_node(states, branch, next)?;
                let split_id = states.len();
                states.push(NfaState::Split(branch_start, cursor));
                cursor = split_id;
            }
            Ok(cursor)
        }
        RegexNode::Repeat {
            node: inner,
            min,
            max,
        } => {
            let mut cursor = match *max {
                None => {
                    let split_id = states.len();
                    states.push(NfaState::Split(0, next));
                    let inner_start = compile_node(states, inner, split_id)?;
                    states[split_id] = NfaState::Split(inner_start, next);
                    split_id
                }
                Some(max_val) => {
                    let optional_count = max_val.saturating_sub(*min);
                    let mut opt_cursor = next;
                    for _ in 0..optional_count {
                        let inner_start = compile_node(states, inner, opt_cursor)?;
                        let split_id = states.len();
                        states.push(NfaState::Split(inner_start, next));
                        opt_cursor = split_id;
                    }
                    opt_cursor
                }
            };
            for _ in 0..*min {
                cursor = compile_node(states, inner, cursor)?;
            }
            Ok(cursor)
        }
    }
}

#[derive(Debug, Clone)]
enum IgnoreToken {
    Char(u8),
    One,
    Class { negated: bool, ranges: Vec<(u8, u8)> },
    Star,
    Any,
    Folders,
}

#[derive(Debug, Clone)]
struct IgnorePattern {
    basename_only: bool,
    tokens: Vec<IgnoreToken>,
    negated: bool,
    folder_only: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct IgnoreRules {
    patterns: Vec<IgnorePattern>,
}

impl IgnoreRules {
    pub(crate) fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }
    fn parse(contents: &str) -> Self {
        Self {
            patterns: contents.split('\n').filter_map(parse_ignore_line).collect(),
        }
    }

    /// Returns `true` when the last matching rule ignores the path, `false` when it re-includes
    /// it, and `None` when no rule matches, matching Git's last-match-wins semantics.
    fn decide(&self, relative_path: &str, is_folder: bool) -> Option<bool> {
        for pattern in self.patterns.iter().rev() {
            if pattern.folder_only && !is_folder {
                continue;
            }
            let matched = if pattern.basename_only {
                let basename = relative_path.rsplit('/').next().unwrap_or(relative_path);
                ignore_glob_matches(&pattern.tokens, basename.as_bytes())
            } else {
                ignore_glob_matches(&pattern.tokens, relative_path.as_bytes())
            };
            if matched {
                return Some(!pattern.negated);
            }
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IgnoreLayerKind {
    IgnoreFile,
    GitIgnore,
    GitInfoExclude,
}

#[derive(Debug, Clone)]
pub(crate) struct IgnoreLayer {
    directory: String,
    kind: IgnoreLayerKind,
    rules: IgnoreRules,
}

impl IgnoreLayer {
    pub(crate) fn new(directory: String, kind: IgnoreLayerKind, rules: IgnoreRules) -> Self {
        Self {
            directory,
            kind,
            rules,
        }
    }
}

fn named_ignore_class(name: &[u8]) -> Option<&'static [(u8, u8)]> {
    match name {
        b"alnum" => Some(&[(b'0', b'9'), (b'A', b'Z'), (b'a', b'z')]),
        b"alpha" => Some(&[(b'A', b'Z'), (b'a', b'z')]),
        b"blank" => Some(&[(b'\t', b'\t'), (b' ', b' ')]),
        b"cntrl" => Some(&[(0x00, 0x1f), (0x7f, 0x7f)]),
        b"digit" => Some(&[(b'0', b'9')]),
        b"graph" => Some(&[(b'!', b'~')]),
        b"lower" => Some(&[(b'a', b'z')]),
        b"print" => Some(&[(b' ', b'~')]),
        b"punct" => Some(&[
            (b'!', b'/'),
            (b':', b'@'),
            (b'[', b'`'),
            (b'{', b'~'),
        ]),
        b"space" => Some(&[(b'\t', b'\n'), (b'\r', b'\r'), (b' ', b' ')]),
        b"upper" => Some(&[(b'A', b'Z')]),
        b"xdigit" => Some(&[(b'0', b'9'), (b'A', b'F'), (b'a', b'f')]),
        _ => None,
    }
}

fn parse_ignore_class(bytes: &[u8], start: usize) -> Option<(IgnoreToken, usize)> {
    let mut index = start + 1;
    let mut negated = false;
    if bytes
        .get(index)
        .is_some_and(|&byte| byte == b'!' || byte == b'^')
    {
        negated = true;
        index += 1;
    }
    let mut ranges: Vec<(u8, u8)> = Vec::new();
    let mut first = true;
    let mut found_close: Option<usize> = None;
    loop {
        let ch = *bytes.get(index)?;
        if ch == b']' && !first {
            return Some((IgnoreToken::Class { negated, ranges }, index));
        }
        if ch == b'[' && bytes.get(index + 1) == Some(&b':') {
            let close = match found_close {
                Some(close) if close >= index + 2 => close,
                _ => {
                    let found = bytes[index + 2..]
                        .iter()
                        .position(|&byte| byte == b']')
                        .map(|offset| index + 2 + offset);
                    match found {
                        Some(close) => {
                            found_close = Some(close);
                            close
                        }
                        None => return None,
                    }
                }
            };
            if close > index + 2 && bytes[close - 1] == b':' {
                let named = named_ignore_class(&bytes[index + 2..close - 1])?;
                ranges.extend_from_slice(named);
                index = close + 1;
                first = false;
                continue;
            }
        }
        first = false;
        let mut start_byte = ch;
        if start_byte == b'\\' && index + 1 < bytes.len() {
            index += 1;
            start_byte = bytes[index];
        }
        if bytes.get(index + 1) == Some(&b'-')
            && bytes.get(index + 2).is_some_and(|&byte| byte != b']')
        {
            index += 2;
            let mut end_byte = *bytes.get(index)?;
            if end_byte == b'\\' && index + 1 < bytes.len() {
                index += 1;
                end_byte = bytes[index];
            }
            ranges.push((start_byte, end_byte));
        } else {
            ranges.push((start_byte, start_byte));
        }
        index += 1;
    }
}

fn is_trailing_char_escaped(line: &str) -> bool {
    let bytes = line.as_bytes();
    let mut backslashes = 0usize;
    while let Some(index) = bytes.len().checked_sub(2 + backslashes) {
        if bytes.get(index) == Some(&b'\\') {
            backslashes += 1;
        } else {
            break;
        }
    }
    backslashes % 2 == 1
}

fn parse_ignore_line(raw: &str) -> Option<IgnorePattern> {
    let mut line = raw.strip_suffix('\r').unwrap_or(raw);
    // Trailing spaces are dropped unless escaped; `\\ ` escapes the backslash, not the space.
    while line.ends_with(' ') && !is_trailing_char_escaped(line) {
        line = &line[..line.len() - 1];
    }
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let mut negated = false;
    if let Some(rest) = line.strip_prefix('!') {
        negated = true;
        line = rest;
    } else if line.starts_with("\\!") || line.starts_with("\\#") {
        line = &line[1..];
    }
    let folder_only = line.ends_with('/') && !is_trailing_char_escaped(line);
    if folder_only {
        line = &line[..line.len() - 1];
    }
    if line.is_empty() {
        return None;
    }
    let anchored = match line.char_indices().last() {
        Some((last_index, _)) => line[..last_index].contains('/'),
        None => false,
    };
    if let Some(rest) = line.strip_prefix('/') {
        line = rest;
    }
    if line.is_empty() {
        return None;
    }
    let bytes = line.as_bytes();
    let mut tokens = Vec::new();
    if !anchored {
        tokens.push(IgnoreToken::Folders);
    }
    let mut index = 0usize;
    while index < bytes.len() {
        let ch = bytes[index];
        if ch == b'*'
            && bytes.get(index + 1) == Some(&b'*')
            && (index == 0 || bytes[index - 1] == b'/')
        {
            let mut end = index + 2;
            while bytes.get(end) == Some(&b'*') {
                end += 1;
            }
            match bytes.get(end) {
                Some(&b'/') => {
                    tokens.push(IgnoreToken::Folders);
                    index = end + 1;
                    continue;
                }
                None => {
                    tokens.push(IgnoreToken::Any);
                    index = end;
                    continue;
                }
                _ => {}
            }
        }
        match ch {
            b'*' => tokens.push(IgnoreToken::Star),
            b'?' => tokens.push(IgnoreToken::One),
            b'[' => {
                let (token, end) = parse_ignore_class(bytes, index)?;
                tokens.push(token);
                index = end + 1;
                continue;
            }
            b'\\' if index + 1 < bytes.len() => {
                index += 1;
                tokens.push(IgnoreToken::Char(bytes[index]));
            }
            other => tokens.push(IgnoreToken::Char(other)),
        }
        index += 1;
    }
    let basename_only = !anchored
        && !line.contains('/')
        && !tokens
            .iter()
            .any(|token| matches!(token, IgnoreToken::Any));
    if basename_only && matches!(tokens.first(), Some(IgnoreToken::Folders)) {
        tokens.remove(0);
    }
    Some(IgnorePattern {
        basename_only,
        tokens,
        negated,
        folder_only,
    })
}

fn add_ignore_next(tokens: &[IgnoreToken], next: &mut [bool], mut position: usize) {
    while position <= tokens.len() {
        if next[position] {
            return;
        }
        next[position] = true;
        match tokens.get(position) {
            Some(IgnoreToken::Star) | Some(IgnoreToken::Any) | Some(IgnoreToken::Folders) => {
                position += 1;
            }
            _ => return,
        }
    }
}

#[inline]
fn add_ignore_next_u128(tokens: &[IgnoreToken], next: &mut u128, mut position: usize) {
    let token_count = tokens.len();
    while position <= token_count {
        let bit = 1u128 << position;
        if (*next & bit) != 0 {
            return;
        }
        *next |= bit;
        match tokens.get(position) {
            Some(IgnoreToken::Star) | Some(IgnoreToken::Any) | Some(IgnoreToken::Folders) => {
                position += 1;
            }
            _ => return,
        }
    }
}

fn ignore_glob_fast_path(tokens: &[IgnoreToken], path: &[u8]) -> Option<bool> {
    // Pure literal pattern (zero allocations).
    if tokens.iter().all(|t| matches!(t, IgnoreToken::Char(_))) {
        if tokens.len() != path.len() {
            return Some(false);
        }
        return Some(tokens.iter().zip(path).all(|(t, &b)| {
            matches!(t, IgnoreToken::Char(expected) if *expected == b)
        }));
    }
    // Single `Star` split: `<prefix>*<suffix>` (covers `*.log`, `foo*`, `dir/*.ts`, etc.).
    if let Some(star_pos) = tokens.iter().position(|t| matches!(t, IgnoreToken::Star))
        && tokens[..star_pos].iter().all(|t| matches!(t, IgnoreToken::Char(_)))
        && tokens[star_pos + 1..].iter().all(|t| matches!(t, IgnoreToken::Char(_)))
    {
        let prefix_len = star_pos;
        let suffix_len = tokens.len() - star_pos - 1;
        if path.len() < prefix_len + suffix_len {
            return Some(false);
        }
        let prefix_ok = tokens[..star_pos]
            .iter()
            .zip(&path[..prefix_len])
            .all(|(t, &b)| matches!(t, IgnoreToken::Char(expected) if *expected == b));
        if !prefix_ok {
            return Some(false);
        }
        let suffix_start = path.len() - suffix_len;
        let suffix_ok = tokens[star_pos + 1..]
            .iter()
            .zip(&path[suffix_start..])
            .all(|(t, &b)| matches!(t, IgnoreToken::Char(expected) if *expected == b));
        if !suffix_ok {
            return Some(false);
        }
        let middle = &path[prefix_len..suffix_start];
        return Some(memchr::memchr(b'/', middle).is_none());
    }
    None
}

/// Gitignore glob matcher over bytes: `*` and `?` never cross `/`, `**/` folds folders, and
/// character classes use Git's ASCII byte classes. Linear in pattern states × path length.
/// Uses literal/`*` fast paths and a stack `u128` bitset for patterns up to 63 tokens.
fn ignore_glob_matches(tokens: &[IgnoreToken], path: &[u8]) -> bool {
    if let Some(hit) = ignore_glob_fast_path(tokens, path) {
        return hit;
    }
    let token_count = tokens.len();
    let folder_offset = token_count + 1;
    let total_states = folder_offset * 2;
    if total_states <= 128 {
        let mut current = 0u128;
        add_ignore_next_u128(tokens, &mut current, 0);

        for &byte in path {
            let mut next = 0u128;
            let mut active = current;
            while active != 0 {
                let state = active.trailing_zeros() as usize;
                active &= active - 1;
                let position = if state >= folder_offset {
                    state - folder_offset
                } else {
                    state
                };
                let Some(token) = tokens.get(position) else {
                    continue;
                };
                match token {
                    IgnoreToken::Char(expected) => {
                        if byte == *expected {
                            add_ignore_next_u128(tokens, &mut next, position + 1);
                        }
                    }
                    IgnoreToken::One => {
                        if byte != b'/' {
                            add_ignore_next_u128(tokens, &mut next, position + 1);
                        }
                    }
                    IgnoreToken::Class { negated, ranges } => {
                        if byte != b'/' {
                            let hit = ranges
                                .iter()
                                .any(|&(start, end)| byte >= start && byte <= end);
                            if hit != *negated {
                                add_ignore_next_u128(tokens, &mut next, position + 1);
                            }
                        }
                    }
                    IgnoreToken::Star => {
                        if byte != b'/' {
                            add_ignore_next_u128(tokens, &mut next, position);
                        }
                    }
                    IgnoreToken::Any => {
                        add_ignore_next_u128(tokens, &mut next, position);
                    }
                    IgnoreToken::Folders => {
                        if byte == b'/' {
                            add_ignore_next_u128(tokens, &mut next, position);
                        } else {
                            next |= 1u128 << (position + folder_offset);
                        }
                    }
                }
            }
            if next == 0 {
                return false;
            }
            current = next;
        }
        return (current & (1u128 << token_count)) != 0;
    }

    let mut current = vec![false; total_states];
    let mut next = vec![false; total_states];
    add_ignore_next(tokens, &mut current, 0);

    for &byte in path {
        next.fill(false);
        for state in 0..total_states {
            if !current[state] {
                continue;
            }
            let position = if state >= folder_offset {
                state - folder_offset
            } else {
                state
            };
            let Some(token) = tokens.get(position) else {
                continue;
            };
            match token {
                IgnoreToken::Char(expected) => {
                    if byte == *expected {
                        add_ignore_next(tokens, &mut next, position + 1);
                    }
                }
                IgnoreToken::One => {
                    if byte != b'/' {
                        add_ignore_next(tokens, &mut next, position + 1);
                    }
                }
                IgnoreToken::Class { negated, ranges } => {
                    if byte != b'/' {
                        let hit = ranges
                            .iter()
                            .any(|&(start, end)| byte >= start && byte <= end);
                        if hit != *negated {
                            add_ignore_next(tokens, &mut next, position + 1);
                        }
                    }
                }
                IgnoreToken::Star => {
                    if byte != b'/' {
                        add_ignore_next(tokens, &mut next, position);
                    }
                }
                IgnoreToken::Any => {
                    add_ignore_next(tokens, &mut next, position);
                }
                IgnoreToken::Folders => {
                    if byte == b'/' {
                        add_ignore_next(tokens, &mut next, position);
                    } else {
                        next[position + folder_offset] = true;
                    }
                }
            }
        }
        if !next.iter().any(|&value| value) {
            return false;
        }
        std::mem::swap(&mut current, &mut next);
    }
    current[token_count]
}

pub(crate) fn read_ignore_rules(path: &Path) -> Option<IgnoreRules> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if meta.len() > MAX_SEARCH_FILE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    Some(IgnoreRules::parse(&String::from_utf8_lossy(&bytes)))
}

fn git_info_exclude_path(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    if meta.file_type().is_symlink() {
        return None;
    }
    if meta.is_dir() {
        return Some(dot_git.join("info").join("exclude"));
    }
    if meta.is_file() && meta.len() <= 64 * 1024 {
        let contents = fs::read_to_string(&dot_git).ok()?;
        let first_line = contents.lines().next()?.trim();
        let git_dir = first_line.strip_prefix("gitdir:")?.trim();
        let git_dir = if Path::new(git_dir).is_absolute() {
            PathBuf::from(git_dir)
        } else {
            dir.join(git_dir)
        };
        return Some(git_dir.join("info").join("exclude"));
    }
    None
}

fn push_directory_ignore_layers(
    dir: &Path,
    directory: &str,
    depth: usize,
    has_ignore: bool,
    has_gitignore: bool,
    has_dot_git: bool,
    layers: &mut Vec<IgnoreLayer>,
) -> Option<(PathBuf, Option<PathBuf>)> {
    if has_ignore
        && let Some(rules) = read_ignore_rules(&dir.join(".ignore"))
        && !rules.patterns.is_empty()
    {
        layers.push(IgnoreLayer {
            directory: directory.to_owned(),
            kind: IgnoreLayerKind::IgnoreFile,
            rules,
        });
    }
    // Push `.git/info/exclude` before `.gitignore` at the same depth so `layers.iter().rev()`
    // visits in exact descending priority order (deepest `.gitignore` > deepest `exclude` > parent ...).
    let mut git_watch_dirs = None;
    if has_dot_git
        && let Some(exclude_path) = git_info_exclude_path(dir)
        && let Some(root) = dir.ancestors().nth(depth)
    {
        let dot_git = dir.join(".git");
        let dot_git_is_dir = fs::symlink_metadata(&dot_git).is_ok_and(|m| m.is_dir());
        let info_dir = exclude_path.parent().map(Path::to_path_buf);
        if let Ok(resolved) = fs::canonicalize(&exclude_path) {
            if resolved.starts_with(root) {
                if let Some(rules) = read_ignore_rules(&exclude_path)
                    && !rules.patterns.is_empty()
                {
                    layers.push(IgnoreLayer {
                        directory: directory.to_owned(),
                        kind: IgnoreLayerKind::GitInfoExclude,
                        rules,
                    });
                }
                if dot_git_is_dir {
                    git_watch_dirs = Some((dot_git, info_dir));
                }
            }
        } else if dot_git_is_dir
            && let Ok(resolved_git) = fs::canonicalize(&dot_git)
            && resolved_git.starts_with(root)
        {
            git_watch_dirs = Some((dot_git, None));
        }
    }
    if has_gitignore
        && let Some(rules) = read_ignore_rules(&dir.join(".gitignore"))
        && !rules.patterns.is_empty()
    {
        layers.push(IgnoreLayer {
            directory: directory.to_owned(),
            kind: IgnoreLayerKind::GitIgnore,
            rules,
        });
    }
    git_watch_dirs
}

fn relative_to_ignore_directory<'a>(
    relative_path: &'a str,
    directory: &str,
) -> Option<&'a str> {
    if directory.is_empty() {
        return Some(relative_path);
    }
    relative_path
        .strip_prefix(directory)?
        .strip_prefix('/')
}

pub(crate) fn decide_ignored(relative_path: &str, is_dir: bool, layers: &[IgnoreLayer]) -> bool {
    if !layers.is_empty() {
        // Like ripgrep and fff, the nearest `.ignore` that matches decides before any `.gitignore`.
        for layer in layers.iter().rev() {
            if layer.kind != IgnoreLayerKind::IgnoreFile {
                continue;
            }
            let Some(relative) = relative_to_ignore_directory(relative_path, &layer.directory)
            else {
                continue;
            };
            if let Some(ignored) = layer.rules.decide(relative, is_dir) {
                return ignored;
            }
        }
        // Layers are pushed in ascending priority order, so rev() yields exact Git precedence.
        for layer in layers.iter().rev() {
            if layer.kind == IgnoreLayerKind::IgnoreFile {
                continue;
            }
            let Some(relative) = relative_to_ignore_directory(relative_path, &layer.directory)
            else {
                continue;
            };
            if let Some(ignored) = layer.rules.decide(relative, is_dir) {
                return ignored;
            }
        }
    }
    let basename = relative_path.rsplit('/').next().unwrap_or(relative_path);
    ENTRY_SEARCH_SKIP_NAMES.contains(&basename)
}

struct ContentSearchState {
    matches: Vec<FileSearchMatch>,
    max_results: usize,
    scan_limit: usize,
    file_capped: bool,
}

impl ContentSearchState {
    fn is_full(&self) -> bool {
        self.matches.len() >= self.scan_limit
            || (self.file_capped && self.matches.len() >= self.max_results)
    }
}

fn open_regular_file_nofollow(path: &Path) -> io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path)
}

fn read_file_for_search(file: &mut fs::File, expected_len: u64, buf: &mut Vec<u8>) -> bool {
    if expected_len > MAX_SEARCH_FILE_BYTES {
        return false;
    }
    let len = expected_len as usize;
    if len == 0 {
        buf.clear();
        return true;
    }
    // Request len + 1 bytes so a single read() proves EOF for unchanged files.
    let want = len.saturating_add(1).min(MAX_SEARCH_FILE_BYTES as usize + 1);
    buf.clear();
    let reserve = want.saturating_sub(buf.capacity());
    if reserve > 0 {
        buf.reserve(reserve);
    }
    buf.resize(want, 0);
    let mut filled = 0usize;
    while filled < want {
        match file.read(&mut buf[filled..]) {
            Ok(0) => {
                buf.truncate(filled);
                return buf.len() as u64 <= MAX_SEARCH_FILE_BYTES;
            }
            Ok(n) => {
                filled += n;
                if filled == len && filled < want {
                    buf.truncate(filled);
                    return true;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        }
    }
    // File grew past expected_len while reading; finish into buf within the cap.
    if buf.len() as u64 > MAX_SEARCH_FILE_BYTES {
        return false;
    }
    let mut tail = Vec::new();
    if file.read_to_end(&mut tail).is_err() {
        return false;
    }
    buf.extend_from_slice(&tail);
    buf.len() as u64 <= MAX_SEARCH_FILE_BYTES
}

struct ChunkSearchResult {
    matches: Vec<FileSearchMatch>,
    file_capped: bool,
}

fn search_indexed_files_parallel(
    root: &Path,
    index: &CachedEntryIndex,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    state: &mut ContentSearchState,
) {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let chunks: Vec<&[usize]> = index
        .file_indices
        .chunks(PARALLEL_SEARCH_CHUNK_FILES)
        .collect();
    let chunk_count = chunks.len();
    let workers = std::thread::available_parallelism()
        .map_or(2, std::num::NonZeroUsize::get)
        .clamp(2, PARALLEL_SEARCH_MAX_WORKERS)
        .min(chunk_count);

    let next_chunk = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let results: Mutex<Vec<Option<ChunkSearchResult>>> =
        Mutex::new((0..chunk_count).map(|_| None).collect());
    let max_results = state.max_results;
    let scan_limit = state.scan_limit;

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut buf = Vec::new();
                let mut path_buf = PathBuf::new();
                let mut regex_scratch = RegexScratch::default();
                loop {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    let chunk_idx = next_chunk.fetch_add(1, Ordering::Relaxed);
                    if chunk_idx >= chunk_count {
                        break;
                    }
                    let mut chunk_state = ContentSearchState {
                        matches: Vec::new(),
                        max_results,
                        scan_limit,
                        file_capped: false,
                    };
                    for &entry_idx in chunks[chunk_idx] {
                        if chunk_state.is_full() || stop.load(Ordering::Relaxed) {
                            break;
                        }
                        let entry = &index.entries[entry_idx];
                        path_buf.clear();
                        path_buf.push(root);
                        path_buf.push(&entry.path);
                        search_single_file(
                            &path_buf,
                            &entry.path,
                            matcher,
                            case_sensitive,
                            whole_word,
                            &mut buf,
                            &mut regex_scratch,
                            &mut chunk_state,
                        );
                    }
                    if let Ok(mut guard) = results.lock() {
                        guard[chunk_idx] = Some(ChunkSearchResult {
                            matches: chunk_state.matches,
                            file_capped: chunk_state.file_capped,
                        });
                        // Stop dispatching once the contiguous completed prefix fills scan_limit.
                        let mut total = 0usize;
                        let mut capped = false;
                        for slot in guard.iter() {
                            let Some(res) = slot.as_ref() else {
                                break;
                            };
                            total += res.matches.len();
                            capped |= res.file_capped;
                            if total >= scan_limit || (capped && total >= max_results) {
                                stop.store(true, Ordering::Relaxed);
                                break;
                            }
                        }
                    }
                }
            });
        }
    });

    if let Ok(mut guard) = results.lock() {
        for slot in guard.iter_mut() {
            if state.is_full() {
                break;
            }
            let Some(res) = slot.take() else {
                continue;
            };
            let remaining = state.scan_limit.saturating_sub(state.matches.len());
            if res.matches.len() > remaining {
                state.matches.extend(res.matches.into_iter().take(remaining));
                break;
            }
            state.matches.extend(res.matches);
            state.file_capped |= res.file_capped;
        }
    }
}

fn search_single_file(
    path: &Path,
    rel: &str,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    buf: &mut Vec<u8>,
    regex_scratch: &mut RegexScratch,
    state: &mut ContentSearchState,
) {
    let Ok(mut file) = open_regular_file_nofollow(path) else {
        return;
    };
    let Ok(meta) = file.metadata() else {
        return;
    };
    if !meta.is_file() || !read_file_for_search(&mut file, meta.len(), buf) {
        return;
    }
    if memchr::memchr(0, &buf[..buf.len().min(MAX_BINARY_PROBE_BYTES)]).is_some() {
        return;
    }

    match matcher {
        SearchMatcher::LiteralCs {
            finder,
            needle,
            is_ascii,
        } => {
            // Fast whole-file SIMD scan: skip UTF-8 validation and line splitting on misses.
            let Some(first_hit) = finder.find(buf) else {
                return;
            };
            let Ok(text) = std::str::from_utf8(buf) else {
                return;
            };
            let file_is_ascii = *is_ascii && text.is_ascii();
            let mut file_matches = 0usize;
            let mut byte_ranges = Vec::new();
            let mut cursor = first_hit;
            let mut counted_to = 0usize;
            let mut line_num = 1u32;
            let bytes = text.as_bytes();
            while cursor + needle.len() <= bytes.len() && !state.is_full() {
                let Some(rel_pos) = finder.find(&bytes[cursor..]) else {
                    break;
                };
                let hit = cursor + rel_pos;
                let (line_start, line_end) = line_bounds_containing(bytes, hit);
                if line_start > counted_to {
                    let nl = memchr::memchr_iter(b'\n', &bytes[counted_to..line_start]).count();
                    line_num = line_num.saturating_add(u32::try_from(nl).unwrap_or(u32::MAX));
                    counted_to = line_start;
                }
                let raw_line = &text[line_start..line_end];
                let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                find_line_byte_ranges_cs(line, finder, needle.len(), whole_word, &mut byte_ranges);
                if !byte_ranges.is_empty()
                    && !push_byte_matched_line(
                        rel,
                        text,
                        line_start,
                        line_end,
                        file_is_ascii,
                        line_num,
                        &byte_ranges,
                        &mut file_matches,
                        state,
                    )
                {
                    break;
                }
                cursor = if line_end < bytes.len() {
                    line_end + 1
                } else {
                    bytes.len()
                };
            }
            return;
        }
        SearchMatcher::AsciiLiteralCi {
            needle_lower,
            anchor_idx,
            anchor_lo,
            anchor_hi,
        } => {
            if buf.is_ascii() {
                // Pure ASCII file: eq_ignore_ascii_case is mathematically identical to Unicode to_lowercase().
                let Some(first_hit) = find_next_ascii_ci_byte(
                    buf,
                    needle_lower,
                    *anchor_idx,
                    *anchor_lo,
                    *anchor_hi,
                    0,
                ) else {
                    return;
                };
                // Valid ASCII is guaranteed valid UTF-8.
                let text = std::str::from_utf8(buf).expect("ascii is valid utf-8");
                let bytes = text.as_bytes();
                let mut file_matches = 0usize;
                let mut byte_ranges = Vec::new();
                let mut cursor = first_hit;
                let mut counted_to = 0usize;
                let mut line_num = 1u32;
                while cursor + needle_lower.len() <= bytes.len() && !state.is_full() {
                    let Some(hit) = find_next_ascii_ci_byte(
                        bytes,
                        needle_lower,
                        *anchor_idx,
                        *anchor_lo,
                        *anchor_hi,
                        cursor,
                    ) else {
                        break;
                    };
                    let (line_start, line_end) = line_bounds_containing(bytes, hit);
                    if line_start > counted_to {
                        let nl = memchr::memchr_iter(b'\n', &bytes[counted_to..line_start]).count();
                        line_num = line_num.saturating_add(u32::try_from(nl).unwrap_or(u32::MAX));
                        counted_to = line_start;
                    }
                    let raw_line = &text[line_start..line_end];
                    let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                    find_line_byte_ranges_ascii_ci(
                        line,
                        needle_lower,
                        *anchor_idx,
                        *anchor_lo,
                        *anchor_hi,
                        whole_word,
                        &mut byte_ranges,
                    );
                    if !byte_ranges.is_empty()
                        && !push_byte_matched_line(
                            rel,
                            text,
                            line_start,
                            line_end,
                            true,
                            line_num,
                            &byte_ranges,
                            &mut file_matches,
                            state,
                        )
                    {
                        break;
                    }
                    cursor = if line_end < bytes.len() {
                        line_end + 1
                    } else {
                        bytes.len()
                    };
                }
                return;
            }
            // Non-ASCII file: fall through to exact Unicode char matcher to preserve
            // mappings like U+212A (Kelvin sign) -> 'k' and U+017F (long s) -> 's'.
        }
        SearchMatcher::UnicodeLiteralCi(_) => {}
        SearchMatcher::Regex(regex) => {
            if !regex.may_match_file(buf) {
                return;
            }
        }
    }

    let _ = case_sensitive;
    let Ok(text) = std::str::from_utf8(buf) else {
        return;
    };
    let mut file_matches = 0usize;
    for (index, raw_line) in text.split('\n').enumerate() {
        if state.is_full() {
            break;
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let raw_ranges = matcher.find_ranges_in_line(line, whole_word, regex_scratch);
        if raw_ranges.is_empty() {
            continue;
        }
        if file_matches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE {
            state.file_capped = true;
            break;
        }
        let (preview, match_ranges) = build_match_centered_preview(line, &raw_ranges);
        state.matches.push(FileSearchMatch {
            path: rel.to_owned(),
            line: u32::try_from(index + 1).unwrap_or(u32::MAX),
            preview,
            match_ranges,
        });
        file_matches += 1;
    }
}

fn read_dir_sorted(dir: &Path) -> Result<(Vec<(std::ffi::OsString, fs::FileType)>, bool, bool, bool)> {
    let mut entries = Vec::new();
    let mut has_ignore = false;
    let mut has_gitignore = false;
    let mut has_dot_git = false;
    for entry in fs::read_dir(dir).with_context(|| format!("failed to read {}", dir.display()))? {
        let Ok(entry) = entry else {
            continue;
        };
        let fname = entry.file_name();
        if fname == ".ignore" {
            has_ignore = true;
        } else if fname == ".gitignore" {
            has_gitignore = true;
        } else if fname == ".git" {
            has_dot_git = true;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        entries.push((fname, file_type));
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    Ok((entries, has_ignore, has_gitignore, has_dot_git))
}

fn search_walked_files_parallel(
    root: &Path,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    state: &mut ContentSearchState,
) -> Result<()> {
    let mut batch: Vec<(PathBuf, String)> = Vec::with_capacity(PARALLEL_WALK_BATCH_FILES);
    let mut rel_buf = String::new();
    let mut ignore_layers = Vec::new();
    collect_and_search_batches(
        root,
        &mut rel_buf,
        0,
        matcher,
        case_sensitive,
        whole_word,
        &mut batch,
        state,
        &mut ignore_layers,
    )?;
    if !batch.is_empty() && !state.is_full() {
        flush_search_batch(&batch, matcher, case_sensitive, whole_word, state);
        batch.clear();
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn collect_and_search_batches(
    dir: &Path,
    rel_buf: &mut String,
    depth: usize,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    batch: &mut Vec<(PathBuf, String)>,
    state: &mut ContentSearchState,
    ignore_layers: &mut Vec<IgnoreLayer>,
) -> Result<()> {
    if state.is_full() {
        return Ok(());
    }
    let layer_count = ignore_layers.len();
    let (entries, has_ignore, has_gitignore, has_dot_git) = read_dir_sorted(dir)?;
    push_directory_ignore_layers(
        dir,
        rel_buf,
        depth,
        has_ignore,
        has_gitignore,
        has_dot_git,
        ignore_layers,
    );
    let prefix_len = rel_buf.len();

    for (fname, file_type) in entries {
        if state.is_full() {
            break;
        }
        if fname == ".git" || file_type.is_symlink() {
            continue;
        }
        let is_dir = file_type.is_dir();
        if !is_dir && !file_type.is_file() {
            continue;
        }
        let name = fname.to_string_lossy();
        if prefix_len > 0 {
            rel_buf.push('/');
        }
        rel_buf.push_str(&name);
        if decide_ignored(rel_buf, is_dir, ignore_layers) {
            rel_buf.truncate(prefix_len);
            continue;
        }
        let path = dir.join(&fname);
        if is_dir {
            collect_and_search_batches(
                &path,
                rel_buf,
                depth + 1,
                matcher,
                case_sensitive,
                whole_word,
                batch,
                state,
                ignore_layers,
            )?;
        } else {
            batch.push((path, rel_buf.clone()));
            if batch.len() >= PARALLEL_WALK_BATCH_FILES {
                flush_search_batch(batch, matcher, case_sensitive, whole_word, state);
                batch.clear();
            }
        }
        rel_buf.truncate(prefix_len);
    }
    ignore_layers.truncate(layer_count);
    Ok(())
}

fn flush_search_batch(
    batch: &[(PathBuf, String)],
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    state: &mut ContentSearchState,
) {
    if batch.len() < PARALLEL_SEARCH_MIN_FILES {
        let mut buf = Vec::new();
        let mut regex_scratch = RegexScratch::default();
        for (path, rel) in batch {
            if state.is_full() {
                break;
            }
            search_single_file(
                path,
                rel,
                matcher,
                case_sensitive,
                whole_word,
                &mut buf,
                &mut regex_scratch,
                state,
            );
        }
        return;
    }
    let chunks: Vec<&[(PathBuf, String)]> = batch.chunks(PARALLEL_SEARCH_CHUNK_FILES).collect();
    let chunk_count = chunks.len();
    let workers = std::thread::available_parallelism()
        .map_or(2, std::num::NonZeroUsize::get)
        .clamp(2, PARALLEL_SEARCH_MAX_WORKERS)
        .min(chunk_count);
    let next_chunk = std::sync::atomic::AtomicUsize::new(0);
    let stop = std::sync::atomic::AtomicBool::new(false);
    let results: Mutex<Vec<Option<ChunkSearchResult>>> =
        Mutex::new((0..chunk_count).map(|_| None).collect());
    let max_results = state.max_results;
    let scan_limit = state.scan_limit;

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut buf = Vec::new();
                let mut regex_scratch = RegexScratch::default();
                loop {
                    if stop.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    let chunk_idx = next_chunk.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if chunk_idx >= chunk_count {
                        break;
                    }
                    let mut chunk_state = ContentSearchState {
                        matches: Vec::new(),
                        max_results,
                        scan_limit,
                        file_capped: false,
                    };
                    for (path, rel) in chunks[chunk_idx] {
                        if chunk_state.is_full()
                            || stop.load(std::sync::atomic::Ordering::Relaxed)
                        {
                            break;
                        }
                        search_single_file(
                            path,
                            rel,
                            matcher,
                            case_sensitive,
                            whole_word,
                            &mut buf,
                            &mut regex_scratch,
                            &mut chunk_state,
                        );
                    }
                    if let Ok(mut guard) = results.lock() {
                        guard[chunk_idx] = Some(ChunkSearchResult {
                            matches: chunk_state.matches,
                            file_capped: chunk_state.file_capped,
                        });
                        let mut total = 0usize;
                        let mut capped = false;
                        for slot in guard.iter() {
                            let Some(res) = slot.as_ref() else {
                                break;
                            };
                            total += res.matches.len();
                            capped |= res.file_capped;
                            if total >= scan_limit || (capped && total >= max_results) {
                                stop.store(true, std::sync::atomic::Ordering::Relaxed);
                                break;
                            }
                        }
                    }
                }
            });
        }
    });

    if let Ok(mut guard) = results.lock() {
        for slot in guard.iter_mut() {
            if state.is_full() {
                break;
            }
            let Some(res) = slot.take() else {
                continue;
            };
            let remaining = state.scan_limit.saturating_sub(state.matches.len());
            if res.matches.len() > remaining {
                state.matches.extend(res.matches.into_iter().take(remaining));
                break;
            }
            state.matches.extend(res.matches);
            state.file_capped |= res.file_capped;
        }
    }
}

/// Browse host directories starting from `path` (defaults to `$HOME` or `/`).
pub fn browse_directory(path: Option<&str>) -> Result<FsBrowseResult> {
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"));

    let raw_trimmed = path.map(str::trim).unwrap_or("");
    let target = if raw_trimmed.is_empty() {
        home.clone()
    } else if raw_trimmed == "~" {
        home.clone()
    } else if let Some(rest) = raw_trimmed.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(raw_trimmed)
    };

    let canonical = fs::canonicalize(&target)
        .with_context(|| format!("directory does not exist: {}", target.display()))?;
    if !canonical.is_dir() {
        bail!("not a directory: {}", canonical.display());
    }

    let show_hidden = raw_trimmed.starts_with('.')
        || canonical
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with('.'));

    let parent_path = canonical
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned());

    let mut entries = Vec::new();
    for entry in
        fs::read_dir(&canonical).with_context(|| format!("failed to read {}", canonical.display()))?
    {
        let Ok(entry) = entry else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let entry_path = entry.path();
        let is_git_repo = entry_path.join(".git").exists();
        entries.push(FsBrowseEntry {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            is_dir: true,
            is_git_repo,
        });
    }

    entries.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.name.cmp(&right.name))
    });

    Ok(FsBrowseResult {
        path: canonical.to_string_lossy().into_owned(),
        parent_path,
        entries,
    })
}

struct CachedEntry {
    path: String,
    name: String,
    path_lower: String,
    name_lower: String,
    is_dir: bool,
    is_image: bool,
}

#[cfg(any(not(target_os = "linux"), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct EntryMetaStamp {
    exists: bool,
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ino: u64,
}

#[cfg(any(not(target_os = "linux"), test))]
fn capture_entry_stamp(path: &Path) -> EntryMetaStamp {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            use std::os::unix::fs::MetadataExt;
            EntryMetaStamp {
                exists: true,
                len: meta.len(),
                modified: meta.modified().ok(),
                #[cfg(unix)]
                ino: meta.ino(),
            }
        }
        Err(_) => EntryMetaStamp {
            exists: false,
            len: 0,
            modified: None,
            #[cfg(unix)]
            ino: 0,
        },
    }
}

#[cfg(any(not(target_os = "linux"), test))]
struct EntryStatFingerprint {
    entries: Vec<(PathBuf, EntryMetaStamp)>,
    captured_at: std::time::SystemTime,
}

#[cfg(any(not(target_os = "linux"), test))]
impl EntryStatFingerprint {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            captured_at: std::time::SystemTime::now(),
        }
    }

    fn push(&mut self, path: PathBuf) -> bool {
        if self.entries.len() >= MAX_ENTRY_STAT_PATHS {
            return false;
        }
        let stamp = capture_entry_stamp(&path);
        self.entries.push((path, stamp));
        true
    }

    fn is_valid(&self) -> bool {
        let racy_threshold = self.captured_at.checked_sub(Duration::from_millis(15));
        for (path, expected) in &self.entries {
            let current = capture_entry_stamp(path);
            if current != *expected {
                return false;
            }
            if current.exists
                && let (Some(modified), Some(threshold)) = (current.modified, racy_threshold)
                && modified >= threshold
            {
                return false;
            }
        }
        true
    }
}

struct CachedEntryIndex {
    entries: Vec<CachedEntry>,
    /// Indices of regular non-ignored files in `entries` (sorted DFS order for content search).
    file_indices: Vec<usize>,
    scan_truncated: bool,
    built_at: Instant,
    #[cfg(target_os = "linux")]
    watcher: Option<EntryDirWatcher>,
    #[cfg(target_os = "linux")]
    watch_overflowed: bool,
    #[cfg(not(target_os = "linux"))]
    stat_fingerprint: Option<EntryStatFingerprint>,
}

struct EntryInFlight {
    generation: u64,
    state: Mutex<Option<Option<Arc<CachedEntryIndex>>>>,
    cv: std::sync::Condvar,
}

impl EntryInFlight {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            state: Mutex::new(None),
            cv: std::sync::Condvar::new(),
        }
    }

    fn complete(&self, value: Option<Arc<CachedEntryIndex>>) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = Some(value);
            self.cv.notify_all();
        }
    }

    fn wait(&self) -> Option<Arc<CachedEntryIndex>> {
        let mut guard = self.state.lock().ok()?;
        while guard.is_none() {
            guard = self.cv.wait(guard).ok()?;
        }
        guard.as_ref().and_then(Clone::clone)
    }
}

struct EntryFlightGuard {
    key: PathBuf,
    slot: Arc<EntryInFlight>,
    completed: bool,
}

impl EntryFlightGuard {
    fn finish(mut self, value: Option<Arc<CachedEntryIndex>>) {
        self.completed = true;
        if let Ok(mut cache) = entry_index_cache().lock()
            && cache
                .in_flight
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
        {
            cache.in_flight.remove(&self.key);
        }
        self.slot.complete(value);
    }
}

impl Drop for EntryFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            if let Ok(mut cache) = entry_index_cache().lock()
                && cache
                    .in_flight
                    .get(&self.key)
                    .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
            {
                cache.in_flight.remove(&self.key);
            }
            self.slot.complete(None);
        }
    }
}

#[cfg(target_os = "linux")]
struct EntryDirWatcher {
    fd: std::os::fd::OwnedFd,
    watch_count: usize,
    git_dirs: HashSet<i32>,
    git_info_dirs: HashSet<i32>,
}

#[cfg(target_os = "linux")]
impl EntryDirWatcher {
    fn new() -> Option<Self> {
        use rustix::fs::inotify::{self, CreateFlags};
        let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK).ok()?;
        Some(Self {
            fd,
            watch_count: 0,
            git_dirs: HashSet::new(),
            git_info_dirs: HashSet::new(),
        })
    }

    fn watch_dir(&mut self, dir: &Path) -> Result<(), bool> {
        use rustix::fs::inotify::{self, WatchFlags as Watch};
        if self.watch_count >= MAX_INOTIFY_WATCHES_PER_ROOT {
            return Err(true);
        }
        let mask = Watch::ONLYDIR
            | Watch::CREATE
            | Watch::DELETE
            | Watch::MOVE
            | Watch::DELETE_SELF
            | Watch::MOVE_SELF
            | Watch::CLOSE_WRITE;
        if inotify::add_watch(&self.fd, dir, mask).is_ok() {
            self.watch_count += 1;
            Ok(())
        } else {
            Err(false)
        }
    }

    fn watch_git_dir(&mut self, dir: &Path, is_info_dir: bool) -> Result<(), bool> {
        use rustix::fs::inotify::{self, WatchFlags as Watch};
        if self.watch_count >= MAX_INOTIFY_WATCHES_PER_ROOT {
            return Err(true);
        }
        let mask = Watch::ONLYDIR
            | Watch::CREATE
            | Watch::DELETE
            | Watch::MOVE
            | Watch::DELETE_SELF
            | Watch::MOVE_SELF
            | if is_info_dir {
                Watch::CLOSE_WRITE
            } else {
                Watch::empty()
            };
        match inotify::add_watch(&self.fd, dir, mask) {
            Ok(wd) => {
                self.watch_count += 1;
                if is_info_dir {
                    self.git_info_dirs.insert(wd);
                } else {
                    self.git_dirs.insert(wd);
                }
                Ok(())
            }
            Err(_) => Err(false),
        }
    }

    /// Non-blockingly drains queued kernel events. Returns `true` if any structural change,
    /// ignore-file edit, self-move/delete, or queue overflow occurred.
    fn take_dirty(&self) -> bool {
        use rustix::fs::inotify::{self, ReadFlags as Event};
        let mut buffer = [std::mem::MaybeUninit::uninit(); 8192];
        loop {
            let mut reader = inotify::Reader::new(&self.fd, &mut buffer);
            loop {
                match reader.next() {
                    Ok(event) => {
                        let mask = event.events();
                        if mask.intersects(
                            Event::IGNORED
                                | Event::MOVE_SELF
                                | Event::DELETE_SELF
                                | Event::QUEUE_OVERFLOW,
                        ) {
                            return true;
                        }
                        let name = event.file_name().map(|n| n.to_bytes()).unwrap_or_default();
                        let wd = event.wd();
                        if self.git_info_dirs.contains(&wd) {
                            if name == b"exclude" {
                                return true;
                            }
                        } else if self.git_dirs.contains(&wd) {
                            if name == b"info" {
                                return true;
                            }
                        } else if mask.intersects(
                            Event::CREATE | Event::DELETE | Event::MOVED_FROM | Event::MOVED_TO,
                        ) || (mask.contains(Event::CLOSE_WRITE)
                            && matches!(name, b".gitignore" | b".ignore"))
                        {
                            return true;
                        }
                        if reader.is_buffer_empty() {
                            break;
                        }
                    }
                    Err(rustix::io::Errno::AGAIN) => return false,
                    Err(_) => return true,
                }
            }
        }
    }
}

struct EntryIndexCache {
    entries: HashMap<PathBuf, Arc<CachedEntryIndex>>,
    last_used: HashMap<PathBuf, Instant>,
    in_flight: HashMap<PathBuf, Arc<EntryInFlight>>,
    overflow_until: HashMap<PathBuf, Instant>,
    generation: u64,
}

impl EntryIndexCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            last_used: HashMap::new(),
            in_flight: HashMap::new(),
            overflow_until: HashMap::new(),
            generation: 0,
        }
    }
}

fn entry_index_cache() -> &'static Mutex<EntryIndexCache> {
    static CACHE: OnceLock<Mutex<EntryIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(EntryIndexCache::new()))
}

fn invalidate_entry_index(canonical_root: &Path) {
    if let Ok(mut cache) = entry_index_cache().lock() {
        cache.entries.remove(canonical_root);
        cache.last_used.remove(canonical_root);
        cache.in_flight.remove(canonical_root);
        cache.generation = cache.generation.wrapping_add(1);
    }
}

fn get_or_build_entry_index(root: &Path) -> Result<Arc<CachedEntryIndex>> {
    loop {
        let (gen_before, skip_watch, guard) = {
            let mut cache = entry_index_cache()
                .lock()
                .map_err(|_| anyhow::anyhow!("entry index cache lock poisoned"))?;
            if let Some(existing) = cache.entries.get(root) {
                #[cfg(target_os = "linux")]
                let expired = existing.built_at.elapsed() >= ENTRY_INDEX_MAX_AGE;
                #[cfg(not(target_os = "linux"))]
                let expired = existing.built_at.elapsed() >= ENTRY_STAT_MAX_AGE;
                #[cfg(target_os = "linux")]
                let dirty = existing.watcher.as_ref().is_none_or(EntryDirWatcher::take_dirty);
                #[cfg(not(target_os = "linux"))]
                let dirty = existing
                    .stat_fingerprint
                    .as_ref()
                    .is_none_or(|fp| !fp.is_valid());
                if !expired && !dirty {
                    let cloned = Arc::clone(existing);
                    cache.last_used.insert(root.to_path_buf(), Instant::now());
                    return Ok(cloned);
                }
                // Drop stale/dirty entry immediately so concurrent readers also rebuild.
                cache.entries.remove(root);
                cache.last_used.remove(root);
            }
            if let Some(slot) = cache.in_flight.get(root).cloned() {
                drop(cache);
                if let Some(result) = slot.wait() {
                    let still_fresh = entry_index_cache()
                        .lock()
                        .is_ok_and(|c| c.generation == slot.generation);
                    if still_fresh {
                        return Ok(result);
                    }
                }
                continue;
            }
            let now = Instant::now();
            let skip_watch = cache
                .overflow_until
                .get(root)
                .is_some_and(|&until| now < until);
            if !skip_watch {
                cache.overflow_until.remove(root);
            }
            let gen_before = cache.generation;
            let slot = Arc::new(EntryInFlight::new(gen_before));
            cache.in_flight.insert(root.to_path_buf(), Arc::clone(&slot));
            let guard = EntryFlightGuard {
                key: root.to_path_buf(),
                slot,
                completed: false,
            };
            (gen_before, skip_watch, guard)
        };

        let built = match build_entry_index(root, skip_watch) {
            Ok(index) => Arc::new(index),
            Err(err) => {
                guard.finish(None);
                return Err(err);
            }
        };

        #[cfg(target_os = "linux")]
        if built.watch_overflowed
            && let Ok(mut cache) = entry_index_cache().lock()
        {
            cache
                .overflow_until
                .insert(root.to_path_buf(), Instant::now() + ENTRY_WATCH_OVERFLOW_COOLDOWN);
        }

        #[cfg(target_os = "linux")]
        let cacheable = built.watcher.is_some();
        #[cfg(not(target_os = "linux"))]
        let cacheable = built.stat_fingerprint.is_some();

        if cacheable
            && let Ok(mut cache) = entry_index_cache().lock()
            && cache.generation == gen_before
        {
            if !cache.entries.contains_key(root) && cache.entries.len() >= MAX_CACHED_ENTRY_ROOTS {
                if let Some(lru_key) = cache
                    .last_used
                    .iter()
                    .min_by_key(|(_, ts)| **ts)
                    .map(|(k, _)| k.clone())
                {
                    cache.entries.remove(&lru_key);
                    cache.last_used.remove(&lru_key);
                }
            }
            let now = Instant::now();
            cache.entries.insert(root.to_path_buf(), Arc::clone(&built));
            cache.last_used.insert(root.to_path_buf(), now);
        }

        guard.finish(Some(Arc::clone(&built)));
        return Ok(built);
    }
}

fn build_entry_index(root: &Path, skip_watch: bool) -> Result<CachedEntryIndex> {
    let mut entries = Vec::new();
    let mut file_indices = Vec::new();
    let mut scan_truncated = false;
    let mut rel_buf = String::new();
    let mut ignore_layers = Vec::new();
    #[cfg(target_os = "linux")]
    let mut watcher = if skip_watch {
        None
    } else {
        EntryDirWatcher::new()
    };
    #[cfg(target_os = "linux")]
    let mut watch_overflowed = false;
    #[cfg(not(target_os = "linux"))]
    let _ = skip_watch;
    #[cfg(not(target_os = "linux"))]
    let mut stat_fingerprint = Some(EntryStatFingerprint::new());

    walk_build_entry_index(
        root,
        &mut rel_buf,
        0,
        &mut scan_truncated,
        &mut entries,
        &mut file_indices,
        &mut ignore_layers,
        #[cfg(target_os = "linux")]
        &mut watcher,
        #[cfg(target_os = "linux")]
        &mut watch_overflowed,
        #[cfg(not(target_os = "linux"))]
        &mut stat_fingerprint,
    )?;

    Ok(CachedEntryIndex {
        entries,
        file_indices,
        scan_truncated,
        built_at: Instant::now(),
        #[cfg(target_os = "linux")]
        watcher,
        #[cfg(target_os = "linux")]
        watch_overflowed,
        #[cfg(not(target_os = "linux"))]
        stat_fingerprint,
    })
}

#[allow(clippy::too_many_arguments)]
fn walk_build_entry_index(
    dir: &Path,
    rel_buf: &mut String,
    depth: usize,
    scan_truncated: &mut bool,
    entries: &mut Vec<CachedEntry>,
    file_indices: &mut Vec<usize>,
    ignore_layers: &mut Vec<IgnoreLayer>,
    #[cfg(target_os = "linux")] watcher: &mut Option<EntryDirWatcher>,
    #[cfg(target_os = "linux")] watch_overflowed: &mut bool,
    #[cfg(not(target_os = "linux"))] stat_fingerprint: &mut Option<EntryStatFingerprint>,
) -> Result<()> {
    if entries.len() >= MAX_ENTRY_SCAN {
        *scan_truncated = true;
        return Ok(());
    }
    // Always register the inotify watch (or capture dir stat) BEFORE reading the directory so
    // any concurrent mutation during the scan is detected on the next lookup.
    #[cfg(target_os = "linux")]
    if let Some(w) = watcher.as_mut()
        && let Err(overflow) = w.watch_dir(dir)
    {
        if overflow {
            *watch_overflowed = true;
        }
        *watcher = None;
    }
    #[cfg(not(target_os = "linux"))]
    if let Some(fp) = stat_fingerprint.as_mut()
        && !fp.push(dir.to_path_buf())
    {
        *stat_fingerprint = None;
    }
    let layer_count = ignore_layers.len();
    let (dir_entries, has_ignore, has_gitignore, has_dot_git) = read_dir_sorted(dir)?;
    #[cfg(not(target_os = "linux"))]
    if let Some(fp) = stat_fingerprint.as_mut() {
        if has_ignore && !fp.push(dir.join(".ignore")) {
            *stat_fingerprint = None;
        } else if has_gitignore && !fp.push(dir.join(".gitignore")) {
            *stat_fingerprint = None;
        }
    }
    let git_watch_dirs = push_directory_ignore_layers(
        dir,
        rel_buf,
        depth,
        has_ignore,
        has_gitignore,
        has_dot_git,
        ignore_layers,
    );
    #[cfg(target_os = "linux")]
    if let Some((dot_git, info_dir)) = git_watch_dirs
        && let Some(w) = watcher.as_mut()
    {
        if let Err(overflow) = w.watch_git_dir(&dot_git, false) {
            if overflow {
                *watch_overflowed = true;
            }
            *watcher = None;
        } else if let Some(info) = info_dir
            && info.is_dir()
            && let Err(overflow) = w.watch_git_dir(&info, true)
        {
            if overflow {
                *watch_overflowed = true;
            }
            *watcher = None;
        }
    }
    #[cfg(not(target_os = "linux"))]
    if let Some((dot_git, info_dir)) = git_watch_dirs
        && let Some(fp) = stat_fingerprint.as_mut()
    {
        if !fp.push(dot_git) {
            *stat_fingerprint = None;
        } else if let Some(info) = info_dir
            && info.is_dir()
            && (!fp.push(info.clone()) || !fp.push(info.join("exclude")))
        {
            *stat_fingerprint = None;
        }
    }

    let prefix_len = rel_buf.len();
    for (fname, file_type) in dir_entries {
        if entries.len() >= MAX_ENTRY_SCAN {
            *scan_truncated = true;
            break;
        }
        if fname == ".git" || file_type.is_symlink() {
            continue;
        }
        let is_dir = file_type.is_dir();
        if !is_dir && !file_type.is_file() {
            continue;
        }
        let name = fname.to_string_lossy().into_owned();
        if prefix_len > 0 {
            rel_buf.push('/');
        }
        rel_buf.push_str(&name);
        if decide_ignored(rel_buf, is_dir, ignore_layers) {
            rel_buf.truncate(prefix_len);
            continue;
        }
        let path = rel_buf.clone();
        let path_lower = if path.is_ascii() {
            path.to_ascii_lowercase()
        } else {
            path.to_lowercase()
        };
        let name_lower = if name.is_ascii() {
            name.to_ascii_lowercase()
        } else {
            name.to_lowercase()
        };
        let is_image = !is_dir && is_image_name(&name);
        let idx = entries.len();
        entries.push(CachedEntry {
            path,
            name,
            path_lower,
            name_lower,
            is_dir,
            is_image,
        });
        if !is_dir {
            file_indices.push(idx);
        }
        if is_dir {
            let child_dir = dir.join(&fname);
            walk_build_entry_index(
                &child_dir,
                rel_buf,
                depth + 1,
                scan_truncated,
                entries,
                file_indices,
                ignore_layers,
                #[cfg(target_os = "linux")]
                watcher,
                #[cfg(target_os = "linux")]
                watch_overflowed,
                #[cfg(not(target_os = "linux"))]
                stat_fingerprint,
            )?;
        }
        rel_buf.truncate(prefix_len);
    }
    ignore_layers.truncate(layer_count);
    Ok(())
}

fn entry_match_score(rel_lower: &str, name_lower: &str, needle_lower: &str) -> Option<u8> {
    if name_lower.contains(needle_lower) {
        Some(0)
    } else if rel_lower.contains(needle_lower) {
        Some(1)
    } else if needle_lower.is_ascii() && rel_lower.is_ascii() {
        let mut hay = rel_lower.as_bytes();
        for &b in needle_lower.as_bytes() {
            let pos = memchr::memchr(b, hay)?;
            hay = &hay[pos + 1..];
        }
        Some(2)
    } else {
        let mut chars = needle_lower.chars().peekable();
        for ch in rel_lower.chars() {
            if chars.peek() == Some(&ch) {
                chars.next();
                if chars.peek().is_none() {
                    return Some(2);
                }
            }
        }
        None
    }
}

/// Recursively search workspace file and directory entries by relative path.
pub fn search_file_entries(
    root_path: impl AsRef<Path>,
    query: &str,
    limit: usize,
    filter: FileEntryFilter,
) -> Result<FileEntrySearchResult> {
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }

    let cap = if limit == 0 {
        DEFAULT_ENTRY_SEARCH_LIMIT
    } else {
        limit.min(500)
    };
    let needle_trimmed = query.trim();
    let needle = if needle_trimmed.is_ascii() {
        needle_trimmed.to_ascii_lowercase()
    } else {
        needle_trimmed.to_lowercase()
    };
    let index = get_or_build_entry_index(&root)?;

    let mut truncated = false;
    let matches = if needle.is_empty() {
        let mut out = Vec::with_capacity(cap.min(index.entries.len()));
        for entry in &index.entries {
            if !include_cached_entry(filter, entry) {
                continue;
            }
            if out.len() >= cap {
                truncated = true;
                break;
            }
            out.push(FileEntryMatch {
                path: entry.path.clone(),
                name: entry.name.clone(),
                is_dir: entry.is_dir,
            });
        }
        if !truncated && index.scan_truncated {
            truncated = true;
        }
        out
    } else {
        let mut scored: Vec<(u8, usize, usize)> = Vec::new();
        for (idx, entry) in index.entries.iter().enumerate() {
            if !include_cached_entry(filter, entry) {
                continue;
            }
            if let Some(score) = entry_match_score(&entry.path_lower, &entry.name_lower, &needle) {
                scored.push((score, entry.path.len(), idx));
            }
        }
        scored.sort_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then_with(|| left.1.cmp(&right.1))
                .then_with(|| index.entries[left.2].path.cmp(&index.entries[right.2].path))
        });
        if scored.len() > cap {
            truncated = true;
            scored.truncate(cap);
        }
        scored
            .into_iter()
            .map(|(_, _, idx)| {
                let entry = &index.entries[idx];
                FileEntryMatch {
                    path: entry.path.clone(),
                    name: entry.name.clone(),
                    is_dir: entry.is_dir,
                }
            })
            .collect()
    };

    Ok(FileEntrySearchResult {
        query: query.to_owned(),
        matches,
        truncated,
    })
}

fn is_image_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| {
        ext.eq_ignore_ascii_case("apng")
            || ext.eq_ignore_ascii_case("avif")
            || ext.eq_ignore_ascii_case("bmp")
            || ext.eq_ignore_ascii_case("gif")
            || ext.eq_ignore_ascii_case("ico")
            || ext.eq_ignore_ascii_case("heic")
            || ext.eq_ignore_ascii_case("heif")
            || ext.eq_ignore_ascii_case("jfif")
            || ext.eq_ignore_ascii_case("jpeg")
            || ext.eq_ignore_ascii_case("jpg")
            || ext.eq_ignore_ascii_case("png")
            || ext.eq_ignore_ascii_case("svg")
            || ext.eq_ignore_ascii_case("tif")
            || ext.eq_ignore_ascii_case("tiff")
            || ext.eq_ignore_ascii_case("webp")
            || ext.eq_ignore_ascii_case("icns")
    })
}

fn include_cached_entry(filter: FileEntryFilter, entry: &CachedEntry) -> bool {
    if filter.image_only {
        return entry.is_image;
    }
    match filter.kind {
        None => true,
        Some(FileEntryKind::File) => !entry.is_dir,
        Some(FileEntryKind::Directory) => entry.is_dir,
    }
}

fn script_slug(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '_' || lower == ':' {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "script".to_owned()
    } else {
        out
    }
}

fn push_unique_script(
    scripts: &mut Vec<ProjectScript>,
    seen_ids: &mut HashSet<String>,
    seen_names: &mut HashSet<String>,
    name: &str,
    command: &str,
    source: &str,
    options: ProjectScriptOptions,
) {
    let name = name.trim();
    let command = command.trim();
    if name.is_empty() || command.is_empty() {
        return;
    }
    let name_key = name.to_lowercase();
    if !seen_names.insert(name_key) {
        return;
    }
    let base_id = format!("{source}:{}", script_slug(name));
    let mut id = base_id.clone();
    let mut counter = 2usize;
    while !seen_ids.insert(id.clone()) {
        id = format!("{base_id}-{counter}");
        counter += 1;
    }
    scripts.push(ProjectScript {
        options,
        id,
        name: name.to_owned(),
        command: command.to_owned(),
        source: source.to_owned(),
    });
}

fn script_manifest(root: &Path, name: &str) -> Result<Option<Value>> {
    let path = resolve_safe_path(root, name)?;
    if !path.try_exists()? {
        return Ok(None);
    }
    if !path.is_file() {
        bail!("not a file");
    }
    let mut raw = Vec::new();
    fs::File::open(path)?.take(PROJECT_READ_FILE_MAX_BYTES + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > PROJECT_READ_FILE_MAX_BYTES {
        bail!("manifest too large");
    }
    Ok(Some(serde_json::from_slice(raw.strip_prefix(UTF8_BOM).unwrap_or(&raw))?))
}

fn script_options(item: &Value) -> Option<ProjectScriptOptions> {
    let mut options: ProjectScriptOptions = serde_json::from_value(item.clone()).ok()?;
    if let Some(url) = &mut options.preview_url {
        *url = url.trim().to_owned();
        if url.is_empty() {
            return None;
        }
    }
    Some(options)
}

/// Read declarations only. Lifecycle flags never start a process during discovery.
pub fn discover_project_scripts(root_path: impl AsRef<Path>) -> Result<ProjectScriptsSnapshot> {
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }

    let mut scripts = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut warnings = Vec::new();
    for (name, source) in [
        (".cgear.json", "cgear"),
        (".t3.json", "t3"),
        ("t3.json", "t3"),
        ("package.json", "package.json"),
    ] {
        let manifest = match script_manifest(&root, name) {
            Ok(None) => continue,
            Ok(Some(value)) if value.is_object() => value,
            _ => {
                warnings.push(format!("{name}: cannot read a valid JSON object within 1 MiB."));
                continue;
            }
        };
        let Some(entries) = manifest.get("scripts") else { continue };
        if source == "package.json" {
            let Some(map) = entries.as_object() else {
                warnings.push(format!("{name}: scripts must be an object."));
                continue;
            };
            let runner = if root.join("bun.lock").exists() || root.join("bun.lockb").exists() {
                "bun"
            } else {
                "npm"
            };
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            for key in keys {
                if !map[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
                    continue;
                }
                if key.is_empty() || key.starts_with('-') || key.chars().any(char::is_control) {
                    warnings.push(format!("{name}: unsupported script name."));
                    continue;
                }
                let arg = if key.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b)) {
                    key.clone()
                } else {
                    format!("'{}'", key.replace('\'', "'\\''"))
                };
                let command = format!("{runner} run {arg}");
                push_unique_script(&mut scripts, &mut seen_ids, &mut seen_names,
                    key, &command, source, ProjectScriptOptions::default());
            }
            continue;
        }
        let Some(items) = entries.as_array() else {
            warnings.push(format!("{name}: scripts must be an array."));
            continue;
        };
        for (index, item) in items.iter().enumerate() {
            let text = |key: &str| item.get(key).and_then(Value::as_str)
                .map(str::trim).filter(|s| !s.is_empty() && !s.contains('\0'));
            let (Some(title), Some(command), Some(options)) =
                (text("name"), text("command"), script_options(item))
            else {
                warnings.push(format!("{name}: invalid script at index {index}."));
                continue;
            };
            push_unique_script(&mut scripts, &mut seen_ids, &mut seen_names,
                title, command, source, options);
        }
    }
    Ok(ProjectScriptsSnapshot { setup: None, revision: String::new(), scripts, warnings })
}

#[cfg(test)]
mod perf_tests {
    use super::*;

    #[test]
    fn ignore_glob_fast_paths_u128_and_large_pattern_fallback() {
        let rules = IgnoreRules::parse(
            "exact.txt\n*.log\nbuild/*.o\ndir/**/foo?.rs\n[a-z][0-9].dat\n",
        );
        assert_eq!(rules.decide("exact.txt", false), Some(true));
        assert_eq!(rules.decide("sub/exact.txt", false), Some(true));
        assert_eq!(rules.decide("app.log", false), Some(true));
        assert_eq!(rules.decide("app.logs", false), None);
        assert_eq!(rules.decide("build/main.o", false), Some(true));
        assert_eq!(rules.decide("build/sub/main.o", false), None);
        assert_eq!(rules.decide("dir/foo1.rs", false), Some(true));
        assert_eq!(rules.decide("dir/a/b/fooX.rs", false), Some(true));
        assert_eq!(rules.decide("dir/a/b/foo/.rs", false), None);
        assert_eq!(rules.decide("a5.dat", false), Some(true));
        assert_eq!(rules.decide("A5.dat", false), None);

        // Pattern with >63 tokens exercises the heap-backed fallback path cleanly.
        let long_pat = format!("{}?end", "a".repeat(70));
        let long_rules = IgnoreRules::parse(&long_pat);
        assert_eq!(long_rules.decide(&format!("{}xend", "a".repeat(70)), false), Some(true));
        assert_eq!(long_rules.decide(&format!("{}xend2", "a".repeat(70)), false), None);
    }

    #[test]
    fn regex_prefilter_anchor_and_unicode_ci_match_accurately() {
        let mut scratch = RegexScratch::default();

        let re = Regex::compile(r"fn\s+alpha_beta", true).unwrap();
        assert!(re.required_prefilter.is_some());
        assert!(!re.may_match_file(b"no match here"));
        assert!(re.may_match_file(b"pub fn alpha_beta() {}"));
        assert_eq!(re.find_ranges("pub fn   alpha_beta() {}", false, &mut scratch), vec![(4, 19)]);
        assert!(re.find_ranges("pub fn ALPHA_BETA() {}", false, &mut scratch).is_empty());

        let anchored = Regex::compile(r"^prefix_[0-9]+", true).unwrap();
        assert!(anchored.anchored_start);
        assert_eq!(anchored.find_ranges("prefix_42 ok", false, &mut scratch), vec![(0, 9)]);
        assert!(anchored.find_ranges("x prefix_42", false, &mut scratch).is_empty());

        // Case-insensitive ASCII prefilter must not break Unicode case-folding (Kelvin sign U+212A).
        let ci = Regex::compile(r"kelvin", false).unwrap();
        assert!(ci.may_match_file("\u{212a}elvin".as_bytes()));
        assert_eq!(ci.find_ranges("\u{212a}elvin", false, &mut scratch), vec![(0, 6)]);
    }

    #[test]
    fn entry_stat_fingerprint_detects_file_and_dir_changes() {
        let dir = std::env::temp_dir().join(format!("cgear-entry-stat-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        fs::write(&file, "v1\n").unwrap();
        std::thread::sleep(Duration::from_millis(25));

        let mut fp = EntryStatFingerprint::new();
        assert!(fp.push(dir.clone()));
        assert!(fp.push(file.clone()));
        assert!(fp.is_valid());

        std::thread::sleep(Duration::from_millis(10));
        fs::write(&file, "v2\n").unwrap();
        assert!(!fp.is_valid());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn entry_index_single_flight_coalesces_concurrent_builds() {
        let dir = std::env::temp_dir().join(format!("cgear-entry-sf-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        let canon = fs::canonicalize(&dir).unwrap();
        invalidate_entry_index(&canon);

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let canon = canon.clone();
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    get_or_build_entry_index(&canon).unwrap()
                })
            })
            .collect();
        let indices: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert!(indices.windows(2).all(|w| Arc::ptr_eq(&w[0], &w[1])));
        let _ = fs::remove_dir_all(&dir);
    }
}
