//! Cross-origin access for web clients served by another host.
//!
//! A web client served by host A can pair with host B directly by presenting a valid single-use
//! pairing code to `POST /api/pairing/exchange`. Once paired (or once an active peer link vouches
//! for A's origin via `POST /api/peer/client-pairing`), B records the origin against that session
//! and answers `/api/*` CORS for it while at least one associated session remains active and
//! unexpired. Every API call needs a bearer token (or a single-use pairing code), so B never
//! allows credentials and never answers with a wildcard.

use std::collections::HashMap;
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::extract::{Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD, HOST, ORIGIN, VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use cgear_contracts::{IsoDateTime, SessionId};
use cgear_core::{Database, Orchestrator};
use rusqlite::params;

use crate::auth::is_expired;
use crate::http_ws::AppState;

const CORS_CACHE_SOFT_TTL: Duration = Duration::from_secs(5);
const CORS_CACHE_MAX_ORIGINS: usize = 512;

static CORS_EPOCH: AtomicU64 = AtomicU64::new(1);

#[inline]
pub(crate) fn cors_epoch() -> u64 {
    CORS_EPOCH.load(Ordering::Acquire)
}

#[inline]
pub(crate) fn bump_cors_epoch() {
    CORS_EPOCH.fetch_add(1, Ordering::Release);
}

struct CachedOrigin {
    expiries: Vec<String>,
    checked_at: Instant,
}

struct CorsOriginCacheInner {
    epoch: u64,
    origins: HashMap<String, CachedOrigin>,
}

/// In-memory cache of trusted web origins invalidated immediately on origin/session mutations.
pub struct CorsOriginCache {
    inner: RwLock<CorsOriginCacheInner>,
}

impl Default for CorsOriginCache {
    fn default() -> Self {
        Self::new()
    }
}

impl CorsOriginCache {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(CorsOriginCacheInner {
                epoch: cors_epoch(),
                origins: HashMap::new(),
            }),
        }
    }

    pub fn clear(&self) {
        let mut inner = self.inner.write().expect("cors cache rwlock poisoned");
        inner.origins.clear();
        inner.epoch = cors_epoch();
    }

    pub fn is_trusted_web_origin(
        &self,
        orchestrator: &Orchestrator,
        origin: &str,
    ) -> rusqlite::Result<bool> {
        let current_epoch = cors_epoch();
        let now_instant = Instant::now();
        let now_iso = IsoDateTime::now();

        {
            let inner = self.inner.read().expect("cors cache rwlock poisoned");
            if inner.epoch == current_epoch
                && let Some(entry) = inner.origins.get(origin)
                && now_instant.duration_since(entry.checked_at) < CORS_CACHE_SOFT_TTL
            {
                return Ok(entry
                    .expiries
                    .iter()
                    .any(|exp| !is_expired(exp, now_iso.as_str())));
            }
        }

        let expiries = orchestrator
            .with_read_connection(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT s.expires_at FROM trusted_web_origins o
                     JOIN auth_sessions s ON s.session_id = o.session_id
                     WHERE o.origin = ?1 AND s.revoked_at IS NULL",
                )?;
                let rows = stmt
                    .query_map(params![origin], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(err.into()))?;
        let allowed = expiries.iter().any(|exp| !is_expired(exp, now_iso.as_str()));

        let post_read_epoch = cors_epoch();
        let mut inner = self.inner.write().expect("cors cache rwlock poisoned");
        if inner.epoch != post_read_epoch {
            inner.epoch = post_read_epoch;
            inner.origins.clear();
        }
        if post_read_epoch == current_epoch {
            if inner.origins.len() >= CORS_CACHE_MAX_ORIGINS {
                inner
                    .origins
                    .retain(|_, entry| now_instant.duration_since(entry.checked_at) < CORS_CACHE_SOFT_TTL);
                if inner.origins.len() >= CORS_CACHE_MAX_ORIGINS {
                    inner.origins.clear();
                }
            }
            inner.origins.insert(
                origin.to_owned(),
                CachedOrigin {
                    expiries,
                    checked_at: now_instant,
                },
            );
        }
        Ok(allowed)
    }
}

