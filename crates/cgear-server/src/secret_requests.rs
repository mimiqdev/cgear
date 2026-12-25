//! Secure ephemeral secret request runtime.
//!
//! Pending requests live strictly in memory with a `oneshot` waiter.
//! - `delivery = "file"` writes plaintext to an owner-only (`0600`) file inside a
//!   private (`0700`) directory, schedules zero-overwrite + removal after `ttl_seconds`,
//!   and returns only `{ filePath, expiresAt }` to the waiting MCP caller.
//! - `delivery = "inline"` passes plaintext only across the in-memory `oneshot` channel.
//!
//! Secret values are NEVER logged, NEVER persisted to SQLite, and NEVER echoed in HTTP responses.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, CommandId, CommandReceiptStatus, IsoDateTime, OrchestrationCommand, RunId,
    SecretDeliveryMode, SecretRequestRespondRequest, SecretRequestRespondResponse,
    SecretRequestStatus, ThreadId, TurnItem, TurnItemId,
};
use cgear_core::{Orchestrator, ProjectionStore};
use tokio::sync::oneshot;

use crate::auth::random_hex;
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

pub const DEFAULT_SECRET_TTL_SECONDS: u64 = 300;
pub const MIN_SECRET_TTL_SECONDS: u64 = 1;
pub const MAX_SECRET_TTL_SECONDS: u64 = 3600;
pub const MAX_SECRET_LABEL_CHARS: usize = 120;
pub const MAX_SECRET_REASON_CHARS: usize = 500;
pub const MAX_SECRET_PLACEHOLDER_CHARS: usize = 160;
pub const MAX_SECRET_KIND_CHARS: usize = 40;
pub const MAX_SECRET_URL_CHARS: usize = 2048;

/// Metadata stored with a pending secret request so HTTP validation and status
/// recording stay consistent without touching any secret value.
#[derive(Debug, Clone)]
pub struct PendingSecretMetadata {
    pub request_id: String,
    pub turn_item_id: TurnItemId,
    pub thread_id: ThreadId,
    pub run_id: Option<RunId>,
    pub label: String,
    pub reason: String,
    pub kind: Option<String>,
    pub delivery: SecretDeliveryMode,
    pub placeholder: Option<String>,
    pub url: Option<String>,
    pub ttl_seconds: u64,
}

impl PendingSecretMetadata {
    pub fn record_command(
        &self,
        command_id: CommandId,
        status: SecretRequestStatus,
        resolved_at: Option<IsoDateTime>,
    ) -> OrchestrationCommand {
        OrchestrationCommand::SecretRequestRecord {
            command_id,
            thread_id: self.thread_id.clone(),
            run_id: self.run_id.clone(),
            turn_item_id: self.turn_item_id.clone(),
            request_id: self.request_id.clone(),
            label: self.label.clone(),
            reason: self.reason.clone(),
            kind: self.kind.clone(),
            delivery: self.delivery,
            placeholder: self.placeholder.clone(),
            url: self.url.clone(),
            ttl_seconds: self.ttl_seconds,
            status,
            resolved_at,
        }
    }
}

/// Resolution sent strictly over the ephemeral in-memory `oneshot`.
pub enum SecretResolution {
    SavedFile {
        file_path: PathBuf,
        expires_at: IsoDateTime,
    },
    SavedInline {
        value: String,
    },
    Declined,
}

impl std::fmt::Debug for SecretResolution {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SavedFile {
                file_path,
                expires_at,
            } => f
                .debug_struct("SavedFile")
                .field("file_path", file_path)
                .field("expires_at", expires_at)
                .finish(),
            Self::SavedInline { .. } => f
                .debug_struct("SavedInline")
                .field("value", &"[REDACTED]")
                .finish(),
            Self::Declined => f.write_str("Declined"),
        }
    }
}

struct PendingSecretEntry {
    meta: PendingSecretMetadata,
    sender: oneshot::Sender<SecretResolution>,
}

struct SecretRequestInner {
    pending: Mutex<HashMap<String, PendingSecretEntry>>,
    files_dir: Mutex<PathBuf>,
    active_files: Mutex<HashSet<PathBuf>>,
    owns_temp_dir: Mutex<bool>,
}

impl Drop for SecretRequestInner {
    fn drop(&mut self) {
        let paths: Vec<PathBuf> = {
            let mut active = self
                .active_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            active.drain().collect()
        };
        for path in paths {
            zero_and_remove_file(&path);
        }
        let owns_temp_dir = *self
            .owns_temp_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if owns_temp_dir {
            let dir = self
                .files_dir
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let _ = fs::remove_dir(&dir);
        }
    }
}

