import { manualRoute } from "../runtime/routes";
import { expect, test } from "nsh/test";

import type {
  EnvironmentId,
  PendingAttentionItem,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";
import {
  ClientRegistry,
  EnvironmentStore,
  isThreadUnreadEffective,
  pendingAttentionThreadKey,
  pendingAttentionTopicKey,
  type SavedEnvironment,
} from "../runtime";
import {
  buildSidebarEnvironmentThreadIndex,
  buildSidebarListRows,
  buildTopicTreeRows,
  type SidebarListEnvironmentInput,
} from "./sidebarListRows";
import {
  buildGroupedThreadRows,
  buildSidebarProjectGroups,
  buildSidebarThreadRows,
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  indexThreadsByProjectIdByEnv,
  makeSidebarProjectEntry,
  sortSidebarProjectEntries,
} from "./sidebarOrganization";
import { partitionSidebarThreadSections } from "./sidebarThreadSections";

function isoAt(minuteOffset: number): string {
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  return new Date(baseMs + minuteOffset * 60_000).toISOString();
}

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  minuteOffset: number,
): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: isoAt(minuteOffset),
    updatedAt: isoAt(minuteOffset + 10),
    archivedAt: null,
  };
}

function makeTopic(
  id: string,
  leadThreadId: string,
  title: string,
  projectIds: readonly string[],
  minuteOffset: number,
): TopicShell {
  return {
    id: id as TopicId,
    slug: id,
    title,
    briefMd: "",
    briefRevision: 1,
    leadThreadId: leadThreadId as ThreadId,
    leadMode: "full",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 4,
    status: "active",
    revision: 1,
    projects: projectIds.map((projectId, idx) => ({
      topicId: id as TopicId,
      projectId: projectId as ProjectId,
      isPrimary: idx === 0,
      note: "",
      addedAt: isoAt(minuteOffset),
    })),
    createdAt: isoAt(minuteOffset),
    updatedAt: isoAt(minuteOffset + 5),
  };
}

function makeThread(
  id: string,
  projectId: string | null,
  minuteOffset: number,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id: id as ThreadId,
    projectId: projectId as ProjectId | null,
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
    latestMessagePreview: `preview ${id}`,
    createdAt: isoAt(minuteOffset),
    updatedAt: isoAt(minuteOffset + 1),
    archivedAt: null,
    ...overrides,
  };
}

function makeAttention(
  requestId: string,
  threadId: string,
  topicId: string | undefined,
  minuteOffset: number,
  requestKind: PendingAttentionItem["requestKind"] = "permission",
): PendingAttentionItem {
  return {
    requestId,
    threadId: threadId as ThreadId,
    ...(topicId !== undefined ? { topicId: topicId as TopicId } : {}),
    requestKind,
    title: `Attention ${requestId}`,
    createdAt: isoAt(minuteOffset),
  };
}

function attachMockStore(
  registry: ClientRegistry,
  saved: SavedEnvironment,
  store: EnvironmentStore,
): void {
  const internal = registry as unknown as {
    connections: Map<
      EnvironmentId,
      {
        environmentId: EnvironmentId;
        saved: SavedEnvironment;
        store: EnvironmentStore;
        supervisor: { stop: () => void };
      }
    >;
    connectionsRevision: { update: (fn: (n: number) => number) => void };
  };
  internal.connections.set(saved.environmentId, {
    environmentId: saved.environmentId,
    saved,
    store,
    supervisor: { stop: () => {} },
  });
  registry.environments.set([...registry.environments(), saved]);
  internal.connectionsRevision.update((n) => n + 1);
}

function makeSavedEnv(id: string, displayName: string): SavedEnvironment {
  return {
    environmentId: id as EnvironmentId,
    displayName,
    routes: [manualRoute("http://127.0.0.1:8080")],
    host: "127.0.0.1",
    port: 8080,
    useTls: false,
    token: `tok-${id}`,
    sessionId: `sess-${id}`,
    maxRuntimeMode: "full-access",
  };
}

interface ScalingDataset {
  readonly envIds: readonly EnvironmentId[];
  readonly projectsByEnv: Map<EnvironmentId, ProjectShell[]>;
  readonly topicsByEnv: Map<EnvironmentId, TopicShell[]>;
  readonly threadsByEnv: Map<EnvironmentId, ThreadShell[]>;
  readonly attentionByEnv: Map<EnvironmentId, PendingAttentionItem[]>;
}

