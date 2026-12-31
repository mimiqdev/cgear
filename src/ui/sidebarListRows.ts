import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadActivityKind,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";
import { isThreadUnreadEffective, type ConnectionState } from "../runtime";
import { buildSameTitleProjectMap } from "./AddProjectDialog";
import {
  compareDescTimestamps,
  formatHostPort,
  parseSortableTimestamp,
  type ThreadTreeRow,
} from "./logic";
import { isListedSidebarThread } from "./sideChat";
import {
  buildGroupedThreadRows,
  buildSidebarThreadRows,
  indexThreadsByProjectIdByEnv,
  isPinnedThread,
  makeSidebarProjectEntry,
  projectIdentityKey,
  safeDomToken,
  sortSidebarProjectEntries,
  threadIdentityKey,
  type SidebarOrganizationPreferences,
  type SidebarProjectEntry,
  type SidebarProjectGroup,
  type SidebarProjectGroupingMode,
  type SidebarProjectSortOrder,
  type SidebarThreadFilter,
  type ThreadsByProjectByEnv,
} from "./sidebarOrganization";
import type { SidebarVisibleThreadEntry } from "./sidebarSelection";
import {
  SETTLED_SHELF_PAGE_SIZE,
  type SidebarThreadSectionPartition,
  type UnifiedThreadEntry,
} from "./sidebarThreadSections";

export interface TopicLeadMeta {
  readonly environmentId: EnvironmentId;
  readonly topic: TopicShell;
  readonly attentionCount: number;
  readonly actionableAttentionCount?: number;
  readonly isRunning: boolean;
  readonly runningCount: number;
  readonly runningStartedAtMs: number | null;
  readonly hasUnread: boolean;
  readonly isWaitingApproval: boolean;
  readonly activeActivity: ThreadActivityKind | null;
  readonly isStale: boolean;
}

export type TopicLeadStatusKind = "running" | "waiting" | "paused" | "idle";

export interface TopicLeadStatusPresentation {
  readonly kind: TopicLeadStatusKind;
  readonly label: string;
  readonly tooltip: string;
  readonly accessibilityLabel: string;
  readonly dotClass: string;
  readonly textClass: string;
}

export function resolveTopicLeadStatus(
  meta: Pick<
    TopicLeadMeta,
    "isRunning" | "isWaitingApproval" | "attentionCount" | "actionableAttentionCount" | "topic"
  > & { readonly runningCount?: number },
): TopicLeadStatusPresentation {
  if (meta.isRunning) {
    const runningCount = meta.runningCount ?? 1;
    const runningLabel =
      runningCount > 1 ? `Running (${runningCount} active)` : "Running";
    return {
      kind: "running",
      label: "Running",
      tooltip: runningLabel,
      accessibilityLabel: `Status: ${runningLabel}`,
      dotClass: "bg-emerald-500",
      textClass: "text-emerald-600 dark:text-emerald-400",
    };
  }
  const waitingAttentionCount = meta.actionableAttentionCount ?? meta.attentionCount;
  if (meta.isWaitingApproval || waitingAttentionCount > 0) {
    const waitingLabel =
      waitingAttentionCount > 0
        ? `Waiting for approval (${waitingAttentionCount})`
        : "Waiting for approval";
    return {
      kind: "waiting",
      label: "Waiting",
      tooltip: waitingLabel,
      accessibilityLabel: `Status: ${waitingLabel}`,
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
    };
  }
  if (meta.topic.automationPaused) {
    return {
      kind: "paused",
      label: "Paused",
      tooltip: "Automation paused",
      accessibilityLabel: "Status: Paused",
      dotClass: "bg-muted-foreground/50",
      textClass: "text-muted-foreground",
    };
  }
  return {
    kind: "idle",
    label: "Idle",
    tooltip: "Idle",
    accessibilityLabel: "Status: Idle",
    dotClass: "bg-muted-foreground/35",
    textClass: "text-muted-foreground/70",
  };
}

export interface TopicSidebarEntryInput {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly connectionState: ConnectionState;
  readonly topic: TopicShell;
  readonly threads: readonly ThreadShell[];
  readonly attentionCount: number;
  readonly actionableAttentionCount?: number;
}

export interface TopicTreeRowResult {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly topicId: string;
  readonly scopeKey: string;
  readonly row: ThreadTreeRow;
  readonly topicLead?: TopicLeadMeta;
  readonly runningSubagentCount: number;
}

export function isTopicChildActiveOrRelevant(
  thread: ThreadShell,
  attentionThreadIds?: ReadonlySet<ThreadId>,
): boolean {
  if (thread.status === "running" || thread.activeRunId !== null) return true;
  if (thread.status === "waiting_approval" || thread.pendingRequestCount > 0) return true;
  if (attentionThreadIds?.has(thread.id) === true) return true;
  if (isPinnedThread(thread)) return true;
  const activePrLinks = (thread.pullRequests ?? []).filter(
    (link) => link.source !== "stack-dismissed",
  );
  if (
    activePrLinks.some(
      (link) =>
        link.snapshot === undefined ||
        link.snapshot === null ||
        link.snapshot.state === "open" ||
        link.snapshot.state === "draft",
    )
  ) {
    return true;
  }
  return false;
}

export interface SidebarTopicsSectionInput {
  readonly showArchived: boolean;
  readonly totalCount: number;
  readonly rows: readonly TopicTreeRowResult[];
  readonly showHeader: boolean;
  readonly showEmptyState: boolean;
}

interface TopicTreeNode {
  readonly thread: ThreadShell;
  readonly children: TopicTreeNode[];
}

function synthesizeTopicLeadThread(topic: TopicShell): ThreadShell {
  return {
    id: topic.leadThreadId,
    projectId: null,
    title: topic.title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: topic.defaultModelSelection?.instanceId ?? "",
    modelSelection: topic.defaultModelSelection ?? { instanceId: "", model: "" },
    runtimeMode: topic.workerRuntimeCeiling,
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: topic.leadThreadId,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: topic.createdAt,
    updatedAt: topic.updatedAt,
    archivedAt: topic.archivedAt ?? null,
  };
}

/**
 * Computes the transitive closure of thread IDs owned by any Topic in each environment:
 * each Topic's Lead thread, direct Workers (`parentThreadId === leadThreadId`),
 * explicitly attached threads (`attachedTopicId === topic.id`), and any deeper
 * descendants derived from them via `lineage.parentThreadId`.
 */
