import { expect, open, test } from "nsh/test";

const envADescriptor = {
  environmentId: "env-a",
  name: "Host A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7331",
  requiresPairing: true,
  providers: [],
};

const envBDescriptor = {
  environmentId: "env-b",
  name: "Host B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7332",
  requiresPairing: true,
  providers: [],
};

const peerLinkA = {
  id: "link-a",
  peerEnvironmentId: "env-peer-a",
  peerName: "Peer Alpha",
  peerBaseUrl: "http://127.0.0.1:7401",
  maxRuntimeMode: "full-access",
  accessTokenHint: "tok-a…",
  createdAt: "2026-01-01T00:00:00Z",
};

const peerLinkB = {
  id: "link-b",
  peerEnvironmentId: "env-peer-b",
  peerName: "Peer Beta",
  peerBaseUrl: "http://127.0.0.1:7402",
  maxRuntimeMode: "full-access",
  accessTokenHint: "tok-b…",
  createdAt: "2026-01-01T00:00:00Z",
};

const peerLinkADuplicate = {
  ...peerLinkA,
  id: "link-a-duplicate",
  peerName: "Peer Alpha Duplicate",
};

const peerLinkARevoked = {
  ...peerLinkA,
  id: "link-a-revoked",
  peerName: "Peer Alpha Revoked",
  revokedAt: "2026-01-02T00:00:00Z",
};

interface Outcome {
  status: number;
  body: unknown;
}

interface NetworkOptions {
  onPreview?: (url: string, body: unknown, index: number) => Outcome;
  onStart?: (url: string, body: unknown, index: number) => Outcome;
  onCancel?: (url: string, body: unknown, index: number) => Outcome;
  onAdopt?: (url: string, body: unknown, index: number) => Outcome;
  onPeerLinks?: (url: string, index: number) => Outcome;
  onThreadDetail?: (url: string, index: number) => Outcome;
}

function parseStubBody(body: string | null | undefined): unknown {
  if (typeof body !== "string" || body === "") return null;
  return JSON.parse(body) as unknown;
}

function projectChoice(id: string, title: string) {
  return {
    id,
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

const targetProjects = [
  projectChoice("proj-one", "One"),
  projectChoice("proj-two", "Two"),
  projectChoice("proj-three", "Three"),
  projectChoice("proj-four", "Four"),
  projectChoice("proj-five", "Five"),
  projectChoice("proj-six", "Six"),
  projectChoice("proj-seven", "Seven"),
  projectChoice("proj-close", "Close"),
  projectChoice("proj-reopen", "Reopen"),
];

function previewSuccess(projectId: string, url: string): Outcome {
  return {
    status: 200,
    body: {
      source: {
        rootPath: `/tmp/${projectId}`,
        branch: "main",
        headCommit: "abc1234",
        unpushedCommits: 0,
        dirtyFiles: [],
        bundleBytesEstimate: 1024,
      },
      targetEnvironmentId: url.includes(":7331/") ? "env-peer-a" : "env-peer-b",
      targetProjects,
    },
  };
}

function handoffRecord(
  id: string,
  status: "offered" | "cancelled",
  sourceEnvironmentId: string,
  targetEnvironmentId: string,
  targetProjectId: string,
  updatedAt: string,
  error?: string,
) {
  return {
    id,
    threadId: "t-shared",
    mode: "conversation-only",
    status,
    sourceEnvironmentId,
    targetEnvironmentId,
    targetProjectId,
    ...(error !== undefined ? { error } : {}),
    createdAt: "2026-01-01T00:00:30Z",
    updatedAt,
  };
}

function adoptedShell(
  id: string,
  title: string,
  projectId: string,
  linkId: string,
) {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "fixture",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:02:00Z",
    archivedAt: null,
    linkOrigin: {
      sourceEnvironmentId: linkId === "link-a" ? "env-peer-a" : "env-peer-b",
      linkId,
      fenced: false,
    },
    handoff: {
      id: linkId === "link-a" ? "ho-fenced-a" : "ho-fenced-b",
      threadId: id,
      mode: "conversation-only",
      status: "adopted",
      sourceEnvironmentId: linkId === "link-a" ? "env-peer-a" : "env-peer-b",
      targetEnvironmentId: linkId === "link-a" ? "env-a" : "env-b",
      targetProjectId: projectId,
      createdAt: "2026-01-01T00:00:30Z",
      updatedAt: "2026-01-01T00:02:00Z",
    },
  };
}

function releasedRecord(
  threadId: string,
  id: string,
  sourceEnvironmentId: string,
  targetEnvironmentId: string,
  targetProjectId: string,
  updatedAt: string,
  mode: "conversation-only" | "with-workspace" = "conversation-only",
  error?: string,
) {
  return {
    id,
    threadId,
    mode,
    status: "released",
    sourceEnvironmentId,
    targetEnvironmentId,
    targetProjectId,
    ...(error !== undefined ? { error } : {}),
    createdAt: "2026-01-01T00:00:30Z",
    updatedAt,
  };
}

function threadShellFor(
  threadId: string,
  projectId: string,
  title: string,
  handoff?: unknown,
) {
  return {
    id: threadId,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "fixture",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:08:00Z",
    archivedAt: null,
    ...(handoff !== undefined ? { handoff } : {}),
  };
}

function threadDetailFor(thread: unknown) {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 3,
  };
}

function errorOutcome(status: number, message: string): Outcome {
  return {
    status,
    body: { code: "fixture_error", message, retryable: status >= 500 },
  };
}

