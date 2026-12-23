import { expect, open, test } from "nsh/test";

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
