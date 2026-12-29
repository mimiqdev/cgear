import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, toast } from "nsh-shadcn";

import type {
  DelegatedAcceptanceState,
  DelegatedTaskRecord,
  EnvironmentId,
  ProjectId,
  RuntimeMode,
  ThreadId,
  TopicAskGrant,
  TopicAskGrantId,
  TopicAskGrantScope,
  TopicDetail,
  TopicId,
  TopicLeadMode,
  TopicMemoryEntry,
  TopicMemoryHistoryRecord,
  TopicMemoryKind,
  TopicShell,
  TurnItemId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError, dispatchChecked, environmentById } from "./logic";
import { UiErrorBanner } from "./primitives";
import { TopicStatusIndicator } from "./sidebarChrome";
import type { TopicLeadMeta } from "./sidebarListRows";
import {
  buildTopicWorkerDag,
  buildTopicWorkerWaveGroups,
} from "./topicDagLogic";
import {
  TopicMemoryDialogs,
  TopicOverviewBriefSection,
  TopicOverviewMemorySection,
} from "./TopicOverviewMemorySection";
import { TopicOverviewScopeSection } from "./TopicOverviewScopeSection";
import { TopicOverviewWorkersSection } from "./TopicOverviewWorkersSection";
import {
  allowedWorkerCeilingModes,
  isOptimisticLockConflict,
  narrowRuntimeModeToCeiling,
  resolveTopicEnforcementBadge,
  slugifyTopicInput,
  sortTopicMemoryEntries,
  visibleUserProjects,
} from "./topicUiLogic";

export interface TopicOverviewPageProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  topic: TopicShell;
  onOpenWorkerThread?: (threadId: ThreadId) => void;
  onBackToChat?: () => void;
  /** Opens the Lead thread at one of its messages. */
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
}