function makeNetwork(options: NetworkOptions) {
  let previewIndex = 0;
  let startIndex = 0;
  let cancelIndex = 0;
  let adoptIndex = 0;
  let linksIndex = 0;
  let threadDetailIndex = 0;

  const exchange = (
    descriptor: typeof envADescriptor,
    sessionId: string,
    token: string,
    req: { body?: string | null },
  ): Outcome => {
    const parsed = (parseStubBody(req.body) ?? {}) as { code?: string };
    return {
      status: 200,
      body: {
        sessionId,
        accessToken: token,
        maxRuntimeMode: parsed.code?.includes("limited") ? "approval-required" : "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptor,
      },
    };
  };

  const handlePreview = (req: { url: string; body?: string | null }): Outcome => {
    const body = parseStubBody(req.body);
    previewIndex += 1;
    if (options.onPreview !== undefined) {
      return options.onPreview(req.url, body, previewIndex);
    }
    const parsed = (body ?? {}) as { targetProjectId?: string };
    return previewSuccess(parsed.targetProjectId ?? "proj-one", req.url);
  };

  const handleStart = (req: { url: string; body?: string | null }): Outcome => {
    const body = parseStubBody(req.body);
    startIndex += 1;
    if (options.onStart !== undefined) {
      return options.onStart(req.url, body, startIndex);
    }
    const parsed = (body ?? {}) as { targetProjectId?: string };
    const source = req.url.includes(":7331/") ? "env-a" : "env-b";
    return {
      status: 200,
      body: handoffRecord(
        `ho-start-${startIndex}`,
        "offered",
        source,
        source === "env-a" ? "env-peer-a" : "env-peer-b",
        parsed.targetProjectId ?? "proj-one",
        "2026-01-01T00:02:00Z",
      ),
    };
  };

  const handleCancel = (req: { url: string; body?: string | null }): Outcome => {
    const body = parseStubBody(req.body);
    cancelIndex += 1;
    if (options.onCancel !== undefined) {
      return options.onCancel(req.url, body, cancelIndex);
    }
    const parsed = (body ?? {}) as { handoffId?: string };
    return {
      status: 200,
      body: handoffRecord(
        parsed.handoffId ?? `ho-cancel-${cancelIndex}`,
        "cancelled",
        req.url.includes(":7331/") ? "env-a" : "env-b",
        "env-peer",
        "proj-one",
        "2026-01-01T00:02:00Z",
      ),
    };
  };

  const handleAdopt = (req: { url: string; body?: string | null }): Outcome => {
    const body = parseStubBody(req.body);
    adoptIndex += 1;
    if (options.onAdopt !== undefined) {
      return options.onAdopt(req.url, body, adoptIndex);
    }
    const parsed = (body ?? {}) as { linkId?: string };
    const linkId = parsed.linkId ?? "link-a";
    return {
      status: 200,
      body: adoptedShell(
        "t-fenced",
        "Fenced Thread",
        linkId === "link-a" ? "proj-a" : "proj-b",
        linkId,
      ),
    };
  };

  const handleLinks = (req: { url: string }): Outcome => {
    linksIndex += 1;
    if (options.onPeerLinks !== undefined) {
      return options.onPeerLinks(req.url, linksIndex);
    }
    return {
      status: 200,
      body: req.url.includes(":7331/") ? [peerLinkA] : [peerLinkB],
    };
  };

  const handleThreadDetail = (req: { url: string }): Outcome => {
    threadDetailIndex += 1;
    if (options.onThreadDetail !== undefined) {
      return options.onThreadDetail(req.url, threadDetailIndex);
    }
    return errorOutcome(404, "thread detail not found");
  };

  return {
    "POST http://127.0.0.1:7331/api/pairing/exchange": (req: { body?: string | null }) =>
      exchange(envADescriptor, "sess-a", "tok-a", req),
    "POST http://127.0.0.1:7332/api/pairing/exchange": (req: { body?: string | null }) =>
      exchange(envBDescriptor, "sess-b", "tok-b", req),
    "POST http://127.0.0.1:7331/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7332/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "GET http://127.0.0.1:7331/api/peer-links": handleLinks,
    "GET http://127.0.0.1:7332/api/peer-links": handleLinks,
    "GET http://127.0.0.1:7331/api/threads/*": handleThreadDetail,
    "GET http://127.0.0.1:7332/api/threads/*": handleThreadDetail,
    "POST http://127.0.0.1:7331/api/threads/*/handoff/preview": handlePreview,
    "POST http://127.0.0.1:7332/api/threads/*/handoff/preview": handlePreview,
    "POST http://127.0.0.1:7331/api/threads/*/handoff/start": handleStart,
    "POST http://127.0.0.1:7332/api/threads/*/handoff/start": handleStart,
    "POST http://127.0.0.1:7331/api/threads/*/handoff/cancel": handleCancel,
    "POST http://127.0.0.1:7332/api/threads/*/handoff/cancel": handleCancel,
    "POST http://127.0.0.1:7331/api/threads/*/handoff/adopt": handleAdopt,
    "POST http://127.0.0.1:7332/api/threads/*/handoff/adopt": handleAdopt,
  };
}

function fixtureState(texts: string[]): Record<string, string> {
  const state = texts.find((text) => text.includes("ready=") && text.includes("active=")) ?? "";
  const fields: Record<string, string> = {};
  for (const part of state.split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0) {
      fields[part.slice(0, separator)] = part.slice(separator + 1);
    }
  }
  return fields;
}

function stateCount(texts: string[], group: string, key: string): number {
  const fields = fixtureState(texts);
  const segment = fields[group] ?? "";
  for (const pair of segment.split(",")) {
    if (pair.startsWith(key) && /^\d+$/.test(pair.slice(1))) {
      return Number(pair.slice(1));
    }
  }
  return -1;
}

function activeState(texts: string[]): string {
  return fixtureState(texts).active ?? "";
}

function hasText(texts: string[], value: string): boolean {
  return texts.some((text) => text.includes(value));
}

async function setupFull(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("id:fixture-setup");
  await app.press("id:fixture-setup");
  await app.waitUntil(() => fixtureState(app.texts()).ready === "1");
}

