import { expect, open, test, type App } from "nsh/test";

const BASE = "http://127.0.0.1:7431";

function makeNetwork() {
  const descriptor = {
    environmentId: "env-term",
    name: "Terminal Fixture Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7431",
    requiresPairing: true,
    providers: [],
  };
  return {
    [`POST ${BASE}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-term",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptor,
      },
    }),
    [`POST ${BASE}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7432/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-term-b",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-term-b",
          name: "Terminal Fixture Host B",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7432",
          requiresPairing: true,
          providers: [],
        },
      },
    }),
    "POST http://127.0.0.1:7432/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
}

async function openTerminalFixture() {
  const app = await open("./terminalTab.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 800,
    network: makeNetwork(),
  });
  await app.waitFor("id:fix-setup");
  await app.press("id:fix-setup");
  await app.waitFor("id:terminal-empty");
  return app;
}

async function focusTerminalAnchor(app: App) {
  if (app.shows("id:fix-focus-anchor-input")) {
    await app.press("id:fix-focus-anchor");
    await app.waitFor("id:fix-focus-anchor-input", { state: "gone" });
  }
  await app.press("id:fix-focus-anchor");
  await app.waitFor("id:fix-focus-anchor-input");
}

async function pressTabs(app: App, count: number) {
  for (let index = 0; index < count; index += 1) {
    await app.keyboard.press("tab");
  }
}

test("renders native terminal output with ANSI, alt screen, keyboard input, paste and resize", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitUntil(() => app.shows("id:terminal-surface-term-1"));
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("resize|env-term|term-1|")),
    );

    await app.press("id:fix-output-basic");
    await app.waitUntil(() => app.texts().some((text) => text.includes("hello red green")));
    expect(app.spanStyle("text:red").color).toBeTruthy();
    expect(app.texts().some((text) => text.includes("\x1b[31m"))).toBe(false);

    // The ANSI green follows the light/dark palette mapping.
    const lightGreen = app.spanStyle("text:green").color;
    await app.setColorScheme("dark");
    await app.waitUntil(() => app.spanStyle("text:green").color !== lightGreen);
    await app.setColorScheme("light");
    await app.waitUntil(() => app.spanStyle("text:green").color === lightGreen);

    // Incremental chunks append without rewriting earlier output.
    await app.press("id:fix-output-append");
    await app.waitUntil(() => app.texts().some((text) => text.includes("second line")));
    expect(
      app.texts().filter((text) => text.includes("hello red green")).length,
    ).toBe(1);

    // Alternate screen full-screen output replaces the primary screen and restores it on exit.
    await app.press("id:fix-output-alt-enter");
    await app.waitUntil(() => app.texts().some((text) => text.includes("ALT SCREEN")));
    expect(app.texts().some((text) => text.includes("hello red green"))).toBe(false);
    await app.press("id:fix-output-alt-exit");
    await app.waitUntil(() => app.texts().some((text) => text.includes("hello red green")));
    expect(app.texts().some((text) => text.includes("ALT SCREEN"))).toBe(false);
    expect(app.texts().some((text) => text.includes("second line"))).toBe(true);

    // Native keyboard sends typed text and raw keys to the active PTY terminal.
    await app.type("label:Terminal 1", "ls");
    await app.keyboard.press("enter");
    await app.keyboard.press("up");
    await app.keyboard.press("ctrl+c");
    await app.keyboard.press("tab");
    await app.keyboard.press("escape");
    await app.waitUntil(() => {
      const inputs = app.texts().find((text) => text.includes("term-1:")) ?? "";
      return (
        inputs.includes('term-1:"l"') &&
        inputs.includes('term-1:"s"') &&
        inputs.includes('term-1:"\\r"') &&
        inputs.includes('term-1:"\\u001b[A"') &&
        inputs.includes('term-1:"\\u0003"') &&
        inputs.includes('term-1:"\\t"') &&
        inputs.includes('term-1:"\\u001b"')
      );
    });

    // Paste goes through nsh/base Terminal, including bracketed paste markers.
    await app.press("id:fix-output-bracketed-paste");
    await app.paste("label:Terminal 1", { text: "echo hi\nsecond" });
    await app.waitUntil(() =>
      app
        .texts()
        .some((text) =>
          text.includes('term-1:"\\u001b[200~echo hi\\rsecond\\u001b[201~"'),
        ),
    );

    // Resize follows the native Terminal layout and updates the server PTY.
    const beforeResize = app.texts().find((text) => text.includes("resize|env-term|term-1|")) ?? "";
    await app.setViewport(1240, 820);
    await app.waitUntil(() => {
      const current = app.texts().find((text) => text.includes("resize|env-term|term-1|")) ?? "";
      return current !== beforeResize;
    });
    expect(app.texts().some((text) => text.includes("term-1|"))).toBe(true);

    // Process exit is shown and makes the pane read-only while preserving output.
    await app.press("id:fix-output-exit");
    await app.waitFor("id:terminal-exited-term-1");
    expect(app.texts().some((text) => text.includes("Process exited (code 7)."))).toBe(true);
    expect(app.accessibility("label:Terminal 1")).toBeNull();
    await app.press("id:terminal-close-active");
    await app.waitFor("id:terminal-pane-term-1", { state: "gone" });
    await app.waitFor("id:terminal-empty");
  } finally {
    app.dispose();
  }
});

