//! Axum HTTP + WebSocket RPC surface for direct-IP clients.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use cgear_contracts::{
    AuthScope, ChatAttachment, EnvironmentDescriptor, EnvironmentId, ForkThreadRequest,
    ForkThreadResponse, LinkOrigin,
    OrchestrationCommand, PairingExchangeRequest, PairingExchangeResponse, PeerLinkId,
    ProjectShell, ProviderInstanceId, RpcError, RuntimeMode, SessionId, TerminalId, ThreadDetail,
    ThreadId, ThreadItemsPage, TurnItemId, WorkspaceBackendKind, WsClientFrame, WsServerFrame,
    WsTicketResponse, narrow_runtime_mode,
};
use cgear_core::{
    AttachmentStore, Orchestrator, ProjectionStore, ProviderRegistry, SettingsStore,
    is_valid_attachment_id,
};
use cgear_workspace::{
    GitWorktreeBackend, LayerfsBackend, LayerfsBackendConfig, PtyEvent, PtyManager,
    WorkspaceBackendRouter, probe_layerfs_capability,
};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::auth::{
    AuthCache, AuthError, AuthenticatedSession, WsTicketStore, auth_epoch, exchange_invite,
    remaining_until_expiry, require_scope, runtime_mode_from_str,
};
use crate::command_output;
use crate::e2e::{
    self, E2E_SESSION_VERSION, E2E_VERSION, E2eAnyRequestEnvelope, E2eReplayCache,
    E2eRequestEnvelope, E2eResponseEnvelope, HttpE2eSessionError, HttpE2eSessionStore,
    INFO_HTTP_REQ, INFO_HTTP_RESP, INFO_PAIRING_REQ, INFO_PAIRING_RESP, InnerHttpRequest,
    MAX_E2E_BODY_BYTES, ServerIdentity, WS_CLOSE_E2E_ERROR, WS_CLOSE_INVALID_TICKET,
    WS_CLOSE_TICKET_EXPIRED, WsE2eSession,
};
pub use crate::ws_coalesce::{WsFrameCoalescer, WsOutItem, WsOutTx};
pub(crate) use crate::ws_coalesce::{queue_error, queue_frame};
use crate::handoff;
use crate::mcp::{self, McpSessionRegistry};
use crate::settings_api;
use crate::peer::{
    self, HEADER_MODE_LIMIT, HEADER_PEER_LINK_ID, HEADER_SOURCE_ENV, build_http_client,
    get_active_peer_link_with_token, spawn_peer_thread_relay,
};
use crate::pr_watcher::PrWatcher;
use crate::workspace_api::{self, WorkspaceCheckpointEngine};

#[derive(Clone)]
pub(crate) struct CachedWebAsset {
    pub bytes: axum::body::Bytes,
    pub mime: &'static str,
    pub is_html: bool,
    pub content_encoding: Option<PrecompressedEncoding>,
    pub source_path: PathBuf,
    pub modified: std::time::SystemTime,
    pub len: u64,
    #[cfg(unix)]
    pub ino: u64,
}

#[derive(Clone)]
pub struct AppState {
    pub orchestrator: Orchestrator,
    pub registry: ProviderRegistry,
    pub mcp_registry: Arc<McpSessionRegistry>,
    pub tickets: Arc<WsTicketStore>,
    pub(crate) auth_cache: Arc<AuthCache>,
    pub(crate) cors_cache: Arc<crate::cors::CorsOriginCache>,
    broadcast_frames: Arc<BroadcastFrames>,
    pub(crate) session_revocations: tokio::sync::broadcast::Sender<SessionId>,
    pub(crate) workspace_gates: crate::workspace_api::WorkspaceGates,
    pub(crate) layerfs_prewarm: crate::workspace_api::LayerfsPrewarmTracker,
    pub pty_manager: Arc<PtyManager>,
    pub(crate) settlement_scripts: Arc<crate::settle_scripts::SettlementScripts>,
    pub worktrees_root: PathBuf,
    pub workspace_router: Arc<WorkspaceBackendRouter>,
    pub db_path: Option<PathBuf>,
    pub state_dir: Option<PathBuf>,
    pub(crate) receive_locks: Arc<[tokio::sync::Mutex<()>; 64]>,
    pub attachment_store: Arc<AttachmentStore>,
    pub preview_browser: crate::preview_browser::PreviewBrowserManager,
    pub secret_providers: crate::secrets::SecretProviderRegistry,
    pub saved_secrets_key: crate::saved_secrets::SavedSecretsKey,
    pub secret_requests: crate::secret_requests::SecretRequestManager,
    pub pr_watcher: PrWatcher,
    pub topic_starter_cache: crate::topic_onboarding::TopicStarterCache,
    pub resource_telemetry: Arc<std::sync::RwLock<crate::resource_telemetry::ResourceTelemetryStore>>,
    pub(crate) keep_awake_notify: Arc<tokio::sync::Notify>,
    pub(crate) tailscale_cache: crate::exposure::TailscaleCache,
    pub(crate) git_progress: tokio::sync::broadcast::Sender<(SessionId, WsServerFrame)>,
    pub(crate) review_previews: crate::workspace_api::ReviewPreviews,
    pub(crate) vcs_streams: crate::vcs_stream::Streams,
    pub web_dir: Option<PathBuf>,
    pub(crate) web_asset_cache:
        Arc<std::sync::RwLock<std::collections::HashMap<(String, [Option<PrecompressedEncoding>; 2]), CachedWebAsset>>>,
    pub(crate) peer_attention: crate::peer_attention::Relays,
    pub http_client: crate::peer_http::PeerHttpClient,
    pub listen_addr: String,
    pub version: String,
    pub identity: Arc<ServerIdentity>,
    pub e2e_replay_cache: Arc<E2eReplayCache>,
    pub http_e2e_sessions: Arc<HttpE2eSessionStore>,
    pub update_lock: Arc<crate::updater::UpdateLock>,
    pub self_update_policy: crate::updater::SelfUpdatePolicy,
}

impl AppState {
    pub fn new(
        orchestrator: Orchestrator,
        registry: ProviderRegistry,
        listen_addr: SocketAddr,
    ) -> Self {
        static INSTANCE_NONCE: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0);
        let nonce = INSTANCE_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let default_worktrees = std::env::temp_dir()
            .join(format!(
                "cgear-server-{}-{}-{nonce}",
                std::process::id(),
                listen_addr.port()
            ))
            .join("worktrees");
        Self::new_with_worktrees_root(orchestrator, registry, listen_addr, default_worktrees)
    }

    pub fn new_with_worktrees_root(
        orchestrator: Orchestrator,
        registry: ProviderRegistry,
        listen_addr: SocketAddr,
        worktrees_root: PathBuf,
    ) -> Self {
        let (db_path, identity, server_settings) = {
            let db = orchestrator.db().lock().expect("database mutex poisoned");
            let db_path = db
                .connection()
                .path()
                .filter(|p| !p.is_empty())
                .map(PathBuf::from);
            let identity = Arc::new(
                e2e::load_or_init_server_identity(&db)
                    .expect("failed to load or initialize server X25519 identity key"),
            );
            let settings = SettingsStore::get_server_settings(db.connection()).ok();
            (db_path, identity, settings)
        };
        let state_dir = db_path
            .as_ref()
            .and_then(|p| p.parent())
            .filter(|p| !p.as_os_str().is_empty())
            .map(PathBuf::from);
        let data_dir_for_ws = state_dir.clone().unwrap_or_else(|| {
            let temp_root = std::env::temp_dir();
            match worktrees_root.parent() {
                Some(parent) if parent != temp_root.as_path() && !parent.as_os_str().is_empty() => {
                    parent.to_path_buf()
                }
                _ => worktrees_root.join("layerfs-state"),
            }
        });

        let worktree_backend = Arc::new(GitWorktreeBackend::new(&worktrees_root));
        let configured_layerfs_bin = server_settings
            .as_ref()
            .and_then(|s| s.layerfs_bin.as_deref())
            .filter(|s| !s.trim().is_empty());
        let configured_layerfs_root = server_settings
            .as_ref()
            .and_then(|s| s.layerfs_root.as_deref())
            .filter(|s| !s.trim().is_empty());
        let default_backend = server_settings
            .as_ref()
            .map(|s| s.default_workspace_backend)
            .unwrap_or(WorkspaceBackendKind::GitWorktree);
        let layerfs_cap = probe_layerfs_capability(configured_layerfs_bin);
        let layerfs_backend: Option<Arc<dyn cgear_contracts::WorkspaceBackend>> =
            if layerfs_cap.available
                && let Some(binary_path) = layerfs_cap.binary_path
            {
                let layerfs_root = configured_layerfs_root
                    .map(PathBuf::from)
                    .unwrap_or_else(|| data_dir_for_ws.join("layerfs"));
                let mounts_root = data_dir_for_ws.join("layerfs-mounts");
                tracing::info!(
                    binary = %binary_path,
                    version = %layerfs_cap.version.as_deref().unwrap_or("unknown"),
                    mount_route = %layerfs_cap.mount_route.as_deref().unwrap_or("unknown"),
                    layerfs_root = %layerfs_root.display(),
                    "LayerFS workspace backend registered"
                );
                Some(Arc::new(LayerfsBackend::new(LayerfsBackendConfig::new(
                    binary_path,
                    layerfs_root,
                    mounts_root,
                ))))
            } else {
                None
            };
        let workspace_router = Arc::new(
            WorkspaceBackendRouter::new(worktree_backend)
                .with_layerfs(layerfs_backend)
                .with_default_backend(default_backend),
        );
        orchestrator.set_workspace_backend(workspace_router.clone());
        registry.set_workspace_backend(workspace_router.clone());

        let checkpoint_engine = Arc::new(WorkspaceCheckpointEngine::new());
        orchestrator.set_checkpoint_engine(checkpoint_engine.clone());
        registry.set_checkpoint_engine(checkpoint_engine);

        let attachments_dir = worktrees_root
            .parent()
            .unwrap_or(&worktrees_root)
            .join("attachments");
        let attachment_store = Arc::new(AttachmentStore::new(attachments_dir));
        orchestrator.set_attachment_store(attachment_store.clone());

        let endpoint = mcp::mcp_endpoint(listen_addr);
        let mcp_registry = Arc::new(McpSessionRegistry::new(orchestrator.clone(), endpoint));
        registry.set_mcp_session_factory(mcp_registry.clone());
        orchestrator.set_mcp_sessions(mcp_registry.clone());

        let pty_manager = Arc::new(PtyManager::new());
        let preview_browser = crate::preview_browser::PreviewBrowserManager::new(
            crate::preview_browser::PreviewBrowserConfig::from_env(listen_addr.port()),
        );
        let workspace_gates = crate::workspace_api::WorkspaceGates::default();
        let gates = workspace_gates.clone();
        let terminals = pty_manager.clone();
        orchestrator.set_rollback_reservation(move |owner| {
            let guard = gates.exclusive(owner).map_err(|err| anyhow::anyhow!(err.message))?;
            terminals.drain_thread(owner)?;
            Ok(guard)
        });
        let setup = crate::worktree_setup::SetupRunner::new(
            orchestrator.db().clone(), pty_manager.clone(), workspace_router.clone(),
            workspace_gates.clone(), orchestrator.config().host_max_runtime_mode,
        );
        if let Err(error) = setup.recover() {
            tracing::warn!(%error, "could not recover interrupted worktree setup");
        }
        orchestrator.set_worktree_setup(Arc::new(setup));
        let settlement_scripts = Arc::new(crate::settle_scripts::SettlementScripts::new(
            orchestrator.clone(), pty_manager.clone(), workspace_router.clone(), workspace_gates.clone(),
        ));
        // The queue owns an orchestrator handle. Its callbacks must not own the queue.
        let terminals = pty_manager.clone();
        let scripts = Arc::downgrade(&settlement_scripts);
        let mounts = pty_manager.clone();
        orchestrator.set_layerfs_terminal_check(move |path| {
            mounts.has_running_session_under(std::path::Path::new(path))
        });
        let previews = preview_browser.clone();
        orchestrator.set_terminal_cleanup(move |owners| {
            let closures = terminals.detach_threads(owners);
            previews.schedule_close_threads(owners);
            if let Some(scripts) = scripts.upgrade() {
                scripts.wake();
            }
            closures
        });
        let terminals = pty_manager.clone();
        let scripts = Arc::downgrade(&settlement_scripts);
        let wake = orchestrator.layerfs_sweep_notify();
        orchestrator.set_terminal_settlement(move |owner, command| {
            let wake = wake.clone();
            let cleanup = terminals.prepare_settlement(owner);
            let scripts = scripts.clone();
            let key = command.to_string();
            tokio::task::spawn_blocking(move || {
                cleanup();
                if let Some(scripts) = scripts.upgrade()
                    && let Err(error) = scripts.ready(&key)
                {
                    tracing::warn!(%error, "could not release settlement queue");
                }
                wake.notify_one();
            });
        });

        let (session_revocations, _) = tokio::sync::broadcast::channel(64);
        let secret_requests = crate::secret_requests::SecretRequestManager::new(state_dir.as_deref());
        Self {
            orchestrator,
            registry,
            mcp_registry,
            tickets: Arc::new(WsTicketStore::new()),
            broadcast_frames: Default::default(),
            auth_cache: Arc::new(AuthCache::new()),
            cors_cache: Arc::new(crate::cors::CorsOriginCache::new()),
            session_revocations,
            workspace_gates,
            layerfs_prewarm: crate::workspace_api::LayerfsPrewarmTracker::default(),
            pty_manager,
            settlement_scripts,
            worktrees_root,
            workspace_router,
            db_path,
            state_dir,
            receive_locks: Arc::new(std::array::from_fn(|_| tokio::sync::Mutex::new(()))),
            attachment_store,
            preview_browser,
            secret_providers: Default::default(),
            saved_secrets_key: crate::saved_secrets::SavedSecretsKey::new(),
            secret_requests,
            pr_watcher: PrWatcher::new(),
            topic_starter_cache: crate::topic_onboarding::TopicStarterCache::new(),
            resource_telemetry: Arc::new(std::sync::RwLock::new(
                crate::resource_telemetry::ResourceTelemetryStore::new(),
            )),
            keep_awake_notify: Arc::new(tokio::sync::Notify::new()),
            tailscale_cache: crate::exposure::TailscaleCache::new(),
            git_progress: tokio::sync::broadcast::channel(128).0,
            review_previews: Default::default(),
            vcs_streams: Default::default(),
            web_dir: None,
            web_asset_cache: Arc::new(std::sync::RwLock::new(std::collections::HashMap::new())),
            peer_attention: Default::default(),
            http_client: build_http_client(),
            listen_addr: listen_addr.to_string(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            identity,
            e2e_replay_cache: Arc::new(E2eReplayCache::default()),
            http_e2e_sessions: Arc::new(HttpE2eSessionStore::default()),
            update_lock: Arc::new(crate::updater::UpdateLock::new()),
            self_update_policy: crate::updater::SelfUpdatePolicy::default(),
        }
    }

    pub fn with_self_update_policy(mut self, policy: crate::updater::SelfUpdatePolicy) -> Self {
        self.self_update_policy = policy;
        self
    }

    pub fn with_data_dir(mut self, data_dir: PathBuf) -> Self {
        self.secret_requests.set_files_dir(data_dir.join("secret-files"));
        self.saved_secrets_key.clear_cache();
        self.state_dir = Some(data_dir);
        self
    }

    pub fn with_attachments_dir(mut self, attachments_dir: PathBuf) -> Self {
        let store = Arc::new(AttachmentStore::new(attachments_dir));
        self.orchestrator.set_attachment_store(store.clone());
        self.attachment_store = store;
        self
    }

    pub fn with_preview_browser_config(
        self,
        config: crate::preview_browser::PreviewBrowserConfig,
    ) -> Self {
        self.preview_browser.set_config(config);
        self
    }

    pub fn with_web_dir(mut self, web_dir: Option<PathBuf>) -> Self {
        self.web_dir = web_dir.and_then(|dir| std::fs::canonicalize(&dir).ok().or(Some(dir)));
        self
    }

    pub fn scratch_root(&self) -> PathBuf {
        self.worktrees_root
            .parent()
            .unwrap_or(&self.worktrees_root)
            .join("scratch")
    }

    pub fn projects_root(&self) -> PathBuf {
        if let Ok(env_root) = std::env::var("CGEAR_PROJECTS_ROOT") {
            let trimmed = env_root.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        self.worktrees_root
            .parent()
            .unwrap_or(&self.worktrees_root)
            .join("projects")
    }

    pub fn telemetry_data_dir(&self) -> PathBuf {
        self.state_dir
            .clone()
            .unwrap_or_else(|| self.worktrees_root.clone())
    }

    pub(crate) fn db(&self) -> std::sync::MutexGuard<'_, cgear_core::Database> {
        self.orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned")
    }

    /// Purges unconsumed WS tickets and notifies live WS connections to close promptly.
    pub(crate) fn notify_session_revoked(&self, session_id: &SessionId) {
        self.auth_cache.invalidate_session(session_id);
        self.cors_cache.clear();
        self.tickets.revoke_session_tickets(session_id);
        let _ = self.session_revocations.send(session_id.clone());
    }
}

