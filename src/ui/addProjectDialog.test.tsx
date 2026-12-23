import { expect, open, test } from "nsh/test";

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

interface RecordedCommand {
  env: "alpha" | "beta";
  command: Record<string, unknown>;
}

interface FixtureNetworkOptions {
  onDispatch?: (
    env: "alpha" | "beta",
    command: Record<string, unknown>,
  ) => { status: number; body: unknown } | null;
  onScratch?: (
    env: "alpha" | "beta",
    body: Record<string, unknown>,
  ) => { status: number; body: unknown } | null;
  onBrowse?: (
    env: "alpha" | "beta",
    path: string,
  ) => { status: number; body: unknown } | null;
}

function makeNetwork(recorded: RecordedCommand[], options?: FixtureNetworkOptions) {
  const handleDispatch = (env: "alpha" | "beta", req: { body?: string }) => {
    const command = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    recorded.push({ env, command });
    const override = options?.onDispatch?.(env, command);
    if (override !== null && override !== undefined) return override;
    return {
      status: 200,
      body: {
        commandId: String(command.commandId ?? "cmd"),
        aggregateKind: command.type === "projectCreate" ? "project" : "thread",
        aggregateId: String(command.projectId ?? command.threadId ?? "agg"),
        commandType: String(command.type ?? "unknown"),
        acceptedAt: "2026-12-23T00:00:00Z",
        resultSequence: recorded.length,
        status: "accepted",
        error: null,
      },
    };
  };

  const handleScratch = (env: "alpha" | "beta", req: { body?: string }) => {
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const override = options?.onScratch?.(env, body);
    if (override !== null && override !== undefined) return override;
    const rawName = typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : "Scratch";
    const slug = rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "scratch";
    return {
      status: 200,
      body: {
        project: {
          id: `proj-${env}-scratch-${slug}`,
          title: rawName,
          workspaceRoot: `/${env}/data/scratch/${slug}`,
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      },
    };
  };

  const handleBrowse = (env: "alpha" | "beta", req: { url: string }) => {
    const idx = req.url.indexOf("path=");
    const path = idx >= 0 ? decodeURIComponent(req.url.slice(idx + 5).split("&")[0] ?? "") : "";
    const override = options?.onBrowse?.(env, path);
    if (override !== null && override !== undefined) return override;
    return {
      status: 200,
      body: {
        path: env === "alpha" ? "/srv/alpha-browse" : "/beta/beta-browse",
        parentPath: "/",
        entries: [
          {
            name: env === "alpha" ? "alpha-repo" : "beta-repo",
            path: env === "alpha" ? "/srv/alpha-browse/alpha-repo" : "/beta/beta-browse/beta-repo",
            isDir: true,
            isGitRepo: true,
          },
        ],
      },
    };
  };

  return {
    "POST http://127.0.0.1:7371/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-alpha",
        accessToken: "tok-alpha",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-alpha", "Alpha", 7371),
      },
    }),
    "POST http://127.0.0.1:7372/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-beta",
        accessToken: "tok-beta",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: makeEnvironment("env-beta", "Beta", 7372),
      },
    }),
    "POST http://127.0.0.1:*/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws", retryable: false },
    }),
    "POST http://127.0.0.1:7371/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("alpha", req),
    "POST http://127.0.0.1:7372/api/rpc/dispatch": (req: { body?: string }) =>
      handleDispatch("beta", req),
    "POST http://127.0.0.1:7371/api/projects/scratch": (req: { body?: string }) =>
      handleScratch("alpha", req),
    "POST http://127.0.0.1:7372/api/projects/scratch": (req: { body?: string }) =>
      handleScratch("beta", req),
    "GET http://127.0.0.1:7371/api/projects/proj-a1/folders/scan": () => ({
      status: 200,
      body: { workspaceRoot: "/srv/work/app", isGitRepository: true, codeWorkspaceFile: null,
        folders: ["api", "packages/web", "empty"].map(name => ({
          path: "/srv/work/app/" + name, name, isGitRepository: true, hasCommits: name !== "empty", source: "child",
        })) },
    }),
    "GET http://127.0.0.1:7371/api/projects/proj-a1/vcs/branches*": (req: { url: string }) => {
      const more = req.url.includes("cursor=1");
      return {
        status: 200,
        body: {
          isRepo: true, current: "main", hasPrimaryRemote: true, totalCount: 2,
          refsRevision: 1, branches: [{ name: "origin/topic", headSha: "a".repeat(40), current: false, isDefault: false, isRemote: more }],
          hasMore: !more, nextCursor: more ? undefined : 1,
        },
      };
    },
    "GET http://127.0.0.1:7371/api/fs/browse*": (req: { url: string }) =>
      handleBrowse("alpha", req),
    "GET http://127.0.0.1:7372/api/fs/browse*": (req: { url: string }) =>
      handleBrowse("beta", req),
  };
}

