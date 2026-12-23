import { expect, open, test } from "nsh/test";

const ENVIRONMENT_DESCRIPTOR = {
  environmentId: "env-a75",
  name: "A75 Test Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7379",
  requiresPairing: true,
  providers: [],
};

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7379/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a75",
        accessToken: "tok-a75",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: ENVIRONMENT_DESCRIPTOR,
      },
    }),
    "GET http://127.0.0.1:7379/api/environment": () => ({
      status: 200,
      body: ENVIRONMENT_DESCRIPTOR,
    }),
    "GET http://127.0.0.1:7379/api/projects": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/threads": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/providers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/peer-links": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/vcs/status": () => ({
      status: 200,
      body: { rootPath: "/tmp/a75-lab", ahead: 0, behind: 0, entries: [] },
    }),
    "POST http://127.0.0.1:7379/api/rpc/dispatch": () => ({
      status: 200,
      body: { ok: true, seq: 1 },
    }),
  };
}

type TestApp = Awaited<ReturnType<typeof open>>;

interface TabRect {
  id: string;
  x: number;
  width: number;
  right: number;
}

function tabRects(app: TestApp, ids: string[]): TabRect[] {
  return ids
    .map((id) => {
      const layout = app.layout(`id:${id}`);
      if (layout === null) return null;
      return {
        id,
        x: layout.x,
        width: layout.width,
        right: layout.x + layout.width,
      };
    })
    .filter((rect): rect is TabRect => rect !== null)
    .sort((a, b) => a.x - b.x);
}

function tabOrder(app: TestApp, ids: string[]): string[] {
  return tabRects(app, ids).map((rect) => rect.id.replace(/^inspector-tab-/, ""));
}

async function start(app: TestApp) {
  await app.waitFor("id:a75-init");
  await app.press("id:a75-init");
  await app.waitFor("id:right-panel-add-surface");
}

async function openTab(app: TestApp, surfaceId: string) {
  await app.press("id:right-panel-add-surface");
  await app.waitFor(`id:right-panel-add-${surfaceId}`);
  await app.press(`id:right-panel-add-${surfaceId}`);
  await app.waitFor(`id:inspector-tab-${surfaceId}`);
}

async function shiftPress(app: TestApp, selector: string) {
  await app.keyboard.down("shift");
  await app.press(selector);
  await app.keyboard.up("shift");
}

function selected(app: TestApp, surfaceId: string): boolean {
  return app.accessibility(`id:inspector-tab-${surfaceId}`)?.selected === true;
}