test("splits up to four panes, switches active pane, closes one pane and restores per-thread layout", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");

    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-3");
    await app.press("id:terminal-split-vertical");
    await app.waitFor("id:terminal-pane-term-4");
    await app.waitFor("id:terminal-sidebar");

    // Vertical split stacks all panes in the active group.
    const grid = app.layout("id:terminal-pane-grid");
    const pane1 = app.layout("id:terminal-pane-term-1");
    const pane2 = app.layout("id:terminal-pane-term-2");
    const pane3 = app.layout("id:terminal-pane-term-3");
    const pane4 = app.layout("id:terminal-pane-term-4");
    expect(grid).toBeTruthy();
    expect(pane1 && pane2 && pane3 && pane4).toBeTruthy();
    expect(pane1!.y).toBeLessThan(pane2!.y);
    expect(pane2!.y).toBeLessThan(pane3!.y);
    expect(pane3!.y).toBeLessThan(pane4!.y);
    expect(Math.abs(pane1!.x - pane2!.x)).toBeLessThan(1);

    // At four panes split actions are disabled; new terminal makes a new group.
    expect(app.enabled("id:terminal-split-horizontal")).toBe(false);
    expect(app.enabled("id:terminal-split-vertical")).toBe(false);
    expect(
      app.accessibility("id:terminal-split-horizontal")?.description?.includes("max 4") ||
        app.accessibility("id:terminal-split-horizontal")?.label?.includes("max 4"),
    ).toBe(true);

    // Panes show independent live output and sidebar activates a pane.
    await app.press("id:fix-emit-1");
    await app.press("id:fix-emit-2");
    await app.press("id:fix-emit-4");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Pane 1 output")) &&
      app.texts().some((text) => text.includes("Pane 2 output")) &&
      app.texts().some((text) => text.includes("Pane 4 output")),
    );
    // Clicking a pane's terminal surface activates and focuses that pane.
    await app.press("id:terminal-surface-term-1");
    await app.keyboard.press("p");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes('term-1:"p"')),
    );

    await app.press("id:terminal-select-term-2");
    await app.keyboard.press("a");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes('term-2:"a"')),
    );

    // Closing a running pane asks first; cancel keeps it, confirm closes only that pane.
    let closeDialogCount = 0;
    let closeDialogTitle = "";
    let closeDialogMessage = "";
    let closeAnswer = "Cancel";
    app.onDialog((dialog) => {
      closeDialogCount += 1;
      closeDialogTitle = dialog.title ?? "";
      closeDialogMessage = dialog.message ?? "";
      return closeAnswer;
    });
    await app.press("id:terminal-close-term-2");
    await app.waitUntil(() => closeDialogCount === 1);
    expect(closeDialogTitle).toBe("Close Terminal 2?");
    expect(closeDialogMessage).toContain("stops the running process");
    await app.waitUntil(() => app.enabled("id:terminal-close-term-2"));
    expect(app.shows("id:terminal-pane-term-2")).toBe(true);
    expect(
      app.texts().some((text) => text.includes("delete|env-term|t-a|term-2")),
    ).toBe(false);
    closeAnswer = "Close terminal";
    await app.press("id:terminal-close-term-2");
    await app.waitFor("id:terminal-pane-term-2", { state: "gone" });
    expect(closeDialogCount).toBe(2);
    expect(app.shows("id:terminal-pane-term-1")).toBe(true);
    expect(app.shows("id:terminal-pane-term-3")).toBe(true);
    expect(app.shows("id:terminal-pane-term-4")).toBe(true);
    expect(app.enabled("id:terminal-split-horizontal")).toBe(true);
    expect(
      app.texts().some((text) => text.includes("delete|env-term|t-a|term-2")),
    ).toBe(true);
    await app.keyboard.press("b");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes('term-3:"b"')),
    );

    // Thread B has its own layout; returning to thread A restores the split layout.
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-empty");
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    expect(app.shows("id:terminal-pane-term-3")).toBe(false);
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-4");
    expect(app.shows("id:terminal-pane-term-3")).toBe(true);
    expect(app.shows("id:terminal-pane-term-1")).toBe(true);
    expect(
      app.texts().filter((text) => text.includes("Pane 1 output")).length,
    ).toBe(1);

    // Remounting inside the same thread restores the persisted layout and active pane.
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-4", { state: "gone" });
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-4");
    expect(app.shows("id:terminal-pane-term-3")).toBe(true);
    expect(app.shows("id:terminal-pane-term-2")).toBe(false);
    expect(app.shows("id:terminal-sidebar")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("keeps four side-by-side panes inside a narrow panel and adds new terminals as separate groups", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-3");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-4");

    const wideGrid = app.layout("id:terminal-pane-grid")!;
    const widePane1 = app.layout("id:terminal-pane-term-1")!;
    const widePane4 = app.layout("id:terminal-pane-term-4")!;
    expect(widePane1.x).toBeLessThan(widePane4.x);
    expect(Math.abs(widePane1.y - widePane4.y)).toBeLessThan(1);

    await app.setViewport(390, 720);
    const grid = app.layout("id:terminal-pane-grid")!;
    const sidebar = app.layout("id:terminal-sidebar")!;
    expect(grid).toBeTruthy();
    expect(sidebar).toBeTruthy();
    expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(390.5);
    for (const terminalId of ["term-1", "term-2", "term-3", "term-4"]) {
      const pane = app.layout(`id:terminal-pane-${terminalId}`)!;
      expect(pane).toBeTruthy();
      expect(pane.width).toBeGreaterThan(0);
      expect(pane.x).toBeGreaterThanOrEqual(grid.x - 0.5);
      expect(pane.x + pane.width).toBeLessThanOrEqual(grid.x + grid.width + 0.5);
    }

    // The fifth terminal becomes a new group instead of overfilling the first group.
    await app.setViewport(960, 800);
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-5");
    expect(app.shows("id:terminal-pane-term-1")).toBe(false);
    expect(app.enabled("id:terminal-split-horizontal")).toBe(true);
    await app.press("id:terminal-group-group-term-1");
    await app.waitFor("id:terminal-pane-term-1");
    expect(app.shows("id:terminal-pane-term-5")).toBe(false);
    expect(app.enabled("id:terminal-split-horizontal")).toBe(false);
    expect(app.texts().some((text) => text.includes("Side by side"))).toBe(true);
  } finally {
    app.dispose();
  }
});


