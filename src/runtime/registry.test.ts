import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import type {
  AuthorizedSessionInfo,
  CheckpointRecord,
  CreateInviteResponse,
  EnvironmentDescriptor,
  FileContent,
  FileEntry,
  FileSearchMatch,
  FileWriteResult,
  GitBranchesSnapshot,
  GitCommitResult,
  GitFilePatch,
  GitStatusSnapshot,
  McpServerConfig,
  PeerLinkRecord,
  ProjectShell,
  ProviderInstanceDescriptor,
  ScheduledTaskRecord,
  ServerSettings,
  TerminalSessionInfo,
  ThreadHandoffRecord,
  ThreadShell,
} from "../contracts";
import {
  loadDrafts,
  loadFollowUpBehavior,
  loadLastModelForProject,
  loadLastRuntimeMode,
  loadRecentModels,
  loadSavedEnvironments,
  loadTheme,
  recordRecentModel,
  saveEnvironment,
  saveFollowUpBehavior,
  saveLastModelForProject,
  saveLastRuntimeMode,
  saveTheme,
  type SavedEnvironment,
} from "./storage";

const project: ProjectShell = {
  id: "p1",
  title: "Project",
  workspaceRoot: "/tmp/p1",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, projectId = "p1"): ThreadShell {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeProviderDescriptor(
  instanceId = "pi",
  modelId = "default",
): ProviderInstanceDescriptor {
  return {
    instanceId,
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
    models: [{ id: modelId, label: modelId, isDefault: true }],
  };
}

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-1",
  name: "Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:8080",
  requiresPairing: true,
  providers: [],
};

const savedEnv: SavedEnvironment = {
  environmentId: "env-1",
  displayName: "Host",
  routes: [manualRoute("http://127.0.0.1:8080")],
  host: "127.0.0.1",
  port: 8080,
  useTls: false,
  sessionId: "sess-1",
  token: "tok-1",
  maxRuntimeMode: "full-access",
};

