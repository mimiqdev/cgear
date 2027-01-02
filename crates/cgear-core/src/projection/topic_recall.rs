//! Read-only Topic recall. Only the server-resolved Topic and calling thread
//! determine visibility. Resolve both in the same snapshot as the search.
use super::{ProjectionStore, enum_to_str, map_topic_memory_entry_row};
use anyhow::Result;
use cgear_contracts::{ProjectId, ThreadId, TopicId, TopicMemoryEntry, TopicMemoryInjectionScope, TopicMemoryKind, TopicMemoryStatus};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

// A Worker must still belong to a bound project. A Lead can span all bindings.
// Peer provenance, side chats and unrelated threads sharing a checkout confer no access.
const CALLER: &str = "
    SELECT tp.id AS topic_id, tp.lead_thread_id, c.project_id, c.id = tp.lead_thread_id AS is_lead
    FROM topics tp JOIN threads c ON c.id = ?2
    WHERE tp.id = ?1 AND c.context_policy = 'normal'
      AND (c.id = tp.lead_thread_id OR (
        c.parent_thread_id = tp.lead_thread_id AND c.side_chat = 0
        AND EXISTS (SELECT 1 FROM topic_projects p WHERE p.topic_id = tp.id AND p.project_id = c.project_id)
      ))";

/// Quote each keyword for FTS5. In particular, a filename is a token phrase,
/// operators are data and punctuation-only input cannot become a list-all.
fn keywords(query: &str) -> String {
    let words = query
        .split_whitespace()
        .filter(|s| s.chars().any(char::is_alphanumeric))
        .map(|s| format!("\"{}\"", s.replace('"', "\"\"")))
        .collect::<Vec<_>>();
    if words.is_empty() {
        "\"\"".to_owned()
    } else {
        words.join(" ")
    }
}

#[derive(Default)]
pub struct MemorySearch<'a> {
    pub query: Option<&'a str>,
    pub status: Option<TopicMemoryStatus>,
    pub kind: Option<TopicMemoryKind>,
    pub injection_scope: Option<TopicMemoryInjectionScope>,
    pub project_scoped: Option<bool>,
    pub needs_review: Option<bool>,
}

pub struct ThreadSearch<'a> {
    pub query: Option<&'a str>,
    pub file_path: Option<&'a str>,
    pub issue_number: Option<u64>,
    pub pr_number: Option<u64>,
    pub include_archived: bool,
    pub limit: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadCard {
    pub thread_id: ThreadId,
    pub title: String,
    pub role: String,
    pub status: String,
    pub updated_at: String,
    pub snippet: String,
    pub issue_numbers: Vec<u64>,
    pub pr_numbers: Vec<u64>,
}

impl ProjectionStore {
    /// Apply the same live binding check as search before reading entries or their history.
    pub fn topic_memory_worker_project(
        conn: &Connection,
        topic: &TopicId,
        caller: &ThreadId,
    ) -> Result<Option<ProjectId>> {
        let mut stmt = conn.prepare_cached(&format!(
            "WITH caller AS ({CALLER}) SELECT project_id FROM caller WHERE NOT is_lead"
        ))?;
        Ok(stmt.query_row(params![topic.as_str(), caller.as_str()], |row| {
            Ok(ProjectId::new(row.get::<_, String>(0)?))
        }).optional()?)
    }

