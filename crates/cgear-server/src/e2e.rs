//! Application-layer end-to-end encrypted transport (X25519 + HKDF-SHA256 + AES-256-GCM)
//! for direct-IP HTTP and WebSocket clients over plain HTTP/WS.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result, anyhow};
use axum::body::{Body, to_bytes};
use axum::http::header::{HeaderName, HeaderValue};
use axum::http::{Method, Request, StatusCode, Uri};
use axum::Router;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64_STANDARD, URL_SAFE_NO_PAD as B64_URL};
use cgear_contracts::IsoDateTime;
use cgear_core::Database;
use hkdf::Hkdf;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2_11::Sha256;
use tower::ServiceExt as _;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

pub const SERVER_IDENTITY_META_KEY: &str = "server_identity_x25519_sk";
pub const E2E_VERSION: u8 = 1;
pub const E2E_SESSION_VERSION: u8 = 2;
pub const MAX_E2E_BODY_BYTES: usize = 64 * 1024 * 1024;

pub const INFO_PAIRING_REQ: &[u8] = b"cgear-e2e-v1:pairing:req";
pub const INFO_PAIRING_RESP: &[u8] = b"cgear-e2e-v1:pairing:resp";
pub const INFO_HTTP_REQ: &[u8] = b"cgear-e2e-v1:http:req";
pub const INFO_HTTP_RESP: &[u8] = b"cgear-e2e-v1:http:resp";
pub const INFO_HTTP_SESS_ID: &[u8] = b"cgear-e2e-v2:http-sess:id";
pub const INFO_HTTP_SESS_REQ: &[u8] = b"cgear-e2e-v2:http-sess:req";
pub const INFO_HTTP_SESS_RESP: &[u8] = b"cgear-e2e-v2:http-sess:resp";
pub const INFO_WS_HELLO: &[u8] = b"cgear-e2e-v1:ws:hello";
pub const INFO_WS_C2S: &[u8] = b"cgear-e2e-v1:ws:c2s";
pub const INFO_WS_S2C: &[u8] = b"cgear-e2e-v1:ws:s2c";

pub const WS_CLOSE_E2E_ERROR: u16 = 4400;
pub const WS_CLOSE_INVALID_TICKET: u16 = 4401;
pub const WS_CLOSE_TICKET_EXPIRED: u16 = 4408;

pub const E2E_REPLAY_TTL: Duration = Duration::from_secs(10 * 60);
pub const E2E_REPLAY_MAX_ENTRIES: usize = 16_384;

pub const HTTP_E2E_SESSION_TTL: Duration = Duration::from_secs(10 * 60);
pub const HTTP_E2E_SESSION_MAX_USES: u64 = 1024;
pub const HTTP_E2E_MAX_SESSIONS: usize = 4_096;

struct ReplayCacheInner {
    entries: HashMap<[u8; 44], Instant>,
    order: VecDeque<([u8; 44], Instant)>,
}

/// Thread-safe bounded replay cache keyed on `client_pub_key(32B) || nonce(12B)`.
pub struct E2eReplayCache {
    ttl: Duration,
    max_entries: usize,
    inner: Mutex<ReplayCacheInner>,
}

impl Default for E2eReplayCache {
    fn default() -> Self {
        Self::new(E2E_REPLAY_TTL, E2E_REPLAY_MAX_ENTRIES)
    }
}

impl E2eReplayCache {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            ttl,
            max_entries,
            inner: Mutex::new(ReplayCacheInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    /// Atomically checks whether `key` was seen within the TTL window and inserts it if fresh.
    /// Returns `true` when accepted (new), or `false` when rejected as a replay.
    pub fn check_and_insert(&self, key: [u8; 44]) -> bool {
        let mut inner = self.inner.lock().expect("e2e replay cache mutex poisoned");
        let now = Instant::now();

        // Evict expired entries first (oldest timestamps sit at the front).
        while let Some(&(old_key, seen_at)) = inner.order.front() {
            if now.duration_since(seen_at) >= self.ttl {
                inner.order.pop_front();
                if inner.entries.get(&old_key).copied() == Some(seen_at) {
                    inner.entries.remove(&old_key);
                }
            } else {
                break;
            }
        }

        if inner.entries.contains_key(&key) {
            return false;
        }

        // If still at capacity, evict the oldest live entries.
        while inner.entries.len() >= self.max_entries {
            let Some((old_key, seen_at)) = inner.order.pop_front() else {
                break;
            };
            if inner.entries.get(&old_key).copied() == Some(seen_at) {
                inner.entries.remove(&old_key);
            }
        }

        if self.max_entries == 0 {
            return true;
        }

        inner.entries.insert(key, now);
        inner.order.push_back((key, now));
        true
    }
}

#[derive(Debug)]
pub struct E2eError(pub String);

impl fmt::Display for E2eError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for E2eError {}

impl E2eError {
    fn new(msg: impl Into<String>) -> Self {
        Self(msg.into())
    }
}

/// Server static X25519 identity keypair persisted in `environment_meta`.
pub struct ServerIdentity {
    secret: StaticSecret,
    public_key: [u8; 32],
    public_key_b64: String,
}

impl ServerIdentity {
    fn from_secret_bytes(bytes: Zeroizing<[u8; 32]>) -> Self {
        let secret = StaticSecret::from(*bytes);
        let public = PublicKey::from(&secret);
        let public_key = public.to_bytes();
        let public_key_b64 = B64_URL.encode(public_key);
        Self {
            secret,
            public_key,
            public_key_b64,
        }
    }

    pub fn public_key_bytes(&self) -> &[u8; 32] {
        &self.public_key
    }

    pub fn public_key_b64(&self) -> &str {
        &self.public_key_b64
    }

    fn diffie_hellman_checked(&self, client_pub: &PublicKey) -> Result<Zeroizing<[u8; 32]>, E2eError> {
        let shared = self.secret.diffie_hellman(client_pub);
        if !shared.was_contributory() {
            return Err(E2eError::new("non-contributory X25519 shared secret"));
        }
        Ok(Zeroizing::new(shared.to_bytes()))
    }
}

/// Loads `server_identity_x25519_sk` from `environment_meta`, or generates and persists
/// a fresh 32-byte OS-CSPRNG key if absent.
pub fn load_or_init_server_identity(db: &Database) -> Result<ServerIdentity> {
    if let Some(encoded) = db
        .connection()
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [SERVER_IDENTITY_META_KEY],
            |row| row.get::<_, String>(0).map(Zeroizing::new),
        )
        .optional()
        .context("failed to read server identity key from environment_meta")?
    {
        return decode_server_identity(encoded.as_str());
    }

