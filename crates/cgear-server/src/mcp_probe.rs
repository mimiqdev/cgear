//! Live connectivity & `tools/list` probe for external MCP servers (HTTP & stdio).

use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use cgear_contracts::{
    McpProbeToolSummary, McpServerConfig, McpServerProbeResult, McpServerProbeStatus, McpTransport,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;

use crate::mcp::MCP_PROTOCOL_VERSION;
use crate::settings_api::{collect_sensitive_mcp_values, redact_sensitive_text};

pub const DEFAULT_MCP_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_PROBE_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS: usize = 240;

/// Probes an external MCP server using JSON-RPC 2.0 `initialize` + `tools/list`.
/// Disabled servers return immediately with `status: "disabled"` and zero latency.
pub async fn probe_mcp_server(config: &McpServerConfig, timeout: Duration) -> McpServerProbeResult {
    if !config.enabled {
        return McpServerProbeResult {
            server_id: config.id.clone(),
            name: config.name.clone(),
            ok: true,
            status: McpServerProbeStatus::Disabled,
            tool_count: 0,
            tools: Vec::new(),
            latency_ms: 0,
            error: None,
        };
    }

    let sensitive_values = collect_sensitive_mcp_values(&config.transport);
    let started = Instant::now();
    let result = match &config.transport {
        McpTransport::Http { url, headers } => {
            tokio::time::timeout(timeout, probe_http(url, headers, timeout))
                .await
                .map_err(|_| anyhow::anyhow!("MCP probe timed out after {}ms.", timeout.as_millis()))
                .and_then(|res| res)
        }
        McpTransport::Stdio { command, args, env } => {
            probe_stdio(command, args, env, timeout).await
        }
    };
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    match result {
        Ok(tools) => McpServerProbeResult {
            server_id: config.id.clone(),
            name: config.name.clone(),
            ok: true,
            status: McpServerProbeStatus::Connected,
            tool_count: tools.len(),
            tools,
            latency_ms,
            error: None,
        },
        Err(err) => {
            let redacted = redact_sensitive_text(&err.to_string(), &sensitive_values);
            McpServerProbeResult {
                server_id: config.id.clone(),
                name: config.name.clone(),
                ok: false,
                status: McpServerProbeStatus::Error,
                tool_count: 0,
                tools: Vec::new(),
                latency_ms,
                error: Some(redacted),
            }
        }
    }
}

fn initialize_payload() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {
                "name": "cgear-mcp-probe",
                "version": env!("CARGO_PKG_VERSION"),
            }
        }
    })
}

fn initialized_notification_payload() -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
    })
}

fn tools_list_payload() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    })
}

fn extract_jsonrpc_error(value: &Value) -> Option<String> {
    let err = value.get("error")?;
    if let Some(msg) = err.get("message").and_then(Value::as_str) {
        let code = err.get("code").and_then(Value::as_i64);
        return Some(match code {
            Some(c) => format!("JSON-RPC error {c}: {msg}"),
            None => format!("JSON-RPC error: {msg}"),
        });
    }
    Some(format!("JSON-RPC error: {err}"))
}

fn parse_tools_list(response: &Value) -> Result<Vec<McpProbeToolSummary>> {
    if let Some(err) = extract_jsonrpc_error(response) {
        bail!("{err}");
    }
    let result = response
        .get("result")
        .context("MCP tools/list response is missing `result`")?;
    let raw_tools = result
        .get("tools")
        .and_then(Value::as_array)
        .context("MCP tools/list response is missing `result.tools` array")?;
    let mut tools = Vec::with_capacity(raw_tools.len());
    for entry in raw_tools {
        let Some(name) = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(ToOwned::to_owned);
        tools.push(McpProbeToolSummary {
            name: name.to_owned(),
            description,
        });
    }
    Ok(tools)
}

