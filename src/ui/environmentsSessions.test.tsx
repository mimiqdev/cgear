import { describe, expect, open, test } from "nsh/test";

async function openFixture() {
  return open("./environmentsSessions.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 900,
  });
}

describe("EnvironmentsSessionsSection", () => {
  test("groups active Devices vs Peer links, hides scopes behind popover, and protects This device", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:settings-sessions-group-devices");
      expect(app.texts()).toContain("Authorized Sessions (4)");
      expect(app.texts()).toContain("Devices (3)");
      expect(app.texts()).toContain("Peer server links (1)");
      expect(app.texts()).toContain("This device");

      // No redundant green Active pill on every session row.
      expect(app.texts("id:settings-sessions-group-devices")).not.toContain("Active");
      expect(app.texts("id:settings-sessions-group-peers")).not.toContain("Active");

      // Raw scopes are hidden until toggled open.
      expect(app.texts()).not.toContain("orchestration:operate");
      await app.press("id:settings-session-scopes-sess-self");
      await app.waitUntil(() => app.texts().includes("providers:manage"));

      // This device has no one-click Revoke button; it uses Sign out with confirmation.
      expect(app.shows("id:settings-session-revoke-sess-self")).toBe(false);
      expect(app.shows("id:settings-session-signout-sess-self")).toBe(true);
      await app.press("id:settings-session-signout-sess-self");
      await app.waitFor("id:settings-session-confirm-sess-self");
      expect(app.texts("id:fixture-revoked-ids")[0]).toBe("");
    } finally {
      app.dispose();
    }
  });

  test("Revoke all other devices requires confirmation and history loads/clears lazily", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:settings-sessions-revoke-all");
      expect(app.texts("id:fixture-history-fetches")[0]).toBe("0");

      // Opening history fetches ?includeRevoked=true and shows Old Laptop.
      await app.press("id:settings-sessions-history-toggle");
      await app.waitUntil(() => app.texts("id:fixture-history-fetches")[0] === "1");
      await app.waitFor("id:settings-session-history-sess-revoked-1");
      // Header count stays active-only (4).
      expect(app.texts()).toContain("Authorized Sessions (4)");

      // Collapsing, refreshing active-only, then re-expanding history reloads ?includeRevoked=true.
      await app.press("id:settings-sessions-history-toggle");
      await app.press("id:settings-sessions-refresh");
      await app.press("id:settings-sessions-history-toggle");
      await app.waitUntil(() => app.texts("id:fixture-history-fetches")[0] === "2");
      await app.waitFor("id:settings-session-history-sess-revoked-1");

      // Clear history confirms and calls purgeRevokedSessions.
      await app.press("id:settings-sessions-clear-history");
      await app.waitFor("id:settings-sessions-clear-history-confirm");
      await app.press("id:settings-sessions-clear-history-confirm");
      await app.waitUntil(() => app.texts("id:fixture-purge-calls")[0] === "1");
      expect(app.shows("id:settings-session-history-sess-revoked-1")).toBe(false);

      // Revoke all other devices confirms before revoking non-self sessions.
      await app.press("id:settings-sessions-revoke-all");
      await app.waitFor("id:settings-sessions-revoke-all-confirm");
      await app.press("id:settings-sessions-revoke-all-confirm");
      await app.waitUntil(() => app.texts().includes("Authorized Sessions (1)"));
      const revoked = app.texts("id:fixture-revoked-ids")[0];
      expect(revoked).toContain("sess-other-1");
      expect(revoked).toContain("sess-other-2");
      expect(revoked).toContain("sess-peer-1");
      expect(revoked).not.toContain("sess-self");
    } finally {
      app.dispose();
    }
  });

  test("generated invite uses recessed well and collapses payload details", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:settings-invite-generate");
      await app.press("id:settings-invite-generate");
      await app.waitFor("id:settings-invite-result");
      expect(app.texts()).toContain("INV-268-XYZ");
      expect(app.shows("id:settings-invite-copy-json")).toBe(true);
      expect(app.shows("id:settings-invite-countdown")).toBe(true);
      expect(app.shows("id:settings-invite-server-public-key")).toBe(false);
      expect(app.shows("id:settings-invite-json-payload")).toBe(false);

      await app.press("id:settings-invite-details-toggle");
      await app.waitFor("id:settings-invite-server-public-key");
      expect(app.shows("id:settings-invite-json-payload")).toBe(true);
      const payloadText = app.texts("id:settings-invite-json-payload").join("");
      expect(JSON.parse(payloadText)).toEqual({
        code: "INV-268-XYZ",
        host: "192.168.1.10",
        port: 7319,
        useTls: false,
        serverPublicKey: "x25519-pub-key-sample",
      });
    } finally {
      app.dispose();
    }
  });

  test("Re-pair passes full server prefill with expectedEnvironmentId", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:pairing-env-repair-env-3");
      await app.press("id:pairing-env-repair-env-3");
      await app.waitUntil(() => app.texts("id:fixture-last-prefill")[0] !== "");
      expect(JSON.parse(app.texts("id:fixture-last-prefill")[0])).toEqual({
        environmentId: "env-3",
        label: "Revoked Box",
        host: "10.0.0.99",
        port: 7443,
        useTls: true,
      });
    } finally {
      app.dispose();
    }
  });

  test("clears PeerLinksPanel sourceEndpoints immediately when switching servers", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:peer-also-link-back");
      await app.press("id:fixture-switch-env-3");
      await app.waitUntil(() => !app.shows("id:peer-also-link-back"));
      await app.press("id:fixture-resolve-env-3");
      await app.waitUntil(() =>
        app.texts().some((t) => t.includes("Source server has no LAN or Tailscale address")),
      );
      expect(app.shows("id:peer-also-link-back")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("reads target server store via getStore and offers one-click Invite on connected paired servers only", async () => {
    const app = await openFixture();
    try {
      await app.waitFor("id:settings-paired-servers-list");
      // Viewing env-1 while workspace activeEnvironmentId is env-2 must read env-1's version (0.9.1, not 0.8.0).
      expect(app.texts("id:settings-server-version").join(" ")).toContain("0.9.1");
      expect(app.texts("id:settings-server-version").join(" ")).not.toContain("0.8.0");

      // Connected row (env-1) shows one-click Invite; disconnected row (env-2) does not.
      expect(app.shows("id:pairing-env-invite-env-1")).toBe(true);
      expect(app.shows("id:pairing-env-invite-env-2")).toBe(false);

      await app.press("id:pairing-env-invite-env-1");
      await app.waitUntil(() => app.texts("id:fixture-invite-calls")[0] === "env-1");
    } finally {
      app.dispose();
    }
  });
});
