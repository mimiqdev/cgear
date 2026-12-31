use super::{DIFF_METADATA_MAX_BYTES, command_failure_from_parts, run_git_bounded};
use anyhow::{Context, Result, ensure};
use cgear_contracts::{ReviewDiffChangeType as Change, ReviewDiffFileStat};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};

fn adjust_unborn(
    root: &Path,
    args: &mut [String],
    index: Option<&super::review_index::ReviewIndex>,
) -> Result<()> {
    // Replace in place, before any literal pathspec.
    if index.is_some() {
        if let Some(flag) = args
            .iter_mut()
            .take_while(|a| *a != "--")
            .find(|a| *a == "--cached")
        {
            *flag = super::run_git_stdout(root, &["hash-object", "-t", "tree", "--stdin"])?;
        }
    }
    Ok(())
}

pub(super) fn read(
    root: &Path,
    mut args: Vec<String>,
    fingerprints: bool,
    index: Option<&super::review_index::ReviewIndex>,
) -> Result<Vec<ReviewDiffFileStat>> {
    adjust_unborn(root, &mut args, index)?;
    // One Git invocation keeps the change types and numstat rows on the same
    // comparison, even for a changing index. NUL separators preserve tabs and LF.
    let subcommand = args
        .iter()
        .position(|a| a == "diff" || a == "show")
        .context("missing Git diff command")?;
    args.splice(
        subcommand + 1..subcommand + 1,
        ["--relative", "--raw", "--no-abbrev", "--numstat", "-z"].map(String::from),
    );
    args.push("--".into());
    let refs: Vec<_> = args.iter().map(String::as_str).collect();
    let output = super::run_git_bounded_index(root, &refs, DIFF_METADATA_MAX_BYTES, index)?;
    ensure!(
        !output.truncated,
        "Git file metadata exceeds the 16 MiB limit"
    );
    if !output.status.success() {
        return Err(command_failure_from_parts(
            &refs,
            output.status,
            &output.stderr,
        ));
    }
    let raw = std::str::from_utf8(&output.stdout).context("Git file names must be UTF-8")?;
    parse(root, raw, fingerprints, args.iter().any(|arg| arg == "-w"))
}

fn raw_rows<'a>(
    fields: &mut std::iter::Peekable<impl Iterator<Item = &'a str>>,
) -> Result<HashMap<&'a str, &'a str>> {
    let mut rows = HashMap::new();
    while fields.peek().is_some_and(|s| s.starts_with(':')) {
        let field = fields.next().context("missing raw row")?;
        let kind = field
            .split_ascii_whitespace()
            .next_back()
            .context("missing Git status")?;
        let first = fields.next().context("missing raw path")?;
        let path = if kind.starts_with(['R', 'C']) {
            fields.next().context("missing rename target")?
        } else {
            first
        };
        rows.insert(path, field);
    }
    Ok(rows)
}

// Attributes come from the checkout even for fixed trees. A missing, oversized
// or unreadable config/attribute response must prevent reuse, never block review.
#[derive(Default, Clone)]
struct DiffEnvironment {
    config: String,
    attrs: HashMap<String, Vec<(String, String)>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    exists: bool,
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

fn file_stamp(path: &Path) -> FileStamp {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            use std::os::unix::fs::MetadataExt;
            FileStamp {
                exists: true,
                len: meta.len(),
                modified: meta.modified().ok(),
                #[cfg(unix)]
                ino: meta.ino(),
                #[cfg(unix)]
                ctime: meta.ctime(),
                #[cfg(unix)]
                ctime_nsec: meta.ctime_nsec(),
            }
        }
        Err(_) => FileStamp {
            exists: false,
            len: 0,
            modified: None,
            #[cfg(unix)]
            ino: 0,
            #[cfg(unix)]
            ctime: 0,
            #[cfg(unix)]
            ctime_nsec: 0,
        },
    }
}

