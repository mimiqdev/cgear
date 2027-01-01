//! Pure-Rust fast path for standard local Git repository discovery, config,
//! HEAD, loose/packed refs, and linked worktree occupancy.
//!
//! Any non-standard repository layout (reftable, extensions, bare repos,
//! `core.worktree`, `config.worktree`, config includes, symbolic ref symlinks,
//! malformed files, or SHA-256 object IDs) returns `FastLookup::Fallback` so
//! callers delegate seamlessly to the `git` CLI.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_PACKED_REFS_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
const MAX_REF_FILE_BYTES: u64 = 4096;
const MAX_SYMREF_DEPTH: usize = 8;

/// Outcome of a pure-Rust Git metadata lookup.
pub(crate) enum FastLookup<T> {
    Value(T),
    Fallback,
}

#[derive(Debug, Clone)]
pub(crate) struct RepoLayout {
    pub(crate) toplevel: PathBuf,
    pub(crate) git_dir: PathBuf,
    pub(crate) common_dir: PathBuf,
    pub(crate) is_at_repository_root: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ParsedConfig {
    pub(crate) remotes: Vec<String>,
    pub(crate) remote_fetch_specs: HashMap<String, Vec<String>>,
    /// `branch.<name>` -> `(remote, merge)`.
    pub(crate) branches: HashMap<String, (Option<String>, Option<String>)>,
}

#[derive(Debug, Clone)]
pub(crate) enum HeadTarget {
    /// Symbolic ref under `refs/heads/<name>` and its resolved commit OID (`None` when unborn).
    Branch {
        name: String,
        oid: Option<String>,
    },
    /// Detached commit OID (not verified as a commit object yet; callers needing `HEAD^{commit}`
    /// should fall back to `git`).
    Detached,
}

pub(crate) enum RefTarget {
    Oid(String),
    Symref(String),
}

#[derive(Debug, Clone)]
pub(crate) struct RepoSnapshot {
    pub(crate) layout: RepoLayout,
    pub(crate) config: ParsedConfig,
    packed_refs: HashMap<String, String>,
}

#[cfg(unix)]
fn device_id(path: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata(path).ok().map(|m| m.dev())
}

#[cfg(not(unix))]
fn device_id(_path: &Path) -> Option<u64> {
    None
}

fn is_sha1_oid(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_safe_ref_name(refname: &str) -> bool {
    !refname.is_empty()
        && !refname.starts_with('/')
        && !refname.contains('\0')
        && !refname.contains('\\')
        && !refname.split('/').any(|part| part.is_empty() || part == "." || part == "..")
}

fn trim_eol(value: &str) -> &str {
    value.trim_end_matches(['\r', '\n'])
}

fn read_small_text(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn is_git_true(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "true" | "yes" | "on" | "1"
    )
}

fn is_hex_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_symbolic_head_ref(target: &str) -> bool {
    let Some(rest) = target.strip_prefix("refs/") else {
        return false;
    };
    if rest.is_empty()
        || !is_safe_ref_name(target)
        || target.contains("@{")
        || target.contains("..")
        || target.ends_with('.')
    {
        return false;
    }
    if target.bytes().any(|b| {
        b < 0x20
            || b == 0x7f
            || matches!(b, b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
    }) {
        return false;
    }
    !rest
        .split('/')
        .any(|part| part.starts_with('.') || part.ends_with(".lock"))
}

fn has_valid_head_file(head_path: &Path) -> bool {
    let Some(content) = read_small_text(head_path, MAX_REF_FILE_BYTES) else {
        return false;
    };
    let trimmed = trim_eol(&content);
    if let Some(target) = trimmed.strip_prefix("ref: ") {
        is_valid_symbolic_head_ref(target)
    } else {
        is_hex_oid(trimmed)
    }
}

fn is_searchable_dir(path: &Path) -> bool {
    // Resolving `/.` requires directory search permission (`X_OK`), matching Git's
    // `is_git_directory()` check against non-searchable `objects` / `refs` directories.
    fs::metadata(path.join(".")).is_ok_and(|meta| meta.is_dir())
}

fn is_standard_git_dir(git_dir: &Path, common_dir: &Path) -> bool {
    // Reftable repos must always go through `git`.
    if git_dir.join("reftable").exists() || common_dir.join("reftable").exists() {
        return false;
    }
    // Per-worktree config overrides common config; delegate to `git`.
    if git_dir.join("config.worktree").exists() || common_dir.join("config.worktree").exists() {
        return false;
    }
    if !has_valid_head_file(&git_dir.join("HEAD")) {
        return false;
    }
    // A valid files-backend git dir always has searchable `objects` and `refs` directories.
    is_searchable_dir(&common_dir.join("objects")) && is_searchable_dir(&common_dir.join("refs"))
}

/// Discover the standard `.git` layout for `root` without spawning `git`.
///
/// Returns `Ok(None)` when `root` is definitively not inside a Git repository,
/// `Ok(Some(layout))` for a standard files-backend worktree, or `Err(())` to
/// signal fallback to the `git` CLI.
pub(crate) fn discover_layout(root: &Path) -> FastLookup<Option<RepoLayout>> {
    // Respect `GIT_CEILING_DIRECTORIES` if set; delegate instead of re-implementing it.
    if std::env::var_os("GIT_CEILING_DIRECTORIES").is_some()
        || std::env::var_os("GIT_DISCOVERY_ACROSS_FILESYSTEM").is_some()
    {
        return FastLookup::Fallback;
    }
    let Ok(canonical_root) = fs::canonicalize(root) else {
        return FastLookup::Fallback;
    };
    if !canonical_root.is_dir() {
        return FastLookup::Fallback;
    }
    let start_dev = device_id(&canonical_root);
    let mut current = canonical_root.as_path();

    loop {
        if let Some(dev) = start_dev
            && device_id(current) != Some(dev)
        {
            return FastLookup::Fallback;
        }
        let dot_git = current.join(".git");
        if let Ok(meta) = fs::symlink_metadata(&dot_git) {
            let raw_git_dir = if meta.is_dir() {
                dot_git
            } else if meta.is_file() && meta.len() <= MAX_REF_FILE_BYTES {
                let Ok(text) = fs::read_to_string(&dot_git) else {
                    return FastLookup::Fallback;
                };
                let Some(rest) = trim_eol(&text).strip_prefix("gitdir: ") else {
                    return FastLookup::Fallback;
                };
                let target = Path::new(rest);
                if target.is_absolute() {
                    target.to_path_buf()
                } else {
                    current.join(target)
                }
            } else {
                // Symlink or unusual `.git` entry.
                return FastLookup::Fallback;
            };

            let Ok(git_dir) = fs::canonicalize(&raw_git_dir) else {
                return FastLookup::Fallback;
            };
            let commondir_file = git_dir.join("commondir");
            let common_dir = if commondir_file.exists() {
                let Some(text) = read_small_text(&commondir_file, MAX_REF_FILE_BYTES) else {
                    return FastLookup::Fallback;
                };
                let rel = trim_eol(&text);
                if rel.is_empty() {
                    return FastLookup::Fallback;
                }
                let candidate = Path::new(rel);
                let joined = if candidate.is_absolute() {
                    candidate.to_path_buf()
                } else {
                    git_dir.join(candidate)
                };
                let Ok(canonical_common) = fs::canonicalize(&joined) else {
                    return FastLookup::Fallback;
                };
                canonical_common
            } else {
                git_dir.clone()
            };

            if !is_standard_git_dir(&git_dir, &common_dir) {
                return FastLookup::Fallback;
            }
            let toplevel = current.to_path_buf();
            let is_at_repository_root = canonical_root == toplevel;
            return FastLookup::Value(Some(RepoLayout {
                toplevel,
                git_dir,
                common_dir,
                is_at_repository_root,
            }));
        }

        // If we are inside a bare repository or directly inside `.git/`, delegate to `git`.
        if current.file_name().is_some_and(|n| n == ".git")
            || (current.join("HEAD").is_file()
                && current.join("objects").is_dir()
                && current.join("refs").is_dir())
        {
            return FastLookup::Fallback;
        }

        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => return FastLookup::Value(None),
        }
    }
}

fn unescape_quoted(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next()? {
                '\\' => out.push('\\'),
                '"' => out.push('"'),
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'b' => out.push('\u{0008}'),
                _ => return None,
            }
        } else {
            out.push(ch);
        }
    }
    Some(out)
}

