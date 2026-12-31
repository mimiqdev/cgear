//! Direct-IP pairing and bearer session authentication backed by SQLite.
//!
//! There is no T3 Connect / relay / guest-share flow in c-gear: an operator
//! creates a single-use invite locally, a client exchanges it for a bearer token,
//! and every HTTP/WS call validates that token (plus scopes and runtime-mode
//! ceiling) against the `auth_sessions` table.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use cgear_contracts::{
    AuthScope, EnvironmentDescriptor, IsoDateTime, PairingExchangeRequest, PairingExchangeResponse,
    PairingInvite, RuntimeMode, SessionId, SessionInfo,
};
use cgear_core::{Database, Orchestrator};
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const DEFAULT_INVITE_TTL_SECS: u64 = 600;
pub const MAX_INVITE_TTL_SECS: u64 = 30 * 24 * 60 * 60;
pub const DEFAULT_SESSION_TTL_SECS: u64 = 30 * 24 * 60 * 60;
pub const WS_TICKET_TTL: Duration = Duration::from_secs(60);
const MAX_CHRONO_SECS: u64 = 365 * 100 * 24 * 60 * 60;
const AUTH_CACHE_SOFT_TTL: Duration = Duration::from_secs(5);
const AUTH_CACHE_MAX_ENTRIES: usize = 4096;
const LAST_CONNECTED_FLUSH_INTERVAL: Duration = Duration::from_secs(30);

/// Process-global monotonic epoch bumped on any in-process session revocation or purge.
static AUTH_EPOCH: AtomicU64 = AtomicU64::new(1);

#[inline]
pub(crate) fn auth_epoch() -> u64 {
    AUTH_EPOCH.load(Ordering::Acquire)
}

#[inline]
pub(crate) fn bump_auth_epoch() {
    AUTH_EPOCH.fetch_add(1, Ordering::Release);
    crate::cors::bump_cors_epoch();
}

#[derive(Debug)]
pub enum AuthError {
    InvalidInvite,
    InviteConsumed,
    InviteExpired,
    InviteRevoked,
    InvalidToken,
    SessionRevoked,
    SessionExpired,
    SessionNotFound,
    Forbidden,
    Internal(String),
}

impl AuthError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInvite => "invalid_invite",
            Self::InviteConsumed => "invite_consumed",
            Self::InviteExpired => "invite_expired",
            Self::InviteRevoked => "invite_revoked",
            Self::InvalidToken => "invalid_token",
            Self::SessionRevoked => "session_revoked",
            Self::SessionExpired => "token_expired",
            Self::SessionNotFound => "session_not_found",
            Self::Forbidden => "forbidden",
            Self::Internal(_) => "internal_error",
        }
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInvite => f.write_str("pairing invite code is invalid"),
            Self::InviteConsumed => f.write_str("pairing invite code has already been used"),
            Self::InviteExpired => f.write_str("pairing invite code has expired"),
            Self::InviteRevoked => f.write_str("pairing invite code has been revoked"),
            Self::InvalidToken => f.write_str("bearer token is invalid"),
            Self::SessionRevoked => f.write_str("session has been revoked"),
            Self::SessionExpired => f.write_str("session has expired"),
            Self::SessionNotFound => f.write_str("session not found"),
            Self::Forbidden => f.write_str("session lacks the required scope"),
            Self::Internal(message) => write!(f, "auth storage error: {message}"),
        }
    }
}

impl std::error::Error for AuthError {}