function buildScalingDataset(): ScalingDataset {
  const envIds: EnvironmentId[] = ["env-a", "env-b"];
  const projectsByEnv = new Map<EnvironmentId, ProjectShell[]>();
  const topicsByEnv = new Map<EnvironmentId, TopicShell[]>();
  const threadsByEnv = new Map<EnvironmentId, ThreadShell[]>();
  const attentionByEnv = new Map<EnvironmentId, PendingAttentionItem[]>();

  let seq = 0;
  for (let e = 0; e < envIds.length; e += 1) {
    const envId = envIds[e]!;
    const projects: ProjectShell[] = [];
    const topics: TopicShell[] = [];
    const threads: ThreadShell[] = [];
    const attention: PendingAttentionItem[] = [];

    // 12 projects per env (24 total); first 6 share paths across envs to exercise grouping.
    for (let p = 0; p < 12; p += 1) {
      const workspaceRoot = p < 6 ? `/repos/shared-${p}` : `/repos/${envId}-proj-${p}`;
      projects.push(makeProject(`p-${e}-${p}`, `Project ${p}`, workspaceRoot, seq++));
    }

    // 12 topics per env (24 total), each with lead + workers + grandchild + attached thread.
    for (let k = 0; k < 12; k += 1) {
      const topicId = `topic-${e}-${k}`;
      const leadId = `lead-${e}-${k}`;
      const primaryProj = projects[k]!.id;
      const secondaryProj = projects[(k + 1) % projects.length]!.id;
      const multiRepo = k % 3 === 0;
      topics.push(
        makeTopic(
          topicId,
          leadId,
          `Topic ${e}-${k}`,
          multiRepo ? [primaryProj, secondaryProj] : [primaryProj],
          seq++,
        ),
      );
      threads.push(
        makeThread(leadId, null, seq++, {
          status: k % 4 === 0 ? "running" : "idle",
        }),
      );
      const worker1Id = `worker-${e}-${k}-1`;
      const worker2Id = `worker-${e}-${k}-2`;
      const grandchildId = `grand-${e}-${k}`;
      const attachedId = `attached-${e}-${k}`;
      threads.push(
        makeThread(worker1Id, primaryProj, seq++, {
          status: k % 3 === 0 ? "running" : "idle",
          lineage: {
            parentThreadId: leadId as ThreadId,
            relationshipToParent: "subagent",
            rootThreadId: leadId as ThreadId,
          },
          ...(k % 5 === 0 ? { pinnedAt: isoAt(seq) } : {}),
        }),
      );
      threads.push(
        makeThread(worker2Id, multiRepo ? secondaryProj : primaryProj, seq++, {
          status: k % 4 === 1 ? "waiting_approval" : "idle",
          ...(k % 2 === 0 ? { settledOverride: "settled" as const, settledAt: isoAt(seq) } : {}),
          lineage: {
            parentThreadId: leadId as ThreadId,
            relationshipToParent: "subagent",
            rootThreadId: leadId as ThreadId,
          },
        }),
      );
      threads.push(
        makeThread(grandchildId, primaryProj, seq++, {
          status: k % 6 === 0 ? "running" : "idle",
          lineage: {
            parentThreadId: worker1Id as ThreadId,
            relationshipToParent: "subagent",
            rootThreadId: leadId as ThreadId,
          },
        }),
      );
      threads.push(
        makeThread(attachedId, primaryProj, seq++, {
          attachedTopicId: topicId as TopicId,
        }),
      );
      // 2 attention items per topic + 1 topicless item for every third topic.
      attention.push(
        makeAttention(`req-${e}-${k}-1`, worker1Id, topicId, 1_000 - k * 3 - e),
      );
      attention.push(
        makeAttention(
          `req-${e}-${k}-2`,
          worker2Id,
          topicId,
          1_000 - k * 3 - e - 1,
          k % 4 === 0 ? "automation_paused" : "permission",
        ),
      );
      if (k % 3 === 0) {
        attention.push(
          makeAttention(`req-${e}-${k}-standalone`, worker1Id, undefined, 1_000 - k),
        );
      }
    }

    // 10 project threads per project (240 total) + 12 standalone threads per env (24 total).
    // Combined with 120 topic threads = 384 total threads across 24 topics & 24 projects.
    for (let p = 0; p < projects.length; p += 1) {
      const projectId = projects[p]!.id;
      for (let t = 0; t < 10; t += 1) {
        const id = `t-${e}-${p}-${t}`;
        threads.push(
          makeThread(id, projectId, seq++, {
            ...(t === 0 ? { pinnedAt: isoAt(seq) } : {}),
            ...(t === 8 ? { settledOverride: "settled" as const, settledAt: isoAt(seq) } : {}),
            archivedAt: t === 9 ? isoAt(seq) : null,
            ...(t === 7 ? { snoozedUntil: isoAt(5_000 + p * 10 + e) } : {}),
            ...(t % 3 === 0 ? { unsettledAt: isoAt(seq + 50) } : {}),
            lastActivityAt: t % 2 === 0 ? isoAt(seq + 100) : isoAt(seq),
            lastVisitedAt: isoAt(seq + 20),
            unreadOverride: t === 1,
          }),
        );
      }
    }
    for (let s = 0; s < 12; s += 1) {
      threads.push(
        makeThread(`general-${e}-${s}`, null, seq++, {
          ...(s === 0 ? { pinnedAt: isoAt(seq) } : {}),
          lastActivityAt: isoAt(seq + 30),
          lastVisitedAt: isoAt(seq),
        }),
      );
    }

    projectsByEnv.set(envId, projects);
    topicsByEnv.set(envId, topics);
    threadsByEnv.set(envId, threads);
    attentionByEnv.set(envId, attention);
  }

  return { envIds, projectsByEnv, topicsByEnv, threadsByEnv, attentionByEnv };
}

