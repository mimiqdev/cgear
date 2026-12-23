import { expect, open, test } from "nsh/test";

function makeEnvironment(environmentId: string, name: string, port: number) {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${port}`,
    requiresPairing: true,
    providers: [],
  };
}

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7491/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-alpha", "Alpha", 7491),
      },
    }),
    "POST http://127.0.0.1:7492/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: "tok-beta",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-beta", "Beta", 7492),
      },
    }),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "GET http://127.0.0.1:*/api/settings": () => ({
      status: 200,
      body: {
        defaultRuntimeMode: "approval-required",
        defaultWorkspaceMode: "shared",
        autoTitleEnabled: true,
        automaticGitFetchInterval: 30_000,
        piBin: null,
        codexBin: null,
        agyBin: null,
        agyGeminiDir: null,
        customInstructions: null,
        autoCompactThresholdTokens: null,
        autoCompactIdleMinutes: null,
      },
    }),
    "GET http://127.0.0.1:*/api/environment": () => ({
      status: 200,
      body: makeEnvironment("env-alpha", "Alpha", 7491),
    }),
    "GET http://127.0.0.1:*/api/mcp-servers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/sessions": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/tasks": () => ({ status: 200, body: [] }),
  };
}

test("live preview, revert, Escape priority, apply, undo and reset to Auto", async () => {
  const app = await open("./appearanceSettings.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-settings");
    await app.waitFor("id:settings-appearance-panel");

    // Initial state: Auto saved, all three wireframe tiles & legacy Select present.
    expect(app.shows("id:settings-theme")).toBe(true);
    expect(app.shows("id:settings-theme-tile-system")).toBe(true);
    expect(app.shows("id:settings-theme-tile-light")).toBe(true);
    expect(app.shows("id:settings-theme-tile-dark")).toBe(true);
    expect(app.shows("id:settings-theme-preview-bar")).toBe(false);
    expect(app.texts()).toContain("saved:system");
    expect(app.texts()).toContain("saves:0");

    // Clicking Dark tile previews live without persisting.
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-preview-bar");
    expect(app.texts()).toContain("live:dark");
    expect(app.texts()).toContain("saved:system");
    expect(app.texts()).toContain("saves:0");

    // Escape reverts preview without closing the dialog.
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:settings-theme-preview-bar"));
    expect(app.texts()).toContain("dialog:open");
    expect(app.texts()).toContain("saved:system");
    expect(app.texts()).toContain("saves:0");

    // Preview Light, then Revert button returns to saved.
    await app.press("id:settings-theme-tile-light");
    await app.waitFor("id:settings-theme-preview-bar");
    expect(app.texts()).toContain("live:light");
    await app.press("id:settings-theme-revert");
    await app.waitUntil(() => !app.shows("id:settings-theme-preview-bar"));
    expect(app.texts()).toContain("saves:0");

    // Preview Dark, Apply persists and enables Undo.
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-apply");
    await app.press("id:settings-theme-apply");
    await app.waitUntil(() => app.texts().includes("saved:dark"));
    expect(app.texts()).toContain("saves:1");
    expect(app.shows("id:settings-saved-pill")).toBe(true);
    expect(app.shows("id:settings-theme-undo")).toBe(true);
    expect(app.shows("id:settings-theme-reset")).toBe(true);

    // Undo restores Auto.
    await app.press("id:settings-theme-undo");
    await app.waitUntil(() => app.texts().includes("saved:system"));
    expect(app.texts()).toContain("saves:2");
    expect(app.shows("id:settings-theme-undo")).toBe(false);
    expect(app.shows("id:settings-theme-reset")).toBe(false);

    // Apply Dark again, then Reset to Auto.
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-apply");
    await app.press("id:settings-theme-apply");
    await app.waitUntil(() => app.texts().includes("saved:dark"));
    await app.press("id:settings-theme-reset");
    await app.waitUntil(() => app.texts().includes("saved:system"));
    expect(app.shows("id:settings-theme-undo")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("keyboard Arrow navigation previews, search clears before preview, and close reverts unapplied preview", async () => {
  const app = await open("./appearanceSettings.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-settings");
    await app.waitFor("id:settings-theme-tile-system");

    // Search "theme" and press Enter to land focus on the active tile, then ArrowRight -> Light, ArrowRight -> Dark.
    await app.type("id:settings-search-input", "theme");
    await app.waitFor("id:settings-search-result-theme");
    await app.keyboard.press("Enter");
    await app.wait(40);

    // Clear search with Escape first (preview not active yet).
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.value("id:settings-search-input") === "");
    expect(app.texts()).toContain("dialog:open");

    // Press tile to focus, then ArrowRight previews Light, ArrowRight previews Dark.
    await app.press("id:settings-theme-tile-system");
    await app.keyboard.press("ArrowRight");
    await app.waitFor("id:settings-theme-preview-bar");
    expect(app.texts()).toContain("live:light");
    await app.keyboard.press("ArrowRight");
    await app.waitUntil(() => app.texts().includes("live:dark"));
    expect(app.texts()).toContain("saves:0");

    // Search while previewing: first Escape clears search, second Escape reverts preview, third closes dialog.
    await app.type("id:settings-search-input", "dark");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.value("id:settings-search-input") === "");
    expect(app.shows("id:settings-theme-preview-bar")).toBe(true);
    expect(app.texts()).toContain("dialog:open");

    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:settings-theme-preview-bar"));
    expect(app.texts()).toContain("dialog:open");

    // Re-preview Dark, then close dialog directly with X button -> preview must revert.
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-preview-bar");
    expect(app.texts()).toContain("live:dark");
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    expect(app.texts()).toContain("saved:system");
    expect(app.texts()).toContain("saves:0");
  } finally {
    app.dispose();
  }
});

test("A10 device scope linkage keeps preview across project and environment switches and rolls back failed save", async () => {
  const app = await open("./appearanceSettings.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: makeNetwork(),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-settings");
    await app.waitFor("id:settings-theme-scope-note");
    expect(
      app.texts().some((t) => t.includes("switching environments or projects does not affect Theme")),
    ).toBe(true);

    // Preview Dark, switch project scope -> note updates and preview stays intact.
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-preview-bar");
    await app.press("id:settings-scope-project");
    await app.waitUntil(() => app.texts().includes("Alpha Repo"));
    await app.press("text:Alpha Repo");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("“Alpha Repo” and Alpha do not override Theme")),
    );
    expect(
      app.texts().some((t) => t.includes("Theme stays local to this device")),
    ).toBe(true);
    expect(app.shows("id:settings-theme-preview-bar")).toBe(true);
    expect(app.texts()).toContain("live:dark");

    // Switch environment scope to Beta -> preview still intact.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitUntil(() => app.texts().includes("env:env-beta"));
    expect(app.shows("id:settings-theme-preview-bar")).toBe(true);
    expect(app.texts()).toContain("live:dark");

    // Arm save failure -> open -> preview Dark -> Apply fails, shows single Retry banner, rolls back live scheme, Retry succeeds.
    await app.press("id:settings-close");
    await app.waitUntil(() => app.texts().includes("dialog:closed"));
    await app.press("id:fixture-fail-next-save");
    await app.press("id:fixture-open-settings");
    await app.waitFor("id:settings-theme-tile-dark");
    await app.press("id:settings-theme-tile-dark");
    await app.waitFor("id:settings-theme-apply");
    await app.press("id:settings-theme-apply");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Simulated storage failure")));
    expect(
      app.texts().filter((t) => t.includes("Simulated storage failure")).length,
    ).toBe(1);
    expect(app.shows("id:settings-theme-preview-bar")).toBe(true);
    expect(app.texts()).toContain("saved:system");
    expect(app.texts()).toContain("live:light");
    expect(app.shows("id:settings-saved-pill")).toBe(false);

    await app.press("text:Retry");
    await app.waitUntil(() => app.texts().includes("saved:dark"));
    expect(app.texts()).toContain("live:dark");
    expect(app.shows("id:settings-theme-preview-bar")).toBe(false);
    expect(app.texts()).toContain("saves:2");

    // Existing Select testID remains functional with immediate apply + Undo.
    await app.press("id:settings-theme");
    await app.waitUntil(() => app.texts().filter((t) => t === "Light").length >= 2);
    await app.press("text:Light >> nth=1");
    await app.waitUntil(() => app.texts().includes("saved:light"));
    expect(app.texts()).toContain("live:light");
    expect(app.shows("id:settings-theme-undo")).toBe(true);
    await app.press("id:settings-theme-undo");
    await app.waitUntil(() => app.texts().includes("saved:dark"));
    expect(app.texts()).toContain("live:dark");
  } finally {
    app.dispose();
  }
});
