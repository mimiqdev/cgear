//! URL/origin SSRF guard, allowed-origin parsing, and Chromium binary discovery.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::time::Duration;

const DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);

const BLOCKED_METADATA_HOSTS: &[&str] = &[
    "metadata.google.internal",
    "metadata.goog",
    "metadata.internal",
    "instance-data",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub scheme: String,
    pub host: String,
    /// Host without IPv6 brackets, lowercased.
    pub host_unbracketed: String,
    pub port: u16,
    pub explicit_port: Option<u16>,
    pub path_and_more: String,
    pub origin: String,
    pub href: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowedOrigin {
    pub scheme: String,
    pub host_unbracketed: String,
    pub port: u16,
}

impl AllowedOrigin {
    pub fn parse(raw: &str) -> Option<Self> {
        let parsed = parse_http_url(raw.trim()).ok()?;
        Some(Self {
            scheme: parsed.scheme,
            host_unbracketed: parsed.host_unbracketed,
            port: parsed.port,
        })
    }

    pub fn matches(&self, url: &ParsedHttpUrl) -> bool {
        self.scheme == url.scheme
            && self.host_unbracketed == url.host_unbracketed
            && self.port == url.port
    }
}

pub fn parse_allowed_origins_env(raw: &str) -> Vec<AllowedOrigin> {
    raw.split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .filter_map(AllowedOrigin::parse)
        .collect()
}

/// Strictly parses an `http://` or `https://` URL without external crate dependencies.
pub fn parse_http_url(raw: &str) -> Result<ParsedHttpUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Preview URL must not be empty.".to_owned());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return Err("Preview URL contains disallowed whitespace, control, or backslash characters.".to_owned());
    }
    let Some((scheme_raw, rest)) = trimmed.split_once("://") else {
        return Err(
            "Preview URL must use an explicit http:// or https:// scheme.".to_owned(),
        );
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "http" => 80u16,
        "https" => 443u16,
        other => {
            return Err(format!(
                "Preview URL scheme `{other}://` is not allowed; only http:// and https:// are permitted."
            ));
        }
    };

    let authority_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let path_and_more = if authority_end < rest.len() {
        let tail = &rest[authority_end..];
        if tail.starts_with('/') {
            tail.to_owned()
        } else {
            format!("/{tail}")
        }
    } else {
        "/".to_owned()
    };

    if authority.is_empty() {
        return Err("Preview URL is missing a host.".to_owned());
    }
    if !authority.is_ascii() {
        return Err("Preview URL authority must be ASCII.".to_owned());
    }
    if authority.contains('@') {
        return Err("Preview URL must not contain userinfo (`@`).".to_owned());
    }

    let (host, host_unbracketed, explicit_port) = if let Some(after_open) = authority.strip_prefix('[')
    {
        let Some((ipv6_raw, tail)) = after_open.split_once(']') else {
            return Err("Preview URL has an unclosed IPv6 literal.".to_owned());
        };
        let ip: Ipv6Addr = ipv6_raw
            .parse()
            .map_err(|_| format!("Invalid IPv6 host `[{ipv6_raw}]` in preview URL."))?;
        let lower = ip.to_string();
        let port = if tail.is_empty() {
            None
        } else if let Some(port_raw) = tail.strip_prefix(':') {
            Some(parse_port(port_raw)?)
        } else {
            return Err("Preview URL has invalid characters after IPv6 literal.".to_owned());
        };
        (format!("[{lower}]"), lower, port)
    } else if let Some((host_raw, port_raw)) = authority.rsplit_once(':') {
        if host_raw.contains(':') {
            return Err("IPv6 literals in preview URLs must be enclosed in brackets.".to_owned());
        }
        let lower = validate_host_or_ipv4(host_raw)?;
        (lower.clone(), lower, Some(parse_port(port_raw)?))
    } else {
        let lower = validate_host_or_ipv4(authority)?;
        (lower.clone(), lower, None)
    };

    let port = explicit_port.unwrap_or(default_port);
    let show_port = port != default_port;
    let origin = if show_port {
        format!("{scheme}://{host}:{port}")
    } else {
        format!("{scheme}://{host}")
    };
    let href = format!("{origin}{path_and_more}");

    Ok(ParsedHttpUrl {
        scheme,
        host,
        host_unbracketed,
        port,
        explicit_port,
        path_and_more,
        origin,
        href,
    })
}

fn parse_port(raw: &str) -> Result<u16, String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid port `{raw}` in preview URL."));
    }
    let port: u16 = raw
        .parse()
        .map_err(|_| format!("Port `{raw}` is out of range (1..=65535)."))?;
    if port == 0 {
        return Err("Port 0 is not allowed in preview URL.".to_owned());
    }
    Ok(port)
}