/// The methods and request headers the C-Gear web client sends to a host's `/api/*` routes.
const ALLOWED_METHODS: &str = "GET, POST, PUT, PATCH, DELETE";
const ALLOWED_HEADERS: &str = "authorization, content-type, accept";
const PAIRING_EXCHANGE_PATH: &str = "/api/pairing/exchange";
const PAIRING_ALLOWED_METHODS: &str = "POST";
const PAIRING_ALLOWED_HEADERS: &str = "content-type, accept";
const PREFLIGHT_MAX_AGE_SECS: &str = "600";
const REQUEST_PRIVATE_NETWORK: &str = "access-control-request-private-network";
const ALLOW_PRIVATE_NETWORK: &str = "access-control-allow-private-network";

/// Returns the canonical form of a browser `Origin` (`http(s)://host[:port]`, lowercase), or
/// `None` for anything else, including `null` and non-web schemes such as a desktop shell's.
pub fn normalize_web_origin(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    let authority = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    if authority.is_empty()
        || authority.len() > 255
        || authority.contains(['/', '?', '#', '@', ' ', '\\'])
    {
        return None;
    }
    let (host, port) = match authority.strip_prefix('[') {
        Some(rest) => {
            let (host, after) = rest.split_once(']')?;
            let port = match after {
                "" => None,
                after => Some(after.strip_prefix(':')?),
            };
            (host, port)
        }
        None => match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        },
    };
    let port_ok = port.is_none_or(|port| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
    });
    (!host.is_empty() && port_ok).then_some(lower)
}

/// The `Origin` a browser sent with this request, when it names a web page.
pub fn request_web_origin(headers: &HeaderMap) -> Option<String> {
    headers
        .get(ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(normalize_web_origin)
}

/// Records that the session holding `session_id` (either a paired web client session or a
/// peer link vouching for a client) trusts `origin`.
pub fn record_trusted_web_origin(
    db: &Database,
    session_id: &SessionId,
    origin: &str,
) -> rusqlite::Result<()> {
    db.connection().execute(
        "INSERT OR IGNORE INTO trusted_web_origins (session_id, origin, created_at)
         VALUES (?1, ?2, ?3)",
        params![session_id.as_str(), origin, IsoDateTime::now().as_str()],
    )?;
    bump_cors_epoch();
    Ok(())
}

/// Whether an active, unexpired session trusts `origin`.
pub fn is_trusted_web_origin(db: &Database, origin: &str) -> rusqlite::Result<bool> {
    let mut stmt = db.connection().prepare_cached(
        "SELECT s.expires_at FROM trusted_web_origins o
         JOIN auth_sessions s ON s.session_id = o.session_id
         WHERE o.origin = ?1 AND s.revoked_at IS NULL",
    )?;
    let now = IsoDateTime::now();
    let expiries = stmt
        .query_map(params![origin], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(expiries.iter().any(|expires_at| !is_expired(expires_at, now.as_str())))
}

pub(crate) fn is_same_origin(origin: &str, headers: &HeaderMap) -> bool {
    let authority = origin.split_once("://").map_or("", |(_, rest)| rest);
    headers
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| host.eq_ignore_ascii_case(authority))
}

fn preflight_response(
    allow_origin: HeaderValue,
    allow_methods: &'static str,
    allow_headers: &'static str,
    request_headers: &HeaderMap,
) -> Response {
    let wants_private_network = request_headers
        .get(REQUEST_PRIVATE_NETWORK)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"true"));
    let mut response = StatusCode::NO_CONTENT.into_response();
    let headers = response.headers_mut();
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin);
    headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static(allow_methods));
    headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(allow_headers));
    headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static(PREFLIGHT_MAX_AGE_SECS));
    if wants_private_network {
        headers.insert(ALLOW_PRIVATE_NETWORK, HeaderValue::from_static("true"));
    }
    headers.append(VARY, HeaderValue::from_static("origin"));
    response
}

