import { expect, open, test, type App } from "nsh/test";

const BASE_A = "http://127.0.0.1:7541";
const BASE_B = "http://127.0.0.1:7542";

function makeNetwork() {
  return {
    [`POST ${BASE_A}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-mobile-a",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-mobile-a",
          name: "Linux Mobile Host",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7541",
          requiresPairing: true,
          providers: [],
        },
      },
    }),
    [`POST ${BASE_A}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    [`POST ${BASE_B}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-mobile-b",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-mobile-b",
          name: "MacBook Mobile Host",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7542",
          requiresPairing: true,
          providers: [],
        },
      },
    }),
    [`POST ${BASE_B}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
}

async function openMobileFixture(clipboard?: string) {
  const app = await open("./terminalMobileKeys.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 844,
    network: makeNetwork(),
    ...(clipboard === undefined ? {} : { clipboard }),
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitFor("id:terminal-empty");
  return app;
}

function inputsText(app: App): string {
  return app.texts("id:fix-inputs")[0] ?? "";
}

function logText(app: App): string {
  return app.texts("id:fix-log")[0] ?? "";
}

async function waitForInput(app: App, fragment: string) {
  await app.waitUntil(() => inputsText(app).includes(fragment));
}

test("shows mobile touch keys only in narrow layout and sends keys, modifiers, paste and clear safely", async () => {
  const app = await openMobileFixture("echo hi\nsecond\n");
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-surface-term-1");
    await app.waitFor("id:terminal-mobile-keys");
    await app.press("id:fix-output-1");
    await app.waitUntil(() => app.texts().some((text) => text.includes("pane one ready")));

    // Desktop width keeps the existing terminal layout without the touch bar.
    await app.setViewport(960, 800);
    await app.waitFor("id:terminal-mobile-keys", { state: "gone" });
    await app.setViewport(390, 844);
    await app.waitFor("id:terminal-mobile-keys");

    for (const key of [
      "up",
      "down",
      "left",
      "right",
      "esc",
      "tab",
      "tilde",
      "pipe",
      "slash",
      "dash",
    ]) {
      await app.press(`id:terminal-mobile-key-${key}`);
    }
    for (const fragment of [
      'term-1:"\\u001b[A"',
      'term-1:"\\u001b[B"',
      'term-1:"\\u001b[D"',
      'term-1:"\\u001b[C"',
      'term-1:"\\u001b"',
      'term-1:"\\t"',
      'term-1:"~"',
      'term-1:"|"',
      'term-1:"/"',
      'term-1:"-"',
    ]) {
      await waitForInput(app, fragment);
    }

    // Ctrl and Alt remain T3 latches for arrows and native keyboard input.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === true,
    );
    await app.waitFor("id:terminal-mobile-modifier-status");
    await app.press("id:terminal-mobile-key-left");
    await waitForInput(app, 'term-1:"\\u001b[1;5D"');
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    await app.waitFor("id:terminal-mobile-modifier-status", { state: "gone" });

    await app.press("id:terminal-mobile-key-alt");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-alt")?.selected === true,
    );
    await app.press("id:terminal-mobile-key-up");
    await waitForInput(app, 'term-1:"\\u001b[1;3A"');
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-alt")?.selected === false,
    );

    // Tapping a modifier twice cancels; switching modifiers replaces the latch.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:terminal-mobile-key-ctrl");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:terminal-mobile-key-alt");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-alt")?.selected === true,
    );
    await app.press("id:terminal-mobile-key-tab");
    await waitForInput(app, 'term-1:"\\u001b\\t"');
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-alt")?.selected === false,
    );

    // A latched Ctrl combines with keyboard input and clears the hidden input.
    await app.press("id:terminal-surface-term-1");
    await app.press("id:terminal-mobile-key-ctrl");
    await app.keyboard.press("c");
    await waitForInput(app, 'term-1:"\\u0003"');
    expect(inputsText(app)).not.toContain('term-1:"c"');
    await app.keyboard.press("x");
    await waitForInput(app, 'term-1:"x"');

    // Emulator cursor replies bypass the latch instead of consuming or corrupting it.
    await app.press("id:terminal-mobile-key-ctrl");
    const inputsBeforeQuery = inputsText(app);
    await app.press("id:fix-query-cursor");
    await app.waitUntil(() => inputsText(app) !== inputsBeforeQuery);
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === true,
    );
    await app.press("id:terminal-mobile-key-right");
    await waitForInput(app, 'term-1:"\\u001b[1;5C"');

    // Touch paste reads the system clipboard and encodes new lines as CR.
    await app.press("id:terminal-mobile-paste");
    await waitForInput(app, 'term-1:"echo hi\\rsecond\\r"');

    // Clear keeps the existing confirmation and generation guard; cancel clears only the latch.
    let dialogCount = 0;
    let answer = "Cancel";
    app.onDialog(() => {
      dialogCount += 1;
      return answer;
    });
    const inputsBeforeClear = inputsText(app);
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:terminal-mobile-key-clear");
    await app.waitUntil(() => dialogCount === 1);
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    expect(logText(app)).not.toContain("clear|");
    expect(inputsText(app)).toBe(inputsBeforeClear);

    answer = "Clear history";
    await app.press("id:terminal-mobile-key-clear");
    await app.waitUntil(() => dialogCount === 2);
    await app.waitUntil(() =>
      logText(app).includes("clear|env-mobile-a|t-a|term-1|term-1"),
    );
    expect(inputsText(app)).toBe(inputsBeforeClear);
    expect(app.shows("id:terminal-mobile-keys")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("clears mobile intent across panes, threads, environments, access and exits", async () => {
  const app = await openMobileFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-output-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitFor("id:terminal-surface-term-2");
    await app.press("id:fix-output-2");

    // Switching panes drops the armed modifier and targets only the new active pane.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === true,
    );
    await app.press("id:terminal-previous");
    await app.waitUntil(
      () => app.accessibility("id:terminal-pane-term-1")?.selected === true,
    );
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );
    await app.press("id:terminal-mobile-key-up");
    await waitForInput(app, 'term-1:"\\u001b[A"');
    expect(inputsText(app)).not.toContain('term-1:"\\u001b[1;5A"');

    // Switching threads resets the key bar and armed modifier.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-empty");
    await app.waitFor("id:terminal-mobile-keys", { state: "gone" });
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-mobile-keys");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );

    // Environment B is inferred as macOS, exposes Cmd/Ctrl and resets before switching back.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:fix-env-b");
    await app.waitFor("id:terminal-empty");
    await app.waitFor("id:terminal-mobile-keys", { state: "gone" });
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-surface-term-1");
    await app.waitFor("id:terminal-mobile-keys");
    expect(app.shows("id:terminal-mobile-key-cmd")).toBe(true);
    expect(app.shows("id:terminal-mobile-key-ctrl")).toBe(true);
    expect(app.shows("id:terminal-mobile-key-alt")).toBe(false);
    await app.press("id:terminal-mobile-key-cmd");
    await app.press("id:terminal-mobile-key-right");
    await waitForInput(app, 'term-1:"\\u001b[1;3C"');
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-cmd")?.selected === false,
    );
    await app.press("id:terminal-surface-term-1");
    await app.press("id:terminal-mobile-key-ctrl");
    await app.keyboard.press("c");
    await waitForInput(app, 'term-1:"\\u0003"');

    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:fix-env-a");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-mobile-keys");
    expect(app.shows("id:terminal-mobile-key-alt")).toBe(true);
    expect(app.shows("id:terminal-mobile-key-cmd")).toBe(false);
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );

    // Revoking operate or exiting the active shell removes the bar and drops pending input.
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    await app.waitFor("id:terminal-mobile-keys", { state: "gone" });
    await app.press("id:fix-operate");
    await app.waitFor("id:terminal-mobile-keys");
    await app.waitUntil(
      () => app.accessibility("id:terminal-mobile-key-ctrl")?.selected === false,
    );

    const inputsBeforeExit = inputsText(app);
    await app.press("id:terminal-mobile-key-ctrl");
    await app.press("id:fix-exit-1");
    await app.waitFor("id:terminal-exited-term-1");
    await app.waitFor("id:terminal-mobile-keys", { state: "gone" });
    expect(inputsText(app)).toBe(inputsBeforeExit);
  } finally {
    app.dispose();
  }
});