test("registry pairs, dispatches with generated commandId, and forgets", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : JSON.parse(rawBody);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    if (url.endsWith("/api/pairing/exchange")) {
      return new Response(
        JSON.stringify({
          sessionId: "sess-1",
          accessToken: "tok-1",
          environment: envDescriptor,
          scopes: ["orchestration:read", "orchestration:operate"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      return new Response(
        JSON.stringify({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: "p1",
          commandType: command.type,
          acceptedAt: "2026-01-01T00:00:00Z",
          resultSequence: 1,
          status: "accepted",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    expect(saved.environmentId).toBe("env-1");
    expect(registry.environments().length).toBe(1);
    expect(registry.activeEnvironmentId()).toBe("env-1");

    const receipt = await registry.dispatchCommand("env-1", {
      type: "projectCreate",
      projectId: "p2",
      title: "New",
      workspaceRoot: "/tmp/p2",
    });
    expect(receipt.status).toBe("accepted");
    const dispatchRequest = requests.find((request) => request.url.endsWith("/api/rpc/dispatch"));
    expect(dispatchRequest?.auth).toBe("Bearer tok-1");
    const dispatchedBody = dispatchRequest?.body as { commandId?: string } | undefined;
    expect(typeof dispatchedBody?.commandId).toBe("string");
    expect((dispatchedBody?.commandId ?? "").length).toBeGreaterThan(10);
    expect(receipt.commandId).toBe(dispatchedBody?.commandId);

    await registry.setDraft("env-1", "t1", "draft text");
    expect(registry.getDraft("env-1", "t1")).toBe("draft text");
    await registry.forgetEnvironment("env-1");
    expect(registry.environments().length).toBe(0);
    expect(registry.activeEnvironmentId()).toBeNull();
    expect(registry.getDraft("env-1", "t1")).toBe("");
    expect((await loadSavedEnvironments()).length).toBe(0);
    expect((await loadDrafts())[JSON.stringify(["env-1", "t1"])]).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry exposes VCS, files, terminals, peers, and handoff endpoints", async () => {
  await Storage.clear();
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const vcsStatus: GitStatusSnapshot = {
    rootPath: "/tmp/p1",
    branch: "main",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0,
    ahead: 0,
    behind: 0,
    entries: [{ path: "a.ts", staged: false, unstaged: true, status: "modified" }],
  };
  const vcsBranches: GitBranchesSnapshot = {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "main",
    branches: [
      { name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/main", headSha: "abc123" },
      { name: "feature", current: false, isDefault: false, worktreePath: null, upstreamRef: "origin/feature" },
    ],
  };
  const diff: GitFilePatch = {
    path: "a.ts",
    staged: true,
    patch: "@@ -1 +1 @@",
    truncated: false,
    binary: false,
  };
  const commitResult: GitCommitResult = { commitSha: "abc123", summary: "1 file changed" };
  const checkpoints: CheckpointRecord[] = [
    {
      id: "cp1",
      threadId: "t1",
      runId: "run-1",
      gitRef: "refs/mmq/cp1",
      status: "captured",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];
  const fileEntry: FileEntry = { path: "a.ts", name: "a.ts", isDir: false, sizeBytes: 2 };
  const fileContent: FileContent = {
    exists: true,
    path: "a.ts",
    content: "hi",
    sha256: "abc123",
    sizeBytes: 2,
    binary: false,
    truncated: false,
  };
  const writeResult: FileWriteResult = { path: "a.ts", sha256: "def456", missing: false, conflict: false };
  const searchMatch: FileSearchMatch = { path: "a.ts", line: 1, preview: "hi" };
  const terminalInfo: TerminalSessionInfo = {
    id: "term-1",
    threadId: "t1",
    cwd: "/tmp/p1",
    shell: "/bin/sh",
    cols: 80,
    rows: 24,
    running: true,
    createdAt: "2026-01-01T00:00:00Z",
  };
  const peerLink: PeerLinkRecord = {
    id: "link-1",
    peerEnvironmentId: "env-2",
    peerName: "Peer",
    peerBaseUrl: "http://127.0.0.1:9000",
    maxRuntimeMode: "auto",
    accessTokenHint: "tok…",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const preview = {
    source: { rootPath: "/tmp/p1", unpushedCommits: 0, dirtyFiles: ["a.ts"] },
    targetEnvironmentId: "env-2",
    targetProjects: [project],
  };
  const handoff: ThreadHandoffRecord = {
    id: "handoff-1",
    threadId: "t1",
    mode: "with-workspace",
    status: "offered",
    sourceEnvironmentId: "env-1",
    targetEnvironmentId: "env-2",
    targetProjectId: "p1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    requests.push({
      url,
      method,
      auth: headers.Authorization ?? null,
      body: rawBody === "" ? null : JSON.parse(rawBody),
    });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/vcs/status")) return json(vcsStatus);
    if (url.includes("/vcs/diff")) return json(diff);
    if (url.endsWith("/vcs/stage") || url.endsWith("/vcs/unstage")) return json(vcsStatus);
    if (url.endsWith("/vcs/discard")) return json(vcsStatus);
    if (url.endsWith("/vcs/branches")) return json(vcsBranches);
    if (url.endsWith("/vcs/checkout")) return json(vcsStatus);
    if (url.endsWith("/vcs/commit")) return json(commitResult);
    if (url.includes("/checkpoints") && url.endsWith("/rollback")) return json({ ok: true });
    if (url.endsWith("/checkpoints")) return json(checkpoints);
    if (url.includes("/files/read")) return json(fileContent);
    if (url.includes("/files/search")) return json({ matches: [searchMatch], truncated: false });
    if (url.endsWith("/files/write")) return json(writeResult);
    if (url.includes("/files?")) return json([fileEntry]);
    if (url.endsWith("/terminals") && method === "GET") return json([terminalInfo]);
    if (url.endsWith("/terminals") && method === "POST") return json(terminalInfo);
    if (url.includes("/terminals/term-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/peer-links") && method === "GET") return json([peerLink]);
    if (url.endsWith("/api/peer-links/pair")) return json(peerLink);
    if (url.includes("/api/peer-links/link-1") && method === "DELETE") {
      return json({ ok: true, removed: true, endedThere: false, remoteStatus: "unreachable" });
    }
    if (url.endsWith("/handoff/preview")) return json(preview);
    if (url.endsWith("/handoff/start")) return json(handoff);
    if (url.endsWith("/handoff/cancel")) return json(handoff);
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const lastRequest = () => requests[requests.length - 1];

    const status = await registry.fetchVcsStatus("env-1", "t 1");
    expect(status.branch).toBe("main");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t%201/vcs/status");
    expect(lastRequest()?.method).toBe("GET");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");

    const patch = await registry.fetchVcsDiff("env-1", "t1", "src/a b.ts", true);
    expect(patch.path).toBe("a.ts");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?path=src%2Fa%20b.ts&staged=true",
    );

    await registry.stageFile("env-1", "t1", "a.ts");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/stage");
    expect(lastRequest()?.body).toEqual({ path: "a.ts" });

    await registry.unstageFile("env-1", "t1", "a.ts");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/unstage");
    expect(lastRequest()?.body).toEqual({ path: "a.ts" });

    const discarded = await registry.discardVcsFile("env-1", "t 1", "src/a b.ts");
    expect(discarded.rootPath).toBe("/tmp/p1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t%201/vcs/discard");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");
    expect(lastRequest()?.body).toEqual({ path: "src/a b.ts" });

    const branches = await registry.listVcsBranches("env-1", "t1");
    expect(branches.current).toBe("main");
    expect(branches.branches.length).toBe(2);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/branches");
    expect(lastRequest()?.method).toBe("GET");
    expect(lastRequest()?.auth).toBe("Bearer tok-1");

    const checkedOut = await registry.checkoutVcsBranch("env-1", "t1", "feature");
    expect(checkedOut.branch).toBe("main");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/checkout");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ branch: "feature", create: false });

    await registry.checkoutVcsBranch("env-1", "t1", "new-branch", true);
    expect(lastRequest()?.body).toEqual({ branch: "new-branch", create: true });

    const commit = await registry.commitChanges("env-1", "t1", "fix: thing");
    expect(commit.commitSha).toBe("abc123");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/commit");
    expect(lastRequest()?.body).toEqual({ message: "fix: thing" });

    const cpList = await registry.fetchCheckpoints("env-1", "t1");
    expect(cpList.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/checkpoints");

    const rolled = await registry.rollbackCheckpoint("env-1", "t1", "run-1");
    expect(rolled.ok).toBe(true);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/run-1/rollback",
    );
    expect(lastRequest()?.method).toBe("POST");

    const entries = await registry.listFiles("env-1", "t1", "src");
    expect(entries.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/files?dir=src");

    const content = await registry.readFile("env-1", "t1", "src/a.ts");
    expect(content.content).toBe("hi");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/read?path=src%2Fa.ts",
    );

    expect(content.exists).toBe(true);
    await registry.readFile("env-1", "t1", "src/plan.md", undefined, { allowMissing: true });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/read?path=src%2Fplan.md&allowMissing=true",
    );

    const written = await registry.writeFile("env-1", "t1", {
      path: "a.ts",
      content: "hi",
      ifRevisions: ["abc123", "def456"],
    });
    expect(written.sha256).toBe("def456");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/files/write");
    expect(lastRequest()?.body).toEqual({
      path: "a.ts",
      content: "hi",
      ifRevisions: ["abc123", "def456"],
    });

    const searchResult = await registry.searchFiles("env-1", "t1", "needle &");
    expect(searchResult.matches[0]?.line).toBe(1);
    expect(searchResult.truncated).toBe(false);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=needle%20%26",
    );

    const terminal = await registry.createTerminal("env-1", "t1", { cols: 80, rows: 24 });
    expect(terminal.id).toBe("term-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/terminals");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ cols: 80, rows: 24 });

    const terminals = await registry.listTerminals("env-1", "t1");
    expect(terminals.length).toBe(1);
    expect(lastRequest()?.method).toBe("GET");

    const deleted = await registry.deleteTerminal("env-1", "t1", "term-1");
    expect(deleted.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/terminals/term-1?sessionGeneration=term-1");
    expect(lastRequest()?.method).toBe("DELETE");

    const links = await registry.refreshPeerLinks("env-1");
    expect(links.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links");
    expect(registry.getStore("env-1")?.peerLinks().length).toBe(1);

    const paired = await registry.pairPeerLink("env-1", {
      host: "127.0.0.2",
      port: 9000,
      code: "pair-code",
      label: "Peer",
      maxRuntimeMode: "auto",
    });
    expect(paired.id).toBe("link-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links/pair");
    expect(lastRequest()?.body).toEqual({
      host: "127.0.0.2",
      port: 9000,
      code: "pair-code",
      label: "Peer",
      maxRuntimeMode: "auto",
    });
    expect(registry.getStore("env-1")?.getPeerLink("link-1")?.id).toBe("link-1");

    const revoked = await registry.revokePeerLink("env-1", "link-1");
    expect(revoked.ok).toBe(true);
    expect(revoked.endedThere).toBe(false);
    expect(revoked.remoteStatus).toBe("unreachable");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/peer-links/link-1");
    expect(lastRequest()?.method).toBe("DELETE");
    expect(registry.getStore("env-1")?.peerLinks().length).toBe(0);

    const handoffPreview = await registry.previewHandoff("env-1", "t1", {
      linkId: "link-1",
      targetProjectId: "p1",
    });
    expect(handoffPreview.targetEnvironmentId).toBe("env-2");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/preview");
    expect(lastRequest()?.method).toBe("POST");
    expect(lastRequest()?.body).toEqual({ linkId: "link-1", targetProjectId: "p1" });

    const started = await registry.startHandoff("env-1", "t1", {
      linkId: "link-1",
      targetProjectId: "p1",
      mode: "with-workspace",
    });
    expect(started.status).toBe("offered");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/start");
    expect(lastRequest()?.body).toEqual({
      linkId: "link-1",
      targetProjectId: "p1",
      mode: "with-workspace",
    });

    const cancelled = await registry.cancelHandoff("env-1", "t1", "handoff-1");
    expect(cancelled.id).toBe("handoff-1");
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/handoff/cancel");
    expect(lastRequest()?.body).toEqual({ handoffId: "handoff-1" });

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry loads and updates theme, recent models, project model, and runtime mode", async () => {
  await Storage.clear();
  await saveTheme("light");
  await saveFollowUpBehavior("queue");
  await saveEnvironment(savedEnv);
  await saveEnvironment({
    ...savedEnv,
    environmentId: "env-2",
    displayName: "Host 2",
    routes: [manualRoute("http://127.0.0.1:8081")],
    port: 8081,
    sessionId: "sess-2",
    token: "tok-2",
    maxRuntimeMode: "auto",
  });
  await saveLastModelForProject("env-1", "p1", { instanceId: "pi", model: "saved-model" });
  await recordRecentModel("env-1", "pi", "saved-recent");
  await saveLastRuntimeMode("env-2", "full-access");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
      { status: 401, headers: { "content-type": "application/json" } },
    );

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();

    expect(registry.theme()).toBe("light");
    expect(registry.followUpBehavior()).toBe("queue");
    expect(registry.getRecentModels("env-1")[0]?.model).toBe("saved-recent");
    expect(registry.getPreferredModelForProject("env-1", "p1")).toEqual({
      instanceId: "pi",
      model: "saved-model",
    });
    expect(registry.getPreferredModelForProject("env-1", "missing")).toBeNull();

    // Default runtime mode tracks the host ceiling; saved modes clamp to it.
    expect(registry.getPreferredRuntimeMode("env-1")).toBe("full-access");
    expect(registry.getPreferredRuntimeMode("env-2")).toBe("auto");

    const write = Storage.setItem.bind(Storage);
    let failed = false;
    try {
      Storage.setItem = async (key, value) => {
        if (key === "cgear.theme") throw new Error("theme write refused");
        await write(key, value);
      };
      await registry.setTheme("dark");
    } catch {
      failed = true;
    } finally {
      Storage.setItem = write;
    }
    expect(failed).toBe(true);
    expect(registry.theme()).toBe("light");
    expect(await loadTheme()).toBe("light");

    await registry.setTheme("dark");
    expect(registry.theme()).toBe("dark");
    expect(await loadTheme()).toBe("dark");

    await registry.setFollowUpBehavior("steer");
    expect(registry.followUpBehavior()).toBe("steer");
    expect(await loadFollowUpBehavior()).toBe("steer");

    let followUpFailed = false;
    try {
      Storage.setItem = async (key, value) => {
        if (key === "cgear.followUpBehavior") throw new Error("follow-up write refused");
        await write(key, value);
      };
      await registry.setFollowUpBehavior("queue");
    } catch {
      followUpFailed = true;
    } finally {
      Storage.setItem = write;
    }
    expect(followUpFailed).toBe(true);
    expect(registry.followUpBehavior()).toBe("steer");
    expect(await loadFollowUpBehavior()).toBe("steer");

    await registry.recordModelUsage("env-1", "p1", {
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });
    expect(registry.getRecentModels("env-1")[0]?.model).toBe("new-model");
    expect(registry.getPreferredModelForProject("env-1", "p1")).toEqual({
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });
    expect((await loadRecentModels("env-1"))[0]?.model).toBe("new-model");
    expect(await loadLastModelForProject("env-1", "p1")).toEqual({
      instanceId: "codex",
      model: "new-model",
      options: [{ id: "reasoning", value: "high" }],
    });

    await registry.setPreferredRuntimeMode("env-1", "auto");
    expect(registry.getPreferredRuntimeMode("env-1")).toBe("auto");
    expect(await loadLastRuntimeMode("env-1")).toBe("auto");

    await registry.setPreferredRuntimeMode("env-2", "full-access");
    expect(registry.getPreferredRuntimeMode("env-2")).toBe("auto");
    expect(await loadLastRuntimeMode("env-2")).toBe("auto");

    await registry.forgetEnvironment("env-1");
    expect(registry.recentModelsByEnv()["env-1"]).toBeUndefined();
    expect(await loadRecentModels("env-1")).toEqual([]);
    expect(await loadLastModelForProject("env-1", "p1")).toBeNull();
    expect(await loadLastRuntimeMode("env-1")).toBeNull();
    expect(await loadLastRuntimeMode("env-2")).toBe("auto");

    await registry.forgetEnvironment("env-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry dispatches rename, pin, and fork commands", async () => {
  await Storage.clear();
  const dispatchBodies: Array<Record<string, unknown>> = [];
  let rejectNext = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as Record<string, unknown>);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      dispatchBodies.push(command);
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: command.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 1,
        status: rejectNext ? "rejected" : "accepted",
        ...(rejectNext ? { error: "nope" } : {}),
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    const store = registry.getStore("env-1");
    if (store === null) throw new Error("missing store");
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [makeThread("t1")],
    });
    registry.selectProject("p1");
    registry.selectThread("t1");

    const renamed = await registry.renameThread("env-1", "t1", "Renamed");
    expect(renamed.status).toBe("accepted");
    expect(dispatchBodies[0]).toMatchObject({
      type: "threadUpdate",
      threadId: "t1",
      title: "Renamed",
    });

    await registry.togglePinThread("env-1", "t1", true);
    expect(dispatchBodies[1]).toMatchObject({
      type: "threadUpdate",
      threadId: "t1",
      pinned: true,
    });

    const forked = await registry.forkThread("env-1", "t1", {
      upToRunId: "run-1",
      title: "Forked",
      workspaceMode: "worktree",
    });
    expect(typeof forked).toBe("string");
    expect(forked).not.toBe("t1");
    expect(dispatchBodies[2]).toMatchObject({
      type: "threadFork",
      sourceThreadId: "t1",
      newThreadId: forked,
      upToRunId: "run-1",
      title: "Forked",
      workspaceMode: "worktree",
    });
    expect(registry.activeEnvironmentId()).toBe("env-1");
    expect(registry.activeProjectId()).toBe("p1");
    expect(registry.activeThreadId()).toBe(forked);

    rejectNext = true;
    let rejected = false;
    try {
      await registry.forkThread("env-1", "t1");
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(registry.activeThreadId()).toBe(forked);

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("removing a pinned route during an offline session check aborts before sending credentials", async () => {
  await Storage.clear();
  const { ClientRegistry } = await import("./registry");
  const { getRegisteredServerPublicKey } = await import("./rpcClient");
  const registry = new ClientRegistry();
  const { environmentId, routes: [primary] } = savedEnv;
  const serverPublicKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  await saveEnvironment({ ...savedEnv, serverPublicKey });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Offline"); };
  try {
    await registry.init();
    await registry.getConnection(environmentId)!.supervisor.stop();
    await registry.addEnvironmentRoute(environmentId, "https://office.example");

    let started!: () => void;
    const probing = new Promise<void>(resolve => { started = resolve; });
    let respond!: (response: Response) => void;
    const descriptor = new Promise<Response>(resolve => { respond = resolve; });
    const requests: Array<{ url: string; authenticated: boolean }> = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, authenticated: new Headers(init?.headers).has("Authorization") });
      if (url.endsWith("/api/environment")) {
        started();
        return descriptor;
      }
      return new Response("[]");
    };

    const sessions = registry.listAuthorizedSessions(environmentId);
    await probing;
    expect(getRegisteredServerPublicKey(primary.url)).toBe(serverPublicKey);
    await registry.removeEnvironmentRoute(environmentId, primary.url);
    expect(getRegisteredServerPublicKey(primary.url)).toBeUndefined();
    respond(new Response(JSON.stringify({ ...envDescriptor, serverPublicKey })));
    const rejection = await sessions.then(() => null, error => error.message);
    expect(requests).toEqual([{ url: primary.url + "/api/environment", authenticated: false }]);
    expect(rejection).toBe("Connection changed during session check.");
  } finally {
    globalThis.fetch = originalFetch;
    await registry.forgetEnvironment(environmentId);
  }
});

test("registry exposes settings, MCP, scheduler, session, invite, and provider refresh APIs", async () => {
  await Storage.clear();
  let sessionDestination = envDescriptor;
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const settings: ServerSettings = {
    defaultRuntimeMode: "full-access",
    defaultWorkspaceMode: "shared",
    autoTitleEnabled: false,
    keepAwakeWhileAgentsWork: true,
    continueThreadsAfterServerUpdate: true,
    allowPeerClientPairing: true,
    automaticGitFetchInterval: 30_000,
    providers: { pi: { driver: "pi", enabled: true, command: "/usr/bin/pi" } },
    customInstructions: null,
  };
  const mcpServer: McpServerConfig = {
    id: "mcp-1",
    name: "Files",
    transport: { type: "stdio", command: "mcp-files", args: [], env: {} },
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const task: ScheduledTaskRecord = {
    id: "sched-1",
    projectId: "p1",
    threadId: null,
    name: "Nightly",
    cronExpression: "0 3 * * *",
    runAt: null,
    prompt: "Summarize",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-01-02T03:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const session: AuthorizedSessionInfo = {
    sessionId: "sess-1",
    label: "Laptop",
    scopes: ["orchestration:read"],
    maxRuntimeMode: "full-access",
    createdAt: "2026-01-01T00:00:00Z",
    lastSeenAt: null,
    revokedAt: null,
  };
  const invite: CreateInviteResponse = {
    code: "INV-1",
    expiresAt: "2026-01-01T01:00:00Z",
    label: null,
    maxRuntimeMode: "approval-required",
  };
  const provider = makeProviderDescriptor("pi", "pi-refreshed");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as unknown);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) return json(sessionDestination);
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/settings")) return json(settings);
    if (url.endsWith("/api/mcp-servers") && method === "GET") return json([mcpServer]);
    if (url.endsWith("/api/mcp-servers") && method === "POST") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp-1") && method === "PUT") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/mcp-servers/mcp-1/probe") && method === "POST") {
      return json({
        serverId: "mcp-1",
        name: "Files",
        ok: true,
        status: "connected",
        toolCount: 2,
        tools: [{ name: "read" }, { name: "write" }],
        latencyMs: 18,
        error: null,
      });
    }
    if (url.endsWith("/api/scheduled-tasks") && method === "GET") return json([task]);
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched-1/run")) {
      return json({ task, threadId: "t1", runId: "run-1" });
    }
    if (url.endsWith("/api/scheduled-tasks/sched-1") && method === "PUT") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched-1") && method === "DELETE") {
      return json({ ok: true });
    }
    if (url.endsWith("/api/sessions") && method === "GET") return json([session]);
    if (url.endsWith("/api/sessions?includeRevoked=true") && method === "GET") {
      return json([session, { ...session, sessionId: "sess-revoked", revokedAt: "2026-01-02T00:00:00Z" }]);
    }
    if (url.endsWith("/api/sessions/revoked") && method === "DELETE") {
      return json({ deletedCount: 1 });
    }
    if (url.endsWith("/api/sessions/sess-1") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/invites") && method === "POST") return json(invite);
    if (url.endsWith("/api/providers/pi/refresh") && method === "POST") return json(provider);
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    // Settle the background ticket probe before checking individual HTTP calls.
    await registry.getConnection("env-1")!.supervisor.stop();
    const last = () => requests[requests.length - 1];

    expect(await registry.getServerSettings("env-1")).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    await registry.saveServerSettings("env-1", settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "PUT",
      auth: "Bearer tok-1",
      body: settings,
    });

    expect((await registry.listMcpServers("env-1")).length).toBe(1);
    const createMcpBody = {
      name: "Files",
      transport: { type: "stdio" as const, command: "mcp-files", args: [], env: {} },
    };
    await registry.createMcpServer("env-1", createMcpBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "POST",
      auth: "Bearer tok-1",
      body: createMcpBody,
    });
    await registry.updateMcpServer("env-1", "mcp-1", { enabled: false });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp-1",
      method: "PUT",
      auth: "Bearer tok-1",
      body: { enabled: false },
    });
    expect((await registry.deleteMcpServer("env-1", "mcp-1")).ok).toBe(true);
    expect(last().method).toBe("DELETE");

    const probed = await registry.probeMcpServer("env-1", "mcp-1");
    expect(probed.status).toBe("connected");
    expect(probed.toolCount).toBe(2);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp-1/probe",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    expect((await registry.listScheduledTasks("env-1")).length).toBe(1);
    const createTaskBody = { name: "Nightly", prompt: "Summarize", projectId: "p1" };
    await registry.createScheduledTask("env-1", createTaskBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "POST",
      auth: "Bearer tok-1",
      body: createTaskBody,
    });
    await registry.updateScheduledTask("env-1", "sched-1", { enabled: false });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched-1",
      method: "PUT",
      auth: "Bearer tok-1",
      body: { enabled: false },
    });
    expect((await registry.deleteScheduledTask("env-1", "sched-1")).ok).toBe(true);
    const run = await registry.runScheduledTaskNow("env-1", "sched-1");
    expect(run.threadId).toBe("t1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched-1/run",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    for (const destination of [
      { ...envDescriptor, environmentId: "different-host" },
      { ...envDescriptor, protocolVersion: envDescriptor.protocolVersion + 1 },
    ]) {
      sessionDestination = destination;
      const before = requests.length;
      const rejected = await registry.listAuthorizedSessions("env-1").then(() => false, () => true);
      expect(rejected).toBe(true);
      expect(requests.slice(before)).toEqual([{
        url: "http://127.0.0.1:8080/api/environment", method: "GET", auth: null, body: null,
      }]);
    }
    sessionDestination = envDescriptor;
    expect((await registry.listAuthorizedSessions("env-1")).length).toBe(1);
    expect((await registry.listAuthorizedSessions("env-1", { includeRevoked: true })).length).toBe(2);
    expect(await registry.purgeRevokedSessions("env-1")).toEqual({ deletedCount: 1 });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/revoked",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });
    const inviteResult = await registry.createPairingInvite("env-1", {
      label: "Guest",
      maxRuntimeMode: "auto",
    });
    expect(inviteResult.code).toBe("INV-1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: { label: "Guest", maxRuntimeMode: "auto" },
    });

    const refreshed = await registry.refreshProvider("env-1", "pi");
    expect(refreshed.instanceId).toBe("pi");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/providers/pi/refresh",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });
    const store = registry.getStore("env-1");
    expect(store?.providers().map((entry) => entry.instanceId)).toEqual(["pi"]);
    expect(store?.modelsByProvider()["pi"]?.[0]?.id).toBe("pi-refreshed");

    expect((await registry.revokeAuthorizedSession("env-1", "sess-1")).ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/sess-1",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    expect(registry.getConnection("env-1")).toBeNull();
    expect(await loadSavedEnvironments()).toEqual([]);
    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry dispatches thread goal updates and compaction", async () => {
  await Storage.clear();
  const dispatchBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : (JSON.parse(rawBody) as Record<string, unknown>);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      dispatchBodies.push(command);
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: command.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 1,
        status: "accepted",
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });

    const goalReceipt = await registry.updateThreadGoal("env-1", "t1", {
      type: "set",
      objective: "Ship goal tracking",
    });
    expect(goalReceipt.status).toBe("accepted");
    expect(dispatchBodies[0]).toMatchObject({
      type: "threadGoalUpdate",
      threadId: "t1",
      action: { type: "set", objective: "Ship goal tracking" },
    });
    expect(typeof dispatchBodies[0]?.commandId).toBe("string");

    await registry.updateThreadGoal("env-1", "t1", { type: "pause" });
    expect(dispatchBodies[1]).toMatchObject({
      type: "threadGoalUpdate",
      threadId: "t1",
      action: { type: "pause" },
    });

    const compactReceipt = await registry.compactThread("env-1", "t1", "Short summary");
    expect(compactReceipt.status).toBe("accepted");
    expect(dispatchBodies[2]).toMatchObject({
      type: "threadCompact",
      threadId: "t1",
      summary: "Short summary",
    });

    await registry.compactThread("env-1", "t1");
    expect(dispatchBodies[3]).toMatchObject({
      type: "threadCompact",
      threadId: "t1",
    });
    expect(dispatchBodies[3]?.summary).toBeUndefined();

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry dispatches snooze, unread, tags, group, force stop, dismiss input, and side chat fork commands", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const dispatchBodies: Array<Record<string, unknown>> = [];
  const descriptor: EnvironmentDescriptor = {
    environmentId: "env-1",
    name: "Local",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:8080",
    requiresPairing: true,
    providers: [],
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/environment")) {
      return json(descriptor);
    }
    if (url.endsWith("/api/providers")) {
      return json([]);
    }
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: descriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as Record<string, unknown>;
      dispatchBodies.push(command);
      return json({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: command.type,
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: dispatchBodies.length,
        status: "accepted",
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });

    await registry.snoozeThread("env-1", "t1", "2026-12-30T09:00:00Z");
    expect(dispatchBodies[0]).toMatchObject({
      type: "threadSnooze",
      threadId: "t1",
      until: "2026-12-30T09:00:00Z",
    });

    await registry.unsnoozeThread("env-1", "t1");
    expect(dispatchBodies[1]).toMatchObject({
      type: "threadUnsnooze",
      threadId: "t1",
    });

    await registry.visitThread("env-1", "t1");
    expect(dispatchBodies[2]).toMatchObject({
      type: "threadVisit",
      threadId: "t1",
    });

    await registry.markThreadUnread("env-1", "t1");
    expect(dispatchBodies[3]).toMatchObject({
      type: "threadMarkUnread",
      threadId: "t1",
    });

    await registry.setThreadTags("env-1", "t1", ["bug", "urgent"]);
    expect(dispatchBodies[4]).toMatchObject({
      type: "threadTagSet",
      threadId: "t1",
      tags: ["bug", "urgent"],
    });

    await registry.setThreadGroup(
      "env-1",
      "t1",
      { id: "grp-1", name: "Backend", icon: "server", color: "blue" },
      "grp-0",
    );
    expect(dispatchBodies[5]).toMatchObject({
      type: "threadGroupSet",
      threadId: "t1",
      group: { id: "grp-1", name: "Backend", icon: "server", color: "blue" },
      expectedGroupId: "grp-0",
    });

    await registry.setThreadGroup("env-1", "t1", null);
    expect(dispatchBodies[6]).toMatchObject({
      type: "threadGroupSet",
      threadId: "t1",
      group: null,
    });
    expect(dispatchBodies[6]?.expectedGroupId).toBeUndefined();

    await registry.forceStopThread("env-1", "t1", "run-99");
    expect(dispatchBodies[7]).toMatchObject({
      type: "threadForceStop",
      threadId: "t1",
      runId: "run-99",
    });

    await registry.forceStopThread("env-1", "t1");
    expect(dispatchBodies[8]).toMatchObject({
      type: "threadForceStop",
      threadId: "t1",
    });
    expect(dispatchBodies[8]?.runId).toBeUndefined();

    await registry.dismissUserInput("env-1", "t1", "req-42");
    expect(dispatchBodies[9]).toMatchObject({
      type: "threadUserInputDismiss",
      threadId: "t1",
      requestId: "req-42",
    });

    const sideChatId = await registry.forkThread("env-1", "t1", {
      title: "Side check",
      sideChat: true,
    });
    expect(typeof sideChatId).toBe("string");
    expect(dispatchBodies[10]).toMatchObject({
      type: "threadFork",
      sourceThreadId: "t1",
      newThreadId: sideChatId,
      title: "Side check",
      sideChat: true,
    });

    await registry.deleteThread("env-1", sideChatId, { onlyIfUnused: true });
    expect(dispatchBodies[11]).toMatchObject({
      type: "threadDelete",
      threadId: sideChatId,
      onlyIfUnused: true,
    });

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry renameEnvironment syncs with server when connected and falls back locally", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let patchMode: "ok" | "not_found" | "fail" = "ok";
  let currentServerName = "Initial Host";

  const makeDescriptor = (name: string): EnvironmentDescriptor => ({
    environmentId: "env-rename",
    name,
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7319",
    requiresPairing: true,
    providers: [],
  });
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-r",
        accessToken: "tok-r",
        scopes: ["orchestration:read", "orchestration:operate", "access:read", "access:write"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        environment: makeDescriptor(currentServerName),
      });
    }
    if (url.endsWith("/api/environment") && method === "PATCH") {
      if (patchMode === "not_found") {
        return json({ error: "not_found" }, 404);
      }
      if (patchMode === "fail") {
        return json({ error: "boom" }, 500);
      }
      currentServerName = String((body as { displayName?: string }).displayName ?? "").trim();
      return json(makeDescriptor(currentServerName));
    }
    if (url.endsWith("/api/environment")) {
      return json(makeDescriptor(currentServerName));
    }
    if (url.endsWith("/api/providers")) {
      return json([]);
    }
    if (url.endsWith("/api/ws-ticket")) {
      return json({ code: "unauthorized", message: "nope", retryable: false }, 401);
    }
    return json({});
  };

  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7319,
      useTls: false,
      code: "PAIR-1",
      deviceLabel: "Test",
    });
    const store = registry.getStore("env-rename")!;
    await registry.getConnection("env-rename")!.supervisor.stop({ preserveStoreState: true });
    store.connectionState.set("connected");

    // 1. Connected + AccessWrite syncs with server and updates local state.
    const synced = await registry.renameEnvironment("env-rename", "  Studio Box  ");
    expect(synced.syncedToServer).toBe(true);
    expect(synced.warning).toBeUndefined();
    expect(synced.saved.displayName).toBe("Studio Box");
    expect(registry.environments()[0]?.displayName).toBe("Studio Box");
    expect(registry.getConnection("env-rename")?.saved.displayName).toBe("Studio Box");
    expect(store.descriptor()?.name).toBe("Studio Box");
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/api/environment"))).toBe(true);

    // 2. Older server returning 404 falls back to local alias with warning.
    patchMode = "not_found";
    const fallback404 = await registry.renameEnvironment("env-rename", "Alias 404");
    expect(fallback404.syncedToServer).toBe(false);
    expect(fallback404.warning).toContain("does not support renaming");
    expect(fallback404.saved.displayName).toBe("Alias 404");
    expect(registry.environments()[0]?.displayName).toBe("Alias 404");

    // 3. Offline server saves locally without hitting PATCH.
    const patchCountBefore = calls.filter((c) => c.method === "PATCH").length;
    store.connectionState.set("reconnecting");
    const offline = await registry.renameEnvironment("env-rename", "Offline Alias");
    expect(offline.syncedToServer).toBe(false);
    expect(offline.warning).toContain("offline");
    expect(offline.saved.displayName).toBe("Offline Alias");
    expect(calls.filter((c) => c.method === "PATCH").length).toBe(patchCountBefore);

    // 4. Read-only session (no access:write) saves locally without hitting PATCH.
    store.connectionState.set("connected");
    store.sessionScopes.set(["orchestration:read"]);
    const readOnly = await registry.renameEnvironment("env-rename", "RO Alias");
    expect(readOnly.syncedToServer).toBe(false);
    expect(readOnly.warning).toContain("permission");
    expect(readOnly.saved.displayName).toBe("RO Alias");
    expect(calls.filter((c) => c.method === "PATCH").length).toBe(patchCountBefore);

    // 5. Empty name is rejected.
    let emptyErr: unknown = null;
    try {
      await registry.renameEnvironment("env-rename", "   ");
    } catch (err) {
      emptyErr = err;
    }
    expect(emptyErr instanceof Error && emptyErr.message.includes("empty")).toBe(true);

    await registry.forgetEnvironment("env-rename");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("debounced draft writes coalesce rapid keystrokes, avoid re-parsing storage, and only bump draftRevision on presence transitions", async () => {
  await Storage.clear();
  const { ClientRegistry } = await import("./registry");
  const registry = new ClientRegistry({ draftPersistDebounceMs: 40 });
  await registry.init();

  const origGetItem = Storage.getItem.bind(Storage);
  const origSetItem = Storage.setItem.bind(Storage);
  let draftReads = 0;
  let draftWrites = 0;
  Storage.getItem = (key: string) => {
    if (key === "cgear.drafts") draftReads += 1;
    return origGetItem(key);
  };
  Storage.setItem = (key: string, value: string) => {
    if (key === "cgear.drafts") draftWrites += 1;
    return origSetItem(key, value);
  };

  try {
    const rev0 = registry.draftRevision();
    const sync0 = registry.draftSyncRevision();
    let typed = "";
    let lastPromise: Promise<void> = Promise.resolve();
    for (let i = 0; i < 100; i += 1) {
      typed += "a";
      lastPromise = registry.setDraft("env-1", "t1", typed, {
        debounce: true,
        notifySync: false,
      });
    }

    // Presence changed once (empty -> non-empty); sync signal and storage stay quiet during typing.
    expect(registry.getDraft("env-1", "t1")).toBe(typed);
    expect(registry.draftRevision()).toBe(rev0 + 1);
    expect(registry.draftSyncRevision()).toBe(sync0);
    expect(draftReads).toBe(0);
    expect(draftWrites).toBe(0);

    await lastPromise;

    // Coalesced into a single merge read+write (zero reads/writes during keystrokes).
    expect(draftReads).toBe(1);
    expect(draftWrites).toBe(1);
    expect(registry.draftRevision()).toBe(rev0 + 1);
    expect(registry.draftSyncRevision()).toBe(sync0 + 1);
    const persisted = await loadDrafts();
    expect(persisted[JSON.stringify(["env-1", "t1"])]).toBe(typed);

    // Clearing transitions non-empty -> empty and bumps draftRevision once.
    await registry.clearDraft("env-1", "t1");
    expect(registry.draftRevision()).toBe(rev0 + 2);
    expect(registry.getDraft("env-1", "t1")).toBe("");
    // Redundant clear of an already-empty draft does not bump draftRevision or rewrite storage.
    const writesAfterClear = draftWrites;
    await registry.clearDraft("env-1", "t1");
    expect(registry.draftRevision()).toBe(rev0 + 2);
    expect(draftWrites).toBe(writesAfterClear);
  } finally {
    Storage.getItem = origGetItem;
    Storage.setItem = origSetItem;
    registry.dispose();
  }
});

