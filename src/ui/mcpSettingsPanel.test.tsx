import { expect, open, test } from "nsh/test";

import { PROTOCOL_VERSION, type McpServerConfig } from "../contracts";

interface RecordedRequest {
  method: string;
  env: "alpha" | "beta";
  url: string;
  body: Record<string, unknown> | null;
}

function makeEnvironment(id: string, name: string, port: number) {
  return {
    environmentId: id,
    name,
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    host: "127.0.0.1",
    port,
    useTls: false,
    providers: [],
    hostMaxRuntimeMode: "full-access",
  };
}

function initialAlphaServers(): McpServerConfig[] {
  return [
    {
      id: "alpha-stdio",
      name: "Alpha Docs",
      enabled: true,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "synth-docs-mcp"],
        env: {
          LOG_LEVEL: "info",
          API_TOKEN: "synth-alpha-secret-1111",
        },
      },
    },
    {
      id: "alpha-http",
      name: "Alpha Tracker",
      enabled: true,
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      transport: {
        type: "http",
        url: "https://tracker.alpha.test/mcp?api_key=synth-alpha-query-2222&mode=ro",
        headers: {
          Authorization: "Bearer synth-alpha-bearer-3333",
        },
      },
    },
  ];
}

function initialBetaServers(): McpServerConfig[] {
  return [
    {
      id: "beta-stdio",
      name: "Beta Search",
      enabled: false,
      createdAt: "2026-12-03T00:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
      transport: {
        type: "stdio",
        command: "uvx",
        args: ["synth-search-mcp"],
        env: {},
      },
    },
  ];
}