test("selects a terminal snapshot range with preview and appends only after explicit confirmation", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.waitUntil(() => app.shows("id:terminal-surface-term-1"));
    await app.press("id:fix-context-lines-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("secret unselected")),
    );
    await app.press("id:fix-seed-draft-a");
    await app.waitUntil(() =>
      app.texts("id:fix-draft-a").some((text) =>
        text.includes("Existing A draft\n  keep spacing"),
      ),
    );
    const originalDraft = app.texts("id:fix-draft-a")[0]!;
    const inputsBefore = app.texts("id:fix-inputs")[0] ?? "";

    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-source").some((text) =>
        text.includes("Terminal 1 · 4 lines"),
      ),
    );

    // Manual range selection is keyboard editable: autoFocus starts at the
    // selected start line, Tab moves to the selected end line.
    expect(app.value("id:terminal-context-start")).toBe("1");
    await app.keyboard.press("tab");
    await app.keyboard.press("2");
    await app.waitUntil(() => app.value("id:terminal-context-end") === "2");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-preview").some(
        (text) =>
          text.includes("alpha one") &&
          text.includes("bravo `tick` two") &&
          !text.includes("gamma three") &&
          !text.includes("secret unselected"),
      ),
    );
    expect(app.texts("id:terminal-context-range-label")[0]).toBe(
      "Terminal 1 lines 1-2",
    );
    expect(app.texts("id:fix-draft-a")[0]).toBe(originalDraft);

    // Enter in a line input must not insert; only the explicit button confirms.
    await app.submit("id:terminal-context-end");
    expect(app.shows("id:terminal-context-panel")).toBe(true);
    expect(app.texts("id:fix-draft-a")[0]).toBe(originalDraft);

    await app.keyboard.press("tab");
    await app.keyboard.press("tab");
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    await app.waitUntil(() =>
      app.texts("id:fix-draft-a").some((text) =>
        text.includes("> `Terminal 1 lines 1-2`"),
      ),
    );
    const updatedDraft = app.texts("id:fix-draft-a")[0]!;
    expect(updatedDraft.startsWith(originalDraft)).toBe(true);
    expect(updatedDraft).toContain("alpha one\nbravo `tick` two");
    expect(updatedDraft).not.toContain("gamma three");
    expect(updatedDraft).not.toContain("secret unselected");
    expect(updatedDraft).not.toContain("unselected");
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
    expect(
      Object.values(app.storage()).some((value) =>
        value.includes("secret unselected") || value.includes("gamma three"),
      ),
    ).toBe(false);

    // Invalid ranges stay preview-empty and cannot be inserted or cancel the panel.
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.clear("id:terminal-context-start");
    await app.type("id:terminal-context-start", "4");
    await app.clear("id:terminal-context-end");
    await app.type("id:terminal-context-end", "2");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-range-error").some((text) =>
        text.includes("Start line must be at most end line."),
      ),
    );
    expect(app.enabled("id:terminal-context-insert")).toBe(false);
    await app.press("id:terminal-context-cancel");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    expect(app.texts("id:fix-draft-a")[0]).toBe(updatedDraft);

    // A blank-only selection is rejected as expired/empty text.
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.clear("id:terminal-context-start");
    await app.type("id:terminal-context-start", "99");
    await app.clear("id:terminal-context-end");
    await app.type("id:terminal-context-end", "99");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-range-error").some((text) =>
        text.includes("Lines must be between 1 and 4."),
      ),
    );
    expect(app.enabled("id:terminal-context-insert")).toBe(false);
    await app.press("id:terminal-context-cancel");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("keeps terminal context snapshots scoped to their pane, thread, and environment", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-context-lines-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("alpha one")),
    );
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:fix-context-lines-2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("pane two line two")),
    );
    await app.press("id:fix-seed-draft-a");
    await app.press("id:fix-seed-draft-b");
    await app.press("id:fix-seed-draft-env-b");

    // Captured from the active pane, then switching the active pane keeps the snapshot bound to Terminal 2.
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.waitUntil(() =>
      app.texts("id:terminal-context-source").some((text) =>
        text.includes("Terminal 2 · 2 lines"),
      ),
    );
    await app.press("id:terminal-select-term-1");
    await app.waitFor("id:terminal-pane-term-1");
    expect(app.texts("id:terminal-context-source")[0]).toBe("Terminal 2 · 2 lines");
    expect(app.texts("id:terminal-context-preview")[0]).toContain(
      "pane two line one",
    );
    expect(app.texts("id:terminal-context-preview")[0]).not.toContain("alpha one");
    await app.press("id:terminal-context-insert");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    await app.waitUntil(() =>
      app.texts("id:fix-draft-a").some((text) =>
        text.includes("> `Terminal 2 lines 1-2`"),
      ),
    );
    const draftAfterPane = app.texts("id:fix-draft-a")[0]!;
    expect(draftAfterPane).toContain("pane two line one\npane two line two");
    expect(draftAfterPane).not.toContain("alpha one");
    expect(app.texts("id:fix-draft-b")[0]).toBe("Thread B draft untouched");

    // Switching threads closes the panel without writing to either thread.
    await app.press("id:terminal-select-term-2");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    expect(app.texts("id:fix-draft-a")[0]).toBe(draftAfterPane);
    expect(app.texts("id:fix-draft-b")[0]).toBe("Thread B draft untouched");

    // Environment B captures and writes only its own thread draft.
    await app.press("id:fix-env-b");
    await app.waitFor("id:terminal-empty");
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-context-lines-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("secret unselected")),
    );
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-panel");
    await app.clear("id:terminal-context-start");
    await app.type("id:terminal-context-start", "1");
    await app.clear("id:terminal-context-end");
    await app.type("id:terminal-context-end", "1");
    await app.press("id:terminal-context-insert");
    await app.waitFor("id:terminal-context-panel", { state: "gone" });
    await app.waitUntil(() =>
      app.texts("id:fix-draft-env-b").some((text) =>
        text.includes("> `Terminal 1 line 1`"),
      ),
    );
    const envBDraft = app.texts("id:fix-draft-env-b")[0]!;
    expect(envBDraft.startsWith("Env B draft")).toBe(true);
    expect(envBDraft).toContain("alpha one");
    expect(envBDraft).not.toContain("secret unselected");
    expect(app.texts("id:fix-draft-a")[0]).toBe(draftAfterPane);
    expect(app.texts("id:fix-draft-b")[0]).toBe("Thread B draft untouched");

    // Returning to environment A thread A preserves its earlier draft.
    await app.press("id:fix-thread-a");
    await app.waitUntil(() =>
      app.texts("id:fix-draft-a").some((text) => text.includes("Terminal 2 lines 1-2")),
    );
    expect(app.texts("id:fix-draft-a")[0]).toBe(draftAfterPane);
  } finally {
    app.dispose();
  }
});

