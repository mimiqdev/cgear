//! Storage inspection, cleanup, disk governance, and periodic maintenance.
//!
//! Aligned with upstream T3 Code (`apps/server/src/storageCleanup.ts` and
//! `apps/server/src/persistence/DatabaseStorage.ts` @ `739704f1`), adapted to
//! C-Gear's Rust + SQLite + managed worktrees layout.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::HeaderMap;
use cgear_contracts::{
    AuthScope, IsoDateTime, StorageCleanupAction, StorageCleanupEntry, StorageCleanupReport,
    StorageCleanupRequest, StorageSummaryResponse, WorkspaceBackendKind, WorkspaceBinding,
};
use rusqlite::{Connection, OptionalExtension, params};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

/// Default safety window before unreferenced attachments may be deleted.
pub const DEFAULT_ORPHAN_ATTACHMENT_GRACE: Duration = Duration::from_secs(15 * 60);
/// Default TTL before stale temp files/directories under `data_dir` may be deleted.
pub const DEFAULT_TEMP_FILE_TTL: Duration = Duration::from_secs(60 * 60);
/// Delay before the first periodic background cleanup pass after server startup.
pub const BACKGROUND_CLEANUP_INITIAL_DELAY: Duration = Duration::from_secs(10 * 60);
/// Interval between periodic background cleanup passes.
pub const BACKGROUND_CLEANUP_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

const META_LAST_CLEANUP_AT: &str = "storage_last_cleanup_at";
const META_LAST_RECLAIMED_BYTES: &str = "storage_last_reclaimed_bytes";
const REPORT_ENTRY_LIMIT: usize = 200;

/// Options controlling grace periods for storage inspection and cleanup.
#[derive(Debug, Clone, Copy)]
pub struct StorageCleanupOptions {
    pub orphan_attachment_grace: Duration,
    pub temp_file_ttl: Duration,
}

impl Default for StorageCleanupOptions {
    fn default() -> Self {
        Self {
            orphan_attachment_grace: DEFAULT_ORPHAN_ATTACHMENT_GRACE,
            temp_file_ttl: DEFAULT_TEMP_FILE_TTL,
        }
    }
}

/// Inspect current disk and database storage usage for `state`.
pub fn inspect_storage(state: &AppState) -> Result<StorageSummaryResponse> {
    inspect_storage_with_options(state, StorageCleanupOptions::default())
}

/// Inspect storage usage with explicit grace/TTL thresholds (useful for tests).
pub fn inspect_storage_with_options(
    state: &AppState,
    options: StorageCleanupOptions,
) -> Result<StorageSummaryResponse> {
    let data_dir = resolve_data_dir(state);
    let db_path = resolve_db_path(state, &data_dir);
    let now = SystemTime::now();

    let (database_bytes, wal_bytes, shm_bytes) = measure_sqlite_files(&db_path);
    let (disk_total_bytes, disk_available_bytes, disk_used_percent) = disk_usage(&data_dir);

    let (referenced_attachments, worktree_usage, last_cleanup_at, last_reclaimed_bytes) = {
        let db = state.db();
        let conn = db.connection();
        (
            load_referenced_attachment_ids(conn)?,
            load_worktree_usage(conn)?,
            read_meta(conn, META_LAST_CLEANUP_AT)?,
            read_meta(conn, META_LAST_RECLAIMED_BYTES)?
                .and_then(|raw| raw.parse::<u64>().ok()),
        )
    };
    let pending_attachments = state.attachment_store.pending_upload_ids();
    let active_secret_files = canonicalize_set(&state.secret_requests.active_file_paths());

    let att_stats = inspect_attachments(
        state.attachment_store.root_dir(),
        &referenced_attachments,
        &pending_attachments,
        options.orphan_attachment_grace,
        now,
    );
    let wt_stats = inspect_worktrees(&state.worktrees_root, &worktree_usage);
    let temp_bytes = inspect_temp_files(&data_dir, &state.secret_requests.files_dir(), &active_secret_files);

    Ok(StorageSummaryResponse {
        data_dir: data_dir.to_string_lossy().into_owned(),
        measured_at: IsoDateTime::now(),
        database_bytes,
        wal_bytes,
        shm_bytes,
        attachments_bytes: att_stats.total_bytes,
        attachment_count: att_stats.total_count,
        orphan_attachment_bytes: att_stats.expired_orphan_bytes,
        orphan_attachment_count: att_stats.expired_orphan_count,
        worktrees_bytes: wt_stats.total_bytes,
        worktree_count: wt_stats.total_count,
        worktree_target_bytes: wt_stats.target_bytes,
        worktree_target_count: wt_stats.target_count,
        archived_clean_worktree_bytes: wt_stats.archived_clean_bytes,
        archived_clean_worktree_count: wt_stats.archived_clean_count,
        temp_bytes,
        disk_total_bytes,
        disk_available_bytes,
        disk_used_percent,
        last_cleanup_at: last_cleanup_at.map(IsoDateTime::new),
        last_reclaimed_bytes,
    })
}