impl From<rusqlite::Error> for AuthError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl From<serde_json::Error> for AuthError {
    fn from(err: serde_json::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

pub fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn random_hex(num_bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; num_bytes];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn generate_pairing_code() -> String {
    let raw = hex::encode_upper({
        use rand::RngCore;
        let mut buf = [0u8; 8];
        rand::rng().fill_bytes(&mut buf);
        buf
    });
    format!(
        "{}-{}-{}-{}",
        &raw[0..4],
        &raw[4..8],
        &raw[8..12],
        &raw[12..16]
    )
}

fn iso_after_secs(secs: u64) -> IsoDateTime {
    let clamped = i64::try_from(secs.min(MAX_CHRONO_SECS)).expect("MAX_CHRONO_SECS fits in i64");
    let now = Utc::now();
    let dt = chrono::Duration::try_seconds(clamped)
        .and_then(|delta| now.checked_add_signed(delta))
        .unwrap_or(now);
    IsoDateTime::new(dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse_iso(value: &str) -> Option<DateTime<chrono::FixedOffset>> {
    DateTime::parse_from_rfc3339(value).ok()
}

pub(crate) fn is_expired(expires_at: &str, now: &str) -> bool {
    // Fail closed when either timestamp cannot be parsed as RFC 3339.
    match (parse_iso(expires_at), parse_iso(now)) {
        (Some(exp), Some(now)) => exp <= now,
        _ => true,
    }
}

pub(crate) fn is_session_active(
    revoked_at: Option<&str>,
    expires_at: Option<&str>,
    now: &str,
) -> bool {
    revoked_at.is_none() && expires_at.is_none_or(|exp| !is_expired(exp, now))
}

/// Returns the positive duration remaining until `expires_at`, or `None` if already expired or unparseable.
pub fn remaining_until_expiry(expires_at: &str) -> Option<Duration> {
    let exp = parse_iso(expires_at)?;
    let diff = exp.signed_duration_since(Utc::now());
    if diff <= chrono::Duration::zero() {
        return None;
    }
    diff.to_std().ok()
}

pub fn runtime_mode_to_str(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "approval-required",
        RuntimeMode::AutoAcceptEdits => "auto-accept-edits",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "full-access",
    }
}

pub fn runtime_mode_from_str(raw: &str) -> Option<RuntimeMode> {
    match raw {
        "approval-required" => Some(RuntimeMode::ApprovalRequired),
        "auto-accept-edits" => Some(RuntimeMode::AutoAcceptEdits),
        "auto" => Some(RuntimeMode::Auto),
        "full-access" => Some(RuntimeMode::FullAccess),
        _ => None,
    }
}

pub fn auth_scope_to_str(scope: AuthScope) -> &'static str {
    match scope {
        AuthScope::OrchestrationRead => "orchestration:read",
        AuthScope::OrchestrationOperate => "orchestration:operate",
        AuthScope::ProvidersManage => "providers:manage",
        AuthScope::AccessRead => "access:read",
        AuthScope::AccessWrite => "access:write",
        AuthScope::TerminalRead => "terminal:read",
        AuthScope::PreviewOperate => "preview:operate",
    }
}

pub fn default_scopes() -> Vec<AuthScope> {
    vec![
        AuthScope::OrchestrationRead,
        AuthScope::OrchestrationOperate,
        AuthScope::ProvidersManage,
        AuthScope::AccessRead,
        AuthScope::AccessWrite,
        AuthScope::PreviewOperate,
        AuthScope::TerminalRead,
    ]
}

/// `deviceType` a host sends when it exchanges an invite to create a peer link.
pub const PEER_SERVER_DEVICE_TYPE: &str = "peer-server";

/// Peer link sessions never manage access on the linked host: they cannot mint invites,
/// list or revoke other sessions, or create further links. Client pairing assisted by a link
/// goes through the dedicated `/api/peer/client-pairing` route, which checks the host policy.
fn session_scopes_for(device_type: Option<&str>, scopes: Vec<AuthScope>) -> Vec<AuthScope> {
    if device_type != Some(PEER_SERVER_DEVICE_TYPE) {
        return scopes;
    }
    scopes
        .into_iter()
        .filter(|scope| !matches!(scope, AuthScope::AccessRead | AuthScope::AccessWrite))
        .collect()
}

/// Authenticated principal resolved from a bearer token (or a WS ticket minted for one).
#[derive(Debug, Clone)]
pub struct AuthenticatedSession {
    pub session_id: SessionId,
    pub scopes: Vec<AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    pub device_label: String,
    pub expires_at: IsoDateTime,
    /// True when another host holds this session for a peer link.
    pub is_peer_link: bool,
}

impl AuthenticatedSession {
    pub fn has_scope(&self, scope: AuthScope) -> bool {
        self.scopes.contains(&scope)
            || (scope == AuthScope::TerminalRead && self.scopes.contains(&AuthScope::OrchestrationOperate))
    }
}

pub fn require_scope(session: &AuthenticatedSession, scope: AuthScope) -> Result<(), AuthError> {
    if session.has_scope(scope) {
        Ok(())
    } else {
        Err(AuthError::Forbidden)
    }
}

/// Creates a single-use pairing invite. Only the SHA-256 hash of the code is stored.
pub fn create_invite(
    db: &mut Database,
    label: Option<String>,
    scopes: Vec<AuthScope>,
    max_runtime_mode: RuntimeMode,
    ttl_secs: u64,
) -> Result<PairingInvite, AuthError> {
    let now = IsoDateTime::now();
    let expires_at = iso_after_secs(ttl_secs);
    let code = generate_pairing_code();
    let code_hash = sha256_hex(&code);
    let id = format!("pair_{}", Uuid::new_v4());
    let scopes_json = serde_json::to_string(&scopes)?;
    let mode_str = runtime_mode_to_str(max_runtime_mode);

    let id_for_row = id.clone();
    let label_for_row = label.clone();
    let now_for_row = now.as_str().to_owned();
    let expires_for_row = expires_at.as_str().to_owned();
    db.transaction(|tx| -> Result<(), AuthError> {
        tx.execute(
            "INSERT INTO pairing_links (
                id, code_hash, label, scopes_json, max_runtime_mode,
                created_at, expires_at, consumed_at, revoked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL)",
            params![
                id_for_row,
                code_hash,
                label_for_row,
                scopes_json,
                mode_str,
                now_for_row,
                expires_for_row,
            ],
        )?;
        Ok(())
    })?;

    let server_public_key = crate::e2e::load_or_init_server_identity(db)
        .map(|id| id.public_key_b64().to_owned())
        .map_err(|e| AuthError::Internal(e.to_string()))?;

    Ok(PairingInvite {
        id,
        code,
        label,
        scopes,
        max_runtime_mode,
        created_at: now,
        expires_at,
        server_public_key: Some(server_public_key),
    })
}

/// Consumes a pairing invite atomically and issues a bearer session credential.
pub fn exchange_invite(
    db: &mut Database,
    req: &PairingExchangeRequest,
    environment: EnvironmentDescriptor,
) -> Result<PairingExchangeResponse, AuthError> {
    let trimmed_code = req.code.trim();
    if trimmed_code.is_empty() {
        return Err(AuthError::InvalidInvite);
    }
    let code_hash = sha256_hex(trimmed_code);
    let now = IsoDateTime::now();
    let session_id = SessionId::generate();
    let access_token = random_hex(32);
    let token_hash = sha256_hex(&access_token);
    let session_expires_at = iso_after_secs(DEFAULT_SESSION_TTL_SECS);

    let now_str = now.as_str().to_owned();
    let session_expires_str = session_expires_at.as_str().to_owned();

    // BEGIN IMMEDIATE takes the write lock before reading, so concurrent exchanges
    // serialize via busy_timeout instead of racing a stale WAL snapshot.
    let tx = db
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT id, scopes_json, max_runtime_mode, expires_at, consumed_at, revoked_at
             FROM pairing_links WHERE code_hash = ?1",
            [&code_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((link_id, scopes_json, mode_str, expires_at, consumed_at, revoked_at)) = row else {
        return Err(AuthError::InvalidInvite);
    };
    if revoked_at.is_some() {
        return Err(AuthError::InviteRevoked);
    }
    if consumed_at.is_some() {
        return Err(AuthError::InviteConsumed);
    }
    if is_expired(&expires_at, &now_str) {
        return Err(AuthError::InviteExpired);
    }
    let scopes = session_scopes_for(
        req.device_type.as_deref(),
        serde_json::from_str(&scopes_json).map_err(|e| AuthError::Internal(e.to_string()))?,
    );
    let scopes_json = serde_json::to_string(&scopes)?;
    let max_runtime_mode = runtime_mode_from_str(&mode_str).ok_or_else(|| {
        AuthError::Internal(format!("invalid max_runtime_mode stored: {mode_str}"))
    })?;

    let updated = tx.execute(
        "UPDATE pairing_links SET consumed_at = ?1
         WHERE id = ?2 AND consumed_at IS NULL AND revoked_at IS NULL",
        params![now_str, link_id],
    )?;
    if updated != 1 {
        return Err(AuthError::InviteConsumed);
    }

    tx.execute(
        "INSERT INTO auth_sessions (
            session_id, token_hash, device_label, device_os, device_type,
            scopes_json, max_runtime_mode, issued_at, expires_at,
            last_connected_at, revoked_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL)",
        params![
            session_id.as_str(),
            token_hash,
            req.device_label,
            req.device_os,
            req.device_type,
            scopes_json,
            mode_str,
            now_str,
            session_expires_str,
        ],
    )?;
    tx.commit()?;

    let response = PairingExchangeResponse {
        session_id,
        access_token,
        environment,
        scopes,
        max_runtime_mode,
        expires_at: session_expires_at,
    };

    Ok(response)
}

/// Validates a bearer token, checks revocation/expiry, and touches `last_connected_at`.
pub fn authenticate_bearer(db: &Database, token: &str) -> Result<AuthenticatedSession, AuthError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(AuthError::InvalidToken);
    }
    let token_hash = sha256_hex(token);
    let now = IsoDateTime::now();
    let row = db
        .connection()
        .query_row(
            "SELECT session_id, device_label, scopes_json, max_runtime_mode, expires_at, revoked_at,
                    device_type
             FROM auth_sessions WHERE token_hash = ?1",
            [&token_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            },
        )
        .optional()?;
    let Some((session_id_raw, device_label, scopes_json, mode_str, expires_at, revoked_at, device_type)) =
        row
    else {
        return Err(AuthError::InvalidToken);
    };
    if revoked_at.is_some() {
        return Err(AuthError::SessionRevoked);
    }
    if is_expired(&expires_at, now.as_str()) {
        return Err(AuthError::SessionExpired);
    }
    let scopes = session_scopes_for(
        device_type.as_deref(),
        serde_json::from_str(&scopes_json).map_err(|e| AuthError::Internal(e.to_string()))?,
    );
    let max_runtime_mode = runtime_mode_from_str(&mode_str).ok_or_else(|| {
        AuthError::Internal(format!("invalid max_runtime_mode stored: {mode_str}"))
    })?;

    let _ = db.connection().execute(
        "UPDATE auth_sessions SET last_connected_at = ?1 WHERE session_id = ?2 AND revoked_at IS NULL",
        params![now.as_str(), session_id_raw],
    );

    Ok(AuthenticatedSession {
        session_id: SessionId::new(session_id_raw),
        scopes,
        max_runtime_mode,
        device_label,
        expires_at: IsoDateTime::new(expires_at),
        is_peer_link: device_type.as_deref() == Some(PEER_SERVER_DEVICE_TYPE),
    })
}

