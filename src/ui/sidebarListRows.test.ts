import { expect, test } from "nsh/test";
import type { EnvironmentId, ProjectId, ProjectShell, ThreadId, ThreadShell } from "../contracts";
import {
  buildSidebarListRows,
  type BuildSidebarListRowsInput,
  type SidebarListEnvironmentInput,
} from "./sidebarListRows";
import {
  buildSidebarProjectGroups,
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  makeSidebarProjectEntry,
  projectIdentityKey,
  threadIdentityKey,
  type SidebarOrganizationPreferences,
} from "./sidebarOrganization";
import {
  partitionSidebarThreadSections,
  SETTLED_SHELF_PAGE_SIZE,
} from "./sidebarThreadSections";
import type { SidebarVisibleThreadEntry } from "./sidebarSelection";

function makeProject(
  id: string,
  title: string,
  workspaceRoot = `/repos/${id}`,
): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id: id as ThreadId,
    projectId: projectId as ProjectId,
    title: `Thread ${id}`,
    status: "idle",
    pinnedAt: null,
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestMessagePreview: null,
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    interactionMode: "default",
    runtimeMode: "approval-required",
    providerInstanceId: "pi",
    modelId: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id as ThreadId,
    },
    workspace: { mode: "shared", branch: "main", worktreePath: null },
    unreadCount: 0,
    ...overrides,
  } as ThreadShell;
}

function assertUniqueKeys(rows: readonly { readonly key: string }[]): void {
  const seen = new Set<string>();
  for (const row of rows) {
    expect(seen.has(row.key)).toBe(false);
    seen.add(row.key);
  }
}

function makeEnvInput(
  id: string,
  displayName: string,
  projects: readonly ProjectShell[],
  overrides: Partial<SidebarListEnvironmentInput> = {},
): SidebarListEnvironmentInput {
  return {
    environmentId: id as EnvironmentId,
    displayName,
    hostPort: "127.0.0.1:7319",
    connectionState: "connected",
    isActiveEnvironment: true,
    projects,
    ...overrides,
  };
}

function baseInput(
  overrides: Partial<BuildSidebarListRowsInput> = {},
): BuildSidebarListRowsInput {
  const project = makeProject("p1", "Alpha");
  const env = makeEnvInput("env1", "Local", [project]);
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    ["env1" as EnvironmentId, []],
  ]);
  const unifiedSections = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env.environmentId,
        environmentName: env.displayName,
        projects: env.projects,
        threads: threadsByEnv.get(env.environmentId) ?? [],
      },
    ],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
  });
  return {
    environments: [env],
    visibleEnvironments: [env],
    allProjectCount: 1,
    isUnifiedMode: true,
    orgPrefs: DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    searchQuery: "",
    threadFilter: "all",
    scopedProject: null,
    showProjectBadge: true,
    hasNewThreadTarget: true,
    defaultEnvId: env.environmentId,
    unifiedSections,
    unifiedSnoozedExpanded: false,
    unifiedSettledExpanded: false,
    visibleProjectGroups: [],
    visibleGroupKeyRows: [],
    threadsByEnv,
    collapsedProjects: {},
    snoozedKeys: new Set(),
    showBottomSnoozedShelf: false,
    bottomSnoozedExpanded: false,
    snoozedShelfEntries: [],
    ...overrides,
  };
}

test("returns empty_no_server when no environments are paired", () => {
  const rows = buildSidebarListRows(
    baseInput({ environments: [], visibleEnvironments: [], allProjectCount: 0 }),
  );
  expect(rows.map((r) => r.kind)).toEqual(["empty_no_server"]);
  assertUniqueKeys(rows);
});

test("unified mode renders empty_projects when paired server has no projects", () => {
  const env = makeEnvInput("env1", "Local", []);
  const rows = buildSidebarListRows(
    baseInput({
      environments: [env],
      visibleEnvironments: [env],
      allProjectCount: 0,
      isUnifiedMode: true,
    }),
  );
  expect(rows.map((r) => r.kind)).toEqual(["empty_projects"]);
  if (rows[0]?.kind === "empty_projects") {
    expect(rows[0].loading).toBe(false);
    expect(rows[0].canAddProject).toBe(true);
  }
  assertUniqueKeys(rows);
});