/// Extracts a case-insensitive `Authorization: Bearer <token>` header value.
pub fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, rest) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_owned())
    }
}

#[derive(Debug)]
pub(crate) struct ApiError {
    status: StatusCode,
    code: String,
    message: String,
    retryable: bool,
}

impl ApiError {
    pub(crate) fn new(
        status: StatusCode,
        code: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }

    pub(crate) fn message(&self) -> &str {
        &self.message
    }

    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message, false)
    }

    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", message, false)
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message, false)
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            message,
            true,
        )
    }

    pub(crate) fn from_auth(err: AuthError) -> Self {
        let code = err.code().to_owned();
        let retryable = matches!(err, AuthError::Internal(_));
        let status = match err {
            AuthError::Forbidden => StatusCode::FORBIDDEN,
            AuthError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            _ => StatusCode::UNAUTHORIZED,
        };
        Self {
            status,
            code,
            message: err.to_string(),
            retryable,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let payload = RpcError {
            code: self.code,
            message: self.message,
            retryable: self.retryable,
            details: None,
        };
        let body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
        (
            self.status,
            [(header::CONTENT_TYPE, "application/json")],
            body,
        )
            .into_response()
    }
}

pub(crate) type ApiResult<T> = Result<Json<T>, ApiError>;

pub(crate) fn authenticate_request(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthenticatedSession, ApiError> {
    let token = extract_bearer_token(headers)
        .ok_or_else(|| ApiError::from_auth(AuthError::InvalidToken))?;
    state
        .auth_cache
        .authenticate_bearer(&state.orchestrator, &token)
        .map_err(ApiError::from_auth)
}

pub(crate) fn authenticate_with_scope(
    state: &AppState,
    headers: &HeaderMap,
    scope: AuthScope,
) -> Result<AuthenticatedSession, ApiError> {
    let session = authenticate_request(state, headers)?;
    require_scope(&session, scope).map_err(ApiError::from_auth)?;
    Ok(session)
}

pub(crate) fn authenticate_bearer_or_query_token(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
    scope: AuthScope,
) -> Result<AuthenticatedSession, ApiError> {
    let token = if headers.contains_key(header::AUTHORIZATION) {
        extract_bearer_token(headers)
    } else {
        query_token
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(ToOwned::to_owned)
    }
    .ok_or_else(|| ApiError::from_auth(AuthError::InvalidToken))?;
    let session = state
        .auth_cache
        .authenticate_bearer(&state.orchestrator, &token)
        .map_err(ApiError::from_auth)?;
    require_scope(&session, scope).map_err(ApiError::from_auth)?;
    Ok(session)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ByteRangeDecision {
    Full,
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

/// Parse a single HTTP `Range: bytes=...` header against a known entity length.
///
/// Supports `bytes=start-end`, `bytes=start-`, and `bytes=-suffix`.
/// Multi-range, malformed, or out-of-bounds ranges return `Unsatisfiable`.
pub(crate) fn parse_byte_range(headers: &HeaderMap, total: u64) -> ByteRangeDecision {
    let Some(raw) = headers.get(header::RANGE) else {
        return ByteRangeDecision::Full;
    };
    let Ok(text) = raw.to_str() else {
        return ByteRangeDecision::Unsatisfiable;
    };
    let trimmed = text.trim();
    if trimmed.len() < 6 || !trimmed[..6].eq_ignore_ascii_case("bytes=") {
        return ByteRangeDecision::Unsatisfiable;
    }
    let spec = trimmed[6..].trim();
    if spec.is_empty() || spec.contains(',') || total == 0 {
        return ByteRangeDecision::Unsatisfiable;
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return ByteRangeDecision::Unsatisfiable;
    };
    let start_str = start_raw.trim();
    let end_str = end_raw.trim();

    if start_str.is_empty() {
        // Suffix byte-range-spec: `bytes=-N`.
        let Ok(suffix) = end_str.parse::<u64>() else {
            return ByteRangeDecision::Unsatisfiable;
        };
        if suffix == 0 {
            return ByteRangeDecision::Unsatisfiable;
        }
        let start = total.saturating_sub(suffix);
        return ByteRangeDecision::Partial {
            start,
            end: total - 1,
        };
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return ByteRangeDecision::Unsatisfiable;
    };
    if start >= total {
        return ByteRangeDecision::Unsatisfiable;
    }
    if end_str.is_empty() {
        // Open-ended byte-range-spec: `bytes=N-`.
        return ByteRangeDecision::Partial {
            start,
            end: total - 1,
        };
    }
    let Ok(end) = end_str.parse::<u64>() else {
        return ByteRangeDecision::Unsatisfiable;
    };
    if start > end {
        return ByteRangeDecision::Unsatisfiable;
    }
    let clamped_end = end.min(total - 1);
    ByteRangeDecision::Partial {
        start,
        end: clamped_end,
    }
}

pub(crate) fn range_not_satisfiable_response(total: u64) -> Response {
    (
        StatusCode::RANGE_NOT_SATISFIABLE,
        [
            (header::CONTENT_RANGE, format!("bytes */{total}")),
            (header::ACCEPT_RANGES, "bytes".to_owned()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        ],
    )
        .into_response()
}

pub(crate) fn build_byte_range_response(
    body: Vec<u8>,
    total: u64,
    mime: String,
    cache_control: String,
    range: ByteRangeDecision,
    extra_csp: Option<&'static str>,
) -> Response {
    let mut headers = axum::http::HeaderMap::new();
    if let Ok(v) = axum::http::HeaderValue::from_str(&mime) {
        headers.insert(header::CONTENT_TYPE, v);
    }
    headers.insert(
        header::ACCEPT_RANGES,
        axum::http::HeaderValue::from_static("bytes"),
    );
    if let Ok(v) = axum::http::HeaderValue::from_str(&cache_control) {
        headers.insert(header::CACHE_CONTROL, v);
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    if let Some(csp) = extra_csp {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            axum::http::HeaderValue::from_static(csp),
        );
    }

    match range {
        ByteRangeDecision::Full => {
            if let Ok(v) = axum::http::HeaderValue::from_str(&total.to_string()) {
                headers.insert(header::CONTENT_LENGTH, v);
            }
            (StatusCode::OK, headers, body).into_response()
        }
        ByteRangeDecision::Partial { start, end } => {
            let content_len = end.saturating_sub(start) + 1;
            if let Ok(v) = axum::http::HeaderValue::from_str(&format!("bytes {start}-{end}/{total}"))
            {
                headers.insert(header::CONTENT_RANGE, v);
            }
            if let Ok(v) = axum::http::HeaderValue::from_str(&content_len.to_string()) {
                headers.insert(header::CONTENT_LENGTH, v);
            }
            (StatusCode::PARTIAL_CONTENT, headers, body).into_response()
        }
        ByteRangeDecision::Unsatisfiable => range_not_satisfiable_response(total),
    }
}

fn header_str(headers: &HeaderMap, name: &str) -> Result<Option<String>, ApiError> {
    let Some(value) = headers.get(name) else {
        return Ok(None);
    };
    let text = value
        .to_str()
        .map_err(|_| ApiError::bad_request(format!("Invalid UTF-8 in header {name}.")))?
        .trim();
    if text.is_empty() {
        Ok(None)
    } else {
        Ok(Some(text.to_owned()))
    }
}

async fn environment_descriptor(state: &AppState) -> Result<EnvironmentDescriptor, ApiError> {
    let meta = state
        .orchestrator
        .get_or_init_environment_meta()
        .map_err(|e| ApiError::internal(e.to_string()))?;
    let providers = state.registry.snapshot_descriptors();
    Ok(EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        server_public_key: Some(state.identity.public_key_b64().to_owned()),
        providers,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthzResponse {
    ok: bool,
    environment_id: EnvironmentId,
    name: String,
    version: String,
    protocol_version: u32,
    server_public_key: String,
}

/// Fast non-blocking liveness probe that avoids provider CLI discovery.
async fn get_healthz(State(state): State<AppState>) -> ApiResult<HealthzResponse> {
    let meta = state
        .orchestrator
        .get_or_init_environment_meta()
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(Json(HealthzResponse {
        ok: true,
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        server_public_key: state.identity.public_key_b64().to_owned(),
    }))
}

async fn get_environment(State(state): State<AppState>) -> ApiResult<EnvironmentDescriptor> {
    Ok(Json(environment_descriptor(&state).await?))
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateEnvironmentRequest {
    display_name: String,
}

async fn patch_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<UpdateEnvironmentRequest>, JsonRejection>,
) -> ApiResult<EnvironmentDescriptor> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let trimmed = req.display_name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("`displayName` must not be empty."));
    }
    if trimmed.chars().count() > 120 {
        return Err(ApiError::bad_request(
            "`displayName` must be 120 characters or fewer.",
        ));
    }
    state
        .orchestrator
        .set_environment_display_name(trimmed)
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(Json(environment_descriptor(&state).await?))
}

fn record_pairing_web_origin(
    db: &cgear_core::Database,
    headers: &HeaderMap,
    session_id: &SessionId,
) -> Result<(), ApiError> {
    if let Some(origin) = crate::cors::request_web_origin(headers)
        && !crate::cors::is_same_origin(&origin, headers)
    {
        crate::cors::record_trusted_web_origin(db, session_id, &origin)
            .map_err(|err| ApiError::internal(err.to_string()))?;
    }
    Ok(())
}

async fn post_pairing_exchange(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<serde_json::Value>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(raw) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let is_encrypted = raw
        .as_object()
        .is_some_and(|obj| obj.contains_key("e2e"));

    if is_encrypted {
        let envelope: E2eRequestEnvelope = serde_json::from_value(raw).map_err(|err| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                format!("Invalid E2E pairing envelope: {err}"),
                false,
            )
        })?;
        let opened = e2e::open_request_envelope(
            &state.identity,
            &envelope,
            INFO_PAIRING_REQ,
            INFO_PAIRING_RESP,
        )
        .map_err(|err| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                err.to_string(),
                false,
            )
        })?;
        if !state.e2e_replay_cache.check_and_insert(opened.replay_key) {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_replay_detected",
                "Duplicate E2E envelope rejected.",
                false,
            ));
        }
        let request: PairingExchangeRequest =
            serde_json::from_slice(&opened.plaintext).map_err(|err| {
                ApiError::bad_request(format!("Invalid decrypted pairing request: {err}"))
            })?;
        let environment = environment_descriptor(&state).await?;
        let response: PairingExchangeResponse = {
            let mut db = state.db();
            let response =
                exchange_invite(&mut db, &request, environment).map_err(ApiError::from_auth)?;
            record_pairing_web_origin(&db, &headers, &response.session_id)?;
            response
        };
        let response_bytes =
            serde_json::to_vec(&response).map_err(|err| ApiError::internal(err.to_string()))?;
        let sealed: E2eResponseEnvelope =
            e2e::seal_response_envelope(&opened.resp_key, INFO_PAIRING_RESP, &response_bytes)
                .map_err(|err| ApiError::internal(err.to_string()))?;
        return Ok(Json(sealed).into_response());
    }

    let request: PairingExchangeRequest = serde_json::from_value(raw)
        .map_err(|err| ApiError::bad_request(format!("Invalid pairing request: {err}")))?;
    let environment = environment_descriptor(&state).await?;
    let mut db = state.db();
    let response = exchange_invite(&mut db, &request, environment).map_err(ApiError::from_auth)?;
    record_pairing_web_origin(&db, &headers, &response.session_id)?;
    Ok(Json(response).into_response())
}

