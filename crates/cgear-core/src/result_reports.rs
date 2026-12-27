//! Result-delivery bookkeeping: which Lead run owes the report for each delegated
//! result, identified by `(task_id, child_run_id)`.
//!
//! Three facts stay distinct: provider acceptance and result reads live in
//! `CompletionDelivery`; a report is recorded here only when the owing Lead run
//! completes successfully. Reads never move an existing obligation, so once a
//! summary run ends abnormally only an explicit re-summarize (or a fresh delivery
//! claim) can take it over.

use anyhow::Result;
use cgear_contracts::{
    CompletionDelivery, DelegatedNotification, DelegatedResultRef, DelegatedTaskId,
    DelegatedTaskRecord, IsoDateTime, RunId, RunStatus, ThreadId,
};
use rusqlite::{Connection, Transaction, params};

use crate::projection::ProjectionStore;

/// Whether `run_id` is a human-requested re-summarize turn. Such a turn reports
/// persisted results and must not start or message Workers. The restriction is
/// bound to this run, so nothing may continue it automatically (usage-limit,
/// restart or goal continuation); the results wait for another explicit request.
pub fn is_result_recovery_run(
    conn: &Connection,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<bool> {
    Ok(matches!(
        ProjectionStore::run_input_origin(conn, thread_id, run_id)?.1,
        Some(DelegatedNotification::ResultRecovery { .. })
    ))
}

/// Whether `run_id` still holds this result's delivery and report, so input it
/// never received may be sent again. A re-summarize, report, read or dismissal ends that.
pub(crate) fn still_owed_by(
    conn: &Connection,
    task: &DelegatedTaskRecord,
    run_id: &RunId,
) -> Result<bool> {
    if task.notification_disposed_at.is_some()
        || !matches!(&task.completion_delivery,
            Some(CompletionDelivery::Claimed { run_id: owner }) if owner == run_id)
    {
        return Ok(false);
    }
    let Some(child_run_id) = task.child_run_id.as_ref() else {
        return Ok(true);
    };
    let moved = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM delegated_result_reports
         WHERE task_id = ?1 AND child_run_id = ?2
           AND (summary_run_id != ?3 OR reported_at IS NOT NULL))",
        params![
            task.task_id.as_str(),
            child_run_id.as_str(),
            run_id.as_str()
        ],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(!moved)
}

/// A finished result that no successful Lead run has reported.
pub(crate) struct UnreportedResult {
    pub task_id: DelegatedTaskId,
    pub child_run_id: RunId,
    pub parent_thread_id: ThreadId,
    pub title: String,
    pub updated_at: IsoDateTime,
    /// Queued or running re-summarize turn that already covers this result.
    pub recovery_run_id: Option<RunId>,
}

/// Hands the report obligation to the Lead run that consumed the result.
/// `previous` is the delivery state persisted before this task write.
pub(crate) fn record_consumer(
    tx: &Transaction<'_>,
    task: &DelegatedTaskRecord,
    previous: Option<&CompletionDelivery>,
) -> Result<()> {
    if !matches!(task.status, RunStatus::Completed | RunStatus::Failed)
        || task.notification_disposed_at.is_some()
    {
        return Ok(());
    }
    let Some(child_run_id) = task.child_run_id.as_ref() else {
        return Ok(());
    };
    let delivery = task.completion_delivery.as_ref();
    let consumer = match delivery {
        Some(CompletionDelivery::Claimed { run_id } | CompletionDelivery::Delivered { run_id }) => {
            Some(run_id)
        }
        Some(CompletionDelivery::Acknowledged {
            observed_by_run_id: Some(run_id),
        }) => Some(run_id),
        _ => task.observed_by_parent_run_id.as_ref(),
    };
    let Some(consumer) = consumer else {
        return Ok(());
    };
    let new_claim =
        matches!(delivery, Some(CompletionDelivery::Claimed { .. })) && previous != delivery;
    let sql = if new_claim {
        "INSERT INTO delegated_result_reports (task_id, child_run_id, summary_run_id)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(task_id, child_run_id) DO UPDATE SET
            summary_run_id = excluded.summary_run_id, recovery = 0
         WHERE reported_at IS NULL"
    } else {
        "INSERT INTO delegated_result_reports (task_id, child_run_id, summary_run_id)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(task_id, child_run_id) DO NOTHING"
    };
    tx.execute(
        sql,
        params![
            task.task_id.as_str(),
            child_run_id.as_str(),
            consumer.as_str()
        ],
    )?;
    // Acceptance can be recorded after a short turn has already completed.
    record_reported(tx, consumer)
}