/// Manages in-memory pending secret prompts and owner-only (`0600`) ephemeral secret files.
#[derive(Clone)]
pub struct SecretRequestManager {
    inner: Arc<SecretRequestInner>,
}

impl SecretRequestManager {
    pub fn new(state_dir: Option<&Path>) -> Self {
        let (files_dir, owns_temp_dir) = match state_dir {
            Some(dir) => (dir.join("secret-files"), false),
            None => (
                std::env::temp_dir().join(format!("cgear-secrets-{}", std::process::id())),
                true,
            ),
        };
        Self {
            inner: Arc::new(SecretRequestInner {
                pending: Mutex::new(HashMap::new()),
                files_dir: Mutex::new(files_dir),
                active_files: Mutex::new(HashSet::new()),
                owns_temp_dir: Mutex::new(owns_temp_dir),
            }),
        }
    }

    pub fn set_files_dir(&self, files_dir: PathBuf) {
        *self
            .inner
            .files_dir
            .lock()
            .expect("secret files_dir mutex poisoned") = files_dir;
        *self
            .inner
            .owns_temp_dir
            .lock()
            .expect("secret owns_temp_dir mutex poisoned") = false;
    }

    pub fn files_dir(&self) -> PathBuf {
        self.inner
            .files_dir
            .lock()
            .expect("secret files_dir mutex poisoned")
            .clone()
    }

    /// Snapshot of ephemeral secret file paths currently active.
    pub fn active_file_paths(&self) -> HashSet<PathBuf> {
        self.inner
            .active_files
            .lock()
            .expect("secret active_files mutex poisoned")
            .clone()
    }

    /// Registers a pending secret request and returns a drop guard plus the oneshot receiver.
    pub fn register(
        &self,
        meta: PendingSecretMetadata,
        orchestrator: Orchestrator,
    ) -> (PendingSecretGuard, oneshot::Receiver<SecretResolution>) {
        let request_id = meta.request_id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self
                .inner
                .pending
                .lock()
                .expect("secret pending mutex poisoned");
            pending.insert(request_id, PendingSecretEntry { meta: meta.clone(), sender: tx });
        }
        let guard = PendingSecretGuard {
            manager: self.clone(),
            meta,
            orchestrator,
            armed: true,
        };
        (guard, rx)
    }

    /// Removes a pending entry if still waiting and returns its metadata (dropping the sender).
    pub fn take_pending(&self, request_id: &str) -> Option<PendingSecretMetadata> {
        let mut pending = self
            .inner
            .pending
            .lock()
            .expect("secret pending mutex poisoned");
        pending.remove(request_id).map(|entry| entry.meta)
    }

    fn take_entry_for_thread(
        &self,
        thread_id: &ThreadId,
        request_id: &str,
    ) -> Option<PendingSecretEntry> {
        let mut pending = self
            .inner
            .pending
            .lock()
            .expect("secret pending mutex poisoned");
        match pending.get(request_id) {
            Some(entry) if &entry.meta.thread_id == thread_id => pending.remove(request_id),
            _ => None,
        }
    }

    /// Checks whether a pending entry exists for the given thread without consuming it.
    fn peek_meta_for_thread(
        &self,
        thread_id: &ThreadId,
        request_id: &str,
    ) -> Option<PendingSecretMetadata> {
        let pending = self
            .inner
            .pending
            .lock()
            .expect("secret pending mutex poisoned");
        pending
            .get(request_id)
            .filter(|entry| &entry.meta.thread_id == thread_id)
            .map(|entry| entry.meta.clone())
    }

    /// Writes `secret` to a freshly created `0600` file inside the `0700` secret directory
    /// and schedules zero-overwrite + deletion after `ttl_seconds`.
    pub fn write_ephemeral_file(
        &self,
        secret: &str,
        ttl_seconds: u64,
    ) -> std::io::Result<(PathBuf, IsoDateTime)> {
        let dir = self.files_dir();
        ensure_private_dir(&dir)?;

        let file_name = format!("secret-{}.bin", random_hex(16));
        let path = dir.join(file_name);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&path)?;
        file.write_all(secret.as_bytes())?;
        file.sync_all()?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }

        {
            let mut active = self
                .inner
                .active_files
                .lock()
                .expect("secret active_files mutex poisoned");
            active.insert(path.clone());
        }

        let expires_at = IsoDateTime::new(
            (chrono::Utc::now() + chrono::Duration::seconds(ttl_seconds as i64))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        );

        let inner = self.inner.clone();
        let cleanup_path = path.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(ttl_seconds)).await;
            zero_and_remove_file(&cleanup_path);
            let mut active = inner
                .active_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            active.remove(&cleanup_path);
        });

        Ok((path, expires_at))
    }

    pub fn remove_ephemeral_file(&self, path: &Path) {
        zero_and_remove_file(path);
        let mut active = self
            .inner
            .active_files
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        active.remove(path);
    }
}

