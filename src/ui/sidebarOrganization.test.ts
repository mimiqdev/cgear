import { expect, test } from "nsh/test";

import type { EnvironmentId, ProjectId, ProjectShell, ThreadShell } from "../contracts";
import {
  buildCrossGroupSameTitleHints,
  buildGroupedThreadRows,
  buildSidebarProjectGroups,
  buildSidebarThreadRows,
  ensureManualOrderSeeded,
  loadSidebarOrganizationPreferences,
  makeSidebarProjectEntry,
  moveProjectInOrder,
  projectIdentityKey,
  reorderManualProjectOrder,
  safeDomToken,
  saveSidebarOrganizationPreferences,
  SIDEBAR_ORGANIZATION_STORAGE_KEY,
  sortSidebarProjectEntries,
  threadIdentityKey,
  withProjectGroupingOverride,
  type WebStorageLike,
} from "./sidebarOrganization";

function makeMemoryStorage(initial?: Record<string, string>): WebStorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function makeProject(
  id: ProjectId,
  title: string,
  workspaceRoot: string,
  createdAt = "2026-12-20T00:00:00Z",
  updatedAt = createdAt,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt,
    updatedAt,
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: ProjectId,
  title: string,
  options?: {
    createdAt?: string;
    updatedAt?: string;
    pinnedAt?: string;
    archivedAt?: string | null;
    parentThreadId?: string | null;
    relationshipToParent?: ThreadShell["lineage"]["relationshipToParent"];
    status?: ThreadShell["status"];
    branch?: string;
    preview?: string | null;
  },
): ThreadShell {
  const createdAt = options?.createdAt ?? "2026-12-20T00:00:00Z";
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: options?.parentThreadId ?? null,
      relationshipToParent: options?.relationshipToParent ?? null,
      rootThreadId: options?.parentThreadId ?? id,
    },
    status: options?.status ?? "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: options?.preview ?? null,
    createdAt,
    updatedAt: options?.updatedAt ?? createdAt,
    archivedAt: options?.archivedAt ?? null,
    ...(options?.pinnedAt !== undefined ? { pinnedAt: options.pinnedAt } : {}),
    ...(options?.branch !== undefined
      ? { workspace: { mode: "worktree", backend: "git-worktree", rootPath: "/repo", branch: options.branch } }
      : {}),
  };
}

test("identity keys isolate delimiter collisions, duplicate names, and duplicate paths", () => {
  expect(projectIdentityKey("a:b", "c")).not.toBe(projectIdentityKey("a", "b:c"));
  expect(projectIdentityKey("env-1", "proj-a1")).not.toBe(projectIdentityKey("env-1", "proj-a2"));
  expect(threadIdentityKey("env:1", "t")).not.toBe(threadIdentityKey("env", "1:t"));
  expect(safeDomToken(projectIdentityKey("env-1", "proj-a1"))).not.toBe(
    safeDomToken(projectIdentityKey("env-1", "proj-a2")),
  );
});