test("connected environment awaiting initial shell snapshot shows loading state instead of No projects yet", () => {
  const unhydratedEnv = { ...makeEnvInput("env1", "Local", []), shellHydrated: false };
  const unifiedRows = buildSidebarListRows(
    baseInput({
      environments: [unhydratedEnv],
      visibleEnvironments: [unhydratedEnv],
      allProjectCount: 0,
      isUnifiedMode: true,
    }),
  );
  expect(unifiedRows[0]?.kind).toBe("empty_projects");
  if (unifiedRows[0]?.kind === "empty_projects") {
    expect(unifiedRows[0].loading).toBe(true);
    expect(unifiedRows[0].canAddProject).toBe(false);
  }

  const separateRows = buildSidebarListRows(
    baseInput({
      environments: [unhydratedEnv],
      visibleEnvironments: [unhydratedEnv],
      allProjectCount: 0,
      isUnifiedMode: false,
    }),
  );
  const emptyRow = separateRows.find((r) => r.kind === "empty_state");
  expect(emptyRow?.kind).toBe("empty_state");
  if (emptyRow?.kind === "empty_state") {
    expect(emptyRow.title).toBe("Loading workspace…");
    expect(emptyRow.showSingleEnvAddProject).toBe(false);
  }
  assertUniqueKeys(separateRows);
});

test("unified mode flattens pinned, active, collapsible snoozed, and paginated settled sections", () => {
  const p1 = makeProject("p1", "Alpha");
  const env = makeEnvInput("env1", "Local", [p1]);
  const pinned = makeThread("pin1", "p1", { pinnedAt: "2026-01-03T00:00:00Z" });
  const active = makeThread("act1", "p1");
  const snoozed = makeThread("snz1", "p1", { snoozedUntil: "2099-01-01T00:00:00Z" });
  const settledThreads = Array.from({ length: SETTLED_SHELF_PAGE_SIZE + 3 }, (_, i) =>
    makeThread(`set${i}`, "p1", { settledOverride: "settled" }),
  );
  const threads = [pinned, active, snoozed, ...settledThreads];
  const snoozedKeys = new Set([threadIdentityKey(env.environmentId, snoozed.id)]);
  const unifiedSections = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env.environmentId,
        environmentName: env.displayName,
        projects: env.projects,
        threads,
      },
    ],
    snoozedKeys,
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
  });

  const collapsedRows = buildSidebarListRows(
    baseInput({
      environments: [env],
      visibleEnvironments: [env],
      unifiedSections,
      snoozedKeys,
      unifiedSnoozedExpanded: false,
      unifiedSettledExpanded: false,
    }),
  );
  expect(collapsedRows.map((r) => r.kind)).toEqual([
    "section_header",
    "unified_thread",
    "section_header",
    "unified_thread",
    "collapsible_section_header",
    "collapsible_section_header",
  ]);
  assertUniqueKeys(collapsedRows);

  const expandedRows = buildSidebarListRows(
    baseInput({
      environments: [env],
      visibleEnvironments: [env],
      unifiedSections,
      snoozedKeys,
      unifiedSnoozedExpanded: true,
      unifiedSettledExpanded: true,
    }),
  );
  const kinds = expandedRows.map((r) => r.kind);
  expect(kinds.filter((k) => k === "unified_thread").length).toBe(
    1 + 1 + 1 + SETTLED_SHELF_PAGE_SIZE,
  );
  const showMore = expandedRows.find((r) => r.kind === "settled_show_more");
  expect(showMore).toEqual({
    kind: "settled_show_more",
    key: "settled:show-more",
    remainingCount: 3,
    nextBatchCount: 3,
  });
  assertUniqueKeys(expandedRows);
});

test("unified mode renders empty active state and filtered empty state", () => {
  const emptyActiveRows = buildSidebarListRows(baseInput());
  expect(emptyActiveRows.map((r) => r.kind)).toEqual(["empty_state"]);
  expect(emptyActiveRows[0]?.kind === "empty_state" ? emptyActiveRows[0].variant : null).toBe(
    "active",
  );

  const emptySearchRows = buildSidebarListRows(baseInput({ searchQuery: "nonexistent" }));
  expect(emptySearchRows[0]?.kind === "empty_state" ? emptySearchRows[0].variant : null).toBe(
    "search",
  );

  const emptyFilteredRows = buildSidebarListRows(baseInput({ threadFilter: "running" }));
  expect(emptyFilteredRows[0]?.kind === "empty_state" ? emptyFilteredRows[0].variant : null).toBe(
    "filtered",
  );
});

