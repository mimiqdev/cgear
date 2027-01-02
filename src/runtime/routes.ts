import type { AdvertisedEndpoint } from "../contracts";
import { buildHttpBaseUrl, type DirectTarget } from "./rpcClient";

export interface ConnectionRoute {
  url: string;
  kind: "loopback" | "lan" | "tailscale" | "vpn" | "public";
  label: string;
  source: "manual" | "learned";
}

export const routeKindLabel = {
  loopback: "Local", lan: "LAN", tailscale: "Tailscale", vpn: "VPN", public: "Public",
};

function classify(host: string): ConnectionRoute["kind"] {
  if (host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]") return "loopback";
  if (host.endsWith(".ts.net") || host.startsWith("[fd7a:115c:a1e0:")) return "tailscale";
  const [a, b] = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host.split(".").map(Number) : [];
  if (a === 100 && b >= 64 && b <= 127) return "vpn";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      /^\[(f[cd]|fe[89ab])/.test(host) || /\.(lan|local)$/.test(host)) return "lan";
  return "public";
}

export function manualRoute(input: string, label?: string): ConnectionRoute {
  const url = URL.parse(input.trim());
  if (!url || !/^https?:\/\//i.test(input.trim()) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || url.port === "0") {
    throw new Error("Enter an HTTP or HTTPS server URL without credentials, path, query or fragment.");
  }
  const kind = classify(url.hostname);
  return { url: url.origin, kind, label: label?.trim() || routeKindLabel[kind], source: "manual" };
}

export function routeTarget(route: ConnectionRoute): DirectTarget {
  const url = new URL(route.url);
  const useTls = url.protocol === "https:";
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || (useTls ? 443 : 80)), useTls };
}

export function routeSummary(route: ConnectionRoute): string {
  const kind = routeKindLabel[route.kind];
  return route.kind === "loopback" ? kind : kind + " · " + new URL(route.url).hostname;
}

export function readRoutes(value: unknown, primary: DirectTarget): ConnectionRoute[] {
  const routes = new Map<string, ConnectionRoute>();
  if (Array.isArray(value)) {
    for (const r of value) {
      if (!r || typeof r.url !== "string" || typeof r.label !== "string" ||
          !Object.hasOwn(routeKindLabel, r.kind) || (r.source !== "manual" && r.source !== "learned")) continue;
      try {
        const { url } = manualRoute(r.url);
        if (!routes.has(url)) routes.set(url, { url, kind: r.kind, label: r.label, source: r.source });
      } catch { /* Ignore invalid stored addresses. */ }
    }
  }
  return routes.size ? [...routes.values()] : [manualRoute(buildHttpBaseUrl(primary))];
}

export function mergeLearnedRoutes(
  saved: ConnectionRoute[],
  endpoints: readonly AdvertisedEndpoint[],
  allowHttp: boolean,
  ignored: readonly string[] = [],
): ConnectionRoute[] {
  const routes = new Map(saved.map(route => [route.url, route]));
  for (const endpoint of endpoints) {
    let candidate: ConnectionRoute;
    try {
      candidate = manualRoute(endpoint.url, endpoint.label);
    } catch { continue; }
    // Loopback always names the client. Never infer a new loopback route from the server.
    if (candidate.kind === "loopback" || ignored.includes(candidate.url) ||
        (endpoint.kind !== "lan" && endpoint.kind !== "tailscale") ||
        (!allowHttp && candidate.url.startsWith("http:"))) continue;
    const previous = routes.get(candidate.url);
    const kind = endpoint.kind === "tailscale" ? "tailscale"
      : candidate.kind === "vpn" ? "vpn" : endpoint.kind;
    if (!previous) {
      routes.set(candidate.url, { ...candidate, kind, source: "learned" });
    } else if (previous.kind !== kind) {
      const label = previous.label === routeKindLabel[previous.kind] ? routeKindLabel[kind] : previous.label;
      routes.set(candidate.url, { ...previous, kind, label });
    }
  }
  const next = [...routes.values()];
  return next.every((route, i) => route === saved[i]) ? saved : next;
}
