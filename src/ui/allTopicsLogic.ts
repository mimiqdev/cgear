import type {
  EnvironmentId,
  ProjectShell,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { attentionItemKey, isHighAttentionKind, type ScopedAttentionItem } from "./needsYouLogic";

export type AllTopicsFilter = "active" | "archived" | "all";

export interface AllTopicsEnvironmentInput {
  environmentId: EnvironmentId;
  environmentName: string;
  topics: readonly TopicShell[];
  projects: readonly ProjectShell[];
  threads: readonly ThreadShell[];
}

export interface AllTopicRow {
  key: string;
  environmentId: EnvironmentId;
  environmentName: string;
  topic: TopicShell;
  projectTitles: string[];
  runningWorkers: number;
  waitingWorkers: number;
  totalWorkers: number;
  needsYouCount: number;
  hasHighAttention: boolean;
}

/**
 * Pure factual projection for the `All Topics` cross-target inspection page.
 * Performs zero network or LLM calls.
 */
export function buildAllTopicRows(
  environments: readonly AllTopicsEnvironmentInput[],
  attentionItems: readonly ScopedAttentionItem[],
): AllTopicRow[] {
  const attentionByTopicId = new Map<string, { count: number; high: boolean }>();
  const seenRequests = new Set<string>();
  for (const entry of attentionItems) {
    if (!entry.item.topicId) continue;
    // The source owns the Topic, while the execution host owns the request.
    const owner = `${entry.environmentId}:${entry.item.topicId}`;
    const request = attentionItemKey(entry.item.targetEnvironmentId ?? entry.environmentId, entry.item);
    const dedupKey = `${owner}\0${request}`;
    if (seenRequests.has(dedupKey)) continue;
    seenRequests.add(dedupKey);
    const prev = attentionByTopicId.get(owner) ?? { count: 0, high: false };
    prev.count += 1;
    if (isHighAttentionKind(entry.item.requestKind)) {
      prev.high = true;
    }
    attentionByTopicId.set(owner, prev);
  }

  const rows: AllTopicRow[] = [];
  for (const env of environments) {
    const projectTitleById = new Map<string, string>();
    for (const p of env.projects) {
      if (p.projectKind !== "topic_scratch") {
        projectTitleById.set(p.id, p.title);
      }
    }

    const workersByLead = new Map<
      string,
      { total: number; running: number; waiting: number }
    >();
    for (const t of env.threads) {
      if (t.archivedAt !== undefined && t.archivedAt !== null) continue;
      const parentId = t.lineage.parentThreadId;
      if (t.lineage.relationshipToParent !== "subagent" || !parentId || parentId === t.id) continue;
      const stats = workersByLead.get(parentId) ?? { total: 0, running: 0, waiting: 0 };
      stats.total += 1;
      if (t.status === "running") stats.running += 1;
      if (t.status === "waiting_approval" || t.pendingRequestCount > 0) stats.waiting += 1;
      workersByLead.set(parentId, stats);
    }

    for (const topic of env.topics) {
      const key = `${env.environmentId}:${topic.id}`;
      const att = attentionByTopicId.get(key) ?? { count: 0, high: false };
      const workerStats = workersByLead.get(topic.leadThreadId) ?? {
        total: 0,
        running: 0,
        waiting: 0,
      };
      const projectTitles = (topic.projects ?? [])
        .map((b) => projectTitleById.get(b.projectId) ?? b.projectId)
        .filter((s) => s.length > 0);
      rows.push({
        key,
        environmentId: env.environmentId,
        environmentName: env.environmentName,
        topic,
        projectTitles,
        runningWorkers: workerStats.running,
        waitingWorkers: workerStats.waiting,
        totalWorkers: workerStats.total,
        needsYouCount: att.count,
        hasHighAttention: att.high,
      });
    }
  }

  // Sort: Needs You first, then active before archived, then newest updatedAt.
  rows.sort((a, b) => {
    if (a.needsYouCount !== b.needsYouCount) return b.needsYouCount - a.needsYouCount;
    const aArch = a.topic.status === "archived" || Boolean(a.topic.archivedAt);
    const bArch = b.topic.status === "archived" || Boolean(b.topic.archivedAt);
    if (aArch !== bArch) return aArch ? 1 : -1;
    return b.topic.updatedAt.localeCompare(a.topic.updatedAt);
  });
  return rows;
}

export function filterAllTopicRows(
  rows: readonly AllTopicRow[],
  filter: AllTopicsFilter,
  query: string,
): AllTopicRow[] {
  const q = query.trim().toLowerCase();
  return rows.filter((row) => {
    const isArchived = row.topic.status === "archived" || Boolean(row.topic.archivedAt);
    if (filter === "active" && isArchived) return false;
    if (filter === "archived" && !isArchived) return false;
    if (!q) return true;
    return (
      row.topic.title.toLowerCase().includes(q) ||
      row.topic.slug.toLowerCase().includes(q) ||
      row.environmentName.toLowerCase().includes(q) ||
      row.projectTitles.some((p) => p.toLowerCase().includes(q))
    );
  });
}