test("a failed save after draft publication does not offer a duplicate insertion", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-context-lines-1");
    await app.waitUntil(() => app.texts().some(text => text.includes("alpha one")));
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-insert");
    await app.press("id:fix-fail-save");
    await app.press("id:terminal-context-insert");
    await app.waitUntil(() => app.texts().some(text => text.includes("Draft could not be saved")));
    expect(app.shows("id:terminal-context-panel")).toBe(false);
    expect(app.texts("id:fix-draft-a")[0]!.split("alpha one").length).toBe(2);
  } finally {
    app.dispose();
  }
});

test("observer sees output, cannot create, close, split or resize and loses the snapshot when revoked", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    for (const id of ["terminal-clear", "terminal-close-active", "terminal-new", "terminal-split-horizontal", "terminal-split-vertical"]) {
      expect(app.enabled("id:" + id)).toBe(false);
    }
    const log = app.texts("id:fix-log")[0];
    await app.press("id:fix-output-basic");
    await app.waitUntil(() => app.texts().some(text => text.includes("hello red green")));
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-preview");
    expect(app.texts("id:fix-log")[0]).toBe(log);
    await app.press("id:fix-no-pty");
    await app.waitFor("id:terminal-context-preview", { state: "gone" });
    expect(app.shows("id:terminal-surface-term-1")).toBe(false);
    expect(app.enabled("id:terminal-refresh")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("a new history generation discards the frozen excerpt and accepts fresh output", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-context-lines-1");
    await app.waitUntil(() => app.texts().some(text => text.includes("alpha one")));
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-preview");
    await app.press("id:fix-clear");
    await app.waitFor("id:terminal-context-preview", { state: "gone" });
    await app.press("id:fix-output-basic");
    await app.waitUntil(() => app.texts().some(text => text.includes("hello red green")));
    await app.press("id:terminal-context-open");
    await app.waitFor("id:terminal-context-preview");
    const excerpt = app.texts("id:terminal-context-preview").join("");
    expect(excerpt.includes("hello red green")).toBe(true);
    expect(excerpt.includes("alpha one")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("reconnect reconciles missing sessions without silently starting another process", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-disconnect");
    expect(app.shows("id:terminal-surface-term-1")).toBe(true);
    await app.press("id:fix-server-restart");
    await app.waitFor("id:terminal-history-lost");
    await app.waitFor("id:terminal-empty");
    expect(app.shows("id:terminal-surface-term-1")).toBe(false);
    expect(app.texts("id:fix-log")[0]!.split("create|").length).toBe(2);
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-2");
    expect(app.shows("id:terminal-history-lost")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("keyboard toolbar creates, splits, and closes terminals with dialog cancel focus restore", async () => {
  const app = await openTerminalFixture();
  try {
    // Empty state: Refresh -> New terminal.
    await focusTerminalAnchor(app);
    await pressTabs(app, 2);
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-pane-term-1");
    await app.keyboard.press("a");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-1:"a"')));
    expect(app.accessibility("id:terminal-pane-term-1")?.selected).toBe(true);

    // Split right via toolbar: Refresh, Clear, Add to chat, Split right.
    await app.press("id:fix-output-basic");
    await focusTerminalAnchor(app);
    await pressTabs(app, 4);
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-pane-term-2");
    await app.keyboard.press("b");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"b"')));
    expect(app.accessibility("id:terminal-pane-term-2")?.selected).toBe(true);

    // Split down via toolbar: ..., Split down (tab 5).
    await app.press("id:fix-emit-2");
    await focusTerminalAnchor(app);
    await pressTabs(app, 5);
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-pane-term-3");
    await app.keyboard.press("c");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-3:"c"')));
    const pane1 = app.layout("id:terminal-pane-term-1")!;
    const pane2 = app.layout("id:terminal-pane-term-2")!;
    const pane3 = app.layout("id:terminal-pane-term-3")!;
    expect(pane1.y).toBeLessThan(pane2.y);
    expect(pane2.y).toBeLessThan(pane3.y);

    // Close active via toolbar (tab 7): cancel restores keyboard focus to the trigger.
    await app.press("id:fix-emit-3");
    let dialogCount = 0;
    let answer = "Cancel";
    app.onDialog(() => {
      dialogCount += 1;
      return answer;
    });
    await focusTerminalAnchor(app);
    await pressTabs(app, 7);
    await app.keyboard.press("enter");
    await app.waitUntil(() => dialogCount === 1);
    await app.waitUntil(() => app.enabled("id:terminal-close-active"));
    expect(app.shows("id:terminal-pane-term-3")).toBe(true);
    answer = "Close terminal";
    await app.keyboard.press("enter");
    await app.waitUntil(() => dialogCount === 2);
    await app.waitFor("id:terminal-pane-term-3", { state: "gone" });
    await app.keyboard.press("d");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"d"')));
    expect(app.shows("id:terminal-pane-term-1")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("keyboard cycles panes, moves pane chrome focus, and leaves shell keys to the terminal", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-emit-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:fix-emit-2");

    // Toolbar Next (tab 9) cycles from active Terminal 2 to Terminal 1 and focuses it.
    await focusTerminalAnchor(app);
    await pressTabs(app, 9);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-1")?.selected === true);
    await app.keyboard.press("n");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-1:"n"')));

    // Pane chrome is the first stop in the grid (tab 16). Arrows move only pane focus.
    await focusTerminalAnchor(app);
    await pressTabs(app, 16);
    await app.keyboard.press("ArrowRight");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-2")?.selected === true);
    await app.keyboard.press("ArrowLeft");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-1")?.selected === true);
    const inputsAfterPaneKeys = app.texts("id:fix-inputs")[0] ?? "";
    expect(inputsAfterPaneKeys).not.toContain("\\u001b[C");
    expect(inputsAfterPaneKeys).not.toContain("\\u001b[D");
    await app.keyboard.press("Enter");
    await app.keyboard.press("q");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-1:"q"')));

    // T3 terminal shortcuts are not registered globally here: shell chords reach the PTY.
    const createCountBefore = app.texts("id:fix-log")[0]!.split("create|").length;
    const deleteCountBefore = app.texts("id:fix-log")[0]!.split("delete|").length;
    await app.keyboard.press("ctrl+d");
    await app.keyboard.press("ctrl+n");
    await app.keyboard.press("ctrl+w");
    await app.keyboard.press("ArrowLeft");
    await app.waitUntil(() => {
      const inputs = app.texts("id:fix-inputs")[0] ?? "";
      return (
        inputs.includes('term-1:"\\u0004"') &&
        inputs.includes('term-1:"\\u000e"') &&
        inputs.includes('term-1:"\\u0017"') &&
        inputs.includes('term-1:"\\u001b[D"')
      );
    });
    expect(app.texts("id:fix-log")[0]!.split("create|").length).toBe(createCountBefore);
    expect(app.texts("id:fix-log")[0]!.split("delete|").length).toBe(deleteCountBefore);
    expect(app.shows("id:terminal-pane-term-1")).toBe(true);
    expect(app.shows("id:terminal-pane-term-2")).toBe(true);

    // Toolbar Prev (tab 8) cycles from Terminal 1 to Terminal 2 and focuses it.
    await focusTerminalAnchor(app);
    await pressTabs(app, 8);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-2")?.selected === true);
    await app.keyboard.press("p");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"p"')));
  } finally {
    app.dispose();
  }
});

test("sidebar arrows and close buttons stay keyboard accessible and restore focus", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-emit-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:fix-emit-2");

    // Sidebar select Terminal 1 is tab 12; ArrowDown moves to Terminal 2 and Enter focuses it.
    await focusTerminalAnchor(app);
    await pressTabs(app, 12);
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("enter");
    await app.keyboard.press("s");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"s"')));
    expect(app.accessibility("id:terminal-select-term-2")?.selected).toBe(true);

    // Close Terminal 1 from the sidebar (tab 12): cancel restores that button, confirm focuses Terminal 2.
    let dialogCount = 0;
    let answer = "Cancel";
    app.onDialog(() => {
      dialogCount += 1;
      return answer;
    });
    await focusTerminalAnchor(app);
    await pressTabs(app, 13);
    await app.keyboard.press("enter");
    await app.waitUntil(() => dialogCount === 1);
    await app.waitUntil(() => app.enabled("id:terminal-close-term-1"));
    answer = "Close terminal";
    await app.keyboard.press("enter");
    await app.waitUntil(() => dialogCount === 2);
    await app.waitFor("id:terminal-pane-term-1", { state: "gone" });
    await app.keyboard.press("t");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"t"')));
    expect(app.accessibility("id:terminal-pane-term-2")?.selected).toBe(true);
  } finally {
    app.dispose();
  }
});

test("closing the last terminal focuses New and observer keyboard focus never writes input", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-emit-1");
    app.onDialog(() => "Close terminal");
    await focusTerminalAnchor(app);
    await pressTabs(app, 7);
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-empty");
    await app.waitFor("id:terminal-pane-term-1", { state: "gone" });
    // Focus returned to the New terminal button; Enter opens the next shell.
    await app.keyboard.press("enter");
    await app.waitFor("id:terminal-pane-term-2");
    await app.keyboard.press("z");
    await app.waitUntil(() => app.texts().some((text) => text.includes('term-2:"z"')));

    // Observer mode: toolbar Next and pane chrome arrows move selection through pane focus only.
    await app.press("id:fix-emit-2");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-3");
    await app.press("id:fix-emit-3");
    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    const inputsBeforeObserverKeys = app.texts("id:fix-inputs")[0] ?? "";

    await focusTerminalAnchor(app);
    await pressTabs(app, 4);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-2")?.selected === true);
    await app.keyboard.press("ArrowRight");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-3")?.selected === true);
    await app.keyboard.press("ArrowLeft");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-2")?.selected === true);
    await app.keyboard.press("x");
    await app.keyboard.press("Enter");

    // Sidebar select Terminal 2 (tab 7) -> ArrowDown -> Enter selects Terminal 3's pane.
    await focusTerminalAnchor(app);
    await pressTabs(app, 7);
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-3")?.selected === true);
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBeforeObserverKeys);
  } finally {
    app.dispose();
  }
});


test("drags pane dividers, resets sizes, and restores pane proportions per environment and thread", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:fix-emit-1");
    await app.press("id:fix-emit-2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Pane 1 output")) &&
      app.texts().some((text) => text.includes("Pane 2 output")),
    );

    const handle = "role:adjustable[Resize terminal panes] >> nth=0";
    await app.waitFor(handle);
    expect(app.count(handle)).toBe(1);
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(false);
    const initialGrid = app.layout("id:terminal-pane-grid")!;
    const initialPane1 = app.layout("id:terminal-pane-term-1")!;
    const initialPane2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(initialPane1.width - initialPane2.width)).toBeLessThan(2);
    const inputsBeforeDrag = app.texts("id:fix-inputs")[0] ?? "";

    await app.drag(handle, { x: 120 });
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return (
        pane1 !== null &&
        pane2 !== null &&
        pane1.width > initialPane1.width + 50 &&
        pane2.width < initialPane2.width - 50
      );
    });
    const draggedPane1 = app.layout("id:terminal-pane-term-1")!;
    const draggedPane2 = app.layout("id:terminal-pane-term-2")!;
    const dragRatio = draggedPane1.width / (draggedPane1.width + draggedPane2.width);
    expect(draggedPane1.x).toBeGreaterThanOrEqual(initialGrid.x - 0.5);
    expect(draggedPane1.x + draggedPane1.width).toBeLessThanOrEqual(
      initialGrid.x + initialGrid.width + 0.5,
    );
    expect(draggedPane1.width).toBeGreaterThan(0);
    expect(draggedPane2.width).toBeGreaterThan(0);
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(true);
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBeforeDrag);
    expect(
      app.texts().filter((text) => text.includes("Pane 1 output")).length,
    ).toBe(1);
    expect(
      app.texts().filter((text) => text.includes("Pane 2 output")).length,
    ).toBe(1);

    // Thread B starts from equal panes and keeps its own dragged proportions.
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-empty");
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    const threadBefore = app.layout("id:terminal-pane-term-1")!;
    const threadBefore2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(threadBefore.width - threadBefore2.width)).toBeLessThan(2);
    await app.drag(handle, { x: -90 });
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return (
        pane1 !== null &&
        pane2 !== null &&
        pane1.width < threadBefore.width - 30 &&
        pane2.width > threadBefore2.width + 30
      );
    });
    const threadBPane1 = app.layout("id:terminal-pane-term-1")!;
    const threadBPane2 = app.layout("id:terminal-pane-term-2")!;
    const threadBRatio = threadBPane1.width / (threadBPane1.width + threadBPane2.width);

    // Returning to thread A restores its saved proportions.
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      const ratio = pane1.width / (pane1.width + pane2.width);
      return Math.abs(ratio - dragRatio) < 0.03;
    });
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(true);
    expect(
      app.texts().filter((text) => text.includes("Pane 1 output")).length,
    ).toBe(1);

    // Remounting restores the same saved proportions without remounting data twice.
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-2", { state: "gone" });
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      const ratio = pane1.width / (pane1.width + pane2.width);
      return Math.abs(ratio - dragRatio) < 0.03;
    });

    // Splitting and closing within the resized group keeps its saved relative proportions.
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-3");
    expect(app.count("role:adjustable[Resize terminal panes]")).toBe(2);
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return pane1 !== null && pane2 !== null && pane1.width > pane2.width + 5;
    });
    app.onDialog(() => "Close terminal");
    await app.press("id:terminal-close-term-3");
    await app.waitFor("id:terminal-pane-term-3", { state: "gone" });
    expect(app.count("role:adjustable[Resize terminal panes]")).toBe(1);
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      return Math.abs(pane1.width / (pane1.width + pane2.width) - dragRatio) < 0.03;
    });

    // Environment B keeps separate proportions and can be reset independently.
    await app.press("id:fix-env-b");
    await app.waitFor("id:terminal-empty");
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    const envBBefore = app.layout("id:terminal-pane-term-1")!;
    const envBBefore2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(envBBefore.width - envBBefore2.width)).toBeLessThan(2);
    await app.drag(handle, { x: 70 });
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return (
        pane1 !== null &&
        pane2 !== null &&
        pane1.width > envBBefore.width + 20 &&
        pane2.width < envBBefore2.width - 20
      );
    });
    const envBPane1 = app.layout("id:terminal-pane-term-1")!;
    const envBPane2 = app.layout("id:terminal-pane-term-2")!;
    const envBRatio = envBPane1.width / (envBPane1.width + envBPane2.width);
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      return Math.abs(pane1.width / (pane1.width + pane2.width) - dragRatio) < 0.03;
    });
    await app.press("id:fix-env-b");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      return Math.abs(pane1.width / (pane1.width + pane2.width) - envBRatio) < 0.03;
    });

    // Explicit reset returns the active group to equal panes and persists that state.
    await app.press("id:terminal-reset-pane-sizes");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return pane1 !== null && pane2 !== null &&
        Math.abs(pane1.width - pane2.width) < 2;
    });
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(false);
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-2", { state: "gone" });
    await app.press("id:fix-remount");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return pane1 !== null && pane2 !== null &&
        Math.abs(pane1.width - pane2.width) < 2;
    });

    // Thread B still owns its opposite proportions.
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      if (pane1 === null || pane2 === null) return false;
      return Math.abs(pane1.width / (pane1.width + pane2.width) - threadBRatio) < 0.03;
    });
  } finally {
    app.dispose();
  }
});