function createMockBackend(readOnlyAlpha = false) {
  const servers: Record<"alpha" | "beta", McpServerConfig[]> = {
    alpha: initialAlphaServers(),
    beta: initialBetaServers(),
  };
  const recorded: RecordedRequest[] = [];
  let nextCreateError: { status: number; code: string; message: string } | null = null;
  let nextUpdateError: { status: number; code: string; message: string } | null = null;
  let createdSeq = 0;

  const parseBody = (raw?: string | null): Record<string, unknown> | null => {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const handleList = (env: "alpha" | "beta") => {
    recorded.push({ method: "GET", env, url: "/api/mcp-servers", body: null });
    return { status: 200, body: servers[env] };
  };

  const handleCreate = (env: "alpha" | "beta", req: { body?: string | null }) => {
    const body = parseBody(req.body);
    recorded.push({ method: "POST", env, url: "/api/mcp-servers", body });
    if (nextCreateError !== null) {
      const err = nextCreateError;
      nextCreateError = null;
      return {
        status: err.status,
        body: { code: err.code, message: err.message, retryable: false },
      };
    }
    createdSeq += 1;
    const created: McpServerConfig = {
      id: `${env}-created-${createdSeq}`,
      name: String(body?.name ?? "Unnamed"),
      transport: body?.transport as McpServerConfig["transport"],
      enabled: body?.enabled === false ? false : true,
      createdAt: "2026-12-23T00:00:00Z",
      updatedAt: "2026-12-23T00:00:00Z",
    };
    servers[env] = [...servers[env], created];
    return { status: 200, body: created };
  };

  const handleUpdate = async (
    env: "alpha" | "beta",
    req: { url: string; body?: string | null },
  ) => {
    const body = parseBody(req.body);
    const id = decodeURIComponent(req.url.split("/api/mcp-servers/")[1] ?? "");
    recorded.push({ method: "PUT", env, url: `/api/mcp-servers/${id}`, body });
    if (nextUpdateError !== null) {
      const err = nextUpdateError;
      nextUpdateError = null;
      return {
        status: err.status,
        body: { code: err.code, message: err.message, retryable: false },
      };
    }
    const idx = servers[env].findIndex((item) => item.id === id);
    if (idx === -1) {
      return {
        status: 404,
        body: { code: "not_found", message: `MCP server ${id} not found.`, retryable: false },
      };
    }
    const current = servers[env][idx]!;
    const updated: McpServerConfig = {
      ...current,
      ...(typeof body?.name === "string" ? { name: body.name } : {}),
      ...(body?.transport !== undefined
        ? { transport: body.transport as McpServerConfig["transport"] }
        : {}),
      ...(typeof body?.enabled === "boolean" ? { enabled: body.enabled } : {}),
      updatedAt: "2026-12-23T01:00:00Z",
    };
    servers[env] = servers[env].map((item) => (item.id === id ? updated : item));
    return { status: 200, body: updated };
  };

  const handleDelete = (env: "alpha" | "beta", req: { url: string }) => {
    const id = decodeURIComponent(req.url.split("/api/mcp-servers/")[1] ?? "");
    recorded.push({ method: "DELETE", env, url: `/api/mcp-servers/${id}`, body: null });
    servers[env] = servers[env].filter((item) => item.id !== id);
    return { status: 200, body: { ok: true } };
  };

  const network = {
    "POST http://127.0.0.1:7495/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "synth-tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: readOnlyAlpha ? ["access:read"] : ["orchestration:read", "orchestration:operate", "access:read", "access:write"],
        environment: makeEnvironment("env-alpha", "Alpha", 7495),
      },
    }),
    "POST http://127.0.0.1:7496/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: "synth-tok-beta",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate", "access:read", "access:write"],
        environment: makeEnvironment("env-beta", "Beta", 7496),
      },
    }),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 503,
      body: { code: "unavailable", message: "no ws", retryable: true },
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
    "GET http://127.0.0.1:7495/api/environment": () => ({
      status: 200,
      body: makeEnvironment("env-alpha", "Alpha", 7495),
    }),
    "GET http://127.0.0.1:7496/api/environment": () => ({
      status: 200,
      body: makeEnvironment("env-beta", "Beta", 7496),
    }),
    "GET http://127.0.0.1:7495/api/mcp-servers": () => handleList("alpha"),
    "GET http://127.0.0.1:7496/api/mcp-servers": () => handleList("beta"),
    "POST http://127.0.0.1:7495/api/mcp-servers": (req: { body?: string | null }) =>
      handleCreate("alpha", req),
    "POST http://127.0.0.1:7496/api/mcp-servers": (req: { body?: string | null }) =>
      handleCreate("beta", req),
    "PUT http://127.0.0.1:7495/api/mcp-servers/*": (req: { url: string; body?: string | null }) =>
      handleUpdate("alpha", req),
    "PUT http://127.0.0.1:7496/api/mcp-servers/*": (req: { url: string; body?: string | null }) =>
      handleUpdate("beta", req),
    "DELETE http://127.0.0.1:7495/api/mcp-servers/*": (req: { url: string }) =>
      handleDelete("alpha", req),
    "DELETE http://127.0.0.1:7496/api/mcp-servers/*": (req: { url: string }) =>
      handleDelete("beta", req),
    "GET http://127.0.0.1:*/api/sessions": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:*/api/tasks": () => ({ status: 200, body: [] }),
  };

  return {
    network,
    servers,
    recorded,
    failNextCreate(status: number, code: string, message: string) {
      nextCreateError = { status, code, message };
    },
    failNextUpdate(status: number, code: string, message: string) {
      nextUpdateError = { status, code, message };
    },
  };
}