export function TopicOverviewPage(props: TopicOverviewPageProps) {
  const detail = signal<TopicDetail | null>(null);
  const loading = signal(false);
  const loadError = signal<string | null>(null);

  const briefDraft = signal(props.topic.briefMd);
  const briefBaseRevision = signal(props.topic.briefRevision);
  const briefDirty = signal(false);
  const briefSaving = signal(false);
  const briefReloading = signal(false);
  const briefError = signal<string | null>(null);

  const showSuperseded = signal(false);
  const memoryDialogOpen = signal(false);
  const editingEntry = signal<TopicMemoryEntry | null>(null);
  const memSlug = signal("");
  const memKind = signal<TopicMemoryKind>("decision");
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

  const linkProjectId = signal("");
  const grantTargetTopicId = signal("");
  const askGrants = signal<TopicAskGrant[]>([]);
  const scopeBusy = signal(false);
  const scopeError = signal<string | null>(null);

  let detailRequestSeq = 0;
  let historyRequestSeq = 0;
  let lastIdentityKey = `${props.environmentId}:${props.topic.id}`;
  let lastFetchedKey = "";

  const store = computed(() => props.registry.getStore(props.environmentId));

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

  const isArchived = computed(
    () => liveTopic().status === "archived" || Boolean(liveTopic().archivedAt),
  );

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

  const leadThreadShell = computed(() => {
    const s = store();
    if (!s) return null;
    return s.threads().find((t) => t.id === liveTopic().leadThreadId) ?? null;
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

  const visibleMemories = computed(() => {
    const entries = detail()?.memoryEntries ?? [];
    const sorted = sortTopicMemoryEntries(entries);
    return showSuperseded() ? sorted : sorted.filter((e) => e.status === "active");
  });

  const topicPendingAttention = computed(() =>
    props.registry.getTopicPendingAttention(props.environmentId, liveTopic().id),
  );

  const topicLeadMeta = computed<TopicLeadMeta>(() => {
    const topic = liveTopic();
    const s = store();
    const threads = s?.threads() ?? [];
    let isRunning = false;
    let isWaitingApproval = false;
    for (const t of threads) {
      if (t.archivedAt !== undefined && t.archivedAt !== null) continue;
      const belongs =
        t.id === topic.leadThreadId ||
        t.lineage.parentThreadId === topic.leadThreadId ||
        t.attachedTopicId === topic.id;
      if (!belongs) continue;
      if (t.status === "running" || t.activeRunId !== null) {
        isRunning = true;
      }
      if (t.status === "waiting_approval" || t.pendingRequestCount > 0) {
        isWaitingApproval = true;
      }
    }
    const pending = topicPendingAttention();
    let actionableAttentionCount = 0;
    for (const entry of pending) {
      if (entry.item.requestKind !== "automation_paused") {
        actionableAttentionCount += 1;
      }
    }
    return {
      environmentId: props.environmentId,
      topic,
      attentionCount: pending.length,
      actionableAttentionCount,
      isRunning,
      isWaitingApproval,
      activeActivity: null,
      isStale: s !== null && s.connectionState() !== "connected",
    };
  });

  const projectCountLabel = computed(() => {
    const count = boundProjects().length;
    if (count === 0) return "No projects";
    if (count === 1) return "1 project";
    return `${count} projects`;
  });

  const refreshDetail = async (
    targetEnvId = props.environmentId,
    targetTopicId = props.topic.id,
  ) => {
    const reqSeq = ++detailRequestSeq;
    loading.set(true);
    loadError.set(null);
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
      detail.set(fetched);
      if (!untracked(briefDirty)) {
        briefDraft.set(fetched.topic.briefMd);
        briefBaseRevision.set(fetched.topic.briefRevision);
      }
      try {
        const grants = await props.registry.listTopicAskGrants(targetEnvId, targetTopicId);
        if (
          reqSeq === detailRequestSeq &&
          props.environmentId === targetEnvId &&
          props.topic.id === targetTopicId
        ) {
          askGrants.set(grants);
        }
      } catch {
        // Non-fatal: keep existing grant list when offline or unavailable.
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
      historyRequestSeq += 1;
      const initialTopic = untracked(liveTopic);
      detail.set(untracked(store)?.getTopicDetail(topicId) ?? null);
      briefDraft.set(initialTopic.briefMd);
      briefBaseRevision.set(initialTopic.briefRevision);
      briefDirty.set(false);
      briefSaving.set(false);
      briefReloading.set(false);
      briefError.set(null);
      memoryDialogOpen.set(false);
      editingEntry.set(null);
      historyEntry.set(null);
      historyRecords.set([]);
      historyLoading.set(false);
      historyError.set(null);
      linkProjectId.set("");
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

    const fetchKey = `${envId}:${topicId}:${rev}`;
    if (fetchKey === lastFetchedKey) {
      return;
    }
    lastFetchedKey = fetchKey;
    void refreshDetail(envId, topicId);
  });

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
      }
      lastFetchedKey = "";
      await refreshDetail(targetEnvId, targetTopicId);
      toast.success("Topic Brief saved");
    } catch (err) {
      if (props.environmentId === targetEnvId && props.topic.id === targetTopicId) {
        const message = describeError(err);
        briefError.set(message);
        if (isOptimisticLockConflict(message)) {
          // Proactively fetch latest detail without clobbering the user's draft.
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
    memContent.set("");
    memLocked.set(false);
    memProjectId.set("");
    memError.set(null);
    memoryDialogOpen.set(true);
  };

  const openEditMemory = (entry: TopicMemoryEntry) => {
    editingEntry.set(entry);
    memSlug.set(entry.slug);
    memKind.set(entry.kind);
    memContent.set(entry.content);
    memLocked.set(entry.locked);
    memProjectId.set(entry.projectId ?? "");
    memError.set(null);
    memoryDialogOpen.set(true);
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
      memoryDialogOpen.set(false);
      lastFetchedKey = "";
      await refreshDetail();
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

  const updateTopicSetting = async (patch: {
    leadMode?: TopicLeadMode;
    strictEnforcement?: boolean;
    workerRuntimeCeiling?: RuntimeMode;
    automationPaused?: boolean;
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
      const grants = await props.registry.listTopicAskGrants(
        props.environmentId,
        liveTopic().id,
      );
      askGrants.set(grants);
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
      const grants = await props.registry.listTopicAskGrants(
        props.environmentId,
        liveTopic().id,
      );
      askGrants.set(grants);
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
      lastFetchedKey = "";
      await refreshDetail();
      toast.success("Project unlinked");
    } catch (err) {
      scopeError.set(describeError(err));
    } finally {
      scopeBusy.set(false);
    }
  };

  const workers = computed(() => {
    const delegated = leadThreadDetail()?.delegatedTasks ?? [];
    if (delegated.length > 0) return delegated;
    // Cold-start fallback when Overview is opened directly from a Worker thread before
    // Lead detail has streamed in: project active child threads from the shell store.
    const s = store();
    if (!s) return [];
    const leadId = liveTopic().leadThreadId;
    return s
      .threads()
      .filter(
        (t) =>
          (t.archivedAt === undefined || t.archivedAt === null) &&
          t.id !== leadId &&
          t.lineage.parentThreadId === leadId,
      )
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

  const acceptanceBusyTaskId = signal<string | null>(null);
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

  const workersViewMode = signal<"list" | "dag">("list");
  const rolloverBusy = signal(false);
  const rolloverError = signal<string | null>(null);
  const exportBusy = signal(false);
  const restoreBusy = signal(false);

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
      const receipt = await props.registry.dispatchCommand(props.environmentId, {
        type: "topicLeadRolloverSession",
        commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        topicId: liveTopic().id,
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
      const title = projectsById.get(t.projectId);
      if (title !== undefined) {
        map.set(t.id, title);
      }
    }
    return map;
  });

  const topicAttentionByThread = computed<ReadonlyMap<ThreadId, number>>(() => {
    const map = new Map<ThreadId, number>();
    for (const entry of topicPendingAttention()) {
      map.set(entry.item.threadId, (map.get(entry.item.threadId) ?? 0) + 1);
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
    }),
  );

  const viewportWidth = computed(() => windowSize().width);
  const showSecondaryMeta = computed(() => viewportWidth() >= 520);
  const workerWaveGroups = computed(() =>
    buildTopicWorkerWaveGroups(workerDag(), viewportWidth()),
  );

  return (
    <View
      testID="topic-overview-page"
      class="flex-1 min-h-0 flex-col bg-background"
    >
      {/* Cohesive Page Header */}
      <View
        testID="topic-overview-header"
        class="shrink-0 border-b border-border/60 bg-background"
      >
        <View class="mx-auto w-full max-w-4xl flex-col gap-2 px-6 py-3.5">
          <View class="min-w-0 w-full flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 min-w-0">
              <If when={props.onBackToChat !== undefined}>
                <Button
                  variant="ghost"
                  size="xs"
                  leading={<UiIcon name="arrowLeft" class="size-3.5 shrink-0 tint-muted-foreground" />}
                  label="Back to Lead Chat"
                  class="-ml-2 h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  testID="topic-overview-back"
                  onPress={props.onBackToChat}
                />
              </If>
              <If when={props.onBackToChat === undefined}>
                <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Topic Overview
                </Text>
              </If>
            </View>
            <View class="min-w-0 max-w-full flex-row flex-wrap items-center gap-1.5">
              <If when={isArchived()}>
                <Button
                  variant="outline"
                  size="xs"
                  label={restoreBusy() ? "Restoring..." : "Restore Topic"}
                  disabled={restoreBusy()}
                  class="h-7 px-2.5 text-xs"
                  testID="topic-overview-restore"
                  onPress={() => void handleRestoreTopic()}
                />
              </If>
              <Button
                variant="ghost"
                size="xs"
                leading={<UiIcon name="rotateCcw" class="size-3 shrink-0 tint-muted-foreground" />}
                label={rolloverBusy() ? "Rolling over…" : "Rollover Session"}
                disabled={!canRolloverLead() || rolloverBusy()}
                class="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                testID="topic-rollover-session"
                onPress={() => void handleRolloverSession()}
              />
              <Button
                variant="outline"
                size="xs"
                leading={<UiIcon name="download" class="size-3 shrink-0 tint-foreground" />}
                label={
                  exportBusy()
                    ? "Exporting..."
                    : boundProjects().length === 0
                      ? "Bind a project to export"
                      : "Export Markdown"
                }
                disabled={exportBusy() || boundProjects().length === 0}
                class="h-7 px-2.5 text-xs"
                testID="topic-overview-export-md"
                onPress={() => void handleExportMarkdown()}
              />
            </View>
          </View>

          <View class="flex-col gap-1 min-w-0">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text
                testID="topic-overview-title"
                class="min-w-0 flex-1 truncate text-base font-semibold tracking-tight text-foreground"
              >
                {liveTopic().title}
              </Text>
              <If when={isArchived()}>
                <View class="shrink-0 rounded bg-amber-500/12 px-1.5 py-0.5">
                  <Text class="text-[10px] font-medium leading-none text-amber-700 dark:text-amber-400">
                    Archived
                  </Text>
                </View>
              </If>
            </View>

            <View class="flex-row flex-wrap items-center gap-2" testID="topic-overview-meta">
              <TopicStatusIndicator
                meta={topicLeadMeta}
                themeStyle={props.registry.themeStyle()}
                testID="topic-overview-status"
              />
              <Text class="text-[11px] text-muted-foreground/50">·</Text>
              <Text class="font-mono text-[11px] tabular-nums text-muted-foreground">
                {`Epoch ${leadSessionEpoch()}`}
              </Text>
              <Text class="text-[11px] text-muted-foreground/50">·</Text>
              <Text class="font-mono text-[11px] tabular-nums text-muted-foreground">
                {`rev ${liveTopic().revision}`}
              </Text>
              <Text class="text-[11px] text-muted-foreground/50">·</Text>
              <Text class="text-[11px] text-muted-foreground">
                {projectCountLabel()}
              </Text>
            </View>
          </View>
        </View>
      </View>

      <Scroll class="flex-1 min-h-0 bg-background">
        <View class="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-6">
          <If when={loadError() !== null}>
            <UiErrorBanner message={loadError()} />
          </If>
          <If when={rolloverError() !== null}>
            <UiErrorBanner message={rolloverError()} />
          </If>

          {/* Section 1: Workers (List | Graph DAG) */}
          <TopicOverviewWorkersSection
            themeStyle={() => props.registry.themeStyle()}
            workers={workers}
            workersViewMode={workersViewMode}
            onChangeViewMode={(mode) => workersViewMode.set(mode)}
            workerWaveGroups={workerWaveGroups}
            showSecondaryMeta={showSecondaryMeta}
            multiRepoProjectTitleByThread={multiRepoProjectTitleByThread}
            topicAttentionByThread={topicAttentionByThread}
            acceptanceBusyTaskId={acceptanceBusyTaskId}
            onRecordUserAcceptance={(task, state) => void recordUserAcceptance(task, state)}
            onOpenWorkerThread={props.onOpenWorkerThread}
            onBackToChat={props.onBackToChat}
            onOpenLeadMessage={props.onOpenLeadMessage}
          />

          {/* Section 2: Topic Brief */}
          <TopicOverviewBriefSection
            briefRevision={() => liveTopic().briefRevision}
            briefBaseRevision={briefBaseRevision}
            briefDraft={briefDraft}
            briefDirty={briefDirty}
            briefSaving={briefSaving}
            briefReloading={briefReloading}
            briefError={briefError}
            briefRemoteConflict={briefRemoteConflict}
            onChangeBriefDraft={handleChangeBriefDraft}
            onDiscardBrief={discardBriefLocal}
            onSaveBrief={() => void saveBrief()}
            onReloadBrief={(mode) => void reloadLatestBrief(mode)}
          />

          {/* Section 3: Topic Memory */}
          <TopicOverviewMemorySection
            visibleMemories={visibleMemories}
            projectTitleById={projectTitleById}
            loading={loading}
            showSuperseded={showSuperseded}
            onToggleShowSuperseded={() => showSuperseded.set(!showSuperseded())}
            onOpenCreateMemory={openCreateMemory}
            onOpenEditMemory={openEditMemory}
            onOpenHistory={(entry) => void openHistory(entry)}
            onToggleLock={(entry) => void toggleMemoryLock(entry)}
            onSupersedeOrRestore={(entry) => void supersedeOrRestoreMemory(entry)}
          />

          {/* Section 4: Scope & Sessions */}
          <TopicOverviewScopeSection
            registry={props.registry}
            environmentId={props.environmentId}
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
            onChangeLinkProjectId={(value) => linkProjectId.set(value)}
            onLinkProject={() => void linkProject()}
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
          />
        </View>
      </Scroll>

      <TopicMemoryDialogs
        memoryDialogOpen={memoryDialogOpen}
        editingEntry={editingEntry}
        memSlug={memSlug}
        memKind={memKind}
        memContent={memContent}
        memLocked={memLocked}
        memProjectId={memProjectId}
        memBusy={memBusy}
        memError={memError}
        memoryScopeItems={memoryScopeItems}
        onCloseMemoryDialog={() => memoryDialogOpen.set(false)}
        onChangeSlug={(value) => memSlug.set(value)}
        onChangeKind={(kind) => memKind.set(kind)}
        onChangeProjectId={(projectId) => memProjectId.set(projectId)}
        onChangeContent={(value) => memContent.set(value)}
        onChangeLocked={(locked) => memLocked.set(locked)}
        onSaveMemory={() => void saveMemory()}
        historyEntry={historyEntry}
        historyRecords={historyRecords}
        historyLoading={historyLoading}
        historyError={historyError}
        onCloseHistory={() => historyEntry.set(null)}
      />
    </View>
  );
}