test("preview ignores late responses and errors after target project changes, then recovers after failure", async () => {
  const previewRequests: Array<{ url: string; body: { linkId?: string; targetProjectId?: string } }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onPreview: (url, body) => {
        const parsed = (body ?? {}) as { linkId?: string; targetProjectId?: string };
        previewRequests.push({ url, body: parsed });
        const index = previewRequests.length;
        if (index === 3) return errorOutcome(503, "stale preview failure");
        if (index === 5) return errorOutcome(503, "preview unavailable");
        return previewSuccess(parsed.targetProjectId ?? "proj-one", url);
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+p");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "p") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-dialog");
    await app.waitFor("id:handoff-link-link-a");

    await app.type("id:handoff-target-project", "proj-one");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);
    await expect(app.press("id:handoff-preview-btn")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Previewing…")).toBe(true);

    await app.clear("id:handoff-target-project");
    await app.type("id:handoff-target-project", "proj-two");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 2);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 1);
    expect(previewRequests.length).toBe(1);
    expect(app.shows("id:handoff-preview-summary")).toBe(false);
    expect(hasText(app.texts(), "/tmp/proj-one")).toBe(false);
    expect(hasText(app.texts(), "Previewing…")).toBe(true);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 2);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-two")).toBe(true);
    expect(hasText(app.texts(), "/tmp/proj-one")).toBe(false);
    await app.waitFor("id:handoff-target-project-proj-three");

    await app.clear("id:handoff-target-project");
    await app.type("id:handoff-target-project", "proj-three");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);
    await app.clear("id:handoff-target-project");
    await app.type("id:handoff-target-project", "proj-four");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 2);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 3);
    expect(hasText(app.texts(), "stale preview failure")).toBe(false);
    expect(app.shows("id:handoff-preview-summary")).toBe(false);
    expect(hasText(app.texts(), "Previewing…")).toBe(true);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 4);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-four")).toBe(true);
    expect(hasText(app.texts(), "stale preview failure")).toBe(false);

    await app.clear("id:handoff-target-project");
    await app.type("id:handoff-target-project", "proj-five");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);
    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 5);
    await app.waitUntil(() => hasText(app.texts(), "preview unavailable"));
    expect(app.shows("id:handoff-preview-summary")).toBe(false);
    expect(hasText(app.texts(), "Previewing…")).toBe(false);

    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);
    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 6);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-five")).toBe(true);
    expect(hasText(app.texts(), "preview unavailable")).toBe(false);

    expect(previewRequests.map((request) => request.body.targetProjectId)).toEqual([
      "proj-one",
      "proj-two",
      "proj-three",
      "proj-four",
      "proj-five",
      "proj-five",
    ]);
    expect(previewRequests.every((request) => request.body.linkId === "link-a")).toBe(true);
    expect(
      previewRequests.every((request) =>
        request.url.includes("http://127.0.0.1:7331/api/threads/t-shared/handoff/preview"),
      ),
    ).toBe(true);
  } finally {
    app.dispose();
  }
});

test("environment switch with same thread id and title isolates preview and start late results and busy state", async () => {
  const previewRequests: Array<{ url: string; body: { targetProjectId?: string } }> = [];
  const startRequests: Array<{
    url: string;
    body: { linkId?: string; targetProjectId?: string; mode?: string };
  }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onPreview: (url, body) => {
        const parsed = (body ?? {}) as { targetProjectId?: string };
        previewRequests.push({ url, body: parsed });
        return previewSuccess(parsed.targetProjectId ?? "proj-one", url);
      },
      onStart: (url, body, index) => {
        const parsed = (body ?? {}) as { linkId?: string; targetProjectId?: string; mode?: string };
        startRequests.push({ url, body: parsed });
        const fromA = url.includes(":7331/");
        return {
          status: 200,
          body: handoffRecord(
            fromA ? "ho-start-a" : "ho-start-b",
            "offered",
            fromA ? "env-a" : "env-b",
            fromA ? "env-peer-a" : "env-peer-b",
            parsed.targetProjectId ?? `proj-${index}`,
            "2026-01-01T00:03:00Z",
          ),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+p");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "p") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-link-link-a");
    await app.type("id:handoff-target-project", "proj-one");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);

    await app.keyboard.press("mod+alt+5");
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-shared:normal:none");
    await app.waitFor("id:handoff-link-link-b");
    await app.type("id:handoff-target-project", "proj-two");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 2);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 1);
    expect(previewRequests.length).toBe(1);
    expect(activeState(app.texts())).toBe("env-b:t-shared:normal:none");
    expect(app.shows("id:handoff-preview-summary")).toBe(false);
    expect(hasText(app.texts(), "/tmp/proj-one")).toBe(false);
    expect(hasText(app.texts(), "Previewing…")).toBe(true);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 2);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-two")).toBe(true);
    expect(hasText(app.texts(), "/tmp/proj-one")).toBe(false);
    expect(previewRequests[0]?.url).toContain("127.0.0.1:7331/api/threads/t-shared/handoff/preview");
    expect(previewRequests[1]?.url).toContain("127.0.0.1:7332/api/threads/t-shared/handoff/preview");

    await app.keyboard.press("mod+alt+p");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "p") === 0);
    await app.keyboard.press("mod+alt+1");
    await app.waitUntil(() => activeState(app.texts()) === "env-a:t-shared:normal:none");
    await app.waitFor("id:handoff-link-link-a");
    await app.type("id:handoff-target-project", "proj-one");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 3);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-one")).toBe(true);

    await app.keyboard.press("mod+alt+s");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "s") === 1);
    await app.press("id:handoff-start");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    await expect(app.press("id:handoff-start")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(true);

    await app.keyboard.press("mod+alt+5");
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-shared:normal:none");
    await app.waitFor("id:handoff-link-link-b");
    await app.type("id:handoff-target-project", "proj-two");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 4);
    await app.waitFor("id:handoff-preview-summary");
    await app.press("id:handoff-start");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 2);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(true);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 1);
    expect(startRequests.length).toBe(1);
    expect(activeState(app.texts())).toBe("env-b:t-shared:normal:none");
    expect(hasText(app.texts(), "Starting handoff…")).toBe(true);
    expect(app.shows("id:handoff-current")).toBe(false);
    expect(hasText(app.texts(), "ho-start-a")).toBe(false);
    expect(hasText(app.texts(), "→ env-peer-a / proj-one")).toBe(false);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 2);
    await app.waitFor("id:handoff-current");
    expect(hasText(app.texts(), "ho-start-b")).toBe(true);
    expect(hasText(app.texts(), "proj-two")).toBe(true);
    expect(hasText(app.texts(), "ho-start-a")).toBe(false);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(false);

    expect(startRequests.map((request) => request.body.targetProjectId)).toEqual([
      "proj-one",
      "proj-two",
    ]);
    expect(startRequests.map((request) => request.body.linkId)).toEqual(["link-a", "link-b"]);
    expect(startRequests.map((request) => request.body.mode)).toEqual([
      "conversation-only",
      "conversation-only",
    ]);
    expect(startRequests[0]?.url).toContain("127.0.0.1:7331/api/threads/t-shared/handoff/start");
    expect(startRequests[1]?.url).toContain("127.0.0.1:7332/api/threads/t-shared/handoff/start");
  } finally {
    app.dispose();
  }
});

