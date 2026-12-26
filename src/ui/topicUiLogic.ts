import type {
  LeadEnforcementLevel,
  ProjectShell,
  RuntimeMode,
  TopicMemoryEntry,
  TopicMemoryKind,
  TopicShell,
} from "../contracts";

export type TopicViewMode = "chat" | "overview";

export function slugifyTopicInput(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length > 0 && /^[a-z0-9-]+$/.test(cleaned)) {
    return cleaned.slice(0, 48);
  }
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length > 0) return ascii.slice(0, 48);
  return `topic-${Math.random().toString(36).slice(2, 8)}`;
}

export function filterVisibleTopics(
  topics: readonly TopicShell[],
  showArchived: boolean,
): TopicShell[] {
  return topics.filter((topic) => {
    const isArchived = topic.status === "archived" || Boolean(topic.archivedAt);
    return showArchived ? isArchived : !isArchived;
  });
}

export function visibleUserProjects(projects: readonly ProjectShell[]): ProjectShell[] {
  return projects.filter((p) => p.projectKind !== "topic_scratch");
}

export interface TopicEnforcementBadge {
  level: LeadEnforcementLevel;
  label: string;
  tone: "emerald" | "amber" | "destructive";
  strictConflict: boolean;
}

export function resolveTopicEnforcementBadge(
  level: LeadEnforcementLevel | undefined,
  strictEnforcement: boolean,
): TopicEnforcementBadge {
  const effective: LeadEnforcementLevel = level ?? "unsupported";
  if (effective === "enforced") {
    return {
      level: "enforced",
      label: "Enforced",
      tone: "emerald",
      strictConflict: false,
    };
  }
  if (effective === "advisory") {
    return {
      level: "advisory",
      label: strictEnforcement ? "Advisory (blocked by strict)" : "Advisory",
      tone: strictEnforcement ? "destructive" : "amber",
      strictConflict: strictEnforcement,
    };
  }
  return {
    level: "unsupported",
    label: "Unsupported",
    tone: "destructive",
    strictConflict: true,
  };
}

export function formatRuntimeCeilingLabel(mode: RuntimeMode): string {
  switch (mode) {
    case "full-access":
      return "Full access";
    case "auto":
      return "Auto";
    case "auto-accept-edits":
      return "Auto-accept edits";
    case "approval-required":
      return "Approval required";
  }
}

export function formatMemoryKindLabel(kind: TopicMemoryKind): string {
  switch (kind) {
    case "decision":
      return "Decision";
    case "constraint":
      return "Constraint";
    case "fact":
      return "Fact";
    case "open_question":
      return "Open question";
  }
}

export function sortTopicMemoryEntries(
  entries: readonly TopicMemoryEntry[],
): TopicMemoryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === "active" ? -1 : 1;
    }
    if (a.locked !== b.locked) {
      return a.locked ? -1 : 1;
    }
    if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt.localeCompare(a.updatedAt);
    }
    return a.slug.localeCompare(b.slug);
  });
}

export function isOptimisticLockConflict(message: string | null | undefined): boolean {
  if (!message) return false;
  return /revision|conflict|expected|stale|optimistic/i.test(message);
}