/// Run storage cleanup according to `request` using default grace/TTL thresholds.
pub fn run_storage_cleanup(
    state: &AppState,
    request: &StorageCleanupRequest,
) -> Result<StorageCleanupReport> {
    run_storage_cleanup_with_options(state, request, StorageCleanupOptions::default())
}

/// Run storage cleanup with explicit grace/TTL thresholds (useful for tests).
pub fn run_storage_cleanup_with_options(
    state: &AppState,
    request: &StorageCleanupRequest,
    options: StorageCleanupOptions,
) -> Result<StorageCleanupReport> {
    let data_dir = resolve_data_dir(state);
    let db_path = resolve_db_path(state, &data_dir);
    let now = SystemTime::now();
    let executed_at = IsoDateTime::now();

    let (referenced_attachments, worktree_usage) = {
        let db = state.db();
        let conn = db.connection();
        (
            load_referenced_attachment_ids(conn)?,
            load_worktree_usage(conn)?,
        )
    };
    let pending_attachments = state.attachment_store.pending_upload_ids();
    let active_secret_files = canonicalize_set(&state.secret_requests.active_file_paths());

    let mut entries = Vec::new();
    let mut reclaimed_bytes: u64 = 0;
    let mut deleted_count: u64 = 0;
    let mut skipped_count: u64 = 0;

    let mut push_entry = |entry: StorageCleanupEntry| {
        if entries.len() < REPORT_ENTRY_LIMIT {
            entries.push(entry);
        }
    };

    // 1. Orphan attachments
    if request.orphan_attachments {
        let att_entries = cleanup_orphan_attachments(
            state.attachment_store.root_dir(),
            &referenced_attachments,
            &pending_attachments,
            options.orphan_attachment_grace,
            now,
            request.dry_run,
        );
        for entry in att_entries {
            match entry.action {
                StorageCleanupAction::Deleted => {
                    deleted_count += 1;
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::WouldDelete => {
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::Skipped => skipped_count += 1,
                StorageCleanupAction::Checkpointed => {}
            }
            push_entry(entry);
        }
    }

    // 2. Archived clean worktrees (evaluated before target/ so we do not double-delete or double-count)
    let mut handled_worktrees = HashSet::new();
    if request.archived_clean_worktrees {
        let (wt_entries, removed_paths) = cleanup_archived_worktrees(
            &state.worktrees_root,
            &worktree_usage,
            request.dry_run,
        );
        handled_worktrees.extend(removed_paths);
        for entry in wt_entries {
            match entry.action {
                StorageCleanupAction::Deleted => {
                    deleted_count += 1;
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::WouldDelete => {
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::Skipped => skipped_count += 1,
                StorageCleanupAction::Checkpointed => {}
            }
            push_entry(entry);
        }
    }

    // 3. Stale worktree target/ build caches
    if request.stale_worktree_targets {
        let target_entries = cleanup_worktree_targets(
            &state.worktrees_root,
            &worktree_usage,
            &handled_worktrees,
            request.dry_run,
        );
        for entry in target_entries {
            match entry.action {
                StorageCleanupAction::Deleted => {
                    deleted_count += 1;
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::WouldDelete => {
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::Skipped => skipped_count += 1,
                StorageCleanupAction::Checkpointed => {}
            }
            push_entry(entry);
        }
    }

    // 4. Temp files (expired/inactive secret files, tmp/, exports/)
    if request.temp_files {
        let temp_entries = cleanup_temp_files(
            &data_dir,
            &state.secret_requests.files_dir(),
            &active_secret_files,
            options.temp_file_ttl,
            now,
            request.dry_run,
        );
        for entry in temp_entries {
            match entry.action {
                StorageCleanupAction::Deleted => {
                    deleted_count += 1;
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::WouldDelete => {
                    reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
                }
                StorageCleanupAction::Skipped => skipped_count += 1,
                StorageCleanupAction::Checkpointed => {}
            }
            push_entry(entry);
        }
    }

    // 5. SQLite WAL checkpoint
    if request.wal_checkpoint {
        let entry = run_wal_checkpoint(state, &db_path, request.dry_run)?;
        match entry.action {
            StorageCleanupAction::Checkpointed => {
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
            StorageCleanupAction::WouldDelete => {
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
            StorageCleanupAction::Skipped => skipped_count += 1,
            StorageCleanupAction::Deleted => {
                deleted_count += 1;
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
        }
        push_entry(entry);
    }

    // 6. Optional SQLite VACUUM
    if request.vacuum {
        let entry = run_vacuum(state, &db_path, request.dry_run)?;
        match entry.action {
            StorageCleanupAction::Checkpointed => {
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
            StorageCleanupAction::WouldDelete => {
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
            StorageCleanupAction::Skipped => skipped_count += 1,
            StorageCleanupAction::Deleted => {
                deleted_count += 1;
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.bytes);
            }
        }
        push_entry(entry);
    }

    if !request.dry_run {
        let db = state.db();
        let conn = db.connection();
        write_meta(conn, META_LAST_CLEANUP_AT, executed_at.as_str())?;
        write_meta(
            conn,
            META_LAST_RECLAIMED_BYTES,
            &reclaimed_bytes.to_string(),
        )?;
    }

    let summary_after = inspect_storage_with_options(state, options)?;

    Ok(StorageCleanupReport {
        dry_run: request.dry_run,
        executed_at,
        reclaimed_bytes,
        deleted_count,
        skipped_count,
        entries,
        summary_after,
    })
}

/// Periodic background worker running safe automatic storage maintenance.
pub struct StorageCleanupWorker {
    shutdown_tx: watch::Sender<bool>,
    handle: Option<JoinHandle<()>>,
}

impl StorageCleanupWorker {
    pub fn start(state: AppState) -> Self {
        Self::start_with_schedule(
            state,
            BACKGROUND_CLEANUP_INITIAL_DELAY,
            BACKGROUND_CLEANUP_INTERVAL,
        )
    }

    pub fn start_with_schedule(
        state: AppState,
        initial_delay: Duration,
        interval: Duration,
    ) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let mut next_delay = initial_delay;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(next_delay) => {}
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                        continue;
                    }
                }
                if *shutdown_rx.borrow() {
                    break;
                }
                let run_state = state.clone();
                let result = tokio::task::spawn_blocking(move || {
                    run_storage_cleanup(&run_state, &StorageCleanupRequest::default())
                })
                .await;
                match result {
                    Ok(Ok(report)) => {
                        tracing::info!(
                            reclaimed_bytes = report.reclaimed_bytes,
                            deleted_count = report.deleted_count,
                            skipped_count = report.skipped_count,
                            "periodic storage cleanup complete"
                        );
                    }
                    Ok(Err(err)) => {
                        tracing::warn!(error = %err, "periodic storage cleanup failed");
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "periodic storage cleanup task panicked");
                    }
                }
                next_delay = interval;
            }
        });
        Self {
            shutdown_tx,
            handle: Some(handle),
        }
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}

/// `GET /api/storage/summary` (`orchestration:read`)
pub(crate) async fn get_storage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<StorageSummaryResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let summary = tokio::task::spawn_blocking(move || inspect_storage(&state))
        .await
        .map_err(|err| ApiError::internal(format!("storage inspection failed: {err}")))?
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(summary))
}

/// `POST /api/storage/cleanup` (`orchestration:operate`)
pub(crate) async fn post_storage_cleanup(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<StorageCleanupRequest>, JsonRejection>,
) -> ApiResult<StorageCleanupReport> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let report = tokio::task::spawn_blocking(move || run_storage_cleanup(&state, &request))
        .await
        .map_err(|err| ApiError::internal(format!("storage cleanup failed: {err}")))?
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(report))
}

fn resolve_data_dir(state: &AppState) -> PathBuf {
    state
        .state_dir
        .clone()
        .or_else(|| {
            state
                .db_path
                .as_ref()
                .and_then(|p| p.parent().filter(|p| !p.as_os_str().is_empty()).map(PathBuf::from))
        })
        .or_else(|| state.worktrees_root.parent().map(PathBuf::from))
        .unwrap_or_else(|| state.worktrees_root.clone())
}

fn resolve_db_path(state: &AppState, data_dir: &Path) -> PathBuf {
    state
        .db_path
        .clone()
        .unwrap_or_else(|| data_dir.join("cgear.db"))
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(db_path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

fn file_len(path: &Path) -> u64 {
    fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0)
}

fn measure_sqlite_files(db_path: &Path) -> (u64, u64, u64) {
    let db_bytes = file_len(db_path);
    let wal_bytes = file_len(&sidecar_path(db_path, "-wal"));
    let shm_bytes = file_len(&sidecar_path(db_path, "-shm"));
    (db_bytes, wal_bytes, shm_bytes)
}

fn read_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM environment_meta WHERE key = ?1",
        [key],
        |row| row.get(0),
    )
    .optional()
    .with_context(|| format!("failed to read environment_meta[{key}]"))
}

