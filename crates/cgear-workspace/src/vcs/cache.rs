//! Bounded, `inotify`-invalidated caches for `git_status` and `git_list_branches_paged`.
//!
//! Mirrors the safety model of `filesystem::EntryIndexCache`:
//! - Watch-before-read ordering so concurrent edits always emit an event after watches exist.
//! - Bounded root count (`MAX_CACHED_VCS_ROOTS = 8`) with LRU eviction.
//! - Short TTL safety net (`VCS_CACHE_TTL = 20s`).
//! - Bounded watch count (`MAX_VCS_WATCHES_PER_ROOT = 2_048`); overflow falls back to non-caching.
//! - Monotonic generation counter to prevent stale in-flight builds from populating the cache.
//! - Automatic non-caching fallback on non-Linux hosts or repositories with submodules/reftable.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use cgear_contracts::{GitBranchInfo, GitStatusSnapshot};

use super::fast_refs::{FastLookup, RepoLayout, discover_layout};

const MAX_CACHED_VCS_ROOTS: usize = 8;
const VCS_CACHE_TTL: Duration = Duration::from_secs(20);
#[cfg(target_os = "linux")]
const MAX_VCS_WATCHES_PER_ROOT: usize = 2_048;

#[derive(Debug, Clone)]
pub(super) struct RawBranchEntry {
    pub(super) info: GitBranchInfo,
    pub(super) last_commit: i64,
}

#[derive(Debug, Clone)]
pub(super) struct RawBranchesSnapshot {
    pub(super) refs_revision: u64,
    pub(super) is_repo: bool,
    pub(super) has_primary_remote: bool,
    pub(super) is_at_repository_root: Option<bool>,
    pub(super) current: Option<String>,
    pub(super) locals: Vec<RawBranchEntry>,
    pub(super) remotes: Vec<RawBranchEntry>,
}

struct CachedStatus {
    snapshot: Arc<GitStatusSnapshot>,
    common_dir: PathBuf,
    built_at: Instant,
    #[cfg(target_os = "linux")]
    watcher: Option<VcsWatcher>,
}

struct CachedBranches {
    snapshot: Arc<RawBranchesSnapshot>,
    common_dir: PathBuf,
    built_at: Instant,
    #[cfg(target_os = "linux")]
    watcher: Option<VcsWatcher>,
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatchKind {
    GitDir,
    GitInfoDir,
    RefsDir,
    WorktreesDir,
    WorktreeDir,
    OperationDir,
}

#[cfg(target_os = "linux")]
struct VcsWatcher {
    fd: std::os::fd::OwnedFd,
    watch_count: usize,
    kinds: HashMap<i32, WatchKind>,
    watch_worktree_files: bool,
    watched_wt_dirs: HashSet<PathBuf>,
}

#[cfg(target_os = "linux")]
impl VcsWatcher {
    fn new(watch_worktree_files: bool) -> Option<Self> {
        use rustix::fs::inotify::{self, CreateFlags};
        let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK).ok()?;
        Some(Self {
            fd,
            watch_count: 0,
            kinds: HashMap::new(),
            watch_worktree_files,
            watched_wt_dirs: HashSet::new(),
        })
    }

    fn add_dir(&mut self, dir: &Path, kind: WatchKind) -> bool {
        use rustix::fs::inotify::{self, WatchFlags as Watch};
        if self.watch_count >= MAX_VCS_WATCHES_PER_ROOT {
            return false;
        }
        let mask = match kind {
            WatchKind::WorktreeDir => {
                Watch::ONLYDIR
                    | Watch::CREATE
                    | Watch::DELETE
                    | Watch::MOVE
                    | Watch::CLOSE_WRITE
                    | Watch::MODIFY
                    | Watch::ATTRIB
                    | Watch::DELETE_SELF
                    | Watch::MOVE_SELF
            }
            WatchKind::GitDir
            | WatchKind::GitInfoDir
            | WatchKind::RefsDir
            | WatchKind::WorktreesDir
            | WatchKind::OperationDir => {
                Watch::ONLYDIR
                    | Watch::CREATE
                    | Watch::DELETE
                    | Watch::MOVE
                    | Watch::CLOSE_WRITE
                    | Watch::MODIFY
                    | Watch::DELETE_SELF
                    | Watch::MOVE_SELF
            }
        };
        match inotify::add_watch(&self.fd, dir, mask) {
            Ok(wd) => {
                // `inotify_add_watch` returns the same wd when re-watching the same inode.
                if self.kinds.insert(wd, kind).is_none() {
                    self.watch_count += 1;
                }
                true
            }
            Err(_) => false,
        }
    }