fn validate_host_or_ipv4(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Preview URL is missing a host.".to_owned());
    }
    let lower = raw.to_ascii_lowercase();
    if let Ok(ip) = lower.parse::<Ipv4Addr>() {
        return Ok(ip.to_string());
    }
    // Reject numeric shorthand IPv4 representations like 0x7f000001, 2130706433, or 127.1.
    if lower
        .split('.')
        .all(|label| !label.is_empty() && (label.bytes().all(|b| b.is_ascii_digit()) || label.starts_with("0x")))
    {
        return Err(format!(
            "Ambiguous numeric host `{raw}` is not allowed in preview URL."
        ));
    }
    if lower.starts_with('.') || lower.contains("..") {
        return Err(format!("Invalid hostname `{raw}` in preview URL."));
    }
    if !lower.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.') {
        return Err(format!("Invalid hostname `{raw}` in preview URL."));
    }
    Ok(lower)
}

pub fn build_loopback_port_url(port: u16, path: Option<&str>) -> Result<String, String> {
    if port == 0 {
        return Err("Port must be between 1 and 65535.".to_owned());
    }
    let normalized_path = match path.map(str::trim) {
        None | Some("") => "/".to_owned(),
        Some(p) if p.starts_with('/') => p.to_owned(),
        Some(p) => format!("/{p}"),
    };
    Ok(format!("http://127.0.0.1:{port}{normalized_path}"))
}

fn is_hard_blocked_hostname(host_unbracketed: &str) -> bool {
    let trimmed = host_unbracketed.trim_end_matches('.');
    BLOCKED_METADATA_HOSTS.iter().any(|blocked| {
        trimmed == *blocked || trimmed.ends_with(&format!(".{blocked}"))
    })
}

fn is_hard_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    // 169.254.0.0/16 (link-local & cloud metadata) or 0.0.0.0/8 ("this network")
    (octets[0] == 169 && octets[1] == 254) || octets[0] == 0
}

fn is_hard_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_hard_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_hard_blocked_ipv4(mapped);
            }
            if v6.is_unspecified() {
                return true;
            }
            // fe80::/10 link-local
            (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                mapped.is_loopback()
            } else {
                v6.is_loopback()
            }
        }
    }
}

fn is_private_or_reserved_non_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            v4.is_private()
                || (a == 100 && (64..=127).contains(&b))
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_reserved_non_loopback(IpAddr::V4(mapped));
            }
            let s0 = v6.segments()[0];
            (s0 & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (s0 & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || v6.is_unspecified()
                || v6.is_multicast()
        }
    }
}

fn is_loopback_hostname(host_unbracketed: &str) -> bool {
    let trimmed = host_unbracketed.trim_end_matches('.');
    trimmed == "localhost"
        || trimmed.ends_with(".localhost")
        || trimmed
            .parse::<IpAddr>()
            .ok()
            .is_some_and(is_loopback_ip)
}

/// Pure syntactic + IP-literal SSRF validation (does not perform DNS resolution).
pub fn validate_preview_url_syntax(
    raw: &str,
    server_port: u16,
    allowed_origins: &[AllowedOrigin],
) -> Result<(ParsedHttpUrl, bool), String> {
    let parsed = parse_http_url(raw)?;

    if is_hard_blocked_hostname(&parsed.host_unbracketed) {
        return Err(format!(
            "SSRF blocked: metadata host `{}` is never allowed in preview.",
            parsed.host_unbracketed
        ));
    }

    if server_port > 0
        && parsed.port == server_port
        && is_loopback_hostname(&parsed.host_unbracketed)
    {
        return Err(format!(
            "Preview cannot target C-Gear's own control-plane port ({server_port})."
        ));
    }

    let allowlisted = allowed_origins.iter().any(|entry| entry.matches(&parsed));

    if let Ok(ip) = parsed.host_unbracketed.parse::<IpAddr>() {
        if is_hard_blocked_ip(ip) {
            return Err(format!(
                "SSRF blocked: address `{ip}` is forbidden even with CGEAR_PREVIEW_ALLOWED_ORIGINS."
            ));
        }
        if !is_loopback_ip(ip) && !allowlisted {
            if is_private_or_reserved_non_loopback(ip) {
                return Err(format!(
                    "SSRF blocked: private/reserved address `{ip}` requires explicit CGEAR_PREVIEW_ALLOWED_ORIGINS."
                ));
            }
            return Err(format!(
                "Preview origin `{}` is not allowed; only loopback URLs are permitted by default (set CGEAR_PREVIEW_ALLOWED_ORIGINS to allow additional origins).",
                parsed.origin
            ));
        }
    } else if !is_loopback_hostname(&parsed.host_unbracketed) && !allowlisted {
        return Err(format!(
            "Preview origin `{}` is not allowed; only loopback URLs are permitted by default (set CGEAR_PREVIEW_ALLOWED_ORIGINS to allow additional origins).",
            parsed.origin
        ));
    }

    Ok((parsed, allowlisted))
}