    let mut raw = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut raw[..]).map_err(|e| anyhow!("OS CSPRNG failure: {e}"))?;
    let encoded = Zeroizing::new(B64_URL.encode(raw.as_slice()));
    let now = IsoDateTime::now();

    db.connection()
        .execute(
            "INSERT OR IGNORE INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![SERVER_IDENTITY_META_KEY, encoded.as_str(), now.as_str()],
        )
        .context("failed to persist server identity key in environment_meta")?;

    // Re-read in case another process raced to initialize the row first.
    let stored: Zeroizing<String> = db
        .connection()
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [SERVER_IDENTITY_META_KEY],
            |row| row.get::<_, String>(0).map(Zeroizing::new),
        )
        .context("failed to re-read server identity key from environment_meta")?;

    decode_server_identity(stored.as_str())
}

fn decode_server_identity(encoded: &str) -> Result<ServerIdentity> {
    let raw = Zeroizing::new(
        B64_URL
            .decode(encoded.trim())
            .context("stored server identity key is not valid base64url")?,
    );
    if raw.len() != 32 {
        return Err(anyhow!("stored server identity key must be exactly 32 bytes"));
    }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&raw);
    Ok(ServerIdentity::from_secret_bytes(key))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eRequestEnvelope {
    pub e2e: u8,
    pub client_pub_key: String,
    pub nonce: String,
    pub ciphertext: String,
    #[serde(default)]
    pub establish_session: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eAnyRequestEnvelope {
    pub e2e: u8,
    #[serde(default)]
    pub client_pub_key: Option<String>,
    #[serde(default)]
    pub establish_session: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub seq: Option<u64>,
    #[serde(default)]
    pub nonce: Option<String>,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eResponseEnvelope {
    pub e2e: u8,
    pub nonce: String,
    pub ciphertext: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eSessionResponseEnvelope {
    pub e2e: u8,
    pub session_id: String,
    pub seq: u64,
    pub ciphertext: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpE2eSessionError {
    UnknownSession,
    ExpiredSession,
    ReplayDetected,
    DecryptFailed(String),
}

impl fmt::Display for HttpE2eSessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownSession => f.write_str("E2E session not found."),
            Self::ExpiredSession => f.write_str("E2E session expired or exhausted."),
            Self::ReplayDetected => f.write_str("Duplicate or out-of-window E2E session sequence rejected."),
            Self::DecryptFailed(msg) => f.write_str(msg),
        }
    }
}

/// 128-bit sliding anti-replay window for concurrent HTTP session requests.
#[derive(Debug, Default)]
struct SeqReplayWindow {
    has_seen_any: bool,
    highest_seq: u64,
    bitmap: u128,
}

impl SeqReplayWindow {
    fn can_accept(&self, seq: u64) -> bool {
        if !self.has_seen_any || seq > self.highest_seq {
            return true;
        }
        let diff = self.highest_seq - seq;
        if diff >= 128 {
            return false;
        }
        (self.bitmap & (1u128 << diff)) == 0
    }

    fn record(&mut self, seq: u64) -> bool {
        if !self.has_seen_any {
            self.has_seen_any = true;
            self.highest_seq = seq;
            self.bitmap = 1;
            return true;
        }
        if seq > self.highest_seq {
            let shift = seq - self.highest_seq;
            self.bitmap = if shift >= 128 {
                1
            } else {
                (self.bitmap << shift) | 1
            };
            self.highest_seq = seq;
            return true;
        }
        let diff = self.highest_seq - seq;
        if diff >= 128 {
            return false;
        }
        let mask = 1u128 << diff;
        if (self.bitmap & mask) != 0 {
            return false;
        }
        self.bitmap |= mask;
        true
    }
}

struct HttpE2eSession {
    req_cipher: Aes256Gcm,
    resp_cipher: Aes256Gcm,
    created_at: Instant,
    expires_at: Instant,
    uses: u64,
    replay: SeqReplayWindow,
}

struct HttpE2eSessionStoreInner {
    sessions: HashMap<String, HttpE2eSession>,
    order: VecDeque<(String, Instant)>,
}

/// Bounded in-memory store for derived symmetric HTTP E2E tunnel sessions (`e2e: 2`).
pub struct HttpE2eSessionStore {
    ttl: Duration,
    max_uses: u64,
    max_sessions: usize,
    inner: Mutex<HttpE2eSessionStoreInner>,
}

impl Default for HttpE2eSessionStore {
    fn default() -> Self {
        Self::new(
            HTTP_E2E_SESSION_TTL,
            HTTP_E2E_SESSION_MAX_USES,
            HTTP_E2E_MAX_SESSIONS,
        )
    }
}

impl HttpE2eSessionStore {
    pub fn new(ttl: Duration, max_uses: u64, max_sessions: usize) -> Self {
        Self {
            ttl,
            max_uses,
            max_sessions,
            inner: Mutex::new(HttpE2eSessionStoreInner {
                sessions: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    /// Inserts a newly derived HTTP E2E session (evicting expired then oldest entries if full).
    pub fn insert(&self, session_id: String, req_key: Zeroizing<[u8; 32]>, resp_key: Zeroizing<[u8; 32]>) {
        if self.max_sessions == 0 || self.max_uses == 0 {
            return;
        }
        let mut inner = self.inner.lock().expect("http e2e session store mutex poisoned");
        let now = Instant::now();
        self.evict_expired(&mut inner, now);
        while inner.sessions.len() >= self.max_sessions {
            let Some((old_id, created_at)) = inner.order.pop_front() else {
                break;
            };
            if inner
                .sessions
                .get(&old_id)
                .is_some_and(|s| s.created_at == created_at)
            {
                inner.sessions.remove(&old_id);
            }
        }
        let session = HttpE2eSession {
            req_cipher: Aes256Gcm::new((&*req_key).into()),
            resp_cipher: Aes256Gcm::new((&*resp_key).into()),
            created_at: now,
            expires_at: now + self.ttl,
            uses: 0,
            replay: SeqReplayWindow::default(),
        };
        inner.order.push_back((session_id.clone(), now));
        inner.sessions.insert(session_id, session);
    }

    /// Looks up pre-expanded session ciphers and pre-checks expiry, use cap, and replay window without mutating state.
    /// Does not hold the lock during AEAD decryption or request dispatch.
    fn snapshot_ciphers(
        &self,
        session_id: &str,
        seq: u64,
    ) -> Result<(Aes256Gcm, Aes256Gcm), HttpE2eSessionError> {
        let mut inner = self.inner.lock().expect("http e2e session store mutex poisoned");
        let now = Instant::now();
        let Some(session) = inner.sessions.get(session_id) else {
            return Err(HttpE2eSessionError::UnknownSession);
        };
        if now >= session.expires_at || session.uses >= self.max_uses || seq >= self.max_uses {
            inner.sessions.remove(session_id);
            return Err(HttpE2eSessionError::ExpiredSession);
        }
        if !session.replay.can_accept(seq) {
            return Err(HttpE2eSessionError::ReplayDetected);
        }
        Ok((session.req_cipher.clone(), session.resp_cipher.clone()))
    }

    /// Atomically commits `seq` and increments `uses` after AEAD decryption succeeds.
    fn commit_seq(&self, session_id: &str, seq: u64) -> Result<(), HttpE2eSessionError> {
        let mut inner = self.inner.lock().expect("http e2e session store mutex poisoned");
        let now = Instant::now();
        let Some(session) = inner.sessions.get_mut(session_id) else {
            return Err(HttpE2eSessionError::UnknownSession);
        };
        if now >= session.expires_at || session.uses >= self.max_uses || seq >= self.max_uses {
            inner.sessions.remove(session_id);
            return Err(HttpE2eSessionError::ExpiredSession);
        }
        if !session.replay.record(seq) {
            return Err(HttpE2eSessionError::ReplayDetected);
        }
        session.uses += 1;
        Ok(())
    }

    fn evict_expired(&self, inner: &mut HttpE2eSessionStoreInner, now: Instant) {
        while let Some((old_id, created_at)) = inner.order.front().cloned() {
            let remove = inner
                .sessions
                .get(&old_id)
                .is_none_or(|s| s.created_at == created_at && now >= s.expires_at);
            if remove {
                inner.order.pop_front();
                if inner
                    .sessions
                    .get(&old_id)
                    .is_some_and(|s| s.created_at == created_at && now >= s.expires_at)
                {
                    inner.sessions.remove(&old_id);
                }
            } else {
                break;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InnerBodyEncoding {
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InnerHttpRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_encoding: Option<InnerBodyEncoding>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InnerHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    pub body_encoding: InnerBodyEncoding,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WsE2eHelloFrame {
    #[serde(rename = "type")]
    frame_type: String,
    client_pub_key: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, Clone, Deserialize)]
struct WsE2eHelloPayload {
    ticket: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WsE2eReadyFrame {
    #[serde(rename = "type")]
    frame_type: &'static str,
    server_ephemeral_pub_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WsE2eDataFrame {
    #[serde(rename = "type")]
    frame_type: String,
    seq: u64,
    ciphertext: String,
}

/// Stateful per-connection encrypted WebSocket tunnel after the 1-RTT PFS handshake.
pub struct WsE2eSession {
    send_cipher: Aes256Gcm,
    recv_cipher: Aes256Gcm,
    send_seq: u64,
    expected_recv_seq: u64,
}

impl WsE2eSession {
    pub fn encrypt_server_text(&mut self, plaintext: &str) -> Result<String, E2eError> {
        let seq = self.send_seq;
        let next = seq
            .checked_add(1)
            .ok_or_else(|| E2eError::new("ws sequence counter exhausted"))?;
        let nonce = seq_to_nonce(seq);
        let mut aad_buf = [0u8; 40];
        let aad = format_ws_aad(&mut aad_buf, b"cgear-e2e-v1:ws:s2c:", seq);
        let ct = aead_encrypt_with_cipher(&self.send_cipher, &nonce, aad, plaintext.as_bytes())?;
        self.send_seq = next;
        let frame = WsE2eDataFrame {
            frame_type: "e2e".to_owned(),
            seq,
            ciphertext: B64_URL.encode(ct),
        };
        serde_json::to_string(&frame).map_err(|e| E2eError::new(format!("encode ws frame: {e}")))
    }

    pub fn decrypt_client_text(&mut self, wire_text: &str) -> Result<String, E2eError> {
        let frame: WsE2eDataFrame = serde_json::from_str(wire_text)
            .map_err(|_| E2eError::new("expected encrypted e2e ws frame"))?;
        if frame.frame_type != "e2e" {
            return Err(E2eError::new("unexpected ws frame type"));
        }
        if frame.seq != self.expected_recv_seq {
            return Err(E2eError::new("ws sequence mismatch"));
        }
        let next = self
            .expected_recv_seq
            .checked_add(1)
            .ok_or_else(|| E2eError::new("ws sequence counter exhausted"))?;
        let ct = decode_b64_url(&frame.ciphertext, "ciphertext")?;
        let nonce = seq_to_nonce(frame.seq);
        let mut aad_buf = [0u8; 40];
        let aad = format_ws_aad(&mut aad_buf, b"cgear-e2e-v1:ws:c2s:", frame.seq);
        let pt = aead_decrypt_with_cipher(&self.recv_cipher, &nonce, aad, &ct)?;
        let text = String::from_utf8(pt).map_err(|_| E2eError::new("ws plaintext is not UTF-8"))?;
        self.expected_recv_seq = next;
        Ok(text)
    }
}

/// Authenticated result of decrypting a stateless E2E request envelope.
pub struct OpenedRequestEnvelope {
    pub plaintext: Vec<u8>,
    pub resp_key: Zeroizing<[u8; 32]>,
    pub replay_key: [u8; 44],
    pub new_session: Option<DerivedHttpSession>,
}

/// Newly derived symmetric HTTP tunnel session material returned when `establishSession` is set.
pub struct DerivedHttpSession {
    pub session_id: String,
    pub req_key: Zeroizing<[u8; 32]>,
    pub resp_key: Zeroizing<[u8; 32]>,
}

/// Authenticated result of decrypting an `e2e: 2` HTTP session fast-path request.
pub struct OpenedSessionEnvelope {
    pub plaintext: Vec<u8>,
    pub session_id: String,
    pub seq: u64,
    pub resp_cipher: Aes256Gcm,
}

/// Opens a stateless encrypted request envelope (pairing or HTTP tunnel) and returns
/// the decrypted plaintext, response key, decoded replay cache key, and optional derived session.
pub fn open_request_envelope(
    identity: &ServerIdentity,
    envelope: &E2eRequestEnvelope,
    req_info: &[u8],
    resp_info: &[u8],
) -> Result<OpenedRequestEnvelope, E2eError> {
    if envelope.e2e != E2E_VERSION {
        return Err(E2eError::new("unsupported e2e version"));
    }
    let client_pub_raw = decode_fixed::<32>(&envelope.client_pub_key, "clientPubKey")?;
    let nonce = decode_fixed::<12>(&envelope.nonce, "nonce")?;
    let ciphertext = decode_b64_url(&envelope.ciphertext, "ciphertext")?;

    let client_pub = PublicKey::from(client_pub_raw);
    let shared = identity.diffie_hellman_checked(&client_pub)?;

    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(&client_pub_raw);
    salt[32..].copy_from_slice(identity.public_key_bytes());

    let req_key = hkdf_derive_32(&shared[..], &salt, req_info)?;
    let resp_key = hkdf_derive_32(&shared[..], &salt, resp_info)?;
    let plaintext = aead_decrypt(&req_key, &nonce, req_info, &ciphertext)?;

    let new_session = if envelope.establish_session {
        let sess_id_raw = hkdf_derive_bytes(&shared[..], &salt, INFO_HTTP_SESS_ID, 16)?;
        let sess_req_key = hkdf_derive_32(&shared[..], &salt, INFO_HTTP_SESS_REQ)?;
        let sess_resp_key = hkdf_derive_32(&shared[..], &salt, INFO_HTTP_SESS_RESP)?;
        Some(DerivedHttpSession {
            session_id: B64_URL.encode(&sess_id_raw[..]),
            req_key: sess_req_key,
            resp_key: sess_resp_key,
        })
    } else {
        None
    };

    let mut replay_key = [0u8; 44];
    replay_key[..32].copy_from_slice(&client_pub_raw);
    replay_key[32..].copy_from_slice(&nonce);

    Ok(OpenedRequestEnvelope {
        plaintext,
        resp_key,
        replay_key,
        new_session,
    })
}

/// Opens an `e2e: 2` session fast-path HTTP tunnel request.
/// Replay state is updated atomically only after AEAD authentication succeeds.
pub fn open_session_request_envelope(
    sessions: &HttpE2eSessionStore,
    session_id: &str,
    seq: u64,
    ciphertext_b64: &str,
) -> Result<OpenedSessionEnvelope, HttpE2eSessionError> {
    if session_id.is_empty() || session_id.len() > 64 {
        return Err(HttpE2eSessionError::DecryptFailed("invalid sessionId".to_owned()));
    }
    let (req_cipher, resp_cipher) = sessions.snapshot_ciphers(session_id, seq)?;
    let ciphertext = decode_b64_url(ciphertext_b64, "ciphertext")
        .map_err(|e| HttpE2eSessionError::DecryptFailed(e.0))?;
    let nonce = seq_to_nonce(seq);
    let mut aad_buf = [0u8; 112];
    let aad = format_http_req_aad(&mut aad_buf, session_id, seq);
    let plaintext = aead_decrypt_with_cipher(&req_cipher, &nonce, aad, &ciphertext)
        .map_err(|e| HttpE2eSessionError::DecryptFailed(e.0))?;
    sessions.commit_seq(session_id, seq)?;
    Ok(OpenedSessionEnvelope {
        plaintext,
        session_id: session_id.to_owned(),
        seq,
        resp_cipher,
    })
}

/// Seals a stateless encrypted response envelope using a fresh OS-CSPRNG 12-byte nonce.
pub fn seal_response_envelope(
    resp_key: &[u8; 32],
    resp_info: &[u8],
    plaintext: &[u8],
) -> Result<E2eResponseEnvelope, E2eError> {
    seal_response_envelope_with_session(resp_key, resp_info, plaintext, None)
}

/// Seals a stateless encrypted response envelope and optionally includes the confirmed `sessionId`.
pub fn seal_response_envelope_with_session(
    resp_key: &[u8; 32],
    resp_info: &[u8],
    plaintext: &[u8],
    session_id: Option<String>,
) -> Result<E2eResponseEnvelope, E2eError> {
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| E2eError::new(format!("OS CSPRNG failure: {e}")))?;
    let ciphertext = aead_encrypt(resp_key, &nonce, resp_info, plaintext)?;
    Ok(E2eResponseEnvelope {
        e2e: E2E_VERSION,
        nonce: B64_URL.encode(nonce),
        ciphertext: B64_URL.encode(ciphertext),
        session_id,
    })
}

/// Seals an `e2e: 2` session fast-path response using a pre-expanded AES-256-GCM cipher.
pub fn seal_session_response_envelope_with_cipher(
    resp_cipher: &Aes256Gcm,
    session_id: &str,
    seq: u64,
    method: &str,
    path: &str,
    plaintext: &[u8],
) -> Result<E2eSessionResponseEnvelope, E2eError> {
    let nonce = seq_to_nonce(seq);
    let mut aad_buf = [0u8; 256];
    let aad_vec;
    let aad = if let Some(slice) = format_http_resp_aad(&mut aad_buf, session_id, seq, method, path) {
        slice
    } else {
        aad_vec = format!("cgear-e2e-v2:http:resp:{session_id}:{seq}:{method}:{path}");
        aad_vec.as_bytes()
    };
    let ciphertext = aead_encrypt_with_cipher(resp_cipher, &nonce, aad, plaintext)?;
    Ok(E2eSessionResponseEnvelope {
        e2e: E2E_SESSION_VERSION,
        session_id: session_id.to_owned(),
        seq,
        ciphertext: B64_URL.encode(ciphertext),
    })
}

/// Seals an `e2e: 2` session fast-path response bound to `(session_id, seq, method, path)`.
#[allow(dead_code)]
pub fn seal_session_response_envelope(
    resp_key: &[u8; 32],
    session_id: &str,
    seq: u64,
    method: &str,
    path: &str,
    plaintext: &[u8],
) -> Result<E2eSessionResponseEnvelope, E2eError> {
    let cipher = Aes256Gcm::new(resp_key.into());
    seal_session_response_envelope_with_cipher(&cipher, session_id, seq, method, path, plaintext)
}

/// Decrypts the client's `e2eHello` WS frame, returning `(ticket, client_pub_key, shared_static)`.
pub fn open_ws_hello(
    identity: &ServerIdentity,
    wire_text: &str,
) -> Result<(String, PublicKey, Zeroizing<[u8; 32]>), E2eError> {
    let frame: WsE2eHelloFrame = serde_json::from_str(wire_text)
        .map_err(|_| E2eError::new("invalid e2eHello frame"))?;
    if frame.frame_type != "e2eHello" {
        return Err(E2eError::new("expected e2eHello frame"));
    }
    let client_pub_raw = decode_fixed::<32>(&frame.client_pub_key, "clientPubKey")?;
    let nonce = decode_fixed::<12>(&frame.nonce, "nonce")?;
    let ciphertext = decode_b64_url(&frame.ciphertext, "ciphertext")?;

    let client_pub = PublicKey::from(client_pub_raw);
    let shared_static = identity.diffie_hellman_checked(&client_pub)?;

    let mut salt_hello = [0u8; 64];
    salt_hello[..32].copy_from_slice(&client_pub_raw);
    salt_hello[32..].copy_from_slice(identity.public_key_bytes());

    let hello_key = hkdf_derive_32(&shared_static[..], &salt_hello, INFO_WS_HELLO)?;
    let plaintext = aead_decrypt(&hello_key, &nonce, INFO_WS_HELLO, &ciphertext)?;
    let payload: WsE2eHelloPayload = serde_json::from_slice(&plaintext)
        .map_err(|_| E2eError::new("invalid e2eHello payload"))?;
    Ok((payload.ticket, client_pub, shared_static))
}

/// Completes the server side of the 1-RTT WS PFS handshake after ticket validation.
/// Returns `(ready_json, WsE2eSession)`.
pub fn finish_ws_handshake(
    identity: &ServerIdentity,
    client_pub: &PublicKey,
    shared_static: &[u8; 32],
) -> Result<(String, WsE2eSession), E2eError> {
    let mut e_s_raw = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut e_s_raw[..]).map_err(|e| E2eError::new(format!("OS CSPRNG failure: {e}")))?;
    let e_s = StaticSecret::from(*e_s_raw);
    let e_s_pub = PublicKey::from(&e_s);
    let shared_fs_raw = e_s.diffie_hellman(client_pub);
    if !shared_fs_raw.was_contributory() {
        return Err(E2eError::new("non-contributory ephemeral X25519 shared secret"));
    }
    let shared_fs = Zeroizing::new(shared_fs_raw.to_bytes());

    let mut ikm = Zeroizing::new([0u8; 64]);
    ikm[..32].copy_from_slice(shared_static);
    ikm[32..].copy_from_slice(&shared_fs[..]);

    let mut salt_sess = [0u8; 96];
    salt_sess[..32].copy_from_slice(client_pub.as_bytes());
    salt_sess[32..64].copy_from_slice(e_s_pub.as_bytes());
    salt_sess[64..].copy_from_slice(identity.public_key_bytes());

    let k_c2s = hkdf_derive_32(&ikm[..], &salt_sess, INFO_WS_C2S)?;
    let k_s2c = hkdf_derive_32(&ikm[..], &salt_sess, INFO_WS_S2C)?;

    let ready = WsE2eReadyFrame {
        frame_type: "e2eReady",
        server_ephemeral_pub_key: B64_URL.encode(e_s_pub.as_bytes()),
    };
    let ready_json =
        serde_json::to_string(&ready).map_err(|e| E2eError::new(format!("encode e2eReady: {e}")))?;

    Ok((
        ready_json,
        WsE2eSession {
            send_cipher: Aes256Gcm::new((&*k_s2c).into()),
            recv_cipher: Aes256Gcm::new((&*k_c2s).into()),
            send_seq: 0,
            expected_recv_seq: 0,
        },
    ))
}

/// Validates and dispatches a decrypted inner HTTP request against `inner_router`.
/// Runs a decrypted request through the API router. The browser `Origin` of the outer
/// request replaces any `origin` the sealed request names, so handlers that act on the
/// caller's web origin see the one the browser vouched for.
pub async fn dispatch_inner_http(
    inner_router: Router,
    inner: InnerHttpRequest,
    outer_origin: Option<HeaderValue>,
) -> Result<InnerHttpResponse, String> {
    let uri = validate_inner_path(&inner.path)?;
    let method = Method::from_bytes(inner.method.trim().as_bytes())
        .map_err(|_| format!("Invalid HTTP method `{}`.", inner.method))?;
    if method == Method::CONNECT || method == Method::TRACE {
        return Err(format!("HTTP method `{method}` is not allowed inside E2E tunnel."));
    }

    let body_bytes = match (inner.body, inner.body_encoding.unwrap_or(InnerBodyEncoding::Utf8)) {
        (None, _) => Vec::new(),
        (Some(text), InnerBodyEncoding::Utf8) => text.into_bytes(),
        (Some(encoded), InnerBodyEncoding::Base64) => B64_STANDARD
            .decode(encoded.trim())
            .map_err(|_| "Invalid base64 inner request body.".to_owned())?,
    };

    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in inner.headers {
        let lower = name.to_ascii_lowercase();
        if is_hop_by_hop_or_managed_header(&lower) || lower == "host" || lower == "origin" {
            continue;
        }
        let header_name = HeaderName::from_bytes(lower.as_bytes())
            .map_err(|_| format!("Invalid inner header name `{name}`."))?;
        let header_value = HeaderValue::from_str(&value)
            .map_err(|_| format!("Invalid inner header value for `{name}`."))?;
        builder = builder.header(header_name, header_value);
    }

    if let Some(origin) = outer_origin {
        builder = builder.header(axum::http::header::ORIGIN, origin);
    }
    let request = builder
        .body(Body::from(body_bytes))
        .map_err(|e| format!("Failed to construct inner request: {e}"))?;

    let gzip = crate::http_ws::parse_accept_encoding_q(request.headers(), "gzip") > 0.0;
    let response = inner_router
        .oneshot(request)
        .await
        .map_err(|_| "Inner router dispatch failed.".to_owned())?;

    let status: StatusCode = response.status();
    let mut headers = HashMap::new();
    for (name, value) in response.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_or_managed_header(&lower) {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            headers
                .entry(lower)
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(val_str);
                })
                .or_insert_with(|| val_str.to_owned());
        }
    }

    let raw_body = to_bytes(response.into_body(), MAX_E2E_BODY_BYTES)
        .await
        .map_err(|e| format!("Inner response exceeded size limit: {e}"))?;

    // The outer request's Accept-Encoding is unrelated to the encrypted
    // client's capabilities. Keep the original size limit on the plaintext.
    if gzip && raw_body.len() >= 4096 && !headers.contains_key("content-encoding") {
        use tower_http::compression::{Compression, CompressionLevel};
        let data = raw_body.clone();
        let service = tower::service_fn(move |_: Request<()>| {
            std::future::ready(Ok::<_, std::convert::Infallible>(
                axum::http::Response::new(Body::from(data.clone())),
            ))
        });
        let compressed = Compression::new(service)
            .quality(CompressionLevel::Fastest)
            .oneshot(
                Request::builder()
                    .header("accept-encoding", "gzip")
                    .body(())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = to_bytes(
            Body::new(compressed.into_body()),
            MAX_E2E_BODY_BYTES + 65536,
        )
        .await
        .map_err(|err| err.to_string())?;
        if bytes.len().div_ceil(3) * 4 < raw_body.len() {
            headers.insert("content-encoding".into(), "gzip".into());
            return Ok(InnerHttpResponse {
                status: status.as_u16(),
                headers,
                body: B64_STANDARD.encode(bytes),
                body_encoding: InnerBodyEncoding::Base64,
            });
        }
    }

    let (body, body_encoding) = match String::from_utf8(raw_body.into()) {
        Ok(text) => (text, InnerBodyEncoding::Utf8),
        Err(err) => (B64_STANDARD.encode(err.into_bytes()), InnerBodyEncoding::Base64),
    };

    Ok(InnerHttpResponse {
        status: status.as_u16(),
        headers,
        body,
        body_encoding,
    })
}

pub fn validate_inner_path(raw: &str) -> Result<Uri, String> {
    if !raw.starts_with("/api/") {
        return Err("Inner path must start with `/api/`.".to_owned());
    }
    if raw.contains('\\') || raw.contains('#') {
        return Err("Inner path contains disallowed characters.".to_owned());
    }
    let uri: Uri = raw
        .parse()
        .map_err(|_| "Inner path is not a valid URI.".to_owned())?;
    if uri.scheme().is_some() || uri.authority().is_some() {
        return Err("Inner path must be origin-form.".to_owned());
    }
    let path = uri.path();
    if !path.starts_with("/api/") {
        return Err("Inner path must start with `/api/`.".to_owned());
    }
    if path == "/api/e2e" || path.starts_with("/api/e2e/") {
        return Err("Recursive `/api/e2e` dispatch is forbidden.".to_owned());
    }
    if path == "/api/ws" {
        return Err("WebSocket endpoint `/api/ws` is not allowed inside HTTP E2E tunnel.".to_owned());
    }
    if path.split('/').any(|seg| seg == "..") {
        return Err("Inner path must not contain `..` segments.".to_owned());
    }
    Ok(uri)
}

fn is_hop_by_hop_or_managed_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
    )
}

fn hkdf_derive_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> Result<Zeroizing<[u8; 32]>, E2eError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(info, &mut okm[..])
        .map_err(|_| E2eError::new("HKDF expansion failed"))?;
    Ok(okm)
}

fn hkdf_derive_bytes(ikm: &[u8], salt: &[u8], info: &[u8], len: usize) -> Result<Zeroizing<Vec<u8>>, E2eError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = Zeroizing::new(vec![0u8; len]);
    hk.expand(info, &mut okm[..])
        .map_err(|_| E2eError::new("HKDF expansion failed"))?;
    Ok(okm)
}

fn write_u64_decimal(buf: &mut [u8], mut n: u64) -> usize {
    if n == 0 {
        buf[0] = b'0';
        return 1;
    }
    let mut tmp = [0u8; 20];
    let mut i = tmp.len();
    while n > 0 {
        i -= 1;
        tmp[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    let len = tmp.len() - i;
    buf[..len].copy_from_slice(&tmp[i..]);
    len
}

fn format_ws_aad<'a>(buf: &'a mut [u8; 40], prefix: &[u8], seq: u64) -> &'a [u8] {
    let mut pos = prefix.len();
    buf[..pos].copy_from_slice(prefix);
    pos += write_u64_decimal(&mut buf[pos..], seq);
    &buf[..pos]
}

fn format_http_req_aad<'a>(buf: &'a mut [u8; 112], session_id: &str, seq: u64) -> &'a [u8] {
    const PREFIX: &[u8] = b"cgear-e2e-v2:http:req:";
    let mut pos = PREFIX.len();
    buf[..pos].copy_from_slice(PREFIX);
    let sid = session_id.as_bytes();
    buf[pos..pos + sid.len()].copy_from_slice(sid);
    pos += sid.len();
    buf[pos] = b':';
    pos += 1;
    pos += write_u64_decimal(&mut buf[pos..], seq);
    &buf[..pos]
}

fn format_http_resp_aad<'a>(
    buf: &'a mut [u8; 256],
    session_id: &str,
    seq: u64,
    method: &str,
    path: &str,
) -> Option<&'a [u8]> {
    const PREFIX: &[u8] = b"cgear-e2e-v2:http:resp:";
    let mut seq_tmp = [0u8; 20];
    let seq_len = write_u64_decimal(&mut seq_tmp, seq);
    let needed = PREFIX.len() + session_id.len() + 1 + seq_len + 1 + method.len() + 1 + path.len();
    if needed > buf.len() {
        return None;
    }
    let mut pos = 0;
    for chunk in [
        PREFIX,
        session_id.as_bytes(),
        b":",
        &seq_tmp[..seq_len],
        b":",
        method.as_bytes(),
        b":",
        path.as_bytes(),
    ] {
        buf[pos..pos + chunk.len()].copy_from_slice(chunk);
        pos += chunk.len();
    }
    Some(&buf[..pos])
}