test("cancel ignores late results across same-id offered threads and recovers after failure", async () => {
  const cancelRequests: Array<{ url: string; body: { handoffId?: string } }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onCancel: (url, body) => {
        const parsed = (body ?? {}) as { handoffId?: string };
        cancelRequests.push({ url, body: parsed });
        const index = cancelRequests.length;
        if (index === 2) return errorOutcome(503, "cancel unavailable");
        if (index === 1) {
          return {
            status: 200,
            body: handoffRecord(
              "ho-offered-a",
              "cancelled",
              "env-a",
              "env-peer-a",
              "proj-one",
              "2026-01-01T00:09:00Z",
            ),
          };
        }
        return {
          status: 200,
          body: handoffRecord(
            "ho-offered-b",
            "cancelled",
            "env-b",
            "env-peer-b",
            "proj-two",
            "2026-01-01T00:10:00Z",
          ),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.press("id:fixture-select-a-offered");
    await app.waitUntil(() => activeState(app.texts()) === "env-a:t-offered:normal:ho-offered-a");
    await app.keyboard.press("mod+alt+x");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "c") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-cancel");
    expect(hasText(app.texts(), "Offered")).toBe(true);
    expect(hasText(app.texts(), "ho-offered-a")).toBe(true);

    await app.press("id:handoff-cancel");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "c") === 1);
    await expect(app.press("id:handoff-cancel")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Cancelling…")).toBe(true);

    await app.keyboard.press("mod+alt+6");
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-offered:normal:ho-offered-b");
    await app.waitFor("id:handoff-cancel");
    expect(hasText(app.texts(), "Cancel handoff")).toBe(true);
    expect(hasText(app.texts(), "Cancelling…")).toBe(false);
    expect(hasText(app.texts(), "ho-offered-b")).toBe(true);
    expect(hasText(app.texts(), "ho-offered-a")).toBe(false);

    await app.press("id:handoff-cancel");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "c") === 2);
    await app.keyboard.press("mod+alt+0");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "c") === 1);
    expect(cancelRequests.length).toBe(1);
    expect(activeState(app.texts())).toBe("env-b:t-offered:normal:ho-offered-b");
    expect(hasText(app.texts(), "Cancelling…")).toBe(true);
    expect(hasText(app.texts(), "ho-offered-a")).toBe(false);
    expect(hasText(app.texts(), "Cancelled")).toBe(false);
    expect(app.shows("id:handoff-cancel")).toBe(true);

    await app.keyboard.press("mod+alt+0");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "c") === 2);
    await app.waitFor("id:handoff-cancel");
    await app.waitUntil(() => hasText(app.texts(), "cancel unavailable"));
    expect(hasText(app.texts(), "Cancelling…")).toBe(false);
    expect(hasText(app.texts(), "Offered")).toBe(true);
    expect(hasText(app.texts(), "ho-offered-b")).toBe(true);
    expect(hasText(app.texts(), "ho-offered-a")).toBe(false);

    await app.press("id:handoff-cancel");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "c") === 1);
    await app.keyboard.press("mod+alt+0");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "c") === 3);
    await app.waitUntil(() => hasText(app.texts(), "Cancelled"));
    expect(hasText(app.texts(), "cancel unavailable")).toBe(false);
    expect(app.shows("id:handoff-cancel")).toBe(false);
    await app.waitFor("id:handoff-start");
    expect(cancelRequests.map((request) => request.body.handoffId)).toEqual([
      "ho-offered-a",
      "ho-offered-b",
      "ho-offered-b",
    ]);
    expect(cancelRequests[0]?.url).toContain("127.0.0.1:7331/api/threads/t-offered/handoff/cancel");
    expect(cancelRequests[1]?.url).toContain("127.0.0.1:7332/api/threads/t-offered/handoff/cancel");
  } finally {
    app.dispose();
  }
});

