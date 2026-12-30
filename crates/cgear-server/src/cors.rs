//! Cross-origin access for web clients served by a linking host.
//!
//! A web client served by host A can reach host B directly only when B answers CORS for A's
//! origin. B trusts exactly the origins its active peer links vouched for when they asked for a
//! client pairing code (`POST /api/peer/client-pairing`), and stops trusting an origin once
//! every link that vouched for it is revoked or expired. Every API call needs a bearer token,
//! so B never allows credentials and never answers with a wildcard.

use axum::extract::{Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD, HOST, ORIGIN, VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use cgear_contracts::{IsoDateTime, SessionId};
use cgear_core::Database;
use rusqlite::params;

use crate::auth::{PEER_SERVER_DEVICE_TYPE, is_expired};
use crate::http_ws::AppState;

/// The methods and request headers the C-Gear web client sends to a host's `/api/*` routes.
const ALLOWED_METHODS: &str = "GET, POST, PUT, PATCH, DELETE";
const ALLOWED_HEADERS: &str = "authorization, content-type, accept";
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

/// Records that the peer link holding `session_id` vouches for `origin`.
pub fn record_link_web_origin(
    db: &Database,
    session_id: &SessionId,
    origin: &str,
) -> rusqlite::Result<()> {
    db.connection().execute(
        "INSERT OR IGNORE INTO peer_link_web_origins (session_id, origin, created_at)
         VALUES (?1, ?2, ?3)",
        params![session_id.as_str(), origin, IsoDateTime::now().as_str()],
    )?;
    Ok(())
}

/// Whether an active, unexpired peer link vouches for `origin`.
pub fn is_trusted_web_origin(db: &Database, origin: &str) -> rusqlite::Result<bool> {
    let mut stmt = db.connection().prepare_cached(
        "SELECT s.expires_at FROM peer_link_web_origins o
         JOIN auth_sessions s ON s.session_id = o.session_id
         WHERE o.origin = ?1 AND s.revoked_at IS NULL AND s.device_type = ?2",
    )?;
    let now = IsoDateTime::now();
    let expiries = stmt
        .query_map(params![origin, PEER_SERVER_DEVICE_TYPE], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(expiries.iter().any(|expires_at| !is_expired(expires_at, now.as_str())))
}

fn is_same_origin(origin: &str, headers: &HeaderMap) -> bool {
    let authority = origin.split_once("://").map_or("", |(_, rest)| rest);
    headers
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| host.eq_ignore_ascii_case(authority))
}

/// Answers CORS for `/api/*` when the request comes from a trusted cross-origin web client.
/// Other requests pass through unchanged, so the browser keeps blocking untrusted origins.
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
    let trusted = is_trusted_web_origin(&state.db(), &origin).unwrap_or_else(|err| {
        tracing::warn!("could not check web origin {origin}: {err}");
        false
    });
    if !trusted {
        return next.run(request).await;
    }
    let allow_origin = HeaderValue::from_str(&origin).expect("normalized origin is a valid header");
    let is_preflight = request.method() == Method::OPTIONS
        && request.headers().contains_key(ACCESS_CONTROL_REQUEST_METHOD);
    if is_preflight {
        let wants_private_network = request
            .headers()
            .get(REQUEST_PRIVATE_NETWORK)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"true"));
        let mut response = StatusCode::NO_CONTENT.into_response();
        let headers = response.headers_mut();
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin);
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static(ALLOWED_METHODS));
        headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(ALLOWED_HEADERS));
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static(PREFLIGHT_MAX_AGE_SECS));
        if wants_private_network {
            headers.insert(ALLOW_PRIVATE_NETWORK, HeaderValue::from_static("true"));
        }
        headers.append(VARY, HeaderValue::from_static("origin"));
        return response;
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
}
