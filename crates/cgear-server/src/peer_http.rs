//! Minimal async HTTP/1.1 client for server-to-server peer calls.
//!
//! Uses `tokio::net::TcpStream` directly so `cgear-server` compiles offline with
//! zero new crate downloads beyond the workspace lockfile. Refuses `https://`
//! cleanly instead of ever downgrading to plaintext.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub(crate) mod gzip;

const MAX_RESPONSE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug)]
struct Idle {
    authority: String,
    since: Instant,
    socket: TcpStream,
}

#[derive(Debug, Clone, Default)]
struct Pool(Arc<Mutex<Vec<Idle>>>);

impl Pool {
    fn take(&self, authority: &str) -> Option<TcpStream> {
        let mut idle = self.0.lock().unwrap();
        idle.retain(|entry| entry.since.elapsed() < Duration::from_secs(30));
        while let Some(index) = idle.iter().rposition(|entry| entry.authority == authority) {
            let socket = idle.swap_remove(index).socket;
            // An idle HTTP socket has no unread bytes. Discard FINs and any
            // surplus response data before sending another request.
            if socket
                .try_read(&mut [0])
                .is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock)
            {
                return Some(socket);
            }
        }
        None
    }

    fn put(&self, authority: String, socket: TcpStream) {
        let mut idle = self.0.lock().unwrap();
        if idle.len() < 32 {
            idle.push(Idle {
                authority,
                since: Instant::now(),
                socket,
            });
        }
    }
}

#[derive(Debug, Clone)]
pub struct PeerHttpClient {
    pool: Pool,
    default_timeout: Duration,
}

impl Default for PeerHttpClient {
    fn default() -> Self {
        Self::new(Duration::from_secs(30))
    }
}

impl PeerHttpClient {
    pub fn new(default_timeout: Duration) -> Self {
        Self {
            default_timeout,
            pool: Pool::default(),
        }
    }

    pub fn request(&self, method: &str, url: &str) -> PeerRequestBuilder {
        PeerRequestBuilder {
            pool: self.pool.clone(),
            method: method.to_owned(),
            url: url.to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
            timeout: self.default_timeout,
        }
    }

    pub fn get(&self, url: &str) -> PeerRequestBuilder {
        self.request("GET", url)
    }

    pub fn post(&self, url: &str) -> PeerRequestBuilder {
        self.request("POST", url)
    }

    pub fn delete(&self, url: &str) -> PeerRequestBuilder {
        self.request("DELETE", url)
    }
}

pub struct PeerRequestBuilder {
    pool: Pool,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    timeout: Duration,
}

impl PeerRequestBuilder {
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    pub fn bearer_auth(self, token: &str) -> Self {
        self.header("Authorization", &format!("Bearer {token}"))
    }

    pub fn json<T: Serialize + ?Sized>(mut self, value: &T) -> Self {
        self.body = serde_json::to_vec(value).unwrap_or_default();
        self.headers
            .push(("Content-Type".to_owned(), "application/json".to_owned()));
        self
    }

    pub async fn send(self) -> Result<PeerHttpResponse> {
        let timeout = self.timeout;
        tokio::time::timeout(timeout, self.send_inner())
            .await
            .with_context(|| format!("HTTP request timed out after {}s", timeout.as_secs()))?
    }

    async fn send_inner(self) -> Result<PeerHttpResponse> {
        let parsed = parse_http_url(&self.url)?;
        let host_header = if parsed.host.contains(':') {
            format!("[{}]:{}", parsed.host, parsed.port)
        } else {
            format!("{}:{}", parsed.host, parsed.port)
        };

        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\nAccept-Encoding: gzip\r\n",
            self.method, parsed.path_and_query
        );
        for (name, value) in &self.headers {
            head.push_str(name);
            head.push_str(": ");
            head.push_str(value);
            head.push_str("\r\n");
        }
        if !self.body.is_empty() || self.method == "POST" {
            head.push_str(&format!("Content-Length: {}\r\n", self.body.len()));
        }
        head.push_str("\r\n");