    fn watch_refs_recursive(&mut self, dir: &Path) -> bool {
        if !dir.is_dir() {
            return true;
        }
        if !self.add_dir(dir, WatchKind::RefsDir) {
            return false;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return false;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            let Ok(ft) = entry.file_type() else {
                return false;
            };
            if ft.is_dir() && !self.watch_refs_recursive(&entry.path()) {
                return false;
            }
        }
        true
    }

    fn watch_git_metadata(&mut self, layout: &RepoLayout) -> bool {
        let mut dirs = vec![layout.git_dir.clone()];
        if layout.common_dir != layout.git_dir {
            dirs.push(layout.common_dir.clone());
        }
        for dir in &dirs {
            if !self.add_dir(dir, WatchKind::GitDir) {
                return false;
            }
            let info = dir.join("info");
            if info.is_dir() && !self.add_dir(&info, WatchKind::GitInfoDir) {
                return false;
            }
            for op in ["rebase-merge", "rebase-apply"] {
                let op_dir = dir.join(op);
                if op_dir.is_dir() && !self.add_dir(&op_dir, WatchKind::OperationDir) {
                    return false;
                }
            }
        }
        let refs_dir = layout.common_dir.join("refs");
        if refs_dir.is_dir() {
            if !self.add_dir(&refs_dir, WatchKind::RefsDir) {
                return false;
            }
            for sub in ["heads", "remotes"] {
                let sub_dir = refs_dir.join(sub);
                if sub_dir.is_dir() && !self.watch_refs_recursive(&sub_dir) {
                    return false;
                }
            }
        }
        let worktrees_dir = layout.common_dir.join("worktrees");
        if worktrees_dir.is_dir() {
            if !self.add_dir(&worktrees_dir, WatchKind::WorktreesDir) {
                return false;
            }
            let Ok(entries) = fs::read_dir(&worktrees_dir) else {
                return false;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    return false;
                };
                let Ok(ft) = entry.file_type() else {
                    return false;
                };
                if ft.is_dir() {
                    let wt_git = entry.path();
                    if !self.add_dir(&wt_git, WatchKind::GitDir) {
                        return false;
                    }
                    for op in ["rebase-merge", "rebase-apply"] {
                        let op_dir = wt_git.join(op);
                        if op_dir.is_dir() && !self.add_dir(&op_dir, WatchKind::OperationDir) {
                            return false;
                        }
                    }
                }
            }
        }
        true
    }

    fn watch_worktree(&mut self, layout: &RepoLayout) -> bool {
        use crate::filesystem::{IgnoreLayer, IgnoreLayerKind, decide_ignored, read_ignore_rules};

        // Bail out on submodules so dirty submodule state can never be served stale.
        if layout.toplevel.join(".gitmodules").exists()
            || layout.common_dir.join("modules").is_dir()
        {
            return false;
        }

        let mut layers = Vec::new();
        let exclude_path = layout.common_dir.join("info").join("exclude");
        if let Some(rules) = read_ignore_rules(&exclude_path)
            && !rules.is_empty()
        {
            layers.push(IgnoreLayer::new(
                String::new(),
                IgnoreLayerKind::GitInfoExclude,
                rules,
            ));
        }

        let mut rel_buf = String::new();
        fn walk(
            watcher: &mut VcsWatcher,
            dir: &Path,
            rel_buf: &mut String,
            depth: usize,
            layers: &mut Vec<IgnoreLayer>,
        ) -> bool {
            if !watcher.add_dir(dir, WatchKind::WorktreeDir) {
                return false;
            }
            watcher.watched_wt_dirs.insert(dir.to_path_buf());
            let Ok(read_dir) = fs::read_dir(dir) else {
                return false;
            };
            let mut subdirs = Vec::new();
            let mut has_gitignore = false;
            let mut has_dot_git = false;
            for entry in read_dir {
                let Ok(entry) = entry else {
                    return false;
                };
                let fname = entry.file_name();
                if fname == ".git" {
                    has_dot_git = true;
                    continue;
                }
                if fname == ".gitignore" {
                    has_gitignore = true;
                    continue;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_dir() && !ft.is_symlink() {
                    subdirs.push(fname);
                }
            }
            // Nested repositories / submodules change `git status` from inside `.git`.
            if depth > 0 && has_dot_git {
                return false;
            }
            let layer_count = layers.len();
            if has_gitignore
                && let Some(rules) = read_ignore_rules(&dir.join(".gitignore"))
                && !rules.is_empty()
            {
                layers.push(IgnoreLayer::new(
                    rel_buf.clone(),
                    IgnoreLayerKind::GitIgnore,
                    rules,
                ));
            }
            let prefix_len = rel_buf.len();
            let mut ok = true;
            for fname in subdirs {
                let name = fname.to_string_lossy();
                if prefix_len > 0 {
                    rel_buf.push('/');
                }
                rel_buf.push_str(&name);
                let ignored = decide_ignored(rel_buf, true, layers);
                if !ignored && !walk(watcher, &dir.join(&fname), rel_buf, depth + 1, layers) {
                    ok = false;
                }
                rel_buf.truncate(prefix_len);
                if !ok {
                    break;
                }
            }
            layers.truncate(layer_count);
            ok
        }

        walk(self, &layout.toplevel, &mut rel_buf, 0, &mut layers)
    }

    fn git_dir_event_is_dirty(&self, name: &[u8]) -> bool {
        if self.watch_worktree_files {
            if matches!(
                name,
                b"HEAD"
                    | b"HEAD.lock"
                    | b"index"
                    | b"index.lock"
                    | b"MERGE_HEAD"
                    | b"REBASE_HEAD"
                    | b"CHERRY_PICK_HEAD"
                    | b"REVERT_HEAD"
                    | b"AUTO_MERGE"
                    | b"SQUASH_MSG"
                    | b"BISECT_START"
                    | b"config"
                    | b"config.lock"
                    | b"config.worktree"
                    | b"packed-refs"
                    | b"packed-refs.lock"
                    | b"packed-refs.new"
                    | b"commondir"
                    | b"reftable"
                    | b"refs"
                    | b"worktrees"
                    | b"info"
                    | b"rebase-merge"
                    | b"rebase-apply"
                    | b"gitdir"
            ) {
                return true;
            }
            false
        } else {
            matches!(
                name,
                b"HEAD"
                    | b"HEAD.lock"
                    | b"BISECT_START"
                    | b"config"
                    | b"config.lock"
                    | b"config.worktree"
                    | b"packed-refs"
                    | b"packed-refs.lock"
                    | b"packed-refs.new"
                    | b"commondir"
                    | b"reftable"
                    | b"refs"
                    | b"worktrees"
                    | b"rebase-merge"
                    | b"rebase-apply"
                    | b"gitdir"
            )
        }
    }

    /// Non-blockingly drains queued inotify events. Returns `true` if any relevant change,
    /// self-move/delete, or queue overflow occurred.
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
                        match self.kinds.get(&event.wd()) {
                            Some(WatchKind::WorktreeDir) => return true,
                            Some(WatchKind::RefsDir)
                            | Some(WatchKind::WorktreesDir)
                            | Some(WatchKind::OperationDir) => return true,
                            Some(WatchKind::GitInfoDir) => {
                                if self.watch_worktree_files && name == b"exclude" {
                                    return true;
                                }
                            }
                            Some(WatchKind::GitDir) => {
                                // Ignore creation/write of transient lock files only for index?
                                // Actually invalidating on *.lock DELETE/MOVED_FROM or target file
                                // writes is exact and avoids self-churn when another reader probes.
                                let is_lock = name.ends_with(b".lock");
                                if is_lock {
                                    if mask.intersects(Event::DELETE | Event::MOVED_FROM)
                                        && self.git_dir_event_is_dirty(name)
                                    {
                                        return true;
                                    }
                                } else if self.git_dir_event_is_dirty(name) {
                                    return true;
                                }
                            }
                            None => return true,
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

#[cfg(target_os = "linux")]
fn open_watcher(layout: &RepoLayout, watch_worktree_files: bool) -> Option<VcsWatcher> {
    let mut watcher = VcsWatcher::new(watch_worktree_files)?;
    if !watcher.watch_git_metadata(layout) {
        return None;
    }
    if watch_worktree_files && !watcher.watch_worktree(layout) {
        return None;
    }
    Some(watcher)
}

#[cfg(not(target_os = "linux"))]
fn open_watcher(_layout: &RepoLayout, _watch_worktree_files: bool) -> Option<()> {
    None
}

struct StatusCacheState {
    entries: HashMap<PathBuf, CachedStatus>,
    last_used: HashMap<PathBuf, Instant>,
    generation: u64,
}

struct BranchesCacheState {
    entries: HashMap<PathBuf, CachedBranches>,
    last_used: HashMap<PathBuf, Instant>,
    generation: u64,
}

fn status_cache() -> &'static Mutex<StatusCacheState> {
    static CACHE: OnceLock<Mutex<StatusCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(StatusCacheState {
            entries: HashMap::new(),
            last_used: HashMap::new(),
            generation: 0,
        })
    })
}