test("unifies existing projects, cross-env target switching, same-name disambiguation, and browse isolation", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Same-name projects inside Alpha show distinguishing path suffixes in Sidebar.
    expect(app.texts()).toContain("work/app");
    expect(app.texts()).toContain("personal/app");

    // Scope sidebar to Alpha's proj-a2, then open unified dialog and switch to Beta's existing proj-b1 via keyboard.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-project-proj-a2");
    await app.press("id:sidebar-scope-project-proj-a2");
    await app.waitUntil(() => app.texts().includes("sel:env-alpha:proj-a2:none"));

    await app.press("id:sidebar-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.press("id:add-project-tab-existing");
    await app.waitFor("id:add-project-existing-search");
    expect(app.shows("id:add-project-existing-item-env-alpha-proj-a1")).toBe(true);
    expect(app.shows("id:add-project-existing-item-env-alpha-proj-a2")).toBe(true);
    expect(app.shows("id:add-project-existing-item-env-beta-proj-b1")).toBe(true);

    // Filter to Beta and open with Enter.
    await app.type("id:add-project-existing-search", "beta");
    await app.waitUntil(() => !app.shows("id:add-project-existing-item-env-alpha-proj-a1"));
    await app.keyboard.press("Enter");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    await app.waitUntil(() => app.texts().includes("sel:env-beta:proj-b1:none"));
    // Incompatible Alpha scope badge must be cleared so Beta is visible.
    expect(app.shows("id:sidebar-scope-clear")).toBe(false);

    // Open AddProjectDialog on Alpha, browse Alpha, then switch target env via Beta '+' -> Alpha browse must clear.
    await app.press("id:add-project-env-alpha");
    await app.waitFor("id:add-project-dialog");
    await app.press("id:add-project-browse");
    await app.waitUntil(() => app.texts().includes("/srv/alpha-browse"));

    // Switch target environment live via Select dropdown while browse is open -> Alpha browse clears immediately.
    await app.press("id:add-project-env-select");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("Beta ·")));
    await app.press("text:Beta · Reconnecting");
    await app.waitUntil(() => !app.texts().includes("/srv/alpha-browse"));
    // Verify Browse now queries Beta.
    await app.press("id:add-project-browse");
    await app.waitUntil(() => app.texts().includes("/beta/beta-browse"));
    expect(app.texts()).not.toContain("/srv/alpha-browse");
    await app.press("id:add-project-use-dir");
    expect(app.value("id:add-project-path")).toBe("/beta/beta-browse");

    // Close via Escape and reopen on Alpha to verify clean session reset.
    await app.keyboard.press("Escape");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    await app.press("id:add-project-env-alpha");
    await app.waitFor("id:add-project-dialog");
    expect(app.value("id:add-project-path")).toBe("");
    await app.press("id:add-project-browse");
    await app.waitUntil(() => app.texts().includes("/srv/alpha-browse"));
  } finally {
    app.dispose();
  }
});