pub(crate) fn parse_mcp_jsonrpc_response(
    content_type: Option<&str>,
    body: &str,
    expected_id: u64,
) -> Result<Value> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        bail!("MCP server returned an empty response body.");
    }
    let is_sse = content_type
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
        || trimmed.starts_with("data:")
        || trimmed.starts_with("event:");

    if !is_sse {
        let value: Value = serde_json::from_str(trimmed)
            .with_context(|| format!("invalid JSON from MCP server: {}", truncate_chars(trimmed, MAX_ERROR_BODY_CHARS)))?;
        return Ok(value);
    }

    let mut events = Vec::new();
    let mut data_lines = Vec::new();
    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if !data_lines.is_empty() {
                events.push(data_lines.join("\n"));
                data_lines.clear();
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(payload);
        }
    }
    if !data_lines.is_empty() {
        events.push(data_lines.join("\n"));
    }

    let mut fallback: Option<Value> = None;
    for payload in events {
        let payload = payload.trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        if value.get("id").and_then(Value::as_u64) == Some(expected_id) {
            return Ok(value);
        }
        if fallback.is_none() && (value.get("result").is_some() || value.get("error").is_some()) {
            fallback = Some(value);
        }
    }

    fallback.ok_or_else(|| {
        anyhow::anyhow!(
            "SSE response did not contain a JSON-RPC message for id {expected_id}: {}",
            truncate_chars(trimmed, MAX_ERROR_BODY_CHARS)
        )
    })
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let prefix: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

struct ParsedProbeUrl {
    is_https: bool,
    host: String,
    port: u16,
    path_and_query: String,
    normalized: String,
}

fn parse_probe_url(url: &str) -> Result<ParsedProbeUrl> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        bail!("MCP server URL must not be empty.");
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("MCP server URL must not contain whitespace or control characters.");
    }
    let (is_https, default_port, rest) = if let Some(rest) = strip_scheme_ignore_case(trimmed, "https://") {
        (true, 443, rest)
    } else if let Some(rest) = strip_scheme_ignore_case(trimmed, "http://") {
        (false, 80, rest)
    } else {
        bail!("Unsupported MCP URL scheme; expected http:// or https://.");
    };

    let split_idx = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..split_idx];
    let tail = &rest[split_idx..];
    let path_and_query = {
        let before_hash = tail.split('#').next().unwrap_or("");
        if before_hash.is_empty() {
            "/".to_owned()
        } else if before_hash.starts_with('?') {
            format!("/{before_hash}")
        } else {
            before_hash.to_owned()
        }
    };

    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .context("invalid IPv6 host in MCP server URL")?;
        let host = bracketed[..end].to_owned();
        let after = &bracketed[end + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .context("invalid port in MCP server URL")?
        } else if after.is_empty() {
            default_port
        } else {
            bail!("invalid authority in MCP server URL");
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .context("invalid port in MCP server URL")?;
        (h.to_owned(), port)
    } else {
        (authority.to_owned(), default_port)
    };

    if host.is_empty() || host.contains('@') {
        bail!("invalid host in MCP server URL");
    }

    Ok(ParsedProbeUrl {
        is_https,
        host,
        port,
        path_and_query,
        normalized: trimmed.to_owned(),
    })
}

fn strip_scheme_ignore_case<'a>(input: &'a str, scheme: &str) -> Option<&'a str> {
    let prefix = input.get(..scheme.len())?;
    if prefix.eq_ignore_ascii_case(scheme) {
        Some(&input[scheme.len()..])
    } else {
        None
    }
}

struct HttpProbeResponse {
    status: u16,
    content_type: Option<String>,
    session_id: Option<String>,
    body: String,
}

fn is_reserved_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("host")
        || name.eq_ignore_ascii_case("content-length")
        || name.eq_ignore_ascii_case("transfer-encoding")
        || name.eq_ignore_ascii_case("connection")
        || name.eq_ignore_ascii_case("accept")
        || name.eq_ignore_ascii_case("content-type")
}

