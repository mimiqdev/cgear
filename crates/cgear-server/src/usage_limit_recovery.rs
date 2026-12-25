//! Usage-limit auto-recovery parser, background worker, and HTTP handlers.
//!
//! Aligned with upstream T3 Code (`apps/server/src/orchestration-v2/usageLimitRecovery.ts`
//! and `UsageLimitRecoveryWorker.ts` @ `739704f1`).

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{AuthScope, CommandReceipt, IsoDateTime, ThreadId};
use cgear_core::{Orchestrator, classify_usage_limit_retry_secs_at};
use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

/// Maximum overdue window (24h) within which a persisted recovery entry may still
/// automatically arm or resume a thread.
pub use cgear_core::MAX_OVERDUE_ARM_MS;

const WORKER_POLL_INTERVAL: Duration = Duration::from_secs(1);

/// Parsed usage-limit / rate-limit reset details extracted from a provider error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitResetInfo {
    pub reset_at: IsoDateTime,
    pub retry_after_secs: u64,
    pub reason: String,
}

/// Pure parser recognizing rate-limit, quota, and usage-limit error messages and
/// extracting reset timestamps or retry-after durations.
///
/// Returns `None` when the error is not a usage/rate limit, when the reset timestamp
/// has already passed, or when it is older than `MAX_OVERDUE_ARM_MS`.
pub fn parse_usage_limit_reset(
    message: &str,
    code: Option<&str>,
    now: DateTime<Utc>,
) -> Option<UsageLimitResetInfo> {
    let retry_after_secs = classify_usage_limit_retry_secs_at(message, code, now.timestamp())?;
    let reset_dt = now + chrono::Duration::seconds(retry_after_secs as i64);
    let reset_ms = reset_dt.timestamp_millis();
    let now_ms = now.timestamp_millis();
    if reset_ms <= now_ms || now_ms - reset_ms > MAX_OVERDUE_ARM_MS {
        return None;
    }
    let reason = message.trim();
    Some(UsageLimitResetInfo {
        reset_at: IsoDateTime::new(reset_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        retry_after_secs,
        reason: if reason.is_empty() {
            "Usage limit reached".to_owned()
        } else {
            reason.to_owned()
        },
    })
}

/// Returns `true` when `resume_at` is a valid RFC3339 timestamp that is not overdue
/// beyond `MAX_OVERDUE_ARM_MS`.
pub fn is_recovery_within_overdue_limit(resume_at: &str, now_ms: i64) -> bool {
    let Ok(dt) = DateTime::parse_from_rfc3339(resume_at) else {
        return false;
    };
    now_ms - dt.timestamp_millis() <= MAX_OVERDUE_ARM_MS
}

/// Background worker that watches persisted pending usage-limit recoveries on threads
/// and triggers automatic continuation runs once their reset time passes.
pub struct UsageLimitRecoveryWorker {
    shutdown_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl UsageLimitRecoveryWorker {
    pub fn start(orchestrator: Orchestrator) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            loop {
                if *shutdown_rx.borrow() {
                    break;
                }
                let now = IsoDateTime::now();
                if let Err(err) = orchestrator.process_due_limit_recoveries(&now).await {
                    tracing::warn!(error = %err, "usage-limit recovery sweep failed");
                }
                tokio::select! {
                    _ = tokio::time::sleep(WORKER_POLL_INTERVAL) => {}
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });
        Self {
            shutdown_tx,
            handle,
        }
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.handle.await;
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelLimitRecoveryResponse {
    pub cancelled: bool,
}

/// `POST /api/threads/{thread_id}/usage-limit-recovery/cancel`
pub(crate) async fn post_cancel_usage_limit_recovery(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<CancelLimitRecoveryResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = ThreadId::new(thread_id);
    match state.orchestrator.cancel_limit_recovery(tid).await {
        Ok(cancelled) => Ok(Json(CancelLimitRecoveryResponse { cancelled })),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("not found") {
                Err(ApiError::not_found(msg))
            } else {
                Err(ApiError::internal(msg))
            }
        }
    }
}

/// `POST /api/threads/{thread_id}/usage-limit-recovery/retry-now`
pub(crate) async fn post_retry_usage_limit_recovery_now(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<CommandReceipt> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = ThreadId::new(thread_id);
    match state.orchestrator.retry_limit_recovery_now(tid).await {
        Ok(receipt) => Ok(Json(receipt)),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("not found") {
                Err(ApiError::not_found(msg))
            } else if msg.contains("no pending usage-limit recovery") {
                Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "no_pending_recovery",
                    msg,
                    false,
                ))
            } else {
                Err(ApiError::internal(msg))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_relative_and_absolute_usage_limits() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        let rel = parse_usage_limit_reset("RESOURCE_EXHAUSTED retryDelay: 42s", Some("429"), now)
            .expect("relative limit");
        assert_eq!(rel.retry_after_secs, 42);
        assert_eq!(rel.reset_at.as_str(), "2026-12-25T10:00:42.000Z");

        let abs = parse_usage_limit_reset(
            "Usage limit exceeded. resets at 2026-12-25T10:15:00Z",
            None,
            now,
        )
        .expect("absolute limit");
        assert_eq!(abs.retry_after_secs, 900);
        assert_eq!(abs.reset_at.as_str(), "2026-12-25T10:15:00.000Z");

        assert!(
            parse_usage_limit_reset("Usage limit resets at 2026-12-25T09:59:00Z", None, now)
                .is_none(),
            "expired reset timestamp must return None"
        );
        assert!(parse_usage_limit_reset("compilation failed on line 4290", None, now).is_none());
    }

    #[test]
    fn checks_max_overdue_arm_window() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let now_ms = now.timestamp_millis();
        assert!(is_recovery_within_overdue_limit("2026-12-24T10:00:00Z", now_ms));
        assert!(!is_recovery_within_overdue_limit("2026-12-24T09:59:59Z", now_ms));
        assert!(!is_recovery_within_overdue_limit("not-a-timestamp", now_ms));
    }
}