struct CachedDiffEnv {
    stamp: Vec<(PathBuf, FileStamp)>,
    config_sha: String,
    attrs: HashMap<String, Vec<(String, String)>>,
    built_at: Instant,
    last_used: Instant,
}

const MAX_DIFF_ENV_ROOTS: usize = 8;
const DIFF_ENV_CACHE_TTL: Duration = Duration::from_secs(10);

fn diff_env_cache() -> &'static Mutex<HashMap<PathBuf, CachedDiffEnv>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedDiffEnv>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn diff_env_stamp(root: &Path, paths: &[&str]) -> Option<Vec<(PathBuf, FileStamp)>> {
    let layout = match super::fast_refs::discover_layout(root) {
        super::fast_refs::FastLookup::Value(Some(layout)) => layout,
        _ => return None,
    };
    // Skip caching when config uses `include` / `includeIf` (external included files aren't tracked).
    if matches!(
        super::fast_refs::parse_config_file(&layout.common_dir),
        super::fast_refs::FastLookup::Fallback
    ) {
        return None;
    }
    let mut files = vec![
        layout.common_dir.join("config"),
        layout.git_dir.join("config.worktree"),
        layout.common_dir.join("info").join("attributes"),
        root.join(".gitattributes"),
    ];
    let mut seen_dirs = std::collections::HashSet::new();
    for path in paths {
        let mut cursor = Path::new(path).parent();
        while let Some(dir) = cursor {
            if dir.as_os_str().is_empty() {
                break;
            }
            if seen_dirs.insert(dir.to_path_buf()) {
                files.push(root.join(dir).join(".gitattributes"));
            }
            cursor = dir.parent();
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        files.push(PathBuf::from(&xdg).join("git/config"));
        files.push(PathBuf::from(&xdg).join("git/attributes"));
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        files.push(PathBuf::from(&home).join(".gitconfig"));
        files.push(PathBuf::from(&home).join(".config/git/config"));
        files.push(PathBuf::from(&home).join(".config/git/attributes"));
    }
    files.sort();
    files.dedup();
    Some(files.into_iter().map(|p| {
        let s = file_stamp(&p);
        (p, s)
    }).collect())
}

fn stamps_match(cached: &[(PathBuf, FileStamp)], current: &[(PathBuf, FileStamp)]) -> bool {
    if current.len() != cached.len() {
        // Check if every file in `current` matches the cached stamp (and no new .gitattributes exists).
        return false;
    }
    cached == current
}