fn write_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    let now = IsoDateTime::now();
    conn.execute(
        "INSERT INTO environment_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, now.as_str()],
    )
    .with_context(|| format!("failed to write environment_meta[{key}]"))?;
    Ok(())
}

fn load_referenced_attachment_ids(conn: &Connection) -> Result<HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT json_extract(j.value, '$.id')
         FROM runs, json_each(runs.attachments_json) AS j
         WHERE runs.attachments_json IS NOT NULL
           AND json_valid(runs.attachments_json)
           AND json_type(j.value) = 'object'
           AND json_type(j.value, '$.id') = 'text'",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut ids = HashSet::new();
    for row in rows {
        ids.insert(row?);
    }
    Ok(ids)
}

#[derive(Debug, Default, Clone)]
struct WorktreeUsage {
    thread_count: usize,
    archived_count: usize,
    has_active: bool,
    has_layerfs: bool,
}

impl WorktreeUsage {
    fn is_archived_only(&self) -> bool {
        self.thread_count > 0 && self.archived_count == self.thread_count
    }
}

fn canonical_or_lexical(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn canonical_parent_or_lexical(path: &Path) -> PathBuf {
    let normalized: PathBuf = path.components().collect();
    match (normalized.parent(), normalized.file_name()) {
        (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
            canonical_or_lexical(parent).join(name)
        }
        _ => normalized,
    }
}

fn canonicalize_set(paths: &HashSet<PathBuf>) -> HashSet<PathBuf> {
    paths.iter().map(|p| canonical_or_lexical(p)).collect()
}

fn load_worktree_usage(conn: &Connection) -> Result<HashMap<PathBuf, WorktreeUsage>> {
    let mut active_threads = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT thread_id FROM runs
             WHERE status IN ('queued', 'running', 'preparing', 'starting')",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            active_threads.insert(row?);
        }
    }

    let mut usage_map: HashMap<PathBuf, WorktreeUsage> = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT id, archived_at, workspace_json, status, active_run_id FROM threads",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    })?;

    for row in rows {
        let (thread_id, archived_at, workspace_json, status, active_run_id) = row?;
        let Some(json) = workspace_json else {
            continue;
        };
        let Ok(binding) = serde_json::from_str::<WorkspaceBinding>(&json) else {
            continue;
        };
        let root_path = binding.root_path.trim();
        if root_path.is_empty() {
            continue;
        }
        let is_layerfs = binding.backend == WorkspaceBackendKind::Layerfs;
        let key = if is_layerfs {
            canonical_parent_or_lexical(Path::new(root_path))
        } else {
            canonical_or_lexical(Path::new(root_path))
        };
        let entry = usage_map.entry(key).or_default();
        entry.thread_count += 1;
        if archived_at.is_some() {
            entry.archived_count += 1;
        }
        if active_threads.contains(&thread_id)
            || active_run_id.is_some()
            || status == "running"
        {
            entry.has_active = true;
        }
        if is_layerfs {
            entry.has_layerfs = true;
        }
    }

    Ok(usage_map)
}