test("multi-select, group drag, batch close and reopen keep the nsh/base plus menu", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
    network: makeNetwork(),
  });
  try {
    await start(app);
    await openTab(app, "files");
    await openTab(app, "terminal");
    await openTab(app, "peers");

    const all = [
      "inspector-tab-changes",
      "inspector-tab-files",
      "inspector-tab-terminal",
      "inspector-tab-peers",
    ];
    await app.press("id:inspector-tab-changes");
    await app.press("id:inspector-tab-files");
    await shiftPress(app, "id:inspector-tab-peers");
    expect(selected(app, "files")).toBe(true);
    expect(selected(app, "terminal")).toBe(true);
    expect(selected(app, "peers")).toBe(true);
    expect(selected(app, "changes")).toBe(false);

    // Drag one selected tab: the whole selected range moves as a block.
    await app.drag("id:inspector-tab-terminal", "id:inspector-tab-changes");
    await app.waitUntil(() =>
      tabOrder(app, all).join(",") === "files,terminal,peers,changes",
    );

    await app.rightClick("id:inspector-tab-terminal");
    await app.waitFor("id:right-panel-tab-menu-close");
    expect(app.texts()).toContain("Close selected tabs");
    await app.press("id:right-panel-tab-menu-close");
    await app.waitFor("id:inspector-tab-files", { state: "gone" });
    await app.waitFor("id:inspector-tab-terminal", { state: "gone" });
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    expect(app.shows("id:inspector-tab-changes")).toBe(true);
    expect(selected(app, "changes")).toBe(true);

    // nsh/base plus menu remains the entry point and restores each closed tab.
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-files");
    expect(selected(app, "files")).toBe(true);

    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-peers");

    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-terminal");
    expect(app.shows("id:right-panel-add-files")).toBe(false);

    // Escape clears a Shift range without changing the active tab.
    await app.press("id:inspector-tab-changes");
    await shiftPress(app, "id:inspector-tab-peers");
    expect(selected(app, "files")).toBe(true);
    expect(selected(app, "peers")).toBe(true);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !selected(app, "peers"));
    expect(selected(app, "changes")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("context menu closes others/right/all and middle-click closes one tab", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
    network: makeNetwork(),
  });
  try {
    await start(app);
    await openTab(app, "files");
    await openTab(app, "terminal");
    await openTab(app, "peers");
    await openTab(app, "subagents");

    const all = [
      "inspector-tab-changes",
      "inspector-tab-files",
      "inspector-tab-terminal",
      "inspector-tab-peers",
      "inspector-tab-subagents",
    ];

    await app.rightClick("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-close-right");
    await app.press("id:right-panel-tab-menu-close-right");
    await app.waitFor("id:inspector-tab-terminal", { state: "gone" });
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    await app.waitFor("id:inspector-tab-subagents", { state: "gone" });
    expect(tabOrder(app, all)).toEqual(["changes", "files"]);
    expect(selected(app, "files")).toBe(true);

    await openTab(app, "terminal");
    await app.rightClick("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-close-others");
    await app.press("id:right-panel-tab-menu-close-others");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    await app.waitFor("id:inspector-tab-terminal", { state: "gone" });
    expect(tabOrder(app, all)).toEqual(["files"]);
    expect(selected(app, "files")).toBe(true);

    await openTab(app, "terminal");
    await app.rightClick("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-close");
    expect(app.texts()).toContain("Close");
    await app.press("id:right-panel-tab-menu-close");
    await app.waitFor("id:inspector-tab-files", { state: "gone" });
    expect(tabOrder(app, all)).toEqual(["terminal"]);

    await openTab(app, "peers");
    await app.rightClick("id:inspector-tab-peers");
    await app.waitFor("id:right-panel-tab-menu-close-all");
    await app.press("id:right-panel-tab-menu-close-all");
    await app.waitFor("id:inspector-tab-terminal", { state: "gone" });
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    expect(app.shows("id:inspector-tab-changes")).toBe(true);
    expect(app.texts().some((text) => text.includes("closed:1"))).toBe(true);

    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-all");
    await app.press("id:right-panel-reopen-all");
    await app.waitFor("id:inspector-tab-terminal");
    await app.waitFor("id:inspector-tab-peers");
    expect(app.shows("id:inspector-tab-changes")).toBe(true);

    // Middle click closes only the clicked tab.
    await app.press("id:inspector-tab-terminal", { button: "middle" });
    await app.waitFor("id:inspector-tab-terminal", { state: "gone" });
    expect(app.shows("id:inspector-tab-peers")).toBe(true);
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-terminal");
    expect(app.shows("id:inspector-tab-thread-thr-a75-sub")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("per-thread layouts, closed stacks, and subagent tabs isolate in memory and across remount", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
    network: makeNetwork(),
  });
  try {
    await start(app);
    const all = [
      "inspector-tab-changes",
      "inspector-tab-files",
      "inspector-tab-terminal",
      "inspector-tab-peers",
      "inspector-tab-subagents",
      "inspector-tab-thread-thr-a75-sub",
    ];
    await openTab(app, "files");
    await openTab(app, "terminal");
    await openTab(app, "peers");
    await app.drag("id:inspector-tab-peers", "id:inspector-tab-files");
    await app.waitUntil(() =>
      tabOrder(app, all).join(",") === "changes,peers,files,terminal",
    );
    await app.press("id:inspector-tab-changes");
    await app.rightClick("id:inspector-tab-changes");
    await app.waitFor("id:right-panel-tab-menu-close");
    await app.press("id:right-panel-tab-menu-close");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    await app.press("id:inspector-tab-files");
    expect(selected(app, "files")).toBe(true);
    expect(tabOrder(app, all)).toEqual(["peers", "files", "terminal"]);

    // Thread B starts from its own default layout, not thread A's tabs.
    await app.press("id:a75-thread-b");
    await app.waitFor("id:inspector-tab-changes");
    expect(app.shows("id:inspector-tab-files")).toBe(false);
    expect(app.shows("id:inspector-tab-peers")).toBe(false);
    expect(app.shows("id:inspector-tab-thread-thr-a75-sub")).toBe(false);
    await openTab(app, "terminal");
    await openTab(app, "peers");
    await app.press("id:inspector-tab-terminal");
    await app.rightClick("id:inspector-tab-changes");
    await app.waitFor("id:right-panel-tab-menu-close");
    await app.press("id:right-panel-tab-menu-close");
    await app.waitFor("id:inspector-tab-changes", { state: "gone" });
    expect(tabOrder(app, all)).toEqual(["terminal", "peers"]);
    expect(selected(app, "terminal")).toBe(true);

    // Back to A restores its cached layout and closed tab; B stays untouched.
    await app.press("id:a75-thread-a");
    await app.waitFor("id:inspector-tab-files");
    expect(tabOrder(app, all)).toEqual(["peers", "files", "terminal"]);
    expect(selected(app, "files")).toBe(true);
    expect(app.shows("id:inspector-tab-changes")).toBe(false);
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-changes");
    await app.press("id:inspector-tab-files");

    await app.press("id:a75-thread-b");
    await app.waitFor("id:inspector-tab-terminal");
    expect(tabOrder(app, all)).toEqual(["terminal", "peers"]);
    expect(selected(app, "terminal")).toBe(true);
    expect(app.shows("id:inspector-tab-changes")).toBe(false);

    // Remount (fresh session cache) restores both threads from persisted storage.
    await app.press("id:a75-thread-a");
    await app.waitFor("id:inspector-tab-files");
    await app.press("id:a75-remount");
    await app.waitFor("id:inspector-tab-files");
    expect(tabOrder(app, all)).toEqual(["peers", "files", "terminal", "changes"]);
    expect(selected(app, "files")).toBe(true);
    await app.press("id:a75-thread-b");
    await app.waitFor("id:inspector-tab-terminal");
    expect(tabOrder(app, all)).toEqual(["terminal", "peers"]);
    expect(selected(app, "terminal")).toBe(true);
    expect(app.shows("id:inspector-tab-changes")).toBe(false);
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-closed");
    await app.press("id:right-panel-reopen-closed");
    await app.waitFor("id:inspector-tab-changes");

    // Subagent tabs stay in memory for their parent thread and never persist.
    await app.press("id:a75-thread-a");
    await app.waitFor("id:inspector-tab-files");
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-add-thread:thr-a75-sub");
    await app.press("id:right-panel-add-thread:thr-a75-sub");
    await app.waitFor("id:inspector-tab-thread-thr-a75-sub");
    expect(selected(app, "subagents")).toBe(false);
    expect(selected(app, "files")).toBe(false);
    await app.press("id:a75-thread-b");
    await app.waitFor("id:inspector-tab-terminal");
    expect(app.shows("id:inspector-tab-thread-thr-a75-sub")).toBe(false);
    await app.press("id:a75-thread-a");
    await app.waitFor("id:inspector-tab-thread-thr-a75-sub");
    await app.press("id:a75-remount");
    await app.waitFor("id:inspector-tab-files");
    expect(app.shows("id:inspector-tab-thread-thr-a75-sub")).toBe(false);
    expect(tabOrder(app, all)).toEqual(["peers", "files", "terminal", "changes"]);
    await app.press("id:a75-read-storage");
    await app.waitUntil(() => {
      const text = app.texts().find((entry) => entry.includes("rightPanelSurfaces"));
      return text !== undefined && text.includes("thr-a75-a") && text.includes("thr-a75-b");
    });
    expect(app.texts().join(" ")).not.toContain("thread:thr-a75-sub");
  } finally {
    app.dispose();
  }
});