test("ClientRegistry pendingAttentionIndex indexes by topic and thread in O(1) with collision-free keys", () => {
  const dataset = buildScalingDataset();
  const registry = new ClientRegistry();
  const stores = new Map<EnvironmentId, EnvironmentStore>();

  for (const envId of dataset.envIds) {
    const store = new EnvironmentStore(envId);
    store.connectionState.set(envId === "env-a" ? "connected" : "disconnected");
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: dataset.projectsByEnv.get(envId)!,
      topics: dataset.topicsByEnv.get(envId)!,
      threads: dataset.threadsByEnv.get(envId)!,
      pendingAttention: dataset.attentionByEnv.get(envId)!,
    });
    stores.set(envId, store);
    attachMockStore(registry, makeSavedEnv(envId, `Host ${envId}`), store);
  }

  const index1 = registry.pendingAttentionIndex();
  const index2 = registry.pendingAttentionIndex();
  expect(index1).toBe(index2);

  const all = registry.getAllPendingAttention();
  expect(all.length).toBe(56);

  // Verify every topic bucket matches linear filter in exact createdAt order.
  for (const envId of dataset.envIds) {
    for (const topic of dataset.topicsByEnv.get(envId)!) {
      const expected = all.filter(
        (entry) => entry.environmentId === envId && entry.item.topicId === topic.id,
      );
      const indexed = registry.pendingAttentionByTopicKey(envId, topic.id);
      const compat = registry.getTopicPendingAttention(envId, topic.id);
      expect(indexed.map((e) => e.key)).toEqual(expected.map((e) => e.key));
      expect(compat.map((e) => e.key)).toEqual(expected.map((e) => e.key));
      expect(indexed.every((e) => e.stale === (envId === "env-b"))).toBe(true);
      if ((topic.projects?.length ?? 0) >= 2) {
        expect(indexed.every((e) => typeof e.projectTitle === "string")).toBe(true);
      }
    }
  }

  // Verify thread buckets include both topic-scoped and topicless attention items.
  const firstEnvId = dataset.envIds[0]!;
  const firstWorkerId = dataset.threadsByEnv
    .get(firstEnvId)!
    .find((t) => t.id === "worker-0-0-1")!.id;
  const expectedForWorker = all.filter(
    (entry) => entry.environmentId === firstEnvId && entry.item.threadId === firstWorkerId,
  );
  expect(
    registry.pendingAttentionByThreadKey(firstEnvId, firstWorkerId).map((e) => e.key),
  ).toEqual(expectedForWorker.map((e) => e.key));
  expect(expectedForWorker.length).toBe(2);

  // Verify key helper avoids delimiter collisions.
  expect(pendingAttentionTopicKey("env:1", "topic")).not.toBe(
    pendingAttentionTopicKey("env", "1:topic"),
  );
  expect(pendingAttentionThreadKey("env:1", "thread")).not.toBe(
    pendingAttentionThreadKey("env", "1:thread"),
  );

  // Verify reactive update when clearing attention on one store.
  const storeA = stores.get("env-a")!;
  storeA.applyShellMessage({
    type: "attentionUpdated",
    seq: 2,
    items: [],
  });
  const indexAfterClear = registry.pendingAttentionIndex();
  expect(indexAfterClear).not.toBe(index1);
  expect(registry.pendingAttentionByTopicKey("env-a", "topic-0-0")).toEqual([]);
  expect(registry.pendingAttentionByTopicKey("env-b", "topic-1-0").length).toBe(2);

  // Short-circuit: when no attention items exist, thread updates do not recompute index.
  stores.get("env-b")!.applyShellMessage({
    type: "attentionUpdated",
    seq: 2,
    items: [],
  });
  const emptyIndex1 = registry.pendingAttentionIndex();
  expect(emptyIndex1.all.length).toBe(0);
  stores.get("env-b")!.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: makeThread("new-thread", "p-1-0", 9999),
  });
  expect(registry.pendingAttentionIndex()).toBe(emptyIndex1);
});

