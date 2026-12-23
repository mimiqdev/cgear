import { expect, open, test, type App } from "nsh/test";

const BASE = "http://127.0.0.1:7551";

function makeNetwork() {
  return {
    [`POST ${BASE}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-font",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-font",
          name: "Linux Font Fixture Host",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7551",
          requiresPairing: true,
          providers: [],
        },
      },
    }),
    [`POST ${BASE}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
}

async function openFontFixture(width = 960, height = 800) {
  const app = await open("./terminalFont.fixture.tsx", {
    platform: "linux",
    width,
    height,
    network: makeNetwork(),
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitFor("id:terminal-empty");
  return app;
}

async function createTerminal(app: App) {
  await app.press("id:terminal-new");
  await app.waitFor("id:terminal-pane-term-1");
  await app.waitFor("id:terminal-surface-term-1");
  await app.waitFor("id:terminal-font-controls");
}

function fontSizeText(app: App): string {
  return app.texts("id:terminal-font-size")[0] ?? "";
}

function logText(app: App): string {
  return app.texts("id:fix-log")[0] ?? "";
}

function inputsText(app: App): string {
  return app.texts("id:fix-inputs")[0] ?? "";
}

function storageText(app: App): string {
  return app.texts("id:fix-font-storage")[0] ?? "";
}

function resizeCount(app: App): number {
  return logText(app).split("resize|").length - 1;
}

async function remount(app: App) {
  await app.press("id:fix-remount");
  await app.waitFor("id:terminal-font-controls", { state: "gone" });
  await app.press("id:fix-remount");
  await app.waitFor("id:terminal-pane-term-1");
  await app.waitFor("id:terminal-font-controls");
}

test("adjusts terminal font size with accessible controls, local persistence and existing resize path", async () => {
  const app = await openFontFixture();
  try {
    await createTerminal(app);
    await app.press("id:fix-output-color");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("green fontline")),
    );
    expect(fontSizeText(app)).toBe("13 px");
    expect(app.spanStyle("text:green fontline").fontSize).toBe(13);
    expect(app.accessibility("id:terminal-font-decrease")?.label).toBe(
      "Decrease terminal font size to 12 px",
    );
    expect(app.accessibility("id:terminal-font-increase")?.label).toBe(
      "Increase terminal font size to 14 px",
    );
    expect(app.accessibility("id:terminal-font-reset")?.label).toBe(
      "Reset terminal font size to default (13 px)",
    );
    expect(app.accessibility("id:terminal-font-reset")?.disabled).toBe(true);
    expect(app.accessibility("id:terminal-font-decrease")?.disabled).toBe(false);
    expect(app.accessibility("id:terminal-font-increase")?.disabled).toBe(false);

    const beforeResize = resizeCount(app);
    const beforeInputs = inputsText(app);
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "14 px");
    await app.waitUntil(() =>
      app.spanStyle("text:green fontline").fontSize === 14,
    );
    expect(app.accessibility("id:terminal-font-decrease")?.label).toBe(
      "Decrease terminal font size to 13 px",
    );
    expect(app.accessibility("id:terminal-font-increase")?.label).toBe(
      "Increase terminal font size to 15 px",
    );
    expect(app.accessibility("id:terminal-font-reset")?.disabled).toBe(false);
    expect(storageText(app)).toContain("14|writes:ok|reads:ok");
    await app.waitUntil(() => resizeCount(app) > beforeResize);
    expect(inputsText(app)).toBe(beforeInputs);
    expect(logText(app)).not.toContain("clear|");
    expect(logText(app)).not.toContain("restart|");
    expect(logText(app)).not.toContain("delete|");
    expect(
      app.texts().filter((text) => text.includes("green fontline")).length,
    ).toBe(1);

    await app.press("id:terminal-font-decrease");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.press("id:terminal-font-decrease");
    await app.waitUntil(() => fontSizeText(app) === "12 px");
    for (const expected of ["11 px", "10 px", "9 px", "8 px"]) {
      await app.press("id:terminal-font-decrease");
      await app.waitUntil(() => fontSizeText(app) === expected);
    }
    await app.waitUntil(
      () => app.accessibility("id:terminal-font-decrease")?.disabled === true,
    );
    expect(app.spanStyle("text:green fontline").fontSize).toBe(8);
    expect(storageText(app)).toContain("8|writes:ok|reads:ok");

    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "9 px");
    await app.press("id:terminal-font-reset");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.waitUntil(() =>
      app.spanStyle("text:green fontline").fontSize === 13,
    );
    await app.waitUntil(
      () => app.accessibility("id:terminal-font-reset")?.disabled === true,
    );
    expect(storageText(app)).toContain("13|writes:ok|reads:ok");

    for (const expected of [
      "14 px",
      "15 px",
      "16 px",
      "17 px",
      "18 px",
      "19 px",
      "20 px",
    ]) {
      await app.press("id:terminal-font-increase");
      await app.waitUntil(() => fontSizeText(app) === expected);
    }
    await app.waitUntil(
      () => app.accessibility("id:terminal-font-increase")?.disabled === true,
    );
    expect(app.spanStyle("text:green fontline").fontSize).toBe(20);
    expect(logText(app)).not.toContain("clear|");
    expect(logText(app)).not.toContain("restart|");
    expect(logText(app)).not.toContain("delete|");
    expect(inputsText(app)).toBe(beforeInputs);
    expect(
      app.texts().filter((text) => text.includes("green fontline")).length,
    ).toBe(1);
  } finally {
    app.dispose();
  }
});