async fn post_e2e(
    State(state): State<AppState>,
    axum::Extension(inner_router): axum::Extension<Router>,
    headers: HeaderMap,
    payload: Result<Json<E2eAnyRequestEnvelope>, JsonRejection>,
) -> Result<Response, ApiError> {
    let outer_origin = headers.get(axum::http::header::ORIGIN).cloned();
    let Json(envelope) = payload.map_err(|err| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "e2e_decrypt_failed",
            format!("Invalid E2E request envelope: {}", err.body_text()),
            false,
        )
    })?;

    if envelope.e2e == E2E_SESSION_VERSION {
        let session_id = envelope.session_id.as_deref().ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                "Missing sessionId in E2E v2 envelope.",
                false,
            )
        })?;
        let seq = envelope.seq.ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                "Missing seq in E2E v2 envelope.",
                false,
            )
        })?;
        let opened = e2e::open_session_request_envelope(
            &state.http_e2e_sessions,
            session_id,
            seq,
            &envelope.ciphertext,
        )
        .map_err(|err| match err {
            HttpE2eSessionError::UnknownSession => {
                ApiError::new(StatusCode::CONFLICT, "e2e_session_unknown", err.to_string(), true)
            }
            HttpE2eSessionError::ExpiredSession => {
                ApiError::new(StatusCode::CONFLICT, "e2e_session_expired", err.to_string(), true)
            }
            HttpE2eSessionError::ReplayDetected => {
                ApiError::new(StatusCode::BAD_REQUEST, "e2e_replay_detected", err.to_string(), false)
            }
            HttpE2eSessionError::DecryptFailed(msg) => {
                ApiError::new(StatusCode::BAD_REQUEST, "e2e_decrypt_failed", msg, false)
            }
        })?;
        let inner_req: InnerHttpRequest = serde_json::from_slice(&opened.plaintext)
            .map_err(|err| ApiError::bad_request(format!("Invalid decrypted HTTP request: {err}")))?;
        let inner_method = inner_req.method.trim().to_ascii_uppercase();
        let inner_path = inner_req.path.clone();
        let inner_resp = e2e::dispatch_inner_http(inner_router, inner_req, outer_origin.clone())
            .await
            .map_err(ApiError::bad_request)?;
        let response_bytes =
            serde_json::to_vec(&inner_resp).map_err(|err| ApiError::internal(err.to_string()))?;
        let sealed = e2e::seal_session_response_envelope_with_cipher(
            &opened.resp_cipher,
            &opened.session_id,
            opened.seq,
            &inner_method,
            &inner_path,
            &response_bytes,
        )
        .map_err(|err| ApiError::internal(err.to_string()))?;
        return Ok(Json(sealed).into_response());
    }

    if envelope.e2e != E2E_VERSION {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "e2e_decrypt_failed",
            "unsupported e2e version",
            false,
        ));
    }

    let req_v1 = E2eRequestEnvelope {
        e2e: envelope.e2e,
        client_pub_key: envelope.client_pub_key.ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                "Missing clientPubKey in E2E v1 envelope.",
                false,
            )
        })?,
        nonce: envelope.nonce.ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "e2e_decrypt_failed",
                "Missing nonce in E2E v1 envelope.",
                false,
            )
        })?,
        ciphertext: envelope.ciphertext,
        establish_session: envelope.establish_session,
    };
    let opened = e2e::open_request_envelope(
        &state.identity,
        &req_v1,
        INFO_HTTP_REQ,
        INFO_HTTP_RESP,
    )
    .map_err(|err| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "e2e_decrypt_failed",
            err.to_string(),
            false,
        )
    })?;
    if !state.e2e_replay_cache.check_and_insert(opened.replay_key) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "e2e_replay_detected",
            "Duplicate E2E envelope rejected.",
            false,
        ));
    }
    let session_id = opened.new_session.map(|sess| {
        let id = sess.session_id.clone();
        state.http_e2e_sessions.insert(sess.session_id, sess.req_key, sess.resp_key);
        id
    });
    let inner_req: InnerHttpRequest = serde_json::from_slice(&opened.plaintext).map_err(|err| {
        ApiError::bad_request(format!("Invalid decrypted HTTP request: {err}"))
    })?;
    let inner_resp = e2e::dispatch_inner_http(inner_router, inner_req, outer_origin.clone())
        .await
        .map_err(ApiError::bad_request)?;
    let response_bytes =
        serde_json::to_vec(&inner_resp).map_err(|err| ApiError::internal(err.to_string()))?;
    let sealed = e2e::seal_response_envelope_with_session(
        &opened.resp_key,
        INFO_HTTP_RESP,
        &response_bytes,
        session_id,
    )
    .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(sealed).into_response())
}

async fn post_rpc_dispatch(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<OrchestrationCommand>, JsonRejection>,
) -> ApiResult<cgear_contracts::CommandReceipt> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let mode_limit = match header_str(&headers, HEADER_MODE_LIMIT)? {
        Some(raw) => Some(runtime_mode_from_str(&raw).ok_or_else(|| {
            ApiError::bad_request(format!(
                "Invalid {HEADER_MODE_LIMIT} header `{raw}`; expected approval-required, auto-accept-edits, auto, or full-access."
            ))
        })?),
        None => None,
    };
    let effective_ceiling = mode_limit.map_or(session.max_runtime_mode, |limit| {
        narrow_runtime_mode(session.max_runtime_mode, limit)
    });

    let source_env = header_str(&headers, HEADER_SOURCE_ENV)?;
    let peer_link_id = header_str(&headers, HEADER_PEER_LINK_ID)?;
    if source_env.is_some() != peer_link_id.is_some() {
        return Err(ApiError::bad_request(
            "Both X-CGEAR-Source-Env and X-CGEAR-Peer-Link-Id headers must be provided together.",
        ));
    }

    let Json(command) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let cmd_source_topic_id = match &command {
        OrchestrationCommand::ThreadCreate {
            link_origin: Some(lo),
            ..
        } => lo.source_topic_id.clone(),
        _ => None,
    };
    let link_origin = match (source_env, peer_link_id) {
        (Some(source_environment_id), Some(link_id)) => Some(LinkOrigin {
            source_environment_id: EnvironmentId::new(source_environment_id),
            link_id: PeerLinkId::new(link_id),
            fenced: effective_ceiling != RuntimeMode::FullAccess,
            source_topic_id: cmd_source_topic_id,
        }),
        _ => None,
    };
    if let OrchestrationCommand::DelegatedTaskRecordAcceptance {
        actor, actor_thread_id, ..
    } = &command
        && (*actor != cgear_contracts::DelegatedAcceptor::User
            || actor_thread_id.is_some()
            || link_origin.is_some())
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Clients record acceptance only as the user of this environment; Leads use cgear_task_accept.",
            false,
        ));
    }
    if matches!(command, OrchestrationCommand::SecretRequestRecord { .. }) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "secretRequestRecord is server-internal; use the secret-requests respond endpoint.",
            false,
        ));
    }
    let receipt = match link_origin {
        Some(origin) => {
            state
                .orchestrator
                .dispatch_with_origin_and_session(
                    command,
                    effective_ceiling,
                    Some(origin),
                    Some(session.session_id.to_string()),
                )
                .await
        }
        None => {
            state
                .orchestrator
                .dispatch_with_session(
                    command,
                    effective_ceiling,
                    Some(session.session_id.to_string()),
                )
                .await
        }
    }
    .map_err(|err| {
        if err.is::<cgear_core::orchestrator::CommandIdConflict>() {
            return ApiError::new(StatusCode::CONFLICT, "command_id_conflict", err.to_string(), false);
        }
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "dispatch_failed",
            err.to_string(),
            true,
        )
    })?;
    Ok(Json(receipt))
}

async fn blocking_api<T: Send + 'static>(
    work: impl FnOnce() -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
}

async fn get_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<ProjectShell>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || {
        let projects = state.orchestrator.with_read_connection(|conn| ProjectionStore::list_projects(conn, false))
            .map_err(|err| ApiError::internal(err.to_string()))?;
        Ok(Json(projects))
    }).await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListTopicsQuery {
    #[serde(default)]
    include_archived: bool,
}

async fn get_topics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListTopicsQuery>,
) -> ApiResult<Vec<cgear_contracts::TopicShell>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || {
        let topics = state
            .orchestrator
            .list_topics(query.include_archived)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        Ok(Json(topics))
    }).await
}

async fn get_topic_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
) -> ApiResult<cgear_contracts::TopicDetail> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || {
        let tid = cgear_contracts::TopicId::new(topic_id);
        let detail = state
            .orchestrator
            .get_topic_detail(&tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Topic {tid} not found.")))?;
        Ok(Json(detail))
    }).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromoteCandidateRequest {
    winner_task_id: cgear_contracts::DelegatedTaskId,
}

async fn post_promote_candidate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(request): Json<PromoteCandidateRequest>,
) -> ApiResult<cgear_contracts::CandidateGroup> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden",
            "Peer links cannot authorize human promotion.", false));
    }
    state.orchestrator.promote_candidate(
        &id, &request.winner_task_id, cgear_core::orchestrator::arena::PromotionActor::Human,
    ).await.map(Json).map_err(|err| ApiError::bad_request(err.to_string()))
}

async fn post_topic_starter_suggestions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
) -> ApiResult<cgear_contracts::TopicStarterSuggestionsResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = cgear_contracts::TopicId::new(topic_id);
    let topic = state
        .orchestrator
        .get_topic_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Topic {tid} not found.")))?;
    let (bound_projects, lead_item_count, lead_provider_instance_id, lead_model_selection) = {
        let db = state.db();
        let conn = db.connection();
        let lead_thread = ProjectionStore::get_thread_shell(conn, &topic.lead_thread_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| {
                ApiError::not_found(format!(
                    "Lead thread {} for topic {tid} not found.",
                    topic.lead_thread_id
                ))
            })?;
        if lead_thread.project_id.is_some()
            || lead_thread.lineage.parent_thread_id.is_some()
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "invalid_lead_thread",
                format!(
                    "Thread {} is not an eligible Lead thread for topic {tid}.",
                    lead_thread.id
                ),
                false,
            ));
        }
        let mut projects = Vec::with_capacity(topic.projects.len());
        for binding in &topic.projects {
            if let Some(proj) = ProjectionStore::get_project_shell(conn, &binding.project_id)
                .map_err(|err| ApiError::internal(err.to_string()))?
            {
                projects.push((proj.id.to_string(), proj.title));
            }
        }
        (
            projects,
            lead_thread.item_count,
            lead_thread.provider_instance_id,
            lead_thread.model_selection,
        )
    };
    let response = crate::topic_onboarding::generate_topic_starter_suggestions(
        &state.registry,
        &state.topic_starter_cache,
        &topic,
        &bound_projects,
        lead_item_count as usize,
        Some(&lead_provider_instance_id),
        Some(&lead_model_selection),
    )
    .await;
    Ok(Json(response))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ExportTopicRequest {
    project_id: Option<String>,
}

async fn export_topic_markdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    body: Option<Json<ExportTopicRequest>>,
) -> ApiResult<serde_json::Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    blocking_api(move || write_topic_markdown(state, topic_id, body)).await
}

fn write_topic_markdown(
    state: AppState,
    topic_id: String,
    body: Option<Json<ExportTopicRequest>>,
) -> ApiResult<serde_json::Value> {
    let tid = cgear_contracts::TopicId::new(topic_id);
    let detail = state
        .orchestrator
        .get_topic_detail(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Topic {tid} not found.")))?;
    let slug = cgear_core::topic_export::sanitize_export_slug(&detail.topic.slug)
        .map_err(ApiError::bad_request)?;

    let (projects, workers, target_project) = {
        let db = state.db();
        let conn = db.connection();
        let projects = ProjectionStore::list_projects(conn, true)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let workers = ProjectionStore::list_delegated_tasks(conn, &detail.topic.lead_thread_id)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let requested_pid = body.and_then(|Json(req)| req.project_id).filter(|s| !s.trim().is_empty());
        let resolved_pid = if let Some(pid_str) = requested_pid {
            let pid = cgear_contracts::ProjectId::new(pid_str);
            if !detail.topic.projects.iter().any(|b| b.project_id == pid) {
                return Err(ApiError::bad_request(format!(
                    "Project {pid} is not bound to Topic {tid}."
                )));
            }
            pid
        } else if let Some(primary) = detail.topic.projects.iter().find(|b| b.is_primary) {
            primary.project_id.clone()
        } else if let Some(first) = detail.topic.projects.first() {
            first.project_id.clone()
        } else {
            return Err(ApiError::bad_request(
                "Bind at least one user project to this Topic before exporting Markdown.",
            ));
        };
        let target_project = projects
            .iter()
            .find(|p| p.id == resolved_pid)
            .cloned()
            .ok_or_else(|| {
                ApiError::not_found(format!("Target export project {resolved_pid} not found."))
            })?;
        (projects, workers, target_project)
    };

    let markdown = cgear_core::topic_export::render_topic_markdown_export(
        &detail, &projects, &workers,
    );
    let workspace_root = std::path::PathBuf::from(&target_project.workspace_root);
    let canonical_root = std::fs::canonicalize(&workspace_root).map_err(|err| {
        ApiError::bad_request(format!(
            "Export workspace root {} is not accessible: {err}",
            workspace_root.display()
        ))
    })?;
    let cgear_dir = canonical_root.join(".cgear");
    if cgear_dir
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err(ApiError::bad_request(
            "Refusing to export through symlinked `.cgear` directory.",
        ));
    }
    let export_dir = cgear_dir.join("topics");
    if export_dir
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err(ApiError::bad_request(
            "Refusing to export through symlinked `.cgear/topics` directory.",
        ));
    }
    std::fs::create_dir_all(&export_dir)
        .map_err(|err| ApiError::internal(format!("Failed to create export dir: {err}")))?;
    let canonical_dir = std::fs::canonicalize(&export_dir)
        .map_err(|err| ApiError::internal(format!("Failed to resolve export dir: {err}")))?;
    if !canonical_dir.starts_with(&canonical_root) {
        return Err(ApiError::bad_request(
            "Export directory escaped target project workspace root.",
        ));
    }
    static EXPORT_WRITE_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _export_guard = EXPORT_WRITE_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .map_err(|_| ApiError::internal("export lock poisoned"))?;

    let file_path = canonical_dir.join(format!("{slug}.md"));
    if file_path.symlink_metadata().is_ok() {
        let existing_md = std::fs::read_to_string(&file_path).map_err(|_| {
            ApiError::new(
                StatusCode::CONFLICT,
                "export_conflict",
                format!(
                    "Export path `.cgear/topics/{slug}.md` already exists and cannot be verified as owned by Topic {tid}."
                ),
                false,
            )
        })?;
        let expected_marker = format!("- **Topic ID**: `{tid}`");
        let existing_owner = existing_md
            .lines()
            .find(|line| line.starts_with("- **Topic ID**: `"))
            .map(str::trim);
        if existing_owner != Some(expected_marker.as_str()) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "export_conflict",
                format!(
                    "Export path `.cgear/topics/{slug}.md` already exists and is not owned by Topic {tid}."
                ),
                false,
            ));
        }
    }
    let tmp_path = canonical_dir.join(format!(".{slug}.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&tmp_path, markdown.as_bytes())
        .map_err(|err| ApiError::internal(format!("Failed to write export temp file: {err}")))?;
    std::fs::rename(&tmp_path, &file_path).map_err(|err| {
        let _ = std::fs::remove_file(&tmp_path);
        ApiError::internal(format!("Failed to finalize export file: {err}"))
    })?;

    Ok(Json(serde_json::json!({
        "topicId": tid,
        "projectId": target_project.id,
        "path": file_path.to_string_lossy(),
        "relativePath": format!(".cgear/topics/{slug}.md"),
        "bytes": markdown.len(),
        "markdown": markdown,
    })))
}

async fn get_topic_memory_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((topic_id, entry_id)): Path<(String, String)>,
) -> ApiResult<Vec<cgear_contracts::TopicMemoryHistoryRecord>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = cgear_contracts::TopicId::new(topic_id);
    let eid = cgear_contracts::TopicMemoryEntryId::new(entry_id);
    let db = state.db();
    let entry = ProjectionStore::get_topic_memory_entry(db.connection(), &eid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Memory entry {eid} not found.")))?;
    if entry.topic_id != tid {
        return Err(ApiError::not_found(format!(
            "Memory entry {eid} not found in topic {tid}."
        )));
    }
    let history = ProjectionStore::list_topic_memory_history(db.connection(), &eid)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(history))
}

#[derive(Debug, Default, Deserialize)]
struct CompactThreadRequest {
    summary: Option<String>,
}