fn parse_section_header(line: &str) -> Option<(String, Option<String>)> {
    let inner = line.strip_prefix('[')?;
    let end = inner.rfind(']')?;
    // Allow trailing comment or whitespace after `]`.
    let trailing = inner[end + 1..].trim();
    if !trailing.is_empty() && !trailing.starts_with('#') && !trailing.starts_with(';') {
        return None;
    }
    let body = inner[..end].trim();
    if body.is_empty() {
        return None;
    }
    if let Some(space_idx) = body.find(|c: char| c.is_ascii_whitespace()) {
        let section = body[..space_idx].to_ascii_lowercase();
        if section.contains('.') {
            return None;
        }
        let rest = body[space_idx..].trim();
        let quoted = rest.strip_prefix('"')?.strip_suffix('"')?;
        let subsection = unescape_quoted(quoted)?;
        Some((section, Some(subsection)))
    } else {
        if body.contains('.') {
            // Legacy `[section.subsection]` syntax; delegate to `git`.
            return None;
        }
        Some((body.to_ascii_lowercase(), None))
    }
}

fn parse_config_value(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut in_quotes = false;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '\\' => {
                // Line continuations aren't passed here (checked earlier), handle basic escapes.
                match chars.next()? {
                    '\\' => out.push('\\'),
                    '"' => out.push('"'),
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    'b' => out.push('\u{0008}'),
                    _ => return None,
                }
            }
            '#' | ';' if !in_quotes => break,
            c => out.push(c),
        }
    }
    if in_quotes {
        return None;
    }
    Some(out.trim_end().to_owned())
}

