import { expect, open, test } from "nsh/test";

import type { ProjectScript } from "../contracts";

interface ScriptState {
  setup?: import("../contracts").WorktreeSetupSnapshot;
  revision: string;
  settings: ProjectScript[];
  repos: ProjectScript[];
  warnings: string[];
}

interface SaveRecord {
  threadId: string;
  body: Record<string, unknown>;
}

function parseBody(body: string | null | undefined): Record<string, unknown> {
  if (typeof body !== "string" || body === "") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function makeNetwork() {
  const stateA: ScriptState = {
    revision: "rev-a-0",
    settings: [],
    repos: [],
    warnings: [],
  };
  const stateB: ScriptState = {
    revision: "rev-b-0",
    settings: [],
    repos: [
      {
        id: "cgear:verify",
        name: "Verify",
        command: "echo repo-verify",
        icon: "test",
        source: "cgear",
        runOnWorktreeCreate: true,
        async: false,
        runOnSettle: true,
        stopOnSettle: true,
        previewUrl: "http://localhost:5173",
        autoOpenPreview: true,
      },
    ],
    warnings: [],
  };
  const saves: SaveRecord[] = [];
  const listCalls = { "t-a": 0, "t-b": 0 };
  const terminals: string[] = [];
  const launches: Record<string, unknown>[] = [];
  const states: Record<string, ScriptState> = { "t-a": stateA, "t-b": stateB };
  const revisions: Record<string, number> = { "t-a": 0, "t-b": 0 };

  function merged(state: ScriptState): ProjectScript[] {
    const settingNames = new Set(state.settings.map((script) => script.name.trim().toLowerCase()));
    return [
      ...state.settings,
      ...state.repos.filter((script) => !settingNames.has(script.name.trim().toLowerCase())),
    ];
  }

  function snapshot(state: ScriptState) {
    return {
      revision: state.revision,
      setup: state.setup,
      warnings: state.warnings,
      scripts: merged(state),
    };
  }

  async function handleSave(threadId: string, req: { body?: string | null }) {
    const body = parseBody(req.body);
    saves.push({ threadId, body });
    const state = states[threadId]!;
    if (body.expectedRevision !== state.revision) {
      return {
        status: 409,
        body: {
          code: "conflict",
          message: "Project scripts revision changed.",
          retryable: false,
        },
      };
    }
    const scripts = body.scripts;
    if (
      !Array.isArray(scripts) ||
      scripts.some(
        (script) =>
          typeof script !== "object" ||
          script === null ||
          (script as { source?: unknown }).source !== "settings",
      )
    ) {
      return {
        status: 400,
        body: {
          code: "bad_request",
          message: "Only settings scripts may be saved.",
          retryable: false,
        },
      };
    }
    revisions[threadId] = (revisions[threadId] ?? 0) + 1;
    state.settings = scripts.map((script) => ({ ...(script as ProjectScript) }));
    state.revision = `rev-${threadId === "t-a" ? "a" : "b"}-${revisions[threadId]}`;
    return {
      status: 200,
      body: {
        revision: state.revision,
        scripts: state.settings,
      },
    };
  }

  const network = {
    "POST http://127.0.0.1:7340/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-1",
        accessToken: "tok-1",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: {
          environmentId: "env-local",
          name: "Local Host",
          version: "0.1.0",
          protocolVersion: 1,
          listenAddr: "127.0.0.1:7340",
          requiresPairing: true,
          providers: [],
        },
      },
    }),
    "POST http://127.0.0.1:7340/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "GET http://127.0.0.1:7340/api/peer-links": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7340/api/threads/t-a/pull-request": () => ({
      status: 404,
      body: { code: "not_found", message: "none", retryable: false },
    }),
    "GET http://127.0.0.1:7340/api/threads/t-b/pull-request": () => ({
      status: 404,
      body: { code: "not_found", message: "none", retryable: false },
    }),
    "GET http://127.0.0.1:7340/api/threads/t-a/scripts": () => {
      listCalls["t-a"] += 1;
      return { status: 200, body: snapshot(stateA) };
    },
    "GET http://127.0.0.1:7340/api/threads/t-b/scripts": () => {
      listCalls["t-b"] += 1;
      return { status: 200, body: snapshot(stateB) };
    },
    "POST http://127.0.0.1:7340/api/threads/t-a/scripts": (req: { body?: string | null }) =>
      handleSave("t-a", req),
    "POST http://127.0.0.1:7340/api/threads/t-b/scripts": (req: { body?: string | null }) =>
      handleSave("t-b", req),
    "POST http://127.0.0.1:7340/api/threads/t-a/terminals": () => {
      terminals.push("t-a");
      return {
        status: 500,
        body: { code: "unexpected", message: "unexpected PTY", retryable: false },
      };
    },
    "POST http://127.0.0.1:7340/api/threads/t-b/scripts/run": (req: {body?: string | null}) => {
      launches.push(parseBody(req.body));
      terminals.push("t-b");
      return {
        status: 500,
        body: { code: "unexpected", message: "unexpected PTY", retryable: false },
      };
    },
  };

  return { network, stateA, stateB, saves, listCalls, terminals, launches };
}