impl DiffEnvironment {
    fn read(root: &Path, paths: &[&str]) -> Option<Self> {
        let key = fs::canonicalize(root).ok();
        let stamp = diff_env_stamp(root, paths);

        if let (Some(key), Some(stamp)) = (&key, &stamp)
            && let Ok(mut cache) = diff_env_cache().lock()
            && let Some(entry) = cache.get_mut(key)
        {
            if entry.built_at.elapsed() < DIFF_ENV_CACHE_TTL && stamps_match(&entry.stamp, stamp) {
                let missing: Vec<&str> = paths
                    .iter()
                    .copied()
                    .filter(|p| !entry.attrs.contains_key(*p))
                    .collect();
                if missing.is_empty() {
                    entry.last_used = Instant::now();
                    let mut attrs = HashMap::with_capacity(paths.len());
                    for p in paths {
                        if let Some(val) = entry.attrs.get(*p) {
                            attrs.insert((*p).to_owned(), val.clone());
                        }
                    }
                    return Some(Self {
                        config: entry.config_sha.clone(),
                        attrs,
                    });
                }
                let config_sha = entry.config_sha.clone();
                drop(cache);
                let extra = Self::read_attrs(root, &missing)?;
                let mut combined = HashMap::with_capacity(paths.len());
                if let Ok(mut cache) = diff_env_cache().lock()
                    && let Some(entry) = cache.get_mut(key)
                    && entry.config_sha == config_sha
                    && stamps_match(&entry.stamp, stamp)
                {
                    for (k, v) in extra {
                        entry.attrs.insert(k, v);
                    }
                    entry.last_used = Instant::now();
                    for p in paths {
                        if let Some(val) = entry.attrs.get(*p) {
                            combined.insert((*p).to_owned(), val.clone());
                        }
                    }
                    return Some(Self {
                        config: config_sha,
                        attrs: combined,
                    });
                }
            } else {
                cache.remove(key);
            }
        }

        let config = run_git_bounded(
            root,
            &["config", "-z", "--get-regexp", r"^(core|diff|filter)\."],
            256 * 1024,
        )
        .ok()?;
        if config.truncated || !config.status.success() {
            return None;
        }
        let config_sha = super::sha256_hex(&config.stdout);
        let attrs = Self::read_attrs(root, paths)?;
        let env = Self {
            config: config_sha.clone(),
            attrs: attrs.clone(),
        };

        if let (Some(key), Some(stamp)) = (key, stamp)
            && let Ok(mut cache) = diff_env_cache().lock()
        {
            if !cache.contains_key(&key)
                && cache.len() >= MAX_DIFF_ENV_ROOTS
                && let Some(lru) = cache
                    .iter()
                    .min_by_key(|(_, e)| e.last_used)
                    .map(|(k, _)| k.clone())
            {
                cache.remove(&lru);
            }
            let now = Instant::now();
            cache.insert(
                key,
                CachedDiffEnv {
                    stamp,
                    config_sha,
                    attrs,
                    built_at: now,
                    last_used: now,
                },
            );
        }

        Some(env)
    }

    fn read_attrs(root: &Path, paths: &[&str]) -> Option<HashMap<String, Vec<(String, String)>>> {
        let mut attrs: HashMap<String, Vec<(String, String)>> = HashMap::new();
        // Limit argv size and the number of attribute reads on very large reviews.
        let mut budget = DIFF_METADATA_MAX_BYTES;
        for chunk in paths.chunks(512).take(32) {
            let mut args = vec!["check-attr", "--all", "-z", "--"];
            args.extend_from_slice(chunk);
            let result = run_git_bounded(root, &args, budget).ok()?;
            if !result.status.success() || result.truncated {
                return None;
            }
            budget -= result.stdout.len();
            for path in chunk {
                attrs.entry((*path).to_owned()).or_default();
            }
            let mut fields = std::str::from_utf8(&result.stdout)
                .ok()?
                .split_terminator('\0');
            while let Some(path) = fields.next() {
                attrs
                    .get_mut(path)?
                    .push((fields.next()?.into(), fields.next()?.into()));
            }
        }
        Some(attrs)
    }

    fn fingerprint(
        &self,
        raw: &str,
        path: &str,
        previous: Option<&str>,
        ignore: bool,
    ) -> Option<String> {
        let (old, new) = blob_ids(raw)?;
        if old.len() != new.len() || !matches!(old.len(), 40 | 64) {
            return None;
        }
        let payload = serde_json::to_vec(&(
            raw,
            path,
            previous,
            ignore,
            &self.config,
            self.attrs.get(path)?,
            self.attrs.get(previous.unwrap_or(path))?,
        ))
        .ok()?;
        Some(super::sha256_hex(&payload))
    }
}

fn blob_ids(raw: &str) -> Option<(&str, &str)> {
    let mut fields = raw.trim_start_matches(':').split_ascii_whitespace();
    let old_mode = fields.next()?;
    let new_mode = fields.next()?;
    if old_mode == "160000" || new_mode == "160000" {
        return None;
    }
    Some((fields.next()?, fields.next()?))
}