export function collectTopicThreadIdsByEnv(
  topicsByEnv: ReadonlyMap<EnvironmentId, readonly TopicShell[]>,
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
): Map<EnvironmentId, ReadonlySet<ThreadId>> {
  const result = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
  for (const [envId, topics] of topicsByEnv) {
    if (topics.length === 0) continue;
    const topicIds = new Set<string>();
    const ownedIds = new Set<ThreadId>();
    const queue: ThreadId[] = [];
    for (const topic of topics) {
      topicIds.add(topic.id);
      if (!ownedIds.has(topic.leadThreadId)) {
        ownedIds.add(topic.leadThreadId);
        queue.push(topic.leadThreadId);
      }
    }
    const threads = threadsByEnv.get(envId) ?? [];
    const childrenByParent = new Map<ThreadId, ThreadId[]>();
    for (const thread of threads) {
      const parentId = thread.lineage.parentThreadId;
      if (parentId !== null && parentId !== undefined) {
        const list = childrenByParent.get(parentId);
        if (list !== undefined) list.push(thread.id);
        else childrenByParent.set(parentId, [thread.id]);
      }
      if (
        thread.attachedTopicId !== undefined &&
        topicIds.has(thread.attachedTopicId) &&
        !ownedIds.has(thread.id)
      ) {
        ownedIds.add(thread.id);
        queue.push(thread.id);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      const children = childrenByParent.get(current);
      if (children === undefined) continue;
      for (const childId of children) {
        if (!ownedIds.has(childId)) {
          ownedIds.add(childId);
          queue.push(childId);
        }
      }
    }
    result.set(envId, ownedIds);
  }
  return result;
}

/**
 * Collects individually archived child/descendant thread IDs belonging to
 * active (non-archived) Topics in each environment. Topic Lead threads and
 * threads under archived Topics are excluded so they never duplicate the
 * Topics section or archived Topics view.
 */
export function collectActiveTopicArchivedChildIdsByEnv(
  topicsByEnv: ReadonlyMap<EnvironmentId, readonly TopicShell[]>,
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
): Map<EnvironmentId, ReadonlySet<ThreadId>> {
  const result = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
  for (const [envId, topics] of topicsByEnv) {
    if (topics.length === 0) continue;
    const leadThreadIds = new Set<ThreadId>();
    const activeTopicIds = new Set<string>();
    const ownedByActive = new Set<ThreadId>();
    const queue: ThreadId[] = [];
    for (const topic of topics) {
      leadThreadIds.add(topic.leadThreadId);
      const isArchivedTopic = topic.status === "archived" || Boolean(topic.archivedAt);
      if (!isArchivedTopic) {
        activeTopicIds.add(topic.id);
        if (!ownedByActive.has(topic.leadThreadId)) {
          ownedByActive.add(topic.leadThreadId);
          queue.push(topic.leadThreadId);
        }
      }
    }
    if (activeTopicIds.size === 0) continue;

    const threads = threadsByEnv.get(envId) ?? [];
    const byId = new Map<ThreadId, ThreadShell>();
    const childrenByParent = new Map<ThreadId, ThreadId[]>();
    for (const thread of threads) {
      byId.set(thread.id, thread);
      const parentId = thread.lineage.parentThreadId;
      if (parentId !== null && parentId !== undefined) {
        const list = childrenByParent.get(parentId);
        if (list !== undefined) list.push(thread.id);
        else childrenByParent.set(parentId, [thread.id]);
      }
      if (
        thread.attachedTopicId !== undefined &&
        activeTopicIds.has(thread.attachedTopicId) &&
        !ownedByActive.has(thread.id)
      ) {
        ownedByActive.add(thread.id);
        queue.push(thread.id);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      const children = childrenByParent.get(current);
      if (children === undefined) continue;
      for (const childId of children) {
        if (!ownedByActive.has(childId)) {
          ownedByActive.add(childId);
          queue.push(childId);
        }
      }
    }

    const archivedChildren = new Set<ThreadId>();
    for (const id of ownedByActive) {
      if (leadThreadIds.has(id)) continue;
      const thread = byId.get(id);
      if (thread !== undefined && isListedSidebarThread(thread) && thread.archivedAt !== null) {
        archivedChildren.add(id);
      }
    }
    if (archivedChildren.size > 0) {
      result.set(envId, archivedChildren);
    }
  }
  return result;
}

/**
 * Builds the flattened `ThreadTreeRow` list for a single Topic Lead and all
 * its descendant Workers/attached threads (supporting arbitrary nesting depth).
 * Aggregated running/approval state is always computed over all non-archived
 * members regardless of collapse state or search query.
 */
export interface SidebarEnvironmentThreadIndex {
  readonly byId: ReadonlyMap<ThreadId, ThreadShell>;
  readonly listedById: ReadonlyMap<ThreadId, ThreadShell>;
  readonly childrenByParent: ReadonlyMap<ThreadId, readonly ThreadShell[]>;
  readonly listedChildrenByParent: ReadonlyMap<ThreadId, readonly ThreadShell[]>;
  readonly attachedByTopicId: ReadonlyMap<TopicId, readonly ThreadShell[]>;
  readonly threadsByProjectId: ReadonlyMap<ProjectId, readonly ThreadShell[]>;
  readonly standaloneThreads: readonly ThreadShell[];
  readonly threadsByTopicId: ReadonlyMap<TopicId, readonly ThreadShell[]>;
}

const EMPTY_THREADS: readonly ThreadShell[] = [];

function collectListedTopicMemberIds(
  topic: TopicShell,
  listedChildrenByParent: ReadonlyMap<ThreadId, readonly ThreadShell[]>,
  attachedByTopicId: ReadonlyMap<TopicId, readonly ThreadShell[]>,
): Set<ThreadId> {
  const collectedIds = new Set<ThreadId>([topic.leadThreadId]);
  const queue: ThreadId[] = [topic.leadThreadId];
  const attached = attachedByTopicId.get(topic.id);
  if (attached !== undefined) {
    for (const thread of attached) {
      if (!collectedIds.has(thread.id)) {
        collectedIds.add(thread.id);
        queue.push(thread.id);
      }
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const children = listedChildrenByParent.get(current);
    if (children === undefined) continue;
    for (const child of children) {
      if (!collectedIds.has(child.id)) {
        collectedIds.add(child.id);
        queue.push(child.id);
      }
    }
  }
  return collectedIds;
}

/**
 * Pre-indexes an environment's threads once so sidebar grouping, Topic trees,
 * and standalone sections never repeat O(T) scans inside O(P) / O(K) loops.
 */
export function buildSidebarEnvironmentThreadIndex(
  threads: readonly ThreadShell[],
  topics?: readonly TopicShell[],
): SidebarEnvironmentThreadIndex {
  const byId = new Map<ThreadId, ThreadShell>();
  const listedById = new Map<ThreadId, ThreadShell>();
  const childrenByParent = new Map<ThreadId, ThreadShell[]>();
  const listedChildrenByParent = new Map<ThreadId, ThreadShell[]>();
  const attachedByTopicId = new Map<TopicId, ThreadShell[]>();
  const threadsByProjectId = new Map<ProjectId, ThreadShell[]>();
  const standaloneThreads: ThreadShell[] = [];

  for (const thread of threads) {
    byId.set(thread.id, thread);
    const parentId = thread.lineage.parentThreadId;
    if (parentId !== null && parentId !== undefined) {
      const list = childrenByParent.get(parentId);
      if (list !== undefined) list.push(thread);
      else childrenByParent.set(parentId, [thread]);
    }
    if (thread.projectId === null) {
      standaloneThreads.push(thread);
    } else {
      const projectList = threadsByProjectId.get(thread.projectId);
      if (projectList !== undefined) projectList.push(thread);
      else threadsByProjectId.set(thread.projectId, [thread]);
    }
    if (!isListedSidebarThread(thread)) continue;
    listedById.set(thread.id, thread);
    if (parentId !== null && parentId !== undefined) {
      const listedList = listedChildrenByParent.get(parentId);
      if (listedList !== undefined) listedList.push(thread);
      else listedChildrenByParent.set(parentId, [thread]);
    }
    if (thread.attachedTopicId !== undefined) {
      const attachedList = attachedByTopicId.get(thread.attachedTopicId);
      if (attachedList !== undefined) attachedList.push(thread);
      else attachedByTopicId.set(thread.attachedTopicId, [thread]);
    }
  }

  const threadsByTopicId = new Map<TopicId, ThreadShell[]>();
  if (topics !== undefined) {
    for (const topic of topics) {
      const memberIds = collectListedTopicMemberIds(
        topic,
        listedChildrenByParent,
        attachedByTopicId,
      );
      const members: ThreadShell[] = [];
      for (const id of memberIds) {
        if (id === topic.leadThreadId) continue;
        const member = listedById.get(id);
        if (member !== undefined) members.push(member);
      }
      threadsByTopicId.set(topic.id, members);
    }
  }

  return {
    byId,
    listedById,
    childrenByParent,
    listedChildrenByParent,
    attachedByTopicId,
    threadsByProjectId,
    standaloneThreads,
    threadsByTopicId,
  };
}

export interface BuildTopicTreeRowsInput {
  readonly entry: TopicSidebarEntryInput;
  readonly showArchived: boolean;
  readonly searchQuery: string;
  readonly threadFilter: SidebarThreadFilter;
  readonly collapsedThreadKeys?: ReadonlySet<string>;
  readonly attentionThreadIds?: ReadonlySet<ThreadId>;
  readonly selectedThreadId?: ThreadId | null;
  readonly envIndex?: SidebarEnvironmentThreadIndex;
  readonly getRunningStartedAtMs?: (thread: ThreadShell) => number | null;
}

interface DecoratedTopicChild {
  readonly node: TopicTreeNode;
  readonly pinned: boolean;
  readonly settled: boolean;
  readonly settledMs: number | null;
  readonly live: boolean;
  readonly createdMs: number | null;
  readonly id: ThreadId;
}

/**
 * Builds the flattened `TopicTreeRowResult` list for a single Topic Lead and all
 * its descendant Workers/attached threads (supporting arbitrary nesting depth).
 * In non-archived views without an active search query, only active/relevant
 * children (and the currently selected completed child, if any) remain visible;
 * `childCount` reflects only those visible children so idle Topics never show
 * an empty expand/collapse chevron.
 * Aggregated running/approval state is always computed over all non-archived
 * members regardless of collapse state or search query.
 */
export function buildTopicTreeRows(input: BuildTopicTreeRowsInput): TopicTreeRowResult[] {
  const {
    entry,
    showArchived,
    searchQuery,
    threadFilter,
    collapsedThreadKeys,
    attentionThreadIds,
    selectedThreadId,
    envIndex,
    getRunningStartedAtMs,
  } = input;
  const {
    environmentId,
    environmentName,
    connectionState,
    topic,
    threads,
    attentionCount,
    actionableAttentionCount,
  } = entry;

  const index = envIndex ?? buildSidebarEnvironmentThreadIndex(threads);
  const leadThread =
    index.byId.get(topic.leadThreadId) ?? synthesizeTopicLeadThread(topic);

  const preindexedMembers = index.threadsByTopicId.get(topic.id);
  const memberThreads: readonly ThreadShell[] =
    preindexedMembers !== undefined
      ? preindexedMembers
      : (() => {
          const collectedIds = collectListedTopicMemberIds(
            topic,
            index.listedChildrenByParent,
            index.attachedByTopicId,
          );
          const list: ThreadShell[] = [];
          for (const id of collectedIds) {
            if (id === leadThread.id) continue;
            const member = index.listedById.get(id);
            if (member !== undefined) list.push(member);
          }
          return list;
        })();

  // Compute aggregated running/waiting/activity/elapsed/unread state across all non-archived members.
  const isMemberUnread = (thread: ThreadShell): boolean =>
    isThreadUnreadEffective(
      thread,
      selectedThreadId != null && thread.id === selectedThreadId,
    );
  const readRunningStartMs = (thread: ThreadShell): number | null => {
    const raw = getRunningStartedAtMs?.(thread) ?? null;
    return raw !== null && Number.isFinite(raw) ? raw : null;
  };

  let isRunning = leadThread.archivedAt === null && leadThread.status === "running";
  let isWaitingApproval =
    !isRunning && leadThread.archivedAt === null && leadThread.status === "waiting_approval";
  let activeActivity: ThreadActivityKind | null = isRunning
    ? (leadThread.activeActivity ?? null)
    : null;
  let runningCount = isRunning ? 1 : 0;
  let runningStartedAtMs: number | null = isRunning ? readRunningStartMs(leadThread) : null;
  let hasUnread = leadThread.archivedAt === null && isMemberUnread(leadThread);

  for (const member of memberThreads) {
    if (member.id === leadThread.id || member.archivedAt !== null) continue;
    if (!hasUnread && isMemberUnread(member)) {
      hasUnread = true;
    }
    if (member.status === "running") {
      runningCount += 1;
      const memberStartMs = readRunningStartMs(member);
      if (memberStartMs !== null) {
        runningStartedAtMs =
          runningStartedAtMs === null
            ? memberStartMs
            : Math.min(runningStartedAtMs, memberStartMs);
      }
      if (!isRunning) {
        isRunning = true;
        isWaitingApproval = false;
        activeActivity = member.activeActivity ?? null;
      } else if (activeActivity === null && member.activeActivity != null) {
        activeActivity = member.activeActivity;
      }
    } else if (!isRunning && member.status === "waiting_approval") {
      isWaitingApproval = true;
    }
  }

  const topicLeadMeta: TopicLeadMeta = {
    environmentId,
    topic,
    attentionCount,
    ...(actionableAttentionCount !== undefined ? { actionableAttentionCount } : {}),
    isRunning,
    runningCount,
    runningStartedAtMs,
    hasUnread,
    isWaitingApproval,
    activeActivity,
    isStale: connectionState !== "connected",
  };

  if (threadFilter === "running" && !isRunning && !isWaitingApproval) return [];
  if (threadFilter === "pinned" && !isPinnedThread(leadThread)) return [];
  if (threadFilter === "snoozed" || threadFilter === "settled") return [];

  // Build visible tree nodes (excluding archived workers when viewing active Topics).
  const visibleThreads: ThreadShell[] = [leadThread];
  for (const member of memberThreads) {
    if (member.id === leadThread.id) continue;
    if (!showArchived && member.archivedAt !== null) continue;
    visibleThreads.push(member);
  }

  const nodeById = new Map<ThreadId, TopicTreeNode>();
  for (const thread of visibleThreads) {
    nodeById.set(thread.id, { thread, children: [] });
  }
  const leadNode = nodeById.get(leadThread.id)!;
  for (const thread of visibleThreads) {
    if (thread.id === leadThread.id) continue;
    const node = nodeById.get(thread.id)!;
    const parentId = thread.lineage.parentThreadId;
    const parent =
      parentId !== null && parentId !== undefined && parentId !== thread.id
        ? nodeById.get(parentId)
        : undefined;
    (parent ?? leadNode).children.push(node);
  }

  const isTopicChildRunningOrWaiting = (thread: ThreadShell): boolean =>
    thread.status === "running" ||
    thread.status === "waiting_approval" ||
    thread.pendingRequestCount > 0;

  const compareDecoratedTopicChildren = (
    a: DecoratedTopicChild,
    b: DecoratedTopicChild,
  ): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.settled !== b.settled) return a.settled ? 1 : -1;
    if (a.settled) {
      const settledCmp = compareDescTimestamps(a.settledMs, b.settledMs);
      if (settledCmp !== 0) return settledCmp;
    } else if (a.live !== b.live) {
      return a.live ? -1 : 1;
    }
    const createdCmp = compareDescTimestamps(a.createdMs, b.createdMs);
    if (createdCmp !== 0) return createdCmp;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };

  const sortNodes = (nodes: TopicTreeNode[], seen: Set<ThreadId>): void => {
    if (nodes.length > 1) {
      const decorated: DecoratedTopicChild[] = nodes.map((node) => {
        const t = node.thread;
        const createdMs = parseSortableTimestamp(t.createdAt);
        const settled = t.settledOverride === "settled";
        return {
          node,
          pinned: isPinnedThread(t),
          settled,
          settledMs: settled ? (parseSortableTimestamp(t.settledAt) ?? createdMs) : null,
          live: settled ? false : isTopicChildRunningOrWaiting(t),
          createdMs,
          id: t.id,
        };
      });
      decorated.sort(compareDecoratedTopicChildren);
      for (let i = 0; i < decorated.length; i += 1) {
        nodes[i] = decorated[i]!.node;
      }
    }
    for (const node of nodes) {
      if (seen.has(node.thread.id)) continue;
      seen.add(node.thread.id);
      sortNodes(node.children, seen);
    }
  };
  sortNodes(leadNode.children, new Set([leadThread.id]));

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const leadMatches =
    normalizedQuery === "" ||
    topic.title.toLowerCase().includes(normalizedQuery) ||
    leadThread.title.toLowerCase().includes(normalizedQuery) ||
    (leadThread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery);
  const memberMatches = (thread: ThreadShell): boolean => {
    if (normalizedQuery === "") return true;
    if (thread.id === leadThread.id) return leadMatches;
    if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.workspace?.branch ?? "").toLowerCase().includes(normalizedQuery)) return true;
    return false;
  };

  const included = new Map<TopicTreeNode, boolean>();
  const computeIncluded = (node: TopicTreeNode, visiting: Set<ThreadId>): boolean => {
    if (visiting.has(node.thread.id)) return false;
    visiting.add(node.thread.id);
    let childIncluded = false;
    for (const child of node.children) {
      if (computeIncluded(child, visiting)) childIncluded = true;
    }
    visiting.delete(node.thread.id);
    const matches =
      node.thread.id === leadThread.id
        ? leadMatches || childIncluded
        : leadMatches || memberMatches(node.thread) || childIncluded;
    included.set(node, matches);
    return matches;
  };
  computeIncluded(leadNode, new Set());
  if (included.get(leadNode) !== true) return [];

  const filterToVisible = !showArchived && normalizedQuery === "";
  const visibleSubtreeMemo = new Map<ThreadId, boolean>();
  const hasVisibleSubtree = (
    node: TopicTreeNode,
    visiting: Set<ThreadId>,
  ): boolean => {
    if (node.thread.id === leadThread.id) return true;
    const cached = visibleSubtreeMemo.get(node.thread.id);
    if (cached !== undefined) return cached;
    if (visiting.has(node.thread.id)) return false;
    visiting.add(node.thread.id);
    let visible =
      isTopicChildActiveOrRelevant(node.thread, attentionThreadIds) ||
      (selectedThreadId != null && node.thread.id === selectedThreadId);
    if (!visible) {
      for (const child of node.children) {
        if (hasVisibleSubtree(child, visiting)) {
          visible = true;
          break;
        }
      }
    }
    visiting.delete(node.thread.id);
    visibleSubtreeMemo.set(node.thread.id, visible);
    return visible;
  };

  const scopeKey = `topic:${environmentId}:${topic.id}`;
  const results: TopicTreeRowResult[] = [];
  const walk = (node: TopicTreeNode, depth: number, visited: Set<ThreadId>): void => {
    if (visited.has(node.thread.id) || included.get(node) !== true) return;
    visited.add(node.thread.id);
    const visibleChildren = node.children.filter(
      (child) =>
        !visited.has(child.thread.id) &&
        included.get(child) === true &&
        (!filterToVisible || hasVisibleSubtree(child, new Set([node.thread.id]))),
    );
    const runningSubagentCount =
      depth === 0
        ? 0
        : node.children.filter(
            (child) => child.thread.archivedAt === null && child.thread.status === "running",
          ).length;
    results.push({
      environmentId,
      environmentName,
      topicId: topic.id,
      scopeKey,
      row: {
        thread: node.thread,
        depth,
        childCount: visibleChildren.length,
      },
      ...(depth === 0 ? { topicLead: topicLeadMeta } : {}),
      runningSubagentCount,
    });
    const isCollapsed =
      normalizedQuery === "" &&
      (collapsedThreadKeys?.has(threadIdentityKey(environmentId, node.thread.id)) ?? false);
    if (isCollapsed) return;

    for (const child of visibleChildren) {
      walk(child, depth + 1, visited);
    }
  };
  walk(leadNode, 0, new Set());
  return results;
}

