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

test("pairing dialog validates and pairs over direct IP", async () => {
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
    await app.press("id:pairing-use-loopback");
    expect(app.value("id:pairing-host")).toBe("127.0.0.1");
    expect(app.value("id:pairing-port")).toBe("7319");
    await app.type("id:pairing-code", "invite-123");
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
    await app.type("id:pairing-code", "invite-2");
    await app.press("text:Forget");
    await app.waitUntil(() => app.texts().some((t) => t.includes("No servers paired yet")));
    expect(app.texts()).toContain("No server paired");
  } finally {
    app.dispose();
  }
});