test("adopt keeps busy, errors, and fencing scoped across same-id fenced threads and recovers after failure", async () => {
  const adoptRequests: Array<{ url: string; body: { linkId?: string } }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onAdopt: (url, body) => {
        const parsed = (body ?? {}) as { linkId?: string };
        adoptRequests.push({ url, body: parsed });
        const index = adoptRequests.length;
        if (index === 1) {
          return {
            status: 200,
            body: adoptedShell("t-fenced", "Fenced Thread", "proj-a", "link-a"),
          };
        }
        if (index === 2) return errorOutcome(409, "adopt conflict");
        return {
          status: 200,
          body: adoptedShell("t-fenced", "Fenced Thread", "proj-b", "link-b"),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.press("id:fixture-select-a-fenced");
    await app.waitUntil(() => activeState(app.texts()) === "env-a:t-fenced:fenced:ho-fenced-a");
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-fenced-banner");

    await app.keyboard.press("mod+alt+a");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "a") === 1);
    await app.press("id:handoff-adopt-open");
    await app.waitFor("id:handoff-adopt-confirm-panel");
    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 1);
    await expect(app.press("id:handoff-adopt-confirm")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Updating…")).toBe(true);

    await app.keyboard.press("mod+alt+7");
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-fenced:fenced:ho-fenced-b");
    await app.waitFor("id:handoff-fenced-banner");
    await app.waitFor("id:handoff-adopt-confirm-panel", { state: "gone" });
    expect(hasText(app.texts(), "Updating…")).toBe(false);

    await app.press("id:handoff-adopt-open");
    await app.waitFor("id:handoff-adopt-confirm-panel");
    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 2);

    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 1);
    expect(adoptRequests.length).toBe(1);
    expect(activeState(app.texts())).toBe("env-b:t-fenced:fenced:ho-fenced-b");
    expect(hasText(app.texts(), "Updating…")).toBe(true);
    expect(app.shows("id:handoff-adopt-confirm-panel")).toBe(true);
    expect(app.shows("id:handoff-adopt-success")).toBe(false);
    expect(app.shows("id:handoff-adopt-error")).toBe(false);

    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 2);
    await app.waitFor("id:handoff-adopt-error");
    expect(hasText(app.texts(), "adopt conflict")).toBe(true);
    expect(hasText(app.texts(), "Could not make it a normal thread")).toBe(true);
    expect(activeState(app.texts())).toBe("env-b:t-fenced:fenced:ho-fenced-b");
    expect(hasText(app.texts(), "Updating…")).toBe(false);
    expect(hasText(app.texts(), "Confirm and make normal")).toBe(true);

    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 1);
    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 3);
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-fenced:normal:ho-fenced-b");
    await app.waitFor("id:handoff-adopt-success");
    await app.waitFor("id:handoff-fenced-banner", { state: "gone" });
    expect(app.shows("id:handoff-adopt-confirm-panel")).toBe(false);
    expect(hasText(app.texts(), "adopt conflict")).toBe(false);

    expect(adoptRequests.map((request) => request.body.linkId)).toEqual([
      "link-a",
      "link-b",
      "link-b",
    ]);
    expect(adoptRequests[0]?.url).toContain("127.0.0.1:7331/api/threads/t-fenced/handoff/adopt");
    expect(adoptRequests[1]?.url).toContain("127.0.0.1:7332/api/threads/t-fenced/handoff/adopt");
  } finally {
    app.dispose();
  }
});