fn parse(
    root: &Path,
    raw: &str,
    fingerprints: bool,
    ignore: bool,
) -> Result<Vec<ReviewDiffFileStat>> {
    let mut fields = raw.split_terminator('\0').peekable();
    let types = raw_rows(&mut fields)?;
    let mut files = Vec::new();
    while let Some(field) = fields.next() {
        let mut stat = field.splitn(3, '\t');
        let added = stat.next().context("missing additions")?;
        let deleted = stat.next().context("missing deletions")?;
        let mut path = stat.next().context("missing numstat path")?;
        let mut previous_path = None;
        if path.is_empty() {
            previous_path = Some(fields.next().context("missing original path")?.to_owned());
            path = fields.next().context("missing updated path")?;
        }
        let change_type = match types
            .get(path)
            .and_then(|s| s.split_ascii_whitespace().next_back())
        {
            Some("A") => Change::New,
            Some("D") => Change::Deleted,
            Some("R100") => Change::RenamePure,
            _ if previous_path.is_some() => Change::RenameChanged,
            _ => Change::Change,
        };
        let binary = added == "-" && deleted == "-";
        files.push(ReviewDiffFileStat {
            fingerprint: None,
            path: path.to_owned(),
            previous_path,
            change_type,
            binary,
            additions: if binary { 0 } else { added.parse()? },
            deletions: if binary { 0 } else { deleted.parse()? },
        });
    }
    if fingerprints && !files.is_empty() {
        let paths: Vec<_> = files
            .iter()
            .flat_map(|f| [Some(f.path.as_str()), f.previous_path.as_deref()])
            .flatten()
            .take(16384)
            .collect();
        if let Some(env) = DiffEnvironment::read(root, &paths) {
            for file in &mut files {
                file.fingerprint = types.get(file.path.as_str()).and_then(|raw| {
                    env.fingerprint(raw, &file.path, file.previous_path.as_deref(), ignore)
                });
            }
        }
    }
    Ok(files)
}

use super::{
    build_review_diff_args, normalized_slash_path, patch_is_binary, quote_git_path,
    resolve_comparison,
};
use cgear_contracts::{
    GitDiffScope, GitFilePatch, REVIEW_FILE_GROUP_LIMIT, ReviewDiffGroup, ReviewDiffGroupRequest,
};

