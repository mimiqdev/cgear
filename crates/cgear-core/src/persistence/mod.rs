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
        Ok(Self {
            conn,
            read_pool: ReadPool::none(),
        })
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
        "topic_memory_promotions",
        "topic_dream_settlements",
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
}
