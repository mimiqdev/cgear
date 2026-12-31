import { describe, expect, test } from "nsh/test";

import type { AuthorizedSessionInfo } from "../contracts";
import { chamferClipPath } from "./cgearTheme";
import {
  MECHA_CHAMFER_STYLE,
  deviceIconForSession,
  formatDeviceMetaLabel,
  formatExpiryCountdown,
  formatParsedPairingSummary,
  formatRelativeTime,
  formatScopeCountLabel,
  partitionAuthorizedSessions,
  parsePairingInput,
} from "./sessionsUiLogic";

function makeSession(overrides: Partial<AuthorizedSessionInfo> & { sessionId: string; label: string }): AuthorizedSessionInfo {
  return {
    scopes: ["orchestration:read", "orchestration:operate"],
    maxRuntimeMode: "approval-required",
    createdAt: "2026-12-27T08:00:00Z",
    lastSeenAt: "2026-12-30T08:00:00Z",
    revokedAt: null,
    expiresAt: "2027-01-30T08:00:00Z",
    ...overrides,
  };
}

describe("MECHA_CHAMFER_STYLE", () => {
  test("reuses the unified top-left + bottom-right 45-degree chamfer clipPath", () => {
    expect(MECHA_CHAMFER_STYLE).toEqual({
      borderRadius: 0,
      clipPath: chamferClipPath(6),
    });
  });
});

describe("parsePairingInput", () => {
  test("parses invite JSON with endpoint and E2E key", () => {
    const parsed = parsePairingInput(
      JSON.stringify({
        code: "ABC-123",
        host: "192.168.1.42",
        port: 7319,
        useTls: true,
        serverPublicKey: "pk-xyz",
      }),
    );
    expect(parsed).toEqual({
      code: "ABC-123",
      host: "192.168.1.42",
      port: 7319,
      useTls: true,
      serverPublicKey: "pk-xyz",
    });
  });

  test("parses HTTP/HTTPS and cgear pairing URLs", () => {
    expect(
      parsePairingInput("https://10.0.0.5:8443/pair?code=tok-99&serverPublicKey=pk-url"),
    ).toEqual({
      host: "10.0.0.5",
      port: 8443,
      useTls: true,
      code: "tok-99",
      serverPublicKey: "pk-url",
    });
    expect(
      parsePairingInput("cgear://pair?host=192.168.1.9&port=7319&code=c1&tls=0"),
    ).toEqual({
      host: "192.168.1.9",
      port: 7319,
      useTls: false,
      code: "c1",
    });
    expect(
      parsePairingInput("http://192.0.2.10:7319/?code=ONE_TIME_CODE&key=SERVER_PUBLIC_KEY"),
    ).toEqual({
      host: "192.0.2.10",
      port: 7319,
      useTls: false,
      code: "ONE_TIME_CODE",
      serverPublicKey: "SERVER_PUBLIC_KEY",
    });
    expect(
      parsePairingInput("https://[::1]:8443/?code=a%2Bb%2Fc%3D&key=pk-xyz"),
    ).toEqual({
      host: "::1",
      port: 8443,
      useTls: true,
      code: "a+b/c=",
      serverPublicKey: "pk-xyz",
    });
  });

  test("returns null for plain codes and malformed payloads", () => {
    expect(parsePairingInput("SIMPLE-CODE")).toBeNull();
    expect(parsePairingInput("{broken")).toBeNull();
    expect(parsePairingInput("https://example.com/no-params")).toEqual({
      host: "example.com",
      port: 443,
      useTls: true,
    });
  });
});

describe("formatParsedPairingSummary", () => {
  test("formats endpoint URL and E2E pin status", () => {
    expect(
      formatParsedPairingSummary({
        host: "192.168.1.10",
        port: "7319",
        useTls: false,
        serverPublicKey: "pk-123",
      }),
    ).toBe("http://192.168.1.10:7319 · E2E key pinned");

    expect(
      formatParsedPairingSummary({
        host: "::1",
        port: "7319",
        useTls: true,
        serverPublicKey: "",
      }),
    ).toBe("https://[::1]:7319");
  });
});

describe("relative time and countdown", () => {
  const now = Date.parse("2026-12-30T08:10:00Z");

  test("formats relative timestamps calmly", () => {
    expect(formatRelativeTime(null, now)).toBe("Never");
    expect(formatRelativeTime("2026-12-30T08:09:45Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-12-30T08:06:00Z", now)).toBe("4m ago");
    expect(formatRelativeTime("2026-12-30T05:10:00Z", now)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-27T08:10:00Z", now)).toBe("3d ago");
  });

  test("formats invite expiry countdowns", () => {
    expect(formatExpiryCountdown("2026-12-30T08:19:58Z", now)).toEqual({
      label: "09:58",
      expired: false,
    });
    expect(formatExpiryCountdown("2026-12-30T09:15:00Z", now)).toEqual({
      label: "1h 05m",
      expired: false,
    });
    expect(formatExpiryCountdown("2026-12-30T08:09:00Z", now)).toEqual({
      label: "Expired",
      expired: true,
    });
  });
});

describe("session partitioning and icons", () => {
  const now = Date.parse("2026-12-30T08:10:00Z");

  test("separates active devices, peer links, and revoked/expired history", () => {
    const dev = makeSession({ sessionId: "s1", label: "MacBook", deviceType: "desktop", deviceOs: "macos" });
    const peer = makeSession({ sessionId: "s2", label: "Build Box", deviceType: "peer-server" });
    const revoked = makeSession({ sessionId: "s3", label: "Old Phone", deviceType: "mobile", revokedAt: "2026-12-29T00:00:00Z" });
    const expired = makeSession({ sessionId: "s4", label: "Temp Web", deviceType: "web", expiresAt: "2026-12-29T00:00:00Z" });

    const out = partitionAuthorizedSessions([dev, peer, revoked, expired], now);
    expect(out.devices.map((s) => s.sessionId)).toEqual(["s1"]);
    expect(out.peerLinks.map((s) => s.sessionId)).toEqual(["s2"]);
    expect(out.history.map((s) => s.sessionId)).toEqual(["s3", "s4"]);
  });

  test("maps device types to Kubai icons and labels", () => {
    expect(deviceIconForSession({ deviceType: "peer-server", deviceOs: null })).toBe("server");
    expect(deviceIconForSession({ deviceType: "mobile", deviceOs: "ios" })).toBe("smartphone");
    expect(deviceIconForSession({ deviceType: "tablet", deviceOs: "ios" })).toBe("tablet");
    expect(deviceIconForSession({ deviceType: "laptop", deviceOs: "macos" })).toBe("laptop");
    expect(deviceIconForSession({ deviceType: "web", deviceOs: null })).toBe("globe");
    expect(deviceIconForSession({ deviceType: "desktop", deviceOs: "linux" })).toBe("monitor");

    expect(formatDeviceMetaLabel({ deviceType: "peer-server", deviceOs: "linux" })).toBe("Peer server");
    expect(formatDeviceMetaLabel({ deviceType: "desktop", deviceOs: "darwin" })).toBe("macOS");
    expect(formatScopeCountLabel(["a"])).toBe("1 scope");
    expect(formatScopeCountLabel(["a", "b", "c"])).toBe("3 scopes");
  });
});
