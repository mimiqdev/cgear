import type {
  DelegationContextChange,
  EnvironmentId,
  LeadEnforcementLevel,
  ModelSelection,
  ProjectId,
  ProjectKind,
  ProjectShell,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  RuntimeMode,
  ThreadShell,
  TopicLeadMode,
  TopicMemoryEntry,
  TopicMemoryKind,
  TopicShell,
} from "../contracts";
import type { RecentModelEntry, SavedEnvironment } from "../runtime/storage";
import { encodeModelValue, RUNTIME_MODES, runtimeModeAllowed } from "./logic";
import { isLoopbackHost } from "./peerLinkPairing";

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

export interface LeadModelOption {
  value: string;
  instanceId: ProviderInstanceId;
  providerName: string;
  modelId: string;
  label: string;
  title: string;
  isDefault: boolean;
  enforcement: LeadEnforcementLevel;
}

export interface LeadModelSelectionPreferences {
  preferredModel?: ModelSelection | null;
  lastUsedLeadModel?: ModelSelection | null;
  recentModels?: readonly RecentModelEntry[];
}

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const LAST_USED_LEAD_MODEL_KEY_PREFIX = "cgear.ui.lastLeadModel.";
const lastUsedLeadModelMemory = new Map<string, ModelSelection>();

function lastUsedLeadModelStorageKey(environmentId: string): string {
  return `${LAST_USED_LEAD_MODEL_KEY_PREFIX}${encodeURIComponent(environmentId)}`;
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

export function loadLastUsedLeadModel(
  environmentId: EnvironmentId | null,
  storage?: WebStorageLike | null,
): ModelSelection | null {
  if (environmentId === null) return null;
  const resolved = storage === undefined ? resolveDefaultStorage() : storage;
  if (resolved !== undefined && resolved !== null) {
    try {
      const raw = resolved.getItem(lastUsedLeadModelStorageKey(environmentId));
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          typeof (parsed as { instanceId?: unknown }).instanceId === "string" &&
          typeof (parsed as { model?: unknown }).model === "string"
        ) {
          const selection: ModelSelection = {
            instanceId: (parsed as { instanceId: string }).instanceId as ProviderInstanceId,
            model: (parsed as { model: string }).model,
            options: [],
          };
          lastUsedLeadModelMemory.set(environmentId, selection);
          return selection;
        }
      }
      return null;
    } catch {
      // Ignore malformed storage payload.
    }
  }
  return lastUsedLeadModelMemory.get(environmentId) ?? null;
}

export function saveLastUsedLeadModel(
  environmentId: EnvironmentId,
  selection: ModelSelection,
  storage?: WebStorageLike | null,
): void {
  const snapshot: ModelSelection = {
    instanceId: selection.instanceId,
    model: selection.model,
    options: [],
  };
  lastUsedLeadModelMemory.set(environmentId, snapshot);
  const resolved = storage === undefined ? resolveDefaultStorage() : storage;
  if (resolved === undefined || resolved === null) return;
  try {
    resolved.setItem(lastUsedLeadModelStorageKey(environmentId), JSON.stringify(snapshot));
  } catch {
    // Ignore quota or privacy errors.
  }
}

export function resolveDefaultLeadEnvironmentId(input: {
  environments: readonly Pick<SavedEnvironment, "environmentId" | "host">[];
  primaryProjectEnvironmentId?: EnvironmentId | null;
  activeEnvironmentId?: EnvironmentId | null;
}): EnvironmentId | null {
  const { environments, primaryProjectEnvironmentId, activeEnvironmentId } = input;
  if (environments.length === 0) return null;
  const has = (id: EnvironmentId | null | undefined): id is EnvironmentId =>
    Boolean(id && environments.some((env) => env.environmentId === id));

  if (has(primaryProjectEnvironmentId)) {
    return primaryProjectEnvironmentId;
  }
  if (has(activeEnvironmentId)) {
    const activeEnv = environments.find((env) => env.environmentId === activeEnvironmentId);
    if (activeEnv && isLoopbackHost(activeEnv.host)) {
      return activeEnv.environmentId;
    }
  }
  const localEnv = environments.find((env) => isLoopbackHost(env.host));
  if (localEnv) {
    return localEnv.environmentId;
  }
  if (has(activeEnvironmentId)) {
    return activeEnvironmentId;
  }
  return environments[0]!.environmentId;
}

export function formatEnvironmentChoiceLabel(
  env: Pick<SavedEnvironment, "displayName" | "host"> & { port?: number },
  allEnvironments?: readonly (Pick<SavedEnvironment, "displayName" | "host"> & { port?: number })[],
): string {
  const name = env.displayName.trim() || env.host;
  const hasCollision =
    allEnvironments !== undefined &&
    allEnvironments.filter((other) => (other.displayName.trim() || other.host) === name).length > 1;
  const endpoint =
    env.port !== undefined ? `${env.host}:${env.port}` : env.host;
  const disambiguated = hasCollision ? `${name} (${endpoint})` : name;
  return isLoopbackHost(env.host) ? `${disambiguated} (Local)` : disambiguated;
}

