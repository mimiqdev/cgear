//! Headless direct-IP server for c-gear.

pub mod auth;
mod command_output;
pub mod e2e;
mod vcs_stream;
pub mod handoff;
pub mod http_ws;
pub mod mcp;
pub mod peer;
pub mod peer_http;
pub mod pr_watcher;
pub mod provider_config;
pub mod scheduler;
mod settle_scripts;
mod worktree_setup;
pub mod settings_api;
pub mod workspace_api;

pub use auth::{
    AuthError, AuthenticatedSession, WsTicketStore, authenticate_bearer, create_invite,
    default_scopes, exchange_invite, check_session_active, list_sessions, require_scope,
    revoke_session,
};
pub use http_ws::{AppState, build_router, extract_bearer_token};
pub use mcp::{McpRunScope, McpSessionRegistry, OrchestratorMcpService};
pub use pr_watcher::{
    PULL_REQUEST_WATCH_WAKE_LIMIT, PrWatchChange, PrWatchCheck, PrWatchCheckStatus,
    PrWatchEvaluation, PrWatchMergeability, PrWatchRemark, PrWatchSnapshot, PrWatcher,
    PrWatcherRunner, WatchPullRequestOutcome, evaluate_pull_request_watch,
};
pub use provider_config::{
    AntigravityLaunchSpec, CodexLaunchSpec, ConfiguredProviderRebuilder, PiLaunchSpec,
    ProviderLaunchSpec,
};
pub use scheduler::TaskScheduler;
pub use workspace_api::WorkspaceCheckpointEngine;

use std::future::Future;

use anyhow::Result;
use tokio::net::TcpListener;

/// Serves the router on an already-bound listener until the task is aborted.
pub async fn start_server(listener: TcpListener, state: AppState) -> Result<()> {
    state.settlement_scripts.recover()?;
    worktree_setup::resume_pending(&state)?;
    axum::serve(listener, build_router(state)).await?;
    Ok(())
}

/// Serves the router on an already-bound listener and shuts down gracefully on `shutdown`.
pub async fn start_server_with_shutdown<F>(
    listener: TcpListener,
    state: AppState,
    shutdown: F,
) -> Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    state.settlement_scripts.recover()?;
    worktree_setup::resume_pending(&state)?;
    let scheduler = TaskScheduler::start(state.orchestrator.clone());
    let pr_watcher = PrWatcherRunner::start(state.orchestrator.clone(), state.pr_watcher.clone());
    let recovery = handoff::recover_handoffs(state.clone());
    let server = axum::serve(listener, build_router(state)).with_graceful_shutdown(shutdown);
    let served = tokio::select! {
        result = async { server.await } => result,
        _ = recovery => unreachable!("handoff recovery loop terminated"),
    };
    pr_watcher.shutdown().await;
    scheduler.shutdown().await;
    served?;
    Ok(())
}
