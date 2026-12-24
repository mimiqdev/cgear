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
pub const MAX_E2E_BODY_BYTES: usize = 64 * 1024 * 1024;

pub const INFO_PAIRING_REQ: &[u8] = b"cgear-e2e-v1:pairing:req";
pub const INFO_PAIRING_RESP: &[u8] = b"cgear-e2e-v1:pairing:resp";
pub const INFO_HTTP_REQ: &[u8] = b"cgear-e2e-v1:http:req";
pub const INFO_HTTP_RESP: &[u8] = b"cgear-e2e-v1:http:resp";
pub const INFO_WS_HELLO: &[u8] = b"cgear-e2e-v1:ws:hello";
pub const INFO_WS_C2S: &[u8] = b"cgear-e2e-v1:ws:c2s";
pub const INFO_WS_S2C: &[u8] = b"cgear-e2e-v1:ws:s2c";

pub const WS_CLOSE_E2E_ERROR: u16 = 4400;
pub const WS_CLOSE_INVALID_TICKET: u16 = 4401;
pub const WS_CLOSE_TICKET_EXPIRED: u16 = 4408;

pub const E2E_REPLAY_TTL: Duration = Duration::from_secs(10 * 60);
pub const E2E_REPLAY_MAX_ENTRIES: usize = 16_384;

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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eResponseEnvelope {
    pub e2e: u8,
    pub nonce: String,
    pub ciphertext: String,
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
    send_key: Zeroizing<[u8; 32]>,
    recv_key: Zeroizing<[u8; 32]>,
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
        let aad = format!("cgear-e2e-v1:ws:s2c:{seq}");
        let ct = aead_encrypt(&self.send_key, &nonce, aad.as_bytes(), plaintext.as_bytes())?;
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
        let aad = format!("cgear-e2e-v1:ws:c2s:{}", frame.seq);
        let pt = aead_decrypt(&self.recv_key, &nonce, aad.as_bytes(), &ct)?;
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
}

/// Opens a stateless encrypted request envelope (pairing or HTTP tunnel) and returns
/// the decrypted plaintext, response key, and decoded replay cache key.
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

    let mut replay_key = [0u8; 44];
    replay_key[..32].copy_from_slice(&client_pub_raw);
    replay_key[32..].copy_from_slice(&nonce);

    Ok(OpenedRequestEnvelope {
        plaintext,
        resp_key,
        replay_key,
    })
}

/// Seals a stateless encrypted response envelope using a fresh OS-CSPRNG 12-byte nonce.
pub fn seal_response_envelope(
    resp_key: &[u8; 32],
    resp_info: &[u8],
    plaintext: &[u8],
) -> Result<E2eResponseEnvelope, E2eError> {
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| E2eError::new(format!("OS CSPRNG failure: {e}")))?;
    let ciphertext = aead_encrypt(resp_key, &nonce, resp_info, plaintext)?;
    Ok(E2eResponseEnvelope {
        e2e: E2E_VERSION,
        nonce: B64_URL.encode(nonce),
        ciphertext: B64_URL.encode(ciphertext),
    })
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
            send_key: k_s2c,
            recv_key: k_c2s,
            send_seq: 0,
            expected_recv_seq: 0,
        },
    ))
}

/// Validates and dispatches a decrypted inner HTTP request against `inner_router`.
pub async fn dispatch_inner_http(
    inner_router: Router,
    inner: InnerHttpRequest,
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
        if is_hop_by_hop_or_managed_header(&lower) || lower == "host" {
            continue;
        }
        let header_name = HeaderName::from_bytes(lower.as_bytes())
            .map_err(|_| format!("Invalid inner header name `{name}`."))?;
        let header_value = HeaderValue::from_str(&value)
            .map_err(|_| format!("Invalid inner header value for `{name}`."))?;
        builder = builder.header(header_name, header_value);
    }

    let request = builder
        .body(Body::from(body_bytes))
        .map_err(|e| format!("Failed to construct inner request: {e}"))?;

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

    let (body, body_encoding) = match String::from_utf8(raw_body.to_vec()) {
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

fn aead_encrypt(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    let cipher = Aes256Gcm::new(key.into());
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

fn aead_decrypt(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, E2eError> {
    let cipher = Aes256Gcm::new(key.into());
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
}
