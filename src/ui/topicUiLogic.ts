import type {
  LeadEnforcementLevel,
  ModelSelection,
  ProjectKind,
  ProjectShell,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  RuntimeMode,
  TopicLeadMode,
  TopicMemoryEntry,
  TopicMemoryKind,
  TopicShell,
} from "../contracts";
import { RUNTIME_MODES, runtimeModeAllowed } from "./logic";

export type TopicViewMode = "chat" | "overview";

export function narrowRuntimeModeToCeiling(
  mode: RuntimeMode,
  ceiling: RuntimeMode,
): RuntimeMode {
  return runtimeModeAllowed(mode, ceiling) ? mode : ceiling;
}

export function allowedWorkerCeilingModes(ceiling: RuntimeMode): RuntimeMode[] {
  return RUNTIME_MODES.filter((mode) => runtimeModeAllowed(mode, ceiling));
}

export type LeadProviderSelectionResult =
  | {
      ok: true;
      providerInstanceId: ProviderInstanceId;
      modelSelection: ModelSelection;
    }
  | {
      ok: false;
      error: string;
    };

export function selectLeadProviderAndModel(
  providers: readonly ProviderInstanceDescriptor[],
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
  strictEnforcement: boolean,
  leadMode: TopicLeadMode = "read_only",
): LeadProviderSelectionResult {
  const modelsFor = (provider: ProviderInstanceDescriptor): readonly ProviderModelInfo[] => {
    const dynamicModels = modelsByProvider[provider.instanceId];
    if (dynamicModels !== undefined && dynamicModels.length > 0) {
      return dynamicModels;
    }
    return provider.models ?? [];
  };

  const eligible = providers.filter((provider) => {
    if (!provider.enabled) return false;
    if (provider.status.type !== "ready") return false;
    if (modelsFor(provider).length === 0) return false;
    if (leadMode === "full") {
      return true;
    }
    if (strictEnforcement) {
      return provider.capabilities.leadEnforcement === "enforced";
    }
    return provider.capabilities.leadEnforcement !== "unsupported";
  });

  const preferred =
    leadMode === "full"
      ? eligible[0]
      : (eligible.find((provider) => provider.capabilities.leadEnforcement === "enforced") ??
        eligible[0]);

  if (!preferred) {
    return {
      ok: false,
      error:
        leadMode === "full"
          ? "No ready provider with available models is available for Full Lead sessions."
          : strictEnforcement
            ? "No ready provider with available models supports strict (enforced) Lead gating."
            : "No ready provider with available models supports Topic Lead sessions.",
    };
  }

  const models = modelsFor(preferred);
  const chosenModel =
    models.find((model) => model.isDefault)?.id ?? models[0]!.id;

  return {
    ok: true,
    providerInstanceId: preferred.instanceId,
    modelSelection: {
      instanceId: preferred.instanceId,
      model: chosenModel,
      options: [],
    },
  };
}

export function sortSidebarTopics(topics: readonly TopicShell[]): TopicShell[] {
  return [...topics].sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return b.createdAt.localeCompare(a.createdAt);
    }
    return a.id.localeCompare(b.id);
  });
}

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

export function isTopicLeadScratchThread(input: {
  threadId: string | null | undefined;
  project?: { projectKind?: ProjectKind } | null;
  topicByLeadThread?: TopicShell | null;
}): boolean {
  if (!input.threadId) return false;
  if (input.topicByLeadThread !== undefined && input.topicByLeadThread !== null) {
    return true;
  }
  return input.project?.projectKind === "topic_scratch";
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

export function formatLeadModeLabel(mode: TopicLeadMode): string {
  return mode === "full" ? "Full" : "Read-only";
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
