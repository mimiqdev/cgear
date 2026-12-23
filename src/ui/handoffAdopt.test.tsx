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

test("PR activity loads on demand, retries the same page and clears rows when tabs change", async () => {
  const discussions: string[] = [];
  const requests: string[] = [];
  let fails = true;
  const app = await open("./handoffAdopt.fixture.tsx", {
    platform: "linux",
    width: 1200,
    height: 800,
    network: {
      ...makeNetwork({ adoptHandler: () => ({ status: 403, body: {} }) }),
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request": () => ({
        status: 200,
        body: {
          branch: "feature/test", fetchedAt: "2026-12-24T00:00:00Z",
          pullRequest: {
            forge: "github", repo: "team/app", number: 31, title: "PR demo", state: "open",
            url: "https://github.com/team/app/pull/31", headBranch: "feature/test",
            baseBranch: "main", reviewState: "none", ciStatus: "none", checks: [],
            checksPassed: 0, checksFailed: 0, checksPending: 0,
          },
        },
      }),
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request/discussions*": (req: { url: string }) => {
        discussions.push(req.url);
        if (discussions.length === 1) return { status: 200, body: {
          kind: "threads", nextCursor: null, threads: [{
            id: "t1", path: "lib.rs", line: 2, side: "right", isResolved: false, isOutdated: false,
            comments: [{ id: "c1", author: "dev", text: "Note", truncated: false }],
            nextCommentsCursor: "a+/=",
          }],
        } };
        if (discussions.length === 2) return { status: 503, body: {
          code: "unavailable", message: "offline", retryable: true,
        } };
        return { status: 200, body: {
          kind: "replies", reviewThreadId: "t1", nextCursor: null,
          comments: [{ id: "c2", author: "dev", text: "Follow up", truncated: false }],
        } };
      },
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request/activity*": (req: { url: string }) => {
        requests.push(req.url);
        const more = req.url.includes("page=2");
        if (more && fails) {
          fails = false;
          return { status: 503, body: { code: "unavailable", message: "offline", retryable: true } };
        }
        const kind = req.url.includes("kind=reviews") ? "reviews" : "comments";
        return { status: 200, body: {
          kind, number: 31, headBranch: "feature/test",
          entries: kind === "reviews" ? [] : [
            { id: more ? "2" : "1", author: "dev", text: more ? "Next" : "First", truncated: false },
          ],
          nextPage: !more && kind === "comments" ? 2 : undefined,
        } };
      },
    },
  });
  try {
    await app.press("id:fixture-load-full");
    await app.waitFor("id:header-pr-link");
    await app.press("id:header-pr-link");
    await app.waitFor("id:pr-tab-comments");
    expect(app.shows("id:pr-tab-artifacts")).toBe(false);
    expect(app.shows("id:pr-head-sha")).toBe(false);
    expect(app.shows("id:pr-new-head")).toBe(false);
    expect(app.shows("id:pr-source-repository")).toBe(false);
    expect(requests.length).toBe(0);
    await app.press("id:pr-tab-comments");
    await app.waitFor("id:pr-activity-1");
    expect(requests[0]!.includes("headBranch=feature%2Ftest")).toBe(true);
    await app.press("id:pr-activity-more");
    await app.waitUntil(() => app.texts().includes("Retry"));
    expect(app.shows("id:pr-activity-1")).toBe(true);
    await app.press("id:pr-activity-more");
    await app.waitFor("id:pr-activity-2");
    expect(requests[1]).toBe(requests[2]);
    await app.press("id:pr-tab-reviews");
    await app.waitUntil(() => app.texts().includes("No reviews yet."));
    expect(app.shows("id:pr-activity-1")).toBe(false);
    expect(discussions.length).toBe(0);
    await app.press("id:pr-tab-threads");
    await app.waitFor("id:pr-replies-more-t1");
    await app.press("id:pr-replies-more-t1");
    await app.waitUntil(() => app.texts().includes("Retry"));
    expect(app.shows("id:pr-reply-c1")).toBe(true);
    await app.press("id:pr-threads-more");
    await app.waitFor("id:pr-reply-c2");
    expect(discussions[1]!.includes("after=a%2B%2F%3D")).toBe(true);
    expect(discussions[1]).toBe(discussions[2]);
    expect(app.shows("id:pr-replies-more-t1")).toBe(false);
    await app.press("id:pr-tab-checks");
    await app.waitUntil(() => app.texts().includes("No checks reported."));
  } finally {
    app.dispose();
  }
});