fn attachment_id_from_filename(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((stem, _ext)) if !stem.is_empty() => stem,
        _ => name,
    }
}

fn file_age(meta: &fs::Metadata, now: SystemTime) -> Duration {
    meta.modified()
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .unwrap_or(Duration::ZERO)
}

#[derive(Default)]
struct AttachmentStats {
    total_bytes: u64,
    total_count: u64,
    expired_orphan_bytes: u64,
    expired_orphan_count: u64,
}

fn inspect_attachments(
    root: &Path,
    referenced: &HashSet<String>,
    pending: &HashSet<String>,
    grace: Duration,
    now: SystemTime,
) -> AttachmentStats {
    let mut stats = AttachmentStats::default();
    let Ok(read_dir) = fs::read_dir(root) else {
        return stats;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let len = meta.len();
        stats.total_bytes = stats.total_bytes.saturating_add(len);
        stats.total_count += 1;
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let att_id = attachment_id_from_filename(&name);
        if referenced.contains(att_id) || pending.contains(att_id) {
            continue;
        }
        if file_age(&meta, now) >= grace {
            stats.expired_orphan_bytes = stats.expired_orphan_bytes.saturating_add(len);
            stats.expired_orphan_count += 1;
        }
    }
    stats
}

fn cleanup_orphan_attachments(
    root: &Path,
    referenced: &HashSet<String>,
    pending: &HashSet<String>,
    grace: Duration,
    now: SystemTime,
    dry_run: bool,
) -> Vec<StorageCleanupEntry> {
    let mut entries = Vec::new();
    let Ok(canonical_root) = fs::canonicalize(root) else {
        return entries;
    };
    let Ok(read_dir) = fs::read_dir(&canonical_root) else {
        return entries;
    };
    for dir_entry in read_dir.flatten() {
        let path = dir_entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(name) = dir_entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let att_id = attachment_id_from_filename(&name);
        if referenced.contains(att_id) || pending.contains(att_id) {
            continue;
        }
        let bytes = meta.len();
        let path_str = path.to_string_lossy().into_owned();
        if file_age(&meta, now) < grace {
            entries.push(StorageCleanupEntry {
                category: "orphan_attachment".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::Skipped,
                reason: "Within safety grace period".to_owned(),
            });
            continue;
        }
        if path.parent() != Some(canonical_root.as_path()) {
            entries.push(StorageCleanupEntry {
                category: "orphan_attachment".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::Skipped,
                reason: "Outside attachments directory".to_owned(),
            });
            continue;
        }
        if dry_run {
            entries.push(StorageCleanupEntry {
                category: "orphan_attachment".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::WouldDelete,
                reason: "Unreferenced attachment older than grace period".to_owned(),
            });
        } else {
            match fs::remove_file(&path) {
                Ok(()) => entries.push(StorageCleanupEntry {
                    category: "orphan_attachment".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Deleted,
                    reason: "Deleted unreferenced attachment".to_owned(),
                }),
                Err(err) => entries.push(StorageCleanupEntry {
                    category: "orphan_attachment".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Skipped,
                    reason: format!("Failed to delete: {err}"),
                }),
            }
        }
    }
    entries
}