test("validates fields inline, masks saved secrets, preserves secrets and drafts on failure, and handles Escape/Cancel focus", async () => {
  const backend = createMockBackend();
  const app = await open("./mcpSettingsPanel.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: backend.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-mcp");
    await app.waitFor("id:settings-mcp-panel");
    await app.waitUntil(() => app.texts().includes("Alpha Docs"));

    // Summary never leaks saved secret values or query secrets.
    const allTexts = app.texts().join("\n");
    expect(allTexts).not.toContain("synth-alpha-secret-1111");
    expect(allTexts).not.toContain("synth-alpha-query-2222");
    expect(allTexts).not.toContain("synth-alpha-bearer-3333");
    expect(allTexts).toContain("api_key=•••");
    expect(allTexts).toContain("2 env vars (1 secret)");

    // Add form inline validation.
    await app.press("id:settings-mcp-add");
    await app.waitFor("id:settings-mcp-new-name-error");
    await app.waitFor("id:settings-mcp-new-command-error");

    // Duplicate name check (case-insensitive).
    await app.type("id:settings-mcp-new-name", "alpha docs");
    await app.type("id:settings-mcp-new-command", "npx");
    await app.press("id:settings-mcp-add");
    await app.waitUntil(() =>
      app.texts().some((line) => line.includes("already exists on this environment")),
    );

    // Variable validation (empty secret).
    await app.clear("id:settings-mcp-new-name");
    await app.type("id:settings-mcp-new-name", "Synth Server");
    await app.press("id:settings-mcp-new-var-add");
    await app.waitFor("id:settings-mcp-new-var-name-0");
    await app.type("id:settings-mcp-new-var-name-0", "SYNTH_KEY");
    await app.press("id:settings-mcp-add");
    await app.waitFor("id:settings-mcp-new-var-error-0");

    // Failed async add echoes secret -> redacted and draft kept intact.
    await app.type("id:settings-mcp-new-var-value-0", "synth-create-secret-99");
    backend.failNextCreate(500, "internal", "Rejected secret: synth-create-secret-99");
    await app.press("id:settings-mcp-add");
    await app.waitFor("id:settings-mcp-add-error");
    expect(app.texts().join("\n")).not.toContain("synth-create-secret-99");
    expect(app.texts().join("\n")).toContain("•••");
    expect(app.value("id:settings-mcp-new-name")).toBe("Synth Server");

    // Open edit form on Alpha Docs: secret input stays empty (masked), plain stays visible.
    await app.press("id:mcp-edit-alpha-stdio");
    await app.waitFor("id:mcp-edit-name-alpha-stdio");
    expect(app.value("id:mcp-edit-alpha-stdio-var-value-0")).toBe("info");
    expect(app.value("id:mcp-edit-alpha-stdio-var-value-1")).toBe("");
    expect(app.texts().join("\n")).not.toContain("synth-alpha-secret-1111");

    // Save failure preserves edited draft & redacts echoed secret.
    await app.clear("id:mcp-edit-name-alpha-stdio");
    await app.type("id:mcp-edit-name-alpha-stdio", "Alpha Docs Draft");
    backend.failNextUpdate(500, "internal", "Save failed for synth-alpha-secret-1111");
    await app.press("id:mcp-edit-save-alpha-stdio");
    await app.waitFor("id:mcp-edit-error-alpha-stdio");
    expect(app.texts().join("\n")).not.toContain("synth-alpha-secret-1111");
    expect(app.value("id:mcp-edit-name-alpha-stdio")).toBe("Alpha Docs Draft");

    // Retry save succeeds and preserves original saved secret value on the wire.
    await app.press("id:mcp-edit-save-alpha-stdio");
    await app.waitFor("id:settings-mcp-success");
    expect(app.texts()).toContain("Alpha Docs Draft");
    const lastPut = [...backend.recorded].reverse().find((r) => r.method === "PUT");
    const envMap = (lastPut?.body?.transport as { env?: Record<string, string> })?.env;
    expect(envMap?.["API_TOKEN"]).toBe("synth-alpha-secret-1111");
    expect(envMap?.["LOG_LEVEL"]).toBe("info");

    // Escape cancels delete confirm first without closing SettingsDialog.
    await app.press("id:settings-mcp-delete-alpha-stdio");
    await app.waitFor("id:mcp-delete-confirm-row-alpha-stdio");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:mcp-delete-confirm-row-alpha-stdio"));
    expect(app.shows("id:settings-dialog")).toBe(true);

    // Escape cancels edit form without closing SettingsDialog.
    await app.press("id:mcp-edit-alpha-stdio");
    await app.waitFor("id:mcp-edit-name-alpha-stdio");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:mcp-edit-name-alpha-stdio"));
    expect(app.shows("id:settings-dialog")).toBe(true);

    // When no MCP edit/confirm is active, Escape closes SettingsDialog normally.
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:settings-dialog"));
    expect(app.texts()).toContain("dialog:closed");
  } finally {
    app.dispose();
  }
});