fn branches_cache() -> &'static Mutex<BranchesCacheState> {
    static CACHE: OnceLock<Mutex<BranchesCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(BranchesCacheState {
            entries: HashMap::new(),
            last_used: HashMap::new(),
            generation: 0,
        })
    })
}

fn evict_lru<V>(entries: &mut HashMap<PathBuf, V>, last_used: &mut HashMap<PathBuf, Instant>, incoming: &Path) {
    if !entries.contains_key(incoming)
        && entries.len() >= MAX_CACHED_VCS_ROOTS
        && let Some(lru_key) = last_used
            .iter()
            .min_by_key(|(_, ts)| **ts)
            .map(|(k, _)| k.clone())
    {
        entries.remove(&lru_key);
        last_used.remove(&lru_key);
    }
}

fn canonical_key(root: &Path) -> Option<PathBuf> {
    fs::canonicalize(root).ok()
}

/// Immediately invalidate cached `status` and `branches` entries for `root` (and any linked
/// worktrees sharing its `common_dir` for `branches`).
pub(crate) fn invalidate_vcs_cache(root: &Path) {
    let key = canonical_key(root);
    let common_dir = match discover_layout(root) {
        FastLookup::Value(Some(layout)) => Some(layout.common_dir),
        _ => None,
    };

    if let Ok(mut cache) = status_cache().lock() {
        if let Some(ref key) = key {
            cache.entries.remove(key);
            cache.last_used.remove(key);
        }
        if let Some(ref common) = common_dir {
            let stale: Vec<PathBuf> = cache
                .entries
                .iter()
                .filter(|(_, entry)| entry.common_dir == *common)
                .map(|(k, _)| k.clone())
                .collect();
            for k in stale {
                cache.entries.remove(&k);
                cache.last_used.remove(&k);
            }
        }
        cache.generation = cache.generation.wrapping_add(1);
    }

    if let Ok(mut cache) = branches_cache().lock() {
        if let Some(ref key) = key {
            cache.entries.remove(key);
            cache.last_used.remove(key);
        }
        if let Some(ref common) = common_dir {
            let stale: Vec<PathBuf> = cache
                .entries
                .iter()
                .filter(|(_, entry)| entry.common_dir == *common)
                .map(|(k, _)| k.clone())
                .collect();
            for k in stale {
                cache.entries.remove(&k);
                cache.last_used.remove(&k);
            }
        }
        cache.generation = cache.generation.wrapping_add(1);
    }
}