test("PR review fast-forward pins both commits and leaves a refused checkout retryable", async () => {
  const localSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const url = "https://github.com/team/app/pull/31";
  const posts: unknown[] = [];
  const snapshot = () => ({
    status: 200,
    body: {
      branch: "review/31", reviewLocalSha: posts.length > 1 ? headSha : localSha,
      fetchedAt: "2026-12-24T00:00:00Z",
      pullRequest: {
        forge: "github", repo: "team/app", number: 31, title: "PR demo", state: "open",
        url, headSha, headBranch: "fork", baseBranch: "main", checks: [],
        checksPassed: 0, checksFailed: 0, checksPending: 0,
      },
    },
  });
  const app = await open("./handoffAdopt.fixture.tsx", {
    platform: "linux", width: 1200, height: 800,
    network: {
      ...makeNetwork({ adoptHandler: () => ({ status: 403, body: {} }) }),
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request/activity*": (req: { url: string }) => {
        if (!req.url.includes("kind=artifacts") || !req.url.includes("headSha=" + headSha)) return { status: 400, body: {} };
        return { status: 200, body: {
          number: 31, kind: "artifacts", headBranch: "fork", entries: [{
            id: "9", author: "tester", artifact: { name: "Build report", artifactType: "embedded_html", commitSha: headSha },
            text: "<b>source</b>", truncated: false,
          }],
        } };
      },
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request": snapshot,
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request?refresh=true": snapshot,
      "POST http://127.0.0.1:7320/api/threads/t-fenced/pull-request/fast-forward": (req: { body?: string | null }) => {
        posts.push(parseStubBody(req.body));
        return posts.length === 1
          ? { status: 409, body: { code: "review_not_updated", message: "Local edits" } }
          : { status: 200, body: { ok: true } };
      },
    },
  });
  try {
    await app.press("id:fixture-load-full");
    await app.waitFor("id:header-pr-link");
    await app.press("id:header-pr-link");
    await app.waitFor("id:pr-tab-artifacts");
    await app.press("id:pr-tab-artifacts");
    await app.waitFor("id:pr-artifact-toggle-9");
    expect(app.texts().includes("<b>source</b>")).toBe(false);
    await app.press("id:pr-artifact-toggle-9");
    await app.waitFor("id:pr-artifact-preview-9");
    await app.press("id:pr-artifact-source-9");
    await app.waitUntil(() => app.texts().includes("<b>source</b>"));
    await app.press("id:pr-tab-checks");
    await app.waitFor("id:pr-fast-forward");
    expect(posts).toHaveLength(0);
    await app.press("id:pr-fast-forward");
    await app.waitUntil(() => app.texts().some(t => t.includes("Local edits")));
    expect(posts[0]).toEqual({ branch: "review/31", localSha, target: { headSha, url } });
    await app.press("id:pr-fast-forward");
    await app.waitFor("id:pr-fast-forward", { state: "gone" });
    expect(app.texts().includes("Worktree at PR head")).toBe(true);
    expect(posts).toHaveLength(2);
  } finally {
    app.dispose();
  }
});

test("Forgejo commit statuses expose task summaries without guessing a workflow or job", async () => {
  const app = await open("./handoffAdopt.fixture.tsx", {
    platform: "linux", width: 1200, height: 800,
    network: {
      ...makeNetwork({ adoptHandler: () => ({ status: 403, body: {} }) }),
      "GET http://127.0.0.1:7320/api/threads/t-fenced/pull-request": () => ({
        status: 200,
        body: {
          branch: "feature/test", fetchedAt: "2026-12-24T00:00:00Z",
          pullRequest: {
            forge: "forgejo", repo: "team/app", number: 31, title: "PR demo", state: "open",
            url: "https://codeberg.org/team/app/pulls/31", headBranch: "feature/test",
            baseBranch: "main", headSha: "a".repeat(40), ciStatus: "failing",
            checks: [{ name: "test workflow", status: "failing", detailsUrl: "https://codeberg.org/team/app/actions/runs/77" }],
            checksPassed: 0, checksFailed: 1, checksPending: 0,
          },
        },
      }),
    },
  });
  try {
    await app.press("id:fixture-load-full");
    await app.waitFor("id:header-pr-link");
    await app.press("id:header-pr-link");
    await app.waitUntil(() => app.texts().includes("test workflow"));
    expect(app.texts().includes("View CI tasks")).toBe(true);
    expect(app.texts().includes("Logs")).toBe(false);
    expect(app.shows("id:pr-rerun-ci")).toBe(false);
    expect(app.shows("id:pr-tab-artifacts")).toBe(false);
    expect(app.shows("id:pr-tab-threads")).toBe(false);
  } finally {
    app.dispose();
  }
});