    pub fn search_topic_memory(
        conn: &Connection,
        topic: &TopicId,
        caller: &ThreadId,
        search: MemorySearch<'_>,
    ) -> Result<Vec<TopicMemoryEntry>> {
        let (index, order) = if search.query.is_some() {
            (
                "JOIN topic_memory_fts(?3) f ON f.rowid = m.rowid",
                "f.rank,",
            )
        } else {
            ("", "")
        };
        let sql = format!(
            "WITH caller AS ({CALLER})
             SELECT m.id, m.topic_id, m.slug, m.kind, m.content, m.status, m.locked, m.author,
                    m.revision, m.source_anchors_json, m.event_date, m.review_after,
                    m.created_at, m.updated_at, m.project_id, m.summary, m.injection_scope
             FROM caller c JOIN topic_memory_entries m ON m.topic_id = c.topic_id
             {index}
             WHERE (m.project_id IS NULL OR (
                 (c.is_lead OR m.project_id = c.project_id) AND EXISTS (
                     SELECT 1 FROM topic_projects p WHERE p.topic_id = c.topic_id AND p.project_id = m.project_id
                 )))
               AND (c.is_lead OR m.injection_scope != 'lead_only')
               AND (?8 IS NULL OR m.injection_scope = ?8)
               AND (?4 IS NULL OR m.status = ?4)
               AND (?5 IS NULL OR m.kind = ?5)
               AND (?6 IS NULL OR (m.project_id IS NOT NULL) = ?6)
               AND (?7 IS NULL OR coalesce(julianday(m.review_after) <= julianday('now'), 0) = ?7)
             ORDER BY {order} m.locked DESC, m.status, m.updated_at DESC, m.id"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![
                topic.as_str(),
                caller.as_str(),
                search.query.map(keywords),
                search.status.as_ref().map(enum_to_str).transpose()?,
                search.kind.as_ref().map(enum_to_str).transpose()?,
                search.project_scoped,
                search.needs_review,
                search.injection_scope.as_ref().map(enum_to_str).transpose()?,
            ],
            map_topic_memory_entry_row,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn find_topic_threads(
        conn: &Connection,
        topic: &TopicId,
        caller: &ThreadId,
        search: ThreadSearch<'_>,
    ) -> Result<Vec<ThreadCard>> {
        // Materialize the matched snippets while the FTS cursor is active.
        // SQLite takes the bare snippet from the row supplying the single min().
        let hits = if search.query.is_some() {
            "matches AS MATERIALIZED (
                 SELECT d.thread_id, f.rank AS score,
                        substr(snippet(topic_thread_fts, 0, '', '', '…', 24), 1, 320) AS excerpt
                 FROM topic_thread_fts(?3) f
                 JOIN topic_thread_documents d ON d.id = f.rowid
                 JOIN visible v ON v.id = d.thread_id
                 LEFT JOIN provider_turn_bindings b ON b.run_id = d.run_id
                 WHERE b.rewound_to IS NULL
             ), hits AS (
                 SELECT thread_id, min(score) AS score, excerpt FROM matches GROUP BY thread_id
             )"
        } else {
            "hits AS (SELECT id AS thread_id, 0 AS score, NULL AS excerpt FROM visible)"
        };
        let sql = format!(
            "WITH caller AS ({CALLER}), visible AS MATERIALIZED (
                 SELECT t.id, t.title, t.status, t.updated_at,
                        CASE WHEN t.id = c.lead_thread_id THEN 'lead' ELSE 'worker' END AS role
                 FROM caller c JOIN threads t ON t.id = c.lead_thread_id OR t.parent_thread_id = c.lead_thread_id
                 WHERE (t.id = c.lead_thread_id AND c.is_lead OR (
                     t.side_chat = 0 AND (c.is_lead OR t.project_id = c.project_id)
                     AND EXISTS (SELECT 1 FROM topic_projects p WHERE p.topic_id = c.topic_id AND p.project_id = t.project_id)
                 ))
                   AND (?4 OR t.archived_at IS NULL)
                   AND (?5 IS NULL OR EXISTS (
                       SELECT 1 FROM thread_issues WHERE thread_id = t.id AND number = ?5
                   ))
                   AND (?6 IS NULL OR EXISTS (
                       SELECT 1 FROM thread_pull_requests WHERE thread_id = t.id AND number = ?6 AND source != 'stack-dismissed'
                   ))
                   AND (?7 IS NULL OR EXISTS (
                       SELECT 1 FROM turn_items i
                       LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
                       JOIN json_tree(i.payload_json, '$.input') j
                       WHERE i.thread_id = t.id AND i.item_type = 'tool_call' AND b.rewound_to IS NULL
                         AND j.key IN ('path', 'filePath', 'file_path', 'target_file', 'filename', 'file', 'Path', 'TargetFile')
                         AND j.type = 'text' AND (j.atom = ?7 OR substr(j.atom, -length(?7)-1) = '/' || ?7)
                   ))
             ), {hits}
             SELECT v.id, v.title, v.role, v.status, v.updated_at,
                    coalesce(h.excerpt, (
                        SELECT substr(d.body, 1, 320) FROM topic_thread_documents d
                        LEFT JOIN provider_turn_bindings b ON b.run_id = d.run_id
                        WHERE d.thread_id = v.id AND d.source != 'title:' || v.id AND b.rewound_to IS NULL
                        ORDER BY d.id DESC LIMIT 1
                    ), substr(v.title, 1, 320)),
                    (SELECT json_group_array(DISTINCT number ORDER BY number) FROM thread_issues WHERE thread_id = v.id),
                    (SELECT json_group_array(DISTINCT number ORDER BY number) FROM thread_pull_requests
                     WHERE thread_id = v.id AND source != 'stack-dismissed')
             FROM hits h JOIN visible v ON v.id = h.thread_id
             ORDER BY h.score, v.updated_at DESC, v.id LIMIT ?8"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let mut rows = stmt.query(params![
            topic.as_str(),
            caller.as_str(),
            search.query.map(keywords),
            search.include_archived,
            search.issue_number,
            search.pr_number,
            search.file_path,
            search.limit,
        ])?;
        let mut cards = Vec::new();
        while let Some(row) = rows.next()? {
            cards.push(ThreadCard {
                thread_id: ThreadId::new(row.get::<_, String>(0)?),
                title: row.get(1)?,
                role: row.get(2)?,
                status: row.get(3)?,
                updated_at: row.get(4)?,
                snippet: row.get(5)?,
                issue_numbers: serde_json::from_str(&row.get::<_, String>(6)?)?,
                pr_numbers: serde_json::from_str(&row.get::<_, String>(7)?)?,
            });
        }
        Ok(cards)
    }
}

#[cfg(test)]
mod tests;