test("keeps the 390px touch key bar and compact font controls accessible without PTY input or history rewrites", async () => {
  const app = await openFontFixture(390, 844);
  try {
    await createTerminal(app);
    await app.waitFor("id:terminal-mobile-keys");
    await app.press("id:fix-output");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fontmarker alpha")),
    );

    const grid = app.layout("id:terminal-pane-grid")!;
    const controls = app.layout("id:terminal-font-controls")!;
    const keyBar = app.layout("id:terminal-mobile-keys")!;
    expect(grid.width).toBeGreaterThan(0);
    expect(grid.height).toBeGreaterThan(0);
    expect(controls.width).toBeGreaterThan(0);
    expect(controls.x).toBeGreaterThanOrEqual(-0.5);
    expect(controls.x + controls.width).toBeLessThanOrEqual(390.5);
    expect(keyBar.width).toBeGreaterThan(0);
    expect(keyBar.x).toBeGreaterThanOrEqual(-0.5);
    expect(keyBar.x + keyBar.width).toBeLessThanOrEqual(390.5);
    expect(keyBar.y + keyBar.height).toBeLessThanOrEqual(844.5);
    expect(grid.y + grid.height).toBeLessThanOrEqual(controls.y + 0.5);
    expect(controls.y + controls.height).toBeLessThanOrEqual(keyBar.y + 0.5);
    for (const id of [
      "terminal-font-decrease",
      "terminal-font-size",
      "terminal-font-increase",
      "terminal-font-reset",
    ]) {
      const layout = app.layout(`id:${id}`)!;
      expect(layout).toBeTruthy();
      expect(layout.width).toBeGreaterThan(0);
      expect(layout.x).toBeGreaterThanOrEqual(-0.5);
      expect(layout.x + layout.width).toBeLessThanOrEqual(390.5);
    }

    const beforeInputs = inputsText(app);
    await app.press("id:terminal-mobile-key-ctrl");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === true,
    );
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "14 px");
    expect(inputsText(app)).toBe(beforeInputs);
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    expect(logText(app)).not.toContain("clear|");
    expect(logText(app)).not.toContain("restart|");
    expect(logText(app)).not.toContain("delete|");
    expect(
      app.texts().filter((text) => text.includes("fontmarker alpha")).length,
    ).toBe(1);

    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    await app.waitUntil(() => !app.shows("id:terminal-mobile-keys"));
    const readOnlyInputs = inputsText(app);
    await app.press("id:terminal-font-decrease");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "14 px");
    await app.press("id:terminal-font-reset");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    expect(inputsText(app)).toBe(readOnlyInputs);
    expect(logText(app)).not.toContain("clear|");
    expect(logText(app)).not.toContain("restart|");
    expect(logText(app)).not.toContain("delete|");
    expect(
      app.texts().filter((text) => text.includes("fontmarker alpha")).length,
    ).toBe(1);
  } finally {
    app.dispose();
  }
});

test("restores local font size across remount and tolerates invalid, high, low and failing storage", async () => {
  const app = await openFontFixture();
  try {
    await createTerminal(app);
    await app.press("id:fix-output");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fontmarker alpha")),
    );

    for (const expected of ["14 px", "15 px", "16 px"]) {
      await app.press("id:terminal-font-increase");
      await app.waitUntil(() => fontSizeText(app) === expected);
    }
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 16,
    );
    expect(storageText(app)).toContain("16|writes:ok|reads:ok");

    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "16 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 16,
    );

    await app.press("id:terminal-font-reset");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 13,
    );

    await app.press("id:fix-seed-font-corrupt");
    expect(storageText(app)).toContain("{bad|");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    expect(app.spanStyle("text:fontmarker alpha").fontSize).toBe(13);
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "14 px");
    expect(storageText(app)).toContain("14|writes:ok|reads:ok");

    await app.press("id:fix-seed-font-high");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "20 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 20,
    );
    expect(app.accessibility("id:terminal-font-increase")?.disabled).toBe(true);
    expect(app.accessibility("id:terminal-font-decrease")?.disabled).toBe(false);

    await app.press("id:terminal-font-reset");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.press("id:fix-seed-font-low");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "8 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 8,
    );
    expect(app.accessibility("id:terminal-font-decrease")?.disabled).toBe(true);
    expect(app.accessibility("id:terminal-font-increase")?.disabled).toBe(false);

    await app.press("id:terminal-font-reset");
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.press("id:fix-fail-font-writes");
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "14 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 14,
    );
    expect(storageText(app)).toContain("13|writes:fail|reads:ok");
    expect(app.texts().some((text) => text.includes("Simulated storage"))).toBe(
      false,
    );

    await app.press("id:fix-fail-font-writes");
    await app.press("id:terminal-font-increase");
    await app.waitUntil(() => fontSizeText(app) === "15 px");
    expect(storageText(app)).toContain("15|writes:ok|reads:ok");
    await app.press("id:fix-fail-font-reads");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "13 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 13,
    );
    expect(storageText(app)).toContain("15|writes:ok|reads:fail");

    await app.press("id:fix-fail-font-reads");
    await remount(app);
    await app.waitUntil(() => fontSizeText(app) === "15 px");
    await app.waitUntil(() =>
      app.spanStyle("text:fontmarker alpha").fontSize === 15,
    );
  } finally {
    app.dispose();
  }
});