export interface SidebarListEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
  readonly hostPort: string;
  readonly connectionState: ConnectionState;
  readonly shellHydrated?: boolean;
  readonly isActiveEnvironment: boolean;
  readonly projects: readonly ProjectShell[];
}

export interface SidebarGroupMemberChip {
  readonly member: SidebarProjectEntry;
  readonly label: string;
  readonly domId: string;
}

export type SidebarListRow =
  | {
      readonly kind: "empty_no_server";
      readonly key: "empty:no-server";
    }
  | {
      readonly kind: "empty_projects";
      readonly key: "empty:projects";
      readonly environments: readonly {
        readonly environmentId: EnvironmentId;
        readonly displayName: string;
        readonly connectionState: ConnectionState;
        readonly hostPort: string;
      }[];
      readonly canAddProject: boolean;
      readonly loading?: boolean;
    }
  | {
      readonly kind: "topics_section_header";
      readonly key: "sec:topics";
      readonly count: number;
      readonly showArchived: boolean;
    }
  | {
      readonly kind: "topics_empty";
      readonly key: "empty:topics";
      readonly showArchived: boolean;
    }
  | {
      readonly kind: "threads_section_header";
      readonly key: "sec:threads";
      readonly count: number;
    }
  | {
      readonly kind: "section_divider";
      readonly key: string;
    }
  | {
      readonly kind: "section_header";
      readonly key: string;
      readonly label: string;
      readonly icon: "pin" | null;
      readonly testID: string;
      readonly topPadding: boolean;
    }
  | {
      readonly kind: "empty_state";
      readonly key: string;
      readonly variant:
        | "active"
        | "search"
        | "filtered"
        | "grouped_no_projects"
        | "grouped_no_matches"
        | "env_no_projects"
        | "env_no_matches"
        | "project_empty";
      readonly title: string;
      readonly description?: string;
      readonly testID?: string;
      readonly environmentId?: EnvironmentId;
      readonly showSingleEnvAddProject?: boolean;
    }
  | {
      readonly kind: "collapsible_section_header";
      readonly key: string;
      readonly section: "snoozed" | "settled" | "bottom_snoozed";
      readonly label: string;
      readonly count: number;
      readonly expanded: boolean;
      readonly accessibilityLabel: string;
      readonly headerTestID: string;
      readonly countTestID: string;
      readonly topBorder: boolean;
    }
  | {
      readonly kind: "settled_show_more";
      readonly key: "settled:show-more";
      readonly remainingCount: number;
      readonly nextBatchCount: number;
    }
  | {
      readonly kind: "unified_thread";
      readonly key: string;
      readonly entry: UnifiedThreadEntry;
      readonly showProjectBadge: boolean;
      readonly showEnvironmentLabel: boolean;
    }
  | {
      readonly kind: "environment_header";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly displayName: string;
      readonly hostPort: string;
      readonly connectionState: ConnectionState;
      readonly isActiveEnvironment: boolean;
    }
  | {
      readonly kind: "project_header";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly project: ProjectShell;
      readonly pathHint: string | null;
      readonly collapsed: boolean;
      readonly rowCount: number;
      readonly threadCount: number;
      readonly projectSortOrder: SidebarProjectSortOrder;
      readonly groupingOverride: SidebarProjectGroupingMode | undefined;
      readonly canMoveUp: boolean;
      readonly canMoveDown: boolean;
      readonly visibleKeyRows: readonly (readonly string[])[];
      readonly index: number;
    }
  | {
      readonly kind: "group_header";
      readonly key: string;
      readonly group: SidebarProjectGroup;
      readonly collapsed: boolean;
      readonly rowCount: number;
      readonly totalThreadCount: number;
      readonly singleEnvBadge: string | null;
      readonly projectSortOrder: SidebarProjectSortOrder;
      readonly canMoveUp: boolean;
      readonly canMoveDown: boolean;
      readonly visibleKeyRows: readonly (readonly string[])[];
      readonly index: number;
    }
  | {
      readonly kind: "group_member_chips";
      readonly key: string;
      readonly group: SidebarProjectGroup;
      readonly chips: readonly SidebarGroupMemberChip[];
    }
  | {
      readonly kind: "tree_thread";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly environmentLabel?: string;
      readonly scopeKey: string;
      readonly row: ThreadTreeRow;
      readonly runningSubagentCount: number;
      readonly topicLead?: TopicLeadMeta;
    }
  | {
      readonly kind: "snoozed_shelf_thread";
      readonly key: string;
      readonly entry: SidebarVisibleThreadEntry;
      readonly showEnvironmentLabel: boolean;
    };