test("buildSidebarEnvironmentThreadIndex and pre-indexed sidebar helpers preserve exact parity at 380+ threads", () => {
  const dataset = buildScalingDataset();
  const envId = dataset.envIds[0]!;
  const envThreads = dataset.threadsByEnv.get(envId)!;
  const envTopics = dataset.topicsByEnv.get(envId)!;

  // Include an unlisted side chat under a topic lead and a topic with a missing lead thread.
  const sideChat = makeThread("side-0-0", "p-0-0", 900, {
    sideChat: true,
    lineage: {
      parentThreadId: "lead-0-0" as ThreadId,
      relationshipToParent: "fork",
      rootThreadId: "lead-0-0" as ThreadId,
    },
  });
  const missingLeadTopic = makeTopic("topic-missing-lead", "missing-lead", "Missing", ["p-0-0"], 10);
  const augmentedThreads = [...envThreads, sideChat];
  const augmentedTopics = [...envTopics, missingLeadTopic];

  const envIndex = buildSidebarEnvironmentThreadIndex(augmentedThreads, augmentedTopics);
  expect(envIndex.byId.get("side-0-0")).toBeDefined();
  expect(envIndex.listedById.get("side-0-0")).toBeUndefined();
  expect(envIndex.byId.get("missing-lead")).toBeUndefined();
  expect(envIndex.threadsByTopicId.get("topic-missing-lead")).toEqual([]);
  expect(
    envIndex.threadsByTopicId.get("topic-0-0")?.some((t) => t.id === "side-0-0"),
  ).toBe(false);
  expect(
    envIndex.threadsByTopicId.get("topic-0-0")?.some((t) => t.id === "grand-0-0"),
  ).toBe(true);
  expect(
    envIndex.threadsByTopicId.get("topic-0-0")?.some((t) => t.id === "attached-0-0"),
  ).toBe(true);

  // Parity for buildTopicTreeRows with and without envIndex.
  for (const topic of augmentedTopics) {
    const baseInput = {
      entry: {
        environmentId: envId,
        environmentName: "Host A",
        connectionState: "connected" as const,
        topic,
        threads: augmentedThreads,
        attentionCount: 2,
        actionableAttentionCount: 1,
      },
      showArchived: false,
      searchQuery: "",
      threadFilter: "all" as const,
    };
    const withoutIndex = buildTopicTreeRows(baseInput);
    const withIndex = buildTopicTreeRows({ ...baseInput, envIndex });
    expect(withIndex).toEqual(withoutIndex);
  }

  // Parity for sortSidebarProjectEntries across all sort orders.
  const entriesA = dataset.projectsByEnv
    .get(envId)!
    .map((p) => makeSidebarProjectEntry(envId, "Host A", "connected", p));
  const threadsByProjectByEnv = indexThreadsByProjectIdByEnv(dataset.threadsByEnv);
  const manualOrder = entriesA
    .slice()
    .reverse()
    .map((e) => e.identityKey);
  for (const sortOrder of ["updated_at", "created_at", "manual"] as const) {
    const withoutIndex = sortSidebarProjectEntries(
      entriesA,
      dataset.threadsByEnv,
      sortOrder,
      manualOrder,
    );
    const withIndex = sortSidebarProjectEntries(
      entriesA,
      dataset.threadsByEnv,
      sortOrder,
      manualOrder,
      threadsByProjectByEnv,
    );
    expect(withIndex.map((e) => e.identityKey)).toEqual(withoutIndex.map((e) => e.identityKey));
  }

  // Parity for buildSidebarProjectGroups & buildGroupedThreadRows.
  const allEntries = dataset.envIds.flatMap((id) =>
    dataset.projectsByEnv
      .get(id)!
      .map((p) => makeSidebarProjectEntry(id, `Host ${id}`, "connected", p)),
  );
  const prefs = {
    ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
    projectGroupingMode: "repository_path" as const,
  };
  const groupsWithout = buildSidebarProjectGroups({
    entries: allEntries,
    threadsByEnv: dataset.threadsByEnv,
    preferences: prefs,
    activeEnvironmentId: "env-a",
  });
  const groupsWith = buildSidebarProjectGroups({
    entries: allEntries,
    threadsByEnv: dataset.threadsByEnv,
    threadsByProjectByEnv,
    preferences: prefs,
    activeEnvironmentId: "env-a",
  });
  expect(groupsWith.map((g) => g.groupKey)).toEqual(groupsWithout.map((g) => g.groupKey));
  for (const group of groupsWith) {
    const rowsWithout = buildGroupedThreadRows(
      group.members,
      dataset.threadsByEnv,
      "",
      "all",
      group.displayName,
    );
    const rowsWith = buildGroupedThreadRows(
      group.members,
      dataset.threadsByEnv,
      "",
      "all",
      group.displayName,
      undefined,
      undefined,
      threadsByProjectByEnv,
    );
    expect(rowsWith.map((r) => r.threadKey)).toEqual(rowsWithout.map((r) => r.threadKey));
  }

  // Parity for buildSidebarListRows in both separate and grouped modes (with and without search).
  const envInputs: SidebarListEnvironmentInput[] = dataset.envIds.map((id) => ({
    environmentId: id,
    displayName: `Host ${id}`,
    hostPort: "127.0.0.1:8080",
    connectionState: "connected",
    shellHydrated: true,
    isActiveEnvironment: id === "env-a",
    projects: dataset.projectsByEnv.get(id)!,
  }));
  const envIndexesByEnv = new Map(
    dataset.envIds.map((id) => [
      id,
      buildSidebarEnvironmentThreadIndex(
        dataset.threadsByEnv.get(id)!,
        dataset.topicsByEnv.get(id)!,
      ),
    ]),
  );
  const unifiedSections = partitionSidebarThreadSections({
    environments: envInputs.map((env) => ({
      environmentId: env.environmentId,
      environmentName: env.displayName,
      projects: env.projects,
      threads: dataset.threadsByEnv.get(env.environmentId)!,
    })),
  });

  for (const mode of ["separate", "repository_path"] as const) {
    for (const searchQuery of ["", "Thread t-0-3"]) {
      const baseListInput = {
        environments: envInputs,
        visibleEnvironments: envInputs,
        allProjectCount: allEntries.length,
        isUnifiedMode: false,
        orgPrefs: {
          ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
          threadListMode: "projects" as const,
          projectGroupingMode: mode,
        },
        searchQuery,
        threadFilter: "all" as const,
        scopedProject: null,
        showProjectBadge: true,
        hasNewThreadTarget: true,
        defaultEnvId: "env-a" as EnvironmentId,
        unifiedSections,
        unifiedSnoozedExpanded: false,
        unifiedSettledExpanded: false,
        visibleProjectGroups: groupsWith,
        visibleGroupKeyRows: groupsWith.map((g) => g.members.map((m) => m.identityKey)),
        threadsByEnv: dataset.threadsByEnv,
        collapsedProjects: {},
        snoozedKeys: new Set<string>(),
        showBottomSnoozedShelf: false,
        bottomSnoozedExpanded: false,
        snoozedShelfEntries: [],
      };
      const rowsWithout = buildSidebarListRows(baseListInput);
      const rowsWith = buildSidebarListRows({
        ...baseListInput,
        envIndexesByEnv,
        threadsByProjectByEnv,
      });
      expect(rowsWith.map((r) => r.key)).toEqual(rowsWithout.map((r) => r.key));
    }
  }
});

