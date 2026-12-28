import { expect, test } from "nsh/test";
import type { EnvironmentId, ProjectId, ProjectShell, ThreadId, ThreadShell, TopicShell } from "../contracts";
import { buildTopicLeadMenuEntries } from "./sidebarContextMenu";
import {
  buildSidebarListRows,
  buildTopicTreeRows,
  collectTopicThreadIdsByEnv,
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
import {
  partitionSidebarThreadSections,
  SETTLED_SHELF_PAGE_SIZE,
} from "./sidebarThreadSections";

function makeProject(id: string, title: string, projectKind: "user" | "topic_scratch" = "user"): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot: `/repos/${id}`,
    projectKind,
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
    scratchProjectId: "scratch-1" as ProjectId,
    leadMode: "read_only",
    strictEnforcement: true,
    workerRuntimeCeiling: "full-access",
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
    { id: "lead-1", depth: 0, children: 2 },
    { id: "worker-1", depth: 1, children: 1 },
    { id: "grand-1", depth: 2, children: 0 },
    { id: "attached-1", depth: 1, children: 0 },
  ]);
  expect(expanded[0]?.topicLead).toEqual({
    environmentId: envId,
    topic,
    attentionCount: 2,
    isRunning: true,
    isWaitingApproval: false,
    activeActivity: "edit",
    isStale: false,
  });
  expect(expanded[1]?.topicLead).toBeUndefined();
  expect(expanded[1]?.runningSubagentCount).toBe(1);

  // Collapsing the Lead hides descendants but preserves aggregated running state.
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
  expect(leadCollapsed[0]?.row.childCount).toBe(2);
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
  });
  expect(workerCollapsed.map((r) => r.row.thread.id)).toEqual(["lead-1", "worker-1", "attached-1"]);
  expect(workerCollapsed[1]?.row.childCount).toBe(1);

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
      collapsed: false,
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
    "tree_thread",
    "section_divider",
    "unified_thread",
  ]);
  expect(rows[1]?.kind === "tree_thread" && rows[1].topicLead !== undefined).toBe(true);
  expect(rows[2]?.kind === "tree_thread" && rows[2].topicLead === undefined).toBe(true);
  expect(rows[2]?.kind === "tree_thread" && rows[2].row.depth === 1).toBe(true);

  const collapsedTopicList = buildSidebarListRows({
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
      collapsed: true,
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
  expect(collapsedTopicList.map((r) => r.kind)).toEqual([
    "topics_section_header",
    "section_divider",
    "unified_thread",
  ]);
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

test("buildTopicLeadMenuEntries exposes Topic actions and omits Fork, Settle, Snooze, and Group", () => {
  const activeMenu = buildTopicLeadMenuEntries({
    pinned: false,
    archived: false,
    unread: false,
    onOpenOverview: () => {},
    onTogglePin: () => {},
    onMarkUnread: () => {},
    onToggleArchive: () => {},
    onCopyThreadId: () => {},
  });
  const activeIds = activeMenu.map((e) => e.id);
  expect(activeIds).toContain("topic-open-overview");
  expect(activeIds).toContain("thread-pin");
  expect(activeIds).toContain("thread-mark-unread");
  expect(activeIds).toContain("topic-archive");
  expect(activeIds).toContain("thread-copy-id");
  expect(activeIds).not.toContain("thread-fork");
  expect(activeIds).not.toContain("thread-fork-side-chat");
  expect(activeIds).not.toContain("thread-settle");
  expect(activeIds).not.toContain("thread-snooze");
  expect(activeIds).not.toContain("thread-group");

  const archivedMenu = buildTopicLeadMenuEntries({
    pinned: true,
    archived: true,
    unread: true,
    onOpenOverview: () => {},
    onTogglePin: () => {},
    onToggleArchive: () => {},
    onCopyThreadId: () => {},
  });
  const archivedIds = archivedMenu.map((e) => e.id);
  expect(archivedIds).toContain("thread-unpin");
  expect(archivedIds).toContain("topic-restore");
  expect(archivedIds).not.toContain("thread-mark-unread");
});