test("handles duplicate path open-existing, same-name creation, 503 idempotent retry, and rejected fresh retry", async () => {
  const recorded: RecordedCommand[] = [];
  let failMode: "503" | "reject" | "none" = "503";
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded, {
      onDispatch: (_env, command) => {
        if (command.type !== "projectCreate") return null;
        if (failMode === "503") {
          failMode = "none";
          return {
            status: 503,
            body: { code: "unavailable", message: "server busy", retryable: true },
          };
        }
        if (failMode === "reject") {
          failMode = "none";
          return {
            status: 200,
            body: {
              commandId: String(command.commandId),
              aggregateKind: "project",
              aggregateId: String(command.projectId),
              commandType: "projectCreate",
              acceptedAt: "2026-12-23T00:00:00Z",
              resultSequence: 1,
              status: "rejected",
              error: "workspace path missing",
            },
          };
        }
        return null;
      },
    }),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Duplicate path warning offers Open existing instead of creating duplicate.
    await app.press("id:toggle-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.type("id:add-project-path", "/srv/work/app/");
    await app.waitFor("id:add-project-dup-path-warning");
    await app.press("id:add-project-existing-open-dup");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    expect(recorded.filter((r) => r.command.type === "projectCreate")).toHaveLength(0);
    await app.waitUntil(() => app.texts().includes("sel:env-alpha:proj-a1:none"));

    // Same-name different path shows non-blocking hint and retries 503 with SAME commandId & projectId.
    await app.press("id:toggle-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.type("id:add-project-path", "/srv/lab/app");
    await app.waitFor("id:add-project-same-name-hint");
    await app.press("id:add-project-submit");
    await app.waitFor("id:add-project-retry");
    expect(app.value("id:add-project-path")).toBe("/srv/lab/app");

    await app.press("id:add-project-retry");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    const firstPair = recorded.filter((r) => r.command.type === "projectCreate");
    expect(firstPair).toHaveLength(2);
    expect(firstPair[0]!.env).toBe("alpha");
    expect(firstPair[1]!.command.commandId).toBe(firstPair[0]!.command.commandId);
    expect(firstPair[1]!.command.projectId).toBe(firstPair[0]!.command.projectId);

    // Explicit rejection receipt must mint a FRESH commandId & projectId on retry.
    failMode = "reject";
    await app.press("id:toggle-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.type("id:add-project-path", "/srv/lab/fresh");
    await app.press("id:add-project-submit");
    await app.waitFor("id:add-project-retry");
    expect(app.texts().some((t) => t.includes("workspace path missing"))).toBe(true);

    await app.press("id:add-project-retry");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    const secondPair = recorded
      .filter((r) => r.command.type === "projectCreate")
      .slice(2);
    expect(secondPair).toHaveLength(2);
    expect(secondPair[1]!.command.commandId).not.toBe(secondPair[0]!.command.commandId);
    expect(secondPair[1]!.command.projectId).not.toBe(secondPair[0]!.command.projectId);
  } finally {
    app.dispose();
  }
});

test("scratch tab previews slug, retries without losing name, detects reuse, and clears incompatible scope", async () => {
  const recorded: RecordedCommand[] = [];
  let failScratch = true;
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded, {
      onScratch: (env, body) => {
        if (env === "beta" && failScratch) {
          failScratch = false;
          return {
            status: 500,
            body: { code: "internal", message: "disk full", retryable: true },
          };
        }
        expect(env).toBe("beta");
        expect(body.name).toBe("Quick Notes");
        return null;
      },
    }),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Select Beta first so dialog defaults to Beta.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-project-proj-b1");
    await app.press("id:sidebar-scope-project-proj-b1");
    await app.waitUntil(() => app.texts().includes("sel:env-beta:proj-b1:none"));

    await app.press("id:sidebar-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.press("id:add-project-tab-scratch");
    await app.waitFor("id:add-project-scratch-name");
    await app.type("id:add-project-scratch-name", "Quick Notes");
    expect(app.texts()).toContain("Server folder: scratch/quick-notes");

    await app.press("id:add-project-scratch-submit");
    await app.waitFor("id:add-project-retry");
    expect(app.value("id:add-project-scratch-name")).toBe("Quick Notes");
    expect(app.texts().some((t) => t.includes("disk full"))).toBe(true);

    await app.press("id:add-project-retry");
    await app.waitFor("id:add-project-dialog", { state: "gone" });
    await app.waitUntil(() => app.texts().includes("sel:env-beta:proj-beta-scratch-quick-notes:none"));
    expect(app.shows("id:sidebar-scope-clear")).toBe(false);

    // Sync Beta store with the created scratch project, then verify reuse hint.
    await app.press("id:fixture-sync-beta-scratch");
    await app.press("id:sidebar-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.press("id:add-project-tab-scratch");
    await app.waitFor("id:add-project-scratch-name");
    await app.type("id:add-project-scratch-name", "Quick Notes");
    await app.waitFor("id:add-project-scratch-reuse-hint");
    expect(app.texts()).toContain("Open scratch project");
  } finally {
    app.dispose();
  }
});

test("restores keyboard focus on Escape and routes new threads to exact (env, project)", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
    network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));

    // Open dialog from header '+' -> empty Enter validates -> Escape restores focus to header '+'!
    await app.press("id:sidebar-add-project");
    await app.waitFor("id:add-project-dialog");
    await app.keyboard.press("Enter");
    await app.waitUntil(() =>
      app.texts().includes("Enter a workspace directory path."),
    );
    await app.keyboard.press("Escape");
    await app.waitFor("id:add-project-dialog", { state: "gone" });

    // Confirm focus returned straight to sidebar-add-project: Enter reopens dialog.
    await app.keyboard.press("Enter");
    await app.waitFor("id:add-project-dialog");
    await app.keyboard.press("Escape");
    await app.waitFor("id:add-project-dialog", { state: "gone" });

    // Select Alpha's second same-name project (proj-a2) via scope popover, then create global thread.
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-project-proj-a2");
    await app.press("id:sidebar-scope-project-proj-a2");
    await app.waitUntil(() => app.texts().includes("sel:env-alpha:proj-a2:none"));
    await app.press("id:sidebar-new-thread");
    await app.waitUntil(() => recorded.length === 1);
    expect(recorded[0]!.env).toBe("alpha");
    expect(recorded[0]!.command.type).toBe("threadCreate");
    expect(recorded[0]!.command.projectId).toBe("proj-a2");
    expect(recorded[0]!.command.workspaceMode).toBe("shared");

    // Clear scope, then Tab from sidebar-search -> scope -> new-thread -> env '+' -> project-proj-a1 -> new-thread -> new-worktree-thread, and press Enter.
    await app.press("id:sidebar-scope-clear");
    await app.type("id:sidebar-search", "");
    for (let i = 0; i < 6; i += 1) {
      await app.keyboard.press("Tab");
    }
    await app.keyboard.press("Enter");
    await app.waitFor("id:worktree-base-more");
    await app.keyboard.press("Escape");
    await app.waitFor("id:worktree-base-dialog", { state: "gone" });
    expect(recorded.length).toBe(1);
    await app.press("id:new-worktree-thread-proj-a1");
    await app.waitFor("id:worktree-base-more");
    await app.waitFor("id:worktree-repository-api");
    expect(app.shows("id:worktree-repository-empty")).toBe(false);
    await app.press("id:worktree-repository-api");
    await app.press("id:worktree-base-more");
    await app.waitFor("id:worktree-base-refs/remotes/origin/topic");
    await app.press("id:worktree-base-refs/remotes/origin/topic");
    await app.type("id:worktree-new-branch", "@{-1}");
    await app.waitFor("id:worktree-branch-error");
    expect(recorded.length).toBe(1);
    await app.keyboard.press("mod+a");
    await app.type("id:worktree-new-branch", " feature/login ");
    await app.waitFor("id:worktree-branch-error", { state: "gone" });
    await app.press("id:worktree-base-create");
    await app.waitUntil(() => recorded.length === 2, { timeout: 2000 });
    expect(recorded[1]!.command.worktreeRepositories).toEqual(["packages/web"]);
    expect(recorded[1]!.command.worktreeBranch).toEqual({kind: "new", name: "feature/login"});
    expect(recorded[1]!.command.worktreeBaseRef).toBe("refs/remotes/origin/topic");
    expect(recorded[1]!.env).toBe("alpha");
    expect(recorded[1]!.command.projectId).toBe("proj-a1");
    expect(recorded[1]!.command.workspaceMode).toBe("worktree");

    // Scope to Beta's proj-b1 and verify global New thread routes to exact (env-beta, proj-b1).
    await app.press("id:sidebar-project-scope");
    await app.waitFor("id:sidebar-scope-project-proj-b1");
    await app.press("id:sidebar-scope-project-proj-b1");
    await app.waitUntil(() => app.texts().includes("sel:env-beta:proj-b1:none"));
    await app.press("id:sidebar-new-thread");
    await app.waitUntil(() => recorded.length === 3);
    expect(recorded[2]!.env).toBe("beta");
    expect(recorded[2]!.command.projectId).toBe("proj-b1");
    expect(recorded[2]!.command.workspaceMode).toBe("shared");

    // Offline warning appears when selected environment disconnects.
    await app.press("id:fixture-beta-offline");
    await app.press("id:sidebar-add-project");
    await app.waitFor("id:add-project-env-offline-note");
  } finally {
    app.dispose();
  }
});