test("overflow arrows, wheel translation, active reveal, keyboard reorder, and drag auto-scroll", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
    network: makeNetwork(),
  });
  try {
    await start(app);
    await app.press("id:a75-panel-320");
    await openTab(app, "files");
    await openTab(app, "terminal");
    await openTab(app, "peers");
    await openTab(app, "subagents");
    const all = [
      "inspector-tab-changes",
      "inspector-tab-files",
      "inspector-tab-terminal",
      "inspector-tab-peers",
      "inspector-tab-subagents",
    ];
    await app.waitFor("id:right-panel-tab-scroll-right");
    const strip = app.layout("id:right-panel-tab-strip");
    expect(strip).not.toBeNull();
    // Opening the last tab revealed it; scroll back to the start first.
    await app.wheel("id:inspector-tab-subagents", { y: -600 });
    await app.waitUntil(() => !app.enabled("id:right-panel-tab-scroll-left"));
    expect(app.enabled("id:right-panel-tab-scroll-right")).toBe(true);

    const before = app.layout("id:inspector-tab-changes")!;
    await app.press("id:right-panel-tab-scroll-right");
    await app.waitUntil(() => {
      const current = app.layout("id:inspector-tab-changes");
      return current !== null && current.x < before.x - 20;
    });
    expect(app.enabled("id:right-panel-tab-scroll-left")).toBe(true);
    await app.press("id:right-panel-tab-scroll-left");
    await app.waitUntil(() => {
      const current = app.layout("id:inspector-tab-changes");
      return current !== null && Math.abs(current.x - before.x) <= 1;
    });

    // Vertical wheel translates to horizontal strip scrolling.
    await app.wheel("id:inspector-tab-changes", { y: 80 });
    await app.waitUntil(() => {
      const current = app.layout("id:inspector-tab-changes");
      return current !== null && current.x < before.x - 20;
    });
    await app.wheel("id:inspector-tab-terminal", { y: -80 });
    await app.waitUntil(() => {
      const current = app.layout("id:inspector-tab-changes");
      return current !== null && Math.abs(current.x - before.x) <= 1;
    });

    // Keyboard navigation reveals a tab at the overflow edge inside the strip.
    await app.press("id:inspector-tab-changes");
    await app.keyboard.press("End");
    await app.waitUntil(() => {
      const current = app.layout("id:inspector-tab-subagents");
      const view = app.layout("id:right-panel-tab-strip");
      return (
        current !== null &&
        view !== null &&
        !current.clipped &&
        current.x + current.width <= view.x + view.width + 1
      );
    });

    // Keyboard reorder moves the selected/active tab one step with Alt+Shift+Arrow.
    await app.keyboard.press("Home");
    await app.waitUntil(() => selected(app, "changes"));
    const orderBefore = tabOrder(app, all);
    await app.keyboard.press("alt+shift+ArrowRight");
    await app.waitUntil(() => tabOrder(app, all).join(",") !== orderBefore.join(","));
    const orderAfter = tabOrder(app, all);
    expect(orderAfter.indexOf("changes")).toBe(orderBefore.indexOf("changes") + 1);

    // Drag near the strip edge scrolls while the pointer is held there.
    await app.wheel("id:inspector-tab-files", { y: -400 });
    const source = app.layout("id:inspector-tab-changes")!;
    const view = app.layout("id:right-panel-tab-strip")!;
    const dx = view.x + view.width - 8 - (source.x + source.width / 2);
    const scrollBefore = app.layout("id:inspector-tab-changes")!.x;
    await app.dragAndHold("id:inspector-tab-changes", { x: dx, y: 0 });
    try {
      await app.waitUntil(
        () => {
          const current = app.layout("id:inspector-tab-changes");
          return current !== null && current.x < scrollBefore - 20;
        },
        { timeout: 2000 },
      );
    } finally {
      await app.drop();
    }
  } finally {
    app.dispose();
  }
});

