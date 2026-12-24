//! Resume only frozen exports. A stale sweep must never issue a new offer.
use super::{deliver, get_active_peer_link_with_token};
use crate::AppState;
use crate::auth::{check_session_active, runtime_mode_from_str};
use anyhow::{Result, ensure};
use cgear_contracts::{
    AuthScope, HandoffId, PeerLinkId, SessionId, ThreadHandoffStatus, ThreadId, narrow_runtime_mode,
};
use std::time::Duration;
use tokio::task::JoinSet;

fn pending(state: &AppState) -> Result<Vec<(ThreadId, HandoffId)>> {
    let db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    let mut stmt = db.connection().prepare(
        "SELECT h.thread_id, h.id FROM handoff_retry_authority a
         JOIN thread_handoffs h ON h.id = a.handoff_id
         JOIN threads t ON t.id = h.thread_id
         WHERE h.status = 'released' AND h.error IS NOT NULL AND t.archived_at IS NULL",
    )?;
    Ok(stmt
        .query_map([], |row| {
            Ok((
                ThreadId::new(row.get::<_, String>(0)?),
                HandoffId::new(row.get::<_, String>(1)?),
            ))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

async fn resume(state: AppState, tid: ThreadId, id: HandoffId) -> Result<()> {
    let Ok(_gate) = state.workspace_gates.exclusive(&tid) else {
        return Ok(());
    };
    let Some(thread) = state.orchestrator.get_thread_shell(&tid)? else {
        return Ok(());
    };
    let Some(record) = thread.handoff else {
        return Ok(());
    };
    if record.id != id
        || record.status != ThreadHandoffStatus::Released
        || record.error.is_none()
        || thread.archived_at.is_some()
    {
        return Ok(());
    }

    let (link, token, ceiling) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let (link_id, session_id, scopes, mode): (String, String, String, String) =
            db.connection().query_row(
                "SELECT a.link_id, a.session_id, s.scopes_json, s.max_runtime_mode
             FROM handoff_retry_authority a JOIN auth_sessions s ON s.session_id = a.session_id
             WHERE a.handoff_id = ?1",
                [id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
        if check_session_active(&db, &SessionId::new(session_id)).is_err()
            || !serde_json::from_str::<Vec<AuthScope>>(&scopes)?
                .contains(&AuthScope::OrchestrationOperate)
        {
            return Ok(());
        }
        let Ok((link, token)) = get_active_peer_link_with_token(&db, &PeerLinkId::new(link_id))
        else {
            return Ok(());
        };
        ensure!(
            link.peer_environment_id == record.target_environment_id,
            "changed destination"
        );
        let Some(mode) = runtime_mode_from_str(&mode) else {
            return Ok(());
        };
        let ceiling = narrow_runtime_mode(mode, state.orchestrator.config().host_max_runtime_mode);
        (link, token, ceiling)
    };
    let mut payload = state.orchestrator.pending_handoff_export(&record)?;
    let ceiling = narrow_runtime_mode(ceiling, link.max_runtime_mode);
    payload.thread.runtime_mode = narrow_runtime_mode(payload.thread.runtime_mode, ceiling);
    // The delivery routine persists any ambiguous response for the next sweep.
    if deliver(
        &state.orchestrator,
        &state.http_client,
        &link,
        &token,
        payload,
        record,
        ceiling,
        true,
    )
        .await
        .is_err()
    {
        tracing::debug!(%tid, "handoff still pending");
    }
    Ok(())
}

pub(crate) async fn recover_handoffs(state: AppState) {
    let mut clock = tokio::time::interval(Duration::from_secs(30));
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            _ = clock.tick() => match pending(&state) {
                Ok(items) => for (tid, id) in items {
                    jobs.spawn(resume(state.clone(), tid, id));
                },
                Err(err) => tracing::warn!(%err, "cannot list pending handoffs"),
            },
            Some(result) = jobs.join_next() => match result {
                Ok(Ok(())) => (),
                Ok(Err(err)) => tracing::warn!(%err, "handoff recovery failed"),
                Err(err) => tracing::warn!(%err, "handoff recovery worker stopped"),
            }
        }
    }
}