test("plain projects with nine committed repositories require an explicit choice", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux", width: 1120, height: 760,
    network: {
      ...makeNetwork(recorded),
      "GET http://127.0.0.1:7371/api/projects/proj-a1/folders/scan": () => ({
        status: 200,
        body: {
          workspaceRoot: "/srv/work/app", isGitRepository: false, codeWorkspaceFile: null,
          folders: Array.from({length: 9}, (_, i) => ({
            path: "/srv/work/app/pkg/repo" + i, name: "repo" + i,
            isGitRepository: true, hasCommits: true, source: "child",
          })),
        },
      }),
      "GET http://127.0.0.1:7371/api/projects/proj-a1/vcs/branches*": () => ({
        status: 200,
        body: {isRepo: false, hasPrimaryRemote: false, totalCount: 0, branches: [], hasMore: false},
      }),
    },
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:project-proj-a1");
    await app.press("id:sidebar-menu-project-new-worktree");
    await app.waitFor("id:worktree-repositories-filter");
    expect(app.texts().some(t => t.includes("0/9"))).toBe(true);
    expect(app.shows("id:worktree-base-head")).toBe(false);
    await app.type("id:worktree-repositories-filter", "REPO8");
    await app.waitUntil(() => !app.shows("id:worktree-repository-pkg/repo1"));
    await app.press("id:worktree-repository-pkg/repo8");
    await app.press("id:worktree-base-create");
    await app.waitUntil(() => recorded.length === 1);
    expect(recorded[0]!.command.worktreeRepositories).toEqual(["pkg/repo8"]);
    expect(recorded[0]!.command.worktreeBranch).toBe(undefined);
    expect(recorded[0]!.command.worktreeBaseRef).toBe(undefined);
  } finally {
    app.dispose();
  }
});