test("separate project mode flattens environment headers, collapsible projects, and subagent counts", () => {
  const p1 = makeProject("p1", "Alpha");
  const p2 = makeProject("p2", "Beta");
  const env1 = makeEnvInput("env1", "Primary", [p1, p2], { isActiveEnvironment: true });
  const env2 = makeEnvInput("env2", "Remote", [], {
    isActiveEnvironment: false,
    connectionState: "connected",
  });
  const parent = makeThread("t1", "p1");
  const subagent = makeThread("sub1", "p1", {
    status: "running",
    lineage: {
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
      rootThreadId: parent.id,
    },
  });
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    [env1.environmentId, [parent, subagent]],
    [env2.environmentId, []],
  ]);
  const orgPrefs: SidebarOrganizationPreferences = {
    ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    threadListMode: "projects",
    projectGroupingMode: "separate",
  };

  const rows = buildSidebarListRows(
    baseInput({
      environments: [env1, env2],
      visibleEnvironments: [env1, env2],
      allProjectCount: 2,
      isUnifiedMode: false,
      orgPrefs,
      threadsByEnv,
      collapsedProjects: { [projectIdentityKey(env1.environmentId, p2.id)]: true },
    }),
  );

  assertUniqueKeys(rows);
  const envHeaders = rows.filter((r) => r.kind === "environment_header");
  expect(envHeaders.length).toBe(2);

  const projectHeaders = rows.filter((r) => r.kind === "project_header");
  expect(projectHeaders.length).toBe(2);

  const treeThreads = rows.filter((r) => r.kind === "tree_thread");
  expect(treeThreads.length).toBe(1);
  expect(
    treeThreads[0]?.kind === "tree_thread" ? treeThreads[0].runningSubagentCount : -1,
  ).toBe(1);

  const envEmpty = rows.find(
    (r) => r.kind === "empty_state" && r.variant === "env_no_projects",
  );
  expect(envEmpty).toBeDefined();
});

test("grouped project mode emits member chips for multi-environment groups and bottom snoozed shelf", () => {
  const p1 = makeProject("p1", "Studio", "/shared/studio");
  const p2 = makeProject("p2", "Studio", "/shared/studio");
  const env1 = makeEnvInput("env1", "Laptop", [p1], { isActiveEnvironment: true });
  const env2 = makeEnvInput("env2", "Server", [p2], { isActiveEnvironment: false });
  const t1 = makeThread("t1", "p1");
  const t2 = makeThread("t2", "p2");
  const snoozed = makeThread("s1", "p1", { snoozedUntil: "2099-01-01T00:00:00Z" });
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    [env1.environmentId, [t1, snoozed]],
    [env2.environmentId, [t2]],
  ]);
  const orgPrefs: SidebarOrganizationPreferences = {
    ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    threadListMode: "projects",
    projectGroupingMode: "repository_path",
  };
  const projectEntries = [
    makeSidebarProjectEntry(env1.environmentId, env1.displayName, "connected", p1),
    makeSidebarProjectEntry(env2.environmentId, env2.displayName, "connected", p2),
  ];
  const groups = buildSidebarProjectGroups({
    entries: projectEntries,
    threadsByEnv,
    preferences: orgPrefs,
    activeEnvironmentId: env1.environmentId,
  });
  const snoozedEntry: SidebarVisibleThreadEntry = {
    key: threadIdentityKey(env1.environmentId, snoozed.id),
    domId: "env1-s1",
    environmentId: env1.environmentId,
    environmentName: env1.displayName,
    projectId: p1.id,
    scopeKey: projectIdentityKey(env1.environmentId, p1.id),
    thread: snoozed,
  };

  const rows = buildSidebarListRows(
    baseInput({
      environments: [env1, env2],
      visibleEnvironments: [env1, env2],
      allProjectCount: 2,
      isUnifiedMode: false,
      orgPrefs,
      threadsByEnv,
      visibleProjectGroups: groups,
      visibleGroupKeyRows: groups.map((g) => g.members.map((m) => m.identityKey)),
      snoozedKeys: new Set([snoozedEntry.key]),
      showBottomSnoozedShelf: true,
      bottomSnoozedExpanded: true,
      snoozedShelfEntries: [snoozedEntry],
    }),
  );

  expect(rows.map((r) => r.kind)).toEqual([
    "group_header",
    "group_member_chips",
    "tree_thread",
    "tree_thread",
    "collapsible_section_header",
    "snoozed_shelf_thread",
  ]);
  assertUniqueKeys(rows);
});

