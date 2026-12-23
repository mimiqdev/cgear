import { expect, open, test } from "nsh/test";

const envDescriptor = {
  environmentId: "env-local",
  name: "Local Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7320",
  requiresPairing: true,
  providers: [],
};

const peerLink = {
  id: "link-limited",
  peerEnvironmentId: "env-remote",
  peerName: "Remote Box",
  peerBaseUrl: "http://127.0.0.1:9000",
  maxRuntimeMode: "approval-required",
  accessTokenHint: "tok…",
  createdAt: "2026-01-01T00:00:00Z",
};

const remoteProject = {
  id: "proj-remote",
  title: "Remote Demo",
  workspaceRoot: "/tmp/remote",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function adoptedShell(id: string, fenced: boolean, withHandoff = true) {
  return {
    id,
    projectId: "proj-1",
    title: id === "t-fenced" ? "Adopted Fenced" : "Bare Fenced",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "hello",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: fenced ? "2026-01-01T00:01:00Z" : "2026-01-01T00:02:00Z",
    archivedAt: null,
    linkOrigin: {
      sourceEnvironmentId: "env-remote",
      linkId: "link-limited",
      fenced,
    },
    ...(withHandoff
      ? {
          handoff: {
            id: "handoff-1",
            threadId: id,
            mode: "conversation-only",
            status: "adopted",
            sourceEnvironmentId: "env-remote",
            targetEnvironmentId: "env-local",
            targetProjectId: "proj-1",
            createdAt: "2026-01-01T00:00:30Z",
            updatedAt: "2026-01-01T00:01:00Z",
          },
        }
      : {}),
  };
}

function parseStubBody(body: string | null | undefined): unknown {
  if (typeof body !== "string" || body === "") return null;
  return JSON.parse(body) as unknown;
}

function makeNetwork(options: {
  adoptHandler: (body: unknown) => { status: number; body: unknown };
  onStart?: (body: unknown) => void;
}) {
  return {
    "POST http://127.0.0.1:7320/api/pairing/exchange": (req: { body?: string | null }) => {
      const parsed = (parseStubBody(req.body) ?? {}) as { code?: string };
      return {
        status: 200,
        body: {
          sessionId: "sess-1",
          accessToken: "tok-1",
          maxRuntimeMode: parsed.code === "full" ? "full-access" : "approval-required",
          expiresAt: "2027-01-01T00:00:00Z",
          scopes: ["orchestration:read", "orchestration:operate"],
          environment: envDescriptor,
        },
      };
    },
    "POST http://127.0.0.1:7320/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "GET http://127.0.0.1:7320/api/peer-links": () => ({
      status: 200,
      body: [peerLink],
    }),
    "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request": () => ({
      status: 404,
      body: { code: "not_found", message: "none", retryable: false },
    }),
    "GET http://127.0.0.1:7320/api/threads/t-fenced-no-handoff/pull-request": () => ({
      status: 404,
      body: { code: "not_found", message: "none", retryable: false },
    }),
    "GET http://127.0.0.1:7320/api/threads/t-fenced/scripts": () => ({
      status: 200,
      body: { scripts: [], warnings: [] },
    }),
    "GET http://127.0.0.1:7320/api/threads/t-fenced-no-handoff/scripts": () => ({
      status: 200,
      body: { scripts: [], warnings: [] },
    }),
    "POST http://127.0.0.1:7320/api/threads/t-fenced/handoff/adopt": (req: {
      body?: string | null;
    }) => options.adoptHandler(parseStubBody(req.body)),
    "POST http://127.0.0.1:7320/api/threads/t-fenced-no-handoff/handoff/adopt": (req: {
      body?: string | null;
    }) => options.adoptHandler(parseStubBody(req.body)),
    "POST http://127.0.0.1:7320/api/threads/t-fenced/handoff/preview": () => ({
      status: 200,
      body: {
        source: { rootPath: "/tmp/demo", branch: "main", unpushedCommits: 0, dirtyFiles: [] },
        targetEnvironmentId: "env-remote",
        targetProjects: [remoteProject],
      },
    }),
    "POST http://127.0.0.1:7320/api/threads/t-fenced/handoff/start": (req: {
      body?: string | null;
    }) => {
      options.onStart?.(parseStubBody(req.body));
      return {
        status: 200,
        body: {
          id: "handoff-2",
          threadId: "t-fenced",
          mode: "conversation-only",
          status: "offered",
          sourceEnvironmentId: "env-local",
          targetEnvironmentId: "env-remote",
          targetProjectId: "proj-remote",
          createdAt: "2026-01-01T00:02:10Z",
          updatedAt: "2026-01-01T00:02:10Z",
        },
      };
    },
  };
}