async fn post_compact_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: axum::body::Bytes,
) -> ApiResult<cgear_contracts::CommandReceipt> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let request: CompactThreadRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        CompactThreadRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| ApiError::bad_request(format!("Invalid compact request body: {err}")))?
    };
    let tid = ThreadId::new(thread_id);
    let receipt = state
        .orchestrator
        .compact_thread(tid, request.summary)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    if receipt.status == cgear_contracts::CommandReceiptStatus::Rejected {
        let message = receipt
            .error
            .clone()
            .unwrap_or_else(|| "Compaction rejected.".to_owned());
        let status = if message.contains("not found") {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::CONFLICT
        };
        return Err(ApiError::new(status, "compact_rejected", message, false));
    }
    Ok(Json(receipt))
}

async fn post_thread_fork(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Option<Json<ForkThreadRequest>>,
) -> ApiResult<ForkThreadResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let source_thread_id = ThreadId::new(thread_id);
    if state
        .orchestrator
        .get_thread_shell(&source_thread_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_none()
    {
        return Err(ApiError::not_found(format!(
            "Thread {source_thread_id} not found."
        )));
    }
    let request = payload.map(|Json(req)| req).unwrap_or_default();
    let new_thread_id = ThreadId::generate();
    let receipt = state
        .orchestrator
        .dispatch_with_ceiling(
            OrchestrationCommand::ThreadFork {
                command_id: cgear_contracts::CommandId::generate(),
                source_thread_id: source_thread_id.clone(),
                new_thread_id: new_thread_id.clone(),
                up_to_run_id: request.up_to_run_id,
                title: request.title,
                workspace_mode: request.workspace_mode,
                workspace_backend: None,
                side_chat: false,
            },
            session.max_runtime_mode,
        )
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    if receipt.status != cgear_contracts::CommandReceiptStatus::Accepted {
        return Err(ApiError::bad_request(
            receipt
                .error
                .unwrap_or_else(|| "threadFork rejected".to_owned()),
        ));
    }
    let thread = state
        .orchestrator
        .get_thread_shell(&new_thread_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::internal("Forked thread not found after commit."))?;
    Ok(Json(ForkThreadResponse {
        thread_id: new_thread_id,
        thread,
    }))
}

async fn get_thread_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<ThreadDetail> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || {
        let tid = ThreadId::new(thread_id);
        let detail = state
            .orchestrator
            .get_thread_detail(&tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
        Ok(Json(detail))
    }).await
}

#[derive(Debug, Deserialize)]
struct ThreadItemsQuery {
    #[serde(rename = "beforeItemId")]
    before_item_id: Option<String>,
    #[serde(rename = "untilItemId")]
    until_item_id: Option<String>,
    limit: Option<usize>,
    #[serde(rename = "maxUserTurns")]
    max_user_turns: Option<usize>,
    #[serde(rename = "maxRawTurns")]
    max_raw_turns: Option<usize>,
    #[serde(rename = "maxBytes")]
    max_bytes: Option<usize>,
}

async fn get_thread_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<ThreadItemsQuery>,
) -> ApiResult<ThreadItemsPage> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || read_thread_items(state, thread_id, query)).await
}

fn read_thread_items(
    state: AppState,
    thread_id: String,
    query: ThreadItemsQuery,
) -> ApiResult<ThreadItemsPage> {
    let tid = ThreadId::new(thread_id);
    let before = query
        .before_item_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let until = query
        .until_item_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let page = if let Some(until_id) = until {
        state
            .orchestrator
            .get_thread_items_until(&tid, before, until_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?
    } else {
        let mut policy = cgear_core::OLDER_THREAD_HISTORY_POLICY;
        if let Some(max_user_turns) = query.max_user_turns {
            policy.max_user_turns = max_user_turns.clamp(1, 200);
        }
        if let Some(max_raw_turns) = query.max_raw_turns {
            policy.max_raw_turns = max_raw_turns.clamp(1, policy.max_raw_turns);
        }
        if let Some(max_bytes) = query.max_bytes {
            policy.max_encoded_bytes = max_bytes.clamp(1_024, 16 * 1_048_576);
        }
        if let Some(limit) = query.limit {
            let clamped = limit.clamp(1, 1_000);
            policy.max_items = clamped;
            policy.max_turn_items = clamped;
        }
        state
            .orchestrator
            .get_thread_items_page_with_policy(&tid, before, policy)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?
    };
    Ok(Json(page))
}

async fn get_thread_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, item_id)): Path<(String, String)>,
) -> ApiResult<cgear_contracts::TurnItem> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    blocking_api(move || {
        let tid = ThreadId::new(thread_id);
        let iid = TurnItemId::new(item_id);
        let item = state
            .orchestrator
            .get_turn_item(&tid, &iid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| {
                ApiError::not_found(format!("Turn item {iid} not found in thread {tid}."))
            })?;
        Ok(Json(item))
    }).await
}

async fn get_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<cgear_contracts::ProviderInstanceDescriptor>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let settings = {
        let db = state.db();
        cgear_core::SettingsStore::get_server_settings(db.connection())
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    let mut descriptors = state.registry.list_descriptors().await;
    crate::provider_config::apply_configured_default_models_to_descriptors(
        &mut descriptors,
        &settings,
    );
    Ok(Json(descriptors))
}

async fn get_provider_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Vec<cgear_contracts::ProviderModelInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let instance_id = ProviderInstanceId::new(id.clone());
    let Some(registered) = state.registry.get(&instance_id) else {
        return Err(ApiError::not_found(format!(
            "Provider instance {id} not found."
        )));
    };
    if !registered.enabled {
        return Ok(Json(Vec::new()));
    }
    let settings = {
        let db = state.db();
        cgear_core::SettingsStore::get_server_settings(db.connection())
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    let mut models = registered.adapter.list_models().await.map_err(|err| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "provider_error",
            err.to_string(),
            true,
        )
    })?;
    crate::provider_config::apply_configured_default_model_to_models(
        instance_id.as_str(),
        &mut models,
        &settings,
    );
    Ok(Json(models))
}

async fn post_ws_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<WsTicketResponse> {
    let session = authenticate_request(&state, &headers)?;
    let (ticket, expires_at) = state
        .tickets
        .try_mint_ws_ticket(&session)
        .ok_or_else(|| ApiError::from_auth(AuthError::SessionExpired))?;
    Ok(Json(WsTicketResponse {
        ticket,
        expires_at,
        scopes: session.scopes,
    }))
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    ticket: Option<String>,
    e2e: Option<u8>,
}

fn resolve_ws_session(
    state: &AppState,
    headers: &HeaderMap,
    ticket: Option<&str>,
) -> Result<AuthenticatedSession, ApiError> {
    if headers.contains_key(header::AUTHORIZATION) {
        let token = extract_bearer_token(headers)
            .ok_or_else(|| ApiError::from_auth(AuthError::InvalidToken))?;
        return state
            .auth_cache
            .authenticate_bearer(&state.orchestrator, &token)
            .map_err(ApiError::from_auth);
    }
    if let Some(ticket) = ticket.filter(|value| !value.trim().is_empty()) {
        let session = state.tickets.consume_ws_ticket(ticket).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_ticket",
                "WebSocket ticket is invalid or expired.",
                false,
            )
        })?;
        // Check authoritative DB state on one-shot WS ticket upgrade (via ReadPool) so even
        // out-of-band/direct SQLite revocations or expirations are rejected immediately.
        state
            .auth_cache
            .check_session_active_fresh(&state.orchestrator, &session.session_id)
            .map_err(ApiError::from_auth)?;
        return Ok(session);
    }
    Err(ApiError::unauthorized(
        "Missing bearer token or WebSocket ticket.",
    ))
}

async fn ws_upgrade(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let has_ticket = query
        .ticket
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    if query.e2e == Some(1) && !has_ticket {
        return Ok(ws
            .on_upgrade(move |socket| ws_e2e_handshake_and_loop(socket, state))
            .into_response());
    }
    let session = resolve_ws_session(&state, &headers, query.ticket.as_deref())?;
    Ok(ws
        .on_upgrade(move |socket| ws_loop(socket, state, session, None))
        .into_response())
}

const WS_E2E_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

async fn close_ws_with_code(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
    let _ = tokio::time::timeout(Duration::from_millis(250), async {
        while let Some(Ok(frame)) = socket.recv().await {
            if matches!(frame, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

async fn send_ws_message(
    socket: &mut WebSocket,
    e2e: &mut Option<WsE2eSession>,
    message: Message,
) -> Result<(), ()> {
    let outgoing = match (e2e.as_mut(), message) {
        (Some(crypto), Message::Text(text)) => {
            let encrypted = crypto.encrypt_server_text(text.as_str()).map_err(|_| ())?;
            Message::Text(encrypted.into())
        }
        (_, other) => other,
    };
    socket.send(outgoing).await.map_err(|_| ())
}

async fn ws_e2e_handshake_and_loop(mut socket: WebSocket, state: AppState) {
    let hello_text = match tokio::time::timeout(WS_E2E_HANDSHAKE_TIMEOUT, async {
        loop {
            match socket.recv().await {
                Some(Ok(Message::Text(text))) => return Ok(text),
                Some(Ok(Message::Ping(payload))) => {
                    if socket.send(Message::Pong(payload)).await.is_err() {
                        return Err(None);
                    }
                }
                Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Binary(_))) => return Err(Some("e2e_handshake_failed")),
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(None),
            }
        }
    })
    .await
    {
        Ok(Ok(text)) => text,
        Ok(Err(Some(reason))) => {
            close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, reason).await;
            return;
        }
        Ok(Err(None)) => return,
        Err(_) => {
            close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, "e2e_handshake_timeout").await;
            return;
        }
    };

    let (ticket, client_pub, shared_static) =
        match e2e::open_ws_hello(&state.identity, hello_text.as_str()) {
            Ok(tuple) => tuple,
            Err(_) => {
                close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, "e2e_handshake_failed").await;
                return;
            }
        };

    let session = match state.tickets.consume_ws_ticket(&ticket) {
        Some(session) => session,
        None => {
            close_ws_with_code(&mut socket, WS_CLOSE_TICKET_EXPIRED, "ticket_expired").await;
            return;
        }
    };
    // Check authoritative DB state on one-shot E2E WS upgrade (via ReadPool) so even
    // out-of-band/direct SQLite revocations or expirations are rejected immediately.
    let session_check = state
        .auth_cache
        .check_session_active_fresh(&state.orchestrator, &session.session_id);
    if let Err(err) = session_check {
        let reason = match err {
            AuthError::SessionRevoked => "session_revoked",
            AuthError::SessionExpired => "session_expired",
            _ => "session_revoked",
        };
        close_ws_with_code(&mut socket, WS_CLOSE_INVALID_TICKET, reason).await;
        return;
    }

    let (ready_json, ws_crypto) =
        match e2e::finish_ws_handshake(&state.identity, &client_pub, &shared_static) {
            Ok(pair) => pair,
            Err(_) => {
                close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, "e2e_handshake_failed").await;
                return;
            }
        };

    if socket.send(Message::Text(ready_json.into())).await.is_err() {
        return;
    }

    ws_loop(socket, state, session, Some(ws_crypto)).await;
}

const MAX_EXPIRY_TIMER: Duration = Duration::from_secs(24 * 60 * 60);

fn session_status(state: &AppState, session_id: &SessionId) -> Result<(), AuthError> {
    state
        .auth_cache
        .check_session_active(&state.orchestrator, session_id)
}

fn next_expiry_duration(expires_at: &str) -> Option<Duration> {
    remaining_until_expiry(expires_at).map(|d| d.min(MAX_EXPIRY_TIMER))
}

fn inactive_code_and_message(err: &AuthError) -> (&'static str, String) {
    match err {
        AuthError::SessionRevoked | AuthError::SessionExpired | AuthError::InvalidToken => {
            (err.code(), err.to_string())
        }
        _ => (
            "session_revoked",
            "Session has been revoked or expired.".to_owned(),
        ),
    }
}

fn encode_frame(frame: &WsServerFrame) -> Option<Message> {
    serde_json::to_string(frame)
        .ok()
        .map(|text| Message::Text(text.into()))
}

/// Core subscriptions each own their replay cursor. Only share the final
/// plaintext after each socket has applied its own ordering and flush barriers.
/// Text frames clone axum's reference-counted UTF-8 bytes, never the ciphertext.
#[derive(Default)]
struct BroadcastFrames {
    shell: BroadcastSlot,
    thread: BroadcastSlot,
    delta: BroadcastSlot,
}

type BroadcastSlot = std::sync::Mutex<Option<(Box<WsServerFrame>, Message)>>;

impl BroadcastFrames {
    fn encode(&self, frame: Box<WsServerFrame>) -> Option<Message> {
        use cgear_contracts::{ShellStreamMessage, ThreadStreamMessage};
        let slot = match &*frame {
            WsServerFrame::ShellEvent { message: ShellStreamMessage::Snapshot { .. } }
            | WsServerFrame::ThreadEvent { message: ThreadStreamMessage::Snapshot { .. }, .. } =>
                return encode_frame(&frame),
            WsServerFrame::ShellEvent { .. } => &self.shell,
            WsServerFrame::ThreadEvent { message: ThreadStreamMessage::TextDelta { .. }, .. } => &self.delta,
            WsServerFrame::ThreadEvent { .. } => &self.thread,
            _ => return encode_frame(&frame),
        };
        let mut cached = slot.lock().unwrap();
        if let Some((previous, encoded)) = cached.as_ref()
            && previous == &frame
        {
            return Some(encoded.clone());
        }
        let encoded = encode_frame(&frame)?;
        if matches!(&encoded, Message::Text(text) if text.len() <= crate::ws_coalesce::WS_COALESCE_MAX_BYTES) {
            *cached = Some((frame, encoded.clone()));
        }
        Some(encoded)
    }
}

#[test]
fn identical_deltas_share_plaintext_but_equal_sequence_is_not_identity() {
    use cgear_contracts::ThreadStreamMessage;
    let cache = BroadcastFrames::default();
    let frame = |text: &str| Box::new(WsServerFrame::ThreadEvent {
        thread_id: ThreadId::new("thread"),
        message: ThreadStreamMessage::TextDelta {
            seq: 10, thread_id: ThreadId::new("thread"), run_id: None,
            item_id: TurnItemId::new("item"), delta: text.to_owned(), is_reasoning: false,
        },
    });
    let first = cache.encode(frame("a")).unwrap().into_text().unwrap();
    let second = cache.encode(frame("a")).unwrap().into_text().unwrap();
    assert_eq!(first.as_str().as_ptr(), second.as_str().as_ptr());
    assert_ne!(first, cache.encode(frame("b")).unwrap().into_text().unwrap());
}

async fn flush_ws_items(
    socket: &mut WebSocket,
    state: &AppState,
    session_id: &SessionId,
    checked_epoch: &mut u64,
    e2e: &mut Option<WsE2eSession>,
    items: &mut Vec<WsOutItem>,
) -> bool {
    if items.is_empty() {
        return true;
    }
    let current_epoch = auth_epoch();
    if current_epoch != *checked_epoch {
        if let Err(err) = session_status(state, session_id) {
            items.clear();
            close_inactive(socket, e2e, None, &err).await;
            return false;
        }
        *checked_epoch = current_epoch;
    }
    for item in items.drain(..) {
        let message = match item {
            WsOutItem::Raw(msg) => msg,
            WsOutItem::Frame(frame) => match if state.session_revocations.receiver_count() > 1 {
                state.broadcast_frames.encode(frame)
            } else {
                encode_frame(&frame)
            } {
                Some(msg) => msg,
                None => continue,
            },
        };
        if send_ws_message(socket, e2e, message).await.is_err() {
            return false;
        }
    }
    true
}