test("worktree creation pins the last resolved PR and excludes branch and nested repositories", async () => {
  const recorded: RecordedCommand[] = [];
  const queries: string[] = [];
  const url = "https://github.example.invalid/team/project/pull/9";
  const sha = "abcdef12".repeat(5);
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux", width: 1120, height: 760,
    network: {
      ...makeNetwork(recorded),
      "GET http://127.0.0.1:7371/api/projects/proj-a1/pull-request*": (req: { url: string }) => {
        queries.push(req.url);
        return { status: 200, body: {
          number: 9, url, title: "From fork", headBranch: "topic", state: "open",
          headSha: queries.length === 1 ? undefined : sha,
          headRepositoryNameWithOwner: "dev/repo", isCrossRepository: true,
        } };
      },
    },
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:project-proj-a1");
    await app.press("id:sidebar-menu-project-new-worktree");
    await app.waitFor("id:worktree-base-refs/heads/origin/topic");
    await app.press("id:worktree-base-refs/heads/origin/topic");
    await app.press("id:worktree-pr-toggle");
    await app.type("id:worktree-pr-reference", "#9");
    await app.waitFor("id:worktree-pr-error");
    expect(recorded.length).toBe(0);
    expect(queries[0]!.includes("reference=%239")).toBe(true);
    await app.press("id:worktree-pr-retry");
    await app.waitFor("id:worktree-pr-preview");
    expect(app.texts().some(t => t.includes("dev/repo"))).toBe(true);
    await app.press("id:worktree-pr-toggle");
    await app.waitFor("id:worktree-repository-api");
    await app.press("id:worktree-pr-toggle");
    await app.waitFor("id:worktree-pr-preview");
    await app.type("id:worktree-new-branch", "review/9");
    await app.press("id:worktree-base-create");
    await app.waitUntil(() => recorded.length === 1);
    expect(recorded[0]!.command.worktreePullRequest).toEqual({ url, headSha: sha });
    expect(recorded[0]!.command.worktreeBranch).toEqual({kind: "new", name: "review/9"});
    expect(recorded[0]!.command.worktreeBaseRef).toBe(undefined);
    expect(recorded[0]!.command.worktreeRepositories).toBe(undefined);
  } finally {
    app.dispose();
  }
});

test("checkout pins only an unoccupied local branch and never combines a new name or child repositories", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux", width: 1120, height: 760, network: makeNetwork(recorded),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:project-proj-a1");
    await app.press("id:sidebar-menu-project-new-worktree");
    await app.waitFor("id:worktree-repository-api");
    await app.press("id:worktree-base-refs/heads/origin/topic");
    const action = "id:worktree-checkout-existing";
    expect(app.shows(action)).toBe(false);
    await app.press("id:worktree-repository-api");
    await app.press("id:worktree-repository-packages/web");
    await app.waitFor(action);
    await app.press("id:worktree-base-more");
    await app.press("id:worktree-base-refs/remotes/origin/topic");
    expect(app.shows(action)).toBe(false);
    await app.press("id:worktree-base-refs/heads/origin/topic");
    await app.type("id:worktree-new-branch", "other");
    expect(app.shows(action)).toBe(false);
    await app.keyboard.press("mod+a");
    await app.keyboard.press("Backspace");
    await app.waitFor(action);
    await app.press(action);
    await app.waitUntil(() => recorded.length === 1);
    const { command } = recorded[0]!;
    expect(command.worktreeBranch).toEqual({kind: "existing", name: "origin/topic", headSha: "a".repeat(40)});
    expect(command.worktreeBaseRef).toBe(undefined);
    expect(command.worktreeRepositories).toBe(undefined);
    expect(command.worktreePullRequest).toBe(undefined);
  } finally {
    app.dispose();
  }
});