test("fenced adopted thread blocks re-handoff, surfaces 403 rejection, then unlocks after adopt", async () => {
  const adoptBodies: unknown[] = [];
  let startBody: unknown = null;
  let adoptCalls = 0;

  const app = await open("./handoffAdopt.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork({
      adoptHandler: (body) => {
        adoptCalls += 1;
        adoptBodies.push(body);
        if (adoptCalls === 1) {
          return {
            status: 403,
            body: { code: "forbidden", message: "session downgraded", retryable: false },
          };
        }
        return { status: 200, body: adoptedShell("t-fenced", false, true) };
      },
      onStart: (body) => {
        startBody = body;
      },
    }),
  });

  try {
    await app.waitFor("id:fixture-load-full");
    await app.press("id:fixture-load-full");
    await app.waitUntil(() => app.texts().includes("ready:fenced"));

    // ChatHeader banner matches upstream fenced wording.
    await app.waitFor("id:header-fenced-banner");
    expect(
      app.texts().some((text) => text.includes("This thread was moved here over a limited link")),
    ).toBe(true);
    expect(app.texts().some((text) => text.includes("Remote Box"))).toBe(true);

    // Open HandoffDialog: re-handoff form is blocked while fenced.
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-fenced-banner");
    expect(app.shows("id:handoff-start")).toBe(false);

    // Explicit confirm step explains the risk and sends { linkId }.
    await app.press("id:handoff-adopt-open");
    await app.waitFor("id:handoff-adopt-confirm-panel");
    expect(
      app.texts().some((text) => text.includes("removes the limited-link restriction")),
    ).toBe(true);

    // First attempt fails with 403 -> shows rejection feedback and stays fenced.
    await app.press("id:handoff-adopt-confirm");
    await app.waitFor("id:handoff-adopt-error");
    expect(
      app.texts().some((text) => text.includes("session downgraded") && text.includes("full-access")),
    ).toBe(true);
    expect(app.texts().includes("ready:fenced")).toBe(true);
    expect(app.shows("id:handoff-start")).toBe(false);

    // Second attempt succeeds -> unfences thread and unlocks re-handoff despite status="adopted".
    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => app.texts().includes("ready:normal"));
    await app.waitFor("id:handoff-adopt-success");
    await app.waitFor("id:handoff-fenced-banner", { state: "gone" });
    await app.waitFor("id:header-fenced-banner", { state: "gone" });
    await app.waitFor("id:handoff-start");
    expect(adoptBodies).toEqual([{ linkId: "link-limited" }, { linkId: "link-limited" }]);

    // Preview + re-handoff works for the same thread.
    await app.type("id:handoff-target-project", "proj-remote");
    await app.press("id:handoff-preview-btn");
    await app.waitFor("id:handoff-preview-summary");
    await app.press("id:handoff-start");
    await app.waitUntil(() => startBody !== null);
    expect(startBody).toEqual({
      linkId: "link-limited",
      targetProjectId: "proj-remote",
      mode: "conversation-only",
    });
  } finally {
    app.dispose();
  }
});

test("ChatHeader adopt flow handles limited session hint, cancel, failure, and bare fenced thread", async () => {
  let failOnce = true;
  const app = await open("./handoffAdopt.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: makeNetwork({
      adoptHandler: () => {
        if (failOnce) {
          failOnce = false;
          return {
            status: 500,
            body: { code: "internal", message: "db busy", retryable: true },
          };
        }
        return { status: 200, body: adoptedShell("t-fenced-no-handoff", false, false) };
      },
    }),
  });

  try {
    await app.waitFor("id:fixture-load-limited");
    await app.press("id:fixture-load-limited");
    await app.waitUntil(() => app.texts().includes("ready:fenced"));
    await app.waitFor("id:header-adopt-permission-hint");

    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-adopt-permission-hint");
    expect(app.shows("id:handoff-start")).toBe(false);
    await app.press("id:handoff-close");

    // Load bare fenced thread (no handoff record) with full-access session.
    await app.press("id:fixture-load-bare");
    await app.waitFor("id:header-fenced-banner");
    await app.press("id:header-adopt-open");
    await app.waitFor("id:header-adopt-confirm-panel");
    await app.press("id:header-adopt-cancel");
    await app.waitFor("id:header-adopt-confirm-panel", { state: "gone" });

    // Confirm -> failure feedback -> retry succeeds and clears banner.
    await app.press("id:header-adopt-open");
    await app.press("id:header-adopt-confirm");
    await app.waitFor("id:header-adopt-error");
    expect(app.texts().some((text) => text.includes("db busy"))).toBe(true);
    expect(app.texts().includes("ready:fenced")).toBe(true);

    await app.press("id:header-adopt-confirm");
    await app.waitUntil(() => app.texts().includes("ready:normal"));
    await app.waitFor("id:header-fenced-banner", { state: "gone" });
  } finally {
    app.dispose();
  }
});