export interface BuildSidebarListRowsInput {
  readonly environments: readonly SidebarListEnvironmentInput[];
  readonly visibleEnvironments: readonly SidebarListEnvironmentInput[];
  readonly allProjectCount: number;
  readonly isUnifiedMode: boolean;
  readonly orgPrefs: SidebarOrganizationPreferences;
  readonly searchQuery: string;
  readonly threadFilter: SidebarThreadFilter;
  readonly scopedProject: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  } | null;
  readonly showProjectBadge: boolean;
  readonly hasNewThreadTarget: boolean;
  readonly defaultEnvId: EnvironmentId | null;
  readonly unifiedSections: SidebarThreadSectionPartition;
  readonly unifiedSnoozedExpanded: boolean;
  readonly unifiedSettledExpanded: boolean;
  readonly visibleProjectGroups: readonly SidebarProjectGroup[];
  readonly visibleGroupKeyRows: readonly (readonly string[])[];
  readonly threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>;
  readonly envIndexesByEnv?: ReadonlyMap<EnvironmentId, SidebarEnvironmentThreadIndex>;
  readonly threadsByProjectByEnv?: ThreadsByProjectByEnv;
  readonly collapsedProjects: Readonly<Record<string, boolean>>;
  readonly collapsedThreadKeys?: ReadonlySet<string>;
  readonly topicsSection?: SidebarTopicsSectionInput;
  readonly snoozedKeys: ReadonlySet<string>;
  readonly showBottomSnoozedShelf: boolean;
  readonly bottomSnoozedExpanded: boolean;
  readonly snoozedShelfEntries: readonly SidebarVisibleThreadEntry[];
}