/// Marks a session revoked. Returns `true` when a matching session exists.
pub fn revoke_session(db: &Database, session_id: &SessionId) -> Result<bool, AuthError> {
    let now = IsoDateTime::now();
    let updated = db.connection().execute(
        "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?1) WHERE session_id = ?2",
        params![now.as_str(), session_id.as_str()],
    )?;
    if updated > 0 {
        bump_auth_epoch();
    }
    Ok(updated > 0)
}

/// Permanently deletes revoked and expired rows from `auth_sessions`.
/// Returns the number of deleted rows.
pub fn purge_revoked_sessions(db: &mut Database) -> Result<usize, AuthError> {
    let now = IsoDateTime::now();
    let tx = db
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let inactive_ids: Vec<String> = {
        let mut stmt = tx.prepare("SELECT session_id, expires_at, revoked_at FROM auth_sessions")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut ids = Vec::new();
        for row in rows {
            let (session_id, expires_at, revoked_at) = row?;
            if !is_session_active(revoked_at.as_deref(), expires_at.as_deref(), now.as_str()) {
                ids.push(session_id);
            }
        }
        ids
    };
    let mut deleted = 0usize;
    for session_id in &inactive_ids {
        deleted += tx.execute(
            "DELETE FROM auth_sessions WHERE session_id = ?1",
            params![session_id],
        )?;
    }
    tx.commit()?;
    if deleted > 0 {
        bump_auth_epoch();
    }
    Ok(deleted)
}