function modelsForLeadProvider(
  provider: ProviderInstanceDescriptor,
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
): readonly ProviderModelInfo[] {
  const dynamicModels = modelsByProvider[provider.instanceId];
  if (dynamicModels !== undefined && dynamicModels.length > 0) {
    return dynamicModels;
  }
  return provider.models ?? [];
}

function isEligibleLeadProvider(
  provider: ProviderInstanceDescriptor,
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
  strictEnforcement: boolean,
  leadMode: TopicLeadMode = "read_only",
): boolean {
  if (!provider.enabled) return false;
  if (provider.status.type !== "ready") return false;
  if (modelsForLeadProvider(provider, modelsByProvider).length === 0) return false;
  if (leadMode === "full") {
    return true;
  }
  if (strictEnforcement) {
    return provider.capabilities.leadEnforcement === "enforced";
  }
  return provider.capabilities.leadEnforcement !== "unsupported";
}

export function listEligibleLeadModelOptions(
  providers: readonly ProviderInstanceDescriptor[],
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
  strictEnforcement: boolean,
  leadMode: TopicLeadMode = "read_only",
): LeadModelOption[] {
  const eligible = providers.filter((provider) =>
    isEligibleLeadProvider(provider, modelsByProvider, strictEnforcement, leadMode),
  );
  const showProviderPrefix = eligible.length > 1;
  const options: LeadModelOption[] = [];
  for (const provider of eligible) {
    const models = modelsForLeadProvider(provider, modelsByProvider);
    const labelCounts = new Map<string, number>();
    for (const model of models) {
      const rawLabel = model.label?.trim() || model.id;
      labelCounts.set(rawLabel, (labelCounts.get(rawLabel) ?? 0) + 1);
    }
    for (const model of models) {
      const rawLabel = model.label?.trim() || model.id;
      const label =
        (labelCounts.get(rawLabel) ?? 0) > 1 && rawLabel !== model.id
          ? `${rawLabel} (${model.id})`
          : rawLabel;
      const suffix =
        leadMode !== "full" &&
        !strictEnforcement &&
        provider.capabilities.leadEnforcement === "advisory"
          ? " · Advisory"
          : "";
      options.push({
        value: encodeModelValue(provider.instanceId, model.id),
        instanceId: provider.instanceId,
        providerName: provider.displayName,
        modelId: model.id,
        label,
        title: showProviderPrefix
          ? `${provider.displayName} · ${label}${suffix}`
          : `${label}${suffix}`,
        isDefault: model.isDefault === true,
        enforcement: provider.capabilities.leadEnforcement ?? "unsupported",
      });
    }
  }
  return options;
}

function filterCompatibleModelOptions(
  modelInfo: ProviderModelInfo,
  options: ModelSelection["options"] | undefined,
): ModelSelection["options"] {
  return (options ?? []).filter((opt) => {
    const spec = modelInfo.options?.find((entry) => entry.id === opt.id);
    if (!spec) return false;
    return spec.values.some((allowed) => allowed === opt.value);
  });
}