fn dir_size_bytes(root: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(read_dir) = fs::read_dir(&current) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let ft = meta.file_type();
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn entry_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        0
    } else if meta.is_dir() {
        dir_size_bytes(path)
    } else if meta.is_file() {
        meta.len()
    } else {
        0
    }
}

#[derive(Default)]
struct WorktreeStats {
    total_bytes: u64,
    total_count: u64,
    target_bytes: u64,
    target_count: u64,
    archived_clean_bytes: u64,
    archived_clean_count: u64,
}

fn managed_worktree_dirs(
    worktrees_root: &Path,
    usage_map: &HashMap<PathBuf, WorktreeUsage>,
) -> Option<(PathBuf, Vec<PathBuf>)> {
    let canonical_root = fs::canonicalize(worktrees_root).ok()?;
    let read_dir = fs::read_dir(&canonical_root).ok()?;
    let mut dirs = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if usage_map.get(&path).is_some_and(|u| u.has_layerfs) {
            // Avoid stat/canonicalize on LayerFS mount roots so a stalled FUSE mount cannot block cleanup.
            dirs.push(path);
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let Ok(canonical_entry) = fs::canonicalize(&path) else {
            continue;
        };
        if canonical_entry.parent() != Some(canonical_root.as_path()) {
            continue;
        }
        dirs.push(canonical_entry);
    }
    dirs.sort();
    Some((canonical_root, dirs))
}

fn is_git_worktree_clean(path: &Path) -> Result<bool, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(path)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|err| format!("failed to run git status: {err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            "git status failed".to_owned()
        } else {
            format!("git status failed: {stderr}")
        });
    }
    Ok(output.stdout.is_empty())
}

fn inspect_worktrees(
    worktrees_root: &Path,
    usage_map: &HashMap<PathBuf, WorktreeUsage>,
) -> WorktreeStats {
    let mut stats = WorktreeStats::default();
    let Some((_canonical_root, dirs)) = managed_worktree_dirs(worktrees_root, usage_map) else {
        return stats;
    };
    for dir in dirs {
        if usage_map.get(&dir).is_some_and(|u| u.has_layerfs) {
            continue;
        }
        let size = dir_size_bytes(&dir);
        stats.total_bytes = stats.total_bytes.saturating_add(size);
        stats.total_count += 1;

        let target_dir = dir.join("target");
        if fs::symlink_metadata(&target_dir)
            .ok()
            .is_some_and(|m| m.file_type().is_dir())
        {
            stats.target_bytes = stats.target_bytes.saturating_add(dir_size_bytes(&target_dir));
            stats.target_count += 1;
        }

        if let Some(usage) = usage_map.get(&dir)
            && usage.is_archived_only()
            && !usage.has_active
            && matches!(is_git_worktree_clean(&dir), Ok(true))
        {
            stats.archived_clean_bytes = stats.archived_clean_bytes.saturating_add(size);
            stats.archived_clean_count += 1;
        }
    }
    stats
}

