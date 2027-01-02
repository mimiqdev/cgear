//! Secure ephemeral secret request runtime.
//!
//! Pending requests live strictly in memory with a `oneshot` waiter.
//! - `delivery = "file"` writes plaintext to an owner-only (`0600`) file inside a
//!   private (`0700`) directory, schedules zero-overwrite + removal after `ttl_seconds`,
//!   and returns only `{ filePath, expiresAt }` (or `{ files, expiresAt }` for multi-field
//!   cards) to the waiting MCP caller.
//! - `delivery = "secret_ref"` stores plaintext in memory behind a single-use opaque
//!   handle (`sref_...`) with TTL expiry and atomic remove-on-consume so neither plaintext
//!   nor file paths reach the LLM context.
//! - `delivery = "inline"` passes plaintext only across the in-memory `oneshot` channel.
//!
//! Secret values are NEVER logged, NEVER persisted to SQLite, and NEVER echoed in HTTP responses.

use std::collections::{BTreeMap, HashMap, HashSet};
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
    AuthScope, CommandId, CommandReceiptStatus, EphemeralSecretFileRequest,
    EphemeralSecretFileResponse, IsoDateTime, OrchestrationCommand, RunId, SecretDeliveryMode,
    SecretRequestField, SecretRequestRespondRequest, SecretRequestRespondResponse,
    SecretRequestStatus, ThreadId, TurnItem, TurnItemId,
};
use cgear_core::{Orchestrator, ProjectionStore};
use serde_json::Value;
use tokio::sync::{oneshot, watch};
use zeroize::Zeroizing;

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
pub const MAX_SECRET_FIELDS: usize = 8;
pub const MAX_SECRET_FIELD_NAME_CHARS: usize = 64;
pub const MAX_SECRET_CLIENT_REQUEST_ID_CHARS: usize = 128;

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
    pub fields: Vec<SecretRequestField>,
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
            fields: self.fields.clone(),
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
    SavedFiles {
        files: BTreeMap<String, PathBuf>,
        expires_at: IsoDateTime,
    },
    SavedRef {
        secret_ref: String,
        expires_at: IsoDateTime,
    },
    SavedInline {
        value: Zeroizing<String>,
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
            Self::SavedFiles { files, expires_at } => f
                .debug_struct("SavedFiles")
                .field("fields", &files.keys().collect::<Vec<_>>())
                .field("expires_at", expires_at)
                .finish(),
            Self::SavedRef { expires_at, .. } => f
                .debug_struct("SavedRef")
                .field("secret_ref", &"[OPAQUE]")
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretRefError {
    NotFound,
    Expired,
}

impl std::fmt::Display for SecretRefError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("Secret reference not found or already consumed."),
            Self::Expired => f.write_str("Secret reference has expired."),
        }
    }
}

struct StoredSecretRef {
    value: Zeroizing<String>,
    expires_at: tokio::time::Instant,
}

enum IdempotencyEntry {
    InFlight {
        tx: watch::Sender<Option<Value>>,
        rx: watch::Receiver<Option<Value>>,
    },
    Completed {
        result: Value,
        expires_at: tokio::time::Instant,
    },
}

pub enum IdempotencyClaim {
    Leader(IdempotencyGuard),
    Wait(watch::Receiver<Option<Value>>),
    Replay(Value),
}

/// Scopes `clientRequestId` idempotency to the exact thread, run, and session epoch.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SecretIdempotencyKey {
    thread_id: ThreadId,
    run_id: RunId,
    session_epoch: u64,
    client_request_id: String,
}

pub struct IdempotencyGuard {
    inner: Arc<SecretRequestInner>,
    key: SecretIdempotencyKey,
    completed: bool,
}

impl IdempotencyGuard {
    /// Stores the non-secret cached result and wakes any waiting retries.
    pub fn complete(mut self, result: Value, ttl_seconds: u64) {
        self.completed = true;
        let ttl = ttl_seconds.clamp(MIN_SECRET_TTL_SECONDS, MAX_SECRET_TTL_SECONDS);
        let expires_at = tokio::time::Instant::now() + Duration::from_secs(ttl);
        let mut map = self
            .inner
            .idempotency
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(IdempotencyEntry::InFlight { tx, .. }) = map.insert(
            self.key.clone(),
            IdempotencyEntry::Completed {
                result: result.clone(),
                expires_at,
            },
        ) {
            let _ = tx.send(Some(result));
        }
    }
}

