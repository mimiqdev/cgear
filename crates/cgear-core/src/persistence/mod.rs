use std::path::Path;

use anyhow::{Context, Result};
use rusqlite::{Connection, Transaction};

const SCHEMA_SQL: &str = include_str!("schema.sql");

/// SQLite persistence handle for cgear-server.
pub struct Database {
    conn: Connection,
}

impl Database {
    /// Opens (or creates) a SQLite database at `path`, enables WAL and foreign keys,
    /// and initializes the schema idempotently.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("failed to create database dir {}", parent.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("failed to open sqlite database {}", path.display()))?;
        Self::init(conn, true)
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
            let _ = conn.pragma_update(None, "mmap_size", 268_435_456i64);
        }
        conn.pragma_update(None, "foreign_keys", "ON")
            .context("failed to enable foreign_keys")?;
        conn.pragma_update(None, "busy_timeout", 5000)
            .context("failed to set busy_timeout")?;
        let _ = conn.pragma_update(None, "cache_size", -64_000i64);
        let _ = conn.pragma_update(None, "temp_store", "MEMORY");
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
        Ok(Self { conn })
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
        "threads",
        "runs",
        "turn_items",
        "runtime_requests",
        "delegated_tasks",
        "delegated_completion_delivery",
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
}