async fn probe_http(
    url: &str,
    headers: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<Vec<McpProbeToolSummary>> {
    let parsed = parse_probe_url(url)?;

    let init_resp = send_http_jsonrpc(&parsed, headers, None, &initialize_payload(), timeout).await?;
    if !(200..300).contains(&init_resp.status) {
        bail!(
            "initialize failed with HTTP {}: {}",
            init_resp.status,
            truncate_chars(init_resp.body.trim(), MAX_ERROR_BODY_CHARS)
        );
    }
    let init_json = parse_mcp_jsonrpc_response(
        init_resp.content_type.as_deref(),
        &init_resp.body,
        1,
    )?;
    if let Some(err) = extract_jsonrpc_error(&init_json) {
        bail!("{err}");
    }
    let session_id = init_resp.session_id.as_deref();

    // Best-effort initialized notification; some servers require it while simple mocks ignore/reject it.
    let _ = send_http_jsonrpc(
        &parsed,
        headers,
        session_id,
        &initialized_notification_payload(),
        timeout,
    )
    .await;

    let list_resp = send_http_jsonrpc(&parsed, headers, session_id, &tools_list_payload(), timeout).await?;
    if !(200..300).contains(&list_resp.status) {
        bail!(
            "tools/list failed with HTTP {}: {}",
            list_resp.status,
            truncate_chars(list_resp.body.trim(), MAX_ERROR_BODY_CHARS)
        );
    }
    let list_json = parse_mcp_jsonrpc_response(
        list_resp.content_type.as_deref(),
        &list_resp.body,
        2,
    )?;
    parse_tools_list(&list_json)
}

async fn send_http_jsonrpc(
    parsed: &ParsedProbeUrl,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    payload: &Value,
    timeout: Duration,
) -> Result<HttpProbeResponse> {
    let body = serde_json::to_vec(payload)?;
    if parsed.is_https {
        send_https_via_curl(&parsed.normalized, headers, session_id, &body, timeout).await
    } else {
        send_http_plain(parsed, headers, session_id, &body).await
    }
}

async fn send_http_plain(
    parsed: &ParsedProbeUrl,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    body: &[u8],
) -> Result<HttpProbeResponse> {
    let stream = TcpStream::connect((parsed.host.as_str(), parsed.port))
        .await
        .with_context(|| format!("failed to connect to {}:{}", parsed.host, parsed.port))?;
    let (read_half, mut write_half) = stream.into_split();

    let host_header = if parsed.host.contains(':') {
        format!("[{}]:{}", parsed.host, parsed.port)
    } else if parsed.port == 80 {
        parsed.host.clone()
    } else {
        format!("{}:{}", parsed.host, parsed.port)
    };

    let mut head = format!(
        "POST {} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n",
        parsed.path_and_query,
        body.len(),
    );
    for (name, value) in headers {
        if is_reserved_header(name) || name.eq_ignore_ascii_case("mcp-session-id") {
            continue;
        }
        if name.chars().any(char::is_control) || value.chars().any(char::is_control) {
            bail!("header `{name}` contains invalid control characters.");
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if let Some(sid) = session_id {
        if sid.chars().any(char::is_control) {
            bail!("Mcp-Session-Id header contains invalid control characters.");
        }
        head.push_str("Mcp-Session-Id: ");
        head.push_str(sid);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");

    write_half.write_all(head.as_bytes()).await?;
    write_half.write_all(body).await?;
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .with_context(|| format!("malformed HTTP status line: {}", status_line.trim()))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut content_type: Option<String> = None;
    let mut resp_session_id: Option<String> = None;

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
            } else if name.eq_ignore_ascii_case("content-type") {
                content_type = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("mcp-session-id") && !value.is_empty() {
                resp_session_id = Some(value.to_owned());
            }
        }
    }

    let raw_body = if chunked {
        read_chunked_body_capped(&mut reader, MAX_PROBE_RESPONSE_BYTES).await?
    } else if let Some(len) = content_length {
        if len > MAX_PROBE_RESPONSE_BYTES {
            bail!("MCP response exceeded maximum probe size ({MAX_PROBE_RESPONSE_BYTES} bytes).");
        }
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf).await?;
        buf
    } else {
        let mut buf = Vec::new();
        reader
            .take((MAX_PROBE_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .await?;
        if buf.len() > MAX_PROBE_RESPONSE_BYTES {
            bail!("MCP response exceeded maximum probe size ({MAX_PROBE_RESPONSE_BYTES} bytes).");
        }
        buf
    };

    Ok(HttpProbeResponse {
        status,
        content_type,
        session_id: resp_session_id,
        body: String::from_utf8_lossy(&raw_body).into_owned(),
    })
}

async fn read_chunked_body_capped<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = reader.read_line(&mut size_line).await?;
        if n == 0 {
            break;
        }
        let hex = size_line.trim().split(';').next().unwrap_or("").trim();
        if hex.is_empty() {
            continue;
        }
        let size = usize::from_str_radix(hex, 16)
            .with_context(|| format!("invalid chunk size `{hex}`"))?;
        if size == 0 {
            break;
        }
        if out.len().saturating_add(size) > max_bytes {
            bail!("MCP chunked response exceeded maximum probe size ({max_bytes} bytes).");
        }
        let mut chunk = vec![0u8; size];
        reader.read_exact(&mut chunk).await?;
        out.extend_from_slice(&chunk);
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).await?;
    }
    Ok(out)
}