test("pending debounced drafts flush immediately on clear, external write, thread switch, dispose, and pagehide", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const descriptor: EnvironmentDescriptor = {
    environmentId: "env-1",
    name: "Draft Box",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:7319",
    requiresPairing: true,
    providers: [],
  };
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        environment: descriptor,
      });
    }
    if (url.endsWith("/api/environment")) {
      return json(descriptor);
    }
    if (url.endsWith("/api/providers")) {
      return json([]);
    }
    if (url.endsWith("/api/ws-ticket")) {
      return json({ code: "unauthorized", message: "nope", retryable: false }, 401);
    }
    return json({});
  };

  const { ClientRegistry } = await import("./registry");
  const registry = new ClientRegistry({ draftPersistDebounceMs: 5_000 });
  const origSetItem = Storage.setItem.bind(Storage);
  let draftWrites = 0;
  let failNextWrite = false;

  try {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7319,
      useTls: false,
      code: "PAIR-DRAFTS",
      deviceLabel: "Test",
    });
    await registry.getConnection("env-1")!.supervisor.stop({ preserveStoreState: true });
    registry.selectEnvironmentProjectThread("env-1", "p1", "t1");

    Storage.setItem = (key: string, value: string) => {
      if (key === "cgear.drafts") {
        draftWrites += 1;
        if (failNextWrite) {
          failNextWrite = false;
          return Promise.reject(new Error("disk full"));
        }
      }
      return origSetItem(key, value);
    };
    // 1. External write cancels debounce, bumps draftSyncRevision once, and resolves earlier waiter.
    const debounced = registry.setDraft("env-1", "t1", "hello", {
      debounce: true,
      notifySync: false,
    });
    const revAfterFirst = registry.draftRevision();
    const syncBeforeExternal = registry.draftSyncRevision();
    await registry.setDraft("env-1", "t1", "hello\n> quote");
    await debounced;
    expect(registry.draftRevision()).toBe(revAfterFirst);
    expect(registry.draftSyncRevision()).toBe(syncBeforeExternal + 1);
    expect(draftWrites).toBe(1);
    expect((await loadDrafts())[JSON.stringify(["env-1", "t1"])]).toBe("hello\n> quote");

    // 2. Thread switch triggers immediate flush without waiting for the debounce window.
    const switchFlush = registry.setDraft("env-1", "t1", "switching away", {
      debounce: true,
      notifySync: false,
    });
    registry.selectEnvironmentProjectThread("env-1", "p1", "t2");
    await switchFlush;
    expect(registry.activeThreadId()).toBe("t2");
    expect(draftWrites).toBe(2);
    expect((await loadDrafts())[JSON.stringify(["env-1", "t1"])]).toBe("switching away");

    // 3. Clear cancels pending debounce and persists empty state immediately.
    const beforeClear = registry.setDraft("env-1", "t2", "temp", {
      debounce: true,
      notifySync: false,
    });
    await registry.clearDraft("env-1", "t2");
    await beforeClear;
    expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBeUndefined();

    // 4. Failed flush rejects both waiters and keeps dirty keys so a subsequent flush retries cleanly.
    failNextWrite = true;
    const failedPending = registry.setDraft("env-1", "t2", "retry me", {
      debounce: true,
      notifySync: false,
    });
    const pendingRejection = failedPending.then(
      () => null,
      (error: unknown) => error,
    );
    let flushError: unknown = null;
    try {
      await registry.flushDrafts();
    } catch (error) {
      flushError = error;
    }
    expect(flushError instanceof Error && flushError.message === "disk full").toBe(true);
    const pendingError = await pendingRejection;
    expect(pendingError instanceof Error && pendingError.message === "disk full").toBe(true);
    await registry.flushDrafts();
    expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBe("retry me");

    // 5. pagehide listener flushes pending drafts and detaches cleanly.
    const listeners = new Map<string, Set<() => void>>();
    const g = globalThis as {
      addEventListener?: (type: string, fn: () => void) => void;
      removeEventListener?: (type: string, fn: () => void) => void;
    };
    const origAdd = g.addEventListener;
    const origRemove = g.removeEventListener;
    g.addEventListener = (type, fn) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    };
    g.removeEventListener = (type, fn) => {
      listeners.get(type)?.delete(fn);
    };
    try {
      void registry.setDraft("env-1", "t2", "saved on pagehide", {
        debounce: true,
        notifySync: false,
      });
      const pagehideHandlers = [...(listeners.get("pagehide") ?? [])];
      expect(pagehideHandlers.length).toBe(1);
      for (const fn of pagehideHandlers) fn();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBe("saved on pagehide");
      expect(listeners.get("pagehide")?.size ?? 0).toBe(0);
    } finally {
      g.addEventListener = origAdd;
      g.removeEventListener = origRemove;
    }

    // 6. dispose() flushes pending draft without waiting for the debounce window.
    void registry.setDraft("env-1", "t2", "saved on dispose", {
      debounce: true,
      notifySync: false,
    });
    registry.dispose();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBe("saved on dispose");
  } finally {
    Storage.setItem = origSetItem;
    await registry.forgetEnvironment("env-1");
    registry.dispose();
    globalThis.fetch = originalFetch;
  }
});