pub(crate) fn parse_config_file(common_dir: &Path) -> FastLookup<ParsedConfig> {
    let config_path = common_dir.join("config");
    if !config_path.exists() {
        return FastLookup::Value(ParsedConfig::default());
    }
    let Some(contents) = read_small_text(&config_path, MAX_CONFIG_BYTES) else {
        return FastLookup::Fallback;
    };
    let mut config = ParsedConfig::default();
    let mut seen_remotes = HashSet::new();
    let mut section = String::new();
    let mut subsection: Option<String> = None;

    for raw_line in contents.lines() {
        let line = raw_line.trim_start();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.trim_end().ends_with('\\') {
            return FastLookup::Fallback;
        }
        if line.starts_with('[') {
            let Some((sec, sub)) = parse_section_header(line) else {
                return FastLookup::Fallback;
            };
            if matches!(sec.as_str(), "include" | "includeif" | "extensions") {
                return FastLookup::Fallback;
            }
            section = sec;
            subsection = sub;
            continue;
        }
        let (key_raw, val_raw) = match line.split_once('=') {
            Some((k, v)) => (k.trim(), v.trim_start()),
            None => (line.trim(), "true"),
        };
        let key = key_raw.to_ascii_lowercase();
        let Some(value) = parse_config_value(val_raw) else {
            return FastLookup::Fallback;
        };

        match (section.as_str(), subsection.as_deref()) {
            ("core", None) => {
                if key == "bare" && is_git_true(&value) {
                    return FastLookup::Fallback;
                }
                if key == "worktree" {
                    return FastLookup::Fallback;
                }
            }
            ("remote", Some(remote_name)) => {
                if seen_remotes.insert(remote_name.to_owned()) {
                    config.remotes.push(remote_name.to_owned());
                }
                if key == "fetch" {
                    config
                        .remote_fetch_specs
                        .entry(remote_name.to_owned())
                        .or_default()
                        .push(value);
                }
            }
            ("branch", Some(branch_name)) => {
                if key == "remote" {
                    let entry = config
                        .branches
                        .entry(branch_name.to_owned())
                        .or_default();
                    entry.0 = if value.is_empty() { None } else { Some(value) };
                } else if key == "merge" {
                    let entry = config
                        .branches
                        .entry(branch_name.to_owned())
                        .or_default();
                    entry.1 = if value.is_empty() { None } else { Some(value) };
                }
            }
            _ => {}
        }
    }

    FastLookup::Value(config)
}

