import { expect, open, test } from "nsh/test";

import { projectIdentityKey, safeDomToken, threadIdentityKey } from "./sidebarOrganization";

function makeEnvironment(environmentId: string, name: string, port: number) {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${port}`,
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
        models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
      },
    ],
  };
}

interface DispatchCall {
  envId: string;
  body: Record<string, unknown>;
}

function makeNetwork() {
  const dispatchCalls: DispatchCall[] = [];
  const envHandlers = (id: string, name: string, port: number) => ({
    [`POST http://127.0.0.1:${port}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: `sess-${id}`,
        accessToken: `tok-${id}`,
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment(id, name, port),
      },
    }),
    [`GET http://127.0.0.1:${port}/api/environment`]: () => ({
      status: 200,
      body: makeEnvironment(id, name, port),
    }),
    [`GET http://127.0.0.1:${port}/api/projects`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/threads`]: () => ({ status: 200, body: [] }),
    [`GET http://127.0.0.1:${port}/api/providers`]: () => ({ status: 200, body: [] }),
    [`POST http://127.0.0.1:${port}/api/rpc/dispatch`]: (req: { body?: string | null }) => {
      const parsed =
        typeof req.body === "string" && req.body.trim() !== ""
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
      dispatchCalls.push({ envId: id, body: parsed });
      return { status: 200, body: { commandId: parsed.commandId ?? "cmd", status: "accepted" } };
    },
  });

  return {
    dispatchCalls,
    handlers: {
      ...envHandlers("env-alpha", "Alpha", 7591),
      ...envHandlers("env-beta", "Beta", 7592),
    },
  };
}

interface LayoutNode {
  testID?: string;
  frame?: { x: number; y: number; width: number; height: number };
  children?: LayoutNode[];
}

function findNode(tree: unknown, testID: string): LayoutNode | null {
  if (tree === null || tree === undefined) return null;
  if (Array.isArray(tree)) {
    for (const node of tree) {
      const hit = findNode(node, testID);
      if (hit !== null) return hit;
    }
    return null;
  }
  const node = tree as LayoutNode;
  if (node.testID === testID) return node;
  for (const child of node.children ?? []) {
    const hit = findNode(child, testID);
    if (hit !== null) return hit;
  }
  return null;
}

const BETA_THREAD_SELECT = safeDomToken(threadIdentityKey("env-beta", "beta-thread"));
const WORK_GROUP_DOM = safeDomToken("path:/srv/work/app");
const BETA_MEMBER_DOM = safeDomToken(projectIdentityKey("env-beta", "proj-b-work"));
const BETA_SPLIT_GROUP_DOM = safeDomToken(
  `proj:${projectIdentityKey("env-beta", "proj-b-work")}`,
);

