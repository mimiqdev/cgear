import { manualRoute } from "../runtime/routes";
import { expect, test } from "nsh/test";

import type { AdvertisedEndpointsResponse, PeerLinkRecord } from "../contracts";
import type { SavedEnvironment } from "../runtime";
import {
  classifyPeerLinkHealth,
  computeLinkBackOffer,
  filterBrokerableTargetEnvironments,
  hasReversePeerLink,
  peerAddressItems,
  peerTargetTitle,
  rankRoutableEndpoints,
  routablePeerAddresses,
  selectPeerEndpoints,
} from "./peerLinkPairing";

function makeEnv(overrides: Partial<SavedEnvironment> = {}): SavedEnvironment {
  return {
    environmentId: "env-source",
    displayName: "Source",
    routes: [manualRoute("http://192.168.1.10:7319")],
    host: "192.168.1.10",
    port: 7319,
    useTls: false,
    token: "tok",
    sessionId: "sess-1",
    maxRuntimeMode: "approval-required",
    ...overrides,
  };
}

function makeLink(overrides: Partial<PeerLinkRecord> = {}): PeerLinkRecord {
  return {
    id: "peer-1",
    peerEnvironmentId: "env-target",
    peerName: "Target",
    peerBaseUrl: "http://100.64.0.2:7319",
    maxRuntimeMode: "approval-required",
    accessTokenHint: "...1234",
    createdAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

test("rankRoutableEndpoints strips loopback and ranks Tailscale before LAN", () => {
  const response: AdvertisedEndpointsResponse = {
    endpoints: [
      { url: "http://127.0.0.1:7319", kind: "loopback", label: "This machine", tls: false },
      { url: "http://localhost:7319", kind: "loopback", label: "Localhost", tls: false },
      { url: "http://[::1]:7319", kind: "loopback", label: "IPv6 loopback", tls: false },
      { url: "http://192.168.1.20:7319", kind: "lan", label: "LAN", tls: false },
      { url: "http://100.64.0.20:7319", kind: "tailscale", label: "Tailscale IP", tls: false },
      { url: "https://box.tailnet.ts.net:7319", kind: "tailscale", label: "Tailscale HTTPS", tls: true },
    ],
  };

  const ranked = rankRoutableEndpoints(response);
  expect(ranked).not.toBeNull();
  expect(ranked?.primary).toEqual({
    host: "box.tailnet.ts.net",
    port: 7319,
    useTls: true,
    baseUrl: "https://box.tailnet.ts.net:7319",
  });
  expect(ranked?.alternateUrls).toEqual([
    "http://100.64.0.20:7319",
    "http://192.168.1.20:7319",
  ]);
});

test("rankRoutableEndpoints returns null when only loopback endpoints exist", () => {
  const response: AdvertisedEndpointsResponse = {
    endpoints: [
      { url: "http://127.0.0.1:7319", kind: "loopback", label: "This machine", tls: false },
      { url: "http://localhost:7319", kind: "lan", label: "Misclassified localhost", tls: false },
      { url: "http://[::1]:7319", kind: "tailscale", label: "Misclassified ::1", tls: false },
    ],
  };

  expect(rankRoutableEndpoints(response)).toBeNull();
  expect(
    rankRoutableEndpoints(null, { routes: [manualRoute("http://127.0.0.1:7319")] }),
  ).toBeNull();
});

test("filterBrokerableTargetEnvironments excludes source, offline, and already-linked servers", () => {
  const source = makeEnv({ environmentId: "env-a", displayName: "A" });
  const targetReady = makeEnv({ environmentId: "env-b", displayName: "B" });
  const targetLinked = makeEnv({ environmentId: "env-c", displayName: "C" });
  const targetOffline = makeEnv({ environmentId: "env-d", displayName: "D" });
  const targetRevokedLink = makeEnv({ environmentId: "env-e", displayName: "E" });

  const result = filterBrokerableTargetEnvironments(
    "env-a",
    [source, targetReady, targetLinked, targetOffline, targetRevokedLink],
    (id) => id !== "env-d",
    [
      makeLink({ id: "l1", peerEnvironmentId: "env-c" }),
      makeLink({ id: "l2", peerEnvironmentId: "env-e", revokedAt: "2026-12-25T01:00:00.000Z" }),
    ],
  );

  expect(result.map((e) => e.environmentId)).toEqual(["env-b", "env-e"]);
});

test("computeLinkBackOffer offers bidirectional link when source has write access, routable endpoints, and no reverse link", () => {
  const source = makeEnv({ environmentId: "env-a", displayName: "Studio" });
  const target = makeEnv({ environmentId: "env-b", displayName: "Laptop" });
  const sourceEndpoints: AdvertisedEndpointsResponse = {
    endpoints: [
      { url: "http://127.0.0.1:7319", kind: "loopback", label: "Loopback", tls: false },
      { url: "http://192.168.1.10:7319", kind: "lan", label: "LAN", tls: false },
      { url: "http://100.64.0.10:7319", kind: "tailscale", label: "Tailscale", tls: false },
    ],
  };

  const offer = computeLinkBackOffer(source, target, sourceEndpoints, [], true);
  expect(offer.offered).toBe(true);
  if (offer.offered) {
    expect(offer.primary.baseUrl).toBe("http://100.64.0.10:7319");
    expect(offer.alternateUrls).toEqual(["http://192.168.1.10:7319"]);
  }
});

test("computeLinkBackOffer blocks when missing access:write, loopback-only, or reverse link already exists", () => {
  const source = makeEnv({ environmentId: "env-a", displayName: "Studio", host: "127.0.0.1" });
  const target = makeEnv({ environmentId: "env-b", displayName: "Laptop" });
  const routable: AdvertisedEndpointsResponse = {
    endpoints: [
      { url: "http://100.64.0.10:7319", kind: "tailscale", label: "Tailscale", tls: false },
    ],
  };
  const loopbackOnly: AdvertisedEndpointsResponse = {
    endpoints: [
      { url: "http://127.0.0.1:7319", kind: "loopback", label: "Loopback", tls: false },
    ],
  };

  const noScope = computeLinkBackOffer(source, target, routable, [], false);
  expect(noScope.offered).toBe(false);
  if (!noScope.offered) {
    expect(noScope.reason).toContain("Studio");
  }

  const loopbackBlocked = computeLinkBackOffer(source, target, loopbackOnly, [], true);
  expect(loopbackBlocked.offered).toBe(false);
  if (!loopbackBlocked.offered) {
    expect(loopbackBlocked.reason).toContain("LAN or Tailscale");
  }

  const existingReverse = computeLinkBackOffer(
    source,
    target,
    routable,
    [makeLink({ peerEnvironmentId: "env-a" })],
    true,
  );
  expect(existingReverse.offered).toBe(false);
  if (!existingReverse.offered) {
    expect(existingReverse.reason).toContain("already links back");
  }
});

test("classifyPeerLinkHealth returns healthy, degraded, and unknown states", () => {
  expect(classifyPeerLinkHealth(makeLink())).toEqual({
    state: "unknown",
    label: "Unknown",
    detail: null,
  });

  expect(
    classifyPeerLinkHealth(
      makeLink({
        lastCheckedAt: "2026-12-25T00:01:00.000Z",
        lastReachableAt: "2026-12-25T00:01:00.000Z",
        lastError: null,
      }),
    ),
  ).toEqual({
    state: "healthy",
    label: "Healthy",
    detail: null,
  });

  expect(
    classifyPeerLinkHealth(
      makeLink({
        lastCheckedAt: "2026-12-25T00:02:00.000Z",
        lastReachableAt: "2026-12-25T00:01:00.000Z",
        lastError: "Connection refused",
      }),
    ),
  ).toEqual({
    state: "degraded",
    label: "Unreachable",
    detail: "Connection refused",
  });
});

test("hasReversePeerLink detects active reverse link and ignores revoked ones", () => {
  const link = makeLink({ peerEnvironmentId: "env-b" });

  expect(
    hasReversePeerLink("env-a", link, () => [
      makeLink({ id: "rev-1", peerEnvironmentId: "env-a" }),
    ]),
  ).toBe(true);

  expect(
    hasReversePeerLink("env-a", link, () => [
      makeLink({
        id: "rev-2",
        peerEnvironmentId: "env-a",
        revokedAt: "2026-12-25T01:00:00.000Z",
      }),
    ]),
  ).toBe(false);
});

test("peer target labels follow the live client route", () => {
  expect(peerTargetTitle(makeEnv(), null)).toBe("Source");
  expect(peerTargetTitle(makeEnv(), manualRoute("http://[::1]"))).toBe("Source (Local)");
  expect(peerTargetTitle(makeEnv(), manualRoute("https://box.ts.net"))).toBe("Source (Tailscale · box.ts.net)");
});

test("automatic and pinned choices share labeled, distinct routable addresses", () => {
  const addresses = routablePeerAddresses({
    endpoints: [
      { kind: "loopback", label: "This machine", url: "http://127.0.0.1:7319", tls: false },
      { kind: "lan", label: "Local network (en0)", url: "http://192.168.1.2:7319", tls: false },
      { kind: "tailscale", label: "Tailscale IP", url: "http://100.64.0.2:7319", tls: false },
      { kind: "tailscale", label: "MagicDNS", url: "https://host.ts.net:8443", tls: true },
      { kind: "lan", label: "Duplicate", url: "http://192.168.1.2:7319/", tls: false },
    ],
  });
  expect(peerAddressItems(addresses)).toEqual([
    { value: "auto", title: "Auto (try all advertised)" },
    { value: "https://host.ts.net:8443", title: "MagicDNS · https://host.ts.net:8443" },
    { value: "http://100.64.0.2:7319", title: "Tailscale IP · http://100.64.0.2:7319" },
    { value: "http://192.168.1.2:7319", title: "Local network (en0) · http://192.168.1.2:7319" },
  ]);
  expect(selectPeerEndpoints(addresses, "auto")?.alternateUrls).toEqual([
    "http://100.64.0.2:7319", "http://192.168.1.2:7319",
  ]);
  expect(selectPeerEndpoints(addresses, "http://192.168.1.2:7319")).toEqual({
    primary: { host: "192.168.1.2", port: 7319, useTls: false, baseUrl: "http://192.168.1.2:7319" },
    alternateUrls: [],
  });
  expect(selectPeerEndpoints(addresses, "http://stale:7319")).toBeNull();
});

test("only failed discovery may use a routable saved address", () => {
  expect(peerAddressItems(routablePeerAddresses({ endpoints: [] }, makeEnv()))).toEqual([]);
  expect(peerAddressItems(routablePeerAddresses(null, makeEnv()))).toEqual([
    { value: "auto", title: "LAN · http://192.168.1.10:7319" },
  ]);
});