/// A group never returns a partial section. A missing path is a signal for the
/// client to use its standalone read, including for untracked files.
pub fn git_diff_group(root: &Path, request: &ReviewDiffGroupRequest) -> Result<ReviewDiffGroup> {
    ensure!(
        (1..=REVIEW_FILE_GROUP_LIMIT).contains(&request.files.len()),
        "Expected 1 to 32 files"
    );
    let mut paths = Vec::new();
    let mut wanted = HashMap::new();
    for file in &request.files {
        let previous = file.previous_path.as_deref().unwrap_or(&file.path);
        for path in [previous, &file.path] {
            ensure!(
                !path.is_empty() && normalized_slash_path(path)? == path,
                "Invalid file path"
            );
            if !paths.iter().any(|p| p == path) {
                paths.push(path.to_string());
            }
        }
        let header = format!(
            "diff --git {} {}",
            quote_git_path(&format!("a/{previous}")),
            quote_git_path(&format!("b/{}", file.path))
        );
        ensure!(
            wanted.insert(header, file.path.clone()).is_none(),
            "Duplicate or ambiguous file in group"
        );
    }
    let comparison = resolve_comparison(
        root,
        request.scope,
        request.target_ref.as_deref(),
        request.base_ref.as_deref(),
    )?;
    let mut args = build_review_diff_args(
        comparison.subcommand,
        request.ignore_whitespace,
        &comparison.compare_args,
        &paths,
    );
    args.splice(0..0, ["-c", "core.quotePath=true"].map(String::from));
    let cmd = args
        .iter()
        .position(|a| a == "show" || a == "diff")
        .unwrap();
    args.insert(cmd + 1, "--relative".into());
    let attr_paths: Vec<_> = paths.iter().map(String::as_str).collect();
    let before = if request.include_file_fingerprints && comparison.head_ref.is_some() {
        DiffEnvironment::read(root, &attr_paths)
    } else {
        None
    };
    if before.is_some() {
        args.splice(
            cmd + 1..cmd + 1,
            ["--raw", "--no-abbrev", "--full-index", "-z", "--patch"].map(String::from),
        );
    }
    const LIMIT: usize = 120_000;
    let overhead = if before.is_some() {
        paths.iter().map(|p| p.len() + 256).sum()
    } else {
        0
    };
    let index = if matches!(
        request.scope,
        GitDiffScope::Working | GitDiffScope::Unstaged
    ) {
        super::review_index::ReviewIndex::prepare(root, &paths)?
    } else {
        None
    };
    adjust_unborn(root, &mut args, index.as_ref())?;
    let refs: Vec<_> = args.iter().map(String::as_str).collect();
    let output = super::run_git_bounded_index(root, &refs, LIMIT + overhead, index.as_ref())?;
    if !output.truncated && !output.status.success() {
        return Err(command_failure_from_parts(
            &refs,
            output.status,
            &output.stderr,
        ));
    }
    let mut rows = HashMap::new();
    let mut fingerprints = BTreeMap::new();
    let mut body = output.stdout.as_slice();
    let after = if before.is_some() && !body.is_empty() {
        let Some(end) = body.windows(2).position(|b| b == b"\0\0") else {
            return Ok(ReviewDiffGroup {
                patches: Vec::new(),
                fingerprints,
                truncated: true,
            });
        };
        let raw = std::str::from_utf8(&body[..end])?;
        rows = raw_rows(&mut raw.split_terminator('\0').peekable())?;
        body = &body[end + 2..];
        DiffEnvironment::read(root, &attr_paths)
    } else {
        None
    };
    let truncated = output.truncated || body.len() > LIMIT;
    let text = String::from_utf8_lossy(&body[..body.len().min(LIMIT)]);
    let mut offsets = text
        .match_indices("diff --git ")
        .filter_map(|(i, _)| (i == 0 || text.as_bytes()[i - 1] == b'\n').then_some(i))
        .collect::<Vec<_>>();
    if !truncated {
        offsets.push(text.len());
    }
    let mut patches = Vec::new();
    for pair in offsets.windows(2) {
        let section = &text[pair[0]..pair[1]];
        let Some(path) = section.lines().next().and_then(|line| wanted.remove(line)) else {
            continue;
        };
        if let (Some(before), Some(after), Some(&raw)) = (&before, &after, rows.get(path.as_str()))
            && let Some((old, new)) = blob_ids(raw)
            && (old == new
                || section
                    .lines()
                    .take_while(|line| !line.starts_with("@@"))
                    .any(|line| {
                        line.strip_prefix("index ")
                            .and_then(|s| s.split_whitespace().next())
                            .and_then(|s| s.split_once(".."))
                            == Some((old, new))
                    }))
        {
            let prev = request
                .files
                .iter()
                .find(|f| f.path == path)
                .and_then(|f| f.previous_path.as_deref());
            if let Some(fp) = before.fingerprint(raw, &path, prev, request.ignore_whitespace)
                && after
                    .fingerprint(raw, &path, prev, request.ignore_whitespace)
                    .as_ref()
                    == Some(&fp)
            {
                fingerprints.insert(path.clone(), fp);
            }
        }
        patches.push(GitFilePatch {
            path,
            staged: request.scope == GitDiffScope::Staged,
            binary: patch_is_binary(section),
            patch: section.to_owned(),
            truncated: false,
        });
    }
    Ok(ReviewDiffGroup {
        patches,
        fingerprints,
        truncated,
    })
}

