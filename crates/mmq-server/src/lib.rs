//! Headless direct-IP server for mmq-studio.

pub mod auth;
pub mod http_ws;
pub mod mcp;

pub use auth::{
    AuthError, AuthenticatedSession, WsTicketStore, authenticate_bearer, create_invite,
    default_scopes, exchange_invite, is_session_active, list_sessions, require_scope,
    revoke_session,
};
pub use http_ws::{AppState, build_router, extract_bearer_token};
pub use mcp::{McpRunScope, McpSessionRegistry, OrchestratorMcpService};

use std::future::Future;

use anyhow::Result;
use tokio::net::TcpListener;

/// Serves the router on an already-bound listener until the task is aborted.
pub async fn start_server(listener: TcpListener, state: AppState) -> Result<()> {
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
    axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown)
        .await?;
    Ok(())
}