test("keyboard pane resizing works on pane chrome without stealing shell or IME input", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-emit-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:fix-emit-2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("Pane 2 output")),
    );

    const handle = "role:adjustable[Resize terminal panes] >> nth=0";
    expect(app.count(handle)).toBe(1);
    const handleAccessibility = app.accessibility(handle);
    expect(handleAccessibility?.role).toBe("adjustable");
    expect(handleAccessibility?.label).toBe("Resize terminal panes");

    const initialPane1 = app.layout("id:terminal-pane-term-1")!;
    const initialPane2 = app.layout("id:terminal-pane-term-2")!;
    const initialInputs = app.texts("id:fix-inputs")[0] ?? "";

    // Focus the shell input on Terminal 2, then Shift+Arrow must reach the PTY only.
    await app.press("id:terminal-surface-term-2");
    await app.keyboard.press("shift+ArrowLeft");
    await app.waitUntil(() => (app.texts("id:fix-inputs")[0] ?? "") !== initialInputs);
    const afterShellResizeKey1 = app.layout("id:terminal-pane-term-1")!;
    const afterShellResizeKey2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(afterShellResizeKey1.width - initialPane1.width)).toBeLessThan(1);
    expect(Math.abs(afterShellResizeKey2.width - initialPane2.width)).toBeLessThan(1);

    // IME composition while the shell input is focused leaves pane proportions alone.
    await app.compose("label:Terminal 2", "ni");
    await app.compose("label:Terminal 2", "");
    const afterCompose1 = app.layout("id:terminal-pane-term-1")!;
    const afterCompose2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(afterCompose1.width - initialPane1.width)).toBeLessThan(1);
    expect(Math.abs(afterCompose2.width - initialPane2.width)).toBeLessThan(1);

    // Chrome Shift+Arrow grows/shrinks the active pane from the keyboard.
    await focusTerminalAnchor(app);
    await pressTabs(app, 16);
    await app.waitUntil(() => app.accessibility("id:terminal-pane-term-1")?.selected === true);
    const inputsBeforeChromeResize = app.texts("id:fix-inputs")[0] ?? "";
    await app.keyboard.press("shift+ArrowRight");
    await app.waitUntil(() => app.layout("id:terminal-pane-term-1")!.width > initialPane1.width + 5);
    const grown1 = app.layout("id:terminal-pane-term-1")!;
    const grown2 = app.layout("id:terminal-pane-term-2")!;
    expect(grown1.width).toBeGreaterThan(initialPane1.width + 5);
    expect(grown2.width).toBeLessThan(initialPane2.width - 5);
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBeforeChromeResize);
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(true);
    await app.keyboard.press("shift+ArrowLeft");
    await app.waitUntil(() =>
      Math.abs(app.layout("id:terminal-pane-term-1")!.width - initialPane1.width) < 2,
    );
    const settledPane1 = app.layout("id:terminal-pane-term-1")!;
    const settledPane2 = app.layout("id:terminal-pane-term-2")!;

    // Entering the shell and pressing arrows/IME keeps sending input to the PTY only.
    await app.keyboard.press("Enter");
    await app.keyboard.press("ArrowLeft");
    await app.compose("label:Terminal 1", "ka");
    await app.compose("label:Terminal 1", "");
    const afterTerminalKey1 = app.layout("id:terminal-pane-term-1")!;
    const afterTerminalKey2 = app.layout("id:terminal-pane-term-2")!;
    expect(Math.abs(afterTerminalKey1.width - settledPane1.width)).toBeLessThan(1);
    expect(Math.abs(afterTerminalKey2.width - settledPane2.width)).toBeLessThan(1);
    expect(app.texts("id:fix-inputs")[0] ?? "").toContain('term-1:"\\u001b[D"');
    expect(app.texts("id:fix-inputs")[0] ?? "").not.toContain("term-1:\"\\u001b[C\"");
  } finally {
    app.dispose();
  }
});