test("adds a script from an empty thread menu, saves settings, re-reads, and keeps options and icons", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("id:header-project-scripts");
    // No scripts and no warnings: the menu is still available for an active thread.
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-add");
    await app.press("id:project-script-add");
    await app.waitFor("id:project-script-editor-dialog");
    expect(app.shows("id:project-script-editor-dialog")).toBe(true);
    expect(app.texts().some((text) => text.toLowerCase().includes("keybinding"))).toBe(false);

    await app.type("id:project-script-name", "Build App");
    await app.type("id:project-script-command", "bun run build");
    await app.press("id:project-script-icon-trigger");
    await app.waitFor("id:project-script-icon-build");
    await app.press("id:project-script-icon-build");
    await app.press("id:project-script-icon-trigger");
    await app.waitFor("id:project-script-icon-build");
    expect(app.accessibility("id:project-script-icon-build")?.pressed).toBe("true");
    await app.press("id:project-script-icon-build");
    await app.press("id:project-script-run-on-worktree-create");
    await app.press("id:project-script-wait-for-setup");
    await app.press("id:project-script-run-on-settle");
    await app.press("id:project-script-stop-on-settle");
    await app.type("id:project-script-preview-url", "http://localhost:4173");
    await app.press("id:project-script-auto-open-preview");
    await app.waitFor("id:project-script-preview-unavailable");
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });

    expect(mock.saves.length).toBe(1);
    const body = mock.saves[0]!.body;
    expect(body.expectedRevision).toBe("rev-a-0");
    expect(body.scripts).toEqual([
      {
        id: "settings:build-app",
        name: "Build App",
        command: "bun run build",
        icon: "build",
        source: "settings",
        runOnWorktreeCreate: true,
        async: false,
        runOnSettle: true,
        stopOnSettle: true,
        previewUrl: "http://localhost:4173",
        autoOpenPreview: true,
      },
    ]);
    expect(mock.stateA.revision).toBe("rev-a-1");
    // Success always re-reads the merged list after saving.
    expect(mock.listCalls["t-a"]).toBeGreaterThanOrEqual(2);
    expect(mock.terminals).toEqual([]);

    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-settings:build-app");
    expect(app.shows("id:project-script-edit-settings:build-app")).toBe(true);
    expect(app.texts()).toContain("Build App");
    expect(app.texts()).toContain("bun run build");
  } finally {
    app.dispose();
  }
});