fn read_review_blob(root: &Path, oid: &str) -> Result<String> {
    if oid.bytes().all(|b| b == b'0') {
        return Ok(String::new());
    }
    let output = run_git_bounded(
        root,
        &["cat-file", "blob", oid],
        super::MAX_FILE_PATCH_BYTES,
    )?;
    ensure!(!output.truncated, "Cannot expand a file larger than 1 MiB");
    ensure!(
        output.status.success(),
        "Failed to read the selected Git blob"
    );
    ensure!(!output.stdout.contains(&0), "Cannot expand a binary file");
    String::from_utf8(output.stdout).context("Cannot expand non-UTF-8 text")
}

/// Use the blob pair reported by Git for this exact change. Never substitute
/// the current checkout for a missing side of a historical comparison.
pub fn git_review_file_contents(
    root: &Path,
    input: &cgear_contracts::ReviewDiffFileContentsInput,
) -> Result<cgear_contracts::ReviewDiffFileContentsResult> {
    let pinned = |s: &str| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit());
    let fixed = input.head_ref.as_deref().is_some_and(pinned);
    ensure!(
        match input.scope {
            GitDiffScope::Commit => fixed && input.base_ref.is_none(),
            GitDiffScope::BranchBase => fixed && input.base_ref.as_deref().is_some_and(pinned),
            GitDiffScope::Working | GitDiffScope::Unstaged | GitDiffScope::Staged =>
                input.head_ref.is_none() && input.base_ref.is_none(),
            GitDiffScope::Checkpoint => false,
        },
        "Invalid review scope or revision"
    );
    let mut paths = Vec::new();
    for path in [&input.old_path, &input.new_path] {
        ensure!(
            !path.is_empty() && normalized_slash_path(path)? == *path,
            "Invalid review path"
        );
        if paths.last() != Some(path) {
            paths.push(path.clone());
        }
    }
    let comparison = resolve_comparison(
        root,
        input.scope,
        input.head_ref.as_deref(),
        input.base_ref.as_deref(),
    )?;
    ensure!(
        comparison.head_ref == input.head_ref && comparison.merge_base == input.base_ref,
        "Comparison changed. Refresh the review."
    );
    let mut args = build_review_diff_args(
        comparison.subcommand,
        false,
        &comparison.compare_args,
        &paths,
    );
    let pos = args
        .iter()
        .position(|a| a == "--")
        .context("Missing paths")?;
    args.splice(
        pos..pos,
        ["--relative", "--raw", "--no-abbrev", "-z"].map(String::from),
    );
    let index = if paths.len() == 2
        && matches!(input.scope, GitDiffScope::Working | GitDiffScope::Unstaged)
    {
        super::review_index::ReviewIndex::prepare(root, &paths)?
    } else {
        None
    };
    adjust_unborn(root, &mut args, index.as_ref())?;
    let refs: Vec<_> = args.iter().map(String::as_str).collect();
    let output =
        super::run_git_bounded_index(root, &refs, DIFF_METADATA_MAX_BYTES, index.as_ref())?;
    ensure!(
        output.status.success() && !output.truncated,
        "Could not resolve file change"
    );
    let mut fields = std::str::from_utf8(&output.stdout)?.split_terminator('\0');
    let row = fields.next().context("No matching change")?;
    let status = row
        .split_ascii_whitespace()
        .next_back()
        .context("Missing change type")?;
    let change_type = match status {
        "A" => Change::New,
        "D" => Change::Deleted,
        "R100" => Change::RenamePure,
        s if s.starts_with('R') => Change::RenameChanged,
        "M" | "T" => Change::Change,
        _ => anyhow::bail!("Unsupported file change"),
    };
    let old_path = fields.next().context("Missing old path")?;
    let new_path = if status.starts_with('R') {
        fields.next().context("Missing new path")?
    } else {
        old_path
    };
    ensure!(
        fields.next().is_none()
            && change_type == input.change_type
            && old_path == input.old_path
            && new_path == input.new_path,
        "File change does not match the comparison"
    );
    let (old, new) = blob_ids(row).context("Cannot expand a submodule")?;
    Ok(cgear_contracts::ReviewDiffFileContentsResult {
        old_contents: read_review_blob(root, old)?,
        new_contents: if matches!(input.scope, GitDiffScope::Unstaged | GitDiffScope::Working)
            && change_type != Change::Deleted
            && (index.is_some() || new.bytes().all(|b| b == b'0'))
        {
            ensure!(
                row.split_ascii_whitespace()
                    .nth(1)
                    .is_some_and(|mode| mode.starts_with("100")),
                "Only regular working tree files can be expanded"
            );
            read_review_worktree(root, new_path)?
        } else {
            read_review_blob(root, new)?
        },
    })
}