/// Look up or build a cached `GitStatusSnapshot` using watch-before-read `inotify` invalidation.
pub(super) fn get_or_build_status<F>(root: &Path, build: F) -> anyhow::Result<GitStatusSnapshot>
where
    F: FnOnce(&Path, Option<RepoLayout>) -> anyhow::Result<GitStatusSnapshot>,
{
    let Some(key) = canonical_key(root) else {
        return build(root, None);
    };
    let gen_before = {
        let Ok(mut cache) = status_cache().lock() else {
            return build(&key, None);
        };
        if let Some(existing) = cache.entries.get(&key) {
            let expired = existing.built_at.elapsed() >= VCS_CACHE_TTL;
            #[cfg(target_os = "linux")]
            let dirty = existing.watcher.as_ref().is_none_or(VcsWatcher::take_dirty);
            #[cfg(not(target_os = "linux"))]
            let dirty = true;
            if !expired && !dirty {
                let cloned = (*existing.snapshot).clone();
                cache.last_used.insert(key.clone(), Instant::now());
                return Ok(cloned);
            }
            cache.entries.remove(&key);
            cache.last_used.remove(&key);
        }
        cache.generation
    };

    // Always register inotify watches BEFORE calling `build()` so concurrent mutations emit
    // events after the watches are active.
    let layout = match discover_layout(&key) {
        FastLookup::Value(Some(layout)) => Some(layout),
        _ => None,
    };
    #[cfg(target_os = "linux")]
    let watcher: Option<VcsWatcher> = layout.as_ref().and_then(|l| open_watcher(l, true));
    #[cfg(not(target_os = "linux"))]
    let watcher: Option<()> = {
        let _ = open_watcher;
        None
    };

    let built = build(&key, layout.clone())?;

    #[cfg(target_os = "linux")]
    let cache_entry = layout.zip(watcher).and_then(|(l, w)| {
        // Guard against force-added tracked files living under `.gitignore`-d directories.
        let all_entries_watched = built.entries.iter().all(|entry| {
            let full = l.toplevel.join(&entry.path);
            let Some(parent) = full.parent() else {
                return false;
            };
            w.watched_wt_dirs.contains(parent)
        });
        if all_entries_watched {
            Some(CachedStatus {
                snapshot: Arc::new(built.clone()),
                common_dir: l.common_dir,
                built_at: Instant::now(),
                watcher: Some(w),
            })
        } else {
            None
        }
    });
    #[cfg(not(target_os = "linux"))]
    let cache_entry: Option<CachedStatus> = {
        let _ = (layout, watcher);
        None
    };

    if let Some(entry) = cache_entry
        && let Ok(mut cache) = status_cache().lock()
        && cache.generation == gen_before
    {
        let StatusCacheState {
            entries, last_used, ..
        } = &mut *cache;
        evict_lru(entries, last_used, &key);
        let now = Instant::now();
        entries.insert(key.clone(), entry);
        last_used.insert(key, now);
    }

    Ok(built)
}

