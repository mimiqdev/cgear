import { expect, test } from "nsh/test";
import type { EnvironmentId, ProjectId, ProjectShell, ThreadId, ThreadShell, TopicShell } from "../contracts";
import { buildTopicLeadMenuEntries } from "./sidebarContextMenu";
import {
  buildSidebarListRows,
  buildTopicTreeRows,
  collectActiveTopicArchivedChildIdsByEnv,
  collectTopicThreadIdsByEnv,
  isTopicChildActiveOrRelevant,
  resolveTopicLeadStatus,
  type SidebarListEnvironmentInput,
} from "./sidebarListRows";
import {
  buildGroupedThreadRows,
  buildSidebarThreadRows,
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  makeSidebarProjectEntry,
  threadIdentityKey,
} from "./sidebarOrganization";
import { buildOrderedVisibleThreadEntries } from "./sidebarSelection";
import { resolveSidebarThreadTitleClass } from "./sidebarRows";
import {
  getVisibleUnifiedEntries,
  partitionSidebarThreadSections,
  SETTLED_SHELF_PAGE_SIZE,
} from "./sidebarThreadSections";

function makeProject(id: string, title: string): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot: `/repos/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic-1",
    slug: "auth-migration",
    title: "Auth Migration",
    briefMd: "Migrate auth flows.",
    briefRevision: 1,
    leadThreadId: "lead-1" as ThreadId,
    leadMode: "read_only",
    strictEnforcement: true,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 10,
    status: "active",
    revision: 2,
    projects: [{ topicId: "topic-1", projectId: "p1" as ProjectId, isPrimary: true, note: "", addedAt: "2026-01-01T00:00:00Z" }],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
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
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id as ThreadId,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function assertUniqueKeys(rows: readonly { readonly key: string }[]): void {
  const seen = new Set<string>();
  for (const row of rows) {
    expect(seen.has(row.key)).toBe(false);
    seen.add(row.key);
  }
}

test("collectTopicThreadIdsByEnv gathers lead, direct workers, attached threads, and deeper descendants", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const worker = makeThread("worker-1", "p1", {
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const grandchild = makeThread("grand-1", "p1", {
    lineage: { parentThreadId: "worker-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const workerFork = makeThread("fork-1", "p1", {
    lineage: { parentThreadId: "worker-1", relationshipToParent: "fork", rootThreadId: "lead-1" },
  });
  const attached = makeThread("attached-1", "p1", {
    attachedTopicId: "topic-1",
  });
  const attachedChild = makeThread("attached-child-1", "p1", {
    lineage: { parentThreadId: "attached-1", relationshipToParent: "subagent", rootThreadId: "attached-1" },
  });
  const orphanTopicRef = makeThread("orphan-1", "p1", {
    attachedTopicId: "deleted-topic",
  });
  const regular = makeThread("regular-1", "p1");

  const owned = collectTopicThreadIdsByEnv(
    new Map([[envId, [topic]]]),
    new Map([[envId, [lead, worker, grandchild, workerFork, attached, attachedChild, orphanTopicRef, regular]]]),
  ).get(envId);

  expect(owned?.has("lead-1")).toBe(true);
  expect(owned?.has("worker-1")).toBe(true);
  expect(owned?.has("grand-1")).toBe(true);
  expect(owned?.has("fork-1")).toBe(true);
  expect(owned?.has("attached-1")).toBe(true);
  expect(owned?.has("attached-child-1")).toBe(true);
  expect(owned?.has("orphan-1")).toBe(false);
  expect(owned?.has("regular-1")).toBe(false);
});

test("buildTopicTreeRows nests workers and grandchildren, aggregates running state, and respects collapse", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1", { status: "idle", title: "Raw Lead Title" });
  const worker = makeThread("worker-1", "p1", {
    title: "Migrate OAuth",
    status: "idle",
    updatedAt: "2026-01-03T00:00:00Z",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const grandchild = makeThread("grand-1", "p1", {
    title: "Fix Token Refresh",
    status: "running",
    activeActivity: "edit",
    updatedAt: "2026-01-04T00:00:00Z",
    lineage: { parentThreadId: "worker-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const attached = makeThread("attached-1", "p1", {
    title: "Attached Helper",
    attachedTopicId: "topic-1",
    updatedAt: "2026-01-02T12:00:00Z",
  });
  const sideChat = makeThread("side-1", "p1", {
    title: "Hidden Side Chat",
    sideChat: true,
    lineage: { parentThreadId: "worker-1", relationshipToParent: "fork", rootThreadId: "lead-1" },
  });
  const threads = [lead, worker, grandchild, attached, sideChat];

  const expanded = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads,
      attentionCount: 2,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });

  expect(expanded.map((r) => ({ id: r.row.thread.id, depth: r.row.depth, children: r.row.childCount }))).toEqual([
    { id: "lead-1", depth: 0, children: 1 },
    { id: "worker-1", depth: 1, children: 1 },
    { id: "grand-1", depth: 2, children: 0 },
  ]);
  expect(expanded[0]?.topicLead).toEqual({
    environmentId: envId,
    topic,
    attentionCount: 2,
    isRunning: true,
    runningCount: 1,
    runningStartedAtMs: null,
    hasUnread: false,
    isWaitingApproval: false,
    activeActivity: "edit",
    isStale: false,
  });
  expect(expanded[1]?.topicLead).toBeUndefined();
  expect(expanded[1]?.runningSubagentCount).toBe(1);

  // Selecting an idle completed child temporarily reveals that single child under the Lead.
  const withSelectedCompleted = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads,
      attentionCount: 2,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    selectedThreadId: "attached-1" as ThreadId,
  });
  expect(withSelectedCompleted.map((r) => ({ id: r.row.thread.id, depth: r.row.depth }))).toEqual([
    { id: "lead-1", depth: 0 },
    { id: "attached-1", depth: 1 },
    { id: "worker-1", depth: 1 },
    { id: "grand-1", depth: 2 },
  ]);
  expect(withSelectedCompleted[0]?.row.childCount).toBe(2);

  // Collapsing the Lead hides descendants but preserves aggregated running state and visible childCount.
  const leadCollapsed = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "disconnected",
      topic,
      threads,
      attentionCount: 1,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    collapsedThreadKeys: new Set([threadIdentityKey(envId, "lead-1")]),
  });
  expect(leadCollapsed.map((r) => r.row.thread.id)).toEqual(["lead-1"]);
  expect(leadCollapsed[0]?.row.childCount).toBe(1);
  expect(leadCollapsed[0]?.topicLead?.isRunning).toBe(true);
  expect(leadCollapsed[0]?.topicLead?.isStale).toBe(true);

  // Collapsing a Worker hides only that Worker's descendants.
  const workerCollapsed = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads,
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    collapsedThreadKeys: new Set([threadIdentityKey(envId, "worker-1")]),
    selectedThreadId: "attached-1" as ThreadId,
  });
  expect(workerCollapsed.map((r) => r.row.thread.id)).toEqual(["lead-1", "attached-1", "worker-1"]);
  expect(workerCollapsed[2]?.row.childCount).toBe(1);

  // Searching a deeper descendant overrides collapse and keeps its ancestor chain.
  const searchRows = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads,
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "token refresh",
    threadFilter: "all",
    collapsedThreadKeys: new Set([threadIdentityKey(envId, "lead-1")]),
  });
  expect(searchRows.map((r) => ({ id: r.row.thread.id, depth: r.row.depth }))).toEqual([
    { id: "lead-1", depth: 0 },
    { id: "worker-1", depth: 1 },
    { id: "grand-1", depth: 2 },
  ]);
});

test("buildTopicTreeRows excludes archived workers in active view and handles cycles and missing leads", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const archivedWorker = makeThread("worker-arc", "p1", {
    archivedAt: "2026-01-03T00:00:00Z",
    status: "running",
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const liveGrandchild = makeThread("grand-live", "p1", {
    status: "waiting_approval",
    lineage: { parentThreadId: "worker-arc", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });

  const activeView = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads: [lead, archivedWorker, liveGrandchild],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });
  expect(activeView.map((r) => ({ id: r.row.thread.id, depth: r.row.depth }))).toEqual([
    { id: "lead-1", depth: 0 },
    { id: "grand-live", depth: 1 },
  ]);
  expect(activeView[0]?.topicLead?.isRunning).toBe(false);
  expect(activeView[0]?.topicLead?.isWaitingApproval).toBe(true);

  const archivedView = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic: makeTopic({ status: "archived", archivedAt: "2026-01-05T00:00:00Z" }),
      threads: [lead, archivedWorker, liveGrandchild],
      attentionCount: 0,
    },
    showArchived: true,
    searchQuery: "",
    threadFilter: "archived",
  });
  expect(archivedView.map((r) => r.row.thread.id)).toEqual(["lead-1", "worker-arc", "grand-live"]);

  // Cycle protection and missing lead fallback.
  const cycA = makeThread("cyc-a", "p1", {
    attachedTopicId: "topic-1",
    lineage: { parentThreadId: "cyc-b", relationshipToParent: "subagent", rootThreadId: "cyc-a" },
  });
  const cycB = makeThread("cyc-b", "p1", {
    attachedTopicId: "topic-1",
    lineage: { parentThreadId: "cyc-a", relationshipToParent: "subagent", rootThreadId: "cyc-a" },
  });
  const fallback = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads: [cycA, cycB],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });
  expect(fallback[0]?.row.thread.id).toBe("lead-1");
  expect(fallback[0]?.row.thread.title).toBe("Auth Migration");
});

test("buildTopicTreeRows applies running, pinned, snoozed, and settled filters", () => {
  const envId = "env1" as EnvironmentId;
  const idleTopic = makeTopic({ id: "topic-idle", leadThreadId: "lead-idle" as ThreadId });
  const idleLead = makeThread("lead-idle", "scratch-1", { status: "idle" });
  const pinnedTopic = makeTopic({ id: "topic-pin", leadThreadId: "lead-pin" as ThreadId });
  const pinnedLead = makeThread("lead-pin", "scratch-1", { pinnedAt: "2026-01-03T00:00:00Z" });
  const runningTopic = makeTopic({ id: "topic-run", leadThreadId: "lead-run" as ThreadId });
  const runningLead = makeThread("lead-run", "scratch-1", { status: "running" });

  const make = (topic: TopicShell, threads: ThreadShell[], threadFilter: "all" | "running" | "pinned" | "snoozed" | "settled") =>
    buildTopicTreeRows({
      entry: { environmentId: envId, environmentName: "Local", connectionState: "connected", topic, threads, attentionCount: 0 },
      showArchived: false,
      searchQuery: "",
      threadFilter,
    });

  expect(make(idleTopic, [idleLead], "running")).toEqual([]);
  expect(make(runningTopic, [runningLead], "running").length).toBe(1);
  expect(make(idleTopic, [idleLead], "pinned")).toEqual([]);
  expect(make(pinnedTopic, [pinnedLead], "pinned").length).toBe(1);
  expect(make(idleTopic, [idleLead], "snoozed")).toEqual([]);
  expect(make(idleTopic, [idleLead], "settled")).toEqual([]);
});

test("buildSidebarListRows merges topics section and tree rows into the unified main list with unique keys", () => {
  const p1 = makeProject("p1", "Alpha");
  const env: SidebarListEnvironmentInput = {
    environmentId: "env1" as EnvironmentId,
    displayName: "Local",
    hostPort: "127.0.0.1:7319",
    connectionState: "connected",
    isActiveEnvironment: true,
    projects: [p1],
  };
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const worker = makeThread("worker-1", "p1", {
    lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const regular = makeThread("reg-1", "p1");
  const topicRows = buildTopicTreeRows({
    entry: {
      environmentId: env.environmentId,
      environmentName: env.displayName,
      connectionState: env.connectionState,
      topic,
      threads: [lead, worker],
      attentionCount: 1,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });
  const unifiedSections = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env.environmentId,
        environmentName: env.displayName,
        projects: env.projects,
        threads: [regular],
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

  const rows = buildSidebarListRows({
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
    threadsByEnv: new Map([[env.environmentId, [regular]]]),
    collapsedProjects: {},
    topicsSection: {
      showArchived: false,
      totalCount: 1,
      rows: topicRows,
      showHeader: true,
      showEmptyState: true,
    },
    snoozedKeys: new Set(),
    showBottomSnoozedShelf: false,
    bottomSnoozedExpanded: false,
    snoozedShelfEntries: [],
  });

  assertUniqueKeys(rows);
  expect(rows.map((r) => r.kind)).toEqual([
    "topics_section_header",
    "tree_thread",
    "threads_section_header",
    "unified_thread",
  ]);
  expect(rows[1]?.kind === "tree_thread" && rows[1].topicLead !== undefined).toBe(true);
  expect(rows[1]?.kind === "tree_thread" ? rows[1].row.childCount : null).toBe(0);
  expect(rows[2]?.kind === "threads_section_header" ? rows[2].count : null).toBe(1);
});

test("buildSidebarListRows emits non-collapsible THREADS region header below Topics and omits it when not applicable", () => {
  const p1 = makeProject("p1", "Alpha");
  const env: SidebarListEnvironmentInput = {
    environmentId: "env1" as EnvironmentId,
    displayName: "Local",
    hostPort: "127.0.0.1:7319",
    connectionState: "connected",
    isActiveEnvironment: true,
    projects: [p1],
  };
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const pinned = makeThread("pin-1", "p1", { title: "Pinned Alpha", pinnedAt: "2026-01-03T00:00:00Z" });
  const regular = makeThread("reg-1", "p1", { title: "Regular Beta" });
  const settled = makeThread("set-1", "p1", { title: "Settled Gamma", settledOverride: "settled" });
  const topicRows = buildTopicTreeRows({
    entry: {
      environmentId: env.environmentId,
      environmentName: env.displayName,
      connectionState: env.connectionState,
      topic,
      threads: [lead],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });
  const makeSections = (threads: ThreadShell[], searchQuery = "") =>
    partitionSidebarThreadSections({
      environments: [
        {
          environmentId: env.environmentId,
          environmentName: env.displayName,
          projects: env.projects,
          threads,
        },
      ],
      snoozedKeys: new Set(),
      snoozeEntries: {},
      scopedProjectKey: null,
      searchQuery,
      threadFilter: "all",
      activeThreadKey: null,
      settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
    });
  const baseTopics = {
    showArchived: false,
    totalCount: 1,
    rows: topicRows,
    showHeader: true,
    showEmptyState: true,
  };
  const base = {
    environments: [env],
    visibleEnvironments: [env],
    allProjectCount: 1,
    isUnifiedMode: true,
    orgPrefs: DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    searchQuery: "",
    threadFilter: "all" as const,
    scopedProject: null,
    showProjectBadge: true,
    hasNewThreadTarget: true,
    defaultEnvId: env.environmentId,
    unifiedSnoozedExpanded: false,
    unifiedSettledExpanded: false,
    visibleProjectGroups: [],
    visibleGroupKeyRows: [],
    collapsedProjects: {},
    topicsSection: baseTopics,
    snoozedKeys: new Set<string>(),
    showBottomSnoozedShelf: false,
    bottomSnoozedExpanded: false,
    snoozedShelfEntries: [],
  };

  // All view emits THREADS directly below Topics without a separate divider row and keeps total count (pinned + active + settled).
  const allRows = buildSidebarListRows({
    ...base,
    unifiedSections: makeSections([pinned, regular, settled]),
    threadsByEnv: new Map([[env.environmentId, [pinned, regular, settled]]]),
  });
  assertUniqueKeys(allRows);
  expect(allRows.map((r) => r.kind)).toEqual([
    "topics_section_header",
    "tree_thread",
    "threads_section_header",
    "section_header",
    "unified_thread",
    "section_header",
    "unified_thread",
    "collapsible_section_header",
  ]);
  const threadsHeader = allRows[2];
  expect(threadsHeader?.kind === "threads_section_header" ? threadsHeader.count : null).toBe(3);

  // Searching keeps standalone matching rows visible with updated count and no extra divider row.
  const searched = buildSidebarListRows({
    ...base,
    searchQuery: "beta",
    unifiedSections: makeSections([pinned, regular, settled], "beta"),
    threadsByEnv: new Map([[env.environmentId, [pinned, regular, settled]]]),
  });
  expect(searched.map((r) => r.kind)).toEqual([
    "topics_section_header",
    "tree_thread",
    "threads_section_header",
    "unified_thread",
  ]);
  const searchHeader = searched[2];
  expect(searchHeader?.kind === "threads_section_header" ? searchHeader.count : null).toBe(1);

  // Omitted in unified mode when no standalone threads exist; keeps divider after Topics.
  const noStandalone = buildSidebarListRows({
    ...base,
    unifiedSections: makeSections([]),
    threadsByEnv: new Map([[env.environmentId, []]]),
  });
  expect(noStandalone.some((r) => r.kind === "threads_section_header")).toBe(false);
  expect(noStandalone.some((r) => r.kind === "section_divider")).toBe(true);

  // Omitted in folder/projects mode even when Topics section is shown; keeps divider after Topics.
  const projectsMode = buildSidebarListRows({
    ...base,
    isUnifiedMode: false,
    orgPrefs: { ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES, threadListMode: "projects", projectGroupingMode: "separate" },
    unifiedSections: makeSections([regular]),
    threadsByEnv: new Map([[env.environmentId, [regular]]]),
  });
  expect(projectsMode.some((r) => r.kind === "threads_section_header")).toBe(false);
  expect(projectsMode.some((r) => r.kind === "section_divider")).toBe(true);

  // Filtered view omits THREADS region header and keeps matching threads visible.
  const runningThread = makeThread("run-1", "p1", { title: "Running Alpha", status: "running" });
  const runningFiltered = partitionSidebarThreadSections({
    environments: [
      {
        environmentId: env.environmentId,
        environmentName: env.displayName,
        projects: env.projects,
        threads: [runningThread],
      },
    ],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "running",
    activeThreadKey: null,
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
  });
  const filteredRows = buildSidebarListRows({
    ...base,
    threadFilter: "running",
    unifiedSections: runningFiltered,
    threadsByEnv: new Map([[env.environmentId, [runningThread]]]),
  });
  expect(filteredRows.some((r) => r.kind === "threads_section_header")).toBe(false);
  expect(filteredRows.some((r) => r.kind === "unified_thread" && r.entry.thread.id === "run-1")).toBe(true);
});

test("getVisibleUnifiedEntries keeps active, filtered, and expanded Archived dock entries visible for navigation", () => {
  const envId = "env1" as EnvironmentId;
  const p1 = makeProject("p1", "Alpha");
  const active = makeThread("act-1", "p1", { title: "Active" });
  const archived = makeThread("arc-1", "p1", {
    title: "Archived",
    archivedAt: "2026-01-03T00:00:00Z",
  });
  const running = makeThread("run-1", "p1", { title: "Running", status: "running" });

  // All view includes active rows and expanded Archived dock entries.
  const allPartition = partitionSidebarThreadSections({
    environments: [{ environmentId: envId, environmentName: "Local", projects: [p1], threads: [active, archived] }],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "all",
    activeThreadKey: null,
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
  });
  expect(
    getVisibleUnifiedEntries(allPartition, {
      threadFilter: "all",
      snoozedExpanded: false,
      settledExpanded: false,
      archivedExpanded: true,
    }).map((e) => e.thread.id),
  ).toEqual(["act-1", "arc-1"]);

  // Filtered view includes matching running threads.
  const runningPartition = partitionSidebarThreadSections({
    environments: [{ environmentId: envId, environmentName: "Local", projects: [p1], threads: [running, archived] }],
    snoozedKeys: new Set(),
    snoozeEntries: {},
    scopedProjectKey: null,
    searchQuery: "",
    threadFilter: "running",
    activeThreadKey: null,
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE,
  });
  expect(
    getVisibleUnifiedEntries(runningPartition, {
      threadFilter: "running",
      snoozedExpanded: false,
      settledExpanded: false,
      archivedExpanded: false,
    }).map((e) => e.thread.id),
  ).toEqual(["run-1"]);
});

test("resolveTopicLeadStatus maps aggregated Topic state with running > waiting > paused > idle precedence", () => {
  const activeTopic = makeTopic({ automationPaused: false });
  const pausedTopic = makeTopic({ automationPaused: true });

  expect(
    resolveTopicLeadStatus({
      topic: pausedTopic,
      isRunning: true,
      isWaitingApproval: true,
      attentionCount: 2,
      actionableAttentionCount: 2,
    }),
  ).toMatchObject({ kind: "running", label: "Running", accessibilityLabel: "Status: Running" });

  expect(
    resolveTopicLeadStatus({
      topic: pausedTopic,
      isRunning: false,
      isWaitingApproval: true,
      attentionCount: 0,
      actionableAttentionCount: 0,
    }),
  ).toMatchObject({
    kind: "waiting",
    label: "Waiting",
    tooltip: "Waiting for approval",
    accessibilityLabel: "Status: Waiting for approval",
  });

  expect(
    resolveTopicLeadStatus({
      topic: activeTopic,
      isRunning: false,
      isWaitingApproval: false,
      attentionCount: 3,
      actionableAttentionCount: 3,
    }),
  ).toMatchObject({
    kind: "waiting",
    label: "Waiting",
    tooltip: "Waiting for approval (3)",
    accessibilityLabel: "Status: Waiting for approval (3)",
  });

  // Paused Topic with only an `automation_paused` pending attention item resolves to Paused, not Waiting.
  expect(
    resolveTopicLeadStatus({
      topic: pausedTopic,
      isRunning: false,
      isWaitingApproval: false,
      attentionCount: 1,
      actionableAttentionCount: 0,
    }),
  ).toMatchObject({
    kind: "paused",
    label: "Paused",
    tooltip: "Automation paused",
    accessibilityLabel: "Status: Paused",
  });

  // Paused Topic with an actual actionable approval/attention request still resolves to Waiting.
  expect(
    resolveTopicLeadStatus({
      topic: pausedTopic,
      isRunning: false,
      isWaitingApproval: false,
      attentionCount: 2,
      actionableAttentionCount: 1,
    }),
  ).toMatchObject({
    kind: "waiting",
    label: "Waiting",
    tooltip: "Waiting for approval (1)",
    accessibilityLabel: "Status: Waiting for approval (1)",
  });

  expect(
    resolveTopicLeadStatus({
      topic: pausedTopic,
      isRunning: false,
      isWaitingApproval: false,
      attentionCount: 0,
      actionableAttentionCount: 0,
    }),
  ).toMatchObject({
    kind: "paused",
    label: "Paused",
    tooltip: "Automation paused",
    accessibilityLabel: "Status: Paused",
  });

  expect(
    resolveTopicLeadStatus({
      topic: activeTopic,
      isRunning: false,
      isWaitingApproval: false,
      attentionCount: 0,
      actionableAttentionCount: 0,
    }),
  ).toMatchObject({ kind: "idle", label: "Idle", tooltip: "Idle", accessibilityLabel: "Status: Idle" });
});

test("collapsedThreadKeys hides child rows uniformly in project, grouped, and visible selection builders", () => {
  const envId = "env1" as EnvironmentId;
  const p1 = makeProject("p1", "Alpha");
  const parent = makeThread("parent-1", "p1");
  const forkChild = makeThread("fork-1", "p1", {
    lineage: { parentThreadId: "parent-1", relationshipToParent: "fork", rootThreadId: "parent-1" },
  });
  const collapsed = new Set([threadIdentityKey(envId, "parent-1")]);

  const projectRows = buildSidebarThreadRows(
    [parent, forkChild],
    "",
    "all",
    "Alpha",
    undefined,
    (thread) => collapsed.has(threadIdentityKey(envId, thread.id)),
  );
  expect(projectRows.map((r) => ({ id: r.thread.id, childCount: r.childCount }))).toEqual([
    { id: "parent-1", childCount: 1 },
  ]);

  const entry = makeSidebarProjectEntry(envId, "Local", "connected", p1);
  const groupedRows = buildGroupedThreadRows(
    [entry],
    new Map([[envId, [parent, forkChild]]]),
    "",
    "all",
    "Alpha",
    undefined,
    collapsed,
  );
  expect(groupedRows.map((r) => r.thread.id)).toEqual(["parent-1"]);

  const ordered = buildOrderedVisibleThreadEntries({
    environments: [{ environmentId: envId, environmentName: "Local", connectionState: "connected", projects: [p1] }],
    threadsByEnv: new Map([[envId, [parent, forkChild]]]),
    orgPrefs: { ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES, threadListMode: "projects", projectGroupingMode: "separate" },
    searchQuery: "",
    threadFilter: "all",
    scopedProject: null,
    collapsedProjects: {},
    activeEnvironmentId: envId,
    collapsedThreadKeys: collapsed,
  });
  expect(ordered.map((e) => e.thread.id)).toEqual(["parent-1"]);
});

test("buildTopicLeadMenuEntries exposes Topic actions and Side Chat while omitting Fork, Settle, Snooze, and Group", () => {
  const activeMenu = buildTopicLeadMenuEntries({
    pinned: false,
    archived: false,
    unread: false,
    canForkSideChat: true,
    onOpenOverview: () => {},
    onTogglePin: () => {},
    onMarkUnread: () => {},
    onForkSideChat: () => {},
    onToggleArchive: () => {},
    onCopyThreadId: () => {},
  });
  const activeIds = activeMenu.map((e) => e.id);
  expect(activeIds).toContain("topic-open-overview");
  expect(activeIds).toContain("thread-pin");
  expect(activeIds).toContain("thread-mark-unread");
  expect(activeIds).toContain("thread-fork-side-chat");
  expect(activeIds).toContain("topic-archive");
  expect(activeIds).toContain("thread-copy-id");
  expect(activeIds).not.toContain("thread-fork");
  expect(activeIds).not.toContain("thread-settle");
  expect(activeIds).not.toContain("thread-snooze");
  expect(activeIds).not.toContain("thread-group");

  const archivedMenu = buildTopicLeadMenuEntries({
    pinned: true,
    archived: true,
    unread: true,
    canForkSideChat: false,
    onOpenOverview: () => {},
    onTogglePin: () => {},
    onForkSideChat: () => {},
    onToggleArchive: () => {},
    onCopyThreadId: () => {},
  });
  const archivedIds = archivedMenu.map((e) => e.id);
  expect(archivedIds).toContain("thread-unpin");
  expect(archivedIds).toContain("topic-restore");
  expect(archivedIds).not.toContain("thread-mark-unread");
  expect(archivedIds).not.toContain("thread-fork-side-chat");
});

test("buildTopicTreeRows excludes side chats opened from a Topic Lead", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic({ id: "top1", leadThreadId: "lead-1", title: "Alpha" });
  const lead = makeThread("lead-1", "scratch-1", { title: "Alpha — Lead" });
  const sideChat = makeThread("side-1", "scratch-1", {
    title: "Side chat",
    sideChat: true,
    status: "running",
    lineage: {
      parentThreadId: "lead-1",
      relationshipToParent: "fork",
      rootThreadId: "lead-1",
    },
  });
  const archivedSideChat = makeThread("side-arc", "scratch-1", {
    title: "Archived side chat",
    sideChat: true,
    archivedAt: "2026-01-04T00:00:00Z",
    lineage: {
      parentThreadId: "lead-1",
      relationshipToParent: "fork",
      rootThreadId: "lead-1",
    },
  });
  const worker = makeThread("worker-1", "p1", {
    title: "Worker 1",
    status: "running",
    lineage: {
      parentThreadId: "lead-1",
      relationshipToParent: "subagent",
      rootThreadId: "lead-1",
    },
  });

  const rows = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads: [lead, sideChat, archivedSideChat, worker],
      attentionCount: 0,
    },
    showArchived: true,
    searchQuery: "",
    threadFilter: "all",
  });
  expect(rows.map((r) => r.row.thread.id)).toEqual(["lead-1", "worker-1"]);
  expect(rows[0]!.row.childCount).toBe(1);

  const archivedChildIds = collectActiveTopicArchivedChildIdsByEnv(
    new Map([[envId, [topic]]]),
    new Map([[envId, [lead, sideChat, archivedSideChat, worker]]]),
  ).get(envId);
  expect(archivedChildIds).toBeUndefined();
});

test("buildTopicTreeRows hides completed children by default, shows selected completed child temporarily, and keeps search working", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const childOfLead = (id: string, overrides: Partial<ThreadShell> = {}) =>
    makeThread(id, "p1", {
      lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
      ...overrides,
    });

  const running = childOfLead("w-running", { status: "running", createdAt: "2026-01-08T00:00:00Z", updatedAt: "2026-01-08T00:00:00Z" });
  const waiting = childOfLead("w-waiting", { pendingRequestCount: 1, createdAt: "2026-01-07T00:00:00Z", updatedAt: "2026-01-07T00:00:00Z" });
  const attention = childOfLead("w-attention", { status: "idle", createdAt: "2026-01-06T12:00:00Z", updatedAt: "2026-01-06T12:00:00Z" });
  const pinned = childOfLead("w-pinned", { pinnedAt: "2026-01-06T00:00:00Z", createdAt: "2026-01-06T00:00:00Z", updatedAt: "2026-01-06T00:00:00Z" });
  const selected = childOfLead("w-selected", { status: "idle", createdAt: "2026-01-05T00:00:00Z", updatedAt: "2026-01-05T00:00:00Z" });
  const makePrLink = (
    threadId: string,
    number: number,
    state: "open" | "draft" | "merged" | "closed",
  ) => ({
    threadId: threadId as ThreadId,
    host: "github.com",
    repository: "mimiqdev/cgear",
    number,
    url: `https://github.com/mimiqdev/cgear/pull/${number}`,
    source: "agent" as const,
    linkedAt: "2026-01-04T00:00:00Z",
    snapshot: {
      forge: "github" as const,
      repo: "mimiqdev/cgear",
      number,
      title: `PR ${number}`,
      url: `https://github.com/mimiqdev/cgear/pull/${number}`,
      state,
      headBranch: `feat/pr-${number}`,
      baseBranch: "main",
      reviewState: "none" as const,
      ciStatus: state === "merged" ? ("passing" as const) : ("pending" as const),
      checks: [],
      checksPassed: state === "merged" ? 1 : 0,
      checksFailed: 0,
      checksPending: state === "merged" ? 0 : 1,
      updatedAt: "2026-01-04T00:00:00Z",
    },
  });

  const openPr = childOfLead("w-open-pr", {
    status: "idle",
    createdAt: "2026-01-04T00:00:00Z",
    updatedAt: "2026-01-04T00:00:00Z",
    pullRequests: [makePrLink("w-open-pr", 42, "open")],
  });
  const activeParent = childOfLead("w-parent", { status: "idle", createdAt: "2026-01-03T12:00:00Z", updatedAt: "2026-01-03T12:00:00Z" });
  const activeGrand = makeThread("w-grand-active", "p1", {
    status: "running",
    createdAt: "2026-01-03T12:00:00Z",
    updatedAt: "2026-01-03T12:00:00Z",
    lineage: { parentThreadId: "w-parent", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });
  const doneMergedPr = childOfLead("w-merged", {
    title: "Merged Feature X",
    status: "idle",
    createdAt: "2026-01-03T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
    pullRequests: [makePrLink("w-merged", 41, "merged")],
  });
  const doneSettled = childOfLead("w-settled", {
    title: "Completed Cleanup Task",
    status: "idle",
    settledAt: "2026-01-02T12:00:00Z",
    createdAt: "2026-01-02T12:00:00Z",
    updatedAt: "2026-01-02T12:00:00Z",
  });
  const doneGrand = makeThread("w-settled-grand", "p1", {
    title: "Completed Subtask",
    status: "idle",
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    lineage: { parentThreadId: "w-settled", relationshipToParent: "subagent", rootThreadId: "lead-1" },
  });

  const threads = [
    lead,
    running,
    waiting,
    attention,
    pinned,
    selected,
    openPr,
    activeParent,
    activeGrand,
    doneMergedPr,
    doneSettled,
    doneGrand,
  ];
  const baseEntry = {
    environmentId: envId,
    environmentName: "Local",
    connectionState: "connected" as const,
    topic,
    threads,
    attentionCount: 1,
  };
  const attentionIds = new Set<ThreadId>(["w-attention" as ThreadId]);

  expect(isTopicChildActiveOrRelevant(doneMergedPr, attentionIds)).toBe(false);
  expect(isTopicChildActiveOrRelevant(openPr, attentionIds)).toBe(true);
  expect(isTopicChildActiveOrRelevant(attention, attentionIds)).toBe(true);
  expect(isTopicChildActiveOrRelevant(selected, attentionIds)).toBe(false);

  // Idle Topic with only completed children shows no child rows and childCount === 0 (no chevron).
  const idleOnly = buildTopicTreeRows({
    entry: {
      ...baseEntry,
      threads: [lead, doneMergedPr, doneSettled, doneGrand],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
  });
  expect(idleOnly.map((r) => ({ id: r.row.thread.id, childCount: r.row.childCount }))).toEqual([
    { id: "lead-1", childCount: 0 },
  ]);

  // Default state: only active/relevant children appear; completed children stay hidden.
  const defaultRows = buildTopicTreeRows({
    entry: baseEntry,
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: attentionIds,
  });
  expect(defaultRows.map((r) => r.row.thread.id)).toEqual([
    "lead-1",
    "w-pinned",
    "w-running",
    "w-waiting",
    "w-attention",
    "w-open-pr",
    "w-parent",
    "w-grand-active",
  ]);
  expect(defaultRows[0]?.row.childCount).toBe(6);

  // Selecting a single completed child temporarily shows just that row under the Topic.
  const selectedRows = buildTopicTreeRows({
    entry: baseEntry,
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: attentionIds,
    selectedThreadId: "w-selected" as ThreadId,
  });
  expect(selectedRows.map((r) => r.row.thread.id)).toEqual([
    "lead-1",
    "w-pinned",
    "w-running",
    "w-waiting",
    "w-attention",
    "w-selected",
    "w-open-pr",
    "w-parent",
    "w-grand-active",
  ]);
  expect(selectedRows[0]?.row.childCount).toBe(7);

  // Selecting a completed parent shows only that parent (not its completed un-selected grandchild).
  const selectedParentRows = buildTopicTreeRows({
    entry: {
      ...baseEntry,
      threads: [lead, doneMergedPr, doneSettled, doneGrand],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    selectedThreadId: "w-settled" as ThreadId,
  });
  expect(selectedParentRows.map((r) => ({ id: r.row.thread.id, depth: r.row.depth, childCount: r.row.childCount }))).toEqual([
    { id: "lead-1", depth: 0, childCount: 1 },
    { id: "w-settled", depth: 1, childCount: 0 },
  ]);

  // Navigating away hides the completed child again and restores childCount === 0.
  const navigatedAway = buildTopicTreeRows({
    entry: {
      ...baseEntry,
      threads: [lead, doneMergedPr, doneSettled, doneGrand],
      attentionCount: 0,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    selectedThreadId: "other-thread" as ThreadId,
  });
  expect(navigatedAway.map((r) => ({ id: r.row.thread.id, childCount: r.row.childCount }))).toEqual([
    { id: "lead-1", childCount: 0 },
  ]);

  // Non-empty search keeps matching completed children discoverable without any shelf.
  const searched = buildTopicTreeRows({
    entry: baseEntry,
    showArchived: false,
    searchQuery: "Merged Feature",
    threadFilter: "all",
    attentionThreadIds: attentionIds,
  });
  expect(searched.map((r) => ({ id: r.row.thread.id, depth: r.row.depth }))).toEqual([
    { id: "lead-1", depth: 0 },
    { id: "w-merged", depth: 1 },
  ]);
});

test("Topic child threads and project-mode sidebar threads do not reorder when updatedAt streams", () => {
  const envId = "env1" as EnvironmentId;
  const topic = makeTopic();
  const lead = makeThread("lead-1", "scratch-1");
  const childOfLead = (id: string, overrides: Partial<ThreadShell> = {}) =>
    makeThread(id, "p1", {
      lineage: { parentThreadId: "lead-1", relationshipToParent: "subagent", rootThreadId: "lead-1" },
      ...overrides,
    });

  const workerOld = childOfLead("w-old", {
    status: "running",
    createdAt: "2026-01-01T10:00:00Z",
    updatedAt: "2026-01-01T10:00:00Z",
  });
  const workerNew = childOfLead("w-new", {
    status: "running",
    createdAt: "2026-01-01T11:00:00Z",
    updatedAt: "2026-01-01T11:00:00Z",
  });
  const workerWaiting = childOfLead("w-wait", {
    status: "idle",
    pendingRequestCount: 1,
    createdAt: "2026-01-01T09:30:00Z",
    updatedAt: "2026-01-01T09:30:00Z",
  });
  const workerIdleAttention = childOfLead("w-attn", {
    status: "idle",
    createdAt: "2026-01-01T12:00:00Z",
    updatedAt: "2026-01-01T12:00:00Z",
  });
  const attentionIds = new Set<ThreadId>(["w-attn" as ThreadId]);

  const initial = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads: [lead, workerOld, workerNew, workerWaiting, workerIdleAttention],
      attentionCount: 1,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: attentionIds,
  });
  expect(initial.map((r) => r.row.thread.id)).toEqual([
    "lead-1",
    "w-new",
    "w-old",
    "w-wait",
    "w-attn",
  ]);

  // Streaming updatedAt jumps far ahead on w-old and w-wait; order stays locked.
  const streamed = buildTopicTreeRows({
    entry: {
      environmentId: envId,
      environmentName: "Local",
      connectionState: "connected",
      topic,
      threads: [
        lead,
        { ...workerOld, updatedAt: "2026-01-09T23:59:59Z" },
        { ...workerNew, updatedAt: "2026-01-01T11:00:01Z" },
        { ...workerWaiting, updatedAt: "2026-01-10T00:00:00Z" },
        { ...workerIdleAttention, updatedAt: "2026-01-11T00:00:00Z" },
      ],
      attentionCount: 1,
    },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: attentionIds,
  });
  expect(streamed.map((r) => r.row.thread.id)).toEqual([
    "lead-1",
    "w-new",
    "w-old",
    "w-wait",
    "w-attn",
  ]);

  // Project-mode sidebar rows stay anchored by createdAt/unsettledAt rather than updatedAt.
  const projA = makeThread("proj-a", "p1", {
    status: "running",
    createdAt: "2026-01-01T08:00:00Z",
    updatedAt: "2026-01-05T00:00:00Z",
  });
  const projB = makeThread("proj-b", "p1", {
    status: "running",
    createdAt: "2026-01-01T09:00:00Z",
    updatedAt: "2026-01-01T09:00:00Z",
  });
  expect(buildSidebarThreadRows([projA, projB], "", "all", "P1").map((r) => r.thread.id)).toEqual([
    "proj-b",
    "proj-a",
  ]);
  expect(
    buildSidebarThreadRows(
      [{ ...projA, unsettledAt: "2026-01-02T00:00:00Z" }, projB],
      "",
      "all",
      "P1",
    ).map((r) => r.thread.id),
  ).toEqual(["proj-a", "proj-b"]);
});