test("thread and bulk context menus preserve actions, scope, anti-misclick and touch long-press", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarContextMenu.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("id:thread-alpha-thread");

    // Default layout: 52px header, 32px project row, 36px thread row, no bulk bar or menu.
    const tree = app.layoutTree();
    expect(findNode(tree, "sidebar-header")?.frame?.height).toBe(52);
    expect(findNode(tree, "sidebar-header")?.frame?.width).toBe(279);
    expect(findNode(tree, "project-proj-a-work")?.frame?.height).toBe(32);
    expect(findNode(tree, "thread-alpha-thread")?.frame?.height).toBe(36);
    expect(app.shows("id:sidebar-bulk-bar")).toBe(false);
    expect(app.shows("id:sidebar-menu-thread-pin")).toBe(false);

    // Right-clicking a thread opens the single-thread menu without navigating or selecting it.
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-thread-pin");
    for (const id of [
      "sidebar-menu-thread-select",
      "sidebar-menu-thread-pin",
      "sidebar-menu-thread-settle",
      "sidebar-menu-thread-snooze",
      "sidebar-menu-thread-custom-snooze",
      "sidebar-menu-thread-fork",
      "sidebar-menu-thread-archive",
      "sidebar-menu-thread-copy-id",
    ]) {
      expect(app.shows(`id:${id}`)).toBe(true);
    }
    expect(app.texts()).toContain("Copy Thread ID");
    expect(app.texts()).toContain("env-alpha:proj-a-work:alpha-thread");
    expect(net.dispatchCalls.length).toBe(0);
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-thread-pin", { state: "gone" });

    // Single-thread copy action uses the clicked row.
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-thread-copy-id");
    await app.press("id:sidebar-menu-thread-copy-id");
    await app.waitUntil(() => app.texts().includes("copied:alpha-thread"));
    await app.waitFor("id:sidebar-menu-thread-copy-id", { state: "gone" });

    // Right-clicking the status area outside the focusable trigger still opens that row's menu.
    await app.rightClick("text:Running");
    await app.waitFor("id:sidebar-menu-thread-pin");
    expect(app.texts()).toContain("env-alpha:proj-a-work:alpha-thread");
    await app.press("id:sidebar-menu-thread-copy-id");
    await app.waitUntil(() => app.texts().includes("copied:alpha-second"));

    // Right-click Select enters selection mode for that thread.
    await app.rightClick("id:thread-alpha-second");
    await app.waitFor("id:sidebar-menu-thread-select");
    await app.press("id:sidebar-menu-thread-select");
    await app.waitFor("id:sidebar-bulk-bar");
    await app.waitUntil(() => app.texts().includes("1 selected"));

    // Select a second thread in another environment.
    await app.press(`id:thread-select-${BETA_THREAD_SELECT}`);
    await app.waitUntil(() => app.texts().includes("2 selected"));

    // Right-clicking a non-selected row keeps the selected set and opens its single-thread menu.
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-thread-pin");
    expect(app.shows("id:sidebar-menu-bulk-pin")).toBe(false);
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-thread-pin", { state: "gone" });
    expect(app.texts().some((text) => text.includes("2 selected"))).toBe(true);

    // Right-clicking a selected row opens the bulk menu; Escape closes only the menu.
    await app.rightClick("id:thread-alpha-second");
    await app.waitFor("id:sidebar-menu-bulk-pin");
    for (const id of [
      "sidebar-menu-bulk-pin",
      "sidebar-menu-bulk-snooze",
      "sidebar-menu-bulk-fork",
      "sidebar-menu-bulk-archive",
      "sidebar-menu-bulk-copy-ids",
      "sidebar-menu-bulk-delete",
      "sidebar-menu-bulk-select-all",
      "sidebar-menu-bulk-clear",
    ]) {
      expect(app.shows(`id:${id}`)).toBe(true);
    }
    expect(app.shows("id:sidebar-menu-bulk-unpin")).toBe(false);
    expect(app.shows("id:sidebar-menu-bulk-restore")).toBe(false);
    expect(app.texts()).toContain("Pin (2)");
    expect(app.texts()).toContain("Copy Thread IDs (2)");
    expect(app.texts()).toContain("Delete (2)…");
    expect(app.texts()).toContain("Select all visible (4)");
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-bulk-pin", { state: "gone" });
    expect(app.texts().some((text) => text.includes("2 selected"))).toBe(true);

    // Bulk copy exports both selected environments.
    await app.rightClick("id:thread-alpha-second");
    await app.waitFor("id:sidebar-menu-bulk-copy-ids");
    await app.press("id:sidebar-menu-bulk-copy-ids");
    await app.waitUntil(() =>
      app.texts().some(
        (text) =>
          text.startsWith("copied:") &&
          text.includes("alpha-second") &&
          text.includes("beta-thread"),
      ),
    );
    await app.waitFor("id:sidebar-menu-bulk-copy-ids", { state: "gone" });
    expect(app.texts().some((text) => text.includes("2 selected"))).toBe(true);

    // Bulk pin dispatches to each exact environment and clears the successful selection.
    const beforeBulkPin = net.dispatchCalls.length;
    await app.rightClick("id:thread-alpha-second");
    await app.waitFor("id:sidebar-menu-bulk-pin");
    await app.press("id:sidebar-menu-bulk-pin");
    await app.waitUntil(() => net.dispatchCalls.length >= beforeBulkPin + 2);
    const pinCalls = net.dispatchCalls.slice(beforeBulkPin);
    expect(pinCalls.length).toBe(2);
    expect(pinCalls.map((call) => call.envId).sort()).toEqual(["env-alpha", "env-beta"]);
    for (const call of pinCalls) {
      expect(call.body.type).toBe("threadUpdate");
      expect(call.body.pinned).toBe(true);
    }
    expect(pinCalls.find((call) => call.envId === "env-alpha")?.body.threadId).toBe(
      "alpha-second",
    );
    expect(pinCalls.find((call) => call.envId === "env-beta")?.body.threadId).toBe("beta-thread");
    await app.waitFor("id:sidebar-bulk-bar", { state: "gone" });

    // Single-thread Snooze opens the local dialog with zero server RPCs.
    const beforeSnooze = net.dispatchCalls.length;
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-thread-snooze");
    await app.press("id:sidebar-menu-thread-snooze");
    await app.waitFor("id:snooze-dialog");
    expect(net.dispatchCalls.length).toBe(beforeSnooze);
    await app.keyboard.press("Escape");
    await app.waitFor("id:snooze-dialog", { state: "gone" });

    // Bulk delete opens the confirmation dialog and cancel sends no delete RPC.
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-thread-select");
    await app.press("id:sidebar-menu-thread-select");
    await app.waitUntil(() => app.texts().includes("1 selected"));
    await app.rightClick("id:thread-alpha-thread");
    await app.waitFor("id:sidebar-menu-bulk-delete");
    const beforeDelete = net.dispatchCalls.length;
    await app.press("id:sidebar-menu-bulk-delete");
    await app.waitFor("id:delete-threads-dialog");
    expect(net.dispatchCalls.length).toBe(beforeDelete);
    await app.press("id:delete-threads-cancel");
    await app.waitFor("id:delete-threads-dialog", { state: "gone" });
    expect(app.texts().some((text) => text.includes("1 selected"))).toBe(true);
    await app.press("id:sidebar-bulk-clear");
    await app.waitFor("id:sidebar-bulk-bar", { state: "gone" });

    // Touch long-press still enters selection mode and never opens a context menu.
    await app.longPress("id:thread-alpha-second");
    await app.waitFor("id:sidebar-bulk-bar");
    await app.waitUntil(() => app.texts().includes("1 selected"));
    expect(app.shows("id:sidebar-menu-thread-pin")).toBe(false);
    expect(app.shows("id:sidebar-menu-thread-select")).toBe(false);
    await app.press("id:sidebar-bulk-clear");
    await app.waitFor("id:sidebar-bulk-bar", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("project, group and header context menus preserve A01/A04 actions and scope", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarContextMenu.fixture.tsx", {
    platform: "linux",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("id:project-proj-a-work");

    // Project menu exposes all existing A01/A04 actions.
    await app.rightClick("id:project-proj-a-work");
    await app.waitFor("id:sidebar-menu-project-new-thread");
    for (const id of [
      "sidebar-menu-project-new-thread",
      "sidebar-menu-project-new-worktree",
      "sidebar-menu-project-copy-path",
      "sidebar-menu-project-move-up",
      "sidebar-menu-project-move-down",
      "sidebar-menu-project-group-by-path",
      "sidebar-menu-project-settings",
      "sidebar-menu-project-delete",
    ]) {
      expect(app.shows(`id:${id}`)).toBe(true);
    }
    expect(app.texts()).toContain("Always group by path");
    expect(app.texts()).toContain("Project settings…");
    expect(app.texts()).toContain("Delete project…");
    await app.press("id:sidebar-menu-project-copy-path");
    await app.waitUntil(() => app.texts().includes("copied:/srv/work/app"));
    await app.waitFor("id:sidebar-menu-project-copy-path", { state: "gone" });

    // Project settings routes to the clicked project.
    await app.rightClick("id:project-proj-a-work");
    await app.waitFor("id:sidebar-menu-project-settings");
    await app.press("id:sidebar-menu-project-settings");
    await app.waitUntil(() => app.texts().includes("settings:proj-a-work"));
    expect(app.texts()).toContain("env-alpha:proj-a-work:none");
    await app.waitFor("id:sidebar-menu-project-settings", { state: "gone" });

    // New thread dispatches to the clicked environment and project.
    const beforeCreate = net.dispatchCalls.length;
    await app.rightClick("id:project-proj-a-work");
    await app.waitFor("id:sidebar-menu-project-new-thread");
    await app.press("id:sidebar-menu-project-new-thread");
    await app.waitUntil(() => net.dispatchCalls.length > beforeCreate);
    const createCall = net.dispatchCalls[beforeCreate]!;
    expect(createCall.envId).toBe("env-alpha");
    expect(createCall.body.type).toBe("threadCreate");
    expect(createCall.body.projectId).toBe("proj-a-work");
    await app.waitFor("id:sidebar-menu-project-new-thread", { state: "gone" });

    // Right-clicking the hover action area outside the project trigger still targets that project.
    await app.rightClick("id:new-thread-proj-a-docs");
    await app.waitFor("id:sidebar-menu-project-settings");
    await app.press("id:sidebar-menu-project-settings");
    await app.waitUntil(() => app.texts().includes("settings:proj-a-docs"));
    expect(app.texts()).toContain("env-alpha:proj-a-docs:none");
    await app.waitFor("id:sidebar-menu-project-settings", { state: "gone" });

    // Switch to path grouping and open the group context menu.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-grouping-repository_path");
    await app.press("id:sidebar-grouping-repository_path");
    await app.waitFor("id:sidebar-grouped-projects");
    await app.keyboard.press("Escape");
    await app.waitFor(`id:project-group-${WORK_GROUP_DOM}`);

    await app.rightClick(`id:project-group-${WORK_GROUP_DOM}`);
    await app.waitFor("id:sidebar-menu-group-settings");
    for (const id of [
      "sidebar-menu-group-new-thread",
      "sidebar-menu-group-new-worktree",
      "sidebar-menu-group-copy-path",
      "sidebar-menu-group-move-up",
      "sidebar-menu-group-move-down",
      `sidebar-menu-group-keep-separate-${safeDomToken(projectIdentityKey("env-alpha", "proj-a-work"))}`,
      `sidebar-menu-group-keep-separate-${BETA_MEMBER_DOM}`,
      "sidebar-menu-group-settings",
      "sidebar-menu-group-delete",
    ]) {
      expect(app.shows(`id:${id}`)).toBe(true);
    }
    expect(app.texts()).toContain("Keep Alpha (proj-a) separate");
    expect(app.texts()).toContain("Keep Beta (proj-b) separate");
    expect(app.texts()).toContain("Project settings (Alpha)…");
    expect(app.texts()).toContain("Delete Alpha project…");
    await app.press("id:sidebar-menu-group-copy-path");
    await app.waitUntil(() => app.texts().includes("copied:/srv/work/app"));
    await app.waitFor("id:sidebar-menu-group-copy-path", { state: "gone" });

    // Group settings routes to the representative environment/project.
    await app.rightClick(`id:project-group-${WORK_GROUP_DOM}`);
    await app.waitFor("id:sidebar-menu-group-settings");
    await app.press("id:sidebar-menu-group-settings");
    await app.waitUntil(() => app.texts().includes("settings:proj-a-work"));
    expect(app.texts()).toContain("env-alpha:proj-a-work:none");
    await app.waitFor("id:sidebar-menu-group-settings", { state: "gone" });

    // Group delete opens confirmation and Escape cancels without a projectDelete RPC.
    const beforeGroupDelete = net.dispatchCalls.length;
    await app.rightClick(`id:project-group-${WORK_GROUP_DOM}`);
    await app.waitFor("id:sidebar-menu-group-delete");
    await app.press("id:sidebar-menu-group-delete");
    await app.waitFor("id:delete-project-dialog");
    expect(net.dispatchCalls.length).toBe(beforeGroupDelete);
    await app.keyboard.press("Escape");
    await app.waitFor("id:delete-project-dialog", { state: "gone" });

    // Keep Beta separate splits that member out of the path group.
    await app.rightClick(`id:project-group-${WORK_GROUP_DOM}`);
    await app.waitFor(`id:sidebar-menu-group-keep-separate-${BETA_MEMBER_DOM}`);
    await app.press(`id:sidebar-menu-group-keep-separate-${BETA_MEMBER_DOM}`);
    await app.waitFor(`id:project-group-${BETA_SPLIT_GROUP_DOM}`);
    expect(app.shows(`id:project-group-count-${WORK_GROUP_DOM}`)).toBe(false);
    expect(app.shows("text:Beta Thread")).toBe(true);

    // Header reset-width menu action invokes the sidebar callback.
    await app.rightClick("id:sidebar-header");
    await app.waitFor("id:sidebar-menu-reset-width");
    expect(app.texts()).toContain("Reset sidebar width");
    await app.press("id:sidebar-menu-reset-width");
    await app.waitUntil(() => app.texts().includes("reset:1"));
    await app.waitFor("id:sidebar-menu-reset-width", { state: "gone" });
    expect(findNode(app.layoutTree(), "sidebar-header")?.frame?.height).toBe(52);
  } finally {
    app.dispose();
  }
});

