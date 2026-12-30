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
  const app = await open("../App.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: {
      "POST http://127.0.0.1:7319/api/pairing/exchange": () => {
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
    await app.waitFor("id:pairing-use-loopback");
    expect(app.texts()).toContain("Pair a server");
    // Manual fields stay collapsed by default until opened.
    expect(app.shows("id:pairing-host")).toBe(false);

    // Pasting invite JSON populates host/port/key and updates the summary line.
    await app.type(
      "id:pairing-code",
      JSON.stringify({
        code: "invite-123",
        host: "192.168.1.25",
        port: 7320,
        serverPublicKey: "pk-test-xyz",
      }),
    );
    await app.waitUntil(() =>
      app.texts("id:pairing-summary").join(" ").includes("192.168.1.25:7320"),
    );
    expect(app.texts("id:pairing-summary").join(" ")).toContain("E2E key pinned");

    // Pasting a payload without serverPublicKey clears the previously pinned key.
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
      app.texts("id:pairing-summary").join(" ").includes("10.0.0.9:7321"),
    );
    expect(app.texts("id:pairing-summary").join(" ")).not.toContain("E2E key pinned");

    // Loopback shortcut resets the target to 127.0.0.1:7319.
    await app.press("id:pairing-use-loopback");
    await app.waitUntil(() =>
      app.texts("id:pairing-summary").join(" ").includes("http://127.0.0.1:7319"),
    );

    // Manual / Advanced reveals host and port inputs with parsed values.
    await app.press("id:pairing-manual-toggle");
    await app.waitFor("id:pairing-host");
    expect(app.value("id:pairing-host")).toBe("127.0.0.1");
    expect(app.value("id:pairing-port")).toBe("7319");

    await app.press("id:pairing-submit");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Pairing was rejected")),
    );
    failPairing = false;
    await app.press("id:pairing-submit");
    await app.waitFor("id:pairing-use-loopback", { state: "gone" });
    expect(app.texts()).toContain("Studio Host");
    expect(app.texts()).toContain("http://127.0.0.1:7319");
    expect(app.texts()).toContain("Waiting for server…");

    await app.press("id:open-pairing");
    await app.waitFor("text:Paired environments");
    expect(app.texts()).toContain("1 saved");
    expect(app.texts()).toContain("Reconnect");
    expect(app.texts()).toContain("Forget");
    // Forgetting requires confirmation before removing the environment.
    await app.press("text:Forget");
    await app.waitFor("text:Confirm forget");
    expect(app.texts()).toContain("1 saved");
    await app.press("text:Confirm forget");
    await app.waitUntil(() => app.texts().some((t) => t.includes("No servers paired yet")));
    expect(app.texts()).toContain("No server paired");
  } finally {
    app.dispose();
  }
});