test("individually archived child of an active Topic appears in Archived dock and filter and excludes Leads and archived Topics", () => {
  const envId = "env1" as EnvironmentId;
  const p1 = makeProject("p1", "Alpha");
  const activeTopic = makeTopic({ id: "topic-active", leadThreadId: "lead-active" as ThreadId });
  const archivedTopic = makeTopic({
    id: "topic-archived",
    leadThreadId: "lead-archived" as ThreadId,
    status: "archived",
    archivedAt: "2026-01-05T00:00:00Z",
  });
  const activeLead = makeThread("lead-active", "scratch-1");
  const archivedWorker = makeThread("worker-arc", "p1", {
    title: "Archived Worker",
    archivedAt: "2026-01-04T00:00:00Z",
    lineage: { parentThreadId: "lead-active", relationshipToParent: "subagent", rootThreadId: "lead-active" },
  });
  const liveWorker = makeThread("worker-live", "p1", {
    lineage: { parentThreadId: "lead-active", relationshipToParent: "subagent", rootThreadId: "lead-active" },
  });
  const archivedTopicLead = makeThread("lead-archived", "scratch-1", {
    archivedAt: "2026-01-05T00:00:00Z",
  });
  const archivedTopicChild = makeThread("worker-in-archived-topic", "p1", {
    archivedAt: "2026-01-05T00:00:00Z",
    lineage: { parentThreadId: "lead-archived", relationshipToParent: "subagent", rootThreadId: "lead-archived" },
  });
  const allThreads = [activeLead, archivedWorker, liveWorker, archivedTopicLead, archivedTopicChild];

  const archivedIds = collectActiveTopicArchivedChildIdsByEnv(
    new Map([[envId, [activeTopic, archivedTopic]]]),
    new Map([[envId, allThreads]]),
  ).get(envId);
  expect(archivedIds ? Array.from(archivedIds) : []).toEqual(["worker-arc"]);

  const archivedKeys = new Set([threadIdentityKey(envId, "worker-arc")]);
  const allSection = partitionSidebarThreadSections({
    environments: [{ environmentId: envId, environmentName: "Local", projects: [p1], threads: [archivedWorker] }],
    threadFilter: "all",
    archivedTopicChildKeys: archivedKeys,
  });
  expect(allSection.archived.map((e) => e.thread.id)).toEqual(["worker-arc"]);

  const archivedFilter = partitionSidebarThreadSections({
    environments: [{ environmentId: envId, environmentName: "Local", projects: [p1], threads: [archivedWorker] }],
    threadFilter: "archived",
    archivedTopicChildKeys: archivedKeys,
  });
  expect(archivedFilter.filtered.map((e) => e.thread.id)).toEqual(["worker-arc"]);

  // Restoring (archivedAt = null) removes it from the archived dock immediately.
  const restored = { ...archivedWorker, archivedAt: null };
  const afterRestoreIds = collectActiveTopicArchivedChildIdsByEnv(
    new Map([[envId, [activeTopic]]]),
    new Map([[envId, [activeLead, restored, liveWorker]]]),
  ).get(envId);
  expect(afterRestoreIds).toBeUndefined();
});