        let mut pooled = self.pool.take(&host_header);
        let (mut reader, status_line) = loop {
            let reused = pooled.is_some();
            let socket = match pooled.take() {
                Some(stream) => stream,
                None => {
                    let stream = TcpStream::connect((parsed.host.as_str(), parsed.port))
                        .await
                        .with_context(|| format!("failed to connect to {host_header}"))?;
                    stream.set_nodelay(true)?;
                    stream
                }
            };
            let mut reader = BufReader::new(socket);
            let mut status = String::new();
            let result = async {
                reader.write_all(head.as_bytes()).await?;
                reader.write_all(&self.body).await?;
                reader.read_line(&mut status).await
            }
            .await;
            // A peer may close an idle socket just as we check it out. Never
            // retry a mutation after bytes could have reached the peer.
            if reused && self.method == "GET" && status.is_empty() {
                continue;
            }
            result?;
            break (reader, status);
        };
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .with_context(|| format!("malformed HTTP status line: {}", status_line.trim()))?;

        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        let mut gzip = false;
        let mut reusable = status_line.starts_with("HTTP/1.1 ");
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await?;
            if n == 0 {
                bail!("peer closed during HTTP headers");
            }
            if line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if name.eq_ignore_ascii_case("connection") {
                    reusable &= !value
                        .split(',')
                        .any(|token| token.trim().eq_ignore_ascii_case("close"));
                } else if name.eq_ignore_ascii_case("content-encoding") {
                    gzip = value.eq_ignore_ascii_case("gzip");
                } else if name.eq_ignore_ascii_case("content-length") {
                    content_length = value.parse::<usize>().ok();
                } else if name.eq_ignore_ascii_case("transfer-encoding")
                    && value.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
            }
        }

        let body = if self.method == "HEAD" || matches!(status_code, 204 | 304) {
            Vec::new()
        } else if chunked {
            read_chunked_body(&mut reader).await?
        } else if let Some(len) = content_length {
            let mut buf = Vec::new();
            append_body(&mut reader, &mut buf, len).await?;
            buf
        } else {
            reusable = false;
            let mut buf = Vec::new();
            (&mut reader)
                .take(MAX_RESPONSE_BYTES as u64 + 1)
                .read_to_end(&mut buf)
                .await?;
            if buf.len() > MAX_RESPONSE_BYTES {
                bail!("oversized peer response");
            }
            buf
        };

        if reusable && reader.buffer().is_empty() {
            self.pool.put(host_header, reader.into_inner());
        }
        let body = if gzip && !body.is_empty() {
            tokio::task::spawn_blocking(move || gzip::decode(&body)).await??
        } else {
            body
        };
        Ok(PeerHttpResponse {
            status: status_code,
            body,
        })
    }
}

#[derive(Debug, Clone)]
pub struct PeerHttpResponse {
    status: u16,
    body: Vec<u8>,
}

impl PeerHttpResponse {
    pub fn status(&self) -> u16 {
        self.status
    }

    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_slice(&self.body).with_context(|| {
            format!(
                "invalid JSON response (status {}): {}",
                self.status,
                String::from_utf8_lossy(&self.body)
                    .chars()
                    .take(200)
                    .collect::<String>()
            )
        })
    }

    pub fn error_for_status(self) -> Result<Self> {
        if self.is_success() {
            Ok(self)
        } else {
            bail!(
                "HTTP {}: {}",
                self.status,
                String::from_utf8_lossy(&self.body).trim()
            )
        }
    }
}

struct ParsedUrl {
    host: String,
    port: u16,
    path_and_query: String,
}

fn parse_http_url(url: &str) -> Result<ParsedUrl> {
    let trimmed = url.trim();
    if trimmed.starts_with("https://") {
        bail!("HTTPS peer transport is not available in this build (TLS client not enabled)");
    }
    let rest = trimmed
        .strip_prefix("http://")
        .with_context(|| format!("unsupported peer URL scheme (expected http://): {trimmed}"))?;
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx..].to_owned()),
        None => (rest, "/".to_owned()),
    };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .with_context(|| format!("invalid IPv6 host in URL: {trimmed}"))?;
        let host = bracketed[..end].to_owned();
        let after = &bracketed[end + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .with_context(|| format!("invalid port in URL: {trimmed}"))?
        } else {
            80
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .with_context(|| format!("invalid port in URL: {trimmed}"))?;
        (h.to_owned(), port)
    } else {
        (authority.to_owned(), 80)
    };
    if host.is_empty() {
        bail!("missing host in URL: {trimmed}");
    }
    Ok(ParsedUrl {
        host,
        port,
        path_and_query,
    })
}

