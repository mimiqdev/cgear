//! Workspace-scoped filesystem access with a strict path jail.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, bail};
use cgear_contracts::{FileContent, FileEntry, FileSearchMatch, FileWriteRequest, FileWriteResult};
use sha2::{Digest, Sha256};

const MAX_BINARY_PROBE_BYTES: usize = 8_000;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SEARCH_PREVIEW_CHARS: usize = 240;
const LIST_SKIP_NAMES: &[&str] = &[".git", "node_modules", "target"];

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

pub(crate) fn is_binary_bytes(bytes: &[u8]) -> bool {
    let prefix = &bytes[..bytes.len().min(MAX_BINARY_PROBE_BYTES)];
    prefix.contains(&0) || std::str::from_utf8(bytes).is_err()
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
        if LIST_SKIP_NAMES.contains(&name.as_str()) {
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

/// Read a UTF-8 text file (or report binary content) with its SHA-256 digest.
pub fn read_file(root_path: impl AsRef<Path>, rel_path: &str) -> Result<FileContent> {
    let normalized = normalize_relative_path(rel_path)?;
    if normalized.as_os_str().is_empty() {
        bail!("path must name a file: {rel_path}");
    }
    let resolved = resolve_safe_path(root_path, rel_path)?;
    let metadata =
        fs::metadata(&resolved).with_context(|| format!("failed to stat {rel_path}"))?;
    if !metadata.is_file() {
        bail!("not a file: {rel_path}");
    }
    let bytes = fs::read(&resolved).with_context(|| format!("failed to read {rel_path}"))?;
    let binary = is_binary_bytes(&bytes);
    let content = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    Ok(FileContent {
        path: path_to_slash_string(&normalized),
        content,
        sha256: sha256_hex(&bytes),
        size_bytes: bytes.len() as u64,
        binary,
    })
}

/// Write a file atomically, enforcing optimistic concurrency when `expected_sha256` is given.
/// On a hash mismatch the file is left untouched and `FileWriteResult::conflict` is `true`.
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

    let existing_bytes = match fs::read(&resolved) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(error).with_context(|| format!("failed to read {}", req.path));
        }
    };

    let normalized_path = path_to_slash_string(&normalized);
    let current_sha256 = existing_bytes
        .as_deref()
        .map(sha256_hex)
        .unwrap_or_else(|| sha256_hex(b""));

    if let Some(expected) = req.expected_sha256.as_deref()
        && expected.trim().to_ascii_lowercase() != current_sha256
    {
        let disk_content = existing_bytes.as_deref().map(|bytes| {
            if is_binary_bytes(bytes) {
                String::new()
            } else {
                String::from_utf8_lossy(bytes).into_owned()
            }
        });
        return Ok(FileWriteResult {
            path: normalized_path,
            sha256: current_sha256,
            conflict: true,
            disk_content,
        });
    }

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
        file.write_all(req.content.as_bytes())?;
        file.flush()?;
        drop(file);
        if let Ok(meta) = fs::metadata(&resolved) {
            let _ = fs::set_permissions(&temp_path, meta.permissions());
        }
        fs::rename(&temp_path, &resolved)?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error).with_context(|| format!("failed to write {}", req.path));
    }

    Ok(FileWriteResult {
        path: normalized_path,
        sha256: sha256_hex(req.content.as_bytes()),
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
    if query.is_empty() || max_results == 0 {
        return Ok(Vec::new());
    }
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }
    let needle = query.to_lowercase();
    let mut matches = Vec::new();
    let mut rel_prefix = PathBuf::new();
    walk_search(
        &root,
        &mut rel_prefix,
        &needle,
        max_results,
        &mut matches,
    )?;
    Ok(matches)
}

fn walk_search(
    dir: &Path,
    rel_prefix: &mut PathBuf,
    needle: &str,
    max_results: usize,
    matches: &mut Vec<FileSearchMatch>,
) -> Result<()> {
    if matches.len() >= max_results {
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("failed to read {}", dir.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        if matches.len() >= max_results {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if LIST_SKIP_NAMES.contains(&name.as_str()) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        rel_prefix.push(&name);
        if meta.is_dir() {
            walk_search(&path, rel_prefix, needle, max_results, matches)?;
            rel_prefix.pop();
            continue;
        }
        if !meta.is_file() || meta.len() > MAX_SEARCH_FILE_BYTES {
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
        let rel = path_to_slash_string(rel_prefix);
        for (index, raw_line) in text.split('\n').enumerate() {
            if matches.len() >= max_results {
                break;
            }
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if line.to_lowercase().contains(needle) {
                let preview: String = line.trim().chars().take(MAX_SEARCH_PREVIEW_CHARS).collect();
                matches.push(FileSearchMatch {
                    path: rel.clone(),
                    line: u32::try_from(index + 1).unwrap_or(u32::MAX),
                    preview,
                });
            }
        }
        rel_prefix.pop();
    }
    Ok(())
}