test("resolveSidebarThreadTitleClass uses pure typography hierarchy for unread, active, read, and Topic Lead rows", () => {
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: true, active: false, unread: false }),
  ).toBe("font-semibold text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: true, active: true, unread: false }),
  ).toBe("font-semibold text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: true, active: false, unread: true }),
  ).toBe("font-semibold text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: false, active: false, unread: true }),
  ).toBe("font-semibold text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: false, active: true, unread: true }),
  ).toBe("font-semibold text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: false, active: true, unread: false }),
  ).toBe("font-medium text-sidebar-accent-foreground");
  expect(
    resolveSidebarThreadTitleClass({ isTopicLead: false, active: false, unread: false }),
  ).toBe("text-sidebar-foreground/75");
});

test("completed unpinned Worker stays discoverable while user acceptance attention is pending", () => {
  const envId = "env_local" as EnvironmentId;
  const topic = makeTopic({ id: "topic-acc", leadThreadId: "lead-acc", title: "Release" });
  const lead = makeThread("lead-acc", "p1", { title: "Release", status: "idle" });
  const worker = makeThread("w-pending-accept", "p1", {
    title: "Write report",
    status: "idle",
    activeRunId: null,
    pendingRequestCount: 0,
    attachedTopicId: "topic-acc",
    lineage: {
      parentThreadId: "lead-acc" as ThreadId,
      relationshipToParent: "subagent",
      rootThreadId: "lead-acc" as ThreadId,
    },
  });

  const baseEntry = {
    environmentId: envId,
    environmentName: "Local",
    connectionState: "connected" as const,
    topic,
    threads: [lead, worker],
    attentionCount: 1,
    actionableAttentionCount: 1,
  };

  // While the acceptance_decision item is projected on the Worker thread, it is not folded.
  const pendingRows = buildTopicTreeRows({
    entry: baseEntry,
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: new Set<ThreadId>(["w-pending-accept" as ThreadId]),
  });
  expect(pendingRows.map((r) => r.row.thread.id)).toEqual(["lead-acc", "w-pending-accept"]);
  expect(pendingRows[0]?.row.childCount).toBe(1);

  // Once resolved, the idle unpinned Worker folds away cleanly.
  const resolvedRows = buildTopicTreeRows({
    entry: { ...baseEntry, attentionCount: 0, actionableAttentionCount: 0 },
    showArchived: false,
    searchQuery: "",
    threadFilter: "all",
    attentionThreadIds: new Set<ThreadId>(),
  });
  expect(resolvedRows.map((r) => r.row.thread.id)).toEqual(["lead-acc"]);
  expect(resolvedRows[0]?.row.childCount).toBe(0);
});
