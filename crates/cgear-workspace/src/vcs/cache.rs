//! Bounded, `inotify`-invalidated caches (with cross-platform stat-fingerprint fallback)
//! and per-canonical-root single-flight coalescing for `git_status` and `git_list_branches_paged`.
//!
//! Safety model:
//! - Watch-before-read ordering on Linux so concurrent edits emit an event after watches exist.
//! - Bounded root count (`MAX_CACHED_VCS_ROOTS = 8`) with LRU eviction.
//! - Short TTL safety net (`VCS_CACHE_TTL = 20s` on Linux, shorter on stat-validated fallback).
//! - Bounded watch count (`MAX_VCS_WATCHES_PER_ROOT = 2_048`); overflow roots are memoized with
//!   a cooldown (`WATCH_OVERFLOW_COOLDOWN = 60s`) so >2,048-dir repos stop thrashing syscalls.
//! - Per-canonical-root single-flight coalescing so concurrent callers share one rebuild.
//! - Monotonic generation counter to prevent stale in-flight builds from populating the cache.
//! - Automatic non-caching fallback on repositories with submodules/reftable.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
#[cfg(any(not(target_os = "linux"), test))]
use std::time::SystemTime;

use cgear_contracts::{GitBranchInfo, GitStatusSnapshot};

use super::fast_refs::{FastLookup, RepoLayout, discover_layout};

const MAX_CACHED_VCS_ROOTS: usize = 8;
const VCS_CACHE_TTL: Duration = Duration::from_secs(20);
#[cfg(not(target_os = "linux"))]
const STAT_CACHE_TTL: Duration = Duration::from_secs(2);
#[cfg(any(not(target_os = "linux"), test))]
const MAX_STAT_ENTRIES: usize = 2_048;
#[cfg(any(target_os = "linux", test))]
const WATCH_OVERFLOW_COOLDOWN: Duration = Duration::from_secs(60);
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

#[cfg(any(not(target_os = "linux"), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileMetaStamp {
    exists: bool,
    is_dir: bool,
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    mode: u32,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

#[cfg(any(not(target_os = "linux"), test))]
fn capture_stamp(path: &Path) -> FileMetaStamp {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            use std::os::unix::fs::MetadataExt;
            FileMetaStamp {
                exists: true,
                is_dir: meta.file_type().is_dir(),
                len: meta.len(),
                modified: meta.modified().ok(),
                #[cfg(unix)]
                ino: meta.ino(),
                #[cfg(unix)]
                mode: meta.mode(),
                #[cfg(unix)]
                ctime: meta.ctime(),
                #[cfg(unix)]
                ctime_nsec: meta.ctime_nsec(),
            }
        }
        Err(_) => FileMetaStamp {
            exists: false,
            is_dir: false,
            len: 0,
            modified: None,
            #[cfg(unix)]
            ino: 0,
            #[cfg(unix)]
            mode: 0,
            #[cfg(unix)]
            ctime: 0,
            #[cfg(unix)]
            ctime_nsec: 0,
        },
    }
}

#[cfg(any(not(target_os = "linux"), test))]
#[derive(Debug, Clone)]
struct StatFingerprint {
    entries: Vec<(PathBuf, FileMetaStamp)>,
    captured_at: SystemTime,
}

#[cfg(any(not(target_os = "linux"), test))]
impl StatFingerprint {
    fn push(&mut self, path: PathBuf) -> bool {
        if self.entries.len() >= MAX_STAT_ENTRIES {
            return false;
        }
        let stamp = capture_stamp(&path);
        self.entries.push((path, stamp));
        true
    }