test("context menus support keyboard opening, focus return and keep the A04 tab order", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarContextMenu.fixture.tsx", {
    platform: "web",
    width: 960,
    height: 760,
    network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.type("id:sidebar-search", "");
    for (let index = 0; index < 4; index += 1) {
      await app.keyboard.press("Tab");
    }
    await app.keyboard.press("shift+F10");
    await app.waitFor("id:sidebar-menu-project-new-thread");
    expect(app.texts()).toContain("Always group by path");
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-project-new-thread", { state: "gone" });

    // Focus returned to the project button: Enter collapses and expands the project.
    await app.keyboard.press("Enter");
    await app.waitFor("id:thread-alpha-thread", { state: "gone" });
    await app.keyboard.press("Enter");
    await app.waitFor("id:thread-alpha-thread");

    // Project button -> hover actions -> thread row; keyboard menu opens and restores focus.
    for (let index = 0; index < 3; index += 1) {
      await app.keyboard.press("Tab");
    }
    await app.keyboard.press("shift+F10");
    await app.waitFor("id:sidebar-menu-thread-pin");
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-thread-pin", { state: "gone" });
    await app.keyboard.press("shift+F10");
    await app.waitFor("id:sidebar-menu-thread-pin");
    await app.keyboard.press("Escape");
    await app.waitFor("id:sidebar-menu-thread-pin", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("settle dispatches against the clicked thread and environment", async () => {
  const net = makeNetwork();
  const app = await open("./sidebarContextMenu.fixture.tsx", {
    platform: "linux", width: 960, height: 760, network: net.handlers,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:thread-alpha-second");
    await app.press("id:sidebar-menu-thread-settle");
    await app.waitUntil(() => net.dispatchCalls.length > 0);
    expect(net.dispatchCalls).toHaveLength(1);
    expect(net.dispatchCalls[0]?.envId).toBe("env-alpha");
    expect(net.dispatchCalls[0]?.body).toMatchObject({type: "threadSettle", threadId: "alpha-second"});
    expect(app.texts()).toContain("env-alpha:proj-a-work:alpha-thread");
  } finally {
    app.dispose();
  }
});