impl Drop for IdempotencyGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut map = self
            .inner
            .idempotency
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if matches!(map.get(&self.key), Some(IdempotencyEntry::InFlight { .. })) {
            map.remove(&self.key);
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
    secret_refs: Mutex<HashMap<String, StoredSecretRef>>,
    idempotency: Mutex<HashMap<SecretIdempotencyKey, IdempotencyEntry>>,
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
        let mut refs = self
            .secret_refs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        refs.clear();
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

/// Manages in-memory pending secret prompts, single-use opaque `secretRef` entries,
/// `clientRequestId` idempotency, and owner-only (`0600`) ephemeral secret files.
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
                secret_refs: Mutex::new(HashMap::new()),
                idempotency: Mutex::new(HashMap::new()),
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

    /// Claims or joins an idempotent `clientRequestId` scoped to `(thread_id, run_id, session_epoch)`.
    pub fn claim_idempotency(
        &self,
        thread_id: &ThreadId,
        run_id: &RunId,
        session_epoch: u64,
        client_request_id: &str,
    ) -> IdempotencyClaim {
        let now = tokio::time::Instant::now();
        let key = SecretIdempotencyKey {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            session_epoch,
            client_request_id: client_request_id.to_owned(),
        };
        let mut map = self
            .inner
            .idempotency
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.retain(|_, entry| match entry {
            IdempotencyEntry::InFlight { .. } => true,
            IdempotencyEntry::Completed { expires_at, .. } => *expires_at > now,
        });
        match map.get(&key) {
            Some(IdempotencyEntry::Completed { result, .. }) => {
                IdempotencyClaim::Replay(mark_reused(result.clone()))
            }
            Some(IdempotencyEntry::InFlight { rx, .. }) => IdempotencyClaim::Wait(rx.clone()),
            None => {
                let (tx, rx) = watch::channel(None);
                map.insert(key.clone(), IdempotencyEntry::InFlight { tx, rx });
                IdempotencyClaim::Leader(IdempotencyGuard {
                    inner: self.inner.clone(),
                    key,
                    completed: false,
                })
            }
        }
    }

    /// Stores a secret value in memory behind a single-use opaque handle with TTL expiry.
    pub fn store_secret_ref(
        &self,
        value: Zeroizing<String>,
        ttl_seconds: u64,
    ) -> (String, IsoDateTime) {
        let secret_ref = format!("sref_{}", random_hex(24));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(ttl_seconds);
        let expires_at = IsoDateTime::new(
            (chrono::Utc::now() + chrono::Duration::seconds(ttl_seconds as i64))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        );
        {
            let mut refs = self
                .inner
                .secret_refs
                .lock()
                .expect("secret_refs mutex poisoned");
            refs.insert(
                secret_ref.clone(),
                StoredSecretRef {
                    value,
                    expires_at: deadline,
                },
            );
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let inner = self.inner.clone();
            let key = secret_ref.clone();
            handle.spawn(async move {
                tokio::time::sleep(Duration::from_secs(ttl_seconds)).await;
                let mut refs = inner.secret_refs.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = refs.get(&key)
                    && entry.expires_at <= tokio::time::Instant::now()
                {
                    refs.remove(&key);
                }
            });
        }
        (secret_ref, expires_at)
    }

    /// Atomically removes and returns the secret value behind `secret_ref`.
    /// Rejects missing, already-consumed, or expired references.
    pub fn consume_secret_ref(&self, secret_ref: &str) -> Result<Zeroizing<String>, SecretRefError> {
        let entry = {
            let mut refs = self
                .inner
                .secret_refs
                .lock()
                .expect("secret_refs mutex poisoned");
            refs.remove(secret_ref)
        };
        let Some(stored) = entry else {
            return Err(SecretRefError::NotFound);
        };
        if tokio::time::Instant::now() >= stored.expires_at {
            return Err(SecretRefError::Expired);
        }
        Ok(stored.value)
    }

    /// Removes a stored `secretRef` without returning its plaintext value.
    pub fn discard_secret_ref(&self, secret_ref: &str) {
        let mut refs = self
            .inner
            .secret_refs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        refs.remove(secret_ref);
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
            pending.insert(
                request_id,
                PendingSecretEntry {
                    meta: meta.clone(),
                    sender: tx,
                },
            );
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
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                tokio::time::sleep(Duration::from_secs(ttl_seconds)).await;
                zero_and_remove_file(&cleanup_path);
                let mut active = inner
                    .active_files
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                active.remove(&cleanup_path);
            });
        }

        Ok((path, expires_at))
    }

    /// Writes an executable (`0700`) helper file inside the `0700` secret directory
    /// and tracks it for cleanup on manager drop.
    pub fn write_private_script(&self, contents: &str) -> std::io::Result<PathBuf> {
        let dir = self.files_dir();
        ensure_private_dir(&dir)?;

        let file_name = format!("askpass-{}.sh", random_hex(16));
        let path = dir.join(file_name);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o700);
        }
        let mut file = opts.open(&path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        }

        {
            let mut active = self
                .inner
                .active_files
                .lock()
                .expect("secret active_files mutex poisoned");
            active.insert(path.clone());
        }

        Ok(path)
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

