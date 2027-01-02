//! Direct-IP LAN and Tailscale advertised endpoint discovery.
//!
//! Ported from upstream T3 Code (`apps/desktop/src/backend/DesktopServerExposure.ts` and
//! `apps/desktop/src/backend/tailscaleEndpointProvider.ts` @ `ac5b1a90`).

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cgear_contracts::{AdvertisedEndpoint, AdvertisedEndpointKind, AdvertisedEndpointsResponse};
use serde_json::Value;
use tokio::sync::Mutex;

const TAILSCALE_CACHE_TTL: Duration = Duration::from_secs(60);
const TAILSCALE_CMD_TIMEOUT: Duration = Duration::from_secs(2);

/// Parsed subset of `tailscale status --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TailscaleStatus {
    pub running: bool,
    pub ipv4_addresses: Vec<Ipv4Addr>,
    pub magic_dns_name: Option<String>,
}

/// Caches `tailscale status --json` output for [`TAILSCALE_CACHE_TTL`].
#[derive(Clone, Default)]
pub struct TailscaleCache {
    inner: Arc<Mutex<Option<(Instant, Option<TailscaleStatus>)>>>,
}

impl TailscaleCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get_status(&self) -> Option<TailscaleStatus> {
        {
            let guard = self.inner.lock().await;
            if let Some((fetched_at, ref cached)) = *guard
                && fetched_at.elapsed() < TAILSCALE_CACHE_TTL
            {
                return cached.clone();
            }
        }

        let fresh = read_tailscale_status().await;
        let mut guard = self.inner.lock().await;
        *guard = Some((Instant::now(), fresh.clone()));
        fresh
    }
}

/// Excludes host-only adapters and tunnels other than WireGuard from LAN discovery.
pub fn is_excluded_lan_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const PREFIXES: &[&str] = &[
        "lo",
        "docker",
        "br-",
        "veth",
        "virbr",
        "utun",
        "tailscale",
        "tun",
        "tap",
        "ppp",
        "ipsec",
        "vmnet",
        "vboxnet",
    ];
    PREFIXES.iter().any(|prefix| lower.starts_with(prefix))
}

/// Returns `true` if `ip` falls in the Tailscale / CGNAT range (`100.64.0.0/10`).
pub fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (octets[1] & 0b1100_0000) == 64
}

/// Returns `true` if `ip` is a usable LAN IPv4 address (not loopback, link-local, benchmarking, or CGNAT).
pub fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_benchmarking = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && !is_benchmarking
        && !is_tailscale_ipv4(ip)
}

/// Parses `tailscale status --json`, returning `None` for invalid JSON or non-object payloads.
///
/// When `BackendState` is present and not `"Running"`, returns `running: false` with empty
/// addresses and no MagicDNS name so stale netmap state is never advertised.
pub fn parse_tailscale_status_json(raw: &str) -> Option<TailscaleStatus> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let obj = value.as_object()?;

    let running = match obj.get("BackendState").and_then(Value::as_str) {
        Some(state) => state == "Running",
        None => true,
    };
    if !running {
        return Some(TailscaleStatus {
            running: false,
            ipv4_addresses: Vec::new(),
            magic_dns_name: None,
        });
    }

    let self_obj = obj.get("Self").and_then(Value::as_object);
    let mut ipv4_addresses = Vec::new();
    let mut seen = HashSet::new();
    if let Some(ips) = self_obj
        .and_then(|s| s.get("TailscaleIPs"))
        .and_then(Value::as_array)
    {
        for entry in ips {
            if let Some(raw_ip) = entry.as_str()
                && let Ok(ip) = raw_ip.trim().parse::<Ipv4Addr>()
                && is_tailscale_ipv4(ip)
                && seen.insert(ip)
            {
                ipv4_addresses.push(ip);
            }
        }
    }

    let magic_dns_name = self_obj
        .and_then(|s| s.get("DNSName"))
        .and_then(Value::as_str)
        .map(|dns| dns.trim().trim_end_matches('.'))
        .filter(|dns| !dns.is_empty())
        .map(ToOwned::to_owned);

    Some(TailscaleStatus {
        running: true,
        ipv4_addresses,
        magic_dns_name,
    })
}