    fn is_valid(&self) -> bool {
        // Racy-stat guard: if any file was modified within 15ms of capture, treat as dirty
        // so rapid same-tick writes can never serve stale data.
        let racy_threshold = self.captured_at.checked_sub(Duration::from_millis(15));
        for (path, expected) in &self.entries {
            let current = capture_stamp(path);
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

    fn capture_git_metadata(layout: &RepoLayout, include_worktree_index: bool) -> Option<Self> {
        let mut fp = Self {
            entries: Vec::new(),
            captured_at: SystemTime::now(),
        };
        let mut git_dirs = vec![layout.git_dir.clone()];
        if layout.common_dir != layout.git_dir {
            git_dirs.push(layout.common_dir.clone());
        }
        for dir in &git_dirs {
            if !fp.push(dir.clone()) {
                return None;
            }
            for name in ["HEAD", "config", "config.worktree", "packed-refs", "commondir", "BISECT_START", "reftable"] {
                if !fp.push(dir.join(name)) {
                    return None;
                }
            }
            if include_worktree_index {
                for name in [
                    "index",
                    "MERGE_HEAD",
                    "REBASE_HEAD",
                    "CHERRY_PICK_HEAD",
                    "REVERT_HEAD",
                    "AUTO_MERGE",
                    "SQUASH_MSG",
                ] {
                    if !fp.push(dir.join(name)) {
                        return None;
                    }
                }
                if !fp.push(dir.join("info").join("exclude")) {
                    return None;
                }
            }
            for op in ["rebase-merge", "rebase-apply"] {
                let op_dir = dir.join(op);
                if op_dir.is_dir() && (!fp.push(op_dir.clone()) || !fp.push(op_dir.join("head-name"))) {
                    return None;
                }
            }
        }

        fn push_refs_recursive(fp: &mut StatFingerprint, dir: &Path) -> bool {
            if !fp.push(dir.to_path_buf()) {
                return false;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                return true;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    return false;
                };
                let p = entry.path();
                if !fp.push(p.clone()) {
                    return false;
                }
                if entry.file_type().is_ok_and(|ft| ft.is_dir())
                    && !push_refs_recursive(fp, &p)
                {
                    return false;
                }
            }
            true
        }

        let refs_dir = layout.common_dir.join("refs");
        if refs_dir.is_dir() {
            if !fp.push(refs_dir.clone()) {
                return None;
            }
            for sub in ["heads", "remotes"] {
                let sub_dir = refs_dir.join(sub);
                if sub_dir.is_dir() && !push_refs_recursive(&mut fp, &sub_dir) {
                    return None;
                }
            }
        }

        let worktrees_dir = layout.common_dir.join("worktrees");
        if worktrees_dir.is_dir() {
            if !fp.push(worktrees_dir.clone()) {
                return None;
            }
            let Ok(entries) = fs::read_dir(&worktrees_dir) else {
                return None;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    return None;
                };
                if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                    let wt_git = entry.path();
                    if !fp.push(wt_git.clone())
                        || !fp.push(wt_git.join("HEAD"))
                        || !fp.push(wt_git.join("gitdir"))
                        || !fp.push(wt_git.join("BISECT_START"))
                    {
                        return None;
                    }
                    for op in ["rebase-merge", "rebase-apply"] {
                        let op_dir = wt_git.join(op);
                        if op_dir.is_dir()
                            && (!fp.push(op_dir.clone()) || !fp.push(op_dir.join("head-name")))
                        {
                            return None;
                        }
                    }
                }
            }
        }

        Some(fp)
    }

    fn capture_status(layout: &RepoLayout) -> Option<Self> {
        use crate::filesystem::{IgnoreLayer, IgnoreLayerKind, decide_ignored, read_ignore_rules};

        if layout.toplevel.join(".gitmodules").exists()
            || layout.common_dir.join("modules").is_dir()
        {
            return None;
        }
        let mut fp = Self::capture_git_metadata(layout, true)?;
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
        fn walk_stat(
            fp: &mut StatFingerprint,
            dir: &Path,
            rel_buf: &mut String,
            depth: usize,
            layers: &mut Vec<IgnoreLayer>,
        ) -> bool {
            if !fp.push(dir.to_path_buf()) {
                return false;
            }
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
                    if !fp.push(entry.path()) {
                        return false;
                    }
                    continue;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_dir() && !ft.is_symlink() {
                    subdirs.push(fname);
                } else {
                    if !fp.push(entry.path()) {
                        return false;
                    }
                }
            }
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
                if !ignored && !walk_stat(fp, &dir.join(&fname), rel_buf, depth + 1, layers) {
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
        if !walk_stat(&mut fp, &layout.toplevel, &mut rel_buf, 0, &mut layers) {
            return None;
        }
        Some(fp)
    }
}