test("organization preferences persist, sanitize corrupt data, and survive throwing storage", () => {
  const storage = makeMemoryStorage();
  const saved = saveSidebarOrganizationPreferences(
    {
      projectGroupingMode: "repository_path",
      projectGroupingOverrides: {
        [projectIdentityKey("env-a", "p1")]: "separate",
        "": "repository_path",
      },
      projectSortOrder: "manual",
      manualProjectOrder: ["k2", "", "k1", "k2"],
      collapsedGroups: { "path:/srv/app": true, "path:/srv/other": false },
    },
    storage,
  );
  expect(saved).toBe(true);

  const loaded = loadSidebarOrganizationPreferences(storage);
  expect(loaded.projectGroupingMode).toBe("repository_path");
  expect(loaded.projectSortOrder).toBe("manual");
  expect(loaded.manualProjectOrder).toEqual(["k2", "k1"]);
  expect(loaded.projectGroupingOverrides).toEqual({
    [projectIdentityKey("env-a", "p1")]: "separate",
  });
  expect(loaded.collapsedGroups).toEqual({ "path:/srv/app": true });

  const corrupt = makeMemoryStorage({
    [SIDEBAR_ORGANIZATION_STORAGE_KEY]: "{not-json",
  });
  expect(loadSidebarOrganizationPreferences(corrupt)).toEqual({
    projectGroupingMode: "separate",
    projectGroupingOverrides: {},
    projectSortOrder: "updated_at",
    manualProjectOrder: [],
    collapsedGroups: {},
  });

  const invalidFields = makeMemoryStorage({
    [SIDEBAR_ORGANIZATION_STORAGE_KEY]: JSON.stringify({
      projectGroupingMode: "bogus",
      projectSortOrder: "alphabetical",
      projectGroupingOverrides: { k: "invalid" },
      manualProjectOrder: [123, "", "ok"],
      collapsedGroups: { g: "yes" },
    }),
  });
  expect(loadSidebarOrganizationPreferences(invalidFields)).toEqual({
    projectGroupingMode: "separate",
    projectGroupingOverrides: {},
    projectSortOrder: "updated_at",
    manualProjectOrder: ["ok"],
    collapsedGroups: {},
  });

  const throwing: WebStorageLike = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("quota");
    },
  };
  expect(loadSidebarOrganizationPreferences(throwing).projectGroupingMode).toBe("separate");
  expect(
    saveSidebarOrganizationPreferences(loaded, throwing),
  ).toBe(false);
});

test("grouping by path merges identical paths across environments without merging same-name different paths", () => {
  const alphaWork = makeSidebarProjectEntry(
    "env-alpha",
    "Alpha",
    "connected",
    makeProject("proj-a1", "app", "/srv/work/app/"),
  );
  const alphaPersonal = makeSidebarProjectEntry(
    "env-alpha",
    "Alpha",
    "connected",
    makeProject("proj-a2", "app", "/srv/personal/app"),
  );
  const betaWork = makeSidebarProjectEntry(
    "env-beta",
    "Beta",
    "connected",
    makeProject("proj-b1", "app", "/srv/work/app"),
  );

  const grouped = buildSidebarProjectGroups({
    entries: [alphaWork, alphaPersonal, betaWork],
    threadsByEnv: new Map(),
    preferences: {
      projectGroupingMode: "repository_path",
      projectGroupingOverrides: {},
      projectSortOrder: "updated_at",
      manualProjectOrder: [],
    },
    activeEnvironmentId: "env-alpha",
  });

  expect(grouped).toHaveLength(2);
  const workGroup = grouped.find((g) => g.groupKey === "path:/srv/work/app")!;
  const personalGroup = grouped.find((g) => g.groupKey === "path:/srv/personal/app")!;
  expect(workGroup.members.map((m) => m.identityKey)).toEqual([
    alphaWork.identityKey,
    betaWork.identityKey,
  ]);
  expect(workGroup.spansEnvironments).toBe(true);
  expect(workGroup.pathHint).toBe("work/app");
  expect(personalGroup.members.map((m) => m.identityKey)).toEqual([alphaPersonal.identityKey]);
  expect(personalGroup.spansEnvironments).toBe(false);
  expect(personalGroup.pathHint).toBe("personal/app");

  // Per-project override splits Beta out cleanly while leaving Alpha grouped.
  const overridden = withProjectGroupingOverride({}, betaWork.identityKey, "separate");
  const split = buildSidebarProjectGroups({
    entries: [alphaWork, alphaPersonal, betaWork],
    threadsByEnv: new Map(),
    preferences: {
      projectGroupingMode: "repository_path",
      projectGroupingOverrides: overridden,
      projectSortOrder: "updated_at",
      manualProjectOrder: [],
    },
    activeEnvironmentId: "env-alpha",
  });
  expect(split).toHaveLength(3);
  const betaStandalone = split.find((g) => g.representative.identityKey === betaWork.identityKey)!;
  expect(betaStandalone.hasOverride).toBe(true);
  expect(betaStandalone.effectiveGroupingMode).toBe("separate");
  // Same-path split groups include environment name in pathHint.
  expect(betaStandalone.pathHint).toContain("Beta");
  expect(
    split.find((g) => g.groupKey === "path:/srv/work/app")!.pathHint,
  ).toContain("Alpha");

  // Inherit removes the override.
  expect(withProjectGroupingOverride(overridden, betaWork.identityKey, "inherit")).toEqual({});

  // Repository mode stays isolated until `repositoryIdentity` is provided.
  const repoWithoutId = buildSidebarProjectGroups({
    entries: [alphaWork, betaWork],
    threadsByEnv: new Map(),
    preferences: {
      projectGroupingMode: "repository",
      projectGroupingOverrides: {},
      projectSortOrder: "updated_at",
      manualProjectOrder: [],
    },
    activeEnvironmentId: "env-alpha",
  });
  expect(repoWithoutId).toHaveLength(2);

  const repoWithId = buildSidebarProjectGroups({
    entries: [alphaWork, betaWork],
    threadsByEnv: new Map(),
    preferences: {
      projectGroupingMode: "repository",
      projectGroupingOverrides: {},
      projectSortOrder: "updated_at",
      manualProjectOrder: [],
    },
    activeEnvironmentId: "env-alpha",
    repositoryIdentityByProjectKey: new Map([
      [alphaWork.identityKey, "github.com/org/app"],
      [betaWork.identityKey, "github.com/org/app"],
    ]),
  });
  expect(repoWithId).toHaveLength(1);
  expect(repoWithId[0]!.groupKey).toBe("repo:github.com/org/app");
});

