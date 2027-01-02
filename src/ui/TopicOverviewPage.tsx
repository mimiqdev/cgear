import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { toast } from "nsh-shadcn";

import type {
  DelegatedAcceptanceState,
  DelegatedTaskRecord,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ThreadId,
  TopicAskGrant,
  TopicAskGrantId,
  TopicAskGrantScope,
  TopicDetail,
  TopicId,
  TopicLeadMode,
  TopicMemoryCandidate,
  TopicMemoryCandidateId,
  TopicMemoryEntry,
  TopicMemoryEntryId,
  TopicMemoryHistoryRecord,
  TopicMemoryKind,
  TopicMemoryInjectionScope,
  TopicShell,
  TopicUsageSummaryResponse,
  TurnItemId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { reviewMemoryPromotion, topicDreamNow } from "../runtime/rpcClient";
import { describeError, dispatchChecked, environmentById } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";
import {
  buildTopicWorkerDag,
  buildTopicWorkerWaveGroups,
} from "./topicDagLogic";
import {
  isTopicArchived,
  isWorkerActiveOrNeedsAttention,
  resolveTopicStatusPill,
  type TopicOverviewTab,
} from "./topicOverviewHelpers";
import {
  TopicMemoryHistoryDialog,
  TopicOverviewMemorySection,
} from "./TopicOverviewMemorySection";
import { TopicOverviewScopeSection } from "./TopicOverviewScopeSection";
import { TopicOverviewSummaryTab } from "./TopicOverviewSummaryTab";
import {
  buildCandidateConfirmPayload,
  isCandidateConflictError,
  type TopicMemoryCandidateDraft,
} from "./topicMemoryCandidateLogic";
import { TopicOverviewUsageSection } from "./TopicOverviewUsageSection";
import { TopicOverviewWorkersSection } from "./TopicOverviewWorkersSection";
import {
  allowedWorkerCeilingModes,
  isOptimisticLockConflict,
  listEligibleLeadModelOptions,
  narrowRuntimeModeToCeiling,
  resolveTopicEnforcementBadge,
  slugifyTopicInput,
  sortTopicMemoryEntries,
  visibleUserProjects,
} from "./topicUiLogic";
import { effectiveTotalTokens, formatTokenCount } from "./usageStats";

export interface TopicOverviewPageProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  topic: TopicShell;
  onOpenWorkerThread?: (threadId: ThreadId, changes?: boolean) => void;
  onBackToChat?: () => void;
  /** Opens the Lead thread at one of its messages. */
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
}