/// Answers CORS for `/api/*` when the request comes from a trusted cross-origin web client,
/// and for `POST /api/pairing/exchange` (plus its preflight) so any web client with a valid
/// single-use pairing code can pair directly. Other untrusted requests pass through unchanged.
pub async fn apply(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if !request.uri().path().starts_with("/api/") {
        return next.run(request).await;
    }
    let Some(origin) = request_web_origin(request.headers()) else {
        return next.run(request).await;
    };
    if is_same_origin(&origin, request.headers()) {
        return next.run(request).await;
    }
    let allow_origin = HeaderValue::from_str(&origin).expect("normalized origin is a valid header");
    let is_preflight = request.method() == Method::OPTIONS
        && request.headers().contains_key(ACCESS_CONTROL_REQUEST_METHOD);
    let trusted = state
        .cors_cache
        .is_trusted_web_origin(&state.orchestrator, &origin)
        .unwrap_or_else(|err| {
            tracing::warn!("could not check web origin {origin}: {err}");
            false
        });
    if !trusted {
        if request.uri().path() != PAIRING_EXCHANGE_PATH {
            return next.run(request).await;
        }
        if is_preflight {
            let wants_post = request
                .headers()
                .get(ACCESS_CONTROL_REQUEST_METHOD)
                .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"POST"));
            if !wants_post {
                return next.run(request).await;
            }
            return preflight_response(
                allow_origin,
                PAIRING_ALLOWED_METHODS,
                PAIRING_ALLOWED_HEADERS,
                request.headers(),
            );
        }
        if request.method() != Method::POST {
            return next.run(request).await;
        }
        let mut response = next.run(request).await;
        let headers = response.headers_mut();
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin);
        headers.append(VARY, HeaderValue::from_static("origin"));
        return response;
    }
    if is_preflight {
        return preflight_response(
            allow_origin,
            ALLOWED_METHODS,
            ALLOWED_HEADERS,
            request.headers(),
        );
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin);
    headers.append(VARY, HeaderValue::from_static("origin"));
    response
}

#[cfg(test)]
mod tests {
    use super::normalize_web_origin;

    #[test]
    fn normalizes_only_web_origins() {
        assert_eq!(
            normalize_web_origin("HTTP://Host-A.local:17401").as_deref(),
            Some("http://host-a.local:17401")
        );
        assert_eq!(normalize_web_origin("https://[fd00::1]:443").as_deref(), Some("https://[fd00::1]:443"));
        assert_eq!(normalize_web_origin("https://[fd00::1]").as_deref(), Some("https://[fd00::1]"));
        for rejected in [
            "null",
            "nsh://app",
            "http://",
            "http://a.local/",
            "http://a.local:17401/path",
            "http://user@a.local",
            "http://a.local:port",
            "http://a.local:",
            "http://fd00::1",
            "http://[fd00::1",
        ] {
            assert_eq!(normalize_web_origin(rejected), None, "{rejected}");
        }
    }

    #[test]
    fn cors_origin_cache_invalidates_on_record_and_revoke() {
        use super::{CorsOriginCache, record_trusted_web_origin};
        use crate::auth::{
            DEFAULT_INVITE_TTL_SECS, create_invite, default_scopes, exchange_invite, revoke_session,
        };
        use cgear_contracts::{
            EnvironmentDescriptor, EnvironmentId, PairingExchangeRequest, RuntimeMode,
        };
        use cgear_core::{Database, Orchestrator, OrchestratorConfig};

        let db = Database::open_in_memory().expect("in-memory db");
        let orch = Orchestrator::new(db, OrchestratorConfig::default());
        let cache = CorsOriginCache::new();
        let origin = "http://client-a.local:17401";

        assert!(!cache.is_trusted_web_origin(&orch, origin).expect("miss false"));

        let session_id = {
            let mut db = orch.db().lock().expect("db lock");
            let invite = create_invite(
                &mut db,
                Some("web".to_owned()),
                default_scopes(),
                RuntimeMode::FullAccess,
                DEFAULT_INVITE_TTL_SECS,
            )
            .expect("invite");
            let env = EnvironmentDescriptor {
                environment_id: EnvironmentId::new("env_cors"),
                name: "Test".to_owned(),
                version: "0.1.0".to_owned(),
                protocol_version: 1,
                listen_addr: "127.0.0.1:0".to_owned(),
                requires_pairing: true,
                server_public_key: None,
                providers: Vec::new(),
            };
            let exchanged = exchange_invite(
                &mut db,
                &PairingExchangeRequest {
                    code: invite.code,
                    device_label: "web".to_owned(),
                    device_os: Some("linux".to_owned()),
                    device_type: Some("web".to_owned()),
                },
                env,
            )
            .expect("exchange");
            record_trusted_web_origin(&db, &exchanged.session_id, origin).expect("record");
            exchanged.session_id
        };

        assert!(cache.is_trusted_web_origin(&orch, origin).expect("trusted after record"));
        // Cached hit stays trusted.
        assert!(cache.is_trusted_web_origin(&orch, origin).expect("cached hit"));

        {
            let db = orch.db().lock().expect("db lock");
            assert!(revoke_session(&db, &session_id).expect("revoke"));
        }
        assert!(!cache.is_trusted_web_origin(&orch, origin).expect("revoked immediately"));
    }
}