pub fn list_sessions(db: &Database) -> Result<Vec<SessionInfo>, AuthError> {
    list_sessions_for(db, None)
}

pub fn list_sessions_for(
    db: &Database,
    current: Option<&SessionId>,
) -> Result<Vec<SessionInfo>, AuthError> {
    let mut stmt = db.connection().prepare(
        "SELECT session_id, device_label, device_os, device_type, scopes_json,
                max_runtime_mode, issued_at, expires_at, last_connected_at, revoked_at
         FROM auth_sessions ORDER BY issued_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, Option<String>>(8)?,
            row.get::<_, Option<String>>(9)?,
        ))
    })?;

    let mut out = Vec::new();
    for row in rows {
        let (
            session_id_raw,
            device_label,
            device_os,
            device_type,
            scopes_json,
            mode_str,
            issued_at,
            expires_at,
            last_connected_at,
            revoked_at,
        ) = row?;
        let scopes: Vec<AuthScope> =
            serde_json::from_str(&scopes_json).map_err(|e| AuthError::Internal(e.to_string()))?;
        let max_runtime_mode = runtime_mode_from_str(&mode_str).ok_or_else(|| {
            AuthError::Internal(format!("invalid max_runtime_mode stored: {mode_str}"))
        })?;
        let session_id = SessionId::new(session_id_raw);
        let is_current = current.is_some_and(|id| id == &session_id);
        out.push(SessionInfo {
            session_id,
            device_label,
            device_os,
            device_type,
            scopes,
            max_runtime_mode,
            issued_at: IsoDateTime::new(issued_at),
            expires_at: IsoDateTime::new(expires_at),
            last_connected_at: last_connected_at.map(IsoDateTime::new),
            revoked_at: revoked_at.map(IsoDateTime::new),
            current: is_current,
        });
    }
    Ok(out)
}

