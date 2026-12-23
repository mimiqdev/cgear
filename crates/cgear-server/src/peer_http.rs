//! Minimal async HTTP/1.1 client for server-to-server peer calls.
//!
//! Uses `tokio::net::TcpStream` directly so `cgear-server` compiles offline with
//! zero new crate downloads beyond the workspace lockfile. Refuses `https://`
//! cleanly instead of ever downgrading to plaintext.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

#[derive(Debug, Clone)]
pub struct PeerHttpClient {
    default_timeout: Duration,
}

impl Default for PeerHttpClient {
    fn default() -> Self {
        Self::new(Duration::from_secs(30))
    }
}

impl PeerHttpClient {
    pub fn new(default_timeout: Duration) -> Self {
        Self { default_timeout }
    }

    pub fn request(&self, method: &str, url: &str) -> PeerRequestBuilder {
        PeerRequestBuilder {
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
        let stream = TcpStream::connect((parsed.host.as_str(), parsed.port))
            .await
            .with_context(|| format!("failed to connect to {}:{}", parsed.host, parsed.port))?;
        let (read_half, mut write_half) = stream.into_split();

        let host_header = if parsed.host.contains(':') {
            format!("[{}]:{}", parsed.host, parsed.port)
        } else {
            format!("{}:{}", parsed.host, parsed.port)
        };

        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\nConnection: close\r\n",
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

        write_half.write_all(head.as_bytes()).await?;
        if !self.body.is_empty() {
            write_half.write_all(&self.body).await?;
        }
        write_half.flush().await?;

        let mut reader = BufReader::new(read_half);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await?;
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .with_context(|| format!("malformed HTTP status line: {}", status_line.trim()))?;

        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if name.eq_ignore_ascii_case("content-length") {
                    content_length = value.parse::<usize>().ok();
                } else if name.eq_ignore_ascii_case("transfer-encoding")
                    && value.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
            }
        }

        let body = if chunked {
            read_chunked_body(&mut reader).await?
        } else if let Some(len) = content_length {
            let mut buf = vec![0u8; len];
            reader.read_exact(&mut buf).await?;
            buf
        } else {
            let mut buf = Vec::new();
            reader.read_to_end(&mut buf).await?;
            buf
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

async fn read_chunked_body<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = reader.read_line(&mut size_line).await?;
        if n == 0 {
            break;
        }
        let hex = size_line
            .trim()
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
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
                if r == 0 || trailer == "\r\n" || trailer == "\n" {
                    break;
                }
            }
            break;
        }
        let mut chunk = vec![0u8; size];
        reader.read_exact(&mut chunk).await?;
        out.extend_from_slice(&chunk);
        // Consume CRLF after chunk payload.
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).await?;
    }
    Ok(out)
}