test("keeps A72 find and A29 terminal references usable alongside mobile keys", async () => {
  const app = await openMobileFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitFor("id:terminal-surface-term-1");
    await app.waitFor("id:terminal-mobile-keys");
    await app.press("id:fix-find-output-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fifth needle again")),
    );
    const inputsBeforeReferences = inputsText(app);

    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");
    await app.press("id:terminal-find-previous");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "2/3");
    await app.press("id:terminal-find-close");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    expect(inputsText(app)).toBe(inputsBeforeReferences);
    expect(app.shows("id:terminal-mobile-keys")).toBe(true);

    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-source").some((text) => text.includes("6 lines")),
    );
    expect(app.texts("id:terminal-context-preview").join("")).toContain(
      "first needle appears",
    );
    await app.waitFor("id:terminal-context-insert");
    await app.press("id:terminal-context-insert");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    await app.waitUntil(() =>
      app.texts("id:fix-draft-a").some((text) => text.includes("Terminal 1")),
    );
    expect(app.texts("id:fix-draft-a").join("")).toContain("first needle appears");
    expect(inputsText(app)).toBe(inputsBeforeReferences);
    expect(app.shows("id:terminal-mobile-keys")).toBe(true);

    await app.press("id:terminal-mobile-key-esc");
    await waitForInput(app, 'term-1:"\\u001b"');
  } finally {
    app.dispose();
  }
});