function emptyTextForProjectFilter(filter: SidebarThreadFilter, hasTopLevelThreads: boolean): string {
  if (!hasTopLevelThreads) return "No threads yet.";
  if (filter === "running") return "No running threads.";
  if (filter === "pinned") return "No pinned threads.";
  if (filter === "settled") return "No settled threads.";
  if (filter === "snoozed") return "No snoozed threads on this device.";
  if (filter === "archived") return "No archived threads.";
  return "No threads yet.";
}

function buildGroupMemberChips(group: SidebarProjectGroup): SidebarGroupMemberChip[] {
  if (group.members.length <= 1) return [];
  const envCounts = new Map<EnvironmentId, number>();
  for (const member of group.members) {
    envCounts.set(member.environmentId, (envCounts.get(member.environmentId) ?? 0) + 1);
  }
  return group.members.map((member) => {
    const dupInEnv = (envCounts.get(member.environmentId) ?? 0) > 1;
    const label = dupInEnv
      ? `${member.environmentName} #${member.project.id.slice(0, 6)}`
      : member.environmentName;
    return {
      member,
      label,
      domId: safeDomToken(member.identityKey),
    };
  });
}

function pushStandaloneGeneralRows(
  rows: SidebarListRow[],
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly displayName: string;
    readonly standaloneThreads: readonly ThreadShell[];
  }[],
  input: BuildSidebarListRowsInput,
  options: {
    readonly topPadding: boolean;
    readonly showEnvironmentLabel: boolean;
    readonly sectionKey: string;
  },
): boolean {
  const standaloneItems: {
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
    readonly row: ThreadTreeRow;
  }[] = [];

  for (const entry of entries) {
    if (entry.standaloneThreads.length === 0) continue;
    const standaloneRows = buildSidebarThreadRows(
      entry.standaloneThreads,
      input.searchQuery,
      input.threadFilter,
      "",
      (thread) => input.snoozedKeys.has(threadIdentityKey(entry.environmentId, thread.id)),
      input.collapsedThreadKeys !== undefined
        ? (thread) =>
            input.collapsedThreadKeys!.has(threadIdentityKey(entry.environmentId, thread.id))
        : undefined,
    );
    for (const row of standaloneRows) {
      standaloneItems.push({
        environmentId: entry.environmentId,
        environmentName: entry.displayName,
        row,
      });
    }
  }

  if (standaloneItems.length === 0) return false;

  rows.push({
    kind: "section_header",
    key: options.sectionKey,
    label: "General",
    icon: null,
    testID: "sidebar-general-section",
    topPadding: options.topPadding,
  });
  for (const item of standaloneItems) {
    rows.push({
      kind: "tree_thread",
      key: `t:standalone:${item.environmentId}:${item.row.thread.id}`,
      environmentId: item.environmentId,
      environmentName: item.environmentName,
      ...(options.showEnvironmentLabel ? { environmentLabel: item.environmentName } : {}),
      scopeKey: `standalone:${item.environmentId}`,
      row: item.row,
      runningSubagentCount: 0,
    });
  }
  return true;
}