test("imports repository declarations, edits and deletes settings", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-switch-b");
    await app.waitUntil(() => app.texts().some((text) => text.includes("env-local:proj-2:t-b")));
    await app.waitFor("id:header-project-scripts");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-import-cgear:verify");
    await app.press("id:project-script-import-cgear:verify");
    await app.waitFor("id:project-script-editor-dialog");
    expect(mock.saves.length).toBe(0);
    expect(app.texts().some(text => text.includes("automatic execution in managed worktrees"))).toBe(true);
    await app.press("id:project-script-save");
    await app.waitUntil(() => mock.saves.length === 1);
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });
    await app.waitUntil(() => app.shows("id:header-project-scripts"));
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-settings:verify");

    expect(mock.saves[0]!.threadId).toBe("t-b");
    expect(mock.saves[0]!.body.expectedRevision).toBe("rev-b-0");
    expect(mock.saves[0]!.body.scripts).toMatchObject([
      {
        id: "settings:verify",
        name: "Verify",
        command: "echo repo-verify",
        icon: "test",
        source: "settings",
        async: false,
        runOnSettle: true,
        stopOnSettle: true,
        previewUrl: "http://localhost:5173",
        autoOpenPreview: true,
      },
    ]);
    // The merged list now exposes the imported settings script instead of the repository declaration.
    expect(app.shows("id:project-script-import-cgear:verify")).toBe(false);
    expect(app.shows("id:project-script-edit-settings:verify")).toBe(true);

    await app.press("id:project-script-edit-settings:verify");
    await app.waitFor("id:project-script-editor-dialog");
    expect(app.value("id:project-script-name")).toBe("Verify");
    expect(app.value("id:project-script-command")).toBe("echo repo-verify");
    expect(app.value("id:project-script-preview-url")).toBe("http://localhost:5173");
    await app.clear("id:project-script-name");
    await app.type("id:project-script-name", "Verify Updated");
    await app.clear("id:project-script-command");
    await app.type("id:project-script-command", "echo updated");
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });

    expect(mock.saves.length).toBe(2);
    expect(mock.saves[1]!.body.expectedRevision).toBe("rev-b-1");
    expect(mock.saves[1]!.body.scripts).toMatchObject([
      {
        id: "settings:verify",
        name: "Verify Updated",
        command: "echo updated",
        icon: "test",
        source: "settings",
        runOnWorktreeCreate: true,
        async: false,
        runOnSettle: true,
        stopOnSettle: true,
        previewUrl: "http://localhost:5173",
        autoOpenPreview: true,
      },
    ]);

    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-edit-settings:verify");
    await app.press("id:project-script-edit-settings:verify");
    await app.waitFor("id:project-script-editor-dialog");
    await app.press("id:project-script-delete");
    await app.waitFor("id:project-script-delete-confirm-panel");
    // Confirmation names the saved script, not the draft name.
    await app.clear("id:project-script-name");
    await app.type("id:project-script-name", "Draft Name");
    expect(app.texts().some((text) => text.includes('Delete project script "Verify Updated"?'))).toBe(
      true,
    );
    await app.press("id:project-script-delete-confirm");
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });
    expect(mock.saves.length).toBe(3);
    expect(mock.saves[2]!.body.expectedRevision).toBe("rev-b-2");
    expect(mock.saves[2]!.body.scripts).toEqual([]);
    // Removing the settings override brings the repository declaration back.
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-import-cgear:verify");
    expect(app.shows("id:project-script-settings:verify")).toBe(false);
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("409 keeps the draft and reload prompt, then reload updates the revision before saving", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("id:header-project-scripts");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-add");
    await app.press("id:project-script-add");
    await app.waitFor("id:project-script-editor-dialog");
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-error");
    expect(app.texts().some((text) => text.includes("Name is required."))).toBe(true);
    expect(mock.saves.length).toBe(0);
    await app.type("id:project-script-name", "Lint");
    await app.type("id:project-script-command", "bun run lint");
    await app.type("id:project-script-preview-url", "http://localhost:3000");

    mock.stateA.revision = "rev-a-external";
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-error");
    await app.waitFor("id:project-script-editor-reload");
    expect(app.texts().some((text) => text.toLowerCase().includes("reload"))).toBe(true);
    expect(app.value("id:project-script-name")).toBe("Lint");
    expect(app.value("id:project-script-command")).toBe("bun run lint");
    expect(app.value("id:project-script-preview-url")).toBe("http://localhost:3000");
    expect(mock.saves[0]!.body.expectedRevision).toBe("rev-a-0");

    await app.press("id:project-script-editor-reload");
    await app.waitFor("id:project-script-editor-notice");
    expect(app.value("id:project-script-name")).toBe("Lint");
    expect(app.value("id:project-script-command")).toBe("bun run lint");

    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });
    expect(mock.saves.length).toBe(2);
    expect(mock.saves[1]!.body.expectedRevision).toBe("rev-a-external");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-settings:lint");
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("409 during import keeps a prefilled draft, prompts reload, and retries as a same-name overwrite", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-switch-b");
    await app.waitUntil(() => app.texts().some((text) => text.includes("env-local:proj-2:t-b")));
    await app.waitFor("id:header-project-scripts");
    mock.stateB.revision = "rev-b-external";
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-import-cgear:verify");
    await app.press("id:project-script-import-cgear:verify");
    await app.waitFor("id:project-script-editor-dialog");
    expect(mock.saves.length).toBe(0);
    expect(app.texts().some(text => text.includes("automatic execution in managed worktrees"))).toBe(true);
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-dialog");
    await app.waitFor("id:project-script-editor-error");
    await app.waitFor("id:project-script-editor-reload");
    expect(app.value("id:project-script-name")).toBe("Verify");
    expect(app.value("id:project-script-command")).toBe("echo repo-verify");
    expect(app.value("id:project-script-preview-url")).toBe("http://localhost:5173");
    expect(mock.saves[0]!.body.expectedRevision).toBe("rev-b-0");

    await app.press("id:project-script-editor-reload");
    await app.waitFor("id:project-script-editor-notice");
    await app.press("id:project-script-save");
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });
    expect(mock.saves.length).toBe(2);
    expect(mock.saves[1]!.body.expectedRevision).toBe("rev-b-external");
    expect(mock.saves[1]!.body.scripts).toMatchObject([
      {
        id: "settings:verify",
        name: "Verify",
        command: "echo repo-verify",
        source: "settings",
      },
    ]);
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-settings:verify");
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("switching threads while a save is starting never writes the draft to the new thread", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-arm-switch-on-save");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-add");
    await app.press("id:project-script-add");
    await app.waitFor("id:project-script-editor-dialog");
    await app.type("id:project-script-name", "Slow A");
    await app.type("id:project-script-command", "echo slow-a");
    await app.press("id:project-script-save");

    await app.waitUntil(() => app.texts().some((text) => text.includes("switched-during-save")));
    await app.waitUntil(() => app.texts().some((text) => text.includes("env-local:proj-2:t-b")));
    await app.waitFor("id:project-script-editor-dialog", { state: "gone" });

    expect(mock.saves.length).toBe(1);
    expect(mock.saves[0]!.threadId).toBe("t-a");
    expect(mock.saves[0]!.body.scripts).toMatchObject([
      {
        id: "settings:slow-a",
        name: "Slow A",
        command: "echo slow-a",
        source: "settings",
      },
    ]);
    expect(mock.stateB.revision).toBe("rev-b-0");
    expect(mock.stateB.settings).toEqual([]);

    await app.waitFor("id:header-project-scripts");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-import-cgear:verify");
    expect(app.shows("id:project-script-settings:slow-a")).toBe(false);
    expect(app.shows("id:project-script-import-cgear:verify")).toBe(true);
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("editor dialog fits a 390px narrow screen", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux",
    width: 390,
    height: 700,
    network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.waitFor("id:header-project-scripts");
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-add");
    await app.press("id:project-script-add");
    await app.waitFor("id:project-script-editor-dialog");
    const dialog = app.layout("id:project-script-editor-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog!.width).toBeGreaterThan(0);
    expect(dialog!.x).toBeGreaterThanOrEqual(-0.5);
    expect(dialog!.x + dialog!.width).toBeLessThanOrEqual(390.5);
    expect(dialog!.y).toBeGreaterThanOrEqual(-0.5);
    expect(dialog!.y + dialog!.height).toBeLessThanOrEqual(700.5);
    for (const id of [
      "project-script-name",
      "project-script-command",
      "project-script-save",
      "project-script-cancel",
    ]) {
      const layout = app.layout(`id:${id}`);
      expect(layout).not.toBeNull();
      expect(layout!.width).toBeGreaterThan(0);
      expect(layout!.x).toBeGreaterThanOrEqual(-0.5);
      expect(layout!.x + layout!.width).toBeLessThanOrEqual(390.5);
    }
    await app.press("id:project-script-icon-trigger");
    await app.waitFor("id:project-script-icon-build");
    const option = app.layout("id:project-script-icon-build");
    expect(option).not.toBeNull();
    expect(option!.x).toBeGreaterThanOrEqual(-0.5);
    expect(option!.x + option!.width).toBeLessThanOrEqual(390.5);
  } finally {
    app.dispose();
  }
});

