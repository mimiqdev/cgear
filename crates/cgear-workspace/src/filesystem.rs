//! Workspace-scoped filesystem access with a strict path jail.

use std::borrow::Cow;
use std::collections::HashSet;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read};
use std::sync::Mutex;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, bail};
use cgear_contracts::{
    FileContent, FileContentSearchResult, FileEntry, FileEntryFilter, FileEntryKind, FileEntryMatch, FileEntrySearchResult,
    FileSearchMatch, FileSearchMatchRange, FileWriteRequest, FileWriteResult, FsBrowseEntry,
    FsBrowseResult, IgnoredFileEntry, IgnoredFilesResult, ProjectScript, ProjectScriptOptions, ProjectScriptsSnapshot,
};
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
    let literal = || SearchMatcher::Literal(if case_sensitive {
        query.to_owned()
    } else {
        query.to_lowercase()
    });
    let (matcher, regex_fallback_error) = if use_regex {
        match Regex::compile(query, case_sensitive) {
            Ok(regex) => (SearchMatcher::Regex(regex), None),
            Err(err) => (literal(), Some(err.to_string())),
        }
    } else {
        (literal(), None)
    };
    let mut state = ContentSearchState {
        matches: Vec::new(),
        max_results,
        scan_limit: max_results.saturating_add(1),
        file_capped: false,
    };
    let mut rel_prefix = PathBuf::new();
    let mut ignore_layers = Vec::new();
    walk_search(
        &root,
        &mut rel_prefix,
        0,
        &matcher,
        case_sensitive,
        whole_word,
        &mut state,
        &mut ignore_layers,
    )?;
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
    Literal(String),
    Regex(Regex),
}