/// Full SSRF validation including async DNS resolution for non-literal hostnames.
pub async fn validate_preview_url_with_dns(
    raw: &str,
    server_port: u16,
    allowed_origins: &[AllowedOrigin],
) -> Result<ParsedHttpUrl, String> {
    let (parsed, allowlisted) = validate_preview_url_syntax(raw, server_port, allowed_origins)?;

    if parsed.host_unbracketed.parse::<IpAddr>().is_err() {
        let host = parsed.host_unbracketed.trim_end_matches('.').to_owned();
        let port = parsed.port;
        let lookup = tokio::time::timeout(
            DNS_LOOKUP_TIMEOUT,
            tokio::net::lookup_host((host.as_str(), port)),
        )
        .await
        .map_err(|_| format!("DNS lookup timed out for preview host `{host}`."))?
        .map_err(|err| format!("Failed to resolve preview host `{host}`: {err}"))?;

        let addrs: Vec<IpAddr> = lookup.map(|sa| sa.ip()).collect();
        if addrs.is_empty() {
            return Err(format!(
                "DNS lookup returned no addresses for preview host `{host}`."
            ));
        }
        for ip in addrs {
            if is_hard_blocked_ip(ip) {
                return Err(format!(
                    "SSRF blocked: host `{host}` resolved to forbidden address `{ip}`."
                ));
            }
            if is_loopback_ip(ip) && server_port > 0 && port == server_port {
                return Err(format!(
                    "Preview host `{host}` resolves to loopback on C-Gear's own control-plane port ({server_port})."
                ));
            }
            if !is_loopback_ip(ip) && !allowlisted {
                return Err(format!(
                    "SSRF blocked: host `{host}` resolved to non-loopback address `{ip}` without CGEAR_PREVIEW_ALLOWED_ORIGINS."
                ));
            }
        }
    }

    Ok(parsed)
}

#[derive(Debug, Clone)]
pub struct DiscoveredBrowser {
    pub path: PathBuf,
    pub is_headless_shell: bool,
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn make_discovered(path: PathBuf) -> DiscoveredBrowser {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_headless_shell = name.contains("headless-shell") || name.contains("headless_shell");
    DiscoveredBrowser {
        path,
        is_headless_shell,
    }
}

/// Discovers a Chromium binary according to explicit override -> PATH -> Playwright cache.
pub fn discover_browser_binary(
    configured_bin: Option<&Path>,
) -> Result<DiscoveredBrowser, String> {
    if let Some(explicit) = configured_bin {
        let candidate = if explicit.components().count() == 1 && !explicit.is_absolute() {
            find_in_path(explicit.to_string_lossy().as_ref()).unwrap_or_else(|| explicit.to_path_buf())
        } else {
            explicit.to_path_buf()
        };
        if is_executable_file(&candidate) {
            return Ok(make_discovered(candidate));
        }
        return Err(format!(
            "Configured Chromium browser binary `{}` was not found or is not executable. Install Chromium or update --preview-browser-bin / CGEAR_PREVIEW_BROWSER_BIN.",
            explicit.display()
        ));
    }

    for candidate in [
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
        "chrome-headless-shell",
    ] {
        if let Some(path) = find_in_path(candidate) {
            return Ok(make_discovered(path));
        }
    }

    if let Some(path) = find_in_playwright_cache() {
        return Ok(make_discovered(path));
    }

    Err(
        "No Chromium browser binary found on PATH or in the Playwright cache (~/.cache/ms-playwright). Install Chromium (e.g. `npx playwright install chromium` or system `chromium`) or set --preview-browser-bin / CGEAR_PREVIEW_BROWSER_BIN."
            .to_owned(),
    )
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn parse_revision_suffix(name: &str, prefix: &str) -> Option<u64> {
    let rest = name.strip_prefix(prefix)?;
    rest.parse::<u64>().ok()
}

fn find_in_playwright_cache() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let roots = [
        home.join(".cache/ms-playwright"),
        home.join("Library/Caches/ms-playwright"),
    ];
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        // Prefer headless shell first, then full Chromium.
        for (prefix, sub_candidates) in [
            (
                "chromium_headless_shell-",
                &["chrome-headless-shell"][..],
            ),
            (
                "chromium-",
                &["chrome", "Chromium.app/Contents/MacOS/Chromium"][..],
            ),
        ] {
            let Ok(entries) = std::fs::read_dir(&root) else {
                continue;
            };
            let mut dirs: Vec<(u64, PathBuf)> = entries
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let rev = parse_revision_suffix(&name, prefix)?;
                    Some((rev, entry.path()))
                })
                .collect();
            dirs.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, dir) in dirs {
                let Ok(sub_entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for sub in sub_entries.filter_map(Result::ok) {
                    let sub_name = sub.file_name().to_string_lossy().into_owned();
                    if !sub_name.starts_with("chrome-") {
                        continue;
                    }
                    for rel in sub_candidates {
                        let candidate = sub.path().join(rel);
                        if is_executable_file(&candidate) {
                            return Some(candidate);
                        }
                    }
                }
            }
        }
    }
    None
}
