//! Workspace-scoped filesystem access with a strict path jail.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, bail};
use cgear_contracts::{
    FileContent, FileContentSearchResult, FileEntry, FileEntryMatch, FileEntrySearchResult,
    FileSearchMatch, FileSearchMatchRange, FileWriteRequest, FileWriteResult, FsBrowseEntry,
    FsBrowseResult, IgnoredFileEntry, IgnoredFilesResult, ProjectScript, ProjectScriptsSnapshot,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const MAX_BINARY_PROBE_BYTES: usize = 8_000;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SEARCH_PREVIEW_CHARS: usize = 240;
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

    if (req.create_only && existing_bytes.is_some())
        || req.expected_sha256.as_deref().is_some_and(|expected| {
            expected.trim().to_ascii_lowercase() != current_sha256
        })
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
            return Ok(FileWriteResult {
                path: normalized_path,
                sha256: file.sha256,
                conflict: true,
                disk_content: Some(file.content),
            });
        }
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

/// Full content search returning match ranges, match-centered previews, and `truncated` flag
/// (aligned with T3 Code's `ProjectSearchContentsResult`).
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
            matches: Vec::new(),
            truncated: false,
        });
    }
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }
    let matcher = if use_regex {
        SearchMatcher::Regex(Regex::compile(query, case_sensitive)?)
    } else {
        SearchMatcher::Literal(if case_sensitive {
            query.to_owned()
        } else {
            query.to_lowercase()
        })
    };
    let mut matches = Vec::new();
    let mut rel_prefix = PathBuf::new();
    let scan_limit = max_results.saturating_add(1);
    walk_search(
        &root,
        &mut rel_prefix,
        &matcher,
        case_sensitive,
        whole_word,
        scan_limit,
        &mut matches,
    )?;
    let truncated = matches.len() > max_results;
    matches.truncate(max_results);
    Ok(FileContentSearchResult { matches, truncated })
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
    while idx + needle_chars.len() <= line_chars.len() {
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
        let ranges = shifted
            .into_iter()
            .map(|(start, end)| FileSearchMatchRange { start, end })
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
    let offset_shift = if prefix_ellipsis {
        preview.push('…');
        1usize
    } else {
        0usize
    };
    preview.extend(trimmed[win_start..win_end].iter());
    if suffix_ellipsis {
        preview.push('…');
    }

    let ranges = shifted
        .into_iter()
        .filter_map(|(s, e)| {
            if e <= win_start || s >= win_end {
                return None;
            }
            let clamped_s = s.max(win_start) - win_start + offset_shift;
            let clamped_e = e.min(win_end) - win_start + offset_shift;
            Some(FileSearchMatchRange {
                start: clamped_s,
                end: clamped_e,
            })
        })
        .collect();
    (preview, ranges)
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

struct RegexParser<'a> {
    chars: Vec<char>,
    pos: usize,
    raw: &'a str,
}