test("overflow controls release their own width when tabs fit again", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "linux", width: 900, height: 600, network: makeNetwork(),
  });
  try {
    await start(app);
    await openTab(app, "files");
    await openTab(app, "peers");
    await app.press("id:a75-panel-320");
    await app.waitFor("id:right-panel-tab-scroll-right");
    await app.press("id:a75-panel-fit");
    await app.waitUntil(() => !app.shows("id:right-panel-tab-scroll-right"), { timeout: 500 });
    expect(app.shows("id:right-panel-tab-scroll-left")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("390px touch selection toggles tabs, drags the selected group, and closes selected without activating", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    network: makeNetwork(),
  });
  try {
    await start(app);
    await app.press("id:a75-panel-390");
    await openTab(app, "files");
    await openTab(app, "peers");
    await app.press("id:inspector-tab-changes");
    const all = [
      "inspector-tab-changes",
      "inspector-tab-files",
      "inspector-tab-peers",
    ];

    // Long press opens the touch menu without activating or closing the tab.
    await app.longPress("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-select");
    expect(app.texts()).toContain("Select tabs");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts()).toContain("Review annotations (0)");
    expect(app.texts().some((text) => text.includes("closed:0"))).toBe(true);

    await app.press("id:right-panel-tab-menu-select");
    await app.waitFor("id:right-panel-selection-bar");
    expect(app.texts()).toContain("1 selected");
    expect(app.texts()).toContain("Review annotations (0)");

    // In touch selection mode a tap toggles membership instead of activating.
    await app.press("id:inspector-tab-peers");
    await app.waitUntil(() => app.texts().includes("2 selected"));
    expect(app.texts()).toContain("Review annotations (0)");

    // A long-press drag moves the whole selected group and leaves no menu open.
    await app.dragAndHold("id:inspector-tab-files", "id:inspector-tab-changes", {
      hold: 650,
    });
    expect(app.shows("id:right-panel-tab-menu-close")).toBe(false);
    await app.drop();
    await app.waitUntil(() => tabOrder(app, all).join(",") === "files,peers,changes");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.shows("id:inspector-tab-peers")).toBe(true);
    expect(app.texts()).toContain("Review annotations (0)");
    expect(app.texts().some((text) => text.includes("closed:0"))).toBe(true);
    expect(app.shows("id:right-panel-selection-bar")).toBe(true);

    // Existing batch close keeps the unselected active tab and reopens both tabs.
    await app.press("id:right-panel-selection-close");
    await app.waitFor("id:inspector-tab-files", { state: "gone" });
    await app.waitFor("id:inspector-tab-peers", { state: "gone" });
    await app.waitFor("id:right-panel-selection-bar", { state: "gone" });
    expect(app.shows("id:inspector-tab-changes")).toBe(true);
    await app.press("id:right-panel-add-surface");
    await app.waitFor("id:right-panel-reopen-all");
    await app.press("id:right-panel-reopen-all");
    await app.waitFor("id:inspector-tab-files");
    await app.waitFor("id:inspector-tab-peers");
  } finally {
    app.dispose();
  }
});