async fn read_tailscale_status() -> Option<TailscaleStatus> {
    read_tailscale_status_from(&[
        "tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ])
    .await
}

async fn read_tailscale_status_from(candidates: &[&str]) -> Option<TailscaleStatus> {
    // Let the OS search PATH first. GUI-launched servers may only have system directories.
    for candidate in candidates {
        let mut cmd = tokio::process::Command::new(candidate);
        cmd.args(["status", "--json"]).kill_on_drop(true);
        let Ok(output) = tokio::time::timeout(TAILSCALE_CMD_TIMEOUT, cmd.output())
            .await
            .ok()?
        else {
            continue;
        };
        let status = parse_tailscale_status_json(std::str::from_utf8(&output.stdout).ok()?)?;
        // An explicit stopped state rules out fallback even if the CLI exited with an error.
        return (output.status.success() || !status.running).then_some(status);
    }
    None
}

#[derive(Default)]
struct InterfaceAddresses {
    lan: Vec<(String, Ipv4Addr)>,
    shared: Vec<(String, Ipv4Addr)>,
    tailnet_interfaces: HashSet<String>,
}

impl InterfaceAddresses {
    fn add(&mut self, name: &str, ip: Ipv4Addr) {
        if is_tailscale_ipv4(ip) {
            self.shared.push((name.to_ascii_lowercase(), ip));
        } else if is_usable_lan_ipv4(ip)
            && !is_excluded_lan_interface(name)
            && !self.lan.iter().any(|(_, address)| *address == ip)
        {
            self.lan.push((name.to_owned(), ip));
        }
    }

    fn add_ipv6(&mut self, name: &str, ip: Ipv6Addr) {
        if ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0] {
            self.tailnet_interfaces.insert(name.to_ascii_lowercase());
        }
    }

    // Resolve after enumeration because getifaddrs can return IPv6 after IPv4.
    fn is_tailnet(&self, ip: Ipv4Addr, status: Option<&TailscaleStatus>) -> bool {
        status.is_some_and(|ts| ts.running && ts.ipv4_addresses.contains(&ip))
            || self.shared.iter().any(|(name, addr)| {
                *addr == ip
                    && (name.starts_with("tailscale") || self.tailnet_interfaces.contains(name))
            })
    }

    fn tunnel_endpoints(
        &self,
        status: Option<&TailscaleStatus>,
    ) -> impl Iterator<Item = (Ipv4Addr, AdvertisedEndpointKind, &'static str)> {
        self.shared.iter().filter_map(move |(name, ip)| {
            if self.is_tailnet(*ip, status) {
                Some((*ip, AdvertisedEndpointKind::Tailscale, "Tailscale IP"))
            } else if ["utun", "tun", "tap", "wg", "ppp", "ipsec", "wireguard"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
            {
                // The direct-IP wire format groups non-Tailscale private links under LAN.
                Some((*ip, AdvertisedEndpointKind::Lan, "VPN IP"))
            } else {
                None
            }
        })
    }
}

pub fn list_lan_ipv4_addresses() -> Vec<(String, Ipv4Addr)> {
    active_addresses().lan
}

#[cfg(unix)]
fn active_addresses() -> InterfaceAddresses {
    use std::ffi::CStr;

    let mut out = InterfaceAddresses::default();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();

    // Safety: `getifaddrs` initializes `head` on return value 0, and we free it with `freeifaddrs`.
    let rc = unsafe { libc::getifaddrs(&mut head) };
    if rc != 0 || head.is_null() {
        return out;
    }

    let mut cur = head;
    while !cur.is_null() {
        // Safety: `cur` is a valid element of the linked list returned by `getifaddrs`.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        let flags = ifa.ifa_flags as i32;
        if (flags & libc::IFF_UP) == 0 || (flags & libc::IFF_LOOPBACK) != 0 {
            continue;
        }
        // Safety: `ifa_addr` is non-null and valid for reading `sa_family`.
        let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
        if family != libc::AF_INET && family != libc::AF_INET6 {
            continue;
        }
        // Safety: `ifa_name` is a NUL-terminated C string provided by `getifaddrs`.
        let Ok(name) = unsafe { CStr::from_ptr(ifa.ifa_name) }.to_str() else {
            continue;
        };
        if family == libc::AF_INET6 {
            // Safety: AF_INET6 identifies a sockaddr_in6.
            let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
            out.add_ipv6(name, Ipv6Addr::from(sin.sin6_addr.s6_addr));
            continue;
        }
        // Safety: `sa_family == AF_INET`, so `ifa_addr` points to a `sockaddr_in`.
        let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
        out.add(name, ip);
    }

    // Safety: `head` was allocated by `getifaddrs`.
    unsafe { libc::freeifaddrs(head) };
    out
}

#[cfg(not(unix))]
fn active_addresses() -> InterfaceAddresses {
    InterfaceAddresses::default()
}

fn parse_listen_addr(listen_addr: &str) -> (Option<IpAddr>, u16) {
    if let Ok(sock) = listen_addr.parse::<SocketAddr>() {
        return (Some(sock.ip()), sock.port());
    }
    let port = listen_addr
        .rsplit_once(':')
        .and_then(|(_, raw)| raw.parse::<u16>().ok())
        .unwrap_or(0);
    (None, port)
}

fn push_unique(
    endpoints: &mut Vec<AdvertisedEndpoint>,
    seen: &mut HashSet<String>,
    url: String,
    kind: AdvertisedEndpointKind,
    label: String,
    tls: bool,
) {
    if seen.insert(url.clone()) {
        endpoints.push(AdvertisedEndpoint {
            url,
            kind,
            label,
            tls,
        });
    }
}

/// Discovers direct-IP loopback, LAN, and Tailscale endpoints reachable for `listen_addr`.
pub async fn discover_advertised_endpoints(
    listen_addr: &str,
    tailscale_cache: &TailscaleCache,
) -> AdvertisedEndpointsResponse {
    let (ip_opt, port) = parse_listen_addr(listen_addr);
    let mut endpoints = Vec::new();
    let mut seen = HashSet::new();

    push_unique(
        &mut endpoints,
        &mut seen,
        format!("http://127.0.0.1:{port}"),
        AdvertisedEndpointKind::Loopback,
        "This machine".to_owned(),
        false,
    );

    let Some(ip) = ip_opt else {
        return AdvertisedEndpointsResponse { endpoints };
    };

    if ip.is_unspecified() {
        let addresses = active_addresses();
        for (iface, lan_ip) in &addresses.lan {
            push_unique(
                &mut endpoints,
                &mut seen,
                format!("http://{lan_ip}:{port}"),
                AdvertisedEndpointKind::Lan,
                format!("Local network ({iface})"),
                false,
            );
        }

        let status = tailscale_cache.get_status().await;
        for (ts_ip, kind, label) in addresses.tunnel_endpoints(status.as_ref()) {
            push_unique(
                &mut endpoints,
                &mut seen,
                format!("http://{ts_ip}:{port}"),
                kind,
                label.to_owned(),
                false,
            );
        }
        if let Some(dns) = status
            .filter(|ts| ts.running)
            .and_then(|ts| ts.magic_dns_name)
        {
            push_unique(
                &mut endpoints,
                &mut seen,
                format!("http://{dns}:{port}"),
                AdvertisedEndpointKind::Tailscale,
                "Tailscale MagicDNS".to_owned(),
                false,
            );
        }
    } else if !ip.is_loopback() {
        let shared = matches!(ip, IpAddr::V4(v4) if is_tailscale_ipv4(v4));
        let is_ts = match ip {
            IpAddr::V4(v4) if shared => {
                active_addresses().is_tailnet(v4, tailscale_cache.get_status().await.as_ref())
            }
            IpAddr::V6(v6) => v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
            _ => false,
        };
        let host = match ip {
            IpAddr::V4(v4) => v4.to_string(),
            IpAddr::V6(v6) => format!("[{v6}]"),
        };
        push_unique(
            &mut endpoints,
            &mut seen,
            format!("http://{host}:{port}"),
            if is_ts {
                AdvertisedEndpointKind::Tailscale
            } else {
                AdvertisedEndpointKind::Lan
            },
            if is_ts {
                "Tailscale IP".to_owned()
            } else if shared {
                "VPN IP".to_owned()
            } else {
                "Local network".to_owned()
            },
            false,
        );
        if is_ts
            && let Some(ts) = tailscale_cache.get_status().await
            && ts.running
            && let Some(dns) = ts.magic_dns_name
        {
            push_unique(
                &mut endpoints,
                &mut seen,
                format!("http://{dns}:{port}"),
                AdvertisedEndpointKind::Tailscale,
                "Tailscale MagicDNS".to_owned(),
                false,
            );
        }
    }

    AdvertisedEndpointsResponse { endpoints }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_search_skips_missing_binaries_and_respects_the_first_status() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let cli = dir.join("Tailscale");
        std::fs::write(
            &cli,
            r#"#!/bin/sh
[ "$*" = "status --json" ] || exit 1
echo '{"BackendState":"Stopped"}'
exit 1
"#,
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
        let status =
            read_tailscale_status_from(&["/missing/tailscale", cli.to_str().unwrap()]).await;
        std::fs::remove_dir_all(dir).unwrap();
        assert!(!status.unwrap().running);
    }

    #[test]
    fn active_tunnels_use_interface_identity_or_running_cli() {
        let mut addresses = InterfaceAddresses::default();
        let first = Ipv4Addr::new(100, 64, 1, 1);
        let second = Ipv4Addr::new(100, 100, 2, 2);
        addresses.add("utun4", first);
        addresses.add("tailscale0", second);
        addresses.add("eth0", Ipv4Addr::new(100, 70, 1, 9));
        let labels = |status| {
            addresses
                .tunnel_endpoints(status)
                .map(|(_, _, label)| label)
                .collect::<Vec<_>>()
        };
        assert_eq!(labels(None), ["VPN IP", "Tailscale IP"]);
        let running = parse_tailscale_status_json(
            r#"{"BackendState":"Running","Self":{"TailscaleIPs":["100.64.1.1"]}}"#,
        )
        .unwrap();
        assert_eq!(labels(Some(&running)), ["Tailscale IP", "Tailscale IP"]);
    }

    #[test]
    fn ula_identifies_only_its_own_adapter_even_without_cli() {
        let mut addresses = InterfaceAddresses::default();
        addresses.add("utun0", Ipv4Addr::new(100, 64, 1, 1));
        addresses.add("wg0", Ipv4Addr::new(100, 127, 1, 2));
        addresses.add_ipv6("utun0", "fd7a:115c:a1e0::1234".parse().unwrap());
        addresses.add_ipv6("wg0", "fd7a:115c:a1e1::1".parse().unwrap());
        let stopped = parse_tailscale_status_json(r#"{"BackendState":"Stopped"}"#).unwrap();
        let labels: Vec<_> = addresses
            .tunnel_endpoints(Some(&stopped))
            .map(|(_, _, label)| label)
            .collect();
        assert_eq!(labels, ["Tailscale IP", "VPN IP"]);
    }

    #[test]
    fn usable_wireguard_addresses_are_lan_candidates() {
        let mut addresses = InterfaceAddresses::default();
        let ip = Ipv4Addr::new(10, 1, 2, 3);
        for name in [
            "lo0",
            "docker0",
            "br-a",
            "veth1",
            "virbr0",
            "vmnet1",
            "vboxnet0",
            "ppp0",
            "ipsec0",
            "tun0",
            "tap0",
            "utun4",
            "tailscale0",
        ] {
            addresses.add(name, ip);
        }
        addresses.add("wg0", Ipv4Addr::LOCALHOST);
        addresses.add("wg0", Ipv4Addr::new(169, 254, 3, 4));
        addresses.add("wg0", ip);
        assert_eq!(addresses.lan, vec![("wg0".to_owned(), ip)]);
        assert!(addresses.shared.is_empty());
    }
}