impl<'a> RegexParser<'a> {
    fn new(pattern: &'a str) -> Self {
        Self {
            chars: pattern.chars().collect(),
            pos: 0,
            raw: pattern,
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
        anyhow::anyhow!("invalid regex `{}`: {reason}", self.raw)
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
        while start_pos <= chars.len() {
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

fn walk_search(
    dir: &Path,
    rel_prefix: &mut PathBuf,
    matcher: &SearchMatcher,
    case_sensitive: bool,
    whole_word: bool,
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
        if ENTRY_SEARCH_SKIP_NAMES.contains(&name.as_str()) {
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
            walk_search(
                &path,
                rel_prefix,
                matcher,
                case_sensitive,
                whole_word,
                max_results,
                matches,
            )?;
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
            let raw_ranges = matcher.find_ranges(line, case_sensitive, whole_word);
            if !raw_ranges.is_empty() {
                let (preview, match_ranges) = build_match_centered_preview(line, &raw_ranges);
                matches.push(FileSearchMatch {
                    path: rel.clone(),
                    line: u32::try_from(index + 1).unwrap_or(u32::MAX),
                    preview,
                    match_ranges,
                });
            }
        }
        rel_prefix.pop();
    }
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

    walk_entries(
        &root,
        &mut rel_prefix,
        &needle,
        cap,
        &mut visited,
        &mut truncated,
        &mut scored,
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

fn walk_entries(
    dir: &Path,
    rel_prefix: &mut PathBuf,
    needle: &str,
    cap: usize,
    visited: &mut usize,
    truncated: &mut bool,
    out: &mut Vec<(u8, usize, FileEntryMatch)>,
) -> Result<()> {
    if *visited >= MAX_ENTRY_SCAN || (needle.is_empty() && out.len() > cap) {
        *truncated = true;
        return Ok(());
    }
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
        if ENTRY_SEARCH_SKIP_NAMES.contains(&name.as_str()) {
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
        *visited += 1;
        rel_prefix.push(&name);
        let rel = path_to_slash_string(rel_prefix);

        if needle.is_empty() {
            out.push((
                0,
                rel.len(),
                FileEntryMatch {
                    path: rel,
                    name,
                    is_dir,
                },
            ));
        } else {
            let rel_lower = rel.to_lowercase();
            let name_lower = name.to_lowercase();
            if let Some(score) = entry_match_score(&rel_lower, &name_lower, needle) {
                out.push((
                    score,
                    rel.len(),
                    FileEntryMatch {
                        path: rel,
                        name,
                        is_dir,
                    },
                ));
            }
        }

        if is_dir {
            walk_entries(&path, rel_prefix, needle, cap, visited, truncated, out)?;
        }
        rel_prefix.pop();
    }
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
        id,
        name: name.to_owned(),
        command: command.to_owned(),
        source: source.to_owned(),
    });
}

fn read_json_scripts_array(
    file_path: &Path,
    source: &str,
    scripts: &mut Vec<ProjectScript>,
    seen_ids: &mut HashSet<String>,
    seen_names: &mut HashSet<String>,
) {
    let Ok(raw) = fs::read_to_string(file_path) else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(items) = value.get("scripts").and_then(Value::as_array) else {
        return;
    };
    for item in items {
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(command) = item.get("command").and_then(Value::as_str) else {
            continue;
        };
        push_unique_script(scripts, seen_ids, seen_names, name, command, source);
    }
}

/// Discover runnable project scripts from `.cgear.json`, `.t3.json`, `t3.json`, and `package.json`.
pub fn discover_project_scripts(root_path: impl AsRef<Path>) -> Result<ProjectScriptsSnapshot> {
    let root = fs::canonicalize(root_path.as_ref())
        .with_context(|| format!("workspace root does not exist: {}", root_path.as_ref().display()))?;
    if !root.is_dir() {
        bail!("workspace root is not a directory: {}", root.display());
    }

    let mut scripts = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();

    read_json_scripts_array(
        &root.join(".cgear.json"),
        "cgear",
        &mut scripts,
        &mut seen_ids,
        &mut seen_names,
    );
    read_json_scripts_array(
        &root.join(".t3.json"),
        "t3",
        &mut scripts,
        &mut seen_ids,
        &mut seen_names,
    );
    read_json_scripts_array(
        &root.join("t3.json"),
        "t3",
        &mut scripts,
        &mut seen_ids,
        &mut seen_names,
    );

    if let Ok(raw) = fs::read_to_string(root.join("package.json"))
        && let Ok(value) = serde_json::from_str::<Value>(&raw)
        && let Some(map) = value.get("scripts").and_then(Value::as_object)
    {
        let runner = if root.join("bun.lock").exists() || root.join("bun.lockb").exists() {
            "bun"
        } else {
            "npm"
        };
        let mut keys: Vec<_> = map.keys().collect();
        keys.sort();
        for key in keys {
            if map.get(key).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                let command = format!("{runner} run {key}");
                push_unique_script(
                    &mut scripts,
                    &mut seen_ids,
                    &mut seen_names,
                    key,
                    &command,
                    "package.json",
                );
            }
        }
    }

    Ok(ProjectScriptsSnapshot { scripts })
}