/// Removes the pending entry and best-effort marks the card `cancelled` if the MCP future is
/// dropped before a terminal status is recorded.
pub struct PendingSecretGuard {
    manager: SecretRequestManager,
    meta: PendingSecretMetadata,
    orchestrator: Orchestrator,
    armed: bool,
}

impl PendingSecretGuard {
    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingSecretGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(meta) = self.manager.take_pending(&self.meta.request_id) {
            let orchestrator = self.orchestrator.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = orchestrator
                        .dispatch(meta.record_command(
                            CommandId::new(format!("secret-request:{}:cancelled", meta.request_id)),
                            SecretRequestStatus::Cancelled,
                            Some(IsoDateTime::now()),
                        ))
                        .await;
                });
            }
        }
    }
}

fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "secret files directory must be a real directory, not a symlink",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Overwrites an existing regular file with zeros and deletes it.
pub fn zero_and_remove_file(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return;
    }
    if let Ok(mut file) = OpenOptions::new().write(true).open(path) {
        let mut remaining = meta.len();
        let zeros = [0u8; 8192];
        while remaining > 0 {
            let chunk = remaining.min(zeros.len() as u64) as usize;
            if file.write_all(&zeros[..chunk]).is_err() {
                break;
            }
            remaining -= chunk as u64;
        }
        let _ = file.flush();
    }
    let _ = fs::remove_file(path);
}

/// Validates an optional `url` for `request_secret`, permitting only `http://` or `https://`.
pub fn validate_secret_request_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`url` must not be empty.".to_owned());
    }
    if trimmed.chars().count() > MAX_SECRET_URL_CHARS {
        return Err(format!("`url` must be at most {MAX_SECRET_URL_CHARS} characters."));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("`url` must not contain whitespace or control characters.".to_owned());
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return Err("`url` must use an http:// or https:// scheme.".to_owned());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("`url` must use an http:// or https:// scheme.".to_owned());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority
        .rsplit('@')
        .next()
        .unwrap_or("")
        .trim();
    if host.is_empty() {
        return Err("`url` must include a non-empty host.".to_owned());
    }
    Ok(trimmed.to_owned())
}

/// Rejects archived threads or terminal runs before accepting a secret answer.
fn check_owner_live(state: &AppState, meta: &PendingSecretMetadata) -> Result<(), ApiError> {
    let db = state.db();
    let conn = db.connection();
    let Some(thread) = ProjectionStore::get_thread_shell(conn, &meta.thread_id)
        .map_err(|e| ApiError::internal(e.to_string()))?
    else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "thread_unavailable",
            "Thread no longer exists.",
            false,
        ));
    };
    if thread.archived_at.is_some() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "thread_archived",
            "Cannot answer a secret request on an archived thread.",
            false,
        ));
    }
    if let Some(ref run_id) = meta.run_id {
        match ProjectionStore::get_run(conn, run_id)
            .map_err(|e| ApiError::internal(e.to_string()))?
        {
            Some(run) if !run.status.is_terminal() => {}
            _ => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "run_terminal",
                    "The run waiting for this secret is no longer active.",
                    false,
                ));
            }
        }
    }
    Ok(())
}

/// Looks up whether a `request_id` has already been resolved on `thread_id`.
fn lookup_existing_status(
    state: &AppState,
    thread_id: &ThreadId,
    request_id: &str,
) -> Result<Option<SecretRequestStatus>, ApiError> {
    let db = state.db();
    let conn = db.connection();
    let items = ProjectionStore::list_turn_items(conn, thread_id)
        .map_err(|e| ApiError::internal(e.to_string()))?;
    for item in items {
        if let TurnItem::SecretRequest {
            request_id: ref rid,
            status,
            ..
        } = item
            && rid == request_id
        {
            return Ok(Some(status));
        }
    }
    Ok(None)
}