test("adopt confirmation requires full access and ignores close/reopen late errors while recovering", async () => {
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onAdopt: (_url, _body, index) => {
        if (index === 1) return errorOutcome(503, "old adopt failure");
        if (index === 2) return errorOutcome(409, "adopt rejected now");
        return {
          status: 200,
          body: adoptedShell("t-fenced", "Fenced Thread", "proj-a", "link-a"),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.press("id:fixture-select-a-fenced");
    await app.waitUntil(() => activeState(app.texts()) === "env-a:t-fenced:fenced:ho-fenced-a");
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-fenced-banner");
    await app.press("id:handoff-adopt-open");
    await app.waitFor("id:handoff-adopt-confirm-panel");

    await app.keyboard.press("mod+alt+m");
    await app.waitFor("id:handoff-adopt-permission-hint");
    await expect(app.press("id:handoff-adopt-confirm")).rejects.toThrow(/disabled/i);
    expect(stateCount(app.texts(), "calls", "a")).toBe(0);

    await app.keyboard.press("mod+alt+f");
    await app.waitFor("id:handoff-adopt-permission-hint", { state: "gone" });
    await app.keyboard.press("mod+alt+a");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "a") === 1);
    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 1);

    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-fenced-banner");
    expect(app.shows("id:handoff-adopt-confirm-panel")).toBe(false);
    expect(hasText(app.texts(), "Updating…")).toBe(false);
    expect(app.shows("id:handoff-adopt-error")).toBe(false);
    expect(app.shows("id:handoff-adopt-success")).toBe(false);

    await app.press("id:handoff-adopt-open");
    await app.waitFor("id:handoff-adopt-confirm-panel");
    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 2);

    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 1);
    expect(activeState(app.texts())).toBe("env-a:t-fenced:fenced:ho-fenced-a");
    expect(hasText(app.texts(), "Updating…")).toBe(true);
    expect(app.shows("id:handoff-adopt-error")).toBe(false);
    expect(hasText(app.texts(), "old adopt failure")).toBe(false);

    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 2);
    await app.waitFor("id:handoff-adopt-error");
    expect(hasText(app.texts(), "adopt rejected now")).toBe(true);
    expect(hasText(app.texts(), "old adopt failure")).toBe(false);
    expect(activeState(app.texts())).toBe("env-a:t-fenced:fenced:ho-fenced-a");
    expect(hasText(app.texts(), "Updating…")).toBe(false);
    expect(app.shows("id:handoff-adopt-confirm-panel")).toBe(true);

    await app.press("id:handoff-adopt-confirm");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "a") === 1);
    await app.keyboard.press("mod+alt+c");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "a") === 3);
    await app.waitUntil(() => activeState(app.texts()) === "env-a:t-fenced:normal:ho-fenced-a");
    await app.waitFor("id:handoff-adopt-success");
    await app.waitFor("id:handoff-fenced-banner", { state: "gone" });
    expect(app.shows("id:handoff-adopt-confirm-panel")).toBe(false);
    expect(hasText(app.texts(), "adopt rejected now")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("start close/reopen ignores late failure, keeps busy for the new attempt, and does not duplicate clicks", async () => {
  const startRequests: Array<{
    url: string;
    body: { linkId?: string; targetProjectId?: string; mode?: string };
  }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onStart: (url, body, index) => {
        const parsed = (body ?? {}) as { linkId?: string; targetProjectId?: string; mode?: string };
        startRequests.push({ url, body: parsed });
        if (index === 1) return errorOutcome(500, "old start failure");
        return {
          status: 200,
          body: handoffRecord(
            "ho-start-new",
            "offered",
            "env-a",
            "env-peer-a",
            parsed.targetProjectId ?? "proj-two",
            "2026-01-01T00:04:00Z",
          ),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-link-link-a");
    await app.type("id:handoff-target-project", "proj-one");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 1);
    await app.waitFor("id:handoff-preview-summary");

    await app.keyboard.press("mod+alt+s");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "s") === 1);
    await app.press("id:handoff-start");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    await expect(app.press("id:handoff-start")).rejects.toThrow(/disabled/i);

    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-link-link-a");
    expect(app.shows("id:handoff-current")).toBe(false);
    await app.waitFor("id:handoff-blocker");
    expect(hasText(app.texts(), "Enter the target project ID on the peer host.")).toBe(true);

    await app.type("id:handoff-target-project", "proj-two");
    await app.waitUntil(() => hasText(app.texts(), "Preview the handoff to inspect"));
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 2);
    await app.waitFor("id:handoff-preview-summary");
    await app.press("id:handoff-start");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 2);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(true);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 1);
    expect(startRequests.length).toBe(1);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(true);
    expect(hasText(app.texts(), "old start failure")).toBe(false);
    expect(app.shows("id:handoff-current")).toBe(false);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 2);
    await app.waitFor("id:handoff-current");
    expect(hasText(app.texts(), "ho-start-new")).toBe(true);
    expect(hasText(app.texts(), "proj-two")).toBe(true);
    expect(hasText(app.texts(), "old start failure")).toBe(false);
    expect(hasText(app.texts(), "Starting handoff…")).toBe(false);

    expect(startRequests.map((request) => request.body.targetProjectId)).toEqual([
      "proj-one",
      "proj-two",
    ]);
    expect(startRequests.every((request) => request.body.linkId === "link-a")).toBe(true);
    expect(startRequests.every((request) => request.body.mode === "conversation-only")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("link refresh and preview close/reopen late errors preserve busy state across environments", async () => {
  const linksRequests: string[] = [];
  const previewRequests: Array<{ url: string; body: { targetProjectId?: string } }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onPeerLinks: (url, index) => {
        linksRequests.push(url);
        if (index === 1) return errorOutcome(503, "old links failure");
        if (index === 3) return errorOutcome(503, "stale A links");
        return {
          status: 200,
          body: url.includes(":7331/") ? [peerLinkA] : [peerLinkB],
        };
      },
      onPreview: (url, body) => {
        const parsed = (body ?? {}) as { targetProjectId?: string };
        previewRequests.push({ url, body: parsed });
        return previewSuccess(parsed.targetProjectId ?? "proj-one", url);
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+k");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "l") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-dialog");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "l") === 1);
    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-dialog");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "l") === 2);
    expect(hasText(app.texts(), "Refreshing…")).toBe(true);

    await app.keyboard.press("mod+alt+l");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "l") === 1);
    expect(hasText(app.texts(), "old links failure")).toBe(false);
    expect(hasText(app.texts(), "Refreshing…")).toBe(true);

    await app.keyboard.press("mod+alt+l");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "l") === 2);
    await app.waitUntil(() => hasText(app.texts(), "Refresh links"));
    expect(hasText(app.texts(), "old links failure")).toBe(false);
    await app.waitFor("id:handoff-link-link-a");

    await app.press("id:handoff-refresh-links");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "l") === 1);
    await app.keyboard.press("mod+alt+5");
    await app.waitUntil(() => activeState(app.texts()) === "env-b:t-shared:normal:none");
    await app.waitFor("id:handoff-link-link-b");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "l") === 2);
    await app.keyboard.press("mod+alt+l");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "l") === 3);
    expect(activeState(app.texts())).toBe("env-b:t-shared:normal:none");
    expect(hasText(app.texts(), "stale A links")).toBe(false);
    expect(hasText(app.texts(), "Refreshing…")).toBe(true);

    await app.keyboard.press("mod+alt+l");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "l") === 4);
    await app.waitUntil(() => hasText(app.texts(), "Refresh links"));
    await app.waitFor("id:handoff-link-link-b");
    expect(hasText(app.texts(), "stale A links")).toBe(false);
    expect(linksRequests.slice(0, 4).map((url) => (url.includes(":7331/") ? "a" : "b"))).toEqual([
      "a",
      "a",
      "a",
      "b",
    ]);

    await app.keyboard.press("mod+alt+k");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "l") === 0);
    await app.keyboard.press("mod+alt+p");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "p") === 1);
    await app.type("id:handoff-target-project", "proj-close");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 1);
    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-link-link-b");
    await app.type("id:handoff-target-project", "proj-reopen");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "p") === 2);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 1);
    expect(previewRequests.length).toBe(1);
    expect(app.shows("id:handoff-preview-summary")).toBe(false);
    expect(hasText(app.texts(), "/tmp/proj-close")).toBe(false);
    expect(hasText(app.texts(), "Previewing…")).toBe(true);

    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 2);
    await app.waitFor("id:handoff-preview-summary");
    expect(hasText(app.texts(), "/tmp/proj-reopen")).toBe(true);
    expect(hasText(app.texts(), "/tmp/proj-close")).toBe(false);
  } finally {
    app.dispose();
  }
});


