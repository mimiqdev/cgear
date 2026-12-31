import { expect, open, test } from "nsh/test";

const pairingResponse = {
  sessionId: "sess-test-1",
  accessToken: "dummy-access-value",
  maxRuntimeMode: "approval-required",
  expiresAt: "2027-01-01T00:00:00Z",
  scopes: ["orchestration:read", "orchestration:operate"],
  environment: {
    environmentId: "env-test-1",
    name: "Studio Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7319",
    requiresPairing: true,
    providers: [
      {
        instanceId: "pi",
        driver: "pi",
        displayName: "Pi",
        enabled: true,
        status: { type: "ready" },
        capabilities: {
          sessions: {
            supportsModelSwitchInSession: true,
            supportsRuntimeModeSwitchInSession: true,
            canResumeAfterRestart: true,
          },
          turns: {
            supportsInterrupt: true,
            supportsActiveSteering: true,
            supportsQueuedMessages: true,
            emitsTurnStarted: true,
            emitsTurnCompleted: true,
          },
          streaming: {
            streamsAssistantText: true,
            streamsReasoning: true,
            streamsToolOutput: true,
          },
          tools: {
            emitsToolStarted: true,
            emitsToolCompleted: true,
            supportsMcpTools: true,
          },
          approvals: {
            supportsCommandApproval: true,
            supportsFileChangeApproval: true,
            supportsStructuredQuestions: true,
          },
          runtimePolicyEnforcement: "native",
        },
        models: [
          { id: "default", label: "Pi default", isDefault: true, options: [] },
        ],
      },
    ],
  },
};

test("pairing dialog parses invite payloads, toggles manual fields, and confirms forget", async () => {
  let failPairing = true;
  let pairingRequests = 0;
  const app = await open("../App.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: {
      "POST http://127.0.0.1:7319/api/pairing/exchange": () => {
        pairingRequests += 1;
        if (failPairing) {
          return {
            status: 401,
            body: { code: "invalid_invite", message: "invite expired", retryable: false },
          };
        }
        return { status: 200, body: pairingResponse };
      },
    },
  });
  try {
    await app.waitFor("id:pairing-code");
    expect(app.texts()).toContain("Pair a server");
    // Segmented mode starts on Paste Invite without duplicate Paired servers or Peer links.
    expect(app.shows("id:pairing-tab-invite")).toBe(true);
    expect(app.shows("id:pairing-tab-manual")).toBe(true);
    expect(app.shows("id:pairing-tab-peer-links")).toBe(false);
    expect(app.shows("id:pairing-host")).toBe(false);
    expect(app.texts()).not.toContain("Paired servers");

    // Pasting invite JSON populates host/port/tls/key and updates the summary line.
    await app.type(
      "id:pairing-code",
      JSON.stringify({
        code: "invite-123",
        host: "192.168.1.25",
        port: 7320,
        useTls: true,
        serverPublicKey: "pk-test-xyz",
      }),
    );
    await app.waitUntil(() =>
      app.texts("id:pairing-summary").join(" ").includes("https://192.168.1.25:7320"),
    );
    expect(app.texts("id:pairing-summary").join(" ")).toContain("E2E key pinned");

    // Pasting a payload without serverPublicKey or useTls clears both (defaults useTls to false).
    await app.clear("id:pairing-code");
    await app.type(
      "id:pairing-code",
      JSON.stringify({
        code: "invite-no-key",
        host: "10.0.0.9",
        port: 7321,
      }),
    );
    await app.waitUntil(() =>
      app.texts("id:pairing-summary").join(" ").includes("http://10.0.0.9:7321"),
    );
    expect(app.texts("id:pairing-summary").join(" ")).not.toContain("E2E key pinned");

    // Clearing Paste Invite leaves no stale summary and blocks empty submit without hitting network.
    await app.clear("id:pairing-code");
    await app.waitUntil(() =>
      app.texts("id:pairing-summary").join(" ").includes("Paste an invite JSON payload"),
    );
    await app.press("id:pairing-submit");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Paste an invite JSON payload or pairing URL")),
    );
    expect(pairingRequests).toBe(0);

    // Invalid Paste Invite input shows a validation error instead of submitting stale manual fields.
    await app.type("id:pairing-code", "not-valid-invite");
    await app.press("id:pairing-submit");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Could not parse the invite")),
    );
    expect(pairingRequests).toBe(0);

    // Switch to Manual IP tab: host/port/pairing code appear top-to-bottom with Local 127.0.0.1 quick-fill.
    await app.press("id:pairing-tab-manual");
    await app.waitFor("id:pairing-host");
    await app.waitFor("id:pairing-code-manual");
    await app.waitFor("id:pairing-use-loopback");
    expect(app.shows("id:pairing-server-public-key")).toBe(false);
    await app.press("id:pairing-use-loopback");
    await app.waitUntil(() => app.value("id:pairing-host") === "127.0.0.1");
    expect(app.value("id:pairing-port")).toBe("7319");
    await app.type("id:pairing-code-manual", "MANUAL-CODE-1");

    // Advanced reveals optional device label and X25519 key input.
    await app.press("id:pairing-manual-toggle");
    await app.waitFor("id:pairing-server-public-key");

    await app.press("id:pairing-submit");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Pairing was rejected")),
    );
    failPairing = false;
    await app.press("id:pairing-submit");
    await app.waitFor("id:pairing-submit", { state: "gone" });
    expect(app.texts()).toContain("Studio Host");
    expect(app.texts()).toContain("http://127.0.0.1:7319");
    expect(app.texts()).toContain("Waiting for server…");

    // Clicking the Servers button when paired navigates straight to Settings → CLIENT → Paired Servers.
    await app.press("id:open-pairing");
    await app.waitFor("id:settings-paired-servers-list");
    expect(app.texts()).toContain("Paired Servers");
    expect(app.texts()).toContain("Paired Servers (1)");
    expect(app.texts()).toContain("Reconnect");
    expect(app.texts()).toContain("Forget");
    // Server-scoped controls stay out of CLIENT → Paired Servers.
    expect(app.texts()).not.toContain("Peer Links (0)");
    expect(app.shows("id:settings-server-scope-bar")).toBe(false);
    // Forgetting requires confirmation before removing the environment.
    await app.press("id:pairing-env-forget-env-test-1");
    await app.waitFor("text:Confirm forget");
    expect(app.texts()).toContain("Paired Servers (1)");
    await app.press("text:Confirm forget");
    await app.waitUntil(() => app.texts().some((t) => t.includes("No servers paired yet")));
    expect(app.texts()).toContain("Paired Servers (0)");
    await app.waitFor("id:pairing-submit");
  } finally {
    app.dispose();
  }
});