/// Validates that a session exists, is not revoked, and has not expired.
/// Returns a distinct `AuthError` (`InvalidToken`, `SessionRevoked`, or `SessionExpired`).
pub fn check_session_active(db: &Database, session_id: &SessionId) -> Result<(), AuthError> {
    let row = db
        .connection()
        .query_row(
            "SELECT expires_at, revoked_at FROM auth_sessions WHERE session_id = ?1",
            [session_id.as_str()],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((expires_at, revoked_at)) = row else {
        return Err(AuthError::InvalidToken);
    };
    if revoked_at.is_some() {
        return Err(AuthError::SessionRevoked);
    }
    if is_expired(&expires_at, IsoDateTime::now().as_str()) {
        return Err(AuthError::SessionExpired);
    }
    Ok(())
}

struct WsTicketRecord {
    session: AuthenticatedSession,
    expires_at: Instant,
}

/// Short-lived, single-use WebSocket tickets bound to an authenticated session.
#[derive(Clone, Default)]
pub struct WsTicketStore {
    inner: Arc<Mutex<HashMap<String, WsTicketRecord>>>,
}

impl WsTicketStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Mints a single-use ticket capped to `min(WS_TICKET_TTL, session remaining TTL)`.
    /// Returns `None` when the parent session is already expired or has an invalid expiry.
    pub fn try_mint_ws_ticket(&self, session: &AuthenticatedSession) -> Option<(String, String)> {
        let now = Instant::now();
        let wall_now = Utc::now();
        let remaining = parse_iso(session.expires_at.as_str())?
            .signed_duration_since(wall_now)
            .to_std()
            .ok()?;
        let ttl = WS_TICKET_TTL.min(remaining);
        if ttl.is_zero() {
            return None;
        }
        let ticket = random_hex(32);
        let key = sha256_hex(&ticket);
        let expires_at = now + ttl;
        let expires_at_iso = wall_now
            .checked_add_signed(chrono::Duration::from_std(ttl).ok()?)?
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut map = self.inner.lock().expect("ws ticket store mutex poisoned");
        map.retain(|_, rec| rec.expires_at > now);
        map.insert(
            key,
            WsTicketRecord {
                session: session.clone(),
                expires_at,
            },
        );
        Some((ticket, expires_at_iso))
    }

    /// Removes all unconsumed tickets bound to `session_id` (and prunes expired tickets).
    pub fn revoke_session_tickets(&self, session_id: &SessionId) {
        let mut map = self.inner.lock().expect("ws ticket store mutex poisoned");
        let now = Instant::now();
        map.retain(|_, rec| rec.expires_at > now && rec.session.session_id != *session_id);
    }

    /// Consumes a ticket exactly once if it is still within its TTL.
    pub fn consume_ws_ticket(&self, ticket: &str) -> Option<AuthenticatedSession> {
        let ticket = ticket.trim();
        if ticket.is_empty() {
            return None;
        }
        let key = sha256_hex(ticket);
        let mut map = self.inner.lock().expect("ws ticket store mutex poisoned");
        let now = Instant::now();
        map.retain(|_, rec| rec.expires_at > now);
        let record = map.remove(&key)?;
        if record.expires_at > now {
            Some(record.session)
        } else {
            None
        }
    }
}

struct CachedSessionEntry {
    session: AuthenticatedSession,
    checked_at: Instant,
}

struct CachedActiveEntry {
    expires_at: IsoDateTime,
    checked_at: Instant,
}

struct AuthCacheInner {
    epoch: u64,
    by_token: HashMap<String, CachedSessionEntry>,
    token_by_session: HashMap<SessionId, String>,
    active_sessions: HashMap<SessionId, CachedActiveEntry>,
    dirty_last_connected: HashMap<SessionId, String>,
    last_touched: HashMap<SessionId, Instant>,
}

impl AuthCacheInner {
    fn sync_epoch(&mut self, current_epoch: u64) {
        if self.epoch != current_epoch {
            self.epoch = current_epoch;
            self.by_token.clear();
            self.token_by_session.clear();
            self.active_sessions.clear();
        }
    }

    fn record_touch(&mut self, session_id: &SessionId, now_iso: &str, now_instant: Instant) {
        let should_mark = self
            .last_touched
            .get(session_id)
            .is_none_or(|prev| now_instant.duration_since(*prev) >= LAST_CONNECTED_FLUSH_INTERVAL);
        if should_mark {
            if self.last_touched.len() >= AUTH_CACHE_MAX_ENTRIES {
                self.last_touched
                    .retain(|_, ts| now_instant.duration_since(*ts) < LAST_CONNECTED_FLUSH_INTERVAL * 4);
            }
            self.last_touched.insert(session_id.clone(), now_instant);
            self.dirty_last_connected
                .insert(session_id.clone(), now_iso.to_owned());
        }
    }
}

/// In-memory session cache with epoch-based instant invalidation and batched `last_connected_at` flushes.
pub struct AuthCache {
    inner: RwLock<AuthCacheInner>,
    last_flush: Mutex<Instant>,
    flushing: AtomicBool,
}

impl Default for AuthCache {
    fn default() -> Self {
        Self::new()
    }
}