impl SearchMatcher {
    fn find_ranges(
        &self,
        line: &str,
        case_sensitive: bool,
        whole_word: bool,
    ) -> Vec<(usize, usize)> {
        match self {
            Self::Literal(needle) => literal_find_ranges(line, needle, case_sensitive, whole_word),
            Self::Regex(regex) => regex.find_ranges(line, whole_word),
        }
    }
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

/// Zero-dependency Thompson NFA regex matcher (linear time per starting position, no backtracking).
struct Regex {
    states: Vec<NfaState>,
    start: usize,
    case_sensitive: bool,
}

impl Regex {
    fn compile(pattern: &str, case_sensitive: bool) -> Result<Self> {
        let ast = RegexParser::new(pattern).parse()?;
        let mut states = Vec::new();
        let match_state = states.len();
        states.push(NfaState::Match);
        let start = compile_node(&mut states, &ast, match_state)?;
        Ok(Self {
            states,
            start,
            case_sensitive,
        })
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

    fn find_ranges(&self, line: &str, whole_word: bool) -> Vec<(usize, usize)> {
        let chars: Vec<char> = line.chars().collect();
        let mut visited = vec![0u32; self.states.len()];
        let mut stamp = 0u32;
        let mut current = Vec::new();
        let mut next = Vec::new();
        let mut seeds = Vec::new();
        let mut stack = Vec::new();
        let mut ranges = Vec::new();

        let mut start_pos = 0usize;
        while start_pos <= chars.len() && ranges.len() < MAX_SEARCH_PREVIEW_CHARS {
            if whole_word && start_pos > 0 && is_word_char(chars[start_pos - 1]) {
                start_pos += 1;
                continue;
            }
            seeds.clear();
            seeds.push(self.start);
            stamp = stamp.wrapping_add(1);
            if stamp == 0 {
                visited.fill(0);
                stamp = 1;
            }
            self.epsilon_closure(
                &seeds,
                &chars,
                start_pos,
                &mut current,
                &mut visited,
                stamp,
                &mut stack,
            );

            let mut best_end: Option<usize> = None;
            for pos in start_pos..=chars.len() {
                let end_word_ok = !whole_word || pos == chars.len() || !is_word_char(chars[pos]);
                if end_word_ok && current.iter().any(|&s| matches!(self.states[s], NfaState::Match))
                {
                    best_end = Some(pos);
                }
                if pos == chars.len() {
                    break;
                }
                let ch = chars[pos];
                seeds.clear();
                for &state_id in &current {
                    if let NfaState::Char(ref matcher, next_state) = self.states[state_id]
                        && matcher.matches(ch, self.case_sensitive)
                    {
                        seeds.push(next_state);
                    }
                }
                if seeds.is_empty() {
                    break;
                }
                stamp = stamp.wrapping_add(1);
                if stamp == 0 {
                    visited.fill(0);
                    stamp = 1;
                }
                self.epsilon_closure(
                    &seeds,
                    &chars,
                    pos + 1,
                    &mut next,
                    &mut visited,
                    stamp,
                    &mut stack,
                );
                std::mem::swap(&mut current, &mut next);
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
struct IgnoreRules {
    patterns: Vec<IgnorePattern>,
}

impl IgnoreRules {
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
enum IgnoreLayerKind {
    IgnoreFile,
    GitIgnore,
    GitInfoExclude,
}

#[derive(Debug, Clone)]
struct IgnoreLayer {
    directory: String,
    priority: usize,
    kind: IgnoreLayerKind,
    rules: IgnoreRules,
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

/// Gitignore glob matcher over bytes: `*` and `?` never cross `/`, `**/` folds folders, and
/// character classes use Git's ASCII byte classes. Linear in pattern states × path length.
fn ignore_glob_matches(tokens: &[IgnoreToken], path: &[u8]) -> bool {
    let token_count = tokens.len();
    let folder_offset = token_count + 1;
    let total_states = folder_offset * 2;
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

fn read_ignore_rules(path: &Path) -> Option<IgnoreRules> {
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
    layers: &mut Vec<IgnoreLayer>,
) {
    if let Some(rules) = read_ignore_rules(&dir.join(".ignore")) {
        layers.push(IgnoreLayer {
            directory: directory.to_owned(),
            priority: 0,
            kind: IgnoreLayerKind::IgnoreFile,
            rules,
        });
    }
    let base_priority = depth * 2;
    if let Some(rules) = read_ignore_rules(&dir.join(".gitignore")) {
        layers.push(IgnoreLayer {
            directory: directory.to_owned(),
            priority: base_priority + 2,
            kind: IgnoreLayerKind::GitIgnore,
            rules,
        });
    }
    // Both walkers start at a canonical workspace root and skip symlink directories.
    // A gitdir pointer or an intermediate link must not import external rules.
    if let Some(exclude_path) = git_info_exclude_path(dir)
        && let Some(root) = dir.ancestors().nth(depth)
        && let Ok(resolved) = fs::canonicalize(&exclude_path)
        && resolved.starts_with(root)
        && let Some(rules) = read_ignore_rules(&exclude_path)
    {
        layers.push(IgnoreLayer {
            directory: directory.to_owned(),
            priority: base_priority + 1,
            kind: IgnoreLayerKind::GitInfoExclude,
            rules,
        });
    }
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

fn decide_ignored(relative_path: &str, is_dir: bool, layers: &[IgnoreLayer]) -> bool {
    // Like ripgrep and fff, the nearest `.ignore` that matches decides before any `.gitignore`.
    for layer in layers.iter().rev() {
        if layer.kind != IgnoreLayerKind::IgnoreFile {
            continue;
        }
        let Some(relative) = relative_to_ignore_directory(relative_path, &layer.directory) else {
            continue;
        };
        if let Some(ignored) = layer.rules.decide(relative, is_dir) {
            return ignored;
        }
    }
    let mut git_layers: Vec<&IgnoreLayer> = layers
        .iter()
        .filter(|layer| layer.kind != IgnoreLayerKind::IgnoreFile)
        .collect();
    git_layers.sort_by(|left, right| right.priority.cmp(&left.priority));
    for layer in git_layers {
        let Some(relative) = relative_to_ignore_directory(relative_path, &layer.directory) else {
            continue;
        };
        if let Some(ignored) = layer.rules.decide(relative, is_dir) {
            return ignored;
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

fn walk_search(
    dir: &Path,
    rel_prefix: &mut PathBuf,
    depth: usize,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
    state: &mut ContentSearchState,
    ignore_layers: &mut Vec<IgnoreLayer>,
) -> Result<()> {
    if state.is_full() {
        return Ok(());
    }
    let layer_count = ignore_layers.len();
    let directory = path_to_slash_string(rel_prefix);
    push_directory_ignore_layers(dir, &directory, depth, ignore_layers);
    let mut entries: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("failed to read {}", dir.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        if state.is_full() {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }
        rel_prefix.push(&name);
        let rel = path_to_slash_string(rel_prefix);
        if decide_ignored(&rel, is_dir, ignore_layers) {
            rel_prefix.pop();
            continue;
        }
        if is_dir {
            walk_search(
                &path,
                rel_prefix,
                depth + 1,
                matcher,
                case_sensitive,
                whole_word,
                state,
                ignore_layers,
            )?;
            rel_prefix.pop();
            continue;
        }
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            rel_prefix.pop();
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            rel_prefix.pop();
            continue;
        };
        if bytes[..bytes.len().min(MAX_BINARY_PROBE_BYTES)].contains(&0) {
            rel_prefix.pop();
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else {
            rel_prefix.pop();
            continue;
        };
        let mut file_matches = 0usize;
        for (index, raw_line) in text.split('\n').enumerate() {
            if state.is_full() {
                break;
            }
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let raw_ranges = matcher.find_ranges(line, case_sensitive, whole_word);
            if raw_ranges.is_empty() {
                continue;
            }
            if file_matches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE {
                state.file_capped = true;
                break;
            }
            let (preview, match_ranges) = build_match_centered_preview(line, &raw_ranges);
            state.matches.push(FileSearchMatch {
                path: rel.clone(),
                line: u32::try_from(index + 1).unwrap_or(u32::MAX),
                preview,
                match_ranges,
            });
            file_matches += 1;
        }
        rel_prefix.pop();
    }
    ignore_layers.truncate(layer_count);
    Ok(())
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

fn entry_match_score(rel_lower: &str, name_lower: &str, needle_lower: &str) -> Option<u8> {
    if name_lower.contains(needle_lower) {
        Some(0)
    } else if rel_lower.contains(needle_lower) {
        Some(1)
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
    let needle = query.trim().to_lowercase();
    let mut visited = 0usize;
    let mut truncated = false;
    let mut scored: Vec<(u8, usize, FileEntryMatch)> = Vec::new();
    let mut rel_prefix = PathBuf::new();
    let mut ignore_layers = Vec::new();

    walk_entries(
        &root,
        &mut rel_prefix,
        0,
        &needle,
        cap,
        filter,
        &mut visited,
        &mut truncated,
        &mut scored,
        &mut ignore_layers,
    )?;

    if needle.is_empty() {
        if scored.len() > cap {
            truncated = true;
            scored.truncate(cap);
        }
    } else {
        scored.sort_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then_with(|| left.1.cmp(&right.1))
                .then_with(|| left.2.path.cmp(&right.2.path))
        });
        if scored.len() > cap {
            truncated = true;
            scored.truncate(cap);
        }
    }

    let matches = scored.into_iter().map(|(_, _, entry)| entry).collect();
    Ok(FileEntrySearchResult {
        query: query.to_owned(),
        matches,
        truncated,
    })
}

fn include_entry(filter: FileEntryFilter, name: &str, is_dir: bool) -> bool {
    if filter.image_only {
        return !is_dir && name.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(ext.to_ascii_lowercase().as_str(),
                "apng" | "avif" | "bmp" | "gif" | "ico" | "heic" | "heif" | "jfif" |
                "jpeg" | "jpg" | "png" | "svg" | "tif" | "tiff" | "webp" | "icns")
        });
    }
    match filter.kind {
        None => true,
        Some(FileEntryKind::File) => !is_dir,
        Some(FileEntryKind::Directory) => is_dir,
    }
}

fn walk_entries(
    dir: &Path,
    rel_prefix: &mut PathBuf,
    depth: usize,
    needle: &str,
    cap: usize,
    filter: FileEntryFilter,
    visited: &mut usize,
    truncated: &mut bool,
    out: &mut Vec<(u8, usize, FileEntryMatch)>,
    ignore_layers: &mut Vec<IgnoreLayer>,
) -> Result<()> {
    if *visited >= MAX_ENTRY_SCAN || (needle.is_empty() && out.len() > cap) {
        *truncated = true;
        return Ok(());
    }
    let layer_count = ignore_layers.len();
    let directory = path_to_slash_string(rel_prefix);
    push_directory_ignore_layers(dir, &directory, depth, ignore_layers);
    let mut entries: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("failed to read {}", dir.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        if *visited >= MAX_ENTRY_SCAN || (needle.is_empty() && out.len() > cap) {
            *truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }
        rel_prefix.push(&name);
        let rel = path_to_slash_string(rel_prefix);
        if decide_ignored(&rel, is_dir, ignore_layers) {
            rel_prefix.pop();
            continue;
        }
        *visited += 1;

        // Always traverse visible directories, including in file-only searches.
        if include_entry(filter, &name, is_dir) {
            let score = if needle.is_empty() {
                Some(0)
            } else {
                entry_match_score(&rel.to_lowercase(), &name.to_lowercase(), needle)
            };
            if let Some(score) = score {
                out.push((score, rel.len(), FileEntryMatch { path: rel, name, is_dir }));
            }
        }

        if is_dir {
            walk_entries(
                &path,
                rel_prefix,
                depth + 1,
                needle,
                cap,
                filter,
                visited,
                truncated,
                out,
                ignore_layers,
            )?;
        }
        rel_prefix.pop();
    }
    ignore_layers.truncate(layer_count);
    Ok(())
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