fn remove_clean_worktree(path: &Path, canonical_root: &Path) -> Result<(), String> {
    if path.parent() != Some(canonical_root) {
        return Err("Worktree is outside managed worktrees root".to_owned());
    }
    let dot_git = path.join(".git");
    let dot_git_meta = fs::symlink_metadata(&dot_git).ok();
    if dot_git_meta.as_ref().is_some_and(|m| m.is_file()) {
        // Linked git worktree: remove cleanly via parent repo's `git worktree remove` (no --force).
        let common_out = Command::new("git")
            .arg("-C")
            .arg(path)
            .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .output()
            .map_err(|err| format!("failed to locate git common dir: {err}"))?;
        if !common_out.status.success() {
            let detail = String::from_utf8_lossy(&common_out.stderr).trim().to_owned();
            return Err(format!("could not locate parent repository: {detail}"));
        }
        let common_dir = PathBuf::from(String::from_utf8_lossy(&common_out.stdout).trim());
        let repo_root = common_dir
            .parent()
            .filter(|p| p.exists())
            .unwrap_or(&common_dir);
        let output = Command::new("git")
            .arg("-C")
            .arg(repo_root)
            .args(["worktree", "remove", "--"])
            .arg(path)
            .output()
            .map_err(|err| format!("failed to run git worktree remove: {err}"))?;
        if output.status.success() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if detail.is_empty() {
            "git worktree remove failed".to_owned()
        } else {
            format!("git worktree remove failed: {detail}")
        });
    }

    fs::remove_dir_all(path).map_err(|err| format!("failed to remove worktree directory: {err}"))
}

fn cleanup_archived_worktrees(
    worktrees_root: &Path,
    usage_map: &HashMap<PathBuf, WorktreeUsage>,
    dry_run: bool,
) -> (Vec<StorageCleanupEntry>, HashSet<PathBuf>) {
    let mut entries = Vec::new();
    let mut handled = HashSet::new();
    let Some((canonical_root, dirs)) = managed_worktree_dirs(worktrees_root, usage_map) else {
        return (entries, handled);
    };
    for dir in dirs {
        let Some(usage) = usage_map.get(&dir) else {
            continue;
        };
        if !usage.is_archived_only() {
            continue;
        }
        let path_str = dir.to_string_lossy().into_owned();
        if usage.has_layerfs {
            entries.push(StorageCleanupEntry {
                category: "archived_worktree".to_owned(),
                path: path_str,
                bytes: 0,
                action: StorageCleanupAction::Skipped,
                reason: "LayerFS workspaces are not removed by filesystem cleanup".to_owned(),
            });
            continue;
        }
        let bytes = dir_size_bytes(&dir);
        if usage.has_active {
            entries.push(StorageCleanupEntry {
                category: "archived_worktree".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::Skipped,
                reason: "Thread has an active or queued run".to_owned(),
            });
            continue;
        }
        match is_git_worktree_clean(&dir) {
            Ok(true) => {}
            Ok(false) => {
                entries.push(StorageCleanupEntry {
                    category: "archived_worktree".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Skipped,
                    reason: "Worktree has uncommitted changes".to_owned(),
                });
                continue;
            }
            Err(reason) => {
                entries.push(StorageCleanupEntry {
                    category: "archived_worktree".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Skipped,
                    reason,
                });
                continue;
            }
        }
        if dry_run {
            handled.insert(dir);
            entries.push(StorageCleanupEntry {
                category: "archived_worktree".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::WouldDelete,
                reason: "Clean worktree for archived thread".to_owned(),
            });
        } else {
            match remove_clean_worktree(&dir, &canonical_root) {
                Ok(()) => {
                    handled.insert(dir);
                    entries.push(StorageCleanupEntry {
                        category: "archived_worktree".to_owned(),
                        path: path_str,
                        bytes,
                        action: StorageCleanupAction::Deleted,
                        reason: "Removed clean archived worktree".to_owned(),
                    });
                }
                Err(reason) => {
                    entries.push(StorageCleanupEntry {
                        category: "archived_worktree".to_owned(),
                        path: path_str,
                        bytes,
                        action: StorageCleanupAction::Skipped,
                        reason,
                    });
                }
            }
        }
    }
    (entries, handled)
}