pub(crate) fn parse_packed_refs(common_dir: &Path) -> FastLookup<HashMap<String, String>> {
    let path = common_dir.join("packed-refs");
    if !path.exists() {
        return FastLookup::Value(HashMap::new());
    }
    let Some(contents) = read_small_text(&path, MAX_PACKED_REFS_BYTES) else {
        return FastLookup::Fallback;
    };
    let mut map = HashMap::new();
    for line in contents.lines() {
        if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
            continue;
        }
        let Some((oid, refname)) = line.split_once(' ') else {
            return FastLookup::Fallback;
        };
        if !is_sha1_oid(oid) || !is_safe_ref_name(refname) {
            return FastLookup::Fallback;
        }
        map.insert(refname.to_owned(), oid.to_owned());
    }
    FastLookup::Value(map)
}

fn read_loose_ref_file(path: &Path) -> FastLookup<Option<RefTarget>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return FastLookup::Value(None),
        Err(_) => return FastLookup::Fallback,
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_REF_FILE_BYTES {
        return FastLookup::Fallback;
    }
    let Ok(text) = fs::read_to_string(path) else {
        return FastLookup::Fallback;
    };
    let trimmed = trim_eol(&text);
    if let Some(target) = trimmed.strip_prefix("ref: ") {
        let target = target.trim();
        if !is_safe_ref_name(target) {
            return FastLookup::Fallback;
        }
        FastLookup::Value(Some(RefTarget::Symref(target.to_owned())))
    } else if is_sha1_oid(trimmed) {
        FastLookup::Value(Some(RefTarget::Oid(trimmed.to_owned())))
    } else {
        FastLookup::Fallback
    }
}

fn ref_base_dir<'a>(git_dir: &'a Path, common_dir: &'a Path, refname: &str) -> &'a Path {
    if refname == "HEAD"
        || refname.starts_with("refs/bisect/")
        || refname.starts_with("refs/rewritten/")
        || refname.starts_with("refs/worktree/")
        || matches!(
            refname,
            "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "ORIG_HEAD"
        )
    {
        git_dir
    } else {
        common_dir
    }
}

fn resolve_ref_oid(
    git_dir: &Path,
    common_dir: &Path,
    packed: &HashMap<String, String>,
    refname: &str,
    depth: usize,
) -> FastLookup<Option<String>> {
    if depth >= MAX_SYMREF_DEPTH || !is_safe_ref_name(refname) {
        return FastLookup::Fallback;
    }
    let base = ref_base_dir(git_dir, common_dir, refname);
    match read_loose_ref_file(&base.join(refname)) {
        FastLookup::Value(Some(RefTarget::Oid(oid))) => FastLookup::Value(Some(oid)),
        FastLookup::Value(Some(RefTarget::Symref(next))) => {
            resolve_ref_oid(git_dir, common_dir, packed, &next, depth + 1)
        }
        FastLookup::Value(None) => {
            if base == common_dir {
                FastLookup::Value(packed.get(refname).cloned())
            } else {
                FastLookup::Value(None)
            }
        }
        FastLookup::Fallback => FastLookup::Fallback,
    }
}