test("double-clicking a resized divider resets it to the baseline proportions", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    const handle = "role:adjustable[Resize terminal panes] >> nth=0";
    const initialPane1 = app.layout("id:terminal-pane-term-1")!;
    const initialPane2 = app.layout("id:terminal-pane-term-2")!;
    await app.drag(handle, { x: 80 });
    await app.waitUntil(() =>
      app.layout("id:terminal-pane-term-1")!.width > initialPane1.width + 30,
    );
    expect(app.shows("id:terminal-reset-pane-sizes")).toBe(true);
    await app.press(handle);
    await app.press(handle);
    await app.waitUntil(() => {
      const pane1 = app.layout("id:terminal-pane-term-1");
      const pane2 = app.layout("id:terminal-pane-term-2");
      return pane1 !== null && pane2 !== null &&
        Math.abs(pane1.width - initialPane1.width) < 2 &&
        Math.abs(pane2.width - initialPane2.width) < 2;
    });
    await app.waitUntil(() => !app.shows("id:terminal-reset-pane-sizes"));
  } finally {
    app.dispose();
  }
});

test("finds matches in a frozen active-pane snapshot with navigation and context lines without PTY input", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-find-output-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fifth needle again")),
    );
    // No global terminal find shortcut is registered: T3's terminal chord reaches the shell.
    await app.press("id:terminal-surface-term-1");
    await app.keyboard.press("ctrl+shift+f");
    expect(app.shows("id:terminal-find-bar")).toBe(false);
    const inputsBefore = app.texts("id:fix-inputs")[0] ?? "";

    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    expect(app.value("id:terminal-find-input")).toBe("");
    expect(app.texts("id:terminal-find-count")[0] ?? "").toBe("");
    expect(app.enabled("id:terminal-find-previous")).toBe(false);
    expect(app.enabled("id:terminal-find-next")).toBe(false);

    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");
    await app.waitFor("id:terminal-find-context-line-5");
    expect(app.texts("id:terminal-find-context-line-5").join("")).toContain(
      "fifth needle again",
    );
    expect(app.texts("id:terminal-find-context-line-4").join("")).toContain(
      "context beta",
    );
    expect(app.texts("id:terminal-find-context-line-6").join("")).toContain(
      "context tail",
    );
    expect(app.shows("id:terminal-find-context-line-2")).toBe(false);

    await app.press("id:terminal-find-previous");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "2/3");
    expect(app.texts("id:terminal-find-context-line-3").join("")).toContain(
      "third NEEDLE here",
    );
    await app.press("id:terminal-find-next");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");
    await app.press("id:terminal-find-next");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "1/3");
    expect(app.texts("id:terminal-find-context-line-1").join("")).toContain(
      "first needle appears",
    );
    await app.press("id:terminal-find-previous");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // Repeating Find refocuses and selects the query; Enter and Shift+Enter step.
    await app.press("id:terminal-find-open");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "1/3");
    await app.keyboard.press("shift+enter");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // New output stays outside the frozen snapshot until an explicit refresh.
    await app.press("id:fix-find-more");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("seventh needle after refresh")),
    );
    expect(app.texts("id:terminal-find-count")[0]).toBe("3/3");
    expect(
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    ).toBe(true);
    await app.press("id:terminal-find-refresh");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 7 lines"),
      ),
    );
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/4");
    await app.press("id:terminal-find-next");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "4/4");
    expect(app.texts("id:terminal-find-context-line-7").join("")).toContain(
      "seventh needle after refresh",
    );

    // No results reports 0/0 red count and disables navigation.
    await app.clear("id:terminal-find-input");
    await app.type("id:terminal-find-input", "absent");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "0/0");
    expect(app.shows("id:terminal-find-no-results")).toBe(true);
    expect(app.enabled("id:terminal-find-previous")).toBe(false);
    expect(app.shows("id:terminal-find-context")).toBe(false);
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);

    // Escape also closes when keyboard focus moved from the input to a find control.
    await app.clear("id:terminal-find-input");
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "4/4");
    await app.keyboard.press("tab");
    await app.keyboard.press("escape");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
    await app.keyboard.press("q");
    await app.waitUntil(() =>
      app.texts("id:fix-inputs").some((text) => text.includes('term-1:"q"')),
    );
  } finally {
    app.dispose();
  }
});