fn aead_encrypt_with_cipher(
    cipher: &Aes256Gcm,
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    cipher
        .encrypt(
            &Nonce::from(*nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| E2eError::new("AEAD encryption failed"))
}

fn aead_decrypt_with_cipher(
    cipher: &Aes256Gcm,
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    cipher
        .decrypt(
            &Nonce::from(*nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| E2eError::new("AEAD decryption failed"))
}

fn aead_encrypt(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    let cipher = Aes256Gcm::new(key.into());
    aead_encrypt_with_cipher(&cipher, nonce, aad, plaintext)
}

fn aead_decrypt(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    let cipher = Aes256Gcm::new(key.into());
    aead_decrypt_with_cipher(&cipher, nonce, aad, ciphertext)
}

fn seq_to_nonce(seq: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[4..12].copy_from_slice(&seq.to_be_bytes());
    nonce
}

fn decode_b64_url(input: &str, label: &str) -> Result<Vec<u8>, E2eError> {
    B64_URL
        .decode(input.trim())
        .map_err(|_| E2eError::new(format!("invalid base64url in {label}")))
}

fn decode_fixed<const N: usize>(input: &str, label: &str) -> Result<[u8; N], E2eError> {
    let bytes = decode_b64_url(input, label)?;
    bytes
        .try_into()
        .map_err(|_| E2eError::new(format!("{label} must be exactly {N} bytes")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn inner_gzip_is_negotiated_and_only_used_for_large_savings() {
        let router = Router::new()
            .route(
                "/api/large",
                axum::routing::get(|| async { "payload".repeat(5000) }),
            )
            .route("/api/small", axum::routing::get(|| async { "small" }));
        for (path, encoding, gzip) in [
            ("/api/large", "gzip", true),
            ("/api/large", "gzip;q=0, *;q=1", false),
            ("/api/large", "identity", false),
            ("/api/small", "gzip", false),
        ] {
            let req = InnerHttpRequest {
                method: "GET".into(),
                path: path.into(),
                headers: HashMap::from([("Accept-Encoding".into(), encoding.into())]),
                body: None,
                body_encoding: None,
            };
            let response = dispatch_inner_http(router.clone(), req, None)
                .await
                .unwrap();
            assert_eq!(response.headers.contains_key("content-encoding"), gzip);
            if gzip {
                assert_eq!(response.body_encoding, InnerBodyEncoding::Base64);
                let bytes = B64_STANDARD.decode(response.body).unwrap();
                assert!(bytes.starts_with(&[0x1f, 0x8b]));
                assert_eq!(
                    crate::peer_http::gzip::decode(&bytes).unwrap(),
                    "payload".repeat(5000).as_bytes()
                );
                assert!(bytes.len() < 4096);
            } else {
                assert_eq!(response.body_encoding, InnerBodyEncoding::Utf8);
            }
        }
    }

    fn key(id: u8) -> [u8; 44] {
        [id; 44]
    }

    #[test]
    fn replay_cache_rejects_duplicates_and_expires_by_ttl() {
        let cache = E2eReplayCache::new(Duration::from_millis(40), 4);
        assert!(cache.check_and_insert(key(1)));
        assert!(!cache.check_and_insert(key(1)));

        std::thread::sleep(Duration::from_millis(55));
        assert!(cache.check_and_insert(key(1)));
        assert!(!cache.check_and_insert(key(1)));
    }

    #[test]
    fn replay_cache_evicts_expired_before_oldest_live() {
        let cache = E2eReplayCache::new(Duration::from_millis(50), 2);
        assert!(cache.check_and_insert(key(1)));
        std::thread::sleep(Duration::from_millis(60));
        assert!(cache.check_and_insert(key(2)));
        assert!(cache.check_and_insert(key(3)));

        // key(1) expired and was evicted before inserting key(3); key(2) and key(3) remain.
        assert!(!cache.check_and_insert(key(2)));
        assert!(!cache.check_and_insert(key(3)));

        // Capacity is full with live entries; inserting key(4) evicts oldest live entry (key(2)).
        assert!(cache.check_and_insert(key(4)));
        assert!(!cache.check_and_insert(key(3)));
        assert!(!cache.check_and_insert(key(4)));
        assert!(cache.check_and_insert(key(2)));
    }

    #[test]
    fn session_replay_window_allows_out_of_order_and_rejects_duplicates_and_old_seqs() {
        let mut win = SeqReplayWindow::default();
        assert!(win.record(0));
        assert!(!win.record(0));

        // Out-of-order within window accepted once each.
        assert!(win.record(5));
        assert!(win.record(3));
        assert!(win.record(1));
        assert!(!win.record(3));
        assert!(!win.record(5));

        // Jump ahead by 128+: older entries fall outside the window.
        assert!(win.record(200));
        assert!(!win.record(72)); // 200 - 72 == 128
        assert!(win.record(73)); // 200 - 73 == 127 (inside window)
        assert!(!win.record(73));
    }

    #[test]
    fn session_store_enforces_expiry_max_uses_and_tamper_does_not_advance_window() {
        let store = HttpE2eSessionStore::new(Duration::from_millis(40), 3, 2);
        let req_key = Zeroizing::new([7u8; 32]);
        let resp_key = Zeroizing::new([9u8; 32]);
        store.insert("sid-1".to_owned(), req_key.clone(), resp_key.clone());

        // Tampered ciphertext must not consume sequence 0.
        let err = open_session_request_envelope(&store, "sid-1", 0, "AAAA").err().expect("error");
        assert!(matches!(err, HttpE2eSessionError::DecryptFailed(_)));

        // Valid request with seq=0 succeeds right after failed tamper.
        let aad0 = b"cgear-e2e-v2:http:req:sid-1:0";
        let ct0 = aead_encrypt(&req_key, &seq_to_nonce(0), aad0, b"hello").unwrap();
        let opened = open_session_request_envelope(&store, "sid-1", 0, &B64_URL.encode(&ct0)).ok().expect("opened");
        assert_eq!(opened.plaintext, b"hello");

        // Replaying seq=0 is rejected.
        let replay = open_session_request_envelope(&store, "sid-1", 0, &B64_URL.encode(&ct0)).err().expect("replay");
        assert_eq!(replay, HttpE2eSessionError::ReplayDetected);

        // Two more valid requests reach max_uses == 3; fourth expires the session.
        for seq in [1u64, 2] {
            let aad = format!("cgear-e2e-v2:http:req:sid-1:{seq}");
            let ct = aead_encrypt(&req_key, &seq_to_nonce(seq), aad.as_bytes(), b"ok").unwrap();
            assert!(open_session_request_envelope(&store, "sid-1", seq, &B64_URL.encode(&ct)).is_ok());
        }
        let exhausted = open_session_request_envelope(&store, "sid-1", 2, &B64_URL.encode(&ct0)).err().expect("exhausted");
        assert_eq!(exhausted, HttpE2eSessionError::ExpiredSession);

        // TTL expiration.
        store.insert("sid-ttl".to_owned(), req_key, resp_key);
        std::thread::sleep(Duration::from_millis(55));
        let expired = open_session_request_envelope(&store, "sid-ttl", 0, &B64_URL.encode(&ct0)).err().expect("expired");
        assert_eq!(expired, HttpE2eSessionError::ExpiredSession);
    }

    #[test]
    fn session_store_evicts_oldest_when_full() {
        let store = HttpE2eSessionStore::new(Duration::from_secs(60), 10, 2);
        store.insert("s1".to_owned(), Zeroizing::new([1u8; 32]), Zeroizing::new([2u8; 32]));
        store.insert("s2".to_owned(), Zeroizing::new([3u8; 32]), Zeroizing::new([4u8; 32]));
        store.insert("s3".to_owned(), Zeroizing::new([5u8; 32]), Zeroizing::new([6u8; 32]));

        assert_eq!(
            store.snapshot_ciphers("s1", 0).unwrap_err(),
            HttpE2eSessionError::UnknownSession
        );
        assert!(store.snapshot_ciphers("s2", 0).is_ok());
        assert!(store.snapshot_ciphers("s3", 0).is_ok());
    }

    #[test]
    fn stack_formatted_aads_match_wire_format_and_fallback() {
        for seq in [0_u64, 7, 42, 1_234_567_890, u64::MAX] {
            let mut ws_buf = [0u8; 40];
            assert_eq!(
                format_ws_aad(&mut ws_buf, b"cgear-e2e-v1:ws:s2c:", seq),
                format!("cgear-e2e-v1:ws:s2c:{seq}").as_bytes()
            );
            assert_eq!(
                format_ws_aad(&mut ws_buf, b"cgear-e2e-v1:ws:c2s:", seq),
                format!("cgear-e2e-v1:ws:c2s:{seq}").as_bytes()
            );
            let mut req_buf = [0u8; 112];
            let sid = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
            assert_eq!(
                format_http_req_aad(&mut req_buf, sid, seq),
                format!("cgear-e2e-v2:http:req:{sid}:{seq}").as_bytes()
            );
            let mut resp_buf = [0u8; 256];
            assert_eq!(
                format_http_resp_aad(&mut resp_buf, sid, seq, "GET", "/api/threads"),
                Some(format!("cgear-e2e-v2:http:resp:{sid}:{seq}:GET:/api/threads").as_bytes())
            );
        }
        let mut resp_buf = [0u8; 256];
        let long_path = format!("/api/{}", "a".repeat(300));
        assert_eq!(
            format_http_resp_aad(&mut resp_buf, "sid", 1, "POST", &long_path),
            None
        );
    }

    #[test]
    fn ws_and_http_session_ciphers_roundtrip_multiple_frames() {
        let send_key = Zeroizing::new([0x11_u8; 32]);
        let recv_key = Zeroizing::new([0x22_u8; 32]);
        let mut server = WsE2eSession {
            send_cipher: Aes256Gcm::new((&*send_key).into()),
            recv_cipher: Aes256Gcm::new((&*recv_key).into()),
            send_seq: 0,
            expected_recv_seq: 0,
        };
        let mut client_recv_seq = 0_u64;
        for msg in ["first", "second", "third payload with utf8 你好"] {
            let wire = server.encrypt_server_text(msg).expect("encrypt s2c");
            let parsed: WsE2eDataFrame = serde_json::from_str(&wire).expect("frame json");
            assert_eq!(parsed.seq, client_recv_seq);
            let ct = decode_b64_url(&parsed.ciphertext, "ct").expect("b64");
            let aad = format!("cgear-e2e-v1:ws:s2c:{client_recv_seq}");
            let pt = aead_decrypt(&send_key, &seq_to_nonce(client_recv_seq), aad.as_bytes(), &ct)
                .expect("decrypt s2c");
            assert_eq!(String::from_utf8(pt).unwrap(), msg);

            let c2s_aad = format!("cgear-e2e-v1:ws:c2s:{client_recv_seq}");
            let c2s_ct = aead_encrypt(
                &recv_key,
                &seq_to_nonce(client_recv_seq),
                c2s_aad.as_bytes(),
                msg.as_bytes(),
            )
            .expect("encrypt c2s");
            let c2s_wire = serde_json::to_string(&WsE2eDataFrame {
                frame_type: "e2e".to_owned(),
                seq: client_recv_seq,
                ciphertext: B64_URL.encode(c2s_ct),
            })
            .unwrap();
            assert_eq!(server.decrypt_client_text(&c2s_wire).unwrap(), msg);
            client_recv_seq += 1;
        }
    }
}