fn cleanup_worktree_targets(
    worktrees_root: &Path,
    usage_map: &HashMap<PathBuf, WorktreeUsage>,
    handled_worktrees: &HashSet<PathBuf>,
    dry_run: bool,
) -> Vec<StorageCleanupEntry> {
    let mut entries = Vec::new();
    let Some((canonical_root, dirs)) = managed_worktree_dirs(worktrees_root, usage_map) else {
        return entries;
    };
    for dir in dirs {
        if handled_worktrees.contains(&dir) {
            continue;
        }
        let target_dir = dir.join("target");
        let path_str = target_dir.to_string_lossy().into_owned();
        if usage_map.get(&dir).is_some_and(|u| u.has_layerfs) {
            entries.push(StorageCleanupEntry {
                category: "worktree_target".to_owned(),
                path: path_str,
                bytes: 0,
                action: StorageCleanupAction::Skipped,
                reason: "Skipping target/ cleanup inside LayerFS workspace".to_owned(),
            });
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&target_dir) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let bytes = dir_size_bytes(&target_dir);
        if usage_map.get(&dir).is_some_and(|u| u.has_active) {
            entries.push(StorageCleanupEntry {
                category: "worktree_target".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::Skipped,
                reason: "Thread has an active or queued run".to_owned(),
            });
            continue;
        }
        let Ok(canonical_target) = fs::canonicalize(&target_dir) else {
            continue;
        };
        if !canonical_target.starts_with(&canonical_root) || canonical_target == canonical_root {
            entries.push(StorageCleanupEntry {
                category: "worktree_target".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::Skipped,
                reason: "Outside managed worktrees root".to_owned(),
            });
            continue;
        }
        if dry_run {
            entries.push(StorageCleanupEntry {
                category: "worktree_target".to_owned(),
                path: path_str,
                bytes,
                action: StorageCleanupAction::WouldDelete,
                reason: "Build cache (target/) in idle worktree".to_owned(),
            });
        } else {
            match fs::remove_dir_all(&canonical_target) {
                Ok(()) => entries.push(StorageCleanupEntry {
                    category: "worktree_target".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Deleted,
                    reason: "Deleted worktree target/ build cache".to_owned(),
                }),
                Err(err) => entries.push(StorageCleanupEntry {
                    category: "worktree_target".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Skipped,
                    reason: format!("Failed to delete target/: {err}"),
                }),
            }
        }
    }
    entries
}

fn temp_directories(data_dir: &Path, secret_files_dir: &Path) -> Vec<(PathBuf, bool)> {
    let mut dirs = Vec::new();
    let canonical_data = canonical_or_lexical(data_dir);
    let canonical_secrets = canonical_or_lexical(secret_files_dir);
    if canonical_secrets.starts_with(&canonical_data) {
        dirs.push((secret_files_dir.to_path_buf(), true));
    }
    dirs.push((data_dir.join("tmp"), false));
    dirs.push((data_dir.join("exports"), false));
    dirs
}

fn inspect_temp_files(
    data_dir: &Path,
    secret_files_dir: &Path,
    active_secret_files: &HashSet<PathBuf>,
) -> u64 {
    let mut total: u64 = 0;
    for (dir, is_secret_dir) in temp_directories(data_dir, secret_files_dir) {
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            if is_secret_dir && active_secret_files.contains(&canonical_or_lexical(&path)) {
                continue;
            }
            total = total.saturating_add(entry_size_bytes(&path));
        }
    }
    total
}

fn cleanup_temp_files(
    data_dir: &Path,
    secret_files_dir: &Path,
    active_secret_files: &HashSet<PathBuf>,
    ttl: Duration,
    now: SystemTime,
    dry_run: bool,
) -> Vec<StorageCleanupEntry> {
    let mut entries = Vec::new();
    for (dir, is_secret_dir) in temp_directories(data_dir, secret_files_dir) {
        let Ok(canonical_dir) = fs::canonicalize(&dir) else {
            continue;
        };
        let Ok(read_dir) = fs::read_dir(&canonical_dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if is_secret_dir && active_secret_files.contains(&canonical_or_lexical(&path)) {
                continue;
            }
            let bytes = entry_size_bytes(&path);
            let path_str = path.to_string_lossy().into_owned();
            if file_age(&meta, now) < ttl {
                entries.push(StorageCleanupEntry {
                    category: "temp_file".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::Skipped,
                    reason: "Within temp file TTL".to_owned(),
                });
                continue;
            }
            if dry_run {
                entries.push(StorageCleanupEntry {
                    category: "temp_file".to_owned(),
                    path: path_str,
                    bytes,
                    action: StorageCleanupAction::WouldDelete,
                    reason: "Expired temporary file".to_owned(),
                });
            } else {
                let result = if meta.is_dir() {
                    fs::remove_dir_all(&path)
                } else {
                    fs::remove_file(&path)
                };
                match result {
                    Ok(()) => entries.push(StorageCleanupEntry {
                        category: "temp_file".to_owned(),
                        path: path_str,
                        bytes,
                        action: StorageCleanupAction::Deleted,
                        reason: "Deleted expired temporary file".to_owned(),
                    }),
                    Err(err) => entries.push(StorageCleanupEntry {
                        category: "temp_file".to_owned(),
                        path: path_str,
                        bytes,
                        action: StorageCleanupAction::Skipped,
                        reason: format!("Failed to delete temp file: {err}"),
                    }),
                }
            }
        }
    }
    entries
}