impl AuthCache {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(AuthCacheInner {
                epoch: auth_epoch(),
                by_token: HashMap::new(),
                token_by_session: HashMap::new(),
                active_sessions: HashMap::new(),
                dirty_last_connected: HashMap::new(),
                last_touched: HashMap::new(),
            }),
            last_flush: Mutex::new(Instant::now()),
            flushing: AtomicBool::new(false),
        }
    }

    pub fn invalidate_session(&self, session_id: &SessionId) {
        let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
        if let Some(token_hash) = inner.token_by_session.remove(session_id) {
            inner.by_token.remove(&token_hash);
        }
        inner.active_sessions.remove(session_id);
        inner.dirty_last_connected.remove(session_id);
        inner.last_touched.remove(session_id);
        inner.epoch = auth_epoch();
    }

    pub fn clear(&self) {
        let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
        inner.by_token.clear();
        inner.token_by_session.clear();
        inner.active_sessions.clear();
        inner.epoch = auth_epoch();
    }

    #[cfg(test)]
    pub(crate) fn cached_token_count(&self) -> usize {
        self.inner
            .read()
            .expect("auth cache rwlock poisoned")
            .by_token
            .len()
    }

    #[cfg(test)]
    pub(crate) fn dirty_count(&self) -> usize {
        self.inner
            .read()
            .expect("auth cache rwlock poisoned")
            .dirty_last_connected
            .len()
    }

    fn maybe_spawn_flush(self: &Arc<Self>, orchestrator: &Orchestrator, now_instant: Instant) {
        let due = {
            let Ok(last) = self.last_flush.try_lock() else {
                return;
            };
            now_instant.duration_since(*last) >= LAST_CONNECTED_FLUSH_INTERVAL
        };
        if !due {
            return;
        }
        if self
            .flushing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let cache = Arc::clone(self);
        let db = orchestrator.db().clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || {
                cache.flush_dirty_last_connected(&db);
                cache.flushing.store(false, Ordering::Release);
            });
        } else {
            self.flush_dirty_last_connected(&db);
            self.flushing.store(false, Ordering::Release);
        }
    }

    /// Writes any pending dirty `last_connected_at` updates in a single SQLite transaction.
    pub fn flush_dirty_last_connected(&self, db: &Arc<Mutex<Database>>) {
        let batch: Vec<(SessionId, String)> = {
            let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
            if inner.dirty_last_connected.is_empty() {
                if let Ok(mut last) = self.last_flush.lock() {
                    *last = Instant::now();
                }
                return;
            }
            inner.dirty_last_connected.drain().collect()
        };
        if let Ok(mut last) = self.last_flush.lock() {
            *last = Instant::now();
        }
        let Ok(mut guard) = db.lock() else {
            return;
        };
        let _ = guard.transaction(|tx| -> rusqlite::Result<()> {
            let mut stmt = tx.prepare_cached(
                "UPDATE auth_sessions SET last_connected_at = ?1 \
                 WHERE session_id = ?2 AND revoked_at IS NULL",
            )?;
            for (session_id, ts) in &batch {
                stmt.execute(params![ts, session_id.as_str()])?;
            }
            Ok(())
        });
    }

    /// Authenticates a bearer token using the in-memory cache + ReadPool on miss,
    /// batching `last_connected_at` writes instead of locking the writer DB on every request.
    pub fn authenticate_bearer(
        self: &Arc<Self>,
        orchestrator: &Orchestrator,
        token: &str,
    ) -> Result<AuthenticatedSession, AuthError> {
        let token = token.trim();
        if token.is_empty() {
            return Err(AuthError::InvalidToken);
        }
        let token_hash = sha256_hex(token);
        let current_epoch = auth_epoch();
        let now_instant = Instant::now();
        let now_iso = IsoDateTime::now();

        let (hit, epoch_stale) = {
            let inner = self.inner.read().expect("auth cache rwlock poisoned");
            if inner.epoch == current_epoch {
                let found = inner.by_token.get(&token_hash).and_then(|entry| {
                    if now_instant.duration_since(entry.checked_at) < AUTH_CACHE_SOFT_TTL
                        && !is_expired(entry.session.expires_at.as_str(), now_iso.as_str())
                    {
                        let needs_touch = inner
                            .last_touched
                            .get(&entry.session.session_id)
                            .is_none_or(|prev| {
                                now_instant.duration_since(*prev) >= LAST_CONNECTED_FLUSH_INTERVAL
                            });
                        Some((entry.session.clone(), needs_touch))
                    } else {
                        None
                    }
                });
                (found, false)
            } else {
                (None, true)
            }
        };

        if epoch_stale {
            let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
            inner.sync_epoch(current_epoch);
        }

        if let Some((session, needs_touch)) = hit {
            if needs_touch {
                {
                    let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
                    inner.record_touch(&session.session_id, now_iso.as_str(), now_instant);
                }
                self.maybe_spawn_flush(orchestrator, now_instant);
            }
            return Ok(session);
        }

        let row = orchestrator
            .with_read_connection(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT session_id, device_label, scopes_json, max_runtime_mode, expires_at, revoked_at, device_type
                         FROM auth_sessions WHERE token_hash = ?1",
                        [&token_hash],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, String>(2)?,
                                row.get::<_, String>(3)?,
                                row.get::<_, String>(4)?,
                                row.get::<_, Option<String>>(5)?,
                                row.get::<_, Option<String>>(6)?,
                            ))
                        },
                    )
                    .optional()?)
            })
            .map_err(|e| AuthError::Internal(e.to_string()))?;

        let Some((session_id_raw, device_label, scopes_json, mode_str, expires_at, revoked_at, device_type)) =
            row
        else {
            return Err(AuthError::InvalidToken);
        };
        if revoked_at.is_some() {
            return Err(AuthError::SessionRevoked);
        }
        if is_expired(&expires_at, now_iso.as_str()) {
            return Err(AuthError::SessionExpired);
        }
        let scopes = session_scopes_for(
            device_type.as_deref(),
            serde_json::from_str(&scopes_json).map_err(|e| AuthError::Internal(e.to_string()))?,
        );
        let max_runtime_mode = runtime_mode_from_str(&mode_str).ok_or_else(|| {
            AuthError::Internal(format!("invalid max_runtime_mode stored: {mode_str}"))
        })?;
        let session = AuthenticatedSession {
            session_id: SessionId::new(session_id_raw),
            scopes,
            max_runtime_mode,
            device_label,
            expires_at: IsoDateTime::new(expires_at),
            is_peer_link: device_type.as_deref() == Some(PEER_SERVER_DEVICE_TYPE),
        };

        let post_read_epoch = auth_epoch();
        {
            let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
            inner.sync_epoch(post_read_epoch);
            if post_read_epoch == current_epoch {
                if inner.by_token.len() >= AUTH_CACHE_MAX_ENTRIES {
                    inner.by_token.retain(|_, entry| {
                        now_instant.duration_since(entry.checked_at) < AUTH_CACHE_SOFT_TTL
                    });
                    if inner.by_token.len() >= AUTH_CACHE_MAX_ENTRIES {
                        inner.by_token.clear();
                        inner.token_by_session.clear();
                    }
                }
                inner
                    .token_by_session
                    .insert(session.session_id.clone(), token_hash.clone());
                inner.active_sessions.insert(
                    session.session_id.clone(),
                    CachedActiveEntry {
                        expires_at: session.expires_at.clone(),
                        checked_at: now_instant,
                    },
                );
                inner.by_token.insert(
                    token_hash,
                    CachedSessionEntry {
                        session: session.clone(),
                        checked_at: now_instant,
                    },
                );
            }
            inner.record_touch(&session.session_id, now_iso.as_str(), now_instant);
        }
        self.maybe_spawn_flush(orchestrator, now_instant);
        Ok(session)
    }

    /// Checks whether a session is still active using the in-memory cache + ReadPool on miss.
    pub fn check_session_active(
        &self,
        orchestrator: &Orchestrator,
        session_id: &SessionId,
    ) -> Result<(), AuthError> {
        let current_epoch = auth_epoch();
        let now_instant = Instant::now();
        let now_iso = IsoDateTime::now();

        let hit = {
            let inner = self.inner.read().expect("auth cache rwlock poisoned");
            if inner.epoch == current_epoch {
                inner.active_sessions.get(session_id).is_some_and(|entry| {
                    now_instant.duration_since(entry.checked_at) < AUTH_CACHE_SOFT_TTL
                        && !is_expired(entry.expires_at.as_str(), now_iso.as_str())
                })
            } else {
                false
            }
        };
        if hit {
            return Ok(());
        }

        self.check_session_active_fresh(orchestrator, session_id)
    }

    /// Bypasses the soft TTL and checks authoritative session state via `ReadPool`,
    /// updating the cache accordingly. Used on low-frequency security boundaries such as WS upgrades.
    pub fn check_session_active_fresh(
        &self,
        orchestrator: &Orchestrator,
        session_id: &SessionId,
    ) -> Result<(), AuthError> {
        let current_epoch = auth_epoch();
        let now_instant = Instant::now();
        let now_iso = IsoDateTime::now();

        let row = orchestrator
            .with_read_connection(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT expires_at, revoked_at FROM auth_sessions WHERE session_id = ?1",
                        [session_id.as_str()],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                    )
                    .optional()?)
            })
            .map_err(|e| AuthError::Internal(e.to_string()))?;

        let Some((expires_at, revoked_at)) = row else {
            self.invalidate_session(session_id);
            return Err(AuthError::InvalidToken);
        };
        if revoked_at.is_some() {
            self.invalidate_session(session_id);
            return Err(AuthError::SessionRevoked);
        }
        if is_expired(&expires_at, now_iso.as_str()) {
            self.invalidate_session(session_id);
            return Err(AuthError::SessionExpired);
        }

        let post_read_epoch = auth_epoch();
        let mut inner = self.inner.write().expect("auth cache rwlock poisoned");
        inner.sync_epoch(post_read_epoch);
        if post_read_epoch == current_epoch {
            if inner.active_sessions.len() >= AUTH_CACHE_MAX_ENTRIES {
                inner.active_sessions.retain(|_, entry| {
                    now_instant.duration_since(entry.checked_at) < AUTH_CACHE_SOFT_TTL
                });
            }
            inner.active_sessions.insert(
                session_id.clone(),
                CachedActiveEntry {
                    expires_at: IsoDateTime::new(expires_at),
                    checked_at: now_instant,
                },
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::EnvironmentId;
    use cgear_core::OrchestratorConfig;

    fn test_orchestrator() -> Orchestrator {
        let db = Database::open_in_memory().expect("in-memory db");
        Orchestrator::new(db, OrchestratorConfig::default())
    }

    fn issue_session(orch: &Orchestrator, label: &str) -> (SessionId, String) {
        let env = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env_test"),
            name: "Test".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: 1,
            listen_addr: "127.0.0.1:0".to_owned(),
            requires_pairing: true,
            server_public_key: None,
            providers: Vec::new(),
        };
        let mut db = orch.db().lock().expect("db lock");
        let invite = create_invite(
            &mut db,
            Some(label.to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            DEFAULT_INVITE_TTL_SECS,
        )
        .expect("create invite");
        let exchanged = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: label.to_owned(),
                device_os: Some("linux".to_owned()),
                device_type: Some("cli".to_owned()),
            },
            env,
        )
        .expect("exchange invite");
        (exchanged.session_id, exchanged.access_token)
    }

    #[test]
    fn auth_cache_serves_hits_batches_last_connected_and_invalidates_on_revoke() {
        let orch = test_orchestrator();
        let (sid, token) = issue_session(&orch, "cached-device");
        let cache = Arc::new(AuthCache::new());

        // First lookup populates cache and queues a dirty last_connected_at write.
        let s1 = cache.authenticate_bearer(&orch, &token).expect("miss auth");
        assert_eq!(s1.session_id, sid);
        assert_eq!(cache.cached_token_count(), 1);
        assert_eq!(cache.dirty_count(), 1);

        // Second lookup is served straight from memory and does not re-dirty.
        let s2 = cache.authenticate_bearer(&orch, &token).expect("hit auth");
        assert_eq!(s2.session_id, sid);
        assert_eq!(cache.dirty_count(), 1);
        assert!(cache.check_session_active(&orch, &sid).is_ok());

        // Flushing dirty timestamps persists last_connected_at in SQLite.
        cache.flush_dirty_last_connected(orch.db());
        assert_eq!(cache.dirty_count(), 0);
        {
            let db = orch.db().lock().expect("db lock");
            let sessions = list_sessions(&db).expect("list sessions");
            let info = sessions.iter().find(|s| s.session_id == sid).expect("row");
            assert!(info.last_connected_at.is_some());
        }

        // Direct auth::revoke_session bumps AUTH_EPOCH and immediately invalidates cache hits.
        {
            let db = orch.db().lock().expect("db lock");
            assert!(revoke_session(&db, &sid).expect("revoke"));
        }
        assert!(matches!(
            cache.authenticate_bearer(&orch, &token),
            Err(AuthError::SessionRevoked)
        ));
        assert!(matches!(
            cache.check_session_active(&orch, &sid),
            Err(AuthError::SessionRevoked)
        ));
        assert!(matches!(
            cache.authenticate_bearer(&orch, "nonexistent-token"),
            Err(AuthError::InvalidToken)
        ));
    }

    #[test]
    fn auth_cache_rejects_expired_sessions_and_clears_on_purge() {
        let orch = test_orchestrator();
        let (sid, token) = issue_session(&orch, "expiring-device");
        let cache = Arc::new(AuthCache::new());
        assert!(cache.authenticate_bearer(&orch, &token).is_ok());
        assert_eq!(cache.cached_token_count(), 1);

        {
            let mut db = orch.db().lock().expect("db lock");
            db.connection()
                .execute(
                    "UPDATE auth_sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE session_id = ?1",
                    [sid.as_str()],
                )
                .expect("expire row");
            let deleted = purge_revoked_sessions(&mut db).expect("purge");
            assert_eq!(deleted, 1);
        }
        assert!(matches!(
            cache.authenticate_bearer(&orch, &token),
            Err(AuthError::InvalidToken)
        ));
        assert_eq!(cache.cached_token_count(), 0);
    }
}