test("unified mode omits archived rows from main list while avoiding false empty search state", () => {
  const p1 = makeProject("p1", "App");
  const active = makeThread("t-active", "p1");
  const archived = makeThread("t-archived", "p1", {
    title: "Legacy archived task",
    archivedAt: "2026-01-03T00:00:00Z",
  });
  const env1 = makeEnvInput("env1", "Local", [p1]);
  const partition = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env1.environmentId,
        environmentName: env1.displayName,
        projects: [p1],
        threads: [active, archived],
      },
    ],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: 20,
  });

  const rows = buildSidebarListRows(
    baseInput({
      environments: [env1],
      visibleEnvironments: [env1],
      allProjectCount: 1,
      isUnifiedMode: true,
      unifiedSections: partition,
    }),
  );
  expect(rows.map((r) => r.key)).toEqual(['u:["env1","t-active"]']);
  assertUniqueKeys(rows);

  const searchPartition = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env1.environmentId,
        environmentName: env1.displayName,
        projects: [p1],
        threads: [active, archived],
      },
    ],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "legacy",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: 20,
  });
  expect(searchPartition.archived.map((e) => e.thread.id)).toEqual(["t-archived"]);

  const searchRows = buildSidebarListRows(
    baseInput({
      environments: [env1],
      visibleEnvironments: [env1],
      allProjectCount: 1,
      isUnifiedMode: true,
      searchQuery: "legacy",
      unifiedSections: searchPartition,
    }),
  );
  expect(searchRows.some((r) => r.key === "empty:search")).toBe(false);
});

test("buildSidebarListRows keeps standalone project-free threads visible with zero projects", () => {
  const standalone: ThreadShell = {
    ...makeThread("t-standalone", "proj-unused", { title: "Standalone chat" }),
    projectId: null,
  };
  const env0: SidebarListEnvironmentInput = {
    environmentId: "env-0",
    displayName: "Local",
    hostPort: "127.0.0.1:7319",
    connectionState: "connected",
    isActiveEnvironment: true,
    shellHydrated: true,
    projects: [],
  };
  const unifiedPartition = partitionSidebarThreadSections({
    environments: [{ environmentId: "env-0", environmentName: "Local", projects: [], threads: [standalone] }],
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: 20,
  });

  const unifiedRows = buildSidebarListRows(
    baseInput({
      environments: [env0],
      visibleEnvironments: [env0],
      allProjectCount: 0,
      isUnifiedMode: true,
      threadsByEnv: new Map([["env-0", [standalone]]]),
      unifiedSections: unifiedPartition,
    }),
  );
  expect(unifiedRows.some((r) => r.kind === "empty_projects")).toBe(false);
  expect(
    unifiedRows.some((r) => r.kind === "unified_thread" && r.entry.thread.id === "t-standalone"),
  ).toBe(true);

  const separateRows = buildSidebarListRows(
    baseInput({
      environments: [env0],
      visibleEnvironments: [env0],
      allProjectCount: 0,
      isUnifiedMode: false,
      threadsByEnv: new Map([["env-0", [standalone]]]),
      orgPrefs: {
        ...baseInput().orgPrefs,
        projectGroupingMode: "separate",
      },
    }),
  );
  expect(separateRows.some((r) => r.kind === "section_header" && r.label === "General")).toBe(true);
  expect(
    separateRows.some((r) => r.kind === "tree_thread" && r.row.thread.id === "t-standalone"),
  ).toBe(true);
});

test("grouped by path mode shows General section for standalone threads with zero projects", () => {
  const standalone: ThreadShell = {
    ...makeThread("t-standalone-path", "proj-unused", { title: "Standalone path chat" }),
    projectId: null,
  };
  const env0 = makeEnvInput("env-0", "Local", [], { shellHydrated: true });
  const orgPrefs: SidebarOrganizationPreferences = {
    ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    threadListMode: "projects",
    projectGroupingMode: "repository_path",
  };

  const rows = buildSidebarListRows(
    baseInput({
      environments: [env0],
      visibleEnvironments: [env0],
      allProjectCount: 0,
      isUnifiedMode: false,
      orgPrefs,
      threadsByEnv: new Map([[env0.environmentId, [standalone]]]),
      visibleProjectGroups: [],
      visibleGroupKeyRows: [],
    }),
  );

  assertUniqueKeys(rows);
  expect(rows.some((r) => r.kind === "empty_state" && r.variant === "grouped_no_projects")).toBe(
    false,
  );
  expect(rows.map((r) => r.kind)).toEqual(["section_header", "tree_thread"]);
  expect(rows[0]).toMatchObject({
    kind: "section_header",
    label: "General",
    testID: "sidebar-general-section",
    topPadding: false,
  });
  expect(rows[1]).toMatchObject({
    kind: "tree_thread",
    environmentId: env0.environmentId,
    scopeKey: `standalone:${env0.environmentId}`,
  });
  expect(
    rows[1]?.kind === "tree_thread" ? rows[1].row.thread.id : null,
  ).toBe("t-standalone-path");
});