test("released unknown result retries the same target after duplicate clicks and clears the old error", async () => {
  const startRequests: Array<{
    url: string;
    body: { linkId?: string; targetProjectId?: string; mode?: string };
  }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onPeerLinks: () => ({
        status: 200,
        body: [peerLinkB, peerLinkA, peerLinkARevoked],
      }),
      onStart: (url, body, index) => {
        const parsed = (body ?? {}) as {
          linkId?: string;
          targetProjectId?: string;
          mode?: string;
        };
        startRequests.push({ url, body: parsed });
        if (index === 1) return errorOutcome(502, "retry still unreachable");
        return {
          status: 200,
          body: releasedRecord(
            "t-released",
            "ho-released-a",
            "env-a",
            "env-peer-a",
            "proj-one",
            "2026-01-01T00:09:00Z",
            "with-workspace",
          ),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+r");
    await app.waitUntil(
      () => activeState(app.texts()) === "env-a:t-released:normal:ho-released-a",
    );
    await app.keyboard.press("mod+alt+s");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "s") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-readonly-banner");
    await app.waitFor("id:handoff-unknown-result");
    await app.waitFor("id:handoff-retry");
    expect(hasText(app.texts(), "peer connection lost after release")).toBe(true);
    expect(hasText(app.texts(), "could not confirm")).toBe(true);
    expect(hasText(app.texts(), "cancelling cannot unlock it")).toBe(true);
    expect(app.shows("id:handoff-cancel")).toBe(false);
    expect(app.shows("id:handoff-start")).toBe(false);

    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    await expect(app.press("id:handoff-retry")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Retrying…")).toBe(true);
    expect(startRequests.length).toBe(0);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 1);
    await app.waitUntil(() => hasText(app.texts(), "retry still unreachable"));
    expect(startRequests.length).toBe(1);
    expect(hasText(app.texts(), "peer connection lost after release")).toBe(true);
    expect(hasText(app.texts(), "Retry handoff")).toBe(true);

    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    expect(startRequests.length).toBe(1);
    await expect(app.press("id:handoff-retry")).rejects.toThrow(/disabled/i);
    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 2);
    await app.waitUntil(() => !app.shows("id:handoff-retry"));
    expect(startRequests.length).toBe(2);

    expect(hasText(app.texts(), "peer connection lost after release")).toBe(false);
    expect(hasText(app.texts(), "retry still unreachable")).toBe(false);
    expect(hasText(app.texts(), "Retrying…")).toBe(false);
    expect(app.shows("id:handoff-readonly-banner")).toBe(true);
    expect(hasText(app.texts(), "This thread has been released to env-peer-a")).toBe(true);
    expect(startRequests.map((request) => request.body)).toEqual([
      { linkId: "link-a", targetProjectId: "proj-one", mode: "with-workspace" },
      { linkId: "link-a", targetProjectId: "proj-one", mode: "with-workspace" },
    ]);
    expect(
      startRequests.every((request) =>
        request.url.includes("127.0.0.1:7331/api/threads/t-released/handoff/start"),
      ),
    ).toBe(true);
  } finally {
    app.dispose();
  }
});

test("released handoff without error stays read-only and cannot be retried", async () => {
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({}),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+t");
    await app.waitUntil(
      () => activeState(app.texts()) === "env-a:t-released-clean:normal:ho-released-clean",
    );
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-readonly-banner");
    expect(hasText(app.texts(), "The workspace and files stay on the origin host.")).toBe(true);
    expect(app.shows("id:handoff-unknown-result")).toBe(false);
    expect(app.shows("id:handoff-retry")).toBe(false);
    expect(app.shows("id:handoff-retry-blocker")).toBe(false);
    expect(app.shows("id:handoff-cancel")).toBe(false);
    expect(app.shows("id:handoff-start")).toBe(false);
    expect(stateCount(app.texts(), "calls", "s")).toBe(0);
  } finally {
    app.dispose();
  }
});

test("retry blocks when target link is missing or ambiguous instead of guessing", async () => {
  let linkMode: "multiple" | "missing" = "multiple";
  const startRequests: string[] = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onPeerLinks: () => ({
        status: 200,
        body: linkMode === "multiple" ? [peerLinkA, peerLinkADuplicate] : [peerLinkB],
      }),
      onStart: (url) => {
        startRequests.push(url);
        return errorOutcome(500, "retry should not be sent");
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+r");
    await app.waitUntil(
      () => activeState(app.texts()) === "env-a:t-released:normal:ho-released-a",
    );
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-unknown-result");
    await app.waitUntil(() => hasText(app.texts(), "Multiple active peer links target env-peer-a"));
    await app.waitFor("id:handoff-retry-blocker");
    await expect(app.press("id:handoff-retry")).rejects.toThrow(/disabled/i);
    expect(startRequests.length).toBe(0);

    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });
    linkMode = "missing";
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-unknown-result");
    await app.waitUntil(() => hasText(app.texts(), "No active peer link targets env-peer-a"));
    await app.waitFor("id:handoff-retry-blocker");
    await expect(app.press("id:handoff-retry")).rejects.toThrow(/disabled/i);
    expect(startRequests.length).toBe(0);
  } finally {
    app.dispose();
  }
});

test("first start 502 refreshes thread detail and enables manual retry without duplicate error", async () => {
  const startRequests: Array<{
    url: string;
    body: { linkId?: string; targetProjectId?: string; mode?: string };
  }> = [];
  const detailRequests: string[] = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onStart: (url, body, index) => {
        const parsed = (body ?? {}) as {
          linkId?: string;
          targetProjectId?: string;
          mode?: string;
        };
        startRequests.push({ url, body: parsed });
        if (index === 1) return errorOutcome(502, "failed to reach peer");
        return {
          status: 200,
          body: releasedRecord(
            "t-shared",
            "ho-released-a",
            "env-a",
            "env-peer-a",
            "proj-one",
            "2026-01-01T00:09:00Z",
          ),
        };
      },
      onThreadDetail: (url, index) => {
        detailRequests.push(url);
        if (index === 1) {
          return {
            status: 200,
            body: threadDetailFor(
              threadShellFor(
                "t-shared",
                "proj-a",
                "Shared Title",
                releasedRecord(
                  "t-shared",
                  "ho-released-a",
                  "env-a",
                  "env-peer-a",
                  "proj-one",
                  "2026-01-01T00:08:00Z",
                  "conversation-only",
                  "failed to reach peer",
                ),
              ),
            ),
          };
        }
        return errorOutcome(500, "unexpected detail request");
      },
    }),
  });

  try {
    await setupFull(app);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-link-link-a");
    await app.type("id:handoff-target-project", "proj-one");
    await app.press("id:handoff-preview-btn");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "p") === 1);
    await app.waitFor("id:handoff-preview-summary");

    await app.press("id:handoff-start");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 1);
    await app.waitFor("id:handoff-unknown-result");
    await app.waitFor("id:handoff-retry");

    expect(detailRequests.length).toBe(1);
    expect(detailRequests[0]).toBe("http://127.0.0.1:7331/api/threads/t-shared");
    expect(hasText(app.texts(), "failed to reach peer")).toBe(true);
    expect(hasText(app.texts(), "could not confirm")).toBe(true);
    expect(app.shows("id:handoff-start")).toBe(false);
    expect(app.shows("id:handoff-cancel")).toBe(false);

    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 2);
    await app.waitUntil(() => !app.shows("id:handoff-retry"));
    expect(hasText(app.texts(), "failed to reach peer")).toBe(false);
    expect(hasText(app.texts(), "Retrying…")).toBe(false);
    expect(startRequests.map((request) => request.body)).toEqual([
      { linkId: "link-a", targetProjectId: "proj-one", mode: "conversation-only" },
      { linkId: "link-a", targetProjectId: "proj-one", mode: "conversation-only" },
    ]);
  } finally {
    app.dispose();
  }
});