test("touch long press and hidden close areas never activate or close by accident", async () => {
  const app = await open("./rightPanelTabs.fixture.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    network: makeNetwork(),
  });
  try {
    await start(app);
    await app.press("id:a75-panel-390");
    await openTab(app, "files");
    await openTab(app, "peers");
    await app.press("id:inspector-tab-changes");

    // Tapping the inactive tab's hidden close area activates the tab instead of closing it.
    await app.press("id:inspector-tab-close-files");
    await app.waitFor("id:inspector-tab-files");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts().some((text) => text.includes("closed:0"))).toBe(true);
    await app.press("id:inspector-tab-changes");

    // Long press on a tab and on its close area opens the menu without activation or closing.
    await app.longPress("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-select");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts()).toContain("Review annotations (0)");
    await app.keyboard.press("Escape");
    await app.waitFor("id:right-panel-tab-menu-select", { state: "gone" });

    await app.longPress("id:inspector-tab-close-files");
    await app.waitFor("id:right-panel-tab-menu-select");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts().some((text) => text.includes("closed:0"))).toBe(true);
    expect(app.texts()).toContain("Review annotations (0)");
    await app.keyboard.press("Escape");
    await app.waitFor("id:right-panel-tab-menu-select", { state: "gone" });

    // Clearing touch selection restores normal activation.
    await app.longPress("id:inspector-tab-files");
    await app.waitFor("id:right-panel-tab-menu-select");
    await app.press("id:right-panel-tab-menu-select");
    await app.waitFor("id:right-panel-selection-bar");
    await app.press("id:inspector-tab-peers");
    await app.waitUntil(() => app.texts().includes("2 selected"));
    await app.press("id:right-panel-selection-clear");
    await app.waitFor("id:right-panel-selection-bar", { state: "gone" });
    await app.press("id:inspector-tab-files");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts()).toContain("This folder is empty.");

    // Normal touch drag reorders without leaving the long-press menu or misclosing.
    const all = ["inspector-tab-changes", "inspector-tab-files", "inspector-tab-peers"];
    await app.dragAndHold("id:inspector-tab-files", "id:inspector-tab-changes", {
      hold: 650,
    });
    expect(app.shows("id:right-panel-tab-menu-select")).toBe(false);
    await app.drop();
    await app.waitUntil(() => tabOrder(app, all).join(",") === "files,changes,peers");
    expect(app.shows("id:inspector-tab-files")).toBe(true);
    expect(app.texts()).toContain("This folder is empty.");
    expect(app.texts().some((text) => text.includes("closed:0"))).toBe(true);
    expect(app.shows("id:right-panel-tab-menu-select")).toBe(false);
  } finally {
    app.dispose();
  }
});
