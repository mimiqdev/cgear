//! Headless direct-IP server for c-gear.

pub mod acp_registry;
pub mod agent_sessions;
pub mod auth;
pub mod cors;
mod command_output;
pub mod e2e;
pub mod exposure;
mod vcs_stream;
pub mod handoff;
pub mod http_ws;
pub mod inbox_api;
pub mod keep_awake;
pub mod lock;
pub mod login_path;
pub mod mcp;
pub mod mcp_probe;
pub mod peer;
mod peer_attention;
pub mod peer_http;
pub mod pr_watcher;
pub mod preview_browser;
pub mod provider_config;
pub mod provider_stream;
pub mod resource_telemetry;
pub mod saved_secrets;
pub mod scheduler;
pub mod topic_dream;
pub mod secret_exec;
pub mod secret_requests;
pub mod secrets;
mod settle_scripts;
mod worktree_setup;
pub mod settings_api;
pub mod storage_cleanup;
pub mod topic_ask_api;
pub mod topic_handoff_api;
pub mod topic_onboarding;
pub mod updater;
pub mod usage_limit_recovery;
pub mod workspace_api;
pub mod ws_coalesce;

pub use auth::{
    AuthError, AuthenticatedSession, WsTicketStore, authenticate_bearer, create_invite,
    default_scopes, exchange_invite, check_session_active, list_sessions, require_scope,
    revoke_session,
};
pub use exposure::{
    TailscaleCache, TailscaleStatus, discover_advertised_endpoints, is_excluded_lan_interface,
    is_tailscale_ipv4, is_usable_lan_ipv4, parse_tailscale_status_json,
};
pub use http_ws::{AppState, build_router, extract_bearer_token};
pub use keep_awake::{
    DEFAULT_POLL_INTERVAL, DEFAULT_RELEASE_GRACE, KeepAwake, KeepAwakeConfig,
    OsSleepInhibitorSpawner, SleepInhibitorGuard, SleepInhibitorSpawner,
};
pub use mcp::{McpRunScope, McpSessionRegistry, OrchestratorMcpService};
pub use pr_watcher::{
    PULL_REQUEST_WATCH_WAKE_LIMIT, PrWatchChange, PrWatchCheck, PrWatchCheckStatus,
    PrWatchEvaluation, PrWatchMergeability, PrWatchRemark, PrWatchSnapshot, PrWatcher,
    PrWatcherRunner, WatchPullRequestOutcome, evaluate_pull_request_watch,
};
pub use provider_config::{
    AcpLaunchSpec, AntigravityLaunchSpec, CLAUDE_INSTANCE_ID, ClaudeLaunchSpec, CodexLaunchSpec,
    ConfiguredProviderRebuilder, PiLaunchSpec, ProviderLaunchSpec, merge_acp_agent_configs,
    parse_acp_agent_arg, resolve_startup_acp_agents, validate_acp_agent_configs,
};
pub use resource_telemetry::{
    MAX_HISTORY_SAMPLES, ResourceTelemetrySampler, ResourceTelemetryStore, SAMPLE_INTERVAL,
    compute_cpu_percent, evaluate_host_pressure, parse_proc_loadavg, parse_proc_meminfo,
    parse_proc_stat_cpu, sample_disk_metrics,
};
pub use scheduler::TaskScheduler;
pub use secret_exec::{
    EphemeralAskpass, SecretCommandOutput, SecretExecError, SecretInjectionMode, SecretSource,
    run_command_with_secret,
};
pub use secret_requests::SecretRequestManager;
pub use storage_cleanup::{
    StorageCleanupOptions, StorageCleanupWorker, inspect_storage, inspect_storage_with_options,
    run_storage_cleanup, run_storage_cleanup_with_options,
};
pub use usage_limit_recovery::{
    MAX_OVERDUE_ARM_MS, UsageLimitRecoveryWorker, UsageLimitResetInfo,
    is_recovery_within_overdue_limit, parse_usage_limit_reset,
};
pub use workspace_api::WorkspaceCheckpointEngine;

use std::future::Future;

use anyhow::Result;
use axum::serve::ListenerExt as _;
use tokio::net::TcpListener;

/// Serves the router on an already-bound listener until the task is aborted.
pub async fn start_server(listener: TcpListener, state: AppState) -> Result<()> {
    state.settlement_scripts.recover()?;
    worktree_setup::resume_pending(&state)?;
    let listener = listener.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });
    let lifecycle = workspace_api::layerfs_lifecycle(state.clone());
    let dreams = topic_dream::scheduler(state.orchestrator.clone(), state.registry.clone());
    tokio::select! {
        served = async { axum::serve(listener, build_router(state)).await } => served?,
        _ = lifecycle => unreachable!("LayerFS lifecycle loop terminated"),
        result = dreams => result?,
    }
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
    let keep_awake = KeepAwake::start(
        state.orchestrator.clone(),
        state.pr_watcher.clone(),
        state.keep_awake_notify.clone(),
    );
    let telemetry_sampler = ResourceTelemetrySampler::start(
        state.resource_telemetry.clone(),
        state.orchestrator.clone(),
        state.telemetry_data_dir(),
    );
    let storage_cleanup_worker = StorageCleanupWorker::start(state.clone());
    let usage_limit_recovery_worker =
        UsageLimitRecoveryWorker::start(state.orchestrator.clone());
    state.preview_browser.start_idle_reaper();
    let preview_browser = state.preview_browser.clone();
    let recovery = handoff::recover_handoffs(state.clone());
    let listener = listener.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });
    let lifecycle = workspace_api::layerfs_lifecycle(state.clone());
    let dreams = topic_dream::scheduler(state.orchestrator.clone(), state.registry.clone());
    let server = axum::serve(listener, build_router(state)).with_graceful_shutdown(shutdown);
    let served = tokio::select! {
        result = async { server.await } => result,
        _ = lifecycle => unreachable!("LayerFS lifecycle loop terminated"),
        result = dreams => result.map_err(std::io::Error::other),
        _ = recovery => unreachable!("handoff recovery loop terminated"),
    };
    preview_browser.shutdown().await;
    telemetry_sampler.shutdown().await;
    storage_cleanup_worker.shutdown().await;
    usage_limit_recovery_worker.shutdown().await;
    keep_awake.shutdown().await;
    pr_watcher.shutdown().await;
    scheduler.shutdown().await;
    served?;
    Ok(())
}