fn escape_curl_config(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

async fn send_https_via_curl(
    url: &str,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    body: &[u8],
    timeout: Duration,
) -> Result<HttpProbeResponse> {
    let max_time_secs = timeout.as_secs_f64().max(1.0);
    let mut config_lines = vec![
        format!("url = \"{}\"", escape_curl_config(url)),
        "header = \"Accept: application/json, text/event-stream\"".to_owned(),
        "header = \"Content-Type: application/json\"".to_owned(),
    ];
    for (name, value) in headers {
        if is_reserved_header(name) || name.eq_ignore_ascii_case("mcp-session-id") {
            continue;
        }
        if name.chars().any(char::is_control) || value.chars().any(char::is_control) {
            bail!("header `{name}` contains invalid control characters.");
        }
        config_lines.push(format!(
            "header = \"{}: {}\"",
            escape_curl_config(name),
            escape_curl_config(value)
        ));
    }
    if let Some(sid) = session_id {
        if sid.chars().any(char::is_control) {
            bail!("Mcp-Session-Id header contains invalid control characters.");
        }
        config_lines.push(format!(
            "header = \"Mcp-Session-Id: {}\"",
            escape_curl_config(sid)
        ));
    }
    let config_payload = config_lines.join("\n");
    let body_text = String::from_utf8(body.to_vec()).context("JSON-RPC body must be UTF-8")?;

    let mut child = Command::new("curl")
        .args([
            "--silent",
            "--show-error",
            "--include",
            "--no-buffer",
            "--proto",
            "=https",
            "--request",
            "POST",
            "--max-time",
            &format!("{max_time_secs:.1}"),
            "--data-raw",
            &body_text,
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                anyhow::anyhow!(
                    "HTTPS MCP probe requires a TLS client (curl not found on PATH)."
                )
            } else {
                anyhow::anyhow!("failed to start curl for HTTPS MCP probe: {err}")
            }
        })?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(config_payload.as_bytes()).await?;
        drop(stdin);
    }

    let output = child.wait_with_output().await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("HTTPS MCP request failed: {}", stderr.trim());
    }
    if output.stdout.len() > MAX_PROBE_RESPONSE_BYTES {
        bail!("MCP HTTPS response exceeded maximum probe size ({MAX_PROBE_RESPONSE_BYTES} bytes).");
    }
    parse_raw_http_response(&String::from_utf8_lossy(&output.stdout))
}

fn parse_raw_http_response(raw: &str) -> Result<HttpProbeResponse> {
    let mut rest = raw;
    loop {
        let split = rest
            .find("\r\n\r\n")
            .map(|idx| (idx, 4))
            .or_else(|| rest.find("\n\n").map(|idx| (idx, 2)));
        let Some((idx, sep_len)) = split else {
            bail!("malformed HTTP response from curl");
        };
        let head = &rest[..idx];
        rest = &rest[idx + sep_len..];
        let mut lines = head.lines();
        let status_line = lines.next().unwrap_or("");
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse::<u16>().ok())
            .with_context(|| format!("malformed HTTP status line: {}", status_line.trim()))?;
        let mut content_type = None;
        let mut session_id = None;
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if name.eq_ignore_ascii_case("content-type") {
                    content_type = Some(value.to_owned());
                } else if name.eq_ignore_ascii_case("mcp-session-id") && !value.is_empty() {
                    session_id = Some(value.to_owned());
                }
            }
        }
        // Skip informational 1xx headers and proxy CONNECT headers.
        if (100..200).contains(&status) || (status == 200 && rest.starts_with("HTTP/")) {
            continue;
        }
        return Ok(HttpProbeResponse {
            status,
            content_type,
            session_id,
            body: rest.to_owned(),
        });
    }
}