test("isolates environments from stale async responses, handles 403 permission denial, concurrent removal and search", async () => {
  const backend = createMockBackend();
  const app = await open("./mcpSettingsPanel.fixture.tsx", {
    platform: "linux",
    width: 1180,
    height: 760,
    network: backend.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-slow-update");
    await app.press("id:fixture-open-mcp");
    await app.waitUntil(() => app.texts().includes("Alpha Docs"));

    // Start editing Alpha Docs and type a draft into Add form.
    await app.type("id:settings-mcp-new-name", "Alpha Secret Draft");
    await app.press("id:mcp-edit-alpha-stdio");
    await app.waitFor("id:mcp-edit-name-alpha-stdio");
    await app.press("id:mcp-edit-save-alpha-stdio");
    await app.waitUntil(() =>
      app.texts().some((line) => line.includes("alpha-update-started")),
    );

    // Switch to Beta via the real environment scope selector while Alpha's update is in-flight.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Beta"));
    await app.press("text:Beta");
    await app.waitUntil(() => app.texts().includes("env:env-beta"));
    await app.waitUntil(() => app.texts().includes("Beta Search"));
    expect(app.shows("id:mcp-edit-name-alpha-stdio")).toBe(false);
    expect(app.value("id:settings-mcp-new-name")).toBe("");

    // Wait for stale Alpha update to settle: MUST NOT appear in Beta.
    await app.waitUntil(() =>
      app.texts().some((line) => line.includes("alpha-update-settled")),
    );
    await app.wait(60);
    expect(app.texts().join("\n")).not.toContain("STALE ALPHA LEAK");
    expect(app.texts()).toContain("Beta Search");

    // 403 permission denial on Beta keeps draft and displays permission notice.
    await app.type("id:settings-mcp-new-name", "Beta Denied");
    await app.type("id:settings-mcp-new-command", "npx");
    backend.failNextCreate(403, "insufficient_scope", "Requires access:write");
    await app.press("id:settings-mcp-add");
    await app.waitFor("id:settings-mcp-permission-notice");
    expect(app.value("id:settings-mcp-new-name")).toBe("Beta Denied");

    // Switch back to Alpha and verify concurrent removal disables save.
    await app.press("id:settings-scope-environment");
    await app.waitUntil(() => app.texts().includes("Alpha"));
    await app.press("text:Alpha");
    await app.waitUntil(() => app.texts().includes("env:env-alpha"));
    await app.waitUntil(() => app.texts().includes("Alpha Docs"));
    await app.press("id:mcp-edit-alpha-stdio");
    await app.waitFor("id:mcp-edit-name-alpha-stdio");
    backend.servers.alpha = backend.servers.alpha.filter((item) => item.id !== "alpha-stdio");
    await app.press("id:settings-mcp-refresh");
    await app.waitFor("id:mcp-edit-removed-alpha-stdio");
    expect(app.texts().join("\n")).toContain("This MCP server no longer exists.");

    // Cancel edit, search settings to jump directly to MCP Add section.
    await app.press("id:mcp-edit-cancel-alpha-stdio");
    await app.waitUntil(() => !app.shows("id:mcp-edit-name-alpha-stdio"));
    await app.type("id:settings-search-input", "mcp add");
    await app.waitFor("id:settings-search-result-mcp-add");
    await app.press("id:settings-search-result-mcp-add");
    await app.waitFor("id:settings-mcp-add");
  } finally {
    app.dispose();
  }
});

test("read-only pairing blocks edits before dispatch and switching to a writer restores controls", async () => {
  const backend = createMockBackend(true);
  const app = await open("./mcpSettingsPanel.fixture.tsx", {
    platform: "linux", width: 1180, height: 760, network: backend.network,
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.press("id:fixture-open-mcp");
    await app.waitUntil(() => app.texts().includes("Alpha Docs"));
    await app.waitFor("id:settings-mcp-permission-notice");
    await app.press("id:mcp-edit-alpha-stdio").catch(() => {});
    expect(app.shows("id:mcp-edit-name-alpha-stdio")).toBe(false);
    expect(backend.recorded.filter(r => r.method !== "GET").length).toBe(0);
    await app.press("id:settings-scope-environment");
    await app.press("text:Beta");
    await app.waitUntil(() => app.texts().includes("Beta Search"));
    expect(app.shows("id:settings-mcp-permission-notice")).toBe(false);
    await app.press("id:settings-mcp-add");
    await app.waitFor("id:settings-mcp-new-name-error");
  } finally {
    app.dispose();
  }
});