test("same-env duplicate paths with shared id prefix receive collision-free hints", () => {
  const first = makeSidebarProjectEntry(
    "env-alpha",
    "Alpha",
    "connected",
    makeProject("proj-a1", "app", "/srv/work/app"),
  );
  const second = makeSidebarProjectEntry(
    "env-alpha",
    "Alpha",
    "connected",
    makeProject("proj-a2", "app", "/srv/work/app"),
  );
  const hints = buildCrossGroupSameTitleHints([
    { groupKey: first.identityKey, displayName: "app", representative: first, spansEnvironments: false },
    { groupKey: second.identityKey, displayName: "app", representative: second, spansEnvironments: false },
  ]);
  expect(hints.get(first.identityKey)?.hint).not.toBe(hints.get(second.identityKey)?.hint);
  expect(hints.get(first.identityKey)?.hint).toContain("proj-a1");
  expect(hints.get(second.identityKey)?.hint).toContain("proj-a2");
});

test("project sorting respects updated_at, created_at, and manual order with offline slot preservation", () => {
  const pOld = makeSidebarProjectEntry(
    "env-a",
    "Alpha",
    "connected",
    makeProject("p-old", "Old", "/srv/old", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"),
  );
  const pNew = makeSidebarProjectEntry(
    "env-a",
    "Alpha",
    "connected",
    makeProject("p-new", "New", "/srv/new", "2026-12-10T00:00:00Z", "2026-12-10T00:00:00Z"),
  );
  const pActive = makeSidebarProjectEntry(
    "env-a",
    "Alpha",
    "connected",
    makeProject("p-active", "Active", "/srv/active", "2026-12-05T00:00:00Z", "2026-12-05T00:00:00Z"),
  );
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    [
      "env-a",
      [
        makeThread("t-1", "p-active", "Recent chat", {
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-23T12:00:00Z",
        }),
        makeThread("t-archived", "p-old", "Old archived", {
          createdAt: "2026-12-23T15:00:00Z",
          updatedAt: "2026-12-23T15:00:00Z",
          archivedAt: "2026-12-23T16:00:00Z",
        }),
      ],
    ],
  ]);

  // updated_at ranks p-active first (ignores archived thread on p-old).
  expect(
    sortSidebarProjectEntries([pOld, pNew, pActive], threadsByEnv, "updated_at", []).map(
      (e) => e.project.id,
    ),
  ).toEqual(["p-active", "p-new", "p-old"]);

  // created_at ranks p-new first (project created Dec 10 > thread created Dec 6 > p-old Dec 1).
  expect(
    sortSidebarProjectEntries([pOld, pNew, pActive], threadsByEnv, "created_at", []).map(
      (e) => e.project.id,
    ),
  ).toEqual(["p-new", "p-active", "p-old"]);

  // Manual reorder preserves offline slot.
  const offlineKey = projectIdentityKey("env-offline", "p-offline");
  const initialOrder = [pOld.identityKey, offlineKey, pNew.identityKey, pActive.identityKey];
  const moved = reorderManualProjectOrder(
    initialOrder,
    [[pOld.identityKey], [pNew.identityKey], [pActive.identityKey]],
    2,
    0,
  );
  expect(moved).toEqual([pActive.identityKey, offlineKey, pOld.identityKey, pNew.identityKey]);

  expect(
    moveProjectInOrder(moved, [[pActive.identityKey], [pOld.identityKey]], 0, "up"),
  ).toBeNull();
  expect(
    ensureManualOrderSeeded([pOld.identityKey], [pOld.identityKey, pNew.identityKey]),
  ).toEqual([pOld.identityKey, pNew.identityKey]);
});