test("a moved local branch requires a fresh selection and cannot fall back to a new branch", async () => {
  const recorded: RecordedCommand[] = [];
  let revision = 1;
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux", width: 1120, height: 760,
    network: {
      ...makeNetwork(recorded, {
        onDispatch: (_env, command) => recorded.length !== 1 ? null : {
          status: 200,
          body: {
            commandId: command.commandId, aggregateKind: "thread", aggregateId: command.threadId,
            commandType: "threadCreate", acceptedAt: "2026-12-23T00:00:00Z",
            resultSequence: 1, status: "rejected", error: "The selected branch moved.",
          },
        },
      }),
      "GET http://127.0.0.1:7371/api/projects/proj-a1/vcs/branches*": () => ({
        status: 200, body: {
          isRepo: true, current: "main", hasPrimaryRemote: true, refsRevision: revision,
          branches: [
            { name: "main", current: true, isDefault: true, headSha: "c".repeat(40) },
            { name: "held", current: false, worktreePath: "/srv/other", headSha: "a".repeat(40) },
            { name: "local", current: false, headSha: String(revision).repeat(40) },
          ],
        },
      }),
    },
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:project-proj-a1");
    await app.press("id:sidebar-menu-project-new-worktree");
    await app.waitFor("id:worktree-repository-api");
    await app.press("id:worktree-repository-api");
    await app.press("id:worktree-repository-packages/web");
    const checkout = "id:worktree-checkout-existing";
    for (const ref of ["main", "held"]) {
      await app.press("id:worktree-base-refs/heads/" + ref);
      expect(app.shows(checkout)).toBe(false);
    }
    await app.press("id:worktree-base-refs/heads/local");
    revision = 2;
    await app.press(checkout);
    await app.waitFor("id:worktree-refresh-existing");
    expect(app.shows(checkout)).toBe(false);
    expect(app.enabled("id:worktree-base-create")).toBe(false);
    await app.press("id:worktree-refresh-existing");
    await app.waitFor("id:worktree-base-refs/heads/local");
    expect(app.shows(checkout)).toBe(false);
    await app.press("id:worktree-base-refs/heads/local");
    await app.press(checkout);
    await app.waitFor("id:worktree-base-dialog", {state: "gone"});
    expect(recorded.map(({command}) => command.worktreeBranch)).toEqual([
      {kind: "existing", name: "local", headSha: "1".repeat(40)},
      {kind: "existing", name: "local", headSha: "2".repeat(40)},
    ]);
  } finally {
    app.dispose();
  }
});

test("retry after an unconfirmed worktree creation repeats the exact same command", async () => {
  const recorded: RecordedCommand[] = [];
  const app = await open("./addProjectDialog.fixture.tsx", {
    platform: "linux", width: 1120, height: 760,
    network: makeNetwork(recorded, {
      onDispatch: () => recorded.length === 1
        ? { status: 503, body: { code: "unavailable", message: "Server busy", retryable: true } }
        : null,
    }),
  });
  try {
    await app.waitUntil(() => app.texts().includes("ready"));
    await app.rightClick("id:project-proj-a1");
    await app.press("id:sidebar-menu-project-new-worktree");
    await app.waitFor("id:worktree-repository-api");
    await app.press("id:worktree-repository-api");
    await app.press("id:worktree-repository-packages/web");
    await app.press("id:worktree-base-refs/heads/origin/topic");
    await app.press("id:worktree-checkout-existing");
    await app.waitFor("id:worktree-create-retry");
    expect(app.shows("id:worktree-base-create")).toBe(false);
    expect(app.shows("id:worktree-refresh-existing")).toBe(false);
    await app.press("id:worktree-create-retry");
    await app.waitFor("id:worktree-base-dialog", {state: "gone"});
    expect(recorded.length).toBe(2);
    expect(typeof recorded[0]!.command.commandId).toBe("string");
    expect(typeof recorded[0]!.command.threadId).toBe("string");
    expect(recorded[1]).toEqual(recorded[0]);
  } finally {
    app.dispose();
  }
});