/// `POST /api/threads/{thread_id}/secret-requests/{request_id}/respond`
///
/// Requires `AuthScope::OrchestrationOperate`. Never logs or echoes secret values.
pub(crate) async fn post_secret_request_respond(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((thread_id_raw, request_id)): AxumPath<(String, String)>,
    payload: Result<Json<SecretRequestRespondRequest>, JsonRejection>,
) -> ApiResult<SecretRequestRespondResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let thread_id = ThreadId::new(thread_id_raw);
    let Json(body) = payload.map_err(|_| {
        // Do not echo raw JSON rejection text because it could contain the submitted secret.
        ApiError::bad_request("Invalid secret request response body.")
    })?;

    let resolved_submit_value: Option<zeroize::Zeroizing<String>> = match body {
        SecretRequestRespondRequest::Cancel => None,
        SecretRequestRespondRequest::Submit {
            value,
            saved_secret_id,
        } => {
            match (value, saved_secret_id) {
                (Some(_), Some(_)) => {
                    return Err(ApiError::bad_request(
                        "Provide either value or savedSecretId, not both.",
                    ));
                }
                (None, None) => {
                    return Err(ApiError::bad_request(
                        "Provide either value or savedSecretId.",
                    ));
                }
                (Some(raw), None) => {
                    if raw.trim().is_empty() {
                        return Err(ApiError::bad_request("Secret value must not be empty."));
                    }
                    Some(zeroize::Zeroizing::new(raw))
                }
                (None, Some(secret_id)) => {
                    if secret_id.trim().is_empty() {
                        return Err(ApiError::bad_request("savedSecretId must not be empty."));
                    }
                    // Validate/decrypt before taking the pending entry so a missing secret doesn't consume the prompt.
                    Some(crate::saved_secrets::decrypt_saved_secret_by_id(
                        &state,
                        &secret_id,
                    )?)
                }
            }
        }
    };

    let Some(meta) = state
        .secret_requests
        .peek_meta_for_thread(&thread_id, &request_id)
    else {
        return match lookup_existing_status(&state, &thread_id, &request_id)? {
            Some(status) if status.is_terminal() => Err(ApiError::new(
                StatusCode::CONFLICT,
                "secret_request_already_resolved",
                format!("Secret request has already been resolved ({}).", status.as_str()),
                false,
            )),
            _ => Err(ApiError::not_found("Secret request not found.")),
        };
    };

    if let Err(err) = check_owner_live(&state, &meta) {
        let _ = state.secret_requests.take_entry_for_thread(&thread_id, &request_id);
        return Err(err);
    }

    let Some(entry) = state
        .secret_requests
        .take_entry_for_thread(&thread_id, &request_id)
    else {
        return match lookup_existing_status(&state, &thread_id, &request_id)? {
            Some(status) if status.is_terminal() => Err(ApiError::new(
                StatusCode::CONFLICT,
                "secret_request_already_resolved",
                format!("Secret request has already been resolved ({}).", status.as_str()),
                false,
            )),
            _ => Err(ApiError::not_found("Secret request not found.")),
        };
    };

    if entry.sender.is_closed() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "secret_request_expired",
            "The caller stopped waiting for this secret request.",
            false,
        ));
    }

    let (status, resolution, written_file) = match resolved_submit_value {
        None => (SecretRequestStatus::Declined, SecretResolution::Declined, None),
        Some(value) => match entry.meta.delivery {
            SecretDeliveryMode::File => {
                let (file_path, expires_at) = state
                    .secret_requests
                    .write_ephemeral_file(&value, entry.meta.ttl_seconds)
                    .map_err(|_| ApiError::internal("Failed to store secret file securely."))?;
                (
                    SecretRequestStatus::Saved,
                    SecretResolution::SavedFile {
                        file_path: file_path.clone(),
                        expires_at,
                    },
                    Some(file_path),
                )
            }
            SecretDeliveryMode::Inline => (
                SecretRequestStatus::Saved,
                SecretResolution::SavedInline {
                    value: value.to_string(),
                },
                None,
            ),
        },
    };

    let resolved_at = IsoDateTime::now();
    let command = entry.meta.record_command(
        CommandId::new(format!(
            "secret-request:{}:{}",
            entry.meta.request_id,
            status.as_str()
        )),
        status,
        Some(resolved_at),
    );
    let receipt = state
        .orchestrator
        .dispatch(command)
        .await
        .map_err(|_| {
            if let Some(ref path) = written_file {
                state.secret_requests.remove_ephemeral_file(path);
            }
            ApiError::internal("Failed to record secret request status.")
        })?;
    if receipt.status != CommandReceiptStatus::Accepted {
        if let Some(ref path) = written_file {
            state.secret_requests.remove_ephemeral_file(path);
        }
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "secret_request_record_rejected",
            receipt
                .error
                .unwrap_or_else(|| "Secret request could not be updated.".to_owned()),
            false,
        ));
    }

    if entry.sender.send(resolution).is_err() {
        if let Some(ref path) = written_file {
            state.secret_requests.remove_ephemeral_file(path);
        }
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "secret_request_expired",
            "The caller stopped waiting for this secret request.",
            false,
        ));
    }

    Ok(Json(SecretRequestRespondResponse { ok: true, status }))
}