test("grouped by path mode shows both project groups and General section for standalone threads", () => {
  const p1 = makeProject("p1", "Studio", "/shared/studio");
  const p2 = makeProject("p2", "Studio", "/shared/studio");
  const env1 = makeEnvInput("env1", "Laptop", [p1], { isActiveEnvironment: true });
  const env2 = makeEnvInput("env2", "Server", [p2], { isActiveEnvironment: false });
  const t1 = makeThread("t1", "p1", { title: "Project thread 1" });
  const t2 = makeThread("t2", "p2", { title: "Project thread 2" });
  const standalone1: ThreadShell = {
    ...makeThread("s1", "proj-unused", { title: "Laptop standalone" }),
    projectId: null,
  };
  const standalone2: ThreadShell = {
    ...makeThread("s2", "proj-unused", { title: "Server standalone" }),
    projectId: null,
  };
  const threadsByEnv = new Map<EnvironmentId, readonly ThreadShell[]>([
    [env1.environmentId, [t1, standalone1]],
    [env2.environmentId, [t2, standalone2]],
  ]);
  const orgPrefs: SidebarOrganizationPreferences = {
    ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    threadListMode: "projects",
    projectGroupingMode: "repository_path",
  };
  const projectEntries = [
    makeSidebarProjectEntry(env1.environmentId, env1.displayName, "connected", p1),
    makeSidebarProjectEntry(env2.environmentId, env2.displayName, "connected", p2),
  ];
  const groups = buildSidebarProjectGroups({
    entries: projectEntries,
    threadsByEnv,
    preferences: orgPrefs,
    activeEnvironmentId: env1.environmentId,
  });

  const rows = buildSidebarListRows(
    baseInput({
      environments: [env1, env2],
      visibleEnvironments: [env1, env2],
      allProjectCount: 2,
      isUnifiedMode: false,
      orgPrefs,
      threadsByEnv,
      visibleProjectGroups: groups,
      visibleGroupKeyRows: groups.map((g) => g.members.map((m) => m.identityKey)),
    }),
  );

  assertUniqueKeys(rows);
  expect(rows.map((r) => r.kind)).toEqual([
    "group_header",
    "group_member_chips",
    "tree_thread",
    "tree_thread",
    "section_header",
    "tree_thread",
    "tree_thread",
  ]);
  const generalHeader = rows[4];
  expect(generalHeader).toMatchObject({
    kind: "section_header",
    label: "General",
    testID: "sidebar-general-section",
    topPadding: true,
  });
  const standaloneRows = rows.slice(5);
  expect(
    standaloneRows.map((r) => (r.kind === "tree_thread" ? r.row.thread.id : null)),
  ).toEqual(["s1", "s2"]);
  expect(
    standaloneRows.map((r) => (r.kind === "tree_thread" ? r.environmentLabel : null)),
  ).toEqual(["Laptop", "Server"]);

  // Search matching only standalone threads should still display General, not grouped_no_matches.
  const searchRows = buildSidebarListRows(
    baseInput({
      environments: [env1, env2],
      visibleEnvironments: [env1, env2],
      allProjectCount: 2,
      isUnifiedMode: false,
      orgPrefs,
      searchQuery: "Laptop standalone",
      threadsByEnv,
      visibleProjectGroups: [],
      visibleGroupKeyRows: [],
    }),
  );
  assertUniqueKeys(searchRows);
  expect(searchRows.some((r) => r.kind === "empty_state")).toBe(false);
  expect(searchRows.map((r) => r.kind)).toEqual(["section_header", "tree_thread"]);
  expect(
    searchRows[1]?.kind === "tree_thread" ? searchRows[1].row.thread.id : null,
  ).toBe("s1");

  // Scoping to a project should hide standalone threads.
  const scopedRows = buildSidebarListRows(
    baseInput({
      environments: [env1],
      visibleEnvironments: [env1],
      allProjectCount: 2,
      isUnifiedMode: false,
      orgPrefs,
      scopedProject: { environmentId: env1.environmentId, projectId: p1.id },
      threadsByEnv,
      visibleProjectGroups: groups,
      visibleGroupKeyRows: groups.map((g) => g.members.map((m) => m.identityKey)),
    }),
  );
  assertUniqueKeys(scopedRows);
  expect(scopedRows.some((r) => r.kind === "section_header" && r.label === "General")).toBe(false);
});
