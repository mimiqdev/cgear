import { expect, test } from "nsh/test";
import { manualRoute, mergeLearnedRoutes, routeTarget } from "./routes";

test("routes classify direct addresses and normalize origins", () => {
  expect(manualRoute("http://[::1]:7319").kind).toBe("loopback");
  expect(manualRoute("http://192.168.6.155").kind).toBe("lan");
  expect(manualRoute("http://100.127.0.1").kind).toBe("vpn");
  expect(manualRoute("http://100.128.0.1").kind).toBe("public");
  expect(manualRoute("http://[fd7a:115c:a1e0::1]").kind).toBe("tailscale");
  const route = manualRoute(" HTTPS://host.ts.net:443/ ");
  expect(route.kind).toBe("tailscale");
  expect(route.url).toBe("https://host.ts.net");
  expect(routeTarget(route)).toEqual({ host: "host.ts.net", port: 443, useTls: true });
  for (const url of ["ftp://host", "http://user@host", "https://host/path", "http://host?token=x", "garbage"]) {
    expect(() => manualRoute(url)).toThrow();
  }
});

test("discovery preserves manual priority and labels, identifies Tailscale and skips loopback", () => {
  const saved = [manualRoute("https://proxy.example"), manualRoute("http://100.64.0.1", "Desk")];
  const endpoints = [
    { url: "http://127.0.0.1", kind: "loopback", label: "Local", tls: false },
    { url: "http://100.64.0.1/", kind: "tailscale", label: "Tailscale IP", tls: false },
    { url: "http://100.66.0.2", kind: "lan", label: "VPN IP", tls: false },
    { url: "http://100.66.0.2:80/", kind: "lan", label: "VPN IP", tls: false },
  ] as const;
  expect(mergeLearnedRoutes(saved, [...endpoints], false)).toBe(saved);
  const routes = mergeLearnedRoutes(saved, [...endpoints], true);
  expect(routes).toEqual([saved[0], { ...saved[1], kind: "tailscale" },
    { url: "http://100.66.0.2", kind: "vpn", source: "learned", label: "VPN IP" }]);
  expect(mergeLearnedRoutes(routes, [...endpoints], true)).toBe(routes);
});