export function TopicOverviewPage(props: TopicOverviewPageProps) {
  const store = computed(() => props.registry.getStore(props.environmentId));
  const readCachedDetail = () => untracked(() => store()?.getTopicDetail(props.topic.id) ?? null);
  const activeTab = signal<TopicOverviewTab>("overview");
  const detail = signal<TopicDetail | null>(readCachedDetail());
  const loading = signal(false);
  const loadError = signal<string | null>(null);

  const usage7d = signal<TopicUsageSummaryResponse | null>(null);
  const usage7dLoading = signal(false);
  const usage7dError = signal<string | null>(null);

  const briefEditing = signal(false);
  const briefDraft = signal(props.topic.briefMd);
  const briefBaseRevision = signal(props.topic.briefRevision);
  const briefDirty = signal(false);
  const briefSaving = signal(false);
  const briefReloading = signal(false);
  const briefError = signal<string | null>(null);

  const selectedMemoryId = signal<TopicMemoryEntryId | null>(null);
  const narrowShowMemoryDetail = signal(false);
  const memorySearchQuery = signal("");
  const memoryKindFilter = signal<TopicMemoryKind | "all">("all");
  const showSuperseded = signal(false);
  const memoryEditorMode = signal<"none" | "create" | "edit">("none");
  const editingEntry = signal<TopicMemoryEntry | null>(null);
  const memSlug = signal("");
  const memKind = signal<TopicMemoryKind>("decision");
  const memSummary = signal("");
  const memInjectionScope = signal<TopicMemoryInjectionScope>("on_demand");
  const memContent = signal("");
  const memLocked = signal(false);
  /** Bound project the entry applies to; "" applies Topic-wide. */
  const memProjectId = signal("");
  const memBusy = signal(false);
  const memError = signal<string | null>(null);

  const historyEntry = signal<TopicMemoryEntry | null>(null);
  const historyRecords = signal<TopicMemoryHistoryRecord[]>([]);
  const historyLoading = signal(false);
  const historyError = signal<string | null>(null);

  const candidateBusyId = signal<TopicMemoryCandidateId | null>(null);
  const candidateErrors = signal<Record<string, string>>({});

  const linkProjectId = signal("");
  const projectNoteDrafts = signal<Record<string, string>>({});
  const grantTargetTopicId = signal("");
  const askGrants = signal<TopicAskGrant[]>([]);
  const scopeBusy = signal(false);
  const scopeError = signal<string | null>(null);

  const measuredWidth = signal<number | null>(null);

  const workersViewMode = signal<"list" | "dag">("list");
  const acceptanceBusyTaskId = signal<string | null>(null);
  const rolloverBusy = signal(false);
  const rolloverError = signal<string | null>(null);
  const exportBusy = signal(false);
  const archiveBusy = signal(false);
  const restoreBusy = signal(false);

  let detailRequestSeq = 0;
  let grantsRequestSeq = 0;
  let usage7dRequestSeq = 0;
  let historyRequestSeq = 0;
  let lastIdentityKey = `${props.environmentId}:${props.topic.id}`;
  let lastFetchedKey = "";

  const sessionCeiling = computed<RuntimeMode>(
    () =>
      environmentById(props.registry.environments(), props.environmentId)?.maxRuntimeMode ??
      "full-access",
  );

  const allowedCeilings = computed<RuntimeMode[]>(() =>
    allowedWorkerCeilingModes(sessionCeiling()),
  );

  const liveTopic = computed<TopicShell>(() => {
    const fromStore = store()?.topics().find((t) => t.id === props.topic.id);
    if (fromStore) return fromStore;
    const cachedDetail = detail();
    if (cachedDetail && cachedDetail.topic.id === props.topic.id) {
      return cachedDetail.topic;
    }
    return props.topic;
  });

  const leadThreadShell = computed(() => {
    const s = store();
    if (!s) return null;
    return s.threads().find((t) => t.id === liveTopic().leadThreadId) ?? null;
  });

  const topicPendingAttention = computed(() =>
    props.registry.getTopicPendingAttention(props.environmentId, liveTopic().id),
  );

  const leadWaiting = computed(() => {
    const lead = leadThreadShell();
    if (lead !== null && (lead.status === "waiting_approval" || lead.pendingRequestCount > 0)) {
      return true;
    }
    const leadId = liveTopic().leadThreadId;
    return topicPendingAttention().some(
      (entry) =>
        entry.item.threadId === leadId && entry.item.requestKind !== "automation_paused",
    );
  });

  const isArchived = computed(() => isTopicArchived(liveTopic()));
  const statusPill = computed(() => resolveTopicStatusPill(liveTopic(), leadWaiting()));

  const effectiveWorkerCeiling = computed<RuntimeMode>(() =>
    narrowRuntimeModeToCeiling(liveTopic().workerRuntimeCeiling, sessionCeiling()),
  );

  const briefRemoteConflict = computed(
    () => briefDirty() && liveTopic().briefRevision > briefBaseRevision(),
  );

  const boundProjects = computed(() => liveTopic().projects ?? []);
  const projectTitleById = computed(
    () => new Map((store()?.projects() ?? []).map((p) => [p.id, p.title] as const)),
  );
  const primaryProjectTitle = computed<string | null>(() => {
    const list = boundProjects();
    if (list.length === 0) return null;
    const primary = list.find((p) => p.isPrimary) ?? list[0]!;
    return projectTitleById().get(primary.projectId) ?? primary.projectId;
  });

  const memoryScopeItems = computed(() => {
    const ids = boundProjects().map((b) => b.projectId);
    const current = memProjectId();
    if (current !== "" && !ids.includes(current)) ids.push(current);
    return [
      { value: "", title: "All projects in this Topic" },
      ...ids.map((id) => ({
        value: id,
        title: projectTitleById().get(id) ?? id,
      })),
    ];
  });

  const leadThreadDetail = computed(() => {
    const s = store();
    if (!s) return null;
    return s.getThreadDetail(liveTopic().leadThreadId);
  });

  const leadSessionEpoch = computed(
    () => leadThreadDetail()?.thread.sessionEpoch ?? leadThreadShell()?.sessionEpoch ?? 1,
  );

  const leadProvider = computed(() => {
    const s = store();
    const leadThread = leadThreadDetail()?.thread ?? leadThreadShell();
    if (!s || !leadThread) return null;
    return s.providers().find((p) => p.instanceId === leadThread.providerInstanceId) ?? null;
  });

  const leadModelOptions = computed(() => {
    const s = store();
    if (!s) return [];
    return listEligibleLeadModelOptions(
      s.providers(),
      s.modelsByProvider(),
      liveTopic().strictEnforcement,
      liveTopic().leadMode,
    );
  });

  const enforcementBadge = computed(() =>
    resolveTopicEnforcementBadge(
      leadProvider()?.capabilities.leadEnforcement,
      liveTopic().strictEnforcement,
    ),
  );

  const allUserProjects = computed(() => visibleUserProjects(store()?.projects() ?? []));

  const unlinkedProjects = computed(() => {
    const linked = new Set(boundProjects().map((p) => p.projectId));
    return allUserProjects().filter((p) => !linked.has(p.id));
  });

  const allSortedMemories = computed(() =>
    sortTopicMemoryEntries(detail()?.memoryEntries ?? []),
  );

  const activeMemories = computed(() =>
    allSortedMemories().filter((e) => e.status === "active"),
  );

  const pendingCandidates = computed<readonly TopicMemoryCandidate[]>(
    () =>
      store()?.getTopicDetail(liveTopic().id)?.memoryCandidates ??
      detail()?.memoryCandidates ??
      [],
  );

  const threadTitleById = computed<ReadonlyMap<ThreadId, string>>(
    () => new Map((store()?.threads() ?? []).map((t) => [t.id, t.title] as const)),
  );

  const topicAttentionByThread = computed<ReadonlyMap<ThreadId, number>>(() => {
    const map = new Map<ThreadId, number>();
    for (const entry of topicPendingAttention()) {
      map.set(entry.item.threadId, (map.get(entry.item.threadId) ?? 0) + 1);
    }
    return map;
  });

  const workerThreads = computed(() => {
    const leadId = liveTopic().leadThreadId;
    return (store()?.threads() ?? []).filter(
      (t) => !t.archivedAt && !t.sideChat && t.id !== leadId && t.lineage.parentThreadId === leadId,
    );
  });
  const workerCount = computed(() => workerThreads().length);

  const workers = computed<DelegatedTaskRecord[]>(() => {
    const delegated = leadThreadDetail()?.delegatedTasks ?? [];
    if (delegated.length > 0) return delegated;
    const leadId = liveTopic().leadThreadId;
    return workerThreads()
      .map((t) => {
        const isActive = t.status === "running" || t.status === "waiting_approval";
        const isFailed = t.status === "error" || t.status === "interrupted";
        return {
          taskId: t.id,
          parentThreadId: leadId,
          parentRunId: t.latestRunId ?? "",
          childThreadId: t.id,
          childRunId: t.latestRunId ?? null,
          title: t.title,
          role: "worker",
          modelSelection: t.modelSelection,
          runtimeMode: t.runtimeMode,
          interactionMode: t.interactionMode,
          status: isActive
            ? ("running" as const)
            : isFailed
              ? ("failed" as const)
              : ("completed" as const),
          workState: isActive
            ? ("working" as const)
            : isFailed
              ? ("failed" as const)
              : ("completed" as const),
          hasPendingApproval: t.pendingRequestCount > 0 || t.status === "waiting_approval",
          hasPendingQuestion: false,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          completedAt: null,
        };
      });
  });

  const activeWorkersCount = computed(
    () =>
      workers().filter((task) =>
        isWorkerActiveOrNeedsAttention(task, topicAttentionByThread().get(task.childThreadId) ?? 0),
      ).length,
  );

  const headerMetaSummary = computed(() => {
    const parts: string[] = [];
    const activeW = activeWorkersCount();
    parts.push(`${activeW} active ${activeW === 1 ? "worker" : "workers"}`);
    const activeM = activeMemories().length;
    parts.push(`${activeM} ${activeM === 1 ? "memory" : "memories"}`);
    const u7 = usage7d();
    if (u7 !== null && u7.totals.runCount > 0) {
      parts.push(`${formatTokenCount(effectiveTotalTokens(u7.totals))} 7d`);
    }
    parts.push(`Epoch ${leadSessionEpoch()}`);
    parts.push(`rev ${liveTopic().revision}`);
    return parts.join(" · ");
  });

  const refreshUsage7d = async (
    targetEnvId = props.environmentId,
    targetTopicId = props.topic.id,
  ) => {
    const reqSeq = ++usage7dRequestSeq;
    usage7dLoading.set(true);
    usage7dError.set(null);
    try {
      const data = await props.registry.fetchTopicUsageSummary(targetEnvId, targetTopicId, {
        days: 7,
      });
      if (
        reqSeq !== usage7dRequestSeq ||
        props.environmentId !== targetEnvId ||
        props.topic.id !== targetTopicId
      ) {
        return;
      }
      usage7d.set(data);
    } catch (err) {
      if (
        reqSeq !== usage7dRequestSeq ||
        props.environmentId !== targetEnvId ||
        props.topic.id !== targetTopicId
      ) {
        return;
      }
      usage7dError.set(describeError(err));
    } finally {
      if (reqSeq === usage7dRequestSeq) {
        usage7dLoading.set(false);
      }
    }
  };

  const refreshAskGrants = async (envId: EnvironmentId, topicId: TopicId) => {
    const reqSeq = ++grantsRequestSeq;
    const grants = await props.registry.listTopicAskGrants(envId, topicId);
    if (reqSeq === grantsRequestSeq && props.environmentId === envId && props.topic.id === topicId) {
      askGrants.set(grants);
    }
  };

  // Follow-up tasks can add injections without creating a Worker thread.
  const delegationKey = computed(() => `${workerCount()}:${workers().length}`);
  let fetchedDelegations = untracked(delegationKey);
  const refreshDetail = async (
    targetEnvId = props.environmentId,
    targetTopicId = props.topic.id,
  ) => {
    const reqSeq = ++detailRequestSeq;
    const delegationsAtRequest = untracked(delegationKey);
    loading.set(untracked(detail) === null);
    loadError.set(null);
    void refreshAskGrants(targetEnvId, targetTopicId).catch(() => {
      // Keep the current grants if this background refresh fails.
    });
    try {
      const fetched = await props.registry.fetchTopicDetail(targetEnvId, targetTopicId);
      if (
        reqSeq !== detailRequestSeq ||
        props.environmentId !== targetEnvId ||
        props.topic.id !== targetTopicId
      ) {
        return;
      }
      const existingDetail = untracked(detail);
      if (
        existingDetail !== null &&
        existingDetail.topic.id === fetched.topic.id &&
        fetched.topic.revision < existingDetail.topic.revision
      ) {
        return;
      }
      // Workers added during this request may belong to an Arena missing from its response.
      fetchedDelegations = delegationsAtRequest;
      detail.set(fetched);
      if (!untracked(briefDirty)) {
        briefDraft.set(fetched.topic.briefMd);
        briefBaseRevision.set(fetched.topic.briefRevision);
      }
    } catch (err) {
      if (
        reqSeq !== detailRequestSeq ||
        props.environmentId !== targetEnvId ||
        props.topic.id !== targetTopicId
      ) {
        return;
      }
      loadError.set(describeError(err));
    } finally {
      if (reqSeq === detailRequestSeq) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const envId = props.environmentId;
    const topicId = props.topic.id;
    const identityKey = `${envId}:${topicId}`;
    if (identityKey !== lastIdentityKey) {
      lastIdentityKey = identityKey;
      lastFetchedKey = "";
      detailRequestSeq += 1;
      usage7dRequestSeq += 1;
      historyRequestSeq += 1;
      const initialTopic = untracked(liveTopic);
      fetchedDelegations = untracked(delegationKey);
      detail.set(readCachedDetail());
      askGrants.set([]);
      grantTargetTopicId.set("");
      usage7d.set(null);
      usage7dError.set(null);
      briefEditing.set(false);
      briefDraft.set(initialTopic.briefMd);
      briefBaseRevision.set(initialTopic.briefRevision);
      briefDirty.set(false);
      briefSaving.set(false);
      briefReloading.set(false);
      briefError.set(null);
      selectedMemoryId.set(null);
      narrowShowMemoryDetail.set(false);
      memorySearchQuery.set("");
      memoryKindFilter.set("all");
      memoryEditorMode.set("none");
      editingEntry.set(null);
      historyEntry.set(null);
      historyRecords.set([]);
      historyLoading.set(false);
      historyError.set(null);
      candidateBusyId.set(null);
      candidateErrors.set({});
      linkProjectId.set("");
      projectNoteDrafts.set({});
      scopeError.set(null);
      loadError.set(null);
    }

    const rev = liveTopic().revision;
    if (!untracked(briefDirty)) {
      const latest = untracked(liveTopic);
      if (untracked(briefBaseRevision) !== latest.briefRevision) {
        briefDraft.set(latest.briefMd);
        briefBaseRevision.set(latest.briefRevision);
      }
    }

    const fetchKey = `${identityKey}:${rev}`;
    if (fetchKey === lastFetchedKey) {
      return;
    }
    lastFetchedKey = fetchKey;
    void refreshDetail(envId, topicId);
    void refreshUsage7d(envId, topicId);
  });

  const arenas = computed(() => detail()?.candidateGroups ?? []);
  // New Workers change injection counts and can introduce the first Arena without a Topic revision change.
  // Discover it immediately, then poll active groups for checkpoints and promotion.
  effect(() => {
    if ((activeTab() !== "overview" && activeTab() !== "memory") || !detail()) return;
    const key = delegationKey();
    const discover = key !== fetchedDelegations;
    const groups = activeTab() === "overview" ? arenas() : [];
    if (!discover && !groups.some((g) => g.status === "running" || g.status === "ready")) return;
    const delay = groups.some((g) => g.status === "running") ? 2500 : 15000;
    const envId = props.environmentId;
    const topicId = props.topic.id;
    let cancelled = false;
    const poll = async () => {
      try {
        const latest = await props.registry.fetchTopicDetail(envId, topicId);
        if (cancelled) return;
        fetchedDelegations = key;
        detail.update((current) => current && ({
          ...current,
          candidateGroups: latest.candidateGroups,
          memoryInjectionCounts: latest.memoryInjectionCounts,
        }));
      } catch {
        if (!cancelled) timer = setTimeout(poll, delay);
      }
    };
    // Coalesce rapid Worker updates while the user is browsing Memory.
    const discoveryDelay = activeTab() === "memory" ? 300 : 0;
    let timer = setTimeout(poll, discover ? discoveryDelay : delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  const handleStartEditBrief = () => {
    const latest = liveTopic();
    if (!briefDirty()) {
      briefDraft.set(latest.briefMd);
      briefBaseRevision.set(latest.briefRevision);
    }
    briefError.set(null);
    briefEditing.set(true);
  };

  const handleCancelEditBrief = () => {
    briefEditing.set(false);
    briefError.set(null);
  };

  const handleChangeBriefDraft = (value: string) => {
    if (!briefDirty()) {
      briefBaseRevision.set(liveTopic().briefRevision);
    }
    briefDraft.set(value);
    briefDirty.set(
      value !== liveTopic().briefMd || liveTopic().briefRevision !== briefBaseRevision(),
    );
  };

  const discardBriefLocal = () => {
    const latest = liveTopic();
    briefDraft.set(latest.briefMd);
    briefBaseRevision.set(latest.briefRevision);
    briefDirty.set(false);
    briefEditing.set(false);
    briefError.set(null);
  };

  const reloadLatestBrief = async (mode: "replace" | "rebase" = "replace") => {
    const targetEnvId = props.environmentId;
    const targetTopicId = liveTopic().id;
    briefReloading.set(true);
    try {
      const fetched = await props.registry.fetchTopicDetail(targetEnvId, targetTopicId);
      if (props.environmentId !== targetEnvId || props.topic.id !== targetTopicId) {
        return;
      }
      const existingDetail = untracked(detail);
      if (
        existingDetail === null ||
        existingDetail.topic.id !== fetched.topic.id ||
        fetched.topic.revision >= existingDetail.topic.revision
      ) {
        detail.set(fetched);
      }
      const authoritativeTopic =
        existingDetail !== null &&
        existingDetail.topic.id === fetched.topic.id &&
        existingDetail.topic.briefRevision > fetched.topic.briefRevision
          ? existingDetail.topic
          : fetched.topic;
      briefBaseRevision.set(authoritativeTopic.briefRevision);
      if (mode === "replace") {
        briefDraft.set(authoritativeTopic.briefMd);
        briefDirty.set(false);
        briefEditing.set(false);
      } else {
        briefDirty.set(briefDraft() !== authoritativeTopic.briefMd);
      }
      briefError.set(null);
    } catch (err) {
      if (props.environmentId === targetEnvId && props.topic.id === targetTopicId) {
        briefError.set(describeError(err));
      }
    } finally {
      if (props.environmentId === targetEnvId && props.topic.id === targetTopicId) {
        briefReloading.set(false);
      }
    }
  };

  const saveBrief = async () => {
    const targetEnvId = props.environmentId;
    const targetTopicId = liveTopic().id;
    const savingText = briefDraft();
    const expectedBriefRevision = briefBaseRevision();
    briefSaving.set(true);
    briefError.set(null);
    try {
      await dispatchChecked(props.registry, targetEnvId, {
        type: "topicBriefUpdate",
        topicId: targetTopicId,
        briefMd: savingText,
        expectedBriefRevision,
      });
      if (props.environmentId !== targetEnvId || props.topic.id !== targetTopicId) {
        return;
      }
      briefBaseRevision.set(expectedBriefRevision + 1);
      if (briefDraft() === savingText) {
        briefDirty.set(false);
        briefEditing.set(false);
      }
      lastFetchedKey = "";
      await refreshDetail(targetEnvId, targetTopicId);
      toast.success("Topic Brief saved");
    } catch (err) {
      if (props.environmentId === targetEnvId && props.topic.id === targetTopicId) {
        const message = describeError(err);
        briefError.set(message);
        if (isOptimisticLockConflict(message)) {
          lastFetchedKey = "";
          void refreshDetail(targetEnvId, targetTopicId);
        }
      }
    } finally {
      if (props.environmentId === targetEnvId && props.topic.id === targetTopicId) {
        briefSaving.set(false);
      }
    }
  };

  const openCreateMemory = () => {
    editingEntry.set(null);
    memSlug.set("");
    memKind.set("decision");
    memSummary.set("");
    memInjectionScope.set("on_demand");
    memContent.set("");
    memLocked.set(false);
    memProjectId.set("");
    memError.set(null);
    memoryEditorMode.set("create");
  };

  const openEditMemory = (entry: TopicMemoryEntry) => {
    editingEntry.set(entry);
    memSlug.set(entry.slug);
    memKind.set(entry.kind);
    memSummary.set(entry.summary);
    memInjectionScope.set(entry.injectionScope);
    memContent.set(entry.content);
    memLocked.set(entry.locked);
    memProjectId.set(entry.projectId ?? "");
    memError.set(null);
    selectedMemoryId.set(entry.id);
    memoryEditorMode.set("edit");
  };

  const memoryEditorDirty = computed(() => {
    const mode = memoryEditorMode();
    if (mode === "none") return false;
    if (mode === "create") {
      return memSlug().trim() !== "" || memContent().trim() !== "" ||
        memSummary().trim() !== "" || memInjectionScope() !== "on_demand";
    }
    const editing = editingEntry();
    if (!editing) return false;
    return (
      memKind() !== editing.kind ||
      memSummary() !== editing.summary ||
      memInjectionScope() !== editing.injectionScope ||
      memContent() !== editing.content ||
      memLocked() !== editing.locked ||
      memProjectId() !== (editing.projectId ?? "")
    );
  });

  const handleEditorDirtyWarning = () => {
    memError.set("Save or cancel your unsaved changes before switching entries.");
  };

  const cancelEditMemory = () => {
    memoryEditorMode.set("none");
    editingEntry.set(null);
    memError.set(null);
  };

  const saveMemory = async () => {
    const editing = editingEntry();
    const rawSlug = memSlug().trim();
    const content = memContent().trim();
    if ((!editing && !rawSlug) || !content) {
      memError.set("Slug and content are required.");
      return;
    }
    const slug = editing ? editing.slug : slugifyTopicInput(rawSlug);
    memBusy.set(true);
    memError.set(null);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicMemoryUpsert",
        topicId: liveTopic().id,
        slug,
        kind: memKind(),
        summary: memSummary().trim(),
        injectionScope: memInjectionScope(),
        content,
        author: "user",
        locked: memLocked(),
        expectedRevision: editing?.revision,
        ...(memProjectId() !== "" ? { projectId: memProjectId() } : {}),
        ...(editing
          ? {
              sourceAnchors: editing.sourceAnchors,
              eventDate: editing.eventDate,
              reviewAfter: editing.reviewAfter,
            }
          : {}),
      });
      memoryEditorMode.set("none");
      editingEntry.set(null);
      if (!editing) {
        memorySearchQuery.set("");
        memoryKindFilter.set("all");
      }
      lastFetchedKey = "";
      await refreshDetail();
      const created = untracked(allSortedMemories).find((e) => e.slug === slug);
      if (created) {
        selectedMemoryId.set(created.id);
        if (!memoryWideLayout()) {
          narrowShowMemoryDetail.set(true);
        }
      }
      toast.success(editing ? "Memory updated" : "Memory added");
    } catch (err) {
      memError.set(describeError(err));
    } finally {
      memBusy.set(false);
    }
  };

  const toggleMemoryLock = async (entry: TopicMemoryEntry) => {
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicMemoryUpsert",
        topicId: liveTopic().id,
        slug: entry.slug,
        kind: entry.kind,
        summary: entry.summary,
        injectionScope: entry.injectionScope,
        content: entry.content,
        author: "user",
        locked: !entry.locked,
        expectedRevision: entry.revision,
        sourceAnchors: entry.sourceAnchors,
        eventDate: entry.eventDate,
        reviewAfter: entry.reviewAfter,
        projectId: entry.projectId,
      });
      lastFetchedKey = "";
      await refreshDetail();
      toast.success(!entry.locked ? "Memory locked" : "Memory unlocked");
    } catch (err) {
      toast.error(describeError(err));
    }
  };

  const supersedeOrRestoreMemory = async (entry: TopicMemoryEntry) => {
    try {
      if (entry.status === "active") {
        await dispatchChecked(props.registry, props.environmentId, {
          type: "topicMemorySupersede",
          topicId: liveTopic().id,
          entryId: entry.id,
          author: "user",
          expectedRevision: entry.revision,
        });
        toast.success(`Superseded "${entry.slug}"`);
      } else {
        await dispatchChecked(props.registry, props.environmentId, {
          type: "topicMemoryRestore",
          topicId: liveTopic().id,
          entryId: entry.id,
          author: "user",
          expectedRevision: entry.revision,
        });
        toast.success(`Restored "${entry.slug}"`);
      }
      lastFetchedKey = "";
      await refreshDetail();
    } catch (err) {
      toast.error(describeError(err));
    }
  };

  const openHistory = async (entry: TopicMemoryEntry) => {
    const reqSeq = ++historyRequestSeq;
    const targetEnvId = props.environmentId;
    const targetTopicId = liveTopic().id;
    historyEntry.set(entry);
    historyRecords.set([]);
    historyError.set(null);
    historyLoading.set(true);
    try {
      const records = await props.registry.listTopicMemoryHistory(
        targetEnvId,
        targetTopicId,
        entry.id,
      );
      if (
        reqSeq !== historyRequestSeq ||
        props.environmentId !== targetEnvId ||
        props.topic.id !== targetTopicId ||
        untracked(historyEntry)?.id !== entry.id
      ) {
        return;
      }
      historyRecords.set(records);
    } catch (err) {
      if (reqSeq === historyRequestSeq) {
        historyError.set(describeError(err));
      }
    } finally {
      if (reqSeq === historyRequestSeq) {
        historyLoading.set(false);
      }
    }
  };

  const confirmMemoryCandidate = async (
    candidate: TopicMemoryCandidate,
    draft: TopicMemoryCandidateDraft,
  ) => {
    const cid = candidate.candidateId;
    candidateBusyId.set(cid);
    candidateErrors.update((prev) => {
      const next = { ...prev };
      delete next[cid];
      return next;
    });
    try {
      const payload = buildCandidateConfirmPayload(candidate, draft);
      await dispatchChecked(props.registry, props.environmentId, payload);
      lastFetchedKey = "";
      await refreshDetail();
      toast.success(`Saved "${payload.slug}" to Topic Memory`);
    } catch (err) {
      const msg = describeError(err);
      candidateErrors.update((prev) => ({ ...prev, [cid]: msg }));
      if (isCandidateConflictError(msg)) {
        lastFetchedKey = "";
        void refreshDetail();
      }
    } finally {
      candidateBusyId.set(null);
    }
  };

  const discardMemoryCandidate = async (candidate: TopicMemoryCandidate) => {
    const cid = candidate.candidateId;
    candidateBusyId.set(cid);
    candidateErrors.update((prev) => {
      const next = { ...prev };
      delete next[cid];
      return next;
    });
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicMemoryCandidateDiscard",
        topicId: liveTopic().id,
        candidateId: cid,
      });
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Memory candidate discarded");
    } catch (err) {
      candidateErrors.update((prev) => ({ ...prev, [cid]: describeError(err) }));
    } finally {
      candidateBusyId.set(null);
    }
  };

  const dispatchMemoryAction = async (
    command: ReturnType<typeof topicDreamNow> | ReturnType<typeof reviewMemoryPromotion>,
  ) => {
    const envId = props.environmentId;
    memBusy.set(true);
    try {
      await dispatchChecked(props.registry, envId, command);
      await refreshDetail(envId, command.topicId);
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      memBusy.set(false);
    }
  };

  const updateTopicSetting = async (patch: {
    leadMode?: TopicLeadMode;
    strictEnforcement?: boolean;
    workerRuntimeCeiling?: RuntimeMode;
    automationPaused?: boolean;
    autoDreamEnabled?: boolean;
    maxAutoTurnsPerHumanTurn?: number;
    defaultModelSelection?: ModelSelection;
    clearDefaultModel?: boolean;
  }) => {
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicUpdate",
        topicId: liveTopic().id,
        expectedRevision: liveTopic().revision,
        ...patch,
      });
      lastFetchedKey = "";
      await refreshDetail();
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const otherTopics = computed<TopicShell[]>(() =>
    (store()?.topics() ?? []).filter((t) => t.id !== liveTopic().id),
  );

  const createAskGrant = async (targetTopicId: TopicId, scope: TopicAskGrantScope) => {
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await props.registry.createTopicAskGrant(
        props.environmentId,
        liveTopic().id,
        targetTopicId,
        scope,
      );
      grantTargetTopicId.set("");
      await refreshAskGrants(props.environmentId, liveTopic().id);
      toast.success("Cross-Topic ask access granted");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const revokeAskGrant = async (grantId: TopicAskGrantId) => {
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await props.registry.revokeTopicAskGrant(
        props.environmentId,
        liveTopic().id,
        grantId,
      );
      await refreshAskGrants(props.environmentId, liveTopic().id);
      toast.success("Cross-Topic ask access revoked");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const linkProject = async () => {
    const pid = linkProjectId().trim();
    if (!pid) return;
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicLinkProject",
        topicId: liveTopic().id,
        projectId: pid as ProjectId,
        isPrimary: boundProjects().length === 0,
        note: "",
      });
      linkProjectId.set("");
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Project linked to Topic");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const clearProjectNoteDraft = (projectId: ProjectId) => {
    projectNoteDrafts.update((prev) => {
      if (!(projectId in prev)) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  };

  const updateProjectBinding = async (
    projectId: ProjectId,
    isPrimary: boolean,
    note: string,
  ) => {
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicLinkProject",
        topicId: liveTopic().id,
        projectId,
        isPrimary,
        note: note.trim(),
      });
      clearProjectNoteDraft(projectId);
      lastFetchedKey = "";
      await refreshDetail();
      toast.success(isPrimary ? "Primary project updated" : "Project role note saved");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const unlinkProject = async (projectId: ProjectId) => {
    scopeBusy.set(true);
    scopeError.set(null);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicUnlinkProject",
        topicId: liveTopic().id,
        projectId,
      });
      clearProjectNoteDraft(projectId);
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Project unlinked");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const recordUserAcceptance = async (
    task: DelegatedTaskRecord,
    state: Exclude<DelegatedAcceptanceState, "pending">,
  ) => {
    if (acceptanceBusyTaskId() !== null || task.childRunId === null) return;
    acceptanceBusyTaskId.set(task.taskId);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "delegatedTaskRecordAcceptance",
        taskId: task.taskId,
        childRunId: task.childRunId,
        revision: task.acceptance?.evidence?.revision,
        state,
        actor: "user",
      });
      toast.success(
        state === "accepted"
          ? "Result accepted"
          : state === "changes_requested"
            ? "Changes requested"
            : "Result marked blocked",
      );
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      acceptanceBusyTaskId.set(null);
    }
  };

  async function handleExportMarkdown(): Promise<void> {
    if (exportBusy()) return;
    exportBusy.set(true);
    try {
      const res = await props.registry.exportTopicMarkdown(props.environmentId, liveTopic().id);
      toast.success(`Exported to ${res.relativePath}`);
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      exportBusy.set(false);
    }
  }

  async function handleArchiveTopic(): Promise<void> {
    if (archiveBusy()) return;
    archiveBusy.set(true);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicArchive",
        topicId: liveTopic().id,
      });
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Topic archived");
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      archiveBusy.set(false);
    }
  }

  async function handleRestoreTopic(): Promise<void> {
    if (restoreBusy()) return;
    restoreBusy.set(true);
    try {
      await dispatchChecked(props.registry, props.environmentId, {
        type: "topicUpdate",
        topicId: liveTopic().id,
        expectedRevision: liveTopic().revision,
        status: "active",
      });
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Topic restored");
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      restoreBusy.set(false);
    }
  }

  const canRolloverLead = computed(() => {
    const lead = leadThreadShell();
    if (lead === null) return false;
    return (
      liveTopic().status === "active" &&
      lead.activeRunId === null &&
      lead.status !== "running" &&
      lead.status !== "waiting_approval" &&
      lead.pendingRequestCount === 0
    );
  });

  async function handleRolloverSession(): Promise<void> {
    if (!canRolloverLead() || rolloverBusy()) return;
    rolloverBusy.set(true);
    rolloverError.set(null);
    try {
      const defaultModel = liveTopic().defaultModelSelection;
      const receipt = await props.registry.dispatchCommand(props.environmentId, {
        type: "topicLeadRolloverSession",
        commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        topicId: liveTopic().id,
        ...(defaultModel !== undefined ? { modelSelection: defaultModel } : {}),
      });
      if (receipt.status === "rejected") {
        rolloverError.set(receipt.error ?? "Session rollover rejected");
      }
    } catch (err) {
      rolloverError.set(err instanceof Error ? err.message : String(err));
    } finally {
      rolloverBusy.set(false);
    }
  }

  const multiRepoProjectTitleByThread = computed<ReadonlyMap<ThreadId, string>>(() => {
    const map = new Map<ThreadId, string>();
    if (boundProjects().length < 2) return map;
    const s = store();
    if (!s) return map;
    const projectsById = new Map(s.projects().map((p) => [p.id, p.title]));
    for (const t of s.threads()) {
      if (t.projectId === null) continue;
      const title = projectsById.get(t.projectId);
      if (title !== undefined) {
        map.set(t.id, title);
      }
    }
    return map;
  });

  const providerDriversByInstanceId = computed<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const provider of store()?.providers() ?? []) {
      map.set(provider.instanceId, provider.driver);
    }
    return map;
  });

  const workerDag = computed(() =>
    buildTopicWorkerDag({
      topic: liveTopic(),
      leadThread: leadThreadShell(),
      workers: workers(),
      attentionItems: topicPendingAttention().map((e) => e.item),
      projectTitlesByThread: multiRepoProjectTitleByThread(),
      providerDriversByInstanceId: providerDriversByInstanceId(),
    }),
  );

  const containerWidth = computed(() => measuredWidth() ?? windowSize().width);
  const showSecondaryMeta = computed(() => containerWidth() >= 520);
  const overviewWideLayout = computed(() => containerWidth() >= 900);
  const memoryWideLayout = computed(() => containerWidth() >= 860);
  const workerWaveGroups = computed(() =>
    buildTopicWorkerWaveGroups(workerDag(), containerWidth()),
  );

  const tabs = computed<{ key: TopicOverviewTab; label: string }[]>(() => {
    const pendingCount = pendingCandidates().length;
    return [
      { key: "overview", label: "Overview" },
      {
        key: "memory",
        label:
          pendingCount > 0
            ? `Memory (${activeMemories().length} · ${pendingCount} pending)`
            : `Memory (${activeMemories().length})`,
      },
      { key: "workers", label: `Workers & Usage (${workers().length})` },
      { key: "settings", label: "Settings" },
    ];
  });

  const jumpToMemoryEntry = (entryId: TopicMemoryEntryId) => {
    memorySearchQuery.set("");
    memoryKindFilter.set("all");
    if (memoryEditorMode() === "edit" && editingEntry()?.id === entryId) {
      narrowShowMemoryDetail.set(true);
      activeTab.set("memory");
      return;
    }
    selectedMemoryId.set(entryId);
    memoryEditorMode.set("none");
    narrowShowMemoryDetail.set(true);
    activeTab.set("memory");
  };

  return (
    <View
      testID="topic-overview-page"
      class="flex-1 min-h-0 flex-col bg-background"
      onLayout={(event) => {
        const w = Math.round(event.bounds.size.width);
        if (w > 0 && w !== untracked(measuredWidth)) {
          measuredWidth.set(w);
        }
      }}
    >
      {/* Compact Fixed Header */}
      <View
        testID="topic-overview-header"
        class="shrink-0 border-b border-border/60 bg-background"
      >
        <View class="mx-auto w-full max-w-5xl flex-col gap-3 px-6 pt-3.5">
          <View class="min-w-0 w-full flex-row flex-wrap items-start justify-between gap-3">
            {/* Left: Title, status pill, primary project chip, 1-line meta */}
            <View class="min-w-0 flex-1 flex-col gap-1">
              <View class="flex-row flex-wrap items-center gap-2 min-w-0">
                <Text
                  testID="topic-overview-title"
                  class="min-w-0 truncate text-base font-semibold tracking-tight text-foreground"
                >
                  {liveTopic().title}
                </Text>
                <View
                  testID="topic-overview-status"
                  class="shrink-0 rounded px-1.5 py-0.5"
                  classList={{
                    "bg-emerald-500/12": statusPill().tone === "emerald",
                    "bg-amber-500/12": statusPill().tone === "amber",
                    "bg-destructive/12": statusPill().tone === "destructive",
                    "bg-muted": statusPill().tone === "muted",
                  }}
                >
                  <Text
                    class="text-[10px] font-medium leading-none"
                    classList={{
                      "text-emerald-700 dark:text-emerald-400": statusPill().tone === "emerald",
                      "text-amber-700 dark:text-amber-400": statusPill().tone === "amber",
                      "text-destructive": statusPill().tone === "destructive",
                      "text-muted-foreground": statusPill().tone === "muted",
                    }}
                  >
                    {statusPill().label}
                  </Text>
                </View>
                <If when={primaryProjectTitle() !== null}>
                  <View
                    testID="topic-overview-primary-project"
                    class="shrink-0 flex-row items-center gap-1 rounded border border-border/60 bg-muted/30 px-1.5 py-0.5"
                  >
                    <UiIcon name="folder" class="size-2.5 shrink-0 tint-muted-foreground" />
                    <Text class="text-[10px] font-medium leading-none text-foreground/85">
                      {primaryProjectTitle() ?? ""}
                    </Text>
                  </View>
                </If>
              </View>
              <Text
                testID="topic-overview-meta"
                class="truncate text-[11px] tabular-nums text-muted-foreground"
              >
                {headerMetaSummary()}
              </Text>
            </View>

            {/* Right: Pause/Resume, Restore (if archived) */}
            <View class="min-w-0 max-w-full flex-row flex-wrap items-center gap-1.5 shrink-0">
              <If when={isArchived()}>
                <UiButton
                  variant="primary"
                  size="sm"
                  label={restoreBusy() ? "Restoring..." : "Restore Topic"}
                  disabled={restoreBusy()}
                  testID="topic-overview-restore"
                  onPress={() => void handleRestoreTopic()}
                />
              </If>
              <If when={!isArchived()}>
                <UiButton
                  variant="ghost"
                  size="sm"
                  leading={
                    <UiIcon
                      name={liveTopic().automationPaused ? "play" : "pause"}
                      class="size-3 shrink-0 tint-muted-foreground"
                    />
                  }
                  label={liveTopic().automationPaused ? "Resume" : "Pause"}
                  disabled={scopeBusy()}
                  testID="topic-overview-pause-toggle"
                  onPress={() =>
                    void updateTopicSetting({ automationPaused: !liveTopic().automationPaused })
                  }
                />
              </If>
            </View>
          </View>

          {/* 4 Horizontal Tabs */}
          <Scroll
            horizontal
            scrollbar={false}
            class="w-full"
          >
            <View
              testID="topic-overview-tabs"
              class="flex-row items-center gap-5"
            >
              <Each of={tabs()} key={(tab) => tab.key}>
                {(tab) => {
                  const selected = () => activeTab() === tab().key;
                  return (
                    <View
                      role="tab"
                      focusable
                      accessibilityState={{ selected: selected() }}
                      testID={`topic-tab-${tab().key}`}
                      onPress={() => activeTab.set(tab().key)}
                      class="-mb-px border-b-2 pb-2.5 pt-1 transition-colors shrink-0"
                      classList={{
                        "border-primary": selected(),
                        "border-transparent hover:border-border": !selected(),
                      }}
                    >
                      <Text
                        class="text-xs font-medium whitespace-nowrap"
                        classList={{
                          "text-foreground": selected(),
                          "text-muted-foreground": !selected(),
                        }}
                      >
                        {tab().label}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </View>
      </View>

      <If when={loadError() !== null || rolloverError() !== null}>
        <View class="shrink-0 mx-auto w-full max-w-5xl px-6 pt-4 flex-col gap-2">
          <If when={loadError() !== null}>
            <UiErrorBanner
              message={loadError()}
              onDismiss={() => loadError.set(null)}
              dismissTestID="topic-load-error-dismiss"
            />
          </If>
          <If when={rolloverError() !== null}>
            <UiErrorBanner
              message={rolloverError()}
              onDismiss={() => rolloverError.set(null)}
              dismissTestID="topic-rollover-error-dismiss"
            />
          </If>
        </View>
      </If>

      {/* Tab 1: Overview */}
      <If when={activeTab() === "overview"}>
        <Scroll class="flex-1 min-h-0 bg-background">
          <TopicOverviewSummaryTab
            themeStyle={() => props.registry.themeStyle()}
            arenas={arenas}
            onPromote={async (groupId, winner) => {
              const envId = props.environmentId;
              const group = await props.registry.promoteCandidate(envId, groupId, winner);
              if (props.environmentId === envId && detail()?.topic.id === group.topicId) {
                detail.update((d) => d && ({
                  ...d,
                  candidateGroups: arenas().map((g) => g.groupId === groupId ? group : g),
                }));
              }
            }}
            wideLayout={overviewWideLayout}
            topic={liveTopic}
            leadWaiting={leadWaiting}
            workers={workers}
            topicAttentionByThread={topicAttentionByThread}
            acceptanceBusyTaskId={acceptanceBusyTaskId}
            onRecordUserAcceptance={(task, state) => void recordUserAcceptance(task, state)}
            onOpenWorkerThread={props.onOpenWorkerThread}
            onOpenLeadMessage={props.onOpenLeadMessage}
            onBackToChat={props.onBackToChat}
            onJumpToWorkers={() => activeTab.set("workers")}
            briefEditing={briefEditing}
            briefDraft={briefDraft}
            briefBaseRevision={briefBaseRevision}
            briefDirty={briefDirty}
            briefSaving={briefSaving}
            briefReloading={briefReloading}
            briefError={briefError}
            briefRemoteConflict={briefRemoteConflict}
            onDismissBriefError={() => briefError.set(null)}
            onStartEditBrief={handleStartEditBrief}
            onCancelEditBrief={handleCancelEditBrief}
            onChangeBriefDraft={handleChangeBriefDraft}
            onDiscardBrief={discardBriefLocal}
            onSaveBrief={() => void saveBrief()}
            onReloadBrief={(mode) => void reloadLatestBrief(mode)}
            activeMemories={activeMemories}
            projectTitleById={projectTitleById}
            onJumpToMemory={() => activeTab.set("memory")}
            onSelectMemoryEntry={jumpToMemoryEntry}
            scopeBusy={scopeBusy}
            scopeError={scopeError}
            onDismissScopeError={() => scopeError.set(null)}
            effectiveWorkerCeiling={effectiveWorkerCeiling}
            sessionCeiling={sessionCeiling}
            allowedCeilings={allowedCeilings}
            leadModelOptions={leadModelOptions}
            onUpdateTopicSetting={(patch) => void updateTopicSetting(patch)}
            onJumpToSettings={() => activeTab.set("settings")}
            boundProjects={boundProjects}
            allUserProjects={allUserProjects}
            unlinkedProjects={unlinkedProjects}
            linkProjectId={linkProjectId}
            onChangeLinkProjectId={(value) => linkProjectId.set(value)}
            onLinkProject={() => void linkProject()}
            usage7d={usage7d}
            usage7dLoading={usage7dLoading}
            usage7dError={usage7dError}
            onDismissUsage7dError={() => usage7dError.set(null)}
          />
        </Scroll>
      </If>

      {/* Tab 2: Memory (Master-Detail) */}
      <If when={activeTab() === "memory"}>
        <TopicOverviewMemorySection
          topic={liveTopic}
          onConsolidate={() => void dispatchMemoryAction(topicDreamNow(liveTopic().id))}
          promotionIds={() => detail()?.memoryPromotionIds ?? []}
          onReviewPromotion={(entry, accept) =>
            void dispatchMemoryAction(reviewMemoryPromotion(entry.topicId, entry.id, entry.revision, accept))
          }
          allMemories={allSortedMemories}
          projectTitleById={projectTitleById}
          leadThreadId={() => liveTopic().leadThreadId}
          loading={loading}
          wideLayout={memoryWideLayout}
          selectedMemoryId={selectedMemoryId}
          onSelectMemoryId={(id) => selectedMemoryId.set(id)}
          narrowShowDetail={narrowShowMemoryDetail}
          onChangeNarrowShowDetail={(show) => narrowShowMemoryDetail.set(show)}
          searchQuery={memorySearchQuery}
          onChangeSearchQuery={(q) => memorySearchQuery.set(q)}
          kindFilter={memoryKindFilter}
          onChangeKindFilter={(kind) => memoryKindFilter.set(kind)}
          showSuperseded={showSuperseded}
          onToggleShowSuperseded={() => showSuperseded.set(!showSuperseded())}
          editorMode={memoryEditorMode}
          editorDirty={memoryEditorDirty}
          onEditorDirtyWarning={handleEditorDirtyWarning}
          editingEntry={editingEntry}
          memSlug={memSlug}
          memKind={memKind}
          memSummary={memSummary}
          memInjectionScope={memInjectionScope}
          injectionCount={(id) => detail()?.memoryInjectionCounts?.[id] ?? 0}
          memContent={memContent}
          memLocked={memLocked}
          memProjectId={memProjectId}
          memBusy={memBusy}
          memError={memError}
          memoryScopeItems={memoryScopeItems}
          onOpenCreateMemory={openCreateMemory}
          onOpenEditMemory={openEditMemory}
          onCancelEditMemory={cancelEditMemory}
          onChangeSlug={(value) => memSlug.set(value)}
          onChangeKind={(kind) => memKind.set(kind)}
          onChangeProjectId={(projectId) => memProjectId.set(projectId)}
          onChangeSummary={memSummary.set}
          onChangeInjectionScope={memInjectionScope.set}
          onChangeContent={(value) => memContent.set(value)}
          onChangeLocked={(locked) => memLocked.set(locked)}
          onSaveMemory={() => void saveMemory()}
          onOpenHistory={(entry) => void openHistory(entry)}
          onToggleLock={(entry) => void toggleMemoryLock(entry)}
          onSupersedeOrRestore={(entry) => void supersedeOrRestoreMemory(entry)}
          onOpenWorkerThread={props.onOpenWorkerThread}
          onOpenLeadMessage={props.onOpenLeadMessage}
          pendingCandidates={pendingCandidates}
          threadTitleById={threadTitleById}
          candidateBusyId={candidateBusyId}
          candidateErrors={candidateErrors}
          onConfirmCandidate={(cand, draft) => void confirmMemoryCandidate(cand, draft)}
          onDiscardCandidate={(cand) => void discardMemoryCandidate(cand)}
          onDismissCandidateError={(cid) =>
            candidateErrors.update((prev) => {
              const next = { ...prev };
              delete next[cid];
              return next;
            })
          }
        />
      </If>

      {/* Tab 3: Workers & Usage */}
      <If when={activeTab() === "workers"}>
        <Scroll class="flex-1 min-h-0 bg-background">
          <View class="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-6 pb-12">
            <TopicOverviewWorkersSection
              themeStyle={() => props.registry.themeStyle()}
              workers={workers}
              workersViewMode={workersViewMode}
              onChangeViewMode={(mode) => workersViewMode.set(mode)}
              workerWaveGroups={workerWaveGroups}
              showSecondaryMeta={showSecondaryMeta}
              multiRepoProjectTitleByThread={multiRepoProjectTitleByThread}
              providerDriversByInstanceId={providerDriversByInstanceId}
              topicAttentionByThread={topicAttentionByThread}
              acceptanceBusyTaskId={acceptanceBusyTaskId}
              onRecordUserAcceptance={(task, state) => void recordUserAcceptance(task, state)}
              onOpenWorkerThread={props.onOpenWorkerThread}
              onBackToChat={props.onBackToChat}
              onOpenLeadMessage={props.onOpenLeadMessage}
            />
            <TopicOverviewUsageSection
              registry={props.registry}
              environmentId={props.environmentId}
              topicId={() => liveTopic().id}
            />
          </View>
        </Scroll>
      </If>

      {/* Tab 4: Settings */}
      <If when={activeTab() === "settings"}>
        <Scroll class="flex-1 min-h-0 bg-background">
          <TopicOverviewScopeSection
            topic={liveTopic}
            boundProjects={boundProjects}
            allUserProjects={allUserProjects}
            unlinkedProjects={unlinkedProjects}
            linkProjectId={linkProjectId}
            scopeBusy={scopeBusy}
            scopeError={scopeError}
            enforcementBadge={enforcementBadge}
            effectiveWorkerCeiling={effectiveWorkerCeiling}
            sessionCeiling={sessionCeiling}
            allowedCeilings={allowedCeilings}
            leadModelOptions={leadModelOptions}
            onChangeLinkProjectId={(value) => linkProjectId.set(value)}
            onLinkProject={() => void linkProject()}
            projectNoteDrafts={projectNoteDrafts}
            onChangeProjectNoteDraft={(projectId, value) =>
              projectNoteDrafts.update((prev) => ({ ...prev, [projectId]: value }))
            }
            onUpdateProjectBinding={(projectId, isPrimary, note) =>
              void updateProjectBinding(projectId, isPrimary, note)
            }
            onUnlinkProject={(projectId) => void unlinkProject(projectId)}
            onUpdateTopicSetting={(patch) => void updateTopicSetting(patch)}
            askGrants={askGrants}
            otherTopics={otherTopics}
            grantTargetTopicId={grantTargetTopicId}
            onChangeGrantTargetTopicId={(value) => grantTargetTopicId.set(value)}
            onCreateAskGrant={(targetTopicId, scope) => void createAskGrant(targetTopicId, scope)}
            onRevokeAskGrant={(grantId) => void revokeAskGrant(grantId)}
            canRolloverLead={canRolloverLead}
            rolloverBusy={rolloverBusy}
            exportBusy={exportBusy}
            archiveBusy={archiveBusy}
            restoreBusy={restoreBusy}
            onRolloverSession={() => void handleRolloverSession()}
            onExportMarkdown={() => void handleExportMarkdown()}
            onArchiveTopic={() => void handleArchiveTopic()}
            onRestoreTopic={() => void handleRestoreTopic()}
          />
        </Scroll>
      </If>

      <TopicMemoryHistoryDialog
        historyEntry={historyEntry}
        historyRecords={historyRecords}
        historyLoading={historyLoading}
        historyError={historyError}
        onCloseHistory={() => historyEntry.set(null)}
      />
    </View>
  );
}