pub fn mark_reused(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut() {
        obj.insert("reused".to_owned(), Value::Bool(true));
    }
    value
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
    let host = authority.rsplit('@').next().unwrap_or("").trim();
    if host.is_empty() {
        return Err("`url` must include a non-empty host.".to_owned());
    }
    Ok(trimmed.to_owned())
}

/// Validates multi-field definitions for `request_secret`.
pub fn validate_secret_request_fields(
    fields: &[SecretRequestField],
    delivery: SecretDeliveryMode,
) -> Result<Vec<SecretRequestField>, String> {
    if fields.is_empty() {
        return Ok(Vec::new());
    }
    if delivery != SecretDeliveryMode::File {
        return Err("`fields` is only supported when `delivery` is `file`.".to_owned());
    }
    if fields.len() > MAX_SECRET_FIELDS {
        return Err(format!(
            "`fields` supports at most {MAX_SECRET_FIELDS} inputs per card."
        ));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(fields.len());
    for field in fields {
        let name = field.name.trim();
        if name.is_empty() || name.len() > MAX_SECRET_FIELD_NAME_CHARS {
            return Err(format!(
                "Field name must be 1..={MAX_SECRET_FIELD_NAME_CHARS} characters."
            ));
        }
        if !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(format!(
                "Field name `{name}` may contain only ASCII letters, digits, `_`, or `-`."
            ));
        }
        if !seen.insert(name.to_owned()) {
            return Err(format!("Duplicate field name `{name}`."));
        }
        let label = field
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                if s.chars().count() > MAX_SECRET_LABEL_CHARS {
                    Err(format!(
                        "Field label for `{name}` must be at most {MAX_SECRET_LABEL_CHARS} characters."
                    ))
                } else {
                    Ok(s.to_owned())
                }
            })
            .transpose()?;
        let placeholder = field
            .placeholder
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                if s.chars().count() > MAX_SECRET_PLACEHOLDER_CHARS {
                    Err(format!(
                        "Field placeholder for `{name}` must be at most {MAX_SECRET_PLACEHOLDER_CHARS} characters."
                    ))
                } else {
                    Ok(s.to_owned())
                }
            })
            .transpose()?;
        out.push(SecretRequestField {
            name: name.to_owned(),
            label,
            placeholder,
            secret: field.secret,
            optional: field.optional,
        });
    }
    Ok(out)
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

enum ParsedSubmitPayload {
    Cancel,
    Single(Zeroizing<String>),
    Multi(BTreeMap<String, Zeroizing<String>>),
}

fn validate_multi_values(
    fields: &[SecretRequestField],
    raw: BTreeMap<String, String>,
) -> Result<BTreeMap<String, Zeroizing<String>>, ApiError> {
    let declared: HashMap<&str, &SecretRequestField> =
        fields.iter().map(|f| (f.name.as_str(), f)).collect();
    for key in raw.keys() {
        if !declared.contains_key(key.as_str()) {
            return Err(ApiError::bad_request(format!(
                "Unknown field `{key}` in secret request response."
            )));
        }
    }
    let mut out = BTreeMap::new();
    for field in fields {
        let submitted = raw.get(&field.name).map(|s| s.as_str()).unwrap_or("");
        if submitted.trim().is_empty() {
            if !field.optional {
                let label = field.label.as_deref().unwrap_or(&field.name);
                return Err(ApiError::bad_request(format!(
                    "Field `{label}` must not be empty."
                )));
            }
            continue;
        }
        out.insert(field.name.clone(), Zeroizing::new(submitted.to_owned()));
    }
    Ok(out)
}

