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
        }
        conn.pragma_update(None, "foreign_keys", "ON")
            .context("failed to enable foreign_keys")?;
        conn.pragma_update(None, "busy_timeout", 5000)
            .context("failed to set busy_timeout")?;
        conn.execute_batch(SCHEMA_SQL)
            .context("failed to initialize sqlite schema")?;
        Ok(Self { conn })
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