test("clears terminal find on pane, thread, environment, generation, access and key changes", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-find-output-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fifth needle again")),
    );
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // Switching the active pane clears the bar even before the new snapshot loads.
    await app.press("id:terminal-split-horizontal");
    await app.waitFor("id:terminal-pane-term-2");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });

    await app.press("id:fix-find-output-2");
    await app.press("id:terminal-select-term-1");
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // Switching threads closes and forgets the query.
    await app.press("id:fix-thread-b");
    await app.waitFor("id:terminal-empty");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    expect(app.value("id:terminal-find-input")).toBe("");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // Switching environments closes the find bar.
    await app.press("id:fix-env-b");
    await app.waitFor("id:terminal-empty");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    await app.press("id:fix-thread-a");
    await app.waitFor("id:terminal-pane-term-2");
    await app.press("id:terminal-select-term-1");
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 6 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "3/3");

    // A history clear changes the session generation and drops the old snapshot.
    await app.press("id:fix-clear");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 0 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "0/0");
    await app.press("id:terminal-find-close");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });

    // Read-only observers can search and navigate without writing to the PTY.
    await app.press("id:fix-find-output-1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("fifth needle again")),
    );
    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    const inputsBefore = app.texts("id:fix-inputs")[0] ?? "";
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
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);

    // Losing terminal read access clears the bar and snapshot.
    await app.press("id:fix-no-pty");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
  } finally {
    app.dispose();
  }
});