test("preview hint tracks the paired server without executing the draft", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux", width: 390, height: 700, network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-preview-connected");
    await app.press("id:header-project-scripts");
    await app.press("id:project-script-add");
    const input = "id:project-script-preview-url";
    const notice = "id:project-script-preview-unavailable";
    await app.type(input, "https://other.test:5173");
    await app.press("id:project-script-auto-open-preview");
    await app.waitFor(notice);
    await app.clear(input);
    await app.type(input, "localhost:5173");
    await app.waitFor(notice, { state: "gone" });
    expect(app.texts().includes("Running this script opens the paired server’s URL in Preview.")).toBe(true);
    expect(mock.terminals.length).toBe(0);
    expect(mock.saves.length).toBe(0);
  } finally {
    app.dispose();
  }
});

test("script launch rechecks the settlement flag and forwards it only after review", async () => {
  const mock = makeNetwork();
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux", width: 1200, height: 800, network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-switch-b");
    const run = "id:project-script-cgear:verify";
    const menu = "id:header-project-scripts";
    await app.press(menu);
    await app.waitFor(run);
    mock.stateB.repos[0] = { ...mock.stateB.repos[0]!, stopOnSettle: false };
    await app.press(run);
    await app.waitUntil(() => app.texts().some(text => text.includes("Project scripts changed")));
    expect(mock.launches.length).toBe(0);
    await app.press(menu);
    await app.press(run);
    await app.waitUntil(() => mock.launches.length === 1);
    expect(mock.launches[0]).toEqual({script: mock.stateB.repos[0]});
    mock.stateB.repos[0] = { ...mock.stateB.repos[0]!, stopOnSettle: true };
    await app.press("id:fixture-switch-a");
    await app.waitUntil(() => app.texts().includes("env-local:proj-1:t-a"));
    await app.press("id:fixture-switch-b");
    await app.press(menu);
    await app.waitFor(run);
    await app.press(run);
    await app.waitUntil(() => mock.launches.length === 2);
    expect(mock.launches[1]).toEqual({script: mock.stateB.repos[0]});
  } finally {
    app.dispose();
  }
});