test("Schwartzian sorting bounds Date.parse calls to O(N) across 380+ threads", () => {
  const dataset = buildScalingDataset();
  const envThreads = dataset.threadsByEnv.get("env-a")!;
  const totalThreads = dataset.envIds.reduce(
    (acc, id) => acc + dataset.threadsByEnv.get(id)!.length,
    0,
  );
  expect(totalThreads).toBeGreaterThanOrEqual(300);

  const topicChildren: ThreadShell[] = [];
  const bigLead = makeThread("big-lead", null, 0);
  topicChildren.push(bigLead);
  for (let i = 0; i < 200; i += 1) {
    topicChildren.push(
      makeThread(`big-w-${i}`, "p-0-0", i + 1, {
        ...(i % 2 === 0 ? { settledOverride: "settled" as const, settledAt: isoAt(i + 5) } : {}),
        lineage: {
          parentThreadId: "big-lead" as ThreadId,
          relationshipToParent: "subagent",
          rootThreadId: "big-lead" as ThreadId,
        },
      }),
    );
  }
  const bigTopic = makeTopic("big-topic", "big-lead", "Big Topic", ["p-0-0"], 0);
  const bigIndex = buildSidebarEnvironmentThreadIndex(topicChildren, [bigTopic]);

  const originalDateParse = Date.parse;
  let parseCalls = 0;
  Date.parse = (value: string) => {
    parseCalls += 1;
    return originalDateParse(value);
  };

  try {
    const startMs = performance.now();

    parseCalls = 0;
    const partition = partitionSidebarThreadSections({
      environments: dataset.envIds.map((id) => ({
        environmentId: id,
        environmentName: `Host ${id}`,
        projects: dataset.projectsByEnv.get(id)!,
        threads: dataset.threadsByEnv.get(id)!,
      })),
    });
    expect(partition.active.length).toBeGreaterThan(200);
    // At most 3 timestamp fields parsed per thread (createdAt, unsettledAt/settledAt/archivedAt, snoozedUntil).
    expect(parseCalls).toBeLessThanOrEqual(totalThreads * 3);

    parseCalls = 0;
    const flatRows = buildSidebarThreadRows(envThreads, "", "all", "");
    expect(flatRows.length).toBeGreaterThan(100);
    expect(parseCalls).toBeLessThanOrEqual(envThreads.length * 3);

    parseCalls = 0;
    const bigRows = buildTopicTreeRows({
      entry: {
        environmentId: "env-a",
        environmentName: "Host A",
        connectionState: "connected",
        topic: bigTopic,
        threads: topicChildren,
        attentionCount: 0,
      },
      showArchived: true,
      searchQuery: "",
      threadFilter: "all",
      envIndex: bigIndex,
    });
    expect(bigRows.length).toBe(201);
    expect(parseCalls).toBeLessThanOrEqual(topicChildren.length * 2);

    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(2_000);
  } finally {
    Date.parse = originalDateParse;
  }
});

test("isThreadUnreadEffective matches store.isThreadUnread across all threads in O(T)", () => {
  const dataset = buildScalingDataset();
  const store = new EnvironmentStore("env-a");
  const threads = dataset.threadsByEnv.get("env-a")!;
  store.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: dataset.projectsByEnv.get("env-a")!,
    threads,
  });
  store.setActiveThread(threads[10]!.id);
  const storeActiveThreadId = store.activeThreadId();

  for (const thread of threads) {
    expect(isThreadUnreadEffective(thread, thread.id === storeActiveThreadId)).toBe(
      store.isThreadUnread(thread.id),
    );
  }
});