fn read_review_worktree(root: &Path, path: &str) -> Result<String> {
    let resolved = super::resolve_safe_path(root, path)?;
    ensure!(resolved.is_file(), "Expected a regular working tree file");
    #[cfg(target_os = "linux")]
    let file = {
        use rustix::fs::{Mode, OFlags, ResolveFlags, openat2};
        let dir = std::fs::File::open(root)?;
        std::fs::File::from(openat2(
            &dir,
            path,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
        )?)
    };
    #[cfg(not(target_os = "linux"))]
    let file = std::fs::File::open(resolved)?;
    ensure!(
        file.metadata()?.is_file(),
        "Expected a regular working tree file"
    );
    let (bytes, truncated) = super::read_bounded_stdout(file, super::MAX_FILE_PATCH_BYTES)?;
    ensure!(!truncated, "Cannot expand a file larger than 1 MiB");
    ensure!(!bytes.contains(&0), "Cannot expand a binary file");
    let text = String::from_utf8(bytes).context("Cannot expand non-UTF-8 text")?;
    if text.contains("$Id:") && uses_git_ident(root, path)? {
        return Ok(collapse_ident(&text));
    }
    Ok(text)
}

// Git prints canonical Id keywords in patches. A literal ident=set looks
// identical to boolean ident in check-attr, so confirm with a disposable probe.
fn uses_git_ident(root: &Path, path: &str) -> Result<bool> {
    use std::io::Write;
    use std::process::Stdio;
    let attrs = run_git_bounded(
        root,
        &["check-attr", "-z", "ident", "filter", "--", path],
        65536,
    )?;
    let fields: Vec<_> = attrs.stdout.split(|b| *b == 0).collect();
    if !attrs.status.success()
        || attrs.truncated
        || fields.get(2).copied() != Some(b"set")
        || fields.get(5).copied() != Some(b"unspecified")
    {
        return Ok(false);
    }
    let filters = run_git_bounded(
        root,
        &[
            "config",
            "--name-only",
            "--get-regexp",
            r"^filter\.unspecified\.",
        ],
        1024,
    )?;
    if filters.status.code() != Some(1) || !filters.stdout.is_empty() {
        return Ok(false);
    }
    let probe = |value: &str| -> Result<Vec<u8>> {
        let mut child = super::git_base_command(root)
            .args(["hash-object", "--stdin", &format!("--path={path}")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let sent = child
            .stdin
            .take()
            .context("Missing Git stdin")?
            .write_all(value.as_bytes());
        let output = child.wait_with_output()?;
        sent?;
        ensure!(
            output.status.success(),
            "Failed to check Git ident conversion"
        );
        Ok(output.stdout)
    };
    Ok(probe("$Id: probe $")? == probe("$Id$")?)
}

fn collapse_ident(mut input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    while let Some((prefix, rest)) = input.split_once("$Id:") {
        output.push_str(prefix);
        if let Some(end) = rest.find(['$', '\n'])
            && rest.as_bytes()[end] == b'$'
        {
            output.push_str("$Id$");
            input = &rest[end + 1..];
        } else {
            output.push_str("$Id:");
            input = rest;
        }
    }
    output.push_str(input);
    output
}