test("exposes explicit safe links in find context without PTY input, draft writes or auto-open", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-pane-term-1");
    await app.press("id:fix-seed-draft-a");
    await app.waitUntil(() => app.texts("id:fix-draft-a")[0]?.includes("Existing A draft") === true);
    const draftBefore = app.texts("id:fix-draft-a")[0] ?? "";
    await app.press("id:fix-find-links");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("context needle line with")),
    );
    const inputsBefore = app.texts("id:fix-inputs")[0] ?? "";
    expect(app.texts("id:fix-opened-links")[0] ?? "").toBe("");
    expect(app.texts("id:fix-opened-files")[0] ?? "").toBe("");

    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 3 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "1/1");
    await app.waitFor("id:terminal-find-links-1");
    await app.waitFor("id:terminal-find-link-1-0");
    await app.waitFor("id:terminal-find-link-1-1");
    await app.waitFor("id:terminal-find-link-2-0");
    expect(app.shows("id:terminal-find-links-3")).toBe(false);
    expect(app.shows("id:terminal-find-link-3-0")).toBe(false);
    expect(app.texts("id:terminal-find-link-1-0").join("")).toContain(
      "https://example.com/docs?q=1",
    );
    expect(app.texts("id:terminal-find-link-1-1").join("")).toContain("src/app.ts:42");
    expect(app.texts("id:terminal-find-link-2-0").join("")).toContain(
      "src/ui/TerminalTab.tsx:120:8",
    );
    expect(app.accessibility("id:terminal-find-link-1-0")?.label).toContain(
      "Open link https://example.com/docs?q=1",
    );
    expect(app.texts("id:fix-opened-links")[0] ?? "").toBe("");
    expect(app.texts("id:fix-opened-files")[0] ?? "").toBe("");
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
    expect(app.texts("id:fix-draft-a")[0] ?? "").toBe(draftBefore);

    await app.press("id:terminal-find-link-1-0");
    await app.waitUntil(() =>
      app.texts("id:fix-opened-links")[0] === "https://example.com/docs?q=1",
    );
    expect(app.texts("id:fix-opened-files")[0] ?? "").toBe("");
    expect(app.texts("id:terminal-find-count")[0]).toBe("1/1");
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
    expect(app.texts("id:fix-draft-a")[0] ?? "").toBe(draftBefore);

    await app.press("id:terminal-find-link-1-1");
    await app.waitUntil(() => app.texts("id:fix-opened-files")[0] === "src/app.ts:42");
    await app.press("id:terminal-find-link-2-0");
    await app.waitUntil(() =>
      app.texts("id:fix-opened-files")[0] === "src/app.ts:42 || src/ui/TerminalTab.tsx:120",
    );
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsBefore);
    expect(app.texts("id:fix-draft-a")[0] ?? "").toBe(draftBefore);

    // New output stays outside the frozen snapshot until an explicit refresh.
    await app.press("id:fix-find-links-more");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("later https://example.com/later")),
    );
    expect(
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 3 lines"),
      ),
    ).toBe(true);
    expect(app.shows("id:terminal-find-links-4")).toBe(false);
    await app.press("id:terminal-find-refresh");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 4 lines"),
      ),
    );
    await app.waitFor("id:terminal-find-links-4");
    await app.press("id:terminal-find-link-4-0");
    await app.waitUntil(() =>
      app.texts("id:fix-opened-links")[0] ===
        "https://example.com/docs?q=1 || https://example.com/later?x=1",
    );
    await app.press("id:terminal-find-link-4-1");
    await app.waitUntil(() =>
      app.texts("id:fix-opened-files")[0] ===
        "src/app.ts:42 || src/ui/TerminalTab.tsx:120 || src/next.ts:9",
    );

    // Link presses keep the frozen Find context open; Escape from the Find input still closes and restores terminal focus.
    await app.clear("id:terminal-find-input");
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "1/1");
    await app.keyboard.press("escape");
    await app.waitFor("id:terminal-find-bar", { state: "gone" });
    await app.keyboard.press("q");
    await app.waitUntil(() =>
      app.texts("id:fix-inputs").some((text) => text.includes('term-1:"q"')),
    );
    expect(app.texts("id:fix-draft-a")[0] ?? "").toBe(draftBefore);

    // Read-only observers can open http(s) links, but not workspace file links.
    await app.press("id:fix-observe");
    await app.waitFor("id:terminal-access");
    const inputsObserve = app.texts("id:fix-inputs")[0] ?? "";
    await app.press("id:terminal-find-open");
    await app.waitFor("id:terminal-find-input");
    await app.waitUntil(() =>
      app.texts("id:terminal-find-snapshot").some((text) =>
        text.includes("Captured snapshot · 4 lines"),
      ),
    );
    await app.type("id:terminal-find-input", "needle");
    await app.waitUntil(() => app.texts("id:terminal-find-count")[0] === "1/1");
    await app.waitFor("id:terminal-find-link-1-0");
    expect(app.shows("id:terminal-find-link-1-1")).toBe(false);
    expect(app.shows("id:terminal-find-link-2-0")).toBe(false);
    await app.press("id:terminal-find-link-1-0");
    await app.waitUntil(() =>
      app.texts("id:fix-opened-links")[0] ===
        "https://example.com/docs?q=1 || https://example.com/later?x=1 || https://example.com/docs?q=1",
    );
    expect(app.texts("id:fix-opened-files")[0]).toBe(
      "src/app.ts:42 || src/ui/TerminalTab.tsx:120 || src/next.ts:9",
    );
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe(inputsObserve);
    expect(app.texts("id:fix-draft-a")[0] ?? "").toBe(draftBefore);
  } finally {
    app.dispose();
  }
});

test("replaying a cursor query stays silent while a live query receives one reply", async () => {
  const app = await openTerminalFixture();
  try {
    await app.press("id:terminal-new");
    await app.waitFor("id:terminal-surface-term-1");
    await app.press("id:fix-device-query");
    await app.waitUntil(() => app.texts().some(text => text.includes("device query")));
    expect(app.texts("id:fix-inputs")[0] ?? "").toBe("");
    await app.press("id:fix-device-query");
    await app.waitUntil(() => (app.texts("id:fix-inputs")[0] ?? "").includes("R"));
    expect(app.texts("id:fix-inputs")[0]!.split("term-1:").length).toBe(2);
  } finally {
    app.dispose();
  }
});