/// Marks the results a completed Lead run actually received as reported. A claim
/// for a mid-turn steer that the provider has not accepted proves nothing.
pub(crate) fn record_reported(tx: &Transaction<'_>, run_id: &RunId) -> Result<()> {
    tx.execute(
        "UPDATE delegated_result_reports AS rep
         SET reported_at = ?2
         WHERE rep.summary_run_id = ?1 AND rep.reported_at IS NULL
           AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status = 'completed')
           AND (
             rep.recovery = 1
             OR EXISTS (
               SELECT 1 FROM delegated_completion_delivery d
               WHERE d.task_id = rep.task_id AND (
                 (json_extract(d.delivery_json, '$.state') = 'delivered'
                   AND json_extract(d.delivery_json, '$.runId') = ?1)
                 OR (json_extract(d.delivery_json, '$.state') = 'acknowledged'
                   AND json_extract(d.delivery_json, '$.observedByRunId') = ?1)))
             OR EXISTS (
               SELECT 1 FROM json_each((
                 SELECT json_extract(i.payload_json, '$.notification.taskIds')
                 FROM runs r
                 JOIN turn_items i ON i.thread_id = r.thread_id AND i.run_id = r.id
                 WHERE r.id = ?1 AND i.item_type = 'user_message'
                 ORDER BY i.ordinal LIMIT 1))
               WHERE value = rep.task_id)
           )",
        params![run_id.as_str(), IsoDateTime::now().as_str()],
    )?;
    Ok(())
}

/// Drops the obligation of a queued wake that was withdrawn before it started.
pub(crate) fn release_withdrawn(
    tx: &Transaction<'_>,
    task_id: &DelegatedTaskId,
    wake_run_id: &RunId,
) -> Result<()> {
    tx.execute(
        "DELETE FROM delegated_result_reports
         WHERE task_id = ?1 AND summary_run_id = ?2 AND reported_at IS NULL",
        params![task_id.as_str(), wake_run_id.as_str()],
    )?;
    Ok(())
}

/// Explicit dismissal of a completion notification. A result whose summary already
/// ended abnormally, or is being re-summarized, stays until it is reported.
pub(crate) fn dismiss_pending(tx: &Transaction<'_>, task_id: &DelegatedTaskId) -> Result<()> {
    tx.execute(
        "DELETE FROM delegated_result_reports
         WHERE task_id = ?1 AND reported_at IS NULL AND recovery = 0
           AND EXISTS (SELECT 1 FROM runs r
                       WHERE r.id = summary_run_id AND r.status IN ('queued', 'running'))",
        [task_id.as_str()],
    )?;
    Ok(())
}

pub(crate) fn assign_recovery(
    tx: &Transaction<'_>,
    result: &DelegatedResultRef,
    run_id: &RunId,
) -> Result<()> {
    tx.execute(
        "UPDATE delegated_result_reports SET summary_run_id = ?3, recovery = 1
         WHERE task_id = ?1 AND child_run_id = ?2 AND reported_at IS NULL",
        params![
            result.task_id.as_str(),
            result.child_run_id.as_str(),
            run_id.as_str()
        ],
    )?;
    Ok(())
}

/// Results whose summary ended without reporting them, including those a pending
/// re-summarize turn covers. Summaries still on their first attempt are excluded.
pub(crate) fn list_unreported(conn: &Connection) -> Result<Vec<UnreportedResult>> {
    let mut stmt = conn.prepare_cached(
        "SELECT dt.task_id, rep.child_run_id, dt.parent_thread_id, dt.title, dt.updated_at,
                CASE WHEN r.status IN ('queued', 'running') THEN r.id END
         FROM delegated_result_reports rep
         JOIN delegated_tasks dt
           ON dt.task_id = rep.task_id AND dt.child_run_id = rep.child_run_id
         JOIN runs r ON r.id = rep.summary_run_id
         JOIN threads t ON t.id = dt.parent_thread_id
         WHERE rep.reported_at IS NULL
           AND dt.status IN ('completed', 'failed')
           AND t.archived_at IS NULL
           AND (
             r.status IN ('failed', 'interrupted', 'cancelled')
             OR (rep.recovery = 1 AND r.status IN ('queued', 'running'))
             OR (r.status = 'completed' AND NOT EXISTS (
                   SELECT 1 FROM effect_outbox e
                   WHERE e.thread_id = dt.parent_thread_id
                     AND e.effect_type = 'steerTurn'
                     AND e.status IN ('pending', 'running')
                     AND json_extract(e.payload_json, '$.runId') = r.id))
           )
         ORDER BY dt.updated_at ASC, dt.task_id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(UnreportedResult {
            task_id: DelegatedTaskId::new(row.get::<_, String>(0)?),
            child_run_id: RunId::new(row.get::<_, String>(1)?),
            parent_thread_id: ThreadId::new(row.get::<_, String>(2)?),
            title: row.get(3)?,
            updated_at: IsoDateTime::new(row.get::<_, String>(4)?),
            recovery_run_id: row.get::<_, Option<String>>(5)?.map(RunId::new),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