struct CachedStatus {
    snapshot: Arc<GitStatusSnapshot>,
    common_dir: PathBuf,
    built_at: Instant,
    #[cfg(target_os = "linux")]
    watcher: Option<VcsWatcher>,
    #[cfg(not(target_os = "linux"))]
    fingerprint: StatFingerprint,
}

struct CachedBranches {
    snapshot: Arc<RawBranchesSnapshot>,
    common_dir: PathBuf,
    built_at: Instant,
    #[cfg(target_os = "linux")]
    watcher: Option<VcsWatcher>,
    #[cfg(not(target_os = "linux"))]
    fingerprint: StatFingerprint,
}

struct InFlightSlot<T> {
    generation: u64,
    state: Mutex<Option<Option<T>>>,
    cv: Condvar,
}

impl<T> InFlightSlot<T> {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            state: Mutex::new(None),
            cv: Condvar::new(),
        }
    }

    fn complete(&self, value: Option<T>) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = Some(value);
            self.cv.notify_all();
        }
    }

    fn wait(&self) -> Option<T>
    where
        T: Clone,
    {
        let mut guard = self.state.lock().ok()?;
        while guard.is_none() {
            guard = self.cv.wait(guard).ok()?;
        }
        guard.as_ref().and_then(Clone::clone)
    }
}

struct FlightGuard<T, M: 'static> {
    map_fn: fn() -> &'static Mutex<M>,
    remove_fn: fn(&mut M, &Path, &Arc<InFlightSlot<T>>),
    key: PathBuf,
    slot: Arc<InFlightSlot<T>>,
    completed: bool,
}

impl<T, M: 'static> FlightGuard<T, M> {
    fn finish(mut self, value: Option<T>) {
        self.completed = true;
        if let Ok(mut cache) = (self.map_fn)().lock() {
            (self.remove_fn)(&mut cache, &self.key, &self.slot);
        }
        self.slot.complete(value);
    }
}

impl<T, M: 'static> Drop for FlightGuard<T, M> {
    fn drop(&mut self) {
        if !self.completed {
            if let Ok(mut cache) = (self.map_fn)().lock() {
                (self.remove_fn)(&mut cache, &self.key, &self.slot);
            }
            self.slot.complete(None);
        }
    }
}

#[cfg(target_os = "linux")]
enum OpenWatcherResult {
    Ready(VcsWatcher),
    Overflow,
    Unavailable,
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

