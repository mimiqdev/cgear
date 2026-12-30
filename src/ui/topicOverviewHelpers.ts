import type {
  DelegatedTaskRecord,
  ProjectId,
  TopicMemoryEntry,
  TopicMemoryKind,
  TopicShell,
} from "../contracts";
import { classifyMarkdownLinkUrl } from "./chatMarkdownLinks";

export type TopicOverviewTab = "overview" | "memory" | "workers" | "settings";

export const AUTO_TURN_BUDGET_OPTIONS = [5, 10, 15, 25, 50] as const;

export function handleTopicMarkdownLink(url: string): void {
  const target = classifyMarkdownLinkUrl(url);
  if (target === null || target.kind !== "external") return;
  const win = (globalThis as { open?: (u: string, target?: string, features?: string) => unknown })
    .open;
  if (typeof win === "function") {
    win(target.url, "_blank", "noopener,noreferrer");
  }
}

export function stripMarkdownToExcerpt(markdown: string, maxChars = 110): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatShortDate(iso: string | undefined): string {
  if (!iso) return "";
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1]! : iso;
}

export function isWorkerActiveOrNeedsAttention(
  task: DelegatedTaskRecord,
  attentionCount: number,
): boolean {
  if (attentionCount > 0) return true;
  if (task.hasPendingApproval || task.hasPendingQuestion) return true;
  if (task.status === "queued" || task.status === "running" || task.status === "failed") {
    return true;
  }
  const acceptance = task.acceptance;
  if (acceptance !== undefined && acceptance.state === "pending") {
    return true;
  }
  if (acceptance !== undefined && (acceptance.state === "blocked" || acceptance.state === "changes_requested")) {
    return true;
  }
  return false;
}

export function isTopicArchived(topic: Pick<TopicShell, "status" | "archivedAt">): boolean {
  return topic.status === "archived" || Boolean(topic.archivedAt);
}

export function resolveTopicStatusPill(
  topic: Pick<TopicShell, "status" | "archivedAt" | "automationPaused">,
  leadWaiting = false,
): {
  label: "Active" | "Waiting" | "Paused" | "Archived";
  tone: "emerald" | "amber" | "destructive" | "muted";
} {
  if (isTopicArchived(topic)) return { label: "Archived", tone: "muted" };
  if (leadWaiting) return { label: "Waiting", tone: "destructive" };
  if (topic.automationPaused) return { label: "Paused", tone: "amber" };
  return { label: "Active", tone: "emerald" };
}

export function filterTopicMemories(input: {
  entries: readonly TopicMemoryEntry[];
  showSuperseded: boolean;
  kindFilter: TopicMemoryKind | "all";
  query: string;
  projectTitleById?: ReadonlyMap<ProjectId, string>;
}): TopicMemoryEntry[] {
  const q = input.query.trim().toLowerCase();
  return input.entries.filter((entry) => {
    if (!input.showSuperseded && entry.status !== "active") return false;
    if (input.kindFilter !== "all" && entry.kind !== input.kindFilter) return false;
    if (q !== "") {
      const projectName = entry.projectId ? (input.projectTitleById?.get(entry.projectId) ?? entry.projectId) : "";
      const haystack = `${entry.slug}\n${entry.kind}\n${entry.content}\n${entry.author}\n${projectName}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

export function buildAutoTurnBudgetItems(current: number): { value: string; title: string }[] {
  const values = new Set<number>(AUTO_TURN_BUDGET_OPTIONS);
  if (Number.isFinite(current) && current > 0) values.add(current);
  return [...values]
    .sort((a, b) => a - b)
    .map((n) => ({ value: String(n), title: `${n} turns` }));
}

export function memoryKindSurfaceClass(kind: TopicMemoryKind): string {
  switch (kind) {
    case "decision":
      return "bg-primary/10";
    case "constraint":
      return "bg-amber-500/12";
    case "open_question":
      return "bg-sky-500/12";
    case "fact":
      return "bg-muted/80";
  }
}

export function memoryKindTextClass(kind: TopicMemoryKind): string {
  switch (kind) {
    case "decision":
      return "text-primary";
    case "constraint":
      return "text-amber-700 dark:text-amber-400";
    case "open_question":
      return "text-sky-700 dark:text-sky-400";
    case "fact":
      return "text-muted-foreground";
  }
}

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const DISMISSED_TOPIC_ALERTS_KEY_PREFIX = "cgear.ui.dismissedTopicAlerts.";
const dismissedTopicAlertsMemory = new Map<string, string[]>();

function dismissedAlertsStorageKey(topicId: string): string {
  return `${DISMISSED_TOPIC_ALERTS_KEY_PREFIX}${encodeURIComponent(topicId)}`;
}

function resolveDefaultStorage(): WebStorageLike | undefined {
  try {
    const storage = (globalThis as { localStorage?: WebStorageLike | null }).localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function"
    ) {
      return storage;
    }
  } catch {
    // Blocked by privacy settings; use memory fallback.
  }
  return undefined;
}

export function attentionDismissKey(task: DelegatedTaskRecord): string {
  return `${task.taskId}:${task.status}:${task.updatedAt}:${task.acceptance?.state ?? ""}`;
}

export function isTaskDismissible(task: DelegatedTaskRecord): boolean {
  return task.status !== "running" && task.status !== "queued";
}

export function loadDismissedTopicAlerts(
  topicId: string,
  storage?: WebStorageLike | null,
): Set<string> {
  const resolved = storage === undefined ? resolveDefaultStorage() : storage;
  if (resolved !== undefined && resolved !== null) {
    try {
      const raw = resolved.getItem(dismissedAlertsStorageKey(topicId));
      if (raw === null) return new Set();
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const keys = parsed.filter((item): item is string => typeof item === "string");
        dismissedTopicAlertsMemory.set(topicId, keys);
        return new Set(keys);
      }
      return new Set();
    } catch {
      return new Set();
    }
  }
  return new Set(dismissedTopicAlertsMemory.get(topicId) ?? []);
}

export function saveDismissedTopicAlerts(
  topicId: string,
  keys: ReadonlySet<string>,
  storage?: WebStorageLike | null,
): void {
  const list = [...keys];
  dismissedTopicAlertsMemory.set(topicId, list);
  const resolved = storage === undefined ? resolveDefaultStorage() : storage;
  if (resolved !== undefined && resolved !== null) {
    try {
      const storageKey = dismissedAlertsStorageKey(topicId);
      if (list.length === 0 && typeof resolved.removeItem === "function") {
        resolved.removeItem(storageKey);
      } else {
        resolved.setItem(storageKey, JSON.stringify(list));
      }
    } catch {
      // Ignore quota / privacy errors; memory fallback already updated.
    }
  }
}