// Grow the buffer only as payload bytes arrive from the peer.
async fn append_body<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    out: &mut Vec<u8>,
    mut remaining: usize,
) -> Result<()> {
    if remaining > MAX_RESPONSE_BYTES - out.len() {
        bail!("oversized peer response");
    }
    while remaining > 0 {
        let bytes = reader.fill_buf().await?;
        if bytes.is_empty() {
            bail!("peer closed during response body");
        }
        let n = remaining.min(bytes.len()).min(64 * 1024);
        out.extend_from_slice(&bytes[..n]);
        reader.consume(n);
        remaining -= n;
    }
    Ok(())
}

async fn read_chunked_body<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = reader.read_line(&mut size_line).await?;
        if n == 0 {
            bail!("peer closed during chunked response");
        }
        let hex = size_line.trim().split(';').next().unwrap_or("").trim();
        if hex.is_empty() {
            continue;
        }
        let size = usize::from_str_radix(hex, 16)
            .with_context(|| format!("invalid chunk size `{hex}`"))?;
        if size == 0 {
            // Drain trailing headers/CRLF.
            let mut trailer = String::new();
            loop {
                trailer.clear();
                let r = reader.read_line(&mut trailer).await?;
                if r == 0 {
                    bail!("peer closed during chunk trailers");
                }
                if trailer == "\r\n" || trailer == "\n" {
                    break;
                }
            }
            break;
        }
        append_body(reader, &mut out, size).await?;
        // Consume CRLF after chunk payload.
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).await?;
        if crlf != *b"\r\n" {
            bail!("invalid HTTP chunk delimiter");
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn cloned_clients_share_a_socket_and_decode_chunked_gzip() {
        use axum::serve::ListenerExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/data", listener.local_addr().unwrap());
        let count = Arc::new(AtomicUsize::new(0));
        let accepts = count.clone();
        let listener = listener.tap_io(move |_| {
            accepts.fetch_add(1, Ordering::Relaxed);
        });
        let app = Router::new()
            .route(
                "/data",
                get(|headers: axum::http::HeaderMap| async move {
                    assert_eq!(headers["accept-encoding"], "gzip");
                    "payload".repeat(1000)
                }),
            )
            .layer(tower_http::compression::CompressionLayer::new());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = PeerHttpClient::default();
        for _ in 0..3 {
            let response = client.clone().get(&url).send().await.unwrap();
            assert_eq!(response.text(), "payload".repeat(1000));
        }
        assert_eq!(count.load(Ordering::Relaxed), 1);
        server.abort();
    }

    #[tokio::test]
    async fn chunk_sizes_are_checked_cumulatively_before_reading_payload() {
        for (prefix, size) in [
            ("", MAX_RESPONSE_BYTES + 1),
            ("1\r\nx\r\n", MAX_RESPONSE_BYTES),
        ] {
            let wire = format!("{prefix}{size:x}\r\nunread");
            let mut reader = wire.as_bytes();
            let err = read_chunked_body(&mut reader).await.unwrap_err();
            assert_eq!(err.to_string(), "oversized peer response");
            assert_eq!(reader, b"unread");
        }

        // An allowed declaration with a short body only grows by received bytes.
        let mut out = Vec::new();
        let mut reader = b"short".as_slice();
        assert!(
            append_body(&mut reader, &mut out, MAX_RESPONSE_BYTES)
                .await
                .is_err()
        );
        assert_eq!(out, b"short");
        assert!(out.capacity() < 64 * 1024);
    }

    #[test]
    fn incomplete_or_invalid_gzip_is_not_returned_as_json() {
        assert!(gzip::decode(&[]).is_err());
        assert!(gzip::decode(&[0; 24]).is_err());
    }
}
