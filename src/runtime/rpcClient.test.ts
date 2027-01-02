import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import type {
  AuthorizedSessionInfo,
  CreateInviteResponse,
  EnvironmentDescriptor,
  GitBranchesSnapshot,
  GitStatusSnapshot,
  McpServerConfig,
  ProjectShell,
  ProviderInstanceDescriptor,
  ScheduledTaskRecord,
  ServerSettings,
  ThreadDetail,
  ThreadItemsPage,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import {
  browseFilesystem,
  checkoutVcsBranch,
  createMcpServer,
  createPairingInvite,
  createProjectFromThread,
  createScheduledTask,
  deleteMcpServer,
  probeMcpServer,
  deleteScheduledTask,
  discardVcsFile,
  ensureScratchProject,
  fetchAuthorizedSessions,
  fetchCheckpointTurnDiff,
  fetchMcpServers,
  fetchProjectScripts,
  fetchWithBodyTimeout,
  fetchScheduledTasks,
  fetchServerSettings,
  fetchThreadItemsPage,
  fetchThreadPullRequests,
  watchThreadPullRequest,
  unwatchThreadPullRequest,
  respondThreadPullRequest,
  reviewThreadPullRequest,
  mergeThreadPullRequest,
  fetchVcsBranches,
  purgeRevokedSessions,
  refreshProviderDescriptor,
  revokeAuthorizedSession,
  runScheduledTaskNow,
  searchFileEntries,
  searchRemoteFiles,
  searchThreads,
  updateMcpServer,
  updateScheduledTask,
  updateServerSettings,
} from "./rpcClient";
import { saveEnvironment } from "./storage";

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

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 0,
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

test("VCS RPC helpers target exact routes and bodies", async () => {
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const statusSnapshot: GitStatusSnapshot = {
    rootPath: "/tmp/p1",
    branch: "main",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: true, upstreamRef: "origin/main", aheadOfDefaultCount: 0,
    ahead: 1,
    behind: 0,
    entries: [],
  };
  const branchesSnapshot: GitBranchesSnapshot = {
    isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
    current: "main",
    branches: [
      { name: "main", current: true, isDefault: false, worktreePath: null, upstreamRef: "origin/main", headSha: "abc" },
      { name: "feature", current: false, isDefault: false, worktreePath: null },
    ],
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
    if (url.endsWith("/vcs/discard")) return json(statusSnapshot);
    if (url.endsWith("/vcs/branches")) return json(branchesSnapshot);
    if (url.endsWith("/vcs/checkout")) return json({ ...statusSnapshot, branch: "feature" });
    return new Response("not found", { status: 404 });
  };

  try {
    const discarded = await discardVcsFile(
      "http://127.0.0.1:8080/",
      "tok-1",
      "t 1",
      "src/a b.ts",
    );
    expect(discarded.rootPath).toBe("/tmp/p1");
    expect(requests[0]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t%201/vcs/discard",
      method: "POST",
      auth: "Bearer tok-1",
      body: { path: "src/a b.ts" },
    });

    const branches = await fetchVcsBranches("http://127.0.0.1:8080", "tok-1", "t1");
    expect(branches.branches.length).toBe(2);
    expect(requests[1]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t1/vcs/branches",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const checkedOut = await checkoutVcsBranch(
      "http://127.0.0.1:8080",
      "tok-1",
      "t1",
      "feature",
    );
    expect(checkedOut.branch).toBe("feature");
    expect(requests[2]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t1/vcs/checkout",
      method: "POST",
      auth: "Bearer tok-1",
      body: { branch: "feature", create: false },
    });

    await checkoutVcsBranch("http://127.0.0.1:8080", "tok-1", "t1", "new-branch", true);
    expect(requests[3]?.body).toEqual({ branch: "new-branch", create: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("settings, MCP, scheduler, session, invite, and provider HTTP helpers target exact routes, methods, and payloads", async () => {
  const requests: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];
  const settings: ServerSettings = {
    defaultRuntimeMode: "auto",
    defaultWorkspaceMode: "worktree",
    autoTitleEnabled: true,
    keepAwakeWhileAgentsWork: true,
    continueThreadsAfterServerUpdate: true,
    allowPeerClientPairing: true,
    automaticGitFetchInterval: 30_000,
    providers: { codex: { driver: "codex", enabled: true, command: "/usr/bin/codex" } },
    customInstructions: "Be concise.",
  };
  const stdioTransport = {
    type: "stdio" as const,
    command: "mcp-files",
    args: ["--root", "."],
    env: { TOKEN: "x" },
  };
  const httpTransport = {
    type: "http" as const,
    url: "http://127.0.0.1:9001/mcp",
    headers: { Authorization: "Bearer x" },
  };
  const mcpServer: McpServerConfig = {
    id: "mcp 1",
    name: "Files",
    transport: stdioTransport,
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const updatedMcp: McpServerConfig = {
    ...mcpServer,
    name: "Remote Files",
    transport: httpTransport,
    enabled: false,
    updatedAt: "2026-01-02T00:00:00Z",
  };
  const task: ScheduledTaskRecord = {
    id: "sched 1",
    projectId: "p1",
    threadId: null,
    name: "Nightly",
    cronExpression: "0 3 * * *",
    runAt: null,
    prompt: "Summarize the repository",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-01-02T03:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const session: AuthorizedSessionInfo = {
    sessionId: "sess 1",
    label: "Laptop",
    deviceOs: "linux",
    deviceType: "desktop",
    scopes: ["orchestration:read", "access:write"],
    maxRuntimeMode: "auto",
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: "2026-02-01T00:00:00Z",
    lastSeenAt: null,
    revokedAt: null,
  };
  const invite: CreateInviteResponse = {
    code: "ABCD-1234",
    expiresAt: "2026-01-01T01:00:00Z",
    label: "Guest",
    maxRuntimeMode: "approval-required",
  };
  const provider = makeProviderDescriptor("pi 1", "pi-model");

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
    if (url.endsWith("/api/settings")) return json(settings);
    if (url.endsWith("/api/mcp-servers") && method === "GET") return json([mcpServer]);
    if (url.endsWith("/api/mcp-servers") && method === "POST") return json(mcpServer);
    if (url.endsWith("/api/mcp-servers/mcp%201") && method === "PUT") return json(updatedMcp);
    if (url.endsWith("/api/mcp-servers/mcp%201") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/mcp-servers/mcp%201/probe") && method === "POST") {
      return json({
        serverId: "mcp 1",
        name: "Files",
        ok: true,
        status: "connected",
        toolCount: 1,
        tools: [{ name: "read_file", description: "Read file" }],
        latencyMs: 12,
        error: null,
      });
    }
    if (url.endsWith("/api/scheduled-tasks") && method === "GET") return json([task]);
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched%201/run")) {
      return json({ task, threadId: "t1", runId: "run-1" });
    }
    if (url.endsWith("/api/scheduled-tasks/sched%201") && method === "PUT") return json(task);
    if (url.endsWith("/api/scheduled-tasks/sched%201") && method === "DELETE") {
      return json({ ok: true });
    }
    if (url.endsWith("/api/sessions") && method === "GET") return json([session]);
    if (url.endsWith("/api/sessions?includeRevoked=true") && method === "GET") {
      return json([session, { ...session, sessionId: "sess 2", revokedAt: "2026-01-02T00:00:00Z" }]);
    }
    if (url.endsWith("/api/sessions/revoked") && method === "DELETE") {
      return json({ deletedCount: 2 });
    }
    if (url.endsWith("/api/sessions/sess%201") && method === "DELETE") return json({ ok: true });
    if (url.endsWith("/api/invites") && method === "POST") return json(invite);
    if (url.endsWith("/api/providers/pi%201/refresh") && method === "POST") {
      return json(provider);
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const base = "http://127.0.0.1:8080/";
    const token = "tok-1";
    const last = () => requests[requests.length - 1];

    const fetchedSettings = await fetchServerSettings(base, token);
    expect(fetchedSettings).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const savedSettings = await updateServerSettings(base, token, settings);
    expect(savedSettings).toEqual(settings);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/settings",
      method: "PUT",
      auth: "Bearer tok-1",
      body: settings,
    });

    const mcpServers = await fetchMcpServers(base, token);
    expect(mcpServers.length).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const createMcpBody = { name: "Files", transport: stdioTransport, enabled: true };
    const createdMcp = await createMcpServer(base, token, createMcpBody);
    expect(createdMcp.id).toBe("mcp 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers",
      method: "POST",
      auth: "Bearer tok-1",
      body: createMcpBody,
    });

    const updateMcpBody = {
      name: "Remote Files",
      transport: httpTransport,
      enabled: false,
    };
    const updated = await updateMcpServer(base, token, "mcp 1", updateMcpBody);
    expect(updated.name).toBe("Remote Files");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp%201",
      method: "PUT",
      auth: "Bearer tok-1",
      body: updateMcpBody,
    });

    const deletedMcp = await deleteMcpServer(base, token, "mcp 1");
    expect(deletedMcp.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const probed = await probeMcpServer(base, token, "mcp 1");
    expect(probed.status).toBe("connected");
    expect(probed.toolCount).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/mcp-servers/mcp%201/probe",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    const tasks = await fetchScheduledTasks(base, token);
    expect(tasks.length).toBe(1);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const createTaskBody = {
      name: "Nightly",
      prompt: "Summarize the repository",
      projectId: "p1",
      cronExpression: "0 3 * * *",
    };
    const createdTask = await createScheduledTask(base, token, createTaskBody);
    expect(createdTask.id).toBe("sched 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks",
      method: "POST",
      auth: "Bearer tok-1",
      body: createTaskBody,
    });

    const updateTaskBody = { enabled: false, cronExpression: null };
    const updatedTask = await updateScheduledTask(base, token, "sched 1", updateTaskBody);
    expect(updatedTask.id).toBe("sched 1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201",
      method: "PUT",
      auth: "Bearer tok-1",
      body: updateTaskBody,
    });

    const deletedTask = await deleteScheduledTask(base, token, "sched 1");
    expect(deletedTask.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const run = await runScheduledTaskNow(base, token, "sched 1");
    expect(run.threadId).toBe("t1");
    expect(run.runId).toBe("run-1");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/scheduled-tasks/sched%201/run",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    const sessions = await fetchAuthorizedSessions(base, token);
    expect(sessions.length).toBe(1);
    expect(sessions[0]?.deviceOs).toBe("linux");
    expect(sessions[0]?.deviceType).toBe("desktop");
    expect(sessions[0]?.expiresAt).toBe("2026-02-01T00:00:00Z");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const allSessions = await fetchAuthorizedSessions(base, token, { includeRevoked: true });
    expect(allSessions.length).toBe(2);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions?includeRevoked=true",
      method: "GET",
      auth: "Bearer tok-1",
      body: null,
    });

    const purged = await purgeRevokedSessions(base, token);
    expect(purged).toEqual({ deletedCount: 2 });
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/revoked",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const revoked = await revokeAuthorizedSession(base, token, "sess 1");
    expect(revoked.ok).toBe(true);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/sessions/sess%201",
      method: "DELETE",
      auth: "Bearer tok-1",
      body: null,
    });

    const defaultInvite = await createPairingInvite(base, token);
    expect(defaultInvite.code).toBe("ABCD-1234");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });

    const inviteBody = { label: "Guest", ttlSecs: 3600, maxRuntimeMode: "auto" as const };
    await createPairingInvite(base, token, inviteBody);
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/invites",
      method: "POST",
      auth: "Bearer tok-1",
      body: inviteBody,
    });

    const refreshed = await refreshProviderDescriptor(base, token, "pi 1");
    expect(refreshed.models[0]?.id).toBe("pi-model");
    expect(last()).toEqual({
      url: "http://127.0.0.1:8080/api/providers/pi%201/refresh",
      method: "POST",
      auth: "Bearer tok-1",
      body: {},
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("git, diff, commits, stacked action, and PR CI runtime helpers", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, auth: headers.get("authorization"), body });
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
    if (url.endsWith("/vcs/init") || url.endsWith("/vcs/pull") || url.endsWith("/vcs/push")) {
      return json({
        ok: true,
        summary: "ok",
        stdout: "",
        stderr: "",
        branch: "feat/demo",
      });
    }
    if (url.endsWith("/vcs/stacked-action")) {
      return json({
        ok: true,
        steps: [{ step: "commit", ok: true, summary: "Committed" }],
        commit: "abc123",
        branch: "feat/demo",
      });
    }
    if (url.includes("/vcs/commits")) {
      return json({
        branch: "feat/demo",
        baseRef: "main",
        commits: [
          {
            sha: "abc123",
            shortSha: "abc123",
            subject: "feat: demo",
            author: "Dev",
            committedAt: "2026-12-23T00:00:00Z",
          },
        ],
      });
    }
    if (url.endsWith("/vcs/diff") && method === "POST") {
      return json({ patches: [], truncated: true });
    }
    if (url.includes("/vcs/diff")) {
      return json({
        scope: "branch_base",
        staged: false,
        ignoreWhitespace: true,
        patch: "diff --git a/a.ts b/a.ts\n",
        truncated: false,
        binary: false,
      });
    }
    if (url.includes("/vcs/branches")) {
      return json({
        current: "feat/demo",
        branches: [
          { name: "feat/demo", current: true, isDefault: false, worktreePath: null, isRemote: false },
          {
            name: "origin/feat/demo",
            current: false, isDefault: false, worktreePath: null,
            isRemote: true,
            remoteName: "origin",
          },
        ],
      });
    }
    if (url.endsWith("/pull-request/ci-logs") || url.includes("/pull-request/ci-logs?")) {
      return json({ ok: true, output: "build failed", summary: "ci · run 42" });
    }
    if (url.endsWith("/pull-request/ci-rerun")) {
      return json({ ok: true, summary: "Triggered rerun for run 42." });
    }
    if (url.endsWith("/pull-request")) {
      return json({
        forge: "github",
        repo: "acme/demo",
        number: 9,
        title: "Demo PR",
        url: "https://github.com/acme/demo/pull/9",
        state: "open",
        headBranch: "feat/demo",
        baseBranch: "main",
        reviewState: "none",
        ciStatus: "pending",
        checks: [],
        checksPassed: 0,
        checksFailed: 0,
        checksPending: 0,
      });
    }
    if (url.includes("/pull-request?refresh=true")) {
      return json({
        branch: "feat/demo",
        forge: "github",
        repo: "acme/demo",
        fetchedAt: "2026-12-23T00:00:00Z",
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
    const lastRequest = () => requests[requests.length - 1];

    const initRes = await registry.gitInit("env-1", "t1");
    expect(initRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/init");
    expect(lastRequest()?.method).toBe("POST");

    const pullRes = await registry.gitPull("env-1", "t1");
    expect(pullRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/pull");

    const pushRes = await registry.gitPush("env-1", "t1", true);
    expect(pushRes.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/push");
    expect(lastRequest()?.body).toEqual({ setUpstream: true });

    const stacked = await registry.gitStackedAction("env-1", "t1", {
      action: "commit_push_pr",
      message: "feat: ship it",
      stageAll: true,
      prTitle: "Ship it",
    });
    expect(stacked.ok).toBe(true);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/stacked-action");
    expect(lastRequest()?.body).toEqual({
      action: "commit_push_pr",
      message: "feat: ship it",
      stageAll: true,
      prTitle: "Ship it",
    });

    const commits = await registry.listVcsCommits("env-1", "t1", 15);
    expect(commits.commits.length).toBe(1);
    expect(lastRequest()?.url).toBe("http://127.0.0.1:8080/api/threads/t1/vcs/commits?limit=15");

    await registry.fetchVcsDiff("env-1", "t1", "", false, undefined, {
      scope: "branch_base",
      baseRef: "main",
      ignoreWhitespace: true,
    });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?scope=branch_base&baseRef=main&ignoreWhitespace=true",
    );

    await registry.fetchVcsDiff("env-1", "t1", "", false, undefined, {
      scope: "commit", targetRef: "123abc", metadataOnly: true,
    });
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/diff?metadataOnly=true&scope=commit&targetRef=123abc",
    );

    const group = await registry.fetchVcsDiffGroup("env-1", "t1", {
      scope: "commit", targetRef: "123abc", ignoreWhitespace: true,
      files: [{ path: "new name", previousPath: "old name" }],
    });
    expect(group.truncated).toBe(true);
    expect(lastRequest()?.body).toEqual({
      scope: "commit", targetRef: "123abc", ignoreWhitespace: true,
      files: [{ path: "new name", previousPath: "old name" }],
    });

    const branches = await registry.listVcsBranches("env-1", "t1", undefined, {
      includeRemotes: true,
      query: "demo",
    });
    expect(branches.branches[1]?.isRemote).toBe(true);
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/branches?includeRemotes=true&query=demo",
    );

    const pr = await registry.createPullRequest("env-1", "t1", {
      title: "Demo PR",
      body: "Summary",
      base: "main",
    });
    expect(pr.number).toBe(9);
    expect(
      requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "http://127.0.0.1:8080/api/threads/t1/pull-request",
      ),
    ).toBe(true);

    const logs = await registry.fetchPullRequestCiLogs("env-1", "t1", { runId: "42" });
    expect(logs.ok).toBe(true);
    expect(logs.output).toBe("build failed");
    expect(lastRequest()?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/pull-request/ci-logs?runId=42",
    );

    const rerun = await registry.rerunPullRequestCi("env-1", "t1", {
      runId: "42",
      failedOnly: true,
    });
    expect(rerun.ok).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "http://127.0.0.1:8080/api/threads/t1/pull-request/ci-rerun",
      ),
    ).toBe(true);

    // A68: an old branch read must never replace a newer PR, even when fetch ignores abort.
    let release!: (value: Response) => void;
    const stalled = new Promise<Response>((resolve) => { release = resolve; });
    const fetchStub = globalThis.fetch;
    globalThis.fetch = async () => stalled;
    const late = registry.fetchThreadPullRequest("env-1", "t1");
    globalThis.fetch = fetchStub;
    await registry.fetchThreadPullRequest("env-1", "t1", true);
    release(new Response(JSON.stringify({ branch: "old" }), { status: 200 }));
    await late;
    expect(registry.getThreadPullRequest("env-1", "t1")?.branch).toBe("feat/demo");
    const newer = { branch: "new", fetchedAt: "2026-12-24T00:00:00Z" };
    registry.applyPullRequestStatus("env-1", "t1", newer);
    registry.applyPullRequestStatus("env-1", "t1", { branch: "late", fetchedAt: "2026-12-23T00:00:00Z" });
    await registry.fetchThreadPullRequest("env-1", "t1", true);
    expect(registry.getThreadPullRequest("env-1", "t1")?.branch).toBe("new");
    // Bound Topic Lead threads cache HTTP PR snapshots and accept newer WS PR updates.
    const leadStore = new EnvironmentStore("env-lead");
    leadStore.topics.set([
      {
        id: "topic-1",
        slug: "lead-pr-topic",
        title: "Lead PR Topic",
        briefMd: "",
        briefRevision: 1,
        status: "active",
        leadThreadId: "th-lead",
        leadMode: "read_only",
        strictEnforcement: false,
        workerRuntimeCeiling: "full-access",
        maxAutoTurnsPerHumanTurn: 4,
        autoDreamEnabled: true,
        lastDreamRunOrdinal: 0,
        automationPaused: false,
        projects: [{ topicId: "topic-1", projectId: "p1", isPrimary: true, note: "", addedAt: "2026-12-23T00:00:00Z" }],
        revision: 1,
        createdAt: "2026-12-23T00:00:00Z",
        updatedAt: "2026-12-23T00:00:00Z",
      },
    ]);
    (registry as unknown as { connections: Map<string, unknown> }).connections.set("env-lead", {
      saved: {
        environmentId: "env-lead",
        displayName: "Lead Host",
        routes: [manualRoute("http://127.0.0.1:8080")],
        host: "127.0.0.1",
        port: 8080,
        scheme: "http",
        token: "tok",
        sessionId: "s-lead",
        maxRuntimeMode: "full-access",
        scopes: ["orchestration:read", "orchestration:operate"],
        expiresAt: "2027-01-01T00:00:00Z",
        lastConnectedAt: null,
      },
      store: leadStore,
      supervisor: { baseUrl: "http://127.0.0.1:8080", stop: () => {} },
    });
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      if (String(input).includes("/threads/th-lead/pull-request")) {
        return new Response(
          JSON.stringify({ branch: "feat/demo", fetchedAt: "2026-12-24T00:00:00Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return savedFetch(input);
    };
    const leadHttp = await registry.fetchThreadPullRequest("env-lead", "th-lead");
    globalThis.fetch = savedFetch;
    expect(leadHttp.branch).toBe("feat/demo");
    expect(registry.getThreadPullRequest("env-lead", "th-lead")?.branch).toBe("feat/demo");
    registry.applyPullRequestStatus("env-lead", "th-lead", {
      branch: "lead-ws-updated",
      fetchedAt: "2026-12-25T00:00:00Z",
    });
    expect(registry.getThreadPullRequest("env-lead", "th-lead")?.branch).toBe("lead-ws-updated");

    // Switching primary project p1 -> p2 isolates PR cache slots and discards stale in-flight reads.
    let resolveStaleP1!: (value: Response) => void;
    const staleP1 = new Promise<Response>((resolve) => {
      resolveStaleP1 = resolve;
    });
    const savedFetch2 = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      if (String(input).includes("/threads/th-lead/pull-request")) return staleP1;
      return savedFetch2(input);
    };
    const pendingP1 = registry.fetchThreadPullRequest("env-lead", "th-lead", true);
    const currentTopic = leadStore.topics()[0]!;
    leadStore.topics.set([
      {
        ...currentTopic,
        projects: [{ topicId: "topic-1", projectId: "p2", isPrimary: true, note: "", addedAt: "2026-12-23T00:00:00Z" }],
        revision: 2,
      },
    ]);
    expect(registry.getThreadPullRequest("env-lead", "th-lead")).toBe(null);
    resolveStaleP1(
      new Response(JSON.stringify({ branch: "stale-p1", fetchedAt: "2026-12-26T00:00:00Z" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await pendingP1;
    globalThis.fetch = savedFetch2;
    expect(registry.getThreadPullRequest("env-lead", "th-lead")).toBe(null);

    await registry.forgetEnvironment("env-lead");
    expect(registry.getThreadPullRequest("env-lead", "th-lead")).toBe(null);

    await registry.forgetEnvironment("env-1");
    expect(registry.getThreadPullRequest("env-1", "t1")).toBe(null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("history paging prepend, queued-run commands, fork merge, and scheduled task strategy", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const store = new EnvironmentStore("env-p2");
  const initialDetail: ThreadDetail = {
    ...makeDetail(makeThread("t1", "p1")),
    items: [
      {
        type: "system_note",
        id: "item-2",
        threadId: "t1",
        runId: null,
        message: "two",
        level: "info",
        createdAt: "2026-01-01T00:00:02Z",
      },
      {
        type: "system_note",
        id: "item-3",
        threadId: "t1",
        runId: null,
        message: "three",
        level: "info",
        createdAt: "2026-01-01T00:00:03Z",
      },
    ],
    hasEarlierItems: true,
    totalItemCount: 3,
    earliestLoadedItemId: "item-2",
    seq: 5,
  };
  store.applyThreadMessage({ type: "snapshot", seq: 5, detail: initialDetail });
  store.prependEarlierItems("t1", {
    items: [
      {
        type: "system_note",
        id: "item-1",
        threadId: "t1",
        runId: null,
        message: "one",
        level: "info",
        createdAt: "2026-01-01T00:00:01Z",
      },
      // Duplicate item-2 must be deduplicated cleanly.
      initialDetail.items[0]!,
    ],
    hasEarlierItems: false,
    totalItemCount: 3,
    earliestLoadedItemId: "item-1",
  });
  const merged = store.getThreadDetail("t1")!;
  expect(merged.items.map((item) => item.id)).toEqual(["item-1", "item-2", "item-3"]);
  expect(merged.hasEarlierItems).toBe(false);
  expect(merged.totalItemCount).toBe(3);
  expect(merged.earliestLoadedItemId).toBe("item-1");

  const pagePayload: ThreadItemsPage = {
    items: [
      {
        type: "system_note",
        id: "item-0",
        threadId: "t1",
        runId: null,
        message: "zero",
        level: "info",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    hasEarlierItems: false,
    totalItemCount: 4,
    earliestLoadedItemId: "item-0",
  };
  const taskPayload: ScheduledTaskRecord = {
    id: "sched-p2",
    projectId: "p1",
    threadId: null,
    name: "Fresh run",
    cronExpression: "0 * * * *",
    runAt: null,
    prompt: "Check status",
    enabled: true,
    threadStrategy: "new_thread",
    modelSelection: { instanceId: "pi", model: "model-x" },
    runtimeMode: "auto",
    workspaceMode: "worktree",
    lastRunAt: null,
    nextRunAt: "2026-01-01T01:00:00Z",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/threads/t1/items")) return json(pagePayload);
    if (url.endsWith("/api/rpc/dispatch")) {
      const cmd = body as { commandId?: string; type?: string };
      return json({
        commandId: cmd.commandId ?? "cmd-1",
        aggregateKind: "thread",
        aggregateId: "t1",
        commandType: cmd.type ?? "unknown",
        acceptedAt: "2026-01-01T00:00:00Z",
        resultSequence: 10,
        status: "accepted",
      });
    }
    if (url.endsWith("/api/scheduled-tasks") && method === "POST") return json(taskPayload);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const fetchedPage = await fetchThreadItemsPage("http://127.0.0.1:8080", "tok", "t1", {
      beforeItemId: "item-1",
      limit: 50,
      maxRawTurns: 12,
    });
    expect(fetchedPage.items[0]?.id).toBe("item-0");
    expect(requests[0]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/items?beforeItemId=item-1&limit=50&maxRawTurns=12",
    );

    await saveEnvironment({
      environmentId: "env-p2",
      displayName: "Runtime Helpers",
      routes: [manualRoute("http://127.0.0.1:8080")],
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-p2",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();
    const regStore = registry.getStore("env-p2")!;
    regStore.applyThreadMessage({
      type: "snapshot",
      seq: 5,
      detail: {
        ...initialDetail,
        items: [initialDetail.items[0]!],
        hasEarlierItems: true,
        earliestLoadedItemId: "item-2",
      },
    });

    const loaded = await registry.loadEarlierThreadItems("env-p2", "t1", 25);
    expect(loaded?.items[0]?.id).toBe("item-0");
    expect(regStore.getThreadDetail("t1")?.items.map((i) => i.id)).toEqual(["item-0", "item-2"]);
    expect(regStore.getThreadDetail("t1")?.hasEarlierItems).toBe(false);

    await registry.promoteQueuedRunToSteer("env-p2", "t1", "r2");
    await registry.editQueuedRun("env-p2", "t1", "r2", "edited prompt");
    await registry.editQueuedRun(
      "env-p2",
      "t1",
      "r2",
      "pinned prompt",
      undefined,
      { instanceId: "codex", model: "gpt-5" },
    );
    await registry.reorderQueuedRuns("env-p2", "t1", ["r3", "r2"]);
    await registry.resumeQueue("env-p2", "t1");
    await registry.startQueuedRun("env-p2", "t1", "r3");
    await registry.mergeForkThread("env-p2", "fork-1", "t1", "fork summary");
    const createdTask = await registry.createScheduledTask("env-p2", {
      name: "Fresh run",
      prompt: "Check status",
      projectId: "p1",
      cronExpression: "0 * * * *",
      threadStrategy: "new_thread",
      modelSelection: { instanceId: "pi", model: "model-x" },
      runtimeMode: "auto",
      workspaceMode: "worktree",
    });
    expect(createdTask.threadStrategy).toBe("new_thread");

    const dispatched = requests
      .filter((r) => r.url.endsWith("/api/rpc/dispatch"))
      .map((r) => r.body as { type: string; modelSelection?: { instanceId: string; model: string } });
    const dispatchedTypes = dispatched.map((r) => r.type);
    expect(dispatchedTypes).toEqual([
      "runPromoteQueuedToSteer",
      "runEditQueued",
      "runEditQueued",
      "runReorderQueued",
      "queueResume",
      "runStartQueued",
      "threadMergeFork",
    ]);
    expect(dispatched[1]?.modelSelection).toBeUndefined();
    expect(dispatched[2]?.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5" });

    await registry.forgetEnvironment("env-p2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("workspace search and git ergonomics HTTP routes and navigation history", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/fs/browse")) {
      return json({
        path: "/home/dev",
        parentPath: "/home",
        entries: [{ name: "repo", path: "/home/dev/repo", isDir: true, isGitRepo: true }],
      });
    }
    if (url.endsWith("/api/projects/scratch") && method === "POST") {
      return json({ project });
    }
    if (url.includes("/api/threads/search")) {
      return json({
        query: "alpha",
        hits: [
          {
            threadId: "t1",
            projectId: "p1",
            threadTitle: "Thread t1",
            itemId: "i1",
            snippet: "alpha hit",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
    }
    if (url.includes("/api/threads/t1/files/entries")) {
      return json({
        query: "side",
        matches: [{ path: "src/ui/Sidebar.tsx", name: "Sidebar.tsx", isDir: false }],
        truncated: false,
      });
    }
    if (url.includes("/api/threads/t1/files/search")) {
      return json({
        matches: [
          { path: "src/main.rs", line: 1, preview: "fn main()", matchRanges: [{ start: 3, end: 7 }] },
        ],
        truncated: false,
      });
    }
    if (url.endsWith("/api/threads/t1/scripts")) {
      return json({
        warnings: [],
        scripts: [{ icon: "play", runOnWorktreeCreate: false, id: "cgear:test", name: "test", command: "cargo test", source: "cgear" }],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const browse = await browseFilesystem("http://127.0.0.1:8080", "tok", "/home/dev");
    expect(browse.entries[0]?.isGitRepo).toBe(true);
    expect(requests[0]?.url).toBe("http://127.0.0.1:8080/api/fs/browse?path=%2Fhome%2Fdev");

    const scratch = await ensureScratchProject("http://127.0.0.1:8080", "tok", { name: "Notes" });
    expect(scratch.project.id).toBe("p1");
    expect(requests[1]?.method).toBe("POST");

    const entries = await searchFileEntries("http://127.0.0.1:8080", "tok", "t1", "side", 20);
    expect(entries.matches[0]?.name).toBe("Sidebar.tsx");
    expect(requests[2]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/entries?query=side&limit=20",
    );

    const fileHits = await searchRemoteFiles("http://127.0.0.1:8080", "tok", "t1", "main", undefined, {
      caseSensitive: true,
      wholeWord: true,
    });
    expect(fileHits.matches.length).toBe(1);
    expect(fileHits.truncated).toBe(false);
    expect(fileHits.matches[0]?.matchRanges).toEqual([{ start: 3, end: 7 }]);
    expect(requests[3]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=main&caseSensitive=true&wholeWord=true",
    );

    const threadHits = await searchThreads("http://127.0.0.1:8080", "tok", "alpha", {
      projectId: "p1",
      limit: 15,
    });
    expect(threadHits.hits[0]?.threadId).toBe("t1");
    expect(requests[4]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/search?q=alpha&projectId=p1&limit=15",
    );

    const scripts = await fetchProjectScripts("http://127.0.0.1:8080", "tok", "t1");
    expect(scripts.scripts[0]?.source).toBe("cgear");

    // Navigation history (A06) on ClientRegistry
    await saveEnvironment({
      environmentId: "env-nav",
      displayName: "Nav",
      routes: [manualRoute("http://127.0.0.1:8080")],
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-nav",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();
    const store = registry.getStore("env-nav")!;
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [project],
      threads: [makeThread("t1"), makeThread("t2"), makeThread("t3")],
    });

    expect(registry.canGoBack()).toBe(false);
    expect(registry.canGoForward()).toBe(false);

    registry.selectThread("t1");
    expect(registry.canGoBack()).toBe(true);
    registry.selectThread("t2");
    // Duplicate selection does not push another entry.
    registry.selectThread("t2");
    expect(registry.activeThreadId()).toBe("t2");

    expect(registry.goBack()).toBe(true);
    expect(registry.activeThreadId()).toBe("t1");
    expect(registry.canGoForward()).toBe(true);

    // Navigating to a new thread truncates forward history.
    registry.selectThread("t3");
    expect(registry.activeThreadId()).toBe("t3");
    expect(registry.canGoForward()).toBe(false);
    expect(registry.goBack()).toBe(true);
    expect(registry.activeThreadId()).toBe("t1");
    expect(registry.goForward()).toBe(true);
    expect(registry.activeThreadId()).toBe("t3");

    // Verify bounded 50-entry cap.
    for (let i = 0; i < 60; i += 1) {
      registry.selectThread(i % 2 === 0 ? "t1" : "t2");
    }
    let backSteps = 0;
    while (registry.goBack()) backSteps += 1;
    expect(backSteps).toBe(49);

    // Pages, Topic views, and the Needs You filter share the same history.
    registry.selectThread("t1");
    registry.navigate({ page: "needs-you", needsYouTopic: { environmentId: "env-nav", topicId: "topic-1" } });
    registry.navigate({ page: "chat", environmentId: "env-nav", projectId: "p1", threadId: "t2" });
    expect(registry.goBack()).toBe(true);
    expect(registry.activePage()).toBe("needs-you");
    expect(registry.needsYouTopicFilter()?.topicId).toBe("topic-1");
    expect(registry.activeThreadId()).toBe("t1");
    expect(registry.goForward()).toBe(true);
    expect(registry.activePage()).toBe("chat");
    expect(registry.needsYouTopicFilter()).toBe(null);
    expect(registry.activeThreadId()).toBe("t2");
    registry.navigate({ topicView: "overview" });
    registry.navigate({ threadId: "t3" });
    expect(registry.activeTopicView()).toBe("chat");
    expect(registry.goBack()).toBe(true);
    expect(registry.activeThreadId()).toBe("t2");
    expect(registry.activeTopicView()).toBe("overview");
    registry.navigate({ page: "pull-requests" });
    registry.navigate({ page: "chat", threadId: "t1" });
    expect(registry.goBack()).toBe(true);
    expect(registry.activePage()).toBe("pull-requests");
    expect(registry.activeThreadId()).toBe("t2");

    // Registry ergonomics HTTP wrapper check.
    expect((await registry.browseFilesystem("env-nav")).path).toBe("/home/dev");
    expect((await registry.ensureScratchProject("env-nav")).project.id).toBe("p1");
    expect((await registry.searchFileEntries("env-nav", "t1", "side")).matches.length).toBe(1);
    expect((await registry.searchThreads("env-nav", "alpha")).hits.length).toBe(1);
    expect((await registry.listProjectScripts("env-nav", "t1")).scripts.length).toBe(1);

    await registry.forgetEnvironment("env-nav");
    expect(registry.canGoBack()).toBe(false);
    expect(registry.canGoForward()).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchVcsBranches refKind/cursor/refresh and fetchCheckpointTurnDiff", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET" });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/vcs/branches")) {
      return json({
        current: "main",
        branches: [{ name: "origin/feat", current: false, isDefault: false, worktreePath: null, isRemote: true, remoteName: "origin" }],
        hasMore: true,
        nextCursor: 2,
        totalCount: 5,
      });
    }
    if (url.includes("/checkpoints/diff")) {
      return json({
        threadId: "t1",
        fromTurnCount: 0,
        toTurnCount: 2,
        diff: "diff --git a/a.ts b/a.ts\n+hello\n",
        truncated: false,
        repositories: [
          {
            name: "repo",
            repositoryPath: "/tmp/repo",
            relativePath: ".",
            diff: "diff --git a/a.ts b/a.ts\n+hello\n",
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const branchSnap = await fetchVcsBranches("http://127.0.0.1:8080", "tok", "t1", undefined, {
      refKind: "remote",
      query: "feat",
      cursor: 0,
      limit: 2,
      refresh: true,
      includeMatchingRemoteRefs: true,
    });
    expect(branchSnap.hasMore).toBe(true);
    expect(branchSnap.nextCursor).toBe(2);
    expect(branchSnap.totalCount).toBe(5);
    expect(requests[0]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/vcs/branches?refKind=remote&query=feat&cursor=0&limit=2&refresh=true&includeMatchingRemoteRefs=true",
    );

    const fullDiff = await fetchCheckpointTurnDiff("http://127.0.0.1:8080", "tok", "t1", {
      fullThread: true,
      ignoreWhitespace: true,
    });
    expect(fullDiff.fromTurnCount).toBe(0);
    expect(fullDiff.toTurnCount).toBe(2);
    expect(fullDiff.repositories?.length).toBe(1);
    expect(requests[1]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/diff?fullThread=true&ignoreWhitespace=true",
    );

    const rangeDiff = await fetchCheckpointTurnDiff("http://127.0.0.1:8080", "tok", "t1", {
      fromTurnCount: 1,
      toTurnCount: 2,
    });
    expect(rangeDiff.diff.includes("+hello")).toBe(true);
    expect(requests[2]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/checkpoints/diff?fromTurnCount=1&toTurnCount=2",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mergeForkThread sourcePoint, updateDelegatedTaskWakePolicy, and disposeDelegatedTaskNotification", async () => {
  await Storage.clear();
  const dispatched: Array<Record<string, unknown>> = [];
  const envDescriptor: EnvironmentDescriptor = {
    environmentId: "env-1",
    name: "Local",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: "127.0.0.1:8080",
    requiresPairing: true,
    providers: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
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
    if (url.endsWith("/api/rpc/dispatch") && body !== null) {
      dispatched.push(body);
      return new Response(
        JSON.stringify({
          commandId: body.commandId ?? "cmd-1",
          aggregateKind: "thread",
          aggregateId: "t1",
          commandType: body.type ?? "unknown",
          acceptedAt: "2026-12-23T00:00:00.000Z",
          resultSequence: dispatched.length,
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
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });

    const mergeReceipt = await registry.mergeForkThread("env-1", "fork-1", "parent-1", "summary", {
      sourceRunId: "run-1",
      sourceItemId: "item-1",
    });
    expect(mergeReceipt.status).toBe("accepted");
    expect(dispatched[0]?.type).toBe("threadMergeFork");
    expect(dispatched[0]?.forkThreadId).toBe("fork-1");
    expect(dispatched[0]?.targetThreadId).toBe("parent-1");
    expect(dispatched[0]?.summary).toBe("summary");
    expect(dispatched[0]?.sourceRunId).toBe("run-1");
    expect(dispatched[0]?.sourceItemId).toBe("item-1");

    const wakeReceipt = await registry.updateDelegatedTaskWakePolicy(
      "env-1",
      "parent-1",
      "task-1",
      "settled_only",
    );
    expect(wakeReceipt.status).toBe("accepted");
    expect(dispatched[1]?.type).toBe("delegatedTaskUpdateWakePolicy");
    expect(dispatched[1]?.parentThreadId).toBe("parent-1");
    expect(dispatched[1]?.taskId).toBe("task-1");
    expect(dispatched[1]?.wakePolicy).toBe("settled_only");

    const disposeReceipt = await registry.disposeDelegatedTaskNotification(
      "env-1",
      "parent-1",
      "task-1",
    );
    expect(disposeReceipt.status).toBe("accepted");
    expect(dispatched[2]?.type).toBe("delegatedTaskDisposeNotification");
    expect(dispatched[2]?.parentThreadId).toBe("parent-1");
    expect(dispatched[2]?.taskId).toBe("task-1");

    await registry.forgetEnvironment("env-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createProjectFromThread, regex file search param, and draftRevision signal", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const project: ProjectShell = {
    id: "p-from-thread",
    title: "Derived Project",
    workspaceRoot: "/tmp/derived",
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ url, method: init?.method ?? "GET", body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/api/threads/t1/create-project")) {
      return json({ project });
    }
    if (url.includes("/api/threads/t1/files/search")) {
      return json({
        matches: [
          { path: "src/app.ts", line: 12, preview: "fn main() {}", matchRanges: [{ start: 0, end: 7 }] },
        ],
        truncated: false,
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const created = await createProjectFromThread(
      "http://127.0.0.1:8080",
      "tok",
      "t1",
      "Derived Project",
    );
    expect(created.project.id).toBe("p-from-thread");
    expect(requests[0]?.url).toBe("http://127.0.0.1:8080/api/threads/t1/create-project");
    expect(requests[0]?.method).toBe("POST");
    expect((requests[0]?.body as { title?: string })?.title).toBe("Derived Project");

    const regexHits = await searchRemoteFiles(
      "http://127.0.0.1:8080",
      "tok",
      "t1",
      "fn\\s+main",
      undefined,
      { caseSensitive: true, wholeWord: false, regex: true },
    );
    expect(regexHits.matches.length).toBe(1);
    expect(regexHits.truncated).toBe(false);
    expect(requests[1]?.url).toBe(
      "http://127.0.0.1:8080/api/threads/t1/files/search?q=fn%5Cs%2Bmain&caseSensitive=true&wholeWord=false&regex=true",
    );

    await saveEnvironment({
      environmentId: "env-s4",
      displayName: "Workspace Search",
      routes: [manualRoute("http://127.0.0.1:8080")],
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      sessionId: "sess-s4",
      token: "tok",
      maxRuntimeMode: "full-access",
    });
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    await registry.init();

    const regCreated = await registry.createProjectFromThread("env-s4", "t1");
    expect(regCreated.project.id).toBe("p-from-thread");

    const rev0 = registry.draftRevision();
    await registry.setDraft("env-s4", "t1", "> quoted line\n\n");
    const rev1 = registry.draftRevision();
    expect(rev1).toBe(rev0 + 1);
    expect(registry.getDraft("env-s4", "t1")).toBe("> quoted line\n\n");

    await registry.clearDraft("env-s4", "t1");
    expect(registry.draftRevision()).toBe(rev1 + 1);
    expect(registry.getDraft("env-s4", "t1")).toBe("");

    await registry.forgetEnvironment("env-s4");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("linked PR watch and remote PR write HTTP helpers send expected routes and payloads", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body, auth: headers.get("authorization") });

    if (url.endsWith("/api/threads/t1/pull-requests") && method === "GET") {
      return new Response(
        JSON.stringify({
          pullRequests: [
            {
              threadId: "t1",
              host: "github.com",
              repository: "acme/studio",
              number: 42,
              url: "https://github.com/acme/studio/pull/42",
              source: "agent",
              linkedAt: "2026-12-24T00:00:00Z",
              watch: {
                startedAt: "2026-12-24T00:00:00Z",
                headSha: "1111111111111111111111111111111111111111",
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: "2026-12-24T00:00:00Z",
                remarkIds: [],
                conflicting: false,
                wakes: 0,
                until: "checks",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/threads/t1/pull-request/watch") && method === "POST") {
      return new Response(
        JSON.stringify({
          host: "github.com",
          repository: "acme/studio",
          number: 42,
          url: "https://github.com/acme/studio/pull/42",
          watching: true,
          wasWatching: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/threads/t1/pull-request/watch") && method === "DELETE") {
      return new Response(
        JSON.stringify({
          host: "github.com",
          repository: "acme/studio",
          number: 42,
          url: "https://github.com/acme/studio/pull/42",
          watching: false,
          wasWatching: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/threads/t1/pull-request/respond") && method === "POST") {
      return new Response(
        JSON.stringify({
          host: "github.com",
          repository: "acme/studio",
          number: 42,
          url: "https://github.com/acme/studio/pull/42",
          replied: true,
          resolved: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/threads/t1/pull-request/review") && method === "POST") {
      return new Response(
        JSON.stringify({
          host: "github.com",
          repository: "acme/studio",
          number: 42,
          url: "https://github.com/acme/studio/pull/42",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/threads/t1/pull-request/merge") && method === "POST") {
      return new Response(
        JSON.stringify({
          host: "github.com",
          repository: "acme/studio",
          number: 42,
          url: "https://github.com/acme/studio/pull/42",
          state: "merged",
          autoMergeEnabled: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const base = "http://127.0.0.1:8080";
    const listed = await fetchThreadPullRequests(base, "tok", "t1");
    expect(listed.pullRequests.length).toBe(1);
    expect(listed.pullRequests[0]?.number).toBe(42);
    expect(requests[0]).toEqual({
      url: `${base}/api/threads/t1/pull-requests`,
      method: "GET",
      body: null,
      auth: "Bearer tok",
    });

    const watched = await watchThreadPullRequest(base, "tok", "t1", {
      number: 42,
      repository: "acme/studio",
      url: "https://github.com/acme/studio/pull/42",
      until: "merged",
    });
    expect(watched.watching).toBe(true);
    expect(requests[1]).toEqual({
      url: `${base}/api/threads/t1/pull-request/watch`,
      method: "POST",
      body: {
        number: 42,
        repository: "acme/studio",
        url: "https://github.com/acme/studio/pull/42",
        until: "merged",
      },
      auth: "Bearer tok",
    });

    const unwatched = await unwatchThreadPullRequest(base, "tok", "t1", {
      number: 42,
      repository: "acme/studio",
    });
    expect(unwatched.watching).toBe(false);
    expect(unwatched.wasWatching).toBe(true);
    expect(requests[2]).toEqual({
      url: `${base}/api/threads/t1/pull-request/watch`,
      method: "DELETE",
      body: { number: 42, repository: "acme/studio" },
      auth: "Bearer tok",
    });

    const responded = await respondThreadPullRequest(base, "tok", "t1", {
      number: 42,
      reviewThreadId: "PRRT_1",
      body: "Done",
      resolved: true,
    });
    expect(responded.replied).toBe(true);
    expect(responded.resolved).toBe(true);
    expect(requests[3]).toEqual({
      url: `${base}/api/threads/t1/pull-request/respond`,
      method: "POST",
      body: { number: 42, reviewThreadId: "PRRT_1", body: "Done", resolved: true },
      auth: "Bearer tok",
    });

    const reviewed = await reviewThreadPullRequest(base, "tok", "t1", {
      number: 42,
      verdict: "approve",
      expectedHeadSha: "1111111111111111111111111111111111111111",
      body: "LGTM",
    });
    expect(reviewed.number).toBe(42);
    expect(requests[4]).toEqual({
      url: `${base}/api/threads/t1/pull-request/review`,
      method: "POST",
      body: {
        number: 42,
        verdict: "approve",
        expectedHeadSha: "1111111111111111111111111111111111111111",
        body: "LGTM",
      },
      auth: "Bearer tok",
    });

    const merged = await mergeThreadPullRequest(base, "tok", "t1", {
      number: 42,
      expectedHeadSha: "1111111111111111111111111111111111111111",
      method: "squash",
      auto: false,
    });
    expect(merged.state).toBe("merged");
    expect(requests[5]).toEqual({
      url: `${base}/api/threads/t1/pull-request/merge`,
      method: "POST",
      body: {
        number: 42,
        expectedHeadSha: "1111111111111111111111111111111111111111",
        method: "squash",
        auto: false,
      },
      auth: "Bearer tok",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchWithBodyTimeout keeps timeout and caller abort active during body read and cleans up listeners", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Delayed response body triggers timeout even after headers resolved.
    globalThis.fetch = async (_input, init) => {
      const sig = init?.signal as AbortSignal;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        url: "http://127.0.0.1:7319/slow",
        headers: new Headers(),
        text: () =>
          new Promise<string>((_, reject) => {
            sig.addEventListener("abort", () => reject(new Error("body-timed-out")), {
              once: true,
            });
          }),
      } as unknown as Response;
    };
    await expect(
      fetchWithBodyTimeout(
        "http://127.0.0.1:7319/slow",
        { method: "GET" },
        (res) => res.text(),
        40,
      ),
    ).rejects.toThrow("body-timed-out");

    // 2. Caller abort mid-body cancels body reading.
    const controller = new AbortController();
    globalThis.fetch = async (_input, init) => {
      const sig = init?.signal as AbortSignal;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        url: "http://127.0.0.1:7319/mid-abort",
        headers: new Headers(),
        text: () =>
          new Promise<string>((_, reject) => {
            sig.addEventListener("abort", () => reject(new Error("body-aborted")), {
              once: true,
            });
            setTimeout(() => controller.abort(), 20);
          }),
      } as unknown as Response;
    };
    await expect(
      fetchWithBodyTimeout(
        "http://127.0.0.1:7319/mid-abort",
        { method: "GET", signal: controller.signal },
        (res) => res.text(),
        5_000,
      ),
    ).rejects.toThrow("body-aborted");

    // 3. Abort listener is removed in finally after normal completion.
    let added = 0;
    let removed = 0;
    const fakeSignal = {
      aborted: false,
      reason: undefined,
      addEventListener: () => {
        added += 1;
      },
      removeEventListener: () => {
        removed += 1;
      },
    } as unknown as AbortSignal;
    globalThis.fetch = async () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        url: "http://127.0.0.1:7319/ok",
        headers: new Headers(),
        text: async () => "ok",
      }) as unknown as Response;
    const body = await fetchWithBodyTimeout(
      "http://127.0.0.1:7319/ok",
      { method: "GET", signal: fakeSignal },
      (res) => res.text(),
      5_000,
    );
    expect(body).toBe("ok");
    expect(added).toBe(1);
    expect(removed).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