test("import waits for review before transferring roles and respects deselection", async () => {
  const mock = makeNetwork();
  const holder: ProjectScript = {
    ...mock.stateB.repos[0]!, source: "settings", id: "settings:old", name: "Old",
  };
  mock.stateB.settings.push(holder);
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux", width: 390, height: 700, network: mock.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-switch-b");
    await app.waitUntil(() => app.texts().some(text => text.includes("env-local:proj-2:t-b")));
    await app.press("id:header-project-scripts");
    await app.waitFor("id:project-script-import-cgear:verify");
    await app.press("id:project-script-import-cgear:verify");
    await app.waitFor("id:project-script-role-changes");
    expect(mock.saves.length).toBe(0);
    expect(app.texts().some(text => text.includes("setup and settlement") && text.includes("Old"))).toBe(true);
    await app.press("id:project-script-run-on-settle");
    expect(app.texts().some(text => text.includes("setup role") && text.includes("Old"))).toBe(true);
    await app.press("id:project-script-save");
    await app.waitUntil(() => mock.saves.length === 1);
    expect(mock.stateB.settings[0]).toEqual({ ...holder, runOnWorktreeCreate: false });
    expect(mock.stateB.settings[1]?.runOnWorktreeCreate).toBe(true);
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});

test("failed worktree setup opens its terminal and retries the observed attempt only", async () => {
  const mock = makeNetwork();
  mock.stateA.setup = {
    attempt: "old", status: "failed", terminalId: "setup-log", error: "Setup exited with code 17",
  };
  const retries: Record<string, unknown>[] = [];
  const app = await open("./projectScriptEditor.fixture.tsx", {
    platform: "linux", width: 390, height: 700, network: {
      ...mock.network,
      "POST http://127.0.0.1:7340/api/threads/t-a/scripts/retry-setup": (req: { body?: string | null }) => {
        retries.push(parseBody(req.body));
        return { status: 200, body: { attempt: "new", status: "pending", terminalId: null, error: null } };
      },
      "GET http://127.0.0.1:7340/api/threads/t-a/scripts/setup": () => ({
        status: 200, body: { attempt: "new", status: "background_failed", terminalId: "new-log", error: "Late failure" },
      }),
    },
  });
  try {
    await app.waitFor("id:worktree-setup-retry");
    expect(app.texts()).toContain("Setup exited with code 17");
    await app.press("id:worktree-setup-terminal");
    expect(app.texts().some(text => text.includes("terminal:setup-log"))).toBe(true);
    await app.press("id:worktree-setup-retry");
    await app.waitUntil(() => app.texts().includes("Setting up worktree…"));
    expect(retries).toEqual([{ attempt: "old", expectedRevision: "rev-a-0" }]);
    await app.waitUntil(() => app.texts().includes("Worktree ready, setup script failed"));
    expect(app.texts()).toContain("Late failure");
    await app.press("id:fixture-switch-b");
    await app.waitFor("id:worktree-setup", { state: "gone" });
    expect(mock.terminals).toEqual([]);
  } finally {
    app.dispose();
  }
});