test("retry ignores late results across same-id environments and dialog reopen while preserving busy", async () => {
  const startRequests: Array<{
    url: string;
    body: { linkId?: string; targetProjectId?: string; mode?: string };
  }> = [];
  const app = await open("./handoffDialog.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 900,
    network: makeNetwork({
      onStart: (url, body, index) => {
        const parsed = (body ?? {}) as {
          linkId?: string;
          targetProjectId?: string;
          mode?: string;
        };
        startRequests.push({ url, body: parsed });
        if (index === 1) {
          return {
            status: 200,
            body: releasedRecord(
              "t-released",
              "ho-released-a",
              "env-a",
              "env-peer-a",
              "proj-one",
              "2026-01-01T00:09:00Z",
              "with-workspace",
            ),
          };
        }
        if (index === 2) return errorOutcome(502, "B retry failed");
        if (index === 3) return errorOutcome(500, "late old retry failure");
        return {
          status: 200,
          body: releasedRecord(
            "t-released",
            "ho-released-b",
            "env-b",
            "env-peer-b",
            "proj-two",
            "2026-01-01T00:11:00Z",
            "with-workspace",
          ),
        };
      },
    }),
  });

  try {
    await setupFull(app);
    await app.keyboard.press("mod+alt+r");
    await app.waitUntil(
      () => activeState(app.texts()) === "env-a:t-released:normal:ho-released-a",
    );
    await app.keyboard.press("mod+alt+s");
    await app.waitUntil(() => stateCount(app.texts(), "hold", "s") === 1);
    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-retry");

    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    await expect(app.press("id:handoff-retry")).rejects.toThrow(/disabled/i);
    expect(hasText(app.texts(), "Retrying…")).toBe(true);
    expect(startRequests.length).toBe(0);

    await app.keyboard.press("mod+alt+g");
    await app.waitUntil(
      () => activeState(app.texts()) === "env-b:t-released:normal:ho-released-b",
    );
    await app.waitFor("id:handoff-retry");
    expect(hasText(app.texts(), "env-b source connection reset")).toBe(true);
    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 2);
    expect(startRequests.length).toBe(0);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 1);
    expect(startRequests.length).toBe(1);
    expect(activeState(app.texts())).toBe("env-b:t-released:normal:ho-released-b");
    expect(hasText(app.texts(), "env-b source connection reset")).toBe(true);
    expect(hasText(app.texts(), "peer connection lost after release")).toBe(false);
    expect(hasText(app.texts(), "Retrying…")).toBe(true);
    expect(app.shows("id:handoff-retry")).toBe(true);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 2);
    await app.waitUntil(() => hasText(app.texts(), "B retry failed"));
    expect(startRequests.length).toBe(2);
    expect(activeState(app.texts())).toBe("env-b:t-released:normal:ho-released-b");
    expect(hasText(app.texts(), "env-b source connection reset")).toBe(true);
    expect(hasText(app.texts(), "Retrying…")).toBe(false);
    expect(hasText(app.texts(), "Retry handoff")).toBe(true);

    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 1);
    expect(startRequests.length).toBe(2);
    await app.press("id:handoff-close");
    await app.waitFor("id:handoff-dialog", { state: "gone" });

    await app.press("id:fixture-open-handoff");
    await app.waitFor("id:handoff-retry");
    expect(hasText(app.texts(), "Retrying…")).toBe(false);
    expect(hasText(app.texts(), "B retry failed")).toBe(false);
    expect(hasText(app.texts(), "env-b source connection reset")).toBe(true);
    await app.press("id:handoff-retry");
    await app.waitUntil(() => stateCount(app.texts(), "pending", "s") === 2);
    expect(startRequests.length).toBe(2);

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 3);
    expect(startRequests.length).toBe(3);
    expect(hasText(app.texts(), "late old retry failure")).toBe(false);
    expect(hasText(app.texts(), "Retrying…")).toBe(true);
    expect(activeState(app.texts())).toBe("env-b:t-released:normal:ho-released-b");

    await app.keyboard.press("mod+alt+9");
    await app.waitUntil(() => stateCount(app.texts(), "settled", "s") === 4);
    await app.waitUntil(() => !app.shows("id:handoff-retry"));
    expect(startRequests.length).toBe(4);
    expect(hasText(app.texts(), "env-b source connection reset")).toBe(false);
    expect(hasText(app.texts(), "B retry failed")).toBe(false);
    expect(hasText(app.texts(), "late old retry failure")).toBe(false);
    expect(hasText(app.texts(), "Retrying…")).toBe(false);
    expect(app.shows("id:handoff-readonly-banner")).toBe(true);
    expect(startRequests.map((request) => request.body)).toEqual([
      { linkId: "link-a", targetProjectId: "proj-one", mode: "with-workspace" },
      { linkId: "link-b", targetProjectId: "proj-two", mode: "with-workspace" },
      { linkId: "link-b", targetProjectId: "proj-two", mode: "with-workspace" },
      { linkId: "link-b", targetProjectId: "proj-two", mode: "with-workspace" },
    ]);
    expect(startRequests[0]?.url).toContain(
      "127.0.0.1:7331/api/threads/t-released/handoff/start",
    );
    expect(
      startRequests.slice(1).every((request) =>
        request.url.includes("127.0.0.1:7332/api/threads/t-released/handoff/start"),
      ),
    ).toBe(true);
  } finally {
    app.dispose();
  }
});