/// Look up or build a cached `RawBranchesSnapshot` using watch-before-read `inotify` invalidation.
/// When `refresh` is `true`, bypasses any cached entry and updates the cache with the fresh read.
pub(super) fn get_or_build_branches<F>(
    root: &Path,
    refresh: bool,
    build: F,
) -> Result<Arc<RawBranchesSnapshot>, cgear_contracts::WorkspaceBackendError>
where
    F: FnOnce(&Path, FastLookup<Option<RepoLayout>>) -> Result<RawBranchesSnapshot, cgear_contracts::WorkspaceBackendError>,
{
    let Some(key) = canonical_key(root) else {
        return build(root, FastLookup::Fallback).map(Arc::new);
    };
    let gen_before = {
        let Ok(mut cache) = branches_cache().lock() else {
            return build(&key, FastLookup::Fallback).map(Arc::new);
        };
        if !refresh && let Some(existing) = cache.entries.get(&key) {
            let expired = existing.built_at.elapsed() >= VCS_CACHE_TTL;
            #[cfg(target_os = "linux")]
            let dirty = existing.watcher.as_ref().is_none_or(VcsWatcher::take_dirty);
            #[cfg(not(target_os = "linux"))]
            let dirty = true;
            if !expired && !dirty {
                let cloned = Arc::clone(&existing.snapshot);
                cache.last_used.insert(key.clone(), Instant::now());
                return Ok(cloned);
            }
            cache.entries.remove(&key);
            cache.last_used.remove(&key);
        } else if refresh {
            cache.entries.remove(&key);
            cache.last_used.remove(&key);
            cache.generation = cache.generation.wrapping_add(1);
        }
        cache.generation
    };

    // Always register inotify watches BEFORE calling `build()`.
    let layout_lookup = discover_layout(&key);
    let layout = match &layout_lookup {
        FastLookup::Value(Some(layout)) => Some(layout.clone()),
        _ => None,
    };
    #[cfg(target_os = "linux")]
    let watcher = layout.as_ref().and_then(|l| open_watcher(l, false));
    #[cfg(not(target_os = "linux"))]
    let watcher: Option<()> = {
        let _ = open_watcher;
        None
    };

    let built = Arc::new(build(&key, layout_lookup)?);

    #[cfg(target_os = "linux")]
    let cache_entry = layout.zip(watcher).map(|(l, w)| CachedBranches {
        snapshot: Arc::clone(&built),
        common_dir: l.common_dir,
        built_at: Instant::now(),
        watcher: Some(w),
    });
    #[cfg(not(target_os = "linux"))]
    let cache_entry: Option<CachedBranches> = {
        let _ = (layout, watcher);
        None
    };

    if let Some(entry) = cache_entry
        && let Ok(mut cache) = branches_cache().lock()
        && cache.generation == gen_before
    {
        let BranchesCacheState {
            entries, last_used, ..
        } = &mut *cache;
        evict_lru(entries, last_used, &key);
        let now = Instant::now();
        entries.insert(key.clone(), entry);
        last_used.insert(key, now);
    }

    Ok(built)
}

#[cfg(test)]
#[allow(dead_code)]
pub(super) fn tracked_roots_count() -> (usize, usize) {
    let st = status_cache().lock().map(|c| c.entries.len()).unwrap_or(0);
    let br = branches_cache().lock().map(|c| c.entries.len()).unwrap_or(0);
    (st, br)
}