export function selectLeadProviderAndModel(
  providers: readonly ProviderInstanceDescriptor[],
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
  strictEnforcement: boolean,
  leadMode: TopicLeadMode = "read_only",
  preferences?: LeadModelSelectionPreferences,
): LeadProviderSelectionResult {
  const eligible = providers.filter((provider) =>
    isEligibleLeadProvider(provider, modelsByProvider, strictEnforcement, leadMode),
  );

  if (eligible.length === 0) {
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

  const findEligibleCandidate = (
    candidate:
      | { instanceId: ProviderInstanceId; model: string; options?: ModelSelection["options"] }
      | null
      | undefined,
  ): LeadProviderSelectionResult | null => {
    if (!candidate) return null;
    const provider = eligible.find((p) => p.instanceId === candidate.instanceId);
    if (!provider) return null;
    const modelInfo = modelsForLeadProvider(provider, modelsByProvider).find(
      (m) => m.id === candidate.model,
    );
    if (!modelInfo) return null;
    return {
      ok: true,
      providerInstanceId: provider.instanceId,
      modelSelection: {
        instanceId: provider.instanceId,
        model: candidate.model,
        options: filterCompatibleModelOptions(modelInfo, candidate.options),
      },
    };
  };

  const fromPreferred = findEligibleCandidate(preferences?.preferredModel);
  if (fromPreferred) return fromPreferred;

  const fromLastUsed = findEligibleCandidate(preferences?.lastUsedLeadModel);
  if (fromLastUsed) return fromLastUsed;

  if (preferences?.recentModels) {
    for (const recent of preferences.recentModels) {
      const fromRecent = findEligibleCandidate(recent);
      if (fromRecent) return fromRecent;
    }
  }

  const preferred =
    leadMode === "full"
      ? eligible[0]!
      : (eligible.find((provider) => provider.capabilities.leadEnforcement === "enforced") ??
        eligible[0]!);

  const models = modelsForLeadProvider(preferred, modelsByProvider);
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

export function reconcileLeadModelSelection(
  current: ModelSelection | null,
  providers: readonly ProviderInstanceDescriptor[],
  modelsByProvider: Readonly<Record<string, readonly ProviderModelInfo[]>>,
  strictEnforcement: boolean,
  leadMode: TopicLeadMode = "read_only",
  preferences?: LeadModelSelectionPreferences,
): LeadProviderSelectionResult {
  if (current !== null) {
    const provider = providers.find((p) => p.instanceId === current.instanceId);
    if (
      provider &&
      isEligibleLeadProvider(provider, modelsByProvider, strictEnforcement, leadMode)
    ) {
      const modelInfo = modelsForLeadProvider(provider, modelsByProvider).find(
        (m) => m.id === current.model,
      );
      if (modelInfo) {
        return {
          ok: true,
          providerInstanceId: provider.instanceId,
          modelSelection: {
            instanceId: provider.instanceId,
            model: current.model,
            options: filterCompatibleModelOptions(modelInfo, current.options),
          },
        };
      }
    }
  }
  return selectLeadProviderAndModel(
    providers,
    modelsByProvider,
    strictEnforcement,
    leadMode,
    preferences,
  );
}

/** Sidebar indicator for Topics spanning several projects; `null` for the 0/1-project common case. */
export function resolveTopicProjectsIndicator(
  projectCount: number,
): { count: string; label: string } | null {
  if (projectCount < 2) return null;
  return { count: String(projectCount), label: `${projectCount} bound projects` };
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

/**
 * Resolve the primary bound project ID for a Topic (falling back to the first
 * bound project when none is marked primary, or `null` when zero are bound).
 */
export function resolveTopicBoundProjectId(
  topic: Pick<TopicShell, "projects"> | null | undefined,
  projects?: readonly Pick<ProjectShell, "id" | "projectKind">[],
): ProjectId | null {
  const bindings = topic?.projects ?? [];
  if (bindings.length === 0) return null;
  const isUserProject = (projectId: ProjectId): boolean => {
    if (!projects) return true;
    const match = projects.find((entry) => entry.id === projectId);
    return match?.projectKind !== "topic_scratch";
  };
  const primary = bindings.find(
    (binding) => binding.isPrimary && isUserProject(binding.projectId),
  );
  if (primary) return primary.projectId;
  const firstBound = bindings.find((binding) => isUserProject(binding.projectId));
  return firstBound?.projectId ?? null;
}

/**
 * Resolve the effective user-accessible project ID for a thread.
 *
 * Topic Lead threads run in a private `topic_scratch` project; this maps them
 * to the Topic's primary bound project (or first bound project if unset), or
 * `null` when the Topic has zero bound projects. Normal and Worker threads
 * return their own `thread.projectId`.
 */
export function resolveEffectiveProjectId(input: {
  thread: Pick<ThreadShell, "id" | "projectId"> | null | undefined;
  topics?: readonly TopicShell[];
  topicByLeadThread?: TopicShell | null;
  projects?: readonly Pick<ProjectShell, "id" | "projectKind">[];
  fallbackProjectId?: ProjectId | null;
}): ProjectId | null {
  const { thread, projects, fallbackProjectId = null } = input;
  if (!thread) {
    if (!fallbackProjectId) return null;
    const fallbackProject = projects?.find((entry) => entry.id === fallbackProjectId);
    return fallbackProject?.projectKind === "topic_scratch" ? null : fallbackProjectId;
  }
  const topic =
    input.topicByLeadThread !== undefined
      ? input.topicByLeadThread
      : (input.topics?.find((entry) => entry.leadThreadId === thread.id) ?? null);
  const threadProject =
    thread.projectId !== null
      ? (projects?.find((entry) => entry.id === thread.projectId) ?? null)
      : null;
  if (
    isTopicLeadScratchThread({
      threadId: thread.id,
      project: threadProject,
      topicByLeadThread: topic,
    })
  ) {
    return resolveTopicBoundProjectId(topic, projects);
  }
  return thread.projectId;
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

/** One line for a requirement change in a Worker's delegation context. */
export function describeDelegationChange(change: DelegationContextChange): string {
  const slug = change.slug ?? "";
  const rev = (value: number | undefined) => (value === undefined ? "?" : String(value));
  switch (change.kind) {
    case "constraint_added":
      return `Constraint ${slug} added (rev ${rev(change.toRevision)})`;
    case "constraint_revised":
      return `Constraint ${slug} revised (rev ${rev(change.fromRevision)} → ${rev(change.toRevision)})`;
    case "constraint_withdrawn":
      return `Constraint ${slug} withdrawn (was rev ${rev(change.fromRevision)})`;
    case "correction_added":
      return "New message to the Lead";
    case "brief_revised":
      return `Topic Brief revised (rev ${rev(change.fromRevision)} → ${rev(change.toRevision)})`;
  }
}

export function isOptimisticLockConflict(message: string | null | undefined): boolean {
  if (!message) return false;
  return /revision|conflict|expected|stale|optimistic/i.test(message);
}