pub(crate) fn read_repo_snapshot_for_layout(layout: RepoLayout) -> FastLookup<RepoSnapshot> {
    let config = match parse_config_file(&layout.common_dir) {
        FastLookup::Value(config) => config,
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    let packed_refs = match parse_packed_refs(&layout.common_dir) {
        FastLookup::Value(packed) => packed,
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    FastLookup::Value(RepoSnapshot {
        layout,
        config,
        packed_refs,
    })
}

pub(crate) fn read_repo_snapshot(root: &Path) -> FastLookup<Option<RepoSnapshot>> {
    let layout = match discover_layout(root) {
        FastLookup::Value(Some(layout)) => layout,
        FastLookup::Value(None) => return FastLookup::Value(None),
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    match read_repo_snapshot_for_layout(layout) {
        FastLookup::Value(snap) => FastLookup::Value(Some(snap)),
        FastLookup::Fallback => FastLookup::Fallback,
    }
}

impl RepoSnapshot {
    pub(crate) fn read_head(&self) -> FastLookup<HeadTarget> {
        let head_path = self.layout.git_dir.join("HEAD");
        match read_loose_ref_file(&head_path) {
            FastLookup::Value(Some(RefTarget::Oid(_))) => FastLookup::Value(HeadTarget::Detached),
            FastLookup::Value(Some(RefTarget::Symref(symref))) => {
                let Some(branch) = symref.strip_prefix("refs/heads/") else {
                    return FastLookup::Fallback;
                };
                match resolve_ref_oid(
                    &self.layout.git_dir,
                    &self.layout.common_dir,
                    &self.packed_refs,
                    &symref,
                    0,
                ) {
                    FastLookup::Value(oid) => FastLookup::Value(HeadTarget::Branch {
                        name: branch.to_owned(),
                        oid,
                    }),
                    FastLookup::Fallback => FastLookup::Fallback,
                }
            }
            FastLookup::Value(None) | FastLookup::Fallback => FastLookup::Fallback,
        }
    }

    pub(crate) fn ref_exists(&self, refname: &str) -> FastLookup<bool> {
        match resolve_ref_oid(
            &self.layout.git_dir,
            &self.layout.common_dir,
            &self.packed_refs,
            refname,
            0,
        ) {
            FastLookup::Value(Some(_)) => FastLookup::Value(true),
            FastLookup::Value(None) => FastLookup::Value(false),
            FastLookup::Fallback => FastLookup::Fallback,
        }
    }

    pub(crate) fn resolve_ref_oid(&self, refname: &str) -> FastLookup<Option<String>> {
        resolve_ref_oid(
            &self.layout.git_dir,
            &self.layout.common_dir,
            &self.packed_refs,
            refname,
            0,
        )
    }

    pub(crate) fn resolve_remote_default_branch(&self, remote_name: &str) -> FastLookup<Option<String>> {
        let head_ref = format!("refs/remotes/{remote_name}/HEAD");
        match read_loose_ref_file(&self.layout.common_dir.join(&head_ref)) {
            FastLookup::Value(Some(RefTarget::Symref(target))) => {
                let prefix = format!("refs/remotes/{remote_name}/");
                let branch = target
                    .strip_prefix(&prefix)
                    .filter(|b| !b.is_empty() && *b != "HEAD")
                    .map(str::to_owned);
                FastLookup::Value(branch)
            }
            FastLookup::Value(Some(RefTarget::Oid(_))) | FastLookup::Value(None) => {
                FastLookup::Value(None)
            }
            FastLookup::Fallback => FastLookup::Fallback,
        }
    }

    pub(crate) fn resolve_default_branch(&self) -> FastLookup<(Option<String>, String)> {
        let origin_default = match self.resolve_remote_default_branch("origin") {
            FastLookup::Value(val) => val,
            FastLookup::Fallback => return FastLookup::Fallback,
        };
        let fallback_remote =
            if origin_default.is_none() && !self.config.remotes.iter().any(|name| name == "origin") {
                self.config.remotes.first().cloned()
            } else {
                None
            };
        let default_branch = match origin_default {
            Some(branch) => Some(branch),
            None => match fallback_remote.as_deref() {
                Some(remote_name) => match self.resolve_remote_default_branch(remote_name) {
                    FastLookup::Value(val) => val,
                    FastLookup::Fallback => return FastLookup::Fallback,
                },
                None => None,
            },
        };
        let default_remote_name = fallback_remote.unwrap_or_else(|| "origin".to_owned());
        FastLookup::Value((default_branch, default_remote_name))
    }

    pub(crate) fn resolve_upstream_ref(&self, branch: &str) -> FastLookup<Option<String>> {
        let Some((Some(remote), Some(merge))) = self.config.branches.get(branch) else {
            return FastLookup::Value(None);
        };
        let full_ref = if remote == "." {
            if !is_safe_ref_name(merge) {
                return FastLookup::Fallback;
            }
            merge.clone()
        } else {
            let Some(target) = merge.strip_prefix("refs/heads/") else {
                return FastLookup::Fallback;
            };
            let specs = self.config.remote_fetch_specs.get(remote.as_str());
            let standard_prefix = format!("refs/remotes/{remote}/*");
            let is_standard = specs.is_some_and(|list| {
                list.len() == 1 && {
                    let s = list[0].trim_start_matches('+');
                    s == format!("refs/heads/*:{standard_prefix}")
                }
            });
            if !is_standard {
                return FastLookup::Fallback;
            }
            format!("refs/remotes/{remote}/{target}")
        };
        match self.ref_exists(&full_ref) {
            FastLookup::Value(true) => FastLookup::Value(Some(full_ref)),
            FastLookup::Value(false) => FastLookup::Value(None),
            FastLookup::Fallback => FastLookup::Fallback,
        }
    }

    pub(crate) fn has_any_branch_or_remote_ref(&self) -> bool {
        if self
            .packed_refs
            .keys()
            .any(|k| k.starts_with("refs/heads/") || k.starts_with("refs/remotes/"))
        {
            return true;
        }
        dir_has_file(&self.layout.common_dir.join("refs").join("heads"))
            || dir_has_file(&self.layout.common_dir.join("refs").join("remotes"))
    }

    pub(crate) fn list_worktrees(&self) -> FastLookup<HashMap<String, String>> {
        let common = &self.layout.common_dir;
        // Standard non-bare repositories keep `.git` directly under the main worktree root.
        if common.file_name().is_none_or(|n| n != ".git") {
            return FastLookup::Fallback;
        }
        let Some(main_root) = common.parent() else {
            return FastLookup::Fallback;
        };
        let mut paths = HashMap::new();
        if main_root.is_dir() {
            match read_worktree_branch(common, main_root) {
                FastLookup::Value(Some(name)) => {
                    paths.insert(name, main_root.to_string_lossy().into_owned());
                }
                FastLookup::Value(None) => {}
                FastLookup::Fallback => return FastLookup::Fallback,
            }
        }
        let worktrees_dir = common.join("worktrees");
        if worktrees_dir.is_dir() {
            let Ok(entries) = fs::read_dir(&worktrees_dir) else {
                return FastLookup::Fallback;
            };
            let mut admin_dirs: Vec<PathBuf> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            admin_dirs.sort();
            for admin in admin_dirs {
                let Some(gitdir_text) = read_small_text(&admin.join("gitdir"), MAX_REF_FILE_BYTES)
                else {
                    return FastLookup::Fallback;
                };
                let gitdir_path = Path::new(trim_eol(&gitdir_text));
                if !gitdir_path.is_absolute() || gitdir_path.file_name().is_none_or(|n| n != ".git")
                {
                    return FastLookup::Fallback;
                }
                let Some(wt_root) = gitdir_path.parent() else {
                    return FastLookup::Fallback;
                };
                if !wt_root.is_dir() {
                    continue;
                }
                match read_worktree_branch(&admin, wt_root) {
                    FastLookup::Value(Some(name)) => {
                        paths.insert(name, wt_root.to_string_lossy().into_owned());
                    }
                    FastLookup::Value(None) => {}
                    FastLookup::Fallback => return FastLookup::Fallback,
                }
            }
        }
        FastLookup::Value(paths)
    }
}

fn dir_has_file(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() || ft.is_symlink() {
            return true;
        }
        if ft.is_dir() && dir_has_file(&entry.path()) {
            return true;
        }
    }
    false
}

fn operation_branch_in_git_dir(git_dir: &Path) -> Option<String> {
    for state in ["rebase-merge", "rebase-apply"] {
        if let Ok(name) = fs::read_to_string(git_dir.join(state).join("head-name"))
            && let Some(branch) = name.trim().strip_prefix("refs/heads/")
        {
            return Some(branch.to_owned());
        }
    }
    let start = fs::read_to_string(git_dir.join("BISECT_START")).ok()?;
    let branch = start.trim();
    (!branch.is_empty()).then(|| branch.to_owned())
}

fn read_worktree_branch(git_dir: &Path, _wt_root: &Path) -> FastLookup<Option<String>> {
    match read_loose_ref_file(&git_dir.join("HEAD")) {
        FastLookup::Value(Some(RefTarget::Symref(symref))) => {
            if let Some(name) = symref.strip_prefix("refs/heads/") {
                FastLookup::Value(Some(name.to_owned()))
            } else {
                FastLookup::Fallback
            }
        }
        FastLookup::Value(Some(RefTarget::Oid(_))) => {
            FastLookup::Value(operation_branch_in_git_dir(git_dir))
        }
        FastLookup::Value(None) | FastLookup::Fallback => FastLookup::Fallback,
    }
}

/// Fast pure-Rust lookup for the checked-out branch name (`None` when detached or non-repo).
pub(crate) fn read_current_branch(root: &Path) -> FastLookup<Option<String>> {
    let layout = match discover_layout(root) {
        FastLookup::Value(Some(layout)) => layout,
        FastLookup::Value(None) => return FastLookup::Value(None),
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    match read_loose_ref_file(&layout.git_dir.join("HEAD")) {
        FastLookup::Value(Some(RefTarget::Symref(symref))) => {
            FastLookup::Value(symref.strip_prefix("refs/heads/").map(str::to_owned))
        }
        FastLookup::Value(Some(RefTarget::Oid(_))) => FastLookup::Value(None),
        FastLookup::Value(None) | FastLookup::Fallback => FastLookup::Fallback,
    }
}

/// Fast pure-Rust lookup for `HEAD^{commit}` when `HEAD` points to a branch ref (or is unborn).
/// Detached `HEAD` falls back to `git` to confirm the OID is a commit object.
pub(crate) fn read_current_head(root: &Path) -> FastLookup<Option<String>> {
    let snap = match read_repo_snapshot(root) {
        FastLookup::Value(Some(snap)) => snap,
        FastLookup::Value(None) => return FastLookup::Value(None),
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    match snap.read_head() {
        FastLookup::Value(HeadTarget::Branch { oid, .. }) => FastLookup::Value(oid),
        FastLookup::Value(HeadTarget::Detached) | FastLookup::Fallback => FastLookup::Fallback,
    }
}

/// Fast pure-Rust probe for `branch_snapshot`.
pub(crate) fn read_branch_snapshot(root: &Path) -> FastLookup<cgear_contracts::VcsBranchSnapshot> {
    let layout = match discover_layout(root) {
        FastLookup::Value(Some(layout)) => layout,
        FastLookup::Value(None) => {
            return FastLookup::Value(cgear_contracts::VcsBranchSnapshot {
                is_repo: false,
                current: None,
            });
        }
        FastLookup::Fallback => return FastLookup::Fallback,
    };
    let current = match read_loose_ref_file(&layout.git_dir.join("HEAD")) {
        FastLookup::Value(Some(RefTarget::Symref(symref))) => {
            symref.strip_prefix("refs/heads/").map(str::to_owned)
        }
        FastLookup::Value(Some(RefTarget::Oid(_))) => None,
        FastLookup::Value(None) | FastLookup::Fallback => return FastLookup::Fallback,
    };
    FastLookup::Value(cgear_contracts::VcsBranchSnapshot {
        is_repo: true,
        current,
    })
}