test("grouped thread rows keep parent/child trees isolated per environment when thread IDs collide", () => {
  const alpha = makeSidebarProjectEntry(
    "env-alpha",
    "Alpha",
    "connected",
    makeProject("proj-a1", "app", "/srv/work/app"),
  );
  const beta = makeSidebarProjectEntry(
    "env-beta",
    "Beta",
    "connected",
    makeProject("proj-b1", "app", "/srv/work/app"),
  );
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    [
      "env-alpha",
      [
        makeThread("same-id", "proj-a1", "Alpha Root", { updatedAt: "2026-12-23T02:00:00Z" }),
        makeThread("child-a", "proj-a1", "Alpha Child", {
          parentThreadId: "same-id",
          updatedAt: "2026-12-23T01:00:00Z",
        }),
      ],
    ],
    [
      "env-beta",
      [
        makeThread("same-id", "proj-b1", "Beta Root", {
          updatedAt: "2026-12-23T03:00:00Z",
          pinnedAt: "2026-12-23T03:00:00Z",
        }),
        makeThread("child-b", "proj-b1", "Beta Child", {
          parentThreadId: "same-id",
          updatedAt: "2026-12-23T02:30:00Z",
        }),
      ],
    ],
  ]);

  const rows = buildGroupedThreadRows([alpha, beta], threadsByEnv, "", "all", "app");
  expect(rows.map((r) => `${r.environmentId}:${r.thread.title}:${r.depth}`)).toEqual([
    "env-beta:Beta Root:0",
    "env-beta:Beta Child:1",
    "env-alpha:Alpha Root:0",
    "env-alpha:Alpha Child:1",
  ]);
  expect(new Set(rows.map((r) => r.threadKey)).size).toBe(4);

  // Also ensure single-project helper filters subagents and preserves pinned ordering.
  const single = buildSidebarThreadRows(
    [
      makeThread("u1", "proj-a1", "Regular", { updatedAt: "2026-12-23T05:00:00Z" }),
      makeThread("u2", "proj-a1", "Pinned", {
        updatedAt: "2026-12-20T00:00:00Z",
        pinnedAt: "2026-12-21T00:00:00Z",
      }),
      makeThread("sub", "proj-a1", "Hidden Subagent", {
        parentThreadId: "u1",
        relationshipToParent: "subagent",
      }),
    ],
    "",
    "all",
    "app",
  );
  expect(single.map((r) => r.thread.id)).toEqual(["u2", "u1"]);
});

test("settled threads follow active rows and can be filtered separately", () => {
  const settled: ThreadShell = {
    ...makeThread("recent", "p", "Done", { updatedAt: "2026-12-23T05:00:00Z" }),
    settledOverride: "settled",
    settledAt: "2026-12-23T05:00:00Z",
  };
  const threads = [
    settled,
    makeThread("active", "p", "Working"),
    { ...settled, id: "archived", archivedAt: "2026-12-24T01:00:00Z" },
  ];
  const ids = (filter: "all" | "settled") =>
    buildSidebarThreadRows(threads, "", filter, "app").map(row => row.thread.id);
  expect(ids("all")).toEqual(["active", "recent"]);
  expect(ids("settled")).toEqual(["recent"]);
});