test("debounced draft flush merges only dirty keys across registries sharing storage", async () => {
  await Storage.clear();
  const { ClientRegistry } = await import("./registry");
  const registry1 = new ClientRegistry({ draftPersistDebounceMs: 5_000 });
  const registry2 = new ClientRegistry({ draftPersistDebounceMs: 5_000 });
  await Promise.all([registry1.init(), registry2.init()]);

  try {
    void registry1.setDraft("env-1", "t-a", "tab one draft", {
      debounce: true,
      notifySync: false,
    });
    await registry1.flushDrafts();

    // registry2 hydrated before registry1 flushed t-a, so its in-memory map lacks t-a.
    expect(registry2.getDraft("env-1", "t-a")).toBe("");
    void registry2.setDraft("env-1", "t-b", "tab two draft", {
      debounce: true,
      notifySync: false,
    });
    await registry2.flushDrafts();

    const drafts = await loadDrafts();
    expect(drafts[JSON.stringify(["env-1", "t-a"])]).toBe("tab one draft");
    expect(drafts[JSON.stringify(["env-1", "t-b"])]).toBe("tab two draft");
  } finally {
    registry1.dispose();
    registry2.dispose();
  }
});

test("clearDraft before registry init removes an existing persisted draft", async () => {
  await Storage.clear();
  const { setDraft: persistDraft } = await import("./storage");
  await persistDraft("env-1", "t-pre", "persisted before init");

  const { ClientRegistry } = await import("./registry");
  const registry = new ClientRegistry();
  await registry.clearDraft("env-1", "t-pre");

  expect((await loadDrafts())[JSON.stringify(["env-1", "t-pre"])]).toBeUndefined();
  registry.dispose();
});