fn inactive_error_frame(request_id: Option<String>, err: &AuthError) -> WsServerFrame {
    let (code, message) = inactive_code_and_message(err);
    WsServerFrame::Error {
        request_id,
        error: RpcError {
            code: code.to_owned(),
            message,
            retryable: false,
            details: None,
        },
    }
}

async fn close_inactive(
    socket: &mut WebSocket,
    e2e: &mut Option<WsE2eSession>,
    request_id: Option<String>,
    err: &AuthError,
) {
    let (reason, _) = inactive_code_and_message(err);
    let frame = inactive_error_frame(request_id, err);
    if let Some(message) = encode_frame(&frame) {
        let _ = send_ws_message(socket, e2e, message).await;
    }
    close_ws_with_code(socket, 4001, reason).await;
}

async fn ws_loop(
    mut socket: WebSocket,
    state: AppState,
    session: AuthenticatedSession,
    mut e2e: Option<WsE2eSession>,
) {
    // Subscribe before re-checking status so a revocation between HTTP upgrade
    // and loop entry cannot be missed.
    let mut revoke_rx = state.session_revocations.subscribe();
    let mut revoke_open = true;
    let mut checked_epoch = auth_epoch();
    if let Err(err) = session_status(&state, &session.session_id) {
        close_inactive(&mut socket, &mut e2e, None, &err).await;
        return;
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WsOutItem>();
    let mut coalescer = WsFrameCoalescer::default();
    let mut flush_batch: Vec<WsOutItem> = Vec::new();
    let coalesce_sleep = tokio::time::sleep(MAX_EXPIRY_TIMER);
    tokio::pin!(coalesce_sleep);
    let mut shell_task: Option<JoinHandle<()>> = None;
    let mut thread_tasks: HashMap<ThreadId, JoinHandle<()>> = HashMap::new();
    let mut progress = state.git_progress.subscribe();
    #[derive(Clone, Copy, Eq, PartialEq, Hash)]
    enum VcsChannel { Status, Branch, PullRequest }
    let mut vcs_tasks = HashMap::<(VcsChannel, ThreadId), (String, JoinHandle<()>)>::new();
    let mut command_output_tasks: HashMap<(ThreadId, TurnItemId), JoinHandle<()>> = HashMap::new();
    let mut terminal_tasks: HashMap<TerminalId, JoinHandle<()>> = HashMap::new();
    let mut peer_thread_tasks: HashMap<(PeerLinkId, ThreadId), JoinHandle<()>> = HashMap::new();
    let mut revoke_check = tokio::time::interval(Duration::from_millis(500));
    revoke_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    const WS_REVOKE_FRESH_CHECK_INTERVAL: Duration = Duration::from_secs(2);
    let mut fresh_revoke_check = tokio::time::interval_at(
        tokio::time::Instant::now() + WS_REVOKE_FRESH_CHECK_INTERVAL,
        WS_REVOKE_FRESH_CHECK_INTERVAL,
    );
    fresh_revoke_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let initial_expiry = next_expiry_duration(session.expires_at.as_str());
    let mut has_expiry_timer = initial_expiry.is_some();
    let expiry_timer = tokio::time::sleep(initial_expiry.unwrap_or(MAX_EXPIRY_TIMER));
    tokio::pin!(expiry_timer);

    'connection: loop {
        tokio::select! {
            biased;
            res = revoke_rx.recv(), if revoke_open => {
                match res {
                    Ok(revoked_id) if revoked_id == session.session_id => {
                        close_inactive(&mut socket, &mut e2e, None, &AuthError::SessionRevoked).await;
                        break 'connection;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if let Err(err) = session_status(&state, &session.session_id) {
                            close_inactive(&mut socket, &mut e2e, None, &err).await;
                            break 'connection;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        revoke_open = false;
                    }
                    Ok(_) => {}
                }
            }
            _ = &mut expiry_timer, if has_expiry_timer => {
                match session_status(&state, &session.session_id) {
                    Ok(()) => match next_expiry_duration(session.expires_at.as_str()) {
                        Some(d) => expiry_timer.as_mut().reset(tokio::time::Instant::now() + d),
                        None => has_expiry_timer = false,
                    },
                    Err(err) => {
                        close_inactive(&mut socket, &mut e2e, None, &err).await;
                        break 'connection;
                    }
                }
            }
            _ = revoke_check.tick() => {
                let current_epoch = auth_epoch();
                if current_epoch != checked_epoch {
                    if let Err(err) = session_status(&state, &session.session_id) {
                        close_inactive(&mut socket, &mut e2e, None, &err).await;
                        break 'connection;
                    }
                    checked_epoch = current_epoch;
                }
            }
            _ = fresh_revoke_check.tick() => {
                // Detect out-of-band revocations (e.g. separate `cgear revoke` CLI process)
                // via ReadPool without contending on the writer mutex or hot frame flushes.
                let auth_cache = Arc::clone(&state.auth_cache);
                let orch = state.orchestrator.clone();
                let sid = session.session_id.clone();
                match tokio::task::spawn_blocking(move || {
                    auth_cache.check_session_active_fresh(&orch, &sid)
                })
                .await
                {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => {
                        close_inactive(&mut socket, &mut e2e, None, &err).await;
                        break 'connection;
                    }
                    Err(err) => {
                        let auth_err = AuthError::Internal(err.to_string());
                        close_inactive(&mut socket, &mut e2e, None, &auth_err).await;
                        break 'connection;
                    }
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    None => break 'connection,
                    Some(Err(_)) => break 'connection,
                    Some(Ok(Message::Close(_))) => break 'connection,
                    Some(Ok(Message::Ping(payload))) => {
                        let current_epoch = auth_epoch();
                        if current_epoch != checked_epoch {
                            if let Err(err) = session_status(&state, &session.session_id) {
                                close_inactive(&mut socket, &mut e2e, None, &err).await;
                                break 'connection;
                            }
                            checked_epoch = current_epoch;
                        }
                        let _ = out_tx.send(WsOutItem::Raw(Message::Pong(payload)));
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Binary(_))) => {
                        if e2e.is_some() {
                            close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, "e2e_plaintext_frame").await;
                            break 'connection;
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        let plaintext = if let Some(crypto) = e2e.as_mut() {
                            match crypto.decrypt_client_text(text.as_str()) {
                                Ok(pt) => pt,
                                Err(_) => {
                                    close_ws_with_code(&mut socket, WS_CLOSE_E2E_ERROR, "e2e_decrypt_failed").await;
                                    break 'connection;
                                }
                            }
                        } else {
                            text.as_str().to_owned()
                        };
                        let parsed: Result<WsClientFrame, _> = serde_json::from_str(&plaintext);
                        let frame = match parsed {
                            Ok(frame) => Some(frame),
                            Err(err) => {
                                if let Err(auth_err) = session_status(&state, &session.session_id) {
                                    close_inactive(&mut socket, &mut e2e, None, &auth_err).await;
                                    break 'connection;
                                }
                                queue_error(
                                    &out_tx,
                                    None,
                                    "invalid_frame",
                                    format!("Invalid client frame: {err}"),
                                    false,
                                );
                                None
                            }
                        };
                        if let Some(frame) = frame {
                            let req_id = match &frame {
                                WsClientFrame::DispatchCommand { request_id, .. } => Some(request_id.clone()),
                                _ => None,
                            };
                            if let Err(err) = session_status(&state, &session.session_id) {
                                close_inactive(&mut socket, &mut e2e, req_id, &err).await;
                                break 'connection;
                            }
                            let channel = match &frame {
                                WsClientFrame::SubscribePullRequest { .. } | WsClientFrame::UnsubscribePullRequest { .. } => VcsChannel::PullRequest,
                                WsClientFrame::SubscribeVcsBranch { .. } | WsClientFrame::UnsubscribeVcsBranch { .. } => VcsChannel::Branch,
                                _ => VcsChannel::Status,
                            };
                            let observing = matches!(&frame, WsClientFrame::TerminalObserve { .. });
                            match frame {
                                WsClientFrame::Ping { ts } => {
                                    queue_frame(&out_tx, WsServerFrame::Pong { ts });
                                }
                                WsClientFrame::SubscribeShell { after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let after = after_seq.and_then(|v| i64::try_from(v).ok());
                                        let orch = state.orchestrator.clone();
                                        let subscription = tokio::task::spawn_blocking(move || orch.subscribe_shell(after))
                                            .await.map_err(anyhow::Error::from).and_then(|result| result);
                                        match subscription {
                                            Ok(mut sub) => {
                                                if let Some(handle) = shell_task.take() {
                                                    handle.abort();
                                                }
                                                let tx = out_tx.clone();
                                                shell_task = Some(tokio::spawn(async move {
                                                    while let Some(message) = sub.recv().await {
                                                        if !queue_frame(&tx, WsServerFrame::ShellEvent { message }) {
                                                            break;
                                                        }
                                                    }
                                                }));
                                            }
                                            Err(err) => queue_error(&out_tx, None, "subscribe_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeShell => {
                                    if let Some(handle) = shell_task.take() {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::SubscribeThread { thread_id, after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let after = after_seq.and_then(|v| i64::try_from(v).ok());
                                        let orch = state.orchestrator.clone();
                                        let tid = thread_id.clone();
                                        let subscription = tokio::task::spawn_blocking(move || orch.subscribe_thread(&tid, after))
                                            .await.map_err(anyhow::Error::from).and_then(|result| result);
                                        match subscription {
                                            Ok(Some(mut sub)) => {
                                                if let Some(handle) = thread_tasks.remove(&thread_id) {
                                                    handle.abort();
                                                }
                                                let tx = out_tx.clone();
                                                let tid = thread_id.clone();
                                                let can_preview = session.has_scope(AuthScope::PreviewOperate);
                                                let mut preview_rx = can_preview.then(|| state.preview_browser.subscribe());
                                                let initial_preview = can_preview
                                                    .then(|| state.preview_browser.thread_preview_state(&tid))
                                                    .filter(|s| s.active);
                                                let handle = tokio::spawn(async move {
                                                    if let Some(preview_state) = initial_preview {
                                                        let _ = queue_frame(
                                                            &tx,
                                                            WsServerFrame::ThreadEvent {
                                                                thread_id: tid.clone(),
                                                                message: cgear_contracts::ThreadStreamMessage::PreviewStateUpdated {
                                                                    seq: 0,
                                                                    state: preview_state,
                                                                },
                                                            },
                                                        );
                                                    }
                                                    loop {
                                                        tokio::select! {
                                                            maybe_msg = sub.recv() => {
                                                                match maybe_msg {
                                                                    Some(message) => {
                                                                        if !queue_frame(&tx, WsServerFrame::ThreadEvent { thread_id: tid.clone(), message }) {
                                                                            break;
                                                                        }
                                                                    }
                                                                    None => break,
                                                                }
                                                            }
                                                            maybe_preview = async {
                                                                match preview_rx.as_mut() {
                                                                    Some(rx) => rx.recv().await,
                                                                    None => std::future::pending().await,
                                                                }
                                                            } => {
                                                                match maybe_preview {
                                                                    Ok((ev_tid, preview_state)) if ev_tid == tid => {
                                                                        if !queue_frame(
                                                                            &tx,
                                                                            WsServerFrame::ThreadEvent {
                                                                                thread_id: tid.clone(),
                                                                                message: cgear_contracts::ThreadStreamMessage::PreviewStateUpdated {
                                                                                    seq: 0,
                                                                                    state: preview_state,
                                                                                },
                                                                            },
                                                                        ) {
                                                                            break;
                                                                        }
                                                                    }
                                                                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                                                                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                                                        preview_rx = None;
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                });
                                                thread_tasks.insert(thread_id, handle);
                                            }
                                            Ok(None) => queue_error(
                                                &out_tx,
                                                None,
                                                "thread_not_found",
                                                format!("Thread {thread_id} not found."),
                                                false,
                                            ),
                                            Err(err) => queue_error(&out_tx, None, "subscribe_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeThread { thread_id } => {
                                    if let Some(handle) = thread_tasks.remove(&thread_id) {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::SubscribeVcsStatus { thread_id, subscription_id }
                                | WsClientFrame::SubscribeVcsBranch { thread_id, subscription_id }
                                | WsClientFrame::SubscribePullRequest { thread_id, subscription_id } => {
                                    let key = (channel, thread_id.clone());
                                    vcs_tasks.retain(|_, (_, handle)| !handle.is_finished());
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else if subscription_id.is_empty() || subscription_id.len() > 128 {
                                        queue_error(&out_tx, None, "invalid_subscription", "Invalid subscription ID.", false);
                                    } else if !vcs_tasks.contains_key(&key) && vcs_tasks.len() >= 32 {
                                        queue_error(&out_tx, None, "subscription_limit", "Too many VCS subscriptions.", false);
                                    } else {
                                        if let Some((_, old)) = vcs_tasks.remove(&key) {
                                            old.abort();
                                        }
                                        match workspace_api::resolve_thread_workspace_root(&state, &thread_id).await {
                                            Ok(root) => {
                                                let handle = if channel == VcsChannel::Branch {
                                                    state.vcs_streams.start_branch(&state, root, thread_id, subscription_id.clone(), out_tx.clone())
                                                } else if channel == VcsChannel::PullRequest {
                                                    state.pr_watcher.stream(&state, root, thread_id, subscription_id.clone(), out_tx.clone())
                                                } else {
                                                    state.vcs_streams.start(&state, root, thread_id, subscription_id.clone(), out_tx.clone(),
                                                        session.has_scope(AuthScope::OrchestrationOperate).then(|| session.session_id.clone()))
                                                };
                                                vcs_tasks.insert(key, (subscription_id, handle));
                                            }
                                            Err(err) => queue_error(&out_tx, None, err.code, err.message, err.retryable),
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeVcsStatus { thread_id, subscription_id }
                                | WsClientFrame::UnsubscribeVcsBranch { thread_id, subscription_id }
                                | WsClientFrame::UnsubscribePullRequest { thread_id, subscription_id } => {
                                    let key = (channel, thread_id.clone());
                                    if vcs_tasks.get(&key).is_some_and(|(id, _)| *id == subscription_id)
                                        && let Some((_, handle)) = vcs_tasks.remove(&key) {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::SubscribeCommandOutput { thread_id, item_id, after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        command_output_tasks.retain(|_, handle| !handle.is_finished());
                                        let key = (thread_id.clone(), item_id.clone());
                                        match command_output::start_command_output_subscription(
                                            &state,
                                            thread_id,
                                            item_id,
                                            after_seq,
                                            out_tx.clone(),
                                        ) {
                                            Ok(handle) => {
                                                if let Some(old) = command_output_tasks.remove(&key) {
                                                    old.abort();
                                                }
                                                if !handle.is_finished() {
                                                    command_output_tasks.insert(key, handle);
                                                }
                                            }
                                            Err(err) => {
                                                queue_error(&out_tx, None, err.code, err.message, err.retryable);
                                            }
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeCommandOutput { thread_id, item_id } => {
                                    command_output_tasks.retain(|_, handle| !handle.is_finished());
                                    if let Some(handle) = command_output_tasks.remove(&(thread_id, item_id)) {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::DispatchCommand { request_id, command } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, Some(request_id), err.code(), err.to_string(), false);
                                    } else {
                                        match state
                                            .orchestrator
                                            .dispatch_with_session(
                                                command,
                                                session.max_runtime_mode,
                                                Some(session.session_id.to_string()),
                                            )
                                            .await
                                        {
                                            Ok(receipt) => {
                                                queue_frame(&out_tx, WsServerFrame::CommandResult { request_id, receipt });
                                            }
                                            Err(err) if err.is::<cgear_core::orchestrator::CommandIdConflict>() => {
                                                queue_error(&out_tx, Some(request_id), "command_id_conflict", err.to_string(), false)
                                            }
                                            Err(err) => queue_error(&out_tx, Some(request_id), "dispatch_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::TerminalAttach { thread_id, terminal_id, session_generation, after_sequence, max_history_bytes }
                                | WsClientFrame::TerminalObserve { thread_id, terminal_id, session_generation, after_sequence, max_history_bytes } => {
                                    let required = if observing {
                                        AuthScope::TerminalRead
                                    } else {
                                        AuthScope::OrchestrationOperate
                                    };
                                    if let Err(err) = require_scope(&session, required) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let belongs = state
                                            .pty_manager
                                            .list_sessions(&thread_id)
                                            .iter()
                                            .any(|info| info.id == terminal_id);
                                        if !belongs {
                                            queue_error(
                                                &out_tx,
                                                None,
                                                "terminal_not_found",
                                                format!("Terminal {terminal_id} not found for thread {thread_id}."),
                                                false,
                                            );
                                        } else {
                                            if let Some(old) = terminal_tasks.remove(&terminal_id) {
                                                old.abort();
                                                let _ = old.await;
                                            }
                                            let cursor = session_generation.zip(after_sequence);
                                            let handle = tokio::spawn(forward_terminal(
                                                state.pty_manager.clone(), terminal_id.clone(), out_tx.clone(),
                                                cursor, max_history_bytes.unwrap_or(u32::MAX) as usize,
                                            ));
                                            terminal_tasks.insert(terminal_id, handle);
                                        }
                                    }
                                }
                                WsClientFrame::TerminalInput { terminal_id, session_generation, data } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else if let Err(err) = state.pty_manager.write_input(&terminal_id, &session_generation, &data) {
                                        queue_error(&out_tx, None, "terminal_error", err.to_string(), false);
                                    }
                                }
                                WsClientFrame::TerminalResize { terminal_id, session_generation, cols, rows } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else if let Err(err) = state.pty_manager.resize(&terminal_id, &session_generation, cols, rows) {
                                        queue_error(&out_tx, None, "terminal_error", err.to_string(), false);
                                    }
                                }
                                WsClientFrame::TerminalDetach { terminal_id } => {
                                    // Abort forwarder only — keep the underlying PTY running.
                                    if let Some(handle) = terminal_tasks.remove(&terminal_id) {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::SubscribePeerThread { link_id, remote_thread_id, after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let link_result = {
                                            let db = state.db();
                                            get_active_peer_link_with_token(&db, &link_id)
                                        };
                                        match link_result {
                                            Ok((link, peer_token)) => {
                                                let key = (link_id.clone(), remote_thread_id.clone());
                                                if let Some(handle) = peer_thread_tasks.remove(&key) {
                                                    handle.abort();
                                                }
                                                let handle = spawn_peer_thread_relay(
                                                    link.peer_base_url,
                                                    peer_token,
                                                    link_id,
                                                    remote_thread_id,
                                                    after_seq,
                                                    out_tx.clone(),
                                                );
                                                peer_thread_tasks.insert(key, handle);
                                            }
                                            Err(err) => {
                                                queue_error(&out_tx, None, err.code, err.message, err.retryable);
                                            }
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribePeerThread { link_id, remote_thread_id } => {
                                    if let Some(handle) = peer_thread_tasks.remove(&(link_id, remote_thread_id)) {
                                        handle.abort();
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Progress is advisory. Lost phases must never replay a Git mutation.
            Ok((owner, frame)) = progress.recv() => {
                if owner == session.session_id {
                    queue_frame(&out_tx, frame);
                }
            }
            _ = &mut coalesce_sleep, if coalescer.next_deadline().is_some() => {
                let now = tokio::time::Instant::now();
                coalescer.flush_due(now, &mut flush_batch);
                if !flush_ws_items(&mut socket, &state, &session.session_id, &mut checked_epoch, &mut e2e, &mut flush_batch).await {
                    break 'connection;
                }
                if let Some(deadline) = coalescer.next_deadline() {
                    coalesce_sleep.as_mut().reset(deadline);
                }
            }
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(first) => {
                        let now = tokio::time::Instant::now();
                        coalescer.push(first, now, &mut flush_batch);
                        // Drain already-queued bursts (bounded so incoming frames & revocation stay responsive).
                        for _ in 0..512 {
                            match out_rx.try_recv() {
                                Ok(next) => coalescer.push(next, now, &mut flush_batch),
                                Err(_) => break,
                            }
                        }
                        if !flush_ws_items(&mut socket, &state, &session.session_id, &mut checked_epoch, &mut e2e, &mut flush_batch).await {
                            break 'connection;
                        }
                        if let Some(deadline) = coalescer.next_deadline() {
                            coalesce_sleep.as_mut().reset(deadline);
                        }
                    }
                    None => break 'connection,
                }
            }
        }
    }

    if let Some(handle) = shell_task.take() {
        handle.abort();
    }
    for (_, handle) in thread_tasks.drain() {
        handle.abort();
    }
    for (_, handle) in vcs_tasks.into_values() {
        handle.abort();
    }
    for (_, handle) in command_output_tasks.drain() {
        handle.abort();
    }
    for (_, handle) in terminal_tasks.drain() {
        handle.abort();
    }
    for (_, handle) in peer_thread_tasks.drain() {
        handle.abort();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAttachmentRequest {
    #[serde(default)]
    attachment_id: Option<String>,
    name: String,
    #[serde(default)]
    mime_type: String,
    data_base64: String,
}

#[derive(Debug, Deserialize)]
struct AttachmentQuery {
    token: Option<String>,
}

async fn post_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<UploadAttachmentRequest>, JsonRejection>,
) -> ApiResult<ChatAttachment> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let store = state.attachment_store.clone();
    let attachment = tokio::task::spawn_blocking(move || match req.attachment_id.as_deref() {
        Some(id) if !id.trim().is_empty() => {
            store.save_base64_with_id(id.trim(), &req.name, &req.mime_type, &req.data_base64)
        }
        _ => store.save_base64(&req.name, &req.mime_type, &req.data_base64),
    })
    .await
    .map_err(|err| ApiError::internal(format!("attachment worker panicked: {err}")))?
    .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(attachment))
}

async fn get_attachment(
    method: axum::http::Method,
    State(state): State<AppState>,
    Query(query): Query<AttachmentQuery>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    authenticate_bearer_or_query_token(
        &state,
        &headers,
        query.token.as_deref(),
        AuthScope::OrchestrationRead,
    )?;

    if !is_valid_attachment_id(&id) {
        return Err(ApiError::bad_request(format!("Invalid attachment id `{id}`.")));
    }
    let store = state.attachment_store.clone();
    let id_clone = id.clone();
    let head = method == axum::http::Method::HEAD;
    let has_range = headers.contains_key(header::RANGE);

    // Fetch metadata first so HEAD and unsatisfiable Range requests never read the file body.
    let meta = tokio::task::spawn_blocking({
        let store = store.clone();
        let id = id_clone.clone();
        move || store.metadata(&id)
    })
    .await
    .map_err(|err| ApiError::internal(format!("attachment worker panicked: {err}")))?
    .map_err(|err| ApiError::internal(err.to_string()))?;
    let Some((total, mime)) = meta else {
        return Err(ApiError::not_found(format!("Attachment `{id}` not found.")));
    };

    let range = if has_range {
        parse_byte_range(&headers, total)
    } else {
        ByteRangeDecision::Full
    };
    if matches!(range, ByteRangeDecision::Unsatisfiable) {
        return Ok(range_not_satisfiable_response(total));
    }

    let body = if head {
        Vec::new()
    } else {
        let found = tokio::task::spawn_blocking(move || store.read(&id_clone))
            .await
            .map_err(|err| ApiError::internal(format!("attachment worker panicked: {err}")))?
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let Some((bytes, _)) = found else {
            return Err(ApiError::not_found(format!("Attachment `{id}` not found.")));
        };
        match range {
            ByteRangeDecision::Full => bytes,
            ByteRangeDecision::Partial { start, end } => {
                let s = start as usize;
                let e = (end as usize).saturating_add(1).min(bytes.len());
                if s >= bytes.len() || s >= e {
                    return Ok(range_not_satisfiable_response(bytes.len() as u64));
                }
                bytes[s..e].to_vec()
            }
            ByteRangeDecision::Unsatisfiable => return Ok(range_not_satisfiable_response(total)),
        }
    };

    let cache_control = if head {
        "no-store"
    } else {
        "private, max-age=31536000, immutable"
    }
    .to_owned();
    let csp = if mime.starts_with("text/html") || mime == "image/svg+xml" {
        Some("sandbox")
    } else {
        None
    };
    Ok(build_byte_range_response(body, total, mime, cache_control, range, csp))
}

async fn get_thread_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<cgear_contracts::ThreadPreviewState> {
    authenticate_with_scope(&state, &headers, AuthScope::PreviewOperate)?;
    let tid = ThreadId::new(thread_id);
    Ok(Json(state.preview_browser.thread_preview_state(&tid)))
}

async fn post_thread_preview_close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<cgear_contracts::ThreadPreviewState> {
    authenticate_with_scope(&state, &headers, AuthScope::PreviewOperate)?;
    let tid = ThreadId::new(thread_id);
    Ok(Json(state.preview_browser.close_thread(&tid).await))
}

async fn post_mcp(State(state): State<AppState>, headers: HeaderMap, body: String) -> Response {
    mcp::handle_mcp(&state, &headers, &body).await
}

async fn get_environment_endpoints(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<cgear_contracts::AdvertisedEndpointsResponse> {
    let session = authenticate_request(&state, &headers)?;
    if !session.scopes.contains(&AuthScope::AccessRead)
        && !session.scopes.contains(&AuthScope::OrchestrationRead)
    {
        return Err(ApiError::from_auth(AuthError::Forbidden));
    }
    let response = crate::exposure::discover_advertised_endpoints(
        &state.listen_addr,
        &state.tailscale_cache,
    )
    .await;
    Ok(Json(response))
}

#[derive(Debug, Deserialize)]
struct ServerUpdateQuery {
    #[serde(default)]
    channel: Option<cgear_contracts::UpdateChannel>,
}

async fn get_server_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<ServerUpdateQuery>,
) -> ApiResult<cgear_contracts::ServerUpdateStatus> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let channel = query
        .channel
        .unwrap_or_else(|| crate::updater::load_update_channel(state.state_dir.as_deref()));
    let config = state
        .self_update_policy
        .resolve_config(
            channel,
            &state.version,
            state.state_dir.as_deref(),
            state.web_dir.as_deref(),
        )
        .map_err(|err| ApiError::internal(format!("{err:#}")))?;
    let can_self_restart = state.self_update_policy.can_self_restart();
    let result = crate::updater::check_for_update(config, None)
        .await
        .map_err(|err| {
            ApiError::new(
                StatusCode::BAD_GATEWAY,
                "update_check_failed",
                format!("{err:#}"),
                true,
            )
        })?;
    Ok(Json(cgear_contracts::ServerUpdateStatus {
        channel: result.channel,
        current_version: result.current_version,
        current_commit_sha: result.current_commit_sha,
        latest_version: result.latest_version,
        latest_commit_sha: result.latest_commit_sha,
        update_available: result.update_available,
        release_url: result.release_url,
        published_at: result.published_at,
        can_self_restart,
        target: result.target,
    }))
}

fn build_server_update_channel_response(
    state: &AppState,
    channel: cgear_contracts::UpdateChannel,
) -> cgear_contracts::ServerUpdateChannelResponse {
    let current_commit_sha = state
        .self_update_policy
        .current_commit_sha
        .clone()
        .or_else(crate::updater::current_commit_sha);
    cgear_contracts::ServerUpdateChannelResponse {
        channel,
        current_version: state.version.clone(),
        current_commit_sha,
        can_self_restart: state.self_update_policy.can_self_restart(),
    }
}

async fn get_server_update_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<cgear_contracts::ServerUpdateChannelResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let channel = crate::updater::load_update_channel(state.state_dir.as_deref());
    Ok(Json(build_server_update_channel_response(&state, channel)))
}

async fn put_server_update_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> ApiResult<cgear_contracts::ServerUpdateChannelResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    if session.max_runtime_mode != RuntimeMode::FullAccess
        || state.orchestrator.config().host_max_runtime_mode != RuntimeMode::FullAccess
    {
        return Err(ApiError::from_auth(AuthError::Forbidden));
    }
    let req: cgear_contracts::ServerUpdateChannelRequest = serde_json::from_slice(&body)
        .map_err(|err| ApiError::bad_request(format!("Invalid update channel request body: {err}")))?;
    let Some(data_dir) = state.state_dir.as_deref() else {
        return Err(ApiError::internal(
            "Server data directory is not configured; cannot persist update channel.",
        ));
    };
    crate::updater::save_update_channel(data_dir, req.channel)
        .map_err(|err| ApiError::internal(format!("{err:#}")))?;
    Ok(Json(build_server_update_channel_response(&state, req.channel)))
}

async fn post_server_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> ApiResult<cgear_contracts::ServerUpdateResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    if session.max_runtime_mode != RuntimeMode::FullAccess
        || state.orchestrator.config().host_max_runtime_mode != RuntimeMode::FullAccess
    {
        return Err(ApiError::from_auth(AuthError::Forbidden));
    }

    let req: cgear_contracts::ServerUpdateRequest =
        if body.is_empty() || body.iter().all(|b| b.is_ascii_whitespace()) {
            cgear_contracts::ServerUpdateRequest::default()
        } else {
            serde_json::from_slice(&body).map_err(|err| {
                ApiError::bad_request(format!("Invalid update request body: {err}"))
            })?
        };
    if let Some(ref version) = req.version {
        crate::updater::validate_version_tag(version)
            .map_err(|err| ApiError::bad_request(format!("{err:#}")))?;
    }

    let Some(guard) = state.update_lock.try_acquire_owned() else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "update_in_progress",
            "A server update is already in progress.",
            true,
        ));
    };

    let channel = req
        .channel
        .unwrap_or_else(|| crate::updater::load_update_channel(state.state_dir.as_deref()));
    let config = state
        .self_update_policy
        .resolve_config(
            channel,
            &state.version,
            state.state_dir.as_deref(),
            state.web_dir.as_deref(),
        )
        .map_err(|err| ApiError::internal(format!("{err:#}")))?;

    let can_self_restart = state.self_update_policy.can_self_restart();
    let spawn_restart = state.self_update_policy.spawn_restart;
    let want_restart = req.restart.unwrap_or(true);
    let requested_version = req.version;

    let (result, restarting) = tokio::task::spawn_blocking(move || {
        // Hold the lock inside the blocking task so client disconnects cannot
        // release it while the install is running; when restarting, move it into
        // the delayed-restart thread so the 1.5s grace window stays locked too.
        let result = crate::updater::perform_update_blocking(
            &config,
            requested_version.as_deref(),
        )?;
        let mut restarting = result.updated && can_self_restart && want_restart;
        if restarting
            && spawn_restart
            && let Err(err) = crate::updater::schedule_delayed_restart(guard)
        {
            tracing::warn!(error = %err, "update installed but failed to schedule delayed restart");
            restarting = false;
        }
        Ok::<_, anyhow::Error>((result, restarting))
    })
    .await
    .map_err(|err| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "update_failed",
            format!("update install task panicked: {err}"),
            false,
        )
    })?
    .map_err(|err| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "update_failed",
            format!("{err:#}"),
            false,
        )
    })?;

    Ok(Json(cgear_contracts::ServerUpdateResponse {
        channel: result.channel,
        previous_version: result.previous_version,
        previous_commit_sha: result.previous_commit_sha,
        target_version: result.target_version,
        target_commit_sha: result.target_commit_sha,
        updated: result.updated,
        restarting,
    }))
}

fn build_inner_router(state: AppState) -> Router {
    Router::new()
        .route("/api/environment", get(get_environment).patch(patch_environment))
        .route("/api/environment/endpoints", get(get_environment_endpoints))
        .route(
            "/api/server/update",
            get(get_server_update).post(post_server_update),
        )
        .route(
            "/api/server/update/channel",
            get(get_server_update_channel)
                .put(put_server_update_channel)
                .patch(put_server_update_channel),
        )
        .route("/api/pairing/exchange", post(post_pairing_exchange))
        .route(
            "/api/rpc/dispatch",
            post(post_rpc_dispatch)
                .layer(axum::extract::DefaultBodyLimit::max(25 * 1024 * 1024)),
        )
        .route(
            "/api/attachments",
            post(post_attachment)
                .layer(axum::extract::DefaultBodyLimit::max(36 * 1024 * 1024)),
        )
        .route("/api/attachments/{id}", get(get_attachment))
        .route("/api/projects", get(get_projects))
        .route("/api/topics", get(get_topics))
        .route("/api/candidate-groups/{id}/promote", post(post_promote_candidate))
        .route("/api/topics/{topic_id}", get(get_topic_detail))
        .route(
            "/api/topics/{topic_id}/usage",
            get(settings_api::get_topic_usage_summary),
        )
        .route(
            "/api/topics/{topic_id}/starter-suggestions",
            post(post_topic_starter_suggestions),
        )
        .route("/api/topics/{topic_id}/export", post(export_topic_markdown))
        .route(
            "/api/topics/{topic_id}/memory/{entry_id}/history",
            get(get_topic_memory_history),
        )
        .route(
            "/api/topics/{topic_id}/asks",
            get(crate::topic_ask_api::get_topic_asks),
        )
        .route(
            "/api/topics/{topic_id}/asks/{ask_id}/respond",
            post(crate::topic_ask_api::post_respond_topic_ask),
        )
        .route(
            "/api/topics/{topic_id}/ask-grants",
            get(crate::topic_ask_api::get_topic_ask_grants)
                .post(crate::topic_ask_api::post_create_topic_ask_grant),
        )
        .route(
            "/api/topics/{topic_id}/ask-grants/{grant_id}/revoke",
            post(crate::topic_ask_api::post_revoke_topic_ask_grant),
        )
        .route(
            "/api/topics/{topic_id}/handoffs",
            get(crate::topic_handoff_api::get_topic_handoffs),
        )
        .route(
            "/api/topics/{topic_id}/handoffs/{handoff_id}/respond",
            post(crate::topic_handoff_api::post_respond_topic_handoff),
        )
        .route(
            "/api/topics/{topic_id}/handoff-grants",
            get(crate::topic_handoff_api::get_topic_handoff_grants)
                .post(crate::topic_handoff_api::post_create_topic_handoff_grant),
        )
        .route(
            "/api/topics/{topic_id}/handoff-grants/{grant_id}/revoke",
            post(crate::topic_handoff_api::post_revoke_topic_handoff_grant),
        )
        .route(
            "/api/projects/scratch",
            post(workspace_api::post_scratch_project),
        )
        .route(
            "/api/projects/clone",
            post(workspace_api::post_clone_project),
        )
        .route("/api/fs/browse", get(workspace_api::get_fs_browse))
        .route(
            "/api/workspace/backends",
            get(workspace_api::get_workspace_backends),
        )
        .route(
            "/api/workspace/layerfs/compact",
            post(workspace_api::post_workspace_layerfs_compact),
        )
        .route(
            "/api/workspace/layerfs/unmount-idle",
            post(workspace_api::post_workspace_layerfs_unmount_idle),
        )
        .route("/api/threads/search", get(workspace_api::get_thread_search))
        .route("/api/threads/{thread_id}", get(get_thread_detail))
        .route("/api/threads/{thread_id}/compact", post(post_compact_thread))
        .route(
            "/api/threads/{thread_id}/usage-limit-recovery/cancel",
            post(crate::usage_limit_recovery::post_cancel_usage_limit_recovery),
        )
        .route(
            "/api/threads/{thread_id}/usage-limit-recovery/retry-now",
            post(crate::usage_limit_recovery::post_retry_usage_limit_recovery_now),
        )
        .route("/api/threads/{thread_id}/fork", post(post_thread_fork))
        .route(
            "/api/threads/{thread_id}/create-project",
            post(workspace_api::post_create_project_from_thread),
        )
        .route(
            "/api/threads/{thread_id}/workspace/remount",
            post(workspace_api::post_thread_workspace_remount),
        )
        .route(
            "/api/threads/{thread_id}/workspace/unmount",
            post(workspace_api::post_thread_workspace_unmount),
        )
        .route(
            "/api/threads/{thread_id}/workspace/export-git-branch",
            post(workspace_api::post_thread_workspace_export_git_branch),
        )
        .route(
            "/api/threads/{thread_id}/workspace/provenance",
            get(workspace_api::get_thread_workspace_provenance),
        )
        .route("/api/threads/{thread_id}/items", get(get_thread_items))
        .route(
            "/api/threads/{thread_id}/items/{item_id}",
            get(get_thread_item),
        )
        .route(
            "/api/secrets",
            get(crate::saved_secrets::get_saved_secrets)
                .post(crate::saved_secrets::post_save_secret),
        )
        .route(
            "/api/secrets/ephemeral-file",
            post(crate::secret_requests::post_ephemeral_secret_file),
        )
        .route(
            "/api/secrets/{id}",
            delete(crate::saved_secrets::delete_saved_secret),
        )
        .route(
            "/api/threads/{thread_id}/secret-requests/{request_id}/respond",
            post(crate::secret_requests::post_secret_request_respond),
        )
        .route(
            "/api/threads/{thread_id}/preview",
            get(get_thread_preview),
        )
        .route(
            "/api/threads/{thread_id}/preview/close",
            post(post_thread_preview_close),
        )
        .route("/api/providers", get(get_providers))
        .route("/api/providers/{id}/models", get(get_provider_models))
        .route("/api/ws-ticket", post(post_ws_ticket))
        // Phase 2 workspace routes
        .route(
            "/api/threads/{thread_id}/task-folder/inspection",
            get(workspace_api::get_task_folder_inspection),
        )
        .route(
            "/api/threads/{thread_id}/vcs/status",
            get(workspace_api::get_vcs_status),
        )
        .route(
            "/api/threads/{thread_id}/vcs/diff",
            get(workspace_api::get_vcs_diff).post(workspace_api::post_vcs_diff_group),
        )
        .route(
            "/api/threads/{thread_id}/vcs/diff/contents",
            post(workspace_api::post_review_file_contents),
        )
        .route(
            "/api/threads/{thread_id}/vcs/stage",
            post(workspace_api::post_vcs_stage),
        )
        .route(
            "/api/threads/{thread_id}/vcs/unstage",
            post(workspace_api::post_vcs_unstage),
        )
        .route(
            "/api/threads/{thread_id}/vcs/commit",
            post(workspace_api::post_vcs_commit),
        )
        .route(
            "/api/threads/{thread_id}/vcs/discard",
            post(workspace_api::post_vcs_discard),
        )
        .route(
            "/api/projects/{project_id}/folders/scan",
            get(workspace_api::get_project_folders),
        )
        .route(
            "/api/projects/{project_id}/layerfs/init",
            post(workspace_api::post_project_layerfs_init),
        )
        .route(
            "/api/projects/{project_id}/layerfs/status",
            get(workspace_api::get_project_layerfs_status),
        )
        .route(
            "/api/projects/{project_id}/layerfs/refresh-base",
            post(workspace_api::post_project_layerfs_refresh_base),
        )
        .route(
            "/api/projects/{project_id}/pull-request",
            get(workspace_api::get_project_pull_request),
        )
        .route(
            "/api/projects/{project_id}/pull-request/discussions",
            get(workspace_api::get_project_pr_discussions),
        )
        .route(
            "/api/projects/{project_id}/pull-request/activity",
            get(workspace_api::get_project_pr_activity),
        )
        .route(
            "/api/projects/{project_id}/pull-request/diff",
            get(workspace_api::get_project_pr_diff),
        )
        .route(
            "/api/projects/{project_id}/files/read",
            get(workspace_api::get_project_file_read),
        )
        .route(
            "/api/pull-requests",
            get(crate::inbox_api::get_global_pull_requests),
        )
        .route(
            "/api/issues",
            get(crate::inbox_api::get_global_issues),
        )
        .route(
            "/api/projects/{project_id}/issues",
            get(workspace_api::get_project_issues),
        )
        .route(
            "/api/projects/{project_id}/issues/{number}",
            get(workspace_api::get_project_issue_detail),
        )
        .route(
            "/api/threads/{thread_id}/issues",
            get(workspace_api::get_thread_issues)
                .post(workspace_api::post_thread_issue)
                .delete(workspace_api::delete_thread_issue),
        )
        .route(
            "/api/threads/{thread_id}/issues/{number}",
            get(workspace_api::get_thread_issue_detail),
        )
        .route(
            "/api/threads/{thread_id}/issues/{number}/comments",
            post(workspace_api::post_thread_issue_comment),
        )
        .route(
            "/api/projects/{project_id}/vcs/branches",
            get(workspace_api::get_project_branches),
        )
        .route(
            "/api/projects/{project_id}/git/remote",
            get(workspace_api::get_project_git_remote),
        )
        .route(
            "/api/projects/{project_id}/scripts",
            get(workspace_api::get_project_scripts_by_project)
                .post(workspace_api::save_project_scripts_by_project),
        )
        .route(
            "/api/threads/{thread_id}/vcs/branches",
            get(workspace_api::get_vcs_branches),
        )
        .route(
            "/api/threads/{thread_id}/vcs/checkout",
            post(workspace_api::post_vcs_checkout),
        )
        .route(
            "/api/threads/{thread_id}/vcs/init",
            post(workspace_api::post_vcs_init),
        )
        .route(
            "/api/threads/{thread_id}/vcs/pull",
            post(workspace_api::post_vcs_pull),
        )
        .route(
            "/api/threads/{thread_id}/vcs/push",
            post(workspace_api::post_vcs_push),
        )
        .route(
            "/api/threads/{thread_id}/vcs/stacked-action",
            post(workspace_api::post_vcs_stacked_action),
        )
        .route(
            "/api/threads/{thread_id}/vcs/commits",
            get(workspace_api::get_vcs_commits),
        )
        .route(
            "/api/threads/{thread_id}/pull-requests",
            get(workspace_api::get_thread_pull_requests)
                .post(crate::inbox_api::post_thread_pull_request_link),
        )
        .route(
            "/api/threads/{thread_id}/pull-request",
            get(workspace_api::get_thread_pull_request)
                .post(workspace_api::post_thread_pull_request),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/watch",
            post(workspace_api::post_thread_pr_watch)
                .delete(workspace_api::delete_thread_pr_watch),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/respond",
            post(workspace_api::post_thread_pr_respond),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/review",
            post(workspace_api::post_thread_pr_review),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/merge",
            post(workspace_api::post_thread_pr_merge),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/fast-forward",
            post(workspace_api::post_review_fast_forward),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/discussions",
            get(workspace_api::get_thread_pr_discussions),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/activity",
            get(workspace_api::get_thread_pr_activity),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/diff",
            get(workspace_api::get_thread_pr_diff),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/ci-logs",
            get(workspace_api::get_thread_pr_ci_logs),
        )
        .route(
            "/api/threads/{thread_id}/pull-request/ci-rerun",
            post(workspace_api::post_thread_pr_ci_rerun),
        )
        .route(
            "/api/threads/{thread_id}/checkpoints",
            get(workspace_api::get_checkpoints),
        )
        .route(
            "/api/threads/{thread_id}/checkpoints/diff",
            get(workspace_api::get_checkpoint_turn_diff),
        )
        .route(
            "/api/threads/{thread_id}/checkpoints/{run_id}/rollback",
            post(workspace_api::post_checkpoint_rollback),
        )
        .route(
            "/api/threads/{thread_id}/files",
            get(workspace_api::get_files),
        )
        .route(
            "/api/threads/{thread_id}/files/read",
            get(workspace_api::get_file_read),
        )
        .route(
            "/api/threads/{thread_id}/files/raw",
            get(workspace_api::get_file_raw),
        )
        .route(
            "/api/threads/{thread_id}/files/write",
            post(workspace_api::post_file_write),
        )
        .route(
            "/api/threads/{thread_id}/files/entries",
            get(workspace_api::get_file_entries),
        )
        .route(
            "/api/threads/{thread_id}/files/search",
            get(workspace_api::get_file_search),
        )
        .route(
            "/api/threads/{thread_id}/files/ignored",
            get(workspace_api::get_ignored_files),
        )
        .route(
            "/api/threads/{thread_id}/scripts",
            get(workspace_api::get_project_scripts).post(workspace_api::save_project_scripts),
        )
        .route(
            "/api/threads/{thread_id}/scripts/run",
            post(workspace_api::run_project_script),
        )
        .route(
            "/api/threads/{thread_id}/scripts/setup",
            get(workspace_api::get_worktree_setup),
        )
        .route(
            "/api/threads/{thread_id}/scripts/retry-setup",
            post(workspace_api::retry_worktree_setup),
        )
        .route(
            "/api/threads/{thread_id}/terminals",
            post(workspace_api::post_terminal_create).get(workspace_api::get_terminals),
        )
        .route(
            "/api/threads/{thread_id}/terminals/{terminal_id}",
            delete(workspace_api::delete_terminal),
        )
        .route(
            "/api/threads/{thread_id}/terminals/{terminal_id}/clear",
            post(workspace_api::post_terminal_clear),
        )
        .route(
            "/api/threads/{thread_id}/terminals/{terminal_id}/restart",
            post(workspace_api::post_terminal_restart),
        )
        // Phase 3 peer links & handoff routes
        .route("/api/peer-links", get(peer::get_peer_links))
        .route("/api/peer-links/pair", post(peer::post_peer_link_pair))
        .route(
            "/api/peer-links/{link_id}/probe",
            post(peer::post_peer_link_probe),
        )
        .route("/api/peer-links/{link_id}", delete(peer::delete_peer_link))
        .route(
            "/api/peer-links/{link_id}/client-pairing",
            post(peer::post_peer_link_client_pairing),
        )
        .route("/api/peer/client-pairing", post(peer::post_peer_client_pairing))
        .route(
            "/api/threads/{thread_id}/handoff/preview",
            post(handoff::post_handoff_preview),
        )
        .route(
            "/api/threads/{thread_id}/handoff/start",
            post(handoff::post_handoff_start),
        )
        .route(
            "/api/threads/{thread_id}/handoff/adopt",
            post(handoff::post_handoff_adopt),
        )
        .route(
            "/api/threads/{thread_id}/handoff/cancel",
            post(handoff::post_handoff_cancel),
        )
        .route(
            "/api/peer/handoff/receive",
            post(handoff::post_peer_handoff_receive)
                .layer(axum::extract::DefaultBodyLimit::max(80 * 1024 * 1024)),
        )
        .route("/ws", get(ws_upgrade))
        // Phase 5 settings, access, MCP servers & scheduled tasks routes
        .route(
            "/api/settings",
            get(settings_api::get_settings).put(settings_api::put_settings),
        )
        .route(
            "/api/mcp-servers",
            get(settings_api::get_mcp_servers).post(settings_api::post_mcp_server),
        )
        .route(
            "/api/mcp-servers/{id}",
            put(settings_api::put_mcp_server).delete(settings_api::delete_mcp_server),
        )
        .route(
            "/api/mcp-servers/{id}/probe",
            post(settings_api::post_probe_mcp_server),
        )
        .route(
            "/api/worker-presets",
            get(settings_api::get_worker_presets).post(settings_api::post_worker_preset),
        )
        .route(
            "/api/worker-presets/{id}",
            put(settings_api::put_worker_preset).delete(settings_api::delete_worker_preset),
        )
        .route(
            "/api/scheduled-tasks",
            get(settings_api::get_scheduled_tasks).post(settings_api::post_scheduled_task),
        )
        .route(
            "/api/scheduled-tasks/{id}",
            put(settings_api::put_scheduled_task)
                .patch(settings_api::put_scheduled_task)
                .delete(settings_api::delete_scheduled_task),
        )
        .route(
            "/api/scheduled-tasks/{id}/run",
            post(settings_api::post_run_scheduled_task),
        )
        .route("/api/sessions", get(settings_api::get_sessions))
        .route(
            "/api/sessions/revoked",
            delete(settings_api::delete_revoked_sessions),
        )
        .route(
            "/api/sessions/{session_id}",
            delete(settings_api::delete_session),
        )
        .route("/api/invites", post(settings_api::post_invite))
        .route(
            "/api/providers/{id}/refresh",
            post(settings_api::post_provider_refresh),
        )
        .route("/api/usage/summary", get(settings_api::get_usage_summary))
        .route(
            "/api/host/resources",
            get(crate::resource_telemetry::get_host_resources),
        )
        .route(
            "/api/storage/summary",
            get(crate::storage_cleanup::get_storage_summary),
        )
        .route(
            "/api/storage/cleanup",
            post(crate::storage_cleanup::post_storage_cleanup),
        )
        .route(
            "/api/agent-sessions/scan",
            get(crate::agent_sessions::get_scan_agent_sessions),
        )
        .route(
            "/api/agent-sessions/import",
            post(crate::agent_sessions::post_import_agent_sessions),
        )
        .route("/api/ws", get(ws_upgrade))
        .route("/mcp", post(post_mcp))
        .fallback(get(serve_web_asset))
        .with_state(state)
}

pub fn build_router(state: AppState) -> Router {
    let inner_router = build_inner_router(state.clone());
    // Apply CompressionLayer only to non-E2E routes so:
    // 1. `/api/e2e` skips outer brotli/gzip on incompressible ciphertext.
    // 2. Only the authenticated inner request can negotiate its own compression.
    let compressed_inner = inner_router
        .clone()
        .layer(tower_http::compression::CompressionLayer::new());
    Router::new()
        .route("/healthz", get(get_healthz))
        .route("/api/e2e", post(post_e2e))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_E2E_BODY_BYTES))
        .layer(axum::Extension(inner_router.merge(crate::secrets::api::routes(state.clone()))))
        .with_state(state.clone())
        .merge(compressed_inner)
        .layer(axum::middleware::from_fn_with_state(state, crate::cors::apply))
}

fn content_type_for_path(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "wasm" => "application/wasm",
        "json" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "bin" => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum PrecompressedEncoding {
    Br,
    Gzip,
}

impl PrecompressedEncoding {
    fn extension(self) -> &'static str {
        match self {
            Self::Br => "br",
            Self::Gzip => "gz",
        }
    }

    fn header_value(self) -> &'static str {
        match self {
            Self::Br => "br",
            Self::Gzip => "gzip",
        }
    }
}

pub(crate) fn parse_accept_encoding_q(headers: &HeaderMap, target: &str) -> f32 {
    let mut exact: Option<f32> = None;
    let mut wildcard: Option<f32> = None;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for item in text.split(',') {
            let mut parts = item.split(';');
            let Some(name_raw) = parts.next() else {
                continue;
            };
            let name = name_raw.trim();
            if name.is_empty() {
                continue;
            }
            let mut q = 1.0_f32;
            let mut valid_q = true;
            for param in parts {
                let Some((k, v)) = param.split_once('=') else {
                    continue;
                };
                if k.trim().eq_ignore_ascii_case("q") {
                    match v.trim().parse::<f32>() {
                        Ok(parsed) if parsed.is_finite() && (0.0..=1.0).contains(&parsed) => {
                            q = parsed;
                        }
                        _ => {
                            valid_q = false;
                        }
                    }
                    break;
                }
            }
            if !valid_q {
                continue;
            }
            if name.eq_ignore_ascii_case(target) {
                exact = Some(exact.map_or(q, |prev| prev.max(q)));
            } else if name == "*" {
                wildcard = Some(wildcard.map_or(q, |prev| prev.max(q)));
            }
        }
    }
    exact.or(wildcard).unwrap_or(0.0)
}

/// Ordered candidate precompressed encodings preferred for this request,
/// respecting explicit `q=0` exclusions and preferring `br` over `gzip` on ties.
fn preferred_precompressed_encodings(headers: &HeaderMap) -> [Option<PrecompressedEncoding>; 2] {
    let br_q = parse_accept_encoding_q(headers, "br");
    let gz_q = parse_accept_encoding_q(headers, "gzip");
    if br_q > 0.0 && gz_q > 0.0 {
        if gz_q > br_q {
            [
                Some(PrecompressedEncoding::Gzip),
                Some(PrecompressedEncoding::Br),
            ]
        } else {
            [
                Some(PrecompressedEncoding::Br),
                Some(PrecompressedEncoding::Gzip),
            ]
        }
    } else if br_q > 0.0 {
        [Some(PrecompressedEncoding::Br), None]
    } else if gz_q > 0.0 {
        [Some(PrecompressedEncoding::Gzip), None]
    } else {
        [None, None]
    }
}

const STATUS_SPINNER_PLACEHOLDER: &str =
    r#"<div id="status" role="status" aria-live="polite"><div class="spinner" aria-label="Loading"></div></div>"#;
const STATUS_SPLASH_MARKUP: &str = r#"<div id="status" role="status" aria-live="polite"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M2 12h3M19 12h3M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12"/></svg><span aria-label="Loading c-gear">c-gear</span><div class="spinner" aria-hidden="true"></div></div>"#;

/// Replaces NSH's delayed opacity-0 spinner with an immediate, CSP-safe monochrome
/// loading mark so Chromium paints meaningful content on the first frame while
/// preserving `#status` light/dark styling and mount-time hiding.
fn inject_index_splash(raw: Vec<u8>) -> Vec<u8> {
    match String::from_utf8(raw) {
        Ok(html) if html.contains(STATUS_SPINNER_PLACEHOLDER) => html
            .replacen(STATUS_SPINNER_PLACEHOLDER, STATUS_SPLASH_MARKUP, 1)
            .into_bytes(),
        Ok(html) => html.into_bytes(),
        Err(err) => err.into_bytes(),
    }
}

async fn serve_web_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    let Some(ref web_dir) = state.web_dir else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let req_path = uri.path();
    if req_path.starts_with("/api/") || req_path == "/ws" || req_path == "/mcp" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let rel = req_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.split('/').any(|seg| seg == ".." || seg.is_empty()) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let enc_prefs = preferred_precompressed_encodings(&headers);
    let cache_key = (rel.to_owned(), enc_prefs);
    let cached_hit = {
        let maybe_cached = state
            .web_asset_cache
            .read()
            .ok()
            .and_then(|cache| cache.get(&cache_key).cloned());
        if let Some(cached) = maybe_cached {
            let valid = match tokio::fs::metadata(&cached.source_path).await {
                Ok(meta) if meta.is_file() => {
                    let mtime_ok = meta.modified().ok() == Some(cached.modified);
                    let len_ok = meta.len() == cached.len;
                    #[cfg(unix)]
                    let ino_ok = {
                        use std::os::unix::fs::MetadataExt;
                        meta.ino() == cached.ino
                    };
                    #[cfg(not(unix))]
                    let ino_ok = true;
                    mtime_ok && len_ok && ino_ok
                }
                _ => false,
            };
            if valid {
                Some(cached)
            } else {
                if let Ok(mut cache) = state.web_asset_cache.write() {
                    cache.remove(&cache_key);
                }
                None
            }
        } else {
            None
        }
    };
    let asset = if let Some(cached) = cached_hit {
        cached
    } else {
        let candidate = web_dir.join(rel);
        let resolved = match tokio::fs::canonicalize(&candidate).await {
            Ok(path) if path.starts_with(web_dir) && tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_file()) => path,
            _ => {
                // SPA fallback for client routes without a file extension
                if !rel.contains('.') {
                    let index = web_dir.join("index.html");
                    match tokio::fs::canonicalize(&index).await {
                        Ok(path) if path.starts_with(web_dir) && tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_file()) => path,
                        _ => return StatusCode::NOT_FOUND.into_response(),
                    }
                } else {
                    return StatusCode::NOT_FOUND.into_response();
                }
            }
        };
        let is_html = resolved.extension().and_then(|e| e.to_str()) == Some("html");
        let is_already_compressed = matches!(
            resolved.extension().and_then(|e| e.to_str()),
            Some("br" | "gz")
        );
        let mut served_path = resolved.clone();
        let mut content_encoding: Option<PrecompressedEncoding> = None;
        if !is_html && !is_already_compressed {
            for enc in enc_prefs.into_iter().flatten() {
                let mut sidecar_os = resolved.as_os_str().to_os_string();
                sidecar_os.push(".");
                sidecar_os.push(enc.extension());
                let sidecar = PathBuf::from(sidecar_os);
                if let Ok(real) = tokio::fs::canonicalize(&sidecar).await
                    && real.starts_with(web_dir)
                    && tokio::fs::metadata(&real).await.is_ok_and(|m| m.is_file())
                {
                    served_path = real;
                    content_encoding = Some(enc);
                    break;
                }
            }
        }
        let meta = match tokio::fs::metadata(&served_path).await {
            Ok(meta) if meta.is_file() => meta,
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        let Ok(raw) = tokio::fs::read(&served_path).await else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let bytes = if is_html {
            axum::body::Bytes::from(inject_index_splash(raw))
        } else {
            axum::body::Bytes::from(raw)
        };
        let asset = CachedWebAsset {
            bytes,
            mime: content_type_for_path(&resolved),
            is_html,
            content_encoding,
            source_path: served_path,
            modified: meta.modified().unwrap_or(std::time::UNIX_EPOCH),
            len: meta.len(),
            #[cfg(unix)]
            ino: {
                use std::os::unix::fs::MetadataExt;
                meta.ino()
            },
        };
        // Cache the direct index only. SPA routes must resolve again if a real
        // file appears, and symlinks must follow repackaging of their targets.
        if (!is_html || (rel == "index.html" && candidate == resolved))
            && let Ok(mut cache) = state.web_asset_cache.write()
            && cache.len() < 256
        {
            cache.insert(cache_key, asset.clone());
        }
        asset
    };
    let cache_control = if asset.is_html {
        "no-cache, no-store, must-revalidate"
    } else {
        "public, max-age=31536000, immutable"
    };
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static(asset.mime),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static(cache_control),
    );
    resp_headers.insert(
        header::VARY,
        axum::http::HeaderValue::from_static("Accept-Encoding"),
    );
    if let Some(enc) = asset.content_encoding {
        resp_headers.insert(
            header::CONTENT_ENCODING,
            axum::http::HeaderValue::from_static(enc.header_value()),
        );
    }
    (resp_headers, asset.bytes).into_response()
}

/// A lost broadcast is a gap, not a reason to silently advance the cursor.
/// Reattach under the PTY lock and replace only when the gap no longer fits.
async fn forward_terminal(
    manager: Arc<PtyManager>,
    terminal_id: TerminalId,
    tx: WsOutTx,
    mut cursor: Option<(String, u64)>,
    limit: usize,
) {
    let send = |generation: &str, data, sequence, replace, continuation, alternate_screen, private_modes| queue_frame(&tx, WsServerFrame::TerminalOutput {
        terminal_id: terminal_id.clone(),
        session_generation: generation.to_owned(),
        data, sequence, replace, continuation, alternate_screen, private_modes,
    });
    let exit = |exit_code| queue_frame(&tx, WsServerFrame::TerminalExit {
        terminal_id: terminal_id.clone(), exit_code,
    });
    loop {
        let after = cursor.as_ref().map(|(generation, sequence)| (generation.as_str(), *sequence));
        let (snapshot, mut rx) = match manager.attach(&terminal_id, after, limit) {
            Ok(pair) => pair,
            Err(err) => {
                queue_error(&tx, None, "terminal_error", err.to_string(), false);
                return;
            }
        };
        let mut sequence = snapshot.sequence;
        if (snapshot.replace || !snapshot.data.is_empty())
            && !send(&snapshot.generation, snapshot.data, snapshot.sequence, snapshot.replace, snapshot.continuation, snapshot.alternate_screen, snapshot.private_modes) {
            return;
        }
        let mut running = snapshot.running;
        if !running && !exit(snapshot.exit_code) { return; }
        loop {
            match rx.recv().await {
                Ok(PtyEvent::Output { data, sequence: next }) => {
                    if !send(&snapshot.generation, data, next, false, None, None, None) { return; }
                    sequence = next;
                }
                Ok(PtyEvent::Exit(code)) => {
                    running = false;
                    if !exit(code) { return; }
                }
                Ok(PtyEvent::Detached) => {
                    if running { exit(None); }
                    return;
                }
                Ok(PtyEvent::Replaced) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
            }
        }
        cursor = Some((snapshot.generation, sequence));
    }
}