export function buildSidebarListRows(input: BuildSidebarListRowsInput): SidebarListRow[] {
  const rows: SidebarListRow[] = [];
  const searching = input.searchQuery.trim() !== "";
  const isSingleEnv = input.environments.length === 1;
  const showEnvLabel = input.environments.length > 1;

  if (input.environments.length === 0) {
    rows.push({ kind: "empty_no_server", key: "empty:no-server" });
    return rows;
  }

  const topicsHeaderShown =
    input.topicsSection !== undefined && input.topicsSection.showHeader;
  const standaloneCount =
    input.unifiedSections.pinned.length +
    input.unifiedSections.active.length +
    input.unifiedSections.snoozed.length +
    input.unifiedSections.settled.length;
  const willShowThreadsHeader =
    topicsHeaderShown &&
    input.isUnifiedMode &&
    input.threadFilter === "all" &&
    standaloneCount > 0;

  if (topicsHeaderShown) {
    rows.push({
      kind: "topics_section_header",
      key: "sec:topics",
      count: input.topicsSection!.totalCount,
      showArchived: input.topicsSection!.showArchived,
    });
    if (input.topicsSection!.rows.length === 0) {
      if (input.topicsSection!.showEmptyState) {
        rows.push({
          kind: "topics_empty",
          key: "empty:topics",
          showArchived: input.topicsSection!.showArchived,
        });
      }
    } else {
      for (const item of input.topicsSection!.rows) {
        rows.push({
          kind: "tree_thread",
          key: `topic:${item.environmentId}:${item.topicId}:${item.row.thread.id}`,
          environmentId: item.environmentId,
          environmentName: item.environmentName,
          ...(showEnvLabel && item.topicLead === undefined
            ? { environmentLabel: item.environmentName }
            : {}),
          scopeKey: item.scopeKey,
          row: item.row,
          runningSubagentCount: item.runningSubagentCount,
          ...(item.topicLead !== undefined ? { topicLead: item.topicLead } : {}),
        });
      }
    }
    if (!willShowThreadsHeader) {
      rows.push({
        kind: "section_divider",
        key: "div:after-topics",
      });
    }
  }

  if (input.isUnifiedMode) {
    const hasAnyUnifiedThreads =
      standaloneCount > 0 ||
      input.unifiedSections.archived.length > 0 ||
      input.unifiedSections.filtered.length > 0;
    if (input.allProjectCount === 0 && !hasAnyUnifiedThreads) {
      const loading = input.environments.some(
        (env) => env.shellHydrated === false,
      );
      rows.push({
        kind: "empty_projects",
        key: "empty:projects",
        environments: input.environments.map((env) => ({
          environmentId: env.environmentId,
          displayName: env.displayName,
          connectionState: env.connectionState,
          hostPort: env.hostPort,
        })),
        canAddProject: !loading && input.defaultEnvId !== null,
        loading,
      });
      return rows;
    }

    if (input.threadFilter === "all") {
      const { pinned, active, snoozed, settled, visibleSettled, remainingSettledCount, archived } =
        input.unifiedSections;

      if (willShowThreadsHeader) {
        rows.push({
          kind: "threads_section_header",
          key: "sec:threads",
          count: standaloneCount,
        });
      }

      if (pinned.length > 0) {
        rows.push({
          kind: "section_header",
          key: "sec:pinned",
          label: "Pinned",
          icon: "pin",
          testID: "sidebar-pinned-section",
          topPadding: false,
        });
        for (const entry of pinned) {
          rows.push({
            kind: "unified_thread",
            key: `u:${entry.key}`,
            entry,
            showProjectBadge: input.showProjectBadge,
            showEnvironmentLabel: showEnvLabel,
          });
        }
      }

      if (pinned.length > 0 && active.length > 0) {
        rows.push({
          kind: "section_header",
          key: "sec:active",
          label: "Active",
          icon: null,
          testID: "sidebar-active-section",
          topPadding: true,
        });
      }

      if (pinned.length === 0 && active.length === 0 && !searching) {
        rows.push({
          kind: "empty_state",
          key: "empty:active",
          variant: "active",
          title: "No active threads",
          testID: "sidebar-empty-active",
        });
      } else if (
        searching &&
        pinned.length === 0 &&
        active.length === 0 &&
        snoozed.length === 0 &&
        settled.length === 0 &&
        archived.length === 0
      ) {
        rows.push({
          kind: "empty_state",
          key: "empty:search",
          variant: "search",
          title: "No matching threads",
        });
      }

      for (const entry of active) {
        rows.push({
          kind: "unified_thread",
          key: `u:${entry.key}`,
          entry,
          showProjectBadge: input.showProjectBadge,
          showEnvironmentLabel: showEnvLabel,
        });
      }

      if (snoozed.length > 0) {
        rows.push({
          kind: "collapsible_section_header",
          key: "sec:snoozed",
          section: "snoozed",
          label: "Snoozed",
          count: snoozed.length,
          expanded: input.unifiedSnoozedExpanded,
          accessibilityLabel: input.unifiedSnoozedExpanded
            ? `Collapse snoozed threads (${snoozed.length})`
            : `Expand snoozed threads (${snoozed.length})`,
          headerTestID: "sidebar-snoozed-header",
          countTestID: "sidebar-snoozed-count",
          topBorder: false,
        });
        if (input.unifiedSnoozedExpanded) {
          for (const entry of snoozed) {
            rows.push({
              kind: "unified_thread",
              key: `u:${entry.key}`,
              entry,
              showProjectBadge: input.showProjectBadge,
              showEnvironmentLabel: showEnvLabel,
            });
          }
        }
      }

      if (settled.length > 0) {
        rows.push({
          kind: "collapsible_section_header",
          key: "sec:settled",
          section: "settled",
          label: "Settled",
          count: settled.length,
          expanded: input.unifiedSettledExpanded,
          accessibilityLabel: input.unifiedSettledExpanded
            ? `Collapse settled threads (${settled.length})`
            : `Expand settled threads (${settled.length})`,
          headerTestID: "sidebar-settled-header",
          countTestID: "sidebar-settled-count",
          topBorder: false,
        });
        if (input.unifiedSettledExpanded) {
          for (const entry of visibleSettled) {
            rows.push({
              kind: "unified_thread",
              key: `u:${entry.key}`,
              entry,
              showProjectBadge: input.showProjectBadge,
              showEnvironmentLabel: showEnvLabel,
            });
          }
          if (remainingSettledCount > 0) {
            rows.push({
              kind: "settled_show_more",
              key: "settled:show-more",
              remainingCount: remainingSettledCount,
              nextBatchCount: Math.min(remainingSettledCount, SETTLED_SHELF_PAGE_SIZE),
            });
          }
        }
      }
      return rows;
    }

    // Unified filtered view — keep matching threads visible without a collapsible THREADS gate.
    const filteredCount = input.unifiedSections.filtered.length;
    if (filteredCount === 0) {
      rows.push({
        kind: "empty_state",
        key: "empty:filtered",
        variant: "filtered",
        title: "No matching threads.",
        testID: "sidebar-filtered-section",
      });
    } else {
      for (const entry of input.unifiedSections.filtered) {
        rows.push({
          kind: "unified_thread",
          key: `u:${entry.key}`,
          entry,
          showProjectBadge: input.showProjectBadge,
          showEnvironmentLabel: showEnvLabel,
        });
      }
    }
    return rows;
  }

  // By-project modes (separate or grouped)
  const localEnvIndexes = new Map<EnvironmentId, SidebarEnvironmentThreadIndex>();
  const getEnvIndex = (envId: EnvironmentId): SidebarEnvironmentThreadIndex => {
    const provided = input.envIndexesByEnv?.get(envId);
    if (provided !== undefined) return provided;
    const cached = localEnvIndexes.get(envId);
    if (cached !== undefined) return cached;
    const built = buildSidebarEnvironmentThreadIndex(input.threadsByEnv.get(envId) ?? EMPTY_THREADS);
    localEnvIndexes.set(envId, built);
    return built;
  };
  const threadsByProjectByEnv: ThreadsByProjectByEnv = (() => {
    if (input.threadsByProjectByEnv !== undefined) return input.threadsByProjectByEnv;
    if (input.envIndexesByEnv !== undefined) {
      const map = new Map<EnvironmentId, ReadonlyMap<ProjectId, readonly ThreadShell[]>>();
      for (const [envId, idx] of input.envIndexesByEnv) {
        map.set(envId, idx.threadsByProjectId);
      }
      return map;
    }
    return indexThreadsByProjectIdByEnv(input.threadsByEnv);
  })();

  if (input.orgPrefs.projectGroupingMode === "separate") {
    for (const env of input.visibleEnvironments) {
      const envIndex = getEnvIndex(env.environmentId);
      const showMachineHeader = !isSingleEnv || env.projects.length === 0;
      if (showMachineHeader) {
        rows.push({
          kind: "environment_header",
          key: `env:${env.environmentId}`,
          environmentId: env.environmentId,
          displayName: env.displayName,
          hostPort: env.hostPort,
          connectionState: env.connectionState,
          isActiveEnvironment: env.isActiveEnvironment,
        });
      }

      if (env.projects.length === 0) {
        if (
          pushStandaloneGeneralRows(
            rows,
            [
              {
                environmentId: env.environmentId,
                displayName: env.displayName,
                standaloneThreads: envIndex.standaloneThreads,
              },
            ],
            input,
            {
              topPadding: false,
              showEnvironmentLabel: false,
              sectionKey: `sec:standalone:${env.environmentId}`,
            },
          )
        ) {
          continue;
        }
        const loading = env.connectionState === "connected" && env.shellHydrated === false;
        rows.push({
          kind: "empty_state",
          key: `empty:env:${env.environmentId}`,
          variant: "env_no_projects",
          title:
            loading
              ? "Loading workspace…"
              : env.connectionState === "connected"
                ? "No projects yet"
                : "Waiting for server…",
          description:
            loading
              ? "Syncing projects and threads from this server…"
              : env.connectionState === "connected"
                ? "Add a workspace directory to start a thread."
                : "Projects load once this environment connects.",
          environmentId: env.environmentId,
          showSingleEnvAddProject: isSingleEnv && env.connectionState === "connected" && !loading,
        });
        continue;
      }

      const sameTitleHints = buildSameTitleProjectMap(env.projects);
      const scopedId =
        input.scopedProject?.environmentId === env.environmentId
          ? input.scopedProject.projectId
          : null;
      const base =
        scopedId !== null
          ? env.projects.filter((project) => project.id === scopedId)
          : env.projects;

      const threadRowsCache = new Map<ProjectId, ThreadTreeRow[]>();
      const getProjectThreadRows = (project: ProjectShell): ThreadTreeRow[] => {
        const cached = threadRowsCache.get(project.id);
        if (cached !== undefined) return cached;
        const projectThreads = envIndex.threadsByProjectId.get(project.id) ?? EMPTY_THREADS;
        const built = buildSidebarThreadRows(
          projectThreads,
          input.searchQuery,
          input.threadFilter,
          project.title,
          (thread) => input.snoozedKeys.has(threadIdentityKey(env.environmentId, thread.id)),
          input.collapsedThreadKeys !== undefined
            ? (thread) =>
                input.collapsedThreadKeys!.has(threadIdentityKey(env.environmentId, thread.id))
            : undefined,
        );
        threadRowsCache.set(project.id, built);
        return built;
      };

      const filtered = !searching
        ? base
        : base.filter((project) => getProjectThreadRows(project).length > 0);

      const wrapped = filtered.map((project) =>
        makeSidebarProjectEntry(
          env.environmentId,
          env.displayName,
          env.connectionState,
          project,
        ),
      );
      const visibleProjects = sortSidebarProjectEntries(
        wrapped,
        input.threadsByEnv,
        input.orgPrefs.projectSortOrder,
        input.orgPrefs.manualProjectOrder,
        threadsByProjectByEnv,
      ).map((item) => item.project);

      if (searching && visibleProjects.length === 0) {
        const showedStandalone =
          scopedId === null &&
          pushStandaloneGeneralRows(
            rows,
            [
              {
                environmentId: env.environmentId,
                displayName: env.displayName,
                standaloneThreads: envIndex.standaloneThreads,
              },
            ],
            input,
            {
              topPadding: false,
              showEnvironmentLabel: false,
              sectionKey: `sec:standalone:${env.environmentId}`,
            },
          );
        if (!showedStandalone) {
          rows.push({
            kind: "empty_state",
            key: `empty:env-search:${env.environmentId}`,
            variant: "env_no_matches",
            title: "No matching threads.",
          });
        }
        continue;
      }

      const visibleKeyRows = visibleProjects.map((project) => [
        projectIdentityKey(env.environmentId, project.id),
      ]);

      for (let index = 0; index < visibleProjects.length; index += 1) {
        const project = visibleProjects[index]!;
        const projKey = projectIdentityKey(env.environmentId, project.id);
        const projectThreads = envIndex.threadsByProjectId.get(project.id) ?? EMPTY_THREADS;
        const threadRows = getProjectThreadRows(project);
        const collapsed =
          !searching &&
          input.collapsedProjects[`${env.environmentId}:${project.id}`] === true;

        rows.push({
          kind: "project_header",
          key: `proj:${projKey}`,
          environmentId: env.environmentId,
          environmentName: env.displayName,
          project,
          pathHint: sameTitleHints.get(project.id) ?? null,
          collapsed,
          rowCount: threadRows.length,
          threadCount: projectThreads.length,
          projectSortOrder: input.orgPrefs.projectSortOrder,
          groupingOverride: input.orgPrefs.projectGroupingOverrides[projKey],
          canMoveUp: index > 0,
          canMoveDown: index < visibleProjects.length - 1,
          visibleKeyRows,
          index,
        });

        if (collapsed) continue;

        if (threadRows.length === 0) {
          const hasTopLevel = projectThreads.some(
            (thread) => thread.lineage.relationshipToParent !== "subagent",
          );
          rows.push({
            kind: "empty_state",
            key: `empty:proj:${projKey}`,
            variant: "project_empty",
            title: emptyTextForProjectFilter(input.threadFilter, hasTopLevel),
          });
          continue;
        }

        const runningSubagentsByParent = new Map<string, number>();
        for (const thread of projectThreads) {
          const parentId = thread.lineage.parentThreadId;
          if (
            parentId !== null &&
            thread.lineage.relationshipToParent === "subagent" &&
            thread.status === "running"
          ) {
            runningSubagentsByParent.set(
              parentId,
              (runningSubagentsByParent.get(parentId) ?? 0) + 1,
            );
          }
        }

        for (const row of threadRows) {
          rows.push({
            kind: "tree_thread",
            key: `t:${projKey}:${row.thread.id}`,
            environmentId: env.environmentId,
            environmentName: env.displayName,
            scopeKey: projKey,
            row,
            runningSubagentCount: runningSubagentsByParent.get(row.thread.id) ?? 0,
          });
        }
      }

      if (scopedId === null) {
        pushStandaloneGeneralRows(
          rows,
          [
            {
              environmentId: env.environmentId,
              displayName: env.displayName,
              standaloneThreads: envIndex.standaloneThreads,
            },
          ],
          input,
          {
            topPadding: visibleProjects.length > 0,
            showEnvironmentLabel: false,
            sectionKey: `sec:standalone:${env.environmentId}`,
          },
        );
      }
    }
  } else {
    // Grouped projects mode
    const hasProjectGroups =
      input.allProjectCount > 0 && !(searching && input.visibleProjectGroups.length === 0);

    if (hasProjectGroups) {
      for (let index = 0; index < input.visibleProjectGroups.length; index += 1) {
        const group = input.visibleProjectGroups[index]!;
        const groupRows = buildGroupedThreadRows(
          group.members,
          input.threadsByEnv,
          input.searchQuery,
          input.threadFilter,
          group.displayName,
          input.snoozedKeys,
          input.collapsedThreadKeys,
          threadsByProjectByEnv,
        );
        const runningSubagentsByThreadKey = new Map<string, number>();
        let totalThreadCount = 0;
        for (const member of group.members) {
          const memberThreads =
            threadsByProjectByEnv.get(member.environmentId)?.get(member.project.id) ??
            EMPTY_THREADS;
          totalThreadCount += memberThreads.length;
          for (const thread of memberThreads) {
            const parentId = thread.lineage.parentThreadId;
            if (
              parentId !== null &&
              thread.lineage.relationshipToParent === "subagent" &&
              thread.status === "running"
            ) {
              const parentKey = threadIdentityKey(member.environmentId, parentId);
              runningSubagentsByThreadKey.set(
                parentKey,
                (runningSubagentsByThreadKey.get(parentKey) ?? 0) + 1,
              );
            }
          }
        }
        const collapsed =
          !searching && input.orgPrefs.collapsedGroups[group.groupKey] === true;
        const singleEnvBadge =
          showEnvLabel && group.members.length === 1
            ? group.representative.environmentName
            : null;

        rows.push({
          kind: "group_header",
          key: `grp:${group.groupKey}`,
          group,
          collapsed,
          rowCount: groupRows.length,
          totalThreadCount,
          singleEnvBadge,
          projectSortOrder: input.orgPrefs.projectSortOrder,
          canMoveUp: index > 0,
          canMoveDown: index < input.visibleProjectGroups.length - 1,
          visibleKeyRows: input.visibleGroupKeyRows,
          index,
        });

        if (collapsed) continue;

        const chips = buildGroupMemberChips(group);
        if (chips.length > 1) {
          rows.push({
            kind: "group_member_chips",
            key: `grp-chips:${group.groupKey}`,
            group,
            chips,
          });
        }

        if (groupRows.length === 0) {
          rows.push({
            kind: "empty_state",
            key: `empty:grp:${group.groupKey}`,
            variant: "project_empty",
            title: emptyTextForProjectFilter(input.threadFilter, true),
          });
          continue;
        }

        for (const row of groupRows) {
          rows.push({
            kind: "tree_thread",
            key: `t:${group.groupKey}:${row.threadKey}`,
            environmentId: row.environmentId,
            environmentName: row.environmentName,
            environmentLabel: group.spansEnvironments ? row.environmentName : undefined,
            scopeKey: group.groupKey,
            row,
            runningSubagentCount: runningSubagentsByThreadKey.get(row.threadKey) ?? 0,
          });
        }
      }
    }

    const showedStandalone =
      input.scopedProject === null &&
      pushStandaloneGeneralRows(
        rows,
        input.visibleEnvironments.map((env) => ({
          environmentId: env.environmentId,
          displayName: env.displayName,
          standaloneThreads: getEnvIndex(env.environmentId).standaloneThreads,
        })),
        input,
        {
          topPadding: input.visibleProjectGroups.length > 0,
          showEnvironmentLabel: showEnvLabel,
          sectionKey: "sec:standalone:grouped",
        },
      );

    if (!hasProjectGroups && !showedStandalone) {
      if (input.allProjectCount === 0) {
        const loading = input.environments.some((env) => env.shellHydrated === false);
        rows.push({
          kind: "empty_state",
          key: "empty:grouped-no-projects",
          variant: "grouped_no_projects",
          title: loading ? "Loading workspace…" : "No projects yet",
          description: loading
            ? "Syncing projects and threads from connected servers…"
            : "Add a workspace directory to start a thread.",
        });
      } else if (searching && input.visibleProjectGroups.length === 0) {
        rows.push({
          kind: "empty_state",
          key: "empty:grouped-no-matches",
          variant: "grouped_no_matches",
          title: "No matching threads.",
        });
      }
    }
  }

  if (input.showBottomSnoozedShelf && input.snoozedShelfEntries.length > 0) {
    rows.push({
      kind: "collapsible_section_header",
      key: "sec:bottom-snoozed",
      section: "bottom_snoozed",
      label: "Snoozed",
      count: input.snoozedShelfEntries.length,
      expanded: input.bottomSnoozedExpanded,
      accessibilityLabel: input.bottomSnoozedExpanded
        ? `Collapse snoozed threads on this device (${input.snoozedShelfEntries.length})`
        : `Expand snoozed threads on this device (${input.snoozedShelfEntries.length})`,
      headerTestID: "sidebar-snoozed-header",
      countTestID: "sidebar-snoozed-count",
      topBorder: true,
    });
    if (input.bottomSnoozedExpanded) {
      for (const entry of input.snoozedShelfEntries) {
        rows.push({
          kind: "snoozed_shelf_thread",
          key: `sn:${entry.key}`,
          entry,
          showEnvironmentLabel: showEnvLabel,
        });
      }
    }
  }

  return rows;
}

export function formatEnvironmentHostPort(saved: { host: string; port: number }): string {
  return formatHostPort(saved as Parameters<typeof formatHostPort>[0]);
}
