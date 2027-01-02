use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};

/// Default bounded size of the read-only WAL connection pool for file-backed databases.
pub const DEFAULT_READ_POOL_SIZE: usize = 6;
const PREPARED_STMT_CACHE_CAPACITY: usize = 256;
const READER_MMAP_SIZE_BYTES: i64 = 268_435_456;
const READER_CACHE_SIZE_KIB: i64 = -16_000;
const BUSY_TIMEOUT_MS: i64 = 5_000;

const SCHEMA_SQL: &str = include_str!("schema.sql");

/// Ensures `dir` exists and, on Unix, is a directory with mode `0o700`.
pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .with_context(|| format!("failed to create directory {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let meta = std::fs::symlink_metadata(dir)
            .with_context(|| format!("failed to stat directory {}", dir.display()))?;
        if !meta.file_type().is_dir() {
            anyhow::bail!("path {} is not a directory", dir.display());
        }
        if meta.permissions().mode() & 0o777 != 0o700 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .with_context(|| format!("failed to set 0o700 permissions on {}", dir.display()))?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn precreate_private_file(path: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt as _;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("failed to open or create {}", path.display()))?;
    Ok(())
}

#[cfg(unix)]
fn tighten_file_mode_0600(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                anyhow::bail!(
                    "refusing to set permissions on non-regular file {}",
                    path.display()
                );
            }
            if meta.permissions().mode() & 0o777 != 0o600 {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                    .with_context(|| {
                        format!("failed to set 0o600 permissions on {}", path.display())
                    })?;
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err).with_context(|| format!("failed to stat {}", path.display())),
    }
}

#[cfg(unix)]
fn tighten_database_files(path: &Path) -> Result<()> {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    let mut shm = path.as_os_str().to_owned();
    shm.push("-shm");
    tighten_file_mode_0600(path)?;
    tighten_file_mode_0600(Path::new(&wal))?;
    tighten_file_mode_0600(Path::new(&shm))?;
    Ok(())
}

struct ReadPoolState {
    idle: Vec<Connection>,
    open_count: usize,
    max_size: usize,
}

struct ReadPoolInner {
    path: PathBuf,
    state: Mutex<ReadPoolState>,
    available: Condvar,
}

impl ReadPoolInner {
    fn open_reader_connection(&self) -> Result<Connection> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&self.path, flags).with_context(|| {
            format!(
                "failed to open read-only sqlite connection {}",
                self.path.display()
            )
        })?;
        conn.pragma_update(None, "query_only", "ON")
            .context("failed to enable query_only on read connection")?;
        conn.pragma_update(None, "busy_timeout", BUSY_TIMEOUT_MS)
            .context("failed to set busy_timeout on read connection")?;
        let _ = conn.pragma_update(None, "mmap_size", READER_MMAP_SIZE_BYTES);
        let _ = conn.pragma_update(None, "cache_size", READER_CACHE_SIZE_KIB);
        let _ = conn.pragma_update(None, "temp_store", "MEMORY");
        conn.set_prepared_statement_cache_capacity(PREPARED_STMT_CACHE_CAPACITY);
        Ok(conn)
    }

    fn checkout(&self) -> Result<ReadGuard<'_>> {
        let mut state = self.state.lock().expect("read pool mutex poisoned");
        loop {
            if let Some(conn) = state.idle.pop() {
                return Ok(ReadGuard {
                    pool: self,
                    conn: Some(conn),
                });
            }
            if state.open_count < state.max_size {
                state.open_count += 1;
                drop(state);
                match self.open_reader_connection() {
                    Ok(conn) => {
                        return Ok(ReadGuard {
                            pool: self,
                            conn: Some(conn),
                        });
                    }
                    Err(err) => {
                        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        state.open_count -= 1;
                        self.available.notify_one();
                        return Err(err);
                    }
                }
            }
            state = self.available.wait(state).expect("read pool mutex poisoned");
        }
    }
}

struct ReadGuard<'a> {
    pool: &'a ReadPoolInner,
    conn: Option<Connection>,
}

impl std::ops::Deref for ReadGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.conn.as_ref().expect("read guard connection missing")
    }
}

impl std::ops::DerefMut for ReadGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.conn.as_mut().expect("read guard connection missing")
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            state.idle.push(conn);
            self.pool.available.notify_one();
        }
    }
}

/// Cheaply cloneable bounded pool of read-only SQLite WAL connections.
///
/// File-backed databases use dedicated `SQLITE_OPEN_READ_ONLY` connections so reads never
/// block on the writer mutex. In-memory databases store `None` and transparently fall back
/// to the primary `Mutex<Database>`.
#[derive(Clone)]
pub struct ReadPool {
    inner: Option<Arc<ReadPoolInner>>,
}

impl ReadPool {
    /// Returns a no-op pool that always falls back to the primary writer connection.
    pub fn none() -> Self {
        Self { inner: None }
    }

    /// Creates a lazy bounded read-only pool pointing at a WAL-mode database file.
    pub fn for_file(path: PathBuf, max_size: usize) -> Self {
        Self {
            inner: Some(Arc::new(ReadPoolInner {
                path,
                state: Mutex::new(ReadPoolState {
                    idle: Vec::with_capacity(max_size.max(1)),
                    open_count: 0,
                    max_size: max_size.max(1),
                }),
                available: Condvar::new(),
            })),
        }
    }

    /// Returns `true` when this pool serves reads on separate WAL read-only connections.
    pub fn is_pooled(&self) -> bool {
        self.inner.is_some()
    }

    /// Executes a read-only closure on a pooled WAL connection (never locking `writer`),
    /// or falls back to locking `writer` for `:memory:` databases.
    pub fn with_connection<T, F>(&self, writer: &Mutex<Database>, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        if let Some(inner) = &self.inner {
            let guard = inner.checkout()?;
            f(&guard)
        } else {
            let db = writer.lock().expect("database mutex poisoned");
            f(db.connection())
        }
    }