fn cleanup_artifacts(
    manager: &SecretRequestManager,
    files: &[PathBuf],
    secret_ref: Option<&str>,
) {
    for path in files {
        manager.remove_ephemeral_file(path);
    }
    if let Some(sref) = secret_ref {
        manager.discard_secret_ref(sref);
    }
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
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let thread_id = ThreadId::new(thread_id_raw);
    let Json(body) = payload.map_err(|_| {
        // Do not echo raw JSON rejection text because it could contain the submitted secret.
        ApiError::bad_request("Invalid secret request response body.")
    })?;

    let Some(meta) = state
        .secret_requests
        .peek_meta_for_thread(&thread_id, &request_id)
    else {
        return match lookup_existing_status(&state, &thread_id, &request_id)? {
            Some(status) if status.is_terminal() => Err(ApiError::new(
                StatusCode::CONFLICT,
                "secret_request_already_resolved",
                format!(
                    "Secret request has already been resolved ({}).",
                    status.as_str()
                ),
                false,
            )),
            _ => Err(ApiError::not_found("Secret request not found.")),
        };
    };

    let parsed_payload = match body {
        SecretRequestRespondRequest::Cancel => ParsedSubmitPayload::Cancel,
        SecretRequestRespondRequest::Submit {
            value,
            values,
            saved_secret_id,
            provider_reference,
        } => {
            let provided_count =
                usize::from(value.is_some())
                    + usize::from(values.is_some())
                    + usize::from(saved_secret_id.is_some())
                    + usize::from(provider_reference.is_some());
            if provided_count != 1 {
                return Err(ApiError::bad_request(
                    "Provide exactly one of value, values, savedSecretId, or providerReference.",
                ));
            }
            if !meta.fields.is_empty() {
                let Some(raw_values) = values else {
                    return Err(ApiError::bad_request(
                        "Multi-field secret requests require `values`.",
                    ));
                };
                ParsedSubmitPayload::Multi(validate_multi_values(&meta.fields, raw_values)?)
            } else if let Some(reference) = provider_reference {
                // Only the authenticated responder can select a manager item. Never let a
                // tool turn a reference into inline plaintext or a readable file.
                crate::auth::require_scope(&session, AuthScope::AccessWrite).map_err(ApiError::from_auth)?;
                if meta.delivery != SecretDeliveryMode::SecretRef {
                    return Err(ApiError::bad_request("providerReference requires secret_ref delivery."));
                }
                ParsedSubmitPayload::Single(state.secret_providers.resolve(&reference).await?)
            } else if let Some(raw) = value {
                if raw.trim().is_empty() {
                    return Err(ApiError::bad_request("Secret value must not be empty."));
                }
                ParsedSubmitPayload::Single(Zeroizing::new(raw))
            } else if let Some(secret_id) = saved_secret_id {
                if secret_id.trim().is_empty() {
                    return Err(ApiError::bad_request("savedSecretId must not be empty."));
                }
                // Validate/decrypt before taking the pending entry so a missing secret doesn't consume the prompt.
                ParsedSubmitPayload::Single(crate::saved_secrets::decrypt_saved_secret_by_id(
                    &state, &secret_id,
                )?)
            } else {
                return Err(ApiError::bad_request(
                    "Single-field secret requests do not accept `values`.",
                ));
            }
        }
    };

    if let Err(err) = check_owner_live(&state, &meta) {
        let _ = state
            .secret_requests
            .take_entry_for_thread(&thread_id, &request_id);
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
                format!(
                    "Secret request has already been resolved ({}).",
                    status.as_str()
                ),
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

    let mut written_files: Vec<PathBuf> = Vec::new();
    let mut stored_ref: Option<String> = None;

    let (status, resolution) = match parsed_payload {
        ParsedSubmitPayload::Cancel => (SecretRequestStatus::Declined, SecretResolution::Declined),
        ParsedSubmitPayload::Multi(field_values) => {
            let mut files_map = BTreeMap::new();
            let expires_at = IsoDateTime::new(
                (chrono::Utc::now() + chrono::Duration::seconds(entry.meta.ttl_seconds as i64))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            );
            for (name, secret) in field_values {
                match state
                    .secret_requests
                    .write_ephemeral_file(&secret, entry.meta.ttl_seconds)
                {
                    Ok((path, _)) => {
                        written_files.push(path.clone());
                        files_map.insert(name, path);
                    }
                    Err(_) => {
                        cleanup_artifacts(&state.secret_requests, &written_files, None);
                        return Err(ApiError::internal(
                            "Failed to store secret files securely.",
                        ));
                    }
                }
            }
            (
                SecretRequestStatus::Saved,
                SecretResolution::SavedFiles {
                    files: files_map,
                    expires_at,
                },
            )
        }
        ParsedSubmitPayload::Single(value) => match entry.meta.delivery {
            SecretDeliveryMode::File => {
                let (file_path, expires_at) = state
                    .secret_requests
                    .write_ephemeral_file(&value, entry.meta.ttl_seconds)
                    .map_err(|_| ApiError::internal("Failed to store secret file securely."))?;
                written_files.push(file_path.clone());
                (
                    SecretRequestStatus::Saved,
                    SecretResolution::SavedFile {
                        file_path,
                        expires_at,
                    },
                )
            }
            SecretDeliveryMode::SecretRef => {
                let (secret_ref, expires_at) = state
                    .secret_requests
                    .store_secret_ref(value, entry.meta.ttl_seconds);
                stored_ref = Some(secret_ref.clone());
                (
                    SecretRequestStatus::Saved,
                    SecretResolution::SavedRef {
                        secret_ref,
                        expires_at,
                    },
                )
            }
            SecretDeliveryMode::Inline => (
                SecretRequestStatus::Saved,
                SecretResolution::SavedInline { value },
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
    let receipt = state.orchestrator.dispatch(command).await.map_err(|_| {
        cleanup_artifacts(
            &state.secret_requests,
            &written_files,
            stored_ref.as_deref(),
        );
        ApiError::internal("Failed to record secret request status.")
    })?;
    if receipt.status != CommandReceiptStatus::Accepted {
        cleanup_artifacts(
            &state.secret_requests,
            &written_files,
            stored_ref.as_deref(),
        );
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
        cleanup_artifacts(
            &state.secret_requests,
            &written_files,
            stored_ref.as_deref(),
        );
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "secret_request_expired",
            "The caller stopped waiting for this secret request.",
            false,
        ));
    }

    Ok(Json(SecretRequestRespondResponse { ok: true, status }))
}

/// `POST /api/secrets/ephemeral-file`
///
/// Writes a pasted secret directly to an owner-only (`0600`), auto-expiring file
/// without saving it to the persistent vault, SQLite, logs, or chat history.
pub(crate) async fn post_ephemeral_secret_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<EphemeralSecretFileRequest>, JsonRejection>,
) -> ApiResult<EphemeralSecretFileResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|_| {
        // Never echo JSON rejection text because it may contain the pasted secret.
        ApiError::bad_request("Invalid ephemeral secret file request body.")
    })?;
    let value = Zeroizing::new(body.value);
    if value.trim().is_empty() {
        return Err(ApiError::bad_request("Secret value must not be empty."));
    }
    let ttl_seconds = body.ttl_seconds.unwrap_or(DEFAULT_SECRET_TTL_SECONDS);
    if !(MIN_SECRET_TTL_SECONDS..=MAX_SECRET_TTL_SECONDS).contains(&ttl_seconds) {
        return Err(ApiError::bad_request(format!(
            "`ttlSeconds` must be between {MIN_SECRET_TTL_SECONDS} and {MAX_SECRET_TTL_SECONDS}."
        )));
    }
    let (file_path, expires_at) = state
        .secret_requests
        .write_ephemeral_file(&value, ttl_seconds)
        .map_err(|_| ApiError::internal("Failed to store secret file securely."))?;
    Ok(Json(EphemeralSecretFileResponse {
        file_path: file_path.to_string_lossy().to_string(),
        ttl_seconds,
        expires_at,
    }))
}