async fn probe_stdio(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<Vec<McpProbeToolSummary>> {
    if command.trim().is_empty() {
        bail!("stdio MCP server command must not be empty.");
    }
    let mut child = Command::new(command)
        .args(args)
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("failed to spawn MCP command `{command}`"))?;

    let probe_res = tokio::time::timeout(timeout, async {
        let mut stdin = child
            .stdin
            .take()
            .context("failed to open stdin for MCP subprocess")?;
        let stdout = child
            .stdout
            .take()
            .context("failed to open stdout for MCP subprocess")?;
        let mut reader = BufReader::new(stdout).lines();

        write_jsonrpc_line(&mut stdin, &initialize_payload()).await?;
        let init_resp = read_jsonrpc_response(&mut reader, 1).await?;
        if let Some(err) = extract_jsonrpc_error(&init_resp) {
            bail!("{err}");
        }

        // Best-effort initialized notification.
        let _ = write_jsonrpc_line(&mut stdin, &initialized_notification_payload()).await;

        write_jsonrpc_line(&mut stdin, &tools_list_payload()).await?;
        let list_resp = read_jsonrpc_response(&mut reader, 2).await?;
        parse_tools_list(&list_resp)
    })
    .await;

    let _ = child.kill().await;
    let _ = child.wait().await;

    probe_res
        .map_err(|_| anyhow::anyhow!("MCP stdio probe timed out after {}ms.", timeout.as_millis()))?
}

async fn write_jsonrpc_line(stdin: &mut tokio::process::ChildStdin, value: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

async fn read_jsonrpc_response(
    reader: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    expected_id: u64,
) -> Result<Value> {
    while let Some(line) = reader.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if value.get("id").and_then(Value::as_u64) == Some(expected_id) {
            return Ok(value);
        }
    }
    bail!("MCP subprocess closed stdout before responding to JSON-RPC request {expected_id}.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_sse_and_plain_jsonrpc_responses() {
        let plain = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"echo","description":"Echo back"}]}}"#;
        let parsed = parse_mcp_jsonrpc_response(Some("application/json"), plain, 2).unwrap();
        let tools = parse_tools_list(&parsed).unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "echo");
        assert_eq!(tools[0].description.as_deref(), Some("Echo back"));

        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/log\"}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"ping\"}]}}\n\n";
        let parsed_sse = parse_mcp_jsonrpc_response(Some("text/event-stream; charset=utf-8"), sse, 2).unwrap();
        let sse_tools = parse_tools_list(&parsed_sse).unwrap();
        assert_eq!(sse_tools.len(), 1);
        assert_eq!(sse_tools[0].name, "ping");
        assert_eq!(sse_tools[0].description, None);
    }

    #[test]
    fn parse_probe_url_validates_schemes_and_authority() {
        let ok = parse_probe_url("http://127.0.0.1:9090/mcp?foo=bar").unwrap();
        assert!(!ok.is_https);
        assert_eq!(ok.host, "127.0.0.1");
        assert_eq!(ok.port, 9090);
        assert_eq!(ok.path_and_query, "/mcp?foo=bar");

        let ok_https = parse_probe_url("https://example.test/v1/mcp").unwrap();
        assert!(ok_https.is_https);
        assert_eq!(ok_https.port, 443);

        assert!(parse_probe_url("javascript:alert(1)").is_err());
        assert!(parse_probe_url("ftp://example.test/mcp").is_err());
        assert!(parse_probe_url("http://127.0.0.1:9090/mcp\r\nX-Bad: 1").is_err());
        assert!(parse_probe_url("http://").is_err());
    }

    #[tokio::test]
    async fn disabled_server_probe_skips_network() {
        let config = McpServerConfig {
            id: "mcp-disabled".to_owned(),
            name: "Disabled".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:1/mcp".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: false,
            created_at: cgear_contracts::IsoDateTime::now(),
            updated_at: cgear_contracts::IsoDateTime::now(),
        };
        let res = probe_mcp_server(&config, Duration::from_secs(1)).await;
        assert!(res.ok);
        assert_eq!(res.status, McpServerProbeStatus::Disabled);
        assert_eq!(res.tool_count, 0);
        assert_eq!(res.latency_ms, 0);
        assert_eq!(res.error, None);
    }

    #[test]
    fn parse_raw_http_response_skips_continue_block() {
        let raw = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}";
        let resp = parse_raw_http_response(raw).unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.content_type.as_deref(), Some("application/json"));
        assert_eq!(resp.session_id.as_deref(), Some("sess-42"));
        assert!(resp.body.contains("\"result\":{}"));
    }
}