    /// Executes a read-only closure with `&mut Connection` on a pooled WAL connection,
    /// or falls back to locking `writer` for `:memory:` databases.
    pub fn with_connection_mut<T, F>(&self, writer: &Mutex<Database>, f: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T>,
    {
        if let Some(inner) = &self.inner {
            let mut guard = inner.checkout()?;
            f(&mut guard)
        } else {
            let mut db = writer.lock().expect("database mutex poisoned");
            f(db.connection_mut())
        }
    }

    /// Executes a read-only closure inside a `DEFERRED` SQLite transaction so multiple
    /// queries observe a single consistent WAL snapshot without locking `writer`.
    pub fn with_read_transaction<T, F>(&self, writer: &Mutex<Database>, f: F) -> Result<T>
    where
        F: FnOnce(&Transaction<'_>) -> Result<T>,
    {
        self.with_connection_mut(writer, |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let out = f(&tx)?;
            drop(tx);
            Ok(out)
        })
    }
}

/// SQLite persistence handle for cgear-server.
pub struct Database {
    conn: Connection,
    read_pool: ReadPool,
}

impl Database {
    /// Opens (or creates) a SQLite database at `path`, enables WAL and foreign keys,
    /// and initializes the schema idempotently.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            ensure_private_dir(parent)
                .with_context(|| format!("failed to create database dir {}", parent.display()))?;
        }
        #[cfg(unix)]
        precreate_private_file(path)?;
        let conn = Connection::open(path)
            .with_context(|| format!("failed to open sqlite database {}", path.display()))?;
        let mut db = Self::init(conn, true)?;
        #[cfg(unix)]
        tighten_database_files(path)?;
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        db.read_pool = ReadPool::for_file(resolved, DEFAULT_READ_POOL_SIZE);
        Ok(db)
    }

    /// Opens an in-memory SQLite database with foreign keys and schema initialized.
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().context("failed to open in-memory sqlite db")?;
        Self::init(conn, false)
    }

    fn init(conn: Connection, enable_wal: bool) -> Result<Self> {
        if enable_wal {
            conn.pragma_update(None, "journal_mode", "WAL")
                .context("failed to enable WAL mode")?;
            conn.pragma_update(None, "synchronous", "NORMAL")
                .context("failed to set synchronous=NORMAL")?;
            let _ = conn.pragma_update(None, "mmap_size", READER_MMAP_SIZE_BYTES);
        }
        conn.pragma_update(None, "foreign_keys", "ON")
            .context("failed to enable foreign_keys")?;
        conn.pragma_update(None, "busy_timeout", BUSY_TIMEOUT_MS)
            .context("failed to set busy_timeout")?;
        let _ = conn.pragma_update(None, "cache_size", -64_000i64);
        let _ = conn.pragma_update(None, "temp_store", "MEMORY");
        conn.set_prepared_statement_cache_capacity(PREPARED_STMT_CACHE_CAPACITY);
        conn.execute_batch(SCHEMA_SQL)
            .context("failed to initialize sqlite schema")?;
        Self::ensure_column(&conn, "runs", "queue_order", "INTEGER")?;
        Self::ensure_column(&conn, "runs", "output_schema_json", "TEXT")?;
        Self::ensure_column(&conn, "runs", "structured_output_json", "TEXT")?;
        Self::ensure_column(
            &conn,
            "runs",
            "fresh_context",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        Self::ensure_column(
            &conn,
            "threads",
            "queue_held",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        Self::ensure_column(&conn, "threads", "limit_recovery_json", "TEXT")?;
        Self::ensure_column(&conn, "threads", "snoozed_until", "TEXT")?;
        Self::ensure_column(&conn, "threads", "last_visited_at", "TEXT")?;
        Self::ensure_column(
            &conn,
            "threads",
            "unread_override",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        Self::ensure_column(
            &conn,
            "threads",
            "tags_json",
            "TEXT NOT NULL DEFAULT '[]'",
        )?;
        Self::ensure_column(&conn, "threads", "group_json", "TEXT")?;
        Self::ensure_column(
            &conn,
            "threads",
            "side_chat",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        Self::ensure_column(&conn, "threads", "side_chat_context_thread_id", "TEXT")?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_threads_limit_recovery
             ON threads(id)
             WHERE limit_recovery_json IS NOT NULL",
            [],
        )
        .context("failed to create idx_threads_limit_recovery index")?;
        Self::ensure_column(
            &conn,
            "delegated_tasks",
            "wake_policy",
            "TEXT NOT NULL DEFAULT 'on_complete'",
        )?;
        Self::ensure_column(
            &conn,
            "delegated_tasks",
            "observed_by_parent_run_id",
            "TEXT",
        )?;
        Self::ensure_column(
            &conn,
            "delegated_tasks",
            "notification_disposed_at",
            "TEXT",
        )?;
        Self::ensure_column(
            &conn,
            "scheduled_tasks",
            "thread_strategy",
            "TEXT NOT NULL DEFAULT 'reuse'",
        )?;
        Self::ensure_column(
            &conn,
            "scheduled_tasks",
            "model_selection_json",
            "TEXT",
        )?;
        Self::ensure_column(&conn, "scheduled_tasks", "runtime_mode", "TEXT")?;
        Self::ensure_column(&conn, "scheduled_tasks", "workspace_mode", "TEXT")?;
        Self::ensure_column(&conn, "provider_sessions", "model_selection_json", "TEXT")?;
        Self::ensure_column(&conn, "provider_sessions", "cwd", "TEXT")?;
        Self::ensure_column(&conn, "peer_links", "last_checked_at", "TEXT")?;
        Self::ensure_column(&conn, "peer_links", "last_reachable_at", "TEXT")?;
        Self::ensure_column(&conn, "peer_links", "last_error", "TEXT")?;
        Self::migrate_nullable_project_ids(&conn)?;
        Ok(Self {
            conn,
            read_pool: ReadPool::none(),
        })
    }

    fn column_is_not_null(conn: &Connection, table: &str, column: &str) -> Result<bool> {
        let pragma = format!("PRAGMA table_info({table})");
        let mut stmt = conn.prepare(&pragma)?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, i64>(3)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows
            .iter()
            .any(|(name, notnull)| name == column && *notnull != 0))
    }

    fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
        let pragma = format!("PRAGMA table_info({table})");
        let mut stmt = conn.prepare(&pragma)?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(cols)
    }

    fn rebuild_table_preserving_common_columns(
        conn: &Connection,
        table: &str,
        temp_table: &str,
        create_temp_sql: &str,
        post_rename_sql: &str,
    ) -> Result<()> {
        conn.execute(&format!("DROP TABLE IF EXISTS {temp_table}"), [])?;
        conn.execute_batch(create_temp_sql)
            .with_context(|| format!("failed to create {temp_table}"))?;
        let old_cols = Self::table_columns(conn, table)?;
        let new_cols = Self::table_columns(conn, temp_table)?;
        let common: Vec<String> = new_cols
            .into_iter()
            .filter(|c| old_cols.iter().any(|o| o == c))
            .collect();
        let col_list = common.join(", ");
        let copy_sql = format!(
            "INSERT INTO {temp_table} ({col_list}) SELECT {col_list} FROM {table}"
        );
        conn.execute(&copy_sql, [])
            .with_context(|| format!("failed to copy rows from {table} into {temp_table}"))?;
        conn.execute(&format!("DROP TABLE {table}"), [])
            .with_context(|| format!("failed to drop old {table}"))?;
        conn.execute(&format!("ALTER TABLE {temp_table} RENAME TO {table}"), [])
            .with_context(|| format!("failed to rename {temp_table} to {table}"))?;
        if !post_rename_sql.trim().is_empty() {
            conn.execute_batch(post_rename_sql)
                .with_context(|| format!("failed to restore indexes/triggers for {table}"))?;
        }
        Ok(())
    }

    fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
        Ok(Self::table_columns(conn, table)?
            .iter()
            .any(|name| name == column))
    }

    fn has_legacy_scratch_triggers(conn: &Connection) -> Result<bool> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'trigger' AND name IN (
                 'trg_topics_scratch_kind_insert',
                 'trg_topics_scratch_kind_update',
                 'trg_topic_projects_user_only_insert',
                 'trg_topic_projects_user_only_update',
                 'trg_projects_scratch_kind_immutable_update'
             )",
            [],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Idempotent startup migration removing legacy `topic_scratch` pseudo-projects,
    /// dropping `projects.project_kind`, `topics.scratch_project_id`, and the 5 legacy
    /// scratch triggers, and ensuring `threads.project_id` / `scheduled_tasks.project_id`
    /// are nullable.
    fn migrate_nullable_project_ids(conn: &Connection) -> Result<()> {
        let rebuild_threads = Self::column_is_not_null(conn, "threads", "project_id")?;
        let rebuild_projects = Self::table_has_column(conn, "projects", "project_kind")?;
        let rebuild_topics = Self::table_has_column(conn, "topics", "scratch_project_id")?;
        let rebuild_scheduled = Self::column_is_not_null(conn, "scheduled_tasks", "project_id")?;
        let drop_legacy_triggers = Self::has_legacy_scratch_triggers(conn)?;
        let any_rebuild =
            rebuild_threads || rebuild_projects || rebuild_topics || rebuild_scheduled;

        if !any_rebuild && !drop_legacy_triggers {
            return Ok(());
        }

        if !any_rebuild && drop_legacy_triggers {
            conn.execute_batch(
                "DROP TRIGGER IF EXISTS trg_topics_scratch_kind_insert;
                 DROP TRIGGER IF EXISTS trg_topics_scratch_kind_update;
                 DROP TRIGGER IF EXISTS trg_topic_projects_user_only_insert;
                 DROP TRIGGER IF EXISTS trg_topic_projects_user_only_update;
                 DROP TRIGGER IF EXISTS trg_projects_scratch_kind_immutable_update;",
            )
            .context("failed to drop legacy topic scratch triggers")?;
            return Ok(());
        }

        // SQLite requires foreign_keys=OFF outside a transaction when rebuilding referenced tables.
        conn.pragma_update(None, "foreign_keys", "OFF")
            .context("failed to disable foreign_keys for legacy scratch removal migration")?;

        let migration_result = (|| -> Result<()> {
            conn.execute_batch("BEGIN IMMEDIATE;")
                .context("failed to begin legacy scratch removal migration transaction")?;

            let inner = (|| -> Result<()> {
                // Drop cross-table triggers referencing `threads`/`topics`/`projects` before
                // rebuilding any of them; SQLite validates other tables' triggers during rename.
                conn.execute_batch(
                    "DROP TRIGGER IF EXISTS trg_threads_no_attach_lead_update;
                     DROP TRIGGER IF EXISTS trg_topics_scratch_kind_insert;
                     DROP TRIGGER IF EXISTS trg_topics_scratch_kind_update;
                     DROP TRIGGER IF EXISTS trg_topic_projects_user_only_insert;
                     DROP TRIGGER IF EXISTS trg_topic_projects_user_only_update;
                     DROP TRIGGER IF EXISTS trg_topics_lead_not_attached_insert;
                     DROP TRIGGER IF EXISTS trg_topics_lead_not_attached_update;
                     DROP TRIGGER IF EXISTS trg_topics_forbid_delete_active;
                     DROP TRIGGER IF EXISTS trg_projects_scratch_kind_immutable_update;",
                )
                .context("failed to drop triggers before legacy scratch removal migration")?;

                if rebuild_threads {
                    Self::rebuild_table_preserving_common_columns(
                        conn,
                        "threads",
                        "threads_new_nullable_project",
                        "CREATE TABLE threads_new_nullable_project (
                            id TEXT PRIMARY KEY,
                            project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
                            title TEXT NOT NULL,
                            created_by TEXT NOT NULL,
                            creation_source TEXT NOT NULL,
                            provider_instance_id TEXT NOT NULL,
                            model_selection_json TEXT NOT NULL,
                            runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
                            interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
                            parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
                            relationship_to_parent TEXT CHECK (relationship_to_parent IS NULL OR relationship_to_parent IN ('fork', 'subagent')),
                            root_thread_id TEXT NOT NULL,
                            forked_from_thread_id TEXT,
                            forked_from_run_id TEXT,
                            status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'waiting_approval', 'error', 'interrupted')),
                            active_run_id TEXT,
                            latest_run_id TEXT,
                            active_provider_thread_id TEXT,
                            pending_request_count INTEGER NOT NULL DEFAULT 0,
                            item_count INTEGER NOT NULL DEFAULT 0,
                            last_error TEXT,
                            latest_message_preview TEXT,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL,
                            archived_at TEXT,
                            workspace_json TEXT,
                            link_origin_json TEXT,
                            handoff_json TEXT,
                            pinned_at TEXT,
                            goal_json TEXT,
                            queue_held INTEGER NOT NULL DEFAULT 0,
                            limit_recovery_json TEXT,
                            snoozed_until TEXT,
                            last_visited_at TEXT,
                            last_activity_at TEXT,
                            unread_override INTEGER NOT NULL DEFAULT 0,
                            tags_json TEXT NOT NULL DEFAULT '[]',
                            group_json TEXT,
                            side_chat INTEGER NOT NULL DEFAULT 0,
                            side_chat_context_thread_id TEXT,
                            session_epoch INTEGER NOT NULL DEFAULT 1,
                            attached_topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
                            context_policy TEXT NOT NULL DEFAULT 'normal' CHECK (context_policy IN ('normal', 'blind')),
                            lead_status_cascade_json TEXT
                        );",
                        "CREATE INDEX IF NOT EXISTS idx_threads_attached_topic
                            ON threads(attached_topic_id) WHERE attached_topic_id IS NOT NULL;
                        CREATE INDEX IF NOT EXISTS idx_threads_project_updated
                            ON threads(project_id, archived_at, updated_at DESC);
                        CREATE INDEX IF NOT EXISTS idx_threads_parent
                            ON threads(parent_thread_id);
                        CREATE INDEX IF NOT EXISTS idx_threads_limit_recovery
                            ON threads(id)
                            WHERE limit_recovery_json IS NOT NULL;",
                    )?;
                }

                if rebuild_scheduled {
                    Self::rebuild_table_preserving_common_columns(
                        conn,
                        "scheduled_tasks",
                        "scheduled_tasks_new_nullable_project",
                        "CREATE TABLE scheduled_tasks_new_nullable_project (
                            id TEXT PRIMARY KEY,
                            project_id TEXT,
                            thread_id TEXT,
                            name TEXT NOT NULL,
                            cron_expression TEXT,
                            run_at TEXT,
                            prompt TEXT NOT NULL,
                            enabled INTEGER NOT NULL DEFAULT 1,
                            thread_strategy TEXT NOT NULL DEFAULT 'reuse',
                            model_selection_json TEXT,
                            runtime_mode TEXT,
                            workspace_mode TEXT,
                            last_run_at TEXT,
                            next_run_at TEXT,
                            last_error TEXT,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL
                        );",
                        "",
                    )?;
                }

                if rebuild_topics {
                    Self::rebuild_table_preserving_common_columns(
                        conn,
                        "topics",
                        "topics_new_without_scratch",
                        "CREATE TABLE topics_new_without_scratch (
                            id TEXT PRIMARY KEY NOT NULL,
                            slug TEXT NOT NULL UNIQUE,
                            title TEXT NOT NULL,
                            brief_md TEXT NOT NULL DEFAULT '',
                            brief_revision INTEGER NOT NULL DEFAULT 1,
                            lead_thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE RESTRICT,
                            lead_mode TEXT NOT NULL DEFAULT 'read_only' CHECK (lead_mode IN ('read_only', 'full')),
                            strict_enforcement INTEGER NOT NULL DEFAULT 0 CHECK (strict_enforcement IN (0, 1)),
                            worker_runtime_ceiling TEXT NOT NULL DEFAULT 'full-access'
                                CHECK (worker_runtime_ceiling IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
                            automation_paused INTEGER NOT NULL DEFAULT 0 CHECK (automation_paused IN (0, 1)),
                            automation_pause_reason TEXT CHECK (automation_pause_reason IN ('manual', 'auto_turn_budget')),
                            max_auto_turns_per_human_turn INTEGER NOT NULL DEFAULT 15 CHECK (max_auto_turns_per_human_turn >= 0),
                            default_model_selection_json TEXT,
                            status TEXT NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'done', 'archived')),
                            revision INTEGER NOT NULL DEFAULT 1,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL,
                            archived_at TEXT
                        );",
                        "",
                    )?;
                }

                if rebuild_projects {
                    conn.execute(
                        "UPDATE threads
                         SET project_id = NULL
                         WHERE project_id IN (SELECT id FROM projects WHERE project_kind = 'topic_scratch')",
                        [],
                    )
                    .context("failed to detach threads from legacy topic scratch projects")?;
                    conn.execute(
                        "UPDATE scheduled_tasks
                         SET project_id = NULL
                         WHERE project_id IN (SELECT id FROM projects WHERE project_kind = 'topic_scratch')",
                        [],
                    )
                    .context("failed to detach scheduled_tasks from legacy topic scratch projects")?;
                    let has_memory_table: bool = conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'topic_memory_entries')",
                        [],
                        |row| row.get(0),
                    )?;
                    if has_memory_table {
                        conn.execute(
                            "UPDATE topic_memory_entries
                             SET project_id = NULL
                             WHERE project_id IN (SELECT id FROM projects WHERE project_kind = 'topic_scratch')",
                            [],
                        )
                        .context("failed to clear legacy scratch project_id on topic_memory_entries")?;
                    }
                    let deleted_scratch_ids: Vec<String> = {
                        let mut stmt = conn.prepare(
                            "SELECT id FROM projects WHERE project_kind = 'topic_scratch' ORDER BY id",
                        )?;
                        let ids = stmt
                            .query_map([], |row| row.get::<_, String>(0))?
                            .collect::<std::result::Result<Vec<_>, _>>()?;
                        ids
                    };
                    conn.execute(
                        "DELETE FROM projects WHERE project_kind = 'topic_scratch'",
                        [],
                    )
                    .context("failed to delete legacy topic scratch project rows")?;

                    if !deleted_scratch_ids.is_empty() {
                        let now = cgear_contracts::IsoDateTime::now();
                        for scratch_id in &deleted_scratch_ids {
                            let next_version: i64 = conn.query_row(
                                "SELECT COALESCE(MAX(stream_version), 0) + 1
                                 FROM events
                                 WHERE aggregate_kind = 'project' AND stream_id = ?1",
                                [scratch_id.as_str()],
                                |row| row.get(0),
                            )?;
                            let payload = serde_json::to_string(
                                &cgear_contracts::OrchestrationEvent::ProjectDeleted {
                                    project_id: cgear_contracts::ProjectId::new(scratch_id.clone()),
                                },
                            )
                            .context("failed to serialize projectDeleted event for legacy scratch")?;
                            conn.execute(
                                "INSERT INTO events (event_id, aggregate_kind, stream_id, stream_version, event_type, command_id, payload_json, occurred_at)
                                 VALUES (?1, 'project', ?2, ?3, 'projectDeleted', NULL, ?4, ?5)",
                                rusqlite::params![
                                    format!("evt_mig_del_{}", uuid::Uuid::new_v4()),
                                    scratch_id.as_str(),
                                    next_version,
                                    payload,
                                    now.as_str(),
                                ],
                            )
                            .context("failed to append projectDeleted event for legacy scratch")?;
                        }
                        let new_head: i64 = conn.query_row(
                            "SELECT MAX(
                                COALESCE((SELECT MAX(sequence) FROM events), 0),
                                COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)
                            )",
                            [],
                            |row| row.get(0),
                        )?;
                        let current_pruned: i64 = conn
                            .query_row(
                                "SELECT value FROM environment_meta WHERE key = 'events_pruned_through_seq'",
                                [],
                                |row| row.get::<_, String>(0),
                            )
                            .ok()
                            .and_then(|s| s.parse::<i64>().ok())
                            .unwrap_or(0);
                        if new_head > current_pruned {
                            conn.execute(
                                "INSERT INTO environment_meta (key, value, updated_at)
                                 VALUES ('events_pruned_through_seq', ?1, ?2)
                                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                                rusqlite::params![new_head.to_string(), now.as_str()],
                            )
                            .context("failed to advance events_pruned_through_seq after legacy scratch removal")?;
                        }
                    }

                    Self::rebuild_table_preserving_common_columns(
                        conn,
                        "projects",
                        "projects_new_without_kind",
                        "CREATE TABLE projects_new_without_kind (
                            id TEXT PRIMARY KEY,
                            title TEXT NOT NULL,
                            workspace_root TEXT NOT NULL,
                            default_model_selection_json TEXT,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL,
                            archived_at TEXT
                        );",
                        "CREATE INDEX IF NOT EXISTS idx_projects_updated_at
                            ON projects(archived_at, updated_at DESC);",
                    )?;
                }

                conn.execute_batch(
                    "CREATE TRIGGER IF NOT EXISTS trg_threads_no_attach_lead_update
                    BEFORE UPDATE OF attached_topic_id ON threads
                    WHEN NEW.attached_topic_id IS NOT NULL
                     AND EXISTS (SELECT 1 FROM topics WHERE lead_thread_id = NEW.id)
                    BEGIN
                        SELECT RAISE(ABORT, 'lead thread cannot be attached to another topic');
                    END;
                    CREATE TRIGGER IF NOT EXISTS trg_topics_lead_not_attached_insert
                    BEFORE INSERT ON topics
                    WHEN (SELECT attached_topic_id FROM threads WHERE id = NEW.lead_thread_id) IS NOT NULL
                    BEGIN
                        SELECT RAISE(ABORT, 'attached thread cannot become a topic lead');
                    END;
                    CREATE TRIGGER IF NOT EXISTS trg_topics_lead_not_attached_update
                    BEFORE UPDATE OF lead_thread_id ON topics
                    WHEN (SELECT attached_topic_id FROM threads WHERE id = NEW.lead_thread_id) IS NOT NULL
                    BEGIN
                        SELECT RAISE(ABORT, 'attached thread cannot become a topic lead');
                    END;
                    CREATE TRIGGER IF NOT EXISTS trg_topics_forbid_delete_active
                    BEFORE DELETE ON topics
                    WHEN OLD.status != 'archived'
                    BEGIN
                        SELECT RAISE(ABORT, 'archive topic before deletion');
                    END;",
                )
                .context("failed to restore triggers after legacy scratch removal migration")?;

                let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
                let violations: Vec<(String, i64, String, i64)> = stmt
                    .query_map([], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                    })?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                if !violations.is_empty() {
                    anyhow::bail!(
                        "foreign key check failed during legacy scratch removal migration: {violations:?}"
                    );
                }

                Ok(())
            })();

            match inner {
                Ok(()) => {
                    conn.execute_batch("COMMIT;")
                        .context("failed to commit legacy scratch removal migration")?;
                    Ok(())
                }
                Err(err) => {
                    let _ = conn.execute_batch("ROLLBACK;");
                    Err(err)
                }
            }
        })();

        conn.pragma_update(None, "foreign_keys", "ON")
            .context("failed to re-enable foreign_keys after legacy scratch removal migration")?;
        migration_result?;
        Ok(())
    }

    fn ensure_column(
        conn: &Connection,
        table: &str,
        column: &str,
        definition: &str,
    ) -> Result<()> {
        let pragma = format!("PRAGMA table_info({table})");
        let mut stmt = conn.prepare(&pragma)?;
        let exists = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<Vec<_>, _>>()?
            .iter()
            .any(|name| name == column);
        drop(stmt);
        if !exists {
            let alter = format!("ALTER TABLE {table} ADD COLUMN {column} {definition}");
            conn.execute(&alter, []).with_context(|| {
                format!("failed to add column {table}.{column}")
            })?;
        }
        Ok(())
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    /// Returns a clone of the bounded WAL read-only connection pool (or a fallback pool
    /// for in-memory databases).
    pub fn read_pool(&self) -> ReadPool {
        self.read_pool.clone()
    }

    /// Runs a read-only closure on a pooled WAL read connection when file-backed,
    /// falling back to the primary connection for in-memory databases.
    pub fn with_read_connection<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        if let Some(inner) = &self.read_pool.inner {
            let guard = inner.checkout()?;
            f(&guard)
        } else {
            f(&self.conn)
        }
    }

    /// Runs `f` inside an immediate SQLite transaction, committing on `Ok` and rolling back on `Err`.
    pub fn transaction<T, E, F>(&mut self, f: F) -> std::result::Result<T, E>
    where
        E: From<rusqlite::Error>,
        F: FnOnce(&Transaction<'_>) -> std::result::Result<T, E>,
    {
        let tx = self.conn.transaction()?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPECTED_TABLES: &[&str] = &[
        "environment_meta",
        "projects",
        "layerfs_mount_lifecycle",
        "threads",
        "runs",
        "turn_items",
        "runtime_requests",
        "delegated_tasks",
        "delegated_task_contexts",
        "delegated_completion_delivery",
        "delegated_task_acceptance",
        "delegated_result_reports",
        "notification_mailbox",
        "events",
        "command_receipts",
        "effect_outbox",
        "provider_sessions",
        "pairing_links",
        "auth_sessions",
        "checkpoints",
        "peer_links",
        "thread_handoffs",
        "remote_delegations",
        "server_settings",
        "mcp_servers",
        "scheduled_tasks",
        "restart_recovery_state",
        "thread_pull_requests",
        "thread_issues",
    ];

    #[test]
    fn open_in_memory_initializes_schema_and_foreign_keys() {
        let mut db = Database::open_in_memory().expect("open_in_memory should succeed");

        let fk_enabled: i64 = db
            .connection()
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .expect("query foreign_keys");
        assert_eq!(fk_enabled, 1, "foreign_keys pragma must be enabled");

        let tables: Vec<String> = {
            let mut stmt = db
                .connection()
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
                .expect("prepare table list");
            let rows = stmt
                .query_map([], |row| row.get(0))
                .expect("query table list")
                .collect::<std::result::Result<_, _>>()
                .expect("collect table names");
            rows
        };

        for expected in EXPECTED_TABLES {
            assert!(
                tables.iter().any(|t| t == expected),
                "missing expected table: {expected} (found: {tables:?})"
            );
        }

        // Verify transaction commit helper.
        db.transaction(|tx| -> rusqlite::Result<()> {
            tx.execute(
                "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)",
                ["env_id", "env_test", "2026-12-22T00:00:00.000Z"],
            )?;
            Ok(())
        })
        .expect("transaction commit should succeed");

        let val: String = db
            .connection()
            .query_row(
                "SELECT value FROM environment_meta WHERE key = 'env_id'",
                [],
                |row| row.get(0),
            )
            .expect("read committed row");
        assert_eq!(val, "env_test");

        // Verify transaction rollback on error.
        let err: rusqlite::Result<()> = db.transaction(|tx| {
            tx.execute(
                "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)",
                ["rolled_back", "nope", "2026-12-22T00:00:00.000Z"],
            )?;
            Err(rusqlite::Error::InvalidQuery)
        });
        assert!(err.is_err());

        let count: i64 = db
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM environment_meta WHERE key = 'rolled_back'",
                [],
                |row| row.get(0),
            )
            .expect("count rolled back rows");
        assert_eq!(count, 0);
    }

    #[cfg(unix)]
    #[test]
    fn open_enforces_private_dir_and_database_permissions() {
        use std::os::unix::fs::PermissionsExt as _;

        let root = std::env::temp_dir().join(format!("cgear-db-perms-{}", uuid::Uuid::new_v4()));
        let data_dir = root.join("nested").join("data");
        // Pre-create with permissive mode to verify tightening.
        std::fs::create_dir_all(&data_dir).expect("create permissive dir");
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o755))
            .expect("chmod permissive dir");

        let db_path = data_dir.join("cgear.db");
        let db = Database::open(&db_path).expect("open database");

        let dir_mode = std::fs::symlink_metadata(&data_dir)
            .expect("stat data dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "data dir must be 0o700");

        let db_mode = std::fs::symlink_metadata(&db_path)
            .expect("stat db")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(db_mode, 0o600, "cgear.db must be 0o600");

        for suffix in ["-wal", "-shm"] {
            let sidecar = data_dir.join(format!("cgear.db{suffix}"));
            if let Ok(meta) = std::fs::symlink_metadata(&sidecar) {
                assert_eq!(
                    meta.permissions().mode() & 0o777,
                    0o600,
                    "{} must be 0o600",
                    sidecar.display()
                );
            }
        }

        drop(db);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_legacy_topic_scratch_db_is_lossless_and_idempotent() {
        let root = std::env::temp_dir().join(format!("cgear-db-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp root");
        let db_path = root.join("cgear.db");

        // Build a legacy DB with NOT NULL project_id / scratch_project_id and altered column order.
        {
            let conn = Connection::open(&db_path).expect("open legacy db");
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    project_kind TEXT NOT NULL DEFAULT 'user' CHECK (project_kind IN ('user', 'topic_scratch')),
                    default_model_selection_json TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT
                );
                CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    created_by TEXT NOT NULL,
                    creation_source TEXT NOT NULL,
                    provider_instance_id TEXT NOT NULL,
                    model_selection_json TEXT NOT NULL,
                    runtime_mode TEXT NOT NULL,
                    interaction_mode TEXT NOT NULL,
                    parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
                    relationship_to_parent TEXT,
                    root_thread_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    active_run_id TEXT,
                    latest_run_id TEXT,
                    active_provider_thread_id TEXT,
                    pending_request_count INTEGER NOT NULL DEFAULT 0,
                    item_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    latest_message_preview TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    workspace_json TEXT,
                    link_origin_json TEXT,
                    handoff_json TEXT,
                    pinned_at TEXT,
                    goal_json TEXT,
                    queue_held INTEGER NOT NULL DEFAULT 0,
                    limit_recovery_json TEXT,
                    snoozed_until TEXT,
                    last_visited_at TEXT,
                    unread_override INTEGER NOT NULL DEFAULT 0,
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    group_json TEXT,
                    side_chat INTEGER NOT NULL DEFAULT 0,
                    side_chat_context_thread_id TEXT,
                    forked_from_thread_id TEXT,
                    forked_from_run_id TEXT,
                    session_epoch INTEGER NOT NULL DEFAULT 1,
                    attached_topic_id TEXT,
                    context_policy TEXT NOT NULL DEFAULT 'normal',
                    lead_status_cascade_json TEXT,
                    last_activity_at TEXT
                );
                CREATE TABLE topics (
                    id TEXT PRIMARY KEY NOT NULL,
                    slug TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    brief_md TEXT NOT NULL DEFAULT '',
                    brief_revision INTEGER NOT NULL DEFAULT 1,
                    lead_thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE RESTRICT,
                    scratch_project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE RESTRICT,
                    lead_mode TEXT NOT NULL DEFAULT 'read_only',
                    strict_enforcement INTEGER NOT NULL DEFAULT 0,
                    worker_runtime_ceiling TEXT NOT NULL DEFAULT 'full-access',
                    automation_paused INTEGER NOT NULL DEFAULT 0,
                    automation_pause_reason TEXT,
                    max_auto_turns_per_human_turn INTEGER NOT NULL DEFAULT 15,
                    default_model_selection_json TEXT,
                    status TEXT NOT NULL DEFAULT 'active',
                    revision INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT
                );
                CREATE TABLE topic_projects (
                    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
                    is_primary INTEGER NOT NULL DEFAULT 0,
                    note TEXT NOT NULL DEFAULT '',
                    added_at TEXT NOT NULL,
                    PRIMARY KEY (topic_id, project_id)
                );
                CREATE TABLE topic_memory_entries (
                    id TEXT PRIMARY KEY NOT NULL,
                    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
                    slug TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    content TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '',
                    injection_scope TEXT NOT NULL DEFAULT 'on_demand',
                    status TEXT NOT NULL DEFAULT 'active',
                    locked INTEGER NOT NULL DEFAULT 0,
                    author TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1,
                    source_anchors_json TEXT NOT NULL DEFAULT '[]',
                    event_date TEXT,
                    review_after TEXT,
                    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE (topic_id, slug)
                );
                CREATE TABLE runs (
                    id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    ordinal INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    provider_instance_id TEXT NOT NULL,
                    model_selection_json TEXT NOT NULL,
                    runtime_mode TEXT NOT NULL,
                    interaction_mode TEXT NOT NULL,
                    created_by TEXT NOT NULL,
                    creation_source TEXT NOT NULL,
                    parent_run_id TEXT,
                    delegated_task_id TEXT,
                    requested_at TEXT NOT NULL,
                    started_at TEXT,
                    completed_at TEXT,
                    error TEXT,
                    attachments_json TEXT,
                    usage_json TEXT,
                    queue_order INTEGER,
                    follows_thread_selection INTEGER NOT NULL DEFAULT 0,
                    output_schema_json TEXT,
                    structured_output_json TEXT,
                    fresh_context INTEGER NOT NULL DEFAULT 0,
                    delegation_grant_json TEXT,
                    UNIQUE (thread_id, ordinal)
                );
                CREATE TABLE turn_items (
                    id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
                    ordinal INTEGER NOT NULL,
                    history_seq INTEGER NOT NULL,
                    item_type TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE (thread_id, ordinal),
                    UNIQUE (thread_id, history_seq)
                );
                CREATE TABLE delegated_tasks (
                    task_id TEXT PRIMARY KEY,
                    parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    child_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    child_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
                    title TEXT NOT NULL,
                    role TEXT,
                    model_selection_json TEXT NOT NULL,
                    runtime_mode TEXT NOT NULL,
                    interaction_mode TEXT NOT NULL,
                    work_state TEXT NOT NULL,
                    status TEXT NOT NULL,
                    summary TEXT,
                    has_pending_question INTEGER NOT NULL DEFAULT 0,
                    has_pending_approval INTEGER NOT NULL DEFAULT 0,
                    client_request_id TEXT,
                    wake_policy TEXT NOT NULL DEFAULT 'on_complete',
                    observed_by_parent_run_id TEXT,
                    notification_disposed_at TEXT,
                    preset_json TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    completed_at TEXT
                );
                CREATE TABLE scheduled_tasks (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    thread_id TEXT,
                    name TEXT NOT NULL,
                    cron_expression TEXT,
                    run_at TEXT,
                    prompt TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    last_run_at TEXT,
                    next_run_at TEXT,
                    last_error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE events (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT NOT NULL UNIQUE,
                    aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('project', 'thread', 'topic')),
                    stream_id TEXT NOT NULL,
                    stream_version INTEGER NOT NULL,
                    event_type TEXT NOT NULL,
                    command_id TEXT,
                    payload_json TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    UNIQUE (aggregate_kind, stream_id, stream_version)
                );
                INSERT INTO projects (id, title, workspace_root, project_kind, created_at, updated_at)
                    VALUES ('p_user', 'User Repo', '/tmp/user-repo', 'user', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
                           ('p_scratch', 'Topic Scratch', '/tmp/scratch-1', 'topic_scratch', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO events (event_id, aggregate_kind, stream_id, stream_version, event_type, command_id, payload_json, occurred_at)
                    VALUES ('evt_scratch_upsert', 'project', 'p_scratch', 1, 'projectUpserted', NULL, '{\"type\":\"projectUpserted\",\"project\":{\"id\":\"p_scratch\",\"title\":\"Topic Scratch\",\"workspaceRoot\":\"/tmp/scratch-1\",\"defaultModelSelection\":null,\"createdAt\":\"2026-01-01T00:00:00Z\",\"updatedAt\":\"2026-01-01T00:00:00Z\",\"archivedAt\":null}}', '2026-01-01T00:00:00Z');
                INSERT INTO threads (id, project_id, title, created_by, creation_source, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, root_thread_id, status, created_at, updated_at, last_activity_at)
                    VALUES ('t_lead', 'p_scratch', 'Topic Lead', 'user', 'client', 'pi', '{\"instanceId\":\"pi\",\"model\":\"test\"}', 'approval-required', 'default', 't_lead', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'),
                           ('t_worker', 'p_user', 'Worker', 'agent', 'mcp', 'pi', '{\"instanceId\":\"pi\",\"model\":\"test\"}', 'auto', 'default', 't_lead', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
                INSERT INTO topics (id, slug, title, lead_thread_id, scratch_project_id, created_at, updated_at)
                    VALUES ('topic_1', 'demo', 'Demo', 't_lead', 'p_scratch', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO topic_projects (topic_id, project_id, is_primary, added_at)
                    VALUES ('topic_1', 'p_user', 1, '2026-01-01T00:00:00Z');
                INSERT INTO topic_memory_entries (id, topic_id, slug, kind, content, author, created_at, updated_at)
                    VALUES ('mem_1', 'topic_1', 'note', 'fact', 'kept', 'user', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO runs (id, thread_id, ordinal, status, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, requested_at)
                    VALUES ('r_lead', 't_lead', 1, 'completed', 'pi', '{}', 'approval-required', 'default', 'user', 'client', '2026-01-01T00:00:00Z');
                INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                    VALUES ('ti_1', 't_lead', 'r_lead', 1, 1, 'user_message', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO delegated_tasks (task_id, parent_thread_id, parent_run_id, child_thread_id, title, model_selection_json, runtime_mode, interaction_mode, work_state, status, created_at, updated_at)
                    VALUES ('task_1', 't_lead', 'r_lead', 't_worker', 'Task', '{}', 'auto', 'default', 'completed', 'completed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
            )
            .expect("seed legacy db");
        }

        // Open twice to prove idempotency.
        for pass in 1..=2 {
            let db = Database::open(&db_path).expect("open & migrate db");
            let conn = db.connection();

            assert!(!Database::column_is_not_null(conn, "threads", "project_id").unwrap(), "pass {pass}");
            assert!(!Database::table_has_column(conn, "projects", "project_kind").unwrap(), "pass {pass}");
            assert!(!Database::table_has_column(conn, "topics", "scratch_project_id").unwrap(), "pass {pass}");
            assert!(!Database::column_is_not_null(conn, "scheduled_tasks", "project_id").unwrap(), "pass {pass}");
            assert!(!Database::has_legacy_scratch_triggers(conn).unwrap(), "pass {pass}");

            let projects_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
                .unwrap();
            assert_eq!(projects_count, 1, "pass {pass} legacy scratch project must be removed");
            let remaining_project: String = conn
                .query_row("SELECT id FROM projects", [], |r| r.get(0))
                .unwrap();
            assert_eq!(remaining_project, "p_user", "pass {pass}");

            let lead_project: Option<String> = conn
                .query_row("SELECT project_id FROM threads WHERE id = 't_lead'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(lead_project, None, "pass {pass}");

            let lead_last_activity: Option<String> = conn
                .query_row("SELECT last_activity_at FROM threads WHERE id = 't_lead'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(lead_last_activity.as_deref(), Some("2026-01-02T00:00:00Z"), "pass {pass}");

            let worker_project: Option<String> = conn
                .query_row("SELECT project_id FROM threads WHERE id = 't_worker'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(worker_project.as_deref(), Some("p_user"), "pass {pass}");

            for (table, expected) in [
                ("topics", 1i64),
                ("topic_projects", 1),
                ("threads", 2),
                ("runs", 1),
                ("turn_items", 1),
                ("delegated_tasks", 1),
                ("topic_memory_entries", 1),
            ] {
                let actual: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap();
                assert_eq!(actual, expected, "pass {pass} table {table}");
            }

            let fk_errors: i64 = conn
                .prepare("PRAGMA foreign_key_check")
                .unwrap()
                .query_map([], |_| Ok(1i64))
                .unwrap()
                .count() as i64;
            assert_eq!(fk_errors, 0, "pass {pass} foreign_key_check");

            // Pre-migration cursors (0 and old head=1) must be forced onto a Snapshot without p_scratch;
            // raw range replay from 0 must emit ProjectDeleted after ProjectUpserted; pass 2 adds no dupes.
            let del_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM events WHERE event_type = 'projectDeleted' AND stream_id = 'p_scratch'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(del_count, 1, "pass {pass} must emit exactly one projectDeleted event");
            let head = crate::ProjectionStore::latest_seq(conn).unwrap();
            assert_eq!(head, 2, "pass {pass} head must remain 2");
            let pruned = crate::ProjectionStore::pruned_through_seq(conn).unwrap();
            assert_eq!(pruned, 2, "pass {pass} pruned_through_seq must advance to head");

            let replayed = crate::ProjectionStore::read_shell_events_range(conn, 0, head).unwrap();
            assert_eq!(replayed.len(), 2, "pass {pass}");
            assert!(matches!(
                &replayed[1].event,
                cgear_contracts::OrchestrationEvent::ProjectDeleted { project_id }
                    if project_id.as_str() == "p_scratch"
            ));

            drop(db);
            let db_arc = std::sync::Arc::new(std::sync::Mutex::new(Database::open(&db_path).unwrap()));
            let hub = std::sync::Arc::new(crate::StreamHub::new());
            let stream = crate::ShellStream::new(db_arc, hub);
            for stale_cursor in [Some(0), Some(1)] {
                let mut sub = stream.subscribe(stale_cursor).unwrap();
                let first = tokio::runtime::Runtime::new()
                    .unwrap()
                    .block_on(sub.recv())
                    .unwrap();
                match first {
                    cgear_contracts::ShellStreamMessage::Snapshot { projects, .. } => {
                        assert_eq!(
                            projects.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
                            vec!["p_user"],
                            "pass {pass} stale_cursor={stale_cursor:?}"
                        );
                    }
                    other => panic!("pass {pass} stale_cursor={stale_cursor:?} expected Snapshot, got {other:?}"),
                }
            }
            let mut sub_current = stream.subscribe(Some(head as i64)).unwrap();
            let current_first = tokio::runtime::Runtime::new()
                .unwrap()
                .block_on(sub_current.recv())
                .unwrap();
            assert!(
                matches!(current_first, cgear_contracts::ShellStreamMessage::AttentionUpdated { .. }),
                "pass {pass} post-migration cursor should stay up-to-date, got {current_first:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_rolls_back_on_foreign_key_violation() {
        let root = std::env::temp_dir().join(format!("cgear-db-mig-rb-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp root");
        let db_path = root.join("cgear.db");

        {
            let conn = Connection::open(&db_path).expect("open legacy db");
            conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    project_kind TEXT NOT NULL DEFAULT 'user',
                    default_model_selection_json TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT
                );
                CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    created_by TEXT NOT NULL,
                    creation_source TEXT NOT NULL,
                    provider_instance_id TEXT NOT NULL,
                    model_selection_json TEXT NOT NULL,
                    runtime_mode TEXT NOT NULL,
                    interaction_mode TEXT NOT NULL,
                    parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
                    relationship_to_parent TEXT,
                    root_thread_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    active_run_id TEXT,
                    latest_run_id TEXT,
                    active_provider_thread_id TEXT,
                    pending_request_count INTEGER NOT NULL DEFAULT 0,
                    item_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    latest_message_preview TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    workspace_json TEXT,
                    link_origin_json TEXT,
                    handoff_json TEXT,
                    session_epoch INTEGER NOT NULL DEFAULT 1,
                    attached_topic_id TEXT,
                    context_policy TEXT NOT NULL DEFAULT 'normal'
                );
                CREATE TABLE scheduled_tasks (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    thread_id TEXT,
                    name TEXT NOT NULL,
                    cron_expression TEXT,
                    run_at TEXT,
                    prompt TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    last_run_at TEXT,
                    next_run_at TEXT,
                    last_error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO threads (id, project_id, title, created_by, creation_source, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, root_thread_id, status, created_at, updated_at)
                    VALUES ('t_orphan', 'missing_proj', 'Orphan', 'user', 'client', 'pi', '{}', 'approval-required', 'default', 't_orphan', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
            )
            .expect("seed orphan legacy db");
        }

        let err = Database::open(&db_path)
            .err()
            .expect("migration must fail on FK violation");
        assert!(
            err.to_string().contains("foreign key check failed"),
            "unexpected error: {err}"
        );

        let verify = Connection::open(&db_path).expect("reopen after rollback");
        assert!(
            Database::column_is_not_null(&verify, "threads", "project_id").unwrap(),
            "threads.project_id must remain NOT NULL after rollback"
        );
        let orphan_pid: String = verify
            .query_row("SELECT project_id FROM threads WHERE id = 't_orphan'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(orphan_pid, "missing_proj");

        let _ = std::fs::remove_dir_all(&root);
    }
}
