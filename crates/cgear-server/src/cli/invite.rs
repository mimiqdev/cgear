//! Endpoint resolution and pairing link formatting for `cgear invite`.

use std::net::{IpAddr, Ipv4Addr};

use cgear_server::lock::ServerLockInfo;

/// Default port used when `--host` is provided and no active server lock specifies a port.
pub const DEFAULT_SERVER_PORT: u16 = 7319;

/// Resolved client-reachable server endpoint advertised with a pairing invite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteEndpoint {
    pub host: String,
    pub port: u16,
    pub use_tls: bool,
}

/// Outcome of resolving an advertised endpoint for `cgear invite`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EndpointResolution {
    Resolved(InviteEndpoint),
    Unresolved { hint: Option<String> },
}

/// Returns `true` for wildcard/unspecified IP literals (`0.0.0.0`, `::`, `::ffff:0.0.0.0`).
pub fn is_unspecified_host(host: &str) -> bool {
    let trimmed = host.trim();
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    match inner.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_unspecified(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_unspecified() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_unspecified())
        }
        Err(_) => false,
    }
}

/// Validates and normalizes an explicit `--host` argument for `cgear invite`.
///
/// Rejects empty values, URL schemes, path/query/fragment/userinfo characters,
/// unmatched brackets, `host:port` strings, and wildcard addresses (`0.0.0.0`, `::`).
pub fn parse_invite_host_arg(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid --host: value must not be empty".to_owned());
    }
    if trimmed.contains("://") {
        return Err(format!(
            "invalid --host `{raw}`; pass a host or IP without a URL scheme (use --tls for https)"
        ));
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@' | '%' | '\\')
    }) {
        return Err(format!(
            "invalid --host `{raw}`; pass only a hostname or IP address"
        ));
    }
    let normalized = match (trimmed.starts_with('['), trimmed.ends_with(']')) {
        (true, true) => &trimmed[1..trimmed.len() - 1],
        (false, false) => trimmed,
        _ => {
            return Err(format!(
                "invalid --host `{raw}`; unmatched brackets in IPv6 literal"
            ));
        }
    };
    if normalized.is_empty() {
        return Err("invalid --host: value must not be empty".to_owned());
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        if is_unspecified_host(normalized) {
            return Err(format!(
                "invalid --host `{raw}`; wildcard address cannot be advertised for remote pairing — pass a reachable LAN IP or DNS name"
            ));
        }
        return Ok(ip.to_string());
    }
    if normalized.contains(':') {
        return Err(format!(
            "invalid --host `{raw}`; pass the port separately with --port (or use a valid IPv6 literal)"
        ));
    }
    if trimmed.starts_with('[') {
        return Err(format!(
            "invalid --host `{raw}`; brackets are only valid around IPv6 addresses"
        ));
    }
    Ok(normalized.to_owned())
}

/// Resolves the advertised endpoint for `cgear invite` from CLI flags, an active
/// `cgear.lock`, and discovered usable LAN IPv4 addresses.
///
/// Wildcard bind addresses (`0.0.0.0`, `::`) are never returned as the client host.
pub fn resolve_invite_endpoint(
    explicit_host: Option<&str>,
    explicit_port: Option<u16>,
    use_tls: bool,
    active_lock: Option<&ServerLockInfo>,
    lan_ipv4s: &[Ipv4Addr],
) -> EndpointResolution {
    let lock_port = active_lock.map(|info| info.port).filter(|&p| p > 0);
    let resolved_port = explicit_port.or(lock_port).unwrap_or(DEFAULT_SERVER_PORT);

    if let Some(host) = explicit_host {
        return EndpointResolution::Resolved(InviteEndpoint {
            host: host.to_owned(),
            port: resolved_port,
            use_tls,
        });
    }

    if let Some(lock) = active_lock {
        let lock_host = lock.host.trim();
        if !lock_host.is_empty() && !is_unspecified_host(lock_host) {
            let normalized = parse_invite_host_arg(lock_host).ok();
            if let Some(host) = normalized {
                return EndpointResolution::Resolved(InviteEndpoint {
                    host,
                    port: resolved_port,
                    use_tls,
                });
            }
        } else if is_unspecified_host(lock_host) {
            return match lan_ipv4s {
                [single] => EndpointResolution::Resolved(InviteEndpoint {
                    host: single.to_string(),
                    port: resolved_port,
                    use_tls,
                }),
                [] => EndpointResolution::Unresolved {
                    hint: Some(format!(
                        "server is bound to {lock_host}:{resolved_port}; pass --host <LAN_IP_OR_DNS> to include a reachable pairing address"
                    )),
                },
                many => {
                    let candidates = many
                        .iter()
                        .map(Ipv4Addr::to_string)
                        .collect::<Vec<_>>()
                        .join(", ");
                    EndpointResolution::Unresolved {
                        hint: Some(format!(
                            "server is bound to {lock_host}:{resolved_port} with multiple LAN addresses ({candidates}); pass --host <LAN_IP_OR_DNS> to choose one"
                        )),
                    }
                }
            };
        }
    }

    let hint = if explicit_port.is_some() || use_tls {
        Some("pass --host <LAN_IP_OR_DNS> to include a reachable pairing address".to_owned())
    } else {
        None
    };
    EndpointResolution::Unresolved { hint }
}