fn run_wal_checkpoint(
    state: &AppState,
    db_path: &Path,
    dry_run: bool,
) -> Result<StorageCleanupEntry> {
    let wal_path = sidecar_path(db_path, "-wal");
    let before_wal = file_len(&wal_path);
    let path_str = wal_path.to_string_lossy().into_owned();

    if dry_run {
        return Ok(StorageCleanupEntry {
            category: "wal_checkpoint".to_owned(),
            path: path_str,
            bytes: before_wal,
            action: if before_wal > 0 {
                StorageCleanupAction::WouldDelete
            } else {
                StorageCleanupAction::Skipped
            },
            reason: if before_wal > 0 {
                "Would truncate SQLite WAL file".to_owned()
            } else {
                "WAL file is already empty".to_owned()
            },
        });
    }

    let checkpoint_result: Result<(i64, i64, i64), rusqlite::Error> = {
        let db = state.db();
        db.connection().query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
    };

    match checkpoint_result {
        Ok((busy, _log, _checkpointed)) => {
            let after_wal = file_len(&wal_path);
            let reclaimed = before_wal.saturating_sub(after_wal);
            Ok(StorageCleanupEntry {
                category: "wal_checkpoint".to_owned(),
                path: path_str,
                bytes: reclaimed,
                action: StorageCleanupAction::Checkpointed,
                reason: if busy != 0 {
                    "WAL checkpoint partially blocked by active reader".to_owned()
                } else {
                    "Checkpointed and truncated SQLite WAL".to_owned()
                },
            })
        }
        Err(err) => Ok(StorageCleanupEntry {
            category: "wal_checkpoint".to_owned(),
            path: path_str,
            bytes: 0,
            action: StorageCleanupAction::Skipped,
            reason: format!("WAL checkpoint failed: {err}"),
        }),
    }
}

fn run_vacuum(state: &AppState, db_path: &Path, dry_run: bool) -> Result<StorageCleanupEntry> {
    let path_str = db_path.to_string_lossy().into_owned();
    let (before_db, before_wal, _) = measure_sqlite_files(db_path);
    let before_total = before_db.saturating_add(before_wal);

    if dry_run {
        let free_bytes: u64 = {
            let db = state.db();
            let conn = db.connection();
            let page_size: i64 = conn
                .query_row("PRAGMA page_size", [], |row| row.get(0))
                .unwrap_or(0);
            let freelist: i64 = conn
                .query_row("PRAGMA freelist_count", [], |row| row.get(0))
                .unwrap_or(0);
            (page_size.max(0) as u64).saturating_mul(freelist.max(0) as u64)
        };
        return Ok(StorageCleanupEntry {
            category: "vacuum".to_owned(),
            path: path_str,
            bytes: free_bytes,
            action: if free_bytes > 0 {
                StorageCleanupAction::WouldDelete
            } else {
                StorageCleanupAction::Skipped
            },
            reason: if free_bytes > 0 {
                "Would reclaim free SQLite pages via VACUUM".to_owned()
            } else {
                "No free SQLite pages to reclaim".to_owned()
            },
        });
    }

    let vacuum_result = {
        let db = state.db();
        db.connection().execute_batch("VACUUM;")
    };
    match vacuum_result {
        Ok(()) => {
            let (after_db, after_wal, _) = measure_sqlite_files(db_path);
            let reclaimed = before_total.saturating_sub(after_db.saturating_add(after_wal));
            Ok(StorageCleanupEntry {
                category: "vacuum".to_owned(),
                path: path_str,
                bytes: reclaimed,
                action: StorageCleanupAction::Checkpointed,
                reason: "Compacted SQLite database with VACUUM".to_owned(),
            })
        }
        Err(err) => Ok(StorageCleanupEntry {
            category: "vacuum".to_owned(),
            path: path_str,
            bytes: 0,
            action: StorageCleanupAction::Skipped,
            reason: format!("VACUUM failed: {err}"),
        }),
    }
}

#[cfg(unix)]
fn disk_usage(path: &Path) -> (u64, u64, f64) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let mut probe = path.to_path_buf();
    while !probe.exists() {
        let Some(parent) = probe.parent() else {
            break;
        };
        if parent == probe {
            break;
        }
        probe = parent.to_path_buf();
    }
    let Ok(c_path) = CString::new(probe.as_os_str().as_bytes()) else {
        return (0, 0, 0.0);
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return (0, 0, 0.0);
    }
    #[allow(clippy::unnecessary_cast)]
    let frsize = stat.f_frsize as u64;
    #[allow(clippy::unnecessary_cast)]
    let blocks = stat.f_blocks as u64;
    #[allow(clippy::unnecessary_cast)]
    let bavail = stat.f_bavail as u64;
    let total = blocks.saturating_mul(frsize);
    let available = bavail.saturating_mul(frsize);
    let used_percent = if total > 0 {
        ((total.saturating_sub(available)) as f64 / total as f64) * 100.0
    } else {
        0.0
    };
    (total, available, used_percent)
}

#[cfg(not(unix))]
fn disk_usage(_path: &Path) -> (u64, u64, f64) {
    (0, 0, 0.0)
}