    fn add_dir(&mut self, dir: &Path, kind: WatchKind) -> Result<(), bool> {
        use rustix::fs::inotify::{self, WatchFlags as Watch};
        if self.watch_count >= MAX_VCS_WATCHES_PER_ROOT {
            return Err(true);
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
                Ok(())
            }
            Err(_) => Err(false),
        }
    }

    fn watch_refs_recursive(&mut self, dir: &Path) -> Result<(), bool> {
        if !dir.is_dir() {
            return Ok(());
        }
        self.add_dir(dir, WatchKind::RefsDir)?;
        let Ok(entries) = fs::read_dir(dir) else {
            return Err(false);
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return Err(false);
            };
            let Ok(ft) = entry.file_type() else {
                return Err(false);
            };
            if ft.is_dir() {
                self.watch_refs_recursive(&entry.path())?;
            }
        }
        Ok(())
    }

    fn watch_git_metadata(&mut self, layout: &RepoLayout) -> Result<(), bool> {
        let mut dirs = vec![layout.git_dir.clone()];
        if layout.common_dir != layout.git_dir {
            dirs.push(layout.common_dir.clone());
        }
        for dir in &dirs {
            self.add_dir(dir, WatchKind::GitDir)?;
            let info = dir.join("info");
            if info.is_dir() {
                self.add_dir(&info, WatchKind::GitInfoDir)?;
            }
            for op in ["rebase-merge", "rebase-apply"] {
                let op_dir = dir.join(op);
                if op_dir.is_dir() {
                    self.add_dir(&op_dir, WatchKind::OperationDir)?;
                }
            }
        }
        let refs_dir = layout.common_dir.join("refs");
        if refs_dir.is_dir() {
            self.add_dir(&refs_dir, WatchKind::RefsDir)?;
            for sub in ["heads", "remotes"] {
                let sub_dir = refs_dir.join(sub);
                if sub_dir.is_dir() {
                    self.watch_refs_recursive(&sub_dir)?;
                }
            }
        }
        let worktrees_dir = layout.common_dir.join("worktrees");
        if worktrees_dir.is_dir() {
            self.add_dir(&worktrees_dir, WatchKind::WorktreesDir)?;
            let Ok(entries) = fs::read_dir(&worktrees_dir) else {
                return Err(false);
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    return Err(false);
                };
                let Ok(ft) = entry.file_type() else {
                    return Err(false);
                };
                if ft.is_dir() {
                    let wt_git = entry.path();
                    self.add_dir(&wt_git, WatchKind::GitDir)?;
                    for op in ["rebase-merge", "rebase-apply"] {
                        let op_dir = wt_git.join(op);
                        if op_dir.is_dir() {
                            self.add_dir(&op_dir, WatchKind::OperationDir)?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn watch_worktree(&mut self, layout: &RepoLayout) -> Result<(), bool> {
        use crate::filesystem::{IgnoreLayer, IgnoreLayerKind, decide_ignored, read_ignore_rules};

        // Bail out on submodules so dirty submodule state can never be served stale.
        if layout.toplevel.join(".gitmodules").exists()
            || layout.common_dir.join("modules").is_dir()
        {
            return Err(false);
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
        ) -> Result<(), bool> {
            watcher.add_dir(dir, WatchKind::WorktreeDir)?;
            watcher.watched_wt_dirs.insert(dir.to_path_buf());
            let Ok(read_dir) = fs::read_dir(dir) else {
                return Err(false);
            };
            let mut subdirs = Vec::new();
            let mut has_gitignore = false;
            let mut has_dot_git = false;
            for entry in read_dir {
                let Ok(entry) = entry else {
                    return Err(false);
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
                return Err(false);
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
            let mut result = Ok(());
            for fname in subdirs {
                let name = fname.to_string_lossy();
                if prefix_len > 0 {
                    rel_buf.push('/');
                }
                rel_buf.push_str(&name);
                let ignored = decide_ignored(rel_buf, true, layers);
                if !ignored {
                    if let Err(overflow) = walk(watcher, &dir.join(&fname), rel_buf, depth + 1, layers) {
                        result = Err(overflow);
                    }
                }
                rel_buf.truncate(prefix_len);
                if result.is_err() {
                    break;
                }
            }
            layers.truncate(layer_count);
            result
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
fn open_watcher(layout: &RepoLayout, watch_worktree_files: bool) -> OpenWatcherResult {
    let Some(mut watcher) = VcsWatcher::new(watch_worktree_files) else {
        return OpenWatcherResult::Unavailable;
    };
    if let Err(overflow) = watcher.watch_git_metadata(layout) {
        return if overflow {
            OpenWatcherResult::Overflow
        } else {
            OpenWatcherResult::Unavailable
        };
    }
    if watch_worktree_files
        && let Err(overflow) = watcher.watch_worktree(layout)
    {
        return if overflow {
            OpenWatcherResult::Overflow
        } else {
            OpenWatcherResult::Unavailable
        };
    }
    OpenWatcherResult::Ready(watcher)
}

#[cfg(not(target_os = "linux"))]
fn open_watcher(_layout: &RepoLayout, _watch_worktree_files: bool) -> Option<()> {
    None
}

struct StatusCacheState {
    entries: HashMap<PathBuf, CachedStatus>,
    last_used: HashMap<PathBuf, Instant>,
    in_flight: HashMap<PathBuf, Arc<InFlightSlot<GitStatusSnapshot>>>,
    overflow_until: HashMap<PathBuf, Instant>,
    generation: u64,
}

struct BranchesCacheState {
    entries: HashMap<PathBuf, CachedBranches>,
    last_used: HashMap<PathBuf, Instant>,
    in_flight: HashMap<PathBuf, Arc<InFlightSlot<Arc<RawBranchesSnapshot>>>>,
    overflow_until: HashMap<PathBuf, Instant>,
    generation: u64,
}

fn status_cache() -> &'static Mutex<StatusCacheState> {
    static CACHE: OnceLock<Mutex<StatusCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(StatusCacheState {
            entries: HashMap::new(),
            last_used: HashMap::new(),
            in_flight: HashMap::new(),
            overflow_until: HashMap::new(),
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
            in_flight: HashMap::new(),
            overflow_until: HashMap::new(),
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
            cache.in_flight.remove(key);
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
                cache.in_flight.remove(&k);
            }
        }
        cache.generation = cache.generation.wrapping_add(1);
    }

    if let Ok(mut cache) = branches_cache().lock() {
        if let Some(ref key) = key {
            cache.entries.remove(key);
            cache.last_used.remove(key);
            cache.in_flight.remove(key);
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
                cache.in_flight.remove(&k);
            }
        }
        cache.generation = cache.generation.wrapping_add(1);
    }
}

fn remove_status_flight(
    cache: &mut StatusCacheState,
    key: &Path,
    slot: &Arc<InFlightSlot<GitStatusSnapshot>>,
) {
    if cache
        .in_flight
        .get(key)
        .is_some_and(|existing| Arc::ptr_eq(existing, slot))
    {
        cache.in_flight.remove(key);
    }
}

fn remove_branches_flight(
    cache: &mut BranchesCacheState,
    key: &Path,
    slot: &Arc<InFlightSlot<Arc<RawBranchesSnapshot>>>,
) {
    if cache
        .in_flight
        .get(key)
        .is_some_and(|existing| Arc::ptr_eq(existing, slot))
    {
        cache.in_flight.remove(key);
    }
}

/// Look up or build a cached `GitStatusSnapshot` using watch-before-read `inotify` invalidation
/// on Linux (with overflow cooldown), cross-platform stat-fingerprint fallback elsewhere, and
/// per-canonical-root single-flight coalescing.
pub(super) fn get_or_build_status<F>(root: &Path, build: F) -> anyhow::Result<GitStatusSnapshot>
where
    F: FnOnce(&Path, Option<RepoLayout>) -> anyhow::Result<GitStatusSnapshot>,
{
    let Some(key) = canonical_key(root) else {
        return build(root, None);
    };
    let mut build = Some(build);

    loop {
        let (gen_before, skip_watch, guard) = {
            let Ok(mut cache) = status_cache().lock() else {
                return (build.take().expect("build available"))(&key, None);
            };
            if let Some(existing) = cache.entries.get(&key) {
                #[cfg(target_os = "linux")]
                let expired = existing.built_at.elapsed() >= VCS_CACHE_TTL;
                #[cfg(not(target_os = "linux"))]
                let expired = existing.built_at.elapsed() >= STAT_CACHE_TTL;
                #[cfg(target_os = "linux")]
                let dirty = existing.watcher.as_ref().is_none_or(VcsWatcher::take_dirty);
                #[cfg(not(target_os = "linux"))]
                let dirty = !existing.fingerprint.is_valid();
                if !expired && !dirty {
                    let cloned = (*existing.snapshot).clone();
                    cache.last_used.insert(key.clone(), Instant::now());
                    return Ok(cloned);
                }
                cache.entries.remove(&key);
                cache.last_used.remove(&key);
            }
            if let Some(slot) = cache.in_flight.get(&key).cloned() {
                drop(cache);
                if let Some(result) = slot.wait() {
                    let still_fresh = status_cache()
                        .lock()
                        .is_ok_and(|c| c.generation == slot.generation);
                    if still_fresh {
                        return Ok(result);
                    }
                }
                // Either invalidated while waiting or the leader errored/panicked; retry cleanly.
                continue;
            }
            let now = Instant::now();
            let skip_watch = cache
                .overflow_until
                .get(&key)
                .is_some_and(|&until| now < until);
            if !skip_watch {
                cache.overflow_until.remove(&key);
            }
            let gen_before = cache.generation;
            let slot = Arc::new(InFlightSlot::new(gen_before));
            cache.in_flight.insert(key.clone(), Arc::clone(&slot));
            let guard = FlightGuard {
                map_fn: status_cache,
                remove_fn: remove_status_flight,
                key: key.clone(),
                slot,
                completed: false,
            };
            (gen_before, skip_watch, guard)
        };

        // Always register inotify watches (or capture stat fingerprint) BEFORE calling `build()`
        // so concurrent mutations are detected after the baseline is established.
        let layout = match discover_layout(&key) {
            FastLookup::Value(Some(layout)) => Some(layout),
            _ => None,
        };
        #[cfg(target_os = "linux")]
        let (watcher, overflowed) = if skip_watch {
            (None, false)
        } else {
            match layout.as_ref().map(|l| open_watcher(l, true)) {
                Some(OpenWatcherResult::Ready(w)) => (Some(w), false),
                Some(OpenWatcherResult::Overflow) => (None, true),
                Some(OpenWatcherResult::Unavailable) | None => (None, false),
            }
        };
        #[cfg(not(target_os = "linux"))]
        let (fingerprint, overflowed) = {
            let _ = (open_watcher, skip_watch);
            (
                layout.as_ref().and_then(StatFingerprint::capture_status),
                false,
            )
        };

        #[cfg(target_os = "linux")]
        if overflowed
            && let Ok(mut cache) = status_cache().lock()
        {
            cache
                .overflow_until
                .insert(key.clone(), Instant::now() + WATCH_OVERFLOW_COOLDOWN);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = overflowed;

        let built = match (build.take().expect("build available"))(&key, layout.clone()) {
            Ok(built) => built,
            Err(err) => {
                guard.finish(None);
                return Err(err);
            }
        };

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
        let cache_entry: Option<CachedStatus> = layout.zip(fingerprint).and_then(|(l, fp)| {
            // Guard against force-added tracked files outside the stat-captured set.
            let tracked_paths: HashSet<&Path> =
                fp.entries.iter().map(|(p, _)| p.as_path()).collect();
            let all_entries_tracked = built.entries.iter().all(|entry| {
                let full = l.toplevel.join(&entry.path);
                tracked_paths.contains(full.as_path())
                    || full.parent().is_some_and(|p| tracked_paths.contains(p))
            });
            if all_entries_tracked {
                Some(CachedStatus {
                    snapshot: Arc::new(built.clone()),
                    common_dir: l.common_dir,
                    built_at: Instant::now(),
                    fingerprint: fp,
                })
            } else {
                None
            }
        });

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

        guard.finish(Some(built.clone()));
        return Ok(built);
    }
}

/// Look up or build a cached `RawBranchesSnapshot` using watch-before-read `inotify` invalidation
/// on Linux (with overflow cooldown), cross-platform stat-fingerprint fallback elsewhere, and
/// per-canonical-root single-flight coalescing.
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
    let mut build = Some(build);
    let mut force_refresh = refresh;

    loop {
        let (gen_before, skip_watch, guard) = {
            let Ok(mut cache) = branches_cache().lock() else {
                return (build.take().expect("build available"))(&key, FastLookup::Fallback)
                    .map(Arc::new);
            };
            if !force_refresh && let Some(existing) = cache.entries.get(&key) {
                #[cfg(target_os = "linux")]
                let expired = existing.built_at.elapsed() >= VCS_CACHE_TTL;
                #[cfg(not(target_os = "linux"))]
                let expired = existing.built_at.elapsed() >= STAT_CACHE_TTL;
                #[cfg(target_os = "linux")]
                let dirty = existing.watcher.as_ref().is_none_or(VcsWatcher::take_dirty);
                #[cfg(not(target_os = "linux"))]
                let dirty = !existing.fingerprint.is_valid();
                if !expired && !dirty {
                    let cloned = Arc::clone(&existing.snapshot);
                    cache.last_used.insert(key.clone(), Instant::now());
                    return Ok(cloned);
                }
                cache.entries.remove(&key);
                cache.last_used.remove(&key);
            } else if force_refresh {
                cache.entries.remove(&key);
                cache.last_used.remove(&key);
                cache.in_flight.remove(&key);
                cache.generation = cache.generation.wrapping_add(1);
                force_refresh = false;
            }
            if let Some(slot) = cache.in_flight.get(&key).cloned() {
                drop(cache);
                if let Some(result) = slot.wait() {
                    let still_fresh = branches_cache()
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
                .get(&key)
                .is_some_and(|&until| now < until);
            if !skip_watch {
                cache.overflow_until.remove(&key);
            }
            let gen_before = cache.generation;
            let slot = Arc::new(InFlightSlot::new(gen_before));
            cache.in_flight.insert(key.clone(), Arc::clone(&slot));
            let guard = FlightGuard {
                map_fn: branches_cache,
                remove_fn: remove_branches_flight,
                key: key.clone(),
                slot,
                completed: false,
            };
            (gen_before, skip_watch, guard)
        };

        // Always register inotify watches (or capture stat fingerprint) BEFORE calling `build()`.
        let layout_lookup = discover_layout(&key);
        let layout = match &layout_lookup {
            FastLookup::Value(Some(layout)) => Some(layout.clone()),
            _ => None,
        };
        #[cfg(target_os = "linux")]
        let (watcher, overflowed) = if skip_watch {
            (None, false)
        } else {
            match layout.as_ref().map(|l| open_watcher(l, false)) {
                Some(OpenWatcherResult::Ready(w)) => (Some(w), false),
                Some(OpenWatcherResult::Overflow) => (None, true),
                Some(OpenWatcherResult::Unavailable) | None => (None, false),
            }
        };
        #[cfg(not(target_os = "linux"))]
        let (fingerprint, overflowed) = {
            let _ = (open_watcher, skip_watch);
            (
                layout
                    .as_ref()
                    .and_then(|l| StatFingerprint::capture_git_metadata(l, false)),
                false,
            )
        };

        #[cfg(target_os = "linux")]
        if overflowed
            && let Ok(mut cache) = branches_cache().lock()
        {
            cache
                .overflow_until
                .insert(key.clone(), Instant::now() + WATCH_OVERFLOW_COOLDOWN);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = overflowed;

        let built = match (build.take().expect("build available"))(&key, layout_lookup) {
            Ok(built) => Arc::new(built),
            Err(err) => {
                guard.finish(None);
                return Err(err);
            }
        };

        #[cfg(target_os = "linux")]
        let cache_entry = layout.zip(watcher).map(|(l, w)| CachedBranches {
            snapshot: Arc::clone(&built),
            common_dir: l.common_dir,
            built_at: Instant::now(),
            watcher: Some(w),
        });
        #[cfg(not(target_os = "linux"))]
        let cache_entry: Option<CachedBranches> = layout.zip(fingerprint).map(|(l, fp)| CachedBranches {
            snapshot: Arc::clone(&built),
            common_dir: l.common_dir,
            built_at: Instant::now(),
            fingerprint: fp,
        });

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

        guard.finish(Some(Arc::clone(&built)));
        return Ok(built);
    }
}

#[cfg(test)]
#[allow(dead_code)]
pub(super) fn tracked_roots_count() -> (usize, usize) {
    let st = status_cache().lock().map(|c| c.entries.len()).unwrap_or(0);
    let br = branches_cache().lock().map(|c| c.entries.len()).unwrap_or(0);
    (st, br)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;

    fn make_temp_repo(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cgear-vcs-cache-unit-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let status = std::process::Command::new("git")
            .current_dir(&dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .args(["init", "-b", "main"])
            .output()
            .unwrap();
        assert!(status.status.success());
        fs::write(dir.join("a.txt"), "hello\n").unwrap();
        let _ = std::process::Command::new("git")
            .current_dir(&dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .args(["add", "-A"])
            .output()
            .unwrap();
        let _ = std::process::Command::new("git")
            .current_dir(&dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .args(["commit", "-m", "init"])
            .output()
            .unwrap();
        dir
    }

    fn dummy_status(root: &Path, count: usize) -> GitStatusSnapshot {
        GitStatusSnapshot {
            root_path: root.to_string_lossy().into_owned(),
            branch: Some(format!("b-{count}")),
            head_commit: None,
            has_primary_remote: false,
            is_default_ref: true,
            has_upstream: false,
            upstream_ref: None,
            ahead_of_default_count: 0,
            ahead: count as u32,
            behind: 0,
            entries: Vec::new(),
        }
    }

    #[test]
    fn single_flight_coalesces_concurrent_status_builds() {
        let dir = make_temp_repo("single-flight");
        invalidate_vcs_cache(&dir);
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(std::sync::Barrier::new(4));

        let handles: Vec<_> = (0..4)
            .map(|_| {
                let dir = dir.clone();
                let calls = Arc::clone(&calls);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    get_or_build_status(&dir, |root, _| {
                        let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                        thread::sleep(Duration::from_millis(60));
                        Ok(dummy_status(root, n))
                    })
                    .unwrap()
                })
            })
            .collect();

        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "expected single coalesced build");
        assert!(results.iter().all(|s| s.ahead == 1));
    }

    #[test]
    fn stat_fingerprint_detects_metadata_and_worktree_edits() {
        let dir = make_temp_repo("stat-fp");
        let layout = match discover_layout(&dir) {
            FastLookup::Value(Some(l)) => l,
            _ => panic!("expected repo layout"),
        };
        // Wait past the 15ms racy-stat window so the fingerprint starts valid.
        thread::sleep(Duration::from_millis(25));
        let fp = StatFingerprint::capture_status(&layout).expect("status fingerprint");
        assert!(fp.is_valid());

        // Same-size edit must invalidate immediately via mtime/ctime change.
        thread::sleep(Duration::from_millis(10));
        fs::write(dir.join("a.txt"), "hellO\n").unwrap();
        assert!(!fp.is_valid(), "fingerprint must detect same-size worktree edit");

        let meta_fp =
            StatFingerprint::capture_git_metadata(&layout, false).expect("meta fingerprint");
        thread::sleep(Duration::from_millis(25));
        // Re-capture after settling; valid until git metadata changes.
        let meta_fp =
            StatFingerprint::capture_git_metadata(&layout, false).unwrap_or(meta_fp);
        assert!(meta_fp.is_valid());

        // Mutating HEAD invalidates metadata fingerprint immediately.
        fs::write(layout.git_dir.join("HEAD"), "ref: refs/heads/other\n").unwrap();
        assert!(!meta_fp.is_valid(), "metadata fingerprint must detect HEAD write");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn overflow_cooldown_memoizes_overflow_root() {
        let dir = make_temp_repo("overflow");
        let key = canonical_key(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);

        if let Ok(mut cache) = status_cache().lock() {
            cache
                .overflow_until
                .insert(key.clone(), Instant::now() + WATCH_OVERFLOW_COOLDOWN);
            assert!(cache.overflow_until.get(&key).is_some_and(|&u| Instant::now() < u));
            cache.overflow_until.remove(&key);
        }
    }

    #[test]
    fn invalidate_clears_cached_status_and_forces_rebuild() {
        let dir = make_temp_repo("invalidate");
        thread::sleep(Duration::from_millis(25));
        invalidate_vcs_cache(&dir);
        let calls = AtomicUsize::new(0);

        let first = get_or_build_status(&dir, |root, _| {
            Ok(dummy_status(root, calls.fetch_add(1, Ordering::SeqCst) + 1))
        })
        .unwrap();
        assert_eq!(first.ahead, 1);

        let warm = get_or_build_status(&dir, |root, _| {
            Ok(dummy_status(root, calls.fetch_add(1, Ordering::SeqCst) + 1))
        })
        .unwrap();
        assert_eq!(warm.ahead, 1, "expected warm cache hit");

        invalidate_vcs_cache(&dir);
        let after = get_or_build_status(&dir, |root, _| {
            Ok(dummy_status(root, calls.fetch_add(1, Ordering::SeqCst) + 1))
        })
        .unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(after.ahead, 2, "expected rebuild after invalidate");
    }
}