/// Percent-encodes a single URL query component per RFC 3986 unreserved characters.
pub fn percent_encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            let hex = b"0123456789ABCDEF";
            out.push(hex[(byte >> 4) as usize] as char);
            out.push(hex[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

/// Formats a compact single-line pairing link accepted by **Pair a server → Paste Invite**.
///
/// Format: `http(s)://<host>:<port>/?code=<ONE_TIME_CODE>&key=<SERVER_PUBLIC_KEY>`
pub fn format_pairing_url(
    endpoint: &InviteEndpoint,
    code: &str,
    server_public_key: &str,
) -> String {
    let scheme = if endpoint.use_tls { "https" } else { "http" };
    let host = if endpoint.host.contains(':') && !endpoint.host.starts_with('[') {
        format!("[{}]", endpoint.host)
    } else {
        endpoint.host.clone()
    };
    format!(
        "{scheme}://{host}:{}/?code={}&key={}",
        endpoint.port,
        percent_encode_query_component(code),
        percent_encode_query_component(server_public_key),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock(host: &str, port: u16) -> ServerLockInfo {
        ServerLockInfo {
            pid: 1234,
            host: host.to_owned(),
            port,
            started_at: "2026-12-31T00:00:00Z".to_owned(),
        }
    }

    #[test]
    fn parse_invite_host_arg_accepts_ipv4_ipv6_and_dns() {
        assert_eq!(parse_invite_host_arg("192.0.2.10").unwrap(), "192.0.2.10");
        assert_eq!(parse_invite_host_arg(" 10.0.0.5 ").unwrap(), "10.0.0.5");
        assert_eq!(parse_invite_host_arg("::1").unwrap(), "::1");
        assert_eq!(parse_invite_host_arg("[::1]").unwrap(), "::1");
        assert_eq!(
            parse_invite_host_arg("dev-box.local").unwrap(),
            "dev-box.local"
        );
    }

    #[test]
    fn parse_invite_host_arg_rejects_wildcards_schemes_and_bad_syntax() {
        for bad in [
            "",
            "   ",
            "0.0.0.0",
            "::",
            "[::]",
            "::ffff:0.0.0.0",
            "http://192.0.2.10",
            "https://example.com",
            "192.0.2.10:7319",
            "192.0.2.10/path",
            "192.0.2.10?code=1",
            "user@192.0.2.10",
            "[::1",
            "[example.com]",
            "host with spaces",
            "fe80::1%eth0",
        ] {
            assert!(
                parse_invite_host_arg(bad).is_err(),
                "expected `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn resolve_endpoint_prefers_explicit_flags_and_inherits_active_lock_port() {
        let active = lock("0.0.0.0", 8443);
        let res = resolve_invite_endpoint(
            Some("192.0.2.10"),
            None,
            true,
            Some(&active),
            &[],
        );
        assert_eq!(
            res,
            EndpointResolution::Resolved(InviteEndpoint {
                host: "192.0.2.10".to_owned(),
                port: 8443,
                use_tls: true,
            })
        );

        let override_port = resolve_invite_endpoint(
            Some("192.0.2.10"),
            Some(9000),
            false,
            Some(&active),
            &[],
        );
        assert_eq!(
            override_port,
            EndpointResolution::Resolved(InviteEndpoint {
                host: "192.0.2.10".to_owned(),
                port: 9000,
                use_tls: false,
            })
        );

        let no_lock = resolve_invite_endpoint(Some("dev.local"), None, false, None, &[]);
        assert_eq!(
            no_lock,
            EndpointResolution::Resolved(InviteEndpoint {
                host: "dev.local".to_owned(),
                port: DEFAULT_SERVER_PORT,
                use_tls: false,
            })
        );
    }

    #[test]
    fn resolve_endpoint_handles_non_wildcard_and_wildcard_locks_without_emitting_wildcard() {
        let loopback = lock("127.0.0.1", 7320);
        assert_eq!(
            resolve_invite_endpoint(None, None, false, Some(&loopback), &[]),
            EndpointResolution::Resolved(InviteEndpoint {
                host: "127.0.0.1".to_owned(),
                port: 7320,
                use_tls: false,
            })
        );

        let wildcard = lock("0.0.0.0", 7319);
        let one_lan = [Ipv4Addr::new(192, 168, 1, 25)];
        assert_eq!(
            resolve_invite_endpoint(None, None, false, Some(&wildcard), &one_lan),
            EndpointResolution::Resolved(InviteEndpoint {
                host: "192.168.1.25".to_owned(),
                port: 7319,
                use_tls: false,
            })
        );

        let zero_lan = resolve_invite_endpoint(None, None, false, Some(&wildcard), &[]);
        match zero_lan {
            EndpointResolution::Unresolved { hint: Some(msg) } => {
                assert!(msg.contains("--host"), "unexpected hint: {msg}");
                assert!(msg.contains("0.0.0.0:7319"), "unexpected hint: {msg}");
            }
            other => panic!("expected unresolved with hint, got {other:?}"),
        }

        let multi_lan = [
            Ipv4Addr::new(192, 168, 1, 25),
            Ipv4Addr::new(10, 0, 0, 5),
        ];
        match resolve_invite_endpoint(None, None, false, Some(&wildcard), &multi_lan) {
            EndpointResolution::Unresolved { hint: Some(msg) } => {
                assert!(msg.contains("192.168.1.25"), "unexpected hint: {msg}");
                assert!(msg.contains("10.0.0.5"), "unexpected hint: {msg}");
                assert!(msg.contains("--host"), "unexpected hint: {msg}");
            }
            other => panic!("expected unresolved with hint, got {other:?}"),
        }
    }

    #[test]
    fn resolve_endpoint_without_lock_is_quiet_unless_port_or_tls_given() {
        assert_eq!(
            resolve_invite_endpoint(None, None, false, None, &[]),
            EndpointResolution::Unresolved { hint: None }
        );
        assert!(matches!(
            resolve_invite_endpoint(None, Some(7319), false, None, &[]),
            EndpointResolution::Unresolved { hint: Some(_) }
        ));
        assert!(matches!(
            resolve_invite_endpoint(None, None, true, None, &[]),
            EndpointResolution::Unresolved { hint: Some(_) }
        ));
    }

    #[test]
    fn format_pairing_url_formats_ipv4_ipv6_tls_and_encodes_query_params() {
        let v4 = InviteEndpoint {
            host: "192.0.2.10".to_owned(),
            port: 7319,
            use_tls: false,
        };
        assert_eq!(
            format_pairing_url(&v4, "ONE_TIME_CODE", "SERVER_PUBLIC_KEY"),
            "http://192.0.2.10:7319/?code=ONE_TIME_CODE&key=SERVER_PUBLIC_KEY"
        );

        let v6_tls = InviteEndpoint {
            host: "::1".to_owned(),
            port: 8443,
            use_tls: true,
        };
        assert_eq!(
            format_pairing_url(&v6_tls, "a+b/c=", "pk-1_2~3"),
            "https://[::1]:8443/?code=a%2Bb%2Fc%3D&key=pk-1_2~3"
        );
    }
}
